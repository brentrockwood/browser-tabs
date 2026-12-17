import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";

const VERSION = 1;

// Keys are hashed so the cache file never holds readable URLs or titles. It
// still reveals whether a known page was seen, so it lives in the private
// data directory alongside the credential.
export function classificationKey(fingerprint, item) {
  return createHash("sha256").update(JSON.stringify([fingerprint, item.url, item.title, item.search ?? null])).digest("base64url").slice(0, 32);
}

// Remembers model labels per page so a tab is classified once. With no path,
// the cache is in memory only (tests, or a data directory that cannot be
// written).
export function createClassificationCache({ path = null, maxEntries = 20_000, now = () => Date.now() } = {}) {
  let entries = new Map();
  let loading = path === null ? Promise.resolve() : null;
  let dirty = false;
  let saving = Promise.resolve();

  // Concurrent callers share one read, so none sees a half-loaded cache.
  function load() {
    loading ??= read();
    return loading;
  }

  async function read() {
    try {
      const parsed = JSON.parse(await readFile(path, "utf8"));
      if (parsed?.version === VERSION && parsed.entries && typeof parsed.entries === "object") {
        for (const [key, value] of Object.entries(parsed.entries)) {
          // Entries written while the read was in flight are newer; keep them.
          if (typeof value?.label === "string" && Number.isFinite(value.at) && !entries.has(key)) entries.set(key, { label: value.label, at: value.at });
        }
      }
    } catch {
      // Missing or corrupt: start empty; the next save replaces it.
    }
  }

  function evict() {
    if (entries.size <= maxEntries) return;
    const sorted = [...entries].sort((a, b) => a[1].at - b[1].at);
    entries = new Map(sorted.slice(sorted.length - maxEntries));
  }

  return {
    async get(key) {
      await load();
      const hit = entries.get(key);
      if (!hit) return undefined;
      hit.at = now();
      dirty = true;
      return hit.label;
    },
    async set(key, label) {
      await load();
      entries.set(key, { label, at: now() });
      dirty = true;
      evict();
    },
    async clear() {
      await load();
      entries = new Map();
      dirty = true;
      await this.save();
    },
    // Atomic replace; concurrent saves are serialized.
    save() {
      if (path === null || !dirty) return saving;
      dirty = false;
      const body = JSON.stringify({ version: VERSION, entries: Object.fromEntries(entries) });
      saving = saving.then(async () => {
        const temporary = `${path}.${randomUUID()}.tmp`;
        try {
          await mkdir(dirname(path), { recursive: true, mode: 0o700 });
          await writeFile(temporary, body, { mode: 0o600 });
          await rename(temporary, path);
        } catch {
          dirty = true;
          await unlink(temporary).catch(() => {});
        }
      });
      return saving;
    },
    get size() { return entries.size; },
  };
}
