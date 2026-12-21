import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

type AgentOpenCapabilities = {
  readonly appendSystemPrompt?: boolean;
  readonly tools?: boolean;
  readonly disabledTools?: readonly string[];
};

type AgentOpenRequest = PluginHookRequests["agent.open.before"] & {
  readonly capabilities?: AgentOpenCapabilities;
};

function makeOpenRequest(overrides: Partial<AgentOpenRequest> = {}): AgentOpenRequest {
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
    capabilities: { appendSystemPrompt: true, tools: true },
    env: { EXISTING: "1" },
    mcpServers: {},
    ...overrides,
  };
}

function makeToolContext(
  agentOverrides: Record<string, unknown>,
  snapshots: Record<string, { agent: Record<string, unknown> } | null>,
  refreshed: string[],
): Parameters<ReturnType<typeof createBindSpaceTool>["execute"]>[1] {
  const paseo = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() {
            refreshed.push(agentId);
            return snapshots[agentId] ?? null;
          },
        };
      },
    },
  };
  return {
    agent: {
      id: "child-agent",
      workspaceId: "ws-1",
      parentAgentId: null,
      provider: "codex",
      cwd: "/tmp",
      title: null,
      background: false,
      metadata: {},
      ...agentOverrides,
    },
    paseo,
    signal: new AbortController().signal,
  } as unknown as Parameters<ReturnType<typeof createBindSpaceTool>["execute"]>[1];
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

test("applyAgentOpenHook defaults omitted host capabilities to enabled", () => {
  const dir = mkdtempSync(join(tmpdir(), "ego-hooks-capabilities-omitted-"));
  const owners = createSpaceOwnerStore({ filePath: join(dir, "owners.json") });
  const settings = () => EgoMobileSettingsSchema.parse({ enableAgentBindingHook: true });
  try {
    const { capabilities: _ignored, ...withoutCapabilities } = makeOpenRequest();
    for (const request of [withoutCapabilities, makeOpenRequest({ capabilities: {} })]) {
      const result = applyAgentOpenHook(request, { owners, settings });
      assert.ok(result);
      assert.equal(result.env.PASEO_EGO_MOBILE_AGENT_ID, "agent-123");
      assert.equal(result.tools.some((tool) => tool.name === BIND_SPACE_TOOL_NAME), true);
      assert.equal(result.appendSystemPrompt?.includes(BIND_SPACE_SYSTEM_PROMPT), true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("applyAgentOpenHook suppresses the bind tool and prompt when disabledTools blocks it", () => {
  const dir = mkdtempSync(join(tmpdir(), "ego-hooks-capabilities-disabled-"));
  const owners = createSpaceOwnerStore({ filePath: join(dir, "owners.json") });
  const settings = () => EgoMobileSettingsSchema.parse({ enableAgentBindingHook: true });
  try {
    const blocked = applyAgentOpenHook(
      makeOpenRequest({ capabilities: { disabledTools: [BIND_SPACE_TOOL_NAME] } }),
      { owners, settings },
    );
    assert.ok(blocked);
    assert.equal(blocked.tools.some((tool) => tool.name === BIND_SPACE_TOOL_NAME), false);
    assert.equal(blocked.appendSystemPrompt?.includes(BIND_SPACE_SYSTEM_PROMPT), false);

    const otherBlocked = applyAgentOpenHook(
      makeOpenRequest({ capabilities: { disabledTools: ["some_other_tool"] } }),
      { owners, settings },
    );
    assert.ok(otherBlocked);
    assert.equal(otherBlocked.tools.some((tool) => tool.name === BIND_SPACE_TOOL_NAME), true);
    assert.equal(otherBlocked.appendSystemPrompt?.includes(BIND_SPACE_SYSTEM_PROMPT), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("applyAgentOpenHook honors explicit tools and appendSystemPrompt capability opt-outs", () => {
  const dir = mkdtempSync(join(tmpdir(), "ego-hooks-capabilities-optout-"));
  const owners = createSpaceOwnerStore({ filePath: join(dir, "owners.json") });
  const settings = () => EgoMobileSettingsSchema.parse({ enableAgentBindingHook: true });
  try {
    const disabledBoth = applyAgentOpenHook(
      makeOpenRequest({ capabilities: { tools: false, appendSystemPrompt: false } }),
      { owners, settings },
    );
    assert.ok(disabledBoth);
    assert.equal(disabledBoth.tools.some((tool) => tool.name === BIND_SPACE_TOOL_NAME), false);
    assert.equal(disabledBoth.appendSystemPrompt?.includes(BIND_SPACE_SYSTEM_PROMPT), false);

    const toolsOnly = applyAgentOpenHook(
      makeOpenRequest({ capabilities: { tools: true, appendSystemPrompt: false } }),
      { owners, settings },
    );
    assert.ok(toolsOnly);
    assert.equal(toolsOnly.tools.some((tool) => tool.name === BIND_SPACE_TOOL_NAME), true);
    assert.equal(toolsOnly.appendSystemPrompt?.includes(BIND_SPACE_SYSTEM_PROMPT), false);

    const promptOnly = applyAgentOpenHook(
      makeOpenRequest({ capabilities: { tools: false, appendSystemPrompt: true } }),
      { owners, settings },
    );
    assert.ok(promptOnly);
    assert.equal(promptOnly.tools.some((tool) => tool.name === BIND_SPACE_TOOL_NAME), false);
    assert.equal(promptOnly.appendSystemPrompt?.includes(BIND_SPACE_SYSTEM_PROMPT), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bind tool resolves the root owner through parentAgentId and ancestor labels", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ego-hooks-parents-"));
  const owners = createSpaceOwnerStore({ filePath: join(dir, "owners.json") });
  const tool = createBindSpaceTool({
    owners,
    settings: () => EgoMobileSettingsSchema.parse({}),
  });
  try {
    const directRefreshed: string[] = [];
    await tool.execute(
      { spaceId: 1 },
      makeToolContext(
        { id: "child-direct", parentAgentId: "root-direct" },
        { "root-direct": { agent: { id: "root-direct", parentAgentId: null, labels: {} } } },
        directRefreshed,
      ),
    );
    assert.deepEqual(directRefreshed, ["root-direct"]);
    assert.equal(owners.get(1), "root-direct");
    assert.deepEqual(owners.getEntry(1), {
      ownerAgentId: "root-direct",
      resumeAgentId: "child-direct",
      archived: false,
    });
    assert.equal(owners.getResumeAgentId(1), "child-direct");

    const labelRefreshed: string[] = [];
    await tool.execute(
      { spaceId: 2 },
      makeToolContext(
        { id: "child-labels", parentAgentId: "middle-agent" },
        {
          "middle-agent": {
            agent: { id: "middle-agent", parentAgentId: null, labels: { "paseo.parent-agent-id": "root-label" } },
          },
          "root-label": { agent: { id: "root-label", parentAgentId: null, labels: {} } },
        },
        labelRefreshed,
      ),
    );
    assert.deepEqual(labelRefreshed, ["middle-agent", "root-label"]);
    assert.equal(owners.get(2), "root-label");
    assert.equal(owners.getResumeAgentId(2), "child-labels");

    const contextLabelRefreshed: string[] = [];
    await tool.execute(
      { spaceId: 3 },
      makeToolContext(
        { id: "child-context-label", parentAgentId: null, labels: { "paseo.parent-agent-id": "root-context-label" } },
        { "root-context-label": { agent: { id: "root-context-label", parentAgentId: null, labels: {} } } },
        contextLabelRefreshed,
      ),
    );
    assert.deepEqual(contextLabelRefreshed, ["root-context-label"]);
    assert.equal(owners.get(3), "root-context-label");
    assert.equal(owners.getResumeAgentId(3), "child-context-label");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bind tool stops on refresh failures, missing links, cycles, and max depth", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ego-hooks-fallback-"));
  const owners = createSpaceOwnerStore({ filePath: join(dir, "owners.json") });
  const tool = createBindSpaceTool({
    owners,
    settings: () => EgoMobileSettingsSchema.parse({}),
  });
  try {
    const failingRefreshed: string[] = [];
    const failingPaseo = {
      agents: {
        ref(agentId: string) {
          return {
            async refresh() {
              failingRefreshed.push(agentId);
              throw new Error("daemon unavailable");
            },
          };
        },
      },
    };
    await tool.execute(
      { spaceId: 10 },
      {
        agent: {
          id: "child-failing",
          workspaceId: "ws-1",
          parentAgentId: "root-failing",
          provider: "codex",
          cwd: "/tmp",
          title: null,
          background: false,
          metadata: {},
        },
        paseo: failingPaseo,
        signal: new AbortController().signal,
      } as unknown as Parameters<typeof tool.execute>[1],
    );
    assert.deepEqual(failingRefreshed, ["root-failing"]);
    assert.equal(owners.get(10), "root-failing");
    assert.equal(owners.getResumeAgentId(10), "child-failing");

    const cycleRefreshed: string[] = [];
    await tool.execute(
      { spaceId: 11 },
      makeToolContext(
        { id: "child-cycle", parentAgentId: "a" },
        {
          a: { agent: { id: "a", labels: { "paseo.parent-agent-id": "b" } } },
          b: { agent: { id: "b", labels: { "paseo.parent-agent-id": "a" } } },
        },
        cycleRefreshed,
      ),
    );
    assert.deepEqual(cycleRefreshed, ["a", "b"]);
    assert.equal(owners.get(11), "b");
    assert.equal(owners.getResumeAgentId(11), "child-cycle");

    const chainSnapshots: Record<string, { agent: Record<string, unknown> }> = {};
    for (let index = 1; index <= 12; index++) {
      chainSnapshots[`p${index}`] = {
        agent: {
          id: `p${index}`,
          labels: index < 12 ? { "paseo.parent-agent-id": `p${index + 1}` } : {},
        },
      };
    }
    const depthRefreshed: string[] = [];
    await tool.execute(
      { spaceId: 12 },
      makeToolContext({ id: "child-depth", parentAgentId: "p1" }, chainSnapshots, depthRefreshed),
    );
    assert.equal(depthRefreshed.length, 10);
    assert.deepEqual(depthRefreshed, ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9", "p10"]);
    assert.equal(owners.get(12), "p10");
    assert.equal(owners.getResumeAgentId(12), "child-depth");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bind tool aborts without overwriting when the context agent or root is archived mid-resolution", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ego-hooks-archive-race-"));
  const owners = createSpaceOwnerStore({ filePath: join(dir, "owners.json") });
  let changed = 0;
  const tool = createBindSpaceTool({
    owners,
    settings: () => EgoMobileSettingsSchema.parse({}),
    onOwnershipChanged: () => {
      changed += 1;
    },
  });
  function contextWithRefresh(
    agentId: string,
    parentAgentId: string | null,
    refresh: () => Promise<{ agent: Record<string, unknown> }>,
  ): Parameters<typeof tool.execute>[1] {
    return {
      agent: {
        id: agentId,
        workspaceId: "ws-1",
        parentAgentId,
        provider: "codex",
        cwd: "/tmp",
        title: null,
        background: false,
        metadata: {},
      },
      paseo: { agents: { ref: () => ({ refresh }) } },
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof tool.execute>[1];
  }
  try {
    owners.set(50, "root-race");
    const rootContext = contextWithRefresh("child-race", "root-race", async () => {
      owners.archiveAgent("root-race");
      return { agent: { id: "root-race", parentAgentId: null, labels: {} } };
    });
    const rootOutput = await tool.execute({ spaceId: 51 }, rootContext);
    assert.equal(rootOutput.isError, true);
    assert.equal(owners.get(51), null);
    assert.equal(owners.getEntry(51), null);
    assert.equal(owners.getEntry(50)?.archived, true);

    owners.set(60, "child-race");
    const childContext = contextWithRefresh("child-race", "root-race", async () => {
      owners.archiveAgent("child-race");
      return { agent: { id: "root-race", parentAgentId: null, labels: {} } };
    });
    const childOutput = await tool.execute({ spaceId: 61 }, childContext);
    assert.equal(childOutput.isError, true);
    assert.equal(owners.get(61), null);
    assert.equal(owners.getEntry(61), null);
    assert.equal(owners.getEntry(60)?.archived, true);
    assert.equal(changed, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bind tool does not overwrite a space reassigned while resolving the root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ego-hooks-reassign-race-"));
  const owners = createSpaceOwnerStore({ filePath: join(dir, "owners.json") });
  let changed = 0;
  const tool = createBindSpaceTool({
    owners,
    settings: () => EgoMobileSettingsSchema.parse({}),
    onOwnershipChanged: () => {
      changed += 1;
    },
  });
  try {
    owners.set(70, "original-owner");
    const context = {
      agent: {
        id: "child-race",
        workspaceId: "ws-1",
        parentAgentId: "root-race",
        provider: "codex",
        cwd: "/tmp",
        title: null,
        background: false,
        metadata: {},
      },
      paseo: {
        agents: {
          ref: () => ({
            async refresh() {
              owners.set(70, "newer-owner", { resumeAgentId: "newer-child" });
              return { agent: { id: "root-race", parentAgentId: null, labels: {} } };
            },
          }),
        },
      },
      signal: new AbortController().signal,
    } as unknown as Parameters<typeof tool.execute>[1];
    const output = await tool.execute({ spaceId: 70 }, context);
    assert.equal(output.isError, true);
    assert.equal(owners.get(70), "newer-owner");
    assert.deepEqual(owners.getEntry(70), {
      ownerAgentId: "newer-owner",
      resumeAgentId: "newer-child",
      archived: false,
    });
    assert.equal(changed, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent.archive.after keeps pending cleanup across corrupt metadata and applies it on recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ego-hooks-archive-corrupt-"));
  const filePath = join(dir, "owners.json");
  const owners = createSpaceOwnerStore({ filePath });
  const settings = () => EgoMobileSettingsSchema.parse({});

  try {
    const registered = new Map<string, (payload: unknown, context: unknown) => Promise<unknown>>();
    const fakeServer: Pick<PluginServerContext, "addHook"> = {
      addHook(name, handler) {
        registered.set(name, handler as (payload: unknown, context: unknown) => Promise<unknown>);
        return () => registered.delete(name);
      },
    };
    const unregister = registerAgentHooks(fakeServer, { owners, settings });
    try {
      owners.set(5, "agent-corrupt");
      const healthy = readFileSync(filePath, "utf8");
      writeFileSync(filePath, "{");
      const archiveHandler = registered.get("agent.archive.after")!;
      await archiveHandler({ agent: { id: "agent-corrupt" } }, {});
      assert.equal(owners.isHealthy(), false);
      assert.equal(owners.getEntry(5), null);

      writeFileSync(filePath, healthy);
      owners.syncFromDisk();
      assert.equal(owners.isHealthy(), true);
      assert.equal(owners.get(5), null);
      assert.deepEqual(owners.getEntry(5), {
        ownerAgentId: "agent-corrupt",
        resumeAgentId: "agent-corrupt",
        archived: true,
      });
      assert.equal(createSpaceOwnerStore({ filePath }).getEntry(5)?.archived, true);
    } finally {
      unregister();
    }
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
    owners.set(8, "owner-other", { resumeAgentId: "agent-abc" });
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
    assert.equal(owners.getEntry(42)?.archived, true);
    assert.equal(owners.get(7), null);
    assert.equal(owners.getEntry(7)?.archived, true);
    assert.equal(owners.get(8), "owner-other");
    assert.equal(owners.getEntry(8)?.archived, false);
    assert.equal(owners.getResumeAgentId(8), "owner-other");
    assert.equal(owners.get(9), "agent-other");
    unregister();
    assert.equal(registered.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
