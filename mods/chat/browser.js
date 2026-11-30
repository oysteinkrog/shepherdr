// A link clicked in a chat opens in the Chrome profile that fits the chat's terminal, the same
// way the chrome-profile mod picks one for Ctrl-click in a terminal:
//   1. the terminal's label herdr.browser=work|personal, if set;
//   2. else the machine that runs the terminal: "home" opens personal, any other opens work;
//   3. a local terminal uses this desktop's profile: ~/.config/herdr-browser (work or personal),
//      else worked out from the machines this desktop knows (one that knows "home" is not home).
// Chrome starts through the launchers ~/.local/bin/chrome-work and chrome-personal. Without them
// (another setup), the link opens the normal way.
import { exec, machines, terminals } from "herdr";

const PROFILES = ["work", "personal"];

async function localProfile() {
  const r = await exec("sh", ["-c", 'cat "$HOME/.config/herdr-browser" 2>/dev/null']).catch(() => null);
  const set = r?.stdout?.trim();
  if (PROFILES.includes(set)) return set;
  const names = new Set((machines() ?? []).map((m) => m.name).filter(Boolean));
  if (names.has("home")) return "work";
  if (names.has("office")) return "personal";
  return "work";
}

// addr: the terminal's address ("t12", or "home/t12" for another machine's terminal).
export async function profileFor(addr) {
  const t = addr ? (terminals() ?? []).find((x) => x.address === addr) : null;
  const b = t?.labels?.["herdr.browser"];
  if (PROFILES.includes(b)) return b;
  const machine = addr?.includes("/") ? addr.split("/")[0] : null;
  if (machine) return machine === "home" ? "personal" : "work";
  return localProfile();
}

// Opens url in the right profile. Returns false when that could not be done, so the caller can
// fall back to cx.open_url.
export async function openIn(addr, url) {
  if (!/^https?:\/\//i.test(url)) return false;
  const profile = await profileFor(addr);
  // setsid -f: Chrome may stay in front of its launcher when it was not running yet.
  const r = await exec("sh", ["-c", 'l="$HOME/.local/bin/chrome-$1"; [ -x "$l" ] || exit 3; setsid -f "$l" "$2" >/dev/null 2>&1 </dev/null', "sh", profile, url]).catch(() => null);
  return r?.code === 0;
}
