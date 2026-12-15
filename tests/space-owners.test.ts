import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createSpaceOwnerStore } from "../server/space-owners";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ego-owners-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = join(dir, "space-owners.json");
  return { dir, filePath, owners: createSpaceOwnerStore({ filePath }) };
}

test("space owners persist by atomic replacement with private permissions and prune dead IDs", t => {
  const { dir, filePath, owners } = fixture(t);
  assert.equal(owners.get(1), null);
  owners.set(1, "alice");
  const initial = statSync(filePath);
  owners.set(2, "bob");
  assert.notEqual(initial.ino, statSync(filePath).ino);
  assert.equal(statSync(filePath).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ["space-owners.json"]);
  assert.equal(createSpaceOwnerStore({ filePath }).get(2), "bob");
  owners.prune(new Set([1]));
  assert.equal(owners.get(2), null);
  assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")), { 1: "alice" });
  owners.set(1, null);
  assert.equal(createSpaceOwnerStore({ filePath }).get(1), null);
});

test("mtime changes, external writes before set, and removal are picked up without restart", t => {
  const { filePath, owners } = fixture(t);
  owners.set(1, "a");
  owners.syncFromDisk();
  writeFileSync(filePath, '{"1":"b"}');
  utimesSync(filePath, 10, 10);
  owners.syncFromDisk();
  assert.equal(owners.get(1), "b");
  writeFileSync(filePath, '{"2":"c"}');
  owners.set(3, "d");
  assert.equal(owners.get(2), "c");
  rmSync(filePath);
  owners.syncFromDisk();
  assert.equal(owners.get(3), null);
});

test("incomplete CLI writes are never overwritten during prune", t => {
  const { filePath, owners } = fixture(t);
  owners.set(1, "a");
  writeFileSync(filePath, "{");
  assert.throws(() => owners.prune([]));
  assert.equal(readFileSync(filePath, "utf8"), "{");
  writeFileSync(filePath, '{"1":"b"}');
  owners.syncFromDisk();
  assert.equal(owners.get(1), "b");
});

test("corrupt owner files preserve known records, refuse writes, and recover after repair", t => {
  const { filePath, owners } = fixture(t);
  writeFileSync(filePath, '{"1":"known"}');
  owners.syncFromDisk();
  const revision = owners.revision;
  for (const invalid of ['{"1":incomplete', '{"1":false}', '[]']) {
    writeFileSync(filePath, invalid);
    for (const attempt of [
      () => owners.syncFromDisk(),
      () => owners.set(1, null),
      () => owners.prune([]),
    ]) {
      assert.throws(attempt, { message: "Invalid space owner metadata" });
      assert.equal(owners.get(1), "known");
      assert.equal(owners.revision, revision);
      assert.equal(readFileSync(filePath, "utf8"), invalid);
    }
  }
  writeFileSync(filePath, '{"1":"repaired"}');
  owners.syncFromDisk();
  assert.equal(owners.get(1), "repaired");
});
