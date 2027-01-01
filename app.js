// TaskHub: a to-do app that uses a private GitHub repo as its database.
// No build step, no server: tasks live in a JSON file that every device
// reads and writes through the GitHub Contents API.

const LS_TASKS = "taskhub.tasks";
const LS_SETTINGS = "taskhub.settings";
const LS_VIEW = "taskhub.view";
const TOMBSTONE_DAYS = 30;
const CLAUDE_MODEL = "claude-opus-5-6";
const SDK_URL = "https://esm.sh/@anthropic-ai/sdk@1.25.0";

// ---------- small helpers ----------
const $ = (sel) => document.querySelector(sel);
const nowISO = () => new Date().toISOString();
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const todayStr = () => ymd(new Date());
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const isYMD = (s) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const safeUrl = (u) => (typeof u === "string" && /^https?:\/\//i.test(u) ? u : null);

function toast(msg, action) {
  const t = $("#toast");
  t.innerHTML = esc(msg);
  if (action) {
    const b = document.createElement("button");
    b.textContent = action.label;
    b.onclick = () => { action.fn(); t.hidden = true; };
    t.appendChild(b);
  }
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), action ? 5000 : 2500);
}

function friendlyDate(s) {
  if (!s) return "";
  const t = todayStr();
  if (s === t) return "Today";
  if (s === ymd(addDays(new Date(), 1))) return "Tomorrow";
  if (s === ymd(addDays(new Date(), -1))) return "Yesterday";
  const d = new Date(s + "T00:00:00");
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

// ---------- state ----------
let tasks = JSON.parse(localStorage.getItem(LS_TASKS) || "[]");
let settings = JSON.parse(localStorage.getItem(LS_SETTINGS) || "{}");
let view = localStorage.getItem(LS_VIEW) || "today";

function saveLocal() { localStorage.setItem(LS_TASKS, JSON.stringify(tasks)); }
function live() { return tasks.filter((t) => !t.deleted); }
function findTask(id) { return tasks.find((t) => t.id === id); }

function normalizeTask(t) {
  return {
    id: t.id || uid(),
    title: String(t.title || "").trim() || "(untitled)",
    notes: t.notes || "",
    status: ["open", "done", "suggested", "dismissed"].includes(t.status) ? t.status : "open",
    due: isYMD(t.due) ? t.due : null,
    priority: [1, 2, 3, 4].includes(Number(t.priority)) ? Number(t.priority) : 3,
    tags: Array.isArray(t.tags) ? t.tags.map(String).filter(Boolean) : [],
    source: t.source && typeof t.source === "object" ? t.source : { type: "manual" },
    created: t.created || nowISO(),
    updated: t.updated || t.created || nowISO(),
    completed: t.completed || null,
    ...(t.deleted ? { deleted: true } : {}),
  };
}

function upsert(task) {
  task.updated = nowISO();
  const i = tasks.findIndex((t) => t.id === task.id);
  if (i >= 0) tasks[i] = task; else tasks.push(task);
  saveLocal();
  render();
  scheduleSync();
}

function addTask(fields) {
  const t = normalizeTask({ ...fields, id: uid(), created: nowISO() });
  upsert(t);
  return t;
}

// ---------- quick-add parser ----------
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
function parseQuick(input) {
  let text = " " + input + " ";
  let due = null, priority = 3;
  const tags = [];
  const today = new Date();

  text = text.replace(/\s#([\w-]+)/g, (_, tag) => { tags.push(tag.toLowerCase()); return " "; });
  text = text.replace(/\s!([1-4])(?=\s)/, (_, p) => { priority = Number(p); return " "; });
  text = text.replace(/\s(p[1-4])(?=\s)/i, (_, p) => { priority = Number(p[1]); return " "; });

  const take = (re, fn) => {
    if (due) return;
    text = text.replace(re, (...m) => { const d = fn(...m); if (d) { due = ymd(d); return " "; } return m[0]; });
  };
  const by = "(?:\\s(?:by|due|on))?";
  take(new RegExp(`${by}\\s(\\d{4}-\\d{2}-\\d{2})(?=[\\s.,;:!?)])`, "i"), (_, s) => new Date(s + "T00:00:00"));
  take(new RegExp(`${by}\\s(\\d{1,2})/(\\d{1,2})(?=[\\s.,;:!?)])`, "i"), (_, m, d) => {
    let x = new Date(today.getFullYear(), Number(m) - 1, Number(d));
    if (x < addDays(today, -1)) x.setFullYear(x.getFullYear() + 1);
    return x;
  });
  take(new RegExp(`${by}\\s(today|tod|tonight)(?=[\\s.,;:!?)])`, "i"), () => today);
  take(new RegExp(`${by}\\s(tomorrow|tmr|tmrw)(?=[\\s.,;:!?)])`, "i"), () => addDays(today, 1));
  take(new RegExp(`${by}\\sin\\s(\\d+)\\s(day|days|week|weeks)(?=[\\s.,;:!?)])`, "i"), (_, n, u) => addDays(today, Number(n) * (u.startsWith("week") ? 7 : 1)));
  take(new RegExp(`${by}\\snext\\sweek(?=[\\s.,;:!?)])`, "i"), () => addDays(today, ((8 - today.getDay()) % 7) || 7));
  take(new RegExp(`${by}\\s(?:next\\s)?(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)[a-z]*(?=[\\s.,;:!?)])`, "i"), (_, w) => {
    const target = WEEKDAYS.indexOf(w.slice(0, 3).toLowerCase());
    let diff = (target - today.getDay() + 7) % 7;
    if (diff === 0) diff = 7;
    return addDays(today, diff);
  });

  const title = text.replace(/\s+/g, " ").replace(/\s+([.,;:!?)])/g, "$1").replace(/^[\s.,;:]+|[\s,;:]+$/g, "").trim();
  return { title, due, priority, tags };
}

// ---------- GitHub storage ----------
function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ""));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}
function configured() { return settings.owner && settings.repo && settings.token; }
function apiUrl() {
  const path = (settings.path || "tasks.json").split("/").map(encodeURIComponent).join("/");
  return `https://api.github.com/repos/${encodeURIComponent(settings.owner)}/${encodeURIComponent(settings.repo)}/contents/${path}`;
}
function ghHeaders(extra = {}) {
  return { Authorization: `Bearer ${settings.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...extra };
}

async function ghRead() {
  const ref = settings.branch ? `?ref=${encodeURIComponent(settings.branch)}` : "";
  const res = await fetch(apiUrl() + ref, { headers: ghHeaders(), cache: "no-store" });
  if (res.status === 404) return { sha: null, tasks: [] };
  if (!res.ok) throw new Error(`GitHub read failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  const meta = await res.json();
  let text = meta.content ? b64decode(meta.content) : "";
  if (!text && meta.size > 0) {
    // Files over 1 MB come back without inline content; fetch the raw body.
    const raw = await fetch(apiUrl() + ref, { headers: ghHeaders({ Accept: "application/vnd.github.raw+json" }), cache: "no-store" });
    if (!raw.ok) throw new Error(`GitHub raw read failed (${raw.status})`);
    text = await raw.text();
  }
  const data = text.trim() ? JSON.parse(text) : { tasks: [] };
  return { sha: meta.sha, tasks: (data.tasks || []).map(normalizeTask) };
}

async function ghWrite(list, sha) {
  const body = {
    message: `taskhub: sync from ${navigator.userAgentData?.platform || navigator.platform || "device"}`,
    content: b64encode(serialize(list)),
    ...(sha ? { sha } : {}),
    ...(settings.branch ? { branch: settings.branch } : {}),
  };
  const res = await fetch(apiUrl(), { method: "PUT", headers: ghHeaders({ "Content-Type": "application/json" }), body: JSON.stringify(body) });
  if (res.status === 409 || res.status === 422) return { conflict: true };
  if (!res.ok) throw new Error(`GitHub write failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return { conflict: false };
}

function serialize(list) {
  const sorted = [...list].sort((a, b) => (a.created < b.created ? -1 : a.created > b.created ? 1 : a.id < b.id ? -1 : 1));
  return JSON.stringify({ version: 1, tasks: sorted }, null, 2) + "\n";
}

// Merge two task lists: per task id, the most recently updated copy wins.
function merge(a, b) {
  const map = new Map();
  for (const t of [...a, ...b]) {
    const cur = map.get(t.id);
    if (!cur || t.updated > cur.updated || (t.updated === cur.updated && t.deleted && !cur.deleted)) map.set(t.id, t);
  }
  const cutoff = new Date(Date.now() - TOMBSTONE_DAYS * 864e5).toISOString();
  return [...map.values()].filter((t) => !(t.deleted && t.updated < cutoff));
}

let syncing = false, syncAgain = false, syncTimer = null;
function setSync(state, text) {
  $("#syncDot").className = "dot " + state;
  $("#syncText").textContent = text;
}
function scheduleSync(delay = 1200) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, delay);
}

async function sync() {
  if (!configured()) { setSync("", "not set up"); return; }
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  setSync("busy", "syncing…");
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      const remote = await ghRead();
      const merged = merge(remote.tasks, tasks);
      const changed = serialize(merged) !== serialize(remote.tasks);
      tasks = merged;
      saveLocal();
      render();
      if (!changed) break;
      const { conflict } = await ghWrite(merged, remote.sha);
      if (!conflict) break;
      // Another device wrote in between: loop, re-read, merge again.
    }
    setSync("ok", "synced " + new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }));
  } catch (err) {
    console.error(err);
    setSync("err", navigator.onLine ? "sync error" : "offline");
    if (navigator.onLine) toast(err.message);
  } finally {
    syncing = false;
    if (syncAgain) { syncAgain = false; scheduleSync(300); }
  }
}

// ---------- rendering ----------
const byPriority = (a, b) => a.priority - b.priority || (a.due || "9999").localeCompare(b.due || "9999") || a.created.localeCompare(b.created);

function sourceLabel(s) {
  if (!s || s.type === "manual") return "";
  const icon = { email: "✉", meeting: "🎙", share: "↗", chat: "💬", paste: "📋" }[s.type] || "•";
  return `${icon} ${s.label || s.type}`;
}

function taskHTML(t) {
  const today = todayStr();
  const overdue = t.status === "open" && t.due && t.due < today;
  const meta = [];
  if (t.due) meta.push(`<span class="${overdue ? "overdue" : ""}">📅 ${esc(friendlyDate(t.due))}</span>`);
  if (t.priority < 3) meta.push(`<span>P${t.priority}</span>`);
  for (const tag of t.tags) meta.push(`<span class="tag">#${esc(tag)}</span>`);
  const src = sourceLabel(t.source);
  if (src) meta.push(`<span>${esc(src)}</span>`);
  const review = t.status === "suggested"
    ? `<div class="review-actions"><button class="secondary" data-act="dismiss">✕</button><button data-act="accept">Add</button></div>`
    : "";
  return `<li class="task p${t.priority} ${t.status === "done" ? "done" : ""}" data-id="${esc(t.id)}">
    ${t.status === "suggested" ? "" : `<button class="check" data-act="toggle" aria-label="Complete"></button>`}
    <div class="body" data-act="edit">
      <div class="title">${esc(t.title)}</div>
      ${meta.length ? `<div class="meta">${meta.join("")}</div>` : ""}
      ${t.notes && t.status === "suggested" ? `<div class="notes">${esc(t.notes)}</div>` : ""}
    </div>
    ${review}
  </li>`;
}

function groups() {
  const all = live();
  const today = todayStr();
  const open = all.filter((t) => t.status === "open");
  switch (view) {
    case "review": return [["Suggested from email, meetings & shares", all.filter((t) => t.status === "suggested").sort((a, b) => b.created.localeCompare(a.created))]];
    case "today": return [
      ["Overdue", open.filter((t) => t.due && t.due < today).sort(byPriority)],
      ["Today", open.filter((t) => t.due === today).sort(byPriority)],
    ];
    case "upcoming": {
      const map = new Map();
      for (const t of open.filter((t) => t.due && t.due > today).sort(byPriority)) {
        if (!map.has(t.due)) map.set(t.due, []);
        map.get(t.due).push(t);
      }
      return [...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([d, l]) => [friendlyDate(d), l]);
    }
    case "anytime": return [["No due date", open.filter((t) => !t.due).sort(byPriority)]];
    case "done": return [["Completed", all.filter((t) => t.status === "done").sort((a, b) => (b.completed || "").localeCompare(a.completed || "")).slice(0, 200)]];
  }
  return [];
}

const EMPTY = {
  review: "Nothing to review. Suggestions from your email, meetings and shares show up here.",
  today: "Nothing due today 🎉",
  upcoming: "Nothing scheduled.",
  anytime: "No undated tasks.",
  done: "Nothing completed yet.",
};

function render() {
  document.querySelectorAll("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
  const all = live();
  const today = todayStr();
  $("#reviewCount").textContent = all.filter((t) => t.status === "suggested").length || "";
  $("#todayCount").textContent = all.filter((t) => t.status === "open" && t.due && t.due <= today).length || "";
  const gs = groups().filter(([, l]) => l.length);
  $("#list").innerHTML = gs.map(([name, l]) => `<li class="group">${esc(name)} · ${l.length}</li>${l.map(taskHTML).join("")}`).join("");
  $("#empty").hidden = gs.length > 0;
  $("#empty").textContent = configured() ? EMPTY[view] : "Open Settings (gear icon) to connect your GitHub.";
}

// ---------- events ----------
$("#tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-view]");
  if (!b) return;
  view = b.dataset.view;
  localStorage.setItem(LS_VIEW, view);
  render();
});

$("#quickInput").addEventListener("input", (e) => {
  const v = e.target.value.trim();
  if (!v) { $("#parseHint").textContent = ""; return; }
  const p = parseQuick(v);
  const bits = [];
  if (p.due) bits.push("📅 " + friendlyDate(p.due));
  if (p.priority !== 3) bits.push("P" + p.priority);
  if (p.tags.length) bits.push(p.tags.map((t) => "#" + t).join(" "));
  $("#parseHint").textContent = bits.length ? "→ " + bits.join(" · ") : "";
});

$("#quickAdd").addEventListener("submit", (e) => {
  e.preventDefault();
  const v = $("#quickInput").value.trim();
  if (!v) return;
  const p = parseQuick(v);
  addTask({ ...p, status: "open", source: { type: "manual" } });
  $("#quickInput").value = "";
  $("#parseHint").textContent = "";
  if (p.due && p.due > todayStr() && view === "today") toast(`Added for ${friendlyDate(p.due)}`);
  else if (!p.due && view !== "anytime") toast("Added to Anytime");
});

$("#list").addEventListener("click", (e) => {
  const el = e.target.closest("[data-act]");
  const li = e.target.closest(".task");
  if (!el || !li) return;
  const t = findTask(li.dataset.id);
  if (!t) return;
  const before = { ...t };
  const undo = () => upsert({ ...before });
  switch (el.dataset.act) {
    case "toggle":
      if (t.status === "done") upsert({ ...t, status: "open", completed: null });
      else { upsert({ ...t, status: "done", completed: nowISO() }); toast("Completed", { label: "Undo", fn: undo }); }
      break;
    case "accept": upsert({ ...t, status: "open" }); toast("Added", { label: "Undo", fn: undo }); break;
    case "dismiss": upsert({ ...t, status: "dismissed" }); toast("Dismissed", { label: "Undo", fn: undo }); break;
    case "edit": openEdit(t); break;
  }
});

// edit dialog
let editing = null;
function openEdit(t) {
  editing = t.id;
  const f = $("#editForm");
  f.title.value = t.title;
  f.notes.value = t.notes;
  f.due.value = t.due || "";
  f.priority.value = String(t.priority);
  f.tags.value = t.tags.join(", ");
  const s = t.source || {};
  const url = safeUrl(s.url);
  $("#editSource").innerHTML = s.type && s.type !== "manual"
    ? `Source: ${esc(sourceLabel(s))}${url ? ` · <a href="${esc(url)}" target="_blank" rel="noopener">open</a>` : ""}`
    : "";
  $("#editDlg").showModal();
}
$("#editDlg").addEventListener("close", () => {
  const t = findTask(editing);
  const rv = $("#editDlg").returnValue;
  if (!t) return;
  const f = $("#editForm");
  if (rv === "save") {
    upsert({
      ...t,
      title: f.title.value.trim() || t.title,
      notes: f.notes.value,
      due: f.due.value || null,
      priority: Number(f.priority.value),
      tags: f.tags.value.split(",").map((s) => s.trim().replace(/^#/, "").toLowerCase()).filter(Boolean),
    });
  } else if (rv === "delete") {
    const before = { ...t };
    upsert({ ...t, deleted: true });
    toast("Deleted", { label: "Undo", fn: () => upsert({ ...before, deleted: undefined }) });
  }
  editing = null;
});

// settings / first-run setup
const SETTING_KEYS = ["owner", "repo", "branch", "path", "token", "anthropicKey"];
const DATA_TEMPLATE = ["README.md", "INGEST.md", "scripts/add_suggestions.py"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function openSettings() {
  const f = $("#settingsForm");
  for (const k of SETTING_KEYS) f[k].value = settings[k] || "";
  $("#setupStatus").textContent = "";
  $("#settingsDlg").showModal();
}
$("#settingsBtn").onclick = openSettings;

async function gh(token, path, opts = {}) {
  const res = await fetch("https://api.github.com" + path, {
    ...opts,
    cache: "no-store",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", ...(opts.body ? { "Content-Type": "application/json" } : {}) },
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data };
}

// Check the token, create the private data repo if needed, and seed it.
async function connectGitHub(cfg, say) {
  say("Checking token…");
  const me = await gh(cfg.token, "/user");
  if (me.status === 401) throw new Error("GitHub rejected that token. Check that it was copied in full and hasn't expired.");
  if (!me.ok) throw new Error(`Couldn't reach GitHub (${me.status}).`);
  const login = me.data.login;
  cfg.owner = cfg.owner || login;
  cfg.repo = cfg.repo || "taskhub-data";
  const repoPath = `/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}`;

  let repo = await gh(cfg.token, repoPath);
  let created = false;
  if (repo.status === 404) {
    if (cfg.owner.toLowerCase() !== login.toLowerCase()) throw new Error(`Repo ${cfg.owner}/${cfg.repo} not found, and TaskHub can only create repos in your own account (${login}).`);
    say(`Creating private repo ${cfg.owner}/${cfg.repo}…`);
    const made = await gh(cfg.token, "/user/repos", {
      method: "POST",
      body: JSON.stringify({ name: cfg.repo, private: true, auto_init: true, description: "TaskHub data (private). Managed by the TaskHub app." }),
    });
    if (!made.ok) {
      throw new Error(
        made.status === 403 || made.status === 404
          ? `This token isn't allowed to create repos. Use the "Create a GitHub token" link above, or create a private repo named "${cfg.repo}" yourself and press Connect again.`
          : `Couldn't create the repo (${made.status}): ${made.data?.message || ""}`
      );
    }
    repo = made;
    created = true;
  } else if (!repo.ok) {
    throw new Error(`Couldn't open ${cfg.owner}/${cfg.repo} (${repo.status}). Does the token have access to it?`);
  }
  if (!repo.data.private && !confirm(`${cfg.owner}/${cfg.repo} is PUBLIC, so anyone could read your tasks. Use it anyway?`)) {
    throw new Error("Cancelled. Make the repo private on GitHub, or choose another name under Advanced.");
  }

  // Seed helper files (ingest instructions + script). Only fills in missing
  // files, except that a freshly created repo's auto-generated README is replaced.
  say("Setting up the repo…");
  for (const file of DATA_TEMPLATE) {
    const p = `${repoPath}/contents/${file.split("/").map(encodeURIComponent).join("/")}`;
    let existing = null;
    for (let i = 0; i < 5; i++) {
      existing = await gh(cfg.token, p + (cfg.branch ? `?ref=${encodeURIComponent(cfg.branch)}` : ""));
      if (existing.status !== 409) break;
      await sleep(1000); // a brand-new repo can take a moment to become writable
    }
    if (existing.ok && !(created && file === "README.md")) continue;
    const res = await fetch(`data-template/${file}`, { cache: "no-store" });
    if (!res.ok) continue;
    const body = { message: `taskhub: add ${file}`, content: b64encode(await res.text()), ...(existing.ok ? { sha: existing.data.sha } : {}), ...(cfg.branch ? { branch: cfg.branch } : {}) };
    for (let i = 0; i < 5; i++) {
      const put = await gh(cfg.token, p, { method: "PUT", body: JSON.stringify(body) });
      if (put.ok) break;
      if (put.status === 403) throw new Error("This token can read the repo but not write to it. It needs Contents: Read and write.");
      await sleep(1000);
    }
  }
  return { ...cfg, created };
}

$("#connectBtn").onclick = async () => {
  const f = $("#settingsForm");
  const cfg = Object.fromEntries(SETTING_KEYS.map((k) => [k, f[k].value.trim()]));
  const say = (m) => ($("#setupStatus").textContent = m);
  if (!cfg.token) { say("Paste a GitHub token first."); f.token.focus(); return; }
  $("#connectBtn").disabled = true;
  try {
    const done = await connectGitHub(cfg, say);
    delete done.created;
    settings = done;
    localStorage.setItem(LS_SETTINGS, JSON.stringify(settings));
    $("#settingsDlg").close();
    toast(`Connected to ${settings.owner}/${settings.repo}`);
    render();
    sync();
  } catch (err) {
    console.error(err);
    say(err.message || String(err));
  } finally {
    $("#connectBtn").disabled = false;
  }
};
$("#exportBtn").onclick = () => {
  const blob = new Blob([serialize(tasks)], { type: "application/json" });
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "tasks.json" });
  a.click();
  URL.revokeObjectURL(a.href);
};
$("#syncBtn").onclick = () => sync();

// ---------- extract tasks with Claude ----------
const EXTRACT_SCHEMA = {
  type: "object",
  properties: {
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string", description: "Short imperative action, e.g. 'Reply to Dana about the lab report'" },
          notes: { type: "string", description: "One or two lines of context: who asked, what exactly, links. Empty string if none." },
          due: { type: ["string", "null"], description: "YYYY-MM-DD if a deadline is stated or clearly implied, else null" },
          priority: { type: "integer", enum: [1, 2, 3, 4], description: "1 urgent, 2 high, 3 normal, 4 low" },
          tags: { type: "array", items: { type: "string" }, description: "0-3 short lowercase tags" },
        },
        required: ["title", "notes", "due", "priority", "tags"],
        additionalProperties: false,
      },
    },
  },
  required: ["tasks"],
  additionalProperties: false,
};

let extracted = [];
let shareSource = null;

function openExtract(text = "", source = null) {
  shareSource = source;
  extracted = [];
  $("#extractText").value = text;
  $("#extractResults").innerHTML = "";
  $("#extractStatus").textContent = settings.anthropicKey ? "" : "Add an Anthropic API key in Settings to use ✨ Extract. You can still add the text as one task.";
  $("#acceptExtractBtn").hidden = true;
  $("#runExtractBtn").hidden = false;
  $("#extractDlg").showModal();
}
$("#extractBtn").onclick = () => openExtract();

$("#addRawBtn").onclick = () => {
  const text = $("#extractText").value.trim();
  if (!text) return;
  const firstLine = text.split("\n").find((l) => l.trim()) || text;
  const p = parseQuick(firstLine.slice(0, 140));
  addTask({ ...p, notes: text.length > firstLine.length ? text : "", status: "open", source: shareSource || { type: "paste", label: "pasted" } });
  $("#extractDlg").close();
  toast("Added");
};

$("#runExtractBtn").onclick = async () => {
  const text = $("#extractText").value.trim();
  if (!text) return;
  if (!settings.anthropicKey) { openSettings(); return; }
  const status = $("#extractStatus");
  status.textContent = "Asking Claude…";
  $("#runExtractBtn").disabled = true;
  try {
    const { default: Anthropic } = await import(SDK_URL);
    const client = new Anthropic({ apiKey: settings.anthropicKey, dangerouslyAllowBrowser: true });
    const today = new Date();
    const response = await client.beta.messages.create({
      model: CLAUDE_MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      output_config: { effort: "low", format: { type: "json_schema", schema: EXTRACT_SCHEMA } },
      system:
        "You turn messages, emails, chats and meeting notes into a personal to-do list for the user. " +
        "Only include concrete actions the user themselves needs to take (replies owed, deadlines, things they promised, things asked of them). " +
        "Skip newsletters, FYIs, and actions that belong to other people. Return an empty list if there is nothing actionable. " +
        "Resolve relative dates against today's date.",
      messages: [{
        role: "user",
        content: `Today is ${today.toDateString()} (${ymd(today)}).\n\n<text>\n${text}\n</text>`,
      }],
    });
    if (response.stop_reason === "refusal") throw new Error("Claude declined this text.");
    if (response.stop_reason !== "end_turn") throw new Error(`No usable output (${response.stop_reason}). Try again.`);
    const block = response.content.find((b) => b.type === "text");
    const parsed = JSON.parse(block?.text || '{"tasks":[]}');
    extracted = (parsed.tasks || []).map((t) => ({ ...t, due: isYMD(t.due) ? t.due : null }));
    renderExtracted();
    status.textContent = extracted.length ? `Found ${extracted.length} task(s).` : "No tasks found in that text.";
  } catch (err) {
    console.error(err);
    status.textContent = "Error: " + (err?.message || err);
  } finally {
    $("#runExtractBtn").disabled = false;
  }
};

function renderExtracted() {
  $("#extractResults").innerHTML = extracted.map((t, i) => `
    <label class="suggestion">
      <input type="checkbox" data-i="${i}" checked />
      <span><b>${esc(t.title)}</b>
        <div class="meta">${[t.due ? "📅 " + friendlyDate(t.due) : "", t.priority < 3 ? "P" + t.priority : "", ...(t.tags || []).map((x) => "#" + x)].filter(Boolean).map(esc).join(" · ")}</div>
        ${t.notes ? `<div class="meta">${esc(t.notes)}</div>` : ""}
      </span>
    </label>`).join("");
  $("#acceptExtractBtn").hidden = extracted.length === 0;
  $("#runExtractBtn").hidden = extracted.length > 0;
}

$("#acceptExtractBtn").onclick = () => {
  const picked = [...document.querySelectorAll("#extractResults input:checked")].map((c) => extracted[Number(c.dataset.i)]);
  for (const t of picked) addTask({ ...t, status: "open", source: shareSource || { type: "paste", label: "pasted" } });
  $("#extractDlg").close();
  toast(`Added ${picked.length} task(s)`);
};

// ---------- Android share target / deep links ----------
function handleShare() {
  const q = new URLSearchParams(location.search);
  const title = q.get("title") || "", text = q.get("text") || "", url = q.get("url") || "";
  if (!title && !text && !url && !q.has("extract")) return;
  history.replaceState(null, "", location.pathname);
  // Android puts the message in `text`; `title` is usually just a subject line.
  const body = [text || title, url && !text.includes(url) ? url : ""].filter(Boolean).join("\n");
  openExtract(body, { type: "share", label: "shared", ...(safeUrl(url) ? { url } : {}) });
}

// ---------- boot ----------
render();
handleShare();
if (configured()) sync(); else { setSync("", "not set up"); openSettings(); }
window.addEventListener("focus", () => scheduleSync(200));
window.addEventListener("online", () => scheduleSync(200));
document.addEventListener("visibilitychange", () => { if (!document.hidden) scheduleSync(200); });
setInterval(() => { if (!document.hidden) sync(); }, 60_000);
setInterval(render, 5 * 60_000); // keep "Today"/"Overdue" correct across midnight

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(console.error);

// exported for tests
window.__taskhub = { parseQuick, merge, serialize };
