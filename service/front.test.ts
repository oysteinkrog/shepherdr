import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frontName, readFront, loginOf, frontLink } from "./front.ts";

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
