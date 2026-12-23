"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const ua = require(path.join(ROOT, "skills", "unifi-access", "unifi-access.js"));
const { validateSourceDeclaration, declarationHash, diffDeclarations } = require(path.join(ROOT, "scripts", "vendor", "source-declaration-schema.js"));

const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), "utf8"));
const app = readJson("app-manifest.json");
const recipe = readJson("connections/unifiaccess/marvinos-connection.json");
const declaration = readJson("sources/unifiaccess/marvinos-source.json");
const skill = readJson("skills/unifi-access/marvinos-manifest.json");
const ctx = { appSlug: app.slug, recipe, builtinSources: ["shopify", "stripe", "ehub", "easypost", "quickbooks"] };

const CLI = path.join(ROOT, "skills", "unifi-access", "unifi-access.js");
const cliEnv = () => {
  const env = { ...process.env, NODE_NO_WARNINGS: "1" };
  delete env.UNIFI_ACCESS_HOST;
  return env;
};
const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: cliEnv() });

// ---------------------------------------------------------------------------
// manifests parse + cross-file consistency
// ---------------------------------------------------------------------------

test("identity: app slug == source == connectionProviderKey == recipe providerKey == 'unifiaccess' (no hyphen); skill is 'unifi-access'", () => {
  assert.equal(app.slug, "unifiaccess");
  assert.match(app.slug, /^[a-z][a-z0-9]{0,62}$/);
  assert.equal(declaration.source, "unifiaccess");
  assert.equal(declaration.connectionProviderKey, "unifiaccess");
  assert.equal(recipe.providerKey, "unifiaccess");
  assert.deepEqual(app.dataSources, [{ source: "unifiaccess", connectionProviderKey: "unifiaccess", engine: "declared" }]);
  assert.deepEqual(app.skills.map((s) => s.name), ["unifi-access"]);
  assert.equal(skill.name, "unifi-access");
  assert.equal(skill.requiredConnections[0].providerKey, "unifiaccess");
  assert.equal(app.ownerOrg.slug, "unifiaccess");
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(fs.readFileSync(path.join(ROOT, "skills/unifi-access/SKILL.md"), "utf8"));
  assert.match(fm[1], /^name:\s*unifi-access$/m);
});

test("skill route: Bearer {{secret}} over https://{consoleHost}/api/v1/developer, one vaulted token, resolveOrder user→organization", () => {
  const route = skill.routes[0];
  assert.equal(route.baseUrl, "https://{consoleHost}/api/v1/developer");
  assert.equal(route.auth.type, "apiKey");
  assert.equal(route.auth.headerName, "Authorization");
  assert.equal(route.auth.template, "Bearer {{secret}}");
  assert.equal(route.auth.secretName, "unifiaccess-api-token");
  assert.equal(route.auth.connectionField, "apiToken");
  assert.deepEqual(route.auth.resolveOrder, ["user", "organization"]);
  assert.deepEqual(skill.setup.secrets.map((s) => s.name), ["unifiaccess-api-token"]);
  assert.deepEqual(app.authenticationMethods.map((m) => m.secretName), ["unifiaccess-api-token"]);
  assert.deepEqual(skill.requires.apis, ["{consoleHost}"]);
  const fields = skill.requiredConnections[0].fieldShape.fields;
  assert.deepEqual(fields.map((f) => [f.name, f.sensitive, f.required]), [["consoleHost", false, true], ["apiToken", true, true]]);
  assert.equal(fields.find((f) => f.name === "apiToken").secretName, "unifiaccess-api-token");
  for (const e of route.endpoints) {
    if (e.method === "POST" && e.path === "/system/logs") assert.match(e.description, /^READ-ONLY POST:/);
    else if (e.method !== "GET") assert.match(e.description, /^WRITE/, `${e.method} ${e.path} labelled WRITE`);
  }
  const paths = route.endpoints.map((e) => `${e.method} ${e.path}`);
  for (const p of [
    "GET /doors", "GET /doors/{id}", "PUT /doors/{id}/unlock", "GET /doors/{id}/lock_rule", "PUT /doors/{id}/lock_rule",
    "GET /doors/settings/emergency", "PUT /doors/settings/emergency", "GET /door_groups", "GET /door_groups/topology", "GET /devices",
    "GET /users", "POST /users", "GET /users/{id}", "PUT /users/{id}", "GET /users/{id}/access_policies", "PUT /users/{id}/access_policies",
    "PUT /users/{id}/pin_codes", "GET /user_groups", "GET /visitors", "POST /visitors", "GET /visitors/{id}", "GET /access_policies",
    "GET /access_policies/{id}", "GET /access_policies/schedules", "GET /access_policies/holiday_groups", "GET /credentials/nfc_cards/tokens",
    "GET /credentials/touch_passes", "POST /credentials/pin_codes", "GET /webhooks/endpoints", "POST /system/logs",
  ]) {
    assert.ok(paths.includes(p), p);
  }
  assert.ok(!paths.some((p) => p.startsWith("DELETE ")), "no DELETE endpoints");
  assert.ok(!paths.some((p) => /face/i.test(p)), "no invented face-enrollment endpoint");
});

// ---------------------------------------------------------------------------
// connection recipe
// ---------------------------------------------------------------------------

const fieldRe = (name) => new RegExp(recipe.methods[0].fields.find((f) => f.name === name).format);

test("recipe consoleHost format: hostname only — no scheme, port, path or bare label", () => {
  const re = fieldRe("consoleHost");
  for (const ok of ["access.example.com", "unifi-access.club.org", "a.b.c.d.example.co.uk", "ACCESS.Example.com"]) assert.match(ok, re, ok);
  for (const bad of ["https://access.example.com", "access.example.com:12445", "access.example.com/api", "access.example.com/", "192.168.1.1:12445", "localhost", "udm", "access example.com", ""]) {
    assert.doesNotMatch(bad, re, bad);
  }
});

test("recipe apiToken format: opaque, 16+ non-space chars, surrounding whitespace tolerated", () => {
  const re = fieldRe("apiToken");
  assert.match("YrBc0A1kLm9nOpQrStUvWxYz0123456789", re);
  assert.match("  YrBc0A1kLm9nOpQrStUvWxYz  ", re);
  assert.doesNotMatch("short", re);
  assert.doesNotMatch("has space in the middle of it", re);
  assert.doesNotMatch("", re);
});

test("recipe: api_key method, admin audience, org-shared by default, test probe GET /api/v1/developer/doors on https://{consoleHost} expecting 200", () => {
  const m = recipe.methods[0];
  assert.equal(m.authType, "api_key");
  assert.equal(m.audience, "admin");
  assert.equal(recipe.sharing.default, "organization");
  assert.equal(m.test.method, "GET");
  assert.equal(m.test.path, "/api/v1/developer/doors");
  assert.equal(m.test.baseUrl, "https://{consoleHost}");
  assert.equal(m.test.expect.status, 200);
  assert.equal(m.test.expect.connectedAs, undefined, "status-only probe (doors list has no 'me')");
  assert.deepEqual(m.fields.map((f) => [f.name, f.sensitive, f.required]), [["consoleHost", false, true], ["apiToken", true, true]]);
});

test("recipe prerequisite: public HTTPS hostname — names Cloudflare Tunnel, :12445, noTLSVerify, direct exposure + certificate, and that api.ui.com is not a path", () => {
  const m = recipe.methods[0];
  const p = (m.prerequisites || []).find((x) => x.id === "public-https-hostname");
  assert.ok(p, "public-https-hostname prerequisite present");
  assert.equal(p.audience, "admin");
  assert.equal(p.tier, "organization");
  assert.deepEqual(p.fields, []);
  const text = [p.summary, p.where, ...p.steps].join("\n");
  assert.match(text, /Cloudflare Tunnel/);
  assert.match(text, /12445/);
  assert.match(text, /No TLS Verify/);
  assert.match(text, /api_server\/certificates/);
  assert.match(text, /api\.ui\.com/);
  assert.match(m.steps.join("\n"), /Settings → General → .*Advanced → API Token/);
  assert.match(recipe.agentGuidance, /Never ask the user to paste the token/);
  assert.match(recipe.agentGuidance, /--allow-write/);
  assert.match(recipe.agentGuidance, /TLS, timeout or connection error/);
});

// ---------------------------------------------------------------------------
// source declaration — real Apollo validator (PR #6726)
// ---------------------------------------------------------------------------

test("declaration: valid against the vendored source-declaration-schema with the bundle's own recipe", () => {
  assert.deepEqual(validateSourceDeclaration(declaration, ctx), []);
});

test("declaration: baseUrl / auth / defaults / limits are exactly as documented", () => {
  assert.equal(declaration.baseUrl, "https://{fields.consoleHost}/api/v1/developer");
  assert.deepEqual(declaration.auth, { scheme: "bearer", token: "fields.apiToken" });
  assert.deepEqual(declaration.defaults, { pagination: { style: "page", pageParam: "page_num", sizeParam: "page_size", size: 100 }, recordsAt: "/data" });
  assert.deepEqual(declaration.limits, { maxInFlight: 2, requestsPerSecond: 5 });
  const fields = Object.fromEntries(recipe.methods[0].fields.map((f) => [f.name, f]));
  assert.equal(fields.consoleHost.sensitive, false, "URL placeholder must be non-sensitive");
  assert.equal(fields.apiToken.sensitive, true);
});

test("declaration: resource list, paging style per resource, primary keys; all snapshot; /devices and /system/logs excluded", () => {
  const byName = Object.fromEntries(declaration.resources.map((r) => [r.name, r]));
  assert.deepEqual(Object.keys(byName), ["users", "visitors", "nfc_cards", "touch_passes", "doors", "door_groups", "access_policies", "access_policy_schedules", "holiday_groups", "user_groups", "webhook_endpoints"]);
  for (const name of ["users", "visitors", "nfc_cards", "touch_passes"]) assert.equal(byName[name].pagination, undefined, `${name} inherits page_num/page_size paging`);
  for (const name of ["doors", "door_groups", "access_policies", "access_policy_schedules", "holiday_groups", "user_groups", "webhook_endpoints"]) {
    assert.deepEqual(byName[name].pagination, { style: "link" }, `${name} is a single request (no Link header ⇒ one page)`);
  }
  assert.equal(byName.nfc_cards.primaryKey, "token");
  for (const r of declaration.resources) {
    if (r.name !== "nfc_cards") assert.equal(r.primaryKey, "id", `${r.name} keyed by id`);
    assert.equal(r.incremental, undefined, `${r.name} is a snapshot (no modified filter on the API)`);
  }
  assert.equal(byName.users.path, "/users");
  assert.equal(byName.visitors.path, "/visitors");
  assert.equal(byName.nfc_cards.path, "/credentials/nfc_cards/tokens");
  assert.equal(byName.touch_passes.path, "/credentials/touch_passes");
  assert.equal(byName.access_policy_schedules.path, "/access_policies/schedules");
  assert.equal(byName.holiday_groups.path, "/access_policies/holiday_groups");
  assert.equal(byName.webhook_endpoints.path, "/webhooks/endpoints");
  assert.ok(!declaration.resources.some((r) => r.path === "/devices"), "/devices (array of arrays) excluded");
  assert.ok(!declaration.resources.some((r) => /system\/logs/.test(r.path)), "/system/logs (POST) excluded");
});

test("declaration: the validator rejects the mistakes the design forbids (sanity on the vendored copy)", () => {
  const clone = () => JSON.parse(JSON.stringify(declaration));
  let d = clone();
  d.baseUrl = "http://{fields.consoleHost}/api/v1/developer";
  assert.ok(validateSourceDeclaration(d, ctx).some((e) => /https:\/\//.test(e)), "http:// refused");
  d = clone();
  d.baseUrl = "https://{fields.apiToken}/api/v1/developer";
  assert.ok(validateSourceDeclaration(d, ctx).some((e) => /sensitive/.test(e)), "sensitive field in URL refused");
  d = clone();
  d.baseUrl = "https://{fields.consoleHost}:12445/api/v1/developer";
  assert.ok(validateSourceDeclaration(d, ctx).length > 0, "a port on the host placeholder is refused");
  d = clone();
  d.auth.token = "fields.nope";
  assert.ok(validateSourceDeclaration(d, ctx).some((e) => /does not exist/.test(e)), "unknown recipe field refused");
  d = clone();
  d.resources[0].method = "POST";
  assert.ok(validateSourceDeclaration(d, ctx).some((e) => /unknown key/.test(e)), "closed vocabulary — no method/body (GET only)");
  d = clone();
  d.limits.maxInFlight = 5;
  assert.ok(validateSourceDeclaration(d, ctx).some((e) => /maxInFlight/.test(e)));
  assert.ok(validateSourceDeclaration(declaration, { ...ctx, recipe: null }).some((e) => /ship a connection recipe/.test(e)), "recipe must come from the same bundle");
  assert.ok(validateSourceDeclaration(declaration, { ...ctx, appSlug: "unifi-access" }).some((e) => /must equal the app slug/.test(e)), "hyphenated slug cannot own this source");
});

test("declaration: hash is canonical and diff flags primaryKey changes only", () => {
  const reordered = JSON.parse(JSON.stringify(declaration));
  reordered.resources = reordered.resources.map((r) => Object.fromEntries(Object.entries(r).reverse()));
  assert.equal(declarationHash(reordered), declarationHash(declaration));
  const next = JSON.parse(JSON.stringify(declaration));
  next.resources[0].primaryKey = "user_email";
  assert.equal(diffDeclarations(declaration, next).length, 1);
  const dropped = JSON.parse(JSON.stringify(declaration));
  dropped.resources = dropped.resources.filter((r) => r.name !== "webhook_endpoints");
  assert.deepEqual(diffDeclarations(declaration, dropped), [], "removing a resource is allowed");
});

// ---------------------------------------------------------------------------
// CLI pure helpers
// ---------------------------------------------------------------------------

test("normaliseHost: strips https:// and slashes, lower-cases; refuses http://, ports, paths, IPs, bare labels", () => {
  assert.equal(ua.normaliseHost("access.example.com"), "access.example.com");
  assert.equal(ua.normaliseHost("https://Access.Example.COM/"), "access.example.com");
  assert.equal(ua.normaliseHost("  access.example.com. "), "access.example.com");
  assert.equal(ua.apiBase("https://access.example.com/"), "https://access.example.com/api/v1/developer");
  assert.throws(() => ua.normaliseHost("http://access.example.com"), /https:\/\//);
  assert.throws(() => ua.normaliseHost("access.example.com:12445"), /port/);
  assert.throws(() => ua.normaliseHost("https://access.example.com:12445"), /port/);
  assert.throws(() => ua.normaliseHost("access.example.com/api/v1/developer"), /path/);
  assert.throws(() => ua.normaliseHost("192.168.1.1"), /IP address/);
  assert.throws(() => ua.normaliseHost("udm"), /not a usable console hostname/);
  assert.throws(() => ua.normaliseHost(""), /host is required/);
  assert.throws(() => ua.normaliseHost(undefined), /host is required/);
});

test("parseArgs: flags with values, booleans, --k=v, repeatable --policy/--door, positionals", () => {
  const { positional, flags } = ua.parseArgs(["lock-rule", "set", "abc", "--host", "access.example.com", "--type=custom", "--minutes", "30", "--all", "--allow-write", "--confirm", "--policy", "p1", "--policy", "p2"]);
  assert.deepEqual(positional, ["lock-rule", "set", "abc"]);
  assert.deepEqual(flags, { host: "access.example.com", type: "custom", minutes: "30", all: true, "allow-write": true, confirm: true, policy: ["p1", "p2"] });
});

test("classifyEnvelope: only literal SUCCESS is ok; CODE_AUTH_* and permission codes are auth; non-envelopes are flagged", () => {
  assert.deepEqual(ua.classifyEnvelope({ code: "SUCCESS", msg: "success", data: [] }), { ok: true, code: "SUCCESS", msg: "success", auth: false });
  const bad = ua.classifyEnvelope({ code: "CODE_PARAMS_INVALID", msg: "invalid params", data: null });
  assert.equal(bad.ok, false);
  assert.equal(bad.auth, false);
  assert.equal(ua.classifyEnvelope({ code: "CODE_AUTH_ACCESS_TOKEN_INVALID", msg: "token invalid" }).auth, true);
  assert.equal(ua.classifyEnvelope({ code: "CODE_OPERATION_FORBIDDEN" }).auth, true);
  assert.equal(ua.classifyEnvelope({ code: "CODE_NOT_EXISTS" }).auth, false);
  assert.equal(ua.classifyEnvelope([{ id: 1 }]).code, "NOT_AN_ENVELOPE");
  assert.equal(ua.classifyEnvelope({ data: [] }).code, "MISSING_CODE");
  assert.equal(ua.classifyEnvelope(null).ok, false);
});

test("flattenDevices: array of arrays (one per location) → flat list with locationIndex; tolerates a flat array", () => {
  const nested = [[{ id: "a", name: "Hub", type: "UAH" }], [], [{ id: "b", name: "Reader", type: "UA-G2-PRO" }, { id: "c", name: "Intercom", type: "UA-G3-INTERCOM" }]];
  assert.deepEqual(ua.flattenDevices(nested).map((d) => [d.id, d.locationIndex]), [["a", 0], ["b", 2], ["c", 2]]);
  assert.deepEqual(ua.flattenDevices([{ id: "x" }]).map((d) => d.id), ["x"]);
  assert.deepEqual(ua.flattenDevices(null), []);
});

test("parseTime: ISO, unix seconds, unix ms, relative windows; buildLogsRequest validates topic and window", () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0); // 2026-12-23T12:00:00Z
  const nowS = Math.floor(now / 1000);
  assert.equal(ua.parseTime("2026-12-23T00:00:00Z", { now }), Date.UTC(2026, 11, 23) / 1000);
  assert.equal(ua.parseTime("1766448000", { now }), 1766448000);
  assert.equal(ua.parseTime("1766448000000", { now }), 1766448000);
  assert.equal(ua.parseTime("24h", { now }), nowS - 86400);
  assert.equal(ua.parseTime("30m", { now }), nowS - 1800);
  assert.equal(ua.parseTime("7d", { now }), nowS - 7 * 86400);
  assert.equal(ua.parseTime(undefined, { now }), undefined);
  assert.throws(() => ua.parseTime("yesterday", { now }), /not a time/);
  assert.deepEqual(ua.buildLogsRequest({}, { now }), { topic: "all" });
  assert.deepEqual(ua.buildLogsRequest({ topic: "door_openings", since: "1h", actor: "u1" }, { now }), { topic: "door_openings", since: nowS - 3600, actor_id: "u1" });
  assert.throws(() => ua.buildLogsRequest({ topic: "everything" }, { now }), /--topic must be one of/);
  assert.throws(() => ua.buildLogsRequest({ since: "1h", until: "2h" }, { now }), /--until must not be before --since/);
});

test("summariseLogHit: flattens a /system/logs hit into timestamp, type, result, message, actor, door, credential, id", () => {
  const hit = {
    "@timestamp": "2026-12-23T08:15:02Z",
    _id: "log-1",
    _source: {
      event: { type: "access.door.unlock", result: "GRANTED", display_message: "Front Door unlocked by Ada Lovelace", published: 1766477702000 },
      actor: { id: "u-ada", display_name: "Ada Lovelace", type: "user" },
      target: [
        { id: "d-front", display_name: "Front Door", type: "door" },
        { id: "dev-1", display_name: "Front Reader", type: "UA-G2-PRO" },
      ],
      authentication: { credential_provider: "FACE", issuer: "u-ada" },
    },
  };
  const row = ua.summariseLogHit(hit);
  assert.deepEqual(row, {
    timestamp: "2026-12-23T08:15:02Z",
    type: "access.door.unlock",
    result: "GRANTED",
    message: "Front Door unlocked by Ada Lovelace",
    reason: undefined,
    actor: "Ada Lovelace",
    actorType: "user",
    actorId: "u-ada",
    door: "Front Door",
    device: "Front Reader",
    credential: "FACE",
    id: "log-1",
  });
  const sparse = ua.summariseLogHit({ "@timestamp": "t", _id: "x", _source: { event: { type: "access.device.online" } } });
  assert.equal(sparse.door, undefined);
  assert.equal(sparse.actor, undefined);
  assert.equal(ua.summariseLogHit({}).id, undefined);
});

test("payload builders: user, visitor, lock rule, emergency — only given fields, validated enums", () => {
  assert.deepEqual(ua.buildUserPayload({ first: "Ada", last: "Lovelace", email: "ada@example.com", "employee-number": "42" }, { create: true }), { first_name: "Ada", last_name: "Lovelace", user_email: "ada@example.com", employee_number: "42" });
  assert.deepEqual(ua.buildUserPayload({ status: "deactivated" }), { status: "DEACTIVATED" });
  assert.throws(() => ua.buildUserPayload({ first: "Ada" }, { create: true }), /--first and --last/);
  assert.throws(() => ua.buildUserPayload({ status: "ACTIVE" }, { create: true }), /only valid for update-user/);
  assert.throws(() => ua.buildUserPayload({ status: "PENDING" }), /--status must be one of/);
  assert.throws(() => ua.buildUserPayload({}), /nothing to send/);

  const v = ua.buildVisitorPayload({ first: "Bob", last: "Guest", start: "2026-12-24T09:00:00Z", end: "2026-12-24T17:00:00Z", reason: "Business", company: "Acme", door: ["d1"], "door-group": "g1,g2" });
  assert.deepEqual(v, { first_name: "Bob", last_name: "Guest", start_time: 1798102800, end_time: 1798131600, visit_reason: "Business", visitor_company: "Acme", resources: [{ id: "d1", type: "door" }, { id: "g1", type: "door_group" }, { id: "g2", type: "door_group" }] });
  assert.throws(() => ua.buildVisitorPayload({ first: "B", last: "G", start: "2026-12-24T17:00:00Z", end: "2026-12-24T09:00:00Z" }), /--end must be after --start/);
  assert.throws(() => ua.buildVisitorPayload({ first: "B", last: "G" }), /--start and --end/);
  assert.throws(() => ua.buildVisitorPayload({ first: "B", last: "G", start: "1", end: "2", reason: "Party" }), /--reason must be one of/);

  assert.deepEqual(ua.buildLockRulePayload({ type: "custom", minutes: "30" }), { type: "custom", interval: 30 });
  assert.deepEqual(ua.buildLockRulePayload({ type: "keep_unlock" }), { type: "keep_unlock" });
  assert.deepEqual(ua.buildLockRulePayload({ type: "reset" }), { type: "reset" });
  assert.throws(() => ua.buildLockRulePayload({ type: "custom" }), /needs --minutes/);
  assert.throws(() => ua.buildLockRulePayload({ type: "keep_lock", minutes: "5" }), /only valid with --type custom/);
  assert.throws(() => ua.buildLockRulePayload({ type: "open_sesame" }), /--type must be one of/);
  assert.throws(() => ua.buildLockRulePayload({ type: "custom", minutes: "0" }), /positive integer/);

  assert.deepEqual(ua.buildEmergencyPayload({ lockdown: "on", evacuation: "off" }), { lockdown: true, evacuation: false });
  assert.deepEqual(ua.buildEmergencyPayload({ lockdown: "off", evacuation: "off" }), { lockdown: false, evacuation: false });
  assert.throws(() => ua.buildEmergencyPayload({ lockdown: "on" }), /--evacuation on\|off is required/);
  assert.throws(() => ua.buildEmergencyPayload({ lockdown: "on", evacuation: "on" }), /cannot both be on/);
  assert.throws(() => ua.buildEmergencyPayload({ lockdown: "maybe", evacuation: "off" }), /must be on or off/);
});

test("checkWriteGate: every write needs --allow-write; unlock / lock-rule set / emergency set also need --confirm", () => {
  assert.deepEqual(ua.CONFIRM_COMMANDS, ["unlock", "lock-rule set", "emergency set"]);
  assert.match(ua.checkWriteGate({}, "create-user"), /--allow-write/);
  assert.equal(ua.checkWriteGate({ "allow-write": true }, "create-user"), null);
  assert.match(ua.checkWriteGate({ "allow-write": true }, "unlock"), /--confirm/);
  assert.match(ua.checkWriteGate({ confirm: true }, "unlock"), /--allow-write/);
  assert.equal(ua.checkWriteGate({ "allow-write": true, confirm: true }, "unlock"), null);
  assert.match(ua.checkWriteGate({ "allow-write": true }, "emergency set"), /physical-world/);
  assert.match(ua.checkWriteGate({ "allow-write": true }, "lock-rule set"), /--confirm/);
});

test("withQuery: drops empty values, repeats array params (expand[])", () => {
  assert.equal(ua.withQuery("https://h/api/v1/developer/users", { page_num: 1, page_size: 25, keyword: undefined, "expand[]": ["access_policy", "touch_pass"] }), "https://h/api/v1/developer/users?page_num=1&page_size=25&expand%5B%5D=access_policy&expand%5B%5D=touch_pass");
});

// ---------------------------------------------------------------------------
// HTTP layer with a stubbed fetch — envelope handling, paging, sentinel header
// ---------------------------------------------------------------------------

function stubFetch(handler) {
  const calls = [];
  ua.setFetch(async (url, init) => {
    calls.push({ url, init });
    const r = handler(url, init, calls.length);
    const status = r.status || 200;
    return { ok: status >= 200 && status < 300, status, headers: { get: (k) => (r.headers || {})[k.toLowerCase()] || null }, text: async () => (typeof r.body === "string" ? r.body : JSON.stringify(r.body)) };
  });
  return calls;
}

function captureExit(fn) {
  const origExit = process.exit;
  const origErr = process.stderr.write;
  let stderr = "";
  let code;
  process.exit = (c) => {
    code = c;
    throw new Error(`__exit__${c}`);
  };
  process.stderr.write = (s) => {
    stderr += s;
    return true;
  };
  return fn()
    .then(() => ({ code: undefined, stderr }))
    .catch((e) => {
      if (!/^__exit__/.test(e.message)) throw e;
      return { code, stderr };
    })
    .finally(() => {
      process.exit = origExit;
      process.stderr.write = origErr;
    });
}

test("call: sends the proxy sentinel, returns data + pagination on a SUCCESS envelope", async () => {
  const calls = stubFetch(() => ({ body: { code: "SUCCESS", msg: "success", data: [{ id: "d1", name: "Front Door" }], pagination: { page_num: 1, page_size: 25, total: 1 } } }));
  const res = await ua.call("access.example.com", "GET", "/doors");
  assert.equal(calls[0].url, "https://access.example.com/api/v1/developer/doors");
  assert.equal(calls[0].init.headers.Authorization, "Bearer proxy-internal");
  assert.equal(calls[0].init.method, "GET");
  assert.deepEqual(res.data, [{ id: "d1", name: "Front Door" }]);
  assert.equal(res.total, 1);
});

test("call: HTTP 200 with a non-SUCCESS code is an API error (exit 1); CODE_AUTH_* is auth (exit 4); 407 is auth (exit 4); 429 is exit 6", async () => {
  stubFetch(() => ({ body: { code: "CODE_PARAMS_INVALID", msg: "invalid door id", data: null } }));
  let r = await captureExit(() => ua.call("access.example.com", "GET", "/doors/nope"));
  assert.equal(r.code, 1);
  assert.match(r.stderr, /CODE_PARAMS_INVALID/);

  stubFetch(() => ({ body: { code: "CODE_AUTH_ACCESS_TOKEN_INVALID", msg: "token invalid", data: null } }));
  r = await captureExit(() => ua.call("access.example.com", "GET", "/doors"));
  assert.equal(r.code, 4);
  assert.match(r.stderr, /scope|reconnect/i);

  stubFetch(() => ({ status: 407, body: { errorCode: "missing_secret", remedy: "https://marvin/connect" }, headers: { "x-marvinos-proxy-hint": "connect unifiaccess" } }));
  r = await captureExit(() => ua.call("access.example.com", "GET", "/doors"));
  assert.equal(r.code, 4);
  assert.match(r.stderr, /proxyHint/);
  assert.match(r.stderr, /Never ask for the token in chat/);

  stubFetch(() => ({ status: 401, body: { code: "CODE_AUTH_FAILED", msg: "unauthorized" } }));
  r = await captureExit(() => ua.call("access.example.com", "GET", "/doors"));
  assert.equal(r.code, 4);

  stubFetch(() => ({ status: 429, body: "slow down" }));
  r = await captureExit(() => ua.call("access.example.com", "GET", "/doors"));
  assert.equal(r.code, 6);

  stubFetch(() => ({ status: 404, body: "<html>not found</html>" }));
  r = await captureExit(() => ua.call("access.example.com", "GET", "/doors"));
  assert.equal(r.code, 1);
  assert.match(r.stderr, /not fronting the Access API/);

  stubFetch(() => ({ body: [{ id: 1 }] }));
  r = await captureExit(() => ua.call("access.example.com", "GET", "/doors"));
  assert.equal(r.code, 1);
  assert.match(r.stderr, /NOT_AN_ENVELOPE/);
});

test("call: a network / TLS error exits 3 with the reachability hint", async () => {
  ua.setFetch(async () => {
    const e = new Error("fetch failed");
    e.cause = { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" };
    throw e;
  });
  const r = await captureExit(() => ua.call("access.example.com", "GET", "/doors"));
  assert.equal(r.code, 3);
  assert.match(r.stderr, /Cloudflare Tunnel/);
});

test("list: walks page_num pages with --all until total is reached; POST body is re-sent on every page (logs)", async () => {
  const pages = { 1: ["a", "b"], 2: ["c", "d"], 3: ["e"] };
  const calls = stubFetch((url, init) => {
    const page = Number(new URL(url).searchParams.get("page_num"));
    assert.equal(init.method, "POST");
    assert.deepEqual(JSON.parse(init.body), { topic: "door_openings", since: 100 });
    return { body: { code: "SUCCESS", msg: "ok", data: { hits: pages[page].map((id) => ({ _id: id })) }, pagination: { page_num: page, page_size: 2, total: 5 } } };
  });
  const result = await ua.list("access.example.com", "POST", "/system/logs", { all: true, "page-size": "2" }, { body: { topic: "door_openings", since: 100 }, recordsAt: (d) => d.hits });
  assert.equal(calls.length, 3);
  assert.deepEqual(result.items.map((h) => h._id), ["a", "b", "c", "d", "e"]);
  assert.equal(result.total, 5);
  assert.equal(result.totalPages, 3);
  assert.ok(calls.every((c) => c.init.headers.Authorization === "Bearer proxy-internal"));
});

test("list: without --all returns one page; stops on an empty page when the API gives no total", async () => {
  let n = 0;
  stubFetch(() => {
    n++;
    return { body: { code: "SUCCESS", msg: "ok", data: n === 1 ? [{ id: "u1" }] : [] } };
  });
  let result = await ua.list("access.example.com", "GET", "/users", { "page-size": "1" });
  assert.equal(n, 1);
  assert.equal(result.items.length, 1);
  n = 0;
  result = await ua.list("access.example.com", "GET", "/users", { all: true, "page-size": "1" });
  assert.equal(n, 2, "second page empty → stop");
  assert.equal(result.items.length, 1);
});

test("main: unlock with --allow-write --confirm PUTs /doors/{id}/unlock and prints `sent`; emergency set / lock-rule set are dispatched", async () => {
  const calls = stubFetch(() => ({ body: { code: "SUCCESS", msg: "success", data: null } }));
  const out = [];
  const origOut = process.stdout.write;
  process.stdout.write = (s) => (out.push(s), true);
  try {
    await ua.main(["unlock", "door-1", "--host", "access.example.com", "--allow-write", "--confirm", "--compact"]);
    await ua.main(["emergency", "set", "--lockdown", "on", "--evacuation", "off", "--host", "access.example.com", "--allow-write", "--confirm", "--compact"]);
    await ua.main(["lock-rule", "set", "door-1", "--type", "custom", "--minutes", "15", "--host", "access.example.com", "--allow-write", "--confirm", "--compact"]);
    await ua.main(["assign-policies", "u-1", "--policy", "p1", "--policy", "p2", "--host", "access.example.com", "--allow-write", "--compact"]);
  } finally {
    process.stdout.write = origOut;
  }
  assert.equal(calls[0].init.method, "PUT");
  assert.equal(calls[0].url, "https://access.example.com/api/v1/developer/doors/door-1/unlock");
  assert.equal(calls[1].url, "https://access.example.com/api/v1/developer/doors/settings/emergency");
  assert.deepEqual(JSON.parse(calls[1].init.body), { lockdown: true, evacuation: false });
  assert.equal(calls[2].url, "https://access.example.com/api/v1/developer/doors/door-1/lock_rule");
  assert.deepEqual(JSON.parse(calls[2].init.body), { type: "custom", interval: 15 });
  assert.equal(calls[3].url, "https://access.example.com/api/v1/developer/users/u-1/access_policies");
  assert.deepEqual(JSON.parse(calls[3].init.body), { access_policy_ids: ["p1", "p2"] });
  assert.deepEqual(JSON.parse(out[0]).sent, { doorId: "door-1" });
});

test("main: devices flattens the array-of-arrays envelope", async () => {
  stubFetch(() => ({ body: { code: "SUCCESS", msg: "ok", data: [[{ id: "h1", name: "Hub", type: "UAH" }], [{ id: "r1", name: "Reader", type: "UA-G2-PRO" }]] } }));
  const out = [];
  const origOut = process.stdout.write;
  process.stdout.write = (s) => (out.push(s), true);
  try {
    await ua.main(["devices", "--host", "access.example.com", "--compact"]);
  } finally {
    process.stdout.write = origOut;
  }
  const parsed = JSON.parse(out[0]);
  assert.equal(parsed.count, 2);
  assert.deepEqual(parsed.items.map((d) => [d.id, d.locationIndex]), [["h1", 0], ["r1", 1]]);
});

// ---------------------------------------------------------------------------
// CLI process-level behaviour (no network: the gate / usage checks fire first)
// ---------------------------------------------------------------------------

test("CLI: refuses writes without --allow-write (exit 5), physical writes without --confirm (exit 5), needs --host (exit 2)", () => {
  let r = run(["create-user", "--host", "access.example.com", "--first", "A", "--last", "B"]);
  assert.equal(r.status, 5);
  assert.match(r.stderr, /--allow-write/);
  r = run(["unlock", "door-1", "--host", "access.example.com", "--allow-write"]);
  assert.equal(r.status, 5);
  assert.match(r.stderr, /--confirm/);
  r = run(["emergency", "set", "--lockdown", "on", "--evacuation", "off", "--host", "access.example.com", "--allow-write"]);
  assert.equal(r.status, 5);
  r = run(["lock-rule", "set", "door-1", "--type", "reset", "--host", "access.example.com", "--allow-write"]);
  assert.equal(r.status, 5);
  r = run(["generate-pin", "--host", "access.example.com"]);
  assert.equal(r.status, 5);
  r = run(["assign-pin", "u1", "--pin", "1234", "--host", "access.example.com"]);
  assert.equal(r.status, 5);
  r = run(["doors"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--host/);
  r = run(["doors", "--host", "https://access.example.com:12445"]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /port/);
  r = run(["doors", "--host", "http://access.example.com"]);
  assert.equal(r.status, 2);
  r = run(["logs", "--host", "access.example.com", "--topic", "everything"]);
  assert.equal(r.status, 2);
  r = run(["nope"]);
  assert.equal(r.status, 2);
  r = run(["--help"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Usage:/);
  for (const cmd of ["doors", "logs", "unlock", "lock-rule set", "emergency set", "create-user", "update-user", "assign-policies", "create-visitor", "generate-pin", "assign-pin", "nfc-cards", "touch-passes", "user-policies", "topology", "devices"]) {
    assert.match(r.stdout, new RegExp(`\\b${cmd.replace(/[-\s]/g, (m) => (m === " " ? " " : "-"))}\\b`), `help lists ${cmd}`);
  }
});

test("CLI never carries a credential: only the Bearer proxy-internal sentinel appears; every call targets https://<host>/api/v1/developer", () => {
  const src = fs.readFileSync(CLI, "utf8");
  assert.equal(ua.AUTH_SENTINEL, "Bearer proxy-internal");
  assert.equal(ua.API_PATH, "/api/v1/developer");
  assert.doesNotMatch(src, /process\.env\.[A-Z_]*(TOKEN|KEY|SECRET)/, "no token from the environment");
  assert.doesNotMatch(src, /["'`]http:\/\/[a-z]/i, "no http:// URL literals");
  assert.match(src, /`https:\/\/\$\{host\}\$\{API_PATH\}/, "every call goes to https://<host>/api/v1/developer");
  assert.doesNotMatch(src, /method:\s*["']DELETE["']|"DELETE",/, "no DELETE calls");
  assert.doesNotMatch(src, /\/face/i, "no invented face-enrollment endpoint");
});
