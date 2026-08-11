import { promises as fs } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const REPOSITORY_ROOT = path.resolve(SCRIPT_DIRECTORY, "..");
const DEFAULT_DIST_DIRECTORY = path.join(REPOSITORY_ROOT, "dist");
const SITE_ORIGIN = "https://hieudinh.dev";
const SITE_HOST = "hieudinh.dev";
const MAX_FILES = 20_000;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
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
const TEXT_INDEX_EXTENSIONS = new Set([".html", ".json", ".xml", ".txt", ".rss", ".atom"]);
const HTML_URL_ATTRIBUTES = new Set([
  "action",
  "cite",
  "data",
  "href",
  "poster",
  "src",
]);
const MARKER_DATA_ATTRIBUTES = new Set([
  "data-commit-sha",
  "data-release-commit",
  "data-release-sha",
  "data-sha",
]);
const MARKER_META_NAMES = new Set([
  "commit-sha",
  "release-commit",
  "release-sha",
]);

function compareStrings(left, right) {
  return left === right ? 0 : left < right ? -1 : 1;
}

class UsageError extends Error {}

function printHelp() {
  console.log(`Usage: node scripts/validate-dist.mjs [options] [dist-directory]

Validate a prerendered static output directory without network access.

Options:
  --dist <directory>          Output directory (default: dist/)
  --source-root <directory>   Repository/source root (default: script parent)
  --expected-sha <sha>        Explicit release SHA for this probe
  --help                      Show this help

DIST_DIR, SOURCE_ROOT, and EXPECTED_COMMIT_SHA are also supported.`);
}

function parseArguments(argv) {
  let distDirectory;
  let sourceRoot;
  let expectedSha;
  let positionalDirectory;

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      return { help: true };
    }
    if (argument === "--dist" || argument === "--directory" || argument === "--dist-dir") {
      distDirectory = argv[++index];
      if (!distDirectory) {
        throw new UsageError(`${argument} requires a directory`);
      }
      continue;
    }
    if (argument.startsWith("--dist=") || argument.startsWith("--directory=") || argument.startsWith("--dist-dir=")) {
      distDirectory = argument.slice(argument.indexOf("=") + 1);
      if (!distDirectory) {
        throw new UsageError(`${argument.split("=")[0]} requires a directory`);
      }
      continue;
    }
    if (argument === "--source-root") {
      sourceRoot = argv[++index];
      if (!sourceRoot) {
        throw new UsageError("--source-root requires a directory");
      }
      continue;
    }
    if (argument.startsWith("--source-root=")) {
      sourceRoot = argument.slice(argument.indexOf("=") + 1);
      if (!sourceRoot) {
        throw new UsageError("--source-root requires a directory");
      }
      continue;
    }
    if (argument === "--expected-sha") {
      expectedSha = argv[++index];
      if (!expectedSha) {
        throw new UsageError("--expected-sha requires a value");
      }
      continue;
    }
    if (argument.startsWith("--expected-sha=")) {
      expectedSha = argument.slice(argument.indexOf("=") + 1);
      if (!expectedSha) {
        throw new UsageError("--expected-sha requires a value");
      }
      continue;
    }
    if (argument.startsWith("-")) {
      throw new UsageError(`unknown option: ${argument}`);
    }
    if (positionalDirectory) {
      throw new UsageError(`unexpected argument: ${argument}`);
    }
    positionalDirectory = argument;
  }

  return {
    distDirectory: distDirectory ?? positionalDirectory ?? process.env.DIST_DIR ?? DEFAULT_DIST_DIRECTORY,
    sourceRoot: sourceRoot ?? process.env.SOURCE_ROOT ?? REPOSITORY_ROOT,
    expectedSha,
    help: false,
  };
}

function asAbsoluteDirectory(value, label) {
  const resolved = path.resolve(value);
  if (resolved === path.parse(resolved).root) {
    throw new UsageError(`refusing to inspect the filesystem root as ${label}`);
  }
  return resolved;
}

function isUnknownSha(value) {
  return /^(?:unknown|undefined|null|none|n\/a)$/i.test(value.trim());
}

function isUsableSha(value) {
  const normalized = typeof value === "string" ? value.trim() : "";
  return Boolean(normalized) && !isUnknownSha(normalized) && !/^0+$/i.test(normalized) && /^[0-9a-f]{7,64}$/i.test(normalized);
}

function readExpectedSha(cliValue, sourceRoot) {
  if (cliValue !== undefined) {
    return { source: "--expected-sha", value: cliValue.trim() };
  }

  for (const key of SHA_ENVIRONMENT_KEYS) {
    if (Object.prototype.hasOwnProperty.call(process.env, key)) {
      return { source: key, value: String(process.env[key] ?? "").trim() };
    }
  }

  try {
    const value = execFileSync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: sourceRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return { source: "git HEAD", value };
  } catch {
    return { source: "unavailable", value: "" };
  }
}

async function walkDirectory(rootDirectory) {
  const files = [];
  const errors = [];

  async function visit(directory, relativeDirectory) {
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      errors.push(`cannot read ${relativeDirectory || "."}: ${error.code || error.message}`);
      return;
    }

    entries.sort((left, right) => compareStrings(left.name, right.name));
    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name);
      const relativePath = toPosixPath(path.join(relativeDirectory, entry.name));
      if (entry.isSymbolicLink()) {
        errors.push(`symbolic link is not allowed: ${relativePath}`);
        continue;
      }
      if (entry.isDirectory()) {
        await visit(absolutePath, relativePath);
        continue;
      }
      if (!entry.isFile()) {
        errors.push(`unsupported filesystem entry: ${relativePath}`);
        continue;
      }
      try {
        const stat = await fs.stat(absolutePath);
        files.push({ absolutePath, relativePath, size: stat.size });
      } catch (error) {
        errors.push(`cannot stat ${relativePath}: ${error.code || error.message}`);
      }
    }
  }

  try {
    const rootStat = await fs.lstat(rootDirectory);
    if (!rootStat.isDirectory()) {
      errors.push(`output path is not a directory: ${rootDirectory}`);
    } else if (rootStat.isSymbolicLink()) {
      errors.push("output directory must not be a symbolic link");
    } else {
      await visit(rootDirectory, "");
    }
  } catch (error) {
    errors.push(`cannot inspect output directory: ${error.code || error.message}`);
  }

  files.sort((left, right) => compareStrings(left.relativePath, right.relativePath));
  return { files, errors };
}

function toPosixPath(value) {
  return value.split(path.sep).join("/");
}

function fileExtension(relativePath) {
  return path.posix.extname(relativePath).toLowerCase();
}

function getFileMap(files) {
  return new Map(files.map((file) => [file.relativePath, file]));
}

async function readUtf8(file, errors, label = file.relativePath) {
  try {
    return await fs.readFile(file.absolutePath, "utf8");
  } catch (error) {
    errors.push(`cannot read ${label}: ${error.code || error.message}`);
    return "";
  }
}

function decodeHtmlEntities(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|#39|lt|gt);/gi, (match, entity) => {
    const lower = entity.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "quot") return '"';
    if (lower === "apos" || lower === "#39") return "'";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    const codePoint = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
    return Number.isFinite(codePoint) ? String.fromCodePoint(codePoint) : match;
  });
}

function parseTagAttributes(tagText) {
  const nameMatch = /^<\s*([A-Za-z][\w:-]*)/.exec(tagText);
  if (!nameMatch) return { name: "", attributes: new Map() };
  const name = nameMatch[1].toLowerCase();
  const attributes = new Map();
  const attributeText = tagText.slice(nameMatch[0].length);
  const attributePattern = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let match;
  while ((match = attributePattern.exec(attributeText)) !== null) {
    const key = match[1].toLowerCase();
    const value = decodeHtmlEntities(match[2] ?? match[3] ?? match[4] ?? "");
    if (!attributes.has(key)) attributes.set(key, value);
  }
  return { name, attributes };
}

function parseHtmlDocument(html) {
  const tags = [];
  const pattern = /<([A-Za-z][\w:-]*)(?:\s[^<>]*?)?>/g;
  let match;
  while ((match = pattern.exec(html)) !== null) {
    tags.push({ source: match[0], ...parseTagAttributes(match[0]) });
  }

  const markers = [];
  const ids = new Set();
  const references = [];
  const stylesheetReferences = [];

  const addReference = (raw, kind, tagName, attributes) => {
    if (raw === undefined || raw === null) return;
    const value = raw.trim();
    if (!value) return;
    const reference = { raw: value, kind, tagName, attributes };
    references.push(reference);
    if (kind === "stylesheet") stylesheetReferences.push(reference);
  };

  for (const tag of tags) {
    const { name, attributes } = tag;
    const id = attributes.get("id");
    if (id) ids.add(id);
    if (name === "a" && attributes.get("name")) ids.add(attributes.get("name"));

    for (const [attributeName, attributeValue] of attributes) {
      if (MARKER_DATA_ATTRIBUTES.has(attributeName)) {
        markers.push(attributeValue);
      }
      if (HTML_URL_ATTRIBUTES.has(attributeName)) {
        if (attributeName === "data" && name !== "object") continue;
        addReference(attributeValue, attributeName, name, attributes);
      }
      if (attributeName === "srcset") {
        for (const candidate of attributeValue.split(",")) {
          const candidateUrl = candidate.trim().split(/\s+/, 1)[0];
          addReference(candidateUrl, "srcset", name, attributes);
        }
      }
    }

    const rel = (attributes.get("rel") || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (name === "link" && rel.includes("stylesheet") && attributes.has("href")) {
      const reference = references.find((item) => item.raw === attributes.get("href") && item.tagName === name && item.attributes === attributes);
      if (reference) {
        reference.kind = "stylesheet";
        stylesheetReferences.push(reference);
      } else {
        addReference(attributes.get("href"), "stylesheet", name, attributes);
      }
    }
    if (name === "link" && rel.includes("canonical") && attributes.has("href")) {
      const reference = references.find((item) => item.raw === attributes.get("href") && item.tagName === name && item.attributes === attributes);
      if (reference) reference.kind = "canonical";
      else addReference(attributes.get("href"), "canonical", name, attributes);
    }
    if (name === "meta") {
      const metaName = (attributes.get("name") || attributes.get("property") || "").toLowerCase();
      if (MARKER_META_NAMES.has(metaName) && attributes.has("content")) {
        markers.push(attributes.get("content"));
      }
      if (["og:image", "og:url", "twitter:image", "twitter:url"].includes(metaName) && attributes.has("content")) {
        addReference(attributes.get("content"), "meta", name, attributes);
      }
    }
    if (attributes.has("style")) {
      for (const url of extractCssUrls(attributes.get("style"))) addReference(url, "style", name, attributes);
    }
  }

  for (const styleBlock of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi)) {
    for (const url of extractCssUrls(styleBlock[1])) addReference(url, "style", "style", new Map());
  }

  return { markers, ids, references, stylesheetReferences };
}

function extractCssUrls(css) {
  const urls = [];
  for (const match of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (value) urls.push(value);
  }
  for (const match of css.matchAll(/@import\s+(?:"([^"]*)"|'([^']*)')/gi)) {
    const value = (match[1] ?? match[2] ?? "").trim();
    if (value) urls.push(value);
  }
  return urls;
}

function outputRouteForFile(relativePath) {
  if (relativePath === "index.html") return "/";
  if (relativePath.endsWith("/index.html")) return `/${relativePath.slice(0, -"index.html".length)}`;
  if (relativePath.endsWith(".html")) return `/${relativePath.slice(0, -".html".length)}`;
  return `/${relativePath}`;
}

function sourceRouteForFile(relativePath) {
  if (relativePath.endsWith(".html")) return outputRouteForFile(relativePath);
  return `/${relativePath}`;
}

function isContentHashedAsset(relativePath) {
  const name = path.posix.basename(relativePath);
  const stem = name.replace(/\.[^.]+$/, "");
  return stem.split(/[._-]/).slice(1).some((part) => /^[A-Za-z0-9_-]{8,64}$/.test(part));
}

function validateRawPath(rawPath) {
  if (/[\\\u0000-\u0020]/.test(rawPath)) return "contains whitespace or a control character";
  if (/%(?![0-9a-f]{2})/i.test(rawPath)) return "contains an invalid percent escape";
  if (/%(?:2f|5c)/i.test(rawPath)) return "contains an encoded slash or backslash";
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return "contains an invalid percent escape";
  }
  if (decoded.includes("\\")) return "contains a backslash";
  const segments = decoded.split("/");
  if (segments.includes("..")) return "contains traversal";
  if (segments.includes(".")) return "contains a dot path segment";
  return null;
}

function isHttpUrl(value) {
  return /^(?:https?:)?\/\//i.test(value);
}

function resolveReference(rawValue, sourceRoute, kind) {
  const raw = decodeHtmlEntities(rawValue.trim());
  if (!raw || /^mailto:/i.test(raw) || /^tel:/i.test(raw) || /^data:/i.test(raw)) return { external: true };
  if (/^(?:javascript|vbscript|file):/i.test(raw)) {
    return { error: "uses a forbidden URL scheme" };
  }

  const rawPath = raw.split(/[?#]/, 1)[0];
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(raw) || /^(?:https?:)?\/\//i.test(raw)) {
    const rawPathError = validateRawPath(rawPath || "/");
    if (rawPathError) return { error: `${rawPathError} in ${rawPath || "/"}` };
  }

  let url;
  try {
    if (raw.startsWith("//")) url = new URL(`https:${raw}`);
    else if (isHttpUrl(raw)) url = new URL(raw);
    else if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(raw)) return { external: true };
    else url = new URL(raw, `${SITE_ORIGIN}${sourceRoute}`);
  } catch {
    return { error: "is malformed" };
  }

  const pathError = validateRawPath(url.pathname);
  if (pathError) return { error: `${pathError} in ${url.pathname}` };

  const isCanonicalOrigin = url.hostname === SITE_HOST && (url.protocol === "https:") && (url.port === "");
  const sameHost = url.hostname === SITE_HOST;
  if (!isCanonicalOrigin) {
    if (kind === "canonical" || sameHost) return { error: "must use https://hieudinh.dev as its canonical origin" };
    return { external: true };
  }

  if (kind === "canonical" && (url.search || url.hash)) return { error: "canonical URL must not include query or fragment" };
  return { external: false, url };
}

function candidateOutputPaths(pathname) {
  const clean = pathname.replace(/^\/+/, "");
  if (!clean) return ["index.html"];
  if (clean.endsWith("/")) return [`${clean}index.html`];
  return [clean, `${clean}/index.html`, `${clean}.html`];
}

function resolveOutputFile(pathname, fileMap) {
  let decodedPathname;
  try {
    decodedPathname = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  for (const candidate of candidateOutputPaths(decodedPathname)) {
    if (fileMap.has(candidate)) return fileMap.get(candidate);
  }
  return null;
}

function fragmentValue(url) {
  if (!url.hash || url.hash === "#") return "";
  try {
    return decodeURIComponent(url.hash.slice(1));
  } catch {
    return null;
  }
}

function collectUrlLikeStrings(value, output) {
  if (typeof value === "string") {
    const candidate = value.trim();
    if (/^(?:#|\/|\.\.?\/|https?:\/\/|\/\/)/.test(candidate)) output.push(candidate);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectUrlLikeStrings(item, output);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectUrlLikeStrings(item, output);
  }
}

function collectXmlUrlLikeStrings(text) {
  const values = [];
  for (const match of text.matchAll(/<(loc|link|url|href|src)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
    values.push(match[2].trim());
  }
  for (const match of text.matchAll(/\b(?:href|src|url|loc)\s*=\s*["']([^"']+)["']/gi)) values.push(match[1]);
  for (const match of text.matchAll(/https?:\/\/[^\s<>'"]+/gi)) values.push(match[0]);
  return values;
}

function collectTextUrlLikeStrings(text) {
  const values = [];
  for (const match of text.matchAll(/(?:^|[\s"'=>(])((?:https?:\/\/|\/\/|\/|\.\.?\/)[^\s<>'"`]*)/g)) values.push(match[1]);
  return values;
}

function parseFrontmatter(text) {
  const match = /^\uFEFF?---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (!match) return null;
  let draftValue;
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^\s*([A-Za-z][\w-]*)\s*:\s*(.*?)\s*$/.exec(line);
    if (!field) continue;
    const key = field[1].toLowerCase();
    const value = field[2].replace(/\s+#.*$/, "").trim().replace(/^("|')([\s\S]*)\1$/, "$2");
    if (key === "draft") draftValue = value;
  }
  return { draftValue };
}

function githubSlug(value) {
  if (typeof value !== "string") return "";
  return value
    .toLowerCase()
    .replace(/[^\S ]/gu, "")
    .replace(/[\p{Cc}\p{Cf}\p{P}\p{S}]/gu, "")
    .replace(/ /g, "-");
}

function publicRouteIdForEntryId(entryId) {
  const segments = entryId.split("/");
  if (segments.at(-1) === "index") segments.pop();
  return segments.join("/");
}

function astroEntryIdentity(relativeEntryPath) {
  const withoutExtension = relativeEntryPath.replace(/\.(?:md|mdx)$/i, "");
  const rawSegments = withoutExtension.split("/");
  const segments = rawSegments.map((segment) => githubSlug(segment));
  const emptySlugSegments = rawSegments.flatMap((segment, index) => (segments[index] === "" ? [segment] : []));
  if (emptySlugSegments.length) return { emptySlugSegments };
  if (segments.length > 1 && segments.at(-1) === "index") segments.pop();
  const entryId = segments.join("/");
  return { entryId, publicRouteId: publicRouteIdForEntryId(entryId) };
}

async function collectDraftIds(sourceRoot, errors) {
  const contentRoot = path.join(sourceRoot, "src", "content");
  let entries;
  try {
    entries = await fs.readdir(contentRoot, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return { draftIds: [], rootDraftEntries: 0 };
    errors.push(`cannot read source content directory: ${error.code || error.message}`);
    return { draftIds: [], rootDraftEntries: 0 };
  }

  const draftIds = new Set();
  let rootDraftEntries = 0;
  const sourceFiles = [];
  async function visit(directory, collection, relativeDirectory) {
    let children;
    try {
      children = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      errors.push(`cannot read source content ${toPosixPath(path.relative(contentRoot, directory))}: ${error.code || error.message}`);
      return;
    }
    children.sort((left, right) => compareStrings(left.name, right.name));
    for (const child of children) {
      const absolutePath = path.join(directory, child.name);
      if (child.isSymbolicLink()) {
        errors.push(`source content symbolic link is not allowed: ${toPosixPath(path.relative(sourceRoot, absolutePath))}`);
      } else if (child.isDirectory()) {
        await visit(absolutePath, collection, path.join(relativeDirectory, child.name));
      } else if (child.isFile() && [".md", ".mdx"].includes(fileExtension(child.name))) {
        sourceFiles.push({ absolutePath, collection, relativeDirectory, fileName: child.name });
      }
    }
  }

  entries.sort((left, right) => compareStrings(left.name, right.name));
  for (const collectionEntry of entries) {
    if (collectionEntry.isDirectory() && !collectionEntry.isSymbolicLink()) {
      await visit(path.join(contentRoot, collectionEntry.name), collectionEntry.name, "");
    }
  }

  for (const sourceFile of sourceFiles.sort((left, right) => {
    const a = `${left.collection}/${left.relativeDirectory}/${left.fileName}`;
    const b = `${right.collection}/${right.relativeDirectory}/${right.fileName}`;
    return compareStrings(a, b);
  })) {
    const relativeEntryPath = path.posix.join(
      sourceFile.relativeDirectory ? toPosixPath(sourceFile.relativeDirectory) : "",
      sourceFile.fileName,
    ).replace(/^\.\//, "");
    const entryIdentity = astroEntryIdentity(relativeEntryPath);
    if (entryIdentity.emptySlugSegments) {
      for (const segment of entryIdentity.emptySlugSegments) {
        errors.push(`source content ${toPosixPath(path.relative(sourceRoot, sourceFile.absolutePath))}: authored path segment has an empty GitHub slug: ${segment}`);
      }
      continue;
    }
    let text;
    try {
      text = await fs.readFile(sourceFile.absolutePath, "utf8");
    } catch (error) {
      errors.push(`cannot read source content ${toPosixPath(path.relative(sourceRoot, sourceFile.absolutePath))}: ${error.code || error.message}`);
      continue;
    }
    const frontmatter = parseFrontmatter(text);
    if (!frontmatter) continue;
    const draftValue = frontmatter.draftValue;
    if (draftValue !== undefined && !["true", "false"].includes(draftValue.toLowerCase())) {
      errors.push(`invalid draft value in ${toPosixPath(path.relative(sourceRoot, sourceFile.absolutePath))}`);
      continue;
    }
    const isDraft = draftValue === undefined || draftValue.toLowerCase() === "true";
    if (!isDraft) continue;

    if (entryIdentity.publicRouteId === "") rootDraftEntries += 1;
    else draftIds.add(entryIdentity.publicRouteId);
  }
  return { draftIds: [...draftIds].sort(compareStrings), rootDraftEntries };
}

function containsDraftId(value, draftId) {
  const normalizedValue = value.replace(/\\/g, "/").toLowerCase();
  const normalizedId = draftId.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!normalizedId) return false;
  const escaped = normalizedId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, "i").test(normalizedValue);
}

function parseHeaders(text, errors) {
  const globalSelector = "/*";
  const astroSelector = "/_astro/*";
  const expectedAssetCacheControl = "public, max-age=31536000, immutable";
  const expectedSecurityHeaders = new Map([
    ["x-content-type-options", "nosniff"],
    ["referrer-policy", "strict-origin-when-cross-origin"],
  ]);
  const blocks = [];
  let current;
  for (const [lineNumber, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    if (/^\s/.test(line)) {
      if (!current) {
        errors.push(`_headers:${lineNumber + 1}: header has no path selector`);
        continue;
      }
      const separator = line.indexOf(":");
      if (separator <= 0 || !line.slice(separator + 1).trim()) {
        errors.push(`_headers:${lineNumber + 1}: malformed header declaration`);
        continue;
      }
      current.headers.push({
        name: line.slice(0, separator).trim().toLowerCase(),
        value: line.slice(separator + 1).trim(),
        lineNumber: lineNumber + 1,
      });
      continue;
    }
    current = { selector: line.trim(), headers: [], lineNumber: lineNumber + 1 };
    blocks.push(current);
  }

  const cacheRules = [];
  for (const block of blocks) {
    if (!block.selector.startsWith("/") || /https?:\/\//i.test(block.selector) || validateRawPath(block.selector.replace(/\*$/, ""))) {
      errors.push(`_headers:${block.lineNumber}: invalid path selector ${block.selector}`);
    }
    for (const header of block.headers) {
      if (header.name === "cache-control") cacheRules.push({ selector: block.selector, value: header.value, lineNumber: header.lineNumber });
      if (header.name === "cache-control" && /(?:^|,)\s*immutable\s*(?:,|$)/i.test(header.value) && block.selector !== "/_astro/*") {
        errors.push(`_headers:${header.lineNumber}: immutable caching is only allowed on /_astro/*`);
      }
    }
  }

  const globalBlocks = blocks.filter((block) => block.selector === globalSelector);
  if (globalBlocks.length !== 1) {
    errors.push(`_headers: expected exactly one ${globalSelector} security-header stanza`);
  } else {
    const globalBlock = globalBlocks[0];
    for (const [headerName, expectedValue] of expectedSecurityHeaders) {
      const matchingHeaders = globalBlock.headers.filter((header) => header.name === headerName);
      if (matchingHeaders.length !== 1) {
        errors.push(`_headers:${globalBlock.lineNumber}: ${globalSelector} must define exactly one ${headerName} header`);
      } else if (matchingHeaders[0].value.trim().toLowerCase() !== expectedValue) {
        errors.push(`_headers:${matchingHeaders[0].lineNumber}: ${headerName} must be exactly ${expectedValue}`);
      }
    }
  }

  const astroBlocks = blocks.filter((block) => block.selector === astroSelector);
  if (astroBlocks.length !== 1) {
    errors.push(`_headers: expected exactly one ${astroSelector} cache stanza`);
  } else {
    const astroCacheHeaders = astroBlocks[0].headers.filter((header) => header.name === "cache-control");
    if (astroCacheHeaders.length !== 1) {
      errors.push(`_headers:${astroBlocks[0].lineNumber}: ${astroSelector} must define exactly one Cache-Control header`);
    } else if (astroCacheHeaders[0].value.trim().toLowerCase() !== expectedAssetCacheControl) {
      errors.push(`_headers:${astroCacheHeaders[0].lineNumber}: ${astroSelector} Cache-Control must be exactly ${expectedAssetCacheControl}`);
    }
  }

  const prefix = (selector) => selector.endsWith("*") ? selector.slice(0, -1) : selector;
  for (let first = 0; first < cacheRules.length; first += 1) {
    for (let second = first + 1; second < cacheRules.length; second += 1) {
      const left = prefix(cacheRules[first].selector);
      const right = prefix(cacheRules[second].selector);
      if (left.startsWith(right) || right.startsWith(left)) {
        errors.push(`_headers:${cacheRules[second].lineNumber}: overlapping Cache-Control selectors ${cacheRules[first].selector} and ${cacheRules[second].selector}`);
      }
    }
  }
}

function parseRedirects(text, errors) {
  const redirects = [];
  for (const [lineNumber, rawLine] of text.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 2 || fields.length > 3) {
      errors.push(`_redirects:${lineNumber + 1}: expected source, destination, and optional status`);
      continue;
    }
    const [source, destination, status] = fields;
    if (!source.startsWith("/") || !destination.startsWith("/") || isHttpUrl(source) || isHttpUrl(destination)) {
      errors.push(`_redirects:${lineNumber + 1}: domain redirects are not allowed`);
      continue;
    }
    const sourceError = validateRawPath(source);
    const destinationError = validateRawPath(destination);
    if (sourceError) errors.push(`_redirects:${lineNumber + 1}: source ${sourceError}`);
    if (destinationError) errors.push(`_redirects:${lineNumber + 1}: destination ${destinationError}`);
    if (!status || !/^30[18]!?$/.test(status)) {
      errors.push(`_redirects:${lineNumber + 1}: migrations require permanent status 301 or 308`);
      continue;
    }
    redirects.push({ source, destination, status: Number.parseInt(status, 10) });
  }
  return redirects;
}

function makeOutputContext(files, fileMap, errors) {
  const htmlDocuments = new Map();
  const allReferences = [];
  const stylesheetReferences = [];
  for (const file of files.filter((item) => fileExtension(item.relativePath) === ".html")) {
    const html = file.text ?? "";
    if (!/<html\b/i.test(html) || !/<head\b/i.test(html) || !/<body\b/i.test(html)) {
      errors.push(`${file.relativePath}: is not a complete HTML document`);
    }
    const parsed = parseHtmlDocument(html);
    if (!parsed.markers.length) errors.push(`${file.relativePath}: missing release SHA marker`);
    htmlDocuments.set(file.relativePath, { ...parsed, route: sourceRouteForFile(file.relativePath) });
    for (const reference of parsed.references) allReferences.push({ ...reference, sourceFile: file.relativePath, sourceRoute: sourceRouteForFile(file.relativePath) });
    for (const reference of parsed.stylesheetReferences) stylesheetReferences.push({ ...reference, sourceFile: file.relativePath, sourceRoute: sourceRouteForFile(file.relativePath) });
  }

  for (const file of files.filter((item) => fileExtension(item.relativePath) === ".css")) {
    for (const url of extractCssUrls(file.text ?? "")) allReferences.push({ raw: url, kind: "css", tagName: "style", attributes: new Map(), sourceFile: file.relativePath, sourceRoute: sourceRouteForFile(file.relativePath) });
  }
  return { htmlDocuments, allReferences, stylesheetReferences };
}

async function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`validate-dist: FAIL\n- usage: ${error.message}`);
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
  let distDirectory;
  let sourceRoot;
  try {
    distDirectory = asAbsoluteDirectory(options.distDirectory, "the output directory");
    sourceRoot = asAbsoluteDirectory(options.sourceRoot, "the source root");
  } catch (error) {
    console.error(`validate-dist: FAIL\n- usage: ${error.message}`);
    process.exitCode = 2;
    return;
  }

  const expected = readExpectedSha(options.expectedSha, sourceRoot);
  if (!isUsableSha(expected.value)) errors.push(`expected release SHA unavailable or invalid (${expected.source})`);

  const walked = await walkDirectory(distDirectory);
  errors.push(...walked.errors);
  const files = walked.files;
  const fileMap = getFileMap(files);
  if (files.length > MAX_FILES) errors.push(`file count ${files.length} exceeds ${MAX_FILES}`);
  const oversized = files.filter((file) => file.size > MAX_FILE_BYTES);
  for (const file of oversized) errors.push(`${file.relativePath}: ${file.size} bytes exceeds ${MAX_FILE_BYTES}-byte file limit`);

  const requiredFiles = ["index.html", "404.html", "version.json", "_headers", "_redirects"];
  for (const required of requiredFiles) if (!fileMap.has(required)) errors.push(`missing required output file: ${required}`);

  const textFiles = [];
  for (const file of files) {
    if (TEXT_INDEX_EXTENSIONS.has(fileExtension(file.relativePath)) || fileExtension(file.relativePath) === ".css") {
      file.text = await readUtf8(file, errors);
      textFiles.push(file);
    }
  }

  const outputContext = makeOutputContext(textFiles, fileMap, errors);
  const htmlShaValues = [];
  for (const [relativePath, document] of outputContext.htmlDocuments) {
    for (const marker of document.markers) {
      if (!isUsableSha(marker)) errors.push(`${relativePath}: invalid release SHA marker`);
      else htmlShaValues.push({ relativePath, value: marker });
    }
  }
  const versionFile = fileMap.get("version.json");
  let versionShaValues = [];
  if (versionFile?.text !== undefined) {
    try {
      const parsed = JSON.parse(versionFile.text);
      if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error("not an object");
      const candidates = [parsed.commit, parsed.sha, parsed.commitSha, parsed.commit_sha, parsed.releaseSha].filter((value) => value !== undefined);
      if (!candidates.length) errors.push("version.json: missing commit/sha release identity");
      for (const candidate of candidates) {
        if (typeof candidate !== "string" || !isUsableSha(candidate)) errors.push("version.json: invalid release SHA");
        else versionShaValues.push(candidate);
      }
      if (new Set(versionShaValues).size > 1) errors.push("version.json: commit and sha fields disagree");
    } catch {
      errors.push("version.json: invalid JSON");
    }
  }
  if (isUsableSha(expected.value)) {
    const identities = [expected.value, ...versionShaValues, ...htmlShaValues.map((item) => item.value)];
    for (const identity of identities) if (identity !== expected.value) errors.push(`release SHA mismatch: expected ${expected.value}, observed ${identity}`);
    if (!versionShaValues.length) errors.push("release SHA missing from version.json");
    if (!htmlShaValues.length) errors.push("release SHA missing from generated HTML");
  }

  const indexFile = fileMap.get("index.html");
  const notFoundFile = fileMap.get("404.html");
  if (indexFile?.text !== undefined && notFoundFile?.text !== undefined) {
    if (!/<(?:h1|title)\b[^>]*>[^<]*404\b/i.test(notFoundFile.text) && !/\b404\b/.test(notFoundFile.text)) errors.push("404.html: missing a visible 404 marker");
    if (indexFile.text === notFoundFile.text) errors.push("404.html: must be a real custom page distinct from index.html");
  }

  const astroCssFiles = files.filter((file) => file.relativePath.startsWith("_astro/") && fileExtension(file.relativePath) === ".css");
  if (!astroCssFiles.length) errors.push("missing generated /_astro CSS asset");
  for (const file of astroCssFiles) if (!isContentHashedAsset(file.relativePath)) errors.push(`${file.relativePath}: CSS asset is not content-hashed`);

  const referencedAstroCss = new Set();
  for (const reference of outputContext.allReferences) {
    const resolved = resolveReference(reference.raw, reference.sourceRoute, reference.kind);
    if (resolved.error) {
      errors.push(`${reference.sourceFile}: URL ${JSON.stringify(reference.raw)} ${resolved.error}`);
      continue;
    }
    if (resolved.external) continue;
    const fragment = fragmentValue(resolved.url);
    if (fragment === null) {
      errors.push(`${reference.sourceFile}: URL ${JSON.stringify(reference.raw)} has an invalid fragment`);
      continue;
    }
    const target = resolveOutputFile(resolved.url.pathname, fileMap);
    if (!target) {
      errors.push(`${reference.sourceFile}: internal URL ${JSON.stringify(reference.raw)} does not resolve in dist/`);
      continue;
    }
    if (reference.kind === "canonical") {
      const expectedRoute = outputRouteForFile(reference.sourceFile);
      if (resolved.url.pathname !== expectedRoute) errors.push(`${reference.sourceFile}: canonical URL must use ${expectedRoute}`);
    }
    if (fragment) {
      if (fileExtension(target.relativePath) !== ".html") {
        errors.push(`${reference.sourceFile}: fragment target ${JSON.stringify(reference.raw)} is not an HTML document`);
      } else {
        const document = outputContext.htmlDocuments.get(target.relativePath);
        if (!document?.ids.has(fragment)) errors.push(`${reference.sourceFile}: fragment #${fragment} is missing from ${target.relativePath}`);
      }
    }
    if (resolved.url.pathname.startsWith("/_astro/") && fileExtension(resolved.url.pathname) === ".css") {
      referencedAstroCss.add(resolved.url.pathname.slice(1));
      if (!isContentHashedAsset(resolved.url.pathname)) errors.push(`${reference.sourceFile}: referenced /_astro CSS is not content-hashed`);
    }
  }
  for (const file of astroCssFiles) if (!referencedAstroCss.has(file.relativePath)) errors.push(`${file.relativePath}: generated /_astro CSS is unreferenced`);
  if (!referencedAstroCss.size) errors.push("no referenced content-hashed /_astro CSS asset");

  const checkedIndexReferenceStart = outputContext.allReferences.length;
  for (const file of textFiles) {
    const extension = fileExtension(file.relativePath);
    if (extension === ".json") {
      let parsed;
      try {
        parsed = JSON.parse(file.text);
      } catch {
        errors.push(`${file.relativePath}: invalid JSON`);
        continue;
      }
      const values = [];
      collectUrlLikeStrings(parsed, values);
      for (const raw of values) outputContext.allReferences.push({ raw, kind: "index", sourceFile: file.relativePath, sourceRoute: sourceRouteForFile(file.relativePath) });
    } else if (extension === ".xml" || extension === ".rss" || extension === ".atom") {
      for (const raw of collectXmlUrlLikeStrings(file.text)) outputContext.allReferences.push({ raw, kind: "index", sourceFile: file.relativePath, sourceRoute: sourceRouteForFile(file.relativePath) });
    } else if (extension === ".txt") {
      for (const raw of collectTextUrlLikeStrings(file.text)) outputContext.allReferences.push({ raw, kind: "index", sourceFile: file.relativePath, sourceRoute: sourceRouteForFile(file.relativePath) });
    }
  }
  for (const reference of outputContext.allReferences.slice(checkedIndexReferenceStart)) {
    const resolved = resolveReference(reference.raw, reference.sourceRoute, reference.kind);
    if (resolved.error) {
      errors.push(`${reference.sourceFile}: URL ${JSON.stringify(reference.raw)} ${resolved.error}`);
      continue;
    }
    if (resolved.external) continue;
    const fragment = fragmentValue(resolved.url);
    if (fragment === null) {
      errors.push(`${reference.sourceFile}: URL ${JSON.stringify(reference.raw)} has an invalid fragment`);
      continue;
    }
    const target = resolveOutputFile(resolved.url.pathname, fileMap);
    if (!target) errors.push(`${reference.sourceFile}: internal URL ${JSON.stringify(reference.raw)} does not resolve in dist/`);
    else if (fragment && fileExtension(target.relativePath) === ".html" && !outputContext.htmlDocuments.get(target.relativePath)?.ids.has(fragment)) errors.push(`${reference.sourceFile}: fragment #${fragment} is missing from ${target.relativePath}`);
    else if (fragment && fileExtension(target.relativePath) !== ".html") errors.push(`${reference.sourceFile}: fragment target ${JSON.stringify(reference.raw)} is not an HTML document`);
  }

  if (!fileMap.has("_headers")) errors.push("missing required output file: _headers");
  else parseHeaders(await readUtf8(fileMap.get("_headers"), errors), errors);
  if (fileMap.has("_redirects")) parseRedirects(await readUtf8(fileMap.get("_redirects"), errors), errors);

  const draftInfo = await collectDraftIds(sourceRoot, errors);
  if (draftInfo.rootDraftEntries && fileMap.has("index.html")) {
    errors.push("draft public route ID <root> leaked into index.html");
  }
  if (draftInfo.draftIds.length) {
    for (const draftId of draftInfo.draftIds) {
      for (const file of files) {
        if (containsDraftId(file.relativePath, draftId)) errors.push(`draft ID ${draftId} leaked into output route ${file.relativePath}`);
        if (TEXT_INDEX_EXTENSIONS.has(fileExtension(file.relativePath)) && containsDraftId(file.text ?? "", draftId)) errors.push(`draft ID ${draftId} leaked into ${file.relativePath}`);
      }
    }
  }

  const uniqueErrors = [...new Set(errors)].sort(compareStrings);
  if (uniqueErrors.length) {
    console.error("validate-dist: FAIL");
    for (const error of uniqueErrors) console.error(`- ${error}`);
    process.exitCode = 1;
    return;
  }
  const maxFileBytes = files.reduce((largest, file) => Math.max(largest, file.size), 0);
  console.log(`validate-dist: PASS (${files.length} files; largest ${maxFileBytes} bytes; expected SHA ${expected.value}; ${draftInfo.draftIds.length + draftInfo.rootDraftEntries} draft IDs checked)`);
}

export { astroEntryIdentity, githubSlug, isContentHashedAsset, publicRouteIdForEntryId };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error("validate-dist: FAIL");
    console.error(`- fatal: ${error?.message || String(error)}`);
    process.exitCode = 1;
  });
}
