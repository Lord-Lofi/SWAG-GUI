# Setting up SWAG for SWAG Config GUI

This guide takes you from no SWAG to SWAG plus SWAG Config GUI, with trusted HTTPS certificates. After this, adding and changing sites happens in the GUI.

SWAG Config GUI manages SWAGs that are already running. It can't create them: its socket proxy is deliberately not allowed to create containers. So SWAG itself is set up once, with a compose file.

**Contents**
1. [Plan your setup](#1-plan-your-setup)
2. [DNS and certificates](#2-dns-and-certificates) ([Cloudflare](#cloudflare) or [Namecheap](#namecheap))
3. [Start SWAG](#3-start-swag)
4. [Set up SWAG Config GUI](#4-set-up-swag-config-gui)
5. [Put the GUI behind SWAG](#5-put-the-gui-behind-swag)
6. [Add your sites](#6-add-your-sites)

---

## 1. Plan your setup

### One SWAG or two?

| Setup | When it fits |
|---|---|
| **One SWAG** | Everything goes through one proxy. Simplest. Sites are kept private with Authelia/Authentik sign-in and allow lists. |
| **Two SWAGs: external and internal** (recommended when anything is exposed to the internet) | `swag-external` only serves what must be reachable from the internet (e.g. Plex). `swag-internal` serves everything else and is never port-forwarded. A mistake on the internal side can't expose anything, and the internet-facing proxy stays small. |
| **More than two** | Supported; for example a separate SWAG per network segment. Each gets its own id in `.env`. |

```
Internet ──► router :443 ──► EXTERNAL_IP:443  swag-external ──► plex
Home network ───────────────► INTERNAL_IP:443  swag-internal ──► dashboards, admin tools,
                                                                  SWAG Config GUI
```

### Same Docker host

Every SWAG that SWAG Config GUI manages must run **on the same Docker host as the GUI**: it edits each SWAG's `proxy-confs` folder through a volume and runs `nginx -t` through the local socket proxy. For a SWAG on another machine, run a separate copy of SWAG Config GUI on that machine. (Reaching other machines would mean exposing Docker's API and config folders over the network, which is a much bigger risk than it's worth.)

### Two IPs on one host

Only one program can listen on a given IP address and port. Two SWAGs (or SWAG plus Nginx Proxy Manager during a move) on one machine each need **their own LAN IP address on that machine**, both on port 443:

- Give the host a second address on your network (a static IP alias in your OS's network settings, outside your router's DHCP range).
- `EXTERNAL_IP` = the address your router forwards port 443 to.
- `INTERNAL_IP` = the other address. Point your internal names at it with local DNS (your router, Pi-hole or AdGuard Home: e.g. `*.yourdomain` → `INTERNAL_IP` inside your network).

With one SWAG, use the host's normal IP for both and delete the second service from the compose file.

---

## 2. DNS and certificates

SWAG gets a **wildcard certificate** (`*.yourdomain` and `yourdomain`) from Let's Encrypt by proving you control the domain through your DNS provider's API ("DNS validation"). Benefits: nothing has to be reachable from the internet for certificates, internal-only names get trusted certificates too, and new subdomains need no new certificate.

Each SWAG needs the provider's credentials in its own `config/dns-conf/<provider>.ini`. That file is created on SWAG's first start; you then fill it in. SWAG Config GUI never mounts this folder, so the GUI can't read your DNS credentials.

### Cloudflare

Cloudflare's DNS is free, and you can use it just for DNS (domain registered anywhere).

1. In Cloudflare: **My Profile → API Tokens → Create Token**, template **Edit zone DNS**. Under **Zone Resources** choose **Include → Specific zone → your domain**. Create it and copy the token (it's shown once).
   A token limited to one zone's DNS is much safer than the "Global API Key", which can change everything in your account.
2. In `.env` (next to the SWAG compose file): `DNSPLUGIN=cloudflare`.
3. After SWAG's first start (step 3), edit `swag-external/config/dns-conf/cloudflare.ini` (and the same file for `swag-internal`): comment out the two "global api key" lines and set
   ```ini
   dns_cloudflare_api_token = YOUR_TOKEN
   ```
   Then `chmod 600` the file.
4. **DNS records:** an `A` record for each name that should work from the internet (e.g. `plex`) pointing at your public IP, with the cloud **grey (DNS only)**. Cloudflare's terms don't allow streaming video through its proxy (orange cloud) on its free and paid self-serve plans, so Plex in particular must stay grey. Internal-only names don't need public records at all.

### Namecheap

Namecheap's API has requirements before it can be used:

- **Eligibility:** your account needs at least one of: 20+ domains, a $50+ balance, or $50+ spent in the last 2 years.
- **IP allow list:** you must add the **public IPv4 address** your server connects from (Profile → Tools → Business & Dev Tools → Namecheap API Access). If your home IP changes, certificate renewals fail until you update it.

If those don't suit you, you can keep the domain registered at Namecheap and move just its DNS to Cloudflare (free; set Cloudflare's nameservers in Namecheap), then follow the Cloudflare steps.

1. In Namecheap: enable **API Access**, add your public IPv4 to the allow list, and copy the API key.
2. In `.env`: `DNSPLUGIN=namecheap`. Namecheap can take a while to publish DNS changes; if validation fails with "no TXT record found", set `PROPAGATION=120` (seconds to wait) and restart.
3. After SWAG's first start, edit `config/dns-conf/namecheap.ini` for each SWAG:
   ```ini
   dns_namecheap_username=YOUR_NAMECHEAP_USERNAME
   dns_namecheap_api_key=YOUR_API_KEY
   ```
   Then `chmod 600` the file.
4. **DNS records:** an `A` record for each internet-facing name pointing at your public IP.

---

## 3. Start SWAG

1. Make a folder for SWAG on the server (not inside the SWAG-GUI repo), copy [`swag-compose.example.yml`](swag-compose.example.yml) into it as `docker-compose.yml`, and create a `.env` beside it:
   ```bash
   PUID=1000                # the user that should own SWAG's files (id -u)
   PGID=1000                # its group (id -g)
   TZ=America/Los_Angeles
   DOMAIN=yourdomain.com
   DNSPLUGIN=cloudflare     # or namecheap
   EMAIL=you@example.com    # optional: expiry warnings from Let's Encrypt
   EXTERNAL_IP=192.168.1.10
   INTERNAL_IP=192.168.1.11
   STAGING=true             # test certificates first
   ```
   Keep this `.env` out of git.
2. `docker compose up -d`. SWAG creates its config folders. It will fail to get a certificate the first time, because the DNS credentials aren't filled in yet.
3. Fill in `config/dns-conf/<provider>.ini` for each SWAG (step 2), then `docker compose restart`.
4. `docker compose logs -f swag-external` until you see **Server ready**. Same for `swag-internal`.
5. Set `STAGING=false` in `.env` and `docker compose up -d`. SWAG notices the change, replaces the test certificate with a real one, and the logs say **Server ready** again.

Leave `SWAG_AUTORELOAD` unset: SWAG Config GUI checks every change with `nginx -t` before reloading, and SWAG's auto-reload would load changes without that check.

---

## 4. Set up SWAG Config GUI

Follow the [README's Setup section](../README.md#setup), with these values:

- `FILE_UID` / `FILE_GID` = the same as SWAG's `PUID` / `PGID`.
- **Instances** in the GUI's `.env`, one block per SWAG:
  ```bash
  SWAG_INSTANCES=external,internal
  SWAG_EXTERNAL_CONTAINER=swag-external
  SWAG_EXTERNAL_CONFS_PATH=/mnt/swag-external/proxy-confs
  SWAG_EXTERNAL_LABEL=External (internet)
  SWAG_INTERNAL_CONTAINER=swag-internal
  SWAG_INTERNAL_CONFS_PATH=/mnt/swag-internal/proxy-confs
  SWAG_INTERNAL_LABEL=Internal (home)
  SWAG_CONTAINERS="swag-external swag-internal"
  ```
- In the GUI's `docker-compose.yml`, one volume line per SWAG, pointing at its `config/nginx/proxy-confs` folder:
  ```yaml
  - /path/to/swag/swag-external/config/nginx/proxy-confs:/mnt/swag-external/proxy-confs:rw
  - /path/to/swag/swag-internal/config/nginx/proxy-confs:/mnt/swag-internal/proxy-confs:rw
  ```
- So `swag-internal` can reach the GUI, add its network to the `swag-gui` service:
  ```yaml
  services:
    swag-gui:
      networks:
        - swag-gui-net
        - socket-proxy-net
        - proxy-internal       # add
  networks:
    proxy-internal:            # add
      external: true
  ```

Start it with `docker compose up -d`. Until step 5 is done, the GUI is only on the server's own `127.0.0.1:3000`. From your computer, reach it through SSH:

```bash
ssh -L 3000:127.0.0.1:3000 you@your-server
```

then open <http://localhost:3000>. Check the **Status** tab for each instance.

---

## 5. Put the GUI behind SWAG

The GUI has no login of its own; it relies on sign-in at the proxy. Set up Authelia or Authentik first (see [SWAG's documentation](https://docs.linuxserver.io/general/swag/)), then, in the GUI over the SSH tunnel:

1. Choose the **internal** instance → **+ Add host**.
2. Subdomain `swag-gui` (or any name), upstream `swag-gui`, port `3000`, **Sign-in required: Authelia** (or Authentik), **Who can connect: Local network only**.
3. **Create & Reload**, then open `https://swag-gui.yourdomain` from your home network.

Never add the GUI to the external SWAG.

---

## 6. Add your sites

- **SWAG behind a relay:** if the external SWAG sits behind a TCP passthrough that sends the PROXY protocol, set `SWAG_EXTERNAL_PROXY_PROTOCOL_FROM` in `.env` first (see "SWAG behind a relay" in the README), add the same lines to `site-confs/default.conf` by hand, and check the **Status** tab.
- **Internet-facing apps** (e.g. Plex): on the **external** instance. Put the app's container on the `proxy-external` network. Use **+ Add host**, or **Templates → Activate…** for apps linuxserver.io ships a template for (Plex has one). Plex has its own login, so sign-in **None** is normal there.
- **Everything else**: on the **internal** instance, with sign-in on.
- **Unknown names:** see "Unknown subdomains" in the README to drop requests for names you haven't set up.
- Keep SWAG updated: `docker compose pull && docker compose up -d` in the SWAG folder. The GUI's **Status** tab turns amber when an instance's image is over 30 days old.
