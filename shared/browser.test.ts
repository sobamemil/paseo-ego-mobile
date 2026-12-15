import assert from "node:assert/strict";
import test from "node:test";
import en from "../client/locales/en.json";
import ko from "../client/locales/ko.json";
import { applyFocus, initialDrawer, keyboardTypes, selectBannerSpace } from "./browser";
import { EgoFocusedInputSchema, EgoSummaryEventSchema, egoInputRpc } from "./contracts";

test("locale keys match and both product titles use Ego Mobile", () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(ko).sort());
  assert.equal(en.title, "Ego Mobile");
  assert.equal(ko.title, en.title);
  assert.equal(en.settings, "Ego Mobile Settings");
  assert.equal(ko.settings, "Ego Mobile 설정");
});

test("only the first waiting space for this exact, nonempty agent can appear in chat", () => {
  const owners = [undefined, null, "", "other", "agent", "agent"];
  const summary = EgoSummaryEventSchema.parse({
    type: "summary", available: true, waitingCount: owners.length, totalSpaces: owners.length,
    waitingSpaces: owners.map((ownerAgentId, id) => ({ id, ownerAgentId, name: "Space", recentTabTitles: [] })),
  });
  for (const agent of [undefined, null, "", " ", "missing", "Agent"]) {
    assert.equal(selectBannerSpace(summary, agent), null);
  }
  assert.equal(selectBannerSpace(null, "agent"), null);
  assert.equal(selectBannerSpace(summary, "agent")?.id, 4);
  assert.equal(selectBannerSpace(summary, "other")?.id, 3);
});

test("focus metadata strips extra fields and defaults to text", () => {
  const result = egoInputRpc.output.parse({
    ok: true, reason: null, focusedInput: { editable: true, value: "never-return" },
  });
  assert.deepEqual(result.focusedInput, { editable: true, inputType: "text" });
});

test("editable taps open and mask, empty automatic drawers close, manual drawers and drafts stay", () => {
  const password = EgoFocusedInputSchema.parse({ editable: true, inputType: "password", placeholder: "PIN" });
  const email = EgoFocusedInputSchema.parse({ editable: true, inputType: "email" });
  const outside = EgoFocusedInputSchema.parse({ editable: false });
  const open = applyFocus(initialDrawer, password);
  assert.equal(open.mode, "auto");
  assert.equal(open.masked, true);
  assert.equal(open.field?.placeholder, "PIN");
  assert.equal(applyFocus(open, email).masked, false);
  assert.equal(keyboardTypes[email.inputType], "email-address");
  assert.deepEqual(applyFocus(open, outside), initialDrawer);
  const manualOutside = applyFocus({ ...open, mode: "manual" }, outside);
  assert.equal(manualOutside.mode, "manual");
  assert.equal(manualOutside.field, null);
  assert.equal(manualOutside.masked, false, "clears masked when leaving password field with empty text");
  const draft = { ...open, text: "draft" };
  assert.deepEqual(applyFocus(draft, outside), draft);
  assert.equal(applyFocus(draft, email).masked, true);
});
