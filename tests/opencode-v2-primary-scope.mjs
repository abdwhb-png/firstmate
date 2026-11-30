import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import guard from "../.opencode/plugins/fm-primary-turnend-guard.js";
import nudge from "../.opencode/plugins/fm-primary-sessionstart-nudge.js";
import watcher from "../.opencode/plugins/fm-primary-watch-arm.js";
import { eventStream } from "./opencode-v2-test-stream.mjs";

const root = resolve(process.argv[2]);
const bin = join(root, "bin");
const location = { directory: root };
const log = join(root, "effects");
mkdirSync(bin, { recursive: true });
assert.equal(spawnSync("git", ["init", "-q", root]).status, 0);
mkdirSync(join(root, "state"));
writeFileSync(join(root, "state/.lock"), String(process.pid));
writeFileSync(join(root, "AGENTS.md"), "");
mkdirSync(join(root, "config"));
writeFileSync(join(root, "config/x-mode.env"), "");
for (const [script, body] of Object.entries({
  "fm-turnend-guard.sh": 'printf "guard\\n" >> "$FM_SCOPE_LOG"; printf "watcher unhealthy\\n" >&2; exit 2',
  "fm-sessionstart-nudge.sh": 'printf "nudge\\n" >> "$FM_SCOPE_LOG"; printf "startup nudge\\n"',
  "fm-watch-arm.sh": 'printf "arm\\n" >> "$FM_SCOPE_LOG"; printf "watcher: attached\\n"; exec sleep 15',
})) {
  const path = join(bin, script);
  writeFileSync(path, '#!/usr/bin/env bash\n' + body + '\n');
  chmodSync(path, 0o755);
}
process.env.FM_SCOPE_LOG = log;
process.env.FM_HOME = root;
const effects = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
const records = new Map(Object.entries({
  own: { location }, foreign: { location: { directory: join(root, "subdir") } },
  workspace: { location: { ...location, workspaceID: "workspace-other" } },
  child: { location, parentID: "own" }, fork: { location }, uncertain: { location },
  disposed: { location }, leavingGuard: { location }, leavingNudge: { location },
}));
const prompts = [];
let lookup;
let failPrompt = false;
const setup = (plugin) => {
  const event = eventStream();
  const cleanup = plugin.setup({
    location: { ...location, project: { directory: root } }, event,
    session: {
      get: async ({ sessionID }) => {
        if (lookup) await lookup(sessionID);
        return records.get(sessionID);
      },
      prompt: async ({ sessionID, text }) => {
        if (failPrompt) throw new Error("transport disconnected");
        prompts.push({ sessionID, text });
      },
    },
  });
  return { emit: event.emit, cleanup };
};
const terminal = (sessionID, kind = "succeeded", reason, id = sessionID + "-" + kind) =>
  ({ id, type: "session.execution." + kind, data: { sessionID, reason } });
const created = (sessionID) => ({ type: "session.created", data: { sessionID } });
const guardHost = setup(guard);
const nudgeHost = setup(nudge);

if (process.argv[3] === "watcher") {
  const watchHost = setup(watcher);
  const rejected = terminal("foreign", "interrupted", "user");
  await watchHost.emit(rejected);
  await guardHost.emit(rejected);
  assert.deepEqual(effects(), [], "foreign interruption must never arm or run the shell guard");
  const eligible = terminal("own", "interrupted", "user");
  await watchHost.emit(eligible);
  await guardHost.emit(eligible);
  assert.deepEqual(effects(), ["arm"], "one owned watcher handles the event before the shell guard");
  watchHost.cleanup();
  guardHost.cleanup();
} else {
  await guardHost.emit(terminal("foreign"));
  await guardHost.emit(terminal("foreign", "interrupted", "user"));
  await guardHost.emit(terminal("workspace"));
  await nudgeHost.emit(created("foreign"));
  assert.deepEqual(effects(), [], "foreign sessions must never run local supervision");
  assert.deepEqual(prompts, []);
  await guardHost.emit(terminal("child"));
  await guardHost.emit(terminal("own", "interrupted", "shutdown"));
  lookup = async () => { throw new Error("session lookup temporarily unavailable"); };
  await guardHost.emit(terminal("uncertain"));
  assert.deepEqual(effects(), [], "child, shutdown and unknown events must not run the guard");
  lookup = undefined;
  await guardHost.emit(terminal("uncertain"));
  await nudgeHost.emit(created("own"));
  await nudgeHost.emit(created("own"));
  assert.deepEqual(prompts.map((p) => p.sessionID), ["uncertain", "own"]);
  assert.match(prompts[0].text, /TURN WOULD END BLIND/);
  assert.match(prompts[1].text, /startup nudge/);

  await guardHost.emit({ type: "session.forked", data: { sessionID: "fork", parentID: "own" } });
  const original = terminal("fork", "interrupted", "user");
  await guardHost.emit(original);
  await guardHost.emit(original);
  await guardHost.emit(terminal("fork", "succeeded"));
  assert.deepEqual(effects(), ["guard", "nudge", "guard"], "only the next distinct terminal is exempt");
  failPrompt = true;
  await guardHost.emit(terminal("fork", "failed"));
  failPrompt = false;
  await guardHost.emit(terminal("fork", "succeeded", undefined, "next-user-turn"));
  assert.deepEqual(prompts.map((p) => p.sessionID), ["uncertain", "own", "fork", "fork"]);

  const blocked = Promise.withResolvers();
  const entered = Promise.withResolvers();
  lookup = () => { entered.resolve(); return blocked.promise; };
  const inFlight = guardHost.emit(terminal("disposed"));
  await entered.promise;
  guardHost.cleanup();
  const replacement = setup(guard);
  lookup = undefined;
  blocked.resolve();
  await inFlight;
  await replacement.emit(terminal("own"));
  assert.equal(prompts.at(-1).sessionID, "own");
  assert.equal(prompts.length, 5, "disposed handler cannot prompt after replacement");
  assert.equal(effects().filter((line) => line === "guard").length, 5);

  const priorEffects = effects().length;
  lookup = (id) => {
    if (effects().length > priorEffects && id === "leavingGuard") records.set(id, records.get("foreign"));
  };
  await replacement.emit(terminal("leavingGuard"));
  assert.equal(effects().at(-1), "guard");
  lookup = (id) => {
    if (effects().length > priorEffects + 1 && id === "leavingNudge") records.set(id, records.get("foreign"));
  };
  await nudgeHost.emit(created("leavingNudge"));
  assert.deepEqual(effects().slice(priorEffects), ["guard", "nudge"]);
  assert.equal(prompts.length, 5, "moving during local work prevents both delayed prompts");
  replacement.cleanup();
  nudgeHost.cleanup();
}
