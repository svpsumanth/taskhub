// The hub screens: Home, Devices, Activity and Connections.
//
// Devices talk to the app through the `hub` branch of the data repo:
//   requests/<id>.json  written by the app (signed with the pairing code)
//   results/<id>.json   written by the runner on the device
//   devices/<name>.json written by each runner: who it is and what it offers
// See runner/taskhub_runner.py for the other half.

import { HUB_BRANCH, buildRequest, newPairingCode } from "./hubproto.js";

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

  const pairingCode = () => localStorage.getItem(LS_KEY) || "";
  const saveDevices = () => localStorage.setItem(LS_DEVICES, JSON.stringify(devices));
  const saveActivity = () => {
    activity = activity.slice(0, KEEP_ENTRIES);
    localStorage.setItem(LS_ACTIVITY, JSON.stringify(activity));
  };
  const refresh = () => { if (root && shown) draw(); };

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

  // ---------- running an action ----------
  const findDevice = (name) => devices.find((d) => d.name === name);
  const isOnline = (d) => Date.now() - Date.parse(d.last_seen) < ONLINE_MS;
  const isPending = (e) => e.status === "sending" || e.status === "sent";

  function applyResult(entry, res) {
    entry.status = ["ok", "failed", "timeout", "rejected", "expired"].includes(res.status) ? res.status : "failed";
    entry.exit_code = res.exit_code ?? null;
    entry.output = String(res.output || "").slice(0, KEEP_OUTPUT);
    entry.reason = res.reason || "";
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
    if (!pairingCode()) throw new Error("This browser has no pairing code yet. Open Devices to add it.");
    for (const p of action.params || []) {
      const v = params[p.name] ?? p.default ?? "";
      let ok = !/[\r\n]/.test(v);
      try { ok = ok && new RegExp(p.pattern).test(v); } catch { /* the device checks it anyway */ }
      if (!ok) throw new Error(`"${v}" isn't allowed for ${p.label}.`);
      params[p.name] = v;
    }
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
    if (!app.configured()) return;
    for (const e of activity) {
      if (!isPending(e)) continue;
      if (Date.now() > Date.parse(e.expires) + 30_000) { e.status = "no-response"; e.finished = e.expires; }
      else waitFor(e);
    }
    try {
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
    if (e.status === "no-response") return `No response. Is the runner on ${e.device} running?`;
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
      <button class="btn sm ghost" data-hub="copy" data-text="${esc(e.output)}">${ic("copy")}Copy output</button></div></details>`;
  }
  const needConnect = (what) => `<div class="panel center"><div class="orb">${ic("github")}</div><h2>Connect GitHub first</h2>
    <p class="muted">${esc(what)}</p><button class="btn primary" data-hub="settings">${ic("github")}Connect GitHub</button></div>`;

  // ---------- Devices ----------
  function setupHTML() {
    const s = app.settings();
    const url = new URL("runner/taskhub_runner.py", location.href).href;
    const cmd = (text) => `<div class="copy-line"><code>${esc(text)}</code><button class="btn sm" data-hub="copy" data-text="${esc(text)}">${ic("copy")}Copy</button></div>`;
    return `<ol class="steps">
      <li><b>Get the tools on that device and log in to GitHub.</b>
        <p class="muted">Phone: install Termux, then</p>${cmd("pkg install python git gh && gh auth login && gh auth setup-git")}
        <p class="muted">Laptop or server (Arch shown; use your system's installer):</p>${cmd("sudo pacman -S --needed python git github-cli && gh auth login && gh auth setup-git")}</li>
      <li><b>Download the runner.</b>${cmd(`curl -fsSL ${url} -o ~/taskhub_runner.py`)}</li>
      <li><b>Set it up.</b> It asks for a device name and the pairing code above.${cmd(`python3 ~/taskhub_runner.py setup --repo ${s.owner}/${s.repo}`)}</li>
      <li><b>Start it.</b>${cmd("python3 ~/taskhub_runner.py run")}
        <p class="muted">To keep it running after restarts:</p>${cmd("python3 ~/taskhub_runner.py install-service")}</li>
    </ol>
    <p class="muted">Each device keeps its own list of allowed actions in <code>~/.config/taskhub-runner/actions.toml</code>. Add SSH commands there to reach your servers. The app can only press those buttons; it can never send a command of its own.</p>`;
  }

  function devicesHTML() {
    if (!app.configured()) return needConnect("Devices talk to the app through your private repo.");
    const code = pairingCode();
    const pairing = code
      ? `<div class="panel"><div class="panel-head"><div class="tile">${ic("key")}</div><div class="grow"><b>Pairing code</b>
          <span class="muted">Every request is signed with this. Enter the same code on each device and in each browser you use.</span></div></div>
          <div class="copy-line"><code>${esc(code.slice(0, 6))}${"•".repeat(14)}</code>
            <button class="btn sm" data-hub="copy" data-text="${esc(code)}">${ic("copy")}Copy</button>
            <button class="btn sm ghost danger" data-hub="pair-forget">Forget</button></div></div>`
      : `<div class="panel"><div class="panel-head"><div class="tile">${ic("key")}</div><div class="grow"><b>Pair this browser</b>
          <span class="muted">A pairing code is a secret shared by the app and your devices. Without it, nobody can run anything, even with access to your repo.</span></div></div>
          <div class="btn-row"><button class="btn primary" data-hub="pair-new">Create a pairing code</button><span class="muted">or paste the one you already use:</span></div>
          <div class="copy-line"><input class="input" id="pairInput" type="password" placeholder="Existing pairing code" autocomplete="off" />
            <button class="btn" data-hub="pair-enter">Use it</button></div></div>`;

    let list;
    if (state.error) list = `<p class="status bad">${esc(state.error)}</p>`;
    else if (!devices.length) {
      list = `<div class="panel center"><div class="orb">${ic("monitor")}</div><h2>${state.loading ? "Looking for devices…" : "No devices yet"}</h2>
        <p class="muted">A device shows up here once its runner has started. ${code ? "Follow the steps below on your laptop, phone or server." : "Create a pairing code first."}</p></div>`;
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
    return `${pairing}
      <div class="section-head"><h2>Your devices</h2><button class="btn sm ghost" data-hub="go" data-view="activity">${ic("activity")}Activity</button><button class="btn sm ghost" data-hub="refresh-devices" ${state.loading ? "disabled" : ""}>${ic("refresh")}${state.loading ? "Checking…" : "Refresh"}</button></div>
      ${list}
      <details class="panel fold" ${devices.length ? "" : "open"}><summary><b>Add a device</b>${ic("chevron")}</summary>${setupHTML()}</details>`;
  }

  // ---------- Activity ----------
  function activityHTML() {
    if (!app.configured()) return needConnect("Activity shows what your devices have run.");
    if (!activity.length) {
      return `<div class="panel center"><div class="orb">${ic("activity")}</div><h2>Nothing has run yet</h2>
        <p class="muted">When you press an action on one of your devices, its result is kept here.</p>
        <button class="btn" data-hub="go" data-view="devices">${ic("monitor")}Open Devices</button></div>`;
    }
    return `<div class="panel list">${activity.map((e) => entryHTML(e)).join("")}</div>`;
  }

  // ---------- Connections ----------
  function connectionsHTML() {
    const s = app.settings(), m = app.meta(), on = app.configured();
    const row = (icon, name, detail, status, button) => `<div class="conn-row">
      <div class="tile">${ic(icon)}</div>
      <div class="grow"><b>${esc(name)}</b><span class="muted">${esc(detail)}</span></div>
      ${status ? `<span class="pill-status ${status[0]}"><span class="dot"></span>${esc(status[1])}</span>` : ""}
      ${button || ""}</div>`;
    const btn = (label, attrs) => `<button class="btn sm" ${attrs}>${esc(label)}</button>`;
    const ingest = on && m.ingestLastRun;
    const claudeStatus = ingest ? ["good", `Checked ${friendlyDateTime(m.ingestLastRun)}`] : ["", "Not turned on"];
    const claudeBtn = btn(ingest ? "Details" : "Turn on", 'data-hub="settings"');
    const chat = (name, hasExport) => row("message", name, hasExport ? "Paste a chat, or open the file from its data export" : "Share a chat from its phone app, or paste it in", null,
      (hasExport ? btn("Import export", `data-hub="import-chat" data-label="${name}"`) : "") + btn("Paste a chat", `data-hub="paste-chat" data-label="${name}"`));

    return `
      <div class="section-head"><h2>Storage</h2></div>
      <div class="panel list">${row("github", "GitHub", on ? `${s.owner}/${s.repo} · ${m.private === false ? "public" : "private"} repo` : "Holds your tasks and links your devices",
        on ? ["good", "Connected"] : ["", "Not connected"], btn(on ? "Manage" : "Connect", 'data-hub="settings"'))}</div>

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
      <div class="panel list">${chat("ChatGPT", true)}${chat("Claude", true)}${chat("Gemini", false)}</div>
      <p class="muted note">These services don't let a web page sign in and read your chats. ChatGPT and Claude can email you an export of all your conversations (Settings, then Data controls or Privacy, then Export); open that zip here and pick a conversation. Connecting each account directly comes with the Android app.</p>

      <div class="section-head"><h2>Devices</h2></div>
      <div class="panel list">
        ${devices.map((d) => row(deviceIcon(d), d.name, `${d.platform || "Device"} · ${plural(d.actions.length, "action")}`, isOnline(d) ? ["good", "Online"] : ["", `Seen ${ago(d.last_seen)}`], btn("Open", 'data-hub="go" data-view="devices"'))).join("")}
        ${row("plus", "Add a device", "Your laptop, your phone through Termux, or a server", null, btn("Set up", 'data-hub="go" data-view="devices"'))}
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

    const quick = devices.flatMap((d) => d.actions.filter((a) => a.safe && !(a.params || []).length).slice(0, 3).map((a) => ({ d, a })));
    const devicePanel = !app.configured() ? "" : `<div class="panel">
      <div class="section-head tight"><h2>Devices</h2><button class="btn sm ghost" data-hub="go" data-view="devices">Open${ic("chevron")}</button></div>
      ${devices.length
        ? `<div class="dev-list">${devices.map((d) => `<span class="pill-status ${isOnline(d) ? "good" : ""}"><span class="dot"></span>${esc(d.name)}</span>`).join("")}</div>
           ${quick.length && pairingCode() ? `<div class="act-grid">${quick.map(({ d, a }) => `<button class="btn act" data-hub="run" data-device="${esc(d.name)}" data-action="${esc(a.id)}">${ic("terminal")}${esc(a.label)} <span class="muted">${esc(d.name)}</span></button>`).join("")}</div>` : ""}`
        : `<p class="muted">Run things on your laptop, your phone or your servers from here. <a href="#" data-hub="go" data-view="devices">Set up a device</a></p>`}
      ${activity.length ? `<div class="last">${activity.slice(0, 2).map((e) => entryHTML(e)).join("")}</div>` : ""}</div>`;

    return `<button class="ask-bar" data-hub="go" data-view="assistant">${ic("sparkles")}<span>Ask the assistant, or tell it what to do</span>${ic("chevron")}</button>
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
      case "copy":
        try { await navigator.clipboard.writeText(d.text); toast("Copied"); } catch { toast("Couldn't copy. Your browser blocked clipboard access."); }
        break;
      case "pair-new": localStorage.setItem(LS_KEY, newPairingCode()); toast("Pairing code created. Copy it into your device's setup."); refresh(); break;
      case "pair-enter": {
        const v = $("#pairInput").value.trim();
        if (v.length < 20) { toast("That code looks too short."); break; }
        localStorage.setItem(LS_KEY, v); toast("Pairing code saved in this browser."); refresh();
        break;
      }
      case "pair-forget":
        if (confirm("Forget the pairing code in this browser? Your devices keep theirs; you can paste it back in later.")) { localStorage.removeItem(LS_KEY); refresh(); }
        break;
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
        loadDevices(view === "devices");
        if (view === "activity" || view === "home") refreshActivity();
      }
    },
    hide() { shown = null; },
    deviceCount: () => devices.length,
    onlineCount: () => devices.filter(isOnline).length,
    // For the assistant (release 2): what exists and how to run it.
    listDevices: () => devices.map((d) => ({ name: d.name, online: isOnline(d), actions: d.actions })),
    isPaired: () => Boolean(pairingCode()),
    checkGithubInbox,
    statusText,
    recentActivity: (n) => activity.slice(0, n).map((e) => ({ device: e.device, action: e.action, label: e.label, status: e.status, when: e.finished || e.created, output: (e.output || "").slice(0, 600) })),
    runAction,
  };
}
