// App settings. The CLI takes actions; how the app behaves lives in this one file.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CadError } from "./eval.ts";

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
}

export const MICE = ["vibecad", "catia"] as const;
export const ROTATIONS = ["turntable", "trackball"] as const;
export type Mouse = (typeof MICE)[number];
export type Rotation = (typeof ROTATIONS)[number];

const VALID: Record<keyof Config, [(v: unknown) => boolean, string]> = {
  agent: [(v) => typeof v === "string", "a string"],
  model: [(v) => typeof v === "string", "a string"],
  effort: [(v) => typeof v === "string", "a string"],
  mouse: [(v) => MICE.includes(v as Mouse), MICE.map((m) => `"${m}"`).join(" or ")],
  rotation: [(v) => ROTATIONS.includes(v as Rotation), ROTATIONS.map((r) => `"${r}"`).join(" or ")],
};

const readFile = (): Record<string, unknown> => (existsSync(CONFIG_FILE) ? JSON.parse(readFileSync(CONFIG_FILE, "utf8")) : {});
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

export function loadConfig(): Config {
  const config: Config = {};
  if (!existsSync(CONFIG_FILE)) return config;
  let file: Record<string, unknown>;
  try {
    file = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
  } catch (e) {
    throw new CadError("BAD_CONFIG", `${CONFIG_FILE} is not valid JSON: ${e instanceof Error ? e.message : e}`);
  }
  for (const [key, value] of Object.entries(file)) {
    const rule = VALID[key as keyof Config];
    if (!rule) throw new CadError("BAD_CONFIG", `Unknown setting "${key}" in ${CONFIG_FILE}`, undefined, `Settings: ${Object.keys(VALID).join(", ")}`);
    if (!rule[0](value)) throw new CadError("BAD_CONFIG", `"${key}" in ${CONFIG_FILE} must be ${rule[1]}`);
  }
  return { ...config, ...file };
}
