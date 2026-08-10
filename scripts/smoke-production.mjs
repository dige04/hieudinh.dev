import { promises as fs } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = path.resolve(SCRIPT_DIRECTORY, "..");
const DEFAULT_BASE_URL = "https://hieudinh.dev/";
const PRODUCTION_ORIGIN = "https://hieudinh.dev";
const SHA_ENVIRONMENT_KEYS = [
  "EXPECTED_COMMIT_SHA",
  "PUBLIC_COMMIT_SHA",
  "COMMIT_SHA",
  "WORKERS_CI_COMMIT_SHA",
  "GITHUB_SHA",
  "CF_PAGES_COMMIT_SHA",
  "CI_COMMIT_SHA",
  "BUILD_COMMIT_SHA",
];
const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_RETRIES = 2;
const MAX_TIMEOUT_MS = 60_000;
const MAX_RETRIES = 5;

function compareStrings(left, right) {
  return left === right ? 0 : left < right ? -1 : 1;
}

class UsageError extends Error {}

function printHelp() {
  console.log(`Usage: node scripts/smoke-production.mjs [options]

Run the read-only post-deploy HTTP contract. The default target is https://hieudinh.dev/.

Options:
  --base-url <url>             Override BASE_URL (local HTTP mocks are supported)
  --expected-sha <sha>         Explicit release SHA expectation
  --timeout-ms <milliseconds>  Per-request timeout (default: ${DEFAULT_TIMEOUT_MS})
  --retries <count>            Bounded transient retry count (default: ${DEFAULT_RETRIES})
  --slash-path <path>          Canonical trailing-slash route to probe
  --missing-path <path>        Known missing route to probe
  --redirects-file <file>      Checked-in redirects file to verify
  --help                       Show this help without making a request

BASE_URL, EXPECTED_COMMIT_SHA, SMOKE_TIMEOUT_MS, SMOKE_RETRIES,
SMOKE_SLASH_PATH, SMOKE_MISSING_PATH, and SMOKE_REDIRECTS_FILE are also supported.`);
}

function parseInteger(value, name, minimum, maximum) {
  if (!/^\d+$/.test(String(value))) throw new UsageError(`${name} must be an integer`);
  const parsed = Number(value);
  if (parsed < minimum || parsed > maximum) throw new UsageError(`${name} must be between ${minimum} and ${maximum}`);
  return parsed;
}

function parseArguments(argv) {
  let baseUrl;
  let expectedSha;
  let timeoutMs;
  let retries;
  let slashPath;
  let missingPath;
  let redirectsFile;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") return { help: true };
    if (["--base-url", "--url"].includes(argument)) {
      baseUrl = argv[++index];
      if (!baseUrl) throw new UsageError(`${argument} requires a URL`);
      continue;
    }
    if (argument.startsWith("--base-url=") || argument.startsWith("--url=")) {
      baseUrl = argument.slice(argument.indexOf("=") + 1);
      if (!baseUrl) throw new UsageError(`${argument.split("=")[0]} requires a URL`);
      continue;
    }
    if (argument === "--expected-sha") {
      expectedSha = argv[++index];
      if (!expectedSha) throw new UsageError("--expected-sha requires a value");
      continue;
    }
    if (argument.startsWith("--expected-sha=")) {
      expectedSha = argument.slice(argument.indexOf("=") + 1);
      if (!expectedSha) throw new UsageError("--expected-sha requires a value");
      continue;
    }
    if (argument === "--timeout-ms") {
      timeoutMs = parseInteger(argv[++index], "--timeout-ms", 100, MAX_TIMEOUT_MS);
      continue;
    }
    if (argument.startsWith("--timeout-ms=")) {
      timeoutMs = parseInteger(argument.slice(argument.indexOf("=") + 1), "--timeout-ms", 100, MAX_TIMEOUT_MS);
      continue;
    }
    if (argument === "--retries") {
      retries = parseInteger(argv[++index], "--retries", 0, MAX_RETRIES);
      continue;
    }
    if (argument.startsWith("--retries=")) {
      retries = parseInteger(argument.slice(argument.indexOf("=") + 1), "--retries", 0, MAX_RETRIES);
      continue;
    }
    const stringOptions = new Map([
      ["--slash-path", "slashPath"],
      ["--missing-path", "missingPath"],
      ["--redirects-file", "redirectsFile"],
    ]);
    if (stringOptions.has(argument)) {
      const value = argv[++index];
      if (!value) throw new UsageError(`${argument} requires a value`);
      if (stringOptions.get(argument) === "slashPath") slashPath = value;
      if (stringOptions.get(argument) === "missingPath") missingPath = value;
      if (stringOptions.get(argument) === "redirectsFile") redirectsFile = value;
      continue;
    }
    let handledStringOption = false;
    for (const [option, key] of stringOptions) {
      if (argument.startsWith(`${option}=`)) {
        const value = argument.slice(argument.indexOf("=") + 1);
        if (!value) throw new UsageError(`${option} requires a value`);
        if (key === "slashPath") slashPath = value;
        if (key === "missingPath") missingPath = value;
        if (key === "redirectsFile") redirectsFile = value;
        handledStringOption = true;
        break;
      }
    }
    if (handledStringOption) continue;
    if (argument.startsWith("-")) throw new UsageError(`unknown option: ${argument}`);
    throw new UsageError(`unexpected argument: ${argument}`);
  }

  return {
    help: false,
    baseUrl: baseUrl ?? process.env.BASE_URL ?? DEFAULT_BASE_URL,
    expectedSha,
    timeoutMs: timeoutMs ?? (process.env.SMOKE_TIMEOUT_MS ? parseInteger(process.env.SMOKE_TIMEOUT_MS, "SMOKE_TIMEOUT_MS", 100, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS),
    retries: retries ?? (process.env.SMOKE_RETRIES ? parseInteger(process.env.SMOKE_RETRIES, "SMOKE_RETRIES", 0, MAX_RETRIES) : DEFAULT_RETRIES),
    slashPath: slashPath ?? process.env.SMOKE_SLASH_PATH,
    missingPath: missingPath ?? process.env.SMOKE_MISSING_PATH,
    redirectsFile: redirectsFile ?? process.env.SMOKE_REDIRECTS_FILE,
  };
}

function isUnknownSha(value) {
  return /^(?:unknown|undefined|null|none|n\/a)$/i.test(value.trim());
}

function isUsableSha(value) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return Boolean(normalized) && !isUnknownSha(normalized) && !/^0+$/i.test(normalized) && /^[0-9a-f]{7,64}$/i.test(normalized);
}

function expectedShaFromEnvironment(cliValue) {
  if (cliValue !== undefined) return { source: "--expected-sha", value: cliValue.trim() };
  for (const key of SHA_ENVIRONMENT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(process.env, key)) return { source: key, value: String(process.env[key] ?? "").trim() };
  }
  try {
    const value = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: REPOSITORY_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return { source: "git HEAD", value };
  } catch {
    return { source: "unavailable", value: "" };
  }
}

function parseBaseUrl(rawValue) {
  let url;
  try {
    url = new URL(rawValue);
  } catch {
    throw new UsageError(`BASE_URL is not a valid URL: ${rawValue}`);
  }
  if (!['http:', 'https:'].includes(url.protocol)) throw new UsageError("BASE_URL must use http or https");
  if (url.username || url.password) throw new UsageError("BASE_URL must not include credentials");
  if (url.search || url.hash) throw new UsageError("BASE_URL must not include a query or fragment");
  if (url.pathname !== "/" && url.pathname !== "") throw new UsageError("BASE_URL must identify an origin, not a nested path");
  url.pathname = "/";
  return url;
}

function normalizePath(value, name) {
  if (!value.startsWith("/")) throw new UsageError(`${name} must start with /`);
  if (/[\\\u0000-\u0020]/.test(value) || /%(?![0-9a-f]{2})/i.test(value) || /%(?:2f|5c)/i.test(value)) throw new UsageError(`${name} contains an unsafe path`);
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    throw new UsageError(`${name} contains an invalid percent escape`);
  }
  if (decoded.split("/").some((segment) => segment === ".." || segment === ".") || decoded.includes("\\")) throw new UsageError(`${name} contains traversal`);
  return value;
}

function makeRequestUrl(baseUrl, pathOrUrl) {
  try {
    return new URL(pathOrUrl, baseUrl);
  } catch {
    throw new UsageError(`invalid request URL: ${pathOrUrl}`);
  }
}

function parseHtml(html) {
  const markers = [];
  const stylesheets = [];
  const pageLinks = [];
  const pattern = /<([A-Za-z][\w:-]*)(?:\s[^<>]*?)?>/g;
  const attributesPattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  const decodeEntities = (value) => value.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|#39|lt|gt);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "quot") return '"';
    if (lower === "apos" || lower === "#39") return "'";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    const codePoint = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
    return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : match;
  });
  const attrs = (tag) => {
    const tagName = /^<\s*([A-Za-z][\w:-]*)/.exec(tag)?.[1]?.toLowerCase() ?? "";
    const start = tag.indexOf(tagName) + tagName.length + 1;
    const attributes = new Map();
    attributesPattern.lastIndex = Math.max(0, start);
    let match;
    while ((match = attributesPattern.exec(tag)) !== null) {
      const key = match[1].toLowerCase();
      if (!attributes.has(key)) attributes.set(key, decodeEntities(match[2] ?? match[3] ?? match[4] ?? ""));
    }
    return { tagName, attributes };
  };

  let match;
  while ((match = pattern.exec(html)) !== null) {
    const { tagName, attributes } = attrs(match[0]);
    const releaseData = ["data-release-sha", "data-commit-sha", "data-release-commit", "data-sha"];
    for (const key of releaseData) if (attributes.has(key)) markers.push(attributes.get(key));
    if (tagName === "meta") {
      const metaName = (attributes.get("name") || attributes.get("property") || "").toLowerCase();
      if (["release-sha", "commit-sha", "release-commit"].includes(metaName) && attributes.has("content")) markers.push(attributes.get("content"));
    }
    const rel = (attributes.get("rel") || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (tagName === "link" && rel.includes("stylesheet") && attributes.has("href")) stylesheets.push(attributes.get("href"));
    if (tagName === "a" && attributes.has("href")) pageLinks.push(attributes.get("href"));
  }
  return { markers, stylesheets, pageLinks };
}

function isHashedAsset(pathname) {
  const name = path.posix.basename(pathname);
  const stem = name.replace(/\.[^.]+$/, "");
  return stem.split(/[._-]/).some((part) => part.length >= 8 && /^[A-Za-z0-9_-]+$/.test(part) && /[A-Z0-9_-]/.test(part));
}

function cacheDirectives(value) {
  return String(value || "").split(",").map((part) => part.trim().toLowerCase()).filter(Boolean);
}

function maxAgeValues(value) {
  return cacheDirectives(value).flatMap((directive) => {
    const match = /^max-age\s*=\s*(\d+)$/.exec(directive);
    return match ? [Number(match[1])] : [];
  });
}

function assertHeader(errors, response, name, predicate, message) {
  const value = response.headers.get(name);
  if (!predicate(value)) errors.push(`${name}: ${message}${value ? ` (observed ${JSON.stringify(value)})` : " (missing)"}`);
  return value;
}

function addError(errors, message) {
  errors.push(message);
}

async function request(url, options) {
  let lastError;
  for (let attempt = 0; attempt <= options.retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);
    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: { "user-agent": "hieudinh-smoke/1" },
      });
      const body = await response.text();
      clearTimeout(timer);
      if (attempt < options.retries && [408, 425, 429].includes(response.status) || attempt < options.retries && response.status >= 500) {
        continue;
      }
      return { response, body };
    } catch (error) {
      clearTimeout(timer);
      lastError = error;
      if (attempt >= options.retries) break;
    }
  }
  throw new Error(lastError?.name === "AbortError" ? `request timed out after ${options.timeoutMs}ms` : `request failed: ${lastError?.message || String(lastError)}`);
}

function parseRedirectFile(text, errors, label) {
  const redirects = [];
  for (const [lineNumber, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const fields = line.split(/\s+/);
    if (fields.length !== 3) {
      errors.push(`${label}:${lineNumber + 1}: migration must include source, destination, and permanent status`);
      continue;
    }
    const [source, destination, status] = fields;
    if (!source.startsWith("/") || !destination.startsWith("/") || /^https?:\/\//i.test(source) || /^https?:\/\//i.test(destination)) {
      errors.push(`${label}:${lineNumber + 1}: domain redirects are not valid checked-in migrations`);
      continue;
    }
    try {
      normalizePath(source, `${label}:${lineNumber + 1} source`);
      normalizePath(destination, `${label}:${lineNumber + 1} destination`);
    } catch (error) {
      errors.push(error.message);
    }
    if (!/^30[18]!?$/.test(status)) {
      errors.push(`${label}:${lineNumber + 1}: migration status must be 301 or 308`);
      continue;
    }
    redirects.push({ source, destination, status: Number.parseInt(status, 10) });
  }
  return redirects;
}

async function loadRedirects(options, errors) {
  const candidates = [];
  if (options.redirectsFile) candidates.push(path.resolve(options.redirectsFile));
  else candidates.push(path.join(REPOSITORY_ROOT, "dist", "_redirects"), path.join(REPOSITORY_ROOT, "public", "_redirects"));
  for (const candidate of candidates) {
    try {
      const text = await fs.readFile(candidate, "utf8");
      return parseRedirectFile(text, errors, path.relative(REPOSITORY_ROOT, candidate) || candidate);
    } catch (error) {
      if (error.code !== "ENOENT" || options.redirectsFile) {
        errors.push(`cannot read redirects file ${candidate}: ${error.code || error.message}`);
        return [];
      }
    }
  }
  return [];
}

async function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`smoke-production: FAIL\n- usage: ${error.message}`);
      console.error("- use --help for supported options");
      process.exitCode = 2;
      return;
    }
    throw error;
  }
  if (options.help) {
    printHelp();
    return;
  }

  const errors = [];
  let baseUrl;
  try {
    baseUrl = parseBaseUrl(options.baseUrl);
  } catch (error) {
    console.error(`smoke-production: FAIL\n- usage: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  const isProduction = baseUrl.origin === PRODUCTION_ORIGIN;
  if (isProduction && baseUrl.protocol !== "https:") errors.push("production BASE_URL must use HTTPS");
  const expected = expectedShaFromEnvironment(options.expectedSha);
  if (!isUsableSha(expected.value)) {
    errors.push(`exact expected release SHA is unavailable or invalid (${expected.source})`);
    console.error("smoke-production: FAIL");
    for (const error of [...new Set(errors)].sort(compareStrings)) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }

  const requestOptions = { timeoutMs: options.timeoutMs, retries: options.retries };
  const requestPath = (pathOrUrl) => makeRequestUrl(baseUrl, pathOrUrl).toString();
  let root;
  let rootHtml;
  let parsedRoot;
  try {
    root = await request(requestPath("/"), requestOptions);
    if (root.response.status !== 200) addError(errors, `root: expected 200, observed ${root.response.status}`);
    if (root.response.headers.get("location")) addError(errors, `root: unexpected redirect to ${root.response.headers.get("location")}`);
    const responseUrl = new URL(root.response.url || requestPath("/"));
    if (responseUrl.hostname !== baseUrl.hostname || responseUrl.port !== baseUrl.port) addError(errors, `root: response host changed to ${responseUrl.host}`);
    rootHtml = root.body;
    parsedRoot = parseHtml(rootHtml);
    if (!/<html\b/i.test(rootHtml) || !/<body\b/i.test(rootHtml)) addError(errors, "root: response is not an HTML document");
    const rootShaValues = parsedRoot.markers.filter((value) => typeof value === "string").map((value) => value.trim());
    if (!rootShaValues.length) addError(errors, "root: release SHA marker is missing");
    for (const value of rootShaValues) {
      if (!isUsableSha(value)) addError(errors, "root: release SHA marker is empty, unknown, or malformed");
      else if (value !== expected.value) addError(errors, `root: expected SHA ${expected.value}, observed ${value}`);
    }
    assertHeader(errors, root.response, "cache-control", (value) => {
      const directives = cacheDirectives(value);
      const ages = maxAgeValues(value);
      return ages.length === 1 && ages[0] === 0 && directives.includes("must-revalidate") && !directives.includes("immutable");
    }, "HTML must be revalidating with max-age=0, must-revalidate, and no immutable");
    assertHeader(errors, root.response, "etag", (value) => Boolean(value?.trim()), "HTML must expose an ETag");
  } catch (error) {
    addError(errors, `root: ${error.message}`);
  }

  let version;
  try {
    version = await request(requestPath("/version.json"), requestOptions);
    if (version.response.status !== 200) addError(errors, `version.json: expected 200, observed ${version.response.status}`);
    if (version.response.headers.get("location")) addError(errors, "version.json: unexpected redirect");
    const parsed = JSON.parse(version.body);
    if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error("release document is not an object");
    const values = [parsed.commit, parsed.sha, parsed.commitSha, parsed.commit_sha, parsed.releaseSha].filter((value) => value !== undefined);
    if (!values.length) addError(errors, "version.json: release SHA field is missing");
    for (const value of values) {
      if (typeof value !== "string" || !isUsableSha(value)) addError(errors, "version.json: release SHA is empty, unknown, or malformed");
      else if (value !== expected.value) addError(errors, `version.json: expected SHA ${expected.value}, observed ${value}`);
    }
    if (new Set(values).size > 1) addError(errors, "version.json: release identity fields disagree");
  } catch (error) {
    addError(errors, `version.json: ${error.message}`);
  }

  const stylesheetPaths = [];
  if (parsedRoot) {
    for (const raw of parsedRoot.stylesheets) {
      try {
        const url = makeRequestUrl(baseUrl, raw);
        if (url.origin === baseUrl.origin && url.pathname.startsWith("/_astro/") && path.posix.extname(url.pathname).toLowerCase() === ".css") stylesheetPaths.push(url.pathname);
      } catch (error) {
        addError(errors, `root stylesheet ${JSON.stringify(raw)}: ${error.message}`);
      }
    }
  }
  const uniqueStylesheets = [...new Set(stylesheetPaths)].sort(compareStrings);
  if (!uniqueStylesheets.length) addError(errors, "root: no referenced /_astro CSS stylesheet");
  for (const stylesheetPath of uniqueStylesheets) {
    if (!isHashedAsset(stylesheetPath)) addError(errors, `asset ${stylesheetPath}: filename is not content-hashed`);
    try {
      const asset = await request(requestPath(stylesheetPath), requestOptions);
      if (asset.response.status !== 200) addError(errors, `asset ${stylesheetPath}: expected 200, observed ${asset.response.status}`);
      const directives = cacheDirectives(asset.response.headers.get("cache-control"));
      const ages = maxAgeValues(asset.response.headers.get("cache-control"));
      if (ages.length !== 1 || ages[0] !== 31_536_000 || !directives.includes("immutable")) addError(errors, `asset ${stylesheetPath}: expected exactly one-year immutable caching`);
    } catch (error) {
      addError(errors, `asset ${stylesheetPath}: ${error.message}`);
    }
  }

  const missingPath = options.missingPath ? normalizePath(options.missingPath, "SMOKE_MISSING_PATH") : "/__smoke_missing__-not-found/";
  try {
    const missing = await request(requestPath(missingPath), requestOptions);
    if (missing.response.status !== 404) addError(errors, `missing route ${missingPath}: expected 404, observed ${missing.response.status}`);
    if (missing.response.headers.get("location")) addError(errors, `missing route ${missingPath}: unexpected redirect`);
    if (!/<html\b/i.test(missing.body) || !/\b404\b/i.test(missing.body)) addError(errors, `missing route ${missingPath}: response is not the custom 404 document`);
  } catch (error) {
    addError(errors, `missing route ${missingPath}: ${error.message}`);
  }

  let slashPath = options.slashPath;
  if (!slashPath && parsedRoot) {
    const candidates = parsedRoot.pageLinks.map((raw) => {
      try {
        const url = makeRequestUrl(baseUrl, raw);
        return url.origin === baseUrl.origin ? url.pathname : null;
      } catch {
        return null;
      }
    }).filter((value) => value && value !== "/" && value.endsWith("/"));
    slashPath = candidates.sort(compareStrings)[0];
  }
  if (slashPath) {
    slashPath = normalizePath(slashPath, "SMOKE_SLASH_PATH");
    if (slashPath === "/" || !slashPath.endsWith("/")) slashPath = `${slashPath}/`;
    const untrailedPath = slashPath.slice(0, -1);
    try {
      const untrailed = await request(requestPath(untrailedPath), requestOptions);
      if (![301, 308].includes(untrailed.response.status)) addError(errors, `slash ${untrailedPath}: expected permanent redirect, observed ${untrailed.response.status}`);
      const location = untrailed.response.headers.get("location");
      if (!location) addError(errors, `slash ${untrailedPath}: redirect Location is missing`);
      else {
        const locationUrl = makeRequestUrl(baseUrl, location);
        if (locationUrl.origin !== baseUrl.origin || locationUrl.pathname !== slashPath) addError(errors, `slash ${untrailedPath}: expected Location ${slashPath}, observed ${location}`);
      }
      const trailed = await request(requestPath(slashPath), requestOptions);
      if (trailed.response.status !== 200) addError(errors, `slash ${slashPath}: expected 200, observed ${trailed.response.status}`);
      if (trailed.response.headers.get("location")) addError(errors, `slash ${slashPath}: canonical URL redirects again`);
    } catch (error) {
      addError(errors, `slash ${slashPath}: ${error.message}`);
    }
  } else {
    console.log("smoke-production: slash canonicalization not applicable (root-only output exposes no non-root route)");
  }

  if (isProduction) {
    try {
      const www = await request("https://www.hieudinh.dev/", requestOptions);
      if (![301, 308].includes(www.response.status)) addError(errors, `www: expected permanent redirect to apex, observed ${www.response.status}`);
      const location = www.response.headers.get("location");
      if (!location) addError(errors, "www: permanent redirect Location is missing");
      else if (makeRequestUrl(baseUrl, location).toString() !== `${PRODUCTION_ORIGIN}/`) addError(errors, `www: expected Location ${PRODUCTION_ORIGIN}/, observed ${location}`);
    } catch (error) {
      addError(errors, `www: ${error.message}`);
    }
  } else {
    console.log("smoke-production: www redirect check skipped for caller-supplied non-production BASE_URL");
  }

  const migrations = await loadRedirects(options, errors);
  for (const migration of migrations) {
    try {
      const response = await request(requestPath(migration.source), requestOptions);
      if (response.response.status !== migration.status) addError(errors, `migration ${migration.source}: expected ${migration.status}, observed ${response.response.status}`);
      const location = response.response.headers.get("location");
      if (!location) addError(errors, `migration ${migration.source}: Location is missing`);
      else {
        const locationUrl = makeRequestUrl(baseUrl, location);
        const expectedDestination = makeRequestUrl(baseUrl, migration.destination);
        if (locationUrl.origin !== baseUrl.origin || locationUrl.pathname !== expectedDestination.pathname || locationUrl.search !== expectedDestination.search) addError(errors, `migration ${migration.source}: expected Location ${migration.destination}, observed ${location}`);
      }
    } catch (error) {
      addError(errors, `migration ${migration.source}: ${error.message}`);
    }
  }
  if (!migrations.length) console.log("smoke-production: no checked-in path migrations to probe");

  const uniqueErrors = [...new Set(errors)].sort(compareStrings);
  if (uniqueErrors.length) {
    console.error("smoke-production: FAIL");
    for (const error of uniqueErrors) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  console.log(`smoke-production: PASS (${baseUrl.origin}; expected SHA ${expected.value}; ${uniqueStylesheets.length} immutable asset(s); ${migrations.length} migration(s))`);
}

main().catch((error) => {
  console.error("smoke-production: FAIL");
  console.error(`- fatal: ${error?.message || String(error)}`);
  process.exitCode = 1;
});
