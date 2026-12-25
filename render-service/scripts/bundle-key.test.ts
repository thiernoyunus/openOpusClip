import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { sourceKey } from "../src/bundle.js";

test("bundle key is stable, and changes with any source or dependency change", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-key-"));
  try {
    fs.mkdirSync(path.join(root, "src/nested"), { recursive: true });
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.writeFileSync(path.join(root, "src/nested/a.ts"), "1");
    fs.writeFileSync(path.join(root, "node_modules/.package-lock.json"), "{}");
    const seen = [sourceKey(root)];
    assert.equal(sourceKey(root), seen[0]);

    fs.writeFileSync(path.join(root, "src/nested/a.ts"), "12");
    seen.push(sourceKey(root));
    fs.writeFileSync(path.join(root, "src/b.ts"), "");
    seen.push(sourceKey(root));
    fs.rmSync(path.join(root, "src/nested/a.ts"));
    seen.push(sourceKey(root));
    fs.writeFileSync(path.join(root, "node_modules/.package-lock.json"), "{ }");
    seen.push(sourceKey(root));
    assert.equal(new Set(seen).size, seen.length);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
