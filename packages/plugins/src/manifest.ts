import { fail } from "./errors";
import { MANIFEST_PATH, type PluginCommand, type PluginContributions, type PluginLimits, type PluginManifest } from "./types";
import {
  commandId,
  onlyKeys,
  parseSemver,
  pluginId,
  record,
  requiredKeys,
  safeRelativePath,
  text,
  toolName,
  validSemverRange,
} from "./validation";

function parseThemeContribution(value: unknown, limits: PluginLimits): PluginContributions["theme"] {
  const object = record(value, "contributes.theme");
  const keys = Object.keys(object);
  if (keys.length === 1 && Object.hasOwn(object, "file")) {
    onlyKeys(object, ["file"], "contributes.theme");
    requiredKeys(object, ["file"], "contributes.theme");
    const file = safeRelativePath(object.file, "contributes.theme.file");
    if (!file.endsWith(".json")) fail("INVALID_MANIFEST", "contributes.theme.file must point to token JSON");
    return { file };
  }
  if (keys.length === 1 && Object.hasOwn(object, "tokens")) {
    return { file: ".chorux/theme.json", tokens: themeTokensFromObject(record(object.tokens, "contributes.theme.tokens"), limits) };
  }
  if (keys.length > 0 && keys.every((key) => CSS_VARIABLE_RE.test(key))) {
    return { file: ".chorux/theme.json", tokens: themeTokensFromObject(object, limits) };
  }
  fail("INVALID_MANIFEST", "contributes.theme must be token JSON, { tokens }, or { file }");
}

function parseCommand(value: unknown, index: number, limits: PluginLimits): PluginCommand {
  const label = `contributes.commands[${index}]`;
  const object = record(value, label);
  onlyKeys(object, ["id", "title", "description", "prompt", "promptFile", "tools"], label);
  requiredKeys(object, ["id", "title"], label);
  const id = commandId(object.id);
  const title = text(object.title, `${label}.title`, 128);
  const description = object.description === undefined
    ? undefined
    : text(object.description, `${label}.description`, 512, { nonempty: false });
  const hasPrompt = Object.hasOwn(object, "prompt");
  const hasFile = Object.hasOwn(object, "promptFile");
  if (hasPrompt === hasFile) fail("INVALID_MANIFEST", `${label} requires exactly one of prompt or promptFile`);
  const prompt = hasPrompt
    ? text(object.prompt, `${label}.prompt`, Math.min(64 * 1024, limits.fileBytes), { multiline: true })
    : undefined;
  let promptFile: string | undefined;
  if (hasFile) {
    promptFile = safeRelativePath(object.promptFile, `${label}.promptFile`);
    if (!/\.(md|txt)$/i.test(promptFile)) fail("INVALID_MANIFEST", `${label}.promptFile must be Markdown or text`);
  }
  let tools: string[] = [];
  if (object.tools !== undefined) {
    if (!Array.isArray(object.tools)) fail("INVALID_MANIFEST", `${label}.tools must be an array`);
    if (object.tools.length > limits.maxToolsPerCommand) fail("LIMIT_EXCEEDED", `${label}.tools is too large`);
    const names = object.tools.map(toolName);
    if (new Set(names).size !== names.length) fail("INVALID_MANIFEST", `${label}.tools contains duplicates`);
    tools = [...names].sort();
  }
  return { id, title, ...(description === undefined ? {} : { description }), ...(prompt === undefined ? {} : { prompt }), ...(promptFile === undefined ? {} : { promptFile }), tools };
}

function parseContributions(value: unknown, limits: PluginLimits): PluginContributions {
  const object = record(value, "contributes");
  onlyKeys(object, ["theme", "commands", "skills"], "contributes");
  if (Object.keys(object).length === 0) fail("INVALID_MANIFEST", "contributes must contain at least one tier-one capability");
  const contributes: PluginContributions = {};
  if (object.theme !== undefined) contributes.theme = parseThemeContribution(object.theme, limits);
  if (object.commands !== undefined) {
    if (!Array.isArray(object.commands)) fail("INVALID_MANIFEST", "contributes.commands must be an array");
    if (object.commands.length > limits.maxCommands) fail("LIMIT_EXCEEDED", "contributes.commands is too large");
    const commands = object.commands.map((command, index) => parseCommand(command, index, limits));
    if (new Set(commands.map((command) => command.id)).size !== commands.length) {
      fail("INVALID_MANIFEST", "contributes.commands contains duplicate ids");
    }
    contributes.commands = commands;
  }
  if (object.skills !== undefined) {
    if (typeof object.skills === "string") {
      contributes.skills = { folder: safeRelativePath(object.skills, "contributes.skills") };
    } else {
      const skills = record(object.skills, "contributes.skills");
      onlyKeys(skills, ["folder"], "contributes.skills");
      requiredKeys(skills, ["folder"], "contributes.skills");
      contributes.skills = { folder: safeRelativePath(skills.folder, "contributes.skills.folder") };
    }
  }
  return contributes;
}

export function parseManifest(value: unknown, limits: PluginLimits): PluginManifest {
  const object = record(value, "manifest");
  onlyKeys(object, ["manifestVersion", "id", "version", "engines", "contributes"], "manifest");
  requiredKeys(object, ["manifestVersion", "id", "version", "engines", "contributes"], "manifest");
  if (object.manifestVersion !== 1) fail("INVALID_MANIFEST", "Only plugin manifestVersion 1 is supported");
  const id = pluginId(object.id);
  const version = text(object.version, "manifest.version", 64);
  if (!parseSemver(version)) fail("INVALID_MANIFEST", "manifest.version must be semantic versioning");
  const engines = record(object.engines, "manifest.engines");
  onlyKeys(engines, ["chorux"], "manifest.engines");
  requiredKeys(engines, ["chorux"], "manifest.engines");
  const chorux = text(engines.chorux, "manifest.engines.chorux", 256);
  if (!validSemverRange(chorux)) fail("INVALID_MANIFEST", "manifest.engines.chorux is not a supported semver range");
  return {
    manifestVersion: 1,
    id,
    version,
    engines: { chorux },
    contributes: parseContributions(object.contributes, limits),
  };
}

export function parseManifestBytes(bytes: Uint8Array, limits: PluginLimits): PluginManifest {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail("INVALID_MANIFEST", `${MANIFEST_PATH} must be valid UTF-8 JSON`);
  }
  return parseManifest(value, limits);
}

const CSS_VARIABLE_RE = /^--[A-Za-z0-9_-]+$/;

function themeTokensFromObject(object: Record<string, unknown>, limits: PluginLimits): Record<string, string> {
  const keys = Object.keys(object);
  if (keys.length > limits.maxThemeTokens) fail("LIMIT_EXCEEDED", `Theme exceeds ${limits.maxThemeTokens} tokens`);
  const tokens: Record<string, string> = {};
  for (const key of keys.sort()) {
    if (!CSS_VARIABLE_RE.test(key)) fail("INVALID_MANIFEST", `Invalid CSS-variable token: ${key}`);
    const token = text(object[key], `theme token ${key}`, 512);
    if (/[;{}\r\n]|url\s*\(|expression\s*\(|javascript\s*:/i.test(token)) {
      fail("INVALID_MANIFEST", `Theme token ${key} contains active CSS`);
    }
    tokens[key] = token;
  }
  return tokens;
}

export function parseThemeTokens(bytes: Uint8Array, limits: PluginLimits): Record<string, string> {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail("INVALID_MANIFEST", "Theme contribution must be valid UTF-8 JSON");
  }
  return themeTokensFromObject(record(value, "theme tokens"), limits);
}
