import YAML from "yaml";

const HYDRATION_POLICIES = new Set([
  "static",
  "client:load",
  "client:idle",
  "client:visible",
  "client:media",
  "client:only",
]);

const COMPONENT_NAME_PATTERN = /^[A-Z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)*$/;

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

function parseInteractiveYaml(source) {
  let document;
  try {
    document = YAML.parseDocument(source, {
      strict: true,
      uniqueKeys: true,
      version: "1.2",
    });
  } catch {
    throw new Error("interactive fence contains invalid YAML");
  }

  if (document.errors.length > 0 || document.warnings.length > 0) {
    throw new Error("interactive fence contains invalid YAML");
  }
  if (yamlNodeIsUnsafe(document.contents)) {
    throw new Error("interactive fence contains YAML aliases or custom tags");
  }

  let value;
  try {
    value = document.toJS({ mapAsMap: false });
  } catch {
    throw new Error("interactive fence contains invalid YAML data");
  }
  if (!isPlainRecord(value)) {
    throw new Error("interactive fence must contain a YAML mapping");
  }
  return value;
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
      ) {
        return true;
      }
      if (/^on[a-z]/i.test(key)) return true;
      return interactiveValueIsUnsafe(nested);
    });
  }
  return false;
}

function hasRegistryEntry(registry, name) {
  return isPlainRecord(registry) && Object.hasOwn(registry, name);
}

function getRegistryEntry(registry, name) {
  if (!hasRegistryEntry(registry, name)) {
    throw new Error(`unknown interactive component: ${name || "<missing>"}`);
  }
  const definition = registry[name];
  if (!isPlainRecord(definition)) {
    throw new Error(`interactive component registry entry is invalid: ${name}`);
  }
  if (!definition.props || typeof definition.props.safeParse !== "function") {
    throw new Error(`interactive component props schema is invalid: ${name}`);
  }
  if (!HYDRATION_POLICIES.has(definition.hydration)) {
    throw new Error(`interactive component hydration policy is invalid: ${name}`);
  }
  if (definition.render !== undefined && typeof definition.render !== "function") {
    throw new Error(`interactive component render policy is invalid: ${name}`);
  }
  return definition;
}

function parseProps(value, definition, component) {
  if (!isPlainRecord(value)) {
    throw new Error(`interactive props must be a YAML mapping: ${component}`);
  }
  let result;
  try {
    result = definition.props.safeParse(value);
  } catch {
    throw new Error(`interactive props schema failed: ${component}`);
  }
  if (!result?.success) {
    throw new Error(`invalid interactive props: ${component}`);
  }
  if (
    !isPlainRecord(result.data) ||
    Object.keys(value).some((key) => !Object.hasOwn(result.data, key))
  ) {
    throw new Error(`unknown interactive props: ${component}`);
  }
  return result.data;
}

function escapeHtmlAttribute(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function lineForNode(node) {
  return node?.position?.start?.line ?? 1;
}

function fileLabel(file) {
  return file?.path || file?.history?.[0] || "content entry";
}

function transformFence(node, file, registry) {
  const line = lineForNode(node);
  const prefix = `${fileLabel(file)}:${line}`;
  if (typeof node.meta === "string" && node.meta.trim() !== "") {
    throw new Error(`${prefix} interactive fences cannot contain a code-fence meta payload`);
  }

  const value = parseInteractiveYaml(node.value ?? "");
  for (const key of Object.keys(value)) {
    if (key !== "component" && key !== "props") {
      throw new Error(`${prefix} interactive field is not allowed: ${key}`);
    }
  }
  if (typeof value.component !== "string" || !COMPONENT_NAME_PATTERN.test(value.component)) {
    throw new Error(`${prefix} interactive component must be a valid component name`);
  }
  if (interactiveValueIsUnsafe(value)) {
    throw new Error(`${prefix} interactive payload contains executable, HTML, import, or client data`);
  }

  const definition = getRegistryEntry(registry, value.component);
  const props = parseProps(value.props, definition, value.component);
  let serializedProps;
  try {
    serializedProps = JSON.stringify(props);
  } catch {
    throw new Error(`${prefix} interactive props could not be serialized`);
  }
  if (serializedProps === undefined) {
    throw new Error(`${prefix} interactive props could not be serialized`);
  }

  let rendered = "";
  if (definition.render) {
    try {
      rendered = definition.render(props, {
        component: value.component,
        hydration: definition.hydration,
      });
    } catch {
      throw new Error(`${prefix} interactive component render failed: ${value.component}`);
    }
    if (typeof rendered !== "string") {
      throw new Error(`${prefix} interactive component render must return a string: ${value.component}`);
    }
  }

  node.type = "html";
  node.value = `<div data-content-component="${escapeHtmlAttribute(value.component)}" data-content-hydration="${escapeHtmlAttribute(definition.hydration)}" data-content-props="${escapeHtmlAttribute(serializedProps)}">${rendered}</div>`;
  delete node.lang;
  delete node.meta;
}

function walk(node, visitor) {
  if (!node || typeof node !== "object") return;
  visitor(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, visitor);
  }
}

/**
 * Remark transform for declarative `interactive` code fences.
 * The registry is trusted code; fence YAML and props remain untrusted data.
 */
export function interactiveFencePlugin(options = {}) {
  const { registry } = options;
  return (tree, file) => {
    walk(tree, (node) => {
      if (node.type === "code" && node.lang?.toLowerCase() === "interactive") {
        transformFence(node, file, registry);
      }
    });
  };
}
