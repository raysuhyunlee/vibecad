// Evaluates the feature graph on OCCT and tracks every face back to its source.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { BooleanOp, JoinType, OcctKernel, SweepMode, TransitionMode, type EvolutionData, type LabelTag, type ShapeHandle } from "occt-wasm";
import { boolean as meshBoolean, brepOf, creaseRegions, gap as meshGap, overlap as meshOverlap, editCage, extendSheet, loadManifold, offsetSheet, sheetTris, subdivide, sweepSheet, thickenSheet, transformTris, type Tris } from "./mesh.ts";
import { netCoords } from "./net.ts";
import type { Profiler } from "./profile.ts";
import { blendSections, FIT, fitCurve, fitGrid, meet, Track, type SectionSurface, type Support } from "./sections.ts";
import { interpolatePeriodic, interpolateWithTangents, reversed, smoothPieces, type Nurbs } from "./spline.ts";
import {
  BODY, EdgeSel, Instance, isWorld, MultiSection, NetSurface, originOf, RailRevolveSurface, sketchSrc, Solid, Spine, SurfaceOp, world,
  Subd, EASES, type Cage, type CheckDef, type Ease, type EdgeRef, type FaceRef, type Helix, type JointDef, type KnurlPattern, type MateDef, type MotionDef, type OpenProfile, type Plane, type PortDef, type PortRef, type Profile, type Query, type Segment, type Src, Surface, type Vec3,
} from "./lang.ts";

const HASH_BOUND = 2147483647;
const CREASE_DEG = 28; // a mesh body's listed face runs on across folds gentler than this, as the viewer draws its lines
/** The display mesh's tolerances, in mm and radians; volumes are measured on it too. */
export const MESH = { linearDeflection: 0.05, angularDeflection: 0.3 };
const DEG = Math.PI / 180;
/** Tolerances for meshing a solid into a mesh body's boolean: finer than the display, so a hole stays round. */
const FINE = { linearDeflection: 0.01, angularDeflection: 0.1 };
/** Features that take a mesh body; booleans and extrude's cut take one through Manifold. */
const MESH_FEATURES = new Set(["fillet", "chamfer", "shell", "offset", "emboss", "split", "translate", "rotate", "mirror", "scale"]);
const vec = (v: readonly number[]) => ({ x: v[0]!, y: v[1]!, z: v[2]! });
const tuple = (v: { x: number; y: number; z: number }): Vec3 => [v.x, v.y, v.z];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

export class CadError extends Error {
  readonly code: string;
  readonly src: Src | undefined;
  readonly hint: string | undefined;
  constructor(code: string, message: string, src?: Src, hint?: string) {
    super(message);
    this.code = code;
    this.src = src;
    this.hint = hint;
  }
  toJSON() {
    return { code: this.code, message: this.message, src: this.src, hint: this.hint };
  }
}

/** A sketch or spine a feature or surface is made from, named by its role there, such as "profile" or "rail". */
export interface SketchInfo {
  name: string;
  /** The line that drew it. */
  src: Src;
  /** Its curves, by index in the part's mesh `sketches`. */
  at: number;
  /** Where a flat sketch lies in the part's frame: its point (x, y) is at + x * x + y * y. */
  frame?: { at: Vec3; x: Vec3; y: Vec3 };
}
/** A surface of a part: shown as a sheet when the part gives it, else only used by its features. */
export interface SurfaceInfo {
  name: string;
  /** The function that made it. */
  op: "surface" | "multiSection" | "railRevolveSurface" | "cut" | "trim" | "union" | "fillet" | "mirror" | "offset" | "subd" | "move" | "scale" | "extrude" | "crease" | "extend";
  sketches?: SketchInfo[];
  src: Src;
  /** Absent, with degree and editable, for a surface of several faces; it has a mesh in its part's `sheets`. */
  net?: Vec3[][];
  degree?: [number, number];
  weights?: number[][];
  /** Flat knots along u and v; uniform and clamped without them. */
  knots?: [number[], number[]];
  shown: boolean;
  /** For a cut or union, the surfaces it is made from, by index in the part's `surfaces`. */
  from?: number[];
  /** For a cut, the ids of its tool solids' steps. */
  tools?: number[];
  /** For a subd, its control cage after this step: points as x, y, z runs, and edges as point index pairs. */
  cage?: { points: number[]; edges: number[] };
  /** Its color, "#rrggbb", when the source gives one. */
  color?: string;
  /** Per point, whether the app can move it: its numbers are written as numbers in the call. */
  editable?: boolean[][];
}
export interface FaceInfo {
  /** Unique within the part: "<name>" or "<name>~2" when a face was split. */
  id: string;
  /** Semantic name, e.g. "mount[2].side". */
  name: string;
  /** Other names the face answers to, where faces were merged into it. */
  also?: string[];
  /** Source line of the feature that created the face. */
  src: Src;
  surface: string;
  area: number;
  center: Vec3;
}
export interface StepInfo {
  id: number;
  op: string;
  name: string;
  src: Src;
  inputs: number[];
  volume: number;
  faces: number;
  /** The way an extrude grows, in the part's frame, so the viewer can play it. */
  dir?: Vec3;
  /** A translate's or rotate's own arguments, so the viewer can play the move. */
  move?: { by: Vec3 } | { origin: Vec3; axis: Vec3; degrees: number };
  sketches?: SketchInfo[];
  /** The surface it is made from or cut by, by index in the part's `surfaces`. */
  surface?: number;
}
/** A body of a part and its features, the ids of steps first reached from it, in build order; the last is the body. */
export interface BodyInfo {
  name: string;
  steps: number[];
  /** Its faces and edges, by index in the part's `faces` and mesh `edges`, so the viewer can hide it. */
  faces: number[];
  edges: number[];
  /** Its color, "#rrggbb", when the source gives one. */
  color?: string;
}
export interface Bbox {
  min: Vec3;
  max: Vec3;
  size: Vec3;
}
export interface PartResult {
  path: string;
  type: string;
  params: unknown;
  src: Src;
  volume: number;
  bbox: Bbox;
  faces: FaceInfo[];
  steps: StepInfo[];
  bodies: BodyInfo[];
  surfaces: SurfaceInfo[];
}
export interface CheckResult {
  name: string;
  pass: boolean;
  src: Src;
  /** The first sampled joint value where a sweep failed. */
  failedAt?: { joint: string; value: number };
}
/** A joint at this build's pose. From it, moving to another value needs no kernel:
 * a revolute turns `moves` about `axis` through `origin`, a slider translates them along `axis`. */
export interface JointResult {
  path: string;
  kind: JointDef["kind"];
  value: number;
  min: number;
  max: number;
  origin: Vec3;
  axis: Vec3;
  /** Part paths this joint carries, including parts further down the chain. */
  moves: string[];
  src: Src;
}
/** A motion as per-joint tracks of [t, value, ease], by full joint path; ease shapes the way into that key. */
export interface MotionResult {
  path: string;
  duration: number;
  tracks: Array<{ joint: string; keys: Array<[number, number, Ease]> }>;
  src: Src;
}
/** One part's turn in the assembly sequence: it slides in against `axis`, its mate's fixed port +z at the build pose. */
export interface SequenceStep {
  part: string;
  /** The part it lands on; absent for the first part. */
  on?: string;
  /** Unit direction the part comes in from; absent for a first part with no ground. */
  axis?: Vec3;
}
export interface MeshData {
  path: string;
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  /** [triangleStart, triangleCount, faceIndex] triples. */
  faceGroups: number[];
  /** Exact surface of each face, by face index, for measuring in the viewer. */
  faceGeom?: FaceGeom[];
  /** The solid's edges, for picking and measuring in the viewer. */
  edges?: EdgeGeom[];
  /** The part's surfaces that have no control net. */
  sheets?: SheetMesh[];
  /** Each sketch as polylines, one per curve. */
  sketches?: number[][][];
  /** Each sketch's control points, flat: its curves' ends and a spline's poles. */
  sketchPoints?: number[][];
}
export interface SheetMesh {
  /** The surface's index in its part's `surfaces`. */
  surface: number;
  positions: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
  /** Its faces' edges, as polylines. */
  edges: number[][];
}
/** A plane has `origin` and `normal`; a cylinder, cone, sphere or torus has `origin` and `axis`, and a radius when it has one. */
export interface FaceGeom {
  kind: string;
  origin?: Vec3;
  normal?: Vec3;
  axis?: Vec3;
  radius?: number;
}
/** An edge as a polyline. A circle or arc is `center + radius * (cos u * x + sin u * (axis cross x))`, u from `first` to `last`. */
export interface EdgeGeom {
  kind: string;
  length: number;
  points: number[];
  center?: Vec3;
  axis?: Vec3;
  x?: Vec3;
  radius?: number;
  first?: number;
  last?: number;
}
/** A sub-assembly placed in the entry, at any depth; its parts' paths start with `path/`. */
export interface PlaceResult {
  path: string;
  type: string;
  src: Src;
}
export interface Model {
  type: string;
  parts: PartResult[];
  /** Sub-assembly places, parents before children. */
  assemblies: PlaceResult[];
  /** Ordered from the fixed part outward, so a joint comes after those that carry it. */
  joints: JointResult[];
  motions: MotionResult[];
  /** Assembly order: each part after the one it mates to, else in the order parts are placed. */
  sequence: SequenceStep[];
  /** Path of the part fixed to the world by the entry's ground. */
  ground?: string;
  checks: CheckResult[];
  hash: string;
}
export interface BuildOutput {
  model: Model;
  meshes: MeshData[];
  /** Placed solids by instance path, for export, render and query. */
  shapes: Map<string, ShapeHandle>;
  /** Each feature's mesh, by part path and step id. */
  stepMeshes: Map<string, Map<number, MeshData>>;
}

/** A face's name, the feature that made it, whose source line it points at, and the STEP instance it was imported from. */
interface Tag {
  name: string;
  node: Solid;
  body?: string;
  /** The names of faces merged into this one, which select it too. */
  also?: string[];
}
const tagNames = (t: { name: string; also?: string[] }) => (t.also ? [t.name, ...t.also] : [t.name]);
interface Evaluated {
  shape: ShapeHandle;
  tags: Map<number, Tag>;
  /** A mesh body: faces that carry only a triangulation, which booleans take to Manifold. */
  mesh?: boolean;
}
/** Faces by name, as a solid or a surface has them, and a trimmed surface's open edges by the tool face that cut them. */
interface Named {
  tags: Map<number, { name: string }>;
  rims?: Map<number, string>;
}
/** A surface as faces with names: one face, or a shell or compound of several. */
interface SurfaceFaces extends Named {
  shape: ShapeHandle;
  rims: Map<number, string>;
}

/** Shapes to add to a concave corner or remove from a convex one. */
interface FilletTool {
  shapes: ShapeHandle[];
  concave: boolean;
  /** The fillet's section at the edge's start and end, empty where it cannot be made flat. */
  ends: [ShapeHandle[], ShapeHandle[]];
}

/** A feature's result kept between runs: its solid as BRep, and each face's name and the key of the feature that made it, in face order. */
export interface KeptFeature {
  brep: Uint8Array;
  faces: Array<{ name: string; from: string; body?: string; also?: string[] }>;
}
/**
 * Kept features from another version are rebuilt. Bump this when a change to evaluation can change
 * any feature's solid or face names; the pinned kernel version counts on its own.
 */
export const FEATURES_VERSION = `11/occt-wasm@${JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).dependencies["occt-wasm"]}`;
/** One part's feature results by key, so a changed part rebuilds only the features after the change. `put` gets every feature the build used, kept or new. */
export interface FeatureStore {
  get(key: string): KeptFeature | undefined;
  put(key: string, feature: KeptFeature): void;
}

let kernelPromise: Promise<OcctKernel> | undefined;
export function getKernel() {
  return (kernelPromise ??= OcctKernel.init().then((k) => {
    // The kernel's box needs curves or surfaces, which a mesh body's faces lack; its box is its triangles'.
    const box = k.getBoundingBox.bind(k);
    k.getBoundingBox = ((s: ShapeHandle, ...rest: unknown[]) => {
      if (!k.getSubShapes(s, "face").length || k.getSubShapes(s, "edge").length) return (box as (...a: unknown[]) => ReturnType<typeof box>)(s, ...rest);
      const p = k.meshShape(s, MESH).positions, b = { xmin: Infinity, ymin: Infinity, zmin: Infinity, xmax: -Infinity, ymax: -Infinity, zmax: -Infinity };
      for (let i = 0; i < p.length; i += 3) {
        b.xmin = Math.min(b.xmin, p[i]!), b.ymin = Math.min(b.ymin, p[i + 1]!), b.zmin = Math.min(b.zmin, p[i + 2]!);
        b.xmax = Math.max(b.xmax, p[i]!), b.ymax = Math.max(b.ymax, p[i + 1]!), b.zmax = Math.max(b.zmax, p[i + 2]!);
      }
      return b;
    }) as typeof k.getBoundingBox;
    // A mesh body's faces have no geometry for the kernel to move, so it would leave them in place; their triangles are
    // moved instead, and the body rebuilt with a face per face, in order.
    const transform = k.transform.bind(k);
    k.transform = ((s: ShapeHandle, m: number[]) => {
      if (!isMesh(k, s)) return transform(s, m);
      const t = trisOfShape(k, s), groups = [...new Set(t.group)];
      return k.fromBREP(brepOf(transformTris(t, m), groups).text);
    }) as typeof k.transform;
    // Nor curves or surfaces to measure from, so the distance between solids is Manifold's when either is one.
    const distance = k.distanceBetween.bind(k);
    k.distanceBetween = ((a: ShapeHandle, b: ShapeHandle) => {
      const solid = (s: ShapeHandle) => k.getSubShapes(s, "solid").length > 0;
      if (!(isMesh(k, a) || isMesh(k, b)) || !solid(a) || !solid(b)) return distance(a, b);
      return meshGap(trisOfShape(k, a), trisOfShape(k, b));
    }) as typeof k.distanceBetween;
    return k;
  }));
}

// --- Graph evaluation -------------------------------------------------------

/** What an error names: the feature or surface at fault. */
type Where = { op: string; src: Src };
type Net = { net: Vec3[][]; degree: [number, number]; weights?: number[][]; knots?: [number[], number[]] };
/** A bend in a surface with no radius, in degrees, and where it is. */
type Crease = { angle: number; at: Vec3 };
/** thicken takes creases up to this many degrees; they part or overlap its far side by the thickness times the angle in radians. */
const SMOOTH = 0.1;
/** A surface as a face or a shell, with the section segment each face came from, and its points on the axis as creases. */
type Sheet = { shape: ShapeHandle; segOf: Map<number, number>; start: ShapeHandle; end: ShapeHandle; tips: Crease[] };

class Evaluator {
  readonly k: OcctKernel;
  readonly memo = new Map<Solid, Evaluated>();
  /** The tightest bend of a surface toward each side, by its shape and side, since a groove thickens the same sheet again. */
  readonly bends = new Map<string, { radius: number; at: Vec3 } | undefined>();
  /** The features of the part being built. */
  store: FeatureStore | undefined;
  /** Times each feature when set. */
  prof: Profiler | undefined;
  /** Told of each feature once evaluated, or loaded with its inputs from the store. */
  onDone: ((n: Solid, kept: boolean) => void) | undefined;
  readonly keys = new Map<Solid, string>();
  readonly sectionNets = new Map<Surface, SectionSurface>();
  readonly sheets = new Map<Surface, Sheet>();
  readonly surfaceFaces = new Map<Surface, SurfaceFaces>();
  constructor(k: OcctKernel) {
    this.k = k;
  }

  faces(s: ShapeHandle) {
    return this.k.getSubShapes(s, "face");
  }
  hash(s: ShapeHandle) {
    return this.k.hashCode(s, HASH_BOUND);
  }

  eval(n: Solid): Evaluated {
    const hit = this.memo.get(n);
    if (hit) return hit;
    const key = this.store && this.keyOf(n);
    const kept = key && this.load(n, key);
    if (kept) {
      this.store!.put(key, kept.feature);
      this.memo.set(n, kept);
      this.onDone?.(n, true);
      return kept;
    }
    const inputs = n.inputs.map((i) => this.eval(i));
    let r: Evaluated;
    try {
      r = this.prof ? this.prof.run({ kind: "feature", op: n.op, name: n.name, src: n.src }, () => this.apply(n, inputs)) : this.apply(n, inputs);
    } catch (e) {
      if (e instanceof CadError) throw e;
      const msg = e instanceof Error ? e.message : String(e);
      throw new CadError("OP_FAILED", `${n.op} "${n.name}" failed: ${msg}`, n.src, hintFor(n));
    }
    if (key) this.save(key, r);
    this.memo.set(n, r);
    this.onDone?.(n, false);
    return r;
  }

  /**
   * What decides a feature's result: its op, name, arguments and inputs, and a loaded file's content.
   * Not its source line, so moving code keeps the key.
   */
  keyOf(n: Solid): string {
    let key = this.keys.get(n);
    if (key === undefined) {
      const text = JSON.stringify(
        [n.op, n.name, n.args, n.inputs.map((i) => this.keyOf(i))],
        (_, v) => (v instanceof Solid ? this.keyOf(v) : v),
      );
      const h = createHash("sha256").update(text);
      if (n.op === "importStep" && existsSync(String(n.args.path))) h.update(readFileSync(String(n.args.path)));
      key = h.digest("hex").slice(0, 32);
      this.keys.set(n, key);
    }
    return key;
  }

  save(key: string, r: Evaluated) {
    const faces = this.faces(r.shape).map((f) => {
      const t = r.tags.get(this.hash(f));
      return t ? { name: t.name, from: this.keyOf(t.node), ...(t.body && { body: t.body }), ...(t.also && { also: t.also }) } : undefined;
    });
    if (faces.every((f) => f !== undefined)) this.store!.put(key, { brep: this.k.toBREPBinary(r.shape), faces });
  }

  /** A kept result, with each face pointing at the feature in this graph that made it. */
  load(n: Solid, key: string): (Evaluated & { feature: KeptFeature }) | undefined {
    const kept = this.store!.get(key);
    if (!kept) return undefined;
    try {
      const shape = this.k.fromBREPBinary(kept.brep);
      const fs = this.faces(shape);
      if (fs.length !== kept.faces.length) return undefined;
      const nodes = new Map<string, Solid>();
      const walk = (s: Solid) => {
        const k = this.keyOf(s);
        if (nodes.has(k)) return;
        nodes.set(k, s);
        s.inputs.forEach(walk);
      };
      walk(n);
      const tags = new Map(fs.map((f, i): [number, Tag] => {
        const { name, from, body, also } = kept.faces[i]!;
        return [this.hash(f), { name, node: nodes.get(from) ?? n, ...(body && { body }), ...(also && { also }) }];
      }));
      return { shape, tags, feature: kept, ...(fs.length && !this.k.getSubShapes(shape, "edge").length && { mesh: true }) };
    } catch {
      return undefined; // a damaged file is rebuilt
    }
  }

  /** Carries input tags across an operation using OCCT's history. New faces get this op's tag. */
  track(
    n: Solid,
    result: ShapeHandle,
    ev: { modified: number[]; generated: number[] } | null,
    inputs: Evaluated[],
  ): Evaluated {
    const present = new Set(this.faces(result).map((f) => this.hash(f)));
    const tags = new Map<number, Tag>();
    const all = new Map<number, Tag>();
    for (const i of inputs) for (const [h, t] of i.tags) if (!all.has(h)) all.set(h, t);
    for (const [h, t] of all) if (present.has(h)) tags.set(h, t);
    for (const list of ev ? [ev.modified, ev.generated] : []) {
      for (let i = 0; i < list.length; ) {
        const from = list[i]!, count = list[i + 1]!;
        const t = all.get(from);
        for (let j = 0; j < count; j++) {
          const to = list[i + 2 + j]!;
          if (t && present.has(to) && !tags.has(to)) tags.set(to, t);
        }
        i += 2 + count;
      }
    }
    for (const h of present) if (!tags.has(h)) tags.set(h, { name: n.name, node: n });
    return { shape: result, tags };
  }

  /** Tags for a fresh primitive: "<name>.<face>". */
  primitive(n: Solid, shape: ShapeHandle): Evaluated {
    const k = this.k;
    const tags = new Map<number, Tag>();
    const com = tuple(k.getCenterOfMass(shape));
    const fs = this.faces(shape);
    for (const f of fs) {
      const c = tuple(k.getSurfaceCenterOfMass(f));
      let face: string;
      if (n.op === "box") {
        const d = [c[0] - com[0], c[1] - com[1], c[2] - com[2]];
        const axis = d.map(Math.abs).indexOf(Math.max(...d.map(Math.abs)));
        const pos = d[axis]! > 0;
        face = [pos ? "right" : "left", pos ? "back" : "front", pos ? "top" : "bottom"][axis]!;
      } else if (this.isCap(n, f)) {
        face = c[2] > com[2] ? "top" : "bottom";
      } else {
        face = "side";
      }
      tags.set(this.hash(f), { name: `${n.name}.${face}`, node: n });
    }
    return { shape, tags };
  }

  isCap(n: Solid, f: ShapeHandle) {
    if (n.op === "knurl" || n.op === "thread") {
      // Every knurl or thread face is flat; only the ends lie in z=0 and z=height.
      const z = this.k.getSurfaceCenterOfMass(f).z, h = (n.args as { height: number }).height;
      return Math.abs(z) < 1e-6 || Math.abs(z - h) < 1e-6;
    }
    return (n.op === "cylinder" || n.op === "cone") && this.k.surfaceType(f) === "plane";
  }

  /**
   * A knurl built face by face, with no booleans: crests and groove crossings are points on rows up the axis,
   * and each flank is a flat triangle between them. Cost grows with the face count, not with the tooth count squared of booleans.
   */
  knurl(n: Solid, a: { radius: number; height: number; pitch: number; depth: number; pattern: KnurlPattern; angle: number }) {
    const k = this.k, { radius: r, height: h, depth } = a;
    const bad = (msg: string) => new CadError("BAD_KNURL", msg, n.src);
    if (!(r > 0 && h > 0 && a.pitch > 0)) throw bad("radius, height and pitch must be positive");
    if (!(depth > 0 && depth < r)) throw bad(`depth ${depth} must be positive and less than the radius ${r}`);
    if (a.pattern === "diamond" && !(a.angle > 0 && a.angle < 90)) throw bad(`angle ${a.angle} must be between 0 and 90 degrees`);
    // Whole teeth around, and whole rows up: pitch and the row height are evened out to fit.
    const n2 = 2 * Math.max(3, Math.round((2 * Math.PI * r) / a.pitch));
    const p = (4 * Math.PI * r) / n2;
    const row = a.pattern === "diamond" ? p / (2 * Math.tan((a.angle * Math.PI) / 180)) : a.pattern === "pyramid" ? p / 2 : h;
    // A pyramid needs an even row count, so both ends lie on a ring groove.
    const fit = Math.max(1, Math.round(h / row / (a.pattern === "pyramid" ? 2 : 1)));
    const rows = a.pattern === "straight" ? 1 : a.pattern === "pyramid" ? 2 * fit : Math.max(2, fit);
    // Points sit on rows up the axis, n2 to a row. A diamond's crests are at odd (row + column), groove crossings
    // at even. A pyramid has groove crossings at even rows and columns and crests at odd ones. A straight knurl
    // has crests at even columns.
    const crest = (j: number, i: number) =>
      a.pattern === "diamond" ? (i + j) % 2 === 1 : a.pattern === "pyramid" ? j % 2 === 1 && i % 2 === 1 : i % 2 === 0;
    const pts = Array.from({ length: rows + 1 }, (_, j) => Array.from({ length: n2 }, (_, i) => {
      const t = (2 * Math.PI * i) / n2, rr = crest(j, i) ? r : r - depth;
      return k.makeVertex(rr * Math.cos(t), rr * Math.sin(t), (h * j) / rows);
    }));
    const at = (j: number, i: number) => pts[j]![(i + n2) % n2]!;
    const face = (vs: ShapeHandle[]) => k.makeFace(k.makeWire(vs.map((v, i) => k.makeEdge(v, vs[(i + 1) % vs.length]!))));
    const faces: ShapeHandle[] = [];
    let ends = [pts[0]!, pts[rows]!];
    if (a.pattern === "pyramid") {
      // Four flanks from each crest down to the groove crossings around it.
      for (let j = 1; j < rows; j += 2) {
        for (let i = 1; i < n2; i += 2) {
          const c = at(j, i), ring = [at(j - 1, i - 1), at(j - 1, i + 1), at(j + 1, i + 1), at(j + 1, i - 1)];
          ring.forEach((v, q) => faces.push(face([v, ring[(q + 1) % 4]!, c])));
        }
      }
      ends = ends.map((e) => e.filter((_, i) => i % 2 === 0));
    } else if (a.pattern === "straight") {
      for (let i = 0; i < n2; i++) faces.push(face([at(0, i), at(0, i + 1), at(1, i + 1), at(1, i)]));
    } else {
      // A diamond's flanks are the triangles of each cell, split along the groove line through its crossings.
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < n2; i++) {
          const [a0, a1, b1, b0] = [at(j, i), at(j, i + 1), at(j + 1, i + 1), at(j + 1, i)];
          faces.push(...(crest(j, i) ? [face([a0, a1, b0]), face([a1, b1, b0])] : [face([a0, a1, b1]), face([a0, b1, b0])]));
        }
      }
    }
    faces.push(...ends.map(face));
    const solid = k.sewAndSolidify(faces, 1e-7);
    this.sound(n, solid, "Check that depth is small against the radius and the pitch.");
    return solid;
  }

  /**
   * A thread built face by face, with no booleans, since the kernel cannot cut a swept helix where it crosses a
   * coaxial cylinder. Columns run up the axis at even angles. Each holds the profile's corners, which climb one
   * pitch per turn, plus a point on each end. Flat triangles join neighboring columns along the corner lines.
   */
  thread(n: Solid, a: { radius: number; height: number; pitch: number; depth: number; left: boolean }) {
    const k = this.k, { radius: r, height: h, pitch: p, depth } = a;
    const bad = (msg: string) => new CadError("BAD_THREAD", msg, n.src);
    if (!(r > 0 && h > 0 && p > 0)) throw bad("radius, height and pitch must be positive");
    if (!(depth > 0 && depth < r && depth < 0.8 * p)) throw bad(`depth ${depth} must be positive, under the radius and under 0.8 x pitch`);
    // 60 degree flanks; what is left of the pitch is split between the crest and root flats.
    const flank = depth * Math.tan(Math.PI / 6), flat = (p - 2 * flank) / 2;
    const corners = [0, flat, flat + flank, 2 * flat + flank];
    const radiusAt = (u: number) => {
      const t = ((u % p) + p) % p;
      if (t <= flat) return r;
      if (t <= flat + flank) return r - (depth * (t - flat)) / flank;
      if (t <= 2 * flat + flank) return r - depth;
      return r - depth + (depth * (t - 2 * flat - flank)) / flank;
    };
    // Columns close enough that a chord sags under 0.01 from the crest circle.
    const cols = Math.max(24, Math.ceil(Math.PI / Math.acos(1 - Math.min(0.01 / r, 1))));
    // A corner this close to an end is dropped, so no face is a sliver.
    const eps = 0.01 * p;
    type Pt = { key: number; v: ShapeHandle };
    const point = (t: number, z: number, u: number) => {
      const rr = radiusAt(u);
      return k.makeVertex(rr * Math.cos(t), rr * Math.sin(t), z);
    };
    const columns: Pt[][] = [];
    for (let i = 0; i < cols; i++) {
      const t = ((a.left ? -2 : 2) * Math.PI * i) / cols, rise = (p * i) / cols;
      const col: Pt[] = [{ key: -Infinity, v: point(t, 0, -rise) }];
      for (let c = -8; ; c++) {
        const u = Math.floor(c / 4) * p + corners[((c % 4) + 4) % 4]!, z = u + rise;
        if (z >= h - eps) break;
        if (z > eps) col.push({ key: c, v: point(t, z, u) });
      }
      col.push({ key: Infinity, v: point(t, h, h - rise) });
      columns.push(col);
    }
    // After a full turn the corners have climbed one pitch: corner c there is corner c + 4 of the first column.
    columns.push(columns[0]!.map((q) => ({ key: Number.isFinite(q.key) ? q.key - 4 : q.key, v: q.v })));
    const face = (vs: ShapeHandle[]) => k.makeFace(k.makeWire(vs.map((v, i) => k.makeEdge(v, vs[(i + 1) % vs.length]!))));
    const faces: ShapeHandle[] = [];
    for (let i = 0; i < cols; i++) {
      const A = columns[i]!, B = columns[i + 1]!;
      let x = 0, y = 0;
      while (x < A.length - 1 || y < B.length - 1) {
        const na = A[x + 1]?.key, nb = B[y + 1]?.key;
        if (na !== undefined && na === nb) {
          faces.push(face([A[x]!.v, B[y]!.v, B[y + 1]!.v]), face([A[x]!.v, B[y + 1]!.v, A[x + 1]!.v]));
          x++, y++;
        } else if (nb === undefined || (na !== undefined && na < nb)) {
          faces.push(face([A[x]!.v, B[y]!.v, A[x + 1]!.v]));
          x++;
        } else {
          faces.push(face([A[x]!.v, B[y]!.v, B[y + 1]!.v]));
          y++;
        }
      }
    }
    faces.push(face(columns.slice(0, cols).map((c) => c[0]!.v)), face(columns.slice(0, cols).map((c) => c.at(-1)!.v)));
    const solid = k.sewAndSolidify(faces, 1e-7);
    this.sound(n, solid, "Check that depth is small against the radius and the pitch.");
    return solid;
  }

  /** Tags a swept profile through kernel history: each wall comes from one segment, so it takes that segment's name. */
  swept(n: Solid, p: Profile, caps: [string, string], sweep: (face: ShapeHandle) => EvolutionData): Evaluated {
    const k = this.k;
    const sources = this.segmentEdges(p);
    const face = this.face(n, p, sources);
    return this.tagWalls(n, p, caps, sweep(face), k.getSubShapes(face, "edge"), sources);
  }

  /** Names caps and walls from history. A wall the kernel does not trace to a segment is "side". */
  tagWalls(n: Solid, p: Profile, caps: [string, string], ev: EvolutionData, edges: ShapeHandle[], sources: ShapeHandle[]): Evaluated {
    const tags = new Map<number, Tag>();
    const tag = (h: number, name: string) => tags.set(h, { name: `${n.name}.${name}`, node: n });
    for (const h of ev.firstShape) tag(h, caps[0]);
    for (const h of ev.lastShape) tag(h, caps[1]);
    const segOf = new Map(edges.map((e) => [this.hash(e), this.segmentOf(e, sources)]));
    for (let i = 0; i < ev.edgeGenerated.length; ) {
      const seg = segOf.get(ev.edgeGenerated[i]!);
      const count = ev.edgeGenerated[i + 1]!;
      if (seg !== undefined) {
        const name = p.segments[seg]!.name ?? (p.segments.length > 1 ? `side[${seg}]` : "side");
        for (let j = 0; j < count; j++) tag(ev.edgeGenerated[i + 2 + j]!, name);
      }
      i += 2 + count;
    }
    for (const f of this.faces(ev.result)) if (!tags.has(this.hash(f))) tag(this.hash(f), "side");
    return { shape: ev.result, tags };
  }

  /** A sweep or loft can return a shape that looks right but is not a solid. */
  sound(n: Solid, shape: ShapeHandle, hint: string) {
    if (!this.k.isValid(shape) || this.k.getSubShapes(shape, "solid").length !== 1) {
      throw new CadError("BAD_SHAPE", `${n.op} "${n.name}" did not make one valid solid`, n.src, hint);
    }
  }

  /** Resolves a sketch on a named face to numbers, from the solid as it stands at that feature. */
  sketchPlane(n: Where, on: Plane | FaceRef | undefined): Plane | undefined {
    if (!on || !("face" in on)) return on;
    const k = this.k;
    const f = this.namedFace(n, this.eval(on.solid), on.face);
    if (k.surfaceType(f) !== "plane") {
      throw new CadError("FACE_NOT_FLAT", `${on.face} is a ${k.surfaceType(f)} face, so it cannot hold a sketch`, n.src, "Pick a flat face, or use plane() with numbers.");
    }
    const z = this.normalAt(f, tuple(k.getSurfaceCenterOfMass(f)));
    if (on.x && Math.hypot(...cross(z, on.x)) < 1e-9) {
      throw new CadError("BAD_PLANE", `x [${on.x}] is parallel to the normal of ${on.face}`, n.src, "Choose an x that lies along the face.");
    }
    // The outline's center, so a hole cut in the face does not move the sketch.
    const center = tuple(k.getSurfaceCenterOfMass(k.makeFace(k.outerWire(f))));
    const m = frame(center, z, on.x);
    const [u, v] = on.at ?? [0, 0];
    const at: Vec3 = [m[0]! * u + m[1]! * v + m[3]!, m[4]! * u + m[5]! * v + m[7]!, m[8]! * u + m[9]! * v + m[11]!];
    return { at, z, ...(on.x && { x: on.x }) };
  }

  /** The one face of e with this id or name. */
  namedFace(n: Where, e: Evaluated, id: string): ShapeHandle {
    const seen = new Map<string, number>();
    const listed = this.faces(e.shape).flatMap((f) => {
      const name = e.tags.get(this.hash(f))?.name;
      if (name === undefined) return [];
      const count = (seen.get(name) ?? 0) + 1;
      seen.set(name, count);
      return [{ f, name, id: count === 1 ? name : `${name}~${count}` }];
    });
    // The first piece's id is its bare name, which also names every piece, so it is also "~1".
    const found = listed.filter((x) => x.id === id || x.name === id || (x.id === x.name && `${x.id}~1` === id));
    if (found.length === 0) throw this.noMatch(n, `face ${id}`, e);
    if (found.length > 1) {
      throw new CadError(
        "AMBIGUOUS_FACE", `${id} was split into ${found.length} faces`, n.src,
        `Pick one: ${found.map((x) => (x.id === x.name ? `${x.id}~1` : x.id)).join(", ")}`,
      );
    }
    return found[0]!.f;
  }

  /** The face's outward normal at the surface point nearest p. */
  normalAt(f: ShapeHandle, p: Vec3): Vec3 {
    const { u, v } = this.k.uvFromPoint(f, vec(p));
    return norm(tuple(this.k.surfaceNormal(f, u, v)));
  }

  /**
   * The face unrolled: maps a sketch point to the surface point that far from the origin, walking along one parameter
   * direction for x and then the other for y. Exact on a surface that bends one way, such as a cylinder or a cone.
   */
  unroll(n: Solid, f: ShapeHandle, face: string, x: Vec3 | undefined) {
    const k = this.k;
    const b = k.uvBounds(f);
    const lo = [b.uMin, b.vMin], hi = [b.uMax, b.vMax];
    const o = [(b.uMin + b.uMax) / 2, (b.vMin + b.vMax) / 2];
    const at = (t: number[]) => tuple(k.pointOnSurface(f, t[0]!, t[1]!));
    const length = (a: Vec3, c: Vec3) => Math.hypot(...sub(a, c));
    const closed = [0, 1].map((i) => {
      const a = [...o], c = [...o];
      a[i] = lo[i]!;
      c[i] = hi[i]!;
      return length(at(a), at(c)) < 1e-7;
    });
    // These surfaces run on past the face, so a sketch may reach past its edges; others stop at them, since an outline
    // held along a face edge makes a patch the kernel cannot always build.
    const runsOn = ["plane", "cylinder", "cone"].includes(k.surfaceType(f));
    const point = (t: number[]) => at(t.map((p, i) => (closed[i] ? lo[i]! + ((((p - lo[i]!) % (hi[i]! - lo[i]!)) + (hi[i]! - lo[i]!)) % (hi[i]! - lo[i]!)) : p)));
    const tangent = (i: number) => {
      const h = (hi[i]! - lo[i]!) * 1e-5, a = [...o], c = [...o];
      a[i] = a[i]! - h;
      c[i] = c[i]! + h;
      return norm(sub(at(c), at(a)));
    };
    const z = norm(tuple(k.surfaceNormal(f, o[0]!, o[1]!)));
    const flat = (v: Vec3) => sub(v, scale(z, dot(z, v)));
    if (x && Math.hypot(...flat(x)) < 1e-9 * Math.hypot(...x)) {
      throw new CadError("BAD_PLANE", `x [${x}] is along the normal of ${face} at the sketch origin`, n.src, "Choose an x that lies along the face.");
    }
    const wantX = norm(x ? flat(x) : Math.hypot(...flat([1, 0, 0])) > 1e-6 ? flat([1, 0, 0]) : flat([0, 1, 0]));
    const t = [tangent(0), tangent(1)];
    const ix = Math.abs(dot(t[0]!, wantX)) >= Math.abs(dot(t[1]!, wantX)) ? 0 : 1, iy = 1 - ix;
    const sx = Math.sign(dot(t[ix]!, wantX));
    const sy = Math.sign(dot(t[iy]!, cross(z, scale(t[ix]!, sx))));
    // Walks distance d along parameter i from t0, in steps short enough that chords match the arc.
    const walk = (t0: number[], i: number, d: number) => {
      if (d === 0) return t0;
      const steps = 2048, dt = (Math.sign(d) * (i === ix ? sx : sy) * (hi[i]! - lo[i]!)) / steps;
      let cur = [...t0], p = point(cur), gone = 0;
      for (let s = 0; s < 8 * steps && gone < Math.abs(d); s++) {
        const next = [...cur];
        next[i] = next[i]! + dt;
        if (!closed[i] && !runsOn && (next[i]! < lo[i]! || next[i]! > hi[i]!)) return undefined;
        const q = point(next), step = length(p, q);
        if (gone + step >= Math.abs(d)) {
          next[i] = cur[i]! + (dt * (Math.abs(d) - gone)) / step;
          return next;
        }
        [cur, p, gone] = [next, q, gone + step];
      }
      return undefined;
    };
    return {
      origin: o,
      normal: z,
      map: (px: number, py: number): Vec3 => {
        const along = walk(o, ix, px), to = along && walk(along, iy, py);
        if (!to) {
          throw new CadError("BAD_PROFILE", `sketch point [${px.toFixed(3)}, ${py.toFixed(3)}] runs off ${face}`, n.src,
            runsOn ? "Keep the sketch on the face; it cannot pass a point where the face closes up, such as a pole."
              : `A ${k.surfaceType(f)} face stops at its edges. To open an edge, extend the face past it, emboss, and cut the extra off.`);
        }
        return point(to);
      },
    };
  }

  /** A sketch wrapped onto a face, thickened along its normal and cut from the solid, or added to it. */
  emboss(n: Solid, host: Evaluated, a: { profile: Profile; face: string; depth: number; x?: Vec3; at?: [number, number] }): Evaluated {
    const k = this.k;
    const f = this.namedFace(n, host, a.face);
    const wrap = this.unroll(n, f, a.face, a.x);
    const [ax, ay] = a.at ?? [0, 0];
    const sources = this.segmentEdges(a.profile);
    const flat = this.face(n, a.profile, sources);
    const segs: number[] = [];
    const edges = k.getSubShapes(k.outerWire(flat), "edge").map((e) => {
      segs.push(this.segmentOf(e, sources));
      const { first, last } = k.curveParameters(e);
      const closed = k.curveIsClosed(e), count = closed ? 64 : 32;
      const pts = Array.from({ length: closed ? count : count + 1 }, (_, i) => {
        const q = k.curvePointAtParam(e, first + ((last - first) * i) / count);
        return vec(wrap.map(q.x + ax, q.y + ay));
      });
      try {
        return k.edgeOnSurface(f, pts, 1e-6, closed);
      } catch {
        // The kernel's projection can fail along a long edge on a spline face. The points are on the surface already,
        // so a curve through them serves, and fixWireOnFace lays it on the face.
        return k.interpolatePoints(pts, closed);
      }
    });
    let patch: ShapeHandle;
    try {
      patch = k.makeFaceOnSurface(f, k.fixWireOnFace(k.makeWire(edges), f, 1e-6));
    } catch (e) {
      throw new CadError("BAD_PROFILE", `the sketch does not wrap onto ${a.face}: ${e instanceof Error ? e.message : e}`, n.src, "Keep the sketch on the face, and its outline from crossing itself.");
    }
    // A wire that went wrong across the seam bounds the rest of the surface instead.
    const ratio = k.getSurfaceArea(patch) / k.getSurfaceArea(flat);
    if (!k.isValid(patch) || !(ratio > 0.5 && ratio < 2)) {
      throw new CadError("BAD_PROFILE", `the sketch wrapped onto ${a.face} covers ${ratio.toFixed(2)} times its own area`, n.src, "Keep the sketch on the face, or use a smaller one on a face that bends both ways.");
    }
    const [u, v] = wrap.origin as [number, number];
    const along = dot(tuple(k.surfaceNormal(patch, u, v)), wrap.normal) > 0 ? 1 : -1;
    const tool = k.thicken(patch, along * a.depth, 1e-6);
    this.sound(n, tool, "Use a depth smaller than the face's tightest curve.");
    // The kernel's thicken has no history: a wall lies on one segment's edge, the cap on none, the patch on all.
    const probe = (e: ShapeHandle) => {
      const { first, last } = k.curveParameters(e);
      const p = k.curvePointAtParam(e, (first + last) / 2);
      return k.makeVertex(p.x, p.y, p.z);
    };
    const size = Math.max(1e-3, Math.abs(a.depth)) * 1e-3;
    const tags = new Map<number, Tag>();
    for (const face of this.faces(tool)) {
      const on = k.getSubShapes(face, "edge").map((e) => {
        const p = probe(e);
        return edges.findIndex((s) => k.distanceBetween(s, p) < size);
      });
      const hit = on.filter((i) => i >= 0);
      const seg = hit.length === 0 ? undefined : hit.length === on.length ? -1 : segs[hit[0]!]!;
      const name = seg === undefined ? (a.depth < 0 ? "floor" : "top")
        : seg === -1 ? "base"
        : a.profile.segments[seg]!.name ?? (a.profile.segments.length > 1 ? `side[${seg}]` : "side");
      tags.set(this.hash(face), { name: `${n.name}.${name}`, node: n });
    }
    const made: Evaluated = { shape: tool, tags };
    const solid = this.singleSolid(n, host);
    const ev = k.booleanOp(a.depth < 0 ? BooleanOp.Cut : BooleanOp.Fuse, [solid], [tool], {
      inputFaceHashes: this.hashes([host, made]),
      hashUpperBound: HASH_BOUND,
    });
    if (a.depth < 0 && k.getVolume(solid) - k.getVolume(ev.result) < 1e-9 * k.getVolume(solid)) {
      throw new CadError("CUT_NO_EFFECT", "emboss removed nothing", n.src, "Check that the depth is negative to cut into the face.");
    }
    return this.track(n, ev.result, ev, [host, made]);
  }

  spineWire(s: Spine | Helix) {
    const k = this.k;
    if ("radius" in s) {
      return k.makeHelixWireHanded(vec([0, 0, 0]), vec([0, 0, 1]), s.pitch, s.height, s.radius, s.left);
    }
    return k.makeWire(this.spineEdges(s));
  }

  /** One edge per segment, in order. A spline at an end with a normal given there is laid square to that normal. */
  spineEdges(s: Spine, square: { start?: Vec3; end?: Vec3 } = {}) {
    const k = this.k;
    let at = s.start;
    const made: ShapeHandle[] = [];
    for (const seg of s.segments) {
      const end = seg.t === "spline" ? seg.through.at(-1)! : seg.to;
      if (seg.t === "line") made.push(k.makeLineEdge(vec(at), vec(end)));
      else if (seg.t === "arc") made.push(k.makeArcEdge(vec(at), vec(seg.through), vec(end)));
      else if (seg.t === "spline") {
        const points = [at, ...seg.through], free = k.interpolatePoints(points.map(vec), false);
        const a = made.length === 0 ? square.start : undefined, b = made.length === s.segments.length - 1 ? square.end : undefined;
        if (!a && !b) made.push(free);
        else {
          const { first, last } = k.curveParameters(free);
          const lay = (t: number, n: Vec3 | undefined) => {
            const d = norm(tuple(k.curveTangent(free, t)));
            return n ? sub(d, scale(n, dot(d, n))) : d;
          };
          const c = interpolateWithTangents(points, lay(first, a), lay(last, b));
          made.push(k.makeBSplineEdge(c.poles.flat(), [], c.knots, c.mults, 3));
        }
      }
      else {
        const prev = made.at(-1)!;
        made.push(k.makeTangentArc(vec(at), k.curveTangent(prev, k.curveParameters(prev).last), vec(end)));
      }
      at = end;
    }
    return made;
  }

  /** The profile starts square to the spine's start, then rides along it. */
  sweep(n: Solid, p: Profile, s: Spine | Helix, x: Vec3 | undefined) {
    const k = this.k;
    const spine = this.spineWire(s), on = this.sweepPlane(s, x);
    if (x && Math.hypot(...cross(on.z as Vec3, x)) < 1e-9) {
      throw new CadError("BAD_PLANE", `x [${x}] is parallel to the start of the spine`, n.src, "Choose an x across the spine.");
    }
    // Sweeps happen in the sketch's own frame, so the profile stays on XY and names work as in an extrude.
    const local = k.transform(spine, invert(frame(on.at, on.z, on.x)));
    // A helix has to turn its profile with it. Elsewhere the profile must not twist, and corners are mitered.
    const options = "radius" in s ? { mode: SweepMode.Frenet } : { mode: SweepMode.Fixed, transitionMode: TransitionMode.RightCorner };
    const made = this.swept(n, p, ["start", "end"], (f) => k.sweepWithHistory(k.outerWire(f), local, [], HASH_BOUND, options));
    this.sound(n, made.shape, "The profile may be too big for the spine's bends, or the sweep may run into itself.");
    return this.onPlane(n, made, on);
  }

  /** Where a sweep's sketch lies, at the start of its spine. */
  sweepPlane(s: Spine | Helix, x: Vec3 | undefined): Plane {
    const k = this.k, first = k.getSubShapes(this.spineWire(s), "edge")[0]!, start = k.curveParameters(first).first;
    return { at: tuple(k.curvePointAtParam(first, start)), z: norm(tuple(k.curveTangent(first, start))), ...(x && { x }) };
  }

  /** The sketches and spines a feature or surface is made from, as polylines and control points in the part's frame. */
  sketchesOf(of: Solid | Surface): Array<{ name: string; src: Src; curves: number[][]; points: number[]; frame?: SketchInfo["frame"] }> {
    const k = this.k, a = (of instanceof Solid ? of.args : of) as any;
    const where: Where = of instanceof Solid ? of : { op: of instanceof MultiSection ? "multiSection" : "surface", src: of.src };
    const lines = (edges: ShapeHandle[], place: (p: Vec3) => Vec3, least = 1) => ({
      curves: edges.map((e) => polyline(k, e, Math.max(least, smoothSteps(k, e))).flatMap((p) => place(p).map(round))),
      points: controlPoints(k, edges).flatMap((p) => place(p).map(round)),
    });
    const on = (p: Plane | undefined) => {
      const m = p && frame(p.at, p.z, p.x);
      return (q: Vec3) => (m ? apply(m, q) : q);
    };
    /** The frame of a placement that keeps lines straight. */
    const flat = (place: (q: Vec3) => Vec3) => {
      const at = place([0, 0, 0]), d = (q: Vec3) => place(q).map((v, i) => round(v - at[i]!)) as Vec3;
      return { at: at.map(round) as Vec3, x: d([1, 0, 0]), y: d([0, 1, 0]) };
    };
    const sketch = (name: string, p: Profile | OpenProfile, place: (q: Vec3) => Vec3, least?: number) => ({
      name, src: sketchSrc(p) ?? of.src, ...(least === undefined && { frame: flat(place) }),
      ...lines("curve" in p ? this.segmentEdges({ segments: p.curve })
        : p.region ? p.region.loops.flatMap(({ profile: l }) => k.getSubShapes(k.outerWire(this.loopFace(where, l, this.segmentEdges(l))), "edge"))
        : k.getSubShapes(k.outerWire(this.face(where, p, this.segmentEdges(p))), "edge"), place, least),
    });
    const spine = (name: string, s: Spine | Helix) => ({
      name, src: sketchSrc(s) ?? of.src, ...lines(k.getSubShapes(this.spineWire(s), "edge"), (q) => q),
    });
    if (of instanceof MultiSection) {
      // A curve taken from edges shows as those edges, drawn by the multiSection's own line.
      const taken = (name: string, ref: EdgeRef) => ({ name, src: of.src, ...lines(this.chains(where, ref).flatMap((c) => c.edges), (q) => q) });
      const all = (role: string, from: Array<Spine | EdgeRef>) =>
        from.map((c, i) => (c instanceof Spine ? spine(`${role} ${i + 1}`, c) : taken(`${role} ${i + 1}`, c)));
      return [...all("section", of.sections), ...all("guide", of.guides)];
    }
    if (of instanceof RailRevolveSurface || of instanceof Solid && of.op === "railRevolve") {
      const place = on(this.sketchPlane(where, a.on));
      // The section stands on +x, with its y up the axis.
      return [sketch("section", a.section ?? a.profile, ([x, y]) => place([x, 0, y])), sketch("rail", a.rail, place)];
    }
    if (of instanceof SurfaceOp && of.trimBy) return Object.entries(of.trimBy.curves).map(([key, c]) => spine(`curve ${key}`, c));
    if (!(of instanceof Solid)) return [];
    switch (of.op) {
      case "extrude":
      case "revolve":
        return [sketch("profile", a.profile, on(this.sketchPlane(of, a.on)))];
      case "sweep":
        return [sketch("profile", a.profile, on(this.sweepPlane(a.spine, a.x))), spine("spine", a.spine)];
      case "loft":
        return a.sections.map((s: { profile: Profile; on: Plane | FaceRef }, i: number) =>
          sketch(`section ${i + 1}`, s.profile, on(this.sketchPlane(of, s.on))));
      case "emboss": {
        // Drawn as it lies on the face, where even a line bends.
        const wrap = this.unroll(of, this.namedFace(of, this.eval(of.inputs[0]!), a.face), a.face, a.x), [x, y] = a.at ?? [0, 0];
        return [sketch("profile", a.profile, (q) => wrap.map(q[0] + x, q[1] + y), CURVE_SAMPLES)];
      }
      default:
        return [];
    }
  }

  /**
   * Exact: each face is the product of a rail segment and a section segment as NURBS curves. A point (r, h) of the
   * section lands at rail point P as (P r / R, h), R the section's outermost radius, so the poles multiply the same way.
   */
  railRevolve(n: Solid, p: Profile, rail: Profile): Evaluated {
    const k = this.k;
    const sources = this.segmentEdges(p);
    const section = this.face(n, p, sources);
    const { R, railFace } = this.railReach(n, k.outerWire(section), rail);
    const railCurves = k.getSubShapes(k.outerWire(railFace), "edge").map((e) => this.nurbsOf(e));
    const made: Array<{ f: ShapeHandle; seg: number }> = [];
    const edges = k.getSubShapes(k.outerWire(section), "edge");
    let curves = edges.map((e) => ({ e, c: this.nurbsOf(e) }));
    // One face closed both ways cannot be sewn into a solid, so a one-edge section around a one-edge rail is halved.
    if (edges.length === 1 && railCurves.length === 1) {
      const e = edges[0]!, { first, last } = k.curveParameters(e), mid = (first + last) / 2;
      curves = k.curveType(e) === "circle"
        ? [[first, mid], [mid, last]].map(([a, b]) => ({ e, c: this.nurbsOf(e, a, b) }))
        : k.curveSplit(e, mid).map((h) => ({ e: h, c: this.nurbsOf(h) }));
    }
    for (const { e, c } of curves) {
      // A segment on the axis turns into nothing.
      if (c.poles.every((q) => Math.abs(q[0]) < 1e-9)) continue;
      const seg = this.segmentOf(e, sources);
      // A flat segment makes a plane, the rail scaled to each end: a NURBS disk would pinch to a point on the axis,
      // which slows booleans and breaks offsets.
      if (c.poles.every((q) => Math.abs(q[1] - c.poles[0]![1]) < 1e-9)) {
        const rs = c.poles.map((q) => q[0]), at = c.poles[0]![1];
        const ring = (r: number) => k.translate(k.scale(k.outerWire(railFace), vec([0, 0, 0]), r / R), 0, 0, at);
        const [inner, outer] = [Math.min(...rs), Math.max(...rs)];
        const disk = k.makeFace(ring(outer));
        made.push({ seg, f: inner < 1e-9 ? disk : k.addHolesInFace(disk, [k.reverseShape(ring(inner))]) });
        continue;
      }
      for (const r of railCurves) {
        made.push({ seg, f: this.railPatch(r, c, R) });
      }
    }
    const sewn = k.sewAndSolidify(made.map((m) => m.f), 1e-6);
    // Sewing keeps the faces' own sides, which can leave the solid inside out. Booleans misread a reversed solid,
    // so the solid is made again from its reversed shell.
    const shape = meshVolume(k, sewn) < 0 ? k.makeSolid(k.reverseShape(k.getSubShapes(sewn, "shell")[0]!)) : sewn;
    this.sound(n, shape, "Check that the rail goes around the axis once, and that every ray from the axis crosses it once.");
    const tags = new Map<number, Tag>();
    for (const f of this.faces(shape)) {
      const probe = k.makeVertex(...tuple(k.getSurfaceCenterOfMass(f)));
      const { seg } = made.reduce((a, b) => (k.distanceBetween(b.f, probe) < k.distanceBetween(a.f, probe) ? b : a));
      const name = p.segments[seg]!.name ?? (p.segments.length > 1 ? `side[${seg}]` : "side");
      tags.set(this.hash(f), { name: `${n.name}.${name}`, node: n });
    }
    return { shape, tags };
  }

  /** Checks a rail and a section's wire against each other, and gives the rail's reach on +x. */
  railReach(n: Where, section: ShapeHandle, rail: Profile): { R: number; railFace: ShapeHandle } {
    const k = this.k;
    const bad = (code: string, msg: string, hint: string) => new CadError(code, msg, n.src, hint);
    const box = k.getBoundingBox(section);
    if (box.xmin < -1e-7) throw bad("BAD_PROFILE", `the section reaches x = ${round(box.xmin)}, across the axis`, "The section's x is the radius from the axis; keep it at 0 or more.");
    const railFace = this.face(n, rail, this.segmentEdges(rail));
    if (k.distanceBetween(railFace, k.makeVertex(0, 0, 0)) > 1e-9 || k.distanceBetween(k.outerWire(railFace), k.makeVertex(0, 0, 0)) < 1e-6) {
      throw bad("BAD_RAIL", "the rail does not go around the axis", "Draw the rail around the origin of its plane, where the axis is.");
    }
    // The section is the true cut on +x, and its point on the rail there follows the rail all the way around.
    const crossings = k.getSubShapes(k.section(k.outerWire(railFace), k.makeLineEdge(vec([0, 0, 0]), vec([1e6, 0, 0]))), "vertex")
      .map((v) => k.vertexPosition(v).x)
      .filter((x, i, all) => all.findIndex((y) => Math.abs(x - y) < 1e-7) === i);
    if (crossings.length !== 1) {
      throw bad("BAD_RAIL", `the rail crosses +x ${crossings.length} times, not once`, "Every ray from the axis should cross the rail once.");
    }
    const R = crossings[0]!;
    if (k.distanceBetween(section, k.makeVertex(R, 0, 0)) > 1e-6) {
      throw bad("BAD_PROFILE", `the section does not touch the rail at [${round(R)}, 0]`, `Draw the section at true size on +x, through [${round(R)}, 0], where the rail crosses +x at height 0.`);
    }
    return { R, railFace };
  }

  /** The face a rail curve and a section curve make. */
  railPatch(r: Nurbs, c: Nurbs, R: number): ShapeHandle {
    return this.k.nurbsSurface({
      degreeU: r.degree, degreeV: c.degree,
      poles: r.poles.map((P) => c.poles.map((Q) => vec([(P[0] * Q[0]) / R, (P[1] * Q[0]) / R, Q[1]]))),
      weights: r.weights.map((a) => c.weights.map((b) => a * b)),
      knotsU: r.knots, knotsV: c.knots, multiplicitiesU: r.mults, multiplicitiesV: c.mults,
      periodicU: r.periodic, periodicV: c.periodic,
    });
  }

  /**
   * As railRevolve, from an open section. Curves are cut where a knot could hold a kink, even in the parametrization
   * alone, as in a full circle, because the kernel cannot thicken across one.
   */
  railSheet(s: RailRevolveSurface): Sheet {
    const made = this.sheets.get(s);
    if (made) return made;
    const k = this.k, where: Where = { op: "railRevolveSurface", src: s.src };
    const section = this.openCurves(s.section);
    const { R, railFace } = this.railReach(where, k.makeWire(this.segmentEdges({ segments: s.section.curve })), s.rail);
    // Counter-clockwise about the axis, so the rail's direction cross the section's is the normal.
    const rail = k.getSubShapes(k.outerWire(railFace), "edge").flatMap((e) => smoothPieces(this.nurbsOf(e))).map((c) => {
      const turn = c.poles.slice(1).reduce((t, q, i) => t + c.poles[i]![0] * q[1] - c.poles[i]![1] * q[0], 0);
      return turn < 0 ? reversed(c) : c;
    });
    const ring = (r: number, z: number) =>
      r < 1e-9 ? k.makeVertex(0, 0, z) : k.makeWire(rail.map((c) =>
        k.makeBSplineEdge(c.poles.flatMap((q) => [(q[0] * r) / R, (q[1] * r) / R, z]), c.weights, c.knots, c.mults, c.degree)));
    const faces: Array<{ f: ShapeHandle; seg: number }> = [];
    for (const { c, seg } of section) {
      // A segment on the axis turns into nothing, and a flat one into a plane, as in railRevolve.
      if (c.poles.every((q) => Math.abs(q[0]) < 1e-9)) continue;
      const [a, b] = [c.poles[0]!, c.poles.at(-1)!];
      if (c.poles.every((q) => Math.abs(q[1] - a[1]) < 1e-9)) {
        const inner = Math.min(a[0], b[0]);
        const disk = k.makeFace(ring(Math.max(a[0], b[0]), a[1]));
        const f = inner < 1e-9 ? disk : k.addHolesInFace(disk, [k.reverseShape(ring(inner, a[1]))]);
        const up = k.surfaceNormal(f, 0, 0).z > 0;
        faces.push({ f: up === b[0] < a[0] ? f : k.reverseShape(f), seg });
      } else {
        for (const r of rail) faces.push({ f: this.railPatch(r, c, R), seg });
      }
    }
    const bad = () => new CadError("BAD_SURFACE", "the section and rail do not make one connected surface", s.src,
      "Check that every ray from the axis crosses the rail once, and that the section touches the axis only at its ends.");
    if (!faces.length) throw bad();
    let shape = faces[0]!.f;
    if (faces.length > 1) {
      const shells = k.getSubShapes(k.sew(faces.map((x) => x.f), 1e-6), "shell");
      if (shells.length !== 1 || this.faces(shells[0]!).length !== faces.length) throw bad();
      shape = shells[0]!;
    }
    if (!k.isValid(shape)) throw bad();
    // Sewing makes the faces' sides agree, but can turn them all over.
    const nearest = (p: Vec3) => {
      const at = k.makeVertex(...p);
      return faces.reduce((a, b) => (k.distanceBetween(b.f, at) < k.distanceBetween(a.f, at) ? b : a));
    };
    const probe = this.pointOn(this.faces(shape)[0]!);
    if (dot(this.normalAt(this.faces(shape)[0]!, probe), this.normalAt(nearest(probe).f, probe)) < 0) shape = k.reverseShape(shape);
    const segs = this.faces(shape).map((f) => nearest(this.pointOn(f)).seg);
    const [from, to] = [section[0]!.c.poles[0]!, section.at(-1)!.c.poles.at(-1)!];
    let [start, end] = [ring(from[0], from[1]), ring(to[0], to[1])];
    // Where the section reaches the axis, its slope there makes a point, steepest where the rail comes nearest the axis.
    const off = section.map((x) => x.c).filter((c) => c.poles.some((q) => Math.abs(q[0]) >= 1e-9));
    const reach = k.distanceBetween(k.outerWire(railFace), k.makeVertex(0, 0, 0)) / R;
    let tips: Crease[] = [off[0]!.poles, [...off.at(-1)!.poles].reverse()].filter(([p]) => Math.abs(p![0]) < 1e-9).map(([p, ...rest]) => {
      const q = rest.find((x) => Math.hypot(x[0] - p![0], x[1] - p![1]) > 1e-9)!;
      return { angle: Math.atan2(Math.abs(q[1] - p![1]), Math.abs(q[0]) * reach) / DEG, at: [0, 0, p![1]] };
    });
    const on = this.sketchPlane(where, s.on);
    if (on) {
      const m = frame(on.at, on.z, on.x);
      [shape, start, end] = [k.transform(shape, m), k.transform(start, m), k.transform(end, m)];
      tips = tips.map((t) => ({ ...t, at: apply(m, t.at) }));
    }
    const sheet = { shape, segOf: new Map(this.faces(shape).map((f, i) => [this.hash(f), segs[i]!])), start, end, tips };
    this.sheets.set(s, sheet);
    return sheet;
  }

  /** An open profile's segments as smooth pieces along its direction of travel. */
  openCurves(p: OpenProfile): Array<{ c: Nurbs; seg: number }> {
    let at: Vec3 = [p.start[0], p.start[1], 0];
    return this.segmentEdges({ segments: p.curve }).flatMap((e, seg) => {
      const pieces = smoothPieces(this.nurbsOf(e));
      const gap = (q: Vec3) => Math.hypot(q[0] - at[0], q[1] - at[1]);
      const back = gap(pieces.at(-1)!.poles.at(-1)!) < gap(pieces[0]!.poles[0]!);
      const along = back ? pieces.reverse().map(reversed) : pieces;
      at = along.at(-1)!.poles.at(-1)!;
      return along.map((c) => ({ c, seg }));
    });
  }

  /** A point inside a face, clear of its edges and holes: the middle of its largest triangle. */
  pointOn(f: ShapeHandle): Vec3 {
    // A coarse mesh does: its triangles' corners lie on the face, so their middles stay inside it, and it costs far less.
    return this.triangles(f, { linearDeflection: 1, angularDeflection: 0.8 }).reduce((a, b) => (Math.hypot(...b.area) > Math.hypot(...a.area) ? b : a)).middle;
  }

  /** A face's or shell's triangles, each with its middle and its area along its normal. */
  triangles(f: ShapeHandle, fineness = { linearDeflection: 0.05, angularDeflection: 0.3 }): Array<{ middle: Vec3; area: Vec3 }> {
    const { positions: p, indices } = this.k.meshShape(f, fineness);
    const at = (i: number): Vec3 => [p[3 * i]!, p[3 * i + 1]!, p[3 * i + 2]!];
    return Array.from({ length: indices.length / 3 }, (_, t) => {
      const [a, b, c] = [0, 1, 2].map((j) => at(indices[3 * t + j]!)) as [Vec3, Vec3, Vec3];
      return { middle: scale(add(add(a, b), c), 1 / 3), area: scale(cross(add(b, scale(a, -1)), add(c, scale(a, -1))), 0.5) };
    });
  }

  /** An edge's curve as NURBS poles, weights and knots, over the edge's own range. */
  nurbsOf(e: ShapeHandle, from?: number, to?: number): Nurbs {
    const k = this.k, d = k.curveData(e), first = from ?? d.first, last = to ?? d.last;
    const at = (u: number) => tuple(k.curvePointAtParam(e, u));
    if (d.kind === "line") return { degree: 1, poles: [at(first), at(last)], weights: [1, 1], knots: [0, 1], mults: [2, 2], periodic: false };
    if (d.kind === "circle") {
      // Rational quadratic arcs of a quarter turn or less.
      const c = tuple(d.center), x = tuple(d.xDirection), y = cross(tuple(d.axis), x);
      const on = (t: number, r: number) => add(c, add(scale(x, r * Math.cos(t)), scale(y, r * Math.sin(t))));
      const count = Math.max(1, Math.ceil((last - first) / (Math.PI / 2) - 1e-9)), step = (last - first) / count, w = Math.cos(step / 2);
      const out: Nurbs = { degree: 2, poles: [], weights: [], knots: [], mults: [], periodic: false };
      for (let i = 0; i < count; i++) {
        const t = first + i * step;
        out.poles.push(on(t, d.radius), on(t + step / 2, d.radius / w));
        out.weights.push(1, w);
        out.knots.push(i);
        out.mults.push(i === 0 ? 3 : 2);
      }
      out.poles.push(on(last, d.radius));
      out.weights.push(1);
      out.knots.push(count);
      out.mults.push(3);
      return out;
    }
    const b = "bspline" in d ? d.bspline : undefined;
    // A spline used whole is exact; anything else, such as part of a curve, is fitted through samples.
    const whole = b && Math.abs(b.knots[0]! - first) < 1e-9 && Math.abs(b.knots.at(-1)! - last) < 1e-9;
    const data = whole ? b : k.getNurbsCurveData(k.approximatePoints(Array.from({ length: 65 }, (_, i) => vec(at(first + ((last - first) * i) / 64))), 1e-6));
    const poles: Vec3[] = [];
    for (let i = 0; i < data.poles.length; i += 3) poles.push([data.poles[i]!, data.poles[i + 1]!, data.poles[i + 2]!]);
    return { degree: data.degree, poles, weights: data.weights.length ? data.weights : poles.map(() => 1), knots: data.knots, mults: data.multiplicities, periodic: data.periodic };
  }

  /** A surface's control net: its own, or one fitted to its sections and guides. */
  netOf(s: Surface): Net {
    if (s instanceof NetSurface) return s;
    if (!(s instanceof MultiSection)) throw new Error("not a surface");
    let made = this.sectionNets.get(s);
    if (!made) this.sectionNets.set(s, (made = this.blend(s)));
    return made;
  }

  /** Edges in order as one track, each run the way the chain goes, read from their own curves. */
  track3d(edges: Array<{ e: ShapeHandle; back: boolean }>, closed: boolean) {
    const k = this.k;
    return new Track(edges.map(({ e, back }) => {
      const { first, last } = k.curveParameters(e), d = k.curveData(e);
      return {
        from: back ? last : first, to: back ? first : last, knots: "bspline" in d && d.bspline ? d.bspline.knots : [],
        at: (t: number) => tuple(k.curvePointAtParam(e, t)), tangent: (t: number) => norm(tuple(k.curveTangent(e, t))),
      };
    }), closed);
  }

  /** The solid or surface an onEdge takes edges from, with its faces' names. */
  refShape(ref: EdgeRef): Named & { shape: ShapeHandle } {
    return ref.solid instanceof Solid ? this.eval(ref.solid) : this.surfaceOf(ref.solid);
  }

  /** The chains that selected edges make, each with its edges in order. */
  chains(where: Where, ref: EdgeRef) {
    const e = this.refShape(ref);
    return this.chainsOf(where, this.selectEdges(where, e.shape, e, ref.edges));
  }

  /** The chains that edges make, each with its edges in order; ends within gap meet. */
  chainsOf(where: Where, edges: ShapeHandle[], gap = 1e-5) {
    const k = this.k;
    // An end is its point and the vertex there: edges that share a vertex meet, though a fitted edge's curve can end
    // apart from the next one's by the vertex's tolerance.
    type End = Vec3 & { v?: number };
    const left = edges.map((edge) => {
      const { first, last } = k.curveParameters(edge), vs = k.getSubShapes(edge, "vertex");
      const end = (t: number): End => {
        const p = tuple(k.curvePointAtParam(edge, t)), d = (x: ShapeHandle) => Math.hypot(...sub(tuple(k.vertexPosition(x)), p));
        return vs.length ? Object.assign(p, { v: this.hash(vs.reduce((x, y) => (d(y) < d(x) ? y : x))) }) : p;
      };
      return { e: edge, a: end(first), b: end(last) };
    });
    const near = (p: End, q: End) => (p.v !== undefined && p.v === q.v) || Math.hypot(...sub(p, q)) < gap;
    const ends = left.flatMap((x) => [x.a, x.b]);
    const fork = ends.find((p) => ends.filter((q) => near(p, q)).length > 2);
    if (fork) {
      throw new CadError("BAD_SURFACE", `the selected edges fork at [${fork.map(round)}]`, where.src, "Select edges that run end to end, such as with edges.between().");
    }
    const out: Array<{ track: Track; edges: ShapeHandle[]; chain: Array<{ e: ShapeHandle; back: boolean }>; closed: boolean }> = [];
    while (left.length) {
      const seed = left.shift()!;
      const chain = [{ ...seed, back: false }];
      let head = seed.a, tail = seed.b;
      for (;;) {
        if (near(head, tail)) break;
        const i = left.findIndex((x) => [x.a, x.b].some((p) => near(p, head) || near(p, tail)));
        if (i < 0) break;
        const x = left.splice(i, 1)[0]!;
        if (near(x.a, tail) || near(x.b, tail)) {
          const back = near(x.b, tail);
          chain.push({ ...x, back });
          tail = back ? x.a : x.b;
        } else {
          const back = near(x.a, head);
          chain.unshift({ ...x, back });
          head = back ? x.b : x.a;
        }
      }
      out.push({ track: this.track3d(chain, near(head, tail)), edges: chain.map((c) => c.e), chain, closed: near(head, tail) });
    }
    return out;
  }

  blend(s: MultiSection): SectionSurface {
    const k = this.k, where: Where = { op: "multiSection", src: s.src };
    const fail = (message: string, hint: string): never => {
      throw new CadError("BAD_SURFACE", message, s.src, hint);
    };
    const all = (c: Spine | EdgeRef) =>
      c instanceof Spine ? [{ track: this.track3d(this.spineEdges(c).map((e) => ({ e, back: false })), false), edges: [] as ShapeHandle[] }] : this.chains(where, c);
    const guides = s.guides.map((g, j) => {
      const found = all(g);
      return found.length === 1 ? found[0]!.track : fail(`guide ${j + 1}'s edges make ${found.length} separate chains`, "Select edges that run end to end.");
    });
    // Of several chains, such as an edge broken by notches, the guides say which one is meant.
    const sections = s.sections.map((c, i) => {
      const found = all(c);
      if (found.length > 1 && !guides.length) fail(`section ${i + 1}'s edges make ${found.length} separate chains`, "Select edges that run end to end, or give guides that cross the chain you mean.");
      const gap = (t: Track) => guides.reduce((sum, g) => sum + meet(t, g).gap, 0);
      return found.length === 1 ? found[0]! : found.map((f) => ({ f, gap: gap(f.track) })).reduce((a, b) => (b.gap < a.gap ? b : a)).f;
    });
    const supportOf = (i: number): Support | undefined => {
      const ref = s.sections[i]!, { track, edges } = sections[i]!;
      if (ref instanceof Spine || ref.tangent === undefined) return undefined;
      const e = this.refShape(ref);
      return this.supportAlong(track, edges, this.selectFaces(where, e.shape, e, [ref.tangent]), (count) =>
        fail(`section ${i + 1} has ${count || "no"} ${ref.tangent} faces along it`, "tangent must name one face beside each edge of the section."));
    };
    const last = sections.length - 1;
    const support = { start: supportOf(0), end: supportOf(last) };
    // A guide that ends on a tangent section with a spline takes its direction there from the face.
    const laid = s.guides.map((g, j) => {
      const track = guides[j]!;
      if (!(g instanceof Spine)) return track;
      const square: { start?: Vec3; end?: Vec3 } = {};
      for (const [i, face] of [[0, support.start], [last, support.end]] as const) {
        if (!face) continue;
        const m = meet(sections[i]!.track, track);
        if (m.b === 0) square.start = face.normal(m.a);
        else if (m.b === track.length) square.end = face.normal(m.a);
      }
      return square.start || square.end ? this.track3d(this.spineEdges(g, square).map((e) => ({ e, back: false })), false) : track;
    });
    return blendSections(sections.map((c) => c.track), laid, support, fail);
  }

  /**
   * How a surface leaves the faces beside a track's edges tangent to them: their normal, the way across the track away
   * from them, and where the track crosses their knot lines. fail gets how many faces are beside an edge, when not one.
   */
  supportAlong(track: Track, edges: ShapeHandle[], faces: ShapeHandle[], fail: (count: number) => never): Support {
    const k = this.k;
    const beside = edges.map((edge) => faces.filter((f) => k.getSubShapes(f, "edge").some((x) => k.isSame(x, edge))));
    const faceAt = (at: number) => {
      const f = beside[track.edgeAt(at)]!;
      return f.length === 1 ? f[0]! : fail(f.length);
    };
    const normals = new Map<number, Vec3>();
    const normal = (at: number) => {
      let n = normals.get(at);
      if (!n) normals.set(at, (n = this.normalAt(faceAt(at), track.at(at))));
      return n;
    };
    // Which side of an edge the face is on is the same all along it, and clearest at its middle.
    const sides = new Map<number, number>();
    const across = (at: number) => norm(cross(normal(at), track.tangent(at)));
    const out = (at: number) => {
      const edge = track.edgeAt(at);
      let side = sides.get(edge);
      if (side === undefined) {
        const mid = track.middleOf(edge), step = Math.min(0.01, track.length * 1e-3), p = track.at(mid), d = across(mid);
        const off = (q: number) => k.distanceBetween(faceAt(mid), k.makeVertex(...add(p, scale(d, q))));
        sides.set(edge, (side = off(step) > off(-step) ? 1 : -1));
      }
      return scale(across(at), side);
    };
    // Only edges with one face beside them can be used, and only they are looked at.
    const breaks = this.knotCrossings(track, (at) => {
      const f = beside[track.edgeAt(at)]!;
      return f.length === 1 ? f[0] : undefined;
    });
    return { normal, out, breaks };
  }

  /**
   * Where a track on spline faces crosses their knot lines at which the surface is no smoother than a cubic's, so its
   * normal changes its curvature at once. Distances along the track.
   */
  knotCrossings(track: Track, faceAt: (s: number) => ShapeHandle | undefined): number[] {
    const k = this.k, COUNT = 128, lines = new Map<number, Array<{ dir: 0 | 1; at: number; span: number; seam: boolean }>>();
    const linesOf = (f: ShapeHandle) => {
      const h = this.hash(f);
      let found = lines.get(h);
      if (!found) {
        const d = k.surfaceData(f);
        found = [];
        if (d.kind === "bspline") {
          const b = d.bspline;
          for (const [dir, degree, knots, mults, periodic] of [[0, b.degreeU, b.knotsU, b.multiplicitiesU, b.periodicU], [1, b.degreeV, b.knotsV, b.multiplicitiesV, b.periodicV]] as const) {
            const span = knots.at(-1)! - knots[0]!;
            knots.forEach((at, i) => {
              const inner = periodic ? i < knots.length - 1 : i > 0 && i < knots.length - 1;
              if (inner && degree - mults[i]! <= 2) found!.push({ dir, at, span, seam: periodic && i === 0 });
            });
          }
        }
        lines.set(h, found);
      }
      return found;
    };
    const uv = (f: ShapeHandle, s: number) => {
      const { u, v } = k.uvFromPoint(f, vec(track.at(s)));
      return [u, v] as const;
    };
    const out: number[] = [];
    const samples = Array.from({ length: COUNT + 1 }, (_, i) => (track.length * i) / COUNT);
    samples.slice(1).forEach((b, i) => {
      const a = samples[i]!, f = faceAt(a), g = faceAt(b);
      if (!f || !g || this.hash(g) !== this.hash(f)) return;
      const ua = uv(f, a), ub = uv(f, b);
      for (const line of linesOf(f)) {
        const x = ua[line.dir], y = ub[line.dir];
        // Across a periodic face's seam the parameter jumps by a period, and only the seam's own knot lies there.
        const wraps = Math.abs(y - x) > line.span / 2;
        if (wraps ? !line.seam : (x - line.at) * (y - line.at) >= 0) continue;
        let lo = a, hi = b;
        // Halving a sample's step 24 times places it well within a micron.
        for (let q = 0; q < 24; q++) {
          const mid = (lo + hi) / 2, m = uv(f, mid)[line.dir];
          const sameAsStart = wraps ? Math.abs(m - x) < line.span / 2 : (m - line.at) * (x - line.at) > 0;
          if (sameAsStart) lo = mid;
          else hi = mid;
        }
        out.push((lo + hi) / 2);
      }
    });
    return out;
  }

  /** A surface as the kernel uses it: a face, or a shell of faces for a rail revolve. */
  surfaceShape(surface: Surface): ShapeHandle {
    if (surface instanceof Subd) return this.subdShape(surface);
    if (surface instanceof SurfaceOp) return this.surfaceOf(surface).shape;
    return surface instanceof RailRevolveSurface ? this.railSheet(surface).shape : this.netFace(surface);
  }

  /**
   * A surface's faces with names: a net's face takes the surface's name, a rail revolve's faces add their section
   * segment's, as in skin.shoulder, and a cut or union keeps the names of the faces it came from.
   */
  surfaceOf(s: Surface): SurfaceFaces {
    let made = this.surfaceFaces.get(s);
    if (!made) this.surfaceFaces.set(s, (made = s instanceof SurfaceOp ? this.surfaceOp(s) : this.leafFaces(s)));
    return made;
  }

  leafFaces(s: Surface): SurfaceFaces {
    const shape = this.surfaceShape(s), name = s.name ?? "surface";
    const tags = new Map<number, { name: string }>();
    if (s instanceof RailRevolveSurface) {
      const { segOf } = this.railSheet(s), { curve } = s.section;
      for (const f of this.faces(shape)) {
        const seg = segOf.get(this.hash(f))!, own = curve[seg]!.name;
        tags.set(this.hash(f), { name: own !== undefined ? `${name}.${own}` : curve.length > 1 ? `${name}[${seg}]` : name });
      }
    } else tags.set(this.hash(shape), { name });
    return { shape, tags, rims: new Map() };
  }

  /** A shape's edges that bound only one of its faces, leaving out edges of no length. */
  openEdges(shape: ShapeHandle): ShapeHandle[] {
    const k = this.k, count = new Map<number, { e: ShapeHandle; n: number }>();
    for (const f of this.faces(shape)) {
      for (const e of k.getSubShapes(f, "edge")) {
        const h = this.hash(e), c = count.get(h);
        if (c) c.n++;
        else count.set(h, { e, n: 1 });
      }
    }
    return [...count.values()].filter((c) => c.n === 1 && k.curveLength(c.e) > 1e-7).map((c) => c.e);
  }

  /** The faces of a new shape, each named after the face of the old ones that holds a point inside it. */
  renamed(shape: ShapeHandle, from: SurfaceFaces[]): Map<number, { name: string }> {
    const k = this.k, old = from.flatMap((x) => this.faces(x.shape).map((f) => ({ f, name: x.tags.get(this.hash(f))!.name, box: k.getBoundingBox(f) })));
    // Among the faces whose box holds a point inside it, the nearest, since an exact distance to a spline face is slow.
    const pad = 1e-3;
    return new Map(this.faces(shape).map((f) => {
      const p = this.pointOn(f), at = k.makeVertex(...p);
      const near = old.filter(({ box: b }) => p[0] > b.xmin - pad && p[0] < b.xmax + pad && p[1] > b.ymin - pad && p[1] < b.ymax + pad && p[2] > b.zmin - pad && p[2] < b.zmax + pad);
      const among = near.length ? near : old;
      return [this.hash(f), { name: among.length === 1 ? among[0]!.name : among.reduce((a, b) => (k.distanceBetween(b.f, at) < k.distanceBetween(a.f, at) ? b : a)).name }];
    }));
  }

  /** Names the shape's open edges that lie on one of the named faces or edges given, by that face or edge's name. */
  rimsOf(shape: ShapeHandle, on: Array<{ s: ShapeHandle; name: string }>, tol: number): Map<number, string> {
    const k = this.k, rims = new Map<number, string>(), boxes = on.map((x) => k.getBoundingBox(x.s));
    // Only the faces or edges whose box holds the points are measured, since an exact distance to a spline is slow.
    const holds = (b: typeof boxes[number], p: Vec3) =>
      p[0] > b.xmin - tol && p[0] < b.xmax + tol && p[1] > b.ymin - tol && p[1] < b.ymax + tol && p[2] > b.zmin - tol && p[2] < b.zmax + tol;
    for (const e of this.openEdges(shape)) {
      const { first, last } = k.curveParameters(e);
      const ps = [0.25, 0.5, 0.75].map((t) => tuple(k.curvePointAtParam(e, first + (last - first) * t))), at = ps.map((p) => k.makeVertex(...p));
      const hit = on.find((x, i) => ps.every((p) => holds(boxes[i]!, p)) && at.every((p) => k.distanceBetween(x.s, p) < tol));
      if (hit) rims.set(this.hash(e), hit.name);
    }
    return rims;
  }

  /** The faces of several shapes, sewn where they meet into as few shells as they make. */
  sewn(faces: ShapeHandle[], tol: number): ShapeHandle[] {
    return this.k.getSubShapes(this.k.sew(faces, tol), "shell");
  }

  surfaceOp(s: SurfaceOp): SurfaceFaces {
    const k = this.k, base = this.surfaceOf(s.base);
    const rimsIn = (x: SurfaceFaces) => this.openEdges(x.shape).flatMap((e) => {
      const name = x.rims.get(this.hash(e));
      return name === undefined ? [] : [{ s: e, name }];
    });
    if (s.op === "trim" && s.with.length) {
      const other = this.surfaceOf(s.with[0] as Surface);
      return this.trimBoth(s, base, other, [...rimsIn(base), ...rimsIn(other)]);
    }
    if (s.op === "trim") return this.trim(s, base, rimsIn(base));
    if (s.op === "fillet") return this.filletSheet(s, base, rimsIn(base));
    if (s.op === "offset") {
      // The far skin of the surface thickened by the distance, which thicken fits as NURBS, turned to face as the surface does.
      const d = s.offsetBy!, node = new Solid("thicken", { surface: s.base, thickness: d }, [], s.src, "offset");
      const thick = this.thicken(node, s.base, d), prefix = `offset.${d > 0 ? "top" : "bottom"}`;
      const names = [...new Set(base.tags.values())].map((t) => t.name);
      const tags = new Map<number, { name: string }>();
      const faces = this.faces(thick.shape).flatMap((f) => {
        const name = thick.tags.get(this.hash(f))!.name;
        if (name !== prefix && !name.startsWith(`${prefix}.`) && !name.startsWith(`${prefix}[`)) return [];
        // Each takes the name of the face it lies over: thicken names the far skin after it, or after its section segment.
        const rest = name.slice(prefix.length).replace(/^\./, "");
        const own = names.length === 1 ? names[0]! : names.find((x) => x === rest || x.endsWith(`.${rest}`) || x.endsWith(rest)) ?? s.base.name ?? "surface";
        const g = d > 0 ? f : k.reverseShape(f);
        tags.set(this.hash(g), { name: own });
        return [g];
      });
      // Sewing one face leaves no shell.
      const shells = faces.length === 1 ? faces : this.sewn(faces, 1e-6);
      const shape = shells.length === 1 ? shells[0]! : k.makeCompound(shells);
      const kept = new Map(this.faces(shape).map((f) => [this.hash(f), tags.get(this.hash(f)) ?? { name: s.base.name ?? "surface" }]));
      return { shape, tags: kept, rims: new Map() };
    }
    if (s.op === "mirror") {
      // A transform keeps the order of a shape's faces and edges, so each takes the name of the one it came from.
      const { normal, point } = s.mirrorIn!, shape = k.mirror(base.shape, vec(point), vec(normal));
      const pair = (kind: "face" | "edge") => {
        const from = k.getSubShapes(base.shape, kind), to = k.getSubShapes(shape, kind);
        return to.map((x, i) => [this.hash(x), this.hash(from[i]!)] as const);
      };
      const tags = new Map(pair("face").map(([h, was]) => [h, base.tags.get(was)!]));
      const rims = new Map(pair("edge").flatMap(([h, was]) => (base.rims.has(was) ? [[h, base.rims.get(was)!] as const] : [])));
      return { shape, tags, rims };
    }
    if (s.op === "cut") {
      const tools = s.with.map((t) => this.eval(t as Solid));
      const ev = k.booleanOp(BooleanOp.Cut, [base.shape], tools.map((t) => t.shape), { inputFaceHashes: [...base.tags.keys()], hashUpperBound: HASH_BOUND });
      const pieces = this.faces(ev.result);
      const area = (x: ShapeHandle[]) => x.reduce((a, f) => a + k.getSurfaceArea(f), 0), before = area(this.faces(base.shape));
      if (!pieces.length || before - area(pieces) < 1e-9 * before) {
        throw new CadError("BAD_SURFACE", `cut ${pieces.length ? "removed nothing" : "removed the whole surface"}`, s.src, "The tools should cross the surface.");
      }
      const shells = this.sewn(pieces, 1e-6);
      const shape = shells.length === 1 ? shells[0]! : k.makeCompound(shells.length ? shells : pieces);
      const toolFaces = tools.flatMap((t) => this.faces(t.shape).map((f) => ({ s: f, name: t.tags.get(this.hash(f))!.name })));
      return { shape, tags: this.renamed(shape, [base]), rims: this.rimsOf(shape, [...rimsIn(base), ...toolFaces], 1e-5) };
    }
    const all = [base, ...s.with.map((x) => this.surfaceOf(x as Surface))];
    // A fitted surface misses the edge it leaves by up to FIT.
    const shells = this.sewn(all.flatMap((x) => this.faces(x.shape)), 10 * FIT);
    const count = all.reduce((n, x) => n + this.faces(x.shape).length, 0);
    if (shells.length !== 1 || this.faces(shells[0]!).length !== count) {
      throw new CadError("BAD_SURFACE", "the surfaces do not join into one sheet", s.src,
        "Surfaces join only where they share an edge, such as a multiSection from onEdge of the other surface.");
    }
    let shape = shells[0]!;
    // Sewing makes the faces' sides agree, but can turn them all over; the first surface keeps its own.
    const f = this.faces(base.shape)[0]!, p = this.pointOn(f);
    const near = this.faces(shape).reduce((a, b) => (k.distanceBetween(b, k.makeVertex(...p)) < k.distanceBetween(a, k.makeVertex(...p)) ? b : a));
    if (dot(this.normalAt(near, p), this.normalAt(f, p)) < 0) shape = k.reverseShape(shape);
    return { shape, tags: this.renamed(shape, all), rims: this.rimsOf(shape, all.flatMap(rimsIn), 10 * FIT) };
  }

  /**
   * A surface split by curves pulled onto it along its normal. Each curve edge makes a ribbon through its points along
   * the normal at the nearest surface point, lofted through those lines so it passes through each, and the ribbons
   * split the surface. The pieces that hold the keep points, joined across edges the ribbons did not make, are kept.
   */
  trim(s: SurfaceOp, base: SurfaceFaces, rims: Array<{ s: ShapeHandle; name: string }>): SurfaceFaces {
    const k = this.k, { curves, keep } = s.trimBy!, faces = this.faces(base.shape), name = s.name ?? "trim";
    const fail = (msg: string, hint: string) => new CadError("BAD_SURFACE", msg, s.src, hint);
    const nearest = (p: Vec3) => faces.map((f) => {
      const q = tuple(k.projectPointOnFace(f, vec(p)));
      return { f, q, d: Math.hypot(...sub(p, q)) };
    }).reduce((a, b) => (b.d < a.d ? b : a));
    // A spline's ribbon passes along the normal through the points it is drawn through and no more, so it stays light;
    // a line or arc's through LINE_SAMPLES points along it.
    const LINE_SAMPLES = 8;
    const ribbons = Object.entries(curves).flatMap(([key, spine]) => {
      let last: Vec3 | undefined;
      const lines = this.spineEdges(spine).map((e, i) => {
        const seg = spine.segments[i]!, { first, last: end } = k.curveParameters(e);
        const ts = seg.t === "spline"
          ? [first, ...seg.through.slice(0, -1).map((p) => k.projectPointOnEdge(e, vec(p)).parameter), end]
          : Array.from({ length: LINE_SAMPLES + 1 }, (_, j) => first + ((end - first) * j) / LINE_SAMPLES);
        return ts.map((t) => {
          const p = tuple(k.curvePointAtParam(e, t)), { f, q } = nearest(p);
          let n = this.normalAt(f, q);
          // Faces may disagree on which side is out; the ribbon must not twist.
          if (last && dot(n, last) < 0) n = scale(n, -1);
          last = n;
          return { p, n, off: Math.abs(dot(sub(p, q), n)) };
        });
      });
      // Long enough along the normal to cross the surface under every point.
      const d = 1 + 2 * Math.max(...lines.flat().map((x) => x.off));
      return lines.map((pts) => {
        const wires = pts.map(({ p, n }) => k.makeWire([k.makeLineEdge(vec(sub(p, scale(n, d))), vec(add(p, scale(n, d))))]));
        return { s: k.loft(wires, false, false), name: `${name}.${key}` };
      });
    });
    const pieces = this.faces(k.split(base.shape, ribbons.map((r) => r.s)));

    // Edges on a ribbon divide pieces; every other shared edge joins them.
    const tol = 1e-5, cuts = new Set<number>(), byEdge = new Map<number, number[]>();
    const onRibbon = (e: ShapeHandle) => {
      const { first, last } = k.curveParameters(e), at = k.makeVertex(...tuple(k.curvePointAtParam(e, (first + last) / 2)));
      return ribbons.some((r) => k.distanceBetween(r.s, at) < tol);
    };
    pieces.forEach((f, i) => {
      for (const e of k.getSubShapes(f, "edge")) {
        const h = this.hash(e);
        if (!byEdge.has(h)) {
          byEdge.set(h, []);
          if (onRibbon(e)) cuts.add(h);
        }
        byEdge.get(h)!.push(i);
      }
    });
    const kept = new Set<number>(), todo = keep.map((p) => {
      const at = k.makeVertex(...p);
      return pieces.reduce((a, f, i) => (k.distanceBetween(f, at) < k.distanceBetween(pieces[a]!, at) ? i : a), 0);
    });
    while (todo.length) {
      const i = todo.pop()!;
      if (kept.has(i)) continue;
      kept.add(i);
      for (const e of k.getSubShapes(pieces[i]!, "edge")) if (!cuts.has(this.hash(e))) todo.push(...byEdge.get(this.hash(e))!);
    }
    if (kept.size === pieces.length) {
      throw fail("trim kept the whole surface", "Close each curve, or run it past the surface's edges, so it cuts a piece off.");
    }
    const shells = this.sewn([...kept].map((i) => pieces[i]!), 1e-6);
    const shape = shells.length === 1 ? shells[0]! : k.makeCompound(shells);
    return { shape, tags: this.renamed(shape, [base]), rims: this.rimsOf(shape, [...rims, ...ribbons], tol) };
  }

  /** A face's normal at the surface point nearest p, turned with the face, so it agrees with its shell's other faces. */
  facing(f: ShapeHandle, p: Vec3): Vec3 {
    const n = this.normalAt(f, p);
    return this.k.shapeOrientation(f) === "reversed" ? scale(n, -1) : n;
  }

  /** A sewn sheet turned over where needed so that at a point of a face it came from, its normal agrees with that face's. */
  facingAs(shape: ShapeHandle, from: ShapeHandle): ShapeHandle {
    const k = this.k, p = tuple(k.projectPointOnFace(from, vec(this.pointOn(from)))), at = k.makeVertex(...p);
    const near = this.faces(shape).reduce((a, b) => (k.distanceBetween(b, at) < k.distanceBetween(a, at) ? b : a));
    return dot(this.facing(near, p), this.facing(from, p)) < 0 ? k.reverseShape(shape) : shape;
  }

  /**
   * Two surfaces split where they cross, in one pass so the pieces share the new edges, and the pieces that hold the
   * keep points, joined across the edges the split did not make, sewn into one sheet whose normal agrees with the first's.
   */
  trimBoth(s: SurfaceOp, base: SurfaceFaces, other: SurfaceFaces, rims: Array<{ s: ShapeHandle; name: string }>): SurfaceFaces {
    const k = this.k, keep = s.trimBy!.keep;
    const fail = (msg: string, hint: string) => new CadError("BAD_SURFACE", msg, s.src, hint);
    const pieces = this.faces(k.booleanOp(BooleanOp.Fuse, [base.shape], [other.shape]).result);
    // Each piece came from the surface it lies on.
    const mine = this.faces(base.shape);
    const from = pieces.map((f) => {
      const at = k.makeVertex(...tuple(k.projectPointOnFace(f, vec(this.pointOn(f)))));
      return mine.some((b) => k.distanceBetween(b, at) < 1e-6) ? 0 : 1;
    });
    // An edge with pieces of both beside it is where they cross; every other shared edge joins pieces.
    const byEdge = new Map<number, number[]>();
    pieces.forEach((f, i) => {
      for (const e of k.getSubShapes(f, "edge")) byEdge.set(this.hash(e), [...(byEdge.get(this.hash(e)) ?? []), i]);
    });
    const cuts = new Set([...byEdge].filter(([, at]) => new Set(at.map((i) => from[i])).size === 2).map(([h]) => h));
    if (!cuts.size) throw fail("the surfaces do not cross", "Trim by a surface that runs through this one.");
    const kept = new Set<number>(), todo = keep.map((p) => {
      const at = k.makeVertex(...p);
      return pieces.reduce((a, f, i) => (k.distanceBetween(f, at) < k.distanceBetween(pieces[a]!, at) ? i : a), 0);
    });
    while (todo.length) {
      const i = todo.pop()!;
      if (kept.has(i)) continue;
      kept.add(i);
      for (const e of k.getSubShapes(pieces[i]!, "edge")) if (!cuts.has(this.hash(e))) todo.push(...byEdge.get(this.hash(e))!);
    }
    if (new Set([...kept].map((i) => from[i])).size < 2) throw fail("trim kept pieces of only one surface", "Give a keep point on the piece of each surface to keep.");
    const shells = this.sewn([...kept].map((i) => pieces[i]!), 1e-6);
    if (shells.length !== 1) throw fail("the kept pieces do not join into one sheet", "Keep pieces that meet where the surfaces cross.");
    const first = [...kept].find((i) => from[i] === 0)!;
    const shape = this.facingAs(shells[0]!, pieces[first]!);
    return { shape, tags: this.renamed(shape, [base, other]), rims: this.rimsOf(shape, rims, 1e-5) };
  }

  /**
   * A sheet with the selected edges between its faces rounded. A ball of radius r rolled along each chain, on the side
   * where its two faces meet at less than a flat angle, touches each face along a line; the faces are cut back to those
   * lines along their normals, as trim cuts, and a strip blended tangent to both fills the gap.
   */
  filletSheet(s: SurfaceOp, base: SurfaceFaces, rims: Array<{ s: ShapeHandle; name: string }>): SurfaceFaces {
    const k = this.k, { edges: sel, r } = s.filletBy!, where: Where = { op: "fillet", src: s.src }, name = s.name ?? "fillet";
    const fail = (msg: string, hint: string): never => {
      throw new CadError("BAD_SURFACE", msg, s.src, hint);
    };
    const faces = this.faces(base.shape), chosen = this.selectEdges(where, base.shape, base, sel);
    const besideOf = (e: ShapeHandle) => faces.filter((f) => k.getSubShapes(f, "edge").some((x) => k.isSame(x, e)));
    const onFace = (f: ShapeHandle, p: Vec3) => tuple(k.projectPointOnFace(f, vec(p)));
    const ribbons: Array<{ s: ShapeHandle; chain: number; side: 0 | 1; faces: ShapeHandle[] }> = [];
    const chains = this.chainsOf(where, chosen);
    chains.forEach(({ track, edges }, ci) => {
      const count = Math.min(64, Math.max(12, Math.ceil(track.length / r)));
      type Contact = { q: Vec3; n: Vec3; f: ShapeHandle };
      const found: Array<[Contact, Contact] | { miss: Vec3 }> = [];
      for (let i = 0; i <= count; i++) {
        const t = track.closed && i === count ? 0 : (track.length * i) / count, p = track.at(t), T = track.tangent(t);
        const pair = besideOf(edges[track.edgeAt(t)]!);
        if (pair.length !== 2) fail(`an edge at [${p.map(round)}] has ${pair.length} faces beside it`, "fillet rounds edges between two faces of a sheet.");
        // Into each face, square to the edge: the way that stays on the face, which ends at the edge.
        const into = (f: ShapeHandle) => {
          // Far enough out that the face's curve does not hide which way it lies, close enough to stay on it.
          const d = norm(cross(T, this.normalAt(f, p))), e = Math.min(1, r / 2);
          const off = (q: number) => k.distanceBetween(f, k.makeVertex(...add(p, scale(d, q))));
          return off(e) < off(-e) ? d : scale(d, -1);
        };
        // The ball sits in the wedge between the faces, under a flat angle, along its middle. Each face's normal is
        // taken toward it, whichever way the face is turned.
        const [d0, d1] = [into(pair[0]!), into(pair[1]!)], mid = add(d0, d1);
        if (Math.hypot(...mid) < 0.02) fail(`the faces meet nearly flat at [${p.map(round)}], so there is no corner to round`, "Fillet edges where the faces meet at an angle.");
        const b = norm(mid);
        // The faces keep their sides along the chain: the first lies on the same side of the wedge's middle throughout.
        const [f1, f2] = (dot(d0, cross(b, T)) > 0 ? pair : [pair[1]!, pair[0]!]) as [ShapeHandle, ShapeHandle];
        const toward = (f: ShapeHandle) => (dot(this.normalAt(f, p), b) > 0 ? 1 : -1), s1 = toward(f1), s2 = toward(f2);
        const n1 = (q: Vec3) => scale(this.normalAt(f1, q), s1), n2 = (q: Vec3) => scale(this.normalAt(f2, q), s2);
        // The ball's center: r from both faces, in the plane square to the edge. Each step puts it r off both faces'
        // tangent planes at their points nearest it, which meets at once for planes and in a few steps for curved faces.
        // It starts on the wedge's middle, as for two planes.
        const half = Math.acos(Math.min(1, Math.max(-1, dot(d0, d1)))) / 2;
        let c = add(p, scale(b, r / Math.max(Math.sin(half), 0.05)));
        let q1 = p, q2 = p, gap = Infinity;
        for (let it = 0; it < 30 && gap > 1e-7; it++) {
          q1 = onFace(f1, c);
          q2 = onFace(f2, c);
          const m1 = n1(q1), m2 = n2(q2);
          gap = Math.abs(dot(sub(c, q1), m1) - r) + Math.abs(dot(sub(c, q2), m2) - r) + Math.hypot(...sub(sub(c, q1), scale(m1, dot(sub(c, q1), m1))));
          // Rows m1, m2, T against r + m1.q1, r + m2.q2, T.p, by Cramer's rule.
          const rhs = [r + dot(m1, q1), r + dot(m2, q2), dot(T, p)], det = dot(m1, cross(m2, T));
          if (Math.abs(det) < 1e-9) break;
          c = scale(add(add(scale(cross(m2, T), rhs[0]!), scale(cross(T, m1), rhs[1]!)), scale(cross(m1, m2), rhs[2]!)), 1 / det);
        }
        if (gap > 1e-4 || Math.hypot(...sub(q1, p)) < 1e-6 || Math.hypot(...sub(q2, p)) < 1e-6) {
          found.push({ miss: p });
          continue;
        }
        found.push([{ q: q1, n: n1(q1), f: f1 }, { q: q2, n: n2(q2), f: f2 }]);
      }
      // Near an open chain's ends the ball can reach past where a face's surface ends, and is left out there: the lines
      // are carried on past the ends anyway. Anywhere else it does not fit.
      const fits = (x: (typeof found)[number]): x is [Contact, Contact] => !("miss" in x);
      const [lo, hi] = track.closed ? [0, found.length - 1] : [found.findIndex(fits), found.findLastIndex(fits)];
      const miss = found.slice(Math.max(lo, 0), hi + 1).find((x) => !fits(x)) ?? (hi - lo < 2 ? found[0] : undefined);
      if (miss) {
        const p = "miss" in miss ? miss.miss : track.at(0);
        fail(`a ball of radius ${r} does not fit between the faces at [${p.map(round)}]`, "Use a smaller radius, or round faces wider than the fillet.");
      }
      const contacts = found.slice(lo, hi + 1).filter(fits);
      // Each side's ribbon passes along the normal through its contacts, and runs on past an open chain's ends so it
      // cuts its face clean through.
      for (const side of [0, 1] as const) {
        const line = contacts.map((x) => x[side]);
        if (!track.closed) {
          // A contact line stops short of where the chain meets the sheet's edge, so it is carried on straight until
          // it is well off its face.
          // It walks on along the face's surface: past the face's edge, or where the surface itself ends, it is done.
          const ext = (a: typeof line[number], b: typeof line[number]) => {
            let at = a.q, d = norm(sub(a.q, b.q));
            for (let i = 0; i < 80; i++) {
              const raw = add(at, scale(d, r / 2)), q = onFace(a.f, raw);
              // The normal there, turned the way the contacts' are.
              const along = (x: Vec3) => {
                const n = this.normalAt(a.f, x);
                return dot(n, a.n) < 0 ? scale(n, -1) : n;
              };
              if (Math.hypot(...sub(raw, q)) > r / 4) return { ...a, q: raw, n: along(at) };
              if (k.distanceBetween(a.f, k.makeVertex(...q)) > 1e-6) return { ...a, q, n: along(q) };
              d = norm(sub(q, at));
              at = q;
            }
            return fail(`the fillet's edge at [${a.q.map(round)}] does not leave its face`, "Fillet an edge that runs to the sheet's edges.");
          };
          line.unshift(ext(line[0]!, line[1]!));
          line.push(ext(line.at(-1)!, line.at(-2)!));
        }
        const h = r / 2;
        const wires = line.map(({ q, n }) => k.makeWire([k.makeLineEdge(vec(sub(q, scale(n, h))), vec(add(q, scale(n, h))))]));
        ribbons.push({ s: k.loft(wires, false, false), chain: ci, side, faces: [...new Set(contacts.map((x) => x[side].f))] });
      }
    });
    // Each ribbon cuts only the faces on its own side: near a chain's end one can reach across to the other side's.
    const cutBy = new Map<number, ShapeHandle[]>();
    for (const x of ribbons) for (const f of x.faces) cutBy.set(this.hash(f), [...(cutBy.get(this.hash(f)) ?? []), x.s]);
    const pieces = faces.flatMap((f) => {
      const tools = cutBy.get(this.hash(f));
      return tools ? this.faces(k.split(f, tools)) : [f];
    });
    const tol = 1e-5, midOf = (e: ShapeHandle) => {
      const { first, last } = k.curveParameters(e);
      return k.makeVertex(...tuple(k.curvePointAtParam(e, (first + last) / 2)));
    };
    const byEdge = new Map<number, { e: ShapeHandle; at: number[] }>();
    pieces.forEach((f, i) => {
      for (const e of k.getSubShapes(f, "edge")) {
        const h = this.hash(e), x = byEdge.get(h);
        if (x) x.at.push(i);
        else byEdge.set(h, { e, at: [i] });
      }
    });
    const ribbonOf = new Map<number, number>();
    for (const [h, { e }] of byEdge) {
      if (k.curveLength(e) < 1e-7) continue;
      const m = midOf(e), i = ribbons.findIndex((x) => k.distanceBetween(x.s, m) < tol);
      if (i >= 0) ribbonOf.set(h, i);
    }
    // The strip between the ribbons holds the rounded edges; it is what goes.
    const gone = new Set<number>(), todo: number[] = [];
    for (const { e, at } of byEdge.values()) {
      if (k.curveLength(e) < 1e-7) continue;
      const m = midOf(e);
      if (chosen.some((c) => k.distanceBetween(c, m) < tol)) todo.push(...at);
    }
    while (todo.length) {
      const i = todo.pop()!;
      if (gone.has(i)) continue;
      gone.add(i);
      for (const e of k.getSubShapes(pieces[i]!, "edge")) if (!ribbonOf.has(this.hash(e))) todo.push(...byEdge.get(this.hash(e))!.at);
    }
    const left = pieces.filter((_, i) => !gone.has(i));
    if (!left.length) fail("the fillet would remove the whole sheet", "Use a smaller radius.");
    // The edges each ribbon left on the kept side, as the strip's sections.
    const strips: ShapeHandle[] = [];
    chains.forEach((_, ci) => {
      const sides = ([0, 1] as const).map((side) => {
        const edges = [...byEdge].filter(([h, { at }]) => {
          const i = ribbonOf.get(h);
          return i !== undefined && ribbons[i]!.chain === ci && ribbons[i]!.side === side && at.some((x) => gone.has(x)) && at.some((x) => !gone.has(x));
        }).map(([, { e }]) => e);
        // Each face was cut on its own, so where the cut crosses from one face to the next its ends can part a little.
        const found = this.chainsOf(where, edges, FIT);
        if (found.length !== 1) fail(`the fillet's edge on one face makes ${found.length} chains`, "Use a smaller radius, or round an edge that runs between the same two faces.");
        return found[0]!;
      });
      const [a, b] = sides as [typeof sides[0], typeof sides[0]];
      // The second section runs the way the first does.
      const flip = Math.hypot(...sub(b.track.at(0), a.track.at(0))) > Math.hypot(...sub(b.track.at(b.track.length), a.track.at(0)));
      const bTrack = flip ? this.track3d([...b.chain].reverse().map((c) => ({ e: c.e, back: !c.back })), b.closed) : b.track;
      const bEdges = flip ? [...b.edges].reverse() : b.edges;
      const support = (track: Track, edges: ShapeHandle[]) => this.supportAlong(track, edges, left, (n) =>
        fail(`the fillet's edge has ${n || "no"} faces beside it`, "Use a smaller radius."));
      const net = blendSections([a.track, bTrack], [], { start: support(a.track, a.edges), end: support(bTrack, bEdges) },
        (msg, hint) => fail(`the fillet's strip: ${msg}`, hint));
      const [u, v] = this.netKnots(net);
      strips.push(k.nurbsSurface({
        degreeU: net.degree[0], degreeV: net.degree[1], poles: net.net.map((row) => row.map(vec)),
        knotsU: u.knots, knotsV: v.knots, multiplicitiesU: u.mults, multiplicitiesV: v.mults,
      }));
    });
    // The strip is fitted, so it misses the edges it leaves by up to FIT.
    const shells = this.sewn([...left, ...strips], 10 * FIT);
    if (shells.length !== 1) fail("the fillet does not join the sheet into one", "Use a smaller radius.");
    const shape = this.facingAs(shells[0]!, left[0]!);
    const kept: SurfaceFaces = { shape: k.makeCompound(left), tags: this.renamed(k.makeCompound(left), [base]), rims: new Map() };
    const strip: SurfaceFaces = { shape: k.makeCompound(strips), tags: new Map(strips.map((f) => [this.hash(f), { name }])), rims: new Map() };
    return { shape, tags: this.renamed(shape, [kept, strip]), rims: this.rimsOf(shape, rims, 1e-5) };
  }

  /** The surfaces a surface is made from, itself if it is not a cut or union. */
  leaves(s: Surface): Surface[] {
    return s instanceof SurfaceOp ? [s.base, ...s.with].flatMap((x) => (x instanceof Surface ? this.leaves(x) : [])) : [s];
  }

  /** A face over a whole NURBS surface, which is clamped, so it runs from corner to corner. */
  netFace(surface: Surface): ShapeHandle {
    const s = this.netOf(surface), [u, v] = this.netKnots(s);
    return this.k.nurbsSurface({
      degreeU: s.degree[0], degreeV: s.degree[1], poles: s.net.map((r) => r.map(vec)), ...(s.weights && { weights: s.weights }),
      knotsU: u.knots, knotsV: v.knots, multiplicitiesU: u.mults, multiplicitiesV: v.mults,
    });
  }

  /** A net's knots along u and v, each once beside its multiplicity. */
  netKnots(s: Net) {
    const knots = (count: number, degree: number) => {
      const spans = count - degree;
      return { knots: Array.from({ length: spans + 1 }, (_, i) => i / spans), mults: Array.from({ length: spans + 1 }, (_, i) => (i === 0 || i === spans ? degree + 1 : 1)) };
    };
    const own = (flat: number[]) => {
      const each = [...new Set(flat)];
      return { knots: each, mults: each.map((t) => flat.filter((x) => x === t).length) };
    };
    return s.knots
      ? [own(s.knots[0]), own(s.knots[1])] as const
      : [knots(s.net.length, s.degree[0]), knots(s.net[0]!.length, s.degree[1])] as const;
  }

  /** A surface's sharpest crease: between its faces, at a point on a rail revolve's axis, or at a kink inside a net. */
  sharpest(surface: Surface): Crease {
    const k = this.k, shape = this.surfaceShape(surface);
    let worst: Crease = { angle: 0, at: [0, 0, 0] };
    const meet = (a: Vec3, b: Vec3, at: Vec3) => {
      const angle = Math.atan2(Math.hypot(...cross(a, b)), dot(a, b)) / DEG;
      if (angle > worst.angle) worst = { angle, at };
    };
    if (!(surface instanceof NetSurface || surface instanceof MultiSection)) {
      // Creases inside the surfaces it is made from count where they are still part of it.
      const op = surface instanceof SurfaceOp;
      for (const leaf of this.leaves(surface)) {
        const inside = leaf instanceof RailRevolveSurface ? this.railSheet(leaf).tips : this.netCreases(leaf);
        for (const c of inside) if (c.angle > worst.angle && (!op || k.distanceBetween(shape, k.makeVertex(...c.at)) < 1e-6)) worst = c;
      }
      const edges = new Map<number, { e: ShapeHandle; faces: ShapeHandle[] }>();
      for (const f of this.faces(shape)) {
        for (const e of k.getSubShapes(f, "edge")) {
          const h = this.hash(e), known = edges.get(h);
          if (known) known.faces.push(f);
          else edges.set(h, { e, faces: [f] });
        }
      }
      for (const { e, faces: [a, b] } of edges.values()) {
        if (a === undefined || b === undefined || k.curveLength(e) < 1e-7) continue;
        const { first, last } = k.curveParameters(e);
        for (let i = 0; i < 8; i++) {
          const at = tuple(k.curvePointAtParam(e, first + ((last - first) * (i + 0.5)) / 8));
          meet(this.normalAt(a, at), this.normalAt(b, at), at);
        }
      }
      // A rail in one piece makes faces that meet themselves at a seam.
      for (const f of this.faces(shape)) {
        if (k.surfaceType(f) === "plane") continue;
        const { uMin, uMax, vMin, vMax } = k.uvBounds(f);
        for (let i = 0; i < 8; i++) {
          const v = vMin + ((vMax - vMin) * (i + 0.5)) / 8;
          const [p, q] = [uMin, uMax].map((u) => tuple(k.pointOnSurface(f, u, v))) as [Vec3, Vec3];
          if (Math.hypot(...add(p, scale(q, -1))) < 1e-6) meet(tuple(k.surfaceNormal(f, uMin, v)), tuple(k.surfaceNormal(f, uMax, v)), p);
        }
      }
      return worst;
    }
    return this.netCreases(surface).reduce((a, b) => (b.angle > a.angle ? b : a), worst);
  }

  /** The bends at a net's knots that can hold a kink. */
  netCreases(surface: Surface): Crease[] {
    const k = this.k, shape = this.netFace(surface), out: Crease[] = [];
    const meet = (a: Vec3, b: Vec3, at: Vec3) => out.push({ angle: Math.atan2(Math.hypot(...cross(a, b)), dot(a, b)) / DEG, at });
    const s = this.netOf(surface), counts = [s.net.length, s.net[0]!.length];
    this.netKnots(s).forEach(({ knots, mults }, d) => {
      const n = 4 * counts[1 - d]!;
      for (let i = 1; i < knots.length - 1; i++) {
        // Only a knot repeated as often as the degree can hold a kink.
        if (mults[i]! < s.degree[d]!) continue;
        for (let j = 0; j < n; j++) {
          const uv = (t: number): [number, number] => (d === 0 ? [t, (j + 0.5) / n] : [(j + 0.5) / n, t]);
          const [a, b] = [-1e-6, 1e-6].map((x) => tuple(k.surfaceNormal(shape, ...uv(knots[i]! + x)))) as [Vec3, Vec3];
          meet(a, b, tuple(k.pointOnSurface(shape, ...uv(knots[i]!))));
        }
      }
    });
    return out;
  }

  /** Thickening has no history, so faces are named by where they lie: the surface, the far skin, and a wall per net edge. */
  thicken(n: Solid, s: Surface, thickness: number): Evaluated {
    const k = this.k, f = this.surfaceShape(s);
    // Past a crease the offset faces part or cross, which the kernel fills or trims only sometimes.
    const crease = this.sharpest(s);
    if (crease.angle > SMOOTH) {
      throw new CadError("BAD_SURFACE", `the surface is not smooth: it bends ${Math.round(crease.angle * 100) / 100} degrees at [${crease.at.map(round).join(", ")}]`, n.src,
        s instanceof RailRevolveSurface
          ? "thicken needs a smooth surface. round() the corners of the section and the rail, keep splines tangent to their neighbors, and end a section on the axis square to it, such as with a spline whose end is [-1, 0]."
          : "thicken needs a smooth surface. Use degree 2 or more where the net bends.");
    }
    const bend = this.tightest(f, thickness);
    if (bend && bend.radius <= Math.abs(thickness)) {
      throw new CadError("BAD_SHAPE", `the surface bends tighter than the thickness: radius ${round(bend.radius)} at [${bend.at.map(round).join(", ")}]`, n.src,
        "Its far side would fold over itself there. Use a smaller thickness, or a gentler surface there.");
    }
    let shape: ShapeHandle;
    try {
      shape = k.thicken(f, thickness, 1e-6);
    } catch {
      shape = f;
    }
    this.sound(n, shape, "The thickness may be more than the surface's tightest bend, against the normal for a negative thickness. Use a smaller thickness or a gentler surface.");
    if (s instanceof RailRevolveSurface) return this.withoutOffsets(n, this.tagSheet(n, shape, s, thickness), thickness);
    if (s instanceof SurfaceOp) return this.withoutOffsets(n, this.tagShell(n, shape, s, thickness), thickness);
    const at = (u: number, v: number) => k.makeVertex(...tuple(k.pointOnSurface(f, u, v)));
    const walls: Array<[string, ShapeHandle]> = [["u0", at(0, 0.5)], ["u1", at(1, 0.5)], ["v0", at(0.5, 0)], ["v1", at(0.5, 1)]];
    const own = thickness > 0 ? "bottom" : "top", far = thickness > 0 ? "top" : "bottom";
    const tags = new Map<number, Tag>();
    const faces = this.faces(shape);
    // The skins are the two largest faces; the surface's own one passes through its middle.
    const skins = [...faces].sort((a, b) => k.getSurfaceArea(b) - k.getSurfaceArea(a)).slice(0, 2);
    const middle = at(0.5, 0.5);
    const [mine] = [...skins].sort((a, b) => k.distanceBetween(a, middle) - k.distanceBetween(b, middle));
    for (const face of faces) {
      let name: string;
      if (skins.includes(face)) name = face === mine ? own : far;
      else name = walls.reduce((a, b) => (k.distanceBetween(face, b[1]) < k.distanceBetween(face, a[1]) ? b : a))[0];
      tags.set(this.hash(face), { name: `${n.name}.${name}`, node: n });
    }
    return this.withoutOffsets(n, { shape, tags }, thickness);
  }

  /**
   * A thickened solid's faces with its far side made light: each offset face fitted as a bicubic net on its own face's
   * knots, each curved edge of the far side interpolated as a cubic, and each wall from a curved edge ruled again
   * between its two long edges. The kernel's own conversion gives degree 14 and hundreds of poles, which slows every
   * later boolean. Undefined where a face cannot be fitted.
   */
  lightFarSide(shape: ShapeHandle, thickness: number): ShapeHandle[] | undefined {
    const k = this.k, faces = this.faces(shape), tol = FIT, t = Math.abs(thickness), len = (a: Vec3) => Math.hypot(...a);
    const isFar = faces.map((f) => k.surfaceType(f) === "offset");
    const edgesOf = (f: ShapeHandle) => k.getSubShapes(f, "edge").filter((x) => k.curveLength(x) > 1e-7);
    const farEdges = new Set(faces.flatMap((f, i) => (isFar[i] ? edgesOf(f).map((x) => this.hash(x)) : [])));
    const own = faces.filter((f, i) => !isFar[i] && k.surfaceType(f) === "bspline" && edgesOf(f).every((x) => !farEdges.has(this.hash(x))));
    const rebuilt = new Map<number, ShapeHandle>(), points: Vec3[] = [];
    /** The index of the shared point within 0.001 of p, added when there is none. */
    const key = (p: Vec3) => {
      const i = points.findIndex((c) => len(sub(c, p)) < 1e-3);
      return i >= 0 ? i : points.push(p) - 1;
    };
    // An edge's end as the index of its vertex, which the edges beside it share, though their curves can end apart by
    // the vertex's tolerance, past 0.001 on an offset.
    const vertexIndex = new Map<number, number>();
    const endKey = (x: ShapeHandle, p: Vec3) => {
      const v = k.getSubShapes(x, "vertex").reduce((a, b) => (len(sub(tuple(k.vertexPosition(b)), p)) < len(sub(tuple(k.vertexPosition(a)), p)) ? b : a));
      const h = this.hash(v);
      let i = vertexIndex.get(h);
      if (i === undefined) vertexIndex.set(h, (i = points.push(tuple(k.vertexPosition(v))) - 1));
      return i;
    };
    const sample = (x: ShapeHandle, count: number) => {
      const { first, last } = k.curveParameters(x);
      return Array.from({ length: count + 1 }, (_, i) => tuple(k.curvePointAtParam(x, first + ((last - first) * i) / count)));
    };
    const light = (x: ShapeHandle) => {
      const h = this.hash(x);
      if (["line", "circle"].includes(k.curveType(x))) return x;
      let made = rebuilt.get(h);
      if (made) return made;
      const closed = k.curveIsClosed(x);
      // Its ends are shared with the edges beside it, exactly: the kernel's vertices can be apart by their tolerance.
      const snap = (p: Vec3) => points[key(p)]!;
      if (!closed) {
        const { first, last } = k.curveParameters(x), at = (q: number) => tuple(k.curvePointAtParam(x, first + (last - first) * q));
        const a = points[endKey(x, at(0))]!, b = points[endKey(x, at(1))]!;
        const c = fitCurve((q) => (q === 0 ? a : q === 1 ? b : at(q)), tol);
        if (!c) return undefined;
        const each = c.knots.filter((q, i) => !i || q !== c.knots[i - 1]);
        made = k.makeBSplineEdge(c.poles.flat(), [], each, each.map((q) => c.knots.filter((y) => y === q).length), 3);
        rebuilt.set(h, made);
        return made;
      }
      for (let count = 16; count <= 2048; count *= 2) {
        const pts = sample(x, count);
        pts[0] = snap(pts[0]!);
        pts[count] = snap(pts[count]!);
        made = closed ? k.interpolatePoints(pts.slice(0, -1).map(vec), true) : k.interpolatePoints(pts.map(vec));
        const mids = sample(x, 2 * count).filter((_, i) => i % 2 === 1);
        if (mids.every((p) => k.distanceBetween(k.makeVertex(...p), made!) < tol / 2)) break;
        if (count === 2048) return undefined;
      }
      rebuilt.set(h, made!);
      return made!;
    };
    /** Face f's wires with light edges, in order and each the way f uses it, bounding the surface of on. */
    const onSurface = (on: ShapeHandle, f: ShapeHandle) => {
      const wire = (w: ShapeHandle) => {
        // Each edge the way the face runs it, from end to end.
        const runs = k.iterShapes(w).filter((x) => k.curveLength(x) > 1e-7).map((x) => {
          const lit = light(x);
          if (!lit) throw new Error("an edge could not be fitted");
          const edge = k.shapeOrientation(x) === "reversed" ? k.reverseShape(lit) : lit;
          const { first, last } = k.curveParameters(lit);
          let [a, b] = [first, last].map((q) => endKey(x, tuple(k.curvePointAtParam(lit, q))));
          if (k.shapeOrientation(x) === "reversed") [a, b] = [b, a];
          return { edge, a: a!, b: b! };
        });
        // The kernel keeps a wire's edges in no set order, and makeWire takes them one after another, so they are chained
        // into one loop: a walk that, stuck, splices in the loops it skipped.
        const unused = new Set(runs.map((_, i) => i)), loop: number[] = [], stack: number[] = [];
        let at = runs[0]!.a;
        for (;;) {
          const next = [...unused].find((i) => runs[i]!.a === at);
          if (next !== undefined) {
            unused.delete(next);
            stack.push(next);
            at = runs[next]!.b;
          } else if (stack.length) {
            const done = stack.pop()!;
            loop.push(done);
            at = runs[done]!.a;
          } else break;
        }
        if (unused.size) throw new Error("a wire does not close");
        return k.makeWire(loop.reverse().map((i) => runs[i]!.edge));
      };
      const outer = k.outerWire(f);
      const holes = k.getSubShapes(f, "wire").filter((w) => !k.isSame(w, outer)).map(wire);
      const made = k.makeFaceOnSurface(on, wire(outer));
      // The light edges have no curves on the new surface yet; fixing adds them.
      // A hole needs its curves on the surface before the kernel can place it.
      return holes.length ? k.fixShape(k.addHolesInFace(k.fixShape(made), holes.map((h) => k.fixWireOnFace(h, made, FIT)))) : k.fixShape(made);
    };
    // A plane with another plane the thickness away and parallel to it is a skin, not a wall.
    const planes = faces.flatMap((f) => {
      if (k.surfaceType(f) !== "plane") return [];
      const b = k.uvBounds(f), u = (b.uMin + b.uMax) / 2, v = (b.vMin + b.vMax) / 2;
      return [{ f, p: tuple(k.pointOnSurface(f, u, v)), n: norm(tuple(k.surfaceNormal(f, u, v))) }];
    });
    const flatSkin = (f: ShapeHandle) => {
      const a = planes.find((x) => x.f === f);
      return !!a && planes.some((b) => b !== a && Math.abs(dot(a.n, b.n)) > 1 - 1e-9 && Math.abs(Math.abs(dot(sub(b.p, a.p), a.n)) - t) < 1e-6);
    };
    const out: ShapeHandle[] = [];
    for (const [i, f] of faces.entries()) {
      if (isFar[i]) {
        const b = k.uvBounds(f);
        const at = (u: number, v: number) => tuple(k.pointOnSurface(f, b.uMin + (b.uMax - b.uMin) * u, b.vMin + (b.vMax - b.vMin) * v));
        // The face it is offset from: one whose points at the same parameters are all the thickness away.
        const probes: Array<[number, number]> = [[0.3, 0.4], [0.6, 0.7], [0.5, 0.2]];
        const base = own.find((o) => probes.every(([u, v]) => {
          const ob = k.uvBounds(o), uu = b.uMin + (b.uMax - b.uMin) * u, vv = b.vMin + (b.vMax - b.vMin) * v;
          if (uu < ob.uMin - 1e-9 || uu > ob.uMax + 1e-9 || vv < ob.vMin - 1e-9 || vv > ob.vMax + 1e-9) return false;
          return Math.abs(len(sub(tuple(k.pointOnSurface(o, uu, vv)), at(u, v))) - t) < 1e-6;
        }));
        if (!base) return undefined;
        const data = k.surfaceData(base);
        if (data.kind !== "bspline") return undefined;
        // An offset's curvature jumps at every knot of its base, even where the base's does not, so each is doubled.
        const breaks = (knots: number[], lo: number, hi: number) =>
          knots.flatMap((x) => (x > lo && x < hi ? [{ t: (x - lo) / (hi - lo), twice: true }] : []));
        const fit = fitGrid(at, breaks(data.bspline.knotsU, b.uMin, b.uMax), breaks(data.bspline.knotsV, b.vMin, b.vMax), tol);
        if (!fit) return undefined;
        const spread = (ks: number[], lo: number, hi: number) => {
          const each = ks.filter((x, q) => !q || x !== ks[q - 1]);
          return { knots: each.map((x) => lo + (hi - lo) * x), mults: each.map((x) => ks.filter((y) => y === x).length) };
        };
        const [u, v] = [spread(fit.knots[0], b.uMin, b.uMax), spread(fit.knots[1], b.vMin, b.vMax)];
        const surf = k.nurbsSurface({
          degreeU: 3, degreeV: 3, poles: fit.net.map((r) => r.map((p) => vec(p))),
          knotsU: u.knots, knotsV: v.knots, multiplicitiesU: u.mults, multiplicitiesV: v.mults,
        });
        out.push(onSurface(surf, f));
        continue;
      }
      // A wall from a curved far edge, ruled again between that edge and the long edge across from it.
      const es = edgesOf(f), far = es.find((x) => farEdges.has(this.hash(x)) && !["line", "circle"].includes(k.curveType(x)));
      if (!far) {
        out.push(f);
        continue;
      }
      if (flatSkin(f)) {
        // The far side of a flat face, which the kernel keeps a plane: the same plane inside the light edges.
        out.push(onSurface(f, f));
        continue;
      }
      const nears = es.filter((x) => !farEdges.has(this.hash(x)));
      if (!nears.length) {
        // A far face the kernel kept exact, such as a plane: the same surface inside the light edges.
        out.push(onSurface(f, f));
        continue;
      }
      // Across from the far edge: the side edges each share an end with it.
      const endKeys = (x: ShapeHandle) => [k.curveParameters(x).first, k.curveParameters(x).last].map((q) => endKey(x, tuple(k.curvePointAtParam(x, q))));
      const farKeys = endKeys(far), near = nears.find((x) => endKeys(x).every((q) => !farKeys.includes(q)));
      if (!near) return undefined;
      const lit = light(far);
      if (!lit) return undefined;
      // Paired end to end the shorter way round, which holds for an edge shorter than the thickness too. The kernel's
      // loft guesses by the nearest end alone, so the wall is ruled here: straight across, from point to point at the same share of each edge.
      const endsOf = (x: ShapeHandle) => [k.curveParameters(x).first, k.curveParameters(x).last].map((q) => tuple(k.curvePointAtParam(x, q))) as [Vec3, Vec3];
      const [n0, n1] = endsOf(near), [f0, f1] = endsOf(lit), flip = len(sub(f1, n0)) + len(sub(f0, n1)) < len(sub(f0, n0)) + len(sub(f1, n1));
      const along = (x: ShapeHandle, q: number) => {
        const { first, last } = k.curveParameters(x);
        return tuple(k.curvePointAtParam(x, first + (last - first) * q));
      };
      const wall = fitGrid((u, v) => {
        const a = along(near, u), b = along(lit, flip ? 1 - u : u);
        return [a[0] + (b[0] - a[0]) * v, a[1] + (b[1] - a[1]) * v, a[2] + (b[2] - a[2]) * v];
      }, [], [], tol / 4);
      if (!wall) return undefined;
      const spread = (ks: number[]) => {
        const each = ks.filter((x, q) => !q || x !== ks[q - 1]);
        return { knots: each, mults: each.map((x) => ks.filter((y) => y === x).length) };
      };
      const [wu, wv] = [spread(wall.knots[0]), spread(wall.knots[1])];
      out.push(k.nurbsSurface({
        degreeU: 3, degreeV: 3, poles: wall.net.map((r) => r.map((p) => vec(p))),
        knotsU: wu.knots, knotsV: wv.knots, multiplicitiesU: wu.mults, multiplicitiesV: wv.mults,
      }));
    }
    return out;
  }

  /**
   * The same solid with its offset faces as NURBS, because the kernel mismeasures an offset of a spline with many
   * spans, by a quarter of the volume or more. The kernel fits them, and turns planes into NURBS too, so those are
   * made again as planes on the same edges.
   */
  withoutOffsets(n: Solid, e: Evaluated, thickness: number): Evaluated {
    const k = this.k, before = this.faces(e.shape);
    if (before.every((f) => k.surfaceType(f) !== "offset")) return e;
    const solidOf = (faces: ShapeHandle[], tolerance = 1e-6) => {
      const sewn = k.sewAndSolidify(faces, tolerance);
      const shape = meshVolume(k, sewn) < 0 ? k.makeSolid(k.reverseShape(k.getSubShapes(sewn, "shell")[0]!)) : sewn;
      // Converting can leave the edge of no length at a dome's top invalid.
      return k.isValid(shape) ? shape : k.fixShape(shape);
    };
    let shape: ShapeHandle | undefined;
    try {
      const light = this.lightFarSide(e.shape, thickness);
      // The light edges end where the kernel's did, within its edge tolerance.
      if (light) shape = solidOf(light, FIT);
      if (shape && (!k.isValid(shape) || k.getSubShapes(shape, "solid").length !== 1 || this.faces(shape).length !== before.length)) shape = undefined;
    } catch {
      shape = undefined;
    }
    // Else the kernel's own conversion, heavy but sure.
    if (!shape) {
      const after = this.faces(k.generalTransform(e.shape, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]));
      if (before.length !== after.length) throw new Error(`the converted solid has ${after.length} faces, not ${before.length}`);
      shape = solidOf(after.map((f, i) => {
        if (k.surfaceType(before[i]!) !== "plane") return f;
        const outer = k.outerWire(f), holes = k.getSubShapes(f, "wire").filter((w) => !k.isSame(w, outer));
        const flat = k.makeFaceOnSurface(before[i]!, outer);
        return holes.length ? k.addHolesInFace(flat, holes) : flat;
      }));
    }
    this.sound(n, shape, "The kernel could not turn the far side into NURBS. Use a smaller thickness or a gentler surface.");
    // Sewing can reorder the faces, so each is found by its box, which a face keeps within the fit; where two boxes are
    // that alike, by a point inside it: among the faces whose box holds the point, the nearest, since an exact distance
    // to a spline face is slow.
    const boxes = before.map((f) => k.getBoundingBox(f)), pad = 1e-3;
    const apart = (a: typeof boxes[number], b: typeof boxes[number]) =>
      Math.max(...(["xmin", "ymin", "zmin", "xmax", "ymax", "zmax"] as const).map((c) => Math.abs(a[c] - b[c])));
    const tags = new Map<number, Tag>();
    for (const f of this.faces(shape)) {
      const box = k.getBoundingBox(f), ranked = boxes.map((b, i) => ({ i, d: apart(box, b) })).sort((a, b) => a.d - b.d);
      if (ranked[0]!.d < 10 * FIT && (ranked.length === 1 || ranked[1]!.d > 100 * FIT)) {
        tags.set(this.hash(f), e.tags.get(this.hash(before[ranked[0]!.i]!))!);
        continue;
      }
      const p = this.pointOn(f), at = k.makeVertex(...p);
      const near = before.filter((_, i) => {
        const b = boxes[i]!;
        return p[0] > b.xmin - pad && p[0] < b.xmax + pad && p[1] > b.ymin - pad && p[1] < b.ymax + pad && p[2] > b.zmin - pad && p[2] < b.zmax + pad;
      });
      const from = (near.length ? near : before).map((x) => ({ x, d: near.length === 1 ? 0 : k.distanceBetween(x, at) })).reduce((a, b) => (b.d < a.d ? b : a)).x;
      tags.set(this.hash(f), e.tags.get(this.hash(from))!);
    }
    return { shape, tags };
  }

  /**
   * Names a thickened rail revolve. Its own faces are still in the solid; a wall shares an edge with one of them, and
   * any other face is on the far side, over the section segment nearest it.
   */
  tagSheet(n: Solid, shape: ShapeHandle, s: RailRevolveSurface, thickness: number): Evaluated {
    const k = this.k, sheet = this.railSheet(s), { curve } = s.section;
    const own = thickness > 0 ? "bottom" : "top", far = thickness > 0 ? "top" : "bottom";
    const mine = this.faces(sheet.shape);
    const edgesOf = (f: ShapeHandle) => k.getSubShapes(f, "edge").filter((e) => k.curveLength(e) > 1e-7);
    const edges = new Set(mine.flatMap(edgesOf).map((e) => this.hash(e)));
    const skin = (side: string, seg: number) => {
      const name = curve[seg]!.name;
      return name !== undefined ? `${side}.${name}` : curve.length > 1 ? `${side}[${seg}]` : side;
    };
    const tags = new Map<number, Tag>();
    for (const face of this.faces(shape)) {
      const h = this.hash(face), seg = sheet.segOf.get(h);
      const shared = edgesOf(face).find((e) => edges.has(this.hash(e)));
      let name: string;
      if (seg !== undefined) name = skin(own, seg);
      else if (shared !== undefined) {
        const { first, last } = k.curveParameters(shared);
        const at = k.makeVertex(...tuple(k.curvePointAtParam(shared, (first + last) / 2)));
        name = k.distanceBetween(sheet.start, at) < k.distanceBetween(sheet.end, at) ? "start" : "end";
      } else {
        const at = k.makeVertex(...this.pointOn(face));
        const near = mine.reduce((a, b) => (k.distanceBetween(b, at) < k.distanceBetween(a, at) ? b : a));
        name = skin(far, sheet.segOf.get(this.hash(near))!);
      }
      tags.set(h, { name: `${n.name}.${name}`, node: n });
    }
    return { shape, tags };
  }

  /** The tightest bend, sampled on each face, whose center is on the side the thickness goes. */
  tightest(shape: ShapeHandle, thickness: number): { radius: number; at: Vec3 } | undefined {
    const key = `${this.hash(shape)}:${Math.sign(thickness)}`;
    if (!this.bends.has(key)) this.bends.set(key, this.findTightest(shape, thickness));
    return this.bends.get(key);
  }
  findTightest(shape: ShapeHandle, thickness: number): { radius: number; at: Vec3 } | undefined {
    const k = this.k, N = 32;
    let worst: { radius: number; at: Vec3 } | undefined;
    for (const f of this.faces(shape)) {
      if (k.surfaceType(f) === "plane") continue;
      // The kernel's curvature is the underlying surface's, negative when its center is against that surface's normal.
      const side = k.shapeOrientation(f) === "reversed" ? -1 : 1;
      const { uMin, uMax, vMin, vMax } = k.uvBounds(f);
      for (let i = 0; i <= N; i++) {
        for (let j = 0; j <= N; j++) {
          const u = uMin + ((uMax - uMin) * i) / N, v = vMin + ((vMax - vMin) * j) / N;
          let c: ReturnType<typeof k.surfaceCurvature>;
          try {
            c = k.surfaceCurvature(f, u, v);
          } catch {
            continue; // undefined at a pole, where a face closes to a point
          }
          // occt-wasm fills its fields one place off: gaussian and mean hold the two principal curvatures.
          const toward = Math.max(...[c.gaussian, c.mean].map((bend) => bend * side * Math.sign(thickness)));
          if (!(toward > 0) || (worst && 1 / toward >= worst.radius)) continue;
          // Only a point that would be the tightest is checked to lie on the trimmed face, which costs the most.
          if (k.classifyPointOnFace(f, u, v) === "out") continue;
          worst = { radius: 1 / toward, at: tuple(k.pointOnSurface(f, u, v)) };
        }
      }
    }
    return worst;
  }

  /**
   * Names a thickened cut or union by the surface's faces: each own face is top or bottom followed by its name, a far
   * face takes the name of the own face nearest it, and a wall takes the name of the own face it rises from.
   */
  tagShell(n: Solid, shape: ShapeHandle, s: SurfaceOp, thickness: number): Evaluated {
    const k = this.k, sheet = this.surfaceOf(s);
    const own = thickness > 0 ? "bottom" : "top", far = thickness > 0 ? "top" : "bottom";
    const mine = this.faces(sheet.shape), nameOf = (f: ShapeHandle) => sheet.tags.get(this.hash(f))!.name;
    const edgeOwner = new Map<number, ShapeHandle>();
    for (const f of mine) for (const e of k.getSubShapes(f, "edge")) if (k.curveLength(e) > 1e-7) edgeOwner.set(this.hash(e), f);
    const tags = new Map<number, Tag>();
    for (const face of this.faces(shape)) {
      const h = this.hash(face), at = k.makeVertex(...this.pointOn(face));
      let name: string;
      if (sheet.tags.has(h)) name = `${own}.${sheet.tags.get(h)!.name}`;
      else {
        const shared = k.getSubShapes(face, "edge").map((e) => edgeOwner.get(this.hash(e))).find((f) => f !== undefined);
        name = shared ? `wall.${nameOf(shared)}` : `${far}.${nameOf(mine.reduce((a, b) => (k.distanceBetween(b, at) < k.distanceBetween(a, at) ? b : a)))}`;
      }
      tags.set(h, { name: `${n.name}.${name}`, node: n });
    }
    return { shape, tags };
  }

  /**
   * An extrude stopped at a surface, moved offset along its normal: what is kept is the prism where it lies before the
   * surface, each face of it swept back against the extrude direction dir. The surface must stop the whole profile: a
   * wall left where it does not reach is an error. Faces on the prism keep its names, and faces on the surface take the far cap's.
   */
  // --- Mesh bodies ----------------------------------------------------------

  /** Each tag's number in the meshes Manifold takes, so a triangle's face ID names it. */
  readonly meshTags: Tag[] = [];
  readonly meshTagIds = new Map<Tag, number>();
  readonly subdSheets = new Map<Subd, ReturnType<typeof subdivide>>();

  tagId(t: Tag) {
    let id = this.meshTagIds.get(t);
    if (id === undefined) this.meshTagIds.set(t, (id = this.meshTags.push(t) - 1));
    return id;
  }

  readonly cages = new Map<Subd, Cage>();
  /** The cage after a subd's edits, each made on the one before. */
  cageOf(s: Subd): Cage {
    let c = this.cages.get(s);
    if (!c) {
      const a = s.args as any;
      try {
        // An offset moves the sheet, not the cage, so its cage is the one before.
        c = s.op === "subd" ? a.cage as Cage : s.op === "offset" || s.op === "extend" ? this.cageOf(s.base!) : editCage(this.cageOf(s.base!), s.op, a, s.name ?? s.op);
      } catch (e) {
        if (e instanceof CadError) throw e;
        throw new CadError("BAD_CAGE", e instanceof Error ? e.message : String(e), s.src, "Select faces by their group names, as the message lists them.");
      }
      this.cages.set(s, c);
    }
    return c;
  }

  sheetOf(_n: Solid | undefined, s: Subd): ReturnType<typeof subdivide> {
    let sheet = this.subdSheets.get(s);
    if (!sheet && (s.op === "offset" || s.op === "extend")) {
      const base = this.sheetOf(_n, s.base!), d = (s.args as { distance: number }).distance;
      try {
        sheet = s.op === "offset" ? offsetSheet(base, d) : extendSheet(base, d);
      } catch (e) {
        throw new CadError("BAD_SURFACE", e instanceof Error ? e.message : String(e), s.src, "extend runs a sheet on past its open edges; a closed sheet has none.");
      }
      this.subdSheets.set(s, sheet);
    }
    if (!sheet) {
      const c = this.cageOf(s);
      try {
        sheet = subdivide(c, s.levels);
      } catch (e) {
        throw new CadError("BAD_CAGE", e instanceof Error ? e.message : String(e), s.src, "Each cage edge needs one or two faces, and faces need three or more points.");
      }
      this.subdSheets.set(s, sheet);
    }
    return sheet;
  }

  /** A subd's sheet as a shell of faces that carry only triangles, one per cage group. */
  subdShape(s: Subd): ShapeHandle {
    return this.k.fromBREP(brepOf(sheetTris(this.sheetOf(undefined, s)), this.sheetOf(undefined, s).names.map((_, i) => i), true).text);
  }

  /** A solid as triangles for Manifold, each triangle's group the number of its face's tag. */
  trisOf(e: Evaluated): Tris {
    const m = this.k.meshShape(e.shape, e.mesh ? MESH : FINE);
    const group = new Uint32Array(m.indices.length / 3);
    const g = m.faceGroups ?? new Int32Array();
    for (let i = 0; i < g.length; i += 3) {
      const t = e.tags.get(g[i + 2]!);
      if (!t) throw new Error("a face has no name");
      group.fill(this.tagId(t), g[i]! / 3, (g[i]! + g[i + 1]!) / 3);
    }
    return { pos: m.positions, tri: Uint32Array.from(m.indices), group };
  }

  /** A mesh body from triangles: a face per tag, carrying only its triangles. */
  meshSolid(n: Solid, t: Tris): Evaluated {
    if (!t.tri.length) throw new CadError("EMPTY_RESULT", `${n.op} "${n.name}" left nothing`, n.src, hintFor(n));
    const { text, faces } = brepOf(t, [...new Set(t.group)].sort((a, b) => a - b));
    const shape = this.k.fromBREP(text);
    const tags = new Map(this.faces(shape).map((f, i): [number, Tag] => [this.hash(f), this.meshTags[faces[i]!]!]));
    return { shape, tags, mesh: true };
  }

  /** A mesh body run through Manifold: a boolean of it, kept, if t is given, to the tags with these names. */
  manifold(n: Solid, f: () => Tris): Tris {
    try {
      return f();
    } catch (e) {
      if (e instanceof CadError) throw e;
      throw new CadError("BAD_SHAPE", `${n.op} "${n.name}": ${e instanceof Error ? e.message : String(e)}`, n.src,
        "A mesh body must be closed and must not cross itself. Thicken less than the cage's tightest bend.");
    }
  }

  /** thicken of a subd: the subdivided sheet and its offset along the point normals, joined by a wall. */
  subdSolid(n: Solid, s: Subd, thickness: number): Evaluated {
    const t = thickenSheet(this.sheetOf(n, s), thickness);
    const ids = t.names.map((name) => this.tagId({ name: `${n.name}.${name}`, node: n }));
    const tris = { ...t, group: t.group.map((g) => ids[g]!) };
    // Manifold checks it is closed and gives it the orientation booleans need.
    return this.meshSolid(n, this.manifold(n, () => meshBoolean("union", [tris])));
  }

  meshOp(n: Solid, op: "cut" | "union" | "intersect", inputs: Evaluated[]): Evaluated {
    const r = this.meshSolid(n, this.manifold(n, () => meshBoolean(op, inputs.map((i) => this.trisOf(i)))));
    const kept = new Set(inputs[0]!.tags.values());
    if (op === "cut" && [...r.tags.values()].every((t) => kept.has(t))) throw new CadError("CUT_NO_EFFECT", "cut removed nothing", n.src, "Check that the tools overlap the body.");
    return r;
  }

  /** The prism up to the subd moved offset along its normal: the part of it behind that sheet along dir. */
  upToSubd(n: Solid, prism: Evaluated, s: Subd, offset: number, [, far]: [string, string], dir: Vec3): Evaluated {
    const sheet = this.sheetOf(n, s), b = this.k.getBoundingBox(prism.shape);
    const reach = 2 * Math.hypot(b.xmax - b.xmin, b.ymax - b.ymin, b.zmax - b.zmin)
      + 2 * Math.max(...sheet.points.map((p) => Math.hypot(p[0] - b.xmin, p[1] - b.ymin, p[2] - b.zmin)));
    const before = sweepSheet(sheet, offset, dir, reach);
    const farTag = [...prism.tags.values()].find((t) => t.name === `${n.name}.${far}`) ?? { name: `${n.name}.${far}`, node: n };
    const marks = [{ name: `${n.name}.${far}`, node: n }, { name: `${n.name}.(behind)`, node: n }, { name: `${n.name}.(beside)`, node: n }];
    const ids = marks.map((m) => this.tagId(m));
    const r = this.manifold(n, () => meshBoolean("intersect", [this.trisOf(prism), { ...before, group: before.group.map((g) => ids[g]!) }]));
    const fail = (msg: string, hint = "Make height reach past the surface wherever the surface lies over the profile.") => new CadError("BAD_SURFACE", msg, n.src, hint);
    if (!r.tri.length) throw fail("no part of the extrude lies before the upTo surface");
    const farId = this.meshTagIds.get(farTag);
    if (farId !== undefined && r.group.includes(farId)) throw fail("the extrude stops short of the upTo surface");
    if (r.group.includes(ids[1]!) || r.group.includes(ids[2]!)) {
      throw fail(`the upTo surface${offset ? ", moved by the offset," : ""} does not stop the whole profile`, "Keep the profile within the surface seen along the extrude, or extend the cage.");
    }
    const to = this.tagId(farTag);
    return this.meshSolid(n, { ...r, group: r.group.map((g) => (g === ids[0] ? to : g)) });
  }

  readonly meshEdgeCache = new Map<number, Array<{ edge: ShapeHandle; names: string[] }>>();
  /**
   * A mesh body's edges: where two faces of different names meet, chained from the triangles and fitted as splines,
   * so selections, onEdge and project take them as they take a solid's. Only `of` and `between` select them.
   */
  meshEdges(e: Evaluated): Array<{ edge: ShapeHandle; names: string[] }> {
    const k = this.k, key = this.hash(e.shape);
    const hit = this.meshEdgeCache.get(key);
    if (hit) return hit;
    const { positions: p, indices: ix, faceGroups: g } = k.meshShape(e.shape, MESH);
    // Faces' triangles keep their own copies of shared points, so points are joined by place.
    const ids = new Map<string, number>(), at: Vec3[] = [];
    const id = (i: number) => {
      const q: Vec3 = [p[3 * i]!, p[3 * i + 1]!, p[3 * i + 2]!], s = q.map((x) => Math.round(x * 1e4)).join(",");
      let j = ids.get(s);
      if (j === undefined) ids.set(s, (j = at.push(q) - 1));
      return j;
    };
    const sides = new Map<string, { a: number; b: number; names: Set<string> }>();
    for (let f = 0; g && f < g.length; f += 3) {
      const name = e.tags.get(g[f + 2]!)?.name ?? "";
      for (let t = g[f]!; t < g[f]! + g[f + 1]!; t += 3) {
        const v = [id(ix[t]!), id(ix[t + 1]!), id(ix[t + 2]!)];
        for (let j = 0; j < 3; j++) {
          const a = Math.min(v[j]!, v[(j + 1) % 3]!), b = Math.max(v[j]!, v[(j + 1) % 3]!);
          if (a === b) continue;
          const s = sides.get(`${a},${b}`) ?? { a, b, names: new Set<string>() };
          s.names.add(name);
          sides.set(`${a},${b}`, s);
        }
      }
    }
    // Segments between two names, by the pair, chained end to end; a loop is cut in two, each fitted as an open spline.
    const pairs = new Map<string, Array<[number, number]>>();
    for (const { a, b, names } of sides.values()) {
      if (names.size !== 2) continue;
      const pair = [...names].sort().join("\n");
      (pairs.get(pair) ?? pairs.set(pair, []).get(pair)!).push([a, b]);
    }
    const chains: Array<{ pair: string; ids: number[] }> = [];
    for (const [pair, segs] of pairs) {
      const next = new Map<number, number[]>();
      for (const [a, b] of segs) next.set(a, [...(next.get(a) ?? []), b]), next.set(b, [...(next.get(b) ?? []), a]);
      const used = new Set<string>();
      const take = (a: number, b: number) => used.add(a < b ? `${a},${b}` : `${b},${a}`);
      const free = (a: number, b: number) => !used.has(a < b ? `${a},${b}` : `${b},${a}`);
      // Start at a chain's end where there is one, so an open chain is walked whole.
      const starts = [...next.keys()].sort((x, y) => (next.get(x)!.length === 2 ? 1 : 0) - (next.get(y)!.length === 2 ? 1 : 0));
      for (const s0 of starts) {
        for (const first of next.get(s0)!) {
          if (!free(s0, first)) continue;
          const chain = [s0, first];
          take(s0, first);
          for (;;) {
            const here = chain.at(-1)!, to = next.get(here)!.find((x) => free(here, x));
            if (to === undefined || next.get(here)!.length !== 2) break;
            take(here, to);
            chain.push(to);
          }
          chains.push({ pair, ids: chain });
        }
      }
    }
    // Where three faces meet, the triangles can leave a chain of a few hundredths; its ends become one point, so its
    // neighbors meet there and no edge is shorter than the kernel can join.
    const root = at.map((_, i) => i), find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i]!)));
    const length = (ids: number[]) => ids.slice(1).reduce((t, i, j) => t + Math.hypot(...sub(at[i]!, at[ids[j]!]!)), 0);
    for (const c of chains) if (c.ids[0] !== c.ids.at(-1) && length(c.ids) < 0.05) root[find(c.ids.at(-1)!)] = find(c.ids[0]!);
    const out: Array<{ edge: ShapeHandle; names: string[] }> = [];
    for (const { pair, ids } of chains) {
      const merged = ids.map(find).filter((i, j, all) => j === 0 || i !== all[j - 1]);
      if (merged.length < 2) continue;
      const pts = merged.map((i) => at[i]!);
      const pieces = merged.at(-1) === merged[0] ? [pts.slice(0, (pts.length >> 1) + 1), pts.slice(pts.length >> 1)] : [pts];
      for (const piece of pieces) {
        if (piece.length < 2) continue;
        // A cubic through points about a millimetre apart: through every triangle corner it would wave between them.
        const kept = piece.filter((q, j) => j === 0 || j === piece.length - 1 || Math.hypot(...sub(q, piece[j - 1]!)) > 1e-9);
        const thin = [kept[0]!];
        for (const q of kept.slice(1, -1)) if (Math.hypot(...sub(q, thin.at(-1)!)) >= 1) thin.push(q);
        if (thin.length > 1 && Math.hypot(...sub(kept.at(-1)!, thin.at(-1)!)) < 0.5) thin.pop();
        thin.push(kept.at(-1)!);
        const edge = thin.length === 2 ? k.makeLineEdge(vec(thin[0]!), vec(thin[1]!)) : k.interpolatePoints(thin.map(vec));
        out.push({ edge, names: pair.split("\n") });
      }
    }
    this.meshEdgeCache.set(key, out);
    return out;
  }

  /** Moves or scales a mesh body; other features cannot take one. */
  meshFeature(n: Solid, first: Evaluated, a: any): Evaluated {
    let m: number[];
    if (n.op === "translate") m = [1, 0, 0, a.x, 0, 1, 0, a.y, 0, 0, 1, a.z];
    else if (n.op === "scale") {
      const o: Vec3 = a.origin;
      m = [a.sx, 0, 0, o[0] * (1 - a.sx), 0, a.sy, 0, o[1] * (1 - a.sy), 0, 0, a.sz, o[2] * (1 - a.sz)];
    } else if (n.op === "rotate" || n.op === "mirror") {
      const u = norm(n.op === "rotate" ? a.axis : a.normal), o: Vec3 = n.op === "rotate" ? a.origin : a.point;
      let r: number[];
      if (n.op === "mirror") r = [0, 1, 2].flatMap((i) => [0, 1, 2].map((j) => (i === j ? 1 : 0) - 2 * u[i]! * u[j]!));
      else {
        const c = Math.cos(a.degrees * DEG), s = Math.sin(a.degrees * DEG), [x, y, z] = u;
        r = [c + x * x * (1 - c), x * y * (1 - c) - z * s, x * z * (1 - c) + y * s,
          y * x * (1 - c) + z * s, c + y * y * (1 - c), y * z * (1 - c) - x * s,
          z * x * (1 - c) - y * s, z * y * (1 - c) + x * s, c + z * z * (1 - c)];
      }
      const t = [0, 1, 2].map((i) => o[i]! - (r[3 * i]! * o[0] + r[3 * i + 1]! * o[1] + r[3 * i + 2]! * o[2]));
      m = [r[0]!, r[1]!, r[2]!, t[0]!, r[3]!, r[4]!, r[5]!, t[1]!, r[6]!, r[7]!, r[8]!, t[2]!];
    } else {
      throw new CadError("MESH_BODY", `${n.op} cannot take a mesh body`, n.src,
        "A mesh body from subd takes booleans, translate, rotate, mirror and scale. Fillet or shape the solid tools before they meet it.");
    }
    return this.meshSolid(n, transformTris(this.trisOf(first), m));
  }

  upTo(n: Solid, prism: Evaluated, s: Surface, offset: number, [, far]: [string, string], dir: Vec3): Evaluated {
    const k = this.k;
    let faces: ShapeHandle[];
    if (offset === 0) faces = this.faces(this.surfaceShape(s));
    else {
      // The far skin of the surface thickened by offset, as NURBS.
      const side = offset > 0 ? "top" : "bottom", thick = this.thicken(n, s, offset), prefix = `${n.name}.${side}`;
      faces = this.faces(thick.shape).filter((f) => {
        const name = thick.tags.get(this.hash(f))!.name;
        return name === prefix || name.startsWith(`${prefix}.`) || name.startsWith(`${prefix}[`);
      });
    }
    const reach = [prism.shape, ...faces].map((x) => k.getBoundingBox(x)).reduce((d, b) => d + Math.hypot(b.xmax - b.xmin, b.ymax - b.ymin, b.zmax - b.zmin), 0);
    const back = scale(dir, -2 * reach);
    // Swept as one sewn sheet, a solid per face sharing walls, made one by dropping the shared walls: fusing them takes minutes.
    let before = k.extrude(faces.length === 1 ? faces[0]! : k.sew(faces, 1e-6), back[0], back[1], back[2]);
    const cells = k.getSubShapes(before, "solid");
    if (cells.length > 1) {
      const count = new Map<number, number>();
      const all = cells.flatMap((c) => this.faces(c));
      for (const f of all) count.set(this.hash(f), (count.get(this.hash(f)) ?? 0) + 1);
      before = k.sewAndSolidify(all.filter((f, i) => count.get(this.hash(f)) === 1 && all.findIndex((g) => this.hash(g) === this.hash(f)) === i), 1e-6);
    }
    const ev = k.booleanOp(BooleanOp.Common, [prism.shape], [before], { inputFaceHashes: this.hashes([prism]), hashUpperBound: HASH_BOUND });
    const fail = (msg: string, hint = "Make height reach past the surface wherever the surface lies over the profile.") => new CadError("BAD_SURFACE", msg, n.src, hint);
    if (!this.faces(ev.result).length) throw fail("no part of the extrude lies before the upTo surface");
    const r = this.track(n, ev.result, ev, [prism]);
    const tags = new Map<number, Tag>();
    for (const [h, t] of r.tags) {
      if (t.name === `${n.name}.${far}`) throw fail("the extrude stops short of the upTo surface");
      if (t.node !== n || t.name !== n.name) { tags.set(h, t); continue; }
      const f = this.faces(ev.result).find((x) => this.hash(x) === h)!, p = k.projectPointOnFace(f, vec(this.pointOn(f)));
      if (!faces.some((g) => k.distanceBetween(g, k.makeVertex(p.x, p.y, p.z)) < 1e-6)) {
        throw fail(`the upTo surface${offset ? ", moved by the offset," : ""} does not stop the whole profile; it misses near [${[p.x, p.y, p.z].map(round).join(", ")}]`,
          "Keep the profile within the surface seen along the extrude, or extend the surface. A groove pattern on a sheet is better cut from the sheet itself: trim it with surface.cut and thicken what is left.");
      }
      tags.set(h, { name: `${n.name}.${far}`, node: n });
    }
    return { shape: ev.result, tags };
  }

  /** Cuts away the prism of the surface swept along its mean normal, to the far side of the solid. */
  split(n: Solid, host: Evaluated, s: Surface, keep: "below" | "above"): Evaluated {
    const k = this.k, f = this.surfaceShape(s);
    const solid = this.singleSolid(n, host);
    let normal: Vec3 = [0, 0, 0];
    if (!(s instanceof NetSurface || s instanceof MultiSection)) {
      const faces = this.faces(f).map((x) => this.triangles(x).map((t) => t.area));
      const area = faces.flat().reduce((t, a) => t + Math.hypot(...a), 0);
      normal = faces.flat().reduce(add, normal);
      // Every face must rise along the mean normal, or a line along it misses the face or crosses the surface twice.
      const across = (a: Vec3) => dot(a, normal) / Math.hypot(...normal) / Math.hypot(...a);
      if (Math.hypot(...normal) < 1e-6 * area || faces.some((x) => {
        const each = x.filter((a) => Math.hypot(...a) > 1e-9 * area).map(across);
        return Math.min(...each) < -1e-6 || Math.max(...each) < 1e-6;
      })) {
        throw new CadError("BAD_SURFACE", "a line along the surface's mean normal does not cross it once", n.src,
          "Split with a dome that only rises toward the axis: no tube, upright wall, or overhang. Otherwise cut with a railRevolve solid.");
      }
    } else {
      for (let i = 0; i <= 4; i++) for (let j = 0; j <= 4; j++) normal = add(normal, tuple(k.surfaceNormal(f, i / 4, j / 4)));
      if (Math.hypot(...normal) < 1e-9) throw new CadError("BAD_SURFACE", "the surface has no mean normal", n.src, "A surface that folds back on itself cannot split; use a flatter net.");
    }
    normal = norm(normal);
    const reach = [solid, f].map((x) => k.getBoundingBox(x)).reduce((d, b) => d + Math.hypot(b.xmax - b.xmin, b.ymax - b.ymin, b.zmax - b.zmin), 0);
    const dir = scale(normal, keep === "below" ? 2 * reach : -2 * reach);
    const tool = k.extrude(f, dir[0], dir[1], dir[2]);
    const ev = k.booleanOp(BooleanOp.Cut, [solid], [tool], { inputFaceHashes: this.hashes([host]), hashUpperBound: HASH_BOUND });
    const before = k.getVolume(solid), after = this.faces(ev.result).length ? k.getVolume(ev.result) : 0;
    if (after < 1e-9 * before || before - after < 1e-9 * before) {
      throw new CadError("BAD_SURFACE", `split ${after ? "removed nothing" : "removed the whole solid"}`, n.src,
        "The surface should cross the solid; keep \"below\" keeps the side against its normal, u cross v.");
    }
    const r = this.track(n, ev.result, ev, [host]);
    // A face from the prism's walls means the surface stopped short of the solid's edge.
    for (const [h, t] of r.tags) {
      if (t.node !== n) continue;
      const face = this.faces(ev.result).find((x) => this.hash(x) === h)!;
      const on = k.projectPointOnFace(face, k.getSurfaceCenterOfMass(face));
      if (k.distanceBetween(k.makeVertex(on.x, on.y, on.z), f) > 1e-4) {
        throw new CadError("BAD_SURFACE", "the surface does not reach past the solid", n.src, "Extend the net's edges past the solid on every side.");
      }
    }
    return r;
  }

  loft(n: Solid, sections: Array<{ profile: Profile; on: Plane | FaceRef }>, ruled: boolean) {
    const k = this.k;
    const placed = sections.map(({ profile, on }) => {
      const sources = this.segmentEdges(profile);
      const face = this.face(n, profile, sources);
      const plane = this.sketchPlane(n, on)!;
      const m = frame(plane.at, plane.z, plane.x);
      return { wire: k.transform(k.outerWire(face), m), sources: sources.map((e) => k.transform(e, m)) };
    });
    const ev = k.loftWithHistory(placed.map((s) => s.wire), true, ruled, [], HASH_BOUND);
    this.sound(n, ev.result, "Check that the sections do not cross, and that they run in the same direction around.");
    const head = placed[0]!;
    return this.tagWalls(n, sections[0]!.profile, ["start", "end"], ev, k.getSubShapes(head.wire, "edge"), head.sources);
  }

  /**
   * The profile segment an edge of its face came from: the one nearest a point on the edge.
   * An offset curve is the set of points at its distance from the nearest segment, so this also traces offsets.
   */
  segmentOf(edge: ShapeHandle, sources: ShapeHandle[]) {
    const { points } = this.k.wireframe(edge, 0.05);
    const count = points.length / 3;
    // A line samples only its ends; anything else has a sample on the curve near its middle.
    const at = count < 3
      ? [0, 1, 2].map((i) => (points[i]! + points[3 + i]!) / 2)
      : [0, 1, 2].map((i) => points[3 * (count >> 1) + i]!);
    const probe = this.k.makeVertex(at[0]!, at[1]!, at[2]!);
    let best = 0, bestDistance = Infinity;
    sources.forEach((source, i) => {
      const d = this.k.distanceBetween(source, probe);
      if (d < bestDistance) [best, bestDistance] = [i, d];
    });
    return best;
  }

  /** Moves a swept solid or a primitive from XY onto its plane. */
  onPlane(n: Solid, e: Evaluated, on: Plane | undefined): Evaluated {
    if (!on) return e;
    const placed = this.k.transformWithHistory(e.shape, frame(on.at, on.z, on.x), [...e.tags.keys()], HASH_BOUND);
    return this.track(n, placed.result, placed, [e]);
  }

  hashes(inputs: Evaluated[]) {
    return inputs.flatMap((i) => [...i.tags.keys()]);
  }

  singleSolid(n: Solid, e: Evaluated) {
    const solids = this.k.getSubShapes(e.shape, "solid");
    if (solids.length !== 1 || solids[0] === undefined) {
      throw new CadError(
        "NOT_SINGLE_SOLID",
        `${n.op} needs one solid but its input has ${solids.length}`,
        n.src,
        "A previous boolean split or emptied the body. Check that the tools overlap as intended.",
      );
    }
    return solids[0];
  }

  /** Cuts, fuses or intersects the first input with the rest, tracking faces through the kernel's history. */
  boolean(n: Solid, op: "cut" | "union" | "intersect", inputs: Evaluated[]): Evaluated {
    const k = this.k, first = inputs[0]!;
    const kind = { cut: BooleanOp.Cut, union: BooleanOp.Fuse, intersect: BooleanOp.Common }[op];
    // A fitted surface misses the edge it leaves by up to FIT, which a union must see as touching.
    const fitted = op === "union" && inputs.some((i) => [...i.tags.values()].some((t) => t.node.args.surface instanceof MultiSection));
    const ev = k.booleanOp(kind, [first.shape], inputs.slice(1).map((i) => i.shape), {
      ...(fitted && { fuzzyValue: 10 * FIT }),
      inputFaceHashes: this.hashes(inputs),
      hashUpperBound: HASH_BOUND,
    });
    if (this.faces(ev.result).length === 0) {
      throw new CadError("EMPTY_RESULT", `${op} produced no geometry`, n.src, hintFor(n));
    }
    const r = this.track(n, ev.result, ev, inputs);
    // The kernel can fail a cut silently, splitting faces but removing nothing; a cut that removes something leaves
    // a face on a tool. Computing volumes would tell too, but takes seconds on a solid of many spline faces.
    const kept = new Set(first.tags.values());
    if (op === "cut" && [...r.tags.values()].every((t) => kept.has(t))) {
      throw new CadError(
        "CUT_NO_EFFECT", "cut removed nothing", n.src,
        "Check that the tools overlap the body. A swept helix crossing a coaxial cylinder fails in the kernel; use thread() instead.",
      );
    }
    // It can also lose an input of a union whose faces nearly meet.
    // An exact volume of spline solids takes seconds, so it is measured only when an input left no face in the result;
    // a body the kernel lost leaves none.
    const left = new Set(r.tags.values());
    if (op === "union" && inputs.some((i) => ![...i.tags.values()].some((t) => left.has(t)))) {
      const most = Math.max(...inputs.map((i) => k.getVolume(i.shape)));
      if (k.getVolume(ev.result) < (1 - 1e-6) * most) {
        throw new CadError("BAD_SHAPE", `union "${n.name}" came out smaller than one of its inputs`, n.src,
          "The kernel lost a body, which happens where bodies only touch along an edge. Make them overlap, or share a whole face.");
      }
    }
    return this.unified(r, first);
  }

  /**
   * Merges faces on one surface, as a fused plate and rib leave their shared top in pieces. A merged face keeps a name
   * from the first input where it has one, and answers to the others.
   */
  unified(r: Evaluated, first: Evaluated): Evaluated {
    const k = this.k, u = k.unifySameDomainWithHistory(r.shape, [...r.tags.keys()], HASH_BOUND);
    const sources = new Map<number, Tag[]>();
    for (let i = 0; i < u.modified.length; ) {
      const from = r.tags.get(u.modified[i]!), count = u.modified[i + 1]!;
      for (let j = 0; j < count; j++) {
        const to = u.modified[i + 2 + j]!;
        if (from) (sources.get(to) ?? sources.set(to, []).get(to)!).push(from);
      }
      i += 2 + count;
    }
    const own = new Set(first.tags.values()), tags = new Map<number, Tag>(), faces = this.faces(u.result);
    for (const f of faces) {
      const h = this.hash(f), from = sources.get(h);
      let t = r.tags.get(h);
      if (from) {
        const primary = from.find((x) => own.has(x)) ?? from[0]!, names = new Set(from.flatMap(tagNames));
        names.delete(primary.name);
        t = names.size ? { ...primary, also: [...names].sort() } : primary;
      }
      if (t) tags.set(h, t);
    }
    // Where history lost a face, the pieces stay.
    return tags.size === faces.length ? { ...r, shape: u.result, tags } : r;
  }

  apply(n: Solid, inputs: Evaluated[]): Evaluated {
    const k = this.k, a = n.args as any;
    const first = inputs[0]!;
    if (first?.mesh && MESH_FEATURES.has(n.op)) return this.meshFeature(n, first, a);
    switch (n.op) {
      // Named as built on XY, then moved onto their plane.
      case "box":
        return this.onPlane(n, this.primitive(
          n, k.translate(k.makeBox(a.width, a.depth, a.height), -a.width / 2, -a.depth / 2, 0),
        ), this.sketchPlane(n, a.on));
      case "cylinder":
        return this.onPlane(n, this.primitive(n, k.makeCylinder(a.radius, a.height)), this.sketchPlane(n, a.on));
      case "cone":
        return this.onPlane(n, this.primitive(n, k.makeCone(a.r1, a.r2, a.height)), this.sketchPlane(n, a.on));
      case "sphere":
        return this.onPlane(n, this.primitive(n, k.makeSphere(a.radius)), this.sketchPlane(n, a.on));
      case "knurl":
        return this.onPlane(n, this.primitive(n, this.knurl(n, a)), this.sketchPlane(n, a.on));
      case "thread":
        return this.onPlane(n, this.primitive(n, this.thread(n, a)), this.sketchPlane(n, a.on));
      case "extrude": {
        const caps: [string, string] = [a.height > 0 ? "bottom" : "top", a.height > 0 ? "top" : "bottom"];
        const on = this.sketchPlane(n, a.on);
        const prism = this.onPlane(n, this.swept(n, a.profile, caps, (f) =>
          k.extrudeWithHistory(f, 0, 0, a.height, [], HASH_BOUND)), on);
        const dir = scale(norm(on?.z ?? [0, 0, 1]), Math.sign(a.height));
        const made = a.surface instanceof Subd ? this.upToSubd(n, prism, a.surface, a.offset, caps, dir)
          : a.surface ? this.upTo(n, prism, a.surface, a.offset, caps, dir) : prism;
        if (!a.cut) return made;
        return first.mesh || made.mesh ? this.meshOp(n, "cut", [first, made]) : this.boolean(n, "cut", [first, made]);
      }
      case "revolve":
        return this.onPlane(n, this.swept(n, a.profile, ["start", "end"], (f) =>
          k.revolveWithHistory(f, { point: vec([0, 0, 0]), direction: vec(a.axis) }, a.degrees * DEG, [], HASH_BOUND)), this.sketchPlane(n, a.on));
      case "railRevolve":
        return this.onPlane(n, this.railRevolve(n, a.profile, a.rail), this.sketchPlane(n, a.on));
      case "sweep":
        return this.sweep(n, a.profile, a.spine, a.x);
      case "loft":
        return this.loft(n, a.sections, a.ruled);
      case "thicken":
        return a.surface instanceof Subd ? this.subdSolid(n, a.surface, a.thickness) : this.thicken(n, a.surface, a.thickness);
      case "importStep": {
        if (!existsSync(a.path)) {
          throw new CadError("STEP_NOT_FOUND", `No STEP file at ${a.path}`, n.src, "The path is relative to the source file that calls importStep.");
        }
        const data = readFileSync(a.path, "utf8");
        const shape = k.importStep(data);
        const faces = this.faces(shape);
        if (faces.length === 0) {
          throw new CadError("EMPTY_RESULT", `${a.path} has no faces`, n.src, hintFor(n));
        }
        const tags = new Map(faces.map((f, i): [number, Tag] => [this.hash(f), { name: `${n.name}.face[${i}]`, node: n }]));
        const names = stepSolidNames(k, data);
        const solids = k.getSubShapes(shape, "solid");
        if (names.length === solids.length && names.length > 1) {
          solids.forEach((s, i) => { for (const f of this.faces(s)) { const t = tags.get(this.hash(f)); if (t) t.body = names[i]; } });
        }
        return { shape, tags };
      }
      case "cut":
      case "union":
      case "intersect":
        return inputs.some((i) => i.mesh) ? this.meshOp(n, n.op, inputs) : this.boolean(n, n.op, inputs);
      case "fillet":
      case "chamfer": {
        const solid = this.singleSolid(n, first);
        const es = this.selectEdges(n, solid, first, a.sel);
        if (n.op === "chamfer") {
          const ev = k.chamferWithHistory(solid, es, a.distance, this.hashes(inputs), HASH_BOUND);
          return this.track(n, ev.result, ev, inputs);
        }
        let ev: EvolutionData;
        try {
          ev = k.filletWithHistory(solid, es, a.radius, this.hashes(inputs), HASH_BOUND);
          // On some runouts the kernel returns a broken solid instead of refusing.
          if (!k.isValid(ev.result)) throw new Error("the kernel's fillet is not a valid solid");
          // On others, such as a cone running off a narrow floor, it is valid but fills or cuts the wrong way.
          const concave = es.map((e) => this.corner(solid, e)?.concave);
          const grew = k.getVolume(ev.result) - k.getVolume(solid);
          if ((concave.every((c) => c === true) && grew <= 0) || (concave.every((c) => c === false) && grew >= 0)) {
            throw new Error("the kernel's fillet changes the volume the wrong way");
          }
        } catch (e) {
          // OCCT cannot run a fillet out over a curved end. See runoutFillet.
          let made: Evaluated | undefined;
          try {
            made = this.runoutFillet(n, solid, es, a.radius, inputs);
          } catch (why) {
            const msg = e instanceof Error ? e.message : String(e);
            throw new Error(`${msg}; ${why instanceof Error ? why.message : String(why)}`);
          }
          if (!made) throw e;
          return made;
        }
        return this.track(n, ev.result, ev, inputs);
      }
      case "shell": {
        const solid = this.singleSolid(n, first);
        const open = this.selectFaces(n, solid, first, a.openFaces);
        const ev = k.shellWithHistory(solid, open, a.thickness, 1e-3, this.hashes(inputs), HASH_BOUND);
        return this.track(n, ev.result, ev, inputs);
      }
      case "offset": {
        const solid = this.singleSolid(n, first);
        const ev = k.offsetWithHistory(solid, a.distance, 1e-3, this.hashes(inputs), HASH_BOUND, JoinType.Arc);
        if (!k.isValid(ev.result) || k.getSubShapes(ev.result, "solid").length !== 1) {
          throw new CadError("BAD_SHAPE", `offset "${n.name}" by ${a.distance} did not make one valid solid`, n.src,
            "An inward offset larger than the thinnest wall or the tightest curve uses the solid up. Use a smaller distance.");
        }
        return this.track(n, ev.result, ev, inputs);
      }
      case "emboss":
        return this.emboss(n, first, a);
      case "split":
        return this.split(n, first, a.surface, a.keep);
      case "scale": {
        const o: Vec3 = a.origin;
        if (a.sx === a.sy && a.sy === a.sz) {
          const ev = k.scaleWithHistory(first.shape, vec(o), a.sx, this.hashes(inputs), HASH_BOUND);
          return this.track(n, ev.result, ev, inputs);
        }
        // An uneven scale has no history, but it keeps the faces in order, one for one.
        const [sx, sy, sz] = [a.sx, a.sy, a.sz];
        const shape = k.generalTransform(first.shape, [sx, 0, 0, o[0] * (1 - sx), 0, sy, 0, o[1] * (1 - sy), 0, 0, sz, o[2] * (1 - sz)]);
        const before = this.faces(first.shape), after = this.faces(shape);
        if (before.length !== after.length) throw new Error(`the scaled solid has ${after.length} faces, not ${before.length}`);
        const tags = new Map<number, Tag>();
        after.forEach((f, i) => tags.set(this.hash(f), first.tags.get(this.hash(before[i]!)) ?? { name: n.name, node: n }));
        return { shape, tags };
      }
      case "translate": {
        const ev = k.translateWithHistory(first.shape, a.x, a.y, a.z, this.hashes(inputs), HASH_BOUND);
        return this.track(n, ev.result, ev, inputs);
      }
      case "rotate": {
        const ev = k.rotateWithHistory(
          first.shape, { point: vec(a.origin), direction: vec(a.axis) }, a.degrees * DEG, this.hashes(inputs), HASH_BOUND,
        );
        return this.track(n, ev.result, ev, inputs);
      }
      case "mirror": {
        const ev = k.mirrorWithHistory(first.shape, vec(a.point), vec(a.normal), this.hashes(inputs), HASH_BOUND);
        return this.track(n, ev.result, ev, inputs);
      }
    }
  }

  /**
   * Builds the fillets the kernel refuses directly: material added to concave corners, and removed from convex ones.
   * Each tool spans its edge and is clipped to the outlines of both faces, so it ends where they do.
   * Returns undefined when an edge cannot be done exactly, so the caller reports the kernel's error,
   * and throws why when a corner cannot be built.
   */
  runoutFillet(n: Solid, solid: ShapeHandle, es: ShapeHandle[], r: number, inputs: Evaluated[]): Evaluated | undefined {
    const k = this.k;
    const built = [];
    for (const edge of es) {
      const tool = this.runoutTool(solid, edge, r);
      if (!tool) return undefined;
      built.push(tool);
    }
    const tools = { fill: [] as ShapeHandle[], remove: [] as ShapeHandle[] };
    built.forEach((t) => tools[t.concave ? "fill" : "remove"].push(...t.shapes));
    // Each fillet stops flat where its faces end, which leaves a gap where two selected edges meet at a corner
    // unless the corner's own edge is of their kind, as on top of a box. So at each corner both fillets run on past
    // it and meet on the plane halfway between the edges, as a miter.
    for (const [[i, a], [j, b]] of this.corners(es)) {
      const [ti, tj] = [built[i]!, built[j]!];
      if (ti.concave !== tj.concave) throw new Error("a convex and a concave selected edge meet at a corner, which vibecad cannot build directly");
      const [si, sj] = [ti.ends[a]!, tj.ends[b]!];
      if (si.length === 0 || sj.length === 0) return undefined;
      const [ei, ej] = [this.edgeEnds(es[i]!)[a]!, this.edgeEnds(es[j]!)[b]!];
      const sin = Math.sqrt(Math.max(0, 1 - dot(ei.out, ej.out) ** 2));
      if (sin < 0.05) return undefined;
      // Far enough past the corner to cross the whole of the other fillet.
      const w = Math.max(...[...si, ...sj].map((s) => {
        const box = k.getBoundingBox(s);
        return Math.hypot(box.xmax - box.xmin, box.ymax - box.ymin, box.zmax - box.zmin);
      }));
      const ahead = (2 * w) / sin;
      // The side of the miter plane that holds an edge, from its corner out to past either fillet.
      const side = (own: Vec3, other: Vec3) => {
        const m = norm(sub(other, own)), u = norm(cross(m, own)), v = cross(m, u);
        const at = (x: number, y: number) => add(ei.p, add(scale(u, x * 2 * ahead), scale(v, y * 2 * ahead)));
        const [p0, p1, p2, p3] = [at(-1, -1), at(1, -1), at(1, 1), at(-1, 1)];
        const square = k.makeFace(k.makeWire([[p0, p1], [p1, p2], [p2, p3], [p3, p0]].map(([x, y]) => k.makeLineEdge(vec(x!), vec(y!)))));
        return k.extrude(square, ...scale(m, 2 * ahead));
      };
      for (const [ss, e, half] of [[si, ei, side(ei.out, ej.out)], [sj, ej, side(ej.out, ei.out)]] as const) {
        for (const s of ss) {
          const piece = k.common(k.extrude(s, ...scale(e.out, ahead)), half);
          if (k.getVolume(piece) > 0) tools[ti.concave ? "fill" : "remove"].push(piece);
        }
      }
    }
    let result: Evaluated = { shape: solid, tags: new Map(inputs.flatMap((i) => [...i.tags])) };
    for (const [op, list] of [[BooleanOp.Fuse, tools.fill], [BooleanOp.Cut, tools.remove]] as const) {
      if (list.length === 0) continue;
      const ev = k.booleanOp(op, [result.shape], list, { inputFaceHashes: this.hashes([result]), hashUpperBound: HASH_BOUND });
      result = this.track(n, ev.result, ev, [result]);
    }
    return k.isValid(result.shape) && k.getSubShapes(result.shape, "solid").length === 1 ? result : undefined;
  }

  /** The ends of an edge, 0 at its start and 1 at its end, each with the direction leading out of the edge. */
  edgeEnds(edge: ShapeHandle) {
    const k = this.k;
    const { first, last } = k.curveParameters(edge);
    return [first, last].map((u, j) => ({ p: tuple(k.curvePointAtParam(edge, u)), out: scale(norm(tuple(k.curveTangent(edge, u))), j ? 1 : -1) }));
  }

  /** Each pair of edge ends that meet where the edges are not tangent, as [edge, end] pairs. Three at one point throws. */
  corners(es: ShapeHandle[]) {
    const ends = es.map((e) => this.edgeEnds(e));
    const out: Array<[[number, number], [number, number]]> = [];
    ends.forEach((xs, i) => xs.forEach((x, a) => {
      const meet: Array<[number, number]> = [];
      ends.forEach((ys, j) => ys.forEach((y, b) => {
        const d = sub(x.p, y.p);
        if (j !== i && dot(d, d) < 1e-8 && dot(x.out, y.out) > -1 + 1e-6) meet.push([j, b]);
      }));
      if (meet.length > 1) throw new Error("three or more selected edges meet at one corner, which vibecad cannot build directly");
      if (meet.length === 1 && i < meet[0]![0]) out.push([[i, a], meet[0]!]);
    }));
    return out;
  }

  /**
   * A section of the fillet swept along one edge. The section is exact only while it keeps its shape, so each face
   * must be flat, or straight across the edge everywhere, as a wall extruded square to the edge's plane is.
   */
  /** The two faces at an edge, and the way into each, square to the edge, at any point along it. */
  corner(solid: ShapeHandle, edge: ShapeHandle) {
    const k = this.k;
    const eps = 1e-3;
    const h = this.hash(edge);
    const sides = this.faces(solid).filter((f) => k.getSubShapes(f, "edge").some((x) => this.hash(x) === h));
    if (sides.length !== 2) return undefined;
    const { first, last } = k.curveParameters(edge);
    const station = (t: number) => {
      const u = first + (last - first) * t;
      const p = tuple(k.curvePointAtParam(edge, u)), dir = norm(tuple(k.curveTangent(edge, u)));
      return { p, dir, across: sides.map((f) => cross(dir, this.normalAt(f, p))) as [Vec3, Vec3] };
    };
    const mid = station(0.5);
    // Which way across the edge each face lies. It holds along the edge, and ends can sit on a curved outline.
    const signs = sides.map((f, i) =>
      k.distanceBetween(f, k.makeVertex(...add(mid.p, scale(mid.across[i]!, eps)))) < eps / 1000 ? 1 : -1);
    const inward = (s: { across: [Vec3, Vec3] }, i: number) => scale(s.across[i]!, signs[i]!);
    // In a concave corner the space between the faces is empty; in a convex one it is the solid.
    const concave = !k.containsPoint(solid, vec(add(mid.p, scale(norm(add(inward(mid, 0), inward(mid, 1))), eps))));
    return { sides, station, inward, concave };
  }

  runoutTool(solid: ShapeHandle, edge: ShapeHandle, r: number): FilletTool | undefined {
    const k = this.k;
    const eps = 1e-3, onFace = 1e-5;
    const point = (p: Vec3) => k.makeVertex(p[0], p[1], p[2]);
    const at = this.corner(solid, edge);
    if (!at) return undefined;
    const { sides, station, inward } = at;
    const inner = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => station(i / 10));
    const mid = inner[4]!;
    const angleAt = (s: { across: [Vec3, Vec3] }) => Math.acos(Math.min(1, Math.max(-1, dot(inward(s, 0), inward(s, 1)))));
    const between = angleAt(mid);
    if (between < 1e-6 || Math.PI - between < 1e-6) return undefined;
    const lofted = () => this.loftedTool(at, r);
    // Clipping a whole section to both faces only works up to a square corner. See loftedTool.
    if (between > Math.PI / 2 + 1e-9) return lofted();
    for (const s of inner) {
      if (Math.abs(angleAt(s) - between) > 1e-6) return lofted();
      for (let i = 0; i < 2; i++) {
        if (k.surfaceType(sides[i]!) === "plane") continue;
        if (Math.hypot(...sub(inward(s, i), inward(mid, i))) > 1e-6) return lofted();
      }
    }
    const reach = r / Math.tan(between / 2);
    // Too big a radius fits nowhere, and a face curved across the edge is off the tangent point everywhere.
    const fits = inner.find((s) => sides.every((f, i) => k.distanceBetween(f, point(add(s.p, scale(inward(s, i), reach)))) < onFace));
    if (!fits) return lofted();
    const bisector = norm(add(inward(fits, 0), inward(fits, 1)));
    // In a concave corner the space between the faces is empty; in a convex one it is the solid.
    const concave = !k.containsPoint(solid, vec(add(fits.p, scale(bisector, eps))));

    const sectionAt = (s: ReturnType<typeof station>) => {
      const [a, b] = [inward(s, 0), inward(s, 1)] as [Vec3, Vec3];
      const onA = add(s.p, scale(a, reach)), onB = add(s.p, scale(b, reach));
      const arcMid = add(s.p, scale(norm(add(a, b)), r / Math.sin(between / 2) - r));
      return k.makeFace(k.makeWire([
        k.makeLineEdge(vec(s.p), vec(onA)),
        k.makeArcEdge(vec(onA), vec(arcMid), vec(onB)),
        k.makeLineEdge(vec(onB), vec(s.p)),
      ]));
    };
    const start = station(0);
    const section = sectionAt(start);
    let shape = k.curveType(edge) === "line"
      ? k.extrude(section, ...scale(start.dir, k.curveLength(edge)))
      : k.pipe(section, k.makeWire([edge]));
    sides.forEach((f, i) => {
      const away = inward(fits, 1 - i);
      const normal = this.normalAt(f, fits.p);
      const size = dot(normal, away) > 0 ? reach + r : -(reach + r);
      const footprint = k.surfaceType(f) === "plane" ? k.extrude(f, ...scale(normal, size)) : k.thicken(f, size, 1e-3);
      shape = k.common(shape, footprint);
    });
    return this.faces(shape).length === 0 ? undefined : { shapes: [shape], concave, ends: [[section], [sectionAt(station(1))]] };
  }

  /**
   * A fillet whose section changes along the edge, or whose face curves across it, as on a cone or a sphere.
   * The rolling ball is solved against both surfaces at stations along the edge, and its sections are lofted.
   * Each section reaches past both faces, so clipping to them gives the faces' true shape.
   */
  loftedTool(at: NonNullable<ReturnType<Evaluator["corner"]>>, r: number): FilletTool | undefined {
    const k = this.k;
    const STATIONS = 24; // sections along the edge; enough that the loft between them stays within tolerance
    const onFace = 1e-5;
    const { sides, station, inward, concave } = at;
    const mid = station(0.5);
    // The ball sits outside the solid in a concave corner, and inside it in a convex one.
    const side = concave ? 1 : -1;
    const onSurface = (f: ShapeHandle, x: Vec3) => {
      const { u, v } = k.uvFromPoint(f, vec(x));
      return { q: tuple(k.pointOnSurface(f, u, v)), n: norm(tuple(k.surfaceNormal(f, u, v))) };
    };
    const ends = [station(0).p, station(1).p] as const;
    const closed = Math.hypot(...sub(ends[0], ends[1])) < 1e-7;
    const solved: Array<{ s: ReturnType<typeof station>; c: Vec3; qa: Vec3; qb: Vec3 }> = [];
    let fits = false, size = 0;
    const wide: boolean[] = [];
    for (let j = 0; j <= STATIONS; j++) {
      const s = station(j / STATIONS);
      const [a, b] = [inward(s, 0), inward(s, 1)];
      const angle = Math.acos(Math.min(1, Math.max(-1, dot(a, b))));
      if (angle < 1e-6 || Math.PI - angle < 1e-6) return undefined;
      wide.push(angle > Math.PI / 2 + 1e-9);
      // Newton in the plane square to the edge, until the center is r from both surfaces.
      const e1 = norm(a), e2 = norm(cross(s.dir, e1));
      let c = add(s.p, scale(norm(add(a, b)), r / Math.sin(angle / 2)));
      let contacts = sides.map((f) => onSurface(f, c));
      for (let it = 0; it < 50; it++) {
        const g = contacts.map(({ q, n }) => dot(n, sub(c, q)) - side * r);
        if (Math.max(...g.map(Math.abs)) < 1e-9) break;
        const [n0, n1] = [contacts[0]!.n, contacts[1]!.n];
        const [a0, b0, a1, b1] = [dot(n0, e1), dot(n0, e2), dot(n1, e1), dot(n1, e2)];
        const det = a0 * b1 - a1 * b0;
        if (Math.abs(det) < 1e-9) return undefined;
        c = add(c, add(scale(e1, (-g[0]! * b1 + g[1]! * b0) / det), scale(e2, (-g[1]! * a0 + g[0]! * a1) / det)));
        contacts = sides.map((f) => onSurface(f, c));
      }
      if (contacts.some(({ q, n }) => Math.abs(dot(n, sub(c, q)) - side * r) > 1e-6)) return undefined;
      // Each contact lies on its own face's side of the edge.
      if (contacts.some(({ q }, i) => dot(sub(q, s.p), inward(s, i)) <= 0)) return undefined;
      fits ||= contacts.every(({ q }, i) => k.distanceBetween(sides[i]!, k.makeVertex(...q)) < onFace);
      size = Math.max(size, Math.hypot(...sub(c, s.p)) + r);
      const [qa, qb] = contacts.map((x) => x.q) as [Vec3, Vec3];
      solved.push({ s, c, qa, qb });
    }
    // Too big a radius fits nowhere.
    if (!fits) return undefined;
    const line = (x: Vec3, y: Vec3) => k.makeLineEdge(vec(x), vec(y));
    // A loft cannot close on itself, so a closed edge is lofted in two halves.
    const half = STATIONS / 2;
    const lofted = (wires: ShapeHandle[]) => closed
      ? k.fuse(k.loft(wires.slice(0, half + 1), true, false), k.loft(wires.slice(half), true, false))
      : k.loft(wires, true, false);
    const footprints = sides.map((f) => {
      const normal = this.normalAt(f, mid.p);
      return k.surfaceType(f) === "plane" ? k.extrude(f, ...scale(normal, side * size)) : k.thicken(f, side * size, 1e-3);
    });
    const past = (c: Vec3, x: Vec3) => add(x, scale(norm(sub(x, c)), r));
    const arc = (c: Vec3, a: Vec3, b: Vec3) => k.makeArcEdge(vec(a), vec(add(c, scale(norm(add(sub(a, c), sub(b, c))), r))), vec(b));
    const clip = (piece: ShapeHandle, by: ShapeHandle[]) => by.reduce((s, f) => k.common(s, f), piece);
    let pieces: Array<{ wires: ShapeHandle[]; by: ShapeHandle[] }>;
    if (wide.every((w) => !w)) {
      pieces = [{ wires: solved.map(({ s, c, qa, qb }) => k.makeWire([
        arc(c, qa, qb), line(qb, past(c, qb)), line(past(c, qb), past(c, s.p)), line(past(c, s.p), past(c, qa)), line(past(c, qa), qa),
      ])), by: footprints }];
    } else {
      // A footprint's wall at the edge runs along its face's normal, so in a corner wider than square it cuts into
      // the fillet. There the section is split on the line from the edge to the ball's center, and each half,
      // within a right angle of its own face, is clipped to that face alone.
      pieces = sides.map((_, i) => ({ wires: solved.map(({ s, c, qa, qb }) => {
        const q = i === 0 ? qa : qb, split = add(c, scale(norm(sub(s.p, c)), r));
        return k.makeWire([arc(c, q, split), line(split, past(c, s.p)), line(past(c, s.p), past(c, q)), line(past(c, q), q)]);
      }), by: [footprints[i]!] }));
    }
    const shapes = pieces.map(({ wires, by }) => clip(lofted(wires), by)).filter((s) => this.faces(s).length > 0);
    // A section's contacts are projected onto curved faces, so it can be slightly off flat; then its end cannot run on.
    const endAt = (j: number) => {
      try {
        return pieces.map(({ wires }) => k.makeFace(wires[j]!));
      } catch {
        return [];
      }
    };
    return shapes.length === 0 ? undefined : { shapes, concave, ends: [endAt(0), endAt(STATIONS)] };
  }

  /** One edge per profile segment, in order, or a wire for a segment the kernel makes, such as a projection. */
  segmentEdges(p: Profile): ShapeHandle[] {
    const k = this.k;
    const on = (q: readonly number[]) => vec([q[0]!, q[1]!, 0]);
    return p.segments.map((s) => {
      if (s.t === "project") return this.projected(s.ref, s.on);
      if (s.t === "band") return this.band(s.curve, s.start, s.distance);
      if (s.t === "line") return k.makeLineEdge(on(s.a), on(s.b));
      if (s.t === "circle") return k.makeCircleEdge(on(s.c), vec([0, 0, 1]), s.r);
      if (s.t === "spline") {
        // Not k.interpolatePointsWithTangents: OCCT scales its end tangent wrongly. See spline.ts.
        const c = interpolateWithTangents(s.through.map((q) => [q[0]!, q[1]!, 0] as Vec3), [s.start[0]!, s.start[1]!, 0], [s.end[0]!, s.end[1]!, 0]);
        return k.makeBSplineEdge(c.poles.flat(), [], c.knots, c.mults, 3);
      }
      if (s.t === "closedSpline") {
        // Not k.interpolatePoints(points, true): OCCT doubles the knot at the first point. See spline.ts.
        const c = interpolatePeriodic(s.through.map((q) => [q[0]!, q[1]!, 0] as Vec3));
        return k.makeBSplineEdge(c.poles.flat(), [], c.knots, c.mults, 3, true);
      }
      return k.makeCircleArc(on(s.c), vec([0, 0, 1]), s.r, s.a0, s.a1);
    });
  }

  /** A closed chain of edges flattened along the plane's z, as a wire in its sketch. Exact: projection moves the poles. */
  projected(ref: EdgeRef, on: Plane | FaceRef | undefined): ShapeHandle {
    const k = this.k, where: Where = { op: "project", src: sketchSrc(ref) ?? { file: "<unknown>", line: 0, col: 0 } };
    const bad = (msg: string, hint: string) => new CadError("BAD_PROFILE", msg, where.src, hint);
    const found = this.chains(where, ref);
    if (found.length !== 1) throw bad(`the selected edges make ${found.length} separate chains`, "Select edges that run end to end around once.");
    const plane = this.sketchPlane(where, on) ?? { at: [0, 0, 0], z: [0, 0, 1] };
    const m = invert(frame(plane.at, plane.z, plane.x));
    const flat = (q: Vec3) => [...apply(m, q).slice(0, 2), 0] as Vec3;
    const edges = found[0]!.edges.flatMap((e) => {
      const c = this.nurbsOf(e);
      const poles = c.poles.map(flat);
      // A curve's ends can miss its vertices by the edge's tolerance, which a fuzzy union widens, and a fitted curve's by
      // the fit; a wire joins only within 1e-7, so the ends are put back on the edge's own vertices, which neighbors share.
      if (!c.periodic) {
        const ends = k.getSubShapes(e, "vertex").map((v) => flat(tuple(k.vertexPosition(v))));
        const snap = (i: number) => {
          poles[i] = ends.reduce((x, y) => (Math.hypot(...sub(y, poles[i]!)) < Math.hypot(...sub(x, poles[i]!)) ? y : x));
        };
        if (ends.length) [0, poles.length - 1].forEach(snap);
      }
      // An edge along z projects to a point.
      if (poles.every((q) => Math.hypot(q[0] - poles[0]![0], q[1] - poles[0]![1]) < 1e-7)) return [];
      return [k.makeBSplineEdge(poles.flat(), c.weights, c.knots, c.mults, c.degree, c.periodic)];
    });
    let face: ShapeHandle | undefined;
    try {
      face = k.makeFace(k.makeWire(edges));
    } catch {
      face = undefined;
    }
    if (!face || !k.isValid(face)) {
      throw bad("the projected edges do not make one closed outline", "Select a chain that closes, and that does not cross itself seen along the plane's z.");
    }
    return k.outerWire(face);
  }

  /** The outline around an open curve, distance away on every side, with round ends. */
  band(curve: Segment[], start: [number, number], distance: number): ShapeHandle {
    const k = this.k, src = sketchSrc(curve) ?? { file: "<unknown>", line: 0, col: 0 };
    const edges = this.segmentEdges({ segments: curve });
    const wires = k.getSubShapes(k.offsetWire2D(k.makeWire(edges), distance, JoinType.Intersection), "wire");
    if (wires.length !== 1) {
      throw new CadError("BAD_OFFSET", `offset of the open curve from [${start}] by ${distance} leaves ${wires.length} outlines, not 1`, src,
        "A distance wider than a bend's radius can fold the outline; use a smaller distance.");
    }
    return wires[0]!;
  }

  /** The profile's face, or the faces picked from a sketch, as one face or a compound of them. */
  face(n: Where, p: Profile, edges: ShapeHandle[]) {
    if (!p.region) return this.loopFace(n, p, edges);
    const k = this.k;
    const { loops, pick } = p.region;
    let at = 0;
    const faces = loops.map((l) => this.loopFace(n, l.profile, edges.slice(at, at += l.profile.segments.length)));
    // Fusing keeps every region the outlines bound as its own face.
    const cells = faces.length === 1 ? faces : k.getSubShapes(k.fuseAll(faces), "face");
    const within = (f: ShapeHandle, q: Vec3) => k.distanceBetween(f, k.makeVertex(...q)) < 1e-7;
    const ids = cells.map((c) => {
      const q = this.interiorPoint(c);
      return loops.filter((_, i) => within(faces[i]!, q)).map((l) => l.name);
    });
    const idOf = (names: string[]) => names.join("&") || "outside";
    const picked = pick === "all" ? cells : cells.filter((c, i) => pick.some((want) => typeof want === "string"
      ? sameSet(ids[i]!, want.split("&").map((x) => x.trim()))
      : within(c, [want[0], want[1], 0])));
    for (const want of pick === "all" ? [] : pick) {
      const found = typeof want === "string"
        ? ids.some((x) => sameSet(x, want.split("&").map((y) => y.trim())))
        : cells.some((c) => within(c, [want[0], want[1], 0]));
      if (!found) {
        throw new CadError("BAD_PROFILE", `the sketch has no profile ${typeof want === "string" ? `"${want}"` : `at [${want}]`}`, n.src,
          `Profiles: ${[...new Set(ids.map(idOf))].sort().join(", ")}`);
      }
    }
    // Neighbors picked together become one face, with no wall between them, and split arcs join up again.
    return k.unifySameDomain(picked.length === 1 ? picked[0]! : k.fuseAll(picked));
  }

  /** A point inside a face: the middle of its largest mesh triangle. */
  interiorPoint(face: ShapeHandle): Vec3 {
    const { positions: x, indices: t } = this.k.tessellate(face);
    let best: Vec3 = [0, 0, 0], most = -1;
    for (let i = 0; i < t.length; i += 3) {
      const [a, b, c] = [t[i]!, t[i + 1]!, t[i + 2]!].map((j) => [x[3 * j]!, x[3 * j + 1]!, x[3 * j + 2]!] as Vec3) as [Vec3, Vec3, Vec3];
      const area = Math.hypot(...cross(sub(b, a), sub(c, a)));
      if (area > most) [best, most] = [scale(add(add(a, b), c), 1 / 3), area];
    }
    return best;
  }

  loopFace(n: Where, p: Profile, edges: ShapeHandle[]) {
    const k = this.k;
    let wire = k.makeWire(edges.flatMap((e) => k.getSubShapes(e, "edge")));
    for (const distance of p.offsets ?? []) {
      // The kernel keeps corners sharp, but fails where two edges join a fraction of a degree off tangent, as edges
      // sewn from fitted faces can, and on long splines bent tighter than the distance; there the outline is offset
      // through arcs, rounding its corners.
      let made: ShapeHandle;
      try {
        made = k.offsetWire2D(wire, distance, JoinType.Intersection);
      } catch {
        made = this.offsetByArcs(wire, distance);
      }
      const wires = k.getSubShapes(made, "wire");
      if (wires.length !== 1 || wires[0] === undefined) {
        throw new CadError(
          "BAD_OFFSET",
          `offset by ${distance} leaves ${wires.length} outlines, not 1`,
          n.src,
          "An inward offset can use up or split the outline. Use a smaller distance.",
        );
      }
      wire = wires[0];
    }
    return k.makeFace(wire);
  }

  /**
   * The edges of a closed wire in order around it, each with its parameters from its start to its end along the wire.
   */
  wireRun(wire: ShapeHandle) {
    const k = this.k;
    const rest = k.getSubShapes(wire, "edge").map((e) => {
      const { first, last } = k.curveParameters(e);
      return { e, first, last, a: tuple(k.curvePointAtParam(e, first)), b: tuple(k.curvePointAtParam(e, last)) };
    });
    const out = [{ e: rest[0]!.e, from: rest[0]!.first, to: rest[0]!.last }];
    let end = rest.shift()!.b;
    while (rest.length) {
      const gap = (q: Vec3) => Math.hypot(...sub(q, end));
      const i = rest.reduce((best, x, j) => (Math.min(gap(x.a), gap(x.b)) < Math.min(gap(rest[best]!.a), gap(rest[best]!.b)) ? j : best), 0);
      const x = rest.splice(i, 1)[0]!, forward = gap(x.a) <= gap(x.b);
      out.push(forward ? { e: x.e, from: x.first, to: x.last } : { e: x.e, from: x.last, to: x.first });
      end = forward ? x.b : x.a;
    }
    return out;
  }

  /**
   * An offset of a closed wire the kernel cannot offset as it is, as OCCT's own offset does with its approximation
   * option: the outline is approximated within FIT by tangent arcs, two per span (biarcs), which the kernel offsets
   * reliably even where a bend tighter than the distance folds the offset or a notch narrower than it closes. The
   * offset arcs that come from one edge of the outline and meet tangent are then fitted again as one cubic, so a wall
   * is one face, not hundreds, and a crease where the offset folds stays sharp.
   */
  offsetByArcs(wire: ShapeHandle, distance: number): ShapeHandle {
    const k = this.k, run = this.wireRun(wire);
    const unit = (v: Vec3) => scale(v, 1 / Math.hypot(...v));
    const left = (v: Vec3): Vec3 => [-v[1], v[0], 0];
    /** An arc from p leaving along t and ending at q, as its center and signed radius, or a line where it is straight. */
    const arc = (p: Vec3, t: Vec3, q: Vec3) => {
      const chord = sub(q, p), side = dot(chord, left(t));
      if (Math.abs(side) < 1e-9 * dot(chord, chord)) return { p, q, t, end: t };
      const r = dot(chord, chord) / (2 * side), u = unit(chord);
      return { p, q, t, c: add(p, scale(left(t), r)), r, end: sub(scale(u, 2 * dot(t, u)), t) };
    };
    const miss = (a: ReturnType<typeof arc>, x: Vec3) => {
      if (!a.c) {
        const d = sub(a.q, a.p), s = Math.max(0, Math.min(1, dot(sub(x, a.p), d) / dot(d, d)));
        return Math.hypot(...sub(x, add(a.p, scale(d, s))));
      }
      return Math.abs(Math.hypot(...sub(x, a.c)) - Math.abs(a.r!));
    };
    /** The biarc from p0 along t0 to p1 arriving along t1, its two arcs meeting tangent halfway between their tangents' reach. */
    const biarc = (p0: Vec3, t0: Vec3, p1: Vec3, t1: Vec3) => {
      const v = sub(p1, p0), c = 1 - dot(t0, t1), vt = dot(v, add(t0, t1));
      const reach = c < 1e-12 ? dot(v, v) / (4 * dot(v, t0)) : (-vt + Math.sqrt(vt * vt + 2 * c * dot(v, v))) / (2 * c);
      const j = scale(add(add(p0, scale(t0, reach)), sub(p1, scale(t1, reach))), 1 / 2);
      const first = arc(p0, t0, j);
      return [first, arc(j, first.end, p1)];
    };
    const arcs: ReturnType<typeof arc>[] = [];
    for (const { e, from, to } of run) {
      const at = (u: number) => tuple(k.curvePointAtParam(e, u));
      const along = (u: number) => scale(unit(tuple(k.curveTangent(e, u))), Math.sign(to - from));
      const fit = (u0: number, u1: number, depth: number): void => {
        const pair = biarc(at(u0), along(u0), at(u1), along(u1));
        const worst = Math.max(...[0.2, 0.4, 0.6, 0.8].map((f) => at(u0 + (u1 - u0) * f)).map((x) => Math.min(...pair.map((a) => miss(a, x)))));
        if (worst <= FIT / 4 || depth > 12) arcs.push(...pair);
        else [fit(u0, (u0 + u1) / 2, depth + 1), fit((u0 + u1) / 2, u1, depth + 1)];
      };
      const spans = Math.max(2, Math.ceil(k.curveLength(e) / 5));
      for (let i = 0; i < spans; i++) fit(from + ((to - from) * i) / spans, from + ((to - from) * (i + 1)) / spans, 0);
    }
    const approx = k.makeWire(arcs.filter((a) => Math.hypot(...sub(a.q, a.p)) > 1e-9)
      .map((a) => (a.c ? k.makeTangentArc(vec(a.p), vec(a.t), vec(a.q)) : k.makeLineEdge(vec(a.p), vec(a.q)))));
    let wires: ShapeHandle[];
    try {
      wires = k.getSubShapes(k.offsetWire2D(approx, distance, JoinType.Arc), "wire");
    } catch {
      wires = [];
    }
    if (wires.length !== 1) return k.makeCompound(wires);
    // Runs of offset edges from one source edge, meeting tangent.
    const sources = run.map((x) => x.e), pieces = this.wireRun(wires[0]!);
    const tangent = (x: (typeof pieces)[number], u: number) => scale(unit(tuple(k.curveTangent(x.e, u))), Math.sign(x.to - x.from));
    const runs: (typeof pieces)[] = [];
    let source = -1;
    for (const x of pieces) {
      const s = this.segmentOf(x.e, sources), prev = runs.at(-1)?.at(-1);
      if (prev && s === source && dot(tangent(prev, prev.to), tangent(x, x.from)) > Math.cos(DEG)) runs.at(-1)!.push(x);
      else runs.push([x]);
      source = s;
    }
    // The last run continues into the first where they meet tangent on one source edge.
    if (runs.length > 1) {
      const last = runs.at(-1)!, head = runs[0]!, a = last.at(-1)!, b = head[0]!;
      if (this.segmentOf(a.e, sources) === this.segmentOf(b.e, sources) && dot(tangent(a, a.to), tangent(b, b.from)) > Math.cos(DEG)) {
        runs[0] = [...runs.pop()!, ...head];
      }
    }
    const edges = runs.map((r) => {
      if (r.length === 1) return r[0]!.e;
      const lengths = r.map((x) => k.curveLength(x.e)), total = lengths.reduce((a, b) => a + b);
      const ends = [tuple(k.curvePointAtParam(r[0]!.e, r[0]!.from)), tuple(k.curvePointAtParam(r.at(-1)!.e, r.at(-1)!.to))];
      const point = (q: number) => {
        if (q === 0) return ends[0]!;
        if (q === 1) return ends[1]!;
        let s = q * total, i = 0;
        while (i < r.length - 1 && s > lengths[i]!) s -= lengths[i++]!;
        const x = r[i]!;
        return tuple(k.curvePointAtParam(x.e, x.from + ((x.to - x.from) * s) / lengths[i]!));
      };
      const c = fitCurve(point, FIT / 4);
      if (!c) return undefined;
      const each = c.knots.filter((q, i) => !i || q !== c.knots[i - 1]);
      return k.makeBSplineEdge(c.poles.flat(), [], each, each.map((q) => c.knots.filter((y) => y === q).length), 3);
    });
    // Where a run is too wiggly to fit, the arcs are kept.
    return edges.every((e) => e) ? k.makeWire(edges as ShapeHandle[]) : wires[0]!;
  }

  selectFaces(n: Where, shape: ShapeHandle, e: Named, names: string[]) {
    const fs = this.faces(shape);
    const out = fs.filter((f) => {
      const t = e.tags.get(this.hash(f));
      return t && names.some((name) => tagNames(t).some((own) => matches(own, name)));
    });
    if (out.length === 0) throw this.noMatch(n, `faces ${names.join(", ")}`, e);
    return out;
  }

  selectEdges(n: Where, solid: ShapeHandle, e: Named, sel: EdgeSel) {
    const k = this.k;
    if ((e as Evaluated).mesh) {
      const out = this.meshEdges(e as Evaluated).filter(({ names }) => sel.filters.every((f) => f.kind === "of" && names.some((name) => matches(name, f.face))))
        .map((x) => x.edge);
      if (!out.length) throw this.noMatch(n, "edges", e);
      return out;
    }
    const edgeFaces = new Map<number, string[]>();
    for (const f of this.faces(solid)) {
      const t = e.tags.get(this.hash(f)), own = t ? tagNames(t) : [""];
      for (const edge of k.getSubShapes(f, "edge")) {
        const h = this.hash(edge);
        edgeFaces.set(h, [...(edgeFaces.get(h) ?? []), ...own]);
      }
    }
    // A trimmed surface's edge lies beside the tool face that cut it.
    for (const [h, name] of e.rims ?? []) edgeFaces.set(h, [...(edgeFaces.get(h) ?? []), name]);
    const seen = new Set<number>();
    const out = k.getSubShapes(solid, "edge").filter((edge) => {
      const h = this.hash(edge);
      if (seen.has(h)) return false;
      seen.add(h);
      const names = edgeFaces.get(h) ?? [];
      return sel.filters.every((f) => {
        if (f.kind === "of") return names.some((name) => matches(name, f.face));
        if (f.kind === "curve") return k.curveType(edge) === f.curve;
        if (k.curveType(edge) !== "line") return false;
        const [v0, v1] = k.getSubShapes(edge, "vertex");
        if (v0 === undefined || v1 === undefined) return false;
        const p0 = tuple(k.vertexPosition(v0)), p1 = tuple(k.vertexPosition(v1));
        const d = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
        const len = Math.hypot(...d);
        return Math.abs(d["xyz".indexOf(f.axis)]!) / len > 1 - 1e-6;
      });
    });
    if (out.length === 0) throw this.noMatch(n, "edges", e);
    return out;
  }

  noMatch(n: Where, what: string, e: Named) {
    const names = [...new Set([...e.tags.values()].flatMap(tagNames))].sort();
    return new CadError(
      "EMPTY_SELECTION",
      `${n.op} selected no ${what}`,
      n.src,
      `Available faces: ${names.join(", ")}`,
    );
  }
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/** "mount" matches "mount[2].side"; "mount[2]" and "mount[2].side" match themselves. */
function matches(faceName: string, sel: string) {
  return faceName === sel || faceName.startsWith(sel + ".") || faceName.startsWith(sel + "[");
}

/**
 * The name of each solid in a STEP file, in the order the plain import gives them: the instance
 * that holds it, with the file's suffixes dropped and repeats numbered. Empty when they do not line up.
 */
function stepSolidNames(k: OcctKernel, data: string): string[] {
  const doc = k.importXCAFFromSTEP(data);
  try {
    const out: string[] = [];
    const visit = (label: LabelTag, name: string) => {
      const ref = doc.getReferredLabel(label) ?? label;
      // A component is named after its instance, else the shape it places, else its parent; skip names OCCT makes up.
      const own = [label, ref].map((l) => doc.getLabelInfo(l).name).find((n) => n && !/^(=>|(SOLID|SHELL|COMPOUND|ASSEMBLY)$)/.test(n));
      name = own ?? name;
      const children = doc.getChildren(ref);
      if (children.length) return children.forEach((c) => visit(c, name));
      const shape = doc.getLabelInfo(ref).shapeHandle;
      const count = shape ? k.getSubShapes(shape, "solid").length : 0;
      const base = name.replace(/_*:\d+$/, "").replace(/_+$/, "") || "solid";
      for (let i = 0; i < count; i++) out.push(base);
    };
    for (const r of doc.getRoots()) visit(r, "");
    const total = new Map<string, number>();
    for (const n of out) total.set(n, (total.get(n) ?? 0) + 1);
    const seen = new Map<string, number>();
    return out.map((n) => {
      if (total.get(n) === 1) return n;
      const i = (seen.get(n) ?? 0) + 1;
      seen.set(n, i);
      return `${n}-${i}`;
    });
  } catch {
    return [];
  } finally {
    doc.close();
  }
}

function hintFor(n: Solid) {
  if (n.op === "fillet" || n.op === "chamfer") {
    return "The radius may be too large for the adjacent faces or for a corner where selected edges meet. Try a smaller radius.";
  }
  if (n.op === "cut" || n.op === "intersect") return "The tools may not overlap the body.";
  if (n.op === "importStep") return "Check that the file is a valid STEP file with solid geometry.";
  return undefined;
}

// --- Assembly solving -------------------------------------------------------

type Mat = number[]; // 3x4 row-major
const IDENTITY: Mat = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0];

function mul(a: Mat, b: Mat): Mat {
  const o: number[] = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 4; c++) {
      let v = c === 3 ? a[r * 4 + 3]! : 0;
      for (let i = 0; i < 3; i++) v += a[r * 4 + i]! * b[i * 4 + c]!;
      o.push(v);
    }
  }
  return o;
}
function invert(m: Mat): Mat {
  const [a, b, c, x, d, e, f, y, g, h, i, z] = m as [number, number, number, number, number, number, number, number, number, number, number, number];
  return [a, d, g, -(a * x + d * y + g * z), b, e, h, -(b * x + e * y + h * z), c, f, i, -(c * x + f * y + i * z)];
}
const norm = (v: Vec3): Vec3 => {
  const l = Math.hypot(...v);
  return [v[0] / l, v[1] / l, v[2] / l];
};
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0],
];
function frame(o: Vec3, zIn: Vec3, xIn?: Vec3): Mat {
  const z = norm(zIn);
  const hint: Vec3 = xIn ?? (Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]);
  const y = norm(cross(z, hint));
  const x = cross(y, z);
  return [x[0], y[0], z[0], o[0], x[1], y[1], z[1], o[1], x[2], y[2], z[2], o[2]];
}

function isRef(p: PortDef | PortRef): p is PortRef {
  return "owner" in p;
}

/** One place of an instance in the tree. An instance can be placed more than once, so links and checks resolve by place. */
interface Node {
  path: string;
  inst: Instance;
  children: Map<Instance, Node>;
}
const WORLD_NODE: Node = { path: "", inst: world.owner, children: new Map() };

function tree(inst: Instance, path: string): Node {
  const node: Node = { path, inst, children: new Map() };
  for (const [name, c] of Object.entries(inst.children)) {
    if (node.children.has(c)) {
      throw new CadError("PLACED_TWICE", `${c.typeName} is placed twice in ${inst.typeName}`, c.src, "Place it again with place(instance).");
    }
    node.children.set(c, tree(c, path ? `${path}/${name}` : name));
  }
  return node;
}
/** Where `inst` sits within `scope`: the scope itself, one of its children, or else the first match further down. */
function find(scope: Node, inst: Instance): Node | undefined {
  if (scope.inst === inst) return scope;
  const direct = scope.children.get(inst);
  if (direct) return direct;
  for (const c of scope.children.values()) {
    const n = find(c, inst);
    if (n) return n;
  }
  return undefined;
}

/** Resolves an exposed port down to its part and local frame. */
function resolvePort(ref: PortRef, scope: Node, src: Src): { leaf: Node; def: PortDef } {
  if (isWorld(ref.owner)) return { leaf: WORLD_NODE, def: ref.owner.ports[ref.name] as PortDef };
  const owner = find(scope, ref.owner);
  if (!owner) throw new CadError("BAD_MATE", `Mate references a part outside ${scope.inst.typeName}`, src);
  const p = ref.owner.ports[ref.name]!;
  return isRef(p) ? resolvePort(p, owner, src) : { leaf: owner, def: p };
}

type Pose = ReadonlyMap<string, number>; // joint path -> value
const isJoint = (m: MateDef): m is JointDef => "kind" in m;
const jointValue = (j: JointDef) => (j.kind === "revolute" ? j.angle : j.gap);
const childPath = (node: Node, name: string) => (node.path ? `${node.path}/${name}` : name);

/** A mate or joint, with the place it was written in. A joint has its path. */
interface Link {
  m: MateDef;
  scope: Node;
  path?: string;
}
function collectJoints(node: Node, out: Array<[string, JointDef]>) {
  for (const [name, j] of Object.entries(node.inst.joints)) out.push([childPath(node, name), j]);
  for (const c of node.children.values()) collectJoints(c, out);
}
/** Checks each motion against the joints it moves and turns it into tracks. */
function collectMotions(node: Node, named: Array<[string, JointDef]>, out: MotionResult[]) {
  for (const [name, m] of Object.entries(node.inst.motions ?? {}) as Array<[string, MotionDef]>) {
    const path = childPath(node, name);
    const tracks = new Map<string, Array<[number, number, Ease]>>();
    let last = -Infinity;
    for (const { t, pose, ease = m.ease ?? "linear" } of m.keys) {
      if (!EASES.includes(ease)) {
        throw new CadError("BAD_MOTION", `Motion "${path}" has no ease "${ease}"`, m.src, `Eases: ${EASES.join(", ")}`);
      }
      if (!Number.isFinite(t) || t < 0 || t <= last) {
        throw new CadError("BAD_MOTION", `Motion "${path}" has key t=${t} after t=${last}`, m.src, "Keys need t >= 0, rising.");
      }
      last = t;
      for (const [rel, value] of Object.entries(pose)) {
        const joint = childPath(node, rel);
        const j = named.find(([p]) => p === joint)?.[1];
        if (!j) {
          throw new CadError("NO_SUCH_JOINT", `Motion "${path}" moves no joint "${rel}"`, m.src, `Joints: ${named.map(([p]) => p).join(", ") || "none"}`);
        }
        if (!(value >= j.min && value <= j.max)) {
          throw new CadError("JOINT_OUT_OF_RANGE", `Motion "${path}" sets "${rel}" to ${value}, outside ${j.min} to ${j.max}`, m.src);
        }
        if (!tracks.has(joint)) tracks.set(joint, []);
        tracks.get(joint)!.push([t, value, ease]);
      }
    }
    if (tracks.size === 0) throw new CadError("BAD_MOTION", `Motion "${path}" moves no joints`, m.src);
    out.push({ path, duration: last, tracks: [...tracks].map(([joint, keys]) => ({ joint, keys })), src: m.src });
  }
  for (const c of node.children.values()) collectMotions(c, named, out);
}
function collectLinks(node: Node, out: Link[]) {
  const links: Link[] = [
    ...node.inst.mates.map((m) => ({ m, scope: node })),
    ...Object.entries(node.inst.joints).map(([name, m]) => ({ m, scope: node, path: childPath(node, name) })),
  ];
  for (const { m } of links) {
    if (resolvePort(m.a, node, m.src).leaf === WORLD_NODE || resolvePort(m.b, node, m.src).leaf === WORLD_NODE) {
      throw new CadError("BAD_MATE", "world can only be mated in an assembly's ground", m.src, "Move this mate to ground: mate(world, port).");
    }
  }
  out.push(...links);
  for (const c of node.children.values()) collectLinks(c, out);
}

/** Places every part as one tree of links, growing outward from the ground, or else the first part. */
function solve(root: Node, leaves: Node[], pose: Pose): { at: Map<Node, Mat>; joints: JointResult[]; sequence: SequenceStep[]; ground?: string } {
  const pending: Link[] = [];
  collectLinks(root, pending);

  // The world frame is a part already placed at the origin; without a ground, the first part is.
  const ground = root.inst.ground;
  let fixed = leaves[0]!, grounded: string | undefined;
  if (ground) {
    const ends = [resolvePort(ground.a, root, ground.src).leaf, resolvePort(ground.b, root, ground.src).leaf];
    const own = ends.find((e) => e !== WORLD_NODE);
    grounded = own && leaves.includes(own) ? own.path : undefined;
    if (isJoint(ground) || ends.filter((e) => e === WORLD_NODE).length !== 1 || grounded === undefined) {
      throw new CadError("BAD_MATE", `The ground of ${root.inst.typeName} must be mate(world, port) with a port of its own part`, ground.src);
    }
    fixed = WORLD_NODE;
    pending.push({ m: ground, scope: root });
  }
  const placed = new Map<Node, Mat>([[fixed, IDENTITY]]);
  const parent = new Map<Node, Node>();
  const approach = new Map<Node, Vec3>();
  const joints: Array<{ result: JointResult; moving: Node }> = [];

  const place = ({ m, scope, path }: Link) => {
    const a = resolvePort(m.a, scope, m.src), b = resolvePort(m.b, scope, m.src);
    const aAt = placed.get(a.leaf), bAt = placed.get(b.leaf);
    if (aAt && bAt) {
      throw new CadError(
        "OVER_CONSTRAINED",
        `${a.leaf.inst.typeName} and ${b.leaf.inst.typeName} are already placed by other mates or joints`,
        m.src,
        "Links must form a tree in this version, so closed loops are not supported. Remove the extra link.",
      );
    }
    if (!aAt && !bAt) return false;
    const [fixed, fixedAt, moving] = aAt ? [a, aAt, b] : [b, bAt!, a];

    let { gap, angle } = m;
    if (isJoint(m)) {
      const value = pose.get(path!) ?? jointValue(m);
      if (value < m.min - 1e-9 || value > m.max + 1e-9) {
        throw new CadError(
          "JOINT_OUT_OF_RANGE",
          `Joint "${path}" is at ${value}, outside ${m.min} to ${m.max}`,
          m.src,
          "Change the value or widen min and max.",
        );
      }
      if (m.kind === "revolute") angle = value;
      else gap = value;
    }
    const world = mul(fixedAt, frame(fixed.def.at, fixed.def.z, fixed.def.x));
    const offset = mul(world, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, gap]);
    // Facing: rotate 180 degrees about local X, then spin about the mated axis.
    // This relation is symmetric, so it holds whichever side is the moving one.
    const rad = angle * DEG, cs = Math.cos(rad), sn = Math.sin(rad);
    const facing = mul(offset, [1, 0, 0, 0, 0, -1, 0, 0, 0, 0, -1, 0]);
    const target = mul(facing, [cs, -sn, 0, 0, sn, cs, 0, 0, 0, 0, 1, 0]);
    placed.set(moving.leaf, mul(target, invert(frame(moving.def.at, moving.def.z, moving.def.x))));
    parent.set(moving.leaf, fixed.leaf);
    approach.set(moving.leaf, [world[2]!, world[6]!, world[10]!].map(round) as Vec3);

    if (isJoint(m)) {
      const axisOf = (f: Mat): Vec3 => [f[2]!, f[6]!, f[10]!].map(round) as Vec3;
      joints.push({
        moving: moving.leaf,
        result: {
          path: path!, kind: m.kind, value: m.kind === "revolute" ? angle : gap,
          min: m.min, max: m.max,
          origin: [target[3]!, target[7]!, target[11]!].map(round) as Vec3,
          axis: axisOf(m.kind === "revolute" ? target : world),
          moves: [], src: m.src,
        },
      });
    }
    return true;
  };

  for (let progress = true; progress && pending.length > 0; ) {
    progress = false;
    for (let i = pending.length - 1; i >= 0; i--) {
      if (place(pending[i]!)) {
        pending.splice(i, 1);
        progress = true;
      }
    }
  }
  for (const leaf of leaves) {
    if (!placed.has(leaf)) {
      throw new CadError(
        "UNPLACED_PART",
        `"${leaf.path}" (${leaf.inst.typeName}) in ${root.inst.typeName} is not connected to the ${ground ? "ground" : "first part"} by mates or joints`,
        leaf.inst.src,
      );
    }
  }
  for (const { result, moving } of joints) {
    result.moves = leaves
      .filter((leaf) => {
        for (let l: Node | undefined = leaf; l; l = parent.get(l)) if (l === moving) return true;
        return false;
      })
      .map((leaf) => leaf.path);
  }
  return { at: placed, joints: joints.map((j) => j.result), sequence: sequenceOf(leaves, parent, approach), ...(grounded !== undefined && { ground: grounded }) };
}
/** Each part goes in once the part it mates to is in; of those ready, the first placed goes first. */
function sequenceOf(leaves: Node[], parent: Map<Node, Node>, approach: Map<Node, Vec3>): SequenceStep[] {
  const done = new Set<Node>([WORLD_NODE]), out: SequenceStep[] = [];
  const ready = (l: Node) => !done.has(l) && (!parent.has(l) || done.has(parent.get(l)!));
  for (let next = leaves.find(ready); next; next = leaves.find(ready)) {
    done.add(next);
    const on = parent.get(next), axis = approach.get(next);
    out.push({ part: next.path, ...(on && on !== WORLD_NODE && { on: on.path }), ...(axis && { axis }) });
  }
  return out;
}

// --- Build ------------------------------------------------------------------

function collectLeaves(node: Node, out: Node[]) {
  if (node.inst.bodies) out.push(node);
  for (const c of node.children.values()) collectLeaves(c, out);
}
function collectAssemblies(node: Node, out: PlaceResult[]) {
  if (node.path && !node.inst.bodies) out.push({ path: node.path, type: node.inst.typeName, src: node.inst.src });
  for (const c of node.children.values()) collectAssemblies(c, out);
}
function collectChecks(node: Node, out: Array<{ c: CheckDef; scope: Node }>) {
  out.push(...node.inst.checks.map((c) => ({ c, scope: node })));
  for (const c of node.children.values()) collectChecks(c, out);
}
function runCheck(c: CheckDef, q: Query, pathOf: (j: JointDef) => string | undefined): CheckResult {
  if (!c.sweep) return { name: c.name, pass: c.fn(q), src: c.src };
  const { joint, steps } = c.sweep;
  const last = Math.max(steps, 2) - 1;
  for (let i = 0; i <= last; i++) {
    const value = joint.min + ((joint.max - joint.min) * i) / last;
    if (!c.fn(q.at(joint, value))) {
      return { name: c.name, pass: false, src: c.src, failedAt: { joint: pathOf(joint)!, value: round(value) } };
    }
  }
  return { name: c.name, pass: true, src: c.src };
}

/**
 * A solid's volume from its display mesh, within about 0.1 percent. The kernel's exact volume takes seconds on a solid
 * of many spline faces, and the mesh is made anyway.
 */
function meshVolume(k: OcctKernel, shape: ShapeHandle): number {
  const { positions: p, indices: ix } = k.meshShape(shape, MESH);
  let v = 0;
  for (let t = 0; t < ix.length; t += 3) {
    const [a, b, c] = [ix[t]! * 3, ix[t + 1]! * 3, ix[t + 2]! * 3];
    v += p[a]! * (p[b + 1]! * p[c + 2]! - p[b + 2]! * p[c + 1]!) - p[a + 1]! * (p[b]! * p[c + 2]! - p[b + 2]! * p[c]!) + p[a + 2]! * (p[b]! * p[c + 1]! - p[b + 1]! * p[c]!);
  }
  return v / 6;
}

/**
 * A part's faces as listed and drawn: each kernel face, but a mesh body's faces as runs of triangles without a fold,
 * whatever names they carry, each listed under the name over most of its area.
 */
function partFaces(k: OcctKernel, ev: Evaluator, shape: ShapeHandle, tags: Map<number, Tag>) {
  const m = k.meshShape(shape, MESH), p = m.positions, ix = m.indices, g = m.faceGroups ?? new Int32Array();
  const kernelFaces = ev.faces(shape), byHash = new Map(kernelFaces.map((f) => [ev.hash(f), f]));
  const isMesh = (f: ShapeHandle) => k.surfaceType(f) === "other" && !k.getSubShapes(f, "edge").length;
  const corner = (t: number): Vec3 => [p[ix[t]! * 3]!, p[ix[t]! * 3 + 1]!, p[ix[t]! * 3 + 2]!];
  /** A triangle's area and area-weighted center, by its first index. */
  const weigh = (t: number) => {
    const [a, b, c] = [corner(t), corner(t + 1), corner(t + 2)], w = Math.hypot(...cross(sub(b, a), sub(c, a))) / 2;
    return { w, c: scale(add(add(a, b), c), w / 3) };
  };
  type Entry = { tag: Tag; hash: number; order: number; geom: FaceGeom; kind: string; tris: number[]; exact?: ShapeHandle };
  const trisOf = new Map<number, number[]>();
  for (let i = 0; i < g.length; i += 3) {
    const list = trisOf.get(g[i + 2]!) ?? trisOf.set(g[i + 2]!, []).get(g[i + 2]!)!;
    for (let t = g[i]!; t < g[i]! + g[i + 1]!; t += 3) list.push(t);
  }
  const entries: Entry[] = [], order = new Map<number, number>();
  const meshTris: number[] = [], meshTag: number[] = [];
  kernelFaces.forEach((f, i) => {
    const h = ev.hash(f), t = tags.get(h)!, tris = trisOf.get(h) ?? [];
    order.set(h, i);
    if (isMesh(f)) for (const tri of tris) meshTris.push(tri), meshTag.push(h);
    else entries.push({ tag: t, hash: h, order: i, geom: faceGeomOf(k, f), kind: k.surfaceType(f), tris, exact: f });
  });
  if (meshTris.length) {
    const sub3 = new Uint32Array(meshTris.length * 3);
    meshTris.forEach((t, j) => sub3.set([ix[t]!, ix[t + 1]!, ix[t + 2]!], 3 * j));
    const region = creaseRegions({ pos: p, tri: sub3, group: new Uint32Array(meshTris.length) }, CREASE_DEG);
    const runs = new Map<number, { tris: number[]; area: Map<number, number> }>();
    region.forEach((r, j) => {
      const run = runs.get(r) ?? runs.set(r, { tris: [], area: new Map() }).get(r)!;
      run.tris.push(meshTris[j]!);
      run.area.set(meshTag[j]!, (run.area.get(meshTag[j]!) ?? 0) + weigh(meshTris[j]!).w);
    });
    for (const run of runs.values()) {
      const h = [...run.area].reduce((x, y) => (y[1] > x[1] ? y : x))[0];
      // Slivers along a fold carry a neighbor's name; they answer for no part of the face.
      const names = new Set([...run.area].filter(([x, a]) => x === h || a > 0.01).flatMap(([x]) => tagNames(tags.get(x)!))), tag = tags.get(h)!;
      names.delete(tag.name);
      entries.push({ tag: names.size ? { ...tag, also: [...names].sort() } : tag, hash: h, order: order.get(h)! + run.tris[0]! / ix.length, geom: { kind: "mesh" }, kind: "mesh", tris: run.tris });
    }
  }
  // In the kernel's order, a mesh body's runs after their main face.
  entries.sort((a, b) => a.order - b.order);
  const seen = new Map<string, number>(), indices = new Uint32Array(ix.length), groups: number[] = [];
  let at = 0;
  const faces: FaceInfo[] = entries.map((e, i) => {
    groups.push(at / 3, e.tris.length, i);
    let area = 0, c: Vec3 = [0, 0, 0];
    for (const t of e.tris) {
      indices.set([ix[t]!, ix[t + 1]!, ix[t + 2]!], at), at += 3;
      const x = weigh(t);
      area += x.w, c = add(c, x.c);
    }
    // An exact area takes long only on a spline face, which takes the mesh's.
    const exact = e.exact && !["bspline", "bezier", "offset"].includes(e.kind) ? e.exact : undefined;
    const n = (seen.get(e.tag.name) ?? 0) + 1;
    seen.set(e.tag.name, n);
    return {
      id: n === 1 ? e.tag.name : `${e.tag.name}~${n}`,
      name: e.tag.name,
      ...(e.tag.also && { also: e.tag.also }),
      src: e.tag.node.src,
      surface: e.kind,
      area: round(exact ? k.getSurfaceArea(exact) : area),
      center: (exact ? tuple(k.getSurfaceCenterOfMass(exact)) : scale(c, 1 / (area || 1))).map(round) as Vec3,
    };
  });
  const mesh: MeshData = { path: "", positions: m.positions, normals: m.normals, indices: indices.subarray(0, at), faceGroups: groups };
  return { faces, faceGeom: entries.map((e) => e.geom), faceHashes: entries.map((e) => e.hash), mesh };
}

function toMesh(k: OcctKernel, shape: ShapeHandle, path: string, indexOf: (hash: number) => number): MeshData {
  const m = k.meshShape(shape, MESH);
  const groups: number[] = [];
  const g = m.faceGroups ?? new Int32Array();
  for (let i = 0; i < g.length; i += 3) groups.push(g[i]! / 3, g[i + 1]! / 3, indexOf(g[i + 2]!)); // kernel counts indices
  return { path, positions: m.positions, normals: m.normals, indices: m.indices, faceGroups: groups };
}

const apply = (m: Mat, v: Vec3, w = 1): Vec3 => [
  m[0]! * v[0] + m[1]! * v[1] + m[2]! * v[2] + m[3]! * w,
  m[4]! * v[0] + m[5]! * v[1] + m[6]! * v[2] + m[7]! * w,
  m[8]! * v[0] + m[9]! * v[1] + m[10]! * v[2] + m[11]! * w,
];
/** Moves a mesh by a rigid transform. */
function placeMesh(m: MeshData, mat: Mat, path: string): MeshData {
  const move = (src: Float32Array, w: number) => {
    const out = new Float32Array(src.length);
    for (let i = 0; i < src.length; i += 3) out.set(apply(mat, [src[i]!, src[i + 1]!, src[i + 2]!], w), i);
    return out;
  };
  const at = (v: Vec3 | undefined, w: number) => v && (apply(mat, v, w).map(round) as Vec3);
  return {
    path, positions: move(m.positions, 1), normals: move(m.normals, 0), indices: m.indices, faceGroups: m.faceGroups,
    ...(m.faceGeom && {
      faceGeom: m.faceGeom.map((f) => ({ ...f, origin: at(f.origin, 1), normal: at(f.normal, 0), axis: at(f.axis, 0) })),
    }),
    ...(m.edges && {
      edges: m.edges.map((e) => ({
        ...e,
        points: [...move(new Float32Array(e.points), 1)].map(round),
        center: at(e.center, 1), axis: at(e.axis, 0), x: at(e.x, 0),
      })),
    }),
    ...(m.sheets && {
      sheets: m.sheets.map((s) => ({
        ...s, positions: move(s.positions, 1), normals: move(s.normals, 0),
        edges: s.edges.map((e) => [...move(new Float32Array(e), 1)].map(round)),
      })),
    }),
    ...(m.sketches && { sketches: m.sketches.map((s) => s.map((c) => [...move(new Float32Array(c), 1)].map(round))) }),
    ...(m.sketchPoints && { sketchPoints: m.sketchPoints.map((s) => [...move(new Float32Array(s), 1)].map(round)) }),
  };
}

const CIRCLE_STEP = Math.PI / 36; // polyline step along an arc, 5 degrees
const CURVE_SAMPLES = 32; // polyline points along any other curve
function faceGeomOf(k: OcctKernel, f: ShapeHandle): FaceGeom {
  // A mesh body's face has only triangles.
  if (k.surfaceType(f) === "other" && !k.getSubShapes(f, "edge").length) return { kind: "mesh" };
  const s = k.surfaceData(f);
  if (s.kind === "plane") return { kind: s.kind, origin: tuple(s.location), normal: tuple(s.normal) };
  if (s.kind === "cylinder" || s.kind === "sphere") {
    return { kind: s.kind, origin: tuple(s.location), axis: tuple(s.axis), radius: s.radius };
  }
  if (s.kind === "cone" || s.kind === "torus") return { kind: s.kind, origin: tuple(s.location), axis: tuple(s.axis) };
  return { kind: s.kind };
}
/** Each edge once, skipping seams, which bound only one face, and degenerate edges; neither draws anything. */
/** Steps that draw an edge smoothly: a spline through many points needs more. */
function smoothSteps(k: OcctKernel, e: ShapeHandle): number {
  const c = k.curveData(e);
  return "bspline" in c && c.bspline ? 8 * (c.bspline.knots.length - 1) : 1;
}
/** The control points of a chain of edges: each edge's ends, and a whole spline's poles, without repeats. */
function controlPoints(k: OcctKernel, edges: ShapeHandle[]): Vec3[] {
  const out: Vec3[] = [];
  const add = (p: Vec3) => {
    if (!out.some((q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < 1e-6)) out.push(p);
  };
  for (const e of edges) {
    const c = k.curveData(e), b = "bspline" in c ? c.bspline : undefined;
    const whole = b && Math.abs(b.knots[0]! - c.first) < 1e-9 && Math.abs(b.knots.at(-1)! - c.last) < 1e-9;
    if (whole) for (let i = 0; i < b.poles.length; i += 3) add([b.poles[i]!, b.poles[i + 1]!, b.poles[i + 2]!]);
    else for (const t of [c.first, c.last]) add(tuple(k.curvePointAtParam(e, t)));
  }
  return out;
}
/** Points along an edge, in at least `least` steps. */
function polyline(k: OcctKernel, e: ShapeHandle, least = 1): Vec3[] {
  const c = k.curveData(e);
  const own = c.kind === "line" ? 1 : c.kind === "circle" ? Math.max(2, Math.ceil((c.last - c.first) / CIRCLE_STEP)) : CURVE_SAMPLES;
  const n = Math.max(own, least);
  return Array.from({ length: n + 1 }, (_, i) => tuple(k.curvePointAtParam(e, c.first + ((c.last - c.first) * i) / n)));
}
/** `hashes` gets each returned edge's hash, in order. */
function edgesOf(k: OcctKernel, solid: ShapeHandle, open = false, hashes?: number[]): EdgeGeom[] {
  const facesOf = new Map<number, Set<number>>();
  k.getSubShapes(solid, "face").forEach((f, i) => {
    for (const e of k.getSubShapes(f, "edge")) {
      const h = k.hashCode(e, HASH_BOUND);
      facesOf.set(h, (facesOf.get(h) ?? new Set()).add(i));
    }
  });
  const out: EdgeGeom[] = [];
  const done = new Set<number>();
  for (const e of k.getSubShapes(solid, "edge")) {
    const h = k.hashCode(e, HASH_BOUND);
    if (done.has(h) || (!open && (facesOf.get(h)?.size ?? 0) < 2)) continue;
    done.add(h);
    const length = k.curveLength(e);
    if (length < 1e-7) continue;
    const c = k.curveData(e);
    const points = polyline(k, e, open ? smoothSteps(k, e) : 1).flatMap((p) => p.map(round));
    const edge: EdgeGeom = { kind: c.kind, length: round(length), points };
    if (c.kind === "circle") {
      Object.assign(edge, { center: tuple(c.center), axis: tuple(c.axis), x: tuple(c.xDirection), radius: c.radius, first: c.first, last: c.last });
    }
    out.push(edge);
    hashes?.push(h);
  }
  return out;
}

/** A part built in its own frame: all an assembly needs to place it without evaluating it again. */
export interface PartBuild {
  /** In the part's own frame, with path "". */
  part: PartResult;
  mesh: MeshData;
  /** Each feature's mesh by step id, or undefined when built without them. */
  steps?: Map<number, MeshData>;
  shape: ShapeHandle;
}
/** Keeps part builds between runs. `put` gets the part's build as if it were the entry. */
export interface PartStore {
  get(inst: Instance, steps: boolean): PartBuild | undefined;
  put(inst: Instance, part: PartBuild, solo: BuildOutput): void;
  /** The kept features of a part about to be built. */
  features?(inst: Instance): FeatureStore | undefined;
}

/** `meshed` is told when the part's mesh is done, with no feature, and when each feature's step mesh is. */
function evalPart(ev: Evaluator, inst: Instance, withSteps: boolean, meshed?: (n?: Solid) => void): PartBuild {
  const k = ev.k;
  const given = Object.entries(inst.bodies!);
  // A body imported as several STEP solids becomes a body per solid, named after its STEP instance.
  const split: Array<{ name: string; solid: Solid; pieces: string[]; shapes: ShapeHandle[] }> = given.map(([name, solid]) => {
    const e = ev.eval(solid);
    const pieces = k.getSubShapes(e.shape, "solid");
    if (pieces.length === 1) return { name, solid, pieces: [name], shapes: pieces };
    const of = pieces.map((p) => [...new Set(ev.faces(p).map((f) => e.tags.get(ev.hash(f))?.body).filter((b) => b !== undefined))]);
    if (of.every((b) => b.length === 1) && new Set(of.map((b) => b[0])).size === pieces.length) {
      return { name, solid, pieces: of.map((b) => (given.length === 1 && name === BODY ? b[0]! : `${name}.${b[0]}`)), shapes: pieces };
    }
    // Name each piece by the features its faces come from, so the loose one is easy to find.
    const named = pieces.map((p) => `[${[...new Set(ev.faces(p).map((f) => e.tags.get(ev.hash(f))?.node.name))].join(", ")}]`);
    throw new CadError("NOT_ONE_SOLID", `Body "${name}" of ${inst.typeName} is ${pieces.length} solids, not one: ${named.join(" ")}`, solid.src,
      "Join the pieces, or give each its own body: part(..., () => ({ bodies: { a, b } }))");
  });
  const evaluated = split.map((b) => ev.eval(b.solid));
  // A part of surfaces alone has an empty compound for its shape.
  const shape = evaluated.length === 1 ? evaluated[0]!.shape : k.makeCompound(evaluated.map((e) => e.shape));
  const tags = new Map(evaluated.flatMap((e) => [...e.tags]));
  const { faces, faceGeom, faceHashes, mesh } = partFaces(k, ev, shape, tags);
  const edgeHashes: number[] = [], edges = edgesOf(k, shape, false, edgeHashes);
  meshed?.();

  const steps: StepInfo[] = [];
  const stepMeshes = new Map<number, MeshData>();
  const visit = new Set<Solid>();
  let own: number[] = [];
  const walk = (n: Solid) => {
    if (visit.has(n)) return;
    visit.add(n);
    n.inputs.forEach(walk);
    const r = ev.eval(n);
    const a = n.args as any;
    const plane = n.op === "extrude" ? ev.sketchPlane(n, a.on) : undefined;
    steps.push({
      id: n.id, op: n.op, name: n.name, src: n.src,
      inputs: n.inputs.map((i) => i.id),
      volume: round(meshVolume(k, r.shape)),
      faces: r.tags.size,
      ...(n.op === "extrude" && { dir: (plane?.z ?? [0, 0, 1]).map((v: number) => v * Math.sign(a.height)) as Vec3 }),
      ...(n.op === "translate" && { move: { by: [a.x, a.y, a.z] as Vec3 } }),
      ...(n.op === "rotate" && { move: { origin: a.origin, axis: a.axis, degrees: a.degrees } }),
    });
    own.push(n.id);
    if (withSteps) {
      stepMeshes.set(n.id, toMesh(k, r.shape, "", () => -1));
      meshed?.(n);
    }
  };
  const bodies: BodyInfo[] = split.flatMap(({ solid, pieces, shapes }) => {
    own = [];
    walk(solid);
    const steps = own;
    return pieces.map((name, i) => {
      const fs = new Set(ev.faces(shapes[i]!).map((f) => ev.hash(f))), es = new Set(k.getSubShapes(shapes[i]!, "edge").map((e) => ev.hash(e)));
      const within = (hashes: number[], of: Set<number>) => hashes.flatMap((h, j) => (of.has(h) ? [j] : []));
      return { name, steps, faces: within(faceHashes, fs), edges: within(edgeHashes, es), ...(solid.color_ && { color: solid.color_ }) };
    });
  });
  // The part's own surfaces, then those its features use, each once.
  const found = new Map<Surface, string | undefined>(Object.entries(inst.surfaces ?? {}).map(([name, f]) => [f, name]));
  for (const n of visit) if (n.args.surface instanceof Surface && !found.has(n.args.surface)) found.set(n.args.surface, undefined);
  // Then those a cut or union is made from, so the tree can show how a sheet was built.
  for (const f of found.keys()) {
    if (f instanceof Subd && f.base && !found.has(f.base)) found.set(f.base, undefined);
    if (!(f instanceof SurfaceOp)) continue;
    for (const g of [f.base, ...f.with]) if (g instanceof Surface && !found.has(g)) found.set(g, undefined);
  }
  // A cut's tools are steps too, even when no body uses the surface.
  for (const f of found.keys()) if (f instanceof SurfaceOp && f.op === "cut") for (const g of f.with) if (g instanceof Solid) walk(g);
  let unnamed = 0;
  const sheets: SheetMesh[] = [];
  const sketches: number[][][] = [], sketchPoints: number[][] = [];
  const sketchInfo = (of: Solid | Surface): { sketches?: SketchInfo[] } => {
    const made = ev.sketchesOf(of).map(({ name, src, curves, points, frame }) => {
      sketchPoints.push(points);
      return { name, src, at: sketches.push(curves) - 1, ...(frame && { frame }) };
    });
    return made.length ? { sketches: made } : {};
  };
  const surfaceList = [...found.keys()];
  for (const n of visit) {
    const step = steps.find((s) => s.id === n.id)!;
    Object.assign(step, sketchInfo(n), n.args.surface instanceof Surface && { surface: surfaceList.indexOf(n.args.surface) });
  }
  const surfaces: SurfaceInfo[] = [...found].map(([f, key], i) => {
    const info = {
      name: f.name ?? key ?? `surface${++unnamed}`,
      op: f instanceof SurfaceOp || f instanceof Subd ? f.op : f instanceof RailRevolveSurface ? "railRevolveSurface" as const : f instanceof MultiSection ? "multiSection" as const : "surface" as const,
      src: f.src, shown: key !== undefined, ...(f.color_ && { color: f.color_ }), ...sketchInfo(f),
      ...(f instanceof SurfaceOp && {
        from: [f.base, ...f.with].filter((g) => g instanceof Surface).map((g) => surfaceList.indexOf(g as Surface)),
        ...(f.op === "cut" && { tools: f.with.filter((g) => g instanceof Solid).map((g) => (g as Solid).id) }),
      }),
      ...(f instanceof Subd && f.base && { from: [surfaceList.indexOf(f.base)] }),
    };
    if (f instanceof Subd) {
      const c = ev.cageOf(f), seen = new Set<string>(), edges: number[] = [];
      for (const fs of Object.values(c.faces)) {
        for (const g of fs) {
          g.forEach((a, j) => {
            const b = g[(j + 1) % g.length]!, key = a < b ? `${a},${b}` : `${b},${a}`;
            if (!seen.has(key)) seen.add(key), edges.push(a, b);
          });
        }
      }
      Object.assign(info, { cage: { points: c.points.flat().map(round), edges } });
      const { positions, normals, indices } = toMesh(k, ev.subdShape(f), "", () => -1);
      sheets.push({ surface: i, positions, normals, indices, edges: [] });
      return info;
    }
    if (f instanceof RailRevolveSurface || f instanceof SurfaceOp) {
      const sheet = ev.surfaceShape(f), { positions, normals, indices } = toMesh(k, sheet, "", () => -1);
      sheets.push({ surface: i, positions, normals, indices, edges: edgesOf(k, sheet, true).map((e) => e.points) });
      return info;
    }
    const { net, degree, weights, knots } = ev.netOf(f);
    return {
      ...info, net, degree, ...(weights && { weights }), ...(knots && { knots }),
      editable: f instanceof NetSurface ? editableNet(f) : net.map((r) => r.map(() => false)),
    };
  });

  return {
    part: {
      path: "", type: inst.typeName, params: inst.params, src: inst.src,
      volume: round(meshVolume(k, shape)), bbox: bboxOf(k, shape, surfaces, sheets), faces, steps, bodies, surfaces,
    },
    mesh: {
      ...mesh,
      faceGeom,
      edges,
      ...(sheets.length && { sheets }),
      ...(sketches.length && { sketches, sketchPoints }),
    },
    ...(withSteps && { steps: stepMeshes }),
    shape,
  };
}

/** A part's surfaces placed with it: a control net moves with its surface. */
const placedSurfaces = (p: PartResult, mat: Mat) => (p.surfaces ?? []).map((f) => ({ ...f, ...(f.net && { net: f.net.map((r) => r.map((q) => apply(mat, q))) }) }));

/** Which points of a surface's net are numbers in its call, read from its source file as it is now. */
function editableNet(f: NetSurface): boolean[][] {
  let coords: ReturnType<typeof netCoords>;
  try {
    coords = netCoords(readFileSync(f.src.file, "utf8"), f.src.line, f.src.col);
  } catch {}
  return f.net.map((r, i) => r.map((_, j) => !!coords?.[i]?.[j]?.every((c) => c !== null)));
}

function hashOf(parts: PartResult[], meshes: MeshData[]) {
  const digest = createHash("sha256");
  parts.forEach((p, i) => {
    const mesh = meshes[i]!;
    digest.update(p.path);
    digest.update(p.faces.map((f) => f.id).join("\n"));
    digest.update(new Uint8Array(mesh.positions.buffer, mesh.positions.byteOffset, mesh.positions.byteLength));
  });
  return digest.digest("hex").slice(0, 16);
}

export async function build(
  root: Instance,
  opts: {
    stepMeshes?: boolean; pose?: Record<string, number>; sweeps?: boolean; store?: PartStore; profile?: Profiler;
    /** Told how many of the features to build are done, as they finish. */
    progress?: (done: number, total: number) => void;
  } = {},
): Promise<BuildOutput> {
  const prof = opts.profile;
  const raw = await getKernel();
  await loadManifold();
  const k = prof ? prof.kernel(raw) : raw;
  const ev = new Evaluator(k);
  ev.prof = prof;
  if (!prof) return buildWith(k, ev, root, opts);
  return prof.run({ kind: "assembly", name: root.typeName }, () => buildWith(k, ev, root, opts));
}

function buildWith(k: OcctKernel, ev: Evaluator, root: Instance, opts: NonNullable<Parameters<typeof build>[1]>): BuildOutput {
  const top = tree(root, "");
  const leaves: Node[] = [];
  collectLeaves(top, leaves);
  if (leaves.length === 0) throw new CadError("EMPTY_MODEL", `${root.typeName} has no parts`, root.src);

  const named: Array<[string, JointDef]> = [];
  collectJoints(top, named);
  const pose = new Map<string, number>();
  for (const [path, value] of Object.entries(opts.pose ?? {})) {
    if (!named.some(([p]) => p === path)) {
      throw new CadError("NO_SUCH_JOINT", `No joint "${path}"`, undefined, `Joints: ${named.map(([p]) => p).join(", ") || "none"}`);
    }
    pose.set(path, value);
  }
  const motions: MotionResult[] = [];
  collectMotions(top, named, motions);
  /** The path of a joint as seen from a check's place. */
  const jointPathIn = (scope: Node, joint: JointDef) =>
    named.find(([p, j]) => j === joint && (scope.path === "" || p.startsWith(`${scope.path}/`)))?.[0];

  const query = (scope: Node, at: Pose, shapeOf: (n: Node) => ShapeHandle): Query => {
    const of = (i: Instance) => {
      const n = find(scope, i);
      if (!n?.inst.bodies) throw new Error(`${i.typeName} is not a part of this build`);
      return shapeOf(n);
    };
    return {
      distance: (a, b) => round(k.distanceBetween(of(a), of(b))),
      volume: (a) => round(k.getVolume(of(a))),
      overlap: (a, b) => {
        // A mesh body has no surfaces for the kernel's boolean, so Manifold takes it.
        const [x, y] = [of(a), of(b)];
        if (isMesh(k, x) || isMesh(k, y)) return round(meshOverlap(trisOfShape(k, x), trisOfShape(k, y)));
        const r = k.booleanOp(BooleanOp.Common, [x], [y]);
        return k.getSubShapes(r.result, "solid").length ? round(k.getVolume(r.result)) : 0;
      },
      bbox: (a) => bboxOf(k, of(a)),
      at: (joint, value) => {
        const path = jointPathIn(scope, joint);
        if (path === undefined) {
          throw new CadError("NO_SUCH_JOINT", "A check uses a joint that is not part of this build", joint.src);
        }
        const next = new Map(at).set(path, value);
        const moved = solve(top, leaves, next).at;
        const cache = new Map<Node, ShapeHandle>();
        return query(scope, next, (n) => {
          let s = cache.get(n);
          if (s === undefined) {
            s = k.transform(own.get(originOf(n.inst))!.shape, moved.get(n)!);
            cache.set(n, s);
          }
          return s;
        });
      },
    };
  };
  const checksOf = (node: Node, shapeOf: (n: Node) => ShapeHandle, at: Pose) => {
    const defs: Array<{ c: CheckDef; scope: Node }> = [];
    collectChecks(node, defs);
    return defs
      .filter(({ c }) => opts.sweeps || !c.sweep)
      .map(({ c, scope }) => {
        const run = () => runCheck(c, query(scope, at, shapeOf), (j) => jointPathIn(scope, j));
        return ev.prof ? ev.prof.run({ kind: "check", name: c.name, src: c.src }, run) : run();
      });
  };

  // Each instance is built once, however often it is placed, and only when the store has no fresh build of it.
  const own = new Map<Instance, PartBuild>();
  const withSteps = !!opts.stepMeshes;
  const kept = new Map<Instance, PartBuild | undefined>();
  for (const leaf of leaves) {
    const origin = originOf(leaf.inst);
    if (!kept.has(origin)) kept.set(origin, opts.store?.get(origin, withSteps));
  }
  // Progress counts the features of the parts to build, then their meshes: one per part, and one per feature's step.
  // A feature loaded from the store brings its inputs.
  const pending = new Set<Solid>();
  const reach = (n: Solid, into: (n: Solid) => void, seen = new Set<Solid>()) => {
    if (seen.has(n)) return;
    seen.add(n);
    into(n);
    n.inputs.forEach((i) => reach(i, into, seen));
  };
  let partsLeft = 0;
  for (const [origin, b] of kept) {
    if (b) continue;
    partsLeft++;
    for (const s of Object.values(origin.bodies ?? {})) reach(s, (n) => pending.add(n));
  }
  const unmeshed = new Set(withSteps ? pending : []);
  const total = pending.size + unmeshed.size + partsLeft;
  const left = () => pending.size + unmeshed.size + partsLeft;
  let report: ((change: () => void) => void) | undefined;
  if (opts.progress && total) {
    opts.progress(0, total);
    report = (change) => {
      const before = left();
      change();
      if (left() !== before) opts.progress!(total - left(), total);
    };
    ev.onDone = (n, fromStore) => report!(() => (fromStore ? reach(n, (m) => pending.delete(m)) : pending.delete(n)));
  }
  const meshed = report && ((n?: Solid) => report!(() => (n ? unmeshed.delete(n) : partsLeft--)));
  for (const leaf of leaves) {
    const origin = originOf(leaf.inst);
    if (own.has(origin)) continue;
    let b = kept.get(origin);
    if (!b) {
      ev.store = opts.store?.features?.(origin);
      b = ev.prof ? ev.prof.run({ kind: "part", name: origin.typeName }, () => evalPart(ev, origin, withSteps, meshed)) : evalPart(ev, origin, withSteps, meshed);
      if (opts.store) {
        const solo = tree(origin, "");
        const checks = origin.checks.length ? checksOf(solo, () => b!.shape, new Map()) : [];
        opts.store.put(origin, b, {
          model: { type: origin.typeName, parts: [b.part], assemblies: [], joints: [], motions: [], sequence: [{ part: b.part.path }], checks, hash: hashOf([b.part], [b.mesh]) },
          meshes: [b.mesh], shapes: new Map([["", b.shape]]), stepMeshes: new Map(b.steps ? [["", b.steps]] : []),
        });
      }
    }
    own.set(origin, b);
  }

  const solved = solve(top, leaves, pose);
  const parts: PartResult[] = [];
  const meshes: MeshData[] = [];
  const shapes = new Map<string, ShapeHandle>();
  const placedShapes = new Map<Node, ShapeHandle>();
  const stepMeshes = new Map<string, Map<number, MeshData>>();
  for (const leaf of leaves) {
    const b = own.get(originOf(leaf.inst))!;
    const mat = solved.at.get(leaf) ?? IDENTITY;
    const shape = k.transform(b.shape, mat);
    meshes.push(placeMesh(b.mesh, mat, leaf.path));
    if (withSteps && b.steps) {
      stepMeshes.set(leaf.path, new Map([...b.steps].map(([id, m]) => [id, placeMesh(m, mat, leaf.path)])));
    }
    shapes.set(leaf.path, shape);
    placedShapes.set(leaf, shape);
    parts.push({
      ...b.part,
      path: leaf.path, type: leaf.inst.typeName, params: leaf.inst.params, src: leaf.inst.src,
      faces: b.part.faces.map((f) => ({ ...f, center: apply(mat, f.center).map(round) as Vec3 })),
      // A control net moves with its surface.
      surfaces: placedSurfaces(b.part, mat),
      bbox: bboxOf(k, shape, placedSurfaces(b.part, mat), meshes.at(-1)!.sheets),
    });
  }

  const checks = checksOf(top, (n) => placedShapes.get(n)!, pose);
  const assemblies: PlaceResult[] = [];
  collectAssemblies(top, assemblies);
  return {
    model: {
      type: root.typeName, parts, assemblies, joints: solved.joints, motions, sequence: solved.sequence, ...(solved.ground !== undefined && { ground: solved.ground }),
      checks, hash: hashOf(parts, meshes),
    },
    meshes, shapes, stepMeshes,
  };
}

function round(v: number) {
  return Math.round(v * 1e6) / 1e6;
}
/** A mesh body: faces, all carrying only triangles, and no edges. */
function isMesh(k: OcctKernel, s: ShapeHandle) {
  return k.getSubShapes(s, "face").length > 0 && !k.getSubShapes(s, "edge").length;
}
/** A solid as triangles, a group per face in face order: a mesh body's own, any other's meshed finely. */
function trisOfShape(k: OcctKernel, s: ShapeHandle): Tris {
  const m = k.meshShape(s, isMesh(k, s) ? MESH : FINE), g = m.faceGroups ?? new Int32Array();
  const group = new Uint32Array(m.indices.length / 3);
  for (let i = 0, f = 0; i < g.length; i += 3, f++) group.fill(f, g[i]! / 3, (g[i]! + g[i + 1]!) / 3);
  return { pos: m.positions, tri: Uint32Array.from(m.indices), group };
}
/** The shape's box, grown to hold the nets of shown surfaces, which hold their surfaces, and the meshes of those with no net. */
function bboxOf(k: OcctKernel, s: ShapeHandle, surfaces: SurfaceInfo[] = [], sheets: SheetMesh[] = []): Bbox {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  const grow = (p: number[]) => p.forEach((v, i) => ((lo[i] = Math.min(lo[i]!, v)), (hi[i] = Math.max(hi[i]!, v))));
  if (k.getSubShapes(s, "face").length) {
    const b = k.getBoundingBox(s);
    grow([b.xmin, b.ymin, b.zmin]);
    grow([b.xmax, b.ymax, b.zmax]);
  }
  for (const f of surfaces) if (f.shown) f.net?.flat().forEach(grow);
  for (const { surface, positions: p } of sheets) if (surfaces[surface]!.shown) for (let i = 0; i < p.length; i += 3) grow([p[i]!, p[i + 1]!, p[i + 2]!]);
  if (lo[0] === Infinity) lo.fill(0), hi.fill(0);
  const min = lo.map(round) as Vec3, max = hi.map(round) as Vec3;
  return { min, max, size: [round(max[0] - min[0]), round(max[1] - min[1]), round(max[2] - min[2])] };
}
