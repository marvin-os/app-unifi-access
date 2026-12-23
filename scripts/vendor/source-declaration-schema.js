"use strict";

/**
 * VENDORED COPY — do not edit here.
 * Origin: marvin-os/marvin, services/apollo-graphql/prisma/seeds/system-data/source-declaration-schema.js
 * at commit 9449c525d52700a76fce0b4961276a3112d3c4ad (PR #6726, branch origin/pr-6726).
 * Used by scripts/validate.js and tests/ to validate sources/unifiaccess/marvinos-source.json
 * exactly as Apollo does at release ingestion (app-bundle-ingestion.js checkSourceDeclarations).
 * Refresh by copying the upstream file verbatim below this header and bumping the commit.
 */


/**
 * Declared data source validator. An app bundle declares a REST warehouse sync
 * in sources/<source>/marvinos-source.json; this module is the single check
 * Apollo runs (seed + bundle ingestion) before the declaration is stored.
 * Dependency-free, in the style of connection-recipe-schema.js. The
 * vocabulary is closed: any unknown key is an error.
 */

const crypto = require("crypto");

const SOURCE_DECLARATION_FILENAME = "marvinos-source.json";
const SOURCE_DECLARATION_VERSION = 1;

const DECLARED_CAPABILITIES = Object.freeze({
  scheduledSnapshots: true,
  changeFeed: false,
  checkpointRecovery: false,
});

const MAX_RESOURCES = 200;
const MAX_IN_FLIGHT = 4;

// app slug == source == connectionProviderKey, so the identity is the overlap
// of the warehouse source pattern and the recipe providerKey pattern:
// lowercase letters and digits only (no underscore, no hyphen).
const SOURCE_PATTERN = /^[a-z][a-z0-9]{0,62}$/;
const NAME_PATTERN = /^[a-z][a-z0-9_]{0,62}$/;
const HOSTNAME_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const REFERENCE_PATTERN = /^(fields|config)\.([a-zA-Z0-9][a-zA-Z0-9_-]*)$/;
const PLACEHOLDER_PATTERN = /\{([^{}]*)\}/g;
const POINTER_PATTERN = /^(\/[^/]*)*$/;
const HEADER_PATTERN = /^[A-Za-z0-9-]+$/;
const PARAM_PATTERN = /^[A-Za-z0-9_.\-[\]]+$/;

const AUTH_SHAPES = {
  basic: ["username", "password"],
  bearer: ["token"],
  header: ["name", "value"],
  query: ["name", "value"],
};
const PAGINATION_STYLES = {
  page: { required: ["pageParam", "sizeParam", "size"], optional: [] },
  offset: { required: ["offsetParam", "limitParam", "size"], optional: [] },
  cursor: {
    required: ["cursorParam", "cursorAt"],
    optional: ["sizeParam", "size"],
  },
  link: { required: [], optional: ["sizeParam", "size"] },
};
const END_KEYS = ["header", "totalHeader", "hasMoreAt"];
const INCREMENTAL_FORMATS = ["iso8601", "unix"];

const isObject = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isPositiveInt = (v) => Number.isInteger(v) && v >= 1;

function checkKeys(value, allowed, path, errors) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`${path}.${key}: unknown key`);
  }
}

function recipeFieldMap(recipe) {
  const fields = new Map();
  for (const method of Array.isArray(recipe?.methods) ? recipe.methods : []) {
    for (const field of Array.isArray(method?.fields) ? method.fields : []) {
      if (!field || typeof field.name !== "string") continue;
      // A name shared by several methods is sensitive if any method says so.
      const sensitive =
        field.sensitive === true || fields.get(field.name)?.sensitive === true;
      fields.set(field.name, { sensitive });
    }
  }
  return fields;
}

/**
 * Resolve a `fields.<name>` / `config.<name>` reference. `config.<name>` names
 * a non-sensitive recipe field; `fields.<name>` may be any recipe field unless
 * `nonSensitiveOnly` is set (URL placeholders).
 */
function checkReference(ref, fields, path, errors, { nonSensitiveOnly }) {
  const match = typeof ref === "string" ? REFERENCE_PATTERN.exec(ref) : null;
  if (!match) {
    errors.push(`${path}: "${ref}" must be fields.<name> or config.<name>`);
    return;
  }
  const [, kind, name] = match;
  const field = fields.get(name);
  if (!field) {
    errors.push(`${path}: ${ref} does not exist in the connection recipe`);
    return;
  }
  if (kind === "config" && field.sensitive) {
    errors.push(`${path}: ${ref} names a sensitive recipe field`);
  } else if (nonSensitiveOnly && field.sensitive) {
    errors.push(
      `${path}: ${ref} is a sensitive recipe field and cannot appear in a URL`,
    );
  }
}

function validateBaseUrl(baseUrl, fields, errors) {
  const path = "$.baseUrl";
  if (typeof baseUrl !== "string" || !baseUrl.startsWith("https://")) {
    errors.push(`${path}: must be a string starting with https://`);
    return;
  }
  const rest = baseUrl.slice("https://".length);
  const slash = rest.indexOf("/");
  const host = slash === -1 ? rest : rest.slice(0, slash);
  const urlPath = slash === -1 ? "" : rest.slice(slash);
  if (host.length === 0) {
    errors.push(`${path}: host is required`);
    return;
  }
  const hostPlaceholders = [...host.matchAll(PLACEHOLDER_PATTERN)];
  if (hostPlaceholders.length > 0) {
    if (hostPlaceholders.length > 1 || hostPlaceholders[0][0] !== host) {
      errors.push(
        `${path}: the host must be a fixed hostname or exactly one {config.<field>} / {fields.<field>} placeholder`,
      );
    } else {
      checkReference(hostPlaceholders[0][1], fields, `${path} host`, errors, {
        nonSensitiveOnly: true,
      });
    }
  } else if (!HOSTNAME_PATTERN.test(host)) {
    errors.push(`${path}: host "${host}" is not a valid hostname`);
  }
  for (const match of urlPath.matchAll(PLACEHOLDER_PATTERN)) {
    checkReference(match[1], fields, `${path} path`, errors, {
      nonSensitiveOnly: true,
    });
  }
  if (/[?#\s]/.test(urlPath.replace(PLACEHOLDER_PATTERN, ""))) {
    errors.push(`${path}: must not contain a query, fragment or whitespace`);
  }
}

function validateAuth(auth, fields, errors) {
  const path = "$.auth";
  if (!isObject(auth)) {
    errors.push(`${path}: required object`);
    return;
  }
  const shape = AUTH_SHAPES[auth.scheme];
  if (!shape) {
    errors.push(
      `${path}.scheme: must be one of ${Object.keys(AUTH_SHAPES).join(", ")}`,
    );
    return;
  }
  checkKeys(auth, ["scheme", ...shape], path, errors);
  for (const key of shape) {
    if (auth[key] === undefined) {
      errors.push(`${path}.${key}: required for scheme "${auth.scheme}"`);
    } else if (key === "name") {
      const valid =
        typeof auth.name === "string" &&
        (auth.scheme === "header"
          ? HEADER_PATTERN.test(auth.name)
          : PARAM_PATTERN.test(auth.name));
      if (!valid) errors.push(`${path}.name: invalid ${auth.scheme} name`);
    } else {
      checkReference(auth[key], fields, `${path}.${key}`, errors, {
        nonSensitiveOnly: false,
      });
    }
  }
}

function validateStringMap(map, path, errors) {
  if (!isObject(map)) {
    errors.push(`${path}: must be an object of string values`);
    return;
  }
  for (const [key, value] of Object.entries(map)) {
    if (!PARAM_PATTERN.test(key))
      errors.push(`${path}.${key}: invalid parameter name`);
    if (typeof value !== "string")
      errors.push(`${path}.${key}: must be a string`);
  }
}

function validatePointer(value, path, errors) {
  if (typeof value !== "string" || !POINTER_PATTERN.test(value)) {
    errors.push(`${path}: must be a JSON pointer such as /data`);
  }
}

function validatePagination(pagination, path, errors, { partial }) {
  if (!isObject(pagination)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  const spec = PAGINATION_STYLES[pagination.style];
  if (!spec) {
    errors.push(
      `${path}.style: must be one of ${Object.keys(PAGINATION_STYLES).join(", ")}`,
    );
    return;
  }
  const keys = [...spec.required, ...spec.optional];
  checkKeys(pagination, ["style", "end", ...keys], path, errors);
  for (const key of spec.required) {
    if (pagination[key] === undefined && !partial)
      errors.push(`${path}.${key}: required for style "${pagination.style}"`);
  }
  for (const key of keys) {
    const value = pagination[key];
    if (value === undefined) continue;
    if (key === "size") {
      if (!isPositiveInt(value))
        errors.push(`${path}.size: must be an integer >= 1`);
    } else if (key === "cursorAt") {
      validatePointer(value, `${path}.cursorAt`, errors);
    } else if (typeof value !== "string" || !PARAM_PATTERN.test(value)) {
      errors.push(`${path}.${key}: invalid parameter name`);
    }
  }
  if (pagination.end === undefined) return;
  const end = pagination.end;
  if (!isObject(end)) {
    errors.push(`${path}.end: must be an object`);
    return;
  }
  checkKeys(end, END_KEYS, `${path}.end`, errors);
  const present = END_KEYS.filter((key) => end[key] !== undefined);
  if (present.length !== 1) {
    errors.push(`${path}.end: must set exactly one of ${END_KEYS.join(", ")}`);
    return;
  }
  const [key] = present;
  if (key === "hasMoreAt")
    validatePointer(end[key], `${path}.end.${key}`, errors);
  else if (typeof end[key] !== "string" || !HEADER_PATTERN.test(end[key]))
    errors.push(`${path}.end.${key}: must be a header name`);
}

function validateIncremental(incremental, path, errors) {
  if (!isObject(incremental)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  checkKeys(
    incremental,
    ["param", "field", "format", "lookbackMinutes", "reconcileDays"],
    path,
    errors,
  );
  if (
    typeof incremental.param !== "string" ||
    !PARAM_PATTERN.test(incremental.param)
  )
    errors.push(`${path}.param: required parameter name`);
  if (typeof incremental.field !== "string" || incremental.field.length === 0)
    errors.push(`${path}.field: required record field name`);
  if (!INCREMENTAL_FORMATS.includes(incremental.format))
    errors.push(
      `${path}.format: must be one of ${INCREMENTAL_FORMATS.join(", ")}`,
    );
  if (
    incremental.lookbackMinutes !== undefined &&
    !(
      Number.isInteger(incremental.lookbackMinutes) &&
      incremental.lookbackMinutes >= 0
    )
  )
    errors.push(`${path}.lookbackMinutes: must be an integer >= 0`);
  if (
    incremental.reconcileDays !== undefined &&
    !isPositiveInt(incremental.reconcileDays)
  )
    errors.push(`${path}.reconcileDays: must be an integer >= 1`);
}

function validateLimits(limits, errors) {
  const path = "$.limits";
  if (!isObject(limits)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  checkKeys(
    limits,
    ["maxInFlight", "maxPages", "requestsPerSecond"],
    path,
    errors,
  );
  if (limits.maxInFlight !== undefined) {
    if (
      !isPositiveInt(limits.maxInFlight) ||
      limits.maxInFlight > MAX_IN_FLIGHT
    )
      errors.push(
        `${path}.maxInFlight: must be an integer between 1 and ${MAX_IN_FLIGHT}`,
      );
  }
  if (limits.maxPages !== undefined && !isPositiveInt(limits.maxPages))
    errors.push(`${path}.maxPages: must be an integer >= 1`);
  if (
    limits.requestsPerSecond !== undefined &&
    !(
      typeof limits.requestsPerSecond === "number" &&
      limits.requestsPerSecond > 0
    )
  )
    errors.push(`${path}.requestsPerSecond: must be a number > 0`);
}

function validateDefaults(defaults, errors) {
  const path = "$.defaults";
  if (!isObject(defaults)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  checkKeys(defaults, ["pagination", "query", "recordsAt"], path, errors);
  if (defaults.pagination !== undefined)
    validatePagination(defaults.pagination, `${path}.pagination`, errors, {
      partial: false,
    });
  if (defaults.query !== undefined)
    validateStringMap(defaults.query, `${path}.query`, errors);
  if (defaults.recordsAt !== undefined)
    validatePointer(defaults.recordsAt, `${path}.recordsAt`, errors);
}

/**
 * Ruling R4: a resource pagination of the same style as the defaults merges
 * over them shallowly; another style replaces them wholesale. The worker
 * reads the same effective pagination.
 */
function effectivePagination(own, inherited) {
  if (!isObject(own)) return inherited;
  if (isObject(inherited) && inherited.style === own.style)
    return { ...inherited, ...own };
  return own;
}

function validateResources(resources, defaults, errors) {
  if (!Array.isArray(resources) || resources.length === 0) {
    errors.push("$.resources: must be a non-empty array");
    return;
  }
  if (resources.length > MAX_RESOURCES)
    errors.push(`$.resources: at most ${MAX_RESOURCES} resources are allowed`);
  const byName = new Map();
  for (const resource of resources) {
    if (isObject(resource) && typeof resource.name === "string")
      byName.set(resource.name, resource);
  }
  const seen = new Set();
  resources.forEach((resource, i) => {
    const path = `$.resources[${i}]`;
    if (!isObject(resource)) {
      errors.push(`${path}: must be an object`);
      return;
    }
    checkKeys(
      resource,
      [
        "name",
        "path",
        "primaryKey",
        "query",
        "recordsAt",
        "pagination",
        "incremental",
        "parent",
      ],
      path,
      errors,
    );
    if (typeof resource.name !== "string" || !NAME_PATTERN.test(resource.name))
      errors.push(`${path}.name: must match ${NAME_PATTERN}`);
    else if (seen.has(resource.name))
      errors.push(`${path}.name: duplicate resource "${resource.name}"`);
    else seen.add(resource.name);
    if (
      typeof resource.primaryKey !== "string" ||
      resource.primaryKey.length === 0
    )
      errors.push(`${path}.primaryKey: required top-level field name`);
    if (resource.query !== undefined)
      validateStringMap(resource.query, `${path}.query`, errors);
    if (resource.recordsAt !== undefined)
      validatePointer(resource.recordsAt, `${path}.recordsAt`, errors);
    if (resource.pagination !== undefined)
      validatePagination(resource.pagination, `${path}.pagination`, errors, {
        partial: true,
      });
    if (resource.incremental !== undefined)
      validateIncremental(resource.incremental, `${path}.incremental`, errors);

    const merged = effectivePagination(
      resource.pagination,
      defaults?.pagination,
    );
    if (isObject(resource.pagination) && PAGINATION_STYLES[merged.style]) {
      const effective = PAGINATION_STYLES[merged.style];
      for (const key of effective.required) {
        if (merged[key] === undefined)
          errors.push(
            `${path}.pagination.${key}: required for style "${merged.style}"`,
          );
      }
    } else if (resource.pagination === undefined && !defaults?.pagination) {
      errors.push(`${path}: needs pagination here or in $.defaults.pagination`);
    }

    let parentField = null;
    if (resource.parent !== undefined) {
      const parent = resource.parent;
      if (!isObject(parent)) {
        errors.push(`${path}.parent: must be an object`);
      } else {
        checkKeys(parent, ["resource", "field"], `${path}.parent`, errors);
        const target = byName.get(parent.resource);
        if (!target)
          errors.push(
            `${path}.parent.resource: "${parent.resource}" is not a resource in this declaration`,
          );
        else if (target === resource)
          errors.push(
            `${path}.parent.resource: a resource cannot be its own parent`,
          );
        else if (target.parent !== undefined)
          errors.push(
            `${path}.parent.resource: parent fan-out is one level only`,
          );
        if (typeof parent.field !== "string" || parent.field.length === 0)
          errors.push(`${path}.parent.field: required parent field name`);
        else parentField = parent.field;
      }
      if (resource.incremental !== undefined)
        errors.push(
          `${path}.incremental: not allowed on a resource with a parent; a child reads its parent's rows of the run`,
        );
    }

    if (typeof resource.path !== "string" || !resource.path.startsWith("/")) {
      errors.push(`${path}.path: must start with /`);
    } else {
      const placeholders = [...resource.path.matchAll(PLACEHOLDER_PATTERN)].map(
        (m) => m[1],
      );
      for (const placeholder of placeholders) {
        if (parentField === null || placeholder !== `parent.${parentField}`)
          errors.push(
            `${path}.path: placeholder {${placeholder}} is only allowed as {parent.<field>} on a resource with a parent`,
          );
      }
      if (
        parentField !== null &&
        !placeholders.includes(`parent.${parentField}`)
      )
        errors.push(`${path}.path: must use {parent.${parentField}}`);
      if (/[?#\s]/.test(resource.path.replace(PLACEHOLDER_PATTERN, "")))
        errors.push(
          `${path}.path: must not contain a query, fragment or whitespace`,
        );
    }
  });
}

/**
 * Validate a declaration. Returns human-readable errors (empty when valid).
 *
 * @param {object} declaration parsed marvinos-source.json
 * @param {{ appSlug: string, recipe: object|null, builtinSources: string[] }} context
 *   recipe is the same app's connection recipe for the declared provider key.
 * @returns {string[]}
 */
function validateSourceDeclaration(
  declaration,
  { appSlug, recipe, builtinSources },
) {
  const errors = [];
  if (!isObject(declaration)) return ["$: declaration must be an object"];
  checkKeys(
    declaration,
    [
      "version",
      "source",
      "connectionProviderKey",
      "baseUrl",
      "auth",
      "defaults",
      "limits",
      "resources",
    ],
    "$",
    errors,
  );
  if (declaration.version !== SOURCE_DECLARATION_VERSION)
    errors.push(`$.version: must be ${SOURCE_DECLARATION_VERSION}`);

  if (
    typeof declaration.source !== "string" ||
    !SOURCE_PATTERN.test(declaration.source)
  )
    errors.push(`$.source: must match ${SOURCE_PATTERN}`);
  if (
    typeof declaration.connectionProviderKey !== "string" ||
    !SOURCE_PATTERN.test(declaration.connectionProviderKey)
  )
    errors.push(`$.connectionProviderKey: must match ${SOURCE_PATTERN}`);
  if (declaration.source !== appSlug)
    errors.push(
      `$.source: "${declaration.source}" must equal the app slug "${appSlug}"`,
    );
  if (declaration.connectionProviderKey !== appSlug)
    errors.push(
      `$.connectionProviderKey: "${declaration.connectionProviderKey}" must equal the app slug "${appSlug}"`,
    );
  if (!SOURCE_PATTERN.test(String(appSlug)))
    errors.push(
      `appSlug: "${appSlug}" must match ${SOURCE_PATTERN} to declare a source`,
    );
  for (const name of new Set([
    appSlug,
    declaration.source,
    declaration.connectionProviderKey,
  ])) {
    if (builtinSources.includes(name))
      errors.push(`"${name}" is a built-in source name and cannot be declared`);
  }

  if (
    !isObject(recipe) ||
    recipe.providerKey !== declaration.connectionProviderKey
  ) {
    errors.push(
      `recipe: the app must ship a connection recipe for "${declaration.connectionProviderKey}"`,
    );
  }
  const fields = recipeFieldMap(recipe);

  validateBaseUrl(declaration.baseUrl, fields, errors);
  validateAuth(declaration.auth, fields, errors);
  if (declaration.defaults !== undefined)
    validateDefaults(declaration.defaults, errors);
  if (declaration.limits !== undefined)
    validateLimits(declaration.limits, errors);
  validateResources(declaration.resources, declaration.defaults, errors);
  return errors;
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isObject(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    );
  }
  return value;
}

const sha256 = (value) =>
  crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalize(value)))
    .digest("hex");

function declarationHash(declaration) {
  return sha256(declaration);
}

/** Breaking changes between the app's CURRENT declaration and a new one. */
function diffDeclarations(current, next) {
  if (!current) return [];
  const errors = [];
  const nextByName = new Map((next?.resources ?? []).map((r) => [r.name, r]));
  for (const resource of current.resources ?? []) {
    const updated = nextByName.get(resource.name);
    if (updated && updated.primaryKey !== resource.primaryKey)
      errors.push(
        `resource "${resource.name}": primaryKey cannot change from "${resource.primaryKey}" to "${updated.primaryKey}"`,
      );
  }
  return errors;
}

module.exports = {
  SOURCE_DECLARATION_FILENAME,
  SOURCE_DECLARATION_VERSION,
  DECLARED_CAPABILITIES,
  validateSourceDeclaration,
  declarationHash,
  diffDeclarations,
};
