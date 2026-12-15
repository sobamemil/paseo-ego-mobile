import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export { normalizeNavigationUrl, type NavigationResult } from "./navigation";

// ---------------------------------------------------------------------------
// Domain schemas
// ---------------------------------------------------------------------------

export const EgoOwnershipSchema = z.enum(["agent", "agentDelegatedToUser", "user"]);
export type EgoOwnership = z.infer<typeof EgoOwnershipSchema>;

export const EgoQualitySchema = z.enum(["low", "medium", "high"]);
export type EgoQuality = z.infer<typeof EgoQualitySchema>;

export const EgoEmulationPresetSchema = z.enum(["desktop", "mobile"]);
export type EgoEmulationPreset = z.infer<typeof EgoEmulationPresetSchema>;

export const EgoProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type EgoProfile = z.infer<typeof EgoProfileSchema>;

export const EgoTaskSpaceSchema = z.object({
  id: z.number(),
  name: z.string(),
  ownership: EgoOwnershipSchema,
  ownerAgentId: z.string().nullable().optional(),
  profileId: z.string().nullable().optional(),
  profileName: z.string().nullable().optional(),
  recentTabTitles: z.array(z.string()).default([]),
  pinned: z.boolean().optional(),
});
export type EgoTaskSpace = z.infer<typeof EgoTaskSpaceSchema>;

export const SpaceListSchema = z.object({ spaces: z.array(EgoTaskSpaceSchema) });

export const EgoTabSchema = z.object({
  targetId: z.string(),
  title: z.string(),
  url: z.string(),
  active: z.boolean().optional(),
  openedBy: z.string().nullable().optional(),
});
export type EgoTab = z.infer<typeof EgoTabSchema>;

export const EgoDialogSchema = z.object({
  kind: z.enum(["alert", "confirm", "prompt"]),
  message: z.string(),
  defaultValue: z.string().nullable().optional(),
});
export type EgoDialog = z.infer<typeof EgoDialogSchema>;

// ---------------------------------------------------------------------------
// RPC contracts
// ---------------------------------------------------------------------------

export const egoStatusRpc = defineRpc({
  name: "ego.status",
  input: z.object({}),
  output: z.object({
    available: z.boolean(),
    version: z.string().nullable(),
    nodeVersion: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

export const egoSpaceCreateRpc = defineRpc({
  name: "ego.space.create",
  input: z.object({
    agentId: z.string().optional(),
    profileId: z.string().optional(),
    name: z.string().optional(),
  }),
  output: z.object({ space: EgoTaskSpaceSchema }),
});

export const egoSpaceOwnerRpc = defineRpc({
  name: "ego.space.owner",
  input: z.object({ spaceId: z.number(), agentId: z.string().nullable() }),
  output: z.object({ ok: z.boolean() }),
});

export const egoSpaceControlRpc = defineRpc({
  name: "ego.space.control",
  input: z.object({
    spaceId: z.number(),
    action: z.enum(["take", "release"]),
    releaseMode: z.enum(["restore", "hand_to_agent", "keep_user"]).optional(),
  }),
  output: z.object({ ok: z.boolean(), ownership: EgoOwnershipSchema }),
});

export const egoSpaceCloseRpc = defineRpc({
  name: "ego.space.close",
  input: z.object({ spaceId: z.number() }),
  output: z.object({ ok: z.boolean() }),
});

export const egoTabsListRpc = defineRpc({
  name: "ego.tabs.list",
  input: z.object({ spaceId: z.number() }),
  output: z.object({
    tabs: z.array(EgoTabSchema),
    activeTargetId: z.string().nullable(),
  }),
});

export const egoTabActionRpc = defineRpc({
  name: "ego.tab.action",
  input: z.object({
    spaceId: z.number(),
    action: z.enum(["create", "activate", "close"]),
    targetId: z.string().optional(),
    url: z.string().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    targetId: z.string().nullable(),
    tabs: z.array(EgoTabSchema),
    activeTargetId: z.string().nullable(),
  }),
});

export const egoNavigateRpc = defineRpc({
  name: "ego.navigate",
  input: z.object({
    spaceId: z.number(),
    targetId: z.string(),
    action: z.enum(["goto", "back", "forward", "reload"]),
    url: z.string().optional(),
  }),
  output: z.object({ ok: z.boolean(), reason: z.string().nullable() }),
});

export const EgoInputEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("tap"),
    x: z.number(),
    y: z.number(),
    clickCount: z.number().int().min(1).max(2).default(1),
  }),
  z.object({ kind: z.literal("doubleTap"), x: z.number(), y: z.number() }),
  z.object({ kind: z.literal("rightClick"), x: z.number(), y: z.number() }),
  z.object({ kind: z.literal("wheel"), deltaX: z.number(), deltaY: z.number() }),
  z.object({ kind: z.literal("insertText"), text: z.string() }),
  z.object({ kind: z.literal("keyPress"), key: z.string() }),
  z.object({
    kind: z.literal("dialog"),
    action: z.enum(["accept", "dismiss"]),
    promptText: z.string().optional(),
  }),
]);
export type EgoInputEvent = z.infer<typeof EgoInputEventSchema>;

export const EgoFocusedInputSchema = z.object({
  editable: z.boolean(),
  inputType: z.enum(["text", "password", "email", "url", "number", "search", "tel"]).default("text"),
  placeholder: z.string().nullable().optional(),
});
export type EgoFocusedInput = z.infer<typeof EgoFocusedInputSchema>;

export const egoInputRpc = defineRpc({
  name: "ego.input",
  input: z.object({
    spaceId: z.number(),
    targetId: z.string(),
    event: EgoInputEventSchema,
  }),
  output: z.object({
    ok: z.boolean(),
    reason: z.string().nullable(),
    focusedInput: EgoFocusedInputSchema.nullable().optional(),
  }),
});

export const egoEmulationRpc = defineRpc({
  name: "ego.emulation",
  input: z.object({
    spaceId: z.number(),
    targetId: z.string().optional(),
    preset: EgoEmulationPresetSchema,
  }),
  output: z.object({ ok: z.boolean(), preset: EgoEmulationPresetSchema }),
});

// ---------------------------------------------------------------------------
// Subscription contracts
// ---------------------------------------------------------------------------

export const egoStreamInputSchema = z.object({
  spaceId: z.number(),
  targetId: z.string(),
  quality: EgoQualitySchema,
  maxWidth: z.number().int().positive().max(4096).optional(),
  maxHeight: z.number().int().positive().max(4096).optional(),
});

export const EgoStreamEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("frame"),
    sequence: z.number(),
    mimeType: z.string(),
    dataBase64: z.string(),
    width: z.number(),
    height: z.number(),
    capturedAt: z.number(),
  }),
  z.object({
    type: z.literal("state"),
    url: z.string(),
    title: z.string(),
    canGoBack: z.boolean(),
    canGoForward: z.boolean(),
    tabs: z.array(EgoTabSchema),
    activeTargetId: z.string().nullable(),
    dialog: EgoDialogSchema.nullable(),
    emulation: EgoEmulationPresetSchema.nullable(),
    controlled: z.boolean(),
    ownership: EgoOwnershipSchema.nullable(),
  }),
  z.object({
    type: z.literal("error"),
    code: z.string(),
    message: z.string(),
  }),
]);
export type EgoStreamEvent = z.infer<typeof EgoStreamEventSchema>;

export const egoStreamSubscription = defineSubscription({
  name: "ego.stream",
  input: egoStreamInputSchema,
  event: EgoStreamEventSchema,
});

export const EgoSummaryEventSchema = z.object({
  type: z.literal("summary"),
  available: z.boolean(),
  waitingCount: z.number(),
  totalSpaces: z.number(),
  waitingSpaces: z.array(z.object({
    id: z.number(),
    name: z.string(),
    recentTabTitles: z.array(z.string()),
    ownerAgentId: z.string().nullable().optional(),
  })),
  spaces: z.array(EgoTaskSpaceSchema).default([]),
});
export type EgoSummaryEvent = z.infer<typeof EgoSummaryEventSchema>;

export const egoSummarySubscription = defineSubscription({
  name: "ego.summary",
  input: z.object({}),
  event: EgoSummaryEventSchema,
});
