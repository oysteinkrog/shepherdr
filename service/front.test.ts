import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frontName, readFront, loginOf, frontLink, frontPort, selfClientUid } from "./front.ts";

describe("front.json", () => {
  test("names: host with an optional port, :443 left out", () => {
    expect(frontName("Box.Example.com:7789")).toBe("box.example.com:7789");
    expect(frontName("box.example.com:443")).toBe("box.example.com");
    expect(frontName("box.example.com")).toBe("box.example.com");
    for (const bad of ["", "box", "https://box.example.com", "box.example.com/x", "box.example.com:0", "box.example.com:70000", "*.example.com", 7, null])
      expect(frontName(bad)).toBeNull();
  });
  test("none without front.json; a secret made once, mode 600", () => {
    const dir = mkdtempSync(join(tmpdir(), "front-"));
    expect(readFront(dir)).toBeNull();
    writeFileSync(join(dir, "front.json"), JSON.stringify({ name: "box.example.com:7789" }));
    const f = readFront(dir)!;
    expect(f.name).toBe("box.example.com:7789");
    expect(f.secret).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(join(dir, "front-secret")).mode & 0o777).toBe(0o600);
    expect(readFront(dir)!.secret).toBe(f.secret);
    expect(readFileSync(join(dir, "front-secret"), "utf8").trim()).toBe(f.secret);
    expect(frontLink(f)).toBe("https://box.example.com:7789/shepherdr/");
  });
  test("a bad name keeps the front off", () => {
    const dir = mkdtempSync(join(tmpdir(), "front-"));
    writeFileSync(join(dir, "front.json"), JSON.stringify({ name: "not a host" }));
    expect(readFront(dir)).toBeNull();
  });
});

describe("loginOf", () => {
  const said = (o: unknown, ok = true) => async () => ({ ok, out: JSON.stringify(o) });
  test("a person's device: their login", async () =>
    expect(await loginOf("100.64.0.21", false, said({ Node: { Tags: [] }, UserProfile: { LoginName: "me@example.com" } }))).toBe("me@example.com"));
  test("a tagged device: nobody", async () =>
    expect(await loginOf("100.64.0.22", false, said({ Node: { Tags: ["tag:server"] }, UserProfile: { LoginName: "tagged-devices" } }))).toBeNull());
  test("no answer, or no address: nobody", async () => {
    expect(await loginOf("100.64.0.23", false, said({}, false))).toBeNull();
    expect(await loginOf(null, false, said({ UserProfile: { LoginName: "me@example.com" } }))).toBeNull();
    expect(await loginOf("100.64.0.24;id", false, said({ UserProfile: { LoginName: "me@example.com" } }))).toBeNull();
  });
  test("kept 10 s, but a fresh ask always asks", async () => {
    let asked = 0;
    const w = async () => { asked++; return { ok: true, out: JSON.stringify({ UserProfile: { LoginName: asked === 1 ? "me@example.com" : "other@example.com" } }) }; };
    expect(await loginOf("100.64.0.25", false, w)).toBe("me@example.com");
    expect(await loginOf("100.64.0.25", false, w)).toBe("me@example.com");
    expect(asked).toBe(1);
    expect(await loginOf("100.64.0.25", true, w)).toBe("other@example.com");
    expect(asked).toBe(2);
  });
});

describe("selfClientUid (a browser on this machine through the front)", () => {
  // 100.78.187.79 is 4FBB4E64 in /proc/net/tcp; port 7789 is 1E6D, 57594 is E0FA, 57595 is E0FB
  const row = (n: number, local: string, rem: string, st: string, uid: number) =>
    `  ${n}: ${local} ${rem} ${st} 00000000:00000000 00:00000000 00000000  ${uid}        0 1 1 0000000000000000 20 4 30 10 -1`;
  const table = (...rows: string[]) => {
    const f = join(mkdtempSync(join(tmpdir(), "tcp-")), "tcp");
    writeFileSync(f, "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n" + rows.join("\n") + "\n");
    return f;
  };
  test("the uid of the client's side, established only", () => {
    const t = table(
      row(0, "4FBB4E64:1E6D", "4FBB4E64:E0FA", "01", 0),     // Caddy's side (the server)
      row(1, "4FBB4E64:E0FA", "4FBB4E64:1E6D", "01", 1000),  // the browser's side
      row(2, "4FBB4E64:E0FB", "4FBB4E64:1E6D", "06", 1001),  // another user's, closing
    );
    expect(selfClientUid("100.78.187.79", 57594, 7789, t)).toBe(1000);
    expect(selfClientUid("100.78.187.79", 57595, 7789, t)).toBeNull();
    expect(selfClientUid("100.78.187.79", 57594, 7790, t)).toBeNull();
    expect(selfClientUid("100.78.187.80", 57594, 7789, t)).toBeNull();
  });
  test("bad input: nobody", () => {
    const t = table(row(1, "4FBB4E64:E0FA", "4FBB4E64:1E6D", "01", 1000));
    expect(selfClientUid("100.78.187.79", NaN, 7789, t)).toBeNull();
    expect(selfClientUid("fd7a::e", 57594, 7789, t)).toBeNull();
    expect(selfClientUid("100.78.187.79", 57594, 7789, "/nonexistent/tcp")).toBeNull();
  });
  test("the front's port from its name", () => {
    expect(frontPort({ name: "box.example.com:7789", secret: "" })).toBe(7789);
    expect(frontPort({ name: "box.example.com", secret: "" })).toBe(443);
  });
});
