"""mods/chat/ask-hook.sh, the PermissionRequest hook of Claude Code and Codex (SHEP-91): every ask waits for the chat's
card, whether or not a chat shows the agent right now (a person on the web or a phone still gets it), and the terminal
stays a way to answer. Runs the real script on a throwaway app home with a fake hc; never the real data/chat-asks."""
import home_guard  # noqa: F401  (first: every test on a throwaway home, never the real one)
import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
HOOK = os.path.join(ROOT, "mods", "chat", "ask-hook.sh")
REQ = {"tool_name": "Bash", "tool_input": {"command": "touch made.txt"}, "cwd": "/tmp/x", "transcript_path": ""}
ALLOW = json.dumps({"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": {"behavior": "allow"}}})

# hc get <t> --json: the terminal as the test's state file says (status, argv)
FAKE_HC = """#!/bin/sh
[ "$1" = get ] || exit 1
cat "$FAKE_HC_STATE"
"""


@unittest.skipUnless(shutil.which("jq"), "the hook watches the terminal with jq")
class AskHook(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ask-hook-")
        self.app = os.path.join(self.tmp, "app")
        self.bin = os.path.join(self.tmp, "bin")
        os.makedirs(self.bin)
        with open(os.path.join(self.bin, "hc"), "w") as f:
            f.write(FAKE_HC)
        os.chmod(os.path.join(self.bin, "hc"), 0o755)
        self.state = os.path.join(self.tmp, "state.json")
        self.term({"state": "live", "status": "working", "argv": ["claude"]})
        self.asks = os.path.join(self.app, "data", "chat-asks")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def term(self, t):
        with open(self.state + ".tmp", "w") as f:
            json.dump(t, f)
        os.replace(self.state + ".tmp", self.state)

    def start(self, req=REQ, **env):
        e = {"PATH": f"{self.bin}:{os.environ['PATH']}", "HOME": self.tmp, "HERDR_APP_HOME": self.app,
             "HC_TERMINAL_ID": "t9", "FAKE_HC_STATE": self.state, **env}
        p = subprocess.Popen(["sh", HOOK], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=e)
        p.stdin.write(json.dumps(req).encode())
        p.stdin.close()
        return p

    @staticmethod
    def out(p, timeout=10):
        p.wait(timeout=timeout)
        with p.stdout:
            return p.stdout.read()

    def waiting(self, timeout=5):
        end = time.time() + timeout
        while time.time() < end:
            d = os.path.join(self.asks, "req")
            got = [n for n in os.listdir(d) if n.endswith(".json")] if os.path.isdir(d) else []
            if got:
                return got[0][:-5]
            time.sleep(0.05)
        return None

    def test_asks_the_chat_with_no_chat_showing_the_agent(self):
        # no data/chat-asks/open/<terminal>: before SHEP-91 it left this to the terminal at once
        p = self.start()
        ask = self.waiting()
        self.assertIsNotNone(ask, "the request waits for a card")
        self.assertTrue(ask.startswith("t9."))
        with open(os.path.join(self.asks, "ans", ask + ".json"), "w") as f:
            f.write(ALLOW)
        out = self.out(p)
        self.assertEqual(json.loads(out), json.loads(ALLOW))
        self.assertFalse(os.path.exists(os.path.join(self.asks, "req", ask + ".json")), "the card closes")

    def test_answered_in_the_terminal_closes_the_card(self):
        p = self.start()
        ask = self.waiting()
        self.term({"state": "live", "status": "blocked", "argv": ["claude"]})
        time.sleep(0.8)
        self.term({"state": "live", "status": "working", "argv": ["claude"]})
        out = self.out(p)
        self.assertEqual(out, b"", "no decision from the hook: the terminal's answer stands")
        with open(os.path.join(self.asks, "end", ask)) as f:
            self.assertEqual(f.read().strip(), "Answered in the terminal")

    def end_note(self, ask, timeout=10):
        path = os.path.join(self.asks, "end", ask)
        end = time.time() + timeout
        while time.time() < end and not os.path.exists(path):
            time.sleep(0.05)
        with open(path) as f:
            return f.read().strip()

    HELPER = {**REQ, "agent_id": "ahelp-1", "agent_type": "worker"}
    STILL_WAITS = "No answer here; the helper's prompt may still wait in the terminal"

    def test_a_helpers_prompt_stopped_at_claudes_timeout_still_waits(self):
        # Claude stops the hook at its timeout; the helper's prompt was not answered (no log to say so)
        p = self.start(req=self.HELPER)
        ask = self.waiting()
        p.terminate()
        self.out(p)
        self.assertEqual(self.end_note(ask), self.STILL_WAITS)

    def test_a_helpers_prompt_is_not_answered_by_the_main_agents_status(self):
        p = self.start(req=self.HELPER)
        ask = self.waiting()
        self.term({"state": "live", "status": "blocked", "argv": ["claude"]})
        time.sleep(0.8)
        self.term({"state": "live", "status": "working", "argv": ["claude"]})
        self.assertEqual(self.out(p), b"")
        self.assertEqual(self.end_note(ask), self.STILL_WAITS)

    def test_the_main_agents_prompt_stopped_by_claude_reads_declined(self):
        # unchanged for the main agent: Claude stops the hook when its prompt is refused in the terminal
        p = self.start()
        ask = self.waiting()
        p.terminate()
        self.out(p)
        self.assertEqual(self.end_note(ask), "Declined or interrupted in the terminal")

    def test_an_agent_id_inside_a_main_agents_tool_input_is_no_helper(self):
        req = {**REQ, "tool_input": {"command": 'echo \'{"agent_id": "ahelp-1"}\''}}
        p = self.start(req=req)
        ask = self.waiting()
        p.terminate()
        self.out(p)
        self.assertEqual(self.end_note(ask), "Declined or interrupted in the terminal")

    def test_without_jq_a_helpers_prompt_keeps_the_old_note(self):
        # no jq (and so no hc watch): only a fresh chat flag brings the card; helper() can't read the
        # request, so the note is the old one, never a guess from a text search
        tools = os.path.join(self.tmp, "tools")
        os.makedirs(tools)
        for name in ("sh", "cat", "mv", "rm", "mkdir", "find", "sleep", "date", "stat", "python3", "dirname"):
            path = shutil.which(name)
            if path:
                os.symlink(path, os.path.join(tools, name))
        self.assertIsNone(shutil.which("jq", path=tools))
        os.makedirs(os.path.join(self.asks, "open"))
        flag = os.path.join(self.asks, "open", "t9")
        open(flag, "w").close()
        req = {**self.HELPER, "tool_input": {"command": 'echo \'{"agent_id": "x"}\''}}
        e = {"PATH": tools, "HOME": self.tmp, "HERDR_APP_HOME": self.app, "HC_TERMINAL_ID": "t9"}
        p = subprocess.Popen([shutil.which("sh"), HOOK], stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=e)
        p.stdin.write(json.dumps(req).encode())
        p.stdin.close()
        ask = self.waiting()
        self.assertIsNotNone(ask)
        p.terminate()
        self.out(p)
        self.assertEqual(self.end_note(ask), "Declined or interrupted in the terminal")

    def test_answer_in_terminal_from_the_card(self):
        p = self.start()
        ask = self.waiting()
        open(os.path.join(self.asks, "ans", ask + ".json"), "w").close()
        out = self.out(p)
        self.assertEqual(out, b"")

    def test_a_task_workers_codex_hands_it_over_through_its_own_hook(self):
        # Codex runs ~/.codex/hooks.json's copy beside the worker's `herdr-task _allow` and waits for both: this copy
        # steps aside, and the one _allow runs (HERDR_ASK_CHAINED) asks the card
        # its real argv (#866: the hook is inside a -c value, never a word of its own, and both put up a card)
        sys_path = os.path.join(ROOT, "mods", "tasks", "bin")
        code = f"import sys; sys.path.insert(0, {sys_path!r}); from herdr_task.launch import own_argv; import json; print(json.dumps(own_argv(['codex', 'go'])))"
        argv = json.loads(subprocess.run(["python3", "-c", code], capture_output=True, text=True, check=True).stdout)
        self.assertNotIn("_allow", argv)
        self.term({"state": "live", "status": "working", "argv": ["sh", "-c", "x", *argv]})
        out = self.out(self.start())
        self.assertEqual(out, b"")
        self.assertIsNone(self.waiting(0.2))
        p = self.start(HERDR_ASK_CHAINED="1")
        self.assertIsNotNone(self.waiting())
        p.kill()
        p.wait()
        p.stdout.close()

    def test_a_task_workers_claude_hands_it_over_through_its_own_hook(self):
        # SHEP-139: a Claude worker gets `herdr-task _allow` in its --settings (own_argv), so a machine without this hook in
        # ~/.claude/settings.json still asks on the card; where both run, this copy steps aside for the chained one
        sys_path = os.path.join(ROOT, "mods", "tasks", "bin")
        code = f"import sys; sys.path.insert(0, {sys_path!r}); from herdr_task.launch import own_argv; import json; print(json.dumps(own_argv(['claude', 'go'])))"
        argv = json.loads(subprocess.run(["python3", "-c", code], capture_output=True, text=True, check=True).stdout)
        self.term({"state": "live", "status": "working", "argv": ["sh", "-c", "x", *argv]})
        self.assertEqual(self.out(self.start()), b"")
        self.assertIsNone(self.waiting(0.2))
        p = self.start(HERDR_ASK_CHAINED="1")
        self.assertIsNotNone(self.waiting())
        p.kill()
        p.wait()
        p.stdout.close()

    def test_a_brief_that_names_the_hook_is_no_worker_hook(self):
        # only the --settings that follows the flag counts, not any argument that mentions it
        self.term({"state": "live", "status": "working", "argv": ["claude", "fix ` _allow --command ` in launch.py"]})
        p = self.start()
        self.assertIsNotNone(self.waiting())
        p.kill()
        p.wait()
        p.stdout.close()

    def test_without_hc_only_while_a_chat_shows_it(self):
        # no hc or jq: it can't tell the terminal answered, so only a fresh flag brings the card
        env = {"PATH": "/usr/bin:/bin" if not os.path.exists("/usr/bin/hc") else "/bin"}
        shutil.rmtree(self.bin)
        out = self.out(self.start(**env))
        self.assertEqual(out, b"")
        self.assertIsNone(self.waiting(0.2))


class AskEnd(unittest.TestCase):
    """mods/chat/ask-end.py: how a prompt went, from the log of whoever asked. A helper's (subagent's)
    call is in its own log (<session>/subagents/agent-<id>.jsonl); the session's log has only the
    main agent's calls, and its last Bash must not stand in for the helper's."""

    END = os.path.join(ROOT, "mods", "chat", "ask-end.py")

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ask-end-")
        self.log = os.path.join(self.tmp, "s1.jsonl")
        self.write(self.log, [self.use("m1", "ls"), self.result("m1")])
        self.write(os.path.join(self.tmp, "s1", "subagents", "agent-ahelp-1.jsonl"), [self.use("h1", "make")])
        # A held-sessions list in its own home (ask-end.py reads no log without one).
        self.home = os.path.join(self.tmp, "home")
        self.held = os.path.join(self.home, ".config", "herdr-helm", "held-sessions")
        os.makedirs(os.path.dirname(self.held))
        with open(self.held, "w") as f:
            f.write("heldab12\n")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    @staticmethod
    def use(i, cmd):
        return {"message": {"content": [{"type": "tool_use", "id": i, "name": "Bash", "input": {"command": cmd}}]}}

    @staticmethod
    def result(i):
        return {"message": {"content": [{"type": "tool_result", "tool_use_id": i, "content": "ok"}]}}

    @staticmethod
    def write(path, rows):
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            f.write("".join(json.dumps(r) + "\n" for r in rows))

    def how(self, **extra):
        req = os.path.join(self.tmp, "req.json")
        with open(req, "w") as f:
            json.dump({"tool_name": "Bash", "tool_input": {"command": "make"}, "transcript_path": self.log, **extra}, f)
        env = {**os.environ, "HOME": self.home}
        return subprocess.run(["python3", self.END, req], capture_output=True, text=True, timeout=10, env=env).stdout.strip()

    def test_a_held_session_is_skipped_before_its_log_is_opened(self):
        # The held log can't be opened at all: a script that tried would fail another way.
        held = os.path.join(self.tmp, "heldab12-0000.jsonl")
        self.write(held, [self.use("m1", "make"), self.result("m1")])
        if os.getuid() != 0:
            os.chmod(held, 0)
        r = subprocess.run(["python3", self.END, self.req_for(held, session_id="heldab12-0000")],
                           capture_output=True, text=True, timeout=10, env={**os.environ, "HOME": self.home})
        self.assertEqual((r.returncode, r.stdout, r.stderr), (0, "", ""))

    def test_without_the_list_no_log_is_read(self):
        os.remove(self.held)
        self.assertEqual(self.how(), "")
        if os.getuid() != 0:
            with open(self.held, "w") as f:
                f.write("# none\n")
            os.chmod(self.held, 0)
            self.assertEqual(self.how(), "", "an unreadable list stops it too")

    def req_for(self, log, **extra):
        req = os.path.join(self.tmp, "req-held.json")
        with open(req, "w") as f:
            json.dump({"tool_name": "Bash", "tool_input": {"command": "make"}, "transcript_path": log, **extra}, f)
        return req

    def test_the_main_agents_call_is_read_from_the_session_log(self):
        self.assertEqual(self.how(), "answered")

    def test_a_helpers_open_call_is_read_from_its_own_log(self):
        # still waiting in the terminal: no result yet, so no "Answered in the terminal"
        self.assertEqual(self.how(agent_id="ahelp-1", agent_type="worker"), "")
        self.write(os.path.join(self.tmp, "s1", "subagents", "agent-ahelp-1.jsonl"), [self.use("h1", "make"), self.result("h1")])
        self.assertEqual(self.how(agent_id="ahelp-1", agent_type="worker"), "answered")

    def test_a_strange_helper_id_reads_nothing(self):
        self.assertEqual(self.how(agent_id="../../etc/passwd"), "")


if __name__ == "__main__":
    unittest.main()
