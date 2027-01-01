# Hub plan

**Status:** releases 1 and 2 are built (hub shell, Connections, Devices with
the runner, Activity, the assistant, AI-chat import). The Android app is not
built yet. See the build order at the end.

## What it becomes

One personal hub with three layers. Tasks stop being the product and become
one module.

```
 YOU ── phone / laptop ──►  HUB APP (the installable web app)
                             ├─ Assistant bar: type or speak what you want
                             ├─ Modules: Tasks · Inbox (Review) · Devices · Activity
                             └─ reads and writes ▼

                            HUB REPO (your private GitHub repo = the only backend)
                             ├─ tasks.json            your list
                             ├─ requests/<id>.json    "do this" notes, one file each
                             ├─ results/<id>.json     what happened
                             └─ devices/<name>.json   who is online, what each can do

           watches the repo ▲                         ▲ watches the repo
 DEVICE RUNNERS                                  CLAUDE APP (your subscription)
  small script on each machine:                   scheduled jobs with connectors:
  Termux on the phone, the laptop,                Gmail, Calendar, Meetings
  any server you add                              → ingest, reply drafts, day plan
  → runs allow-listed actions locally
    or over SSH with that device's keys
```

Everything talks through the repo. No device opens a port, no new server, and
each piece works on its own if the others are off.

## The assistant: where the "AI on top" runs

There are two possible brains, and they are good at different things.

| | A. Inside the hub app | B. Your Claude app |
|---|---|---|
| Needs | an API key (free Gemini, or paid Claude) | nothing extra, uses your subscription |
| Speed | answers in seconds, on phone or laptop | minutes; laptop must be on with Claude open |
| Can do | manage tasks, queue device actions, answer questions about your list | everything that needs Gmail, Calendar or Meetings |
| Cannot do | read your mail or calendar directly | respond instantly, run on the phone alone |

Recommended: use both. The assistant bar answers right away with brain A; when
a request needs your mail or calendar ("draft a reply to the recruiter"), it
files a request in the repo and brain B picks it up on its next pass.

A Google or Claude sign-in cannot give the app AI for free: neither company
lets a third-party page use your subscription. The free route is a Gemini key
from a personal Google account.

## Device control (Termux, laptop, servers over SSH)

A browser app can't start Termux or open SSH. A runner on the device can.

- **Runner:** one small script per device. It checks the repo every 15 to 30
  seconds, picks up requests addressed to it, runs them, and writes the result
  back. On the phone it runs inside Termux (kept alive with Termux:Boot and a
  wake lock); on the laptop, as a user service.
- **Actions live on the device, not in the repo.** Each device has a local
  file listing what it will do, for example:
  `queue-status = ssh myserver 'squeue -u me'`, `backup-notes`, `wake-desktop`.
  A request can only name one of those and fill in checked parameters. The
  repo never carries a shell command.
- **SSH:** the runner uses the keys already on that device. Keys and
  passphrases never leave it and never enter the repo.
- **In the app:** a Devices screen shows each device, whether it's online, and
  its actions as buttons. Output appears in Activity and can be attached to a
  task.

## Safety rules (this part is not optional)

1. **Allow-list only.** No action, no run. A free-form "run this command" mode
   exists only if you switch it on for a device, and then every command needs
   a tap on that device.
2. **AI proposes, you approve.** Anything the assistant queues for a device
   waits as "needs approval" until you tap it in the app, except actions you
   marked as safe to run unattended (status checks). This is what stops a
   malicious email from talking the assistant into running something.
3. **Requests expire and run once.** Ten-minute lifetime, one target device,
   the runner remembers what it already handled.
4. **A leaked GitHub token must not be enough.** Each request is signed with a
   secret that lives only in your hub app and on the device; the runner drops
   anything unsigned.
5. **Results are private but permanent.** Output is stored in your private
   repo's history, so actions should not print secrets. Output is capped in
   size.

## Connections: one screen for every account and source

A **Connections** screen lists everything the hub can draw from. Each row
shows the source, how it's connected, when it was last checked, and a button
to add or fix it. Sources differ in *how* they can be reached, and the screen
says so plainly, because that decides what is automatic and what isn't.

| Route | What it means | Sources |
|---|---|---|
| **Direct** | The app holds a token and talks to the service itself | GitHub (done), Gemini key, Claude key. Personal Gmail and Google Calendar are possible through Google sign-in, but need a Google developer project set up first, and a school account will probably refuse it |
| **Through your Claude app** | Claude's own connectors do the reading on a schedule | Gmail, Calendar, Meetings today; anything else Claude offers a connector for (Slack, Drive, Notion and so on) is switched on in Claude, then shows up here |
| **Through a device runner** | The script on your phone or laptop reads what's stored on that device | Claude Code sessions on the laptop, shell history, servers over SSH; on the phone, SMS and notifications through Termux |
| **Share or import** | You send it in: Android Share, paste, or drop in an export file | Chats in the Claude, ChatGPT and Gemini apps |

### AI conversations (Claude, ChatGPT, Gemini)

**Preferred (needs the native Android app below): connect each one by signing
in.** Connections lists ChatGPT, Claude and Gemini; tapping one opens that
service's own sign-in page inside the hub. Once signed in, the hub reads your
conversation list and messages the same way the service's website does, so you
can browse, search and extract from any chat. See "Native Android app" for the
risks; this has to be proven with a prototype before the plan depends on it.

None of the three offers an official way for another app to read your chat
history, so the routes below are the fallbacks, and the only ones available to
the web app:

1. **Share in the moment.** In any of the three phone apps, Share → Hub on a
   message or chat, and Extract pulls the tasks out. Works today.
2. **Import an export.** Each service can export your history as a file
   (Claude and ChatGPT from their settings, Gemini through Google Takeout).
   Drop the file into the hub; it reads only the conversations since the last
   import and extracts tasks. Fully private, but you trigger the export.
3. **Local sessions, automatic.** Claude Code keeps its sessions as files on
   the laptop. The laptop runner can scan new ones on a schedule with no
   action from you. The same applies to any other AI tool that stores chats
   locally.
4. **Have the AI send tasks itself.** Where an AI app supports custom
   connectors, give it one that can file a note in the hub repo. Then "send
   the to-dos from this chat to my hub" works from inside that conversation.
   Available in Claude; needs checking for ChatGPT and Gemini.
5. **Browser extension (not recommended first).** An extension could read the
   chat pages while you're signed in, which would be automatic for all three.
   It only works in desktop Chrome, breaks whenever those sites change, and
   may be against their terms of use, so it's a last resort.

### Several email accounts

Each mailbox is its own row. Until the direct Google route exists, extra
accounts reach the hub by forwarding into the Gmail that Claude is connected
to; the ingest labels each suggestion with the address it was sent to.

## Native Android app

A web page is walled off from other sites and other apps. A real Android app
is not, and that is what makes the "connect each account" list possible. The
laptop keeps the web app; both share the same private repo.

What a native app adds:

- **Sign-in connectors.** The app opens ChatGPT, Claude or Gemini in its own
  embedded browser, you log in once, and it keeps that session on the phone to
  read your conversations. Sessions never leave the device.
- **Termux directly.** An Android app can hand a command to Termux itself, so
  the phone needs no separate polling script, and actions run instantly.
- **SSH built in.** The app can hold keys in Android's secure storage and
  connect to servers without Termux at all.
- **Notifications in and out.** Real reminders, plus (with your permission)
  reading other apps' notifications, so WhatsApp, SMS and Slack messages can
  land in Inbox as suggestions.
- **Background work, widget, voice, share.** Sync and checks while the app is
  closed, a home-screen widget, a quick voice capture, and Share → Hub.

Risks of sign-in connectors, stated plainly:

- **Unofficial.** It uses the same private web addresses the sites use for
  themselves. They can change without notice and the connector breaks until
  it's updated. It may also be against each service's terms of use; the
  realistic downside is a connector that stops working or a forced re-login,
  but an account restriction can't be ruled out.
- **Google is the hard one.** Google refuses sign-in inside another app's
  embedded browser. That blocks Gemini outright, and blocks ChatGPT or Claude
  accounts that log in "with Google". Those need a workaround or fall back to
  Takeout/import.
- **Bot checks.** ChatGPT and Claude sit behind checks that may reject an
  embedded browser. Unknown until tried.
- **A stored session is the keys to the account.** It must stay in Android's
  encrypted storage and never be written to the repo.
- **Chat content is sensitive.** By default only extracted tasks and a link
  back to the chat are synced to GitHub; full conversations stay on the phone.

Because of the unknowns, step one is a **one-connector prototype**: a bare
Android app that signs in to one service and lists conversations. If that
works, the hub is built native-first on Android.

Tooling: this laptop has Java but no Android SDK, so building needs the SDK
command-line tools installed (about 1 to 2 GB), and the phone needs "install
unknown apps" allowed, since this won't come from the Play Store.

## Build order

1. **Done: hub shell and device runner.** Home, Devices, Activity and
   Connections screens; `runner/taskhub_runner.py` for laptops, servers and
   Termux, with signed requests and a per-device allow-list.
2. **Done: in-app assistant** (brain A) that manages tasks and proposes
   device actions for approval, and import of exported AI chats into Extract.
3. **Task power features:** recurring tasks, search and filters, snooze,
   GitHub issues and pull requests as tasks, voice capture.
4. **Claude-app jobs** (brain B): reply drafts, morning plan, more mailboxes.
5. **Android app.** Start by prototyping one sign-in connector (see above);
   its result decides how much of the rest moves into the native app.

## Decisions needed from you

- Which brain: both, in-app only, or Claude app only.
- Which machines first: this laptop, the phone's Termux, and which servers.
- The first five actions you'd actually press.
- Keep the name TaskHub, or rename now that tasks are one module.
