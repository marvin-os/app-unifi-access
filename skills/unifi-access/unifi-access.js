#!/usr/bin/env node
"use strict";

/**
 * unifi-access.js — minimal UniFi Access developer API CLI
 * (https://<consoleHost>/api/v1/developer).
 *
 * Zero npm dependencies; uses Node's global `fetch` (Node 18+). Inside the
 * MarvinOS sandbox `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY` route every request
 * through the mbx-proxy sidecar, which swaps the
 * `Authorization: Bearer proxy-internal` sentinel for the real
 * `Bearer <token>` from the vaulted unifiaccess-api-token. This script never
 * sees or stores a credential — do not add credential handling here.
 *
 * The console hostname is NOT a secret: pass it as --host <hostname> or set
 * UNIFI_ACCESS_HOST (it is the connection's consoleHost field — the public
 * HTTPS hostname that fronts the console's :12445 API, e.g. a Cloudflare
 * Tunnel hostname; `marvin-caps connections` prints it with the base URL).
 *
 * API facts this script leans on (UniFi Access API reference, v3.3.x):
 *   - every response is an envelope {code, msg, data, pagination?}; errors
 *     are OFTEN HTTP 200 with a non-"SUCCESS" code (CODE_AUTH_*,
 *     CODE_PARAMS_INVALID, CODE_NOT_EXISTS, …) — `code` is always checked;
 *   - paginated lists use page_num (1-based) + page_size and answer
 *     pagination{page_num, page_size, total}; most collection endpoints are
 *     not paginated and return the whole array in data;
 *   - GET /devices returns an array of arrays (one per location) — flattened;
 *   - access events are POST /system/logs with a JSON body
 *     {topic, since, until, actor_id} and query page_num/page_size, answering
 *     data.hits[] (Elasticsearch-style records) — read-only despite the verb.
 *
 * Usage: node unifi-access.js <command> [args] [--flags]   (see --help)
 */

const pkg = { name: "MarvinOS-UniFiAccess", version: "0.1.0" };

const AUTH_SENTINEL = "Bearer proxy-internal";
const API_PATH = "/api/v1/developer";
const DEFAULT_PAGE_SIZE = 25;
const MAX_PAGE_SIZE = 100;
const LOG_TOPICS = ["all", "critical", "door_openings", "updates", "device_events", "admin_activity", "visitor"];
const LOCK_RULE_TYPES = ["keep_lock", "keep_unlock", "custom", "reset", "lock_early", "lock_now"];
const USER_STATUSES = ["ACTIVE", "DEACTIVATED"];
const VISIT_REASONS = ["Interview", "Business", "Cooperation", "Others"];
const CONFIRM_COMMANDS = ["unlock", "lock-rule set", "emergency set"];

const HELP = `unifi-access — UniFi Access developer API CLI (auth injected by mbx-proxy)

Usage: node unifi-access.js <command> [args] --host <consoleHost> [--flags]

Doors / spaces / devices
  doors                                      All doors with lock relay + position status (not paginated)
  door <id>                                  One door
  door-groups                                Door groups (access | building) and their doors
  topology                                   Building → floor → door topology
  devices                                    Hubs, readers, intercoms — flattened across locations
  emergency                                  Site-wide lockdown / evacuation status
  lock-rule <doorId>                         A door's temporary lock rule
  webhooks                                   Registered webhook endpoints

People / policies / credentials
  users [--search "..."] [--status ACTIVE|PENDING|DEACTIVATED] [--page 1] [--page-size 25] [--all]
        [--expand access_policy,touch_pass] [--format table|csv]
  user <id>                                  One user with credentials + assigned policies
  user-policies <id> [--only-direct]         Access policies assigned to a user (direct + via groups)
  user-groups                                User groups
  visitors [--search "..."] [--page 1] [--page-size 25] [--all] [--format table|csv]
  visitor <id>
  access-policies [--format table|csv]       Access policies (doors/door groups × schedule)
  access-policy <id>
  schedules                                  Access schedules
  holiday-groups                             Holiday groups
  nfc-cards [--page 1] [--page-size 25] [--all] [--format table|csv]
  touch-passes [--status ACTIVE|PENDING|SUSPENDED|INACTIVE|EXPIRED] [--page 1] [--page-size 25] [--all]

Access events
  logs [--topic all|door_openings|updates|device_events|admin_activity|visitor|critical]
       [--since <ISO | unix s | relative 30m,2h,24h,7d>] [--until <same>] [--actor <userId>]
       [--page 1] [--page-size 25] [--all] [--format table|csv]
                                             Who came through which door, granted/blocked, by which credential

Writes — only on an explicit user request, always with --allow-write
  unlock <doorId> --allow-write --confirm                Momentary remote unlock (physical-world action)
  lock-rule set <doorId> --type keep_lock|keep_unlock|custom|reset|lock_early|lock_now [--minutes N]
           --allow-write --confirm                       Temporary lock rule (custom needs --minutes)
  emergency set --lockdown on|off --evacuation on|off --allow-write --confirm
                                                         Site-wide lockdown / evacuation
  create-user --first "..." --last "..." [--email ...] [--employee-number ...] [--onboard ISO]
           [--group <userGroupId>] --allow-write
  update-user <id> [--first ...] [--last ...] [--email ...] [--employee-number ...] [--status ACTIVE|DEACTIVATED]
           --allow-write
  assign-policies <userId> --policy <id> [--policy <id> …] --allow-write
                                                         REPLACES the user's directly assigned policies
  create-visitor --first "..." --last "..." --start <ISO|unix> --end <ISO|unix> [--reason Business]
           [--email ...] [--phone ...] [--company ...] [--remarks ...] [--door <id> …] [--door-group <id> …]
           --allow-write
  generate-pin --allow-write                             Generate a fresh random PIN (assign it with assign-pin)
  assign-pin <userId> --pin <digits> --allow-write       Assign a PIN code to a user

Conventions
  --host       the connection's Console hostname (public HTTPS hostname fronting the console's :12445 API,
               e.g. access.example.com); or set UNIFI_ACCESS_HOST. https:// and a trailing slash are tolerated;
               ports, paths and http:// are refused.
  --json       print the raw API envelope instead of the summarised shape
  --compact    print compact JSON (default is pretty-printed)
  --format     json (default) | table | csv — for list commands
  --all        walk every page (paginated lists only; max 100 per page)
  --allow-write  required for every write; only pass it when the user explicitly asked for that change
  --confirm    additionally required for unlock, lock-rule set and emergency set (physical-world actions)

Exit codes
  0 ok · 1 API error (non-SUCCESS envelope code or HTTP 4xx/5xx) · 2 usage error · 3 network error ·
  4 auth (401/403/407 or CODE_AUTH_*: connect, fix the token or add the scope) ·
  5 refused write (missing --allow-write / --confirm) · 6 rate limited (429)

Examples
  node unifi-access.js doors --host access.example.com --format table
  node unifi-access.js logs --host access.example.com --topic door_openings --since 24h --format table
  node unifi-access.js users --host access.example.com --search "smith" --all --format csv
  node unifi-access.js user-policies 7a1c… --host access.example.com
  node unifi-access.js unlock 3f2e… --host access.example.com --allow-write --confirm
  node unifi-access.js lock-rule set 3f2e… --type custom --minutes 30 --host access.example.com --allow-write --confirm
  node unifi-access.js create-user --first Ada --last Lovelace --email ada@example.com --host access.example.com --allow-write
`;

// ---------------------------------------------------------------------------
// arg parsing
// ---------------------------------------------------------------------------

const BOOLEAN_FLAGS = new Set(["allow-write", "confirm", "json", "compact", "all", "only-direct", "help", "h"]);
const REPEATABLE_FLAGS = new Set(["policy", "door", "door-group"]);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  const push = (key, value) => {
    if (REPEATABLE_FLAGS.has(key)) {
      if (!Array.isArray(flags[key])) flags[key] = [];
      flags[key].push(value);
    } else {
      flags[key] = value;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    const m = /^--([a-zA-Z][a-zA-Z0-9-]*)(?:=(.*))?$/.exec(a);
    if (!m) {
      positional.push(a);
      continue;
    }
    const key = m[1];
    if (m[2] !== undefined) {
      push(key, m[2]);
    } else if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
    } else if (i + 1 < argv.length && !/^--[a-zA-Z]/.test(argv[i + 1])) {
      push(key, argv[++i]);
    } else {
      flags[key] = true;
    }
  }
  return { positional, flags };
}

function fail(msg, code = 2) {
  process.stderr.write(`unifi-access: ${msg}\n`);
  process.exit(code);
}

function note(msg) {
  process.stderr.write(`unifi-access: ${msg}\n`);
}

function str(v) {
  return v === undefined || v === true ? undefined : String(v);
}

function int(v, label, fallback) {
  if (v === undefined || v === true) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n)) fail(`${label} must be an integer`);
  return n;
}

function requireId(v, label = "id") {
  if (v === undefined || String(v).trim() === "" || /[\s/?#]/.test(String(v))) fail(`missing or invalid <${label}>`);
  return String(v).trim();
}

// ---------------------------------------------------------------------------
// pure helpers (exported for tests)
// ---------------------------------------------------------------------------

const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/**
 * Normalise a connection consoleHost into a bare lower-case hostname: strips
 * a leading https:// and trailing slashes. Throws on http://, a port, a
 * path, a bare IP-less single label or anything that is not a hostname —
 * MarvinOS can only reach a public https:// hostname on 443.
 */
function normaliseHost(input) {
  if (input === undefined || input === null || String(input).trim() === "") throw new Error("host is required (--host <consoleHost> or UNIFI_ACCESS_HOST)");
  let s = String(input).trim();
  if (/^http:\/\//i.test(s)) throw new Error("http:// is not supported — the console must be fronted by a public https:// hostname (Cloudflare Tunnel recommended)");
  s = s.replace(/^https:\/\//i, "").replace(/\/+$/g, "").toLowerCase().replace(/\.$/, "");
  if (/:\d+$/.test(s)) throw new Error(`"${input}" carries a port — MarvinOS only reaches port 443; front the console's :12445 API with a public hostname (see README)`);
  if (/[/?#]/.test(s)) throw new Error(`"${input}" carries a path — pass the hostname only (e.g. access.example.com)`);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) throw new Error(`"${input}" is an IP address — the console must be fronted by a public hostname with a valid certificate`);
  if (!HOST_RE.test(s)) throw new Error(`"${input}" is not a usable console hostname (expected e.g. access.example.com)`);
  return s;
}

/** "https://host/api/v1/developer" for a (raw) consoleHost. */
function apiBase(host) {
  return `https://${normaliseHost(host)}${API_PATH}`;
}

/**
 * Check a UniFi Access envelope. Returns {ok, code, msg}. Errors are often
 * HTTP 200 with a non-SUCCESS code; treat anything that is not literally
 * "SUCCESS" as a failure. Auth codes (CODE_AUTH_*, CODE_ACCESS_TOKEN_*,
 * CODE_UNAUTHORIZED, CODE_NO_PERMISSION, CODE_OPERATION_FORBIDDEN) are
 * classified as auth problems.
 */
function classifyEnvelope(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, code: "NOT_AN_ENVELOPE", msg: "response is not a {code, msg, data} envelope", auth: false };
  const code = body.code === undefined ? undefined : String(body.code);
  if (code === "SUCCESS") return { ok: true, code, msg: body.msg, auth: false };
  const auth = /^CODE_(AUTH|ACCESS_TOKEN|UNAUTHORIZED|NO_PERMISSION|OPERATION_FORBIDDEN|PERMISSION)/.test(code || "");
  return { ok: false, code: code || "MISSING_CODE", msg: body.msg, auth };
}

/** GET /devices answers an array of arrays (one per location) — flatten it. */
function flattenDevices(data) {
  if (!Array.isArray(data)) return [];
  const out = [];
  data.forEach((entry, i) => {
    if (Array.isArray(entry)) {
      for (const d of entry) if (d && typeof d === "object") out.push({ ...d, locationIndex: i });
    } else if (entry && typeof entry === "object") {
      out.push(entry);
    }
  });
  return out;
}

/**
 * Parse a --since / --until value into unix seconds: ISO 8601 date-time,
 * unix seconds (10 digits) / milliseconds (13 digits), or a relative window
 * such as 30m, 2h, 24h, 7d (meaning "now minus that"). `now` is injectable
 * for tests.
 */
function parseTime(value, { now = Date.now() } = {}) {
  if (value === undefined || value === true || String(value).trim() === "") return undefined;
  const s = String(value).trim();
  const rel = /^(\d+)\s*([smhdw])$/i.exec(s);
  if (rel) {
    const n = Number(rel[1]);
    const unit = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }[rel[2].toLowerCase()];
    return Math.floor(now / 1000) - n * unit;
  }
  if (/^\d{13}$/.test(s)) return Math.floor(Number(s) / 1000);
  if (/^\d{1,10}$/.test(s)) return Number(s);
  const t = new Date(s).getTime();
  if (Number.isNaN(t)) throw new Error(`"${value}" is not a time — use ISO 8601, unix seconds or a relative window like 24h / 7d`);
  return Math.floor(t / 1000);
}

/** Body + query for POST /system/logs from CLI flags. */
function buildLogsRequest(flags, { now = Date.now() } = {}) {
  const topic = str(flags.topic) || "all";
  if (!LOG_TOPICS.includes(topic)) throw new Error(`--topic must be one of ${LOG_TOPICS.join(", ")}`);
  const body = { topic };
  const since = parseTime(flags.since, { now });
  const until = parseTime(flags.until, { now });
  if (since !== undefined) body.since = since;
  if (until !== undefined) body.until = until;
  if (since !== undefined && until !== undefined && until < since) throw new Error("--until must not be before --since");
  const actor = str(flags.actor);
  if (actor !== undefined) body.actor_id = actor;
  return body;
}

function unixToIso(v) {
  if (v === undefined || v === null || v === "" || v === 0) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return new Date((n > 1e12 ? n : n * 1000)).toISOString();
}

/**
 * Flatten one /system/logs hit into a tidy row: timestamp, event type,
 * result, display message, actor name/type, door name(s), credential
 * provider, log id.
 */
function summariseLogHit(hit) {
  const src = (hit && hit._source) || {};
  const ev = src.event || {};
  const actor = src.actor || {};
  const targets = Array.isArray(src.target) ? src.target : [];
  const auth = src.authentication || {};
  const doors = targets.filter((t) => t && /door/i.test(String(t.type || ""))).map((t) => t.display_name || t.alternate_name || t.id);
  const devices = targets.filter((t) => t && /^(UA|UAH|UDA|device|reader|hub)/i.test(String(t.type || ""))).map((t) => t.display_name || t.alternate_name || t.id);
  return {
    timestamp: hit && hit["@timestamp"],
    type: ev.type,
    result: ev.result,
    message: ev.display_message,
    reason: ev.reason || undefined,
    actor: actor.display_name || actor.alternate_name || undefined,
    actorType: actor.type || undefined,
    actorId: actor.id || undefined,
    door: doors.length ? doors.join(" | ") : undefined,
    device: devices.length ? devices.join(" | ") : undefined,
    credential: auth.credential_provider || undefined,
    id: hit && hit._id,
  };
}

function summariseDoor(d) {
  return {
    id: d.id,
    name: d.name,
    fullName: d.full_name,
    floorId: d.floor_id,
    type: d.type,
    boundToHub: d.is_bind_hub,
    lockRelay: d.door_lock_relay_status,
    position: d.door_position_status,
  };
}

function summariseUser(u) {
  return {
    id: u.id,
    firstName: u.first_name,
    lastName: u.last_name,
    fullName: u.full_name || [u.first_name, u.last_name].filter(Boolean).join(" ") || undefined,
    email: u.user_email,
    emailStatus: u.email_status,
    employeeNumber: u.employee_number,
    status: u.status,
    onboarded: unixToIso(u.onboard_time),
    nfcCards: Array.isArray(u.nfc_cards) ? u.nfc_cards.length : undefined,
    pin: u.pin_code ? true : u.pin_code === null ? false : undefined,
    licensePlates: Array.isArray(u.license_plates) ? u.license_plates.length : undefined,
    touchPass: u.touch_pass ? u.touch_pass.status || true : undefined,
    policyIds: u.access_policy_ids,
    policies: Array.isArray(u.access_policies) ? u.access_policies.map((p) => p.name || p.id) : undefined,
  };
}

function summariseVisitor(v) {
  return {
    id: v.id,
    firstName: v.first_name,
    lastName: v.last_name,
    status: v.status,
    inviter: v.inviter_name,
    email: v.email,
    phone: v.mobile_phone,
    company: v.visitor_company,
    reason: v.visit_reason,
    start: unixToIso(v.start_time),
    end: unixToIso(v.end_time),
    resources: Array.isArray(v.resources) ? v.resources.map((r) => r.name || r.id) : undefined,
    nfcCards: Array.isArray(v.nfc_cards) ? v.nfc_cards.length : undefined,
    pin: v.pin_code ? true : v.pin_code === null ? false : undefined,
    remarks: v.remarks || undefined,
  };
}

function summarisePolicy(p) {
  return {
    id: p.id,
    name: p.name,
    scheduleId: p.schedule_id,
    resources: Array.isArray(p.resources) ? p.resources.map((r) => `${r.type || "?"}:${r.name || r.id}`) : undefined,
  };
}

function summariseNfcCard(c) {
  const owner = c.user || {};
  return {
    token: c.token,
    displayId: c.display_id,
    status: c.status,
    alias: c.alias,
    cardType: c.card_type,
    userId: c.user_id,
    userType: c.user_type,
    user: owner.name || [owner.first_name, owner.last_name].filter(Boolean).join(" ") || undefined,
  };
}

function summariseTouchPass(t) {
  return {
    id: t.id,
    cardId: t.card_id,
    cardName: t.card_name,
    status: t.status,
    userId: t.user_id,
    user: t.user_name,
    email: t.user_email,
    userStatus: t.user_status,
    lastActivity: t.last_activity,
    bundles: Array.isArray(t.bundles) ? t.bundles.map((b) => `${b.source || "?"}:${b.bundle_status || "?"}`) : undefined,
  };
}

function summariseDevice(d) {
  return { id: d.id, name: d.name, alias: d.alias, type: d.type, locationIndex: d.locationIndex, locationId: d.location_id, isOnline: d.is_online, firmware: d.firmware || d.version };
}

/**
 * Body for POST /users and PUT /users/{id} from CLI flags. Only fields that
 * were given are sent. Throws on an unknown status or a bad onboard time.
 */
function buildUserPayload(flags, { create = false, now = Date.now() } = {}) {
  const body = {};
  if (flags.first !== undefined) body.first_name = String(flags.first);
  if (flags.last !== undefined) body.last_name = String(flags.last);
  if (flags.email !== undefined) body.user_email = String(flags.email);
  if (flags["employee-number"] !== undefined) body.employee_number = String(flags["employee-number"]);
  if (flags.onboard !== undefined) body.onboard_time = parseTime(flags.onboard, { now });
  if (flags.status !== undefined) {
    if (create) throw new Error("--status is only valid for update-user");
    const status = String(flags.status).toUpperCase();
    if (!USER_STATUSES.includes(status)) throw new Error(`--status must be one of ${USER_STATUSES.join(", ")}`);
    body.status = status;
  }
  if (create && (!body.first_name || !body.last_name)) throw new Error("--first and --last are required to create a user");
  if (Object.keys(body).length === 0) throw new Error("nothing to send — pass at least one of --first, --last, --email, --employee-number, --status");
  return body;
}

/** Body for POST /visitors from CLI flags. */
function buildVisitorPayload(flags, { now = Date.now() } = {}) {
  if (!str(flags.first) || !str(flags.last)) throw new Error("--first and --last are required to create a visitor");
  const start = parseTime(flags.start, { now });
  const end = parseTime(flags.end, { now });
  if (start === undefined || end === undefined) throw new Error("--start and --end are required (ISO 8601 or unix seconds)");
  if (end <= start) throw new Error("--end must be after --start");
  const reason = str(flags.reason) || "Others";
  if (!VISIT_REASONS.includes(reason)) throw new Error(`--reason must be one of ${VISIT_REASONS.join(", ")}`);
  const body = { first_name: String(flags.first), last_name: String(flags.last), start_time: start, end_time: end, visit_reason: reason };
  if (flags.email !== undefined) body.email = String(flags.email);
  if (flags.phone !== undefined) body.mobile_phone = String(flags.phone);
  if (flags.company !== undefined) body.visitor_company = String(flags.company);
  if (flags.remarks !== undefined) body.remarks = String(flags.remarks);
  const resources = [];
  for (const id of asList(flags.door)) resources.push({ id, type: "door" });
  for (const id of asList(flags["door-group"])) resources.push({ id, type: "door_group" });
  if (resources.length) body.resources = resources;
  return body;
}

/** Body for PUT /doors/{id}/lock_rule from CLI flags. */
function buildLockRulePayload(flags) {
  const type = str(flags.type);
  if (!type || !LOCK_RULE_TYPES.includes(type)) throw new Error(`--type must be one of ${LOCK_RULE_TYPES.join(", ")}`);
  const body = { type };
  if (flags.minutes !== undefined) {
    const n = Number(flags.minutes);
    if (!Number.isInteger(n) || n <= 0) throw new Error("--minutes must be a positive integer");
    body.interval = n;
  }
  if (type === "custom" && body.interval === undefined) throw new Error("--type custom needs --minutes <N>");
  if (type !== "custom" && body.interval !== undefined) throw new Error("--minutes is only valid with --type custom");
  return body;
}

/** Body for PUT /doors/settings/emergency from CLI flags (both flags required). */
function buildEmergencyPayload(flags) {
  const parse = (v, label) => {
    const s = str(v);
    if (s === undefined) throw new Error(`${label} on|off is required`);
    if (/^(on|true|1|yes)$/i.test(s)) return true;
    if (/^(off|false|0|no)$/i.test(s)) return false;
    throw new Error(`${label} must be on or off`);
  };
  const lockdown = parse(flags.lockdown, "--lockdown");
  const evacuation = parse(flags.evacuation, "--evacuation");
  if (lockdown && evacuation) throw new Error("lockdown and evacuation cannot both be on");
  return { lockdown, evacuation };
}

function asList(v) {
  if (v === undefined || v === true) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.flatMap((x) => String(x).split(",")).map((s) => s.trim()).filter(Boolean);
}

/** Write gate: every write needs --allow-write; physical-world actions also --confirm. */
function checkWriteGate(flags, command) {
  if (!flags["allow-write"]) return `refusing to ${command} without --allow-write (pass it only when the user explicitly asked for this change)`;
  if (CONFIRM_COMMANDS.includes(command) && !flags.confirm) return `refusing to ${command} without --confirm — this is a physical-world action; confirm with the user, then re-run with --allow-write --confirm`;
  return null;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function resolveHost(flags) {
  try {
    return normaliseHost(str(flags.host) || process.env.UNIFI_ACCESS_HOST);
  } catch (e) {
    return fail(e.message);
  }
}

function baseHeaders() {
  return {
    Authorization: AUTH_SENTINEL,
    Accept: "application/json",
    "User-Agent": `${pkg.name}/${pkg.version}`,
  };
}

function withQuery(url, params) {
  const u = new URL(url);
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "" || v === false) continue;
    if (Array.isArray(v)) {
      for (const item of v) u.searchParams.append(k, String(item));
    } else {
      u.searchParams.set(k, String(v));
    }
  }
  return u.toString();
}

// Injectable for tests (stubbed fetch).
let fetchImpl = (...args) => globalThis.fetch(...args);
function setFetch(fn) {
  fetchImpl = fn;
}

function authRemedy(status, code) {
  if (status === 407) {
    note("407 — no UniFi Access connection for this host (or the proxy could not inject the token). Ask the user to connect the console on the UniFi Access App page in MarvinOS (Settings → General → Advanced → API Token). Never ask for the token in chat.");
    return;
  }
  note(`${status}${code ? ` ${code}` : ""} — the API token was rejected, revoked or lacks the permission scope for this call. Ask the user to check the token's scopes in the UniFi Access app (Settings → General → Advanced → API Token) or reconnect on the UniFi Access App page in MarvinOS.`);
}

async function call(host, method, path, { query, body } = {}) {
  const url = withQuery(`https://${host}${API_PATH}${path}`, query);
  const init = { method, headers: baseHeaders() };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetchImpl(url, init);
  } catch (e) {
    const cause = e && e.cause && e.cause.code ? ` (${e.cause.code})` : "";
    note(`network error calling ${url}: ${e.message}${cause}`);
    if (/CERT|certificate|self.signed|VERIFY|SIGNATURE|SSL|TLS|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timeout/i.test(`${e.message} ${cause}`)) {
      note("The console's Access API must be fronted by a public https:// hostname with a valid certificate (Cloudflare Tunnel recommended — see the README's reachability section). A TLS, DNS or connection error here almost always means that prerequisite is missing, not a bad token.");
    }
    process.exit(3);
  }
  const textBody = await res.text();
  let data;
  try {
    data = textBody ? JSON.parse(textBody) : {};
  } catch {
    data = { raw: textBody.slice(0, 2000) };
  }
  const hint = res.headers && typeof res.headers.get === "function" ? res.headers.get("x-marvinos-proxy-hint") : null;
  if (!res.ok) {
    const code = data && data.code;
    const err = { status: res.status, url, ...(code ? { code } : {}), ...(hint ? { proxyHint: hint } : {}), body: data };
    process.stderr.write(JSON.stringify(err, null, 2) + "\n");
    if (res.status === 407 || res.status === 401 || res.status === 403) {
      authRemedy(res.status, code);
      process.exit(4);
    }
    if (res.status === 429) {
      note("429 — the console is throttling. Wait (5s, 15s, 60s backoff) before retrying; do not loop.");
      process.exit(6);
    }
    if (res.status === 404 && data && data.raw !== undefined) {
      note("404 with a non-JSON body — the hostname is not fronting the Access API (wrong origin service/port on the tunnel or reverse proxy?). The API lives at https://<console>:12445/api/v1/developer/ on the LAN.");
    }
    process.exit(1);
  }
  // HTTP 200 does not mean success: check the envelope code.
  const env = classifyEnvelope(data);
  if (!env.ok) {
    const err = { status: res.status, url, code: env.code, msg: env.msg, ...(hint ? { proxyHint: hint } : {}), body: data };
    process.stderr.write(JSON.stringify(err, null, 2) + "\n");
    if (env.auth) {
      authRemedy(res.status, env.code);
      process.exit(4);
    }
    if (env.code === "NOT_AN_ENVELOPE") {
      note("The response is not a UniFi Access envelope — the hostname is probably not fronting the console's Access API (check the tunnel's origin service: https://<console-lan-ip>:12445).");
    }
    process.exit(1);
  }
  const pagination = data.pagination && typeof data.pagination === "object" ? data.pagination : undefined;
  return { data: data.data, msg: data.msg, pagination, total: pagination ? pagination.total : data.total, raw: data };
}

/** GET (or POST for logs) a paginated list; with flags.all follow every page. */
async function list(host, method, path, flags, { query, body, recordsAt } = {}) {
  const pageSize = int(flags["page-size"], "--page-size", DEFAULT_PAGE_SIZE);
  if (pageSize < 1 || pageSize > MAX_PAGE_SIZE) fail(`--page-size must be 1-${MAX_PAGE_SIZE}`);
  let page = int(flags.page, "--page", 1);
  if (page < 1) fail("--page must be >= 1");
  const items = [];
  let total;
  for (;;) {
    const res = await call(host, method, path, { query: { ...query, page_num: page, page_size: pageSize }, body });
    const records = recordsAt ? recordsAt(res.data) : res.data;
    if (!Array.isArray(records)) fail(`unexpected response for ${path} (data is not a list)`, 1);
    items.push(...records);
    if (res.total !== undefined) total = Number(res.total);
    const totalPages = total !== undefined ? Math.max(1, Math.ceil(total / pageSize)) : undefined;
    if (!flags.all || records.length === 0 || records.length < pageSize || (totalPages !== undefined && page >= totalPages)) break;
    page++;
  }
  return { items, total, totalPages: total !== undefined ? Math.max(1, Math.ceil(total / pageSize)) : undefined, page, pageSize };
}

/** GET a non-paginated collection (whole array in data). */
async function collection(host, path, { query } = {}) {
  const res = await call(host, "GET", path, { query });
  if (!Array.isArray(res.data)) fail(`unexpected response for ${path} (data is not a list)`, 1);
  return { items: res.data, raw: res.raw };
}

// ---------------------------------------------------------------------------
// output
// ---------------------------------------------------------------------------

function print(data, flags) {
  process.stdout.write(flags.compact ? JSON.stringify(data) + "\n" : JSON.stringify(data, null, 2) + "\n");
}

function cellText(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

function printTable(headers, rows, footer) {
  if (!headers.length) return process.stdout.write("(no columns)\n");
  const widths = headers.map((h, i) => Math.max(String(h).length, ...rows.map((r) => cellText(r[i]).length)));
  const line = (cells) => cells.map((c, i) => cellText(c).padEnd(widths[i])).join("  ") + "\n";
  process.stdout.write(line(headers));
  process.stdout.write(widths.map((w) => "-".repeat(w)).join("  ") + "\n");
  for (const r of rows) process.stdout.write(line(r));
  if (footer) process.stdout.write(`\n${footer}\n`);
}

function csvEscape(v) {
  const s = cellText(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function printCsv(headers, rows) {
  process.stdout.write(headers.map(csvEscape).join(",") + "\n");
  for (const r of rows) process.stdout.write(r.map(csvEscape).join(",") + "\n");
}

function emitList(result, objects, flags, { columns } = {}) {
  const format = str(flags.format) || "json";
  const meta = {};
  if (result.page !== undefined) Object.assign(meta, { page: result.page, pageSize: result.pageSize, total: result.total, totalPages: result.totalPages });
  if (format === "json") return print({ ...meta, count: objects.length, items: objects }, flags);
  const headers = columns || Array.from(objects.reduce((set, o) => (Object.keys(o).forEach((k) => set.add(k)), set), new Set()));
  const rows = objects.map((o) => headers.map((h) => o[h]));
  const footer = `${rows.length} row(s)${result.total !== undefined ? ` of ${result.total} (page ${result.page}/${result.totalPages})` : ""}`;
  if (format === "table") return printTable(headers, rows, footer);
  if (format === "csv") return printCsv(headers, rows);
  fail("--format must be json, table or csv");
}

function requireWrite(flags, command) {
  const refusal = checkWriteGate(flags, command);
  if (refusal) fail(refusal, 5);
}

function tryBuild(fn) {
  try {
    return fn();
  } catch (e) {
    return fail(e.message);
  }
}

// ---------------------------------------------------------------------------
// commands — reads
// ---------------------------------------------------------------------------

async function cmdDoors(_pos, flags) {
  const host = resolveHost(flags);
  const { items, raw } = await collection(host, "/doors");
  if (flags.json) return print(raw, flags);
  emitList({}, items.map(summariseDoor), flags, { columns: ["id", "name", "fullName", "type", "lockRelay", "position", "boundToHub"] });
}

async function cmdDoor(pos, flags) {
  const host = resolveHost(flags);
  const id = requireId(pos[1], "doorId");
  const res = await call(host, "GET", `/doors/${encodeURIComponent(id)}`);
  if (flags.json) return print(res.raw, flags);
  print(summariseDoor(res.data || {}), flags);
}

async function cmdDoorGroups(_pos, flags) {
  const host = resolveHost(flags);
  const { items, raw } = await collection(host, "/door_groups");
  if (flags.json) return print(raw, flags);
  emitList({}, items.map((g) => ({ id: g.id, name: g.name, type: g.type, doors: Array.isArray(g.resources) ? g.resources.map((r) => r.name || r.id) : undefined })), flags, { columns: ["id", "name", "type", "doors"] });
}

async function cmdTopology(_pos, flags) {
  const host = resolveHost(flags);
  const { items, raw } = await collection(host, "/door_groups/topology");
  if (flags.json) return print(raw, flags);
  const rows = [];
  for (const g of items) {
    for (const node of Array.isArray(g.resource_topologies) ? g.resource_topologies : []) {
      const resources = Array.isArray(node.resources) ? node.resources : [];
      if (!resources.length) rows.push({ group: g.name, groupType: g.type, floor: node.name, floorType: node.type, doorId: undefined, door: undefined });
      for (const r of resources) rows.push({ group: g.name, groupType: g.type, floor: node.name, floorType: node.type, doorId: r.id, door: r.name, doorType: r.type, boundToHub: r.is_bind_hub });
    }
  }
  emitList({}, rows, flags, { columns: ["group", "groupType", "floor", "doorId", "door", "doorType", "boundToHub"] });
}

async function cmdDevices(_pos, flags) {
  const host = resolveHost(flags);
  const res = await call(host, "GET", "/devices");
  if (flags.json) return print(res.raw, flags);
  const devices = flattenDevices(res.data);
  emitList({}, devices.map(summariseDevice), flags, { columns: ["id", "name", "alias", "type", "locationIndex", "isOnline"] });
}

async function cmdEmergency(pos, flags) {
  if (pos[1] === "set") return cmdEmergencySet(pos, flags);
  const host = resolveHost(flags);
  const res = await call(host, "GET", "/doors/settings/emergency");
  if (flags.json) return print(res.raw, flags);
  print(res.data, flags);
}

async function cmdLockRule(pos, flags) {
  if (pos[1] === "set") return cmdLockRuleSet(pos, flags);
  const host = resolveHost(flags);
  const id = requireId(pos[1], "doorId");
  const res = await call(host, "GET", `/doors/${encodeURIComponent(id)}/lock_rule`);
  if (flags.json) return print(res.raw, flags);
  const d = res.data || {};
  print({ doorId: id, type: d.type, endsAt: unixToIso(d.ended_time), intervalMinutes: d.interval }, flags);
}

async function cmdWebhooks(_pos, flags) {
  const host = resolveHost(flags);
  const { items, raw } = await collection(host, "/webhooks/endpoints");
  if (flags.json) return print(raw, flags);
  emitList({}, items.map((w) => ({ id: w.id, name: w.name, endpoint: w.endpoint, events: w.events })), flags, { columns: ["id", "name", "endpoint", "events"] });
}

async function cmdUsers(_pos, flags) {
  const host = resolveHost(flags);
  const search = str(flags.search);
  const status = str(flags.status);
  if (status !== undefined && !["ACTIVE", "PENDING", "DEACTIVATED"].includes(status.toUpperCase())) fail("--status must be ACTIVE, PENDING or DEACTIVATED");
  const expand = asList(flags.expand);
  for (const e of expand) if (!["access_policy", "touch_pass"].includes(e)) fail("--expand must be access_policy and/or touch_pass");
  let result;
  if (search !== undefined) {
    result = await list(host, "GET", "/users/search", flags, { query: { keyword: search, status: status && status.toUpperCase() } });
  } else {
    result = await list(host, "GET", "/users", flags, { query: { "expand[]": expand.length ? expand : undefined } });
    if (status !== undefined) result.items = result.items.filter((u) => String(u.status || "").toUpperCase() === status.toUpperCase());
  }
  if (flags.json) return print(result.items, flags);
  emitList(result, result.items.map(summariseUser), flags, { columns: ["id", "fullName", "email", "employeeNumber", "status", "nfcCards", "pin", "touchPass", "policies"] });
}

async function cmdUser(pos, flags) {
  const host = resolveHost(flags);
  const id = requireId(pos[1], "userId");
  const res = await call(host, "GET", `/users/${encodeURIComponent(id)}`, { query: { "expand[]": "access_policy" } });
  if (flags.json) return print(res.raw, flags);
  const u = res.data || {};
  print({ ...summariseUser(u), nfcCards: u.nfc_cards, licensePlates: u.license_plates, policies: Array.isArray(u.access_policies) ? u.access_policies.map(summarisePolicy) : u.access_policy_ids }, flags);
}

async function cmdUserPolicies(pos, flags) {
  const host = resolveHost(flags);
  const id = requireId(pos[1], "userId");
  const res = await call(host, "GET", `/users/${encodeURIComponent(id)}/access_policies`, { query: { only_user_policies: flags["only-direct"] ? "true" : undefined } });
  if (flags.json) return print(res.raw, flags);
  const items = Array.isArray(res.data) ? res.data : [];
  emitList({}, items.map(summarisePolicy), flags, { columns: ["id", "name", "scheduleId", "resources"] });
}

async function cmdUserGroups(_pos, flags) {
  const host = resolveHost(flags);
  const { items, raw } = await collection(host, "/user_groups");
  if (flags.json) return print(raw, flags);
  emitList({}, items.map((g) => ({ id: g.id, name: g.name, fullName: g.full_name, parentId: g.up_id, description: g.description })), flags, { columns: ["id", "name", "fullName", "parentId"] });
}

async function cmdVisitors(_pos, flags) {
  const host = resolveHost(flags);
  const result = await list(host, "GET", "/visitors", flags, { query: { keyword: str(flags.search) } });
  if (flags.json) return print(result.items, flags);
  emitList(result, result.items.map(summariseVisitor), flags, { columns: ["id", "firstName", "lastName", "status", "company", "inviter", "start", "end", "resources"] });
}

async function cmdVisitor(pos, flags) {
  const host = resolveHost(flags);
  const id = requireId(pos[1], "visitorId");
  const res = await call(host, "GET", `/visitors/${encodeURIComponent(id)}`);
  if (flags.json) return print(res.raw, flags);
  const v = res.data || {};
  print({ ...summariseVisitor(v), nfcCards: v.nfc_cards, schedule: v.schedule, resources: v.resources }, flags);
}

async function cmdAccessPolicies(_pos, flags) {
  const host = resolveHost(flags);
  const { items, raw } = await collection(host, "/access_policies", { query: { keyword: str(flags.search) } });
  if (flags.json) return print(raw, flags);
  emitList({}, items.map(summarisePolicy), flags, { columns: ["id", "name", "scheduleId", "resources"] });
}

async function cmdAccessPolicy(pos, flags) {
  const host = resolveHost(flags);
  const id = requireId(pos[1], "policyId");
  const res = await call(host, "GET", `/access_policies/${encodeURIComponent(id)}`);
  if (flags.json) return print(res.raw, flags);
  print(res.data, flags);
}

async function cmdSchedules(_pos, flags) {
  const host = resolveHost(flags);
  const { items, raw } = await collection(host, "/access_policies/schedules");
  if (flags.json) return print(raw, flags);
  const days = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
  const fmt = (w) => (w ? days.filter((d) => Array.isArray(w[d]) && w[d].length).map((d) => `${d.slice(0, 3)} ${w[d].map((p) => `${p.start_time}-${p.end_time}`).join(",")}`).join("; ") : undefined);
  emitList({}, items.map((s) => ({ id: s.id, name: s.name, type: s.type, isDefault: s.is_default, holidayGroupId: s.holiday_group_id, weekly: fmt(s.weekly) })), flags, { columns: ["id", "name", "type", "isDefault", "weekly"] });
}

async function cmdHolidayGroups(_pos, flags) {
  const host = resolveHost(flags);
  const { items, raw } = await collection(host, "/access_policies/holiday_groups");
  if (flags.json) return print(raw, flags);
  emitList({}, items.map((g) => ({ id: g.id, name: g.name, isDefault: g.is_default, holidays: Array.isArray(g.holidays) ? g.holidays.map((h) => `${h.name} ${h.start_time}→${h.end_time}${h.repeat ? " (yearly)" : ""}`) : undefined })), flags, { columns: ["id", "name", "isDefault", "holidays"] });
}

async function cmdNfcCards(_pos, flags) {
  const host = resolveHost(flags);
  const result = await list(host, "GET", "/credentials/nfc_cards/tokens", flags);
  if (flags.json) return print(result.items, flags);
  emitList(result, result.items.map(summariseNfcCard), flags, { columns: ["token", "displayId", "status", "alias", "cardType", "userType", "user"] });
}

async function cmdTouchPasses(_pos, flags) {
  const host = resolveHost(flags);
  const status = str(flags.status);
  if (status !== undefined && !["ACTIVE", "PENDING", "SUSPENDED", "INACTIVE", "EXPIRED"].includes(status.toUpperCase())) fail("--status must be ACTIVE, PENDING, SUSPENDED, INACTIVE or EXPIRED");
  const result = await list(host, "GET", "/credentials/touch_passes", flags, { query: { status: status && status.toUpperCase() } });
  if (flags.json) return print(result.items, flags);
  emitList(result, result.items.map(summariseTouchPass), flags, { columns: ["id", "cardName", "status", "user", "email", "userStatus", "lastActivity"] });
}

async function cmdLogs(_pos, flags) {
  const host = resolveHost(flags);
  const body = tryBuild(() => buildLogsRequest(flags));
  const result = await list(host, "POST", "/system/logs", flags, { body, recordsAt: (data) => (data && Array.isArray(data.hits) ? data.hits : data) });
  if (flags.json) return print(result.items, flags);
  emitList(result, result.items.map(summariseLogHit), flags, { columns: ["timestamp", "type", "result", "actor", "door", "credential", "message", "id"] });
}

// ---------------------------------------------------------------------------
// commands — writes (gated)
// ---------------------------------------------------------------------------

async function cmdUnlock(pos, flags) {
  const host = resolveHost(flags);
  const id = requireId(pos[1], "doorId");
  requireWrite(flags, "unlock");
  const body = {};
  if (flags["actor-name"] !== undefined) body.actor_name = String(flags["actor-name"]);
  if (flags["actor-id"] !== undefined) body.actor_id = String(flags["actor-id"]);
  const res = await call(host, "PUT", `/doors/${encodeURIComponent(id)}/unlock`, { body: Object.keys(body).length ? body : {} });
  if (flags.json) return print(res.raw, flags);
  print({ sent: { doorId: id, ...body }, result: { code: "SUCCESS", msg: res.msg, data: res.data } }, flags);
}

async function cmdLockRuleSet(pos, flags) {
  const host = resolveHost(flags);
  const id = requireId(pos[2], "doorId");
  requireWrite(flags, "lock-rule set");
  const body = tryBuild(() => buildLockRulePayload(flags));
  const res = await call(host, "PUT", `/doors/${encodeURIComponent(id)}/lock_rule`, { body });
  if (flags.json) return print(res.raw, flags);
  print({ sent: { doorId: id, ...body }, result: { code: "SUCCESS", msg: res.msg, data: res.data } }, flags);
}

async function cmdEmergencySet(_pos, flags) {
  const host = resolveHost(flags);
  requireWrite(flags, "emergency set");
  const body = tryBuild(() => buildEmergencyPayload(flags));
  const res = await call(host, "PUT", "/doors/settings/emergency", { body });
  if (flags.json) return print(res.raw, flags);
  print({ sent: body, result: { code: "SUCCESS", msg: res.msg, data: res.data } }, flags);
}

async function cmdCreateUser(_pos, flags) {
  const host = resolveHost(flags);
  requireWrite(flags, "create-user");
  const body = tryBuild(() => buildUserPayload(flags, { create: true }));
  const group = str(flags.group);
  const res = await call(host, "POST", "/users", { body });
  const created = res.data || {};
  let groupResult;
  if (group && created.id) {
    const g = await call(host, "POST", `/user_groups/${encodeURIComponent(group)}/users`, { body: [created.id] });
    groupResult = { groupId: group, code: "SUCCESS", msg: g.msg };
  }
  if (flags.json) return print(res.raw, flags);
  print({ sent: body, result: created, ...(groupResult ? { group: groupResult } : {}) }, flags);
}

async function cmdUpdateUser(pos, flags) {
  const host = resolveHost(flags);
  const id = requireId(pos[1], "userId");
  requireWrite(flags, "update-user");
  const body = tryBuild(() => buildUserPayload(flags));
  const res = await call(host, "PUT", `/users/${encodeURIComponent(id)}`, { body });
  if (flags.json) return print(res.raw, flags);
  print({ sent: { userId: id, ...body }, result: { code: "SUCCESS", msg: res.msg } }, flags);
}

async function cmdAssignPolicies(pos, flags) {
  const host = resolveHost(flags);
  const id = requireId(pos[1], "userId");
  requireWrite(flags, "assign-policies");
  const ids = asList(flags.policy);
  if (!ids.length) fail("--policy <accessPolicyId> is required (repeat it for several); this REPLACES the user's directly assigned policies");
  const body = { access_policy_ids: ids };
  const res = await call(host, "PUT", `/users/${encodeURIComponent(id)}/access_policies`, { body });
  if (flags.json) return print(res.raw, flags);
  print({ sent: { userId: id, ...body }, result: { code: "SUCCESS", msg: res.msg } }, flags);
}

async function cmdCreateVisitor(_pos, flags) {
  const host = resolveHost(flags);
  requireWrite(flags, "create-visitor");
  const body = tryBuild(() => buildVisitorPayload(flags));
  const res = await call(host, "POST", "/visitors", { body });
  if (flags.json) return print(res.raw, flags);
  print({ sent: body, result: summariseVisitor(res.data || {}) }, flags);
}

async function cmdGeneratePin(_pos, flags) {
  const host = resolveHost(flags);
  requireWrite(flags, "generate-pin");
  const res = await call(host, "POST", "/credentials/pin_codes");
  if (flags.json) return print(res.raw, flags);
  print({ pin: res.data, note: "Not assigned to anyone yet — use assign-pin <userId> --pin <pin> --allow-write." }, flags);
}

async function cmdAssignPin(pos, flags) {
  const host = resolveHost(flags);
  const id = requireId(pos[1], "userId");
  requireWrite(flags, "assign-pin");
  const pin = str(flags.pin);
  if (!pin || !/^\d{4,12}$/.test(pin)) fail("--pin must be 4-12 digits (generate one with generate-pin)");
  const body = { pin_code: pin };
  const res = await call(host, "PUT", `/users/${encodeURIComponent(id)}/pin_codes`, { body });
  if (flags.json) return print(res.raw, flags);
  print({ sent: { userId: id, pin_code: "****" }, result: { code: "SUCCESS", msg: res.msg } }, flags);
}

const COMMANDS = {
  doors: cmdDoors,
  door: cmdDoor,
  "door-groups": cmdDoorGroups,
  topology: cmdTopology,
  devices: cmdDevices,
  emergency: cmdEmergency,
  "lock-rule": cmdLockRule,
  webhooks: cmdWebhooks,
  users: cmdUsers,
  user: cmdUser,
  "user-policies": cmdUserPolicies,
  "user-groups": cmdUserGroups,
  visitors: cmdVisitors,
  visitor: cmdVisitor,
  "access-policies": cmdAccessPolicies,
  "access-policy": cmdAccessPolicy,
  schedules: cmdSchedules,
  "holiday-groups": cmdHolidayGroups,
  "nfc-cards": cmdNfcCards,
  "touch-passes": cmdTouchPasses,
  logs: cmdLogs,
  unlock: cmdUnlock,
  "create-user": cmdCreateUser,
  "update-user": cmdUpdateUser,
  "assign-policies": cmdAssignPolicies,
  "create-visitor": cmdCreateVisitor,
  "generate-pin": cmdGeneratePin,
  "assign-pin": cmdAssignPin,
};

async function main(argv) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0];
  if (!cmd || flags.help || flags.h || cmd === "help") {
    process.stdout.write(HELP);
    return;
  }
  const fn = COMMANDS[cmd];
  if (!fn) fail(`unknown command "${cmd}" (see --help)`);
  await fn(positional, flags);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((e) => {
    fail(e && e.stack ? e.stack : String(e), 1);
  });
}

module.exports = {
  parseArgs,
  normaliseHost,
  apiBase,
  classifyEnvelope,
  flattenDevices,
  parseTime,
  buildLogsRequest,
  summariseLogHit,
  summariseDoor,
  summariseUser,
  summariseVisitor,
  summarisePolicy,
  summariseNfcCard,
  summariseTouchPass,
  buildUserPayload,
  buildVisitorPayload,
  buildLockRulePayload,
  buildEmergencyPayload,
  checkWriteGate,
  withQuery,
  setFetch,
  call,
  list,
  main,
  LOG_TOPICS,
  LOCK_RULE_TYPES,
  CONFIRM_COMMANDS,
  API_PATH,
  AUTH_SENTINEL,
};
