import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildAgentResumeMessage,
  createAgentResumer,
  shouldResumeAfterControlRelease,
  shouldResumeAfterFormSubmit,
  type AgentResumePaseoApi,
} from "../server/agent-resume";
import { createSpaceOwnerStore } from "../server/space-owners";
import { EgoMobileSettingsSchema, type EgoMobileSettings } from "../shared/settings";

interface FakeAgentState {
  id: string;
  status: "idle" | "running" | "initializing" | "error" | "closed";
  archivedAt?: string | null;
  internal?: boolean;
  background?: boolean;
  providerUnavailable?: boolean;
  activeTurn?: { turnId: string; startedAt: string | null } | null;
  pendingPermissions?: Array<{ requestId: string }>;
}

function createFakePaseo(
  agents: Record<string, FakeAgentState>,
  options: {
    refreshDelayMs?: number;
    sendError?: Error | null;
  } = {},
) {
  const sent: Array<{ agentId: string; text: string; options: unknown }> = [];
  const refreshed: string[] = [];

  const paseo = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() {
            refreshed.push(agentId);
            if (options.refreshDelayMs) {
              await new Promise((resolve) => setTimeout(resolve, options.refreshDelayMs));
            }
            const agent = agents[agentId];
            return agent ? { agent, project: null } : null;
          },
          async send(text: string, sendOptions?: unknown) {
            if (options.sendError) {
              throw options.sendError;
            }
            sent.push({ agentId, text, options: sendOptions });
          },
        };
      },
    },
  } as unknown as AgentResumePaseoApi;

  return { paseo, sent, refreshed };
}

test("shouldResumeAfterControlRelease only triggers for explicit Done releases returning ownership to agent", () => {
  // Positive arm: explicit hand_to_agent Done release with verified agent ownership.
  assert.equal(
    shouldResumeAfterControlRelease(
      { action: "release", releaseMode: "hand_to_agent" },
      { ok: true, ownership: "agent" },
    ),
    true,
  );

  // Negative arms: Back/unmount (undefined/restore), keep_user, take, failed release, or non-agent ownership.
  assert.equal(
    shouldResumeAfterControlRelease({ action: "release" }, { ok: true, ownership: "agent" }),
    false,
  );
  assert.equal(
    shouldResumeAfterControlRelease(
      { action: "release", releaseMode: "restore" },
      { ok: true, ownership: "agentDelegatedToUser" },
    ),
    false,
  );
  assert.equal(
    shouldResumeAfterControlRelease(
      { action: "release", releaseMode: "keep_user" },
      { ok: true, ownership: "user" },
    ),
    false,
  );
  assert.equal(
    shouldResumeAfterControlRelease(
      { action: "release", releaseMode: "hand_to_agent" },
      { ok: true, ownership: "user" },
    ),
    false,
  );
  assert.equal(
    shouldResumeAfterControlRelease(
      { action: "release", releaseMode: "hand_to_agent" },
      { ok: false, ownership: "agent" },
    ),
    false,
  );
  assert.equal(
    shouldResumeAfterControlRelease(
      { action: "take", releaseMode: "hand_to_agent" },
      { ok: true, ownership: "agent" },
    ),
    false,
  );
});

test("shouldResumeAfterFormSubmit only triggers for completed inline Quick Fill submissions", () => {
  // Positive arm: inline submit that succeeded, submitted, and left the auth form.
  assert.equal(
    shouldResumeAfterFormSubmit(
      { mode: "inline" },
      { ok: true, submitted: true, completed: true },
    ),
    true,
  );

  // Negative arms: controlled screen submit, failed login, 2FA/stayed (completed=false), not submitted.
  assert.equal(
    shouldResumeAfterFormSubmit(
      { mode: "controlled" },
      { ok: true, submitted: true, completed: true },
    ),
    false,
  );
  assert.equal(
    shouldResumeAfterFormSubmit(
      { mode: "inline" },
      { ok: true, submitted: true, completed: false },
    ),
    false,
  );
  assert.equal(
    shouldResumeAfterFormSubmit(
      { mode: "inline" },
      { ok: true, submitted: true },
    ),
    false,
  );
  assert.equal(
    shouldResumeAfterFormSubmit(
      { mode: "inline" },
      { ok: false, submitted: false, completed: true },
    ),
    false,
  );
  assert.equal(
    shouldResumeAfterFormSubmit(
      { mode: "inline" },
      { ok: true, submitted: false, completed: true },
    ),
    false,
  );
});

test("createAgentResumer wakes an idle bound agent, deduplicates bursts, and resets on a new handoff", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ego-resume-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const owners = createSpaceOwnerStore({ filePath: join(dir, "owners.json") });
  owners.set(42, "agent-idle");

  let clock = 10_000;
  let currentSettings: EgoMobileSettings = EgoMobileSettingsSchema.parse({ autoResumeAgent: true });
  const resumer = createAgentResumer({
    owners,
    settings: () => currentSettings,
    now: () => clock,
    dedupWindowMs: 10_000,
  });

  const { paseo, sent } = createFakePaseo({
    "agent-idle": { id: "agent-idle", status: "idle" },
  });

  // 1. First completion resumes the idle agent with queue activeTurnBehavior.
  const first = await resumer.resume(42, "inline_quick_fill", paseo);
  assert.deepEqual(first, { resumed: true, agentId: "agent-idle" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].agentId, "agent-idle");
  assert.equal(sent[0].text, buildAgentResumeMessage(42, "inline_quick_fill"));
  assert.deepEqual(sent[0].options, { activeTurnBehavior: "queue" });

  // 2. Immediate repeat within dedupWindowMs is suppressed.
  clock += 2_000;
  const dup = await resumer.resume(42, "live_screen_done", paseo);
  assert.deepEqual(dup, { resumed: false, agentId: "agent-idle", reason: "duplicate" });
  assert.equal(sent.length, 1);

  // 3. A fresh waiting handoff clears the dedup window so a rapid second sign-in still resumes.
  resumer.resetSpace(42);
  const secondHandoff = await resumer.resume(42, "live_screen_done", paseo);
  assert.deepEqual(secondHandoff, { resumed: true, agentId: "agent-idle" });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].text, buildAgentResumeMessage(42, "live_screen_done"));

  // 4. After dedupWindowMs elapses, resume works again.
  clock += 10_000;
  const afterWindow = await resumer.resume(42, "inline_quick_fill", paseo);
  assert.deepEqual(afterWindow, { resumed: true, agentId: "agent-idle" });
  assert.equal(sent.length, 3);

  // 5. Disabled setting skips cleanly without touching paseo.
  currentSettings = EgoMobileSettingsSchema.parse({ autoResumeAgent: false });
  clock += 20_000;
  const disabled = await resumer.resume(42, "live_screen_done", paseo);
  assert.deepEqual(disabled, { resumed: false, agentId: null, reason: "disabled" });
  assert.equal(sent.length, 3);
});

test("createAgentResumer guards against unbound, busy, archived, closed, internal, unavailable, concurrent, and disposed states", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ego-resume-guards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const owners = createSpaceOwnerStore({ filePath: join(dir, "owners.json") });
  const settings = () => EgoMobileSettingsSchema.parse({ autoResumeAgent: true });
  let clock = 50_000;
  const resumer = createAgentResumer({ owners, settings, now: () => clock });

  const { paseo, sent } = createFakePaseo({
    "agent-running": { id: "agent-running", status: "running" },
    "agent-init": { id: "agent-init", status: "initializing" },
    "agent-active-turn": { id: "agent-active-turn", status: "idle", activeTurn: { turnId: "t1", startedAt: null } },
    "agent-permission": { id: "agent-permission", status: "idle", pendingPermissions: [{ requestId: "p1" }] },
    "agent-archived": { id: "agent-archived", status: "idle", archivedAt: "2026-12-15T12:00:00Z" },
    "agent-internal": { id: "agent-internal", status: "idle", internal: true },
    "agent-background": { id: "agent-background", status: "idle", background: true },
    "agent-closed": { id: "agent-closed", status: "closed" },
    "agent-unavail": { id: "agent-unavail", status: "idle", providerUnavailable: true },
    "agent-error-idle": { id: "agent-error-idle", status: "error" },
  });

  // Unbound space skips with no_owner.
  assert.deepEqual(await resumer.resume(999, "live_screen_done", paseo), {
    resumed: false, agentId: null, reason: "no_owner",
  });

  const cases: Array<[number, string, string]> = [
    [1, "agent-running", "busy"],
    [2, "agent-init", "busy"],
    [3, "agent-active-turn", "busy"],
    [4, "agent-permission", "busy"],
    [5, "agent-archived", "archived"],
    [6, "agent-internal", "internal"],
    [13, "agent-background", "internal"],
    [7, "agent-closed", "closed"],
    [8, "agent-unavail", "provider_unavailable"],
    [9, "agent-missing", "agent_unavailable"],
  ];
  for (const [spaceId, agentId, expectedReason] of cases) {
    owners.set(spaceId, agentId);
    const outcome = await resumer.resume(spaceId, "inline_quick_fill", paseo);
    assert.deepEqual(outcome, { resumed: false, agentId, reason: expectedReason }, `${agentId} -> ${expectedReason}`);
  }
  assert.equal(sent.length, 0, "no guarded state may ever call send()");

  // Concurrent double-click triggers only one send() via in-flight lock.
  owners.set(10, "agent-slow");
  const slow = createFakePaseo(
    { "agent-slow": { id: "agent-slow", status: "idle" } },
    { refreshDelayMs: 30 },
  );
  const [r1, r2] = await Promise.all([
    resumer.resume(10, "live_screen_done", slow.paseo),
    resumer.resume(10, "live_screen_done", slow.paseo),
  ]);
  assert.equal(slow.sent.length, 1);
  assert.deepEqual([r1.resumed, r2.resumed].sort(), [false, true]);
  assert.equal(r1.resumed ? r2.reason : r1.reason, "in_flight");

  // Send failure returns send_failed without poisoning the dedup window.
  owners.set(11, "agent-flaky");
  const failing = createFakePaseo(
    { "agent-flaky": { id: "agent-flaky", status: "idle" } },
    { sendError: new Error("daemon busy") },
  );
  assert.deepEqual(await resumer.resume(11, "live_screen_done", failing.paseo), {
    resumed: false, agentId: "agent-flaky", reason: "send_failed",
  });
  const recovered = createFakePaseo({ "agent-flaky": { id: "agent-flaky", status: "idle" } });
  assert.deepEqual(await resumer.resume(11, "live_screen_done", recovered.paseo), {
    resumed: true, agentId: "agent-flaky",
  });

  // Error-status idle agent can still be resumed cleanly.
  owners.set(12, "agent-error-idle");
  assert.deepEqual(await resumer.resume(12, "live_screen_done", paseo), {
    resumed: true, agentId: "agent-error-idle",
  });

  // Disposed resumer refuses further sends.
  clock += 20_000;
  resumer.dispose();
  assert.deepEqual(await resumer.resume(12, "live_screen_done", paseo), {
    resumed: false, agentId: null, reason: "disposed",
  });
});
