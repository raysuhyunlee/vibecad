import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentRunner, INTRO, claudeCatalog, codexCatalog, codexHistory, appDirs, findOnPath, installedAgents, launch, mergePath, missingAgent, onPath, pickAgent, quote } from "../src/agent.ts";

const bin = () => mkdtempSync(join(tmpdir(), "vibecad-path-"));

// Windows has no executable bit: there every file passes the check.
test("an agent is on PATH only as an executable file", { skip: process.platform === "win32" }, () => {
  const dir = bin();
  writeFileSync(join(dir, "codex"), "#!/bin/sh\n");
  writeFileSync(join(dir, "claude"), "#!/bin/sh\n");
  chmodSync(join(dir, "codex"), 0o755);
  const env = { PATH: `/nowhere:${dir}` };
  assert.equal(onPath("codex", env, "darwin"), true);
  assert.equal(onPath("claude", env, "darwin"), false, "not executable");
  assert.deepEqual(installedAgents(env, "darwin"), ["codex"]);
});

test("on Windows an agent is found through PATHEXT, as npm's .cmd shim", () => {
  const dir = bin();
  writeFileSync(join(dir, "claude.cmd"), "@echo off\r\n");
  assert.equal(onPath("claude", { PATH: dir, PATHEXT: ".EXE;.CMD" }, "win32"), true);
  assert.equal(onPath("claude", { PATH: dir, PATHEXT: ".EXE" }, "win32"), false);
});

test("on Windows a PATH folder with a space is found, quoted or not", () => {
  const dir = join(bin(), "John Doe", ".local", "bin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "claude.exe"), "");
  for (const PATH of [dir, `"${dir}"`]) {
    assert.equal(findOnPath("claude", { PATH, PATHEXT: ".EXE;.CMD" }, "win32"), join(dir, "claude.exe"));
  }
});

test("on Windows the folder of Claude's installer is searched without being on PATH", () => {
  const home = join(bin(), "John Doe");
  assert.deepEqual(appDirs("win32", {}, home), [join(home, ".local", "bin")]);
});

test("on Windows an .exe starts directly, and a .cmd shim through cmd.exe with escaped arguments", () => {
  const dir = bin();
  const env = { PATH: dir, PATHEXT: ".EXE;.CMD", ComSpec: "cmd.exe" };
  const args = ["--allowedTools", 'Bash("C:/John Doe/v.exe" cli:*)'];
  writeFileSync(join(dir, "claude.cmd"), "");
  const shim = launch("claude", args, env, "win32");
  assert.deepEqual([shim.file, shim.args.slice(0, 3), shim.verbatim], ["cmd.exe", ["/d", "/s", "/c"], true]);
  // Undoing both of cmd.exe's passes leaves the argument quoted for the program.
  const once = (s: string) => s.replace(/\^(.)/g, "$1");
  assert.ok(once(once(shim.args[3]!)).endsWith(String.raw`"Bash(\"C:/John Doe/v.exe\" cli:*)""`));
  writeFileSync(join(dir, "claude.exe"), "");
  assert.deepEqual(launch("claude", args, env, "win32"), { file: join(dir, "claude.exe"), args, verbatim: false });
});

test("a real .cmd shim gets each argument whole", { skip: process.platform !== "win32" }, () => {
  const dir = join(bin(), "John Doe");
  mkdirSync(dir);
  writeFileSync(join(dir, "echo.cjs"), "console.log(JSON.stringify(process.argv.slice(2)))");
  writeFileSync(join(dir, "fake-agent.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0echo.cjs" %*\r\n`);
  const args = ["--allowedTools", 'Bash("C:/John Doe/v.exe" "C:/a & b/cli.ts":*)', "Read", 'model_reasoning_effort="high"', "end\\"];
  const run = launch("fake-agent", args, { ...process.env, PATH: `"${dir}"` });
  const out = spawnSync(run.file, run.args, { windowsVerbatimArguments: run.verbatim, encoding: "utf8" });
  assert.deepEqual(JSON.parse(out.stdout), args, out.stderr);
});

test("paths for the agent's shell use slashes on Windows", () => {
  assert.equal(quote("C:\\Vibecad\\cli.ts", "win32"), "C:/Vibecad/cli.ts");
  assert.equal(quote("C:\\John Doe\\cli.ts", "win32"), '"C:/John Doe/cli.ts"');
  assert.equal(quote("/a b/cli.ts", "darwin"), '"/a b/cli.ts"');
});

test("the setting wins while installed; else the first installed agent; else none", () => {
  assert.equal(pickAgent("codex", ["claude", "codex"]), "codex");
  assert.equal(pickAgent("claude", ["codex"]), "codex", "a missing configured agent gives way");
  assert.equal(pickAgent("codex", []), null);
  assert.equal(pickAgent(undefined, ["codex"]), "codex");
  assert.equal(pickAgent(undefined, ["claude", "codex"]), "claude");
  assert.equal(pickAgent(undefined, []), null);
});

test("a missing agent says what to install, or which one is there", () => {
  assert.match(missingAgent("claude", []), /No agent CLI found.*claude.*codex/);
  assert.match(missingAgent(null, ["codex"]), /No agent CLI found/);
  assert.match(missingAgent("claude", ["codex"]), /Could not find claude.*"agent": "codex"/);
});

test("a reloaded PATH only adds folders, so what resolved before still does", () => {
  assert.equal(mergePath("/a:/b", "/b/:/c:/a", "darwin"), "/a:/b:/c");
  assert.equal(mergePath("C:\\Tools;C:\\Node", "c:\\node\\;C:\\Users\\홍길동\\AppData\\Roaming\\npm", "win32"), "C:\\Tools;C:\\Node;C:\\Users\\홍길동\\AppData\\Roaming\\npm");
  assert.equal(mergePath("", "/a", "linux"), "/a");
});

test("the model and thinking level go to each agent's own flags", () => {
  const args = (kind: string) => new AgentRunner(kind).adapter!.command("s", "m", "high").args.join(" ");
  assert.match(args("claude"), /--model m --effort high/);
  assert.match(args("codex"), /-m m -c model_reasoning_effort="high"/);
  assert.doesNotMatch(new AgentRunner("codex").adapter!.command("s").args.join(" "), /effort|-m /);
});

test("codex lists its cached models by priority, defaulting to its config, else the first", () => {
  const dir = bin();
  const cache = join(dir, "models_cache.json");
  const config = join(dir, "config.toml");
  writeFileSync(cache, JSON.stringify({ models: [
    { slug: "b", display_name: "B 2", visibility: "list", priority: 2, supported_reasoning_levels: [{ effort: "low" }], default_reasoning_level: "low" },
    { slug: "a", display_name: "A 1", visibility: "list", priority: 1, supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }], default_reasoning_level: "high" },
    { slug: "hidden", visibility: "hide", priority: 0 },
  ] }));
  assert.deepEqual(codexCatalog(cache, config), {
    models: [
      { id: "a", name: "A 1", efforts: ["low", "high"], defaultEffort: "high" },
      { id: "b", name: "B 2", efforts: ["low"], defaultEffort: "low" },
    ],
    defaultModel: "a",
    defaultEffort: undefined,
  });
  writeFileSync(config, 'model = "b"\nmodel_reasoning_effort = "low"\n[profiles.x]\nmodel = "a"\n');
  const c = codexCatalog(cache, config);
  assert.deepEqual([c.defaultModel, c.defaultEffort], ["b", "low"]);
  assert.deepEqual(codexCatalog(join(dir, "none.json"), config).models, []);
});

test("claude's default names the alias it resolves to, with its version", () => {
  const c = claudeCatalog({ models: [
    { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)" },
    { value: "opus", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5", supportedEffortLevels: ["low", "max"] },
    { value: "claude-opus-5-5", resolvedModel: "claude-opus-5-5", displayName: "Opus 5.5" },
  ] }, { effortLevel: "medium" });
  assert.deepEqual(c.models.map((m) => [m.id, m.name]), [["opus", "Opus 5.5"], ["claude-opus-5-5", "Opus 5.5"]]);
  assert.deepEqual([c.defaultModel, c.defaultEffort], ["opus", "medium"]);
  assert.deepEqual(claudeCatalog({}, null), { models: [], defaultModel: undefined, defaultEffort: undefined });
});

test("codex lists this folder's vibecad sessions and loads their conversation", () => {
  const home = mkdtempSync(join(tmpdir(), "vibecad-codex-"));
  const day = join(home, "sessions/2026/11/27");
  mkdirSync(day, { recursive: true });
  const line = (v: unknown) => JSON.stringify(v) + "\n";
  const meta = (id: string, cwd: string) => line({ type: "session_meta", payload: { id, cwd } });
  const user = (text: string) => line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  writeFileSync(join(day, "rollout-a-s1.jsonl"),
    meta("s1", process.cwd()) +
    user("# AGENTS.md instructions") +
    user(`${INTRO} Etc.\n\nViewing: main.cad.ts\nPerson said: "make it taller"`) +
    line({ type: "event_msg", payload: { type: "item_completed", item: { type: "CommandExecution", command: ["/bin/zsh", "-lc", "cat main.cad.ts"] } } }) +
    line({ type: "event_msg", payload: { type: "item_completed", item: { type: "FileChange" } } }) +
    line({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } }) +
    user('Viewing: main.cad.ts\nPerson said: "like [1]"\n- refs/side.jpg (10x10 px), dims in refs/side.json (new, open on screen)\n- refs/top.jpg (10x10 px), dims in refs/top.json\n' +
      'Screenshot of what they see, with their pins and strokes: .vibecad/feedback/5-1.png\n\nViewing: main.cad.ts\nPerson said: ""\n- refs/top.jpg (10x10 px), dims in refs/top.json (new)\nScreenshot of what they see: .vibecad/feedback/6-2.png'));
  writeFileSync(join(day, "rollout-b-mine.jsonl"), meta("mine", process.cwd()) + user("a terminal session"));
  writeFileSync(join(day, "rollout-c-other.jsonl"), meta("other", "/elsewhere") + user(`${INTRO}\nPerson said: "x"`));
  const saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  try {
    assert.deepEqual(codexHistory.list().map((s) => [s.id, s.title]), [["s1", "make it taller"]]);
    assert.deepEqual(codexHistory.load("s1").map((m) => [m.role, m.kind, m.text]), [
      ["user", "text", "make it taller"], ["agent", "tool", "cat main.cad.ts"], ["agent", "tool", "Edit files"], ["agent", "text", "Done."],
      ["user", "text", "like [1]"], ["user", "text", "Model from top"],
    ]);
    // What went with a message comes back with it, and an unmarked screenshot stays out.
    assert.deepEqual(codexHistory.load("s1").slice(-2).map((m) => [m.photos, m.shot]), [[["side"], "5-1.png"], [["top"], undefined]]);
  } finally {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  }
});
