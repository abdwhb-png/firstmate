import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { eventStream } from "./opencode-v2-test-stream.mjs";

const [path, state, id, ...events] = process.argv.slice(2);
const plugin = (await import(pathToFileURL(path))).default;
const directory = realpathSync(join(dirname(path), "../.."));
const location = { directory };
const record = join(state, id + ".busy-state");
const marker = join(state, id + ".turn-ended");
let moved = false;
async function get({ sessionID }) {
  await new Promise((resolve) => setImmediate(resolve));
  return { location: sessionID === "foreign" || (sessionID === "moving" && moved)
    ? { directory: join(directory, "subdir") }
    : location };
}
function setup(location) {
  const bus = eventStream();
  let subscribed = false;
  const cleanup = plugin.setup({
    location,
    session: { get },
    event: { subscribe(options) { subscribed = true; return bus.subscribe(options); } },
  });
  return { emit: (event) => subscribed ? bus.emit(event) : undefined, cleanup };
}
const worker = setup(location);
if (events.length) {
  // OpenCode delivers the burst without waiting on state writes or lookups.
  await Promise.all(events.map((event) => worker.emit(JSON.parse(event))));
} else {
  const unrelated = setup({ ...location, workspaceID: "different-workspace" });
  const inherited = setup({ directory: join(directory, "subdir") });
  const status = () => readFileSync(record, "utf8");
  const initial = status();
  const emit = (host, type, sessionID) => host.emit({ type, data: { sessionID } });
  const start = (host, id) => emit(host, "session.execution.started", id);
  const end = (host, id) => emit(host, "session.execution.succeeded", id);
  rmSync(marker, { force: true });
  await start(unrelated, "own");
  await start(inherited, "foreign");
  await start(worker, "foreign");
  await end(worker, "foreign");
  assert.equal(status(), initial, "foreign activity must not write or claim the worker latch");
  assert.equal(existsSync(marker), false, "foreign terminal events must never notify the watcher");

  await start(worker, "moving");
  assert.match(status(), / state=busy source=opencode-plugin event=session-execution-started /);
  moved = true;
  await emit(worker, "session.moved", "moving");
  assert.match(status(), / state=unknown source=opencode-plugin event=session-moved /);
  assert.match(status(), new RegExp(" gen=" + initial.match(/ gen=([^ ]+)/)[1] + " "));
  assert.equal(existsSync(marker), false, "a move is not a turn notification");
  await Promise.all([start(worker, "own"), end(worker, "own")]);
  assert.match(status(), / state=idle source=opencode-plugin event=session-execution-succeeded /);
  assert.equal(Number(status().match(/ seq=(\d+)/)[1]), Number(initial.match(/ seq=(\d+)/)[1]) + 4);
  assert.ok(existsSync(marker), "a new owned session can latch and notify after move-out");
}
worker.cleanup?.();
