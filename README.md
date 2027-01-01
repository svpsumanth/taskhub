# TaskHub

A to-do app that uses **your own GitHub as the backend**. It runs in the
browser on a laptop, installs on Android from the home screen, and pulls in
tasks from email, meetings, shared chats and quick notes.

- **App** (this repo): static files served by GitHub Pages. No server and no build step.
- **Data**: each user's own **private** repo (`taskhub-data`), which the app
  creates on first sign-in. It holds `tasks.json`, and each device reads and
  writes it through the GitHub API. When two devices edit at once, edits are
  merged per task and the most recent change wins.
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
1. Open the app. On first run it asks you to connect GitHub.
2. Tap **Create a GitHub token**. GitHub opens with the right permission
   (`repo`) already selected. Pick an expiration and click **Generate token**.
3. Paste the token and tap **Connect**. The app creates a private
   `taskhub-data` repo in your account, or reuses it if it already exists,
   and you're done. On your other devices, paste the same token (or a new one).
4. **Android**: in Chrome, tap ⋮ → **Add to Home screen / Install app**. TaskHub
   then appears in the Share menu.
5. Optional: add an Anthropic API key to enable ✨ Extract.

A `repo`-scope token can access all of your repos. If you'd rather not allow
that, create a private repo yourself and use a fine-grained token limited to
*Contents: Read and write* on that one repo (Settings → Advanced).

## Privacy notes

- The token and API key live only in each browser's local storage. Revoke a
  token on GitHub at any time (Settings → Developer settings → Tokens) if a
  device is lost.
- If the app repo is public, only the code is public. Your tasks are in the
  private data repo.
