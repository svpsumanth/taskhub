// The guided setup: one thing per page, in order, with a single main button.
// Every page can be skipped and opened again later; nothing here is the only
// way to reach a setting. The pages reuse the same pieces as Settings,
// Devices and Connections, so there is one implementation of each step.

import { isNative, call } from "./native.js";

const LS_SETUP = "taskhub.setup"; // unset: never shown, "seen", "done", or "hidden" (card dismissed)
const TOKEN_URL = "https://github.com/settings/tokens/new?scopes=repo&description=TaskHub";
const KEY_URL = "https://aistudio.google.com/apikey";

export function createSetup(app) {
  const { $, esc, ic, toast, hub, google } = app;
  const dlg = $("#setupDlg"), body = $("#setupBody"), bar = $("#setupBar"), count = $("#setupCount");
  const nextBtn = $("#setupNext"), backBtn = $("#setupBack"), skipBtn = $("#setupSkip");
  let at = 0, busy = false, note = null, drawn = "";

  const say = (text, kind = "") => { note = text ? { text, kind } : null; draw(); };
  const ext = `<svg class="ic xs" aria-hidden="true"><use href="#i-external"/></svg>`;
  const ok = (text) => `<p class="setup-ok">${ic("check")}<span>${text}</span></p>`;

  // ---------- pages ----------
  const welcome = {
    id: "welcome", name: "Welcome", icon: "logo",
    title: "Your tasks, your AI and your devices in one place",
    lead: "Setup takes about five minutes. You can stop after any page, and everything you skip stays available in Settings.",
    html: () => `<ul class="setup-points">
        <li>${ic("check-circle")}<span><b>Tasks</b> from your mail, meetings and chats, in one list.</span></li>
        <li>${ic("sparkles")}<span><b>An assistant</b> that knows your list and can act on it.</span></li>
        <li>${ic("terminal")}<span><b>Buttons</b> that run things on your phone, laptop and servers.</span></li></ul>`,
    ready: () => true, label: "Start setup",
  };

  const storage = {
    id: "storage", name: "Storage", icon: "github", core: true,
    title: "Keep everything in your own private space",
    lead: "Your tasks live in a private GitHub repo that only you can open. If you already have one from another device, it is found and reused.",
    html: () => {
      if (app.configured()) {
        const s = app.settings();
        return ok(`Connected to <b>${esc(s.owner)}/${esc(s.repo)}</b>`);
      }
      return `<ol class="steps">
          <li><b>Create a token on GitHub.</b>
            <p class="muted">A token is a key for this app. GitHub shows it only once, so copy it before leaving the page.</p>
            <div class="btn-row"><a class="btn sm" href="${TOKEN_URL}" target="_blank" rel="noopener">Open GitHub${ext}</a></div></li>
          <li><b>Paste it here.</b>
            <input id="setupToken" type="password" class="input" placeholder="ghp_… or github_pat_…" autocomplete="off" aria-label="GitHub token" /></li>
        </ol>
        <details class="adv"><summary>I already use this on another device</summary>
          <p class="muted">Open Settings there, press <b>Copy token</b>, and paste it above. The same token works on all your devices.</p></details>`;
    },
    ready: () => app.configured(), label: "Connect",
    async run() {
      const token = $("#setupToken").value.trim();
      if (!token) { say("Paste a GitHub token first.", "bad"); $("#setupToken").focus(); return; }
      try { toast(await app.connect({ token }, (m) => say(m))); say(""); hub.load(); }
      catch (err) { console.error(err); say(app.connectError(err), "bad"); }
    },
  };

  const assistant = {
    id: "assistant", name: "Assistant", icon: "sparkles", core: true,
    title: "Turn on the assistant",
    lead: "The assistant answers questions about your list, pulls tasks out of text, and can press your device buttons.",
    html: () => {
      const s = app.settings();
      if (google.isSignedIn()) return ok(`Gemini runs as <b>${esc(google.email())}</b>. No key needed.`);
      if (s.anthropicKey || s.geminiKey) return ok(`Using your ${s.anthropicKey ? "Claude" : "Gemini"} key.`);
      const key = `<div class="choice"><b>${google.isSetUp() ? "Or use" : "Use"} a free Gemini key</b>
          <span class="muted">About a minute. The key stays on this device.</span>
          <div class="btn-row"><a class="btn sm" href="${KEY_URL}" target="_blank" rel="noopener">Get a free key${ext}</a></div>
          <div class="copy-line"><input id="setupKey" type="password" class="input" placeholder="AIza…" autocomplete="off" aria-label="Gemini key" /><button type="button" class="btn" data-s="save-key">Save</button></div></div>`;
      if (google.isSetUp()) return `<div class="choice"><b>Sign in with Google</b><span class="muted">Gemini then runs as your Google account. Google will describe this as access to your Google Cloud data.</span></div>${key}`;
      return `<div class="choice"><b>Sign in with Google</b>
          <span class="muted">Gemini runs as your Google account, with no key. Google first wants this app registered to you, once, which takes about ten minutes.</span>
          <div class="btn-row"><button type="button" class="btn sm" data-s="google-setup">Show me the steps</button></div></div>${key}`;
    },
    ready: () => app.hasAI(),
    get label() { return google.isSetUp() ? "Sign in with Google" : ""; },
    async run() {
      say("Waiting for Google…");
      try { toast(`Signed in as ${await google.signIn()}`); say(""); }
      catch (err) { say(err.message, "bad"); }
    },
  };

  const phone = {
    id: "phone", name: "This phone", icon: "phone", core: true,
    title: "Let the hub run commands on this phone",
    lead: "Three small steps, ticked off as you go. This is also how the hub reaches your servers over SSH.",
    html: () => hub.phoneSteps().html,
    ready: () => hub.phoneSteps().stage === "done",
    get label() { return { install: "Get Termux", replace: "Get Termux", allow: "Allow", blocked: "Open Android's settings", setting: "Try it", loading: "" }[hub.phoneSteps().stage] || ""; },
    async run() {
      const st = hub.phoneSteps();
      if (st.stage === "install" || st.stage === "replace") return void call("openUrl", { url: st.fdroid }).catch((err) => say(err.message, "bad"));
      if (st.stage === "allow") return hub.grantPhone();
      if (st.stage === "blocked") return void call("phone.appSettings").catch((err) => say(err.message, "bad"));
      say("Running a test command in Termux…");
      try {
        const en = await hub.testPhone();
        if (en.status === "ok") say(`It works. Termux answered: ${String(en.output).split("\n")[0].slice(0, 80)}`, "good");
        else say(en.reason || `Termux answered with an error (${hub.statusText(en)}).`, "bad");
      } catch (err) { say(err.message, "bad"); }
    },
  };

  const computers = {
    id: "computers", name: "Computers and servers", icon: "server",
    title: "Add a laptop or a server",
    lead: isNative() ? "This phone can set up a server for you. A laptop needs one command pasted into it. Each then shows up in Devices with its own buttons."
      : "Paste one command on each machine. It then shows up in Devices with its own buttons.",
    html: () => {
      if (!app.configured()) return `<p class="muted">This needs your storage connected first, because that is how a computer reaches the hub. Go back to Storage, or skip this for now.</p>`;
      const found = hub.computers();
      return (found.length ? ok(`Found ${found.map((d) => `<b>${esc(d.name)}</b>`).join(", ")}`) : "") + hub.addDeviceHTML(true);
    },
    ready: () => hub.computers().length > 0,
    get label() { return app.configured() && hub.installCommand() ? "Copy the command" : ""; },
    async run() { toast((await app.copyText(hub.installCommand())) ? "Copied. Paste it into a terminal on that computer." : "Couldn't copy. Use the Copy button next to the command."); },
  };

  const accounts = {
    id: "accounts", name: "Accounts", icon: "plug",
    title: "Connect what you already use",
    lead: isNative() ? "Sign in to the ones you want. Everything here is optional." : "Everything here is optional.",
    html: () => hub.accountsHTML(),
    ready: () => false, label: "",
  };

  const reminders = {
    id: "reminders", name: "Reminders", icon: "sun",
    title: "A morning summary",
    lead: "One notification at 8:00 with what is due that day. Nothing else is sent.",
    html: () => (app.reminders() ? ok("On. You'll get it every morning at 8:00.") : ""),
    ready: () => app.reminders(), label: "Turn it on",
    async run() {
      const r = await app.setReminders(true);
      say(r.enabled ? "" : "Android isn't letting this app show notifications. Allow them in the phone's Settings, under Apps, then try again.", "bad");
    },
  };

  const finish = {
    id: "finish", name: "Done", icon: "check-circle",
    get title() { return pages().some((p) => p.core && !p.ready()) ? "That's enough to start" : "You're set up"; },
    lead: "Here is what is ready. Anything you skipped can be finished from Settings, under Guided setup.",
    html: () => `<div class="panel list">${pages().filter((p) => p !== welcome && p !== finish).map((p) => {
      const state = p.ready() ? ["good", "Ready"] : p.core ? ["", "Skipped"] : ["", "Optional"];
      return `<button type="button" class="conn-row as-btn" data-s="goto" data-page="${p.id}"><span class="tile">${ic(p.icon)}</span><span class="grow"><b>${esc(p.name)}</b></span>
        <span class="pill-status ${state[0]}"><span class="dot"></span>${state[1]}</span></button>`;
    }).join("")}</div>`,
    ready: () => true, label: "Open the hub",
  };

  const pages = () => [welcome, storage, assistant, ...(isNative() ? [phone] : []), computers, accounts, ...(isNative() ? [reminders] : []), finish];

  // ---------- drawing ----------
  function draw(force = false) {
    if (!dlg.open) return;
    const list = pages(), p = list[Math.min(at, list.length - 1)];
    const ready = p.ready(), label = ready ? (p === welcome || p === finish ? p.label : "Continue") : p.label || (p.core ? "Do this later" : "Continue");
    // Don't rebuild a page under someone who is typing in it.
    const typing = body.contains(document.activeElement) && document.activeElement.matches("input, textarea");
    const html = `<div class="setup-page">
        <div class="setup-icon">${ic(p.icon)}</div>
        <h2 id="setupTitle">${esc(p.title)}</h2>
        <p class="setup-lead">${esc(p.lead)}</p>
        ${p.html()}
        <p id="setupNote" class="status" role="status"></p></div>`;
    if ((force || !typing) && html !== drawn) { body.innerHTML = html; drawn = html; }
    const el = $("#setupNote");
    if (el) { el.textContent = note?.text || ""; el.className = "status" + (note?.kind ? " " + note.kind : ""); }
    bar.innerHTML = list.map((_, i) => `<span class="${i <= at ? "on" : ""}"></span>`).join("");
    count.textContent = `${at + 1} of ${list.length}`;
    backBtn.hidden = at === 0;
    skipBtn.hidden = p === welcome || p === finish || ready || !p.label;
    skipBtn.textContent = p.core ? "Later" : "Skip";
    nextBtn.textContent = label;
    nextBtn.disabled = busy;
  }

  function go(to, direction = 1) {
    const list = pages();
    at = Math.max(0, Math.min(list.length - 1, to));
    note = null; drawn = "";
    body.dataset.dir = direction > 0 ? "fwd" : "back";
    draw(true);
    body.scrollTop = 0;
    body.querySelector(".setup-page").classList.add("enter");
  }

  async function primary() {
    const p = pages()[at];
    if (p === finish) { localStorage.setItem(LS_SETUP, "done"); dlg.close(); return; }
    if (p.ready() || !p.label) { go(at + 1); return; }
    busy = true; draw();
    try { await p.run(); } finally { busy = false; }
    // A page that just became ready moves on by itself; a failed one stays with its message.
    if (p.ready() && p !== phone && !note) go(at + 1); else draw(true);
  }

  nextBtn.onclick = primary;
  backBtn.onclick = () => go(at - 1, -1);
  skipBtn.onclick = () => go(at + 1);
  $("#setupClose").onclick = () => dlg.close();
  dlg.addEventListener("close", () => app.render());
  body.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.matches("#setupToken")) { e.preventDefault(); primary(); } });
  body.addEventListener("click", async (e) => {
    const link = e.target.closest("a[href^='http']");
    if (link && isNative()) { e.preventDefault(); call("openUrl", { url: link.href }).catch((err) => toast(err.message)); return; }
    const b = e.target.closest("[data-s]");
    if (!b) { hub.handleClick(e); return; }
    if (b.dataset.s === "google-setup") app.openSettings(false, "googleBox");
    else if (b.dataset.s === "goto") go(pages().findIndex((p) => p.id === b.dataset.page), -1);
    else if (b.dataset.s === "save-key") {
      const v = $("#setupKey").value.trim();
      if (v.length < 20) { say("That doesn't look like a Gemini key. It starts with AIza.", "bad"); return; }
      app.saveKey("geminiKey", v); say(""); draw(true);
    }
  });

  // ---------- public ----------
  const missing = () => pages().filter((p) => p.core && !p.ready());
  return {
    open(pageId) {
      const list = pages();
      let i = pageId ? list.findIndex((p) => p.id === pageId) : -1;
      // With no page asked for: the first unfinished one, or the welcome page on a first visit.
      if (i < 0) i = localStorage.getItem(LS_SETUP) || app.configured() ? Math.max(1, list.findIndex((p) => p.core && !p.ready())) : 0;
      if (!localStorage.getItem(LS_SETUP)) localStorage.setItem(LS_SETUP, "seen");
      if (!dlg.open) dlg.showModal();
      hub.load();
      go(i);
    },
    isOpen: () => dlg.open,
    refresh: () => draw(),
    // The phone's back button: previous page first, then close.
    back() { if (at > 0) { go(at - 1, -1); return true; } return false; },
    shouldAutoOpen: () => !localStorage.getItem(LS_SETUP),
    hideCard() { localStorage.setItem(LS_SETUP, "hidden"); },
    cardHTML() {
      const left = missing();
      if (!left.length || localStorage.getItem(LS_SETUP) === "hidden") return "";
      return `<div class="panel setup-card"><div class="panel-head"><div class="tile">${ic("sparkles")}</div>
        <div class="grow"><b>Finish setting up</b><span class="muted">Still to do: ${esc(left.map((p) => p.name).join(", "))}</span></div>
        <button type="button" class="btn sm primary" data-hub="setup">Continue</button>
        <button type="button" class="icon-btn" data-hub="setup-hide" aria-label="Hide this" title="Hide this">${ic("x")}</button></div></div>`;
    },
  };
}
