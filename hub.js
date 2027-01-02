// The hub screens: Home, Devices, Activity and Connections.
//
// Devices talk to the app through the `hub` branch of the data repo:
//   requests/<id>.json  written by the app (signed with the pairing code)
//   results/<id>.json   written by the runner on the device
//   devices/<name>.json written by each runner: who it is and what it offers
// See runner/taskhub_runner.py for the other half.

import { HUB_BRANCH, buildRequest, newPairingCode } from "./hubproto.js";
import { isNative, call, on, copyText } from "./native.js";
import { parseConversations } from "./chatimport.js";

const SITE = "https://svpsumanth.github.io/taskhub/";
const TERMUX_SETUP = 'mkdir -p ~/.termux && echo "allow-external-apps=true" >> ~/.termux/termux.properties && termux-reload-settings';
const SERVICES = [["claude", "Claude", true], ["chatgpt", "ChatGPT", true], ["gemini", "Gemini", false]];

const LS_KEY = "taskhub.hubKey";
const LS_DEVICES = "taskhub.devices";
const LS_ACTIVITY = "taskhub.activity";
const ONLINE_MS = 13 * 60 * 1000; // runners check in every 10 minutes
const KEEP_ENTRIES = 60;
const KEEP_OUTPUT = 4000;

const load = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; } };

export function createHub(app) {
  const { $, esc, ic, gh, toast, b64encode, b64decode, friendlyDateTime, plural, sleep } = app;

  let devices = load(LS_DEVICES, []);
  let activity = load(LS_ACTIVITY, []);
  if (!Array.isArray(devices)) devices = [];
  if (!Array.isArray(activity)) activity = [];
  const state = { loading: false, loaded: 0, hasBranch: true, error: "" };
  const waiting = new Set();
  let root = null, shown = null;
  // In the Android app: this phone as a device, and which AI sites are signed in.
  let phone = null, signedIn = {};
  let phoneBlocked = false; // Android stopped asking for the Termux permission


  const pairingCode = () => localStorage.getItem(LS_KEY) || "";
  // The device password (the runner calls it the pairing code) signs every request to
  // a computer. Nobody has to read it: it is made here the first time a computer is
  // added, and it travels inside the install command.
  const ensureCode = () => {
    if (!pairingCode() && app.configured() && state.loaded && !devices.length) localStorage.setItem(LS_KEY, newPairingCode());
    return pairingCode();
  };
  // Computers were set up from another phone or browser: this one has to be given
  // their password, because a new one would be refused by every computer.
  const needsPassword = () => !pairingCode() && devices.length > 0;
  const saveDevices = () => localStorage.setItem(LS_DEVICES, JSON.stringify(devices));
  const saveActivity = () => {
    activity = activity.slice(0, KEEP_ENTRIES);
    localStorage.setItem(LS_ACTIVITY, JSON.stringify(activity));
  };
  const refresh = () => { if (root && shown) draw(); app.hubChanged?.(); };

  // ---------- GitHub (hub branch) ----------
  const hubPath = (p) => `${app.repoPath()}/contents/${p.split("/").map(encodeURIComponent).join("/")}`;
  const hubGet = (p) => gh(app.settings().token, `${hubPath(p)}?ref=${HUB_BRANCH}`);
  const hubPut = (p, text, message) => gh(app.settings().token, hubPath(p), {
    method: "PUT", body: JSON.stringify({ message, content: b64encode(text), branch: HUB_BRANCH }),
  });
  const readJSON = (r) => { try { return JSON.parse(b64decode(r.data.content)); } catch { return null; } };

  async function loadDevices(force = false) {
    if (!app.configured() || state.loading) return;
    if (!force && Date.now() - state.loaded < 30_000) return;
    state.loading = true; state.error = "";
    refresh();
    try {
      const dir = await hubGet("devices");
      if (dir.status === 404) { state.hasBranch = false; devices = []; }
      else if (!dir.ok || !Array.isArray(dir.data)) throw new Error(`GitHub said ${dir.status}`);
      else {
        state.hasBranch = true;
        const files = dir.data.filter((f) => f.type === "file" && f.name.endsWith(".json")).slice(0, 20);
        const cards = await Promise.all(files.map((f) => hubGet(`devices/${f.name}`).then(readJSON)));
        devices = cards.filter((d) => d && typeof d.name === "string" && Array.isArray(d.actions))
          .sort((a, b) => a.name.localeCompare(b.name));
      }
      state.loaded = Date.now();
      saveDevices();
    } catch (err) {
      state.error = err instanceof TypeError ? "Can't reach GitHub right now." : `Couldn't load devices: ${err.message}`;
    } finally {
      state.loading = false;
      refresh();
      app.rerenderHead();
    }
  }

  // ---------- this phone (Android app only) ----------
  async function loadPhone() {
    if (!isNative()) return;
    try { phone = await call("phone.device"); } catch { phone = null; }
    refresh();
    app.rerenderHead();
  }
  async function loadSignedIn() {
    if (!isNative()) return;
    try { signedIn = await call("connector.status"); } catch { signedIn = {}; }
    if (shown === "connections") draw();
    app.hubChanged?.();
  }
  const phoneReady = () => Boolean(phone?.termux.installed && phone.termux.permitted);
  const allDevices = () => (phone ? [{ name: phone.name, platform: phone.platform, local: true, actions: phone.actions }, ...devices] : devices);

  async function runLocal(device, action, params, origin) {
    const entry = {
      id: `local-${Date.now().toString(36)}`, device: device.name, action: action.id, label: action.label, params, origin, local: true,
      created: new Date().toISOString(), expires: new Date(Date.now() + ((action.timeout || 60) + 30) * 1000).toISOString(), status: "sent",
    };
    activity.unshift(entry);
    saveActivity();
    refresh();
    try { applyResult(entry, await call("phone.run", { id: action.id, params })); }
    catch (err) { entry.status = "failed"; entry.reason = err.message; entry.finished = new Date().toISOString(); }
    saveActivity();
    refresh();
    app.rerenderHead();
    return entry;
  }

  // ---------- running an action ----------
  const findDevice = (name) => allDevices().find((d) => d.name === name);
  const isOnline = (d) => d.local || Date.now() - Date.parse(d.last_seen) < ONLINE_MS;
  const isPending = (e) => e.status === "sending" || e.status === "sent";

  function applyResult(entry, res) {
    entry.status = ["ok", "failed", "timeout", "rejected", "expired"].includes(res.status) ? res.status : "failed";
    entry.exit_code = res.exit_code ?? null;
    entry.output = String(res.output || "").slice(0, KEEP_OUTPUT);
    entry.reason = /signature doesn't match/i.test(res.reason || "")
      ? "That computer was set up with a different device password. Copy the password from the phone or browser where the hub already works (Settings, then Device password) and paste it here."
      : res.reason || "";
    entry.finished = res.finished || new Date().toISOString();
  }

  async function waitFor(entry) {
    if (waiting.has(entry.id)) return entry;
    waiting.add(entry.id);
    try {
      const deadline = Date.parse(entry.expires) + 30_000;
      let tries = 0;
      while (Date.now() < deadline) {
        await sleep(tries++ < 20 ? 3000 : 10_000);
        let r;
        try { r = await hubGet(`results/${entry.id}.json`); } catch { continue; } // offline: keep waiting
        if (r.ok && r.data?.content) {
          const res = readJSON(r);
          if (res) { applyResult(entry, res); break; }
        }
      }
      if (isPending(entry)) { entry.status = "no-response"; entry.finished = new Date().toISOString(); }
    } finally {
      waiting.delete(entry.id);
      saveActivity();
      refresh();
      app.rerenderHead();
    }
    return entry;
  }

  // Ask a device to run one of its actions. Returns the activity entry once
  // the device has answered (or the request expired).
  async function runAction(deviceName, actionId, params = {}, origin = "user") {
    const device = findDevice(deviceName);
    const action = device?.actions.find((a) => a.id === actionId);
    if (!action) throw new Error(`${deviceName} has no action "${actionId}".`);
    if (!device.local && !pairingCode()) throw new Error("This phone or browser isn't linked to your computers yet. Open Devices to link it.");
    for (const p of action.params || []) {
      const v = params[p.name] ?? p.default ?? "";
      let ok = !/[\r\n]/.test(v);
      try { ok = ok && new RegExp(p.pattern).test(v); } catch { /* the device checks it anyway */ }
      if (!ok) throw new Error(`"${v}" isn't allowed for ${p.label}.`);
      params[p.name] = v;
    }
    if (device.local) return runLocal(device, action, params, origin);
    const req = await buildRequest(pairingCode(), { device: deviceName, action: actionId, params, origin });
    const entry = { id: req.id, device: deviceName, action: actionId, label: action.label, params, origin, created: req.created, expires: req.expires, status: "sending" };
    activity.unshift(entry);
    saveActivity();
    refresh();
    try {
      const put = await hubPut(`requests/${req.id}.json`, JSON.stringify(req, null, 2) + "\n", `hub: ask ${deviceName} to run ${actionId}`);
      if (!put.ok) throw new Error(put.status === 404 ? "the hub branch is missing. Start a runner first." : `GitHub refused it (${put.status}).`);
    } catch (err) {
      entry.status = "failed";
      entry.reason = err instanceof TypeError ? "Couldn't reach GitHub." : `Couldn't send: ${err.message}`;
      entry.finished = new Date().toISOString();
      saveActivity();
      refresh();
      return entry;
    }
    entry.status = "sent";
    saveActivity();
    refresh();
    return waitFor(entry);
  }

  // Pick up anything left waiting by an earlier visit, and results from other devices.
  async function refreshActivity() {
    for (const e of activity) {
      if (!isPending(e)) continue;
      if (e.local) { if (Date.now() > Date.parse(e.expires)) { e.status = "no-response"; e.finished = e.expires; } continue; }
      if (!app.configured()) continue;
      if (Date.now() > Date.parse(e.expires) + 30_000) { e.status = "no-response"; e.finished = e.expires; }
      else waitFor(e);
    }
    try {
      if (!app.configured()) throw new Error("not connected");
      const dir = await hubGet("results");
      if (dir.ok && Array.isArray(dir.data)) {
        const known = new Set(activity.map((e) => e.id));
        const fresh = dir.data.filter((f) => f.name.endsWith(".json") && !known.has(f.name.slice(0, -5))).slice(-15);
        const results = (await Promise.all(fresh.map((f) => hubGet(`results/${f.name}`).then(readJSON)))).filter(Boolean);
        for (const res of results) {
          const label = findDevice(res.device)?.actions.find((a) => a.id === res.action)?.label || res.action;
          const entry = { id: res.id, device: res.device, action: res.action, label, params: {}, origin: res.origin || "user", created: res.started, expires: res.started };
          applyResult(entry, res);
          activity.push(entry);
        }
        activity.sort((a, b) => (b.created || "").localeCompare(a.created || ""));
      }
    } catch { /* offline: show what we have */ }
    saveActivity();
    refresh();
  }

  // ---------- GitHub issues and review requests as suggestions ----------
  let inboxBusy = false;
  async function checkGithubInbox(force = false) {
    const s = app.settings(), m = app.meta();
    if (!app.configured() || !s.githubInbox || inboxBusy) return null;
    if (!force && m.ghInboxAt && Date.now() - m.ghInboxAt < 30 * 60e3) return null;
    inboxBusy = true;
    try {
      const [assigned, reviews] = await Promise.all([
        gh(s.token, "/issues?filter=assigned&state=open&per_page=50"),
        gh(s.token, `/search/issues?q=${encodeURIComponent("is:open is:pr review-requested:@me archived:false")}&per_page=30`),
      ]);
      if (!assigned.ok && !reviews.ok) throw new Error(`GitHub said ${assigned.status}`);
      const found = [
        ...(Array.isArray(assigned.data) ? assigned.data : []).map((i) => ({ i, review: false })),
        ...(Array.isArray(reviews.data?.items) ? reviews.data.items : []).map((i) => ({ i, review: true })),
      ];
      const known = new Set(app.allTasks().map((t) => t.source?.ref).filter(Boolean));
      let added = 0;
      for (const { i, review } of found) {
        const repo = (i.repository?.full_name || String(i.repository_url || "").split("/repos/")[1] || "").trim();
        if (!repo || !i.number || !i.title) continue;
        const ref = `github:${repo}#${i.number}${review ? ":review" : ""}`;
        if (known.has(ref)) continue;
        known.add(ref);
        const isPR = Boolean(i.pull_request);
        app.addTask({
          title: `${review ? "Review" : isPR ? "Finish" : "Fix"}: ${String(i.title).slice(0, 140)}`,
          notes: `${repo}#${i.number}\n${i.html_url || ""}`,
          status: "suggested", priority: 3, tags: ["github"],
          source: { type: "github", label: `${repo}#${i.number}`, ref, url: i.html_url || "" },
        });
        added++;
      }
      m.ghInboxAt = Date.now(); m.ghInboxError = "";
      app.saveMeta();
      return added;
    } catch (err) {
      m.ghInboxError = err instanceof TypeError ? "Couldn't reach GitHub." : String(err.message || err);
      app.saveMeta();
      return null;
    } finally {
      inboxBusy = false;
      if (shown === "connections") draw();
    }
  }

  // ---------- rendering helpers ----------
  function ago(isoTime) {
    const ms = Date.now() - Date.parse(isoTime);
    if (isNaN(ms)) return "";
    if (ms < 90_000) return "just now";
    if (ms < 3600_000) return `${Math.round(ms / 60_000)} min ago`;
    if (ms < 24 * 3600_000) return `${Math.round(ms / 3600_000)} h ago`;
    return friendlyDateTime(isoTime);
  }
  const deviceIcon = (d) => (/android|termux/i.test(d.platform || "") ? "phone" : /server/i.test(d.name) ? "server" : "monitor");
  const STATUS = {
    sending: ["busy", "Sending…"], sent: ["busy", "Waiting for the device…"], ok: ["good", "Done"],
    failed: ["bad", "Failed"], timeout: ["bad", "Took too long"], rejected: ["bad", "Refused"],
    expired: ["bad", "Expired"], "no-response": ["bad", "No response"],
  };
  function statusText(e) {
    const [, text] = STATUS[e.status] || ["", e.status];
    if (e.status === "failed" && e.exit_code != null) return `Failed (exit ${e.exit_code})`;
    if (e.status === "no-response") return e.local ? "No response from Termux." : `No response. Is the runner on ${e.device} running?`;
    if ((e.status === "rejected" || e.status === "failed") && e.reason) return `${text}: ${e.reason}`;
    return text;
  }
  function entryHTML(e, { open = false, withDevice = true } = {}) {
    const [cls] = STATUS[e.status] || [""];
    const params = Object.entries(e.params || {}).filter(([, v]) => v !== "").map(([k, v]) => `${k}: ${v}`).join(", ");
    const body = e.output ? `<pre class="out">${esc(e.output)}</pre>` : "";
    const head = `<span class="dot-wrap ${cls}"><span class="dot"></span></span>
      <span class="entry-main"><b>${esc(e.label || e.action)}</b>${params ? ` <span class="muted">${esc(params)}</span>` : ""}
        <span class="entry-sub">${withDevice ? `${esc(e.device)} · ` : ""}${esc(statusText(e))}${e.origin === "assistant" ? " · asked by the assistant" : ""} · ${esc(ago(e.finished || e.created))}</span></span>`;
    if (!body) return `<div class="entry">${head}</div>`;
    return `<details class="entry" ${open ? "open" : ""}><summary>${head}${ic("chevron")}</summary>${body}
      <div class="btn-row"><button class="btn sm ghost" data-hub="save-task" data-id="${esc(e.id)}">${ic("plus")}Save as a task</button>
      <button class="btn sm ghost" data-hub="copy" data-text="${esc(e.output)}">${ic("copy")}Copy output</button>
      ${e.status !== "ok" && e.status !== "waiting" && app.hasAI?.() ? `<button class="btn sm ghost" data-hub="ask-why" data-id="${esc(e.id)}">${ic("sparkles")}Ask the assistant</button>` : ""}</div></details>`;
  }
  const needConnect = (what) => `<div class="panel center"><div class="orb">${ic("github")}</div><h2>Connect your storage first</h2>
    <p class="muted">${esc(what)}</p><button class="btn primary" data-hub="setup" data-page="storage">${ic("github")}Connect GitHub</button></div>`;

  // ---------- Devices ----------
  const copyLine = (shown, text = shown) => `<div class="copy-line"><code>${esc(shown)}</code><button type="button" class="btn sm" data-hub="copy" data-text="${esc(text)}">${ic("copy")}Copy</button></div>`;
  const linkHTML = () => `<p class="muted">Your computers were set up from another phone or browser. To press their buttons from here too, open Settings there, copy the <b>device password</b>, and paste it here.</p>
    <div class="copy-line"><input class="input" data-pair type="password" placeholder="Device password" autocomplete="off" aria-label="Device password" /><button type="button" class="btn" data-hub="pair-enter">Use it</button></div>`;
  // One command for any machine: the installer works out what the machine is,
  // installs only what is missing, signs in to GitHub and starts the helper.
  const installerUrl = () => (isNative() ? `${SITE}runner/install.sh` : new URL("runner/install.sh", location.href).href);
  function installCommand(code = ensureCode()) {
    const s = app.settings();
    if (!code) return "";
    return `curl -fsSL ${installerUrl()} -o ~/taskhub_install.sh && sh ~/taskhub_install.sh --repo ${s.owner}/${s.repo} --code ${code}`;
  }

  // In the Android app: the phone signs in to the server over SSH (through Termux)
  // and runs the installer there, so nothing has to be pasted anywhere.
  const SSH_USER = /^[a-z_][a-z0-9_.-]{0,31}$/i, SSH_HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
  async function setUpServer(form) {
    const val = (n) => form.querySelector(`[data-ssh="${n}"]`).value.trim();
    const note = form.querySelector("[data-ssh-note]");
    const user = val("user"), host = val("host"), port = val("port") || "22";
    const name = (val("name") || host.split(".")[0]).toLowerCase().replace(/[^a-z0-9-]/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
    const bad = !SSH_HOST.test(host) ? "Type the server's address, like example.com or 192.168.1.20."
      : !SSH_USER.test(user) ? "Type the name you sign in to that server with."
        : !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535 ? "The port is a number, usually 22."
          : !name ? "Give it a short name." : !phoneReady() ? "Finish setting up this phone first (Termux has to be ready)." : "";
    note.textContent = bad;
    if (bad) return;
    const s = app.settings(), at = `${user}@${host}`, to = `-p ${port} ${at}`;
    const remote = `curl -fsSL ${installerUrl()} -o ~/taskhub_install.sh || wget -q ${installerUrl()} -O ~/taskhub_install.sh; sh ~/taskhub_install.sh --repo ${s.owner}/${s.repo} --code {{CODE}} --device ${name}`;
    try {
      const r = await app.jobs.run({
        title: `Set up ${host} so it shows up in Devices`,
        doneText: `Done. ${name} will show up in Devices within a minute.`,
        hidden: { CODE: ensureCode() },
        after: () => loadDevices(),
        steps: [
          { title: "Get SSH ready on this phone. Installs it in Termux if it is missing and makes the phone's own key", timeout: 300,
            run: 'command -v ssh >/dev/null 2>&1 || DEBIAN_FRONTEND=noninteractive pkg install -y openssh; mkdir -p ~/.ssh && chmod 700 ~/.ssh; [ -f ~/.ssh/id_ed25519 ] || ssh-keygen -q -t ed25519 -N "" -f ~/.ssh/id_ed25519' },
          { title: `Sign in to ${host} as ${user}, once. Termux opens and asks for that server's password`, timeout: 300, interactive: true,
            run: `if ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 ${to} true 2>/dev/null; then echo "This phone can already sign in."; else ssh-copy-id -o StrictHostKeyChecking=accept-new ${to}; fi` },
          { title: `Install the helper on ${host}. Termux shows a short code and an address: open the address, type the code and approve, so the server can reach your storage`, timeout: 900, interactive: true,
            run: `ssh -t ${to} '${remote}'` },
        ],
      });
      if (r.allowed && r.ok) loadDevices();
    } catch (err) { note.textContent = err.message; }
  }
  function sshFormHTML() {
    return `<div class="ssh-form" data-ssh-form>
        <input class="input" data-ssh="host" placeholder="Server address (example.com or 192.168.1.20)" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="Server address" />
        <div class="pair"><input class="input" data-ssh="user" placeholder="Your user name there" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="User name on the server" />
          <input class="input" data-ssh="name" placeholder="Name to show (optional)" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="Name to show in Devices" /></div>
        <details class="adv"><summary>It uses a different port</summary><input class="input" data-ssh="port" inputmode="numeric" placeholder="22" aria-label="SSH port" /></details>
        <div class="btn-row"><button type="button" class="btn primary" data-hub="ssh-setup">Set it up</button></div>
        <p class="status bad" data-ssh-note role="status"></p>
        <p class="muted">You'll see what it is about to do and be asked to allow it. You type the server's password yourself, in Termux; the app never sees it.</p></div>`;
  }

  function addDeviceHTML(brief = false) {
    if (needsPassword()) return linkHTML();
    const install = installCommand();
    if (!install) return `<p class="muted">${state.error ? esc(state.error) : "Checking your storage…"}</p>`;
    const paste = `<p class="muted">Open a terminal on that computer and paste this one command. It works out what the machine is, installs only what is missing, signs in to GitHub and starts the helper. It may ask for that computer's password.</p>
        ${copyLine(install.replace(pairingCode(), "••••••••"), install)}
        <p class="muted">The command carries this hub's device password, so paste it only into computers that are yours.</p>`;
    const check = `<div class="btn-row"><button type="button" class="btn sm" data-hub="refresh-devices" ${state.loading ? "disabled" : ""}>${ic("refresh")}${state.loading ? "Checking…" : "Check now"}</button></div>`;
    const body = isNative()
      ? `<ol class="steps">
          <li><b>A server you reach with SSH: let this phone do it.</b>${sshFormHTML()}</li>
          <li><b>A laptop or desktop: paste one command there.</b>${paste}</li>
          <li><b>It shows up here within a minute.</b>${check}</li></ol>`
      : `<ol class="steps">
          <li><b>Paste one command on that computer.</b>${paste}</li>
          <li><b>It shows up here within a minute.</b>${check}</li></ol>`;
    return body + (brief ? "" : `
    <p class="muted">Each computer keeps its own list of allowed actions in <code>~/.config/taskhub-runner/actions.toml</code>. The hub can only press those buttons on a computer; it can never send it a command of its own.</p>`);
  }
  // Settings: the one place the device password can be copied from or replaced.
  function passwordHTML() {
    const code = pairingCode();
    if (!code) return needsPassword() ? linkHTML() : `<p class="muted">Nothing to do here yet. A device password is made the first time you add a computer.</p>`;
    return `<p class="muted">Your computers only obey this hub because it knows this password. To use the hub from another phone or browser, copy it here and paste it there.</p>
      <div class="copy-line"><code>${"•".repeat(16)}</code><button type="button" class="btn sm" data-hub="copy" data-text="${esc(code)}">${ic("copy")}Copy</button></div>
      <details class="adv"><summary>Use the password from another device instead</summary>
        <div class="copy-line"><input class="input" data-pair type="password" placeholder="Device password" autocomplete="off" aria-label="Device password" /><button type="button" class="btn" data-hub="pair-enter">Use it</button></div></details>`;
  }

  // Setting up this phone is three things in a fixed order. `stage` names the first one
  // that is still open; "done" means an action has actually run here.
  function phoneSteps() {
    if (!phone) return { stage: "loading", html: `<p class="muted">Checking this phone…</p>` };
    const t = phone.termux, ready = phoneReady();
    const cmd = copyLine;
    const worked = ready && activity.some((e) => e.local && e.status === "ok");
    const fdroid = "https://f-droid.org/packages/com.termux/";
    const step = (done, title, body) => `<li class="${done ? "done" : ""}"><b>${done ? ic("check") : ""}${title}</b>${done ? "" : body}</li>`;
    let one;
    if (!t.installed) {
      one = step(false, "Install Termux", `<p class="muted">Actions on this phone run inside Termux. Get it from F-Droid, not from the Play Store: the Play Store version can't take commands from other apps.</p>
        <div class="btn-row"><button type="button" class="btn sm" data-hub="open-url" data-url="${fdroid}">Get Termux</button><button type="button" class="btn sm ghost" data-hub="phone-refresh">Check again</button></div>`);
    } else if (!t.supported) {
      one = step(false, "Replace this Termux", `<p class="status bad">The Termux on this phone is the Play Store version${t.version ? ` (${esc(t.version)})` : ""}. It has no way for other apps to run commands, which is why Android has nothing to allow and nothing in Settings.</p>
        <p class="muted">Uninstall it, then install the one from F-Droid. Uninstalling erases the files and packages inside Termux, so copy out anything you need first.</p>
        <div class="btn-row"><button type="button" class="btn sm" data-hub="open-url" data-url="${fdroid}">Get Termux from F-Droid</button><button type="button" class="btn sm ghost" data-hub="phone-refresh">Check again</button></div>`);
    } else one = step(true, "Termux is installed", "");
    const canAsk = t.installed && t.supported;
    const two = step(t.permitted, t.permitted ? "TaskHub may use Termux" : "Let TaskHub use Termux", !canAsk ? "" : phoneBlocked
      ? `<p class="muted">Android has stopped asking because it was refused before. Open TaskHub's page in Android's settings, then: <b>Permissions</b>, <b>Additional permissions</b> at the bottom, <b>Run commands in Termux environment</b>, <b>Allow</b>.</p>
        <div class="btn-row"><button type="button" class="btn sm" data-hub="phone-settings">Open that page</button><button type="button" class="btn sm ghost" data-hub="phone-refresh">Check again</button></div>`
      : `<p class="muted">Android will ask once. Choose Allow.</p><div class="btn-row"><button type="button" class="btn sm" data-hub="phone-grant">Allow</button></div>`);
    const three = step(worked, worked ? "Termux takes commands from TaskHub" : "Turn on one setting in Termux", !t.permitted ? "" : `<p class="muted">Copy this, open Termux, paste it and press Enter. Then come back here.</p>${cmd(TERMUX_SETUP)}
        <div class="btn-row"><button type="button" class="btn sm" data-hub="phone-termux">Open Termux</button></div>`);
    const stage = !t.installed ? "install" : !t.supported ? "replace" : !t.permitted ? (phoneBlocked ? "blocked" : "allow") : worked ? "done" : "setting";
    return { stage, fdroid, html: `<ol class="steps setup">${one}${two}${three}</ol>` };
  }
  // Runs the first action that needs no input, as a check that everything is in place.
  async function testPhone() {
    const a = phone?.actions.find((x) => !(x.params || []).length);
    if (!a) throw new Error("This phone has no action to try. Add one under Devices.");
    return runAction(phone.name, a.id, {});
  }
  async function grantPhone() {
    try { const r = await call("phone.grant"); phoneBlocked = Boolean(r && r.blocked); }
    catch (err) { toast(err.message); }
    await loadPhone();
  }

  function phoneHTML() {
    const ready = phoneReady();
    const cmd = copyLine;
    const last = activity.find((e) => e.device === phone.name);
    const steps = phoneSteps();
    const worked = steps.stage === "done";
    const notice = worked ? "" : steps.html;
    const buttons = phone.actions.length
      ? phone.actions.map((a) => `<button class="btn act" data-hub="run" data-device="${esc(phone.name)}" data-action="${esc(a.id)}" ${ready ? "" : "disabled"}>${ic("terminal")}${esc(a.label)}${a.params?.length ? "…" : ""}</button>`).join("")
      : `<span class="muted">No actions yet. Add one to get a button here.</span>`;
    return `<div class="panel device"><div class="panel-head">
        <div class="tile">${ic("phone")}</div>
        <div class="grow"><b>${esc(phone.name)}</b><span class="muted">${esc(phone.platform)}</span></div>
        <button class="btn sm ghost" data-hub="phone-edit">${ic("terminal")}Edit actions</button></div>
      ${notice}<div class="act-grid">${buttons}</div>
      ${last ? `<div class="last">${entryHTML(last, { open: true, withDevice: false })}</div>` : ""}
      <details class="adv"><summary>${worked ? "Setup and servers" : "Reaching a server"}</summary>
        ${worked ? `<p class="muted">If actions stop working after reinstalling Termux, run this once in Termux:</p>${cmd(TERMUX_SETUP)}` : ""}
        <p class="muted">To reach a server, add an action such as <code>ssh myserver uptime</code>. It uses the SSH keys you already have in Termux.</p></details></div>`;
  }

  function devicesHTML() {
    const mine = phone ? phoneHTML() : "";
    if (!app.configured()) return mine + needConnect(phone ? "Your laptop and servers reach the hub through your private storage." : "Your computers reach the hub through your private storage.");
    const code = ensureCode();
    const pairing = needsPassword() ? `<div class="panel"><div class="panel-head"><div class="tile">${ic("key")}</div><div class="grow"><b>Link this ${isNative() ? "phone" : "browser"} to your computers</b></div></div>${linkHTML()}</div>` : "";

    let list;
    if (state.error) list = `<p class="status bad">${esc(state.error)}</p>`;
    else if (!devices.length) {
      list = `<div class="panel center"><div class="orb">${ic("monitor")}</div><h2>${state.loading ? "Looking for devices…" : "No devices yet"}</h2>
        <p class="muted">A computer shows up here about a minute after you run the command below on it.</p></div>`;
    } else {
      list = devices.map((d) => {
        const online = isOnline(d);
        const last = activity.find((e) => e.device === d.name);
        const buttons = d.actions.length
          ? d.actions.map((a) => `<button class="btn act" data-hub="run" data-device="${esc(d.name)}" data-action="${esc(a.id)}" ${code ? "" : "disabled"}>${ic("terminal")}${esc(a.label)}${a.params?.length ? "…" : ""}</button>`).join("")
          : `<span class="muted">No actions defined in its actions.toml yet.</span>`;
        return `<div class="panel device"><div class="panel-head">
            <div class="tile">${ic(deviceIcon(d))}</div>
            <div class="grow"><b>${esc(d.name)}</b><span class="muted">${esc(d.platform || "")}${d.host ? ` · ${esc(d.host)}` : ""}</span></div>
            <span class="pill-status ${online ? "good" : ""}"><span class="dot"></span>${online ? "Online" : `Seen ${esc(ago(d.last_seen))}`}</span></div>
          <div class="act-grid">${buttons}</div>
          ${last ? `<div class="last">${entryHTML(last, { open: true, withDevice: false })}</div>` : ""}</div>`;
      }).join("");
    }
    return `${mine}${pairing}
      <div class="section-head"><h2>${phone ? "Other devices" : "Your devices"}</h2><button class="btn sm ghost" data-hub="go" data-view="activity">${ic("activity")}Activity</button><button class="btn sm ghost" data-hub="refresh-devices" ${state.loading ? "disabled" : ""}>${ic("refresh")}${state.loading ? "Checking…" : "Refresh"}</button></div>
      ${list}
      <details class="panel fold" ${devices.length ? "" : "open"}><summary><b>Add a computer or server</b>${ic("chevron")}</summary>${addDeviceHTML()}</details>`;
  }

  // ---------- Activity ----------
  function activityHTML() {
    // Runs on this phone are kept on the phone, so they show without GitHub too.
    if (!app.configured() && !activity.length && !isNative()) return needConnect("Activity shows what your devices have run.");
    if (!activity.length) {
      return `<div class="panel center"><div class="orb">${ic("activity")}</div><h2>Nothing has run yet</h2>
        <p class="muted">When you press an action on one of your devices, its result is kept here.</p>
        <button class="btn" data-hub="go" data-view="devices">${ic("monitor")}Open Devices</button></div>`;
    }
    return `<div class="panel list">${activity.map((e) => entryHTML(e)).join("")}</div>`;
  }

  // ---------- Connections ----------
  const row = (icon, name, detail, status, button) => `<div class="conn-row">
      <div class="tile">${ic(icon)}</div>
      <div class="grow"><b>${esc(name)}</b><span class="muted">${esc(detail)}</span></div>
      ${status ? `<span class="pill-status ${status[0]}"><span class="dot"></span>${esc(status[1])}</span>` : ""}
      ${button || ""}</div>`;
  const btn = (label, attrs) => `<button type="button" class="btn sm" ${attrs}>${esc(label)}</button>`;
  const nchat = ([id, name, canList]) => row("message", name,
      signedIn[id] ? "Signed in on this phone" : id === "gemini" ? "Google may refuse to sign in inside an app. If it does, share the chat from the Gemini app." : "Lets the app read your chats there to find tasks.",
      signedIn[id] ? ["good", "Signed in"] : null,
      `<span class="row-btns">${signedIn[id] && canList ? btn("Recent chats", `data-hub="conn-list" data-service="${id}" data-label="${name}"`) : ""}${btn(signedIn[id] ? "Open" : "Sign in", `data-hub="conn-open" data-service="${id}"`)}${signedIn[id] ? `<button type="button" class="btn sm ghost" data-hub="conn-out" data-service="${id}" data-label="${name}">Sign out</button>` : ""}</span>`);
  const mailStatus = () => (app.configured() && app.meta().ingestLastRun ? ["good", `Checked ${friendlyDateTime(app.meta().ingestLastRun)}`] : ["", "Not turned on"]);
  // The guided setup's Accounts page: the same rows as Connections, fewer of them.
  function accountsHTML() {
    const mail = row("mail", "Gmail, Calendar and meetings", "Your Claude app reads them on a schedule and puts what needs you into Review", mailStatus(),
      btn(app.meta().ingestLastRun ? "Details" : "How to turn on", 'data-hub="settings" data-focus="ingestStatus"'));
    return isNative()
      ? `<div class="panel list">${SERVICES.filter(([id]) => id !== "gemini").map(nchat).join("")}${mail}</div>
         <p class="muted note">This is for pulling tasks out of chats you already had there. It doesn't power the assistant. Sign in yourself on each one you want; the session stays on this phone.</p>`
      : `<div class="panel list">${mail}</div>
         <p class="muted note">Signing in to Claude or ChatGPT works in the Android app. In a browser you can paste a chat or open an export from Connections.</p>`;
  }

  function connectionsHTML() {
    const s = app.settings(), m = app.meta(), on = app.configured();
    const ingest = on && m.ingestLastRun;
    const claudeStatus = mailStatus();
    const claudeBtn = btn(ingest ? "Details" : "Turn on", 'data-hub="settings"');
    const chat = (name, hasExport) => row("message", name, hasExport ? "Paste a chat, or open the file from its data export" : "Share a chat from its phone app, or paste it in", null,
      (hasExport ? btn("Import export", `data-hub="import-chat" data-label="${name}"`) : "") + btn("Paste a chat", `data-hub="paste-chat" data-label="${name}"`));

    return `
      <div class="section-head"><h2>Storage</h2></div>
      <div class="panel list">${row("github", "GitHub", on ? `${s.owner}/${s.repo} · ${m.private === false ? "public" : "private"} repo` : "Holds your tasks and links your devices",
        on ? ["good", "Connected"] : ["", "Not connected"], btn(on ? "Manage" : "Connect", on ? 'data-hub="settings"' : 'data-hub="setup" data-page="storage"'))}</div>

      ${on ? `<div class="panel list">${row("inbox", "GitHub issues and review requests",
        s.githubInbox ? (m.ghInboxError || (m.ghInboxAt ? `Checked ${ago(new Date(m.ghInboxAt).toISOString())}. New ones appear in Review.` : "Checking…")) : "Issues assigned to you and pull requests waiting for your review become suggestions",
        s.githubInbox ? ["good", "On"] : ["", "Off"],
        (s.githubInbox ? btn("Check now", 'data-hub="inbox-check"') : "") + btn(s.githubInbox ? "Turn off" : "Turn on", 'data-hub="inbox-toggle"'))}</div>` : ""}

      <div class="section-head"><h2>Mail, calendar and meetings</h2><span class="muted">read by your Claude app</span></div>
      <div class="panel list">
        ${row("mail", "Gmail", "Messages that need something from you become suggestions", claudeStatus, claudeBtn)}
        ${row("calendar", "Google Calendar", "Used to pick sensible due dates", claudeStatus, "")}
        ${row("mic", "Meetings", "Your action items from Claude Meetings", claudeStatus, "")}
      </div>

      <div class="section-head"><h2>AI</h2><span class="muted">powers the assistant and Extract</span></div>
      <div class="panel list">
        ${row("google", "Gemini, with your Google account", app.google.isSignedIn() ? app.google.email() : app.google.isSetUp() ? "Sign in and Gemini runs as you, with no key" : "Needs a one-time registration with Google first",
          app.google.isSignedIn() ? ["good", "Signed in"] : s.geminiKey ? ["good", "Using a key"] : ["", "Not signed in"], btn(app.google.isSignedIn() ? "Manage" : app.google.isSetUp() ? "Sign in" : "Set up", 'data-hub="settings" data-focus="googleBox"'))}
        ${row("sparkles", "Claude", "Anthropic offers no account sign-in for other apps, so this needs a key", s.anthropicKey ? ["good", "Key added"] : ["", "No key"], btn(s.anthropicKey ? "Change" : "Add key", 'data-hub="settings" data-focus="anthropicKey"'))}
        ${row("sparkles", "ChatGPT", "OpenAI offers no account sign-in for other apps", ["", "Not available"], "")}
      </div>

      <div class="section-head"><h2>AI conversations</h2></div>
      ${isNative() ? `<div class="panel list">${SERVICES.map(nchat).join("")}</div>
      <p class="muted note">Open a service, sign in yourself, go to a chat and press <b>Pull tasks from this chat</b>. Recent chats reads the list through the site's own private pages, so it can stop working when the site changes.</p>
      <div class="section-head"><h2>Without signing in</h2></div>` : ""}
      <div class="panel list">${chat("ChatGPT", true)}${chat("Claude", true)}${chat("Gemini", false)}</div>
      <p class="muted note">${isNative() ? "" : "These services don't let a web page sign in and read your chats. "}ChatGPT and Claude can email you an export of all your conversations (Settings, then Data controls or Privacy, then Export); open that zip here and pick a conversation.${isNative() ? "" : " Connecting each account directly works in the Android app."}</p>

      <div class="section-head"><h2>Devices</h2></div>
      <div class="panel list">
        ${allDevices().map((d) => row(deviceIcon(d), d.name, `${d.platform || "Device"} · ${plural(d.actions.length, "action")}`, isOnline(d) ? ["good", d.local ? "This device" : "Online"] : ["", `Seen ${ago(d.last_seen)}`], btn("Open", 'data-hub="go" data-view="devices"'))).join("")}
        ${row("plus", "Add a computer or server", "One command on that machine", null, btn("Set up", 'data-hub="setup" data-page="computers"'))}
      </div>`;
  }

  // ---------- Home ----------
  function homeHTML() {
    const today = app.todayStr();
    const tasks = app.liveTasks();
    const open = tasks.filter((t) => t.status === "open");
    const due = open.filter((t) => t.due && t.due <= today).sort((a, b) => a.priority - b.priority || a.due.localeCompare(b.due));
    const overdue = due.filter((t) => t.due < today).length;
    const review = tasks.filter((t) => t.status === "suggested");
    const titles = (list, n) => list.slice(0, n).map((t) => `<li>${esc(t.title)}</li>`).join("") + (list.length > n ? `<li class="more">and ${list.length - n} more</li>` : "");
    const card = (view, icon, title, big, sub, body) => `<button class="home-card" data-hub="go" data-view="${view}">
      <span class="card-top"><span class="tile">${ic(icon)}</span><span class="card-title">${esc(title)}</span>${ic("chevron")}</span>
      <span class="card-big">${esc(big)}</span><span class="card-sub">${esc(sub)}</span>${body ? `<ul>${body}</ul>` : ""}</button>`;

    const all = allDevices();
    const canRun = (d) => (d.local ? phoneReady() : Boolean(pairingCode()));
    const quick = all.filter(canRun).flatMap((d) => d.actions.filter((a) => a.safe && !(a.params || []).length).slice(0, 3).map((a) => ({ d, a })));
    const devicePanel = !app.configured() && !phone ? "" : `<div class="panel">
      <div class="section-head tight"><h2>Devices</h2><button class="btn sm ghost" data-hub="go" data-view="devices">Open${ic("chevron")}</button></div>
      ${all.length
        ? `<div class="dev-list">${all.map((d) => `<span class="pill-status ${isOnline(d) ? "good" : ""}"><span class="dot"></span>${esc(d.name)}</span>`).join("")}</div>
           ${quick.length ? `<div class="act-grid">${quick.map(({ d, a }) => `<button class="btn act" data-hub="run" data-device="${esc(d.name)}" data-action="${esc(a.id)}">${ic("terminal")}${esc(a.label)} <span class="muted">${esc(d.name)}</span></button>`).join("")}</div>` : ""}`
        : `<p class="muted">Run things on your laptop, your phone or your servers from here. <a href="#" data-hub="setup" data-page="computers">Add a computer</a></p>`}
      ${activity.length ? `<div class="last">${activity.slice(0, 2).map((e) => entryHTML(e)).join("")}</div>` : ""}</div>`;

    return `${app.setupCard?.() || ""}<button class="ask-bar" data-hub="go" data-view="assistant">${ic("sparkles")}<span>Ask the assistant, or tell it what to do</span>${ic("chevron")}</button>
      <div class="home-grid">
        ${card("today", "sun", "Today", String(due.length), due.length ? (overdue ? `${overdue} overdue` : "due today") : "nothing due", titles(due, 3))}
        ${card("review", "inbox", "Review", String(review.length), review.length ? "waiting for you" : "all caught up", titles(review, 3))}
      </div>${devicePanel}`;
  }

  // ---------- events ----------
  async function onClick(e) {
    const el = e.target.closest("[data-hub]");
    if (!el) return;
    const d = el.dataset;
    if (el.tagName === "A") e.preventDefault();
    switch (d.hub) {
      case "go": app.setView(d.view); break;
      case "settings": app.openSettings(false, d.focus); break;
      case "paste-chat": app.openExtract("", { type: "chat", label: `${d.label} chat` }); break;
      case "import-chat": app.importChats(d.label); break;
      case "copy": toast((await copyText(d.text)) ? "Copied" : "Couldn't copy. Your browser blocked clipboard access."); break;
      case "open-url": call("openUrl", { url: d.url }).catch((err) => toast(err.message)); break;
      case "phone-refresh": loadPhone(); break;
      case "phone-grant": grantPhone(); break;
      case "setup": app.openSetup(d.page); break;
      case "setup-hide": app.hideSetupCard(); refresh(); break;
      case "phone-settings": call("phone.appSettings").catch((err) => toast(err.message)); break;
      case "phone-termux": call("phone.openTermux").catch((err) => toast(err.message)); break;
      case "phone-edit": editPhone(); break;
      case "ssh-setup": setUpServer(el.closest("[data-ssh-form]")); break;
      case "ask-why": {
        const x = activity.find((a) => a.id === d.id);
        if (x) app.askAssistant(`"${x.label || x.action}" on ${x.device} didn't work (${statusText(x)}).\nOutput:\n${(x.output || "(none)").slice(-2500)}\n\nTell me in plain words what went wrong and what I can do about it.`);
        break;
      }
      case "conn-open": call("connector.open", { service: d.service }).catch((err) => toast(err.message)); break;
      case "conn-out":
        if (confirm(`Sign out of ${d.label} in TaskHub? This removes its session from this app only.`)) call("connector.signOut", { service: d.service }).then(loadSignedIn, (err) => toast(err.message));
        break;
      case "conn-list": listChats(d.service, d.label, el); break;
      case "pair-enter": {
        const v = el.closest(".copy-line").querySelector("[data-pair]").value.trim();
        if (v.length < 20) { toast("That looks too short to be the device password."); break; }
        localStorage.setItem(LS_KEY, v); toast("Linked. You can press your computers' buttons from here now."); refresh();
        break;
      }
      case "refresh-devices": loadDevices(true); break;
      case "inbox-toggle": {
        const s = app.settings();
        s.githubInbox = !s.githubInbox;
        app.saveSettings();
        draw();
        if (s.githubInbox) checkGithubInbox(true).then((n) => { if (n != null) toast(n ? `${plural(n, "suggestion")} added to Review` : "Nothing new on GitHub"); });
        break;
      }
      case "inbox-check":
        checkGithubInbox(true).then((n) => toast(n == null ? "Couldn't check GitHub" : n ? `${plural(n, "suggestion")} added to Review` : "Nothing new on GitHub"));
        break;
      case "run": startRun(d.device, d.action); break;
      case "save-task": {
        const en = activity.find((x) => x.id === d.id);
        if (!en) break;
        app.addTask({ title: `Follow up: ${en.label} on ${en.device}`, notes: en.output || "", status: "open", source: { type: "device", label: en.device } });
        toast("Saved to Anytime");
        break;
      }
    }
  }

  // Recent chats of a signed-in service, read by the app through that site.
  async function listChats(service, label, el) {
    el.disabled = true;
    try {
      const { items } = await call("connector.list", { service });
      if (!items?.length) { toast(`No chats found in ${label}.`); return; }
      app.remoteChats(label, items, async (item) => {
        const { json } = await call("connector.fetch", { service, id: item.id });
        const found = parseConversations([JSON.parse(json)]);
        if (!found.length || !found[0].messages.length) throw new Error("That chat came back empty.");
        return found[0];
      });
    } catch (err) {
      toast(`Couldn't list ${label} chats. Open ${label} and use "Pull tasks from this chat" instead.`);
      console.error(err);
    } finally { el.disabled = false; }
  }

  // ---------- editing this phone's actions ----------
  const paRow = (a) => `<div class="pa" data-id="${esc(a.id || "")}">
      <label class="field"><span>Button name</span><input class="input" data-f="label" value="${esc(a.label || "")}" placeholder="Server uptime" autocomplete="off" /></label>
      <label class="field"><span>Command, run in Termux</span><textarea class="input mono" data-f="run" rows="2" placeholder="ssh myserver uptime" autocapitalize="off" autocomplete="off" spellcheck="false">${esc(a.run || "")}</textarea></label>
      <label class="field"><span>Values to ask for each time (optional, separated by commas). Use them as "$P_HOST".</span><input class="input" data-f="params" value="${esc((a.params || []).map((p) => p.name).join(", "))}" placeholder="host" autocapitalize="off" autocomplete="off" /></label>
      <div class="pa-foot"><label class="tick"><input type="checkbox" data-f="safe" ${a.safe ? "checked" : ""} /><span>The assistant may run this without asking</span></label>
        <button type="button" class="btn sm ghost danger" data-pa="remove">Remove</button></div></div>`;
  function editPhone() {
    const dlg = $("#phoneDlg"), list = $("#phoneActions"), status = $("#phoneStatus");
    list.innerHTML = phone.actions.map(paRow).join("");
    status.textContent = "";
    $("#phoneAdd").onclick = () => { list.insertAdjacentHTML("beforeend", paRow({})); list.lastElementChild.querySelector("input").focus(); };
    list.onclick = (e) => { if (e.target.closest('[data-pa="remove"]')) e.target.closest(".pa").remove(); };
    $("#phoneSave").onclick = async () => {
      const actions = [], ids = new Set();
      for (const rowEl of list.querySelectorAll(".pa")) {
        const f = (n) => rowEl.querySelector(`[data-f="${n}"]`);
        const label = f("label").value.trim(), run = f("run").value.trim();
        if (!label && !run) continue;
        if (!label || !run) { status.textContent = "Every action needs a name and a command."; status.className = "status bad"; return; }
        const names = f("params").value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
        if (names.some((n) => !/^[a-z][a-z0-9_]{0,15}$/.test(n))) { status.textContent = `"${label}": value names can only use letters, digits and _.`; status.className = "status bad"; return; }
        const old = phone.actions.find((a) => a.id === rowEl.dataset.id);
        let id = old?.id || label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30) || "action";
        while (ids.has(id)) id += "-2";
        ids.add(id);
        actions.push({ id, label, run, safe: f("safe").checked, timeout: old?.timeout || 60,
          params: [...new Set(names)].map((n) => old?.params?.find((p) => p.name === n) || { name: n, label: n, pattern: "", default: "" }) });
      }
      try { phone = await call("phone.saveActions", { actions }); dlg.close(); refresh(); toast("Actions saved"); }
      catch (err) { status.textContent = err.message; status.className = "status bad"; }
    };
    dlg.showModal();
  }

  function startRun(deviceName, actionId) {
    const action = findDevice(deviceName)?.actions.find((a) => a.id === actionId);
    if (!action) return;
    const go = (params) => runAction(deviceName, actionId, params).then((en) => {
      if (shown !== "devices" && shown !== "activity") toast(`${en.label} on ${en.device}: ${statusText(en)}`, { label: "Show", fn: () => app.setView("activity") });
    }).catch((err) => toast(err.message));
    if (!(action.params || []).length) { go({}); return; }
    const dlg = $("#runDlg");
    $("#runTitle").textContent = `${action.label} on ${deviceName}`;
    $("#runFields").innerHTML = action.params.map((p) => `<label class="field"><span>${esc(p.label)}</span>
      <input class="input" name="${esc(p.name)}" value="${esc(p.default || "")}" autocomplete="off" /></label>`).join("");
    dlg.returnValue = "";
    dlg.onclose = () => {
      if (dlg.returnValue !== "run") return;
      go(Object.fromEntries([...$("#runFields").querySelectorAll("input")].map((i) => [i.name, i.value.trim()])));
    };
    dlg.showModal();
    $("#runFields input")?.focus();
  }

  // ---------- public ----------
  function draw() {
    root.innerHTML = { home: homeHTML, devices: devicesHTML, activity: activityHTML, connections: connectionsHTML }[shown]();
  }

  return {
    views: ["home", "devices", "activity", "connections"],
    render(view, el, force = false) {
      if (root !== el) { root = el; el.addEventListener("click", onClick); }
      const entering = shown !== view;
      shown = view;
      // A background sync re-renders the page every minute. Only Home depends
      // on tasks, so leave the other screens alone (and never rebuild under
      // someone who is typing) unless something of theirs changed.
      if (!entering && !force && view !== "home") return;
      if (!entering && el.contains(document.activeElement) && document.activeElement.matches("input, textarea")) return;
      draw();
      if (entering) {
        if (view !== "activity") loadPhone();
        if (view === "connections") loadSignedIn();
        loadDevices(view === "devices");
        if (view === "activity" || view === "home") refreshActivity();
      }
    },
    hide() { shown = null; },
    deviceCount: () => allDevices().length,
    onlineCount: () => allDevices().filter(isOnline).length,
    refreshNative: () => { loadPhone(); loadSignedIn(); },
    // For the assistant (release 2): what exists and how to run it.
    listDevices: () => allDevices().map((d) => ({ name: d.name, online: isOnline(d), actions: d.actions.map(({ run, ...a }) => a) })),
    isPaired: () => Boolean(pairingCode()) || phoneReady(),
    // For the guided setup and Settings.
    handleClick: onClick, phoneSteps, testPhone, grantPhone, addDeviceHTML, installCommand, accountsHTML, passwordHTML,
    computers: () => devices.map((d) => ({ name: d.name, online: isOnline(d) })),
    anySignedIn: () => Object.values(signedIn).some(Boolean),
    load: () => { loadPhone(); loadSignedIn(); loadDevices(true); },
    checkGithubInbox,
    statusText,
    recentActivity: (n) => activity.slice(0, n).map((e) => ({ device: e.device, action: e.action, label: e.label, status: e.status, when: e.finished || e.created, output: (e.output || "").slice(0, 600) })),
    runAction,
  };
}
