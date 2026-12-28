"""A data hold (helm's ~/.config/herdr-helm/held-sessions): restart.sh, the tasks code's handover, its
search for a lost log and its revive never copy, name, open or resume a held session's log."""
import home_guard  # noqa: F401  (first: every test on a throwaway home, never the real one)
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCRIPT = os.path.join(ROOT, "mods", "coordinator", "restart.sh")
sys.path.insert(0, os.path.join(ROOT, "mods", "tasks", "bin"))

HELD = "heldab12"
FREE = "free3456"

# A fake hc: `get` answers a Claude agent's record (status.app, its pid, when it started), `read` (the screen copy)
# is logged, `run` keeps its arguments (the coordinator's handoff is its last one).
FAKE_HC = r"""#!/usr/bin/env bash
printf '%s\n' "$*" >>"$FAKE_DIR/calls"
case $1 in
  get) printf '{"address":"t2","cwd":"/work","created_ms":%s,"status":{"app":"%s"},"foreground":{"pid":4242},"labels":{"herdr.chat":"p7","herdr.role":"coordinator"}}\n' "$FAKE_CREATED" "$FAKE_APP" ;;
  read) echo "screen text" ;;
  run) last=${!#}; f="$HOME/.config/herdr-core/templates/$last.md"
       if [ -f "$f" ]; then cat "$f" >"$FAKE_DIR/handoff"; else printf '%s\n' "$last" >"$FAKE_DIR/handoff"; fi
       echo '{"address":"t9"}' ;;
  ls) echo '{"terminals":[]}' ;;
esac
"""


def write(p, text, mode=None):
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w") as f:
        f.write(text)
    if mode is not None:
        os.chmod(p, mode)


class Restart(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        write(os.path.join(self.d, "bin", "hc"), FAKE_HC, 0o755)
        os.makedirs(os.path.join(self.d, ".config", "herdr-core", "templates"))
        self.list = os.path.join(self.d, ".config", "herdr-helm", "held-sessions")
        write(self.list, f"# held\n{HELD}  \r\n")  # a space and a Windows line end after the id
        self.proj = os.path.join(self.d, ".claude", "projects", "-work")
        line = json.dumps({"cwd": "/work", "type": "user"}) + "\n"
        write(os.path.join(self.proj, f"{FREE}-0000.jsonl"), line)
        write(os.path.join(self.proj, f"{HELD}-0000.jsonl"), line)
        later = time.time() + 5  # the held log is the newest: the search would pick it
        os.utime(os.path.join(self.proj, f"{HELD}-0000.jsonl"), (later, later))

    def restart(self, sid=None, app="claude-code"):
        if sid:
            write(os.path.join(self.d, ".claude", "sessions", "4242.json"), json.dumps({"sessionId": sid}))
        e = {"PATH": f"{self.d}/bin:/usr/bin:/bin", "HOME": self.d, "HERDR_APP_HOME": self.d, "FAKE_DIR": self.d,
             "FAKE_APP": app, "FAKE_CREATED": str(int((time.time() - 60) * 1000))}
        r = subprocess.run(["bash", SCRIPT, "t2", json.dumps(["claude"])], env=e, capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(os.path.join(self.d, "handoff")) as f:
            handoff = f.read()
        with open(os.path.join(self.d, "calls")) as f:
            calls = f.read()
        copies = os.listdir(os.path.join(self.d, "data", "coordinator", "handoff")) \
            if os.path.isdir(os.path.join(self.d, "data", "coordinator", "handoff")) else []
        return handoff, calls, copies

    def test_held_session_gets_no_screen_copy_and_no_log(self):
        os.chmod(os.path.join(self.proj, f"{HELD}-0000.jsonl"), 0)
        handoff, calls, copies = self.restart(sid=f"{HELD}-0000")
        self.assertNotIn("read t2", calls)
        self.assertEqual(copies, [])
        self.assertNotIn(HELD, handoff)
        self.assertIn("under a data hold", handoff)

    def test_free_session_is_handed_over_as_before(self):
        handoff, calls, copies = self.restart(sid=f"{FREE}-0000")
        self.assertIn("read t2", calls)
        self.assertEqual(len(copies), 1)
        self.assertIn(f"{FREE}-0000.jsonl", handoff)
        self.assertNotIn("data hold", handoff)

    def test_claude_without_a_session_id_counts_as_held_while_a_hold_exists(self):
        handoff, calls, copies = self.restart(sid=None)
        self.assertNotIn("read t2", calls)
        self.assertNotIn(".jsonl", handoff)

    def test_an_ended_agent_gets_no_screen_copy_and_no_search_while_a_hold_exists(self):
        # No program and no session id: its last screen may be the held session's.
        handoff, calls, copies = self.restart(sid=None, app="")
        self.assertNotIn("read t2", calls)
        self.assertEqual(copies, [])
        self.assertNotIn(".jsonl", handoff)

    def test_without_a_hold_an_ended_agent_is_handed_over_as_before(self):
        write(self.list, "# none\n")
        handoff, calls, copies = self.restart(sid=None, app="")
        self.assertIn("read t2", calls)
        self.assertEqual(len(copies), 1)
        self.assertIn(".jsonl", handoff)

    def test_the_search_skips_held_logs_by_name(self):
        # The search runs only without a hold now; its name filter is checked on its own.
        src = open(SCRIPT).read()
        body = src[src.index("is_held() {"):]
        body = body[:body.index("\n}\n") + 3]
        r = subprocess.run(["bash", "-c", f'held_all=""; held_ids="{HELD}"\n{body}\n'
                            f'for f in /p/{HELD}-0000.jsonl /p/{HELD}-0000/subagents/workflows/wf_1/agent-a.jsonl /p/{FREE}-0000.jsonl; '
                            'do is_held "$f" && echo held || echo free; done'], capture_output=True, text=True, timeout=10)
        self.assertEqual(r.stdout.split(), ["held", "held", "free"], r.stderr)

    def test_another_agent_without_a_session_id_counts_as_held_while_a_hold_exists(self):
        handoff, calls, copies = self.restart(sid=None, app="codex")
        self.assertNotIn("read t2", calls)
        self.assertEqual(copies, [])

    def test_a_list_that_is_a_directory_holds_every_session(self):
        os.remove(self.list)
        os.makedirs(self.list)
        handoff, calls, copies = self.restart(sid=f"{FREE}-0000")
        self.assertNotIn("read t2", calls)
        self.assertNotIn(".jsonl", handoff)

    def test_a_missing_list_holds_every_session(self):
        os.remove(self.list)
        handoff, calls, copies = self.restart(sid=f"{FREE}-0000")
        self.assertNotIn("read t2", calls)
        self.assertNotIn(".jsonl", handoff)


class TasksCode(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp()
        self.old_home = os.environ.get("HOME")
        os.environ["HOME"] = self.d
        self.list = os.path.join(self.d, ".config", "herdr-helm", "held-sessions")
        write(self.list, f"{HELD} \r\ndead0012\n")
        from herdr_task import held
        self.held = held

    def tearDown(self):
        os.environ["HOME"] = self.old_home

    def test_held_names(self):
        h = self.held.held
        self.assertTrue(h(f"{HELD}-0000"))
        self.assertTrue(h(f"/p/{HELD}-0000.jsonl"))
        self.assertTrue(h(f"/p/{HELD}-0000/subagents/agent-a1.jsonl"))
        self.assertTrue(h(f"/p/{HELD}-0000/subagents/workflows/wf_1/agent-a1.jsonl"))
        self.assertFalse(h(f"/p/{FREE}-0000.jsonl"))
        u = "dead0012-1111-2222-3333-444455556666"
        self.assertTrue(h(f"/c/2026/12/28/rollout-2026-12-28T08-00-00-{u}.jsonl"), "a Codex log, by the id at its end")
        self.assertFalse(h("/c/2026/12/28/rollout-2026-12-28T08-00-00-0000aaaa-1111-2222-3333-444455556666.jsonl"))
        os.remove(self.list)
        os.makedirs(self.list)
        self.assertTrue(h(f"/p/{FREE}-0000.jsonl"), "a list that is a directory holds every session")
        os.rmdir(self.list)
        self.assertTrue(h(f"/p/{FREE}-0000.jsonl"), "a missing list holds every session")
        os.rmdir(os.path.dirname(self.list))
        self.assertFalse(h(f"/p/{FREE}-0000.jsonl"), "without helm nothing is held")

    def test_start_never_opens_a_held_log(self):
        from herdr_task import sessions
        p = os.path.join(self.d, f"{HELD}-0000.jsonl")
        write(p, json.dumps({"type": "user", "timestamp": "2026-12-28T08:00:00Z", "message": {"content": "SHEP-1"}}) + "\n", 0)
        real = open
        opened = []

        def spy(f, *a, **k):
            opened.append(str(f))
            return real(f, *a, **k)
        import builtins
        builtins.open = spy
        try:
            self.assertEqual(sessions._start(p), (None, ""))
        finally:
            builtins.open = real
        self.assertNotIn(p, opened)

    def test_no_log_is_named_for_a_held_session(self):
        from herdr_task import sessions
        write(os.path.join(self.d, ".claude", "projects", "-w", f"{HELD}-0000.jsonl"), "{}\n")
        self.assertIsNone(sessions.log_by_session("claude", f"{HELD}-0000"))

    def test_the_handover_does_not_name_a_held_log(self):
        from herdr_task import launch
        lines = []
        prev = {"agent": "claude", "log": f"/p/{HELD}-0000.jsonl", "session": f"{HELD}-0000"}
        # Only the line about the previous agent matters here; the rest of handoff() needs a store.
        if prev and (launch.held(prev.get("log")) or launch.held(prev.get("session"))):
            lines.append("held")
        self.assertEqual(lines, ["held"])
        src = open(launch.__file__).read()
        i = src.index("def handoff(")
        self.assertLess(src.index("held(prev.get(\"log\"))", i), src.index("prev['log']", i),
                        "the hold is checked before the log is named")


if __name__ == "__main__":
    unittest.main()
