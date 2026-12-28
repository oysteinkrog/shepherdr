"""A data hold: a session on helm's list (~/.config/herdr-helm/held-sessions, an id or a prefix per
line) is never read, copied, named or resumed by the tasks code. Spaces, a Windows line end and
"# ..." comments on a line are ignored. On a machine with helm, a list that is missing or can't be
read holds every session; without helm there is no list and nothing is held."""

import os
import re

ROLLOUT = re.compile(r"^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$")


def _dir():
    return os.path.join(os.path.expanduser("~"), ".config", "herdr-helm")


def held_ids():
    """The held ids and prefixes; None when every session counts as held."""
    if not os.path.isdir(_dir()):
        return []
    try:
        with open(os.path.join(_dir(), "held-sessions"), encoding="utf-8", errors="replace") as f:
            return [p for p in (line.split("#", 1)[0].strip() for line in f) if p]
    except OSError:
        return None


def session_of(name):
    """The session a name stands for: a session id, a log's file name, or a log's path. A helper's
    log (<session>/subagents/agent-*.jsonl, also .../subagents/workflows/wf_*/agent-*.jsonl) is its
    session's."""
    s = str(name or "")
    if "/subagents/" in s:
        s = s.split("/subagents/", 1)[0]
    return os.path.basename(s.rstrip("/"))


def held(name):
    """True when the session NAME stands for is held (check before opening, copying or naming it)."""
    if not name:
        return False
    ids = held_ids()
    if ids is None:
        return True
    b = session_of(name)
    m = ROLLOUT.match(b)  # Codex's rollout-<time>-<id>.jsonl: also the id at its end
    return any(b.startswith(p) or (m and m[1].startswith(p)) for p in ids)
