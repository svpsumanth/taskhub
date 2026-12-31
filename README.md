# TaskHub

A to-do app that uses **your own GitHub as the backend**. It runs in the
browser on a laptop, installs on Android from the home screen, and pulls in
tasks from email, meetings, shared chats and quick notes.

- **App** (this repo): static files served by GitHub Pages. No server and no build step.
- **Data**: a separate **private** repo (`taskhub-data`) holding `tasks.json`.
  Each device reads and writes it through the GitHub API. When two devices
  edit at once, edits are merged per task and the most recent change wins.
- **Email and meetings**: a daily Claude scheduled task reads Gmail and Claude
  Meetings and adds *suggested* tasks (see `INGEST.md` in the data repo).
  You approve them in the **Review** tab.
- **Chats and conversations**: on Android, open any message (WhatsApp, SMS,
  Gmail, Slack…), tap **Share → TaskHub**, then add it as a task or let
  ✨ Extract pull tasks out of it.
- **Manual**: type in plain English: `email prof about extension fri !1 #school`
  (`today`, `tomorrow`, weekdays, `next week`, `in 3 days`, `1/15`,
  `2027-01-15`, `!1`–`!4` or `p1`–`p4` for priority, `#tags`).

## Setup

1. **Data repo**: create a private repo `taskhub-data` and add the files from
   the data template (`tasks.json`, `INGEST.md`, `scripts/`).
2. **Token**: GitHub → Settings → Developer settings → Fine-grained tokens →
   *Generate new token*. Repository access: **only `taskhub-data`**.
   Permissions: **Contents: Read and write**. Copy the token.
3. **App**: push this repo to GitHub, then Settings → Pages → Deploy from
   branch `main` / root. Open `https://<you>.github.io/taskhub/`.
4. In the app, open **Settings** (gear icon): owner, repo `taskhub-data`, token.
   Do this once on each device.
5. **Android**: open the URL in Chrome, then ⋮ → **Add to Home screen / Install app**.
   After installing, TaskHub shows up in the Share menu.
6. Optional: for ✨ Extract, add an Anthropic API key in Settings (from
   console.anthropic.com). The key is stored only in that browser and calls
   the API directly from the browser.

## Privacy notes

- The token and API key live only in each browser's local storage. A token
  scoped to only the data repo limits the damage if a device is lost; you
  can revoke it on GitHub at any time.
- If the app repo is public, only the code is public. Your tasks are in the
  private data repo.
