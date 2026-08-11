#!/usr/bin/env node

import { promises as fs } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { slug as githubSlug } from "github-slugger";
import remarkMdx from "remark-mdx";
import remarkParse from "remark-parse";
import { unified } from "unified";
import YAML from "yaml";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONTENT_ROOT = path.join(ROOT, "src", "content");
const REGISTRY_FILE = path.join(ROOT, "src", "components", "content", "registry.ts");
const COLLECTIONS = ["blog", "projects"];
const COLLECTION_SET = new Set(COLLECTIONS);
const MAX_LOCAL_IMAGE_BYTES = 10 * 1024 * 1024;
const ALLOWED_FRONTMATTER_KEYS = new Set([
  "title",
  "description",
  "date",
  "tags",
  "draft",
  "updated",
  "cover",
  "references",
]);
const ALLOWED_REGISTRY_EXPORT = "contentComponentRegistry";
const HYDRATION_POLICIES = new Set([
  "static",
  "client:load",
  "client:idle",
  "client:visible",
  "client:media",
  "client:only",
]);
const DANGEROUS_SCHEME_PATTERN = /^(?:javascript|data|vbscript|file|blob|node):/i;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".avif"]);
const UNSUPPORTED_AUTHORED_ASSET_EXTENSIONS = new Set([
  ".css",
  ".html",
  ".htm",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".tsx",
  ".ts",
  ".svg",
  ".wasm",
]);

const diagnostics = [];
const pendingAssetChecks = [];

function compareStrings(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function diagnosticPath(filePath) {
  const relative = path.relative(ROOT, filePath).split(path.sep).join("/");
  return relative || ".";
}

function addDiagnostic(filePath, line = 1, message, column = 1) {
  diagnostics.push({
    file: diagnosticPath(filePath),
    line: Math.max(1, Number.isInteger(line) ? line : 1),
    column: Math.max(1, Number.isInteger(column) ? column : 1),
    message,
  });
}

function lineAtOffset(source, offset) {
  let line = 1;
  for (let index = 0; index < Math.max(0, offset); index += 1) {
    if (source[index] === "\n") line += 1;
  }
  return line;
}

function bodyLine(record, offset = 0) {
  return lineAtOffset(record.source, record.bodyOffset + Math.max(0, offset));
}

function nodeLine(record, node, fallback = 1) {
  const offset = node?.position?.start?.offset;
  return offset === undefined ? fallback : bodyLine(record, offset);
}

function nodeColumn(node, fallback = 1) {
  return node?.position?.start?.column ?? fallback;
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function normalizedRelativePath(filePath) {
  return path.relative(ROOT, filePath).split(path.sep).join("/");
}

function isPlainRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function yamlNodeIsUnsafe(node, seen = new Set()) {
  if (!node || typeof node !== "object" || seen.has(node)) return false;
  seen.add(node);

  if (node.type === "ALIAS" || node.tag) return true;
  if (Array.isArray(node.items) && node.items.some((item) => yamlNodeIsUnsafe(item, seen))) {
    return true;
  }
  if (node.key && yamlNodeIsUnsafe(node.key, seen)) return true;
  return Boolean(node.value && typeof node.value === "object" && yamlNodeIsUnsafe(node.value, seen));
}

function yamlFieldLine(yaml, fieldName, fallback = 1) {
  const lines = yaml.split(/\r\n|\n|\r/);
  const escaped = fieldName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const keyPattern = new RegExp(`^\\s*${escaped}\\s*:`);
  const index = lines.findIndex((line) => keyPattern.test(line));
  return index === -1 ? fallback : index + 1;
}

function validDate(value) {
  if (typeof value !== "string" || value.trim() === "") return false;
  const trimmed = value.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    return (
      !Number.isNaN(parsed.getTime()) &&
      parsed.getUTCFullYear() === year &&
      parsed.getUTCMonth() === month - 1 &&
      parsed.getUTCDate() === day
    );
  }

  return /^\d{4}-\d{2}-\d{2}T/.test(trimmed) && !Number.isNaN(Date.parse(trimmed));
}

function splitFrontmatter(source) {
  const firstLineEnd = source.search(/\r\n|\n|\r/);
  const firstLine = firstLineEnd === -1 ? source : source.slice(0, firstLineEnd);
  if (!/^---[ \t]*$/.test(firstLine)) {
    return { error: "missing frontmatter opening delimiter" };
  }

  const openingNewline = source.match(/\r\n|\n|\r/);
  const yamlStart = firstLineEnd + (openingNewline?.[0].length ?? 0);
  const closingPattern = /^---[ \t]*(?:\r\n|\n|\r|$)/gm;
  closingPattern.lastIndex = yamlStart;
  const closing = closingPattern.exec(source);
  if (!closing) {
    return { error: "missing frontmatter closing delimiter" };
  }

  return {
    yaml: source.slice(yamlStart, closing.index),
    body: source.slice(closing.index + closing[0].length),
    bodyOffset: closing.index + closing[0].length,
  };
}

function parseYamlDocument(source) {
  let document;
  try {
    document = YAML.parseDocument(source, {
      strict: true,
      uniqueKeys: true,
      version: "1.2",
    });
  } catch {
    return { error: "invalid YAML" };
  }

  if (document.errors.length > 0 || document.warnings.length > 0) {
    return { error: "invalid YAML" };
  }
  if (yamlNodeIsUnsafe(document.contents)) {
    return { error: "YAML aliases and custom tags are not allowed" };
  }

  try {
    return { value: document.toJS({ mapAsMap: false }) };
  } catch {
    return { error: "invalid YAML data" };
  }
}

function validLocalReferenceId(id) {
  if (typeof id !== "string" || id.trim() === "") return false;
  const normalized = id.trim().replaceAll("\\", "/");
  return (
    normalized === id.trim() &&
    !normalized.startsWith("/") &&
    !normalized.split("/").includes("..") &&
    !normalized.split("/").includes("")
  );
}

function astroEntryId(relativeEntryPath) {
  const withoutExtension = relativeEntryPath.replace(/\.(?:md|mdx)$/i, "");
  const rawSegments = withoutExtension.split("/");
  const segments = rawSegments.map((segment) => githubSlug(segment));
  const emptySlugSegments = rawSegments.flatMap((segment, index) => (segments[index] === "" ? [segment] : []));
  if (emptySlugSegments.length > 0) return { emptySlugSegments };
  if (segments.length > 1 && segments.at(-1) === "index") segments.pop();
  return { entryId: segments.join("/") };
}

function publicRouteId(entryId) {
  const segments = entryId.split("/");
  if (segments.at(-1) === "index") segments.pop();
  return segments.join("/");
}

async function collectFiles(directory, collection, output, collectionRoot = directory) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") {
      addDiagnostic(directory, 1, `missing content collection directory: ${collection}`);
      return;
    }
    addDiagnostic(directory, 1, `cannot read content collection: ${collection}`);
    return;
  }

  entries.sort((left, right) => compareStrings(left.name, right.name));
  for (const entry of entries) {
    const filePath = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      addDiagnostic(filePath, 1, "symbolic links are not allowed in authored content");
      continue;
    }
    if (entry.isDirectory()) {
      await collectFiles(filePath, collection, output, collectionRoot);
      continue;
    }
    if (!entry.isFile() || !/\.(?:md|mdx)$/i.test(entry.name)) continue;

    let realPath;
    try {
      realPath = await fs.realpath(filePath);
    } catch {
      addDiagnostic(filePath, 1, "cannot resolve authored content path");
      continue;
    }
    if (!isWithin(directory, realPath)) {
      addDiagnostic(filePath, 1, "authored content path escapes its collection directory");
      continue;
    }
    output.push({
      collection,
      filePath,
      relativeEntryPath: path.relative(collectionRoot, filePath).split(path.sep).join("/"),
      extension: path.extname(filePath).toLowerCase(),
    });
  }
}

async function collectUnexpectedContent(directory, relativeRoot = "") {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((left, right) => compareStrings(left.name, right.name));
  for (const entry of entries) {
    const filePath = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await collectUnexpectedContent(filePath, path.join(relativeRoot, entry.name));
    } else if (entry.isFile() && /\.(?:md|mdx)$/i.test(entry.name)) {
      const firstPart = (path.join(relativeRoot, entry.name).split(path.sep)[0] ?? "").toLowerCase();
      if (!COLLECTION_SET.has(firstPart)) {
        addDiagnostic(filePath, 1, "content entry is outside the blog/projects collections");
      }
    }
  }
}

function validateFrontmatter(record, split) {
  const parsed = parseYamlDocument(split.yaml);
  if (parsed.error) {
    addDiagnostic(record.filePath, 2, `frontmatter: ${parsed.error}`);
    return null;
  }
  if (!isPlainRecord(parsed.value)) {
    addDiagnostic(record.filePath, 2, "frontmatter must be a YAML mapping");
    return null;
  }

  const data = parsed.value;
  const keys = Object.keys(data);
  for (const key of keys) {
    if (!ALLOWED_FRONTMATTER_KEYS.has(key)) {
      addDiagnostic(record.filePath, 1 + yamlFieldLine(split.yaml, key), `frontmatter field is not allowed: ${key}`);
    }
  }

  const fieldLine = (field, fallback = 2) => 1 + yamlFieldLine(split.yaml, field, fallback);
  if (typeof data.title !== "string" || data.title.trim() === "") {
    addDiagnostic(record.filePath, fieldLine("title"), "title must be a non-empty string");
  }
  if (typeof data.description !== "string" || data.description.trim() === "") {
    addDiagnostic(record.filePath, fieldLine("description"), "description must be a non-empty string");
  }
  if (!validDate(data.date)) {
    addDiagnostic(record.filePath, fieldLine("date"), "date must be a valid ISO date");
  }

  if (!Array.isArray(data.tags) || data.tags.length === 0) {
    addDiagnostic(record.filePath, fieldLine("tags"), "tags must be a non-empty array");
  } else {
    const seenTags = new Set();
    data.tags.forEach((tag, index) => {
      if (typeof tag !== "string" || tag.trim() === "") {
        addDiagnostic(record.filePath, fieldLine("tags"), `tag ${index + 1} must be non-empty`);
        return;
      }
      const normalized = tag.trim();
      if (seenTags.has(normalized)) {
        addDiagnostic(record.filePath, fieldLine("tags"), `duplicate tag: ${normalized}`);
      }
      seenTags.add(normalized);
    });
  }

  if (data.draft !== undefined && typeof data.draft !== "boolean") {
    addDiagnostic(record.filePath, fieldLine("draft"), "draft must be a boolean");
  }
  if (data.updated !== undefined && !validDate(data.updated)) {
    addDiagnostic(record.filePath, fieldLine("updated"), "updated must be a valid ISO date");
  }
  if (data.cover !== undefined && typeof data.cover !== "string") {
    addDiagnostic(record.filePath, fieldLine("cover"), "cover must be a local image path");
  }
  if (data.references !== undefined && !Array.isArray(data.references)) {
    addDiagnostic(record.filePath, fieldLine("references"), "references must be an array");
  }

  const entryIdentity = astroEntryId(record.relativeEntryPath);
  if (entryIdentity.emptySlugSegments) {
    for (const segment of entryIdentity.emptySlugSegments) {
      addDiagnostic(record.filePath, 1, `authored path segment has an empty GitHub slug: ${segment}`);
    }
    return null;
  }
  const entryId = entryIdentity.entryId;
  return {
    ...record,
    data: {
      ...data,
      draft: data.draft === undefined ? true : data.draft,
    },
    source: record.source,
    body: split.body,
    bodyOffset: split.bodyOffset,
    entryId,
    publicRouteId: publicRouteId(entryId),
  };
}

function parseMarkdown(body, useMdx) {
  const processor = unified().use(remarkParse);
  if (useMdx) processor.use(remarkMdx);
  return processor.parse(body);
}

function walk(node, visitor) {
  if (!node || typeof node !== "object") return;
  visitor(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, visitor);
  }
}

function replaceRangeWithSpaces(source, start, end) {
  const before = source.slice(0, start);
  const target = source.slice(start, end).replace(/[^\r\n]/g, " ");
  return before + target + source.slice(end);
}

function maskMarkdownAutolinks(body, markdownTree) {
  const ranges = [];
  walk(markdownTree, (node) => {
    if (node.type !== "link" || !node.position) return;
    const start = node.position.start.offset;
    const end = node.position.end.offset;
    const source = body.slice(start, end);
    if (source.startsWith("<") && source.endsWith(">")) ranges.push([start, end]);
  });
  return ranges
    .sort((left, right) => right[0] - left[0])
    .reduce((source, [start, end]) => replaceRangeWithSpaces(source, start, end), body);
}

function firstDangerousTextPattern(value) {
  const patterns = [
    { pattern: /\bprocess\s*\.\s*env\b/i, message: "process/env access is not allowed" },
    { pattern: /\bglobalThis\s*\./i, message: "global access is not allowed" },
    { pattern: /\b(?:window|document)\s*\./i, message: "browser runtime access is not allowed" },
    { pattern: /\b(?:fetch|require|eval|Function|WebSocket|XMLHttpRequest)\s*\(/i, message: "executable or network code is not allowed" },
    { pattern: /(?:^|[\s([{])(?:import|export)\s*(?:[({]|default\b)/m, message: "JavaScript import/export is not allowed" },
    { pattern: /\b(?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]/i, message: "credential-like data is not allowed" },
    { pattern: /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/i, message: "private-key material is not allowed" },
  ];
  return patterns.find(({ pattern }) => pattern.test(value))?.message;
}

function validateExternalOrLocalUrl(record, rawUrl, line, kind, options = {}) {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") {
    addDiagnostic(record.filePath, line, `${kind} URL is missing`);
    return;
  }
  const url = rawUrl.trim();
  if (/[[\]{}<>]/.test(url) || /[\u0000-\u001f\u007f]/.test(url) || url.includes("\\")) {
    addDiagnostic(record.filePath, line, `${kind} URL has invalid characters`);
    return;
  }
  if (DANGEROUS_SCHEME_PATTERN.test(url)) {
    addDiagnostic(record.filePath, line, `${kind} URL uses a forbidden scheme`);
    return;
  }

  let parsed;
  try {
    parsed = new URL(url, "https://content.invalid/");
  } catch {
    addDiagnostic(record.filePath, line, `${kind} URL is not syntactically valid`);
    return;
  }

  const explicitExternal = /^[a-z][a-z\d+.-]*:/i.test(url) || url.startsWith("//");
  const external = explicitExternal && (parsed.protocol === "http:" || parsed.protocol === "https:");
  if (explicitExternal && !external && parsed.protocol !== "mailto:" && parsed.protocol !== "tel:") {
    addDiagnostic(record.filePath, line, `${kind} URL uses an unsupported scheme`);
    return;
  }
  if (external && parsed.hostname === "") {
    addDiagnostic(record.filePath, line, `${kind} external URL has no host`);
    return;
  }
  if (options.image && external) {
    addDiagnostic(record.filePath, line, "remote images are not allowed");
    return;
  }
  if (options.image && url.startsWith("/")) {
    addDiagnostic(record.filePath, line, "images must use a local path inside the entry directory");
    return;
  }
  if (explicitExternal) return;
  if (options.image) {
    pendingAssetChecks.push(validateLocalAsset(record, url, line, "image"));
  } else if (options.localAsset && path.extname(url.split(/[?#]/, 1)[0]) !== "") {
    pendingAssetChecks.push(validateLocalAsset(record, url, line, "asset"));
  }
}

async function validateLocalAsset(record, rawUrl, line, kind) {
  const pathWithoutQuery = rawUrl.split(/[?#]/, 1)[0];
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathWithoutQuery);
  } catch {
    addDiagnostic(record.filePath, line, `${kind} path is not valid URL syntax`);
    return;
  }
  if (!decodedPath || decodedPath.startsWith("/") || decodedPath.includes("\\")) {
    addDiagnostic(record.filePath, line, `${kind} path must stay inside the entry directory`);
    return;
  }

  const entryDirectory = path.dirname(record.filePath);
  const candidate = path.resolve(entryDirectory, decodedPath);
  if (!isWithin(entryDirectory, candidate)) {
    addDiagnostic(record.filePath, line, `${kind} path escapes the entry directory`);
    return;
  }

  let stat;
  try {
    stat = await fs.stat(candidate);
  } catch {
    addDiagnostic(record.filePath, line, `missing local ${kind}: ${decodedPath}`);
    return;
  }
  if (!stat.isFile()) {
    addDiagnostic(record.filePath, line, `local ${kind} is not a file: ${decodedPath}`);
    return;
  }

  let realCandidate;
  let realEntryDirectory;
  try {
    [realCandidate, realEntryDirectory] = await Promise.all([
      fs.realpath(candidate),
      fs.realpath(entryDirectory),
    ]);
  } catch {
    addDiagnostic(record.filePath, line, `${kind} path cannot be resolved safely`);
    return;
  }
  if (!isWithin(realEntryDirectory, realCandidate)) {
    addDiagnostic(record.filePath, line, `${kind} path escapes the entry directory`);
    return;
  }

  const extension = path.extname(candidate).toLowerCase();
  if (kind === "image" || IMAGE_EXTENSIONS.has(extension)) {
    if (!IMAGE_EXTENSIONS.has(extension)) {
      addDiagnostic(record.filePath, line, "local images must be PNG, JPEG, WebP, or AVIF");
      return;
    }
    if (stat.size > MAX_LOCAL_IMAGE_BYTES) {
      addDiagnostic(record.filePath, line, "local image exceeds the 10 MiB limit");
    }
  } else if (UNSUPPORTED_AUTHORED_ASSET_EXTENSIONS.has(extension)) {
    addDiagnostic(record.filePath, line, `unsupported authored asset type: ${extension}`);
  }
}

function normalizedIdentifier(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isExplicitDecorativeAlt(value) {
  return value === "";
}

function inspectMarkdownText(record, node) {
  const value = typeof node.value === "string" ? node.value : "";
  const dangerous = firstDangerousTextPattern(value);
  if (dangerous) {
    addDiagnostic(record.filePath, nodeLine(record, node), dangerous, nodeColumn(node));
  }
}

function htmlDiagnostic(record, node, value) {
  const html = typeof value === "string" ? value : "";
  const lower = html.toLowerCase();
  if (/<\/?script\b/.test(lower)) {
    addDiagnostic(record.filePath, nodeLine(record, node), "script HTML is not allowed", nodeColumn(node));
  }
  if (/<\/?style\b/.test(lower)) {
    addDiagnostic(record.filePath, nodeLine(record, node), "style HTML is not allowed", nodeColumn(node));
  }
  if (/<\/?iframe\b/.test(lower)) {
    addDiagnostic(record.filePath, nodeLine(record, node), "iframe HTML is not allowed", nodeColumn(node));
  }
  if (/\bon[a-z][\w:-]*\s*=/.test(lower)) {
    addDiagnostic(record.filePath, nodeLine(record, node), "inline event handlers are not allowed", nodeColumn(node));
  }
  addDiagnostic(record.filePath, nodeLine(record, node), "raw HTML is not allowed in authored Markdown", nodeColumn(node));
}

function collectDefinitions(tree) {
  const definitions = new Map();
  walk(tree, (node) => {
    if (node.type === "definition" && typeof node.identifier === "string") {
      definitions.set(normalizedIdentifier(node.identifier), node);
    }
  });
  return definitions;
}

function validateLink(record, node, definitions) {
  let target = node.url;
  if (node.type === "linkReference" || node.type === "imageReference") {
    const definition = definitions.get(normalizedIdentifier(node.identifier));
    if (!definition) {
      addDiagnostic(record.filePath, nodeLine(record, node), "reference link target is missing", nodeColumn(node));
      return;
    }
    target = definition.url;
  }
  const isImage = node.type.startsWith("image");
  validateExternalOrLocalUrl(record, target, nodeLine(record, node), isImage ? "image" : "link", {
    image: isImage,
    localAsset: !isImage,
  });
  if (isImage && !isExplicitDecorativeAlt(node.alt)) {
    if (typeof node.alt !== "string" || node.alt.trim() === "") {
      addDiagnostic(record.filePath, nodeLine(record, node), "meaningful images require non-empty alt text", nodeColumn(node));
    }
  }
}

function interactiveValueIsUnsafe(value) {
  if (typeof value === "string") {
    return (
      /<[^>]*>/i.test(value) ||
      /\bon[a-z][\w:-]*\s*=/i.test(value) ||
      /\b(?:process\s*\.\s*env|globalThis\s*\.|window\s*\.|document\s*\.)/i.test(value) ||
      /\b(?:fetch|require|eval|Function|WebSocket|XMLHttpRequest)\s*\(/i.test(value) ||
      /\b(?:import|export)\b/i.test(value) ||
      /(?:\$\{|\{\{|\}\})/.test(value)
    );
  }
  if (Array.isArray(value)) return value.some(interactiveValueIsUnsafe);
  if (isPlainRecord(value)) {
    return Object.entries(value).some(([key, nested]) => {
      if (
        /^(?:import|export|hydrate|html|children|__proto__|constructor|prototype)$/i.test(key) ||
        /^client(?::|$)/i.test(key)
      ) return true;
      if (/^on[a-z]/i.test(key)) return true;
      return interactiveValueIsUnsafe(nested);
    });
  }
  return false;
}

function validateInteractiveFence(record, node, registryEntries) {
  const line = nodeLine(record, node);
  if (typeof node.meta === "string" && node.meta.trim() !== "") {
    addDiagnostic(record.filePath, line, "interactive fences cannot contain a code-fence meta payload", nodeColumn(node));
  }
  const parsed = parseYamlDocument(node.value ?? "");
  if (parsed.error || !isPlainRecord(parsed.value)) {
    addDiagnostic(record.filePath, line + 1, "interactive fence must contain a YAML mapping");
    return;
  }
  const value = parsed.value;
  for (const key of Object.keys(value)) {
    if (key !== "component" && key !== "props") {
      addDiagnostic(record.filePath, line + 1, `interactive field is not allowed: ${key}`);
    }
  }
  const validComponentName =
    typeof value.component === "string" && /^[A-Z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)*$/.test(value.component);
  if (!validComponentName) {
    addDiagnostic(record.filePath, line + 1, "interactive component must be a valid component name");
  }
  const hasPropsMapping = Object.hasOwn(value, "props") && isPlainRecord(value.props);
  if (!hasPropsMapping) {
    addDiagnostic(record.filePath, line + 1, "interactive props must be a YAML mapping");
  }
  if (interactiveValueIsUnsafe(value)) {
    addDiagnostic(record.filePath, line + 1, "interactive payload contains executable, HTML, import, or client data");
  }

  if (!validComponentName || !registryEntries.has(value.component)) {
    addDiagnostic(
      record.filePath,
      line + 1,
      `unknown interactive component: ${typeof value.component === "string" ? value.component : "<missing>"}`,
    );
    return;
  }

  if (hasPropsMapping) {
    const definition = registryEntries.get(value.component);
    let result;
    try {
      result = definition.props.safeParse(value.props);
    } catch {
      addDiagnostic(record.filePath, line + 1, `interactive props schema failed: ${value.component}`);
      return;
    }
    if (
      !result?.success ||
      !isPlainRecord(result.data) ||
      Object.keys(value.props).some((key) => !Object.hasOwn(result.data, key))
    ) {
      addDiagnostic(record.filePath, line + 1, `invalid interactive props: ${value.component}`);
    }
  }
}

function inspectNormalMarkdownTree(record, tree, registryEntries) {
  const definitions = collectDefinitions(tree);
  const codeRanges = [];
  walk(tree, (node) => {
    if (node.type === "code" && node.position) {
      codeRanges.push([node.position.start.offset, node.position.end.offset]);
    }
  });
  const maskedBody = codeRanges
    .sort((left, right) => right[0] - left[0])
    .reduce((source, [start, end]) => replaceRangeWithSpaces(source, start, end), record.body);
  const wikilinkIndex = maskedBody.search(/!?(?:\[\[[^\]]*\]\])/);
  if (wikilinkIndex !== -1) {
    addDiagnostic(record.filePath, bodyLine(record, wikilinkIndex), "Wikilinks and Obsidian embeds are not allowed");
  }

  walk(tree, (node) => {
    if (node.type === "code") {
      if (node.lang?.toLowerCase() === "interactive") validateInteractiveFence(record, node, registryEntries);
      return;
    }
    if (node.type === "html") {
      htmlDiagnostic(record, node, node.value);
      return;
    }
    if (node.type === "text") {
      inspectMarkdownText(record, node);
      return;
    }
    if (["image", "imageReference", "link", "linkReference"].includes(node.type)) {
      validateLink(record, node, definitions);
    }
  });
}

function resolvesToCentralRegistry(record, specifier) {
  if (
    typeof specifier !== "string" ||
    !specifier.startsWith(".") ||
    specifier.includes("\\") ||
    /[?#]/.test(specifier)
  ) {
    return false;
  }
  const resolved = path.resolve(path.dirname(record.filePath), specifier);
  return (
    path.normalize(resolved) === path.normalize(REGISTRY_FILE) ||
    path.normalize(`${resolved}.ts`) === path.normalize(REGISTRY_FILE)
  );
}

function inspectMdxEsm(record, node) {
  const estree = node.data?.estree;
  if (!estree || !Array.isArray(estree.body)) {
    addDiagnostic(record.filePath, nodeLine(record, node), "MDX ESM payload could not be inspected safely");
    return;
  }
  for (const statement of estree.body) {
    if (statement.type === "ImportDeclaration") {
      const specifier = statement.source?.value;
      if (!resolvesToCentralRegistry(record, specifier)) {
        addDiagnostic(record.filePath, nodeLine(record, node), "MDX imports are limited to the central content registry");
        continue;
      }
      for (const imported of statement.specifiers ?? []) {
        if (
          imported.type !== "ImportSpecifier" ||
          imported.imported?.name !== ALLOWED_REGISTRY_EXPORT
        ) {
          addDiagnostic(record.filePath, nodeLine(record, node), "MDX import is not an exported registry boundary");
        }
      }
    } else if (
      statement.type === "ExportNamedDeclaration" ||
      statement.type === "ExportDefaultDeclaration" ||
      statement.type === "ExportAllDeclaration"
    ) {
      addDiagnostic(record.filePath, nodeLine(record, node), "MDX exports are not allowed");
    } else {
      addDiagnostic(record.filePath, nodeLine(record, node), "executable MDX ESM is not allowed");
    }
  }
}

function inspectMdxJsx(record, node, registryEntries) {
  const lowerName = typeof node.name === "string" ? node.name.toLowerCase() : "";
  if (["script", "style", "iframe"].includes(lowerName)) {
    addDiagnostic(record.filePath, nodeLine(record, node), `${lowerName} JSX is not allowed`);
  }
  for (const attribute of node.attributes ?? []) {
    if (attribute.type === "mdxJsxExpressionAttribute") {
      addDiagnostic(record.filePath, nodeLine(record, node), "JSX expression attributes are not allowed");
      continue;
    }
    if (attribute.value && typeof attribute.value === "object") {
      addDiagnostic(record.filePath, nodeLine(record, node), "JSX expression attributes are not allowed");
      continue;
    }
    if (/^on[a-z][\w:-]*$/i.test(attribute.name ?? "")) {
      addDiagnostic(record.filePath, nodeLine(record, node), "inline event handlers are not allowed");
    }
    if (attribute.name === "src" && typeof attribute.value === "string") {
      validateExternalOrLocalUrl(record, attribute.value, nodeLine(record, node), "image", { image: true });
    }
  }
  if (typeof node.name !== "string" || !registryEntries.has(node.name)) {
    addDiagnostic(record.filePath, nodeLine(record, node), `unknown MDX component: ${node.name || "<anonymous>"}`);
  }
}

function inspectMdxTree(record, tree, registryEntries) {
  const definitions = collectDefinitions(tree);
  walk(tree, (node) => {
    if (node.type === "code") {
      if (node.lang?.toLowerCase() === "interactive") validateInteractiveFence(record, node, registryEntries);
      return;
    }
    if (["image", "imageReference", "link", "linkReference"].includes(node.type)) {
      validateLink(record, node, definitions);
      return;
    }
    if (node.type === "mdxjsEsm") {
      inspectMdxEsm(record, node);
      return;
    }
    if (["mdxFlowExpression", "mdxTextExpression"].includes(node.type)) {
      addDiagnostic(record.filePath, nodeLine(record, node), "MDX expressions are not allowed in content entries");
      return;
    }
    if (["mdxJsxFlowElement", "mdxJsxTextElement"].includes(node.type)) {
      inspectMdxJsx(record, node, registryEntries);
      return;
    }
    if (node.type === "text") inspectMarkdownText(record, node);
  });
}

async function validateBody(record, registryEntries) {
  let markdownTree;
  try {
    markdownTree = parseMarkdown(record.body, false);
  } catch {
    addDiagnostic(record.filePath, bodyLine(record), "Markdown syntax could not be parsed");
    return;
  }

  if (record.extension === ".md") {
    inspectNormalMarkdownTree(record, markdownTree, registryEntries);
    const mdxSource = maskMarkdownAutolinks(record.body, markdownTree);
    try {
      const mdxTree = parseMarkdown(mdxSource, true);
      walk(mdxTree, (node) => {
        if (node.type === "mdxjsEsm") {
          addDiagnostic(record.filePath, nodeLine(record, node), "JavaScript ESM is not allowed in normal Markdown");
        } else if (["mdxFlowExpression", "mdxTextExpression"].includes(node.type)) {
          addDiagnostic(record.filePath, nodeLine(record, node), "JavaScript expressions are not allowed in normal Markdown");
        } else if (["mdxJsxFlowElement", "mdxJsxTextElement"].includes(node.type)) {
          addDiagnostic(record.filePath, nodeLine(record, node), "JSX is not allowed in normal Markdown");
        }
      });
    } catch {
      addDiagnostic(record.filePath, bodyLine(record), "MDX-like syntax is not allowed in normal Markdown");
    }
  } else {
    let mdxTree;
    try {
      mdxTree = parseMarkdown(record.body, true);
    } catch {
      addDiagnostic(record.filePath, bodyLine(record), "MDX syntax could not be parsed safely");
      return;
    }
    inspectMdxTree(record, mdxTree, registryEntries);
  }
}

function validateAssets(record) {
  const line = 1 + yamlFieldLine(record.frontmatterYaml, "cover");
  if (typeof record.data.cover === "string") {
    validateExternalOrLocalUrl(record, record.data.cover, line, "cover", { image: true });
  }
}

function normalizeContentReference(value) {
  if (typeof value === "string" && validLocalReferenceId(value)) {
    return { collection: "blog", id: value.trim() };
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const id = String(value);
    return validLocalReferenceId(id) ? { collection: "blog", id } : null;
  }
  if (!isPlainRecord(value) || !COLLECTION_SET.has(value.collection)) return null;
  const id = value.id ?? value.slug;
  if (!validLocalReferenceId(id)) return null;
  return { collection: value.collection, id: id.trim() };
}

function validateReferences(records) {
  const publicRouteIds = new Map();
  const entryIds = new Map();
  for (const record of records) {
    const publicRouteKey = `${record.collection}:${record.publicRouteId}`;
    const previous = publicRouteIds.get(publicRouteKey);
    if (previous) {
      addDiagnostic(record.filePath, 1, `duplicate public route ID: ${record.collection}/${record.publicRouteId || "<root>"}`);
      addDiagnostic(previous.filePath, 1, `duplicate public route ID: ${record.collection}/${record.publicRouteId || "<root>"}`);
    } else {
      publicRouteIds.set(publicRouteKey, record);
    }
    entryIds.set(`${record.collection}:${record.entryId}`, record);
  }

  for (const record of records) {
    if (!Array.isArray(record.data.references)) continue;
    for (const reference of record.data.references) {
      const normalizedReference = normalizeContentReference(reference);
      if (!normalizedReference) {
        addDiagnostic(record.filePath, 1 + yamlFieldLine(record.frontmatterYaml, "references"), "invalid local collection reference");
        continue;
      }
      const targetKey = `${normalizedReference.collection}:${normalizedReference.id}`;
      if (!entryIds.has(targetKey)) {
        addDiagnostic(record.filePath, 1 + yamlFieldLine(record.frontmatterYaml, "references"), `missing local collection reference: ${normalizedReference.collection}/${normalizedReference.id}`);
      }
    }
  }
}

async function readRegistryEntries() {
  let registryModule;
  try {
    registryModule = await import(pathToFileURL(REGISTRY_FILE).href);
  } catch {
    addDiagnostic(REGISTRY_FILE, 1, "central content component registry could not be loaded safely");
    return new Map();
  }

  const registry = registryModule.contentComponentRegistry;
  if (!isPlainRecord(registry)) {
    addDiagnostic(REGISTRY_FILE, 1, "central content component registry must be a record");
    return new Map();
  }

  const entries = new Map();
  for (const name of Object.keys(registry).sort(compareStrings)) {
    const definition = registry[name];
    let valid = true;
    if (!/^[A-Z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)*$/.test(name)) {
      addDiagnostic(REGISTRY_FILE, 1, `invalid interactive component name: ${name}`);
      valid = false;
    }
    if (!isPlainRecord(definition)) {
      addDiagnostic(REGISTRY_FILE, 1, `invalid interactive component definition: ${name}`);
      valid = false;
    } else {
      if (!definition.props || typeof definition.props.safeParse !== "function") {
        addDiagnostic(REGISTRY_FILE, 1, `interactive component props schema is invalid: ${name}`);
        valid = false;
      }
      if (!HYDRATION_POLICIES.has(definition.hydration)) {
        addDiagnostic(REGISTRY_FILE, 1, `interactive component hydration policy is invalid: ${name}`);
        valid = false;
      }
      if (definition.render !== undefined && typeof definition.render !== "function") {
        addDiagnostic(REGISTRY_FILE, 1, `interactive component render policy is invalid: ${name}`);
        valid = false;
      }
    }
    if (valid) entries.set(name, definition);
  }
  return entries;
}

async function main() {
  const registryEntries = await readRegistryEntries();
  const candidates = [];
  for (const collection of COLLECTIONS) {
    await collectFiles(path.join(CONTENT_ROOT, collection), collection, candidates);
  }
  await collectUnexpectedContent(CONTENT_ROOT);
  candidates.sort((left, right) => compareStrings(normalizedRelativePath(left.filePath), normalizedRelativePath(right.filePath)));

  const records = [];
  for (const candidate of candidates) {
    let source;
    try {
      source = await fs.readFile(candidate.filePath, "utf8");
    } catch {
      addDiagnostic(candidate.filePath, 1, "cannot read authored content");
      continue;
    }
    const split = splitFrontmatter(source);
    if (split.error) {
      addDiagnostic(candidate.filePath, 1, split.error);
      continue;
    }
    const record = validateFrontmatter({ ...candidate, source }, split);
    if (!record) continue;
    record.frontmatterYaml = split.yaml;
    records.push(record);
  }

  for (const record of records) {
    validateAssets(record);
    await validateBody(record, registryEntries);
  }
  await Promise.all(pendingAssetChecks);
  validateReferences(records);

  diagnostics.sort((left, right) =>
    compareStrings(left.file, right.file) ||
    left.line - right.line ||
    left.column - right.column ||
    compareStrings(left.message, right.message),
  );
  if (diagnostics.length > 0) {
    console.error(`Content validation failed with ${diagnostics.length} diagnostic(s):`);
    for (const diagnostic of diagnostics) {
      console.error(`${diagnostic.file}:${diagnostic.line}:${diagnostic.column} ${diagnostic.message}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(`Content validation passed: ${records.length} Markdown/MDX entr${records.length === 1 ? "y" : "ies"}.`);
}

main().catch(() => {
  console.error("Content validation failed: validator error");
  process.exitCode = 1;
});
