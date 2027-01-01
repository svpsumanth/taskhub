// The request format shared by the app and the device runners
// (runner/taskhub_runner.py must produce the same canonical string).

export const HUB_BRANCH = "hub";
export const REQUEST_LIFETIME_MS = 10 * 60 * 1000;

export function canonical(req) {
  const params = req.params || {};
  const lines = Object.keys(params).sort().map((k) => `${k}=${params[k]}`);
  return ["taskhub-request-v1", req.id, req.device, req.action, lines.join("\n"), req.created, req.expires, req.origin].join("\n");
}

export async function sign(secret, req) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(canonical(req))));
  return [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// 32 random bytes as URL-safe text. This is the secret every request is signed with.
export function newPairingCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function buildRequest(secret, { device, action, params = {}, origin = "user" }) {
  const now = Date.now();
  const req = {
    v: 1, id: crypto.randomUUID(), device, action, params, origin,
    created: new Date(now).toISOString(), expires: new Date(now + REQUEST_LIFETIME_MS).toISOString(),
  };
  req.sig = await sign(secret, req);
  return req;
}
