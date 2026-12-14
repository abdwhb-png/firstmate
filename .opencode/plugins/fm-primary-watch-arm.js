import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { encodeFirstmateOperationalInput } from "./lib/fm-operational-input.js";
import { setTimeout as delay } from "node:timers/promises";
import {
  contextDirectory, createSessionScope, eventSessionID, eventType, executionEnded,
  promptSession, registerWatchCoordinator, setupEventSubscription,
} from "./lib/fm-opencode2.js";

// Supervision host: a home opted in with config/supervision-host
// (docs/configuration.md "Supervision host" owns the gate, which
// bin/fm-supervision-engine-lib.sh enabled answers; config/supervision-host-off opts out) spawns
// bin/fm-supervision-host.sh park --restart in the arm's place, which takes
// away-posture wakes itself and closes only when main is needed; its header
// owns the output read here. A "supervision-host:" line is actionable like a
// wake line, and the delivered message carries every such line in order while
// wake lines keep an eight-line cap. The host prints the first cycle's status
// line as soon as it is verified, so readiness and the handling handoff work
// as they do for the arm, with a longer readiness budget for the host's own
// startup. On a home that does not run the host nothing below changes.
const COORDINATOR_KEY = "__firstmateOpenCodeWatchArm";
// 35s on Windows so the budget stays above arm's MSYS confirm default (30s in
// bin/fm-watch-arm.sh): a slow but successful Git Bash cold start must not be
// SIGTERMed mid-confirmation. Conditioned on win32 so other platforms keep 12s.
const ARM_READY_TIMEOUT_DEFAULT_MS = process.platform === "win32" ? 35000 : 12000;
const ARM_READY_TIMEOUT_MS = positiveInteger("FM_OPENCODE_ARM_READY_TIMEOUT_MS", ARM_READY_TIMEOUT_DEFAULT_MS);
const HOST_READY_TIMEOUT_MS = Math.max(ARM_READY_TIMEOUT_MS, 30000);
const WAKE_LINE = /^(signal:|stale:|check:|heartbeat($|:))/;
const HOST_LINE = /^supervision-host:/;
const ARM_RETIRE_TIMEOUT_MS = positiveInteger("FM_WATCH_ARM_RETIRE_TIMEOUT_MS", 1000);
const REARM_RETRY_BASE_MS = positiveInteger("FM_WATCH_REARM_RETRY_BASE_MS", 250);
const REARM_RETRY_MAX_MS = positiveInteger("FM_WATCH_REARM_RETRY_MAX_MS", 4000);
const REARM_RETRY_LIMIT = positiveInteger("FM_WATCH_REARM_RETRY_LIMIT", 5);

function positiveInteger(name, fallback) {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.floor(value);
}

function runProcess(command, args, options = {}) {
  return new Promise((resolve) => {
    const proc = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...options,
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    proc.on("error", (error) => resolve({ code: 127, stdout, stderr: String(error?.message ?? error) }));
    proc.on("close", (code) => resolve({ code: code ?? 0, stdout, stderr }));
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

function effectivePaths(root, env = process.env) {
  const fmRoot = env.FM_ROOT_OVERRIDE || root;
  const fmHome = env.FM_HOME || env.FM_ROOT_OVERRIDE || fmRoot;
  const state = env.FM_STATE_OVERRIDE || `${fmHome}/state`;
  const config = env.FM_CONFIG_OVERRIDE || `${fmHome}/config`;
  return { root: fmRoot, home: fmHome, state, config };
}

async function isPrimaryRoot(root, home) {
  if (!root) return false;
  if (!existsSync(`${root}/AGENTS.md`) || !existsSync(`${root}/bin`)) return false;
  if (existsSync(`${root}/.fm-secondmate-home`)) return false;
  if (home && home !== root && existsSync(`${home}/.fm-secondmate-home`)) return false;
  const gitDir = await runProcess("git", ["-C", root, "rev-parse", "--git-dir"]);
  const commonDir = await runProcess("git", ["-C", root, "rev-parse", "--git-common-dir"]);
  if (gitDir.code !== 0 || commonDir.code !== 0) return false;
  return gitDir.stdout.trim() === commonDir.stdout.trim();
}

// bin/fm-supervision-lib.sh's fm_supervision_needed is the single owner of the
// arm condition set (the turn-end guard decides with the same shared
// predicate), so this plugin can never disagree with the guard again. Away
// mode stays a local decline: its daemon owns supervision. X-mode homes arm
// before their relay poll is registered in the state directory.
function shouldArm(paths) {
  if (existsSync(`${paths.state}/.afk`)) return false;
  if (existsSync(`${paths.config}/x-mode.env`)) return true;
  return supervisionNeeded(paths);
}

// fm_supervision_needed <state-dir> exits 0 exactly when the shared predicate
// says the home needs supervision; exit 0 means arm here.
function supervisionNeeded(paths) {
  const result = spawnSync(
    "bash",
    [
      "-c",
      '. "$1/bin/fm-supervision-lib.sh" && fm_supervision_needed "$2"',
      "fm-primary-watch-arm",
      paths.root,
      paths.state,
    ],
    { stdio: "ignore" },
  );
  return result.status === 0;
}

async function sessionOwnsLock(paths) {
  let lockPid = "";
  try {
    lockPid = readFileSync(`${paths.state}/.lock`, "utf8").trim();
  } catch {
    return false;
  }
  if (!/^[0-9]+$/.test(lockPid) || lockPid === "1") return false;
  let pid = String(process.pid);
  for (let i = 0; i < 8; i += 1) {
    if (pid === lockPid) return true;
    const result = await runProcess("ps", ["-o", "ppid=", "-p", pid]);
    if (result.code !== 0) return false;
    pid = result.stdout.trim();
    if (!pid || pid === "1") return false;
  }
  return false;
}

// An away record, never quiet mode's (bin/fm-afk-contract.sh mode owns that
// reading): a record whose mode cannot be read as quiet reads as away.
function awayRecordPresent(paths) {
  if (!existsSync(`${paths.state}/.afk-contract`)) return false;
  const result = spawnSync("bash", [`${paths.root}/bin/fm-afk-contract.sh`, "mode"], {
    encoding: "utf8",
    env: { ...process.env, FM_STATE_OVERRIDE: paths.state },
  });
  return String(result.stdout || "").trim() !== "quiet";
}

// Whether this home runs the supervision host for an OpenCode primary; the
// gate's owner answers, and a query that cannot run reads as no host.
function hostModeEnabled(paths) {
  const result = spawnSync("bash", [`${paths.root}/bin/fm-supervision-engine-lib.sh`, "enabled", paths.config, "opencode"], {
    stdio: "ignore",
  });
  return result.status === 0;
}

// The host-mode wake message: every "supervision-host:" line in order, wake
// lines capped at eight, and the away note while an away record exists.
function hostWakeMessage(paths, combined) {
  let shown = 0;
  const lines = combined.split(/\r?\n/).filter((line) => {
    if (HOST_LINE.test(line)) return true;
    if (WAKE_LINE.test(line) && shown < 8) {
      shown += 1;
      return true;
    }
    return false;
  });
  if (lines.length === 0) return "";
  if (awayRecordPresent(paths)) {
    lines.push("This wake comes from automatic supervision under the away-posture record, not from the captain: it is not a return, so handle it under the away posture.");
  }
  return lines.join("\n");
}

function classifyArmClose(paths, hostMode, stdout, stderr, code, signal) {
  const combined = `${stdout}\n${stderr}`;
  if (hostMode) {
    const message = hostWakeMessage(paths, combined);
    if (message) return { kind: "actionable", message };
    const stoodDown = combined.split(/\r?\n/).find((line) => /^supervision-host stood down:/.test(line));
    if (stoodDown) return { kind: "failure", message: `watcher: FAILED - ${stoodDown}` };
  }
  const reason = combined.split(/\r?\n/).find((line) => WAKE_LINE.test(line));
  if (reason) return { kind: "actionable", message: reason };
  const healthy = combined.split(/\r?\n/).find((line) => /^watcher: healthy\b/.test(line));
  if (healthy) {
    return {
      kind: "failure",
      message: `watcher: FAILED - OpenCode arm child found an external healthy watcher instead of owning wake delivery\n${healthy}`,
    };
  }
  const failed = combined.split(/\r?\n/).find((line) => /^watcher: FAILED/.test(line));
  if (failed) return { kind: "failure", message: failed };
  if (signal) {
    return {
      kind: "failure",
      message: `watcher: FAILED - OpenCode arm child ended from ${signal}${combined.trim() ? `\n${combined.trim()}` : ""}`,
    };
  }
  if (code && code !== 0) {
    const script = hostMode ? "fm-supervision-host.sh" : "fm-watch-arm.sh";
    return {
      kind: "failure",
      message: `watcher: FAILED - ${script} exited ${code}${combined.trim() ? `\n${combined.trim()}` : ""}`,
    };
  }
  return {
    kind: "failure",
    message: "watcher: FAILED - OpenCode arm cycle ended without an actionable reason",
  };
}

function observeArmOutput(hostMode, stdout, stderr, settleReadiness) {
  const combined = `${stdout}\n${stderr}`;
  if (combined.split(/\r?\n/).some((line) => WAKE_LINE.test(line) || (hostMode && HOST_LINE.test(line)))) {
    settleReadiness("wake");
    return;
  }
  if (combined.split(/\r?\n/).some((line) => /^watcher: (?:started|attached)\b/.test(line))) {
    settleReadiness("armed");
    return;
  }
  if (combined.split(/\r?\n/).some((line) => /^watcher: healthy\b/.test(line))) {
    settleReadiness("external");
    return;
  }
  if (combined.split(/\r?\n/).some((line) => /^watcher: FAILED/.test(line))) {
    settleReadiness("failed");
  }
}

function confirmHandlingDelivery(paths, recovery) {
  try {
    const result = spawnSync(
      "bash",
      [`${paths.root}/bin/fm-watch-arm.sh`, "--handling-delivered", recovery.generation, "--watcher-pid", recovery.watcherPid],
      {
        cwd: paths.root,
        encoding: "utf8",
        env: { ...process.env, FM_HOME: paths.home, FM_STATE_OVERRIDE: paths.state, FM_ROOT_OVERRIDE: paths.root },
      },
    );
    if (result.status === 0) return { ok: true, detail: "" };
    const stderr = String(result.stderr || "").trim();
    return {
      ok: false,
      detail: `watcher: FAILED - handling delivery confirmation was rejected (status=${result.status ?? "none"} generation=${recovery.generation} watcherPid=${recovery.watcherPid})${stderr ? `\n${stderr}` : ""}`,
    };
  } catch (error) {
    return {
      ok: false,
      detail: `watcher: FAILED - handling delivery confirmation could not be executed (generation=${recovery.generation} watcherPid=${recovery.watcherPid})\n${String(error?.message ?? error)}`,
    };
  }
}

async function confirmHandlingDeliveryWithRetry(paths, arm, recovery) {
  const first = confirmHandlingDelivery(paths, arm?.recovery ?? recovery);
  return first.ok ? first : confirmHandlingDelivery(paths, arm?.recovery ?? recovery);
}

function wakePrompt(reason) {
  return `WATCHER FIRED - drain queued wakes with bin/fm-wake-drain.sh and handle the reported wake. Watcher continuity is plugin-owned.\n\n${reason}`;
}

function retryDelay(attempt) {
  return Math.min(REARM_RETRY_MAX_MS, REARM_RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

function waitForRetry(chain, attempt) {
  return delay(retryDelay(attempt), true, { ref: false, signal: chain.abort.signal }).catch(() => false);
}

async function retireArm(arm) {
  if (!arm) return true;
  arm.child.kill("SIGTERM");
  return within(arm.closed.then(() => true), ARM_RETIRE_TIMEOUT_MS, false);
}

async function within(promise, ms, fallback) {
  const timeout = new AbortController();
  try {
    return await Promise.race([promise, delay(ms, fallback, { ref: false, signal: timeout.signal })]);
  } finally {
    timeout.abort();
  }
}

function restorationFailure(status) {
  if (status === "read-only") {
    return "watcher: FAILED - OpenCode cannot restore continuity because this session no longer owns the lock";
  }
  return `watcher: FAILED - OpenCode could not verify a ready successor watcher (${status || "idle"})`;
}

// Launch and close are deliberately separate: a readiness or retirement
// timeout says nothing about whether the arm still occupies the home.
function spawnArm(paths, predecessorArmPid, onClose) {
  const hostMode = hostModeEnabled(paths);
  const env = {
    ...process.env,
    FM_HOME: paths.home,
    FM_ROOT_OVERRIDE: paths.root,
    FM_CONFIG_OVERRIDE: paths.config,
    FM_WATCH_PREDECESSOR_ARM_PID: predecessorArmPid,
  };
  if (hostMode) env.FM_SUPERVISION_HOST_PRIMARY = "opencode";
  const command = hostMode ? '"$FM_ROOT_OVERRIDE/bin/fm-supervision-host.sh" park --restart' : '"$FM_ROOT_OVERRIDE/bin/fm-watch-arm.sh" --restart';
  const armChild = spawn("bash", ["-lc", `config_dir="\${FM_CONFIG_OVERRIDE:-$FM_HOME/config}"; [ -f "$config_dir/x-mode.env" ] && . "$config_dir/x-mode.env"; exec ${command}`], {
    cwd: paths.root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let resolveClosed;
  let settleReadiness;
  const readiness = new Promise((resolve) => { settleReadiness = resolve; });
  const arm = {
    child: armChild,
    closed: new Promise((resolve) => { resolveClosed = resolve; }),
    ready: () => within(readiness, hostMode ? HOST_READY_TIMEOUT_MS : ARM_READY_TIMEOUT_MS, "timeout"),
    recovery: undefined,
  };
  const observeOutput = () => {
    const recovery = `${stdout}\n${stderr}`.match(/^watcher: started pid=([0-9]+).* recovery-generation=([A-Za-z0-9._-]+)$/m);
    if (recovery) arm.recovery = { watcherPid: recovery[1], generation: recovery[2] };
    observeArmOutput(hostMode, stdout, stderr, settleReadiness);
  };
  armChild.stdout.on("data", (chunk) => {
    stdout += chunk.toString();
    observeOutput();
  });
  armChild.stderr.on("data", (chunk) => {
    stderr += chunk.toString();
    observeOutput();
  });
  armChild.on("error", (error) => {
    stderr += `\nwatcher: FAILED - OpenCode arm child error: ${error.message}\n`;
  });
  armChild.on("close", (code, signal) => {
    resolveClosed();
    onClose(arm, () => {
      const result = classifyArmClose(paths, hostMode, stdout, stderr, code, signal);
      settleReadiness(result.kind === "actionable" ? "wake" : "failed");
      return result;
    });
    settleReadiness("retiring");
  });
  return arm;
}

// A home has one chain. The subscription that launched it fixes the target
// for every successor, retry and wake. Other locations can observe readiness.
function homeController() {
  let current;
  const active = (chain) => current === chain && !chain.abort.signal.aborted && !chain.registration.disposed;
  const release = (chain) => {
    if (current === chain && !chain.arm && (chain.abort.signal.aborted || (!chain.launch && !chain.recovering))) {
      current = undefined;
    }
  };
  const cancel = (chain) => {
    if (current !== chain || chain.abort.signal.aborted) return;
    chain.abort.abort();
    chain.arm?.child.kill("SIGTERM");
    release(chain);
  };

  async function ownership(chain) {
    if (!active(chain)) return "retiring";
    const result = chain.registration.scope ? await chain.registration.scope.classify(chain.sessionID) : "root";
    if (result === "foreign" || result === "child") cancel(chain);
    return active(chain) ? result : "retiring";
  }

  async function dispatch(chain, message, recovery) {
    const { paths, sessionID, registration: { ctx, client } } = chain;
    let text = await encodeFirstmateOperationalInput(paths.root, "watcher", wakePrompt(message));
    const status = await ownership(chain);
    if (status !== "root" || !active(chain)) return status;
    if (recovery) {
      const confirmed = confirmHandlingDeliveryWithRetry(paths, chain.arm, recovery);
      if (!confirmed.ok) {
        try {
          process.kill(Number(recovery.watcherPid), 0);
        } catch {
          await retireArm(chain.arm);
        }
        text = await encodeFirstmateOperationalInput(paths.root, "watcher", wakePrompt(`${message}\n\n${confirmed.detail}`));
        const latest = await ownership(chain);
        if (latest !== "root" || !active(chain)) return latest;
      }
    }
    await promptSession(ctx, client, sessionID, text);
    return "delivered";
  }

  async function surfaceFailure(chain, reason) {
    try {
      await dispatch(chain, reason);
    } catch {
      // The host owns prompt transport errors.
    }
  }

  async function launch(chain, predecessor, requestSignal) {
    const { paths } = chain;
    if (!active(chain) || requestSignal?.aborted) return { status: "retiring" };
    if (!await isPrimaryRoot(paths.root, paths.home)) return { status: "not-primary" };
    if (!await sessionOwnsLock(paths)) return { status: "read-only" };
    if (!active(chain) || requestSignal?.aborted) return { status: "retiring" };
    const owner = await ownership(chain);
    if (owner !== "root") return { status: owner };
    if (!active(chain) || requestSignal?.aborted) return { status: "retiring" };
    if (chain.arm) {
      const arm = chain.arm;
      return { status: await arm.ready(), arm };
    }
    if (!shouldArm(paths)) return { status: "not-needed" };

    const arm = spawnArm(paths, predecessor, (closed, classify) => {
      if (chain.arm === closed) chain.arm = undefined;
      if (!active(chain)) {
        release(chain);
        return;
      }
      const result = classify();
      const pid = String(closed.child.pid ?? "");
      if (chain.recovering) {
        chain.closedDuringRecovery = { arm: closed, result, pid };
      } else {
        recover(chain, result, pid);
      }
    });
    chain.arm = arm;
    return { status: await arm.ready(), arm };
  }

  async function restoreAfterWake(chain, result, predecessor) {
    let restoration;
    for (let attempt = 0; attempt <= REARM_RETRY_LIMIT; attempt += 1) {
      if (attempt && !await waitForRetry(chain, attempt)) return;
      if (!active(chain)) return;
      if (!restoration) {
        const { status, arm } = await launch(chain, predecessor);
        if (status === "retiring") return;
        if (status === "unknown") continue;
        if (status === "armed" || status === "wake") {
          restoration = { message: result.message, arm };
        } else {
          let failure = restorationFailure(status);
          const retired = await retireArm(arm);
          const closed = chain.closedDuringRecovery;
          if (retired && closed && closed.arm === arm && closed.result.kind !== "actionable") {
            chain.closedDuringRecovery = undefined;
          }
          if (!retired) {
            failure += `\nwatcher: FAILED - OpenCode could not restore watcher continuity because the unready successor arm did not exit within ${ARM_RETIRE_TIMEOUT_MS}ms`;
          } else if (!["read-only", "not-primary"].includes(status) && attempt < REARM_RETRY_LIMIT) {
            continue;
          } else {
            failure += `\nwatcher: FAILED - OpenCode could not restore watcher continuity after ${REARM_RETRY_LIMIT} retries`;
          }
          restoration = { message: `${result.message}\n\n${failure}` };
        }
      }
      if (await dispatch(chain, restoration.message, restoration.arm?.recovery) !== "unknown") return;
    }
    if (active(chain)) {
      console.warn(`Firstmate watcher: OpenCode session ownership unresolved after ${REARM_RETRY_LIMIT} retries; the wake remains pending`);
    }
  }

  async function retryAfterFailure(chain, result, predecessor) {
    if (!await sessionOwnsLock(chain.paths)) {
      await surfaceFailure(chain, `${restorationFailure("read-only")}\n${result.message}`);
      return;
    }
    // Each non-actionable close, including a retry's close, spends one attempt.
    while (++chain.failures <= REARM_RETRY_LIMIT) {
      if (!await waitForRetry(chain, chain.failures)) return;
      const { status } = await launch(chain, predecessor);
      if (status === "unknown") continue;
      if (["armed", "wake", "retiring"].includes(status) || chain.closedDuringRecovery) return;
      await surfaceFailure(chain, `watcher: FAILED - OpenCode could not launch a continuity retry (${status})`);
      return;
    }
    await surfaceFailure(chain, `watcher: FAILED - OpenCode could not restore watcher continuity after ${REARM_RETRY_LIMIT} retries\n${result.message}`);
  }

  function recover(chain, result, predecessor) {
    chain.recovering = true;
    if (result.kind === "actionable") chain.failures = 0;
    const recovery = result.kind === "actionable"
      ? restoreAfterWake(chain, result, predecessor)
      : retryAfterFailure(chain, result, predecessor);
    void recovery.catch((error) => surfaceFailure(chain,
      `watcher: FAILED - OpenCode could not restore continuity\n${String(error?.message ?? error)}`)).finally(() => {
      chain.recovering = false;
      // A ready successor can fire while the previous wake is still in
      // delivery. Preserve that close for its own continuity cycle.
      const pending = chain.closedDuringRecovery;
      chain.closedDuringRecovery = undefined;
      if (active(chain) && pending) {
        recover(chain, pending.result, pending.pid);
      } else {
        release(chain);
      }
    });
  }

  return {
    async ensureArmed(paths, sessionID, registration, requestSignal) {
      if (registration.disposed || requestSignal?.aborted) return "retiring";
      const existing = current;
      if (existing) {
        if (!active(existing)) return "retiring";
        if (existing.registration !== registration || existing.sessionID !== sessionID) {
          if (await ownership(existing) === "retiring" && current) return "retiring";
        }
        if (current) {
          if (current.arm) return current.arm.ready();
          return current.launch ?? "retrying";
        }
      }
      if (registration.disposed || requestSignal?.aborted) return "retiring";
      const chain = { paths, sessionID, registration, abort: new AbortController(), failures: 0 };
      current = chain;
      chain.launch = launch(chain, "", requestSignal).then(({ status }) => status);
      try {
        return await chain.launch;
      } finally {
        chain.launch = undefined;
        release(chain);
      }
    },
    async sessionMoved(registration, sessionID) {
      const chain = current;
      if (chain?.registration === registration && chain.sessionID === sessionID) await ownership(chain);
    },
    dispose(registration) {
      if (current?.registration === registration) cancel(current);
    },
  };
}

const homesKey = Symbol.for("firstmate.opencode.watch-homes");
const homes = (globalThis[homesKey] ??= new Map());
function controllerFor(paths) {
  const home = resolvePath(paths.home || paths.root);
  if (!homes.has(home)) homes.set(home, homeController());
  return homes.get(home);
}

export const FmPrimaryWatchArm = async ({ client, directory, worktree }) => {
  if (process.env.FM_TASK_ID) return {};
  const root = worktree ? resolvePath(worktree) : await resolveRoot(directory);
  const paths = effectivePaths(root);
  const controller = controllerFor(paths);
  const registration = { client };
  globalThis[COORDINATOR_KEY] = {
    ensureArmed: (sessionID, activeClient) => controller.ensureArmed(paths, sessionID, { client: activeClient ?? client }),
  };

  return {
    event: async ({ event }) => {
      if (event.type !== "session.idle") return;
      const sessionID = event.properties?.sessionID;
      if (!sessionID) return;
      void controller.ensureArmed(paths, sessionID, registration);
    },
  };
};

function installWatchArm(ctx) {
  const scope = createSessionScope(ctx, "watcher");
  if (!scope) return;
  const registration = { ctx, scope, disposed: false };
  const env = { ...process.env };
  let pathsPromise;
  const getPaths = () => (pathsPromise ??= resolveRoot(contextDirectory(ctx)).then((root) => effectivePaths(root, env)));
  const ensureArmed = async (sessionID, signal) => {
    const paths = await getPaths();
    if (registration.disposed || signal?.aborted) return "retiring";
    return controllerFor(paths).ensureArmed(paths, sessionID, registration, signal);
  };
  const unregister = registerWatchCoordinator(ctx.location, ensureArmed);
  return setupEventSubscription(ctx, async (event, signal) => {
    const sessionID = eventSessionID(event);
    if (!sessionID) return;
    if (eventType(event) === "session.moved") {
      if (!pathsPromise) return;
      const paths = await pathsPromise;
      if (!signal.aborted) await controllerFor(paths).sessionMoved(registration, sessionID);
      return;
    }
    if (!executionEnded(event) || await scope.classify(sessionID) !== "root" || signal.aborted) return;
    await ensureArmed(sessionID, signal);
  }, () => {
    registration.disposed = true;
    unregister();
    if (pathsPromise) void pathsPromise.then((paths) => controllerFor(paths).dispose(registration));
  });
}

export default {
  id: "fm.primary.watch-arm",
  server: FmPrimaryWatchArm,
  setup(ctx) {
    if (process.env.FM_TASK_ID) return;
    return installWatchArm(ctx);
  },
};
