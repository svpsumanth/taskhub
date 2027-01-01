#!/usr/bin/env python3
"""Add suggested tasks to tasks.json, skipping any already seen.

Usage:
    python3 scripts/add_suggestions.py suggestions.json

suggestions.json is a JSON list like:
    [{"title": "Reply to Dana about the lab report",
      "notes": "She asked for the draft by Friday",
      "due": "2027-01-08",            # YYYY-MM-DD or null
      "priority": 2,                  # 1 urgent .. 4 low
      "tags": ["school"],
      "source": {"type": "email",     # email | meeting
                 "ref": "gmail:18c2f...",   # stable id, used for de-duplication
                 "label": "Dana: lab report",
                 "url": "https://mail.google.com/mail/u/0/#all/18c2f..."}}]

New items get status "suggested", so they wait in the app's Review tab.
A task whose source.ref already exists (in any status, including dismissed
or deleted) is skipped, so re-running the scan never re-adds old items.
"""
import json
import re
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TASKS = ROOT / "tasks.json"
STATE = ROOT / "ingest-state.json"


def now_iso() -> str:
    now = datetime.now(timezone.utc)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


def clean(item: dict, now: str) -> dict:
    due = item.get("due")
    if not (isinstance(due, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", due)):
        due = None
    prio = item.get("priority", 3)
    prio = prio if prio in (1, 2, 3, 4) else 3
    src = item.get("source") or {}
    return {
        "id": str(uuid.uuid4()),
        "title": str(item.get("title", "")).strip()[:200] or "(untitled)",
        "notes": str(item.get("notes", "") or "")[:2000],
        "status": "suggested",
        "due": due,
        "priority": prio,
        "tags": [str(t).lower() for t in (item.get("tags") or [])][:5],
        "source": {k: str(v) for k, v in src.items() if k in ("type", "ref", "label", "url") and v},
        "created": now,
        "updated": now,
        "completed": None,
    }


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    incoming = json.loads(Path(sys.argv[1]).read_text())
    data = json.loads(TASKS.read_text()) if TASKS.exists() else {"version": 1, "tasks": []}
    if not isinstance(data, dict) or not isinstance(data.get("tasks", []), list):
        sys.exit("tasks.json is not a TaskHub file; refusing to change it.")
    if not isinstance(incoming, list):
        sys.exit("The suggestions file must contain a JSON list.")
    tasks = data.get("tasks", [])
    seen_refs = {(t.get("source") or {}).get("ref") for t in tasks} - {None, ""}

    now = now_iso()
    added = []
    for item in incoming:
        ref = (item.get("source") or {}).get("ref")
        if ref and ref in seen_refs:
            continue
        task = clean(item, now)
        tasks.append(task)
        added.append(task["title"])
        if ref:
            seen_refs.add(ref)

    tasks.sort(key=lambda t: (t.get("created", ""), t.get("id", "")))
    # Keep any other top-level keys the app may have stored in the file.
    out = {"version": data.get("version", 1), **{k: v for k, v in data.items() if k not in ("version", "tasks")}, "tasks": tasks}
    TASKS.write_text(json.dumps(out, indent=2, ensure_ascii=False) + "\n")
    STATE.write_text(json.dumps({"last_run": now}, indent=2) + "\n")
    print(f"Added {len(added)} suggestion(s), skipped {len(incoming) - len(added)} duplicate(s).")
    for title in added:
        print("  +", title)


if __name__ == "__main__":
    main()
