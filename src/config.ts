import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { SetupError, type Config } from "./types.js";

export const CONFIG_NAME = "orphan-tests.config.json";

const emptyConfig = (): Config => ({ ignore: [], commands: [], candidates: [], plugins: [] });

export function loadConfig(root: string, file?: string): Config {
  const full = path.resolve(root, file ?? CONFIG_NAME);
  if (!existsSync(full)) {
    if (file) throw new SetupError(`Config file not found: ${file}`);
    return emptyConfig();
  }
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(full, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    throw new SetupError(`${path.basename(full)} is not valid JSON: ${(error as Error).message}`);
  }
  return parseConfig(data);
}

export function parseConfig(data: unknown): Config {
  const config = emptyConfig();
  const top = object(data, "config");
  onlyKeys(top, ["$schema", "ignore", "commands", "candidates", "plugins"], "config");

  config.ignore = list(top.ignore, "ignore").map((value, i) => {
    const at = `ignore[${i}]`;
    const entry = object(value, at);
    onlyKeys(entry, ["path", "reason"], at);
    if (typeof entry.reason !== "string" || !entry.reason.trim()) {
      throw new SetupError(`${at} (${String(entry.path)}) needs a "reason"`);
    }
    return { path: text(entry.path, `${at}.path`), reason: entry.reason.trim() };
  });

  config.commands = list(top.commands, "commands").map((value, i) => {
    const at = `commands[${i}]`;
    const entry = object(value, at);
    onlyKeys(entry, ["cwd", "run", "replaces"], at);
    if (entry.run === undefined && entry.replaces === undefined) {
      throw new SetupError(`${at} needs "run", "replaces" or both`);
    }
    return {
      cwd: entry.cwd === undefined ? "." : text(entry.cwd, `${at}.cwd`),
      ...(entry.run !== undefined && { run: text(entry.run, `${at}.run`) }),
      ...(entry.replaces !== undefined && { replaces: text(entry.replaces, `${at}.replaces`) }),
    };
  });

  config.candidates = list(top.candidates, "candidates").map((v, i) => text(v, `candidates[${i}]`));
  config.plugins = list(top.plugins, "plugins").map((v, i) => text(v, `plugins[${i}]`));
  return config;
}

function object(value: unknown, at: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SetupError(`${at} must be an object`);
  }
  return value as Record<string, unknown>;
}

function list(value: unknown, at: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new SetupError(`${at} must be a list`);
  return value;
}

function text(value: unknown, at: string): string {
  if (typeof value !== "string" || !value.trim()) throw new SetupError(`${at} must be a non-empty string`);
  return value;
}

function onlyKeys(value: Record<string, unknown>, allowed: string[], at: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new SetupError(`${at} has an unknown key: ${unknown.join(", ")}`);
}
