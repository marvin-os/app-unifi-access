---
name: unifi-access
description: "UniFi Access (Ubiquiti door access control) via the console's developer API — list doors with lock/open status, readers and hubs, users, visitors, access policies, schedules, NFC cards and Touch Passes; read access events (who came through which door, granted or blocked, with which credential); and, only when explicitly asked, unlock a door, set a temporary lock rule, trigger lockdown/evacuation, create users or visitors, assign policies or PINs. Use when the user asks about door access, who entered, which doors are unlocked/open, visitor passes, or wants a door opened / a person given access. Physical-world writes are confirm-first. Auth is injected by the proxy — no token handling needed."
user-invocable: true
metadata:
  {
    "openclaw":
      {
        "emoji": "🚪",
        "requires": { "bins": ["node"] },
        "install": [],
      },
  }
---

> **MarvinOS:** This skill runs inside the MarvinOS sandbox. Auth is injected
> on the wire by the `mbx-proxy` sidecar from the org's (or the user's own)
> UniFi Access connection: the vaulted `unifiaccess-api-token`.
> `unifi-access.js` sends `Authorization: Bearer proxy-internal` — a
> non-secret sentinel — and the proxy swaps in the real token on outbound
> HTTPS to the connected console hostname. The token never reaches the
> sandbox, by design.
>
> The console address is **not** a secret: it is the connection's
> `consoleHost` field — a **public HTTPS hostname that fronts the console's
> `:12445` Access API** (usually a Cloudflare Tunnel hostname such as
> `access.example.com`). `marvin-caps connections` lists the connected
> console with its base URL (`https://<consoleHost>/api/v1/developer`); pass
> the hostname as `--host access.example.com` or export `UNIFI_ACCESS_HOST`.
>
> Consequences you MUST internalise:
>
> - NEVER ask the user to paste their API token into chat, and never put a
>   token in a header, env var or file yourself — just run the commands below.
> - If there is no connection the proxy fails the request with HTTP **407**
>   whose JSON body has `errorCode: "missing_secret"` and a `remedy` carrying
>   the Connect link — that is the only real evidence of a missing connection.
>   The token is created in the UniFi Access app → Settings → General →
>   Advanced → **API Token** → Create (scopes are chosen there; it is shown
>   once); the user pastes it and the console hostname on the **UniFi Access
>   App page** in MarvinOS (Connect). `unifi-access.js` prints the
>   `X-MarvinOS-Proxy-Hint` header as `proxyHint`.
> - **Reachability is the usual failure.** The Access API lives only on the
>   LAN (`https://<console>:12445`, self-signed cert). MarvinOS can reach
>   only a public `https://` hostname on 443 with a valid certificate, so the
>   org must front the console with a **Cloudflare Tunnel** (recommended) or
>   direct exposure with a real certificate. UniFi's cloud Site Manager API
>   (`api.ui.com`) does **not** expose Access doors/users/logs — there is no
>   cloud-only path. A network error (exit 3: TLS/certificate, DNS,
>   connection refused, timeout) or a 404 with a non-JSON body means that
>   prerequisite is missing or mis-pointed — explain it and point the admin at
>   the app README's *Reachability* section; it is not a token problem.
> - UniFi Access answers **HTTP 200 with a non-`SUCCESS` `code`** for most
>   errors. The CLI checks the envelope: `CODE_AUTH_*` / permission codes
>   (or a real 401/403) mean the token is wrong, revoked or **lacks the scope**
>   for that call (scopes were picked when the token was created) → exit 4,
>   reconnect or add the scope. `CODE_PARAMS_INVALID`, `CODE_NOT_EXISTS` and
>   friends → exit 1 with the `msg` on stderr.
> - To find out whether it works: **just run `doors`.**

# unifi-access

Read and manage a UniFi Access console from the sandbox. The CLI is
dependency-free and runs with `node` from this skill's directory (the `dir:`
that `marvin-caps skills` prints for `unifi-access`):

```bash
node unifi-access.js <command> [args] --host <consoleHost> [--flags]
node unifi-access.js --help
```

## When to use

✅ "Which doors are unlocked right now?", "is the back door open?", "who came
in through the front door this morning?", "show me blocked access attempts in
the last 24 hours", "does Ada have access to the warehouse?", "list visitors
expected today", "what access policies exist?", "which NFC cards are
unassigned?", "unlock the loading-dock door" / "put the lobby on keep-unlock
for 30 minutes" / "lock everything down" (physical writes — see Safety),
"create a user for the new hire and give them the Staff policy", "create a
visitor pass for tomorrow 9–5".

❌ UniFi Network (Wi-Fi, switches, clients), UniFi Protect cameras, UniFi
Identity Enterprise (separate cloud product), face enrollment (no documented
developer endpoint — done in the Access app or by the user on a reader),
deleting anything (no delete commands by design), device settings changes,
webhook creation (read-only here), Touch Pass purchases.

## Workflow

1. **Confirm the console.** `node unifi-access.js doors --host <host>
   --format table` returns every door with `lockRelay` (`lock|unlock`) and
   `position` (`open|close`). This is also the recipe's test probe.
2. **Find a door / person.** `doors`, `door-groups`, `topology` give door ids
   and the building → floor → door layout; `users --search "ada"` finds a
   person (name, email, employee number); `user <id>` shows their
   credentials and assigned policies; `user-policies <id>` resolves what
   they can open (policies → doors/door groups × schedule).
3. **Who came through.** `logs --topic door_openings --since 24h --format
   table` lists access events newest first with `timestamp`, `type`,
   `result` (`GRANTED|BLOCKED`), `actor`, `door`, `credential`
   (`NFC|PIN|FACE|TOUCH_PASS|MOBILE|REMOTE…`) and `message`. `--since` /
   `--until` take ISO 8601, unix seconds or a relative window (`30m`, `2h`,
   `24h`, `7d`); `--actor <userId>` narrows to one person; `--topic all`
   also includes admin activity, device events and updates. `--all` walks
   every page (default 25 per page, max 100) — bound it with `--since`.
4. **Credentials.** `nfc-cards` (status `assigned|pending|disable|loss`,
   owner), `touch-passes` (Apple/Google Wallet passes and their user).
5. **Policies / schedules.** `access-policies`, `access-policy <id>`,
   `schedules`, `holiday-groups`, `user-groups`.
6. **Times.** The API uses unix seconds; summarised output converts them to
   UTC ISO (`…Z`). Log `timestamp`s are ISO as delivered by the console.
   Convert to the user's zone when you quote them.

## Commands

```bash
# Doors / spaces / devices
node unifi-access.js doors --host access.example.com [--format table|csv]
node unifi-access.js door <doorId> --host access.example.com
node unifi-access.js door-groups --host access.example.com
node unifi-access.js topology --host access.example.com --format table
node unifi-access.js devices --host access.example.com --format table        # hubs, readers, intercoms (flattened)
node unifi-access.js emergency --host access.example.com                     # lockdown / evacuation status
node unifi-access.js lock-rule <doorId> --host access.example.com            # current temporary lock rule
node unifi-access.js webhooks --host access.example.com

# People / policies / credentials
node unifi-access.js users --host access.example.com [--search "ada"] [--status ACTIVE] [--page 1] [--page-size 25] [--all] [--format table]
node unifi-access.js user <userId> --host access.example.com
node unifi-access.js user-policies <userId> --host access.example.com [--only-direct]
node unifi-access.js user-groups --host access.example.com
node unifi-access.js visitors --host access.example.com [--search "..."] [--all] [--format table]
node unifi-access.js visitor <visitorId> --host access.example.com
node unifi-access.js access-policies --host access.example.com --format table
node unifi-access.js access-policy <policyId> --host access.example.com
node unifi-access.js schedules --host access.example.com
node unifi-access.js holiday-groups --host access.example.com
node unifi-access.js nfc-cards --host access.example.com [--all] [--format table]
node unifi-access.js touch-passes --host access.example.com [--status ACTIVE] [--all]

# Access events
node unifi-access.js logs --host access.example.com --topic door_openings --since 24h --format table
node unifi-access.js logs --host access.example.com --topic all --since 2026-12-20T00:00:00Z --until 2026-12-21T00:00:00Z --all --format csv
node unifi-access.js logs --host access.example.com --actor <userId> --since 7d

# Writes — only on an explicit user request, always with --allow-write
node unifi-access.js unlock <doorId> --host access.example.com --allow-write --confirm
node unifi-access.js lock-rule set <doorId> --type keep_unlock --host access.example.com --allow-write --confirm
node unifi-access.js lock-rule set <doorId> --type custom --minutes 30 --host access.example.com --allow-write --confirm
node unifi-access.js lock-rule set <doorId> --type reset --host access.example.com --allow-write --confirm
node unifi-access.js emergency set --lockdown on --evacuation off --host access.example.com --allow-write --confirm
node unifi-access.js create-user --first Ada --last Lovelace --email ada@example.com [--employee-number 42] [--group <userGroupId>] --host access.example.com --allow-write
node unifi-access.js update-user <userId> --status DEACTIVATED --host access.example.com --allow-write
node unifi-access.js assign-policies <userId> --policy <policyId> [--policy <policyId>] --host access.example.com --allow-write
node unifi-access.js create-visitor --first Bob --last Guest --start 2026-12-24T09:00:00-08:00 --end 2026-12-24T17:00:00-08:00 \
     --reason Business [--company Acme] [--door <doorId>] [--door-group <groupId>] --host access.example.com --allow-write
node unifi-access.js generate-pin --host access.example.com --allow-write
node unifi-access.js assign-pin <userId> --pin 482913 --host access.example.com --allow-write
```

Flags: `--json` prints the raw API envelope instead of the summarised shape
(use it when a field you need is not in the summary); `--compact` single-line
JSON; `--format table|csv` for list commands; `--all` walks every page of
the paginated lists (`users`, `visitors`, `nfc-cards`, `touch-passes`,
`logs`).

Exit codes: `0` ok · `1` API error (non-`SUCCESS` envelope or HTTP 4xx/5xx)
· `2` usage · `3` network (almost always the reachability prerequisite) ·
`4` auth (401/403/407 or `CODE_AUTH_*` → Connect on the App page, or the
token lacks the scope) · `5` refused write · `6` rate limited.

## Safety — writes

1. **Never run a write without the user's explicit ask.** The CLI refuses
   every write (exit 5) unless `--allow-write` is given; only add it when the
   user asked for exactly that change, after telling them what you will send.
   The CLI prints the exact payload under `sent` — echo it back.
2. **`unlock`, `lock-rule set` and `emergency set` move real doors.** They
   additionally require `--confirm`. Before passing it: name the door (from
   `doors`), say what will happen ("momentary unlock of *Loading Dock*",
   "*Lobby* stays unlocked for 30 minutes", "site-wide lockdown — every door
   locked until cleared") and get a clear yes from the user **in this
   conversation**. Never unlock on a vague request, never on behalf of
   someone who is not the user, and never loop unlocks.
3. **Lockdown / evacuation are site-wide.** `emergency set` applies to every
   door. Clearing it is `emergency set --lockdown off --evacuation off`
   (also gated). Treat a request to lock down as a security incident: do it
   when asked, then tell the user how to clear it.
4. **`assign-policies` replaces** the user's directly assigned policies
   (the API semantics are "set", not "add"). Run `user-policies <id>
   --only-direct` first and include the existing ids the user wants to keep.
5. **Users / visitors.** `create-user` creates an `ACTIVE` user with no
   credentials — access comes from policies (`assign-policies`) or group
   membership (`--group`). Deactivate instead of delete (`update-user <id>
   --status DEACTIVATED`); there are no delete commands.
6. **PINs** are credentials: `generate-pin` returns the PIN in the output —
   give it to the user once and do not repeat it in summaries; `assign-pin`
   prints it masked.

## Notes

- `--host` is the connection's Console hostname: `access.example.com`.
  `https://` and a trailing `/` are tolerated; `http://`, ports (`:12445`),
  paths and IP addresses are refused — the console must be fronted by a
  public hostname.
- `/devices` returns an array of arrays (one per location); the CLI flattens
  it and adds `locationIndex`.
- Paginated lists (`users`, `visitors`, `nfc-cards`, `touch-passes`, `logs`)
  answer `pagination{page_num, page_size, total}`; the summarised JSON
  carries `page`, `pageSize`, `total`, `totalPages`. The other collections
  (`doors`, `door-groups`, `access-policies`, `schedules`, …) are returned
  whole.
- `logs` is a `POST` on the wire (`/system/logs` takes a JSON body) but is
  read-only — no `--allow-write` needed.
- Face enrollment, device settings, webhook CRUD, NFC enrollment sessions,
  deletes and Touch Pass purchases are intentionally not exposed.
- This same connection also feeds the warehouse sync (users, visitors, NFC
  cards, Touch Passes, doors, door groups, access policies, schedules,
  holiday groups, user groups, webhook endpoints). **Access events are not
  synced** (the declared engine is GET-only and `/system/logs` is POST) —
  answer "who came through" questions live with `logs`; historical / bulk
  questions about people, credentials and policies are better answered from
  the warehouse.
- Output is JSON by default so it can be piped into further processing.
