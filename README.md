# TaskHub

A to-do app that uses **your own GitHub as the backend**. It runs in the
browser on a laptop, installs on Android from the home screen, and pulls in
tasks from email, meetings, shared chats and quick notes.

- **App** (this repo): static files served by GitHub Pages. No server and no build step.
- **Data**: each user's own **private** repo (`taskhub-data`), which the app
  creates on first sign-in, or finds and reuses if it already exists. It holds
  `tasks.json`, and each device reads and writes it through the GitHub API.
  When two devices edit at once, edits are merged per task and the most recent
  change wins. Every sync is a commit, so the repo's history is a full backup,
  and the app refuses to write over a task file it can't read.
- **Email and meetings**: a daily Claude scheduled task reads Gmail and Claude
  Meetings and adds *suggested* tasks (see `data-template/INGEST.md`, which is copied into each data repo).
  You approve them in the **Review** tab.
- **Chats and conversations**: on Android, open any message (WhatsApp, SMS,
  Gmail, Slack…), tap **Share → TaskHub**, then add it as a task or let
  ✨ Extract pull tasks out of it.
- **Manual**: type in plain English: `email prof about extension fri !1 #school`
  (`today`, `tomorrow`, weekdays, `next week`, `in 3 days`, `1/15`,
  `2027-01-15`, `!1`–`!4` or `p1`–`p4` for priority, `#tags`).

## Setup

**Once, for whoever hosts the app:** push this repo to GitHub, then go to
Settings → Pages → Deploy from branch `main` / root. The app is now at
`https://<you>.github.io/taskhub/`.

**Each user, on each device:**
1. Open the app. On first run a guided setup opens, one page per step:
   storage (GitHub), the assistant, this phone (Android app only), computers
   and servers, accounts, reminders. Every page can be skipped, and the setup
   can be reopened under **Settings → Guided setup**. The GitHub page works
   like this:
2. Tap **Open GitHub**. GitHub opens with the right permission
   (`repo`) already selected. Pick an expiration and click **Generate token**.
3. Paste the token and tap **Connect**. The app creates a private
   `taskhub-data` repo in your account, or reuses it if it already exists,
   and you're done. On your other devices, paste the same token (or a new one).
4. **Android**: in Chrome, tap ⋮ → **Add to Home screen / Install app**. TaskHub
   then appears in the Share menu.
5. Optional: to turn on the assistant and Extract, sign in with Google under
   Settings → AI (see "Sign in with Google" below).

**Already have a token?** Paste the same one on every device. GitHub shows a
token only when it's created, so if you didn't save it, use
**Settings → Copy token** on a device that's already connected, or regenerate
it at github.com/settings/tokens and update your devices.

**Email and meetings:** the app can't read an inbox itself. Your Claude
desktop app does: create a scheduled task there, with Gmail connected, whose
prompt is "Follow INGEST.md in my GitHub repo `<you>/taskhub-data`". Settings
in the app shows when it last ran.

A `repo`-scope token can access all of your repos. If you'd rather not allow
that, create a private repo yourself and use a fine-grained token limited to
*Contents: Read and write* on that one repo (Settings → Advanced).

## More ways to work with tasks

- **Repeating tasks**: add `every day`, `every weekday`, `every week`,
  `every month`, `every year` or `every mon` when typing a task, or set
  Repeat in the task's editor. Completing one creates the next.
- **Search** (Ctrl/Cmd+K): looks through titles, notes and #tags, finished
  tasks included.
- **Tomorrow**: tasks due today or overdue show a Tomorrow button that moves
  them one day.
- **Dictation**: the microphone in the add box types what you say (Chrome and
  Android).
- **GitHub issues and reviews**: turn it on under Connections, and issues
  assigned to you and pull requests waiting for your review show up in Review.

## Assistant

The **Assistant** screen shows what is due today and a chat that can read and
change your tasks and press the buttons on your devices.

- **With no key** it still handles plain requests typed into it: `add call the
  bank tomorrow`, `today`, `this week`, `done call the bank`.
- **With a free Gemini key** (the screen has a "Get a free key" button and a
  box to paste it into) or after Sign in with Google, it understands anything.
  A Claude key under Settings also works (with Claude Opus 5.6 Anthropic keeps
  request data for 30 days).
- **Pick the model** under the message box. The list comes from your own
  Google account, plus the Claude models if you saved a Claude key. Changing
  the model starts a new chat.
- **Earlier chats** are kept on the device (the last 20) and can be reopened or
  deleted. They are not synced.
- It can list, add, change and complete tasks. It cannot delete them.
- On a computer it can only run actions that computer already lists. Anything
  not marked `safe = true` shows a **Run / Don't run** card first.
- In the Android app it can also *propose* commands for the phone's Termux, for
  example to fix a failed install on a server over SSH. Android shows an
  **Allow TaskHub to do this?** dialog with the steps in plain words (and the
  exact commands one press away); nothing runs without Allow.

Signing in to Claude or ChatGPT under Connections does not power the
assistant. It only lets the app read your chats there to find tasks; those
sites don't let another app think with your account.

## Sign in with Google

Gemini can run as your Google account, with no key to copy around. Google only
shows its sign-in window to apps registered with it, so there is a one-time
setup, listed step by step under Settings → AI: create a free Google Cloud
project, turn on the Generative Language API, add yourself as a test user, and
create a "Web application" client whose authorized origin is the address the
app runs at. Paste the client ID into Settings and the **Sign in with Google**
button appears. To make the button appear on every device without pasting,
put the client ID in `BUILT_IN_CLIENT_ID` in `google.js` (it is a public name,
not a secret).

- Google's consent screen describes the permission as access to your Google
  Cloud data. That is the permission Google requires for Gemini.
- The sign-in lasts about an hour and is kept only in the browser tab. After
  that Google's window flashes open and closes by itself.
- Use a personal Gmail account. School and work accounts usually block this.
- Claude and ChatGPT offer no account sign-in for other apps. Claude needs a
  key; ChatGPT is not available as the assistant.

## Importing AI conversations

ChatGPT and Claude can email you an export of all your conversations. Under
**Connections → AI conversations → Import export**, choose that zip (or the
`conversations.json` inside it), pick a conversation, and Extract pulls the
tasks out. The file is read in your browser and not uploaded.

## Devices: run things on your laptop, phone and servers

The **Devices** screen shows buttons for actions you have allowed on each of
your machines. Pressing one runs it there and shows the output in the app.

1. In the app, open **Devices → Add a computer or server**.
   - **A server, from the Android app:** type its address and your user name
     there and press **Set it up**. The phone shows what it is about to do and
     asks you to allow it, then does it through Termux: it gets SSH ready,
     signs in to the server once (you type the server's password in Termux;
     the app never sees it), and runs the installer there. A window shows each
     step as it happens.
   - **A laptop or desktop:** copy the one command shown and paste it into a
     terminal on that machine.
2. Either way the installer (`runner/install.sh`) works out what the machine is
   (Debian/Ubuntu, Fedora, Arch, openSUSE, Alpine, Mac with Homebrew, or
   Termux), installs only what is missing (Python, git, GitHub's tool), uses
   `sudo` only where it exists and is needed, signs in to GitHub with a short
   code, then sets up and starts the helper. Add `--dry-run` to see what it
   would do without changing anything.
3. Edit `~/.config/taskhub-runner/actions.toml` on that machine to add your
   own actions.

The command carries the hub's **device password** (the runner calls it the
pairing code). The app makes it by itself the first time you add a computer,
so there is nothing to create or type. To use the hub from a second phone or
browser, copy it under **Settings → Device password** on the first one and
paste it on the second.

How it stays safe:

- The app and the runner talk through a separate `hub` branch of your private
  data repo. Nothing connects to your machines from outside.
- A device only runs actions listed in its own `actions.toml`. The app picks
  an action by name and can fill in parameters that match the pattern you set.
  It cannot send a computer a command.
- The one place the app runs commands it wasn't given in advance is Termux on
  your own phone (server setup, and steps the assistant proposes). Each time,
  Android itself shows the steps and waits for **Allow**; the dialog is drawn
  by the app outside the page, shows the exact commands on request, and shows
  them straight away when one deletes files, runs downloaded code or changes
  who can sign in.
- Every request is signed with the device password, which is stored only in
  your browser and on your devices, never in the repo. A request expires after ten
  minutes and runs once.
- SSH keys stay on the device that uses them.

## Android app

`android/` holds a small Android app that shows the same hub, bundled inside
the app so it opens offline, and adds what only a phone app can do:

- **This phone as a device.** Devices shows "This phone" with buttons that run
  commands in Termux. Edit the buttons under **Edit actions**. To reach a
  server, add an action such as `ssh myserver uptime`; it uses the SSH keys
  already in Termux. One-time setup, which the app walks through and ticks
  off: install Termux **from F-Droid or GitHub**, press **Allow**, and paste
  one line into Termux. The Google Play version of Termux cannot take
  commands from other apps (it has no such permission, so Android shows
  nothing to allow); the app detects it and says to replace it.
- **Sign in to Claude, ChatGPT or Gemini** from Connections. Each opens in a
  browser screen inside the app; you sign in yourself and the session stays on
  the phone. Open a chat and press **Pull tasks from this chat**. "Recent
  chats" lists your chats without opening the site, through the site's own
  private pages, so it can break when the site changes. Google usually
  refuses sign-in inside apps, so for Gemini use Share from the Gemini app.
- **Gemini with the phone's Google account**, after the one-time registration
  described under Settings → AI (the app shows the package name and
  fingerprint Google asks for).
- **Share to TaskHub** from any app, dictation with the phone's recognizer,
  and an optional 8:00 notification listing what is due.

Build it with the Android SDK and Java 17 or newer:

```
cd android
./gradlew assembleDebug
```

The app file is `android/app/build/outputs/apk/debug/app-debug.apk`. Copy it
to the phone and open it (Android asks you to allow installing from that
source), or with the phone plugged in: `adb install -r <that file>`.

It has been run in an Android 16 emulator with Termux, not yet on a real
phone. Signing in to the chat sites and to Google could not be tried there.

Not in this version: reading other apps' notifications, a home-screen widget,
syncing while the app is closed, and built-in SSH without Termux.

## Privacy notes

- The token, API keys and device password live only in each browser's local storage. Revoke a
  token on GitHub at any time (Settings → Developer settings → Tokens) if a
  device is lost.
- If the app repo is public, only the code is public. Your tasks are in the
  private data repo.
