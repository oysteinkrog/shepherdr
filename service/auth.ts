// Who may use the service. Two ways in, nothing else:
// - through tailscale serve: Tailscale's login header must be the machine owner's, on the machine's own name, on a
//   connection tailscaled (or the owner) opened (peer.ts: another user here can't just send the header);
// - through a trusted HTTPS front (front.ts, for a tailnet whose control server can't issue certificates): the front's
//   secret header, on a connection the owner opened, from a tailnet address whois says is the owner's, on the front's
//   own name;
// - on this machine (the Herdr window, the CLI): the token in ~/.local/state/shepherdr/service/token, on 127.0.0.1.
// Writes and sockets also need the page's own origin, and writes a header no plain form or link can send.
// The service listens on 127.0.0.1 only, so the tailnet reaches it through tailscale serve or the front alone.

// httpsPort: the tailnet HTTPS port the web app is shared on (none: 443); the page's host and origin carry it when it
// isn't 443, and only that port gets in.
// front: the trusted HTTPS front this machine is set up with (front.ts), if any
// selfIps: this machine's own tailnet addresses (a front's request from one came from a process on this machine)
export type Gate = { owner: string | null; dns: string | null; port: number; token: string; httpsPort?: number; front?: Front | null; selfIps?: string[] };
export type Pass = { ok: true; who: string; via: "tailnet" | "local" } | { ok: false; status: number; why: string };

import { FRONT_HEADER, frontOrigin, type Front } from "./front.ts";

const READS = new Set(["GET", "HEAD"]);

// A link from another site (Slack, a page, a bookmark) opens the entry page: a GET top-level navigation to a page, not
// the API or a socket (GitHub #913). Browsers mark a page inside a frame, a script or a fetch with other Sec-Fetch
// values, so those stay refused. Everything the page then asks for is same-origin.
function pageLink(req: Request, socket: boolean) {
  const h = req.headers;
  if (socket || req.method !== "GET") return false;
  if (h.get("sec-fetch-mode") !== "navigate" || h.get("sec-fetch-dest") !== "document") return false;
  const path = new URL(req.url).pathname.replace(/^\/shepherdr(?=\/)/, "");
  return !/^\/api(\/|$)/.test(path);
}

/** A file of an artifact's page, read by the page itself. The page runs in a sandboxed frame with no origin of its
 *  own (it cannot reach the app), so the browser marks what it loads as cross-site. Reads only, and only under a
 *  page's own keyed address (service/artifacts.ts PAGE_PATH); the Tailscale login and host are still checked. */
const PAGE_FILE = /^\/api\/artifacts\/[\w.-]{1,120}\/v\/\d{1,9}\/(?:on\/[\w.-]{1,64}\/)?k\/[\w-]{16,64}\/page\//;
function pageFile(req: Request, socket: boolean) {
  if (socket || (req.method !== "GET" && req.method !== "HEAD")) return false;
  return PAGE_FILE.test(new URL(req.url).pathname.replace(/^\/shepherdr(?=\/)/, ""));
}

// asWrite: a GET checked as a write (the glance feed, SHEP-246: its stream with native=1 quiets that device's web push):
// the origin and x-shepherdr: 1
// frontLogin: for a request with the front's header, the tailnet login `tailscale whois` gave for the address the front
// forwarded (main.ts looks it up), or null; frontSelfOwned: that address is this machine's own and the client's side of
// its connection to the front belongs to this machine's owner (front.ts selfClientUid)
export function gate(req: Request, g: Gate, socket = false, peerTrusted = false, asWrite = false, frontLogin: string | null = null, frontSelfOwned = false): Pass {
  const h = req.headers;
  const host = (h.get("host") ?? "").toLowerCase();
  const login = h.get("tailscale-user-login");
  const write = socket || asWrite || !READS.has(req.method);
  if (req.method === "OPTIONS") return { ok: false, status: 403, why: "no cross-site requests" };
  if (h.get("sec-fetch-site") === "cross-site" && !pageLink(req, socket) && !pageFile(req, socket)) return { ok: false, status: 403, why: "cross-site" };

  // through the front: only its way in, whatever else the request says (a Tailscale login header is never believed here)
  const frontSaid = h.get(FRONT_HEADER);
  if (frontSaid !== null) {
    const f = g.front;
    if (!f?.secret || !same(frontSaid, f.secret)) return { ok: false, status: 403, why: "not from the HTTPS front" };
    if (!peerTrusted) return { ok: false, status: 403, why: "not from the HTTPS front" };
    if (!g.owner) return { ok: false, status: 503, why: "Tailscale isn't running here" };
    // another user on this machine can reach the front on the tailnet address too, and whois names the owner for it:
    // from this machine, only a connection the owner's own process opened
    const from = h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "";
    if (!from) return { ok: false, status: 403, why: "not from the HTTPS front" };
    if ((g.selfIps ?? []).includes(from) && !frontSelfOwned) return { ok: false, status: 403, why: "not this machine's owner" };
    if (frontLogin !== g.owner) return { ok: false, status: 403, why: "only this machine's owner" };
    if (host !== f.name) return { ok: false, status: 421, why: "wrong host" };
    if (write) {
      if (h.get("origin") !== frontOrigin(f)) return { ok: false, status: 403, why: "wrong origin" };
      if (!socket && h.get("x-shepherdr") !== "1") return { ok: false, status: 403, why: "missing x-shepherdr" };
    }
    return { ok: true, who: frontLogin, via: "tailnet" };
  }

  if (login !== null) {
    if (!g.owner || !g.dns) return { ok: false, status: 503, why: "Tailscale isn't running here" };
    if (!peerTrusted) return { ok: false, status: 403, why: "not from Tailscale" };
    if (login !== g.owner) return { ok: false, status: 403, why: "only this machine's owner" };
    const hp = g.httpsPort ?? 443;
    if (hp === 443 ? host !== g.dns && host !== `${g.dns}:443` : host !== `${g.dns}:${hp}`) return { ok: false, status: 421, why: "wrong host" };
    if (write) {
      const origin = h.get("origin");
      if (origin !== (hp === 443 ? `https://${g.dns}` : `https://${g.dns}:${hp}`)) return { ok: false, status: 403, why: "wrong origin" };
      if (!socket && h.get("x-shepherdr") !== "1") return { ok: false, status: 403, why: "missing x-shepherdr" };
    }
    return { ok: true, who: login, via: "tailnet" };
  }

  if (host !== `127.0.0.1:${g.port}` && host !== `localhost:${g.port}`) return { ok: false, status: 421, why: "wrong host" };
  const auth = h.get("authorization") ?? "";
  const given = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!g.token || !same(given, g.token)) return { ok: false, status: 401, why: "no token" };
  if (h.get("origin")) return { ok: false, status: 403, why: "no browser pages on 127.0.0.1" };
  return { ok: true, who: "local", via: "local" };
}

/** A caller on this machine (the window, the CLI, a call), as health tells only them the service's id (main.ts):
 *  127.0.0.1 by the service's own port, no tailnet login, no browser page. */
export function localCaller(req: Request, port: number) {
  const h = req.headers, host = (h.get("host") ?? "").toLowerCase();
  return !h.has("tailscale-user-login") && !h.has(FRONT_HEADER) && !h.get("origin") && (host === `127.0.0.1:${port}` || host === `localhost:${port}`);
}

export function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
