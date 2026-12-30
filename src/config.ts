// App settings. The CLI takes actions; how the app behaves lives in this one file.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const CONFIG_FILE = join(homedir(), ".vibecad", "config.json");

export interface Config {
  /** Unset: the app picks the first agent CLI on PATH. */
  agent?: string;
  model?: string;
  /** The thinking level, as the agent names it. */
  effort?: string;
  /** The mouse buttons of the view: "vibecad" (default) or "catia". */
  mouse?: Mouse;
  /** How a drag turns the view: "turntable" (default) or "trackball". */
  rotation?: Rotation;
  /** UI language: "auto" (default, follows system locale), "en", or "ko". */
  language?: Language;
  /** True once the person finishes or skips the welcome onboarding. */
  onboarded?: boolean;
}

export const MICE = ["vibecad", "catia"] as const;
export const ROTATIONS = ["turntable", "trackball"] as const;
export const LANGUAGES = ["auto", "en", "ko"] as const;
export type Mouse = (typeof MICE)[number];
export type Rotation = (typeof ROTATIONS)[number];
export type Language = (typeof LANGUAGES)[number];

const VALID: Record<keyof Config, [(v: unknown) => boolean, string]> = {
  agent: [(v) => typeof v === "string", "a string"],
  model: [(v) => typeof v === "string", "a string"],
  effort: [(v) => typeof v === "string", "a string"],
  mouse: [(v) => MICE.includes(v as Mouse), MICE.map((m) => `"${m}"`).join(" or ")],
  rotation: [(v) => ROTATIONS.includes(v as Rotation), ROTATIONS.map((r) => `"${r}"`).join(" or ")],
  language: [(v) => LANGUAGES.includes(v as Language), LANGUAGES.map((l) => `"${l}"`).join(", ")],
  onboarded: [(v) => typeof v === "boolean", "a boolean"],
};

const readFile = (): Record<string, unknown> => {
  if (!existsSync(CONFIG_FILE)) return {};
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
function writeFile(file: Record<string, unknown>) {
  mkdirSync(dirname(CONFIG_FILE), { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(file, null, 2) + "\n");
}

/**
 * Saves the agent picked in the app. A model and an effort belong to one agent, so a change of agent drops them.
 * Other keys stay as the person wrote them.
 */
export function saveAgent(agent: string) {
  const file = readFile();
  if (file.agent !== agent) {
    delete file.model;
    delete file.effort;
  }
  file.agent = agent;
  writeFile(file);
}

/** Saves the model and effort picked in the app; undefined drops a key, for the agent's default. */
export function saveModel(model: string | undefined, effort: string | undefined) {
  const file = readFile();
  delete file.model;
  delete file.effort;
  writeFile({ ...file, ...(model && { model }), ...(effort && { effort }) });
}

/** Saves the view's mouse and rotation picked in the app; a default drops its key. */
export function saveView(mouse: Mouse, rotation: Rotation) {
  const file = readFile();
  delete file.mouse;
  delete file.rotation;
  writeFile({ ...file, ...(mouse !== "vibecad" && { mouse }), ...(rotation !== "turntable" && { rotation }) });
}

/** Saves the UI language picked in the app; "auto" drops its key. */
export function saveLanguage(language: Language) {
  const file = readFile();
  delete file.language;
  writeFile({ ...file, ...(language !== "auto" && { language }) });
}

/** Saves whether the welcome onboarding has been finished or skipped; false drops the key. */
export function saveOnboarded(done: boolean) {
  const file = readFile();
  delete file.onboarded;
  writeFile({ ...file, ...(done && { onboarded: true }) });
}

export function loadConfigWithWarnings(): { config: Config; warnings: string[] } {
  const config: Config = {};
  const warnings: string[] = [];
  if (!existsSync(CONFIG_FILE)) return { config, warnings };
  let file: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      warnings.push(`${CONFIG_FILE} must be a JSON object (ignored)`);
      return { config, warnings };
    }
    file = parsed as Record<string, unknown>;
  } catch (e) {
    warnings.push(`${CONFIG_FILE} is not valid JSON: ${e instanceof Error ? e.message : e} (ignored)`);
    return { config, warnings };
  }
  for (const [key, value] of Object.entries(file)) {
    const rule = VALID[key as keyof Config];
    if (!rule) {
      warnings.push(`Unknown setting "${key}" in ${CONFIG_FILE} (ignored)`);
      continue;
    }
    if (!rule[0](value)) {
      warnings.push(`"${key}" in ${CONFIG_FILE} must be ${rule[1]} (ignored)`);
      continue;
    }
    (config as Record<string, unknown>)[key] = value;
  }
  return { config, warnings };
}

export function loadConfig(): Config {
  return loadConfigWithWarnings().config;
}
