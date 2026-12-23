import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  ConfigError,
  createDefaultConfig,
  mergeConfig,
  parseConfig,
  type SkyfallConfig,
} from "./schema.ts";

export function defaultConfigPath(): string {
  if (process.env.SKYFALL_CONFIG_DIR) {
    return join(process.env.SKYFALL_CONFIG_DIR, "config.json");
  }
  const base = process.env.LOCALAPPDATA ?? join(homedir(), ".skyfall");
  return join(base, "Skyfall", "config.json");
}

export function loadConfig(path = defaultConfigPath()): SkyfallConfig {
  if (!existsSync(path)) return createDefaultConfig();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError([
      `config.json: could not parse JSON (${error instanceof Error ? error.message : "unknown error"})`,
    ]);
  }
  return mergeConfig(createDefaultConfig(), raw);
}

export function saveConfig(config: SkyfallConfig, path = defaultConfigPath()): void {
  const validated = parseConfig(config);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(validated, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, path);
}

export function updateConfig(patch: unknown, path = defaultConfigPath()): SkyfallConfig {
  const next = mergeConfig(loadConfig(path), patch);
  saveConfig(next, path);
  return next;
}
