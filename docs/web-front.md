# Web app HTTPS front

Use this when `tailscale serve --https` can't work on your tailnet. Headscale is the common case: it does not issue
Tailscale certificates, so `tailscale serve --https` fails with "501 Not Implemented" and
`tailscale status --json` shows `CertDomains: null`.

The front is a reverse proxy on the same machine (Caddy below). It listens only on the machine's tailnet address,
under a DNS name you own with a real certificate, and passes requests to the service on `127.0.0.1`. The service
still listens on `127.0.0.1` only.

## Who gets in

A request through the front is let in only when all of these hold (`service/auth.ts`, `service/front.ts`):

- it carries `X-Shepherdr-Front` with the secret in `~/.local/state/shepherdr/service/front-secret`. Only the front
  adds it, and the front replaces any copy the client sent;
- the connection to `127.0.0.1` was opened by this machine's owner or root (the same check as for `tailscale serve`);
- `tailscale whois` of the address in `X-Forwarded-For` says the machine's owner. A tagged device is never let in;
- when that address is this machine's own tailnet address (a browser on this machine), the browser's end of its
  connection to the front belongs to the machine owner's user (Linux, `/proc/net/tcp`). Another user on this machine
  reaches the front from the same address, and whois would name the owner for them too. This needs the front on TCP
  only (`protocols h1 h2` below). Elsewhere (macOS) a browser
  on the machine itself is refused;
- the `Host` is the front's name, and for writes and sockets the `Origin` is `https://<the front's name>`. Writes
  also need `x-shepherdr: 1`.

A request with the front's header never falls back to another way in: a `Tailscale-User-Login` header on it is
ignored. The `tailscale serve` way in is unchanged. Funnel on, or Tailscale not running, still keeps everyone out.

## Set it up

You need: Tailscale (connected to your Headscale), Caddy, lego, a DNS name you control at a provider lego can use for
a DNS-01 challenge (Cloudflare below), and a token for that provider that can edit the zone's DNS records.

1. **DNS:** Add an A record, DNS only (not proxied), from your name to this machine's tailnet IPv4
   (`tailscale ip -4`). Example: `box.example.com` to `100.64.0.5`. Nobody off the tailnet can connect to that
   address.

2. **Certificate:** Get it with a DNS-01 challenge, so nothing has to reach the machine from outside:

   ```sh
   CF_DNS_API_TOKEN=<token> lego run --accept-tos --dns cloudflare --dns.resolvers 1.1.1.1:53 \
     --renew-days 30 --domains box.example.com --path ~/.local/share/shepherdr-tls
   ```

   `--dns.resolvers 1.1.1.1:53` matters on Headscale: MagicDNS can't see the challenge record. Run the same command
   daily (a systemd timer) to renew, and restart Caddy when the certificate file changes.

3. **Tell Shepherdr the name:** Pick a free port on the tailnet address (here 7789), then:

   ```sh
   echo '{"name": "box.example.com:7789"}' > ~/.local/state/shepherdr/service/front.json
   systemctl --user restart shepherdr.service
   ```

   The service makes `front-secret` (mode 600) beside it. Settings → Web and its QR code now show
   `https://box.example.com:7789/shepherdr/`. Leave out `:7789` only if the front uses port 443.

4. **Caddy:** `~/.config/shepherdr-front/Caddyfile`:

   ```caddyfile
   {
   	admin off
   	auto_https disable_redirects
   	persist_config off
	# TCP only (no HTTP/3): Shepherdr matches a browser on this machine by its TCP connection
	servers {
		protocols h1 h2
	}
   }

   https://{$DOMAIN}:{$HTTPS_PORT} {
   	bind {$BIND}
   	tls {$HOME}/.local/share/shepherdr-tls/certificates/{$DOMAIN}.crt {$HOME}/.local/share/shepherdr-tls/certificates/{$DOMAIN}.key
   	redir / /shepherdr/ 302
   	reverse_proxy 127.0.0.1:7788 {
   		header_up -Tailscale-User-Login
   		header_up -Tailscale-User-Name
   		header_up -Tailscale-User-Profile-Pic
   		header_up X-Shepherdr-Front {$SHEPHERDR_FRONT_SECRET}
   		header_up X-Forwarded-For {remote_host}
		header_up X-Shepherdr-Client-Port {remote_port}
   	}
   }
   ```

   `~/.config/shepherdr-front/front.env`:

   ```sh
   DOMAIN=box.example.com
   HTTPS_PORT=7789
   ```

   A user unit, `~/.config/systemd/user/shepherdr-front.service`:

   ```ini
   [Unit]
   Description=Caddy HTTPS front for Shepherdr's web app on the tailnet address
   After=shepherdr.service network-online.target
   Wants=shepherdr.service

   [Service]
   EnvironmentFile=%h/.config/shepherdr-front/front.env
   Environment=PATH=/usr/local/bin:/usr/bin:/bin
   ExecStartPre=/bin/sh -c 'for i in $(seq 120); do tailscale ip -4 >/dev/null 2>&1 && [ -s %h/.local/state/shepherdr/service/front-secret ] && exit 0; sleep 1; done; echo "no tailnet IP or front secret after 120 s"; exit 1'
   TimeoutStartSec=150
   ExecStart=/bin/sh -c 'BIND=$(tailscale ip -4) SHEPHERDR_FRONT_SECRET=$(cat %h/.local/state/shepherdr/service/front-secret) exec caddy run --adapter caddyfile --config %h/.config/shepherdr-front/Caddyfile'
   Restart=always
   RestartSec=10
   MemoryMax=256M

   [Install]
   WantedBy=default.target
   ```

   Then `systemctl --user daemon-reload && systemctl --user enable --now shepherdr-front.service`. Run
   `loginctl enable-linger` once so it runs without a login session.

5. **Check:** `ss -ltnp | grep 7789` shows Caddy on the tailnet address only. Open
   `https://box.example.com:7789/shepherdr/` on your phone, on the tailnet. The service's log says why a request
   was refused.

To turn the front off: stop the Caddy unit, delete `front.json`, restart `shepherdr.service`.
