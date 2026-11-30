import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { eventStream } from "./opencode-v2-test-stream.mjs";

const lab = process.argv[2];
process.env.FM_WATCH_REARM_RETRY_BASE_MS = "10";
process.env.FM_WATCH_REARM_RETRY_MAX_MS = "20";
process.env.FM_WATCH_REARM_RETRY_LIMIT = "2";
process.env.FM_WATCH_ARM_RETIRE_TIMEOUT_MS = "30";
const { default: plugin } = await import("../.opencode/plugins/fm-primary-watch-arm.js");

const rows = (path) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
const arms = (home) => rows(join(home, "state/arms"));
const confirmations = (home) => rows(join(home, "state/confirmed"));
const stop = setTimeout(() => { throw new Error("watcher continuity fixture timed out"); }, 15000);
stop.unref();
async function until(condition, message) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (condition()) return;
    await delay(10);
  }
  throw new Error(message);
}
function createHome(name) {
  const home = join(lab, name);
  mkdirSync(join(home, "bin"), { recursive: true });
  mkdirSync(join(home, "state"));
  mkdirSync(join(home, "subdir"));
  mkdirSync(join(home, "config"));
  assert.equal(spawnSync("git", ["init", "-q", home]).status, 0);
  writeFileSync(join(home, "AGENTS.md"), "");
  writeFileSync(join(home, "config/x-mode.env"), "");
  writeFileSync(join(home, "state/.lock"), String(process.pid));
  const script = join(home, "bin/fm-watch-arm.sh");
  writeFileSync(script, `#!/usr/bin/env bash
state="$FM_HOME/state"
if [ "$1" = --handling-delivered ]; then
  printf '%s\\n' "$2" >> "$state/confirmed"
  exit 0
fi
printf '%s\\n' "$$" >> "$state/arms"
generation=$(wc -l < "$state/arms" | tr -d ' ')
trap 'touch "$state/retired-$generation"' TERM
printf 'watcher: started pid=%s recovery-generation=cycle-%s\\n' "$$" "$generation"
while [ ! -e "$state/close-$generation" ] && [ -e "$0" ]; do sleep 0.02; done
printf 'signal: wake from cycle %s\\n' "$generation"
`);
  chmodSync(script, 0o755);
  return home;
}
const home = createHome("shared");
const otherHome = createHome("other");
const otherLocation = join(home, "subdir");
const locations = new Map([["a", home], ["b", otherLocation], ["c", otherHome]]);
let unavailable = 0;
const prompts = [];
const cleanups = [];
function setup(directory, root = directory) {
  process.env.FM_HOME = root;
  const event = eventStream();
  const dispose = plugin.setup({
    location: { directory, project: { directory: root } }, event,
    session: {
      async get({ sessionID }) {
        if (sessionID === "a" && unavailable > 0) {
          unavailable -= 1;
          throw new Error("OpenCode lookup unavailable");
        }
        return { location: { directory: locations.get(sessionID) } };
      },
      async prompt({ sessionID, text }) { prompts.push({ directory, sessionID, text }); },
    },
  });
  cleanups.push(dispose);
  return event;
}
const a = setup(home);
const b = setup(otherLocation, home);
const c = setup(otherHome);
let serial = 0;
const terminal = (host, sessionID) =>
  host.emit({ id: String(++serial), type: "session.execution.succeeded", data: { sessionID } });
const close = (home, generation) => writeFileSync(join(home, "state/close-" + generation), "");

try {
  await terminal(a, "a");
  await terminal(b, "b");
  await terminal(c, "c");
  assert.equal(arms(home).length, 1, "the second location shares the home arm");
  assert.equal(arms(otherHome).length, 1, "two Firstmate homes arm independently");

  unavailable = 1;
  close(home, 1);
  await until(() => prompts.length === 1, "idle wake was lost after one failed ownership lookup");
  assert.equal(arms(home).length, 2, "restoration must have started exactly one successor");
  assert.deepEqual(confirmations(home), ["cycle-2"]);
  assert.equal(prompts[0].sessionID, "a", "another location cannot retarget the wake");
  assert.equal(prompts[0].directory, home);
  assert.match(prompts[0].text, /wake from cycle 1/);

  unavailable = Infinity;
  const warnings = [];
  const warn = console.warn;
  console.warn = (line) => warnings.push(line);
  try {
    close(home, 2);
    await until(() => warnings.length, "bounded unresolved ownership was not reported");
  } finally {
    console.warn = warn;
  }
  assert.match(warnings[0], /ownership unresolved after 2 retries.*wake remains pending/);
  assert.equal(arms(home).length, 2, "unknown ownership cannot start a successor");
  assert.deepEqual(confirmations(home), ["cycle-2"], "exhaustion cannot acknowledge the new wake");
  assert.equal(prompts.length, 1);
  unavailable = 0;
  await terminal(a, "a");
  assert.equal(arms(home).length, 3, "a later terminal can arm after exhausted ownership resolution");

  locations.set("a", otherLocation);
  await a.emit({ type: "session.moved", data: { sessionID: "a" } });
  await until(() => existsSync(join(home, "state/retired-3")), "old arm was not asked to retire");
  await delay(60);
  await terminal(b, "b");
  assert.equal(arms(home).length, 3, "the home slot survives a slow retirement");
  const retiredPid = Number(arms(home)[2]);
  close(home, 3);
  await until(() => {
    try { process.kill(retiredPid, 0); return false; } catch { return true; }
  }, "old arm did not actually exit");
  await terminal(b, "b");
  assert.equal(arms(home).length, 4, "only the new location starts the next arm after actual exit");
  assert.equal(prompts.length, 1, "late close from the moved chain must not deliver its wake");
  close(home, 4);
  await until(() => prompts.length === 2, "destination watcher did not deliver its wake");
  assert.equal(prompts[1].sessionID, "b");
  assert.equal(prompts[1].directory, otherLocation);
  assert.deepEqual(confirmations(home), ["cycle-2", "cycle-5"]);
} finally {
  for (const cleanup of cleanups) cleanup?.();
  for (const pid of [...arms(home), ...arms(otherHome)]) {
    try { process.kill(Number(pid), "SIGKILL"); } catch {}
  }
  clearTimeout(stop);
}
