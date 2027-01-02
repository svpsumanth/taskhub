// Sign in with Google, so Gemini runs as the signed-in person instead of
// with a pasted key. Google only lets a registered app ask for sign-in, so
// the app needs a client ID from a Google Cloud project (a one-time setup;
// the ID is a public name, not a secret).

import { isNative, call } from "./native.js";

const GSI_SRC = "https://accounts.google.com/gsi/client";
const GEMINI_API = "https://generativelanguage.googleapis.com/v1beta/models";
// The two scopes Google's own guide uses for the Gemini API, plus the address
// of the account so the app can show who is signed in.
const SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/generative-language.retriever",
  "https://www.googleapis.com/auth/userinfo.email",
].join(" ");
const SS_TOKEN = "taskhub.googleToken";

// Set this once the app is registered and every device gets the button with no setup.
export const BUILT_IN_CLIENT_ID = "";
export const isClientId = (s) => /^\d+-[a-z0-9]+\.apps\.googleusercontent\.com$/.test(s || "");

export function createGoogle(app) {
  let token = null; // { value, expires }
  try { token = JSON.parse(sessionStorage.getItem(SS_TOKEN)); } catch { /* none */ }
  let scriptLoading = null;

  const clientId = () => app.settings().googleClientId || BUILT_IN_CLIENT_ID;
  // A client ID starts with the number of the project it belongs to.
  const project = () => app.settings().googleProject || clientId().split("-")[0];
  // In the Android app the phone's own Google account is used, so only the
  // project number is needed; in a browser the web client ID is.
  const isSetUp = () => (isNative() ? /^\d{6,}$/.test(project()) : isClientId(clientId()));
  const keep = (value, seconds) => {
    token = { value, expires: Date.now() + seconds * 1000 };
    sessionStorage.setItem(SS_TOKEN, JSON.stringify(token));
    return value;
  };
  const tokenValid = () => Boolean(token && token.expires - 60_000 > Date.now());

  function loadScript() {
    if (window.google?.accounts?.oauth2) return Promise.resolve();
    scriptLoading ||= new Promise((resolve, reject) => {
      const s = document.createElement("script");
      s.src = GSI_SRC; s.async = true;
      s.onload = resolve;
      s.onerror = () => { scriptLoading = null; reject(new Error("Couldn't load Google sign-in. Check your connection or ad blocker.")); };
      document.head.append(s);
    });
    return scriptLoading;
  }

  // Ask Google for a token. Opens Google's own window; it closes by itself
  // when this account has already agreed. Must follow a click or key press.
  async function requestToken(choose = false) {
    if (!isSetUp()) throw new Error("Google sign-in isn't set up yet. Open Settings to finish it.");
    if (isNative()) {
      if (token) await call("google.clearToken", { token: token.value }).catch(() => {});
      const r = await call("google.token", { scopes: SCOPES.split(" ") });
      return keep(r.token, 50 * 60);
    }
    await loadScript();
    return new Promise((resolve, reject) => {
      const client = window.google.accounts.oauth2.initTokenClient({
        client_id: clientId(),
        scope: SCOPES,
        hint: choose ? undefined : app.settings().googleEmail,
        prompt: choose ? "select_account" : "",
        callback: (r) => {
          if (r.error || !r.access_token) { reject(new Error(r.error_description || "Google didn't allow the sign-in.")); return; }
          resolve(keep(r.access_token, Number(r.expires_in) || 3600));
        },
        error_callback: (e) => reject(new Error(
          e?.type === "popup_closed" ? "The Google window was closed before finishing."
            : e?.type === "popup_failed_to_open" ? "Your browser blocked the Google window. Press Sign in with Google in Settings."
              : "Google sign-in didn't finish.")),
      });
      client.requestAccessToken();
    });
  }

  async function signIn() {
    const value = await requestToken(true);
    let email = "";
    try {
      const r = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", { headers: { Authorization: `Bearer ${value}` } });
      if (r.ok) email = (await r.json()).email || "";
    } catch { /* the address is only for display */ }
    const s = app.settings();
    s.googleEmail = email || "your Google account";
    app.saveSettings();
    return s.googleEmail;
  }

  function signOut() {
    const old = token?.value;
    token = null;
    sessionStorage.removeItem(SS_TOKEN);
    delete app.settings().googleEmail;
    app.saveSettings();
    if (isNative()) call("google.signOut", { token: old || "" }).catch(() => {});
    else if (old && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(old, () => {});
  }

  const isSignedIn = () => Boolean(app.settings().googleEmail && isSetUp());

  // One Gemini request, as the signed-in person if there is one, else with the key.
  async function gemini(model, body) {
    const send = (headers) => fetch(`${GEMINI_API}/${model}:generateContent`, {
      method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    if (!isSignedIn()) return send({ "x-goog-api-key": app.settings().geminiKey });
    const headers = async () => ({ Authorization: `Bearer ${tokenValid() ? token.value : await requestToken()}`, "x-goog-user-project": project() });
    let res = await send(await headers());
    if (res.status === 401) { // the token was revoked or expired early: ask once more
      if (token) token.expires = 0;
      res = await send(await headers());
    }
    return res;
  }

  // The Gemini models this account can use, as [id, name] pairs.
  async function models() {
    const headers = isSignedIn()
      ? { Authorization: `Bearer ${tokenValid() ? token.value : await requestToken()}`, "x-goog-user-project": project() }
      : { "x-goog-api-key": app.settings().geminiKey };
    const res = await fetch(`${GEMINI_API}?pageSize=200`, { headers });
    if (!res.ok) throw new Error(`Google returned ${res.status}`);
    const data = await res.json();
    return (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m) => [String(m.name || "").replace(/^models\//, ""), m.displayName || m.name]);
  }

  return {
    models,
    isSetUp,
    usesBuiltIn: () => !isNative() && !app.settings().googleClientId && isClientId(BUILT_IN_CLIENT_ID),
    isSignedIn, signIn, signOut, gemini,
    email: () => app.settings().googleEmail || "",
  };
}
