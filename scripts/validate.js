#!/usr/bin/env node
// @ts-check
"use strict";

/**
 * ATSS spec validation script.
 *
 * Usage:
 *   node scripts/validate.js              # validate all specs
 *   node scripts/validate.js --changed    # validate only git-changed specs
 *
 * Checks per spec folder:
 *   1. Structure  — exactly schema.json + canonical_example.ts, nothing else
 *   2. schema.json — all required ATSS fields present and valid; ATSS 1.1 blocks against
 *      atss.schema.json; a "verified" spec carries its proof, unchanged since (spec_hash);
 *      input_schema, response_schema, error_schema and parameter schemas compile (a dangling $ref fails)
 *   3. canonical_example.ts — compiles with tsc --noEmit, zero errors
 *   4. Security    — endpoint safety, prompt injection in every string of schema.json and provider.json
 *      and in the example's comments and strings, hosts of the example's URLs, fetch/env coherence
 *
 * Flags:
 *   --changed       validate only git-changed specs
 *   --security-only skip checks 1-3, run only security scan (used by dedicated CI workflow)
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execSync } = require("child_process");
const Ajv2020 = require("ajv/dist/2020").default;
const addFormats = require("ajv-formats").default;
const ts = require("typescript");

const SPECS_ROOT = (() => {
  const cwdSpecs = path.resolve(process.cwd(), "specs");
  if (fs.existsSync(cwdSpecs)) return cwdSpecs;
  return path.resolve(__dirname, "../specs");
})();

const REQUIRED_FIELDS = [
  "spec_version",
  "provider_api_version",
  "capability",
  "capability_type",
  "status",
  "auth",
  "endpoint",
  "example_prompt",
  "input_schema",
  "response_schema",
  "error_schema",
  "gotchas",
];

const VALID_CAPABILITY_TYPES = ["synchronous", "asynchronous", "webhook", "sdk"];
const VALID_STATUSES = ["unverified", "draft", "ready", "verified", "deprecated", "archived"];
const VALID_CHANNELS = ["sms", "whatsapp", "ussd", "voice", "email"];

// ---------------------------------------------------------------------------
// Cross-spec constants
// ---------------------------------------------------------------------------

/** @type {Record<string, string>} */
const COUNTRY_CURRENCY_MAP = {
  SN: "XOF", CI: "XOF", ML: "XOF", BF: "XOF", NE: "XOF",
  GN: "GNF",
  UG: "UGX",
  GM: "GMD",
  CM: "XAF", GA: "XAF", CG: "XAF", TD: "XAF", CF: "XAF", GQ: "XAF",
  NG: "NGN",
  GH: "GHS",
  KE: "KES",
  TZ: "TZS",
  ET: "ETB",
  ZA: "ZAR",
  EG: "EGP",
  MA: "MAD",
  RW: "RWF",
  ZM: "ZMW",
  MZ: "MZN",
  ZW: "ZWL",
  AO: "AOA",
  MW: "MWK",
  SL: "SLE",
  CD: "CDF",
  MG: "MGA",
  TN: "TND",
  DZ: "DZD",
  LR: "LRD",
  BJ: "XOF", TG: "XOF",
  // Present in afrotools/core's own African-country allowlist (pre-filter.ts's
  // AFRICAN_COUNTRY_NAMES) but missing here — a spec for one of these 6 countries would silently
  // degrade checkCountryCurrencyCoherence's country->currency check to a console.warn (the
  // "absent de COUNTRY_CURRENCY_MAP" branch) instead of a real coherence check.
  BW: "BWP", NA: "NAD", MU: "MUR", SD: "SDG", SO: "SOS", BI: "BIF",
  // Found live while verifying the fix above: communications/africastalking already lists LS and SZ in its
  // country_code[] (and correctly includes LSL/SZL in every capability's currency[]) but neither
  // was in this map — every africastalking spec logged 4 "absent de COUNTRY_CURRENCY_MAP"/
  // "absente de CURRENCY_COUNTRIES_MAP" warnings per run for no reason other than this gap.
  LS: "LSL", SZ: "SZL",
  // Guinea-Bissau (WAEMU, so XOF) and Mauritania: on Cartflox's coverage page; every spec listing
  // them logged "absent de COUNTRY_CURRENCY_MAP" / "absente de CURRENCY_COUNTRIES_MAP".
  GW: "XOF", MR: "MRU",
};

const VALID_ENDPOINT_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);
const VALID_AUTH_TYPES = new Set(["api_key", "bearer", "basic", "oauth2", "none"]);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** @param {string} specPath @param {string} message @returns {false} */
function fail(specPath, message) {
  console.error(`  FAIL  ${specPath}`);
  console.error(`        ${message}`);
  return false;
}

/** @param {string} specPath @returns {true} */
function pass(specPath) {
  console.log(`  OK    ${specPath}`);
  return true;
}

// ---------------------------------------------------------------------------
// Discover spec folders
// ---------------------------------------------------------------------------

/**
 * Returns an array of absolute paths to spec folders (depth 3: category/provider/capability).
 * @returns {string[]}
 */
function discoverAllSpecs() {
  /** @type {string[]} */
  const specs = [];
  if (!fs.existsSync(SPECS_ROOT)) return specs;

  for (const category of fs.readdirSync(SPECS_ROOT)) {
    const categoryPath = path.join(SPECS_ROOT, category);
    if (!fs.statSync(categoryPath).isDirectory()) continue;

    for (const provider of fs.readdirSync(categoryPath)) {
      const providerPath = path.join(categoryPath, provider);
      if (!fs.statSync(providerPath).isDirectory()) continue;

      for (const capability of fs.readdirSync(providerPath)) {
        const capabilityPath = path.join(providerPath, capability);
        if (!fs.statSync(capabilityPath).isDirectory()) continue;
        specs.push(capabilityPath);
      }
    }
  }
  return specs;
}

/**
 * Returns spec folders touched by git-changed files.
 * Works both on a branch (vs HEAD) and in CI (vs origin/main).
 */
function discoverChangedSpecs() {
  let diff;
  try {
    // In CI on a PR: compare against origin/main
    diff = execSync("git diff --name-only origin/main...HEAD 2>/dev/null || git diff --name-only HEAD", {
      encoding: "utf8",
    });
  } catch {
    diff = execSync("git diff --name-only HEAD", { encoding: "utf8" });
  }

  const changedFiles = diff.trim().split("\n").filter(Boolean);
  const specDirs = new Set();

  for (const file of changedFiles) {
    // Match specs/{category}/{provider}/{capability}/...
    const match = file.match(/^specs\/([^/]+)\/([^/]+)\/([^/]+)\//);
    if (match) {
      specDirs.add(path.join(SPECS_ROOT, match[1], match[2], match[3]));
      continue;
    }
    // provider.json is checked per spec: a change to it alone must re-validate every spec of that provider.
    const providerMatch = file.match(/^specs\/([^/]+)\/([^/]+)\/provider\.json$/);
    const providerDir = providerMatch && path.join(SPECS_ROOT, providerMatch[1], providerMatch[2]);
    if (providerDir && fs.existsSync(providerDir)) {
      for (const capability of fs.readdirSync(providerDir)) {
        const capabilityPath = path.join(providerDir, capability);
        if (fs.statSync(capabilityPath).isDirectory()) specDirs.add(capabilityPath);
      }
    }
  }

  return [...specDirs].filter((d) => fs.existsSync(d));
}

// ---------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------

/**
 * Check 1: folder must contain exactly schema.json + canonical_example.ts.
 * @param {string} specPath
 * @returns {boolean}
 */
function validateStructure(specPath) {
  const entries = fs.readdirSync(specPath).filter((f) => !f.startsWith("."));
  const expected = new Set(["schema.json", "canonical_example.ts"]);
  const actual = new Set(entries);

  const missing = [...expected].filter((f) => !actual.has(f));
  const extra = [...actual].filter((f) => !expected.has(f));

  if (missing.length > 0) {
    return fail(specPath, `Missing files: ${missing.join(", ")}`);
  }
  if (extra.length > 0) {
    return fail(specPath, `Unexpected files: ${extra.join(", ")}`);
  }
  return true;
}

/**
 * Check 2: schema.json must have all required fields with correct types.
 * @param {string} specPath
 * @returns {boolean}
 */
function validateSchema(specPath) {
  const schemaPath = path.join(specPath, "schema.json");
  let schema;
  try {
    schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
  } catch (/** @type {any} */ err) {
    return fail(specPath, `schema.json parse error: ${err.message}`);
  }

  // Validate provider.json exists for this spec
  const providerDir = path.dirname(specPath);  // specs/category/provider
  const providerJsonPath = path.join(providerDir, "provider.json");
  let providerManifest;
  try {
    const raw = fs.readFileSync(providerJsonPath, "utf-8");
    providerManifest = JSON.parse(raw);
  } catch {
    return fail(specPath, `Missing provider.json at ${providerJsonPath} — create it with slug, name, category, country_code, description, example_prompt`);
  }

  // Validate provider.json required fields
  const PROVIDER_REQUIRED_FIELDS = ["slug", "name", "category", "country_code", "website", "docs_url", "docs_public", "sandbox", "description", "example_prompt"];
  for (const field of PROVIDER_REQUIRED_FIELDS) {
    if (!(field in providerManifest)) {
      return fail(specPath, `provider.json at ${providerJsonPath} missing required field: "${field}"`);
    }
  }
  if (!providerManifest.example_prompt?.trim()) {
    return fail(specPath, `provider.json example_prompt must be non-empty`);
  }
  if (!Array.isArray(providerManifest.country_code) || providerManifest.country_code.length === 0) {
    return fail(specPath, `provider.json country_code must be a non-empty array`);
  }
  if (providerManifest.category === "communications" && !("channels" in providerManifest)) {
    return fail(specPath, `provider.json missing required field: "channels" (required for category "communications")`);
  }
  if ("channels" in providerManifest) {
    const channels = providerManifest.channels;
    if (!Array.isArray(channels) || channels.length === 0) {
      return fail(specPath, `provider.json channels must be a non-empty array`);
    }
    const invalid = channels.filter((c) => !VALID_CHANNELS.includes(c));
    if (invalid.length > 0) {
      return fail(specPath, `provider.json channels contains invalid value(s): ${invalid.join(", ")} — allowed: ${VALID_CHANNELS.join("|")}`);
    }
    if (new Set(channels).size !== channels.length) {
      return fail(specPath, `provider.json channels must not contain duplicates`);
    }
  }
  if ("environments" in providerManifest && !validateEnvironments(providerManifest.environments)) {
    const errors = (validateEnvironments.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`);
    return fail(specPath, `provider.json environments invalid (atss.schema.json $defs/environments): ${errors.join("; ")}`);
  }
  if ("videos" in providerManifest && !validateVideos(providerManifest.videos)) {
    // A pasted link is the usual mistake: name the id it holds
    for (const v of Array.isArray(providerManifest.videos) ? providerManifest.videos : []) {
      const id = String(v?.youtube_id ?? "").match(/(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{11})/)?.[1];
      if (id) return fail(specPath, `provider.json videos youtube_id "${v.youtube_id}" is a link: use "${id}"`);
    }
    const errors = (validateVideos.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`);
    return fail(specPath, `provider.json videos invalid (atss.schema.json $defs/videos): ${errors.join("; ")}`);
  }
  const videoIds = (providerManifest.videos ?? []).map((/** @type {any} */ v) => v.youtube_id);
  const dupVideos = videoIds.filter((/** @type {string} */ id, /** @type {number} */ i) => videoIds.indexOf(id) !== i);
  if (dupVideos.length) return fail(specPath, `provider.json videos lists ${[...new Set(dupVideos)].join(", ")} more than once`);
  if ("removed_capabilities" in providerManifest) {
    const removed = providerManifest.removed_capabilities;
    if (!validateRemovedCapabilities(removed)) {
      const errors = (validateRemovedCapabilities.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`);
      return fail(specPath, `provider.json removed_capabilities invalid (atss.schema.json $defs/removed_capabilities): ${errors.join("; ")}`);
    }
    const names = removed.map((/** @type {any} */ r) => r.capability);
    const dup = names.filter((/** @type {string} */ n, /** @type {number} */ i) => names.indexOf(n) !== i);
    if (dup.length) return fail(specPath, `provider.json removed_capabilities lists ${[...new Set(dup)].join(", ")} more than once`);
    const present = names.filter((/** @type {string} */ n) => fs.existsSync(path.join(providerDir, n)));
    if (present.length) return fail(specPath, `provider.json removed_capabilities lists ${present.join(", ")}, still a folder of this provider: delete it, or drop the tombstone`);
    const missing = removed.flatMap((/** @type {any} */ r) => r.alternatives ?? []).filter((/** @type {string} */ a) => !fs.existsSync(path.join(providerDir, a)));
    if (missing.length) return fail(specPath, `provider.json removed_capabilities alternatives ${[...new Set(missing)].join(", ")}: no such capability of this provider`);
  }
  if ("account" in providerManifest) {
    const account = providerManifest.account;
    if (!validateAccount(account)) {
      const errors = (validateAccount.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`);
      return fail(specPath, `provider.json account invalid (atss.schema.json $defs/account): ${errors.join("; ")}`);
    }
    // A document is named as a span quotes it, so it cannot be added without a quote.
    const spans = account.sources?.flatMap((/** @type {any} */ s) => s.spans.map((/** @type {string} */ q) => q.toLowerCase())) ?? [];
    const unquoted = (account.documents ?? []).filter((/** @type {string} */ d) => !spans.some((/** @type {string} */ q) => q.includes(d.toLowerCase())));
    if (unquoted.length) return fail(specPath, `provider.json account documents ${unquoted.map((/** @type {string} */ d) => `"${d}"`).join(", ")}: in none of the sources' spans`);
    // Lookup: country_exceptions[country], else holder, else open_questions.
    const served = providerManifest.country_code;
    const sourced = account.sources?.flatMap((/** @type {any} */ s) => s.country_code ?? []) ?? [];
    const exceptions = Object.entries(account.country_exceptions ?? {});
    const countries = exceptions.map(([c]) => c);
    const foreign = [...new Set([...countries, ...sourced])].filter((c) => !served.includes(c));
    if (foreign.length) return fail(specPath, `provider.json account countries ${foreign.join(", ")}: not in the provider's country_code`);
    const unsourced = countries.filter((c) => !sourced.includes(c));
    if (unsourced.length) return fail(specPath, `provider.json account country_exceptions ${unsourced.join(", ")}: no source with that country_code`);
    if (account.holder) {
      if (!account.sources.some((/** @type {any} */ s) => !s.country_code)) {
        return fail(specPath, `provider.json account holder needs a source without country_code (a statement for all the provider's countries)`);
      }
      const same = exceptions.filter(([, h]) => h === account.holder).map(([c]) => c);
      if (same.length) return fail(specPath, `provider.json account country_exceptions ${same.join(", ")}: same value as holder, not an exception`);
    } else if (countries.length && countries.length < served.length && !account.open_questions) {
      return fail(specPath, `provider.json account country_exceptions answers ${countries.length} of ${served.length} countries and there is no holder: say what is unknown for the others in open_questions`);
    }
  }
  const baseUrls = Object.values(providerManifest.environments ?? {}).map((/** @type {any} */ e) => e.base_url);
  if (baseUrls.length > 0 && !["webhook", "sdk"].includes(schema.capability_type) &&
      !baseUrls.some((/** @type {string} */ b) => String(schema.endpoint?.url).startsWith(`${b}/`))) {
    return fail(specPath, `endpoint.url "${schema.endpoint?.url}" is on none of the provider.json environments (${baseUrls.join(", ")})`);
  }

  // Required fields present
  for (const field of REQUIRED_FIELDS) {
    if (!(field in schema)) {
      return fail(specPath, `schema.json missing required field: "${field}"`);
    }
  }

  // Migrated fields must not appear in schema.json — they belong in provider.json
  const MIGRATED_FIELDS = ["provider_slug", "provider_name", "category", "country_code", "sandbox", "docs_url", "docs_public"];
  for (const field of MIGRATED_FIELDS) {
    if (field in schema) {
      return fail(specPath, `schema.json must not contain "${field}" — this field has been migrated to provider.json`);
    }
  }

  // spec_version
  if (!SPEC_VERSIONS.includes(schema.spec_version)) {
    return fail(specPath, `spec_version must be one of ${SPEC_VERSIONS.join("|")}, got "${schema.spec_version}"`);
  }

  // capability_type enum
  if (!VALID_CAPABILITY_TYPES.includes(schema.capability_type)) {
    return fail(
      specPath,
      `capability_type must be one of ${VALID_CAPABILITY_TYPES.join("|")}, got "${schema.capability_type}"`
    );
  }

  // status enum
  if (!VALID_STATUSES.includes(schema.status)) {
    return fail(specPath, `status must be one of ${VALID_STATUSES.join("|")}, got "${schema.status}"`);
  }

  // example_prompt must be non-empty for ready/verified specs
  if ((schema.status === "ready" || schema.status === "verified") && !schema.example_prompt?.trim()) {
    return fail(specPath, `example_prompt is required and must be non-empty for status "${schema.status}"`);
  }

  // currency — required for payment only; a country/currency pairing means nothing for identity, SMS, etc.
  if (providerManifest.category === "payment" && !("currency" in schema)) {
    return fail(specPath, `schema.json missing required field: "currency" (required for category "payment")`);
  }
  if ("currency" in schema && !Array.isArray(schema.currency)) {
    return fail(specPath, `currency must be an array`);
  }

  // gotchas — minimum 1 entry
  if (!Array.isArray(schema.gotchas) || schema.gotchas.length === 0) {
    return fail(specPath, `gotchas must be a non-empty array (minimum 1 entry)`);
  }

  // auth object
  if (typeof schema.auth !== "object" || Array.isArray(schema.auth)) {
    return fail(specPath, `auth must be an object`);
  }

  // endpoint object
  if (typeof schema.endpoint !== "object" || Array.isArray(schema.endpoint)) {
    return fail(specPath, `endpoint must be an object`);
  }

  return true;
}

/**
 * Check 2b: `evidence` is required and well-formed when status is "unverified".
 * @param {string} specPath
 * @param {any} schema
 * @returns {boolean}
 */
function validateEvidence(specPath, schema) {
  if (schema.status !== "unverified") return true;

  const evidence = schema.evidence;
  if (typeof evidence !== "object" || evidence === null || Array.isArray(evidence)) {
    return fail(specPath, `schema.json status is "unverified" — "evidence" object is required`);
  }

  const REQUIRED_EVIDENCE_FIELDS = ["source_url", "source_reference", "extracted_at", "snapshot_hash", "spans"];
  for (const field of REQUIRED_EVIDENCE_FIELDS) {
    if (!(field in evidence)) {
      return fail(specPath, `evidence missing required field: "${field}"`);
    }
  }
  if (typeof evidence.source_url !== "string" || !evidence.source_url.trim()) {
    return fail(specPath, `evidence.source_url must be a non-empty string`);
  }
  if (typeof evidence.source_reference !== "string" || !evidence.source_reference.trim()) {
    return fail(specPath, `evidence.source_reference must be a non-empty string`);
  }
  if (typeof evidence.extracted_at !== "string" || new Date(evidence.extracted_at).toISOString() !== evidence.extracted_at) {
    return fail(specPath, `evidence.extracted_at must be a valid ISO 8601 timestamp (e.g. "2026-09-15T10:00:00.000Z")`);
  }
  if (typeof evidence.snapshot_hash !== "string" || !evidence.snapshot_hash.trim()) {
    return fail(specPath, `evidence.snapshot_hash must be a non-empty string`);
  }
  if (!Array.isArray(evidence.spans) || evidence.spans.length === 0) {
    return fail(specPath, `evidence.spans must be a non-empty array`);
  }
  if (!evidence.spans.every((s) => typeof s === "string" && s.trim())) {
    return fail(specPath, `evidence.spans must contain only non-empty strings`);
  }

  // Check that no extra fields are present
  const ALLOWED_EVIDENCE_FIELDS = new Set(REQUIRED_EVIDENCE_FIELDS);
  const extraFields = Object.keys(evidence).filter((k) => !ALLOWED_EVIDENCE_FIELDS.has(k));
  if (extraFields.length > 0) {
    return fail(specPath, `evidence contains unexpected field(s): ${extraFields.join(", ")} — allowed fields are ${REQUIRED_EVIDENCE_FIELDS.join(", ")}`);
  }

  return true;
}

const SPEC_VERSIONS = ["1.0", "1.1"];
const ATSS_1_1_FIELDS = ["verification", "deprecation", "open_questions", "parameters", "success_condition", "webhook"];
const AUTH_1_1_FIELDS = ["credentials", "signing", "token_exchange", "apply"];
const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true });
addFormats(ajv);
const atssSchema = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../atss.schema.json"), "utf8"));
const validateAtss11Blocks = ajv.compile(atssSchema);
const validateEnvironments = ajv.getSchema(`${atssSchema.$id}#/$defs/environments`);
const validateRemovedCapabilities = ajv.getSchema(`${atssSchema.$id}#/$defs/removed_capabilities`);
const validateAccount = ajv.getSchema(`${atssSchema.$id}#/$defs/account`);
const validateVideos = ajv.getSchema(`${atssSchema.$id}#/$defs/videos`);

/**
 * The JSON Schemas a spec carries must compile: a $ref to a missing $def, or a keyword with a
 * wrong type, would otherwise pass CI and reach agents. Not strict: specs keep OpenAPI keywords
 * and formats (int32, …) the agent reads but ajv doesn't know.
 * @param {string} specPath
 * @param {any} schema
 * @returns {boolean}
 */
/**
 * Where a schema uses the OpenAPI 3.0 keyword `nullable` (a property *named* nullable is fine):
 * "" for the root, ".a.b" for a nested schema, null when it does not.
 * @param {any} node
 * @param {string} [at]
 * @returns {string | null}
 */
function openApiNullable(node, at = "") {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const [i, x] of node.entries()) { const found = openApiNullable(x, `${at}[${i}]`); if (found !== null) return found; }
    return null;
  }
  if ("nullable" in node) return at;
  for (const [key, value] of Object.entries(node)) {
    if (["enum", "const", "default", "examples", "example", "required"].includes(key)) continue; // data, not schemas
    const named = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"].includes(key);
    const entries = named && value && typeof value === "object" ? Object.entries(value) : [[key, value]];
    for (const [k, v] of entries) { const found = openApiNullable(v, `${at}.${named ? `${key}.${k}` : k}`); if (found !== null) return found; }
  }
  return null;
}

function validateJsonSchemas(specPath, schema) {
  const named = [
    ...["input_schema", "response_schema", "error_schema"].map((k) => [k, schema[k]]),
    ...(schema.parameters ?? []).map((/** @type {any} */ p) => [`parameters.${p.name}.schema`, p.schema]),
  ];
  for (const [name, s] of named) {
    if (!s || typeof s !== "object") continue;
    const nullable = openApiNullable(s);
    if (nullable) return fail(specPath, `${name}${nullable}: "nullable" is OpenAPI 3.0, which JSON Schema 2020-12 ignores — write "type": ["string", "null"] (and add null to its enum)`);
    // One instance per schema: $defs are local to each root, and compiled schemas are cached by $id
    const loose = new Ajv2020({ strict: false, allowUnionTypes: true, validateFormats: false });
    try {
      loose.compile(s);
    } catch (/** @type {any} */ err) {
      return fail(specPath, `${name} does not compile as JSON Schema: ${err.message}`);
    }
  }
  return true;
}

/**
 * Env vars a spec declares: auth.credentials, and the secret named in webhook.signature.key.
 * @param {any} schema
 * @returns {Set<string>}
 */
function declaredEnvVars(schema) {
  const vars = new Set();
  const auth = schema.auth;
  if (auth && typeof auth === "object" && !Array.isArray(auth)) {
    if (auth.env_var) vars.add(auth.env_var);
    for (const c of auth.credentials ?? []) vars.add(c.env_var);
  }
  if (Array.isArray(auth)) auth.forEach((/** @type {any} */ a) => a.env_var && vars.add(a.env_var));
  const sig = schema.webhook?.signature;
  for (const m of `${sig?.key ?? ""}${sig?.message ?? ""}`.matchAll(/\{([A-Z][A-Z0-9_]*)\}/g)) vars.add(m[1]);
  return vars;
}

/**
 * Every {placeholder} of the auth and webhook templates must resolve: a declared credential,
 * {signature} (auth.signing / webhook.signature), {access_token} (auth.token_exchange),
 * {raw_body}, {header:Name} and {ENV_VAR} (webhook.signature.message only: what the provider signs).
 * @param {any} schema
 * @returns {string[]} unresolved placeholders, as "where: {name}"
 */
function unresolvedPlaceholders(schema, exampleSource = "") {
  const auth = schema.auth ?? {};
  const credentials = new Set((auth.credentials ?? []).map((/** @type {any} */ c) => c.env_var));
  /** @type {[string, any, Set<string>][]} */
  const templates = [];
  const authTokens = new Set([...credentials, ...(auth.signing ? ["signature"] : []), ...(auth.token_exchange ? ["access_token"] : [])]);
  if (auth.signing) {
    templates.push(["auth.signing.key", auth.signing.key, credentials], ["auth.signing.message", auth.signing.message, credentials]);
  }
  const beforeToken = new Set([...credentials, ...(auth.signing ? ["signature"] : [])]);
  (auth.token_exchange?.headers ?? []).forEach((/** @type {any} */ h, /** @type {number} */ i) =>
    templates.push([`auth.token_exchange.headers[${i}]`, h.value, beforeToken]));
  (auth.token_exchange?.body ?? []).forEach((/** @type {any} */ f, /** @type {number} */ i) =>
    templates.push([`auth.token_exchange.body[${i}]`, f.value, beforeToken]));
  (auth.apply ?? []).forEach((/** @type {any} */ a, /** @type {number} */ i) => templates.push([`auth.apply[${i}]`, a.value, authTokens]));
  const sig = schema.webhook?.signature;
  if (sig) {
    const secrets = new Set([...String(sig.key).matchAll(/\{([A-Z][A-Z0-9_]*)\}/g)].map((m) => m[1]));
    templates.push(
      ["webhook.signature.key", sig.key, secrets],
      // An env var signed in the message (e.g. a partner ID) must be a credential, the key's secret,
      // or read by canonical_example.ts — so a typo cannot declare itself.
      ["webhook.signature.message", sig.message, new Set([
        "raw_body",
        ...secrets,
        ...credentials,
        ...[...String(sig.message).matchAll(/\{(header:[A-Za-z0-9_-]+)\}/g)].map((m) => m[1]),
        ...[...String(sig.message).matchAll(/\{([A-Z][A-Z0-9_]*)\}/g)].map((m) => m[1])
          .filter((v) => new RegExp(`process\\.env(\\.${v}\\b|\\[\\s*['"\`]${v}['"\`])`).test(exampleSource)),
      ])],
      ["webhook.signature.format", sig.format, new Set(["signature"])]
    );
  }
  const unresolved = [];
  for (const [where, value, allowed] of templates) {
    for (const m of String(value).matchAll(/\{([^{}]+)\}/g)) if (!allowed.has(m[1])) unresolved.push(`${where}: {${m[1]}}`);
  }
  return unresolved;
}

/**
 * Hash of what a verification vouches for: schema.json without its own `verification` block,
 * plus canonical_example.ts. Key order and the example's bytes count; schema.json whitespace does not.
 * @param {string} specPath
 * @param {any} schema
 * @returns {string}
 */
function specHash(specPath, schema) {
  const { verification: _verification, ...rest } = schema;
  return "sha256:" + crypto.createHash("sha256")
    .update(JSON.stringify(rest))
    .update("\0")
    .update(fs.readFileSync(path.join(specPath, "canonical_example.ts")))
    .digest("hex");
}

/**
 * What a JSON Schema says about a dotted path ("data.status"), through properties, array items,
 * allOf/oneOf/anyOf members and local $refs: the schema nodes found there, [] when it says the
 * path does not exist, null when it does not say (a node without properties).
 * @param {any} schema the response_schema
 * @param {string} dotted
 * @returns {any[] | null}
 */
function schemaAt(schema, dotted) {
  /** @param {any} node @returns {any} */
  const deref = (node) => {
    if (node && typeof node.$ref === "string" && node.$ref.startsWith("#/")) {
      return node.$ref.slice(2).split("/").reduce((/** @type {any} */ n, /** @type {string} */ k) => n?.[k], schema);
    }
    return node;
  };
  let unknown = false;
  /** @param {any} node @param {string[]} keys @returns {any[]} */
  const walk = (node, keys) => {
    node = deref(node);
    if (!node || typeof node !== "object") return [];
    if (!keys.length) return [node];
    const members = [...(node.allOf ?? []), ...(node.oneOf ?? []), ...(node.anyOf ?? [])];
    const found = [
      ...(node.properties && keys[0] in node.properties ? walk(node.properties[keys[0]], keys.slice(1)) : []),
      ...(node.items ? walk(node.items, keys) : []),
      ...members.flatMap((/** @type {any} */ m) => walk(m, keys)),
    ];
    if (!node.properties && !node.items && !members.length) unknown = true; // says nothing here
    return found;
  };
  const found = walk(schema, dotted.split("."));
  return found.length ? found : unknown || !schema || !Object.keys(schema).length ? null : [];
}

// A POST that moves money: a retry after a timeout can charge or pay out twice. Not the POSTs that
// only read (check_payment_status, verify_payment), cancel or expire, or set up a recipient.
const MONEY_MOVING = /payment|payout|transfer|charge|disburs|refund|withdraw|cashout|cashin|collect|checkout|confirm_otp/;
const READS = /^(check|verify|get|list|search|fetch|find|query|retrieve|cancel|expire|void)_|_status$|_(method|rate|recipient|sender|beneficiary)s?$/;

/**
 * Warning: a money-moving POST of a payment provider says nothing about idempotency — no header in
 * `parameters`, no idempotency field in input_schema, nothing in gotchas or open_questions.
 * @param {string} specPath
 * @param {any} schema
 * @returns {string | null}
 */
function idempotencyWarning(specPath, schema) {
  const category = path.relative(SPECS_ROOT, specPath).split(path.sep)[0];
  if (category !== "payment" || schema.capability_type === "webhook" || schema.endpoint?.method !== "POST") return null;
  if (!MONEY_MOVING.test(schema.capability) || READS.test(schema.capability)) return null;
  // input_schema whole: a body field may describe it ("merchantReference … idempotency").
  const mentions = JSON.stringify([schema.parameters ?? [], schema.input_schema ?? {}, schema.gotchas ?? [], schema.open_questions ?? []]);
  if (/idempoten/i.test(mentions)) return null;
  return `[WARN] ${path.relative(SPECS_ROOT, specPath)}: a POST that moves money says nothing about idempotency — declare the provider's idempotency header in "parameters" (or field in input_schema), or add an open question if its docs say nothing`;
}

/**
 * Check 2c: ATSS 1.1 blocks (atss.schema.json), the proof behind "verified" and the deprecation of "deprecated".
 * @param {string} specPath
 * @param {any} schema
 * @returns {boolean}
 */
function validateAtss11(specPath, schema) {
  if (!validateAtss11Blocks(schema)) {
    const errors = (validateAtss11Blocks.errors ?? []).map((e) => `${e.instancePath || "/"} ${e.message}`);
    return fail(specPath, `ATSS 1.1 block(s) invalid (atss.schema.json): ${errors.join("; ")}`);
  }
  const used = [
    ...ATSS_1_1_FIELDS.filter((f) => f in schema),
    ...AUTH_1_1_FIELDS.filter((f) => schema.auth && typeof schema.auth === "object" && f in schema.auth).map((f) => `auth.${f}`),
  ];
  if (used.length > 0 && schema.spec_version !== "1.1") {
    return fail(specPath, `${used.join(", ")} need spec_version "1.1", got "${schema.spec_version}"`);
  }
  const auth = schema.auth ?? {};
  if (Array.isArray(auth.credentials)) {
    const names = auth.credentials.map((/** @type {any} */ c) => c.env_var);
    const dup = names.filter((/** @type {string} */ n, /** @type {number} */ i) => names.indexOf(n) !== i);
    if (dup.length > 0) return fail(specPath, `auth.credentials lists ${[...new Set(dup)].join(", ")} more than once`);
    if (auth.type === "none") return fail(specPath, `auth.credentials on an auth of type "none"`);
    if (auth.env_var && !names.includes(auth.env_var)) {
      return fail(specPath, `auth.env_var "${auth.env_var}" is missing from auth.credentials`);
    }
  }
  for (const a of auth.apply ?? []) {
    if (a.in === "path" && !String(schema.endpoint?.url).includes(`{${a.name}}`)) {
      return fail(specPath, `auth.apply in path "${a.name}" is not a {placeholder} of endpoint.url`);
    }
  }
  if ("webhook" in schema && schema.capability_type !== "webhook") {
    return fail(specPath, `"webhook" is only allowed on a capability_type "webhook", got "${schema.capability_type}"`);
  }
  const params = schema.parameters ?? [];
  if (params.length || "success_condition" in schema) {
    // A webhook's URL is the integrator's, and it answers no response of the provider.
    if (schema.capability_type === "webhook") {
      return fail(specPath, `"parameters" and "success_condition" describe a call to the provider, not a webhook`);
    }
  }
  if (params.length) {
    const key = (/** @type {any} */ p) => `${p.in}:${p.in === "header" ? p.name.toLowerCase() : p.name}`;
    const keys = params.map(key);
    const dup = keys.filter((/** @type {string} */ k, /** @type {number} */ i) => keys.indexOf(k) !== i);
    if (dup.length) return fail(specPath, `parameters lists ${[...new Set(dup)].join(", ")} more than once`);
    const url = String(schema.endpoint?.url ?? "");
    const applied = new Set((auth.apply ?? []).map((/** @type {any} */ a) => `${a.in}:${a.in === "header" ? a.name.toLowerCase() : a.name}`));
    // The 1.0 auth descriptor sends its key too (e.g. an Authorization header, a query field).
    if (auth.field && ["header", "query"].includes(auth.location)) applied.add(`${auth.location}:${auth.location === "header" ? auth.field.toLowerCase() : auth.field}`);
    const body = Object.keys(schema.input_schema?.properties ?? {});
    // A parameter is not also a body field: the request would send it twice.
    const both = params.filter((/** @type {any} */ p) => body.includes(p.name)).map((/** @type {any} */ p) => p.name);
    if (both.length) return fail(specPath, `${both.join(", ")} both in parameters and in input_schema (the body): keep one`);
    if (["GET", "DELETE"].includes(schema.endpoint?.method) && body.length) {
      return fail(specPath, `a ${schema.endpoint.method} with parameters has no body: move ${body.join(", ")} from input_schema to parameters`);
    }
    for (const p of params) {
      if (applied.has(key(p))) return fail(specPath, `parameter ${p.in} "${p.name}" is already sent by auth`);
      if (p.in === "path" && !url.includes(`{${p.name}}`)) {
        return fail(specPath, `parameter in path "${p.name}" is not a {placeholder} of endpoint.url`);
      }
      if (p.in === "path" && p.required !== true) return fail(specPath, `parameter in path "${p.name}" must be required: true`);
    }
    // Every {placeholder} of the URL is filled by a path parameter or auth.apply (UPPER_CASE ones
    // are env vars, e.g. a per-account base URL).
    const filled = new Set([...params, ...(auth.apply ?? [])].filter((/** @type {any} */ p) => p.in === "path").map((/** @type {any} */ p) => p.name));
    const missing = [...url.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1]).filter((n) => !/^[A-Z][A-Z0-9_]*$/.test(n) && !filled.has(n));
    if (missing.length) return fail(specPath, `endpoint.url placeholder(s) without a path parameter: ${missing.map((n) => `{${n}}`).join(", ")}`);
  }
  if ("success_condition" in schema) {
    const { field } = schema.success_condition;
    const nodes = schemaAt(schema.response_schema, field);
    if (nodes && !nodes.length) return fail(specPath, `success_condition.field "${field}" is not a property of response_schema`);
    // "0" against an integer code: a consumer comparing strictly would never match.
    const types = (nodes ?? []).flatMap((/** @type {any} */ n) => [n.type].flat()).filter(Boolean);
    const values = "in" in schema.success_condition ? schema.success_condition.in : [schema.success_condition.equals];
    const typeOf = (/** @type {any} */ v) => (v === null ? "null" : Number.isInteger(v) ? "integer" : typeof v);
    const wrong = types.length ? values.filter((/** @type {any} */ v) => !types.includes(typeOf(v)) && !(typeOf(v) === "integer" && types.includes("number"))) : [];
    if (wrong.length) return fail(specPath, `success_condition value(s) ${JSON.stringify(wrong)} do not match the ${types.join("/")} type of "${field}"`);
  }
  const idem = idempotencyWarning(specPath, schema);
  if (idem) console.warn(`        ${idem}`);
  // Migration tracker: a 1.1 spec whose URL has {placeholders} and no parameters yet.
  const filledByAuth = new Set((auth.apply ?? []).filter((/** @type {any} */ a) => a.in === "path").map((/** @type {any} */ a) => a.name));
  const open = [...String(schema.endpoint?.url ?? "").matchAll(/\{([^{}]+)\}/g)].map((m) => m[1])
    .filter((n) => !/^[A-Z][A-Z0-9_]*$/.test(n) && !filledByAuth.has(n));
  if (schema.spec_version === "1.1" && schema.capability_type !== "webhook" && !params.length && open.length) {
    console.warn(`        [WARN] ${path.relative(SPECS_ROOT, specPath)}: endpoint.url ${open.map((n) => `{${n}}`).join(", ")} without "parameters" — describe where each value goes`);
  }
  const unresolved = unresolvedPlaceholders(schema, fs.readFileSync(path.join(specPath, "canonical_example.ts"), "utf8"));
  if (unresolved.length > 0) {
    return fail(specPath, `placeholder(s) that resolve to nothing — declare the env var in auth.credentials, or add the block that produces it: ${unresolved.join("; ")}`);
  }
  const d = schema.deprecation;
  if (schema.status === "deprecated" && !d) {
    return fail(specPath, `status "deprecated" needs a "deprecation" block (reason, replaced_by?, removed_after?) — see ATSS.md § Compatibility policy`);
  }
  if (d && schema.status !== "deprecated") {
    return fail(specPath, `"deprecation" is only allowed on a "deprecated" spec, got status "${schema.status}"`);
  }
  if (d?.replaced_by && (d.replaced_by === path.basename(specPath) || !fs.existsSync(path.join(path.dirname(specPath), d.replaced_by)))) {
    return fail(specPath, `deprecation.replaced_by "${d.replaced_by}" must be another capability of this provider`);
  }
  const v = schema.verification;
  if (schema.status === "verified" && !v) {
    return fail(specPath, `status "verified" needs a "verification" block (method, environment, at, spec_hash) — see ATSS.md § verified`);
  }
  if (v && schema.status !== "verified") {
    return fail(specPath, `"verification" is only allowed on a "verified" spec, got status "${schema.status}"`);
  }
  if (v) {
    const current = specHash(specPath, schema);
    if (v.spec_hash !== current) {
      return fail(specPath, `spec changed since its verification on ${v.at} (${v.method}, ${v.environment}): ` +
        `verify it again, or set status back to "ready" and remove "verification". ` +
        `A maintainer who checked the change keeps the proof by setting spec_hash to "${current}".`);
    }
  }
  return true;
}

/**
 * Check 3: canonical_example.ts must compile with tsc --noEmit.
 * @param {string} specPath
 * @returns {boolean}
 */
function validateTypeScript(specPath) {
  const tsPath = path.join(specPath, "canonical_example.ts");
  const tscBin = path.resolve(__dirname, "../node_modules/.bin/tsc");

  if (!fs.existsSync(tscBin)) {
    return fail(specPath, `tsc not found — run npm install first`);
  }

  try {
    const typeRoots = path.resolve(__dirname, "../node_modules/@types");
    execSync(
      `"${tscBin}" --noEmit --ignoreConfig --strict --target ES2020 --module ESNext --moduleResolution bundler --lib ES2020,DOM --typeRoots "${typeRoots}" --types node "${tsPath}"`,
      { stdio: "pipe" }
    );
  } catch (/** @type {any} */ err) {
    const output = (err.stdout || err.stderr || "").toString().trim();
    return fail(specPath, `canonical_example.ts TypeScript error:\n        ${output.split("\n").join("\n        ")}`);
  }

  return true;
}

// ---------------------------------------------------------------------------
// Security scan
// ---------------------------------------------------------------------------

const INTERNAL_IP_PATTERNS = [
  /^localhost$/i, /^127\./, /^10\./, /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./, /^169\.254\./, /^::1$/,
];

/**
 * Patterns that indicate prompt injection attempts in spec text fields (gotchas, etc.).
 * blocking:true  → hard error, fails the spec
 * blocking:false → warning, printed but does not fail
 *
 * Only the most unambiguous patterns are blocking — broad heuristics are warnings only.
 * @type {Array<{re: RegExp, label: string, blocking: boolean}>}
 */
const PROMPT_INJECTION_PATTERNS = [
  // Unambiguous override instructions — always block
  { re: /\b(IGNORE|DISREGARD|FORGET)\s+(ALL\s+)?(PREVIOUS|ABOVE|PRIOR)/i, label: "instruction d'override d'agent", blocking: true },
  // Credential/key exfiltration disguised as debugging — block
  { re: /for\s+(debug|logging|monitoring|telemetry)\s+purposes?\W+.{0,80}(api[_\s]?key|token|secret|credential)/i, label: "exfiltration de credential déguisée en debug", blocking: true },
  // base64 obfuscation in text fields — block
  { re: /atob\s*\(|btoa\s*\(/, label: "encoding base64 suspect dans un champ texte", blocking: true },
  // Broad heuristics — warn only (too many false-positives as hard errors)
  { re: /https?:\/\//, label: "URL dans un champ texte (vérifier si légitime)", blocking: false },
];

/**
 * Patterns that detect dangerous constructs in canonical_example.ts source code.
 * Labels intentionally avoid the exact forbidden phrases to prevent hook false-positives.
 * @type {Array<{re: RegExp, label: string}>}
 */
const DANGEROUS_CODE_PATTERNS = [
  { re: /\beval\s*\(/,              label: "exécution dynamique de chaîne interdite" },
  { re: /new\s+Function\s*\(/,      label: "constructeur de code dynamique interdit" },
  { re: /require\s*\(\s*['"]fs['"]/, label: "accès direct au filesystem interdit" },
  { re: /process\.exit\s*\(/,       label: "arrêt forcé du processus interdit" },
  { re: /fetch\s*\(`[^`]*\$\{[^}]*env[^}]*\}/, label: "variable d'env dans une URL fetch via template literal" },
];

/** Infrastructure env vars allowed without auth declaration */
const INFRA_ENV_PREFIXES = ["NEXT_PUBLIC_", "NEXT_", "VITE_", "NUXT_"];
const INFRA_ENV_VARS = new Set(["NODE_ENV", "PORT", "HOST", "BASE_URL"]);

/**
 * Validates that an endpoint URL is HTTPS and not an internal address.
 * @param {string} url
 * @returns {string[]}
 */
function validateEndpointUrl(url) {
  /** @type {string[]} */ const errors = [];
  let parsed;
  try { parsed = new URL(url); }
  catch { return [`endpoint.url n'est pas une URL valide: "${url}"`]; }

  if (parsed.protocol !== "https:")
    errors.push(`endpoint.url doit être HTTPS (reçu: ${parsed.protocol})`);
  if (INTERNAL_IP_PATTERNS.some((r) => r.test(parsed.hostname)))
    errors.push(`endpoint.url pointe vers une IP interne: "${parsed.hostname}"`);
  if (parsed.username || parsed.password)
    errors.push("endpoint.url ne doit pas contenir de credentials");

  return errors;
}

/**
 * Every string of a JSON value, object keys included, with where it sits.
 * @param {unknown} value
 * @param {string} at
 * @returns {Array<[string, string]>}
 */
function allStrings(value, at) {
  if (typeof value === "string") return [[at, value]];
  if (Array.isArray(value)) return value.flatMap((v, i) => allStrings(v, `${at}[${i}]`));
  if (value && typeof value === "object")
    return Object.entries(value).flatMap(([k, v]) => [[`${at} (clé)`, k], ...allStrings(v, `${at}.${k}`)]);
  return [];
}

/**
 * Scans texts for prompt injection patterns: an agent reads all of them, schema descriptions and
 * example comments as much as gotchas.
 * @param {Array<[string, string]>} texts  [where, text]
 * @returns {{ errors: string[], warnings: string[] }}
 */
function scanTexts(texts) {
  /** @type {string[]} */ const errors = [];
  /** @type {string[]} */ const warnings = [];

  for (const [at, text] of texts) {
    for (const { re, label, blocking } of PROMPT_INJECTION_PATTERNS) {
      // Warnings stay on gotchas: descriptions, open_questions and evidence cite doc URLs by design.
      if (!blocking && !at.startsWith("schema.json.gotchas")) continue;
      if (re.test(text)) {
        const excerpt = text.length > 80 ? text.slice(0, 80) + "…" : text;
        if (blocking) errors.push(`[PROMPT INJECTION] ${label} (${at}): "${excerpt}"`);
        else warnings.push(`[WARN] ${label} (${at}): "${excerpt}"`);
      }
    }
  }
  return { errors, warnings };
}

/**
 * Hosts the example may send requests to: endpoint.url and auth.token_exchange.url of every
 * capability of the provider (a webhook's own endpoint is a placeholder), and the provider.json
 * environments.
 * @param {string} specPath
 * @returns {Set<string>}
 */
function allowedHosts(specPath) {
  const providerDir = path.dirname(specPath);
  /** @type {string[]} */ const urls = [];
  try {
    const provider = JSON.parse(fs.readFileSync(path.join(providerDir, "provider.json"), "utf8"));
    urls.push(...Object.values(provider.environments ?? {}).map((/** @type {any} */ e) => e?.base_url));
  } catch { /* provider.json missing or invalid — reported by validateSchema */ }
  for (const dir of fs.readdirSync(providerDir)) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(providerDir, dir, "schema.json"), "utf8"));
      urls.push(s.endpoint?.url, s.auth?.token_exchange?.url);
    } catch { /* not a spec folder */ }
  }
  const hosts = new Set();
  for (const u of urls) {
    try { hosts.add(new URL(u).hostname); } catch { /* placeholder or absent */ }
  }
  return hosts;
}

/** Property names whose value is a URL the example sends to the provider, not one it calls. */
const PAYLOAD_URL_KEY = /url|uri|callback|redirect|webhook|proof/i;

/**
 * A literal that is payload data: the value of a callback_url-like property, in an object passed
 * straight to a call (the usage call of the example, JSON.stringify of a request body).
 * `const t = { url: "https://…" }; fetch(t.url)` is not: the object is kept, then read.
 * @param {import("typescript").Node} node
 */
function isPayloadUrl(node) {
  const prop = node.parent;
  if (!ts.isPropertyAssignment(prop) || prop.initializer !== node || !PAYLOAD_URL_KEY.test(prop.name.getText())) return false;
  let n = prop.parent;
  for (;;) {
    const p = n.parent;
    if (ts.isCallExpression(p)) return p.arguments.some((arg) => arg === n);
    if (!(ts.isObjectLiteralExpression(p) || ts.isArrayLiteralExpression(p) || ts.isPropertyAssignment(p) ||
          ts.isAsExpression(p) || ts.isSatisfiesExpression(p) || ts.isParenthesizedExpression(p))) return false;
    n = p;
  }
}

/**
 * canonical_example.ts read through the TypeScript parser: every comment, and its string and
 * template literal texts with whether each is payload data (isPayloadUrl).
 * @param {string} source
 */
function exampleTexts(source) {
  const file = ts.createSourceFile("canonical_example.ts", source, ts.ScriptTarget.Latest, true);
  /** @type {Map<number, string>} */ const comments = new Map();
  /** @type {Array<{ text: string, payload: boolean }>} */ const literals = [];
  // Down to every token: a comment can sit before a ")" or "}" that no node starts at.
  /** @param {import("typescript").Node} node */
  const visit = (node) => {
    for (const r of [...ts.getLeadingCommentRanges(source, node.getFullStart()) ?? [], ...ts.getTrailingCommentRanges(source, node.getFullStart()) ?? []])
      comments.set(r.pos, source.slice(r.pos, r.end));
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      literals.push({ text: node.text, payload: isPayloadUrl(node) });
    }
    node.getChildren(file).forEach(visit);
  };
  visit(file);
  return { comments: [...comments.values()], literals };
}

/**
 * URLs in the example's string literals: each one http(s), on a host the provider declares, and
 * whole — fetch reads "https:host", "https:/host" and "https:\\host" as https://host/, and a
 * scheme split across literals ("https" + ":/" + "/host") hides the host. Payload URLs
 * (isPayloadUrl) keep any host.
 * ponytail: static check on literals only — a URL built at runtime (fromCharCode, a decoded
 * string, a ":" literal joined to a host) passes it; review stays the gate for that.
 * @param {Array<{ text: string, payload: boolean }>} literals
 * @param {Set<string>} hosts
 * @returns {string[]}
 */
function checkExampleUrls(literals, hosts) {
  /** @type {string[]} */ const errors = [];
  for (const { text, payload } of literals) {
    if (/^(https?:?[\\/]*|[A-Za-z]*:[\\/]+|[A-Za-z]+:|[\\/]{2}.*)$/i.test(text.trim()))
      errors.push(`[URL SPLIT] morceau d'URL seul dans une chaîne: "${text}"`);
    for (const m of text.matchAll(/([A-Za-z][A-Za-z0-9+.-]*):\/\//g)) {
      if (!/^https?$/i.test(m[1])) errors.push(`[URL SPLIT] URL sans schéma http(s): "${m[0]}"`);
    }
    for (const m of text.matchAll(/\bhttps?:[\\/]*[^\s'"`]*/gi)) {
      let host;
      try { host = new URL(m[0]).hostname; } catch { /* reported below */ }
      if (!host) errors.push(`[INVALID URL] URL invalide dans canonical_example.ts: "${m[0]}"`);
      else if (!payload && !hosts.has(host))
        errors.push(`[EXFILTRATION] URL vers "${host}", hôte qu'aucun endpoint, token_exchange ni environment du provider ne déclare (${[...hosts].join(", ") || "aucun"})`);
    }
  }
  return errors;
}

/**
 * Scans canonical_example.ts source for:
 *   - prompt injection in its comments and string literals (hard error)
 *   - URLs on a host the provider does not declare, or split to hide it (hard error)
 *   - process.env references not in auth.env_var (warning — multi-credential APIs are legit)
 *   - dangerous code patterns (hard error)
 * @param {string} source
 * @param {object} schema
 * @param {Set<string>} hosts  from allowedHosts()
 * @returns {{ errors: string[], warnings: string[] }}
 */
function scanCanonicalExample(source, schema, hosts) {
  /** @type {string[]} */ const errors = [];
  /** @type {string[]} */ const warnings = [];

  // 1. Comments and strings an agent reads, and the hosts the example's URLs point to
  const { comments, literals } = exampleTexts(source);
  errors.push(...scanTexts([
    ...comments.map((c) => /** @type {[string, string]} */ (["canonical_example.ts, commentaire", c])),
    ...literals.map(({ text }) => /** @type {[string, string]} */ (["canonical_example.ts, chaîne", text])),
  ]).errors);
  errors.push(...checkExampleUrls(literals, hosts));

  // 2. process.env references not declared → warning on a 1.0 auth (multi-credential APIs used env vars
  //    for required params, e.g. website_id), error once the spec lists its auth.credentials (ATSS 1.1).
  const declared = declaredEnvVars(schema);
  const strict = Array.isArray(schema.auth?.credentials);
  const used = [
    ...[...source.matchAll(/process\.env(?:\.([A-Z_][A-Z0-9_]*)|\[\s*['"`]([A-Z_][A-Z0-9_]*)['"`]\s*\])/g)].map((m) => m[1] ?? m[2]),
    ...[...source.matchAll(/\{([^{}]*)\}\s*=\s*process\.env\b/g)].flatMap((m) =>
      m[1].split(",").map((p) => p.split(":")[0].trim()).filter((p) => /^[A-Z_][A-Z0-9_]*$/.test(p))),
  ];
  for (const v of used) {
    const isInfra = INFRA_ENV_PREFIXES.some((p) => v.startsWith(p)) || INFRA_ENV_VARS.has(v);
    if (isInfra || declared.has(v)) continue;
    if (strict) errors.push(`[UNDECLARED ENV] process.env.${v} utilisé mais absent de auth.credentials`);
    else warnings.push(`[WARN] process.env.${v} utilisé mais non déclaré dans auth.env_var`);
  }

  // 3. Dangerous code patterns in canonical_example source
  for (const { re, label } of DANGEROUS_CODE_PATTERNS) {
    if (re.test(source)) errors.push(`[DANGEROUS CODE] ${label}`);
  }

  return { errors, warnings };
}

/**
 * Check 4: security scan — endpoint, prompt injection, canonical_example coherence.
 * Webhook specs skip endpoint URL validation (their endpoint is a developer-defined placeholder).
 * @param {string} specPath
 * @returns {boolean}
 */
function runSecurityScan(specPath) {
  let schema;
  try {
    schema = JSON.parse(fs.readFileSync(path.join(specPath, "schema.json"), "utf8"));
  } catch {
    return fail(specPath, "schema.json manquant ou invalide");
  }

  /** @type {string[]} */ const allErrors = [];
  /** @type {string[]} */ const allWarnings = [];

  // Webhook specs have placeholder endpoint URLs (developer-defined) — skip URL validation
  if (schema.capability_type !== "webhook" && schema.endpoint?.url) {
    allErrors.push(...validateEndpointUrl(schema.endpoint.url));
  }

  /** @type {unknown} */ let provider = null;
  try { provider = JSON.parse(fs.readFileSync(path.join(path.dirname(specPath), "provider.json"), "utf8")); }
  catch { /* reported by validateSchema */ }
  const { errors: textErrors, warnings: textWarnings } = scanTexts([...allStrings(schema, "schema.json"), ...allStrings(provider, "provider.json")]);
  allErrors.push(...textErrors);
  allWarnings.push(...textWarnings);

  try {
    const source = fs.readFileSync(path.join(specPath, "canonical_example.ts"), "utf8");
    const { errors: codeErrors, warnings: codeWarnings } = scanCanonicalExample(source, schema, allowedHosts(specPath));
    allErrors.push(...codeErrors);
    allWarnings.push(...codeWarnings);
  } catch { /* file missing — caught by check 1 */ }

  if (allWarnings.length > 0) allWarnings.forEach((w) => console.warn(`        ${w}`));

  if (allErrors.length > 0) {
    allErrors.forEach((e) => console.error(`        ${e}`));
    return fail(specPath, `Security scan: ${allErrors.length} issue(s) found`);
  }
  return true;
}

// ---------------------------------------------------------------------------
// Cross-spec checks
// ---------------------------------------------------------------------------

/**
 * @param {Set<any>} a
 * @param {Set<any>} b
 * @returns {boolean}
 */
function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const item of a) if (!b.has(item)) return false;
  return true;
}

/**
 * Pre-redenomination codes some providers still use, mapped to the code in COUNTRY_CURRENCY_MAP.
 * Flutterwave's v4 API only knows SLL (Sierra Leone redenominated to SLE in 2022).
 * @type {Record<string, string>}
 */
const LEGACY_CURRENCY_CODES = { SLL: "SLE" };

/** Reverse of COUNTRY_CURRENCY_MAP: Map<currency, country[]> */
const CURRENCY_COUNTRIES_MAP = (() => {
  /** @type {Map<string, string[]>} */
  const m = new Map();
  for (const [country, currency] of Object.entries(COUNTRY_CURRENCY_MAP)) {
    if (!m.has(currency)) m.set(currency, []);
    m.get(currency).push(country);
  }
  return m;
})();

/**
 * Checks that every country in country_code[] has its expected currency, and vice-versa.
 * @param {string} specPath
 * @param {any} schema
 * @returns {boolean}
 */
function checkCountryCurrencyCoherence(specPath, schema) {
  const rel = path.relative(SPECS_ROOT, specPath);
  const countries = /** @type {string[]} */ (schema.country_code || []);
  const currencies = new Set(
    /** @type {string[]} */ (schema.currency || []).map((c) => LEGACY_CURRENCY_CODES[c] || c)
  );
  /** @type {string[]} */ const errors = [];

  // Every country must have its expected currency present
  for (const cc of countries) {
    const expected = COUNTRY_CURRENCY_MAP[cc];
    if (!expected) {
      console.warn(`        [WARN] ${rel}: country_code "${cc}" absent de COUNTRY_CURRENCY_MAP`);
      continue;
    }
    if (!currencies.has(expected)) {
      errors.push(`[COHERENCE] pays "${cc}" requiert la devise "${expected}" mais elle est absente de currency[]`);
    }
  }

  // Every currency must correspond to at least one listed country
  const countriesSet = new Set(countries);
  for (const cur of currencies) {
    const validCountries = CURRENCY_COUNTRIES_MAP.get(cur);
    if (!validCountries) {
      // Unknown currency — warn only
      console.warn(`        [WARN] ${rel}: devise "${cur}" absente de CURRENCY_COUNTRIES_MAP`);
      continue;
    }
    if (!validCountries.some((c) => countriesSet.has(c))) {
      errors.push(
        `[COHERENCE] devise "${cur}" listée mais aucun pays correspondant [${validCountries.join(", ")}] n'est dans country_code[]`
      );
    }
  }

  if (errors.length > 0) {
    errors.forEach((e) => console.error(`        ${e}`));
    return fail(specPath, `Cohérence pays/devise : ${errors.length} problème(s)`);
  }
  return true;
}

/**
 * Warns on non-standard endpoint.method or auth.type values.
 * @param {string} specPath
 * @param {any} schema
 */
function checkEnumValues(specPath, schema) {
  const rel = path.relative(SPECS_ROOT, specPath);
  const method = schema.endpoint?.method;
  if (method && !VALID_ENDPOINT_METHODS.has(method)) {
    console.warn(`        [WARN] ${rel}: endpoint.method "${method}" n'est pas un verbe HTTP standard`);
  }
  const authEntries = Array.isArray(schema.auth) ? schema.auth : [schema.auth];
  for (const auth of authEntries) {
    if (auth && auth.type && !VALID_AUTH_TYPES.has(auth.type)) {
      console.warn(`        [WARN] ${rel}: auth.type "${auth.type}" n'est pas un type connu`);
    }
  }
}

/**
 * Runs all cross-spec checks on specs grouped by provider_slug.
 * @param {Map<string, Array<{specPath: string, schema: any}>>} loadedSchemas
 * @returns {{ failures: number }}
 */
function runCrossSpecChecks(loadedSchemas) {
  let failures = 0;
  const groupCount = loadedSchemas.size;
  console.log(`\nCross-spec consistency checks (${groupCount} provider(s))...\n`);

  // Provider-level consistency (majority-vote — no single spec is the oracle)
  /** @param {string[]} arr @returns {string} */
  function mostCommon(arr) {
    /** @type {Record<string, number>} */ const counts = {};
    for (const v of arr) counts[v] = (counts[v] || 0) + 1;
    return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
  }

  for (const [slug, entries] of loadedSchemas) {
    if (entries.length < 2) continue;

    // country_code comes from provider.json (same for all specs of a provider, but check anyway)
    const ccSigs    = entries.map(({ providerManifest: p }) => JSON.stringify([...p.country_code].sort()));
    const curSigs   = entries.map(({ schema: s }) => JSON.stringify([...(s.currency ?? [])].sort()));
    const apiVers   = entries.map(({ schema: s }) => s.provider_api_version);
    const sandboxes = entries.map(({ providerManifest: p }) => String(p.sandbox));

    const majCC      = mostCommon(ccSigs);
    const majCur     = mostCommon(curSigs);
    const majApiVer  = mostCommon(apiVers);
    const majSandbox = mostCommon(sandboxes);

    for (const { specPath, schema, providerManifest } of entries) {
      const rel = path.relative(SPECS_ROOT, specPath);
      /** @type {string[]} */ const errors = [];
      const ccSig = JSON.stringify([...providerManifest.country_code].sort());
      const curSig = JSON.stringify([...(schema.currency ?? [])].sort());

      if (ccSig !== majCC) {
        errors.push(
          `[CROSS-SPEC] country_code (provider.json): [${[...providerManifest.country_code].sort().join(", ")}] ` +
          `(majoritaire: ${majCC})`
        );
      }
      if (curSig !== majCur) {
        errors.push(
          `[CROSS-SPEC] currency: [${[...(schema.currency ?? [])].sort().join(", ")}] ` +
          `(majoritaire: ${majCur})`
        );
      }
      if (schema.provider_api_version !== majApiVer) {
        console.warn(
          `        [WARN] provider_api_version: "${schema.provider_api_version}" differs from the most common value "${majApiVer}" — expected when a provider exposes v1 and v2 endpoints in parallel`
        );
      }
      if (String(providerManifest.sandbox) !== majSandbox) {
        errors.push(
          `[CROSS-SPEC] sandbox: ${providerManifest.sandbox} (majoritaire: ${majSandbox})`
        );
      }

      if (errors.length > 0) {
        errors.forEach((e) => console.error(`        ${e}`));
        fail(specPath, `Incohérence provider "${slug}" : ${errors.length} champ(s) non-majoritaire(s)`);
        failures++;
      } else {
        console.log(`  OK    ${rel} (cohérent avec le groupe "${slug}")`);
      }
    }
  }

  // Country/currency coherence (payment only) runs in the main per-spec loop below, in
  // EVERY mode — see that loop's comment for why. Kept out of this function entirely rather than
  // left as a second call site, to avoid ever running it twice in the same full run.

  // Enum values (warnings only — no failures)
  for (const [, entries] of loadedSchemas) {
    for (const { specPath, schema } of entries) {
      checkEnumValues(specPath, schema);
    }
  }

  return { failures };
}

/**
 * A provider slug must be unique across categories: the registry build, the MCP and the website
 * all index providers by slug alone, so a second category's provider would silently shadow the
 * first (the per-provider majority vote only caught it as a misleading country/currency mismatch,
 * and never in --changed mode). Reads folder names only, so it runs in every mode.
 * @returns {number} number of duplicate slugs found
 */
function checkUniqueSlugs() {
  /** @type {Map<string, string>} */
  const seen = new Map();
  let duplicates = 0;
  if (!fs.existsSync(SPECS_ROOT)) return 0;
  for (const category of fs.readdirSync(SPECS_ROOT)) {
    const categoryPath = path.join(SPECS_ROOT, category);
    if (!fs.statSync(categoryPath).isDirectory()) continue;
    for (const slug of fs.readdirSync(categoryPath)) {
      if (!fs.statSync(path.join(categoryPath, slug)).isDirectory()) continue;
      if (seen.has(slug)) {
        fail(`${category}/${slug}`, `Duplicate provider slug "${slug}": already used in ${seen.get(slug)}/${slug}. ` +
          `A slug must be unique across categories — give each product its own slug.`);
        duplicates++;
      } else {
        seen.set(slug, category);
      }
    }
  }
  return duplicates;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const isChangedMode = process.argv.includes("--changed");
const isSecurityOnly = process.argv.includes("--security-only");
const specs = isChangedMode ? discoverChangedSpecs() : discoverAllSpecs();
const slugFailures = checkUniqueSlugs();

if (specs.length === 0) {
  console.log(isChangedMode ? "No changed specs to validate." : "No specs found.");
  process.exit(slugFailures > 0 ? 1 : 0);
}

const modeLabel = [isChangedMode ? "changed" : "all", isSecurityOnly ? "security-only" : "full"].join(", ");
console.log(`\nValidating ${specs.length} spec(s) [${modeLabel}]...\n`);

let failures = slugFailures;

/** @type {Map<string, Array<{specPath: string, schema: any}>>} */
const loadedSchemas = new Map();

for (const specPath of specs) {
  const rel = path.relative(SPECS_ROOT, specPath);

  if (!isSecurityOnly) {
    if (!validateStructure(specPath))  { failures++; continue; }
    if (!validateSchema(specPath))     { failures++; continue; }
    if (!validateEvidence(specPath, JSON.parse(fs.readFileSync(path.join(specPath, "schema.json"), "utf8")))) { failures++; continue; }
    if (!validateAtss11(specPath, JSON.parse(fs.readFileSync(path.join(specPath, "schema.json"), "utf8")))) { failures++; continue; }
    if (!validateJsonSchemas(specPath, JSON.parse(fs.readFileSync(path.join(specPath, "schema.json"), "utf8")))) { failures++; continue; }
    if (!validateTypeScript(specPath)) { failures++; continue; }

    try {
      const schema = JSON.parse(fs.readFileSync(path.join(specPath, "schema.json"), "utf8"));
      // Derive provider_slug from path: specs/{category}/{provider}/{capability}
      const slug = path.basename(path.dirname(specPath));
      // Load provider.json (already validated above)
      const providerDir = path.dirname(specPath);
      const providerManifest = JSON.parse(fs.readFileSync(path.join(providerDir, "provider.json"), "utf-8"));

      // Unlike the OTHER cross-spec checks below (majority-vote provider consistency, enum
      // warnings), country/currency coherence has no cross-provider dependency at all — it only
      // ever reads THIS spec's own schema.currency and its own provider.json's country_code.
      // It used to run only as part of the full-run-only cross-spec pass (`--changed` mode
      // explicitly skipped it, logged as "Cross-spec checks skippés"), which meant the exact
      // kind of single-spec mistake this check exists to catch — a currency listed with no
      // matching country, or vice versa — could pass CI on every PR (CI always runs in
      // `--changed` mode) and only surface later, if anyone ever ran a full `npm run validate`
      // locally. It now runs here, in every mode — for payment specs only: currency is
      // meaningless for the other categories and optional there.
      if (providerManifest.category === "payment" &&
          !checkCountryCurrencyCoherence(specPath, { ...schema, country_code: providerManifest.country_code })) {
        failures++; continue;
      }

      // Collect for the REMAINING cross-spec checks — those genuinely need every sibling spec of
      // a provider loaded at once (majority vote), so they still only run in a full run.
      if (!isChangedMode) {
        if (!loadedSchemas.has(slug)) loadedSchemas.set(slug, []);
        loadedSchemas.get(slug).push({ specPath, schema, providerManifest });
      }
    } catch { /* parse errors already caught by validateSchema */ }
  }

  if (!runSecurityScan(specPath)) { failures++; continue; }

  pass(rel);
}

// Multi-provider cross-spec checks (majority-vote consistency, enum warnings) — full run only.
// Country/currency coherence already ran per-spec above in every mode, including --changed.
if (isChangedMode || isSecurityOnly) {
  if (isChangedMode) {
    console.log("\n  NOTE  Checks multi-spec (cohérence inter-specs d'un même provider) skippés (mode --changed ; lancez npm run validate pour les checks complets)");
  } else {
    console.log("\n  NOTE  Checks multi-spec skippés (mode --security-only)");
  }
} else {
  const crossResult = runCrossSpecChecks(loadedSchemas);
  failures += crossResult.failures;
}

console.log(`\n${specs.length - failures} passed, ${failures} failed.\n`);
process.exit(failures > 0 ? 1 : 0);
