#!/usr/bin/env python3
"""TaskHub runner: lets the TaskHub app run actions on this device.

It watches the `hub` branch of your private TaskHub data repo. When the app
files a request addressed to this device, the runner checks it, runs the
matching action from YOUR local allow-list, and writes the output back.

What it will and won't do:
  * It only runs actions listed in actions.toml on this device. A request can
    name an action and fill in its parameters; it can never carry a command.
  * Every request must be signed with the pairing code you copied from the
    app. Someone with access to the repo but not the code can run nothing.
  * Requests expire after a few minutes and run at most once.
  * Parameters reach the command as environment variables ($P_NAME), never
    pasted into the command line.

Usage:
    python3 taskhub_runner.py setup            # one-time, asks a few questions
    python3 taskhub_runner.py run              # watch and run (Ctrl-C to stop)
    python3 taskhub_runner.py status           # show config and actions
    python3 taskhub_runner.py install-service  # start automatically (systemd or Termux:Boot)
    python3 taskhub_runner.py unregister       # remove this device from the app

Needs Python 3.11+, git, and git access to the data repo
(on a new machine: install the GitHub CLI and run `gh auth login`).
"""
import argparse
import hashlib
import hmac
import json
import os
import platform
import re
import shutil
import socket
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

try:
    import tomllib
except ModuleNotFoundError:  # Python < 3.11
    sys.exit("TaskHub runner needs Python 3.11 or newer.")

VERSION = "1.0"
BRANCH = "hub"
HOME = Path(os.environ.get("TASKHUB_RUNNER_HOME") or Path.home() / ".config" / "taskhub-runner")
CONFIG, ACTIONS, STATE, REPO, OUTBOX = HOME / "config.toml", HOME / "actions.toml", HOME / "state.json", HOME / "repo", HOME / "outbox"

ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,40}$")
PARAM_RE = re.compile(r"^[a-z][a-z0-9_]{0,30}$")
DEVICE_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,30}$")
UUID_RE = re.compile(r"^[0-9a-f-]{8,64}$")
DEFAULT_PATTERN = r"^[^\x00-\x1f]{0,200}$"
MAX_LIFETIME = timedelta(minutes=15)
CLOCK_SKEW = timedelta(minutes=2)
MAX_OUTPUT = 8000

SAMPLE_ACTIONS = '''# Actions this device is willing to run for TaskHub. Nothing else can run.
#
# [actions.<id>]         id: lowercase letters, digits, - and _
# label   = "Shown on the button in the app"
# run     = "the command"        (runs with bash in your home folder)
# safe    = true                 (optional: the assistant may run it without asking you)
# timeout = 60                   (optional, seconds; default 60)
#
# Parameters arrive as environment variables named $P_<NAME>. Always quote them.
# [actions.<id>.params.<name>]
# label   = "Shown next to the input"
# pattern = '^regex the value must match$'
# default = "optional default"

[actions.uptime]
label = "Uptime"
run = "uptime"
safe = true

[actions.disk]
label = "Disk space"
run = "df -h ~"
safe = true

[actions.ping]
label = "Ping a host"
run = 'ping -c 3 "$P_HOST"'
timeout = 30

[actions.ping.params.host]
label = "Host"
pattern = '^[A-Za-z0-9.-]{1,80}$'

# An action on another machine over SSH, using this device's own keys:
# [actions.server-load]
# label = "Server load"
# run = "ssh -o BatchMode=yes myserver uptime"
'''


# ---------- small helpers ----------
def now() -> datetime:
    return datetime.now(timezone.utc)


def iso(dt: datetime) -> str:
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{dt.microsecond // 1000:03d}Z"


def parse_iso(s) -> datetime | None:
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00")).astimezone(timezone.utc)
    except ValueError:
        return None


def log(msg: str) -> None:
    print(f"[{datetime.now().strftime('%H:%M:%S')}] {msg}", flush=True)


def is_termux() -> bool:
    return "com.termux" in os.environ.get("PREFIX", "")


# ---------- signing (must match hubproto.js in the app) ----------
def canonical(req: dict) -> str:
    params = req.get("params") or {}
    lines = [f"{k}={params[k]}" for k in sorted(params)]
    return "\n".join([
        "taskhub-request-v1", str(req.get("id", "")), str(req.get("device", "")), str(req.get("action", "")),
        "\n".join(lines), str(req.get("created", "")), str(req.get("expires", "")), str(req.get("origin", "")),
    ])


def sign(secret: str, req: dict) -> str:
    return hmac.new(secret.encode(), canonical(req).encode(), hashlib.sha256).hexdigest()


# ---------- config ----------
def load_config() -> dict:
    if not CONFIG.exists():
        sys.exit(f"Not set up yet. Run: python3 {Path(__file__).name} setup")
    cfg = tomllib.loads(CONFIG.read_text())
    for key in ("repo", "device", "secret"):
        if not cfg.get(key):
            sys.exit(f"{CONFIG} is missing '{key}'. Run setup again.")
    cfg.setdefault("poll", 10)
    cfg.setdefault("heartbeat", 600)
    cfg.setdefault("remote", f"https://github.com/{cfg['repo']}.git")
    return cfg


def load_actions() -> dict:
    """Read and validate the allow-list. Invalid entries are skipped, loudly."""
    if not ACTIONS.exists():
        return {}
    try:
        raw = tomllib.loads(ACTIONS.read_text()).get("actions", {})
    except tomllib.TOMLDecodeError as e:
        log(f"actions.toml has a syntax error, so no actions are available: {e}")
        return {}
    out = {}
    for aid, a in raw.items():
        if not ID_RE.match(aid) or not isinstance(a, dict) or not isinstance(a.get("run"), str) or not a["run"].strip():
            log(f"Skipping action '{aid}': needs a valid id and a 'run' command.")
            continue
        params = {}
        bad = False
        for pname, p in (a.get("params") or {}).items():
            p = p if isinstance(p, dict) else {}
            pattern = p.get("pattern", DEFAULT_PATTERN)
            try:
                re.compile(pattern)
            except re.error:
                bad = True
            if not PARAM_RE.match(pname):
                bad = True
            params[pname] = {"label": str(p.get("label", pname)), "pattern": pattern, "default": str(p.get("default", ""))}
        if bad:
            log(f"Skipping action '{aid}': a parameter has a bad name or pattern.")
            continue
        out[aid] = {
            "label": str(a.get("label", aid)), "run": a["run"], "safe": a.get("safe") is True,
            "timeout": max(1, min(int(a.get("timeout", 60)), 3600)), "params": params,
        }
    return out


def load_state() -> dict:
    try:
        return json.loads(STATE.read_text())
    except (OSError, ValueError):
        return {"handled": {}}


def save_state(state: dict) -> None:
    cutoff = time.time() - 2 * 86400
    state["handled"] = {k: v for k, v in state.get("handled", {}).items() if v > cutoff}
    tmp = STATE.with_suffix(".tmp")
    tmp.write_text(json.dumps(state))
    tmp.replace(STATE)


# ---------- git ----------
def git(*args: str, check: bool = True, cwd: Path = REPO) -> subprocess.CompletedProcess:
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0"}  # never hang waiting for a password
    p = subprocess.run(["git", *args], cwd=cwd, env=env, capture_output=True, text=True)
    if check and p.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed: {(p.stderr or p.stdout).strip()[:400]}")
    return p


def ensure_repo(cfg: dict) -> None:
    """Make sure we have a local checkout of the `hub` branch, creating the branch if it's new."""
    if not (REPO / ".git").exists():
        REPO.mkdir(parents=True, exist_ok=True)
        git("init", "-q")
        git("remote", "add", "origin", cfg["remote"])
    git("remote", "set-url", "origin", cfg["remote"])
    git("config", "user.name", f"taskhub-runner ({cfg['device']})")
    git("config", "user.email", "taskhub-runner@localhost")
    if git("fetch", "-q", "origin", BRANCH, check=False).returncode == 0:
        git("checkout", "-q", "-B", BRANCH, f"origin/{BRANCH}")
        return
    if git("ls-remote", "--exit-code", "origin", check=False).returncode not in (0, 2):
        raise RuntimeError(f"Can't reach {cfg['remote']}. Check the repo name and that git can log in (try: gh auth login, then gh auth setup-git).")
    # First runner ever: start an empty branch that holds only hub traffic, so
    # the history of your tasks on the main branch stays clean.
    log(f"Creating the '{BRANCH}' branch in {cfg['repo']}.")
    git("symbolic-ref", "HEAD", f"refs/heads/{BRANCH}")
    (REPO / "README.md").write_text("Traffic between the TaskHub app and your device runners. Managed automatically.\n")
    git("add", "README.md")
    git("commit", "-q", "-m", "hub: start")
    git("push", "-q", "-u", "origin", BRANCH)


def sync() -> bool:
    if git("fetch", "-q", "origin", BRANCH, check=False).returncode != 0:
        return False
    git("reset", "-q", "--hard", f"origin/{BRANCH}")
    return True


def publish(writes: dict, deletes: list, message: str) -> bool:
    """Apply file changes on top of the latest remote state and push. Retries if someone pushed first."""
    for attempt in range(4):
        if not sync():
            time.sleep(2)
            continue
        for rel, text in writes.items():
            path = REPO / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text)
        for rel in deletes:
            (REPO / rel).unlink(missing_ok=True)
        git("add", "-A")
        if git("diff", "--cached", "--quiet", check=False).returncode == 0:
            return True  # nothing to change
        git("commit", "-q", "-m", message)
        if git("push", "-q", "origin", BRANCH, check=False).returncode == 0:
            return True
        time.sleep(1 + attempt)
    return False


# ---------- the work ----------
def device_card(cfg: dict, actions: dict) -> dict:
    return {
        "v": 1, "name": cfg["device"], "runner": VERSION, "host": socket.gethostname(),
        "platform": "Android (Termux)" if is_termux() else f"{platform.system()} {platform.machine()}",
        "poll": cfg["poll"], "last_seen": iso(now()),
        "actions": [
            {"id": aid, "label": a["label"], "safe": a["safe"],
             "params": [{"name": n, "label": p["label"], "pattern": p["pattern"], "default": p["default"]} for n, p in a["params"].items()]}
            for aid, a in actions.items()
        ],
    }


def check_request(req, cfg: dict, actions: dict, state: dict) -> str | None:
    """Return None if the request may run, or the reason it may not."""
    if not isinstance(req, dict) or not UUID_RE.match(str(req.get("id", ""))):
        return "malformed request"
    params = req.get("params") or {}
    if not isinstance(params, dict) or any(not isinstance(k, str) or not isinstance(v, str) or "\n" in v or "\r" in v for k, v in params.items()):
        return "malformed parameters"
    sig = str(req.get("sig", ""))
    if not hmac.compare_digest(sig, sign(cfg["secret"], req)):
        return "signature doesn't match: the pairing code in the app and on this device differ"
    created, expires = parse_iso(req.get("created")), parse_iso(req.get("expires"))
    if not created or not expires or expires - created > MAX_LIFETIME or created > now() + CLOCK_SKEW:
        return "bad timestamps"
    if now() > expires + CLOCK_SKEW:
        return "expired before this device saw it"
    if req["id"] in state.get("handled", {}):
        return "already handled"
    action = actions.get(str(req.get("action", "")))
    if not action:
        return f"this device has no action named '{req.get('action')}'"
    for name in params:
        if name not in action["params"]:
            return f"unknown parameter '{name}'"
    for name, spec in action["params"].items():
        value = params.get(name, spec["default"])
        if not re.fullmatch(spec["pattern"], value):
            return f"parameter '{name}' has a value this device doesn't allow"
    return None


def run_action(action: dict, params: dict) -> tuple[str, int | None, str]:
    env = dict(os.environ)
    for name, spec in action["params"].items():
        env[f"P_{name.upper()}"] = params.get(name, spec["default"])
    shell = shutil.which("bash") or shutil.which("sh") or "sh"
    try:
        p = subprocess.run([shell, "-c", action["run"]], env=env, cwd=Path.home(), stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=action["timeout"])
        out, code, status = p.stdout.decode(errors="replace"), p.returncode, "ok" if p.returncode == 0 else "failed"
    except subprocess.TimeoutExpired as e:
        out, code, status = (e.stdout or b"").decode(errors="replace") + f"\n[stopped after {action['timeout']}s]", None, "timeout"
    if len(out) > MAX_OUTPUT:
        out = out[: MAX_OUTPUT - 2000] + "\n[... output trimmed ...]\n" + out[-1800:]
    return status, code, out


def flush_outbox() -> None:
    """Results that couldn't be pushed earlier (offline) are kept here and retried."""
    pending = sorted(OUTBOX.glob("*.json")) if OUTBOX.exists() else []
    if not pending:
        return
    writes = {f"results/{f.name}": f.read_text() for f in pending}
    deletes = [f"requests/{f.name}" for f in pending]
    if publish(writes, deletes, f"hub: {len(pending)} result(s)"):
        for f in pending:
            f.unlink(missing_ok=True)


def cycle(cfg: dict, state: dict, last_card: dict) -> None:
    actions = load_actions()
    flush_outbox()
    if not sync():
        return
    me = cfg["device"]
    deletes = []

    for f in sorted((REPO / "requests").glob("*.json")) if (REPO / "requests").exists() else []:
        try:
            req = json.loads(f.read_text())
        except ValueError:
            req = None
        created = parse_iso(req.get("created")) if isinstance(req, dict) else None
        if not isinstance(req, dict) or req.get("device") != me:
            if not created or now() - created > timedelta(days=1):
                deletes.append(f"requests/{f.name}")  # litter from a device that no longer exists
            continue
        if f.stem != req.get("id"):
            deletes.append(f"requests/{f.name}")
            continue

        reason = check_request(req, cfg, actions, state)
        started = iso(now())
        result = {"v": 1, "id": req["id"], "device": me, "action": str(req.get("action", "")), "origin": str(req.get("origin", "")), "started": started}
        if reason == "already handled":
            deletes.append(f"requests/{f.name}")
            continue
        if reason:
            log(f"Refused {req.get('action')!r}: {reason}")
            result.update(status="expired" if reason.startswith("expired") else "rejected", reason=reason, finished=started, exit_code=None, output="")
        else:
            # Record it as handled BEFORE running, so a crash can never cause a second run.
            state.setdefault("handled", {})[req["id"]] = time.time()
            save_state(state)
            action = actions[req["action"]]
            log(f"Running {req['action']!r} ({action['label']})")
            status, code, out = run_action(action, req.get("params") or {})
            log(f"  -> {status}" + (f" (exit {code})" if code not in (0, None) else ""))
            result.update(status=status, exit_code=code, output=out, finished=iso(now()))
        OUTBOX.mkdir(parents=True, exist_ok=True)
        (OUTBOX / f.name).write_text(json.dumps(result, indent=2) + "\n")

    flush_outbox()

    # Housekeeping: drop results older than two weeks.
    if (REPO / "results").exists():
        cutoff = time.time() - 14 * 86400
        for f in (REPO / "results").glob("*.json"):
            try:
                finished = parse_iso(json.loads(f.read_text()).get("finished"))
            except ValueError:
                finished = None
            if not finished or finished.timestamp() < cutoff:
                deletes.append(f"results/{f.name}")

    # Heartbeat: tell the app we're here and what we can do.
    card = device_card(cfg, actions)
    strip = lambda c: {k: v for k, v in c.items() if k not in ("last_seen", "_at")}
    changed = strip(card) != strip(last_card)
    stale = time.time() - last_card.get("_at", 0) > cfg["heartbeat"]
    writes = {f"devices/{me}.json": json.dumps(card, indent=2) + "\n"} if changed or stale else {}
    if writes or deletes:
        if publish(writes, deletes, f"hub: {me} checked in") and writes:
            last_card.clear()
            last_card.update(card, _at=time.time())


# ---------- commands ----------
def cmd_setup(args) -> None:
    def ask(prompt: str, default: str = "") -> str:
        v = input(f"{prompt}{f' [{default}]' if default else ''}: ").strip()
        return v or default

    old = tomllib.loads(CONFIG.read_text()) if CONFIG.exists() else {}
    print("TaskHub runner setup. Find the values in the app under Devices.\n")
    repo = args.repo or ask("Data repo (owner/name)", old.get("repo", ""))
    default_name = re.sub(r"[^a-z0-9-]", "-", ("phone" if is_termux() else socket.gethostname()).lower()).strip("-")[:30] or "device"
    device = args.device or ask("A short name for this device", old.get("device", default_name))
    secret = args.code or ask("Pairing code from the app", old.get("secret", ""))
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo):
        sys.exit("The repo should look like owner/name.")
    if not DEVICE_RE.match(device):
        sys.exit("Device names use lowercase letters, digits and dashes.")
    if len(secret) < 20:
        sys.exit("That code looks too short. Copy the install command again from the app (Devices, then Add a computer).")
    HOME.mkdir(parents=True, exist_ok=True)
    HOME.chmod(0o700)
    lines = [f"repo = {json.dumps(repo)}", f"device = {json.dumps(device)}", f"secret = {json.dumps(secret)}", "poll = 10"]
    if args.remote:
        lines.append(f"remote = {json.dumps(args.remote)}")
    CONFIG.write_text("\n".join(lines) + "\n")
    CONFIG.chmod(0o600)
    if not ACTIONS.exists():
        ACTIONS.write_text(SAMPLE_ACTIONS)
        print(f"\nWrote three starter actions to {ACTIONS}. Edit that file to add your own.")
    cfg = load_config()
    try:
        ensure_repo(cfg)
    except RuntimeError as e:
        sys.exit(f"\nSaved, but git can't reach the repo yet:\n  {e}")
    print(f"\nAll set. Start it with:\n  python3 {Path(__file__).resolve()} run\nTo start it automatically from now on:\n  python3 {Path(__file__).resolve()} install-service")


def cmd_run(args) -> None:
    cfg = load_config()
    ensure_repo(cfg)
    state, last_card = load_state(), {}
    log(f"Watching {cfg['repo']} as '{cfg['device']}' with {len(load_actions())} action(s). Ctrl-C to stop.")
    while True:
        try:
            cycle(cfg, state, last_card)
        except RuntimeError as e:
            log(f"Problem, will retry: {e}")
        except KeyboardInterrupt:
            raise
        if args.once:
            return
        try:
            time.sleep(cfg["poll"])
        except KeyboardInterrupt:
            log("Stopped.")
            return


def cmd_status(args) -> None:
    cfg = load_config()
    print(f"Repo:    {cfg['repo']}\nDevice:  {cfg['device']}\nConfig:  {CONFIG}\nActions: {ACTIONS}")
    for aid, a in load_actions().items():
        extra = f"  params: {', '.join(a['params'])}" if a["params"] else ""
        print(f"  - {aid}: {a['label']}{' (safe)' if a['safe'] else ''}{extra}")


def cmd_install_service(args) -> None:
    load_config()
    script = Path(__file__).resolve()
    if is_termux():
        boot = Path.home() / ".termux" / "boot"
        boot.mkdir(parents=True, exist_ok=True)
        f = boot / "taskhub-runner"
        f.write_text(f"#!/data/data/com.termux/files/usr/bin/sh\ntermux-wake-lock\nexec python3 {script} run >> {HOME}/runner.log 2>&1\n")
        f.chmod(0o755)
        print(f"Wrote {f}.\nInstall the Termux:Boot app and open it once; the runner then starts whenever the phone boots.\nTo start it right now: nohup sh {f} &")
        return
    if not shutil.which("systemctl"):
        sys.exit(f"No systemd here. Start it yourself at login with: python3 {script} run")
    unit = Path.home() / ".config" / "systemd" / "user" / "taskhub-runner.service"
    unit.parent.mkdir(parents=True, exist_ok=True)
    unit.write_text(f"[Unit]\nDescription=TaskHub runner\nAfter=network-online.target\n\n[Service]\nExecStart={sys.executable} {script} run\nRestart=always\nRestartSec=15\n\n[Install]\nWantedBy=default.target\n")
    subprocess.run(["systemctl", "--user", "daemon-reload"], check=False)
    p = subprocess.run(["systemctl", "--user", "enable", "--now", "taskhub-runner.service"], check=False)
    print("Started, and it will start again at every login." if p.returncode == 0 else f"Wrote {unit}, but systemctl couldn't start it.")
    print("Logs: journalctl --user -u taskhub-runner -f\nStop: systemctl --user disable --now taskhub-runner")


def cmd_unregister(args) -> None:
    cfg = load_config()
    ensure_repo(cfg)
    ok = publish({}, [f"devices/{cfg['device']}.json"], f"hub: {cfg['device']} removed")
    print("Removed this device from the app." if ok else "Couldn't reach the repo; try again.")


def main() -> None:
    ap = argparse.ArgumentParser(description="TaskHub device runner")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("setup", help="one-time setup")
    s.add_argument("--repo"); s.add_argument("--device"); s.add_argument("--code"); s.add_argument("--remote", help=argparse.SUPPRESS)
    s.set_defaults(fn=cmd_setup)
    r = sub.add_parser("run", help="watch for requests and run them")
    r.add_argument("--once", action="store_true", help="check once and exit")
    r.set_defaults(fn=cmd_run)
    sub.add_parser("status", help="show config and actions").set_defaults(fn=cmd_status)
    sub.add_parser("install-service", help="start automatically").set_defaults(fn=cmd_install_service)
    sub.add_parser("unregister", help="remove this device from the app").set_defaults(fn=cmd_unregister)
    args = ap.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
