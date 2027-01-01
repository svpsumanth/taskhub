# TaskHub: handoff notes

Give these notes to a new Claude session to continue the work. The full code
is in `taskhub.zip`, which contains this file plus the git history.

## Goal (from the user)

A personal to-do system that:
- collects tasks from **email**, **meetings/conversations**, and **manual entry**
- works on a **laptop and an Android phone**
- uses the user's **GitHub as the "server"** (no other backend)
- is usable by anyone: **one app repo**; each user's private data repo is
  **created by the app** when they first connect

## Architecture

```
 Sources                              Storage (user's GitHub)          Devices
 ───────                              ───────────────────────          ───────
 Quick add (plain English) ──┐
 Android Share → TaskHub ────┼──► tasks.json in PRIVATE repo  ◄──►  PWA on GitHub Pages
 ✨ Extract (Claude API) ─────┤    <user>/taskhub-data               (laptop browser,
 Daily Claude scheduled task ┘    via GitHub Contents API            Android home screen)
   (Gmail + Claude Meetings)
```

- **App**: static PWA with no build step and no server. Hosted from the public
  repo `svpsumanth/taskhub` on GitHub Pages →
  `https://svpsumanth.github.io/taskhub/`
- **Data**: `tasks.json` in each user's private `taskhub-data` repo. Each
  device reads and writes it with the GitHub Contents API (sha-based
  optimistic concurrency). It merges per task id, the newest `updated` wins,
  and it retries on a 409/422 conflict. Deletes are tombstones, purged
  after 30 days.
- **First-run setup**: the user clicks "Create a GitHub token"
  (`https://github.com/settings/tokens/new?scopes=repo&description=TaskHub`)
  and pastes the token. The app calls `GET /user`, then
  `POST /user/repos {name: "taskhub-data", private: true, auto_init: true}`
  if the repo is missing, and seeds it with the files in `data-template/`. It
  warns if the repo is public. Under Advanced, a fine-grained token on a
  repo the user created themselves also works.
- **✨ Extract**: optional Anthropic API key stored in the browser. The app
  loads `@anthropic-ai/sdk@1.25.0` from esm.sh and uses
  `dangerouslyAllowBrowser`, model `claude-opus-5-6`,
  `output_config.format` JSON schema, `effort: "low"`, and server-side
  fallbacks (`betas: ["server-side-fallback-2026-07-01"], fallbacks: "default"`).
  Opus 5.6 requires 30-day data retention on the Anthropic account.
- **Email and meeting ingest**: planned as a Claude scheduled task that follows
  `data-template/INGEST.md`. It reads Gmail and Claude Meetings, then runs
  `scripts/add_suggestions.py` to add `status: "suggested"` tasks (deduplicated
  by `source.ref`, e.g. `gmail:<threadId>`), and commits and pushes to the
  data repo. The user approves suggestions in the app's **Review** tab.

## Files (repo `taskhub`)

| File | Purpose |
|---|---|
| `index.html` | UI: tabs (Review, Today, Upcoming, Anytime, Done), quick add, and dialogs for editing, ✨ Extract and Connect GitHub/settings |
| `app.js` | All logic: state in localStorage, quick-add parser, GitHub read/write/merge/sync, first-run repo creation and seeding, rendering, Claude extraction, Android share target handling |
| `style.css` | Styles, with automatic light/dark mode |
| `manifest.webmanifest` | PWA manifest, including `share_target` (GET: `title`, `text`, `url`) so the app appears in Android's Share menu |
| `sw.js` | Service worker: network-first app-shell cache so the app works offline. API calls are never cached |
| `icons/icon.svg`, `icon-192.png`, `icon-512.png` | App icons |
| `data-template/README.md`, `INGEST.md`, `scripts/add_suggestions.py` | Copied into each user's data repo on first connect |
| `README.md` | User-facing setup instructions |
| `HANDOFF.md` | This file |

### Data format (`tasks.json`)
```json
{ "version": 1, "tasks": [ {
  "id": "uuid", "title": "…", "notes": "…",
  "status": "open | done | suggested | dismissed",
  "due": "YYYY-MM-DD | null", "priority": 1-4, "tags": ["…"],
  "source": { "type": "manual|email|meeting|share|paste", "ref": "gmail:…", "label": "…", "url": "https://…" },
  "created": "ISO", "updated": "ISO", "completed": "ISO|null", "deleted": true /* tombstone, optional */
} ] }
```

### Quick-add syntax
`today/tonight`, `tomorrow/tmr`, weekday names (`fri`, `next fri`),
`next week`, `in 3 days`, `1/15`, `2027-01-15` (each optionally after
`by`/`due`/`on`), `!1`–`!4` or `p1`–`p4` for priority, `#tag`.

## Status

**Done and tested** (Playwright, against a fake GitHub API, with a simulated
laptop and Pixel 7):
- sync between two devices, including a forced write conflict (no edits lost)
- suggested tasks appear in Review and can be accepted or dismissed
- the Android share target opens the Extract dialog
- date parsing, including trailing punctuation ("by Friday?")
- first-run setup: bad token error, token-can't-create-repo error, the repo is
  created private and seeded, and a second device reuses the repo without
  changing it

**Not yet tested**: the real GitHub API, and ✨ Extract against the real
Claude API (needs a key).

**Blockers hit in the first session**:
- The cloud session couldn't create GitHub repos: its GitHub access only
  covers repos attached to the session.
- Remote Control is disabled by the user's organization, so the session
  couldn't run commands on the user's laptop.
- The Telegram connector failed to connect, so Telegram isn't used.

## Next steps

1. **Create and push the app repo** (the user does this, or a session that has
   `gh` access):
   ```bash
   cd taskhub
   gh auth login
   gh repo create taskhub --public --source . --push
   gh api -X POST repos/svpsumanth/taskhub/pages -f "source[branch]=main" -f "source[path]=/"
   ```
   In a cloud session: have the user create an empty `svpsumanth/taskhub`
   on github.com, attach it with `add_repo`, then push the code from the zip.
2. Open `https://svpsumanth.github.io/taskhub/` on the laptop, then on the
   Android phone (Chrome ⋮ → Install app), and connect with a token. This
   creates `svpsumanth/taskhub-data` (private).
3. **Daily ingest**: attach `svpsumanth/taskhub-data` to a session, then
   create a Claude scheduled task (fresh session on each run, Gmail and
   Meetings connectors, data repo as the source) whose prompt is "Follow
   INGEST.md in this repo." Ask the user what time it should run first.
4. Ideas for later: a real "Sign in with GitHub" button (needs a small OAuth
   proxy, e.g. a Cloudflare Worker, because GitHub's OAuth token exchange
   doesn't support CORS), push notifications, recurring tasks, and archiving
   done tasks when `tasks.json` grows large.

## Session 2 (2026-12-31, local Claude Code on the user's laptop)

- `gh` installed and logged in as `svpsumanth`. App repo pushed, Pages live at
  `https://svpsumanth.github.io/taskhub/`. The user connected, so
  `svpsumanth/taskhub-data` (private) exists.
- **Rewrite** (`index.html`, `style.css`, `app.js`): sidebar on desktop, bottom
  tab bar on phones, SVG icon sprite (no emoji), light/dark/auto theme, new
  dialogs, welcome screen instead of an auto-opened settings dialog.
- **Data safety**: unknown task fields and unknown top-level keys in
  `tasks.json` are preserved; an unreadable or non-TaskHub `tasks.json` is
  never overwritten (connect and sync both stop with an error); a newer
  `version` stops older clients; repeated write conflicts now end in an error
  instead of a false "synced"; a 422 on repo creation re-checks for the repo
  instead of failing; Esc in the edit dialog can no longer repeat the last
  Save/Delete; Enter in the title no longer triggers Delete.
- **Tokens**: "I already have one" help on the connect form, Copy token and
  Change token on a connected device, Disconnect (warns about unsynced edits).
- **Extract**: Google Gemini (`gemini-flash-latest`, free-tier key) added next
  to Claude. Claude is used when both keys are present. Neither has been run
  against the real API yet. The user's berkeley.edu Google account is blocked
  from ai.google.dev, so a personal Google account is needed for a Gemini key.
- **Ingest**: `INGEST.md` rewritten with hard rules (append-only, no
  force-push, read-only on mail) and a retry for rejected pushes. The app
  reads `ingest-state.json` and shows "last checked" in Review and Settings.
- Tested in the in-app browser against an in-page fake GitHub API: connect to
  an existing repo (merge, extras preserved), forced write conflicts, damaged
  `tasks.json` refused, new repo created and seeded, bad token.

### Direction the user asked for
TaskHub should grow into a personal hub: an AI assistant on top, tasks as one
module, device control as another, and one Connections screen listing every
account and source. Web first, then a native Android app. Full plan:
`HUB-PLAN.md`.

## Session 2, release 1: hub shell and device control (built)

- **Navigation**: Home, the five task views, then Devices, Activity and
  Connections. On phones a bottom bar (Home, Tasks, Devices, Activity,
  Connect) with the task views as pills under the title.
- **`hub.js`** renders the four hub screens and owns device state. `app.js`
  passes it helpers through `createHub({...})` and calls `hub.render(view, el)`
  for non-task views. It exposes `listDevices()` and `runAction()` for the
  assistant to use later.
- **`hubproto.js`**: request format and HMAC-SHA256 signing, shared by the
  app. The runner has the same `canonical()` in Python; the two were checked
  to produce identical signatures.
- **`runner/taskhub_runner.py`** (Python 3.11+, standard library only):
  `setup`, `run`, `status`, `install-service` (systemd user unit, or
  Termux:Boot), `unregister`. Config in `~/.config/taskhub-runner/`.
- **Message bus**: orphan branch `hub` in the data repo with
  `requests/<id>.json`, `results/<id>.json`, `devices/<name>.json`. The app
  uses the Contents API with `branch: "hub"` / `?ref=hub`.
- **Safety**: per-device allow-list in `actions.toml`; parameters validated by
  regex on both sides and passed as `$P_NAME` environment variables; requests
  signed with a pairing code kept out of the repo, expire after 10 minutes,
  run once; actions proposed by an assistant must be approved unless the
  action is marked `safe` (the flag exists, the assistant does not yet).
- **Connections** lists GitHub, Gmail/Calendar/Meetings (through the Claude
  app ingest), Gemini and Claude keys, AI chats (paste or share for now) and
  devices.

Tested: runner against a local bare repo (valid run, bad parameter, wrong
code, tampered, expired, unknown action, other device, replay), the screens
against an in-page fake GitHub, and the runner against the real data repo
with a throwaway device (valid request ran, forged one refused; device and
results removed afterwards). Not tested: Termux, `install-service`, a real
phone, the "no response" path after a 10-minute wait.

## Session 2, release 2: assistant and chat import (built)

- **`assistant.js`**: chat with tool calls over tasks and devices. Tools are
  defined once (`TOOLS`) and translated for each provider. Claude goes through
  the Anthropic SDK (`client.beta.messages.create`, `claude-opus-5-6`, adaptive
  thinking, effort medium, strict tools, server-side fallbacks); Gemini goes
  through `generateContent` with `functionDeclarations`. Both loops append the
  model's turn unchanged and return every tool result in one message. A failed
  turn is rolled back out of the history.
- **Approval**: `run_device_action` shows a Run / Don't run card unless the
  device marks the action `safe`. Requests carry `origin: "assistant"`.
- **`chatimport.js`**: reads ChatGPT and Claude `conversations.json`, alone or
  inside the export zip (small built-in zip reader), lists conversations and
  sends the chosen one to Extract.
- Phone bar is now Home, Ask, Tasks, Devices, Connect; Activity is linked from
  Devices and Home.

Tested with scripted stand-ins for both AI services in the browser (tool
calls, parallel calls, approval allowed and declined, stop, error and refusal
paths, request shapes) and with made-up export files. **Not tested against
the real Gemini or Claude APIs (no key in this session) or a real export
file.** The Gemini docs now lead with a newer Interactions API; this app uses
`generateContent`, which Google documents as legacy but fully supported.

## Session 2, release 3: task features (built)

- **Repeat**: task field `repeat` (`daily`, `weekdays`, `weekly`, `monthly`,
  `yearly`). `completeTask()` marks the task done and adds a copy with the
  next date (`nextDue()`), so history keeps each finished occurrence.
  Quick add understands `every ...`; a bare `daily` or `weekly` counts only
  as the last word.
- **Search** view (`Ctrl/Cmd+K`), **Tomorrow** button on due rows, dictation
  through the browser's speech recognition.
- **GitHub inbox** (`checkGithubInbox` in `hub.js`, off by default, setting
  `githubInbox`): assigned issues and review requests become suggestions,
  deduplicated by `source.ref` (`github:owner/repo#N`), checked at most every
  30 minutes after a sync.

Tested in the browser with a fake GitHub: parser cases, date maths (month
ends, leap day, late completion), complete and undo, snooze, search, edit
dialog, inbox add and dedupe. The two GitHub queries were also run against the
real API (accepted; no items on this account). Dictation was not tested with
a real microphone.

## Session 2: Sign in with Google for Gemini (built)

The user does not want AI keys; the AI should work from the Google account.
`google.js` uses Google Identity Services (token client) to get a one-hour
access token with the scopes Google's Gemini OAuth guide lists, and sends
Gemini requests with `Authorization: Bearer` and `x-goog-user-project` (the
project number is the first part of the client ID). The client ID is stored
per browser (`googleClientId`) or set once in `BUILT_IN_CLIENT_ID`. Keys moved
under "Use a key instead". Claude and ChatGPT have no such sign-in for
third-party apps, and the Connections screen says so.

Tested against a stand-in for Google only (setup steps, bad ID, sign-in,
request headers, retry after a 401, Extract, sign-out). Not tested against
real Google: that needs the user's own client ID.

## Session 2: Android app (started 2026-12-31, NOT built yet)

The user gave full autonomy to build a complete Android app and approved
installing the Android SDK into `~/Android/Sdk` and accepting its licence.
The session stopped (laptop shut down) before any app code was written.

### State at shutdown
- Web app: everything through "Sign in with Google" is committed, pushed and
  live. `main` is clean. No Android files exist in the repo yet.
- SDK: command-line tools are installed at
  `~/Android/Sdk/cmdline-tools/latest`. Folders present at shutdown:
  `Permissions Size User Group Date Modified Name drwxr-xr-x     - svps svps  31 Dec 20:34  build drwxr-xr-x     - svps svps  31 Dec 20:31  build-tools drwxr-xr-x     - svps svps  31 Dec 20:27  cmdline-tools drwxr-xr-x     - svps svps  31 Dec 20:34  emulator drwxr-xr-x     - svps svps  31 Dec 20:29  licenses drwxr-xr-x     - svps svps  31 Dec 20:29  platform-tools drwxr-xr-x     - svps svps  31 Dec 20:29  platforms`. The install of platform-tools, platforms/android-36,
  build-tools/36.0.0, emulator and system-images/android-36/google_apis/x86_64
  was running and may be incomplete; re-run it (it skips what is done):
  `cd ~/Android/Sdk/cmdline-tools/latest/bin && for p in platform-tools platforms/android-36 build-tools/36.0.0 emulator system-images/android-36/google_apis/x86_64; do yes | ./android --no-metrics --sdk=$HOME/Android/Sdk sdk install "$p"; done`
  (`sdkmanager` is deprecated; the new tool is `android sdk ...`. Pass
  `--no-metrics`.)
- Gradle was being downloaded to a temporary folder and is lost; download
  gradle-9.9.4-bin.zip again, check its sha256, and run `gradle wrapper`.
- Versions looked up that day: Android Gradle Plugin 9.5.3, Gradle 9.9.4,
  androidx.webkit 1.18.0, activity 1.13.1, work-runtime 2.12.0, core-ktx
  1.20.0, play-services-auth 22.0.0. Java 21 is installed; /dev/kvm is usable.

### Design decided for the app (in `android/`, package `io.github.svpsumanth.taskhub`)
- **Shell**: one Kotlin activity with a WebView showing the existing web app,
  bundled into the APK (a Gradle task copies index.html, *.js, style.css,
  manifest and icons from the repo root; served by WebViewAssetLoader at
  `https://appassets.androidplatform.net/assets/web/index.html`). minSdk 26,
  targetSdk 36, no Compose. allowBackup off (the GitHub token is in WebView
  storage).
- **Bridge**: `WebViewCompat.addWebMessageListener("TaskHubNative")` limited to
  that origin; JSON messages `{id, method, args}` and replies/events. New web
  module `native.js` (`isNative()`, `call()`, `on()`), read lazily so it can be
  faked in browser tests.
- **This phone as a device**: actions stored natively (same shape as runner
  actions: id, label, run, safe, timeout, params), edited in a dialog on the
  Devices screen, run through Termux's `com.termux.RUN_COMMAND` intent
  (needs the `com.termux.permission.RUN_COMMAND` permission and
  `allow-external-apps=true` in `~/.termux/termux.properties`). Parameters are
  checked against their pattern and passed as `$P_NAME`. `hub.js` merges this
  local device into the device list and `runAction`, so the assistant and its
  approval card work unchanged. SSH goes through Termux; no built-in SSH.
- **Sign-in connectors**: `ConnectorActivity` is an in-app browser for
  claude.ai, chatgpt.com and gemini.google.com. The user signs in themself;
  a "Pull tasks from this chat" button sends the visible page text to Extract.
  Best-effort "Recent chats" list for Claude and ChatGPT through the sites'
  own private endpoints, marked experimental. Do not change the user agent to
  get round Google's block on sign-in inside apps; Gemini falls back to Share.
- **Gemini with the phone's Google account**: native
  `Identity.getAuthorizationClient().authorize()` returns the token; needs an
  Android OAuth client (package name + SHA-1) in the user's Cloud project and
  the project number. `google.js` uses it when running in the app.
- **Also**: share target (text shared to the app opens Extract), dictation via
  `RecognizerIntent`, file picker for chat exports, save-file for Export,
  clipboard, back button closes dialogs, a daily 8:00 notification of due
  tasks (WorkManager), bars coloured to match the theme.
- **Not in the first version**: notification listener, widget, background
  sync, acting as a remote device for the laptop.
- **Testing plan**: emulator (android-36 google_apis). Termux debug APK from
  its GitHub releases can be installed there to test real runs. Ask the user
  before publishing an APK as a GitHub release.

### Next
1. Build the Android app as designed above.
2. Try "Sign in with Google" with a real client ID (untested against Google).
3. Run the runner on a real phone or laptop as a device.
