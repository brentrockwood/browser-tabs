#!/usr/bin/env python3
"""One JSON request per CPU process; --self-test needs only the Python stdlib.

Workload firstEncodeMs is the first call for that workload on an already warm
model, NOT a cold process. coldRequestMs sums importMs + loadMs + encodeMs;
loadMs includes revision lookup/downloads. Parent must time process startup and
JSON transport separately. cachedLookupMs measures only in-memory dict reads,
not classification. The default HF disk cache is unrelated to this text cache.
"""

import contextlib
import importlib.metadata
import json
import math
import os
import re
import resource
import sys
import time

MODELS = ("sentence-transformers/all-MiniLM-L6-v2", "BAAI/bge-small-en-v1.5")
MAX_RECORDS = 4096
MAX_CHARS = 8192
MAX_INPUT_BYTES = 128 * 1024 * 1024


def validate_request(value):
    if not isinstance(value, dict) or value.get("model") not in MODELS:
        raise ValueError("unsupported model")
    revision = value.get("revision")
    if revision is not None and (not isinstance(revision, str) or not
            re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/-]{0,199}", revision)):
        raise ValueError("invalid revision")
    repetitions = value.get("repetitions", 5)
    if type(repetitions) is not int or not 1 <= repetitions <= 10:
        raise ValueError("invalid repetitions")
    threads = value.get("threads", 4)
    batch_size = value.get("batchSize", 32)
    offline = value.get("offline", False)
    if type(threads) is not int or threads not in (1, 2, 4) or type(batch_size) is not int or batch_size not in (16, 32) or type(offline) is not bool:
        raise ValueError("invalid runtime options")
    if offline and (revision is None or not re.fullmatch(r"[0-9a-fA-F]{40}", revision)):
        raise ValueError("offline mode requires a commit revision")
    workloads = value.get("timingWorkloads", [])
    if not isinstance(workloads, list) or len(workloads) > MAX_RECORDS:
        raise ValueError("invalid workloads")
    batches = [value.get("texts")]
    ids = set()
    for workload in workloads:
        if not isinstance(workload, dict):
            raise ValueError("invalid workload")
        name = workload.get("id")
        if not isinstance(name, str) or not 1 <= len(name) <= 200 or name in ids:
            raise ValueError("invalid workload id")
        ids.add(name)
        batches.append(workload.get("texts"))
        if "newTexts" in workload:
            batches.append(workload["newTexts"])
    total = 0
    for batch in batches:
        if not isinstance(batch, list) or any(
                not isinstance(text, str) or len(text) > MAX_CHARS for text in batch):
            raise ValueError("invalid texts")
        total += len(batch)
    if total > MAX_RECORDS or not value["texts"]:
        raise ValueError("invalid text count")
    return {**value, "repetitions": repetitions, "timingWorkloads": workloads, "threads": threads, "batchSize": batch_size, "offline": offline}


def measured(fn):
    start = time.perf_counter()
    result = fn()
    return result, (time.perf_counter() - start) * 1000


def peak_rss_bytes(value, platform):
    return int(value if platform == "darwin" else value * 1024)


def experiment(request, torch, sentence_transformer, model_info):
    """Injected runtime keeps the self-test independent of third-party imports."""
    torch.set_num_threads(request["threads"])
    torch.set_num_interop_threads(1)

    def load():
        # Resolve before loading so moving refs cannot change the recorded model.
        revision = request["revision"] if request["offline"] else model_info(request["model"], revision=request.get("revision")).sha
        if not isinstance(revision, str) or not re.fullmatch(r"[0-9a-fA-F]{40}", revision):
            raise ValueError("model revision could not be resolved")
        model = sentence_transformer(
            request["model"], revision=revision, device="cpu", backend="torch",
            trust_remote_code=False, local_files_only=request["offline"],
        )
        return model, revision

    (model, revision), load_ms = measured(load)
    dimensions = model.get_sentence_embedding_dimension()
    if type(dimensions) is not int or dimensions <= 0:
        raise ValueError("invalid embedding dimensions")

    def encode(texts):
        if not texts:
            return []
        vectors = model.encode(
            texts, device="cpu", normalize_embeddings=True, convert_to_numpy=True,
            show_progress_bar=False, batch_size=request["batchSize"],
        ).tolist()
        if len(vectors) != len(texts) or any(
                len(vector) != dimensions or any(not math.isfinite(x) for x in vector)
                for vector in vectors):
            raise ValueError("invalid embeddings")
        return vectors

    lengths = [len(ids) for ids in model.tokenizer(request["texts"], truncation=False, padding=False)["input_ids"]]
    tokenization = {"maxSequenceLength": model.max_seq_length, "maxInputTokens": max(lengths),
        "truncatedInputCount": sum(length > model.max_seq_length for length in lengths)}
    vectors, encode_ms = measured(lambda: encode(request["texts"]))
    timings = []
    repetitions = request["repetitions"]
    for workload in request["timingWorkloads"]:
        texts = workload["texts"]
        first, first_ms = measured(lambda: encode(texts))
        # Each workload starts its own cache, independent of earlier workloads.
        cache = dict(zip(texts, first))
        timing = {
            "id": workload["id"], "firstEncodeMs": first_ms,
            "warmEncodeMs": [measured(lambda: encode(texts))[1] for _ in range(repetitions)],
        }
        lookup_texts = texts
        if "newTexts" in workload:
            new_texts = workload["newTexts"]
            missing = list(dict.fromkeys(text for text in new_texts if text not in cache))
            samples = []
            for _ in range(repetitions):
                # Repeat the same uncached delta, not a progressively populated cache.
                new_vectors, elapsed = measured(lambda: encode(missing))
                samples.append(elapsed)
            cache.update(zip(missing, new_vectors))
            timing["newOnlyEncodeMs"] = samples
            full_texts = list(dict.fromkeys(texts + new_texts))
            timing["fullWarmEncodeMs"] = [measured(lambda: encode(full_texts))[1] for _ in range(repetitions)]
            lookup_texts = texts + new_texts
        timing["cachedLookupMs"] = [
            measured(lambda: [cache[text] for text in lookup_texts])[1]
            for _ in range(repetitions)
        ]
        timings.append(timing)
    return {
        "model": request["model"], "revision": revision, "dimensions": dimensions,
        "loadMs": load_ms, "encodeMs": encode_ms, "vectors": vectors, "tokenization": tokenization,
        "timings": timings, "device": "cpu", "threads": torch.get_num_threads(), "batchSize": request["batchSize"], "offline": request["offline"],
        "timingNotes": {
            "firstEncodeMs": "first workload call on warm model, not cold process",
            "newOnlyEncodeMs": "repeated unique cache misses relative to workload texts",
            "fullWarmEncodeMs": "entire unique existing-plus-new batch encoded with a warm model, without a vector cache",
            "cachedLookupMs": "dict reads only; not end-to-end classification",
            "coldRequestMs": "importMs + loadMs + encodeMs; excludes process startup and JSON I/O",
        },
    }


@contextlib.contextmanager
def quiet_runtime():
    # Do not forward library diagnostics: they can contain URLs, tokens or text.
    sys.stdout.flush()
    sys.stderr.flush()
    saved = [os.dup(fd) for fd in (1, 2)]
    try:
        with open(os.devnull, "w") as sink:
            for fd in (1, 2):
                os.dup2(sink.fileno(), fd)
            try:
                yield
            finally:
                sys.stdout.flush()
                sys.stderr.flush()
    finally:
        for fd, original in zip((1, 2), saved):
            os.dup2(original, fd)
            os.close(original)


def run(request):
    os.environ.update({
        "HF_HUB_DISABLE_TELEMETRY": "1", "DO_NOT_TRACK": "1",
        "HF_DEBUG": "0", "HF_HUB_VERBOSITY": "error",
        "HF_HUB_DISABLE_PROGRESS_BARS": "1", "TRANSFORMERS_VERBOSITY": "error",
        "TOKENIZERS_PARALLELISM": "false", "OMP_NUM_THREADS": str(request["threads"]), "MKL_NUM_THREADS": str(request["threads"]),
    })
    if request["offline"]:
        os.environ["HF_HUB_OFFLINE"] = "1"
    with quiet_runtime():
        start = time.perf_counter()
        import torch
        from huggingface_hub import model_info
        from sentence_transformers import SentenceTransformer
        import_ms = (time.perf_counter() - start) * 1000
        result = experiment(request, torch, SentenceTransformer, model_info)
        result["importMs"] = import_ms
        result["coldRequestMs"] = import_ms + result["loadMs"] + result["encodeMs"]
        result["versions"] = {name: importlib.metadata.version(name) for name in (
            "sentence-transformers", "torch", "transformers", "huggingface-hub", "numpy",
        )}
        result["versions"]["python"] = sys.version.split()[0]
        result["memory"] = {"peakRssBytes": peak_rss_bytes(
            resource.getrusage(resource.RUSAGE_SELF).ru_maxrss, sys.platform)}
    return result


def self_test():
    from types import SimpleNamespace
    from unittest.mock import Mock

    request = validate_request({"model": MODELS[0], "texts": ["alpha", "alpha"],
        "timingWorkloads": [{"id": "delta", "texts": ["alpha", "beta"],
            "newTexts": ["beta", "gamma", "gamma"]},
            {"id": "empty", "texts": [], "newTexts": []},
            {"id": "plain", "texts": ["beta"]}]})
    calls = []

    class FakeModel:
        max_seq_length = 256
        def tokenizer(self, texts, **kwargs):
            return {"input_ids": [[1, 2] for _ in texts]}

        def get_sentence_embedding_dimension(self):
            return 2

        def encode(self, texts, **kwargs):
            assert kwargs == dict(device="cpu", normalize_embeddings=True,
                convert_to_numpy=True, show_progress_bar=False, batch_size=32)
            calls.append(list(texts))
            return SimpleNamespace(tolist=lambda: [[0.6, 0.8] for _ in texts])

    torch = Mock()
    torch.get_num_threads.return_value = 4
    factory = Mock(return_value=FakeModel())
    info = Mock(return_value=SimpleNamespace(sha="a" * 40))
    result = experiment(request, torch, factory, info)
    torch.set_num_threads.assert_called_once_with(4)
    torch.set_num_interop_threads.assert_called_once_with(1)
    info.assert_called_once_with(MODELS[0], revision=None)
    factory.assert_called_once_with(MODELS[0], revision="a" * 40, device="cpu",
        backend="torch", trust_remote_code=False, local_files_only=False)
    assert calls == [["alpha", "alpha"]] + [["alpha", "beta"]] * 6 + [["gamma"]] * 5 + [["alpha", "beta", "gamma"]] * 5 + [["beta"]] * 6
    assert result["vectors"] == [[0.6, 0.8], [0.6, 0.8]]
    for timing in result["timings"]:
        assert len(timing["warmEncodeMs"]) == len(timing["cachedLookupMs"]) == 5
        assert timing["firstEncodeMs"] >= 0
    assert len(result["timings"][0]["newOnlyEncodeMs"]) == 5
    assert len(result["timings"][0]["fullWarmEncodeMs"]) == 5
    assert "newOnlyEncodeMs" not in result["timings"][2]
    assert peak_rss_bytes(42, "darwin") == 42
    assert peak_rss_bytes(42, "linux") == 43008
    json.dumps(result, allow_nan=False)
    for vectors in ([[float("nan"), 0]], [[float("inf"), 0]], [[1]], []):
        bad = Mock()
        bad.get_sentence_embedding_dimension.return_value = 2
        bad.max_seq_length = 256
        bad.tokenizer.return_value = {"input_ids": [[1, 2]]}
        bad.encode.return_value.tolist.return_value = vectors
        try:
            experiment(validate_request({"model": MODELS[1], "texts": ["x"]}),
                torch, Mock(return_value=bad), info)
        except ValueError:
            pass
        else:
            raise AssertionError("accepted invalid embeddings")
    return {"ok": True}


def main():
    try:
        if sys.argv[1:] == ["--self-test"]:
            result = self_test()
        elif sys.argv[1:]:
            raise ValueError("unsupported arguments")
        else:
            raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
            if len(raw) > MAX_INPUT_BYTES:
                raise ValueError("request too large")
            request = validate_request(json.loads(raw))
            result = run(request)
        output = json.dumps(result, allow_nan=False, separators=(",", ":"))
    except Exception:
        # No exception messages or tracebacks: even dependency errors may leak auth.
        print("Embedding request failed; check input, dependencies and Hugging Face access.", file=sys.stderr)
        return 1
    print(output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
