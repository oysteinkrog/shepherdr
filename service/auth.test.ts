import { describe, expect, test } from "bun:test";
import { gate, localCaller, type Gate } from "./auth.ts";

const g: Gate = { owner: "me@example.com", dns: "box.tailnet.example", port: 7788, token: "secret-token" };
const tailnet = (init: { method?: string; headers?: Record<string, string> } = {}) =>
  new Request("http://box.tailnet.example/api/me", {
    method: init.method ?? "GET",
    headers: { host: "box.tailnet.example", "tailscale-user-login": "me@example.com", ...init.headers },
  });
const local = (headers: Record<string, string> = {}) =>
  new Request("http://127.0.0.1:7788/api/me", { headers: { host: "127.0.0.1:7788", ...headers } });

describe("through tailscale serve", () => {
  test("the owner reads", () => expect(gate(tailnet(), g, false, true)).toMatchObject({ ok: true, via: "tailnet" }));
  test("someone else on the tailnet is refused", () =>
    expect(gate(tailnet({ headers: { "tailscale-user-login": "other@example.com" } }), g, false, true)).toMatchObject({ ok: false, status: 403 }));
  test("the header from a connection Tailscale didn't open is refused", () =>
    expect(gate(tailnet(), g, false, false)).toMatchObject({ ok: false, status: 403 }));
  test("another host name is refused (DNS rebinding)", () =>
    expect(gate(tailnet({ headers: { host: "evil.example" } }), g, false, true)).toMatchObject({ ok: false, status: 421 }));
  test("without Tailscale running nobody gets in", () =>
    expect(gate(tailnet(), { ...g, owner: null }, false, true)).toMatchObject({ ok: false, status: 503 }));
  test("a write needs the page's own origin and the header", () => {
    const ok = tailnet({ method: "POST", headers: { origin: "https://box.tailnet.example", "x-shepherdr": "1" } });
    expect(gate(ok, g, false, true)).toMatchObject({ ok: true });
    const noHeader = tailnet({ method: "POST", headers: { origin: "https://box.tailnet.example" } });
    expect(gate(noHeader, g, false, true)).toMatchObject({ ok: false, status: 403 });
    const otherOrigin = tailnet({ method: "POST", headers: { origin: "https://evil.example", "x-shepherdr": "1" } });
    expect(gate(otherOrigin, g, false, true)).toMatchObject({ ok: false, status: 403 });
  });
  test("a socket from another site is refused", () => {
    expect(gate(tailnet({ headers: { origin: "https://evil.example" } }), g, true, true)).toMatchObject({ ok: false });
    expect(gate(tailnet({ headers: { origin: "https://box.tailnet.example" } }), g, true, true)).toMatchObject({ ok: true });
  });
  test("on another HTTPS port (GitHub #778), only that port's host and origin get in", () => {
    const g2: Gate = { ...g, httpsPort: 8443 };
    const at = (method = "GET", headers: Record<string, string> = {}) =>
      tailnet({ method, headers: { host: "box.tailnet.example:8443", ...headers } });
    expect(gate(at(), g2, false, true)).toMatchObject({ ok: true, via: "tailnet" });
    expect(gate(tailnet(), g2, false, true)).toMatchObject({ ok: false, status: 421 });
    expect(gate(tailnet({ headers: { host: "box.tailnet.example:443" } }), g2, false, true)).toMatchObject({ ok: false, status: 421 });
    expect(gate(at("POST", { origin: "https://box.tailnet.example:8443", "x-shepherdr": "1" }), g2, false, true)).toMatchObject({ ok: true });
    expect(gate(at("POST", { origin: "https://box.tailnet.example", "x-shepherdr": "1" }), g2, false, true)).toMatchObject({ ok: false, status: 403 });
    expect(gate(at("GET", { origin: "https://box.tailnet.example:8443" }), g2, true, true)).toMatchObject({ ok: true });
    expect(gate(at("GET", { origin: "https://box.tailnet.example:9443" }), g2, true, true)).toMatchObject({ ok: false, status: 403 });
  });
  test("443 set outright is the default: the bare name and :443 both get in", () => {
    const g443: Gate = { ...g, httpsPort: 443 };
    expect(gate(tailnet(), g443, false, true)).toMatchObject({ ok: true });
    expect(gate(tailnet({ headers: { host: "box.tailnet.example:443" } }), g443, false, true)).toMatchObject({ ok: true });
    expect(gate(tailnet({ headers: { host: "box.tailnet.example:8443" } }), g443, false, true)).toMatchObject({ ok: false, status: 421 });
  });
  test("cross-site and preflight requests are refused", () => {
    expect(gate(tailnet({ headers: { "sec-fetch-site": "cross-site" } }), g, false, true)).toMatchObject({ ok: false });
    expect(gate(tailnet({ method: "OPTIONS" }), g, false, true)).toMatchObject({ ok: false });
  });
  describe("a link from another site (GitHub #913, SHEP-191)", () => {
    // a top-level navigation: a link clicked in Slack or another site, a typed or bookmarked page
    const nav = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" };
    const page = (path: string, headers: Record<string, string> = {}, method = "GET") =>
      new Request(`http://box.tailnet.example${path}`, {
        method,
        headers: { host: "box.tailnet.example", "tailscale-user-login": "me@example.com", ...headers },
      });

    test("the owner's cross-site link opens the entry page", () => {
      expect(gate(page("/", nav), g, false, true)).toMatchObject({ ok: true, via: "tailnet" });
      expect(gate(page("/?task=abc", nav), g, false, true)).toMatchObject({ ok: true, via: "tailnet" });
      expect(gate(page("/shepherdr/", nav), g, false, true)).toMatchObject({ ok: true, via: "tailnet" });
    });
    test("the link still needs the owner, the host and Tailscale's connection", () => {
      expect(gate(page("/", { ...nav, "tailscale-user-login": "other@example.com" }), g, false, true)).toMatchObject({ ok: false, status: 403 });
      expect(gate(page("/", nav), g, false, false)).toMatchObject({ ok: false, status: 403 });
      expect(gate(page("/", { ...nav, host: "evil.example" }), g, false, true)).toMatchObject({ ok: false, status: 421 });
    });
    test("a cross-site API read is still refused, even as a navigation", () => {
      expect(gate(page("/api/me", nav), g, false, true)).toMatchObject({ ok: false, status: 403 });
      expect(gate(page("/shepherdr/api/me", nav), g, false, true)).toMatchObject({ ok: false, status: 403 });
    });
    test("a cross-site page that isn't a top-level navigation is refused", () => {
      const iframe = { ...nav, "sec-fetch-dest": "iframe" };
      expect(gate(page("/", iframe), g, false, true)).toMatchObject({ ok: false, status: 403 });
      const script = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors", "sec-fetch-dest": "script" };
      expect(gate(page("/", script), g, false, true)).toMatchObject({ ok: false, status: 403 });
      const fetched = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };
      expect(gate(page("/", fetched), g, false, true)).toMatchObject({ ok: false, status: 403 });
    });
    test("a cross-site write is refused, even when it is a form's navigation", () => {
      expect(gate(page("/", { ...nav, origin: "https://evil.example", "x-shepherdr": "1" }, "POST"), g, false, true)).toMatchObject({ ok: false, status: 403 });
      expect(gate(page("/", { ...nav, origin: "https://box.tailnet.example", "x-shepherdr": "1" }, "POST"), g, false, true)).toMatchObject({ ok: false, status: 403 });
      expect(gate(page("/", { ...nav, origin: "https://box.tailnet.example", "x-shepherdr": "1" }, "PUT"), g, false, true)).toMatchObject({ ok: false, status: 403 });
    });
    test("a cross-site WebSocket is refused, even when it looks like a navigation", () => {
      expect(gate(page("/api/ws", nav), g, true, true)).toMatchObject({ ok: false, status: 403 });
      expect(gate(page("/api/ws", { "sec-fetch-site": "cross-site", "sec-fetch-mode": "websocket", "sec-fetch-dest": "empty", origin: "https://evil.example" }), g, true, true)).toMatchObject({ ok: false, status: 403 });
    });
  });
});

describe("on this machine", () => {
  test("the token gets in", () => expect(gate(local({ authorization: "Bearer secret-token" }), g)).toMatchObject({ ok: true, via: "local" }));
  test("no token, no entry", () => expect(gate(local(), g)).toMatchObject({ ok: false, status: 401 }));
  test("a wrong token is refused", () => expect(gate(local({ authorization: "Bearer nope" }), g)).toMatchObject({ ok: false, status: 401 }));
  test("a browser page on 127.0.0.1 is refused even with the token", () =>
    expect(gate(local({ authorization: "Bearer secret-token", origin: "http://127.0.0.1:7788" }), g)).toMatchObject({ ok: false }));
  test("another host name is refused", () =>
    expect(gate(new Request("http://x/api", { headers: { host: "evil.example", authorization: "Bearer secret-token" } }), g)).toMatchObject({ ok: false, status: 421 }));
});

test("macOS: the caller's side of the exact connection, from netstat -anv (Tailscale's extension runs as root)", async () => {
  const { darwinPids } = await import("./peer.ts");
  const text = [
    "Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)          rxbytes      txbytes  rhiwat  shiwat          process:pid    state  options",
    "tcp4       0      0  127.0.0.1.7788         127.0.0.1.56078        ESTABLISHED         4440          976  406272  146988              bun:87948  00102 00000004",
    "tcp4       0      0  127.0.0.1.56078        127.0.0.1.7788         ESTABLISHED         2160         2116  407552  146988 io.tailscale.ipn:3083   00182 00000008",
    "tcp4       0      0  127.0.0.1.56079        127.0.0.1.7788         TIME_WAIT           2160         2116  407552  146988 curl:4000   00182 00000008",
  ].join("\n");
  expect(darwinPids(56078, 7788, text)).toEqual([3083]);
  expect(darwinPids(56079, 7788, text)).toEqual([]);
  // a name made to look like a pid ("evil:1 x") still reads as its own pid, the last one netstat wrote
  const forged = "tcp4       0      0  127.0.0.1.56080        127.0.0.1.7788         ESTABLISHED         2160         2116  407552  146988 evil:1 x:4242   00182 00000008 000000000eb4b4f3 00000080 04000800      2      0 000000";
  expect(darwinPids(56080, 7788, forged)).toEqual([4242]);
});

test("macOS 15: netstat -anv prints a plain pid column, no process:pid (GitHub #1113)", async () => {
  const { darwinPids } = await import("./peer.ts");
  const text = [
    "Active Internet connections (including servers)",
    "Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)          rxbytes      txbytes  rhiwat  shiwat    pid   epid state  options           gencnt    flags   flags1 usscnt rtncnt fltrs",
    "tcp4       0      0  127.0.0.1.7788         127.0.0.1.56078        ESTABLISHED         4440          976  406272  146988  87948      0 00102 00000004 000000000eb4b4f2 00000080 04000800      1      0 000001",
    "tcp4       0      0  127.0.0.1.56078        127.0.0.1.7788         ESTABLISHED         2160         2116  407552  146988   3083      0 00182 00000008 000000000eb4b4f3 00000080 04000800      2      0 000000",
    "tcp4       0      0  127.0.0.1.56079        127.0.0.1.7788         TIME_WAIT           2160         2116  407552  146988   4000      0 00182 00000008 000000000eb4b4f4 00000080 04000800      2      0 000000",
    "tcp4       0      0  *.7788                 *.*                    LISTEN                 0            0  131072  131072  87948      0 00100 00000006 000000000eb4b4f0 00000000 00000800      1      0 000001",
  ].join("\n");
  expect(darwinPids(56078, 7788, text)).toEqual([3083]);
  expect(darwinPids(56079, 7788, text)).toEqual([]);
  // older still: no rxbytes/txbytes columns
  const old = [
    "Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)     rhiwat shiwat    pid   epid  state    options",
    "tcp4       0      0  127.0.0.1.56078        127.0.0.1.7788         ESTABLISHED 407552 146988   3083      0 0x0182 0x00000008",
  ].join("\n");
  expect(darwinPids(56078, 7788, old)).toEqual([3083]);
});

test("macOS: netstat giving no socket table is said in the refusal, not a bare 'not from Tailscale' (GitHub #777)", async () => {
  const { netstatProblem } = await import("./peer.ts");
  expect(netstatProblem("Active Internet connections (including servers)\nProto Recv-Q", 0, "")).toBe(null);
  expect(netstatProblem("", 0, "")).toBe("netstat gave no socket table here (exit 0, no output)");
  expect(netstatProblem("", 1, "netstat: sysctl: net.inet.tcp.pcblist_n: Operation not permitted\n")).toContain("Operation not permitted");
  expect(netstatProblem("", null, "")).toContain("didn't run");
});

describe("macOS 27, no netstat table: lsof and ps (GitHub #777)", () => {
  // recorded: lsof -nP -iTCP@127.0.0.1:<caller> -sTCP:ESTABLISHED -Fpun, as the service's user
  const ours = "p87948\nu501\nf7\nn127.0.0.1:7788->127.0.0.1:56078\n";
  const mine = "p3083\nu501\nf12\nn127.0.0.1:56078->127.0.0.1:7788\n";
  const ps = (...uids: number[]) => uids.map((u) => `  ${u}`).join("\n") + "\n";
  const runner = (lsof: string[], psOut: string, named: boolean) => (argv: string[]) => {
    if (!argv[0].endsWith("ps")) return lsof.shift() ?? "";
    expect(argv.slice(1)).toEqual(named ? ["-axo", "uid=", "-o", "user="] : ["-axo", "uid="]);
    return psOut;
  };
  const peer = async (lsof: string[], psOut: string, ignored?: readonly string[]) =>
    (await import("./peer.ts")).lsofPeer(56078, 7788, runner(lsof, psOut, !!ignored?.length), 501, 87948, ignored);
  const serviceAccount = "  0 root\n  501 owner\n  503 mfe\n";

  test("reads lsof -F: pid, uid and each socket", async () => {
    const { lsofSockets } = await import("./peer.ts");
    expect(lsofSockets(ours + mine)).toEqual([[87948, 501, "127.0.0.1:7788->127.0.0.1:56078"], [3083, 501, "127.0.0.1:56078->127.0.0.1:7788"]]);
  });
  test("the caller's side held by the owner: trusted", async () => expect(await peer([ours + mine], ps(0, 501))).toBe("owner"));
  test("held by another user lsof can see (as root would): refused", async () =>
    expect(await peer([ours + mine.replace("u501", "u502")], ps(0, 501))).toBe(null));
  test("hidden from lsof (root: Tailscale's extension) with no other person here: trusted", async () =>
    expect(await peer([ours, ours], ps(0, 0, 88, 501, 501, 4294967294))).toBe("system"));
  test("hidden, but another person has processes on this Mac: refused", async () => {
    expect(await peer([ours, ours], ps(0, 501, 502))).toBe(null);
  });
  test("a service account with a login UID blocks a hidden caller by default", async () =>
    expect(await peer([ours, ours], ps(0, 501, 503))).toBe(null));
  test("the owner's named service account no longer blocks a hidden caller", async () =>
    expect(await peer([ours, ours], serviceAccount, ["mfe"])).toBe("system"));
  test("an unlisted account, missing name, or similar name still blocks a hidden caller", async () => {
    expect(await peer([ours, ours], serviceAccount + "  504 someone\n", ["mfe"])).toBe(null);
    expect(await peer([ours, ours], "  501 owner\n  503\n", ["mfe"])).toBe(null);
    expect(await peer([ours, ours], serviceAccount, ["mf"])).toBe(null);
  });
  test("the list applies only when lsof can't see the caller", async () =>
    expect(await peer([ours + mine.replace("u501", "u503")], serviceAccount, ["mfe"])).toBe(null));
  test("lsof can't see the service's own side: refused", async () => expect(await peer(["", ""], ps(0, 501))).toBe(null));
  test("ps lists nobody (not even us): refused", async () => expect(await peer([ours, ours], "")).toBe(null));
  test("the connection went away while ps looked: refused", async () => expect(await peer([ours, ""], ps(0, 501))).toBe(null));
  test.skipIf(!["/usr/sbin/lsof", "/usr/bin/lsof", "/bin/lsof"].some((f) => require("node:fs").existsSync(f)))("a real lsof sees the owner's own connection", async () => {
    const { lsofPeer } = await import("./peer.ts");
    const exec = (argv: string[]) => Bun.spawnSync(argv, { stdout: "pipe", stderr: "ignore" }).stdout.toString();
    let seen: string | null = "unset";
    const srv = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req, s) {
      seen = lsofPeer(s.requestIP(req)!.port, srv.port!, exec, process.getuid!(), process.pid);
      return new Response("ok");
    } });
    try { await (await fetch(`http://127.0.0.1:${srv.port}/`)).text(); } finally { srv.stop(true); }
    expect(seen).toBe("owner");
  });
});

describe("health's id only to this machine's callers (GitHub #635)", () => {
  test("the window on 127.0.0.1 by the service's port", () => expect(localCaller(local(), 7788)).toBe(true));
  test("not through tailscale serve", () => expect(localCaller(tailnet(), 7788)).toBe(false));
  test("not a tagged device's request through tailscale serve (the machine's name, no login)", () =>
    expect(localCaller(tailnet({ headers: { "tailscale-user-login": "" } }), 7788)).toBe(false));
  test("not a browser page", () => expect(localCaller(local({ origin: "http://127.0.0.1:7788" }), 7788)).toBe(false));
  test("not by another port", () => expect(localCaller(local(), 7790)).toBe(false));
});

describe("through a trusted HTTPS front (front.ts)", () => {
  const SECRET = "f".repeat(64);
  const gf: Gate = { ...g, front: { name: "box.example.com:7789", secret: SECRET } };
  const front = (init: { method?: string; headers?: Record<string, string> } = {}) =>
    new Request("http://box.example.com:7789/shepherdr/api/me", {
      method: init.method ?? "GET",
      headers: { host: "box.example.com:7789", "x-shepherdr-front": SECRET, "x-forwarded-for": "100.64.0.5", ...init.headers },
    });
  const write = (headers: Record<string, string> = {}) =>
    front({ method: "POST", headers: { origin: "https://box.example.com:7789", "x-shepherdr": "1", ...headers } });
  const OWNER = "me@example.com";

  test("the owner reads and writes", () => {
    expect(gate(front(), gf, false, true, false, OWNER)).toMatchObject({ ok: true, who: OWNER, via: "tailnet" });
    expect(gate(write(), gf, false, true, false, OWNER)).toMatchObject({ ok: true });
  });
  test("someone else on the tailnet is refused", () =>
    expect(gate(front(), gf, false, true, false, "other@example.com")).toMatchObject({ ok: false, status: 403 }));
  test("an address whois can't name (a tagged device, no answer) is refused", () =>
    expect(gate(front(), gf, false, true, false, null)).toMatchObject({ ok: false, status: 403 }));
  test("another host name is refused, also the tailnet name and the port left out", () => {
    for (const host of ["evil.example", "box.tailnet.example", "box.example.com", "box.example.com:443", "127.0.0.1:7788"])
      expect(gate(front({ headers: { host } }), gf, false, true, false, OWNER)).toMatchObject({ ok: false, status: 421 });
  });
  test("a write needs the front's own origin and the header", () => {
    for (const origin of ["https://evil.example", "https://box.example.com", "http://box.example.com:7789", "https://box.tailnet.example"])
      expect(gate(write({ origin }), gf, false, true, false, OWNER)).toMatchObject({ ok: false, status: 403 });
    const noHeader = front({ method: "POST", headers: { origin: "https://box.example.com:7789" } });
    expect(gate(noHeader, gf, false, true, false, OWNER)).toMatchObject({ ok: false, status: 403, why: "missing x-shepherdr" });
    const noOrigin = front({ method: "POST", headers: { "x-shepherdr": "1" } });
    expect(gate(noOrigin, gf, false, true, false, OWNER)).toMatchObject({ ok: false, status: 403 });
  });
  test("a socket needs the front's origin", () => {
    expect(gate(front({ headers: { origin: "https://evil.example" } }), gf, true, true, false, OWNER)).toMatchObject({ ok: false, status: 403 });
    expect(gate(front({ headers: { origin: "https://box.example.com:7789" } }), gf, true, true, false, OWNER)).toMatchObject({ ok: true });
  });
  test("a wrong or empty secret is refused, and never falls back to another way in", () => {
    for (const said of ["", "nope", SECRET.slice(1), SECRET + "0", "F".repeat(64)])
      expect(gate(front({ headers: { "x-shepherdr-front": said } }), gf, false, true, false, OWNER)).toMatchObject({ ok: false, status: 403 });
    // a client's guess plus a Tailscale login header: the front's way is still the only one tried
    const faked = front({ headers: { "x-shepherdr-front": "guess", "tailscale-user-login": OWNER, host: "box.tailnet.example" } });
    expect(gate(faked, gf, false, true, false, OWNER)).toMatchObject({ ok: false, status: 403, why: "not from the HTTPS front" });
    // the right secret with a local token: still only the front's rules (wrong host here)
    const both = front({ headers: { host: "127.0.0.1:7788", authorization: "Bearer secret-token" } });
    expect(gate(both, gf, false, true, false, OWNER)).toMatchObject({ ok: false, status: 421 });
  });
  test("the secret header on a machine with no front is refused", () => {
    expect(gate(front(), g, false, true, false, OWNER)).toMatchObject({ ok: false, status: 403 });
    expect(gate(front(), { ...gf, front: null }, false, true, false, OWNER)).toMatchObject({ ok: false, status: 403 });
    expect(gate(front(), { ...gf, front: { name: "box.example.com:7789", secret: "" } }, false, true, false, OWNER)).toMatchObject({ ok: false, status: 403 });
  });
  test("a connection another user on this machine opened is refused, even with the secret", () =>
    expect(gate(front(), gf, false, false, false, OWNER)).toMatchObject({ ok: false, status: 403 }));
  test("without Tailscale (or with Funnel on) nobody gets in", () =>
    expect(gate(front(), { ...gf, owner: null }, false, true, false, null)).toMatchObject({ ok: false, status: 503 }));
  test("plain loopback with no token is still refused, and the token still works", () => {
    expect(gate(local(), gf)).toMatchObject({ ok: false, status: 401 });
    expect(gate(local({ authorization: "Bearer secret-token" }), gf)).toMatchObject({ ok: true, via: "local" });
  });
  test("tailscale serve still works beside a front", () =>
    expect(gate(tailnet(), gf, false, true)).toMatchObject({ ok: true, via: "tailnet" }));
  test("from this machine's own tailnet address only the owner's own connection gets in; no address: refused", () => {
    const gs: Gate = { ...gf, selfIps: ["100.64.0.9", "fd7a:115c:a1e0::9"] };
    expect(gate(front({ headers: { "x-forwarded-for": "100.64.0.9" } }), gs, false, true, false, OWNER)).toMatchObject({ ok: false, status: 403, why: "not this machine's owner" });
    // the owner's own browser on this machine (its connection to the front is the owner's)
    expect(gate(front({ headers: { "x-forwarded-for": "100.64.0.9" } }), gs, false, true, false, OWNER, true)).toMatchObject({ ok: true });
    expect(gate(front({ headers: { "x-forwarded-for": "fd7a:115c:a1e0::9" } }), gs, false, true, false, OWNER)).toMatchObject({ ok: false, status: 403 });
    expect(gate(front({ headers: { "x-forwarded-for": "" } }), gs, false, true, false, OWNER)).toMatchObject({ ok: false, status: 403 });
    expect(gate(front(), gs, false, true, false, OWNER)).toMatchObject({ ok: true });
  });
  test("a request with the front's header is never a local caller", () =>
    expect(localCaller(local({ "x-shepherdr-front": SECRET }), 7788)).toBe(false));
});
