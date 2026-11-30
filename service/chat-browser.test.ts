// mods/chat/browser.js: a link in a chat opens in the Chrome profile that fits the chat's terminal.
import { describe, expect, mock, test } from "bun:test";
import { fakeHerdr } from "./fake-herdr";

let terms: unknown[] = [];
let known: unknown[] = [];
let ran: string[][] = [];
let launcher = 0;
mock.module("herdr", () => fakeHerdr({
  terminals: () => terms,
  machines: () => known,
  exec: async (_cmd: string, args: string[]) => {
    if (args[1].startsWith("cat ")) return { code: 0, stdout: "" };
    ran.push(args);
    return { code: launcher, stdout: "" };
  },
}));
const { profileFor, openIn } = await import("../mods/chat/browser.js");

describe("chat link profile", () => {
  test("a home terminal opens personal, another machine's opens work", async () => {
    terms = []; known = [{ name: "home" }];
    expect(await profileFor("home/t3")).toBe("personal");
    expect(await profileFor("castor/t9")).toBe("work");
  });
  test("the herdr.browser label wins", async () => {
    terms = [{ address: "home/t3", labels: { "herdr.browser": "work" } }];
    expect(await profileFor("home/t3")).toBe("work");
  });
  test("a local terminal uses this desktop's profile", async () => {
    terms = []; known = [{ name: "home" }];
    expect(await profileFor("t1")).toBe("work");
    known = [{ name: "office" }];
    expect(await profileFor("t1")).toBe("personal");
  });
  test("openIn starts the profile's launcher, and says so when it can't", async () => {
    terms = []; known = []; ran = []; launcher = 0;
    expect(await openIn("office/t2", "https://example.com/a")).toBe(true);
    expect(ran[0].slice(-2)).toEqual(["work", "https://example.com/a"]);
    launcher = 3;
    expect(await openIn("office/t2", "https://example.com/a")).toBe(false);
    expect(await openIn("office/t2", "mailto:x@example.com")).toBe(false);
  });
});
