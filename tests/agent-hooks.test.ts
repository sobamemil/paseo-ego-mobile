import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import test from "node:test";
import {
  applyAgentOpenHook,
  BIND_SPACE_SYSTEM_PROMPT,
  BIND_SPACE_TOOL_NAME,
  createBindSpaceTool,
  registerAgentHooks,
} from "../server/agent-hooks";
import { createSpaceOwnerStore } from "../server/space-owners";
import { EgoMobileSettingsSchema } from "../shared/settings";

function makeOpenRequest(
  overrides: Partial<PluginHookRequests["agent.open.before"]> = {},
): PluginHookRequests["agent.open.before"] {
  return {
    agentId: "agent-123",
    workspaceId: "ws-1",
    provider: "claude",
    cwd: "/tmp/repo",
    reason: "create",
    purpose: "interactive",
    title: "Demo",
    background: false,
    labels: {},
    metadata: {},
    appendSystemPrompt: [],
    tools: [],
    env: { EXISTING: "1" },
    mcpServers: {},
    ...overrides,
  };
}

test("applyAgentOpenHook attaches env, bind tool, and prompt note across all providers", () => {
  const dir = mkdtempSync(join(tmpdir(), "ego-hooks-"));
  const owners = createSpaceOwnerStore({ filePath: join(dir, "owners.json") });
  const settings = () => EgoMobileSettingsSchema.parse({ enableAgentBindingHook: true });

  try {
    for (const provider of ["claude", "codex", "gemini", "opencode", "custom-provider"]) {
      const request = makeOpenRequest({ provider, agentId: `agent-${provider}` });
      const result = applyAgentOpenHook(request, { owners, settings });
      assert.ok(result);
      assert.equal(result.env.EXISTING, "1");
      assert.equal(result.env.PASEO_EGO_MOBILE_AGENT_ID, `agent-${provider}`);
      assert.equal(result.tools.some((tool) => tool.name === BIND_SPACE_TOOL_NAME), true);
      assert.equal(result.appendSystemPrompt?.includes(BIND_SPACE_SYSTEM_PROMPT), true);
    }

    // Background agents and disabled setting return undefined without mutating request.
    assert.equal(
      applyAgentOpenHook(makeOpenRequest({ background: true }), { owners, settings }),
      undefined,
    );
    assert.equal(
      applyAgentOpenHook(makeOpenRequest(), {
        owners,
        settings: () => EgoMobileSettingsSchema.parse({ enableAgentBindingHook: false }),
      }),
      undefined,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ego_mobile_bind_space tool binds space ownership and agent.archive.after cleans it up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ego-hooks-archive-"));
  const owners = createSpaceOwnerStore({ filePath: join(dir, "owners.json") });
  const settings = () => EgoMobileSettingsSchema.parse({});
  let polled = 0;

  try {
    const tool = createBindSpaceTool({
      owners,
      settings,
      onOwnershipChanged: () => {
        polled += 1;
      },
    });
    const output = await tool.execute(
      { spaceId: 42 },
      {
        agent: {
          id: "agent-abc",
          workspaceId: "ws-1",
          parentAgentId: null,
          provider: "codex",
          cwd: "/tmp",
          title: null,
          background: false,
          metadata: {},
        },
        paseo: {} as never,
        signal: new AbortController().signal,
      },
    );
    assert.equal(owners.get(42), "agent-abc");
    assert.equal(polled, 1);
    assert.match(output.text ?? "", /42/);

    // Register via server.addHook and trigger agent.archive.after.
    const registered = new Map<string, (payload: unknown, context: unknown) => Promise<unknown>>();
    const fakeServer: Pick<PluginServerContext, "addHook"> = {
      addHook(name, handler) {
        registered.set(name, handler as (payload: unknown, context: unknown) => Promise<unknown>);
        return () => registered.delete(name);
      },
    };

    const fakeToolContext: Parameters<typeof tool.execute>[1] = {
      agent: {
        id: "agent-abc",
        workspaceId: "ws-1",
        parentAgentId: null,
        provider: "codex",
        cwd: "/tmp",
        title: null,
        background: false,
        metadata: {},
      },
      paseo: new Proxy({}, { get: () => undefined }) as Parameters<typeof tool.execute>[1]["paseo"],
      signal: new AbortController().signal,
    };
    void fakeToolContext;

    owners.set(7, "agent-abc");
    owners.set(9, "agent-other");
    const unregister = registerAgentHooks(fakeServer, {
      owners,
      settings,
      onOwnershipChanged: () => {
        polled += 1;
      },
    });
    assert.equal(registered.has("agent.open.before"), true);
    assert.equal(registered.has("agent.archive.after"), true);

    const archiveHandler = registered.get("agent.archive.after")!;
    await archiveHandler(
      {
        agent: {
          id: "agent-abc",
          workspaceId: "ws-1",
          parentAgentId: null,
          provider: "codex",
          cwd: "/tmp",
          title: null,
          background: false,
          metadata: {},
        },
        archivedAt: new Date().toISOString(),
      },
      {},
    );
    assert.equal(owners.get(42), null);
    assert.equal(owners.get(7), null);
    assert.equal(owners.get(9), "agent-other");
    unregister();
    assert.equal(registered.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
