#!/usr/bin/env python3
"""Exercise the real V2 server and Firstmate hooks with a local protocol fixture."""

import base64
import http.server
import json
import os
import re
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request


def observe_subscription(plugin, original_url, journal):
    """Report progress only after the production handler releases the event."""
    plugin.write_text(fr"""
import {{ appendFileSync }} from "node:fs";
import definition from {json.dumps(original_url)};
const terminal = new Set(["succeeded", "failed", "interrupted"].map(
  kind => "session.execution." + kind));
export default {{
  ...definition,
  setup(ctx) {{
    return definition.setup({{ ...ctx, event: {{
      ...ctx.event,
      async *subscribe(options) {{
        for await (const event of await ctx.event.subscribe(options)) {{
          yield event;
          if (terminal.has(event.type)) appendFileSync({json.dumps(str(journal))},
            JSON.stringify([definition.id, event.type, event.data.sessionID]) + "\n");
        }}
      }},
    }} }});
  }},
}};
""")


def provision_worker(repo, lab, env, version):
    result = subprocess.run(
        ["bash", "-e", "-c", """
. "$1/tests/fixtures.sh"
fm_test_spawn_home "$2/worker-home" opencode
fm_git_worktree "$2/worker-project" "$2/worker" native-worker
fm_test_spawn_brief "$2/worker-home" native-worker
fakebin=$(make_spawn_fakebin "$2/worker-fake" opencode)
printf '#!/usr/bin/env bash\nprintf "%%s\\n" %s\n' "$3" > "$fakebin/opencode"
TMUX=fake,1,0 fm_test_run_spawn "$2/worker-home" "$2/worker" "$fakebin" \
  native-worker "$2/worker-project" --mode no-mistakes --yolo off
""", "provision-worker", str(repo), str(lab), version],
        env=env, capture_output=True, text=True, timeout=45,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    return lab / "worker", lab / "worker-home/state"


def run(lab):
    repo = Path(__file__).resolve().parent.parent
    project = lab / "project"
    home = lab / "home"
    fmhome = lab / "fmhome"
    project.mkdir()
    home.mkdir()
    (fmhome / "state").mkdir(parents=True)
    (fmhome / "config").mkdir()
    shutil.copytree(repo / "bin", project / "bin")
    # Copy only the tracked primary plugins: a worker-generated busy-state plugin
    # in this checkout would report into the operator's own home.
    shutil.copytree(repo / ".opencode/plugins", project / ".opencode/plugins", ignore=shutil.ignore_patterns("fm-busy-state.js"))
    progress = lab / "events-processed.jsonl"
    for name in ("turnend-guard", "watch-arm"):
        filename = f"fm-primary-{name}.js"
        observe_subscription(project / ".opencode/plugins" / filename,
                             (repo / ".opencode/plugins" / filename).as_uri(), progress)
    (project / "AGENTS.md").write_text("# Isolated native integration fixture\n")
    subprocess.run(["git", "init", "-q", str(project)], check=True)
    slow_entered = threading.Event()
    slow_release = threading.Event()
    requests = []
    commands = {
        "CASE_CD": "cd ..; printf escaped > cd-escaped",
        "CASE_ARM": "bin/fm-watch-arm.sh --restart; printf bundled > arm-escaped",
        "CASE_LOCK": "p=$PPID; : > shell-parent.txt; for i in 1 2 3 4; do [ -n \"$p\" ] && [ \"$p\" -gt 1 ] || break; ps -o pid=,ppid=,comm=,args= -p $p >> shell-parent.txt; p=$(ps -o ppid= -p $p | tr -d ' '); done; bin/fm-lock.sh > lock.out 2>&1",
    }

    class Provider(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append(body)
            messages = body.get("messages", [])
            last_user = max((i for i, item in enumerate(messages) if item.get("role") == "user"), default=0)
            text = json.dumps(messages[last_user].get("content", ""))
            followup = any(item.get("role") == "tool" for item in messages[last_user + 1:])
            if "CASE_FAIL" in text and not followup:
                self.send_response(400)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"error":{"message":"isolated provider failure fixture","type":"invalid_request_error"}}')
                return
            if "CASE_INTERRUPT" in text and not followup:
                slow_entered.set()
                slow_release.wait(timeout=10)
            command = next((value for key, value in commands.items() if key in text), None) if not followup else None
            try:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.end_headers()
            except (BrokenPipeError, ConnectionResetError):
                return
            delta = {"role": "assistant", "content": "NATIVE_FIXTURE_ACK"}
            if command:
                delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "call_fixture", "type": "function", "function": {"name": "shell", "arguments": json.dumps({"command": command, "description": "Isolated behavioral guard regression"})}}]}
            chunk = {"id": "chatcmpl-fixture", "object": "chat.completion.chunk", "created": 1, "model": "fixture", "choices": [{"index": 0, "delta": delta, "finish_reason": None}]}
            try:
                self.wfile.write(("data: " + json.dumps(chunk) + "\n\n").encode())
                chunk["choices"][0] = {"index": 0, "delta": {}, "finish_reason": "tool_calls" if command else "stop"}
                self.wfile.write(("data: " + json.dumps(chunk) + "\n\ndata: [DONE]\n\n").encode())
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError):
                pass

    provider = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider)
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    config = {
        "model": "fixture/native",
        "agents": {"build": {"model": "fixture/native#proof"}},
        "snapshots": False,
        "permissions": [{"action": "*", "resource": "*", "effect": "allow"}],
        "providers": {"fixture": {"package": "@opencode/ai/providers/openai-compatible", "settings": {"baseURL": f"http://127.0.0.1:{provider.server_port}/v1", "apiKey": "isolated-test-not-a-secret"}, "models": {"native": {"capabilities": {"tools": True, "input": ["text"], "output": ["text"]}, "limit": {"context": 100000, "output": 1000}, "variants": [{"id": "proof", "body": {"fixture_variant": "proof"}}]}}}},
    }
    (project / "opencode.json").write_text(json.dumps(config))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = dict(os.environ)
    for key in list(env):
        if key.startswith(("OPENCODE_", "FM_", "XDG_")) or key in ("TMUX", "HERDR_ENV", "NO_MISTAKES_GATE"):
            del env[key]
    env.update(HOME=str(home), TMPDIR=str(lab), FM_HOME=str(fmhome), FM_ROOT_OVERRIDE=str(project), FM_BACKEND="tmux", FM_POLL="1", FM_SIGNAL_GRACE="0", FM_HEARTBEAT="600", TMUX_TMPDIR=str(lab), OPENCODE_DB=str(lab / "native.db"), OPENCODE_DISABLE_MODELS_FETCH="1", OPENCODE_DISABLE_AUTOUPDATE="1", OPENCODE_DISABLE_LSP_DOWNLOAD="1")
    for kind in ("CONFIG", "DATA", "CACHE", "STATE"):
        path = home / kind.lower()
        path.mkdir()
        env[f"XDG_{kind}_HOME"] = str(path)
    cli_version = subprocess.check_output(["opencode", "--version"], env=env, text=True)
    version_match = re.search(r"[0-9]+\.[0-9]+\.[0-9]+", cli_version)
    assert version_match, cli_version
    worker, worker_state = provision_worker(repo, lab, env, version_match.group())
    worker_plugin = worker / ".opencode/plugins/fm-busy-state.js"
    generated = worker_plugin.with_name("lib") / "generated-busy-state.js"
    generated.parent.mkdir(exist_ok=True)
    worker_plugin.rename(generated)
    observe_subscription(worker_plugin, generated.as_uri(), progress)
    (worker / "opencode.json").write_text(json.dumps(config))
    foreign = lab / "foreign"
    foreign.mkdir()
    (foreign / "opencode.json").write_text(json.dumps(config))
    subprocess.run(["git", "init", "-q", str(foreign)], check=True)
    logpath = lab / "server.log"
    log = logpath.open("w")
    process = subprocess.Popen(["opencode", "serve", "--hostname", "127.0.0.1", "--port", str(port)], cwd=project, env=env, stdout=log, stderr=log)
    headers = {}

    def api(path, body=None, method=None):
        request = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=json.dumps(body).encode() if body is not None else None, method=method, headers={**headers, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                data = response.read()
                return json.loads(data) if data else None
        except urllib.error.HTTPError as error:
            raise RuntimeError(f"API {path} returned {error.code}: {error.read().decode()}") from None

    def until(check, label):
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            value = check()
            if value:
                return value
            time.sleep(0.1)
        raise RuntimeError(f"Timed out: {label}")

    def create_session(directory, model):
        return api("/api/session", {"location": {"directory": str(directory)}, "agent": "build", "model": model})["data"]["id"]

    def outcome(session, value):
        return api(f"/api/session/{session}")["data"].get("outcome") == value

    def processed(session, kind, plugins):
        expected = {(plugin, f"session.execution.{kind}", session) for plugin in plugins}
        if not progress.exists():
            return False
        entries = progress.read_text().splitlines(keepends=True)
        return expected <= {tuple(json.loads(entry)) for entry in entries if entry.endswith("\n")}

    try:
        password = until(lambda: next((line.removeprefix("server password ") for line in logpath.read_text().splitlines() if line.startswith("server password ")), None), "server readiness")
        headers["Authorization"] = "Basic " + base64.b64encode(f"opencode:{password}".encode()).decode()
        version = api("/api/info")["version"]
        location_query = urllib.parse.urlencode({"location[directory]": str(project)})
        # Port readiness precedes asynchronous location/plugin initialization.
        # Wait through the public registry before creating a session, otherwise
        # its session.created event can precede the startup-nudge subscription.
        def plugins_ready():
            plugins = [p for p in api("/api/plugin?" + location_query)["data"] if p.get("id", "").startswith("fm.primary.")]
            return plugins if len(plugins) == 5 and all(p["state"]["status"] == "active" for p in plugins) else None

        until(plugins_ready, "native Firstmate plugin readiness")
        configured_model = until(lambda: next((a.get("model") for a in api("/api/agent?" + location_query)["data"] if a["id"] == "build"), None), "configured build-agent model")
        assert configured_model == {"providerID": "fixture", "id": "native", "variant": "proof"}, configured_model
        sid = create_session(project, configured_model)
        api(f"/api/session/{sid}/prompt", {"text": "Native plugin smoke test."})
        until(lambda: api(f"/api/session/{sid}")["data"].get("outcome") == "succeeded", "native prompt completion")
        firstmate = [p for p in api("/api/plugin")["data"] if p.get("id", "").startswith("fm.primary.")]
        assert len(firstmate) == 5 and all(p["state"]["status"] == "active" for p in firstmate), firstmate
        print(f"ok - OpenCode {version} loaded all five V2 Firstmate plugins")
        context = lambda: api(f"/api/session/{sid}/context")["data"]
        until(lambda: sum(m["type"] == "user" and "session-start:" in m.get("text", "") for m in context()) == 1, "native startup nudge")
        assert any(r.get("fixture_variant") == "proof" for r in requests), "selected native agent model variant did not reach the provider"
        print("ok - V2 parses the build-agent model variant and applies it when selected")
        for case, reason in (("CASE_CD", "persistent-cd"), ("CASE_ARM", "watcher-redirection")):
            admitted = api(f"/api/session/{sid}/prompt", {"text": case})["data"]["id"]

            def completed_context():
                messages = context()
                index = next((i for i, m in enumerate(messages) if m["id"] == admitted), None)
                return messages if index is not None and any(m["type"] == "idle" for m in messages[index + 1:]) else None

            messages = until(completed_context, case + " completion")
            tools = [c for m in messages for c in m.get("content", []) if c.get("type") == "tool" and c.get("state", {}).get("input", {}).get("command") == commands[case]]
            assert tools and tools[-1]["state"]["status"] == "error", tools
            assert reason in tools[-1]["state"]["error"]["message"]
            assert not (lab / "cd-escaped").exists() and not (project / "arm-escaped").exists()
            print(f"ok - native shell execute.before rejects {reason} before execution")
        (fmhome / "state/task.meta").write_text("project=fixture\n")
        worker_query = urllib.parse.urlencode({"location[directory]": str(worker)})
        until(lambda: any(p.get("id") == "fm.busy-state" and p["state"]["status"] == "active"
                          for p in api("/api/plugin?" + worker_query)["data"]), "generated worker plugin readiness")
        worker_record = worker_state / "native-worker.busy-state"
        worker_marker = worker_state / "native-worker.turn-ended"
        def worker_fields():
            return dict(item.split("=", 1) for item in worker_record.read_text().split()[1:])

        worker_seed = worker_fields()
        assert not worker_marker.exists()
        worker_id = create_session(worker, configured_model)

        foreign_id = create_session(foreign, configured_model)
        foreign_plugins = ["fm.primary.turnend-guard", "fm.primary.watch-arm", "fm.busy-state"]
        api(f"/api/session/{foreign_id}/prompt", {"text": "CASE_FOREIGN_SUCCESS"})
        until(lambda: outcome(foreign_id, "succeeded"), "foreign successful turn")
        until(lambda: processed(foreign_id, "succeeded", foreign_plugins), "plugins processed foreign success")

        api(f"/api/session/{foreign_id}/prompt", {"text": "CASE_INTERRUPT_FOREIGN"})
        until(slow_entered.is_set, "held foreign turn")
        assert api(f"/api/session/{foreign_id}/interrupt?resume=false", method="POST")["interrupted"]
        slow_release.set()
        until(lambda: processed(foreign_id, "interrupted", foreign_plugins), "plugins processed foreign interruption")
        messages = api(f"/api/session/{foreign_id}/context")["data"]
        submitted = [m.get("text") for m in messages if m["type"] == "user"]
        assert submitted == ["CASE_FOREIGN_SUCCESS", "CASE_INTERRUPT_FOREIGN"], submitted
        assert outcome(foreign_id, "interrupted"), "the foreign session resumed after manual interruption"
        foreign_turns = []
        for request in requests:
            user_inputs = [message["content"] for message in request.get("messages", []) if message["role"] == "user"]
            if request.get("tools") and "CASE_FOREIGN_SUCCESS" in user_inputs:
                foreign_turns.append(user_inputs[-1])
        assert foreign_turns == ["CASE_FOREIGN_SUCCESS", "CASE_INTERRUPT_FOREIGN"], foreign_turns
        assert worker_fields() == worker_seed and not worker_marker.exists(), "foreign activity changed the worker"
        print("ok - foreign success and manual interruption leave supervision, provider and worker state untouched")

        slow_entered.clear()
        slow_release.clear()
        api(f"/api/session/{worker_id}/prompt", {"text": "CASE_INTERRUPT_WORKER"})
        until(slow_entered.is_set, "held worker turn")
        def owned_start():
            record = worker_fields()
            return record["gen"] == worker_seed["gen"] and int(record["seq"]) == int(worker_seed["seq"]) + 1 \
                and (record["state"], record["source"], record["event"]) == ("busy", "opencode-plugin", "session-execution-started")

        until(owned_start, "generated worker records busy after its launch fixture seed")
        assert api(f"/api/session/{worker_id}/interrupt?resume=false", method="POST")["interrupted"]
        slow_release.set()
        until(lambda: processed(worker_id, "interrupted", ["fm.busy-state"]), "generated worker processes interruption")
        assert worker_marker.exists()
        record = worker_fields()
        assert record["gen"] == worker_seed["gen"] and int(record["seq"]) == int(worker_seed["seq"]) + 2
        assert (record["state"], record["source"], record["event"]) == ("idle", "opencode-plugin", "session-execution-interrupted")
        print("ok - generated worker plugin records native activity in order and emits its own turn notification")
        slow_entered.clear()
        slow_release.clear()

        api(f"/api/session/{sid}/prompt", {"text": "CASE_GUARD"})
        until(lambda: any("TURN WOULD END BLIND" in m.get("text", "") for m in context()), "native turn-end guard follow-up")
        print("ok - native terminal event admits a turn-end guard follow-up")
        # The session lock comes from the real lock script in a native tool
        # shell, whose parent is OpenCode's opencode-pty helper; the lock must
        # name the server the plugins run in, or the watcher below never arms
        # and the turn-end guard queues another blind follow-up.
        session_lock = fmhome / "state/.lock"
        api(f"/api/session/{sid}/prompt", {"text": "CASE_LOCK"})
        until(lambda: (project / "lock.out").exists() and "lock acquired" in (project / "lock.out").read_text(), "session lock from a native tool shell")
        ancestry = (project / "shell-parent.txt").read_text()
        assert "opencode-pty" in ancestry, ("the native tool shell no longer runs under opencode-pty", ancestry)
        holder = session_lock.read_text().split()[0]
        chain = [line.split(None, 3) for line in ancestry.splitlines() if line.split()]
        pty_line = next((fields for fields in chain if len(fields) > 2 and "opencode-pty" in fields[2]), None)
        assert pty_line is not None and pty_line[1] == holder, (pty_line, holder, ancestry)
        identity = subprocess.run(["ps", "-o", "comm=,args=", "-p", holder], capture_output=True, text=True).stdout
        assert "opencode-pty" not in identity and " serve" in identity, (holder, identity, ancestry)
        assert holder == str(process.pid), (holder, process.pid, identity, ancestry)
        print("ok - the session lock taken from a native tool shell under opencode-pty names the server")
        lock = fmhome / "state/.watch.lock/pid"
        until(lock.exists, "watcher arming")

        def terminal_counts():
            counts = {}
            if progress.exists():
                for entry in progress.read_text().splitlines(keepends=True):
                    if entry.endswith("\n"):
                        plugin, kind, session = json.loads(entry)
                        if kind == "session.execution.succeeded" and session == sid:
                            counts[plugin] = counts.get(plugin, 0) + 1
            return counts

        # CASE_GUARD's own follow-up turn ends before CASE_LOCK runs and may
        # queue a second blind message while its exemption latch is spent, so
        # the no-blind baseline is taken only once the lock turn's terminal
        # handlers have settled, and proven on a fresh turn after the lock.
        previous = terminal_counts()
        for _ in range(60):
            time.sleep(0.5)
            current = terminal_counts()
            if current == previous:
                break
            previous = current
        blind_before = sum("TURN WOULD END BLIND" in m.get("text", "") for m in context())
        baseline = terminal_counts()
        api(f"/api/session/{sid}/prompt", {"text": "Native plugin smoke test."})
        until(lambda: all(terminal_counts().get(p, 0) >= baseline.get(p, 0) + 1
                          for p in ("fm.primary.turnend-guard", "fm.primary.watch-arm")),
              "post-lock turn terminal processed by guard and watch-arm")
        assert lock.exists()
        blind_after = sum("TURN WOULD END BLIND" in m.get("text", "") for m in context())
        assert blind_after == blind_before, (blind_before, blind_after)
        print("ok - watch-arm plugin armed on the tool-shell lock and queued no blind follow-up")
        first_watcher = lock.read_text().strip()
        (fmhome / "state/task.status").write_text("done: native fixture notification\n")
        until(lambda: any("WATCHER FIRED" in m.get("text", "") for m in context()), "native watcher notification")
        until(lambda: lock.exists() and lock.read_text().strip() != first_watcher, "successor watcher")
        print("ok - native watcher prompt delivery preserves a live successor")
        api(f"/api/session/{sid}/prompt", {"text": "CASE_INTERRUPT"})
        until(slow_entered.is_set, "controlled active native model turn")
        assert api(f"/api/session/{sid}/interrupt?resume=false", method="POST")["interrupted"]
        slow_release.set()
        until(lambda: api(f"/api/session/{sid}")["data"].get("outcome") == "interrupted", "interrupted native turn")
        assert lock.exists()
        print("ok - native interrupted turn retains watcher supervision")
        api(f"/api/session/{sid}/prompt", {"text": "CASE_FAIL"})
        until(lambda: api(f"/api/session/{sid}")["data"].get("outcome") == "failed", "failed native turn")
        assert lock.exists()
        assert sum(m["type"] == "user" and "session-start:" in m.get("text", "") for m in context()) == 1
        print("ok - native failed turn retains supervision and startup remains exactly once")
    finally:
        slow_release.set()
        try:
            subprocess.run([str(project / "bin/fm-watch-arm.sh"), "--stop"], cwd=project, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
        finally:
            process.terminate()
            try:
                process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
            provider.shutdown()
            provider.server_close()
            log.close()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="fm-opencode-v2-live-") as directory:
        run(Path(directory).resolve())
    print("ok - private OpenCode server, provider, watcher, configuration and database cleaned")
