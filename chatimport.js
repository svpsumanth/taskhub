// Import one conversation from a ChatGPT or Claude data export and hand it
// to Extract. The export is read in the browser; nothing is uploaded.

// ---------- reading the export ----------
const isConversationsFile = (name) => /(^|\/)conversations(-\d+)?\.json$/i.test(name);

// A minimal zip reader: finds entries by name and inflates them one at a time,
// so a large export is never held in memory whole.
async function zipEntries(file, wanted) {
  const tailSize = Math.min(file.size, 65557);
  const tail = new DataView(await file.slice(file.size - tailSize).arrayBuffer());
  let end = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error("That file isn't a zip archive.");
  const count = tail.getUint16(end + 10, true), size = tail.getUint32(end + 12, true), offset = tail.getUint32(end + 16, true);
  if (count === 0xffff || offset === 0xffffffff) throw new Error("That archive is too large to open here. Unzip it and choose conversations.json instead.");
  const dir = new DataView(await file.slice(offset, offset + size).arrayBuffer());
  const decoder = new TextDecoder();
  const found = [];
  for (let o = 0, i = 0; i < count && o + 46 <= dir.byteLength; i++) {
    if (dir.getUint32(o, true) !== 0x02014b50) break;
    const nameLen = dir.getUint16(o + 28, true);
    const name = decoder.decode(new Uint8Array(dir.buffer, o + 46, nameLen));
    if (wanted(name)) found.push({ name, method: dir.getUint16(o + 10, true), size: dir.getUint32(o + 20, true), at: dir.getUint32(o + 42, true) });
    o += 46 + nameLen + dir.getUint16(o + 30, true) + dir.getUint16(o + 32, true);
  }
  return found;
}

async function zipEntryText(file, entry) {
  if (entry.size === 0xffffffff) throw new Error("That archive is too large to open here. Unzip it and choose conversations.json instead.");
  const head = new DataView(await file.slice(entry.at, entry.at + 30).arrayBuffer());
  const start = entry.at + 30 + head.getUint16(26, true) + head.getUint16(28, true);
  const data = file.slice(start, start + entry.size);
  if (entry.method === 0) return data.text();
  if (entry.method !== 8) throw new Error("That archive uses a compression this app can't read. Unzip it and choose conversations.json instead.");
  return new Response(data.stream().pipeThrough(new DecompressionStream("deflate-raw"))).text();
}

export async function readExport(file) {
  const texts = [];
  if (/\.zip$/i.test(file.name) || file.type === "application/zip") {
    const entries = await zipEntries(file, isConversationsFile);
    if (!entries.length) throw new Error("There is no conversations.json in that archive. Is it a ChatGPT or Claude export?");
    for (const e of entries) texts.push(await zipEntryText(file, e));
  } else {
    texts.push(await file.text());
  }
  const all = [];
  for (const text of texts) {
    let data;
    try { data = JSON.parse(text); } catch { throw new Error("That file isn't valid JSON."); }
    all.push(...parseConversations(data));
  }
  return all.sort((a, b) => (b.when || 0) - (a.when || 0));
}

// ---------- the two export formats ----------
function chatgptMessages(conv) {
  const nodes = conv.mapping || {};
  let chain = [];
  // Follow the branch the user last saw, from its last message back to the start.
  for (let id = conv.current_node, guard = 0; id && nodes[id] && guard < 100000; id = nodes[id].parent, guard++) chain.push(nodes[id]);
  chain.reverse();
  if (!chain.length) chain = Object.values(nodes).sort((a, b) => (a.message?.create_time || 0) - (b.message?.create_time || 0));
  const out = [];
  for (const node of chain) {
    const m = node.message;
    const role = m?.author?.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = (m.content?.parts || []).filter((p) => typeof p === "string").join("\n").trim();
    if (text) out.push({ who: role === "user" ? "You" : "ChatGPT", text });
  }
  return out;
}

function claudeMessages(conv) {
  const out = [];
  for (const m of conv.chat_messages || []) {
    const text = (m.text || (m.content || []).filter((c) => c?.type === "text").map((c) => c.text).join("\n") || "").trim();
    if (text) out.push({ who: m.sender === "human" ? "You" : "Claude", text });
  }
  return out;
}

export function parseConversations(data) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.conversations) ? data.conversations : null;
  if (!list) throw new Error("That file doesn't look like a ChatGPT or Claude conversations export.");
  const out = [];
  for (const conv of list) {
    if (!conv || typeof conv !== "object") continue;
    let service, messages, title, when;
    if (conv.mapping) {
      service = "ChatGPT"; messages = chatgptMessages(conv); title = conv.title;
      when = (conv.update_time || conv.create_time || 0) * 1000;
    } else if (Array.isArray(conv.chat_messages)) {
      service = "Claude"; messages = claudeMessages(conv); title = conv.name;
      when = Date.parse(conv.updated_at || conv.created_at) || 0;
    } else continue;
    if (!messages.length) continue;
    out.push({ service, title: String(title || "").trim() || "Untitled conversation", when, messages });
  }
  if (!out.length && list.length) throw new Error("That file doesn't look like a ChatGPT or Claude conversations export.");
  return out;
}

export const conversationText = (c) => c.messages.map((m) => `${m.who}: ${m.text}`).join("\n\n");

// ---------- the dialog ----------
export function createChatImport(app) {
  const { $, esc, openExtract } = app;
  let conversations = [];
  let remote = null; // { label, items, fetchOne }: chats listed by the Android app
  const SHOWN = 150;

  function status(text, kind = "") {
    const el = $("#importStatus");
    el.textContent = text;
    el.className = "status" + (kind ? " " + kind : "");
  }

  function drawList() {
    const q = $("#importSearch").value.trim().toLowerCase();
    if (remote) {
      const found = q ? remote.items.filter((c) => String(c.title).toLowerCase().includes(q)) : remote.items;
      $("#importList").innerHTML = found.slice(0, SHOWN).map((c) => `<button type="button" class="import-item" data-r="${remote.items.indexOf(c)}">
          <span class="import-title">${esc(c.title || "Untitled")}</span>
          <span class="muted">${esc(remote.label)}${c.when ? " · " + esc(new Date(typeof c.when === "number" ? c.when * 1000 : c.when).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })) : ""}</span>
        </button>`).join("");
      status(`${found.length} recent chat${found.length === 1 ? "" : "s"}. Pick one to pull tasks out of it.`);
      return;
    }
    const matches = q ? conversations.filter((c) => c.title.toLowerCase().includes(q) || c.messages.some((m) => m.text.toLowerCase().includes(q))) : conversations;
    $("#importList").innerHTML = matches.slice(0, SHOWN).map((c) => `<button type="button" class="import-item" data-i="${conversations.indexOf(c)}">
        <span class="import-title">${esc(c.title)}</span>
        <span class="muted">${esc(c.service)} · ${c.when ? esc(new Date(c.when).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })) + " · " : ""}${c.messages.length} message${c.messages.length === 1 ? "" : "s"}</span>
      </button>`).join("");
    if (conversations.length) {
      status(matches.length > SHOWN ? `Showing the ${SHOWN} most recent of ${matches.length}. Search to narrow it down.` : `${matches.length} conversation${matches.length === 1 ? "" : "s"}. Pick one to pull tasks out of it.`);
    }
  }

  $("#importPick").onclick = () => $("#importFile").click();
  $("#importFile").onchange = async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    status("Reading the export…");
    $("#importList").innerHTML = "";
    $("#importSearch").hidden = true;
    try {
      conversations = await readExport(file);
      if (!conversations.length) { status("That export has no conversations in it.", "bad"); return; }
      $("#importSearch").hidden = false;
      $("#importSearch").value = "";
      drawList();
    } catch (err) {
      console.error(err);
      conversations = [];
      status(err.message || "Couldn't read that file.", "bad");
    }
  };
  $("#importSearch").oninput = drawList;
  $("#importList").onclick = async (e) => {
    const r = e.target.closest("[data-r]");
    if (r && remote) {
      const { label, fetchOne } = remote, item = remote.items[Number(r.dataset.r)];
      status("Opening the chat…");
      try {
        const c = await fetchOne(item);
        $("#importDlg").close();
        openExtract(conversationText(c), { type: "chat", label: `${label}: ${c.title || item.title}`.slice(0, 80) });
      } catch (err) { console.error(err); status(err.message || "Couldn't open that chat.", "bad"); }
      return;
    }
    const b = e.target.closest("[data-i]");
    if (!b) return;
    const c = conversations[Number(b.dataset.i)];
    $("#importDlg").close();
    openExtract(conversationText(c), { type: "chat", label: `${c.service}: ${c.title}`.slice(0, 80) });
  };

  return {
    openRemote(label, items, fetchOne) {
      remote = { label, items, fetchOne };
      $("#importTitle").textContent = `${label} chats`;
      $("#importHelp").textContent = `Your recent ${label} chats, read on this phone. Nothing is uploaded until you pull tasks from one.`;
      $("#importPick").hidden = true;
      $("#importSearch").hidden = false;
      $("#importSearch").value = "";
      drawList();
      $("#importDlg").showModal();
    },
    open(label) {
      remote = null;
      $("#importTitle").textContent = "Import a conversation";
      $("#importPick").hidden = false;
      $("#importHelp").textContent = `Ask ${label || "the service"} for an export of your data (in its settings), download the zip it emails you, and choose it here. It is read on this device and not uploaded anywhere.`;
      if (!conversations.length) { status(""); $("#importList").innerHTML = ""; $("#importSearch").hidden = true; }
      $("#importDlg").showModal();
    },
  };
}
