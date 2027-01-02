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
| `setup.js` | Guided setup pages (session 3) |
| `jobs.js` | The window that shows steps running in Termux (session 4) |
| `runner/install.sh` | One installer for any machine: detects the system, installs what is missing, signs in to GitHub, starts the runner (session 4) |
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

## Session 2: Android app (built 2027-01-01)

The user gave full autonomy to build a complete Android app and approved
installing the Android SDK into `~/Android/Sdk` (licence accepted).

### What exists (`android/`, package `io.github.svpsumanth.taskhub`)
- **Shell** (`MainActivity.kt`): one activity with a WebView showing the web
  app bundled in the APK. The Gradle task `syncWeb` copies index.html, *.js
  (not sw.js), style.css, the manifest and icons from the repo root into the
  APK's assets; it is served by WebViewAssetLoader at
  `https://appassets.androidplatform.net/assets/web/index.html`. Other links
  open in the browser. minSdk 26, targetSdk 36, Views only. allowBackup off.
- **Bridge**: `WebViewCompat.addWebMessageListener("TaskHubNative")` limited to
  that origin. JSON `{id, method, args}` in, `{id, result|error}` or
  `{event, data}` out. Web side: `native.js` (`isNative()`, `call()`, `on()`,
  `copyText()`), read lazily so tests can fake it.
- **This phone as a device** (`PhoneActions.kt`, `Termux.kt`): actions stored
  in the app (same shape as runner actions plus `run`), edited in the
  `#phoneDlg` dialog, run through Termux's `com.termux.RUN_COMMAND` intent
  with the result returned by a PendingIntent to `TermuxResultReceiver`.
  Values are checked against their pattern in the app as well as in the page
  and passed as `$P_NAME`. `hub.js` merges this local device into the list
  and `runAction`, so the assistant and its approval card work unchanged.
- **Sign-in connectors** (`ConnectorActivity.kt`, `Connectors.kt`): an in-app
  browser for claude.ai, chatgpt.com and gemini.google.com; "Pull tasks from
  this chat" returns the page text to Extract. "Recent chats" (Claude,
  ChatGPT) runs a fetch inside a hidden WebView on the site's origin against
  the sites' private endpoints. Signed-in is judged by the session cookie.
  The user agent is left alone on purpose (no working round Google's block).
- **Gemini with the phone's Google account**: `Identity.getAuthorizationClient`
  in `MainActivity.googleToken`; `google.js` uses it in the app and needs only
  the project number (`googleProject`). Needs an Android OAuth client with the
  package name and the SHA-1 the Settings screen shows.
- **Also**: share target, dictation (`RecognizerIntent`), file picker, save
  file for Export, clipboard, back button, theme-coloured bars, and a daily
  8:00 notification of due tasks (`Reminders.kt`, WorkManager).

### Build
`cd android && ./gradlew assembleDebug` (Android Gradle Plugin 9.5.3, Gradle
9.9.4, Kotlin built in). `androidx.core:core-ktx` is held at 1.17.0 because
1.20.0 needs compileSdk 37 and only platform 36 is installed. A copy of Gradle
is at `~/Android/gradle-9.9.4`. The APK is signed with this laptop's debug
key; an update must be signed with the same key or the phone refuses it.

### Test tooling
`_native_test.html` + `_test/fake_native.js` (git-ignored, recreate if
missing) load the web app with a stand-in for the phone side, for browser
tests of everything that goes through the bridge.

### Tested in an emulator (2027-01-01, Android 16, `aosp_atd` image, no Google services)
Passed: app opens from bundled files; bridge (`ready`, `phone.device`,
`connector.status`); add a task, kept across a restart; all five tabs; back
button (dialog, then Home, then leaves the app); dark mode; share into the app
while open and while closed; the Claude and ChatGPT sign-in screens load,
"Pull tasks from this chat" and Done return; reminder permission refused and
allowed, test notification posted with the due tasks, daily job scheduled.
Termux (official 0.118.3 debug build): the Allow prompt, then Uptime, Free
storage and Ping through the app's own dialog; a failing command, a timeout,
two runs at once, long output, Termux closed beforehand, and the
`allow-external-apps` setting off. Hostile values (`$(id)`, quotes, `;`) came
back as plain text; a value outside its pattern, a missing value, an unknown
action and a bad action list were refused on the phone side.

Fixed from that run: Termux is started with `startForegroundService` (a plain
`startService` was refused whenever Termux was closed); long output keeps its
end, not its start; an invalid value pattern is refused on save; readable
messages for Termux refusing, a signed-out chat site, no Google Play services
and no file picker; Activity shows phone runs without GitHub; the reminder
switch says why it turned itself off; a shared bare link keeps its subject.

Not tested, because the emulator can't: signing in to the chat sites and
"Recent chats" with a real session, Gemini sign-in (needs Google Play services
and the user's Cloud project), dictation, saving an Export file, the status
bar area (the image has no system bars), SSH from Termux, a real phone.
Lint was not run (its tooling wasn't downloaded).

Emulator notes: `~/.android/avd/taskhub.avd`, started with
`emulator -avd taskhub -no-window -no-audio`. The `aosp_atd` image draws
nothing until `adb shell setprop debug.hwui.drawing_enabled 1` and an app
restart. The WebView can be driven over Chrome DevTools after
`adb forward tcp:9333 localabstract:webview_devtools_remote_<app pid>`.

## Session 3 (2027-01-01): setup pages, hidden pairing code, new look

What the user said: the app is too complicated and looks AI-built ("white and
violet"); they could not find the Termux permission on their Samsung S25
Ultra; they did not understand the pairing code; they want guided setup pages
before the main features; the name "TaskHub" is too narrow now. **The name is
not decided** (Helm, Relay, Switchboard, Conduit, Deck were offered). Only the
visible name should change; keep the package id and repo names.

- **Termux on the user's phone.** The Google Play build of Termux has no
  `com.termux.permission.RUN_COMMAND` and no RunCommandService, so Android has
  nothing to ask and nothing in Settings. Only the F-Droid/GitHub build works.
  `Termux.supported()` detects this; the app says "Replace this Termux".
- **Phone setup** is three ticked steps (`hub.phoneSteps()`): install or
  replace Termux, Allow (with the Settings path when Android stops asking),
  one line pasted into Termux. Done means an action has actually run.
- **Guided setup** (`setup.js`, `#setupDlg`): Welcome, Storage, Assistant,
  This phone (app only), Computers and servers, Accounts, Reminders (app
  only), Done. Opens by itself on a first visit with nothing stored; otherwise
  Home shows a "Finish setting up" card until storage, assistant and (in the
  app) the phone are done or the card is dismissed. Reopen from Settings.
  `localStorage["taskhub.setup"]` is `seen`, `done` or `hidden`.
- **Pairing code hidden.** Now called the device password. `ensureCode()` in
  `hub.js` makes it once storage is connected and no computer exists yet. It
  travels inside the single install command (`setup --repo … --code … &&
  install-service`), shown masked. If computers already exist and this
  browser has no password, Devices asks for it instead of making a new one.
  Settings → Device password copies or replaces it. The runner is unchanged
  apart from one message.
- **Look.** Restyled twice in this session after the user said the first two
  attempts looked AI-made (white and violet; then beige with serif titles and
  monospace capitals). Current look: one bundled typeface (IBM Plex Sans and
  Mono, OFL, in `fonts/` with the licence), flat grey layers instead of
  outlined cards, square corners (`--r: 2px`), large regular-weight headings,
  plain sentence-case labels, filled inputs with a bottom rule, one green
  (`--accent`) for actions and good states, the setup footer as flush
  full-height buttons. All colours are variables at the top of `style.css`.
  Do not bring back gradients, pills, icon boxes, uppercase tracked labels,
  big stat numbers or centred empty states. The user was asked to name an app
  whose look they like and has not answered.
- **Tested.** Browser: the whole setup on the web page and on the fake-phone
  page, light, dark and 375 px wide, against a stand-in GitHub
  (`_test/fake_github.js`, `_web_test.html`, `_native_test.html`; all three
  are git-ignored, and the two pages are `index.html` with the stand-ins
  loaded first, so regenerate them after editing `index.html`). Emulator:
  first run opens setup; the Termux page with real Termux (Android's prompt,
  the not-set-up message, then a real run); notification prompt; back button;
  upgrade over the previous build keeps data. Not tested: connecting real
  GitHub from the setup page in the app, Google sign-in, a real phone, the
  install command on a real machine (`install-service` was never run).
- App version is 0.3.0 (versionCode 3), same debug key as 0.1.0 and 0.2.0.
  The fonts are copied into the app by the `fonts/**` entry in
  `android/app/build.gradle.kts` and cached by `sw.js`.

### Next
1. Install the APK on the user's phone and try Termux, a chat-site sign-in and
   "Recent chats" there.
2. Try "Sign in with Google" with a real client ID, on the web and in the app
   (untested against Google).
3. Run the runner on a real laptop or server as a device.
4. Later: notification listener, widget, background sync, built-in SSH.

## Session 4 (2027-01-01, later): phone feedback, jobs, assistant rebuilt

The user tried 0.3.0 on their phone and reported problems. What changed (0.4.0,
versionCode 4, same debug key):

- **Sign-in screen (`ConnectorActivity`)**: it always showed "Pull tasks from
  this chat", even on a login page, and pressing it closed the login. Now it
  has two modes. Not signed in: title "Sign in to X", Cancel, a hint, no pull
  button, and it closes by itself when the site's session cookie appears
  (checked on page events and every 2 s). Signed in: the pull button shows
  only while the address is one chat (`Service.isChat`), a hint otherwise.
- **Assistant (`assistant.js`)**: it showed nothing without a key. Now: a
  no-key panel with "Get a free key" and a paste box; a Today list with tick
  boxes; a basic mode that handles add / today / this week / done without any
  AI; a model picker (Gemini list from `google.models()`, Flash first; Claude
  Opus 5.6, Sonnet 5.6, Haiku 5.5 when a Claude key is saved); chats saved in
  `localStorage["taskhub.chats"]` (last 20, model memory dropped above
  300k chars), chosen model in `taskhub.model`. The user had assumed that
  signing in to Claude/ChatGPT powers the assistant; the UI now says it
  doesn't. Do not build an assistant on those sites' private chat endpoints.
- **Jobs**: `phone.job` (native `Jobs.kt`) runs a list of page-supplied
  commands in Termux after a native "Allow TaskHub to do this?" dialog (plain
  step titles, "Show commands", risky commands shown up front, hidden values
  as `{{NAME}}` restricted to `[A-Za-z0-9_-]`). Steps run in order and stop at
  the first failure; `interactive` steps open a Termux terminal on screen.
  `jobs.js` draws the progress window, with "Ask the assistant" and "Try
  again" on failure. This replaces the earlier rule that the page can never
  send a command: that still holds for computers (runner allow-list), not for
  the phone's own Termux, where the native dialog is the gate.
- **Server setup from the phone** (`hub.js` `setUpServer`): address + user →
  a three-step job (SSH ready, `ssh-copy-id`, run the installer over `ssh -t`).
- **`runner/install.sh`**: replaces the per-system command lists and the
  "no sudo" failure. Detects the system, installs only what is missing, uses
  sudo/doas only when present and needed, `gh auth login --web`, downloads and
  sets up the runner, `install-service`, `loginctl enable-linger`.
- **Assistant tool `run_on_phone`** proposes a job; always needs Allow.

Tested: browser with stand-in GitHub, phone bridge and Gemini (basic mode,
key save, picker, history, job window for success / failure / decline, SSH
form validation and the exact commands sent, no code leak); emulator with
real Termux (Allow dialog, Show commands, hidden value, failing step stops,
decline, a typed step opening Termux and returning to the app, sign-in screen
without the pull button, upgrade from 0.3.0 keeps data); `install.sh`
dry-runs on this Arch laptop and against pretend Debian with and without
sudo, and an unknown system.

Not tested: a real sign-in (auto-close, pull button on a chat), real Gemini
or Claude replies and the real model list, the SSH flow against a real
server (`pkg install openssh`, `ssh-copy-id`, `gh` device login over SSH),
`install.sh` for real on any machine, and its Termux branch (the pretend
environment had no grep, so it fell through).

The user said there are "many" more problems; ask for the rest before adding
features. Name still undecided.
