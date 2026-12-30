#!/usr/bin/env node
// Every command prints one JSON document to stdout, and exits non-zero on failure.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { request } from "node:http";
import { registerHooks } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { build, CadError, FEATURES_VERSION, getKernel, MESH, type BuildOutput, type KeptFeature, type MeshData, type Model, type PartBuild, type PartStore } from "./eval.ts";
import { ABSENT, buildDir, digest, ensureDir, isFresh, resolveShelf, sharedBuildDir, shadows, toolDigest, type BuildInputs } from "./fs.ts";
import type { LabelTag, ShapeHandle } from "occt-wasm";
import { isInstance, originOf, STEP_FILE, stepEntry, type Instance, type Solid } from "./lang.ts";

// The project's modules as they load: each file's content digest, and what each imports.
// vibecad's own source counts once, as the tool digest.
const OWN = new URL("./", import.meta.url).href;
const counted = (url: string) => url.startsWith("file:") && !url.startsWith(OWN) && !url.includes("/node_modules/");
const digests = new Map<string, string>();
const imports = new Map<string, Set<string>>();

// Projects anywhere on disk import the language as "vibecad", and libraries and factories as "lib:" and "factory:".
registerHooks({
  resolve: (specifier, context, next) => {
    const shelf = resolveShelf(specifier);
    const r = specifier === "vibecad"
      ? { url: new URL("./index.ts", import.meta.url).href, shortCircuit: true }
      : shelf ? { url: pathToFileURL(shelf).href, shortCircuit: true } : next(specifier, context);
    const from = context.parentURL;
    if (from && counted(from) && counted(r.url)) imports.set(from, (imports.get(from) ?? new Set()).add(r.url));
    return r;
  },
  load: (url, context, next) => {
    const r = next(url, context);
    if (counted(url) && r.source != null) digests.set(url, digest(r.source as string | Uint8Array));
    return r;
  },
});

// The kernel prints transfer statistics to stdout. Keep stdout pure JSON.
process.stdout.write = ((chunk: unknown) => {
  const text = String(chunk);
  if (!/^\s*$|\*{5}/.test(text)) process.stderr.write(text);
  return true;
}) as typeof process.stdout.write;

const OUT_DIR = ".vibecad/out";
const DEV_FILE = ".vibecad/dev.json";
const USAGE = `vibecad <command> [entry=main.cad.ts]
An entry is a *.cad.ts file, whose default export is its one part or assembly,
or a STEP file.

Commands that build also take --pose joint=value,other/joint=value.

  build [entry] [--steps]        Build; writes .vibecad/builds/<file>/model.json and meshes.json
  test [entry]                   Build and fail if a design check fails, including joint sweeps
  query [entry] [--part p] [--face id] [--measure a,b]
                                 Inspect parts and faces, or measure the least distance
                                 between two parts, bodies or faces, and where it is:
                                 a target is part, part/body, then :face for a face
  render [entry] [--part p] [--out file.png] [--labels]
                                 Write a multi-view PNG. --labels numbers each face
                                 in all six views and iso, and prints what each number is
  export [entry] [--part p] --out file.step|file.stl
  profile [entry] [--steps] [--top n]
                                 Build from scratch, untimed, and print where the time went
  diff <git-ref> [entry]         Compare the model with another revision
  dev --socket path              Serve the desktop app on a local socket; the app runs this.
                                 Settings: ~/.vibecad/config.json
  show --part p [--face id] [--message text]
                                 Point at geometry in the open preview`;

function print(value: unknown) {
  writeSync(1, JSON.stringify(value, null, 2) + "\n");
}
function fail(error: unknown): never {
  print({ ok: false, error: error instanceof CadError ? error.toJSON() : describe(error) });
  process.exit(1);
}
function describe(e: unknown) {
  if (!(e instanceof Error)) return { code: "ERROR", message: String(e) };
  const at = e.stack?.split("\n").find((l) => /\.ts:\d+/.test(l) && !l.includes("/vibecad/src/"));
  return { code: "ERROR", message: e.message, at: at?.trim() };
}

// --- Instances --------------------------------------------------------------

/** The `.cad.ts` or STEP file each loaded instance is, relative to the project. One file is one instance. */
const fileOf = new Map<Instance, string>();
const rel = (path: string) => relative(process.cwd(), path).split(sep).join("/");
/** Where a file's build is kept: a shared library's instance in the person's home, a project file in the project, else nowhere. */
const keptDir = (file: string) => sharedBuildDir(file) ?? (file.startsWith("../") || isAbsolute(file) ? undefined : buildDir(file));
/** Inside the project a path is relative, so the project can move; outside it is absolute, so any project can read a shared build. */
const inputPath = (path: string) => {
  const r = rel(path);
  return r.startsWith("../") || isAbsolute(r) ? resolve(path) : r;
};

/** A `.cad.ts` module's instance: its default export, and no other. */
function instanceOf(file: string, mod: Record<string, unknown>) {
  const d = mod.default;
  if (!isInstance(d)) {
    throw new CadError("BAD_ENTRY", `${file} must default-export one part or assembly`, undefined, "For example export default Plate({ ... }). Keep factories in plain .ts files.");
  }
  const other = Object.keys(mod).find((n) => n !== "default" && isInstance(mod[n]) && mod[n] !== d);
  if (other) {
    throw new CadError("MANY_INSTANCES", `${file} exports a second instance, "${other}"`, undefined, `A .cad.ts file is one instance. Move "${other}" to a .cad.ts file of its own.`);
  }
  if (!fileOf.has(d)) fileOf.set(d, file);
  return d;
}

/** Every placed instance must be a `.cad.ts` file's own, so each is built once and kept. */
function checkExported(inst: Instance) {
  for (const c of Object.values(inst.children)) {
    if (!fileOf.has(originOf(c))) {
      throw new CadError(
        "NOT_EXPORTED",
        `${c.typeName} in ${inst.typeName} is not the instance of a .cad.ts file`,
        c.src,
        "Give it a .cad.ts file whose default export it is, and import that. place(x) places it again.",
      );
    }
    checkExported(c);
  }
}

/** Loads an entry: a `.cad.ts` file's instance, or a STEP file as one part. */
async function load(entry: string): Promise<{ root: Instance; file: string }> {
  const file = rel(resolve(entry));
  if (STEP_FILE.test(file)) {
    const root = stepEntry(file);
    fileOf.set(root, file);
    return { root, file };
  }
  const url = pathToFileURL(resolve(file)).href;
  await import(url);
  for (const u of digests.keys()) if (u.endsWith(".cad.ts")) instanceOf(rel(fileURLToPath(u)), await import(u));
  const root = instanceOf(file, await import(url));
  checkExported(root);
  return { root, file };
}

/** What an instance's build read: its file and everything that file imports, and any STEP file it loads. */
function inputsOf(file: string, inst: Instance, steps: boolean): BuildInputs {
  const files: Record<string, string> = {};
  const seen = new Set<string>();
  // A shared build serves every project, and a project's own library folder never reaches it, so skip those.
  const shared = !!sharedBuildDir(file);
  const visit = (u: string) => {
    if (seen.has(u)) return;
    seen.add(u);
    const d = digests.get(u);
    if (d) files[inputPath(fileURLToPath(u))] = d;
    for (const dir of shadows.get(fileURLToPath(u)) ?? []) {
      if (!(shared && !isAbsolute(inputPath(dir)))) files[inputPath(dir)] = ABSENT; // a library here would replace it
    }
    for (const next of imports.get(u) ?? []) visit(next);
  };
  if (!STEP_FILE.test(file)) visit(pathToFileURL(resolve(file)).href);
  const solids = new Set<Solid>();
  const walk = (s: Solid) => {
    if (solids.has(s)) return;
    solids.add(s);
    if (s.op === "importStep") {
      const path = String(s.args.path);
      if (existsSync(path)) files[inputPath(path)] = digest(readFileSync(path));
    }
    s.inputs.forEach(walk);
  };
  const parts = (i: Instance) => {
    Object.values(i.bodies ?? {}).forEach(walk);
    Object.values(i.surfaces ?? {}).forEach((f) => f.inputs.forEach(walk));
    Object.values(i.children).forEach(parts);
  };
  parts(inst);
  return { tool: toolDigest(), steps, files };
}

/**
 * A part's kept features: `features.brep` is their BReps one after another, and `features.json` is
 * `{ version, features: { key: { faces, at, size } } }`, where each BRep lies in that file. Another version's are ignored.
 */
type FeatureIndex = { version: string; features: Record<string, { faces: KeptFeature["faces"]; at: number; size: number }> };
function readFeatures(dir: string) {
  const out = new Map<string, KeptFeature>();
  try {
    const index: FeatureIndex = JSON.parse(readFileSync(`${dir}/features.json`, "utf8"));
    if (index.version !== FEATURES_VERSION) return out;
    const breps = readFileSync(`${dir}/features.brep`);
    for (const [key, f] of Object.entries(index.features)) {
      if (f.at + f.size > breps.byteLength) return new Map(); // the two files do not match
      out.set(key, { faces: f.faces, brep: breps.subarray(f.at, f.at + f.size) });
    }
    return out;
  } catch {
    return new Map(); // none yet, or damaged
  }
}
/** The index goes last, so it never points into a half-written BRep file. */
function writeFeatures(dir: string, features: Map<string, KeptFeature>) {
  rmSync(`${dir}/features.json`, { force: true });
  const index: FeatureIndex = { version: FEATURES_VERSION, features: {} };
  let at = 0;
  for (const [key, f] of features) {
    index.features[key] = { faces: f.faces, at, size: f.brep.byteLength };
    at += f.brep.byteLength;
  }
  writeFileSync(`${dir}/features.brep`, Buffer.concat([...features.values()].map((f) => f.brep)));
  writeFileSync(`${dir}/features.json`, JSON.stringify(index));
}

/** Keeps each exported part's build in its own folder, so an assembly reuses it and its tab opens at once. */
function diskStore(k: Awaited<ReturnType<typeof getKernel>>): PartStore {
  const placeOf = (inst: Instance) => {
    const file = fileOf.get(inst);
    return file && keptDir(file); // project and library parts are kept
  };
  // Features each part's build used, kept or new; only these are written back.
  const used = new Map<Instance, Map<string, KeptFeature>>();
  return {
    get(inst, steps) {
      const dir = placeOf(inst);
      if (!dir) return undefined;
      if (!existsSync(`${dir}/shape.brep`) || !isFresh(dir, steps)) return undefined;
      try {
        const model: Model = JSON.parse(readFileSync(`${dir}/model.json`, "utf8"));
        const meshes = JSON.parse(readFileSync(`${dir}/meshes.json`, "utf8"));
        const own = meshes.steps?.[""] as Record<string, EncodedMesh> | undefined;
        const b: PartBuild = {
          part: model.parts[0]!,
          mesh: decodeMesh(meshes.parts[0]),
          ...(own && { steps: new Map(Object.entries(own).map(([id, m]) => [Number(id), decodeMesh(m)])) }),
          shape: k.fromBREPBinary(new Uint8Array(readFileSync(`${dir}/shape.brep`))),
        };
        return steps && !b.steps ? undefined : b;
      } catch {
        return undefined;
      }
    },
    put(inst, b, solo) {
      const dir = placeOf(inst);
      if (!dir) return;
      writeOutputs(solo, dir, inputsOf(fileOf.get(inst)!, inst, !!b.steps), k.toBREPBinary(b.shape));
      const features = used.get(inst);
      if (features) writeFeatures(dir, features);
    },
    features(inst) {
      const dir = placeOf(inst);
      if (!dir) return undefined;
      const kept = readFeatures(dir);
      const now = new Map<string, KeptFeature>();
      used.set(inst, now);
      return { get: (key) => kept.get(key), put: (key, f) => void now.set(key, f) };
    },
  };
}

// --- Output -----------------------------------------------------------------

type EncodedMesh = ReturnType<typeof encodeMesh>;
function encode(a: Float32Array | Uint32Array) {
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).toString("base64");
}
function encodeMesh(m: MeshData) {
  return {
    path: m.path, faceGroups: m.faceGroups,
    positions: encode(m.positions), normals: encode(m.normals), indices: encode(m.indices),
    faceGeom: m.faceGeom, edges: m.edges, sketches: m.sketches, sketchPoints: m.sketchPoints,
    sheets: m.sheets?.map((s) => ({ ...s, positions: encode(s.positions), normals: encode(s.normals), indices: encode(s.indices) })),
  };
}
function decodeMesh(m: EncodedMesh): MeshData {
  const bytes = (s: string) => {
    const b = Buffer.from(s, "base64");
    return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  };
  const arrays = (s: { positions: string; normals: string; indices: string }) => ({
    positions: new Float32Array(bytes(s.positions)), normals: new Float32Array(bytes(s.normals)), indices: new Uint32Array(bytes(s.indices)),
  });
  return {
    path: m.path, faceGroups: m.faceGroups, ...arrays(m),
    faceGeom: m.faceGeom, edges: m.edges,
    ...(m.sheets && { sheets: m.sheets.map((s) => ({ ...s, ...arrays(s) })) }),
    ...(m.sketches && { sketches: m.sketches, sketchPoints: m.sketchPoints }),
  };
}

function summary(m: Model) {
  return {
    type: m.type, hash: m.hash,
    parts: m.parts.map((p) => ({
      path: p.path, type: p.type, src: p.src, volume: p.volume, size: p.bbox.size,
      faces: p.faces.length, steps: p.steps.length,
    })),
    joints: m.joints.map((j) => ({ path: j.path, kind: j.kind, value: j.value, min: j.min, max: j.max, src: j.src })),
    motions: (m.motions ?? []).map((x) => ({ path: x.path, duration: x.duration, joints: x.tracks.map((t) => t.joint), src: x.src })),
    sequence: (m.sequence ?? []).map((s) => s.part),
    checks: m.checks,
  };
}

/** Writes a build, and last what it read, so a half-written build is never taken as fresh. */
function writeOutputs(out: BuildOutput, dir: string, inputs: BuildInputs, brep?: Uint8Array) {
  ensureDir(dir);
  rmSync(`${dir}/inputs.json`, { force: true });
  writeFileSync(`${dir}/model.json`, JSON.stringify(out.model, null, 2));
  writeFileSync(`${dir}/meshes.json`, JSON.stringify({
    parts: out.meshes.map(encodeMesh),
    steps: Object.fromEntries([...out.stepMeshes].map(([path, steps]) =>
      [path, Object.fromEntries([...steps].map(([id, m]) => [id, encodeMesh(m)]))])),
  }));
  if (brep) writeFileSync(`${dir}/shape.brep`, brep);
  writeFileSync(`${dir}/inputs.json`, JSON.stringify(inputs, null, 2));
}

function parsePose(text: string | undefined) {
  const pose: Record<string, number> = {};
  for (const item of text ? text.split(",") : []) {
    const at = item.indexOf("=");
    const value = at > 0 ? Number(item.slice(at + 1)) : NaN;
    if (!Number.isFinite(value) || item.slice(at + 1).trim() === "") {
      throw new CadError("BAD_POSE", `Cannot read "${item}" in --pose`, undefined, "Use --pose joint=value,other/joint=value");
    }
    pose[item.slice(0, at)] = value;
  }
  return pose;
}

/** Builds an entry, reusing kept part builds and features when `keep` is set. */
async function buildEntry(entry: string, opts: Omit<NonNullable<Parameters<typeof build>[1]>, "store"> = {}, keep = true) {
  const { root, file } = await load(entry);
  const out = await build(root, { ...opts, ...(keep && { store: diskStore(await getKernel()) }) });
  return { out, root, file };
}

function pick(out: BuildOutput, part?: string) {
  if (part) {
    const s = out.shapes.get(part);
    if (s === undefined) {
      throw new CadError("NO_SUCH_PART", `No part "${part}"`, undefined, `Parts: ${[...out.shapes.keys()].join(", ")}`);
    }
    return s;
  }
  return getKernel().then((k) => k.makeCompound([...out.shapes.values()]));
}

/** Binary STL of a mesh, so the file has the same triangles as the display. */
function stl({ positions: p, indices: ix }: { positions: ArrayLike<number>; indices: ArrayLike<number> }) {
  const n = ix.length / 3, buf = Buffer.alloc(84 + 50 * n);
  buf.writeUInt32LE(n, 80);
  for (let t = 0; t < n; t++) {
    const [a, b, c] = [0, 1, 2].map((j) => [0, 1, 2].map((i) => p[3 * ix[3 * t + j]! + i]!));
    const u = a!.map((v, i) => b![i]! - v), w = a!.map((v, i) => c![i]! - v);
    const nx = u[1]! * w[2]! - u[2]! * w[1]!, ny = u[2]! * w[0]! - u[0]! * w[2]!, nz = u[0]! * w[1]! - u[1]! * w[0]!;
    const len = Math.hypot(nx, ny, nz) || 1;
    [nx / len, ny / len, nz / len, ...a!, ...b!, ...c!].forEach((v, i) => buf.writeFloatLE(v, 84 + 50 * t + 4 * i));
  }
  return buf;
}

/** STEP with names: one part named by its path, or an assembly named `top` with a component per part path. Bodies keep their colors. */
function namedStep(k: Awaited<ReturnType<typeof getKernel>>, out: BuildOutput, top: string, part?: string) {
  const entries: [string, ShapeHandle][] = part ? [[part, out.shapes.get(part)!]] : [...out.shapes];
  const doc = k.createXCAFDocument();
  // A part's shape is its bodies' solids in order. STEP keeps no color set on an assembly's label, and a placed
  // part's compound becomes one, so its components take the colors; a part's label colors a lone solid, else its solids.
  const paint = (label: LabelTag, path: string) => {
    const bodies = out.model.parts.find((p) => p.path === path)?.bodies ?? [];
    if (!bodies.some((b) => b.color)) return;
    const info = doc.getLabelInfo(label);
    if (info.isAssembly) {
      const kids = doc.getChildren(label);
      if (kids.length === bodies.length) kids.forEach((c, i) => bodies[i]!.color && doc.setColor(doc.getReferredLabel(c) ?? c, rgb(bodies[i]!.color!)));
      return;
    }
    const shape = info.shapeHandle;
    if (!shape) return;
    if (bodies.length === 1 && k.getShapeType(shape) === "solid") return doc.setColor(label, rgb(bodies[0]!.color!));
    const solids = k.getSubShapes(shape, "solid");
    if (solids.length === bodies.length) bodies.forEach((b, i) => b.color && doc.addSubShape(label, solids[i]!, { color: rgb(b.color) }));
  };
  try {
    const [first] = entries;
    if (entries.length === 1 && first) {
      paint(doc.addShape(first[1], { name: first[0] || top }), first[0]);
    } else {
      const asm = doc.addShape(k.makeCompound(entries.map(([, s]) => s)), { assembly: true, name: top });
      doc.getChildren(asm).forEach((c, i) => {
        const name = entries[i]?.[0] ?? "";
        const ref = doc.getReferredLabel(c) ?? c;
        doc.setName(c, name);
        doc.setName(ref, name);
        paint(ref, name);
      });
    }
    return doc.exportSTEP();
  } finally {
    doc.close();
  }
}
const rgb = (hex: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as [number, number, number];

async function main() {
  const { values: o, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      steps: { type: "boolean" },
      part: { type: "string" },
      face: { type: "string" },
      measure: { type: "string" },
      out: { type: "string" },
      message: { type: "string" },
      pose: { type: "string" },
      labels: { type: "boolean" },
      top: { type: "string" },
      socket: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, ...rest] = positionals;
  if (!cmd || o.help) {
    writeSync(1, USAGE + "\n");
    return;
  }

  if (cmd === "diff") return diff(rest[0], rest[1] ?? "main.cad.ts");

  const entry = rest[0] ?? "main.cad.ts";
  if (cmd === "dev") {
    if (rest[0]) throw new CadError("DEV_TAKES_NO_FILE", "dev takes no file", undefined, "Open the project in the desktop app");
    if (!o.socket) throw new CadError("MISSING_SOCKET", "dev needs --socket", undefined, "Run the desktop app with npm run app");
    const { loadConfigWithWarnings, saveAgent } = await import("./config.ts");
    const { serve } = await import("./server.ts");
    const { installedAgents, pickAgent } = await import("./agent.ts");
    const { config, warnings } = loadConfigWithWarnings();
    for (const w of warnings) console.error(`warning: ${w}`);
    const installed = installedAgents();
    const agent = pickAgent(config.agent, installed);
    // An agent found in place of none, or of a missing one, goes in the settings, which then show what runs.
    if (agent && agent !== config.agent) saveAgent(agent);
    // A model and an effort belong to the configured agent, and saving another drops them.
    const same = agent === config.agent;
    return serve({
      agent,
      model: same ? config.model : undefined,
      effort: same ? config.effort : undefined,
      mouse: config.mouse,
      rotation: config.rotation,
      language: config.language,
      onboarded: config.onboarded,
      warnings,
      socket: o.socket,
      print,
    });
  }
  if (cmd === "show") return show(o.part, o.face, o.message);

  const pose = parsePose(o.pose);
  if (cmd === "profile") {
    const { Profiler } = await import("./profile.ts");
    const { root } = await load(entry);
    const profile = new Profiler();
    const t = performance.now();
    await build(root, { stepMeshes: !!o.steps, pose, profile });
    print({ ok: true, ...profile.report(performance.now() - t, Number(o.top) || 20) });
    return;
  }
  watchdog(Number(process.env.VIBECAD_BUILD_TIMEOUT) || 60);
  // The app starts a build with a channel and shows its progress. The channel must not keep the build alive.
  process.channel?.unref();
  const progress = process.send && ((done: number, total: number) => process.send!({ done, total }));
  const { out, root, file } = await buildEntry(entry, { stepMeshes: !!o.steps, pose, sweeps: cmd === "test", ...(progress && { progress }) });
  const k = await getKernel();

  switch (cmd) {
    case "build": {
      // A posed build is not the instance as its source states it, and a file outside the project has no place in it, so neither is kept.
      const dir = Object.keys(pose).length ? OUT_DIR : keptDir(file) ?? OUT_DIR;
      writeOutputs(out, dir, inputsOf(file, root, !!o.steps));
      print({ ok: true, ...summary(out.model), artifacts: `${dir}/model.json` });
      return;
    }
    case "test": {
      const failed = out.model.checks.filter((c) => !c.pass);
      print({ ok: failed.length === 0, total: out.model.checks.length, failed, checks: out.model.checks });
      if (failed.length) process.exit(1);
      return;
    }
    case "query": {
      if (o.measure) {
        const [a, b] = o.measure.split(",");
        if (!a || !b) throw new CadError("BAD_MEASURE", `Cannot read "${o.measure}" in --measure`, undefined, "Use --measure part,part/body:face");
        const { target, measure } = await import("./measure.ts");
        print({ ok: true, a, b, ...measure(k, target(k, out, a), target(k, out, b)) });
        return;
      }
      const parts = o.part ? out.model.parts.filter((p) => p.path === o.part) : out.model.parts;
      if (o.part && parts.length === 0) await pick(out, o.part);
      if (o.face) {
        const hits = parts.flatMap((p) =>
          p.faces.filter((f) => f.id === o.face || f.name === o.face).map((f) => ({ part: p.path, ...f })),
        );
        print({ ok: hits.length > 0, faces: hits });
        if (!hits.length) process.exit(1);
        return;
      }
      print({ ok: true, parts });
      return;
    }
    case "render": {
      const shape = await pick(out, o.part);
      const file = o.out ?? `${OUT_DIR}/render.png`;
      ensureDir(resolve(file, ".."));
      const { render, renderLabeled } = await import("./render.ts");
      if (o.labels) {
        const { png, labels, unseen } = await renderLabeled(k, shape, out, o.part);
        writeFileSync(file, png);
        print({ ok: true, file, labels, unseen });
        return;
      }
      writeFileSync(file, render(k, shape, out, o.part));
      print({ ok: true, file });
      return;
    }
    case "export": {
      if (!o.out) throw new CadError("MISSING_OUT", "export needs --out file.step or file.stl");
      const shape = await pick(out, o.part);
      if (o.out.endsWith(".stl")) writeFileSync(o.out, stl(k.meshShape(shape, MESH)));
      else if (STEP_FILE.test(o.out)) writeFileSync(o.out, namedStep(k, out, root.typeName, o.part));
      else throw new CadError("BAD_FORMAT", "Use a .step, .stp or .stl file name");
      print({ ok: true, file: o.out });
      return;
    }
    default:
      throw new CadError("UNKNOWN_COMMAND", `Unknown command "${cmd}"`, undefined, USAGE);
  }
}

/**
 * Stops a runaway build. The kernel blocks this process's event loop, so a separate process
 * keeps the time: it prints the failure as this command's output and kills it, and it ends
 * on its own when this process ends and closes its stdin.
 */
function watchdog(seconds: number) {
  const error = {
    ok: false,
    error: {
      code: "BUILD_TIMEOUT",
      message: `The command took over ${seconds}s and was stopped`,
      hint: "Too many boolean operations or too fine a pattern. Combine tool bodies before cutting, or build the pattern another way. VIBECAD_BUILD_TIMEOUT sets the limit in seconds",
    },
  };
  const script = `process.stdin.on("end", () => process.exit()).resume();
setTimeout(() => { process.stdout.write(${JSON.stringify(JSON.stringify(error, null, 2) + "\n")}); try { process.kill(${process.pid}, "SIGKILL"); } catch {} process.exit(); }, ${seconds * 1000});`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "inherit", "ignore"] });
  child.unref();
  (child.stdin as unknown as { unref(): void }).unref();
}

/** Asks the running preview to highlight geometry for the human. */
async function show(part?: string, face?: string, message?: string) {
  if (!part) throw new CadError("MISSING_PART", "show needs --part");
  if (!existsSync(DEV_FILE)) throw new CadError("NO_PREVIEW", "No preview has this project open. Open it in the desktop app");
  const { socket } = JSON.parse(readFileSync(DEV_FILE, "utf8"));
  // The desktop app listens on a socket, which fetch cannot reach.
  const status = await new Promise<number>((done, reject) => {
    const req = request({ socketPath: socket, path: "/show", method: "POST" }, (res) => {
      res.resume();
      done(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end(JSON.stringify({ part, face, message }));
  });
  print({ ok: status >= 200 && status < 300 });
}

/** Builds the same entry from another revision and compares by semantic face name. */
async function diff(ref: string | undefined, entry: string) {
  if (!ref) throw new CadError("MISSING_REF", "diff needs a git ref");
  const tmp = `.vibecad/tmp/diff-${process.pid}`;
  ensureDir(".vibecad/tmp");
  execFileSync("git", ["worktree", "add", "--detach", "-q", tmp, ref], { stdio: "pipe" });
  try {
    const before = await buildEntry(`${tmp}/${entry}`, {}, false);
    const after = await buildEntry(entry);
    print({ ok: true, ref, ...compare(before.out.model, after.out.model) });
  } finally {
    execFileSync("git", ["worktree", "remove", "--force", tmp], { stdio: "pipe" });
    rmSync(tmp, { recursive: true, force: true });
  }
}

function compare(a: Model, b: Model) {
  const before = new Map(a.parts.map((p) => [p.path, p]));
  const after = new Map(b.parts.map((p) => [p.path, p]));
  const changed = [];
  for (const [path, q] of after) {
    const p = before.get(path);
    if (!p) continue;
    const pf = new Set(p.faces.map((f) => f.id)), qf = new Set(q.faces.map((f) => f.id));
    const addedFaces = [...qf].filter((f) => !pf.has(f));
    const removedFaces = [...pf].filter((f) => !qf.has(f));
    const volumeDelta = Math.round((q.volume - p.volume) * 1e6) / 1e6;
    const sizeChanged = String(p.bbox.size) !== String(q.bbox.size);
    if (addedFaces.length || removedFaces.length || volumeDelta || sizeChanged) {
      changed.push({
        path, volumeDelta, addedFaces, removedFaces,
        ...(sizeChanged && { size: { before: p.bbox.size, after: q.bbox.size } }),
      });
    }
  }
  return {
    identical: a.hash === b.hash,
    addedParts: [...after.keys()].filter((p) => !before.has(p)),
    removedParts: [...before.keys()].filter((p) => !after.has(p)),
    changed,
  };
}

main().catch(fail);
