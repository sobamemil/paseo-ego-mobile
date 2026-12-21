import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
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

test("corrupt owner files fail closed, refuse writes, and recover after repair", t => {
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
      assert.equal(owners.get(1), null);
      assert.equal(owners.getEntry(1), null);
      assert.equal(owners.getResumeAgentId(1), null);
      assert.equal(owners.isHealthy(), false);
      assert.equal(owners.revision, revision);
      assert.equal(readFileSync(filePath, "utf8"), invalid);
    }
  }
  writeFileSync(filePath, '{"1":"repaired"}');
  owners.syncFromDisk();
  assert.equal(owners.isHealthy(), true);
  assert.equal(owners.get(1), "repaired");
});

test("structured entries preserve resumeAgentId and serialize only when needed", t => {
  const { filePath, owners } = fixture(t);
  owners.set(5, "owner-agent", { resumeAgentId: "child-agent" });
  assert.equal(owners.get(5), "owner-agent");
  assert.deepEqual(owners.getEntry(5), {
    ownerAgentId: "owner-agent",
    resumeAgentId: "child-agent",
    archived: false,
  });
  assert.equal(owners.getResumeAgentId(5), "child-agent");
  assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")), {
    5: { ownerAgentId: "owner-agent", resumeAgentId: "child-agent", archived: false },
  });

  const reloaded = createSpaceOwnerStore({ filePath });
  assert.deepEqual(reloaded.getEntry(5), {
    ownerAgentId: "owner-agent",
    resumeAgentId: "child-agent",
    archived: false,
  });
  assert.equal(reloaded.getResumeAgentId(5), "child-agent");

  // Same resume agent as owner persists as the legacy string form.
  owners.set(6, "solo-agent", { resumeAgentId: "solo-agent" });
  assert.equal(JSON.parse(readFileSync(filePath, "utf8"))[6], "solo-agent");

  // Clearing removes the entry entirely.
  owners.set(5, null);
  assert.equal(owners.getEntry(5), null);
  assert.equal(owners.getResumeAgentId(5), null);
});

test("archiveAgent keeps tombstones and falls back subagent resume to the owner", t => {
  const { filePath, owners } = fixture(t);
  owners.set(1, "owner-1", { resumeAgentId: "child-1" });
  owners.set(2, "owner-2", { resumeAgentId: "child-2" });
  owners.set(3, "solo-3");

  // Archiving a subagent must not tombstone the space; resume falls back to owner.
  owners.archiveAgent("child-1");
  assert.equal(owners.get(1), "owner-1");
  assert.deepEqual(owners.getEntry(1), {
    ownerAgentId: "owner-1",
    resumeAgentId: "owner-1",
    archived: false,
  });
  assert.equal(owners.getResumeAgentId(1), "owner-1");

  // Archiving the owner creates a tombstone; get/getResumeAgentId hide it.
  owners.archiveAgent("owner-2");
  assert.equal(owners.get(2), null);
  assert.equal(owners.getResumeAgentId(2), null);
  assert.deepEqual(owners.getEntry(2), {
    ownerAgentId: "owner-2",
    resumeAgentId: "child-2",
    archived: true,
  });
  assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8"))[2], {
    ownerAgentId: "owner-2",
    resumeAgentId: "child-2",
    archived: true,
  });

  // Tombstones persist across reload and are only removed by prune/delete.
  const reloaded = createSpaceOwnerStore({ filePath });
  assert.equal(reloaded.getEntry(2)?.archived, true);
  assert.equal(reloaded.get(3), "solo-3");

  reloaded.prune(new Set([1, 3]));
  assert.equal(reloaded.getEntry(2), null);
  reloaded.delete(3);
  assert.equal(reloaded.getEntry(3), null);
  reloaded.delete(3);
  assert.equal(reloaded.getEntry(1)?.ownerAgentId, "owner-1");
});

test("legacy and structured records parse together and invalid records fail closed", t => {
  const { filePath, owners } = fixture(t);
  writeFileSync(filePath, JSON.stringify({
    1: "legacy-agent",
    2: { ownerAgentId: "structured-owner", resumeAgentId: "structured-child", archived: false },
    3: { ownerAgentId: "archived-owner", archived: true },
  }));
  owners.syncFromDisk();
  assert.equal(owners.isHealthy(), true);
  assert.deepEqual(owners.getEntry(1), {
    ownerAgentId: "legacy-agent",
    resumeAgentId: "legacy-agent",
    archived: false,
  });
  assert.equal(owners.getResumeAgentId(1), "legacy-agent");
  assert.deepEqual(owners.getEntry(2), {
    ownerAgentId: "structured-owner",
    resumeAgentId: "structured-child",
    archived: false,
  });
  assert.equal(owners.get(3), null);
  assert.equal(owners.getResumeAgentId(3), null);
  assert.deepEqual(owners.getEntry(3), {
    ownerAgentId: "archived-owner",
    resumeAgentId: "archived-owner",
    archived: true,
  });

  for (const invalid of ['{"4":{"ownerAgentId":42}}', '{"4":{"resumeAgentId":"x"}}', '{"4":{"ownerAgentId":"x","archived":"yes"}}']) {
    writeFileSync(filePath, invalid);
    assert.throws(() => owners.syncFromDisk(), { message: "Invalid space owner metadata" });
    assert.equal(owners.isHealthy(), false);
    assert.equal(owners.lastSyncFailed, true);
    assert.equal(owners.get(1), null);
    assert.equal(owners.getEntry(2), null);
    assert.equal(owners.getResumeAgentId(2), null);
  }
  writeFileSync(filePath, '{"1":"legacy-agent"}');
  owners.syncFromDisk();
  assert.equal(owners.isHealthy(), true);
  assert.equal(owners.lastSyncFailed, false);
  assert.equal(owners.get(1), "legacy-agent");
});

test("startup with malformed metadata reports unhealthy until repaired", t => {
  const { filePath } = fixture(t);
  writeFileSync(filePath, "{");
  const owners = createSpaceOwnerStore({ filePath });
  assert.equal(owners.isHealthy(), false);
  assert.equal(owners.lastSyncFailed, true);
  assert.equal(owners.get(1), null);
  writeFileSync(filePath, '{"1":"repaired"}');
  owners.syncFromDisk();
  assert.equal(owners.isHealthy(), true);
  assert.equal(owners.get(1), "repaired");
});

test("corrupt metadata hides previously active owners from every query", t => {
  const { filePath, owners } = fixture(t);
  owners.set(1, "owner-one", { resumeAgentId: "child-one" });
  owners.syncFromDisk();
  for (const malformed of ['{"1":', '["not","an","object"]']) {
    writeFileSync(filePath, malformed);
    assert.throws(() => owners.syncFromDisk(), { message: "Invalid space owner metadata" });
    assert.equal(owners.isHealthy(), false);
    assert.equal(owners.get(1), null);
    assert.equal(owners.getEntry(1), null);
    assert.equal(owners.getResumeAgentId(1), null);
  }
  writeFileSync(filePath, '{"1":{"ownerAgentId":"owner-one","resumeAgentId":"child-one"}}');
  owners.syncFromDisk();
  assert.equal(owners.isHealthy(), true);
  assert.equal(owners.get(1), "owner-one");
  assert.equal(owners.getResumeAgentId(1), "child-one");
});

test("disk read failures mark metadata unhealthy and hide stale owners", t => {
  const { filePath, owners } = fixture(t);
  owners.set(2, "owner-two");
  owners.syncFromDisk();
  rmSync(filePath);
  mkdirSync(filePath);
  assert.throws(() => owners.syncFromDisk(), { message: "Invalid space owner metadata" });
  assert.equal(owners.isHealthy(), false);
  assert.equal(owners.lastSyncFailed, true);
  assert.equal(owners.get(2), null);
  assert.equal(owners.getEntry(2), null);
  assert.equal(owners.getResumeAgentId(2), null);
});

test("archives requested during corrupt metadata are applied when disk recovers", t => {
  const { filePath, owners } = fixture(t);
  const original = JSON.stringify({
    1: "owner-root",
    2: { ownerAgentId: "owner-parent", resumeAgentId: "child-agent", archived: false },
    3: "owner-other",
  });
  writeFileSync(filePath, original);
  owners.syncFromDisk();

  writeFileSync(filePath, "{");
  assert.throws(() => owners.syncFromDisk(), { message: "Invalid space owner metadata" });
  assert.equal(owners.isHealthy(), false);

  owners.archiveAgent("owner-root");
  owners.archiveAgent("child-agent");
  assert.equal(owners.isHealthy(), false);

  // Repairing the file must apply pending archives before exposing owners.
  writeFileSync(filePath, original);
  owners.syncFromDisk();
  assert.equal(owners.isHealthy(), true);
  assert.equal(owners.get(1), null);
  assert.deepEqual(owners.getEntry(1), {
    ownerAgentId: "owner-root",
    resumeAgentId: "owner-root",
    archived: true,
  });
  assert.equal(owners.get(2), "owner-parent");
  assert.equal(owners.getResumeAgentId(2), "owner-parent");
  assert.deepEqual(owners.getEntry(2), {
    ownerAgentId: "owner-parent",
    resumeAgentId: "owner-parent",
    archived: false,
  });
  assert.equal(owners.get(3), "owner-other");
  assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")), {
    1: { ownerAgentId: "owner-root", resumeAgentId: "owner-root", archived: true },
    2: "owner-parent",
    3: "owner-other",
  });

  const reloaded = createSpaceOwnerStore({ filePath });
  assert.equal(reloaded.get(1), null);
  assert.equal(reloaded.getEntry(1)?.archived, true);
  assert.equal(reloaded.getResumeAgentId(2), "owner-parent");
});

test("save failure during archive keeps pending archive unhealthy until retry persists", t => {
  const { dir, filePath, owners } = fixture(t);
  owners.set(1, "owner-fail");
  owners.set(2, "owner-keep");
  const before = readFileSync(filePath, "utf8");
  try {
    chmodSync(dir, 0o500);
    owners.archiveAgent("owner-fail");

    assert.equal(owners.isHealthy(), false);
    assert.equal(owners.lastSyncFailed, true);
    assert.equal(owners.get(1), null);
    assert.equal(owners.getEntry(1), null);
    assert.equal(owners.isArchivedAgent("owner-fail"), true);
    assert.equal(readFileSync(filePath, "utf8"), before);

    // Another sync while saves still fail must keep the pending archive and stay unhealthy.
    owners.syncFromDisk();
    assert.equal(owners.isHealthy(), false);
    assert.equal(owners.isArchivedAgent("owner-fail"), true);
  } finally {
    chmodSync(dir, 0o700);
  }

  owners.syncFromDisk();
  assert.equal(owners.isHealthy(), true);
  assert.equal(owners.get(1), null);
  assert.deepEqual(owners.getEntry(1), {
    ownerAgentId: "owner-fail",
    resumeAgentId: "owner-fail",
    archived: true,
  });
  assert.equal(owners.get(2), "owner-keep");
  assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")), {
    1: { ownerAgentId: "owner-fail", resumeAgentId: "owner-fail", archived: true },
    2: "owner-keep",
  });
});

test("pending archive recovers cleanly when metadata disappears after corruption", t => {
  const { filePath, owners } = fixture(t);
  owners.set(1, "owner-missing");
  writeFileSync(filePath, "{");
  assert.throws(() => owners.syncFromDisk(), { message: "Invalid space owner metadata" });
  owners.archiveAgent("owner-missing");
  assert.equal(owners.isHealthy(), false);
  assert.equal(owners.isArchivedAgent("owner-missing"), true);

  rmSync(filePath);
  owners.syncFromDisk();
  assert.equal(owners.isHealthy(), true);
  assert.equal(owners.get(1), null);
  assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")), {});
  assert.equal(owners.isArchivedAgent("owner-missing"), true);
});
