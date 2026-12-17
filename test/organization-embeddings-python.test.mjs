import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test as nodeTest } from "node:test";

const script = fileURLToPath(new URL("../scripts/organization-embeddings.py", import.meta.url));
const python = process.env.PYTHON || "python3";
const pythonAvailable = spawnSync(python, ["--version"], { timeout: 5000 }).status === 0;
const test = (name, fn) => nodeTest(name, { skip: pythonAvailable ? false : "Python 3 unavailable: optional embedding-backend tests" }, fn);

function run(args, input = "") {
  // -S excludes site-packages; -I excludes user packages and PYTHONPATH.
  const result = spawnSync(python, ["-I", "-S", ...args], {
    input, encoding: "utf8", timeout: 30_000,
  });
  assert.ifError(result.error);
  return result;
}

function checkPython(source) {
  const result = run(["-c", `import runpy, sys\nm = runpy.run_path(sys.argv[1])\n${source}`, script]);
  assert.equal(result.status, 0, result.stderr);
  return result;
}

test("embedding backend stdlib self-test checks fake CPU encoder, cache deltas and timings", () => {
  const result = run([script, "--self-test"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.deepEqual(JSON.parse(result.stdout), { ok: true });
});

test("embedding input bounds and revisions are validated without importing model dependencies", () => {
  checkPython(`
validate = m['validate_request']
base = {'model': m['MODELS'][0], 'texts': ['synthetic']}
assert validate(base)['repetitions'] == 5
for model in m['MODELS']:
    assert validate({**base, 'model': model, 'revision': 'a' * 40})['revision'] == 'a' * 40
assert validate({**base, 'texts': ['x' * 8192] * m['MAX_RECORDS'], 'repetitions': 10})
assert validate({**base, 'revision': None, 'repetitions': 1})
invalid = [None, [], {}, {**base, 'model': '/tmp/model'},
    {**base, 'texts': []}, {**base, 'texts': 'not a list'},
    {**base, 'texts': [None]}, {**base, 'texts': ['x' * 8193]},
    {**base, 'texts': ['x'] * (m['MAX_RECORDS'] + 1)},
    *[{**base, 'repetitions': x} for x in (0, 11, True, 1.5, '5', None)],
    *[{**base, 'revision': x} for x in ('', 42, 'https://user:secret@host', 'x\\n')],
    {**base, 'timingWorkloads': None},
    {**base, 'timingWorkloads': [None]},
    {**base, 'timingWorkloads': [{'id': 'a', 'texts': ['x'] * m['MAX_RECORDS']}]},
    {**base, 'timingWorkloads': [{'id': 'a', 'texts': [], 'newTexts': [3]}]},
    {**base, 'timingWorkloads': [{'id': 'a', 'texts': []}] * 2},
    {**base, 'timingWorkloads': [{'id': '', 'texts': []}]},
]
for request in invalid:
    try:
        validate(request)
    except ValueError:
        pass
    else:
        raise AssertionError('accepted invalid request')
assert 'torch' not in sys.modules
assert 'sentence_transformers' not in sys.modules
`);
});

test("CLI rejects malformed input and missing dependencies with JSON-only stdout and safe stderr", () => {
  for (const input of ["not JSON secret-token", JSON.stringify({ model: "secret-token", texts: [] }),
    JSON.stringify({ model: "BAAI/bge-small-en-v1.5", texts: ["synthetic secret-token"] })]) {
    const result = run([script], input);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Embedding request failed;/);
    assert.doesNotMatch(result.stderr, /secret-token|Traceback/);
  }
});

test("library output is suppressed even on failure and file descriptors are restored", () => {
  const result = checkPython(`
import os
try:
    with m['quiet_runtime']():
        print('secret-buffered')
        print('secret-stderr', file=sys.stderr)
        os.write(1, b'secret-native')
        os.write(2, b'secret-native-error')
        raise RuntimeError('secret-exception')
except RuntimeError:
    pass
print('restored')
print('safe', file=sys.stderr)
`);
  assert.equal(result.stdout, "restored\n");
  assert.equal(result.stderr, "safe\n");
});

test("revision metadata is resolved before model loading; unresolved metadata never loads weights", () => {
  checkPython(`
from types import SimpleNamespace
from unittest.mock import Mock
request = m['validate_request']({'model': m['MODELS'][0], 'revision': 'parent-pin', 'texts': ['x']})
factory = Mock()
info = Mock(return_value=SimpleNamespace(sha=None))
try:
    m['experiment'](request, Mock(), factory, info)
except ValueError:
    pass
else:
    raise AssertionError('unresolved model loaded')
info.assert_called_once_with(request['model'], revision='parent-pin')
factory.assert_not_called()
`);
});

test("full runtime emits metadata, finite timings and telemetry settings using stdlib fakes", () => {
  const result = checkPython(`
import json, os
from types import SimpleNamespace
from unittest.mock import Mock, patch
model = Mock()
model.get_sentence_embedding_dimension.return_value = 2
model.max_seq_length = 256
model.tokenizer.return_value = {'input_ids': [[1, 2]]}
model.encode.return_value.tolist.return_value = [[0.6, 0.8]]
torch = Mock()
torch.get_num_threads.return_value = 4
modules = {
    'torch': torch,
    'huggingface_hub': SimpleNamespace(model_info=Mock(return_value=SimpleNamespace(sha='b' * 40))),
    'sentence_transformers': SimpleNamespace(SentenceTransformer=Mock(return_value=model)),
}
request = m['validate_request']({'model': m['MODELS'][1], 'texts': ['synthetic']})
with patch.dict(sys.modules, modules), patch('importlib.metadata.version', return_value='test'):
    result = m['run'](request)
assert result['revision'] == 'b' * 40
assert result['dimensions'] == 2
assert result['device'] == 'cpu' and result['threads'] == 4
assert result['coldRequestMs'] == result['importMs'] + result['loadMs'] + result['encodeMs']
assert all(result[key] >= 0 for key in ('importMs', 'loadMs', 'encodeMs'))
assert result['memory']['peakRssBytes'] > 0
assert result['versions']['sentence-transformers'] == 'test'
assert result['versions']['python']
assert os.environ['HF_HUB_DISABLE_TELEMETRY'] == '1'
assert os.environ['HF_DEBUG'] == '0'
assert os.environ['OMP_NUM_THREADS'] == '4'
print(json.dumps(result, allow_nan=False))
`);
  const output = JSON.parse(result.stdout);
  assert.deepEqual(output.vectors, [[0.6, 0.8]]);
  assert.deepEqual(output.timings, []);
  assert.equal(result.stderr, "");
});

test("offline CPU options need a pinned revision and bypass Hub lookup", () => {
  checkPython(`
from types import SimpleNamespace
from unittest.mock import Mock
validate = m['validate_request']
base = {'model': m['MODELS'][0], 'texts': ['synthetic'], 'revision': 'c' * 40, 'offline': True, 'threads': 2, 'batchSize': 16}
request = validate(base)
for change in ({'revision': 'main'}, {'revision': None}, {'offline': 1}, {'threads': True}, {'threads': 8}, {'batchSize': 100}):
    try:
        validate({**base, **change})
    except ValueError:
        pass
    else:
        raise AssertionError('invalid runtime options accepted')
model = Mock()
model.get_sentence_embedding_dimension.return_value = 2
model.max_seq_length = 2
model.tokenizer.return_value = {'input_ids': [[1, 2, 3]]}
model.encode.return_value.tolist.return_value = [[0.6, 0.8]]
factory = Mock(return_value=model)
info = Mock()
torch = Mock()
torch.get_num_threads.return_value = 2
result = m['experiment'](request, torch, factory, info)
info.assert_not_called()
torch.set_num_threads.assert_called_once_with(2)
assert factory.call_args.kwargs['local_files_only'] is True
assert model.encode.call_args.kwargs['batch_size'] == 16
assert result['tokenization']['truncatedInputCount'] == 1
assert result['offline'] is True
`);
});
