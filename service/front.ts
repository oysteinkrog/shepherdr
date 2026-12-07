// A trusted HTTPS front: a reverse proxy on this machine (Caddy) that serves the web app on the tailnet address under
// a name with a real certificate, for a tailnet whose control server can't issue certificates (Headscale), where
// `tailscale serve --https` fails. The service still listens on 127.0.0.1 only.
//
// Turned on by <DATA>/front.json: {"name": "box.example.com:7789"} (the HTTPS name and port the browser uses; :443
// may be left out). The front adds the header X-Shepherdr-Front with the secret in <DATA>/front-secret (made here,
// mode 600) and replaces any copy the client sent; it sets X-Forwarded-For to the client's tailnet address. The gate
// (auth.ts) lets a request in only when that secret matches, the connection was opened by this machine's owner or root,
// `tailscale whois` of the forwarded address says the machine's owner, and host and origin are the front's name.
// docs/web-front.md: how to set one up.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { MOUNT } from "./paths.ts";

type Ran = { ok: boolean; out: string };

/** `tailscale whois --json ip`, ended after 10 s. */
async function whoisCmd(ip: string): Promise<Ran> {
  try {
    const p = Bun.spawn(["tailscale", "whois", "--json", ip], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => { try { p.kill("SIGKILL"); } catch {} }, 10_000);
    const out = await new Response(p.stdout).text();
    const code = await p.exited;
    clearTimeout(timer);
    return { ok: code === 0, out };
  } catch {
    return { ok: false, out: "" };
  }
}

export const FRONT_HEADER = "x-shepherdr-front";
/** The client's own port on its connection to the front (the front sets it, replacing any copy the client sent). */
export const CLIENT_PORT_HEADER = "x-shepherdr-client-port";

export type Front = { name: string; secret: string };

/** host[:port] in lower case, :443 left out; null when it isn't a plain host name with an optional port. */
export function frontName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const m = raw.trim().toLowerCase().match(/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?::(\d{1,5}))?$/);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : 443;
  if (port < 1 || port > 65535) return null;
  return port === 443 ? m[1] : `${m[1]}:${port}`;
}

/** The front this machine is set up with (<dir>/front.json), its secret made on first use; null when there is none. */
export function readFront(dir: string): Front | null {
  const conf = join(dir, "front.json"), file = join(dir, "front-secret");
  if (!existsSync(conf)) return null;
  let name: string | null = null;
  try { name = frontName(JSON.parse(readFileSync(conf, "utf8"))?.name); } catch {}
  if (!name) { console.error(`web: ${conf} needs {"name": "<host>[:<port>]"}; the HTTPS front stays off`); return null; }
  if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
  const secret = readFileSync(file, "utf8").trim();
  return secret.length >= 32 ? { name, secret } : null;
}

export const frontOrigin = (f: Front) => `https://${f.name}`;
/** The port the front listens on: its name's (Caddy binds the same one), 443 when the name has none. */
export const frontPort = (f: Front) => Number(f.name.split(":")[1] ?? 443);

/** /proc/net/tcp's way of writing an IPv4 address and port: the address's bytes in host (little-endian) order. */
const procAddr = (ip: string, port: number) =>
  ip.split(".").map((b) => Number(b).toString(16).toUpperCase().padStart(2, "0")).reverse().join("") + ":" + port.toString(16).toUpperCase().padStart(4, "0");

/** Linux: the uid owning the client side of the established connection ip:clientPort -> ip:frontPort (a browser on
 *  this machine opening the front on the machine's own tailnet address), or null (none, more than one, not Linux,
 *  not IPv4). */
export function selfClientUid(ip: string, clientPort: number, port: number, table = "/proc/net/tcp"): number | null {
  if (process.platform !== "linux" && table === "/proc/net/tcp") return null;
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || !(clientPort > 0 && clientPort < 65536) || !(port > 0 && port < 65536)) return null;
  let text = "";
  try { text = readFileSync(table, "utf8"); } catch { return null; }
  const from = procAddr(ip, clientPort), to = procAddr(ip, port), uids = new Set<number>();
  for (const line of text.split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length >= 8 && f[3] === "01" && f[1] === from && f[2] === to) uids.add(Number(f[7]));
  }
  return uids.size === 1 ? [...uids][0] : null;
}
export const frontLink = (f: Front) => `${frontOrigin(f)}${MOUNT}/`;

/** The login of the tailnet user a front's request came from: `tailscale whois` of the address the front forwarded.
 *  A tagged device has no user login; no answer: null. Kept 10 s, so a page's many requests don't each ask; fresh: always
 *  asked (a socket, which can stay open long after). */
export async function loginOf(ip: string | null, fresh = false, whois = whoisCmd): Promise<string | null> {
  if (!ip || !/^[0-9a-f.:]{2,45}$/i.test(ip)) return null;
  const hit = logins.get(ip);
  if (!fresh && hit && Date.now() - hit.at < 10_000) return hit.login;
  const r = await whois(ip);
  let login: string | null = null;
  try {
    const w = r.ok ? JSON.parse(r.out) : null;
    // a tagged device is owned by its tags, not a person (Headscale: "tagged-devices")
    login = w?.Node?.Tags?.length ? null : (w?.UserProfile?.LoginName ?? null);
  } catch {}
  if (r.ok) logins.set(ip, { login, at: Date.now() });
  return login;
}
const logins = new Map<string, { login: string | null; at: number }>();
