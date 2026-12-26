// Embedded in the worker by buildWorkerScript. Runs inside ego-browser nodejs.
export const spaceRoutes = String.raw`
      if (method === "GET" && pathname === "/spaces") {
        const result = await ego.listTaskSpaces();
        // Only authoritative snapshots may trigger pruning of persistent owners.
        if (!Array.isArray(result?.taskSpaces) || ownershipCode(result)) {
          sendJson(res, 502, { error: "space list unavailable" });
          return;
        }
        const spaces = result.taskSpaces.map((space) => {
          const id = Number(space.id);
          const rawOwnership = String(space.ownership || "agent");
          const ownership = peekingSpaces.has(id) && rawOwnership === "agent"
            ? "agentDelegatedToUser"
            : rawOwnership;
          return {
            id,
            name: String(space.name || ""),
            ownership,
            profileId: space.profileId == null ? null : String(space.profileId),
            profileName: space.profileName == null ? null : String(space.profileName),
            recentTabTitles: Array.isArray(space.recentTabTitles)
              ? space.recentTabTitles.map(String) : [],
            pinned: Boolean(space.pinned),
          };
        });
        knownWaitingSpaces = spaces.some((space) => space.ownership === "agentDelegatedToUser");
        sendJson(res, 200, { spaces });
        return;
      }
      if (method === "GET" && pathname === "/profiles") {
        const result = await ego.listProfiles();
        const list = Array.isArray(result) ? result
          : (result && Array.isArray(result.profiles)) ? result.profiles : [];
        sendJson(res, 200, {
          profiles: list.map((profile) => ({
            id: String(profile.id),
            name: typeof profile.name === "string" ? profile.name.trim() : "",
          })),
        });
        return;
      }
      if (method === "GET" && pathname === "/tabs") {
        const spaceId = parseSpaceId(url.searchParams.get("spaceId"));
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        const result = await withSpace(spaceId, () => withEgoCursor(spaceId, async () => {
          await ego.useTaskSpace(spaceId);
          return ego.listTabs();
        }));
        const tabs = normalizeTabs(result);
        sendJson(res, 200, {
          tabs,
          activeTargetId: (tabs.find((tab) => tab.active) || {}).targetId || null,
        });
        return;
      }
      if (method === "POST" && pathname === "/space/create") {
        const body = await readBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { error: "invalid space create" });
          return;
        }
        const name = String(body.name || ("Ego Mobile " + new Date().toISOString()));
        const profileId = typeof body.profileId === "string" ? body.profileId.trim() : "";
        const result = profileId
          ? await ego.createTaskSpace(name, profileId)
          : await ego.createTaskSpace(name);
        const code = ownershipCode(result);
        if (code) { sendJson(res, 409, { error: code }); return; }
        const id = parseSpaceId(result && (result.id ?? result.spaceId));
        if (id === null) { sendJson(res, 502, { error: "createTaskSpace returned no space id" }); return; }
        sendJson(res, 200, { space: {
          id,
          name: (result && result.name) ? String(result.name) : name,
          ownership: "agent",
          recentTabTitles: [],
        } });
        return;
      }
      if (method === "POST" && pathname === "/space/control") {
        const body = await readBody(req);
        const spaceId = parseSpaceId(body.spaceId);
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        const action = String(body.action || "");
        const releaseMode = String(body.releaseMode || "restore");
        if (action === "take") {
          clearInputLane(spaceId);
          const outcome = await withSpace(spaceId, async () => {
            const space = await findSpace(spaceId);
            const ownership = space ? String(space.ownership || "agent") : "agent";
            if (!originalOwnerships.has(spaceId)) {
              originalOwnerships.set(spaceId, ownership);
            }
            const result = await withEgoCursor(spaceId, async () => {
              let actionResult = null;
              if (ownership === "agentDelegatedToUser") {
                actionResult = await ego.takeOverTaskSpace(spaceId);
              } else if (ownership === "user") {
                actionResult = await ego.claimTaskSpace(spaceId);
              }
              if (ownershipCode(actionResult)) return actionResult;
              try {
                await ego.setAgentTaskState("Ego Mobile");
              } catch (err) {
                void err;
              }
              return actionResult;
            });
            const code = ownershipCode(result);
            if (code) return { status: 409, body: { error: code } };
            return { status: 200, body: { ok: true, ownership: "agent" } };
          });
          sendJson(res, outcome.status, outcome.body);
          return;
        }
        if (action === "release") {
          clearInputLane(spaceId);
          const outcome = await withSpace(spaceId, async () => {
            await clearSpaceEmulationsUnlocked(spaceId);
            const space = await findSpace(spaceId);
            const currentOwnership = space && typeof space.ownership === "string" ? space.ownership : "";
            const original = originalOwnerships.get(spaceId) ?? currentOwnership;
            const result = await withEgoCursor(spaceId, async () => {
              if (releaseMode === "restore" && original === "agentDelegatedToUser") {
                return await ego.handOffTaskSpace(spaceId);
              }
              if (releaseMode === "keep_user" || original === "user") {
                return await ego.completeTaskSpace(spaceId);
              }
              if (releaseMode === "hand_to_agent" || original === "agent") {
                if (currentOwnership === "agentDelegatedToUser") {
                  return await ego.takeOverTaskSpace(spaceId);
                }
                return null;
              }
              return await ego.handOffTaskSpace(spaceId);
            });
            const code = ownershipCode(result);
            if (code && code !== "EGO_TASK_SPACE_NOT_FOUND") {
              return { status: 409, body: { error: code } };
            }
            originalOwnerships.delete(spaceId);
            const updated = await findSpace(spaceId);
            const verifiedOwnership = updated ? String(updated.ownership || "agent") : "agent";
            return { status: 200, body: { ok: true, ownership: verifiedOwnership } };
          });
          sendJson(res, outcome.status, outcome.body);
          return;
        }
        sendJson(res, 400, { error: "bad action" });
        return;
      }
      if (method === "POST" && pathname === "/space/close") {
        const body = await readBody(req);
        const spaceId = parseSpaceId(body.spaceId);
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        await Promise.all(
          [...streams.keys()]
            .filter((key) => key.indexOf(spaceId + ":") === 0)
            .map((key) => stopStream(key)),
        );
        const clearSpaceDialogs = () => {
          for (const key of [...openDialogs.keys()]) {
            if (key.startsWith(spaceId + ":")) openDialogs.delete(key);
          }
        };
        clearSpaceDialogs();
        clearInputLane(spaceId);
        const result = await withSpace(spaceId, async () => {
          clearSpaceDialogs();
          await clearSpaceEmulationsUnlocked(spaceId);
          originalOwnerships.delete(spaceId);
          return ego.closeTaskSpace(spaceId);
        });
        const code = ownershipCode(result);
        // G10: a missing space on close is success, not failure.
        sendJson(res, 200, { ok: !code || code === "EGO_TASK_SPACE_NOT_FOUND" });
        return;
      }
      if (method === "POST" && pathname === "/tab/create") {
        const body = await readBody(req);
        const spaceId = parseSpaceId(body.spaceId);
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        const urlArg = body.url ? String(body.url) : undefined;
        const result = await withSpace(spaceId, () => withEgoCursor(spaceId, async () => {
          await ego.useTaskSpace(spaceId);
          return urlArg === undefined ? ego.createTab() : ego.createTab(urlArg);
        }));
        const targetId = String((result && result.targetId) || "");
        sendJson(res, 200, { targetId: targetId || null });
        return;
      }
      if (method === "POST" && pathname === "/tab/action") {
        const body = await readBody(req);
        const spaceId = parseSpaceId(body.spaceId);
        const targetId = parseTargetId(body.targetId);
        if (spaceId === null) { sendJson(res, 400, { error: "invalid spaceId" }); return; }
        if (targetId === null) { sendJson(res, 400, { error: "invalid targetId" }); return; }
        const action = String(body.action || "");
        clearInputLane(spaceId);
        const tabs = await withSpace(spaceId, async () => {
          if (action === "activate") {
            await bestEffortCdp(sendCDP(
              spaceId, "Target.activateTarget", { targetId }, undefined, CONTROL_CDP_TIMEOUT_MS,
            ));
          } else if (action === "close") {
            await bestEffortCdp(sendCDP(
              spaceId, "Target.closeTarget", { targetId }, undefined, CONTROL_CDP_TIMEOUT_MS,
            ));
            for (const key of [...streams.keys()]) {
              if (key === spaceId + ":" + targetId) await stopStream(key);
            }
            activeEmulations.delete(spaceId + ":" + targetId);
            openDialogs.delete(spaceId + ":" + targetId);
          }
          return withEgoCursor(spaceId, async () => {
            await ego.useTaskSpace(spaceId);
            return normalizeTabs(await ego.listTabs());
          });
        });
        sendJson(res, 200, {
          tabs,
          activeTargetId: (tabs.find((tab) => tab.active) || {}).targetId || null,
        });
        return;
      }
`;
