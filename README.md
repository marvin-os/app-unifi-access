# UniFi Access App for MarvinOS

Connect a [UniFi Access](https://ui.com/door-access) console (UDM Pro / UNVR
/ Cloud Key / EFG running the Access application) to MarvinOS: the
`unifi-access` skill — a dependency-free Node CLI
(`skills/unifi-access/unifi-access.js`) over the UniFi Access **developer
API** (`/api/v1/developer`, API v3.3.x) — plus a **declared data source** that
syncs users, visitors, credentials, doors and policies into the warehouse with
no code in the core repo.

Built for The Leucadia Club as the first install; generic so any organization
with a UniFi Access console can install it.

## What it covers

- **Skill (live API, agent-driven):** doors (with lock-relay and open/closed
  status), door groups and building → floor → door topology, devices (hubs,
  readers incl. Access Reader Pro / G3 Intercom), users (list / search / one
  with credentials and policies), user groups, visitors, access policies,
  schedules, holiday groups, NFC cards, Touch Passes, emergency
  (lockdown / evacuation) status, lock rules, webhook endpoints and **access
  events** (`logs` — who came through which door, granted / blocked, with
  which credential: NFC, PIN, face, Touch Pass, mobile, remote). Output
  `json | table | csv`, `--all` to walk every page.
- **Writes (gated behind `--allow-write`; physical-world actions also need
  `--confirm`):** unlock a door, set / reset a temporary lock rule
  (keep-locked, keep-unlocked, custom minutes…), set site-wide lockdown /
  evacuation, create / update users (incl. deactivate), replace a user's
  access policies, create visitors, generate and assign PIN codes. **No
  deletes, no device settings, no webhook CRUD, no face enrollment** (not a
  documented developer endpoint — see below).
- **Warehouse sync (declared source, scheduled snapshots):** see
  [What syncs to the warehouse](#what-syncs-to-the-warehouse).

Auth is a UniFi Access **API token** (created in the Access app) sent as
`Authorization: Bearer <token>`, saved as two connection fields —
`consoleHost` and `apiToken` — shared org-wide by default (one console per
organization). On the wire `mbx-proxy` injects the real header; the CLI sends
`Authorization: Bearer proxy-internal` and never handles a credential.

## Layout

The root of this repository is laid out exactly like an in-tree
`apps/<slug>/` directory in [`marvin-os/marvin`](https://github.com/marvin-os/marvin)
(see `apps/README.md` there for the contract):

```
app-manifest.json                          # app metadata (slug unifiaccess), one API_KEY auth method, dataSources[engine: declared]
skills/unifi-access/
├── SKILL.md                               # agent instructions (YAML frontmatter)
├── marvinos-manifest.json                 # setup.secrets + routes[] (Bearer {{secret}}) + requiredConnections
└── unifi-access.js                        # the CLI
connections/unifiaccess/
└── marvinos-connection.json               # connection recipe (api_key method: consoleHost / apiToken, test probe, guidance)
sources/unifiaccess/
└── marvinos-source.json                   # the declared data source (resources, paging)
```

Everything else (`scripts/`, `tests/`, `.github/`, `package.json`, this
README, `LICENSE`) is repo tooling and is not part of the app bundle.
`scripts/vendor/source-declaration-schema.js` is a verbatim copy of Apollo's
declaration validator (pinned to a core commit in its header) so the bundle
can be validated offline exactly as release ingestion validates it.

**Naming:** the declared-source validator requires *app slug == source ==
connectionProviderKey* and that identity may not contain a hyphen
(`^[a-z][a-z0-9]{0,62}$`), so the app / provider / source is **`unifiaccess`**
while the skill keeps the kebab-case name **`unifi-access`**.
`scripts/validate.js` carries that one mapping (`SKILL_FOR_SLUG`).

## Depends on

**marvin-os/marvin PR #6726 (declared data sources) must be merged and
deployed** before this app works end to end. It provides:

- release-time validation + storage of `sources/<source>/marvinos-source.json`
  and the generic `DeclaredAdapter` in data-ingestion that executes it (the
  warehouse sync);
- storing and serving an **external** bundle's connection recipe and
  `dataSources` from its release (without it the Connect form and the
  data-source catalog for a GitHub-registered app do not work).

Until then the repository validates and the skill files are correct, but
nothing syncs and the recipe is not served.

## Reachability — making the console's API visible to MarvinOS

This is the part that makes everything else work, and it is owned by the
org's network admin (for The Leucadia Club: John Z).

The UniFi Access developer API runs **on the console itself**, natively at
`https://<console-lan-ip>:12445/api/v1/developer/…`, with a **self-signed
certificate**, reachable only on the LAN. The MarvinOS warehouse worker and
the sandbox proxy can only reach a **public `https://` hostname on port 443
with a publicly trusted certificate** — the declared-source schema's host
pattern has no port, and the proxy reduces a host placeholder to its
hostname. So the connection takes a **`consoleHost`** field = a public
hostname that fronts the console's `:12445` API, and the base URL everywhere
is `https://{consoleHost}/api/v1/developer`.

There is **no pure-cloud path**: UniFi's official Site Manager API
(`api.ui.com`) covers sites, devices and network stats but does **not** expose
Access doors, users or logs, and UniFi Identity Enterprise is a separate paid
cloud product with its own API. One of the two options below is required.

### Option 1 — Cloudflare Tunnel (recommended)

No inbound firewall holes, real certificate handled by Cloudflare, the API
token stays the only authentication.

1. In Cloudflare Zero Trust → **Networks → Tunnels → Create a tunnel**
   (connector: `cloudflared`). Install `cloudflared` on an always-on machine
   on the console's LAN — the UDM Pro / UNVR itself works (community
   packages such as `unifi-os-cloudflared`; survives reboots once set as a
   service), or any small Linux box / Raspberry Pi / Docker host.
2. Add a **Public Hostname**: subdomain e.g. `access`, domain
   `<org-domain>` → `access.<org-domain>`. Service **type `HTTPS`**, URL
   `<console-lan-ip>:12445`. Under *Additional application settings → TLS*
   enable **No TLS Verify** (`noTLSVerify: true` in a config file) — the
   console's certificate is self-signed. Optionally set *Origin Server Name*
   to the console's IP/hostname.
   ```yaml
   # cloudflared config.yml equivalent
   ingress:
     - hostname: access.example.com
       service: https://192.168.1.1:12445
       originRequest:
         noTLSVerify: true
     - service: http_status:404
   ```
3. (Optional, recommended) Cloudflare WAF / Access rule: restrict
   `access.<org-domain>` to the MarvinOS egress IPs, or at least rate-limit.
   Do **not** put a Cloudflare Access login in front of it — the MarvinOS
   worker only sends the bearer token.
4. Test from outside the LAN:
   `curl -s https://access.<org-domain>/api/v1/developer/doors` → a JSON body
   with `"code":"CODE_AUTH_…"` (no token) is a pass — the hostname and
   certificate work. With a token (`-H 'Authorization: Bearer <token>'`) the
   same call returns `{"code":"SUCCESS","data":[…doors]}`.

### Option 2 — Direct exposure

1. DNS A record `access.<org-domain>` → the site's WAN IP.
2. Port-forward / NAT **443 → `<console-lan-ip>:12445`** on the gateway.
3. Upload a publicly trusted certificate for that hostname to the Access API
   server: `POST /api/v1/developer/api_server/certificates` (multipart
   `cert` + `key`; Let's Encrypt works) — otherwise MarvinOS refuses the
   self-signed certificate.
4. Firewall rule restricting the forward to the MarvinOS egress IPs.

This exposes the API to the internet guarded **only by the bearer token**
(and the firewall rule). Prefer Option 1.

### The hostname field

`consoleHost` is **hostname only** — the recipe regex rejects `https://`, any
port and any path; the CLI additionally refuses IP addresses. Example:
`access.leucadiaclub.com`.

## Connecting

1. Reachability above is in place (network admin).
2. In the UniFi Access app (console → Access, or unifi.ui.com → site →
   Access) as an owner/admin: **Settings → General → Advanced → API Token →
   Create**. Name it `MarvinOS`; tick the scopes. For reads + the warehouse
   sync: Users, Visitors, Devices/Locations/Doors, Access Policies,
   Credentials, System Logs (view). Add the edit scopes (and door
   unlock / lock rule / emergency) only if Marvin should be able to perform
   those writes on explicit request. Copy the token — shown once.
3. UniFi Access App page in MarvinOS → **Connect** → enter the console
   hostname and the token → Save → **Test** (`GET
   https://<consoleHost>/api/v1/developer/doors`, expects 200 + `SUCCESS`).

Test-failure meanings: TLS / timeout / connection refused ⇒ reachability not
in place; `401` or `CODE_AUTH_*` ⇒ token wrong, revoked or lacking the
Doors scope; `404` with HTML ⇒ the hostname is fronting something other than
the Access API (wrong origin port/service on the tunnel).

### API facts the bundle is built on

- Every response is an envelope `{code, msg, data, pagination?}`. **Errors
  are often HTTP 200 with a non-`SUCCESS` code** — the CLI always checks
  `code`; `CODE_AUTH_*` / permission codes (or a real 401/403) exit 4.
- Paginated lists (`/users`, `/visitors`, `/credentials/nfc_cards/tokens`,
  `/credentials/touch_passes`) take `page_num` (1-based) + `page_size` and
  answer `pagination{page_num, page_size, total}`. The other collections
  return the whole array in `data`. `/devices` returns an **array of arrays**
  (one per location) — the CLI flattens it.
- Access events are **`POST /system/logs`** (query `page_num`/`page_size`,
  JSON body `{topic, since, until, actor_id}`) → `data.hits[]`.
- Endpoint shapes follow Ubiquiti's `unifi_access_api_reference.pdf`
  (API v3.3.x). Nothing beyond the documented set is called.

## What syncs to the warehouse

The sync is **declared**, not coded: `sources/unifiaccess/marvinos-source.json`
tells the generic connector what to read. Base URL
`https://{fields.consoleHost}/api/v1/developer`, `Authorization: Bearer`
from the connection's `apiToken`, records at `/data` of every envelope,
`page_num` / `page_size=100` paging (no end marker — the worker stops on an
empty page), at most 2 requests in flight and 5 per second per console.

Declared sources get **scheduled snapshots only**. None of these endpoints
has a modified-since filter, so every resource is a **snapshot** (this
connection's rows are replaced on every run):

| Resource                  | Endpoint                          | Paging                    | Key     | Notes |
|---------------------------|-----------------------------------|---------------------------|---------|-------|
| `users`                   | `/users`                          | `page_num` / `page_size`  | `id`    | name, email, employee number, status, onboard time, NFC cards, PIN present, license plates, `access_policy_ids` |
| `visitors`                | `/visitors`                       | `page_num` / `page_size`  | `id`    | status, inviter, company, reason, start/end, resources, credentials |
| `nfc_cards`               | `/credentials/nfc_cards/tokens`   | `page_num` / `page_size`  | `token` | display id, status (assigned / pending / disable / loss), owner (user or visitor) |
| `touch_passes`            | `/credentials/touch_passes`       | `page_num` / `page_size`  | `id`    | Apple / Google Wallet passes: status, user, activation / expiry, bundles |
| `doors`                   | `/doors`                          | single request            | `id`    | name, full name (location path), floor, hub-bound, lock relay + position **at sync time** |
| `door_groups`             | `/door_groups`                    | single request            | `id`    | type access / building, member doors |
| `access_policies`         | `/access_policies`                | single request            | `id`    | resources (doors / door groups) × `schedule_id` |
| `access_policy_schedules` | `/access_policies/schedules`      | single request            | `id`    | weekly slots, holiday schedule, holiday group |
| `holiday_groups`          | `/access_policies/holiday_groups` | single request            | `id`    | holidays[] |
| `user_groups`             | `/user_groups`                    | single request            | `id`    | name, parent (`up_id`) |
| `webhook_endpoints`       | `/webhooks/endpoints`             | single request            | `id`    | name, URL, events[] (the `secret` field comes along — treat the table as sensitive) |

"Single request" resources are declared with `pagination: {style: link}`:
there is no `Link` header, so the worker reads exactly one page.

### Deliberately excluded (and why)

- **`/system/logs` — access events ("who came through which door").**
  The endpoint is **`POST` with a JSON body**; the declared engine is
  GET-only with a closed vocabulary (no `method`, no `body`), so it cannot be
  expressed. Today: live via `unifi-access logs --topic door_openings --since
  24h` (any window, any actor, `--all`). This is the **#1 follow-up** — it is
  the table people actually want. Two ways to get it: (a) core support for
  `method: POST` + a static `body` (and a `since`-style incremental param in
  the body) in declared sources, or (b) a scheduled MarvinOS workflow that
  calls the skill's `logs` command on a cadence and lands the rows in a
  warehouse table. Longer term, UniFi Access **webhooks** (`/webhooks/
  endpoints`, events such as `access.door.unlock`) can push events in real
  time once MarvinOS exposes a receiver for external apps.
- **`/devices`** — `data` is an array of arrays (one per location); the
  declared vocabulary can only point `recordsAt` at a flat array and the
  worker refuses a non-array page. Live via `unifi-access devices` (flattened
  with `locationIndex`).
- **`/doors/{id}/lock_rule`, `/doors/settings/emergency`, `/door_groups/
  topology`** — per-door / single-object / nested-tree reads, not
  collections; live via the skill (`lock-rule`, `emergency`, `topology`).
- **`/users/{id}/access_policies`** — effective policies per user would need
  a parent fan-out over every user on every run; `users.access_policy_ids` +
  `access_policies` + `user_groups` cover it for analysis.
- **`/users/search`, static resources (avatars, snapshots, videos), the
  CSV export `/system/logs/export`, NFC enrollment sessions, identity
  (UniFi Identity) assignments** — queries, binaries or workflow state, not
  tables.

### Other follow-ups

- **Face enrollment** — not a documented developer endpoint (v1); faces are
  enrolled in the Access app or by the user on an Access Reader Pro / G3
  Intercom. Not invented here; re-check when Ubiquiti documents it.
- **Webhook CRUD and NFC enrollment sessions** from the skill (documented
  endpoints, left out of v1 to keep the write surface small).
- **Device access-method settings** (`/devices/{id}/settings`) — read / write
  of NFC / PIN / face / wave toggles per reader.
- **Sub-directory / port fronting** — the proxy route and the declared host
  are hostname-only by design; if an org can only expose the API on a
  non-443 port, a reverse proxy (or the tunnel) must remap it to 443.

## Auth: API tokens

- Created in the UniFi Access app → **Settings → General → Advanced → API
  Token → Create** (older releases: Settings → System → Advanced). Scopes are
  chosen per token (users, visitors, devices / locations / doors, access
  policies, credentials, system logs, webhooks, …). Shown once; revoke from
  the same screen.
- Scopes bound everything: a read-only token makes every write fail with a
  permission code (exit 4) regardless of `--allow-write`.
- The recipe's test probe is `GET https://{consoleHost}/api/v1/developer/doors`
  expecting 200 (status-only — the recipe schema's `connectedAs` is a single
  JSON path and a door list has no "me").
- `consoleHost` is a **non-sensitive connection field** that is the host
  placeholder of both the skill route and the declared source (the
  WooCommerce `storeUrl` shape); `apiToken` is sensitive and vaulted as
  `unifiaccess-api-token`.

## GitHub-registered app

Like [`app-wordpress`](https://github.com/marvin-os/app-wordpress) and
[`app-manyco`](https://github.com/marvin-os/app-manyco), this repository
lives **outside** the core monorepo and is registered with MarvinOS from
GitHub. It contains no registry envelope — just the normal in-tree layout.

### Branches

| Branch        | MarvinOS environment |
|---------------|----------------------|
| `development` | development          |
| `staging`     | staging              |
| `production`  | production           |

The three branches are kept **identical** (same commit) until the registry
supports per-environment refs. Promote by fast-forwarding:
`git checkout staging && git merge --ff-only development`.

## Local development loop

Symlink this checkout into a core `marvin` checkout so the existing linters,
aggregate builders and seeders see it as a normal app:

```bash
cd /path/to/marvin
ln -s ../../app-unifi-access apps/unifiaccess   # adjust the relative path to where this repo lives
node scripts/connections/check-recipes.js        # recipe coverage
node scripts/build-apps-aggregate.js             # or whatever the current aggregate step is
```

Standalone checks (no core checkout needed):

```bash
npm run validate     # node scripts/validate.js — manifests, recipe, skill manifest, cross-file consistency,
                     #   and sources/unifiaccess/marvinos-source.json through the real (vendored) Apollo validator
npm test             # node --test — declaration rules, recipe regexes, bearer wiring, envelope handling,
                     #   paging, logs flattening, write gating (stubbed fetch)
node skills/unifi-access/unifi-access.js --help
node skills/unifi-access/unifi-access.js doors --host access.example.com   # needs the sandbox proxy for auth
```

To refresh the vendored validator after a core change: copy
`services/apollo-graphql/prisma/seeds/system-data/source-declaration-schema.js`
over `scripts/vendor/source-declaration-schema.js` (keep the header) and bump
the commit noted there.

## License

MIT — see [LICENSE](LICENSE).
