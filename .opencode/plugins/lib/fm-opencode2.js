// Shared OpenCode 2 server-plugin adapters for Firstmate.
// OpenCode 2 calls setup(ctx), exposes event streams through ctx.event.subscribe,
// and exposes blocking tool hooks through ctx.tool.hook("execute.before", fn).

// Promise plugin setup returns a cleanup function to the host.
export function setupEventSubscription(ctx, handler, onCleanup) {
  const controller = new AbortController();
  const { signal } = controller;
  const cleanup = () => {
    if (signal.aborted) return;
    controller.abort();
    onCleanup?.();
  };
  void (async () => {
    try {
      const stream = await ctx.event.subscribe({ signal, onActivity() {} });
      for await (const event of stream) {
        if (signal.aborted) break;
        await handler(event, signal);
      }
    } catch {
      // OpenCode may interrupt the subscription while unloading the plugin.
    } finally {
      cleanup();
    }
  })();
  return cleanup;
}

function identifier(value) {
  return typeof value === "string" && value.length > 0;
}

function validLocation(location) {
  return identifier(location?.directory) &&
    (location.workspaceID === undefined || identifier(location.workspaceID));
}

export function sameLocation(left, right) {
  return validLocation(left) && validLocation(right) &&
    left.directory === right.directory && left.workspaceID === right.workspaceID;
}

export function createSessionScope(ctx, plugin) {
  const location = ctx?.location;
  if (!validLocation(location) || typeof ctx?.session?.get !== "function" || typeof ctx?.event?.subscribe !== "function") {
    console.warn(`Firstmate ${plugin}: OpenCode location, session lookup or event subscription unavailable; session effects disabled`);
    return null;
  }
  return {
    async classify(sessionID) {
      if (!identifier(sessionID)) return "unknown";
      try {
        const record = await ctx.session.get({ sessionID });
        if (!validLocation(record?.location)) return "unknown";
        if (!sameLocation(location, record.location)) return "foreign";
        if (record.parentID === undefined) return "root";
        return identifier(record.parentID) ? "child" : "unknown";
      } catch {
        return "unknown";
      }
    },
  };
}

// Independent plugin imports can come from different paths within one server.
const coordinatorKey = Symbol.for("firstmate.opencode2.watch-coordinators");
const coordinators = (globalThis[coordinatorKey] ??= new Map());
const locationKey = ({ directory, workspaceID }) => JSON.stringify([directory, workspaceID]);

export function registerWatchCoordinator(location, ensureArmed) {
  const key = locationKey(location);
  coordinators.set(key, ensureArmed);
  return () => {
    if (coordinators.get(key) === ensureArmed) coordinators.delete(key);
  };
}

export function watchCoordinator(location) {
  return coordinators.get(locationKey(location));
}

export function setupToolExecuteBefore(ctx, handler) {
  if (!ctx?.tool?.hook) return false;
  ctx.tool.hook("execute.before", async (event) => {
    await handler(event);
  });
  return true;
}

export function contextDirectory(ctx) {
  // OpenCode 2.0.x exposes the plugin's project as ctx.location.project.
  const directory = ctx?.location?.project?.directory;
  return typeof directory === "string" ? directory : "";
}

export function eventType(event) {
  return event?.type ?? event?.name ?? "";
}

export function eventProperties(event) {
  return event?.properties ?? event?.data ?? event ?? {};
}

export function eventSessionID(event) {
  const properties = event?.properties ?? event?.data ?? {};
  return properties.sessionID ??
    properties.sessionId ??
    properties.session?.id ??
    properties.info?.id ??
    properties.id ??
    "";
}

// Every terminal execution event ends a turn: an interrupted or failed turn
// must keep supervision exactly like a succeeded one. A server shutdown is not
// a turn end the session can act on.
const EXECUTION_ENDED = new Set([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

export function executionTerminated(event) {
  return EXECUTION_ENDED.has(eventType(event));
}

export function executionEnded(event) {
  return executionTerminated(event) && eventProperties(event).reason !== "shutdown";
}

// Each successful guard prompt exempts the next eligible terminal event for
// its own session. Native event IDs are handled separately from this state.
export function turnEndExemption() {
  const sessions = new Set();
  return {
    exempt: (sessionID) => sessions.add(sessionID),
    consume: (sessionID) => sessions.delete(sessionID),
  };
}

// OpenCode 2's execute.before event carries the model-visible tool name and
// its decoded input; only the shell tool runs a command line.
export function shellCommand(event) {
  if (event?.tool !== "shell") return "";
  const command = event.input?.command;
  return typeof command === "string" ? command : "";
}

export async function promptSession(ctx, client, sessionID, text) {
  if (ctx?.session?.prompt) {
    // The OpenCode 2.0.x plugin context takes a flat { sessionID, text }.
    await ctx.session.prompt({ sessionID, text });
    return;
  }
  if (client?.session?.promptAsync) {
    // The OpenCode 1 SDK client keys the prompt off path.id.
    await client.session.promptAsync({ path: { id: sessionID }, body: { parts: [{ type: "text", text }] } });
    return;
  }
  throw new Error("no OpenCode session prompt API is available");
}
