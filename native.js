// The link to the Android app. Inside the app, the page is given an object
// called TaskHubNative that carries JSON messages both ways. In a browser it
// does not exist, isNative() is false, and nothing here does anything.

let port = null;
let seq = 0;
const waiting = new Map();
const handlers = new Map();

function connect() {
  const p = window.TaskHubNative;
  if (!p || typeof p.postMessage !== "function") return null;
  if (port !== p) {
    port = p;
    p.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.event) { for (const fn of handlers.get(m.event) || []) fn(m.data || {}); return; }
      const w = waiting.get(m.id);
      if (!w) return;
      waiting.delete(m.id);
      if (m.error) w.reject(new Error(m.error)); else w.resolve(m.result ?? {});
    };
  }
  return port;
}

export const isNative = () => Boolean(connect());

// Ask the app to do something; resolves with its answer.
export function call(method, args = {}) {
  const p = connect();
  if (!p) return Promise.reject(new Error("This only works in the Android app."));
  return new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    p.postMessage(JSON.stringify({ id, method, args }));
  });
}

// Things the app tells the page on its own: "share", "chat", "resume".
export function on(event, fn) {
  if (!handlers.has(event)) handlers.set(event, []);
  handlers.get(event).push(fn);
}

// Copy text: through the app when inside it, otherwise with the browser.
export async function copyText(text) {
  if (connect()) { try { await call("copy", { text }); return true; } catch { return false; } }
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}
