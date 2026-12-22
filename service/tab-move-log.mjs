import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

// Appends manual tab moves to a JSON Lines file, one move per line, oldest
// first. The extension resends a move until it hears that it was saved, so a
// move whose ID is already in the file is skipped.
export function createTabMoveLog({ path }) {
  let savedIds;
  let queue = Promise.resolve();

  async function append(moves) {
    let separator = "";
    if (!savedIds) {
      const text = await readFile(path, "utf8").catch((error) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
      const ids = new Set();
      for (const line of text.split("\n")) {
        try {
          ids.add(JSON.parse(line).id);
        } catch {
          // Blank, edited by hand, or cut short by a crash.
        }
      }
      if (text && !text.endsWith("\n")) separator = "\n";
      savedIds = ids;
    }
    const fresh = moves.filter((move) => !savedIds.has(move.id));
    if (fresh.length === 0) return;
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try {
      await appendFile(path, separator + fresh.map((move) => `${JSON.stringify(move)}\n`).join(""), { mode: 0o600 });
    } catch (error) {
      savedIds = undefined; // part of it may have been written, so read the file again
      throw error;
    }
    for (const move of fresh) savedIds.add(move.id);
  }

  // One write at a time; rejects if the moves could not be saved.
  return function save(moves) {
    const result = queue.then(() => append(moves));
    queue = result.catch(() => {});
    return result;
  };
}
