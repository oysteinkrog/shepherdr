// A chat whose session is under a data hold (helm's ~/.config/herdr-helm/held-sessions) is never
// read: the log script answers "held" before it opens the file, and the reader keeps that log held.
import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOG } from "./chat-log.js";
import { ChatReader } from "./chat-reader.js";

const LINE = JSON.stringify({ type: "user", isSidechain: false, message: { role: "user", content: "hello" } }) + "\n";

function home(list) {
  const h = mkdtempSync(join(tmpdir(), "chat-held-"));
  if (list !== undefined) {
    mkdirSync(join(h, ".config", "herdr-helm"), { recursive: true });
    if (list !== null) writeFileSync(join(h, ".config", "herdr-helm", "held-sessions"), list);
  }
  return h;
}

function log(h, f) {
  const p = Bun.spawnSync(["sh", "-c", LOG, "log", "tail", f, "0"], { env: { ...process.env, HOME: h }, stderr: "pipe" });
  return { out: p.stdout.toString(), err: p.stderr.toString() };
}

test("a held session's log, and its helpers' logs, are not opened", () => {
  const h = home("# held\nheldab12\n");
  try {
    const held = join(h, "heldab12-0000.jsonl");
    writeFileSync(held, LINE);
    chmodSync(held, 0); // a script that tried to open it would fail another way
    mkdirSync(join(h, "heldab12-0000", "subagents"), { recursive: true });
    const helper = join(h, "heldab12-0000", "subagents", "agent-a1.jsonl");
    writeFileSync(helper, LINE);
    chmodSync(helper, 0);
    expect(log(h, held)).toEqual({ out: "held\n", err: "" });
    expect(log(h, helper)).toEqual({ out: "held\n", err: "" });
    const free = join(h, "free-1111.jsonl");
    writeFileSync(free, LINE);
    expect(log(h, free).out.startsWith("T ")).toBe(true);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test("a workflow's helpers are their session's, and a space or a Windows line end in the list changes nothing", () => {
  const h = home("# held\nheldab12  \r\n");
  try {
    const dir = join(h, "heldab12-0000", "subagents", "workflows", "wf_1");
    mkdirSync(dir, { recursive: true });
    const helper = join(dir, "agent-a1.jsonl");
    writeFileSync(helper, LINE);
    chmodSync(helper, 0);
    expect(log(h, helper)).toEqual({ out: "held\n", err: "" });
    const held = join(h, "heldab12-0000.jsonl");
    writeFileSync(held, LINE);
    chmodSync(held, 0);
    expect(log(h, held)).toEqual({ out: "held\n", err: "" });
    const fdir = join(h, "free-1111", "subagents", "workflows", "wf_1");
    mkdirSync(fdir, { recursive: true });
    writeFileSync(join(fdir, "agent-a1.jsonl"), LINE);
    expect(log(h, join(fdir, "agent-a1.jsonl")).out.startsWith("T ")).toBe(true);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test("a Codex log is held by the id at the end of its name, and a list that is a directory holds every log", () => {
  const h = home("heldab12\ndead0012\n");
  try {
    const held = join(h, "rollout-2026-12-28T08-00-00-dead0012-1111-2222-3333-444455556666.jsonl");
    writeFileSync(held, LINE);
    chmodSync(held, 0);
    expect(log(h, held)).toEqual({ out: "held\n", err: "" });
    const list = join(h, ".config", "herdr-helm", "held-sessions");
    rmSync(list);
    mkdirSync(list);
    const f = join(h, "free-1111.jsonl");
    writeFileSync(f, LINE);
    expect(log(h, f).out).toBe("held\n");
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test("with helm, a missing or unreadable list keeps every log unread; without helm, logs are read", () => {
  for (const list of [null, "unreadable"]) {
    const h = home(list === null ? null : "# none\n");
    try {
      if (list === "unreadable") chmodSync(join(h, ".config", "herdr-helm", "held-sessions"), 0);
      const f = join(h, "free-1111.jsonl");
      writeFileSync(f, LINE);
      expect(log(h, f).out).toBe("held\n");
    } finally { rmSync(h, { recursive: true, force: true }); }
  }
  const h = home(undefined);
  try {
    const f = join(h, "free-1111.jsonl");
    writeFileSync(f, LINE);
    expect(log(h, f).out.startsWith("T ")).toBe(true);
  } finally { rmSync(h, { recursive: true, force: true }); }
});

test("the reader shows a held log as held, drops it, and never asks for it again", async () => {
  const calls = [];
  const io = {
    sh: async (script, args) => {
      calls.push(args[0] === "chat" ? "find" : args[1]);
      return { stdout: args[0] === "chat" ? "/logs/heldab12-0000.jsonl\n" : "held\n" };
    },
  };
  const r = new ChatReader(io, "t5");
  const t = { status: { app: "claude-code" }, foreground: { name: "claude", pid: 42 } };
  await r.locate(t);
  await r.pull();
  expect(r.state).toBe("held");
  expect(r.path).toBe(null);
  expect(r.conv).toBe(null);
  expect(r.records).toEqual([]);
  const reads = calls.filter((c) => c !== "find").length;
  await r.locate(t);
  await r.pull();
  expect(r.state).toBe("held");
  expect(calls.filter((c) => c !== "find").length).toBe(reads);
});
