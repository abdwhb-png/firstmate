import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { encodeFirstmateOperationalInput } from "./lib/fm-operational-input.js";
import {
  contextDirectory, createSessionScope, eventSessionID, executionEnded,
  promptSession, setupEventSubscription, turnEndExemption, watchCoordinator,
} from "./lib/fm-opencode2.js";

const COORDINATOR_KEY = "__firstmateOpenCodeWatchArm";

function runProcess(command, args, input = "") {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", () => resolve({ code: 0, stdout: "", stderr: "" }));
    child.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
    // A child that exits before reading stdin makes this write fail with
    // EPIPE; an unhandled stdin error would crash the host process.
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });
}

async function resolveRoot(anchor) {
  if (!anchor) return "";
  const result = await runProcess("git", ["-C", anchor, "rev-parse", "--show-toplevel"]);
  const root = result.stdout.trim();
  if (result.code === 0 && root) return root;
  return resolvePath(anchor);
}

function resolvePath(anchor) {
  try {
    return realpathSync(anchor);
  } catch {
    return resolve(anchor);
  }
}

function runGuard(root) {
  if (!root) return Promise.resolve({ code: 0, stderr: "" });
  return runProcess(`${root}/bin/fm-turnend-guard.sh`, [], '{"stop_hook_active":false}');
}

async function letWatchArmRun(sessionID, client) {
  const coordinator = globalThis[COORDINATOR_KEY];
  if (!coordinator?.ensureArmed) return false;
  const status = await coordinator.ensureArmed(sessionID, client);
  return watchHandled(status);
}

function watchHandled(status) {
  return status === "armed" || status === "wake" || status === "failed";
}

export const FmPrimaryTurnendGuard = async ({ client, directory, worktree }) => {
  if (process.env.FM_TASK_ID) return {};
  const root = worktree ? resolvePath(worktree) : await resolveRoot(directory);
  const latch = turnEndExemption();

  return {
    event: async ({ event }) => {
      if (event.type !== "session.idle") return;

      const sessionID = event.properties?.sessionID;
      if (!sessionID) return;

      if (latch.consume(sessionID)) return;

      if (await letWatchArmRun(sessionID, client)) return;

      const result = await runGuard(root);
      if (result.code !== 2) return;

      try {
        const text = await encodeFirstmateOperationalInput(
          root,
          "turn-end-guard",
          "TURN WOULD END BLIND - supervision is off. " +
            "The watcher cycle is missing, failed, or unhealthy. Follow the harness recovery instruction below before ending the turn.\n\n" +
            result.stderr,
        );
        await client.session.promptAsync({
          path: { id: sessionID },
          body: {
            parts: [{ type: "text", text }],
          },
        });
        latch.exempt(sessionID);
      } catch {
        // Delivery failed: no follow-up was queued, so leave the session
        // unexempted and let its next terminal event run the guard again.
      }
    },
  };
};

function installTurnendGuard(ctx) {
  const scope = createSessionScope(ctx, "turn-end guard");
  if (!scope) return;
  let rootPromise;
  const exemption = turnEndExemption();
  const handledEvents = new Set();
  return setupEventSubscription(ctx, async (event, signal) => {
    if (!executionEnded(event)) return;
    const sessionID = eventSessionID(event);
    if (!sessionID || await scope.classify(sessionID) !== "root" || signal.aborted) return;

    // Duplicate deliveries must leave the exemption for the recovery turn.
    if (event.id) {
      if (handledEvents.has(event.id)) return;
      handledEvents.add(event.id);
      if (handledEvents.size > 1024) handledEvents.delete(handledEvents.values().next().value);
    }
    if (exemption.consume(sessionID)) return;

    const ensureArmed = watchCoordinator(ctx.location);
    if (ensureArmed && watchHandled(await ensureArmed(sessionID, signal))) return;
    if (signal.aborted) return;

    const root = await (rootPromise ??= resolveRoot(contextDirectory(ctx)));
    if (signal.aborted || await scope.classify(sessionID) !== "root" || signal.aborted) return;
    const result = await runGuard(root);
    if (result.code !== 2 || signal.aborted) return;

    try {
      const text = await encodeFirstmateOperationalInput(
        root,
        "turn-end-guard",
        "TURN WOULD END BLIND - supervision is off. " +
          "The watcher cycle is missing, failed, or unhealthy. Follow the harness recovery instruction below before ending the turn.\n\n" +
          result.stderr,
      );
      if (signal.aborted || await scope.classify(sessionID) !== "root" || signal.aborted) return;
      await promptSession(ctx, null, sessionID, text);
      if (!signal.aborted) exemption.exempt(sessionID);
    } catch {
      // Delivery failed, so the next eligible turn still checks supervision.
    }
  });
}

export default {
  id: "fm.primary.turnend-guard",
  server: FmPrimaryTurnendGuard,
  setup(ctx) {
    if (process.env.FM_TASK_ID) return;
    return installTurnendGuard(ctx);
  },
};
