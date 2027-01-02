#!/bin/sh
# Sets up the TaskHub helper on this machine. It works out what kind of machine
# this is, installs only what is missing, signs in to GitHub if needed, then
# sets up and starts the helper. Safe to run again.
#
#   sh taskhub_install.sh --repo owner/name --code CODE [--device NAME] [--dry-run]
#
# --dry-run prints what it would do and changes nothing.

set -u

REPO=""; CODE=""; DEVICE=""; DRY=0
SITE="https://svpsumanth.github.io/taskhub/"
while [ $# -gt 0 ]; do
  case "$1" in
    --repo) REPO="${2:-}"; shift 2 ;;
    --code) CODE="${2:-}"; shift 2 ;;
    --device) DEVICE="${2:-}"; shift 2 ;;
    --site) SITE="${2:-}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

say() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nStopped: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }
run() { if [ "$DRY" = 1 ]; then printf '   would run: %s\n' "$*"; else "$@"; fi; }

[ -n "$REPO" ] || fail "no --repo given. Copy the whole command again from the app."
[ -n "$CODE" ] || fail "no --code given. Copy the whole command again from the app."

# ---- what kind of machine is this? ----
KIND=""; PM=""
if [ -n "${PREFIX:-}" ] && echo "$PREFIX" | grep -q com.termux; then KIND="Termux on Android"; PM=pkg
elif [ "$(uname -s)" = "Darwin" ]; then KIND="Mac"; PM=brew
elif have apt-get; then KIND="Debian or Ubuntu"; PM=apt
elif have dnf; then KIND="Fedora or Red Hat"; PM=dnf
elif have pacman; then KIND="Arch"; PM=pacman
elif have zypper; then KIND="openSUSE"; PM=zypper
elif have apk; then KIND="Alpine"; PM=apk
else KIND="$(uname -s)"; fi
say "This looks like: $KIND"

# Installing system packages needs the administrator on most machines, but not
# in Termux, not with Homebrew, and not when already root.
AS_ROOT=""
if [ "$PM" != pkg ] && [ "$PM" != brew ] && [ "$(id -u)" != 0 ]; then
  if have sudo; then AS_ROOT="sudo"
  elif have doas; then AS_ROOT="doas"
  else AS_ROOT="none"; fi
fi

# name on this system for each tool: python, git, gh
pkgname() {
  case "$PM:$1" in
    pkg:python3) echo python ;; pacman:python3) echo python ;; brew:python3) echo python ;;
    pacman:gh) echo github-cli ;; apk:gh) echo github-cli ;;
    *) echo "$1" ;;
  esac
}

MISSING=""
for tool in python3 git gh; do have "$tool" || MISSING="$MISSING $(pkgname "$tool")"; done
MISSING="${MISSING# }"

if [ -n "$MISSING" ]; then
  say "Installing what is missing: $MISSING"
  [ -n "$PM" ] || fail "I don't know how to install packages here. Install python3, git and gh yourself, then run this again."
  [ "$AS_ROOT" != none ] || fail "these need the administrator to install: $MISSING. There is no sudo here and you are not root. Ask whoever runs this machine to install them, then run this again."
  case "$PM" in
    pkg) run pkg install -y $MISSING ;;
    brew) have brew || fail "Homebrew is not installed. Get it from https://brew.sh, then run this again."; run brew install $MISSING ;;
    apt) run $AS_ROOT apt-get update -y; run $AS_ROOT apt-get install -y $MISSING ;;
    dnf) run $AS_ROOT dnf install -y $MISSING ;;
    pacman) run $AS_ROOT pacman -S --needed --noconfirm $MISSING ;;
    zypper) run $AS_ROOT zypper --non-interactive install $MISSING ;;
    apk) run $AS_ROOT apk add $MISSING ;;
  esac
  if [ "$DRY" = 0 ]; then
    for tool in python3 git gh; do
      have "$tool" || fail "$tool is still missing after installing. On older systems the GitHub tool is not in the standard packages: see https://github.com/cli/cli#installation, then run this again."
    done
  fi
else
  say "Python, git and the GitHub tool are already here."
fi

if [ "$DRY" = 0 ] && have python3; then
  python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' \
    || fail "Python here is older than 3.11, which the helper needs. Update Python, then run this again."
fi

# ---- GitHub sign-in ----
if have gh && gh auth status >/dev/null 2>&1; then
  say "Already signed in to GitHub."
else
  say "Signing in to GitHub. It shows a short code: open the address it gives on any device, type the code, and approve."
  run gh auth login --hostname github.com --git-protocol https --web || fail "GitHub sign-in did not finish. Run this again to retry."
fi
run gh auth setup-git

# ---- the helper itself ----
if [ -z "$DEVICE" ]; then
  if [ "$PM" = pkg ]; then DEVICE=phone; else DEVICE="$(hostname 2>/dev/null || uname -n)"; fi
  DEVICE="$(printf '%s' "$DEVICE" | tr '[:upper:]' '[:lower:]' | sed 's/[^a-z0-9-]/-/g; s/^-*//; s/-*$//' | cut -c1-30)"
  [ -n "$DEVICE" ] || DEVICE=device
fi
say "Setting up the helper as \"$DEVICE\"."
RUNNER="$HOME/taskhub_runner.py"
if have curl; then run curl -fsSL "${SITE}runner/taskhub_runner.py" -o "$RUNNER"
elif have wget; then run wget -q "${SITE}runner/taskhub_runner.py" -O "$RUNNER"
else run python3 -c "import urllib.request,sys; urllib.request.urlretrieve(sys.argv[1], sys.argv[2])" "${SITE}runner/taskhub_runner.py" "$RUNNER"; fi || fail "couldn't download the helper. Check this machine's internet connection."

run python3 "$RUNNER" setup --repo "$REPO" --device "$DEVICE" --code "$CODE" || fail "setup did not finish. The message above says why."

say "Starting it, now and after every restart."
if run python3 "$RUNNER" install-service; then :; else
  echo "Couldn't start it automatically. Start it by hand with: python3 $RUNNER run"
fi

# On a server nobody stays logged in, so ask the system to keep this user's
# services running anyway. Not every system allows it; that is not fatal.
if [ "$PM" != pkg ] && [ "$PM" != brew ] && have loginctl; then
  run loginctl enable-linger "$(id -un)" 2>/dev/null || echo "Note: couldn't keep it running while you are logged out. It will run whenever you are logged in."
fi

if [ "$DRY" = 1 ]; then say "Dry run finished. Nothing was changed."
else say "Done. \"$DEVICE\" will show up in the app within a minute."; fi
