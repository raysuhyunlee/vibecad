import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { request } from "node:http";
import { Readable } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, test } from "node:test";

const CLI = new URL("../src/cli.ts", import.meta.url).pathname;
const URL_BASE = "http://main";
const root = realpathSync(mkdtempSync(join(tmpdir(), "vibecad-app-")));
const bare = realpathSync(mkdtempSync(join(tmpdir(), "vibecad-bare-")));

mkdirSync(join(root, "parts"));
writeFileSync(join(root, "main.cad.ts"), `import { box, part } from "vibecad";\nexport default part("A", () => ({ solid: box(1, 2, 3).named("a"), ports: {} }))({});\n`);
writeFileSync(join(root, "parts/other.cad.ts"), `import { box, part } from "vibecad";\nexport default part("B", () => ({ solid: box(4, 4, 4).named("b"), ports: {} }))({});\n`);
writeFileSync(join(root, "parts/helper.ts"), "export const size = 1;\n");
mkdirSync(join(root, "node_modules/x"), { recursive: true });
writeFileSync(join(root, "node_modules/x/skip.cad.ts"), "export default 1;\n");

/** An app's local socket, named for the test that starts it. */
const sock = (name: string) =>
  process.platform === "win32" ? `\\\\.\\pipe\\vibecad-test-${process.pid}-${name}` : join(tmpdir(), `vc-${process.pid}-${name}.sock`);

/** fetch over an app's local socket: the URL's host names the socket. */
function fetch(url: string, init: { method?: string; body?: string } = {}): Promise<Response> {
  const u = new URL(url);
  return new Promise((done, fail) => {
    const r = request({ socketPath: sock(u.hostname), path: u.pathname + u.search, method: init.method ?? "GET" }, (res) =>
      done(new Response(res.statusCode === 204 ? null : (Readable.toWeb(res) as ReadableStream), { status: res.statusCode })));
    r.on("error", fail);
    r.end(init.body);
  });
}

/**
 * Starts the app on socket `name`, with its own home folder, and so its own config file.
 * Its login shell is a stand-in that prints `shellPath`, which Check again reads; null makes it fail.
 */
function startApp(config: unknown, name = "main", path = process.env.PATH, shellPath: string | null = path ?? "") {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "vibecad-home-")));
  mkdirSync(join(home, ".vibecad"));
  writeFileSync(join(home, ".vibecad/config.json"), JSON.stringify(config));
  const shell = join(home, "shell");
  writeFileSync(shell, shellPath === null ? "#!/bin/sh\nexit 1\n" : `#!/bin/sh\necho "startup noise"\nprintf %s '${shellPath}'\n`, { mode: 0o755 });
  const child = spawn(process.execPath, [CLI, "dev", "--socket", sock(name)], {
    cwd: bare,
    env: { ...process.env, HOME: home, USERPROFILE: home, PATH: path, SHELL: shell, VIBECAD_APP_DIRS: "" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  child.on("close", () => rmSync(home, { recursive: true, force: true }));
  return Object.assign(child, { home });
}
// A stand-in claude on PATH, so the app picks claude and reads its sessions where none is installed.
const fakeBin = realpathSync(mkdtempSync(join(tmpdir(), "vibecad-bin-")));
writeFileSync(join(fakeBin, "claude"), "#!/bin/sh\n", { mode: 0o755 });
const app = startApp({}, "main", `${fakeBin}${delimiter}${process.env.PATH}`);
await new Promise((ok) => app.stdout.once("data", ok));
after(() => {
  app.kill();
  rmSync(root, { recursive: true, force: true });
  rmSync(bare, { recursive: true, force: true });
  rmSync(fakeBin, { recursive: true, force: true });
});

const post = (path: string, body: unknown) => fetch(URL_BASE + path, { method: "POST", body: JSON.stringify(body) });

/** Reads server events until `until` matches, and returns that event. */
async function nextEvent(until: (e: any) => boolean) {
  const res = await fetch(`${URL_BASE}/events`);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      assert.ok(!done, "event stream ended");
      text += value;
      for (const block of text.split("\n\n").slice(0, -1)) {
        const e = JSON.parse(block.slice(6));
        if (until(e)) return e;
      }
      text = text.slice(text.lastIndexOf("\n\n") + 2);
    }
  } finally {
    await reader.cancel();
  }
}
async function waitBuilt(entry: string) {
  for (let i = 0; i < 300; i++) {
    const e = await nextEvent((x) => x.type === "hello");
    assert.equal(e.buildError, undefined);
    if (e.entry === entry && e.built) return e;
    await new Promise((ok) => setTimeout(ok, 200));
  }
  assert.fail(`${entry} did not build`);
}

test("the app starts with nothing open", async () => {
  const hello = await nextEvent((e) => e.type === "hello");
  assert.equal(hello.root, undefined);
  assert.equal(hello.entry, undefined);
  assert.equal((await post("/feedback", { text: "hi" })).status, 409);
});

test("dev refuses a file argument", async () => {
  const child = spawn(process.execPath, [CLI, "dev", "main.cad.ts"], { stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  const code = await new Promise((ok) => child.on("close", ok));
  assert.equal(code, 1);
  assert.equal(JSON.parse(out).error.code, "DEV_TAKES_NO_FILE");
});

test("the folder picker lists folders and reports bad paths", async () => {
  const dirs: any = await (await fetch(`${URL_BASE}/dirs?path=${encodeURIComponent(root)}`)).json();
  assert.deepEqual(dirs.dirs, ["parts"]);
  assert.equal((await fetch(`${URL_BASE}/dirs?path=${encodeURIComponent(join(root, "nope"))}`)).status, 400);
  assert.equal((await post("/project", { path: join(root, "main.ts") })).status, 400);
});

test("a project outside this repo opens, lists files and builds main.cad.ts", async () => {
  assert.equal((await post("/project", { path: root })).status, 200);
  const hello = await waitBuilt("main.cad.ts");
  assert.equal(hello.root, root);
  assert.deepEqual(hello.files, ["main.cad.ts", "parts/other.cad.ts"]);
  const { model }: any = await (await fetch(`${URL_BASE}/model`)).json();
  assert.equal(model.parts[0].type, "A");
});

test("past vibecad sessions are listed, and opening one loads its conversation", async () => {
  const dir = join(app.home, ".claude/projects", root.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const line = (v: unknown) => JSON.stringify(v) + "\n";
  writeFileSync(join(dir, "s1.jsonl"),
    line({ type: "session-owner" }) +
    line({ type: "user", message: { content: `You are editing a vibecad model from a person's live feedback. Etc.\n\nViewing: main.cad.ts\nPerson said: "make it taller"` } }) +
    line({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "main.cad.ts" } }, { type: "text", text: "Done." }] } }) +
    line({ type: "user", message: { content: [{ type: "tool_result", content: "x" }] } }));
  writeFileSync(join(dir, "mine.jsonl"), line({ type: "user", message: { content: "a terminal session" } }));
  const { sessions }: any = await (await post("/sessions", {})).json();
  assert.deepEqual(sessions.map((s: any) => [s.id, s.title]), [["s1", "make it taller"]]);
  assert.equal((await post("/session/open", { id: "mine" })).status, 404);
  assert.equal((await post("/session/open", { id: "s1" })).status, 200);
  const hello = await nextEvent((e) => e.type === "hello");
  assert.deepEqual(hello.log.map((m: any) => [m.role, m.kind, m.text]), [
    ["user", "text", "make it taller"], ["agent", "tool", "Read main.cad.ts"], ["agent", "text", "Done."],
  ]);
  assert.equal((await post("/session/new", {})).status, 200);
});

test("switching files rebuilds the new entry and stays inside the root", async () => {
  assert.equal((await post("/entry", { file: "parts/other.cad.ts" })).status, 200);
  await waitBuilt("parts/other.cad.ts");
  const { model }: any = await (await fetch(`${URL_BASE}/model`)).json();
  assert.equal(model.parts[0].type, "B");

  assert.equal((await post("/entry", { file: "parts/helper.ts" })).status, 400);
  assert.equal((await post("/entry", { file: join(bare, "x.cad.ts") })).status, 400);
  assert.equal((await post("/entry", { file: "../outside.cad.ts" })).status, 400);
  assert.equal((await fetch(`${URL_BASE}/source?file=${encodeURIComponent("../outside.ts")}`)).status, 404);
  const src: any = await (await fetch(`${URL_BASE}/source?file=parts/helper.ts`)).json();
  assert.equal(src.lines[0], "export const size = 1;");
});

test("moving a control point rewrites its numbers in the source", async () => {
  const file = join(root, "parts/net.ts");
  writeFileSync(file, `import { surface } from "vibecad";\nconst h = 2;\nexport const s = surface([\n  [[0, 0, 0], [0, 10, h]],\n  [[10, 0, 0], [10, 10, 0]],\n]);\n`);
  const at = { file: "parts/net.ts", line: 3, col: 18 };
  assert.equal((await post("/surface/point", { ...at, i: 1, j: 0, point: [10.004, -1.5, 3] })).status, 200);
  assert.match(readFileSync(file, "utf8"), /\[\[10, -1\.5, 3\], \[10, 10, 0\]\]/);
  const computed = await post("/surface/point", { ...at, i: 0, j: 1, point: [0, 10, 4] });
  assert.equal(computed.status, 409);
  assert.match(((await computed.json()) as any).error, /computed in code/);
  assert.equal((await post("/surface/point", { ...at, file: "../outside.ts", i: 0, j: 0, point: [0, 0, 0] })).status, 404);
  rmSync(file);
});

test("new files appear in the list", async () => {
  const added = nextEvent((e) => e.type === "files" && e.files.includes("added.cad.ts"));
  await new Promise((ok) => setTimeout(ok, 100));
  writeFileSync(join(root, "added.cad.ts"), "export default 1;\n");
  await added;
});

test("a tab keeps its build, and rebuilds only after a save", async () => {
  // The file added by the last test made both tabs stale, so bring both up to date first.
  await new Promise((ok) => setTimeout(ok, 400));
  const settle = async (file: string) => {
    assert.equal((await post("/entry", { file })).status, 200);
    for (let i = 0; ; i++) {
      const e: any = await nextEvent((x) => x.type === "hello");
      if (!e.building) return;
      assert.ok(i < 100, `${file} did not settle`);
      await new Promise((ok) => setTimeout(ok, 100));
    }
  };
  await settle("parts/other.cad.ts");
  await settle("main.cad.ts");
  assert.equal((await post("/entry", { file: "parts/other.cad.ts" })).status, 200);
  assert.equal((await post("/entry", { file: "main.cad.ts" })).status, 200);
  const before: any = await nextEvent((e) => e.type === "hello");
  assert.deepEqual(before.tabs.map((t: any) => t.file), ["main.cad.ts", "parts/other.cad.ts"]);
  assert.equal(before.building, undefined, "an up-to-date tab does not rebuild");
  assert.equal(before.built, true);
  const { model }: any = await (await fetch(`${URL_BASE}/model?file=parts/other.cad.ts`)).json();
  assert.equal(model.parts[0].type, "B");

  const version = before.tabs[1].version;
  // A save to a file the tab's build read makes it stale.
  writeFileSync(join(root, "parts/other.cad.ts"), `import { box, part } from "vibecad";\nexport default part("B", () => ({ solid: box(4, 4, 5).named("b"), ports: {} }))({});\n`);
  await new Promise((ok) => setTimeout(ok, 400));
  await waitBuilt("main.cad.ts");
  assert.equal((await post("/entry", { file: "parts/other.cad.ts" })).status, 200);
  const shown: any = await nextEvent((e) => e.type === "hello");
  assert.equal(shown.built, false, "an out-of-date build is not shown");
  for (let i = 0; ; i++) {
    const e: any = await nextEvent((x) => x.type === "hello");
    if (!e.building && e.tabs[1].version > version) break;
    assert.ok(i < 100, "stale tab did not rebuild");
    await new Promise((ok) => setTimeout(ok, 100));
  }
});

test("closing a tab shows its neighbour and forgets its build", async () => {
  assert.equal((await post("/tab/close", { file: "parts/other.cad.ts" })).status, 200);
  const e: any = await nextEvent((x) => x.type === "hello");
  assert.equal(e.entry, "main.cad.ts");
  assert.equal(e.tabs.length, 1);
  assert.equal((await fetch(`${URL_BASE}/model?file=parts/other.cad.ts`)).status, 404);
});

test("a STEP file opens directly, has no source panel, and rebuilds on save", async () => {
  const exportTo = (entry: string) =>
    assert.equal(spawnSync(process.execPath, [CLI, "export", entry, "--out", "Part One.STEP"], { cwd: root }).status, 0);
  const listed = nextEvent((e) => e.type === "files" && e.files.includes("Part One.STEP"));
  await new Promise((ok) => setTimeout(ok, 100));
  exportTo("main.cad.ts");
  await listed;

  const file = encodeURIComponent("Part One.STEP");
  const part = async () => {
    const res = await fetch(`${URL_BASE}/model?file=${file}`);
    return res.ok ? ((await res.json()) as any).model.parts[0] : undefined;
  };
  assert.equal((await post("/entry", { file: "Part One.STEP" })).status, 200);
  await waitBuilt("Part One.STEP");
  const first = await part();
  assert.equal(first.type, "Part One");
  assert.equal(first.faces[0].id, "Part One.face[0]");
  assert.deepEqual(first.bbox.size, [1, 2, 3]);
  assert.equal((await fetch(`${URL_BASE}/source?file=${file}`)).status, 404);

  exportTo("parts/other.cad.ts");
  for (let i = 0; String((await part())?.bbox.size) !== "4,4,5"; i++) {
    assert.ok(i < 100, "saving the STEP file did not rebuild");
    await new Promise((ok) => setTimeout(ok, 100));
  }
  assert.equal((await post("/tab/close", { file: "Part One.STEP" })).status, 200);
});

test("a build stays on disk, and shows at once after a restart while it is fresh", async () => {
  const small = realpathSync(mkdtempSync(join(tmpdir(), "vibecad-keep-")));
  const source = (name: string) => `import { box, part } from "vibecad";\nexport default part("${name}", () => ({ solid: box(1, 1, 1).named("a"), ports: {} }))({});\n`;
  writeFileSync(join(small, "a.cad.ts"), source("A"));
  writeFileSync(join(small, "b.cad.ts"), source("B"));
  const base = "http://keep";
  const postTo = (path: string, body: unknown) => fetch(base + path, { method: "POST", body: JSON.stringify(body) });
  const shown = async (file: string) => {
    for (let i = 0; i < 100; i++) {
      const res = await fetch(`${base}/model?file=${file}`);
      if (res.ok) return ((await res.json()) as any).model.parts[0].type;
      await new Promise((ok) => setTimeout(ok, 100));
    }
    assert.fail(`${file} did not build`);
  };
  /** Starts the app, opens the project on `file`, and returns the status of /model right after. */
  const reopen = async (file: string, run: () => Promise<void>) => {
    const app = startApp({}, "keep");
    await new Promise((ok) => app.stdout.once("data", ok));
    try {
      await postTo("/project", { path: small, entry: file, tabs: ["a.cad.ts", "b.cad.ts"] });
      await run();
    } finally {
      const gone = new Promise((ok) => app.once("close", ok));
      app.kill();
      await gone;
    }
  };
  try {
    await reopen("a.cad.ts", async () => {
      assert.equal(await shown("a.cad.ts"), "A");
      await postTo("/entry", { file: "b.cad.ts" });
      assert.equal(await shown("b.cad.ts"), "B");
      assert.equal(await shown("a.cad.ts"), "A", "a tab off screen serves its build from disk");
    });
    writeFileSync(join(small, "b.cad.ts"), source("C"));
    await reopen("a.cad.ts", async () => {
      assert.equal((await fetch(`${base}/model?file=a.cad.ts`)).status, 200, "a fresh build shows at once");
      await postTo("/entry", { file: "b.cad.ts" });
      assert.equal((await fetch(`${base}/model?file=b.cad.ts`)).status, 404, "an out-of-date build is not shown");
      assert.equal(await shown("b.cad.ts"), "C");
    });
  } finally {
    rmSync(small, { recursive: true, force: true });
  }
});

test("stopping the app stops its running build", { skip: process.platform === "win32" }, async () => {
  const slow = realpathSync(mkdtempSync(join(tmpdir(), "vibecad-slow-")));
  writeFileSync(join(slow, "main.cad.ts"), `import { box, part } from "vibecad";
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
export default part("S", () => box(1, 1, 1))();
`);
  const running = startApp({}, "slow");
  await new Promise((ok) => running.stdout.once("data", ok));
  try {
    await fetch("http://slow/project", { method: "POST", body: JSON.stringify({ path: slow, entry: "main.cad.ts" }) });
    const children = () => spawnSync("pgrep", ["-P", String(running.pid)], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).map(Number);
    let build: number | undefined;
    for (let i = 0; i < 100 && build === undefined; i++) {
      build = children()[0];
      if (build === undefined) await new Promise((ok) => setTimeout(ok, 50));
    }
    assert.ok(build, "the build started");
    const gone = new Promise((ok) => running.once("close", ok));
    running.kill();
    await gone;
    let alive = true;
    for (let i = 0; i < 100 && alive; i++) {
      try {
        process.kill(build, 0);
        await new Promise((ok) => setTimeout(ok, 50));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, "the build outlived the app");
  } finally {
    running.kill();
    rmSync(slow, { recursive: true, force: true });
  }
});

test("a bad setting warns and is ignored while valid settings still load", async () => {
  for (const [config, text] of [[{ agent: 1, mouse: "catia" }, "agent"], [{ typo: 1, rotation: "trackball" }, "typo"]] as const) {
    const child = startApp(config, "bad");
    const host = "bad";
    try {
      await new Promise((ok) => child.stdout.once("data", ok));
      const res = await fetch(`http://${host}/events`);
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let textOut = "";
      while (!textOut.includes("\n\n")) textOut += (await reader.read()).value;
      await reader.cancel();
      const hello = JSON.parse(textOut.slice(6, textOut.indexOf("\n\n")));
      assert.ok(Array.isArray(hello.configWarnings) && hello.configWarnings.length === 1);
      assert.match(hello.configWarnings[0], new RegExp(text));
      assert.match(hello.configWarnings[0], /config\.json/);
      if ("mouse" in config) assert.equal(hello.mouse, "catia");
      if ("rotation" in config) assert.equal(hello.rotation, "trackball");
    } finally {
      child.kill();
    }
  }
});

test("onboarding state persists and can be restarted", async () => {
  const child = startApp({}, "onboard");
  const host = "onboard";
  const ask = (path: string, body: unknown) => fetch(`http://${host}${path}`, { method: "POST", body: JSON.stringify(body) });
  const hello = async () => {
    const res = await fetch(`http://${host}/events`);
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (!text.includes("\n\n")) text += (await reader.read()).value;
    await reader.cancel();
    return JSON.parse(text.slice(6, text.indexOf("\n\n")));
  };
  try {
    await new Promise((ok) => child.stdout.once("data", ok));
    assert.equal((await hello()).onboarded, false);
    assert.equal((await ask("/onboarding", { done: true })).status, 200);
    assert.equal((await hello()).onboarded, true);
    assert.equal(JSON.parse(readFileSync(join(child.home, ".vibecad/config.json"), "utf8")).onboarded, true);
    assert.equal((await ask("/onboarding", { done: false })).status, 200);
    assert.equal((await hello()).onboarded, false);
    assert.equal(JSON.parse(readFileSync(join(child.home, ".vibecad/config.json"), "utf8")).onboarded, undefined);
  } finally {
    child.kill();
  }
});

test("an empty project folder creates no file on open, and lazily creates main.cad.ts on photo upload", async () => {
  const emptyDir = realpathSync(mkdtempSync(join(tmpdir(), "vibecad-empty-")));
  const child = startApp({ onboarded: true }, "emptyproj");
  const host = "emptyproj";
  const ask = (path: string, body: unknown) => fetch(`http://${host}${path}`, { method: "POST", body: JSON.stringify(body) });
  try {
    await new Promise((ok) => child.stdout.once("data", ok));
    assert.equal((await ask("/project", { path: emptyDir })).status, 200);
    assert.equal(existsSync(join(emptyDir, "main.cad.ts")), false, "opening an empty folder creates no main.cad.ts");
    const jpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==";
    const up = await ask("/photo", { name: "sketch.jpg", image: jpeg, size: [10, 10] });
    assert.equal(up.status, 200);
    assert.equal((await up.json() as any).entry, "main.cad.ts");
    assert.equal(existsSync(join(emptyDir, "main.cad.ts")), true, "uploading a photo lazily creates main.cad.ts");
  } finally {
    child.kill();
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("the app picks an installed agent, and the picker switches and saves it", { skip: process.platform === "win32" }, async () => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), "vibecad-bin-")));
  const fake = (name: string) => writeFileSync(join(bin, name), "#!/bin/sh\n", { mode: 0o755 });
  fake("codex");
  const host = "agents";
  const ask = (path: string, body: unknown) => fetch(`http://${host}${path}`, { method: "POST", body: JSON.stringify(body) });
  const hello = async () => {
    const res = await fetch(`http://${host}/events`);
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    while (!text.includes("\n\n")) text += (await reader.read()).value;
    await reader.cancel();
    return JSON.parse(text.slice(6, text.indexOf("\n\n")));
  };
  let child = startApp({}, host, bin);
  await new Promise((ok) => child.stdout.once("data", ok));
  try {
    const h = await hello();
    assert.equal(h.agent, "codex", "only codex is on PATH");
    assert.deepEqual(JSON.parse(readFileSync(join(child.home, ".vibecad/config.json"), "utf8")), { agent: "codex" }, "the found agent is saved");
    assert.deepEqual(h.agents.map((a: any) => [a.id, a.installed]), [["claude", false], ["codex", true]]);
    const missing = await ask("/agent", { id: "claude" });
    assert.equal(missing.status, 400);
    assert.match((await missing.json()).error, /Could not find claude/);
    assert.equal((await ask("/agent", { id: "gpt" })).status, 400);

    fake("claude");
    const found = await ask("/agents", {});
    assert.equal(found.status, 200);
    assert.deepEqual((await found.json()).installed, ["claude", "codex"]);
    assert.equal((await hello()).agents[0].installed, true, "checking again finds a new install");
    assert.equal((await ask("/agent", { id: "claude" })).status, 200);
    assert.equal((await hello()).agent, "claude");
    assert.deepEqual(JSON.parse(readFileSync(join(child.home, ".vibecad/config.json"), "utf8")), { agent: "claude" });
    assert.equal((await ask("/model", { model: "opus", effort: "max" })).status, 200);
    const picked = await hello();
    assert.deepEqual([picked.model, picked.effort], ["opus", "max"]);
    assert.deepEqual(JSON.parse(readFileSync(join(child.home, ".vibecad/config.json"), "utf8")), { agent: "claude", model: "opus", effort: "max" });
    await ask("/model", { model: "opus" });
    assert.deepEqual(JSON.parse(readFileSync(join(child.home, ".vibecad/config.json"), "utf8")), { agent: "claude", model: "opus" }, "default drops the key");
  } finally {
    child.kill();
    await new Promise((ok) => child.on("close", ok));
  }
  // A configured agent that is missing gives way to an installed one, which is saved without the old model.
  rmSync(join(bin, "claude"));
  child = startApp({ agent: "claude", model: "opus" }, host, bin);
  await new Promise((ok) => child.stdout.once("data", ok));
  try {
    assert.equal((await hello()).agent, "codex");
    assert.deepEqual(JSON.parse(readFileSync(join(child.home, ".vibecad/config.json"), "utf8")), { agent: "codex" });
  } finally {
    child.kill();
    await new Promise((ok) => child.on("close", ok));
  }
  // With none installed there is no agent, a turn says how to install one, and the file is left as it is.
  child = startApp({}, host, join(bin, "empty"));
  await new Promise((ok) => child.stdout.once("data", ok));
  try {
    assert.equal((await hello()).agent, null);
    assert.deepEqual(JSON.parse(readFileSync(join(child.home, ".vibecad/config.json"), "utf8")), {});
  } finally {
    child.kill();
    await new Promise((ok) => child.on("close", ok));
  }
  // Check again reads the login shell's PATH, finding an agent installed into a folder new to it.
  const later = realpathSync(mkdtempSync(join(tmpdir(), "vibecad-bin-")));
  writeFileSync(join(later, "claude"), "#!/bin/sh\n", { mode: 0o755 });
  child = startApp({}, host, join(bin, "empty"), `${join(bin, "empty")}:${later}`);
  await new Promise((ok) => child.stdout.once("data", ok));
  try {
    assert.equal((await hello()).agent, null);
    const res = await ask("/agents", {});
    assert.deepEqual((await res.json()).installed, ["claude"]);
    assert.equal((await hello()).agent, "claude");
    assert.deepEqual(JSON.parse(readFileSync(join(child.home, ".vibecad/config.json"), "utf8")), { agent: "claude" });
  } finally {
    child.kill();
    await new Promise((ok) => child.on("close", ok));
    rmSync(later, { recursive: true, force: true });
  }
  // A PATH that cannot be read asks for a restart.
  child = startApp({}, host, join(bin, "empty"), null);
  await new Promise((ok) => child.stdout.once("data", ok));
  try {
    const res = await ask("/agents", {});
    assert.equal(res.status, 500);
    assert.match((await res.json()).error, /Could not reload PATH.*Restart Vibecad/);
  } finally {
    child.kill();
    await new Promise((ok) => child.on("close", ok));
  }
  fake("claude");
  // A saved agent drops a model that belonged to another one.
  child = startApp({ agent: "codex", model: "o3" }, host, bin);
  await new Promise((ok) => child.stdout.once("data", ok));
  try {
    assert.equal((await hello()).agent, "codex");
    assert.equal((await ask("/agent", { id: "claude" })).status, 200);
    assert.deepEqual(JSON.parse(readFileSync(join(child.home, ".vibecad/config.json"), "utf8")), { agent: "claude" });
  } finally {
    child.kill();
    await new Promise((ok) => child.on("close", ok));
    rmSync(bin, { recursive: true, force: true });
  }
});

test("settings are not CLI flags", () => {
  const r = spawnSync(process.execPath, [CLI, "dev", "--port", "1"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).ok, false);
});

test("a file is one instance; an assembly places only files' instances, builds each part once, and keeps its build", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "vibecad-cascade-")));
  try {
    const block = `import { box, part, port } from "vibecad";\n` +
      `const Block = part("Block", (p: { h: number }) => ({ solid: box(10, 10, p.h).named("b"), ports: { top: port([0, 0, p.h]), bottom: port([0, 0, 0], [0, 0, -1]) } }));\n`;
    writeFileSync(join(dir, "block.cad.ts"), block + `export default Block({ h: 2 });\n`);
    writeFileSync(join(dir, "main.cad.ts"),
      `import { assembly, mate, place } from "vibecad";\nimport block from "./block.cad.ts";\n` +
      `export default assembly("Stack", () => {\n  const a = block, b = place(block);\n` +
      `  return { parts: { a, b }, mates: [mate(a.port("top"), b.port("bottom"))] };\n})();\n`);
    const cli = (...args: string[]) => JSON.parse(spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf8" }).stdout);
    const built = cli("build", "main.cad.ts");
    assert.equal(built.ok, true);
    assert.deepEqual(built.parts.map((p: any) => p.size[2]), [2, 2]);
    assert.ok(existsSync(join(dir, ".vibecad/builds/block.cad.ts/shape.brep")), "the part's own build is kept");
    assert.equal(cli("build", "block.cad.ts").ok, true);

    writeFileSync(join(dir, "loose.cad.ts"),
      `import { assembly, box, part } from "vibecad";\n` +
      `export default assembly("Loose", () => ({ parts: { a: part("A", () => box(1, 1, 1))() } }))();\n`);
    assert.equal(cli("build", "loose.cad.ts").error.code, "NOT_EXPORTED");
    writeFileSync(join(dir, "twice.cad.ts"),
      `import { assembly } from "vibecad";\nimport block from "./block.cad.ts";\n` +
      `export default assembly("Twice", () => ({ parts: { a: block, b: block } }))();\n`);
    assert.equal(cli("build", "twice.cad.ts").error.code, "PLACED_TWICE");
    writeFileSync(join(dir, "two.cad.ts"), block + `export const low = Block({ h: 1 });\nexport default Block({ h: 2 });\n`);
    assert.equal(cli("build", "two.cad.ts").error.code, "MANY_INSTANCES");
    writeFileSync(join(dir, "none.cad.ts"), block + `export const low = Block({ h: 1 });\n`);
    assert.equal(cli("build", "none.cad.ts").error.code, "BAD_ENTRY");

    // A changed part rebuilds; the assembly picks it up.
    writeFileSync(join(dir, "block.cad.ts"), block + `export default Block({ h: 3 });\n`);
    assert.deepEqual(cli("build", "main.cad.ts").parts.map((p: any) => p.size[2]), [3, 3]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
