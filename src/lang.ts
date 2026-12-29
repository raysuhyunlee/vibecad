// The declarative language: pure functions that build a feature graph.
// Nothing here touches the kernel. eval.ts turns the graph into geometry.
import { basename, dirname, resolve } from "node:path";

import type { Cage } from "./mesh.ts";
import { interpolatePeriodic, interpolateWithTangents } from "./spline.ts";
export type { Cage } from "./mesh.ts";

export type Vec3 = [number, number, number];
export interface Src {
  file: string;
  line: number;
  col: number;
}

Error.stackTraceLimit = Math.max(Error.stackTraceLimit, 40);
const LIB_DIR = new URL(".", import.meta.url).href;

/** The first stack frame outside this library: the user's line of CAD code. */
export function callerSrc(): Src {
  const stack = new Error().stack?.split("\n") ?? [];
  for (const line of stack.slice(1)) {
    const m = /(file:\/\/[^\s)]+|\/[^\s)]+|[A-Za-z]:\\[^\s)]+):(\d+):(\d+)\)?$/.exec(line);
    if (!m) continue;
    const file = m[1]!;
    if (file.startsWith(LIB_DIR) || file.includes("node:")) continue;
    const abs = file.startsWith("file://") ? decodeURIComponent(new URL(file).pathname) : file;
    const cwd = process.cwd().replaceAll("\\", "/");
    const rel = abs.startsWith(cwd + "/") ? abs.slice(cwd.length + 1) : abs;
    return { file: rel, line: Number(m[2]), col: Number(m[3]) };
  }
  return { file: "<unknown>", line: 0, col: 0 };
}

// --- Selectors --------------------------------------------------------------

export type Axis = "x" | "y" | "z";

/** Edge selection by meaning, never by index. Filters combine with AND. */
export class EdgeSel {
  readonly filters: ReadonlyArray<EdgeFilter>;
  constructor(filters: ReadonlyArray<EdgeFilter> = []) {
    this.filters = filters;
  }
  of(face: string) {
    return new EdgeSel([...this.filters, { kind: "of", face }]);
  }
  between(a: string, b: string) {
    return this.of(a).of(b);
  }
  parallel(axis: Axis) {
    return new EdgeSel([...this.filters, { kind: "parallel", axis }]);
  }
  curve(kind: "line" | "circle") {
    return new EdgeSel([...this.filters, { kind: "curve", curve: kind }]);
  }
}
export type EdgeFilter =
  | { kind: "of"; face: string }
  | { kind: "parallel"; axis: Axis }
  | { kind: "curve"; curve: string };

export const edges = new EdgeSel();

// --- Profiles ---------------------------------------------------------------

type Pt = [number, number];
/** `name` becomes the name of the wall this segment sweeps into. */
export type Segment = (
  | { t: "line"; a: Pt; b: Pt }
  | { t: "arc"; c: Pt; r: number; a0: number; a1: number }
  | { t: "circle"; c: Pt; r: number }
  /** Passes through every point, with these unit tangents at its ends. */
  | { t: "spline"; through: Pt[]; start: Pt; end: Pt }
  | { t: "closedSpline"; through: Pt[] }
  /** A solid's closed chain of edges, projected along the plane's z onto it. */
  | { t: "project"; ref: EdgeRef; on?: Plane | FaceRef }
  /** The outline around an open curve, distance away on every side, with round ends. */
  | { t: "band"; start: Pt; curve: Segment[]; distance: number }
) & { name?: string };
/** A closed 2D outline in its sketch plane's x and y, or the profiles picked from a sketch. */
export interface Profile {
  /** Picked from a sketch: every loop's segments in order, each named for its loop. */
  segments: Segment[];
  /** Applied in order after the segments. See offset. */
  offsets?: number[];
  region?: Region;
}
/**
 * Points along a drawn curve, in order and no farther apart than about `step`: an open path from its start, or a closed
 * outline's segments. Each is on the curve exactly as the kernel builds it, so the curve can lay out other geometry,
 * such as a subd cage's rings along a section. Takes lines, arcs, splines and closed splines.
 */
export function pointsOn(curve: OpenProfile | Profile, step = 1): Pt[] {
  if (!(step > 0)) throw new Error(`pointsOn: step must be positive, got ${step}`);
  const segs = "curve" in curve ? curve.curve : curve.segments;
  let at: Pt | undefined = "curve" in curve ? curve.start : undefined;
  const out: Pt[] = at ? [at] : [];
  const add = (f: (u: number) => Pt, length: number) => {
    const n = Math.max(1, Math.ceil(length / step));
    for (let i = at ? 1 : 0; i <= n; i++) out.push(f(i / n));
    at = f(1);
  };
  for (const g of segs) {
    if (g.t === "line") add((u) => [g.a[0] + (g.b[0] - g.a[0]) * u, g.a[1] + (g.b[1] - g.a[1]) * u], dist(g.a, g.b));
    else if (g.t === "arc" || g.t === "circle") {
      const [a0, a1] = g.t === "arc" ? [g.a0, g.a1] : [0, 2 * Math.PI];
      const p = (a: number): Pt => [g.c[0] + g.r * Math.cos(a), g.c[1] + g.r * Math.sin(a)];
      // An arc keeps its angles in increasing order, so it runs backward when the curve reaches its far end first.
      const back = at !== undefined && dist(at, p(a1)) < dist(at, p(a0));
      add((u) => p(back ? a1 - (a1 - a0) * u : a0 + (a1 - a0) * u), g.r * Math.abs(a1 - a0));
    } else if (g.t === "spline" || g.t === "closedSpline") {
      const pts = g.through.map(([x, y]): Vec3 => [x, y, 0]);
      const c = g.t === "spline"
        ? { ...interpolateWithTangents(pts, [g.start[0], g.start[1], 0], [g.end[0], g.end[1], 0]), periodic: false }
        : { ...interpolatePeriodic(pts), periodic: true };
      const length = pts.reduce((t, q, i) => t + (i ? dist([q[0], q[1]], [pts[i - 1]![0], pts[i - 1]![1]]) : 0), 0);
      add((u) => cubicAt(c, u), 1.2 * length);
    } else throw new Error(`pointsOn: takes lines, arcs and splines, not a ${g.t}`);
  }
  return out;
}
/** A cubic B-spline's point at u from 0 to 1 over its knots: clamped with its ends' knots repeated, or periodic. */
function cubicAt(c: { poles: Vec3[]; knots: number[]; mults: number[]; periodic: boolean }, u: number): Pt {
  const flat = c.knots.flatMap((k, i) => new Array<number>(c.mults[i]!).fill(k));
  const poles = [...c.poles];
  if (c.periodic) {
    // Unwrap: three knots on each side, spaced as at the other end, and the first three poles again at the end.
    const span = flat.at(-1)! - flat[0]!, inner = flat.slice(0, -1);
    flat.splice(0, flat.length, ...inner.slice(-3).map((k) => k - span), ...inner, ...inner.slice(0, 4).map((k) => k + span));
    poles.push(...poles.slice(0, 3));
  }
  const lo = flat[3]!, hi = flat[flat.length - 4]!, t = lo + (hi - lo) * Math.min(1, Math.max(0, u));
  let k = 3;
  while (k < flat.length - 5 && t >= flat[k + 1]!) k++;
  const d = [0, 1, 2, 3].map((j) => [...poles[k - 3 + j]!] as Vec3);
  for (let r = 1; r <= 3; r++) {
    for (let j = 3; j >= r; j--) {
      const i = k - 3 + j, a = (t - flat[i]!) / (flat[i + 4 - r]! - flat[i]!);
      d[j] = [0, 1, 2].map((m) => (1 - a) * d[j - 1]![m]! + a * d[j]![m]!) as Vec3;
    }
  }
  return [d[3]![0], d[3]![1]];
}
/** Profiles of a sketch, by the names of the loops they lie inside, or by points in them. */
export interface Region {
  loops: Array<{ name: string; profile: Profile }>;
  pick: Array<string | Pt> | "all";
}

/** An open 2D curve in its sketch plane's x and y, for making surfaces. Its segments run on from `start`. */
export interface OpenProfile {
  start: Pt;
  curve: Segment[];
}

// Where each sketch or spine was drawn. Kept beside it, because what it holds is part of a feature's key.
const drawnAt = new WeakMap<object, Src>();
function drawn<T extends object>(sketch: T, src = callerSrc()): T {
  drawnAt.set(sketch, src);
  return sketch;
}
/** The line that drew a sketch or spine, if one of this library's functions did. */
export const sketchSrc = (sketch: object): Src | undefined => drawnAt.get(sketch);

/** A smooth closed outline through the points, with no seam. Its wall is "side". */
export function closedSpline(points: Pt[]): Profile {
  if (points.length < 3) throw new Error(`closedSpline: needs at least 3 points, got ${points.length}`);
  checkSteps(points, "closedSpline");
  return drawn({ segments: [{ t: "closedSpline", through: points }] });
}
/**
 * The outline moved outward by distance, or inward when it is negative, whichever way it was drawn.
 * Corners stay sharp, and each wall keeps the name of the segment it came from.
 * An open curve, from path().open(), becomes the outline around it, distance away on both sides, with round ends; its wall is "side".
 */
export function offset(profile: Profile | OpenProfile, distance: number): Profile {
  if (!Number.isFinite(distance) || distance === 0) throw new Error(`offset: distance must be a non-zero number, got ${distance}`);
  if ("curve" in profile) {
    if (!(distance > 0)) throw new Error(`offset: an open curve's distance must be positive, got ${distance}`);
    drawn(profile.curve);
    return drawn({ segments: [{ t: "band", start: profile.start, curve: profile.curve, distance }] });
  }
  if (profile.region) throw new Error("offset: offset a sketch's loops before sketching them");
  return drawn({ ...profile, offsets: [...(profile.offsets ?? []), distance] });
}

/**
 * The selected edges of a solid or surface, which must make one closed chain, projected along the plane's z onto it, as
 * an outline in that plane's sketch: use the plane of the feature that takes it. Its wall is "side".
 */
export function project(curve: EdgeRef, on?: Plane | FaceRef): Profile {
  if (curve.tangent !== undefined) throw new Error("project: a curve takes no tangent face here");
  drawn(curve);
  return drawn({ segments: [{ t: "project", ref: curve, ...(on && { on }) }] });
}
/** The solids a profile takes edges or a plane from. */
function profileInputs(p: Profile): Solid[] {
  return p.segments.flatMap((s) => s.t !== "project" ? [] : [
    ...(s.ref.solid instanceof Solid ? [s.ref.solid] : s.ref.solid.inputs), ...refInputs(s.on),
  ]);
}
const inputsOf = (...groups: Solid[][]) => [...new Set(groups.flat())];

/**
 * Closed outlines that split the plane into profiles: each region they bound. A profile's id is the names of the loops
 * it lies inside, joined by "&". An array of outlines is named name[i].
 */
export class Sketch {
  readonly loops: Array<{ name: string; profile: Profile }>;
  constructor(curves: Record<string, Profile | Profile[]>) {
    this.loops = Object.entries(curves).flatMap(([name, c]) => {
      if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error(`sketch: "${name}" is not a valid loop name`);
      const list = Array.isArray(c) ? c.map((profile, i) => ({ name: `${name}[${i}]`, profile })) : [{ name, profile: c }];
      for (const l of list) if (l.profile.region) throw new Error(`sketch: ${l.name} is picked from a sketch, not an outline`);
      return list;
    });
    if (this.loops.length === 0) throw new Error("sketch: needs at least one outline");
  }
  /** The profiles with these ids, such as "rim" or "rim&hex", as one profile. */
  profile(...ids: string[]): Profile {
    if (ids.length === 0) throw new Error("sketch.profile: needs at least one id");
    return this.pick(ids);
  }
  /** The profiles holding these points. */
  at(...points: Pt[]): Profile {
    if (points.length === 0) throw new Error("sketch.at: needs at least one point");
    return this.pick(points);
  }
  /** Every profile, as one. */
  all(): Profile {
    return this.pick("all");
  }
  private pick(pick: Region["pick"]): Profile {
    const segments = this.loops.flatMap(({ name, profile: p }) => p.segments.map((seg, i) => ({
      ...seg, name: seg.name ? `${name}.${seg.name}` : p.segments.length === 1 ? name : `${name}.side[${i}]`,
    })));
    return drawn({ segments, region: { loops: this.loops, pick } }, callerSrc());
  }
}
export function sketch(curves: Record<string, Profile | Profile[]>): Sketch {
  return new Sketch(curves);
}
/** Sweeps, lofts and embosses take one outline. */
function oneLoop(p: Profile, where: string) {
  if (p.region) throw new Error(`${where}: takes one outline, not a sketch's profiles`);
}
function checkSteps(points: Pt[], where: string) {
  points.forEach((p, i) => {
    const prev = points[(i + points.length - 1) % points.length]!;
    if (dist(prev, p) < TOL) throw new Error(`${where}: repeated point [${p}]`);
  });
}

export function polygon(points: Pt[]): Profile {
  return drawn({
    segments: points.map((a, i) => ({ t: "line", a, b: points[(i + 1) % points.length]! })),
  });
}
export function circle(r: number, c: Pt = [0, 0]): Profile {
  return drawn({ segments: [{ t: "circle", c, r }] });
}
/** Centered on c, by default the origin. */
export function rect(w: number, h: number, c: Pt = [0, 0]): Profile {
  const [u, v] = c;
  return polygon([[u - w / 2, v - h / 2], [u + w / 2, v - h / 2], [u + w / 2, v + h / 2], [u - w / 2, v + h / 2]]);
}
/** Centered on c, by default the origin. */
export function roundedRect(w: number, h: number, r: number, c: Pt = [0, 0]): Profile {
  const x = w / 2, y = h / 2, q = Math.PI / 2;
  const m = (p: Pt): Pt => [p[0] + c[0], p[1] + c[1]];
  const segs: Array<{ t: "line"; a: Pt; b: Pt } | { t: "arc"; c: Pt; r: number; a0: number; a1: number }> = [
      { t: "line", a: [-x + r, -y], b: [x - r, -y] },
      { t: "arc", c: [x - r, -y + r], r, a0: -q, a1: 0 },
      { t: "line", a: [x, -y + r], b: [x, y - r] },
      { t: "arc", c: [x - r, y - r], r, a0: 0, a1: q },
      { t: "line", a: [x - r, y], b: [-x + r, y] },
      { t: "arc", c: [-x + r, y - r], r, a0: q, a1: 2 * q },
      { t: "line", a: [-x, y - r], b: [-x, -y + r] },
      { t: "arc", c: [-x + r, -y + r], r, a0: 2 * q, a1: 3 * q },
  ];
  return drawn({ segments: segs.map((g) => (g.t === "line" ? { ...g, a: m(g.a), b: m(g.b) } : { ...g, c: m(g.c) })) });
}

// A path segment while building. An arc keeps its direction as a signed sweep.
type PathLine = { t: "line"; a: Pt; b: Pt; name?: string };
type PathArc = { t: "arc"; c: Pt; r: number; from: number; sweep: number; name?: string };
type PathSpline = { t: "spline"; through: Pt[]; start: Pt; end: Pt; name?: string };
type PathSeg = PathLine | PathArc | PathSpline;
type Round = { r: number; name?: string };

const TOL = 1e-7; // OCCT's own wire tolerance, mm
const TAU = 2 * Math.PI;
const RESERVED_FACES = ["top", "bottom", "start", "end", "side"];

const dist = (a: Pt, b: Pt) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const onCircle = (c: Pt, r: number, angle: number): Pt => [c[0] + r * Math.cos(angle), c[1] + r * Math.sin(angle)];
const angleOf = (c: Pt, p: Pt) => Math.atan2(p[1] - c[1], p[0] - c[0]);

function segPoint(s: PathSeg, t: number): Pt {
  if (s.t === "spline") return t < 0.5 ? s.through[0]! : s.through.at(-1)!;
  if (s.t === "line") return [s.a[0] + (s.b[0] - s.a[0]) * t, s.a[1] + (s.b[1] - s.a[1]) * t];
  return onCircle(s.c, s.r, s.from + s.sweep * t);
}
/** Unit travel direction at parameter t. */
function segDir(s: PathSeg, t: number): Pt {
  if (s.t === "spline") return t < 0.5 ? s.start : s.end;
  if (s.t === "line") {
    const l = dist(s.a, s.b);
    return [(s.b[0] - s.a[0]) / l, (s.b[1] - s.a[1]) / l];
  }
  const angle = s.from + s.sweep * t, sign = Math.sign(s.sweep);
  return [-sign * Math.sin(angle), sign * Math.cos(angle)];
}
/** The parameter of the point on s nearest q, or undefined when it falls outside s. */
function segParam(s: PathLine | PathArc, q: Pt): number | undefined {
  let t: number;
  if (s.t === "line") {
    const l = dist(s.a, s.b), d = segDir(s, 0);
    t = ((q[0] - s.a[0]) * d[0] + (q[1] - s.a[1]) * d[1]) / l;
  } else {
    const along = (Math.sign(s.sweep) * (angleOf(s.c, q) - s.from)) % TAU;
    const a = along < 0 ? along + TAU : along;
    const size = Math.abs(s.sweep);
    t = a > size && a > (size + TAU) / 2 ? (a - TAU) / size : a / size;
  }
  const eps = 1e-9;
  if (t < -eps || t > 1 + eps) return undefined;
  return Math.min(1, Math.max(0, t));
}

type Curve = { p: Pt; d: Pt } | { c: Pt; r: number };

/** The curve r away from s, on its left (side 1) or right (side -1). */
function offsetCurve(s: PathLine | PathArc, r: number, side: number): Curve | undefined {
  if (s.t === "line") {
    const d = segDir(s, 0);
    return { p: [s.a[0] - d[1] * r * side, s.a[1] + d[0] * r * side], d };
  }
  const radius = s.r - side * Math.sign(s.sweep) * r;
  return radius > 0 ? { c: s.c, r: radius } : undefined;
}
function intersect(a: Curve, b: Curve): Pt[] {
  if ("p" in a && "p" in b) {
    const cross = a.d[0] * b.d[1] - a.d[1] * b.d[0];
    if (Math.abs(cross) < 1e-12) return [];
    const t = ((b.p[0] - a.p[0]) * b.d[1] - (b.p[1] - a.p[1]) * b.d[0]) / cross;
    return [[a.p[0] + a.d[0] * t, a.p[1] + a.d[1] * t]];
  }
  if ("p" in a) return intersect(b, a);
  if ("p" in b) {
    const fx = b.p[0] - a.c[0], fy = b.p[1] - a.c[1];
    const along = fx * b.d[0] + fy * b.d[1];
    const h2 = a.r ** 2 - (fx ** 2 + fy ** 2 - along ** 2);
    if (h2 < 0) return [];
    const h = Math.sqrt(h2);
    return [-along - h, -along + h].map((t) => [b.p[0] + b.d[0] * t, b.p[1] + b.d[1] * t]);
  }
  const d = dist(a.c, b.c);
  if (d < 1e-12) return [];
  const x = (d ** 2 + a.r ** 2 - b.r ** 2) / (2 * d);
  const h2 = a.r ** 2 - x ** 2;
  if (h2 < 0) return [];
  const h = Math.sqrt(h2), ux = (b.c[0] - a.c[0]) / d, uy = (b.c[1] - a.c[1]) / d;
  const m: Pt = [a.c[0] + ux * x, a.c[1] + uy * x];
  return [[m[0] - uy * h, m[1] + ux * h], [m[0] + uy * h, m[1] - ux * h]];
}

/** The unit direction at p0 of the parabola through p0, p1 and p2, spaced by their distances. */
function endTangent(p0: Pt, p1: Pt, p2: Pt): Pt {
  const h0 = dist(p0, p1), h1 = dist(p1, p2);
  const v = [0, 1].map((i) => {
    const near = (p1[i]! - p0[i]!) / h0, far = (p2[i]! - p1[i]!) / h1;
    return (near * (2 * h0 + h1) - far * h0) / (h0 + h1);
  }) as Pt;
  return unit(v, "spline");
}
function unit(v: Pt, where: string): Pt {
  const l = Math.hypot(v[0], v[1]);
  if (l < 1e-12) throw new Error(`${where}: a tangent has no direction`);
  return [v[0] / l, v[1] / l];
}

/** Builds a closed outline, or an open curve, from lines, arcs and splines. Each step continues from the last point. */
export class Path {
  readonly #src = callerSrc();
  readonly #start: Pt;
  readonly #segs: PathSeg[] = [];
  /** Corner rounds, by the index of the segment after the corner. */
  readonly #rounds = new Map<number, Round>();
  #at: Pt;
  #last: { name?: string } | undefined;

  constructor(start: Pt) {
    this.#start = start;
    this.#at = start;
  }

  #push(s: PathSeg, end: Pt) {
    this.#segs.push(s);
    this.#at = end;
    this.#last = s;
    return this;
  }
  #dir(step: string): Pt {
    const prev = this.#segs.at(-1);
    if (!prev) throw new Error(`path: ${step} needs a segment before it to be tangent to`);
    return segDir(prev, 1);
  }

  /** A straight line to a point. */
  line(to: Pt) {
    if (dist(this.#at, to) < TOL) throw new Error(`path: line to [${to}] has no length`);
    return this.#push({ t: "line", a: this.#at, b: to }, to);
  }
  /** A line continuing tangent to the previous segment. */
  forward(length: number) {
    const d = this.#dir("forward");
    return this.line([this.#at[0] + d[0] * length, this.#at[1] + d[1] * length]);
  }
  /** An arc around c to a point, counter-clockwise unless ccw is false. Ending where it starts makes a full circle. */
  arc(c: Pt, to: Pt, ccw = true) {
    const r = dist(c, this.#at);
    if (r < TOL) throw new Error(`path: arc center [${c}] is on the start point`);
    if (Math.abs(dist(c, to) - r) > 1e-6) {
      throw new Error(`path: arc end [${to}] is ${dist(c, to)} from center [${c}], but the start is ${r} from it`);
    }
    const from = angleOf(c, this.#at), end = angleOf(c, to), sign = ccw ? 1 : -1;
    let size = (sign * (end - from)) % TAU;
    if (size < 0) size += TAU;
    if (size < 1e-9 || TAU - size < 1e-9) size = TAU;
    return this.#push({ t: "arc", c, r, from, sweep: sign * size }, onCircle(c, r, end));
  }
  /** An arc to a point, tangent to the previous segment. */
  tangentArc(to: Pt) {
    const d = this.#dir("tangentArc");
    const v: Pt = [to[0] - this.#at[0], to[1] - this.#at[1]];
    const n: Pt = [-d[1], d[0]];
    const across = v[0] * n[0] + v[1] * n[1];
    if (Math.abs(across) < 1e-9) throw new Error(`path: [${to}] lies straight ahead, so tangentArc has no curve; use line`);
    const signed = (v[0] ** 2 + v[1] ** 2) / (2 * across);
    return this.arc([this.#at[0] + n[0] * signed, this.#at[1] + n[1] * signed], to, signed > 0);
  }
  /**
   * A smooth curve through the points, ending at the last one. An end with no tangent takes the
   * direction the nearby points suggest, so two points or fewer after the start need both tangents.
   */
  spline(through: Pt[], tangents: { start?: Pt; end?: Pt } = {}) {
    const all = [this.#at, ...through];
    if (through.length === 0) throw new Error("path: spline needs a point to go through");
    for (let i = 1; i < all.length; i++) {
      if (dist(all[i - 1]!, all[i]!) < TOL) throw new Error(`path: spline repeats the point [${all[i]}]`);
    }
    if (all.length < 3 && !(tangents.start && tangents.end)) {
      throw new Error("path: a spline to one point needs both tangents; add a point, or use line");
    }
    const n = all.length - 1;
    const start = tangents.start ? unit(tangents.start, "spline") : endTangent(all[0]!, all[1]!, all[2]!);
    const backward = () => endTangent(all[n]!, all[n - 1]!, all[n - 2]!);
    const end = tangents.end ? unit(tangents.end, "spline") : ((b) => [-b[0], -b[1]] as Pt)(backward());
    return this.#push({ t: "spline", through: all, start, end }, all[n]!);
  }
  /** A spline starting tangent to the previous segment. */
  tangentSpline(through: Pt[], end?: Pt) {
    const start = this.#dir("tangentSpline");
    return this.spline(through, end ? { start, end } : { start });
  }
  /** Rounds the corner at the current point, between the previous and the next segment. */
  round(r: number) {
    if (this.#segs.length === 0) throw new Error("path: round needs a segment before it");
    if (!(r > 0)) throw new Error(`path: round radius must be positive, got ${r}`);
    const round: Round = { r };
    this.#rounds.set(this.#segs.length, round);
    this.#last = round;
    return this;
  }
  /** Names the last segment or round. Its wall becomes "<feature>.<name>". */
  named(name: string) {
    if (!this.#last) throw new Error("path: named needs a segment before it");
    if (!/^[A-Za-z_][\w-]*$/.test(name) || RESERVED_FACES.includes(name)) {
      throw new Error(`path: bad segment name "${name}". Use a plain word other than ${RESERVED_FACES.join(", ")}`);
    }
    this.#last.name = name;
    return this;
  }
  /** Closes the outline, with a line back to the start if it is not there yet. */
  close(): Profile {
    if (this.#segs.length === 0) throw new Error("path: close needs a segment before it");
    if (dist(this.#at, this.#start) >= TOL) this.line(this.#start);
    return drawn({ segments: resolveRounds(this.#segs, this.#rounds) }, this.#src);
  }
  /** Ends the path here as an open curve, for making a surface. */
  open(): OpenProfile {
    if (this.#segs.length === 0) throw new Error("path: open needs a segment before it");
    if (dist(this.#at, this.#start) < TOL) throw new Error(`path: an open path cannot end where it starts, at [${this.#start}]; use close()`);
    if (this.#rounds.has(this.#segs.length)) throw new Error(`path: no corner to round at [${this.#at}], the end of an open path`);
    return drawn({ start: this.#start, curve: resolveRounds(this.#segs, this.#rounds) }, this.#src);
  }
}

/** Starts an outline at a point. See Path. */
export function path(start: Pt) {
  return new Path(start);
}

/** Trims the segments at each round, and emits the outline in order. */
function resolveRounds(segs: PathSeg[], rounds: Map<number, Round>): Segment[] {
  const n = segs.length;
  const starts: number[] = segs.map(() => 0), ends: number[] = segs.map(() => 1);
  const arcs = new Map<number, PathArc>();
  for (const [at, round] of rounds) {
    const i = at % n, prevI = (i + n - 1) % n;
    const prev = segs[prevI]!, next = segs[i]!;
    if (prev.t === "spline" || next.t === "spline") {
      throw new Error(`path: round cannot touch a spline, at [${segPoint(next, 0)}]; put a line or arc between them`);
    }
    const u = segDir(prev, 1), v = segDir(next, 0);
    const turn = u[0] * v[1] - u[1] * v[0];
    const corner = segPoint(next, 0);
    if (prevI === i || Math.abs(turn) < 1e-9) {
      throw new Error(`path: no corner to round at [${corner}]; the segments there are already tangent`);
    }
    const side = Math.sign(turn);
    const a = offsetCurve(prev, round.r, side), b = offsetCurve(next, round.r, side);
    const fits = (a && b ? intersect(a, b) : []).flatMap((c) => {
      const t0 = segParam(prev, c), t1 = segParam(next, c);
      return t0 === undefined || t1 === undefined ? [] : [{ c, t0, t1 }];
    }).sort((p, q) => dist(p.c, corner) - dist(q.c, corner));
    const fit = fits[0];
    if (!fit) throw new Error(`path: round radius ${round.r} does not fit the corner at [${corner}]`);
    ends[prevI] = fit.t0;
    starts[i] = fit.t1;
    const from = angleOf(fit.c, segPoint(prev, fit.t0));
    let size = (side * (angleOf(fit.c, segPoint(next, fit.t1)) - from)) % TAU;
    if (size < 0) size += TAU;
    arcs.set(i, { t: "arc", c: fit.c, r: round.r, from, sweep: side * size, name: round.name });
  }
  const out: Segment[] = [];
  segs.forEach((s, i) => {
    const arc = arcs.get(i);
    if (arc) out.push(toSegment(arc));
    if (s.t === "spline") {
      out.push(s);
      return;
    }
    const t0 = starts[i]!, t1 = ends[i]!;
    if (t0 > t1 + 1e-9) throw new Error(`path: rounds overlap on the segment from [${segPoint(s, 0)}] to [${segPoint(s, 1)}]`);
    if (t1 - t0 < 1e-9) return; // Two rounds used up this segment.
    if (s.t === "line") out.push({ t: "line", a: segPoint(s, t0), b: segPoint(s, t1), name: s.name });
    else out.push(toSegment({ ...s, from: s.from + s.sweep * t0, sweep: s.sweep * (t1 - t0) }));
  });
  return out;
}
function toSegment(s: PathArc): Segment {
  const [a0, a1] = s.sweep > 0 ? [s.from, s.from + s.sweep] : [s.from + s.sweep, s.from];
  return { t: "arc", c: s.c, r: s.r, a0, a1, name: s.name };
}

/** Touch points of the line tangent to two circles on the same side, left or right of travel from c1 to c2. */
export function outerTangent(c1: Pt, r1: number, c2: Pt, r2: number, side: "left" | "right" = "right"): [Pt, Pt] {
  const d = dist(c1, c2);
  if (d <= Math.abs(r1 - r2)) throw new Error("outerTangent: one circle is inside the other");
  const a = angleOf(c1, c2) + (side === "left" ? 1 : -1) * Math.acos((r1 - r2) / d);
  return [onCircle(c1, r1, a), onCircle(c2, r2, a)];
}

// --- Solids: the feature graph ----------------------------------------------

let nextId = 1;
let opCounts = new Map<string, number>();

export type OpName =
  | "box" | "cylinder" | "cone" | "sphere" | "knurl" | "thread" | "extrude" | "revolve" | "railRevolve" | "sweep" | "loft" | "thicken" | "importStep"
  | "union" | "cut" | "intersect"
  | "fillet" | "chamfer" | "shell" | "offset" | "emboss" | "split"
  | "translate" | "rotate" | "mirror" | "scale";

/** Parses "#rgb" or "#rrggbb" into lowercase "#rrggbb". */
function parseColor(hex: string): string {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(hex));
  if (!m) throw new Error(`color: expected "#rgb" or "#rrggbb", got ${JSON.stringify(hex)}`);
  const h = m[1]!.length === 3 ? [...m[1]!].map((c) => c + c).join("") : m[1]!;
  return `#${h.toLowerCase()}`;
}

// Ops whose result is their first input changed, so it keeps that input's color.
const KEEPS_COLOR = new Set<OpName>(["union", "cut", "intersect", "fillet", "chamfer", "shell", "offset", "emboss", "split", "translate", "rotate", "mirror", "scale"]);

/** An immutable graph node. Every method returns a new Solid. */
export class Solid {
  readonly id: number;
  readonly op: OpName;
  readonly args: Record<string, unknown>;
  readonly inputs: readonly Solid[];
  readonly src: Src;
  readonly name: string;
  readonly named_: boolean;
  /** The body's color, "#rrggbb", kept through transforms and taken from a boolean's first input. Not part of the geometry. */
  readonly color_?: string;

  constructor(
    op: OpName,
    args: Record<string, unknown>,
    inputs: readonly Solid[],
    src?: Src,
    name?: string,
  ) {
    this.id = nextId++;
    this.op = op;
    this.args = args;
    this.inputs = inputs;
    this.src = src ?? callerSrc();
    this.named_ = name !== undefined;
    if (name !== undefined) {
      this.name = name;
    } else {
      const n = (opCounts.get(op) ?? 0) + 1;
      opCounts.set(op, n);
      this.name = `${op}${n}`;
    }
    const kept = KEEPS_COLOR.has(op) || (op === "extrude" && args.cut === true);
    if (kept && inputs[0]?.color_) this.color_ = inputs[0].color_;
  }

  /** Names this feature. Faces become selectable as "<name>.<face>". */
  named(name: string): Solid {
    const s = new Solid(this.op, this.args, this.inputs, this.src, name);
    return this.color_ ? s.withColor(this.color_) : s;
  }
  /** Colors the body this solid makes, as "#rgb" or "#rrggbb". */
  color(hex: string): Solid {
    return this.withColor(parseColor(hex));
  }
  private withColor(color: string): Solid {
    // The same feature under a new id, so the tree and feature keys do not change.
    return Object.assign(Object.create(Solid.prototype) as Solid, this, { id: nextId++, color_: color });
  }
  cut(...tools: Array<Solid | Solid[]>): Solid {
    return new Solid("cut", {}, [this, ...tools.flat()]);
  }
  union(...others: Array<Solid | Solid[]>): Solid {
    return new Solid("union", {}, [this, ...others.flat()]);
  }
  intersect(other: Solid): Solid {
    return new Solid("intersect", {}, [this, other]);
  }
  fillet(radius: number, sel: EdgeSel): Solid {
    return new Solid("fillet", { radius, sel }, [this]);
  }
  chamfer(distance: number, sel: EdgeSel): Solid {
    return new Solid("chamfer", { distance, sel }, [this]);
  }
  /** Hollows the solid, opening the selected faces. */
  shell(thickness: number, openFaces: string[]): Solid {
    return new Solid("shell", { thickness, openFaces }, [this]);
  }
  /** Grows every face outward by distance, or inward when it is negative. Edges round over as they grow. */
  offset(distance: number): Solid {
    if (!Number.isFinite(distance) || distance === 0) throw new Error(`offset: distance must be a non-zero number, got ${distance}`);
    return new Solid("offset", { distance }, [this]);
  }
  /**
   * Wraps a sketch onto the named face and cuts it into the solid, or raises it, along the face's normal.
   * The sketch is the face unrolled: x is distance along the surface in one parameter direction, y in the other.
   * The origin is the middle of the face's parameter range, moved by `at`; x follows the plane rule, snapped to the nearer
   * direction. A negative depth cuts. Faces: per profile segment its name or side[i], and floor or top.
   */
  emboss(profile: Profile, face: string, depth: number, opts: { x?: Axis | Vec3; at?: Pt } = {}): Solid {
    if (!Number.isFinite(depth) || depth === 0) throw new Error(`emboss: depth must be a non-zero number, got ${depth}`);
    oneLoop(profile, "emboss");
    return new Solid("emboss", { profile, face, depth, ...(opts.x && { x: toVec(opts.x) }), ...(opts.at && { at: opts.at }) }, [this]);
  }
  /**
   * Trims the solid with a surface, keeping the side against its normal, or along it with keep "above".
   * The surface must reach past the solid, and every line along its mean normal must cross it once. The new face takes the feature's name.
   */
  split(surface: Surface, opts: { keep?: "below" | "above" } = {}): Solid {
    const keep = opts.keep ?? "below";
    if (keep !== "below" && keep !== "above") throw new Error(`split: keep must be "below" or "above", got ${keep}`);
    return new Solid("split", { surface, keep }, [this, ...surface.inputs]);
  }
  translate(x: number, y: number, z: number): Solid {
    return new Solid("translate", { x, y, z }, [this]);
  }
  rotate(axis: Axis | Vec3, degrees: number, origin: Vec3 = [0, 0, 0]): Solid {
    return new Solid("rotate", { axis: toVec(axis), degrees, origin }, [this]);
  }
  mirror(normal: Axis | Vec3, point: Vec3 = [0, 0, 0]): Solid {
    return new Solid("mirror", { normal: toVec(normal), point }, [this]);
  }
  /** Scales about origin, by sx along x, sy along y and sz along z. One factor scales evenly. */
  scale(sx: number, sy = sx, sz = sx, origin: Vec3 = [0, 0, 0]): Solid {
    if (![sx, sy, sz].every((f) => Number.isFinite(f) && f > 0)) throw new Error(`scale: factors must be positive, got ${[sx, sy, sz]}; use mirror to flip`);
    return new Solid("scale", { sx, sy, sz, origin }, [this]);
  }
}

function toVec(a: Axis | Vec3): Vec3 {
  if (a === "x") return [1, 0, 0];
  if (a === "y") return [0, 1, 0];
  if (a === "z") return [0, 0, 1];
  return a;
}

/*
 * Every primitive takes `on`, a plane or face it is built on as it would be on XY: its origin is the plane's origin,
 * and its +z the plane's +z. Face names do not change.
 */
const primitive = (op: OpName, args: Record<string, unknown>, on: Plane | FaceRef | undefined) =>
  new Solid(op, on ? { ...args, on } : args, refInputs(on));
/** Faces: top, bottom, left, right, front, back. Centered on XY, base at z=0. */
export function box(width: number, depth: number, height: number, on?: Plane | FaceRef): Solid {
  return primitive("box", { width, depth, height }, on);
}
/** Faces: side, top, bottom. Axis on Z, base at z=0. */
export function cylinder(radius: number, height: number, on?: Plane | FaceRef): Solid {
  return primitive("cylinder", { radius, height }, on);
}
export function cone(r1: number, r2: number, height: number, on?: Plane | FaceRef): Solid {
  return primitive("cone", { r1, r2, height }, on);
}
export function sphere(radius: number, on?: Plane | FaceRef): Solid {
  return primitive("sphere", { radius }, on);
}
export type KnurlPattern = "diamond" | "pyramid" | "straight";
/**
 * A knurled cylinder: radius over the knurl, axis on Z, base at z=0. Faces: side, top, bottom.
 * pitch is the tooth spacing around, depth the groove depth. diamond grooves run at +-angle from the axis,
 * pyramid grooves along the axis and around it, straight grooves along the axis only.
 */
export function knurl(
  radius: number,
  height: number,
  opts: { pitch: number; depth: number; pattern?: KnurlPattern; angle?: number },
  on?: Plane | FaceRef,
): Solid {
  return primitive("knurl", { radius, height, pitch: opts.pitch, depth: opts.depth, pattern: opts.pattern ?? "diamond", angle: opts.angle ?? 30 }, on);
}
/**
 * A threaded rod with 60 degree flanks: radius over the crests, axis on Z, base at z=0, flat ends. Faces: side, top, bottom.
 * depth is crest to root, 5/8 of the sharp-V height by default. Cut it from a part to tap a hole: radius is then the hole's major radius.
 */
export function thread(radius: number, height: number, opts: { pitch: number; depth?: number; left?: boolean }, on?: Plane | FaceRef): Solid {
  return primitive("thread", { radius, height, pitch: opts.pitch, depth: opts.depth ?? 0.5413 * opts.pitch, left: opts.left ?? false }, on);
}
/** A sketch plane. The sketch's x lies along x, its y along z cross x, and sweeps go along +z. */
export interface Plane {
  at: Vec3;
  z: Vec3;
  x?: Vec3;
}
/** Without x, the sketch's x is world X projected onto the plane, or world Y when z is near X. */
export function plane(at: Vec3, z: Axis | Vec3 = "z", x?: Axis | Vec3): Plane {
  const zv = toVec(z), xv = x && toVec(x);
  const length = (v: Vec3) => Math.hypot(...v);
  if (length(zv) < TOL) throw new Error("plane: z has no direction");
  if (xv) {
    const c: Vec3 = [zv[1] * xv[2] - zv[2] * xv[1], zv[2] * xv[0] - zv[0] * xv[2], zv[0] * xv[1] - zv[1] * xv[0]];
    if (length(c) < TOL * length(zv) * length(xv)) throw new Error(`plane: x [${xv}] must not be parallel to z [${zv}]`);
  }
  return xv ? { at, z: zv, x: xv } : { at, z: zv };
}

/** A sketch plane on a flat face of a solid, resolved when the model builds. */
export interface FaceRef {
  solid: Solid;
  face: string;
  x?: Vec3;
  at?: Pt;
}
/**
 * Sketches on a named flat face. +z points out of the solid and the origin is the center of the face's outline.
 * `at` moves the origin in sketch units, and x works as in plane. A sweep into the solid has a negative height.
 */
export function onFace(solid: Solid, face: string, opts: { x?: Axis | Vec3; at?: Pt } = {}): FaceRef {
  return { solid, face, ...(opts.x && { x: toVec(opts.x) }), ...(opts.at && { at: opts.at }) };
}
const refInputs = (on: Plane | FaceRef | undefined) => (on && "face" in on ? [on.solid] : []);

/**
 * Faces: top, bottom, and per profile segment its name or side[i]. Extrudes along the plane's +z, by default world Z from z=0.
 * With upTo, it stops at the surface, moved offset along its normal: height must reach past it, and the far cap, on the surface, keeps its name.
 * With cut, the result is that solid with the extrude removed, as cut would give, in one feature.
 */
export function extrude(profile: Profile, height: number, on?: Plane | FaceRef, opts: { upTo?: Surface; offset?: number; cut?: Solid } = {}): Solid {
  const { upTo, offset = 0, cut } = opts;
  if (cut !== undefined && !(cut instanceof Solid)) throw new Error("extrude: cut must be a solid");
  const base = cut ? [cut] : [];
  if (!upTo) {
    if (opts.offset !== undefined) throw new Error("extrude: offset needs upTo");
    return new Solid("extrude", { profile, height, on, ...(cut && { cut: true }) }, inputsOf(base, refInputs(on), profileInputs(profile)));
  }
  if (!Number.isFinite(offset)) throw new Error(`extrude: offset must be a number, got ${offset}`);
  return new Solid("extrude", { profile, height, on, surface: upTo, offset, ...(cut && { cut: true }) },
    inputsOf(base, refInputs(on), upTo.inputs, profileInputs(profile)));
}
/** Faces: start, end when not a full turn, and per profile segment its name or side[i]. The axis is in the sketch's own axes. */
export function revolve(profile: Profile, axis: Axis = "y", degrees = 360, on?: Plane | FaceRef): Solid {
  return new Solid("revolve", { profile, axis: toVec(axis), degrees, on }, inputsOf(refInputs(on), profileInputs(profile)));
}

/**
 * Turns a section all the way around the plane's +z, stretched from the axis to follow the rail. The rail is a closed
 * outline in the plane's x and y around the axis. The section is the true cut on +x: its x is the radius, 0 or more, its
 * y the height along +z, and it must pass through the point where the rail crosses +x. Every other direction scales it
 * from the axis by the rail's reach there over its reach on +x. Faces: per section segment its name or side[i], with ~2
 * for each further rail segment.
 */
export function railRevolve(profile: Profile, rail: Profile, on?: Plane | FaceRef): Solid {
  oneLoop(profile, "railRevolve");
  oneLoop(rail, "railRevolve");
  return new Solid("railRevolve", { profile, rail, on }, refInputs(on));
}

export type SpineSegment =
  | { t: "line"; to: Vec3 }
  | { t: "arc"; through: Vec3; to: Vec3 }
  | { t: "tangentArc"; to: Vec3 }
  | { t: "spline"; through: Vec3[] };
/** An open 3D curve for a sweep to follow. Each step continues from the last point. */
export class Spine {
  readonly start: Vec3;
  readonly segments: SpineSegment[] = [];
  constructor(start: Vec3) {
    this.start = start;
  }
  line(to: Vec3) {
    this.segments.push({ t: "line", to });
    return this;
  }
  /** An arc through one point to another. */
  arc(through: Vec3, to: Vec3) {
    this.segments.push({ t: "arc", through, to });
    return this;
  }
  /** An arc to a point, tangent to the previous segment. */
  tangentArc(to: Vec3) {
    if (this.segments.length === 0) throw new Error("spine: tangentArc needs a segment before it to be tangent to");
    this.segments.push({ t: "tangentArc", to });
    return this;
  }
  /** A smooth curve through the points, ending at the last one. */
  spline(through: Vec3[]) {
    if (through.length < 2) throw new Error("spine: spline needs at least 2 points; use line for one");
    this.segments.push({ t: "spline", through });
    return this;
  }
}
/** Starts a spine at a point. See Spine. */
export function spine(start: Vec3) {
  return drawn(new Spine(start));
}
export interface Helix {
  radius: number;
  pitch: number;
  height: number;
  left: boolean;
}
/** A helix about +z, starting at [radius, 0, 0]. Right-handed unless left is set. */
export function helix(radius: number, pitch: number, height: number, opts: { left?: boolean } = {}): Helix {
  if (!(radius > 0 && pitch > 0 && height > 0)) throw new Error("helix: radius, pitch and height must be positive");
  return drawn({ radius, pitch, height, left: opts.left ?? false });
}
/**
 * Sweeps a profile along a spine. The sketch's origin sits on the spine's start, with +z along the spine,
 * and x works as in plane. Faces: start, end, and per profile segment its name or side[i], with ~2 for each further spine segment.
 */
export function sweep(profile: Profile, along: Spine | Helix, opts: { x?: Axis | Vec3 } = {}): Solid {
  if (along instanceof Spine && along.segments.length === 0) throw new Error("sweep: the spine has no segments");
  oneLoop(profile, "sweep");
  return new Solid("sweep", { profile, spine: along, x: opts.x && toVec(opts.x) }, []);
}
/**
 * Blends through two or more sections, smoothly unless ruled is set, which makes straight walls between sections.
 * Faces: start, end, and per segment of the first section its name or side[i].
 */
export function loft(sections: Array<{ profile: Profile; on: Plane | FaceRef }>, opts: { ruled?: boolean } = {}): Solid {
  if (sections.length < 2) throw new Error(`loft: needs at least 2 sections, got ${sections.length}`);
  for (const sec of sections) oneLoop(sec.profile, "loft");
  return new Solid("loft", { sections, ruled: opts.ruled ?? false }, sections.flatMap((s) => refInputs(s.on)));
}
/** A surface: a value that features such as thicken and split use. Its normal is u cross v. */
export abstract class Surface {
  readonly src: Src;
  /** Its own name, else the part's key for it, else surface<n>. */
  readonly name?: string;
  /** The sheet's color, "#rrggbb", kept through surface ops and taken from the base surface. Not part of the geometry. */
  readonly color_?: string;
  constructor(src: Src, name?: string) {
    this.src = src;
    if (name !== undefined) this.name = name;
  }
  abstract named(name: string): Surface;
  /** Colors the sheet this surface makes, as "#rgb" or "#rrggbb". */
  color(hex: string): this {
    return this.withColor(parseColor(hex));
  }
  protected withColor(color: string): this {
    return Object.assign(Object.create(Object.getPrototypeOf(this)) as this, this, { color_: color });
  }
  /** The solids it takes edges from. */
  get inputs(): Solid[] {
    return [];
  }
  /** The surface with what lies inside the tools trimmed away. Its new edges are named by the tool faces that cut them. */
  cut(...tools: Array<Solid | Solid[]>): SurfaceOp {
    if (!tools.flat().length) throw new Error("cut: needs at least one tool solid");
    return new SurfaceOp("cut", this, tools.flat(), callerSrc());
  }
  /**
   * The surface split by curves drawn on it, keeping the pieces that hold the keep points. Each curve is pulled onto
   * the surface along its normal; an open one runs past the surface's edges. The new edges are named `<name>.<key>`.
   * Given a surface instead, both are split where they cross, and the pieces that hold the keep points, at least one
   * of each, are sewn into one sheet whose normal agrees with this one's.
   */
  trim(by: Record<string, Spine> | Surface, opts: { keep: Vec3 | Vec3[] }): SurfaceOp {
    const keep = (typeof opts.keep[0] === "number" ? [opts.keep] : opts.keep) as Vec3[];
    if (!keep.length || keep.some((p) => p.length !== 3 || !p.every(Number.isFinite))) throw new Error("trim: keep needs one or more points of three finite numbers");
    if (by instanceof Surface) {
      if (keep.length < 2) throw new Error("trim: with a surface, keep needs a point on each");
      return new SurfaceOp("trim", this, [by], callerSrc(), undefined, { curves: {}, keep });
    }
    const keys = Object.keys(by);
    if (!keys.length) throw new Error("trim: needs at least one curve");
    for (const key of keys) if (!(by[key] instanceof Spine) || !by[key]!.segments.length) throw new Error(`trim: curve ${key} needs a spine with segments`);
    return new SurfaceOp("trim", this, [], callerSrc(), undefined, { curves: by, keep });
  }
  /**
   * The selected edges between faces rounded: each face is cut back to where a ball of radius r, rolled along the edge
   * on the side where they meet at less than a flat angle, touches it, and a strip that leaves both tangent fills the
   * gap. The strip is a face named after the fillet.
   */
  fillet(r: number, edges: EdgeSel): SurfaceOp {
    if (!(Number.isFinite(r) && r > 0)) throw new Error(`fillet: radius must be a positive number, got ${r}`);
    return new SurfaceOp("fillet", this, [], callerSrc(), undefined, undefined, { edges, r });
  }
  /** The surface moved distance along its normal, against it when negative. Its faces keep their names. */
  offset(distance: number): Surface {
    if (!Number.isFinite(distance) || distance === 0) throw new Error(`offset: distance must be a non-zero number, got ${distance}`);
    return new SurfaceOp("offset", this, [], callerSrc(), undefined, undefined, undefined, undefined, distance);
  }
  /** The surface run on past its open edges by distance, along itself. Only a subd takes it so far. */
  extend(_distance: number): Surface {
    throw new Error("extend: only a subd extends so far");
  }
  /** The surface reflected in the plane through point square to normal. Its faces and edges keep their names. */
  mirror(normal: Axis | Vec3, point: Vec3 = [0, 0, 0]): SurfaceOp {
    return new SurfaceOp("mirror", this, [], callerSrc(), undefined, undefined, undefined, { normal: toVec(normal), point });
  }
  /** Surfaces that meet edge to edge, sewn into one sheet whose normal agrees with this one's. */
  union(...others: Array<Surface | Surface[]>): SurfaceOp {
    if (!others.flat().length) throw new Error("union: needs at least one other surface");
    return new SurfaceOp("union", this, others.flat(), callerSrc());
  }
}
/** A surface trimmed by solids, curves or another surface, filleted, or sewn to other surfaces. Resolved when the model builds. */
export class SurfaceOp extends Surface {
  readonly op: "cut" | "trim" | "union" | "fillet" | "mirror" | "offset";
  readonly base: Surface;
  readonly with: Array<Solid | Surface>;
  /** A trim's curves, by the name of the edges they make, none when it trims by a surface, and the points whose pieces it keeps. */
  readonly trimBy?: { curves: Record<string, Spine>; keep: Vec3[] };
  /** A fillet's edges and radius. */
  readonly filletBy?: { edges: EdgeSel; r: number };
  /** A mirror's plane. */
  readonly mirrorIn?: { normal: Vec3; point: Vec3 };
  /** An offset's distance along the normal. */
  readonly offsetBy?: number;
  constructor(
    op: SurfaceOp["op"], base: Surface, others: Array<Solid | Surface>, src: Src, name?: string, trimBy?: SurfaceOp["trimBy"],
    filletBy?: SurfaceOp["filletBy"], mirrorIn?: SurfaceOp["mirrorIn"], offsetBy?: number,
  ) {
    super(src, name);
    this.op = op;
    this.base = base;
    this.with = others;
    if (trimBy) this.trimBy = trimBy;
    if (filletBy) this.filletBy = filletBy;
    if (mirrorIn) this.mirrorIn = mirrorIn;
    if (offsetBy !== undefined) this.offsetBy = offsetBy;
    if (base.color_) Object.assign(this, { color_: base.color_ });
  }
  named(name: string): SurfaceOp {
    const s = new SurfaceOp(this.op, this.base, this.with, this.src, name, this.trimBy, this.filletBy, this.mirrorIn, this.offsetBy);
    return this.color_ ? s.withColor(this.color_) : s;
  }
  override get inputs(): Solid[] {
    return [...new Set([this.base, ...this.with].flatMap((x) => (x instanceof Solid ? [x] : x.inputs)))];
  }
  toJSON() {
    return {
      op: this.op, base: this.base, name: this.base.name, with: this.with.map((x) => (x instanceof Solid ? x : { surface: x, name: x.name })),
      ...(this.trimBy && { trimBy: this.trimBy }),
      ...(this.filletBy && { filletBy: this.filletBy }),
      ...(this.mirrorIn && { mirrorIn: this.mirrorIn }),
      ...(this.offsetBy !== undefined && { offsetBy: this.offsetBy }),
    };
  }
}
/** A NURBS surface given by its control net. Rows run along u, columns along v. */
export class NetSurface extends Surface {
  readonly net: Vec3[][];
  readonly degree: [number, number];
  readonly weights?: number[][];
  constructor(net: Vec3[][], degree: [number, number], weights: number[][] | undefined, src: Src, name?: string) {
    super(src, name);
    this.net = net;
    this.degree = degree;
    if (weights) this.weights = weights;
  }
  named(name: string): NetSurface {
    const s = new NetSurface(this.net, this.degree, this.weights, this.src, name);
    return this.color_ ? s.withColor(this.color_) : s;
  }
  /** Only the geometry, so a feature's key does not change when the call moves. */
  toJSON() {
    return { net: this.net, degree: this.degree, ...(this.weights && { weights: this.weights }) };
  }
}
/**
 * A freeform surface from a grid of control points, net[i][j] with i along u and j along v. It passes through the four
 * corner points and is pulled toward the others. degree is per direction, default cubic or less; weights pull harder.
 * Written as a literal net in the call, its points can be dragged in the app.
 */
export function surface(net: Vec3[][], opts: { degree?: number | [number, number]; weights?: number[][] } = {}): NetSurface {
  const rows = net.length, cols = net[0]?.length ?? 0;
  if (rows < 2 || cols < 2) throw new Error(`surface: the net needs at least 2 x 2 points, got ${rows} x ${cols}`);
  if (net.some((r) => r.length !== cols)) throw new Error("surface: every row of the net needs the same number of points");
  if (net.flat().some((q) => q.length !== 3 || !q.every(Number.isFinite))) throw new Error("surface: every point needs three finite numbers");
  const d = opts.degree ?? [Math.min(3, rows - 1), Math.min(3, cols - 1)];
  const degree: [number, number] = typeof d === "number" ? [d, d] : d;
  degree.forEach((g, i) => {
    const n = i === 0 ? rows : cols;
    if (!Number.isInteger(g) || g < 1 || g > n - 1) throw new Error(`surface: degree ${g} along ${"uv"[i]} needs an integer from 1 to ${n - 1}, one less than its points`);
  });
  const w = opts.weights;
  if (w && (w.length !== rows || w.some((r) => r.length !== cols || r.some((x) => !(x > 0))))) {
    throw new Error(`surface: weights need one positive number per point, ${rows} x ${cols}`);
  }
  return new NetSurface(net, degree, w, callerSrc());
}
/** A chain of a solid's edges, resolved when the model builds. */
export interface EdgeRef {
  solid: Solid | Surface;
  edges: EdgeSel;
  tangent?: string;
}
/**
 * The selected edges of a solid, as a curve for multiSection. On the first or last section, `tangent` names the
 * solid's faces along those edges that the surface leaves smoothly.
 */
export function onEdge(solid: Solid | Surface, sel: EdgeSel, opts: { tangent?: string } = {}): EdgeRef {
  return { solid, edges: sel, ...(opts.tangent !== undefined && { tangent: opts.tangent }) };
}
/** A surface blended through section curves, following guide curves. Resolved when the model builds. */
export class MultiSection extends Surface {
  readonly sections: Array<Spine | EdgeRef>;
  readonly guides: Array<Spine | EdgeRef>;
  constructor(sections: Array<Spine | EdgeRef>, guides: Array<Spine | EdgeRef>, src: Src, name?: string) {
    super(src, name);
    this.sections = sections;
    this.guides = guides;
  }
  named(name: string): MultiSection {
    const s = new MultiSection(this.sections, this.guides, this.src, name);
    return this.color_ ? s.withColor(this.color_) : s;
  }
  override get inputs(): Solid[] {
    return [...new Set([...this.sections, ...this.guides].flatMap((c) => (c instanceof Spine ? [] : c.solid instanceof Solid ? [c.solid] : c.solid.inputs)))];
  }
  toJSON() {
    return { sections: this.sections, guides: this.guides };
  }
}
/**
 * A smooth surface through two or more open curves in order, each a spine or onEdge. Guides are curves that cross every
 * section; the surface follows them, and the outer two of several mark the part of each section it uses. u runs along
 * the sections and v from the first to the last. With a tangent face, the normal agrees with that face's.
 */
export function multiSection(sections: Array<Spine | EdgeRef>, opts: { guides?: Array<Spine | EdgeRef> } = {}): MultiSection {
  const guides = opts.guides ?? [];
  if (sections.length < 2) throw new Error(`multiSection: needs at least 2 sections, got ${sections.length}`);
  if ([...sections, ...guides].some((c) => c instanceof Spine && c.segments.length === 0)) throw new Error("multiSection: a spine has no segments");
  if ([...sections.slice(1, -1), ...guides].some((c) => !(c instanceof Spine) && c.tangent !== undefined)) {
    throw new Error("multiSection: only the first and last sections can have a tangent face");
  }
  return new MultiSection(sections, guides, callerSrc());
}
/** A surface of one or more faces, turned around a rail. Resolved when the model builds. */
export class RailRevolveSurface extends Surface {
  readonly section: OpenProfile;
  readonly rail: Profile;
  readonly on?: Plane | FaceRef;
  constructor(section: OpenProfile, rail: Profile, on: Plane | FaceRef | undefined, src: Src, name?: string) {
    super(src, name);
    this.section = section;
    this.rail = rail;
    if (on) this.on = on;
  }
  named(name: string): RailRevolveSurface {
    const s = new RailRevolveSurface(this.section, this.rail, this.on, this.src, name);
    return this.color_ ? s.withColor(this.color_) : s;
  }
  override get inputs(): Solid[] {
    return refInputs(this.on);
  }
  toJSON() {
    return { section: this.section, rail: this.rail, on: this.on };
  }
}
/**
 * Turns an open section, from path().open(), all the way around a rail into a surface, by railRevolve's rules. The
 * normal is on the right of the section's direction of travel, so a section drawn upward has it facing out.
 */
export function railRevolveSurface(section: OpenProfile, rail: Profile, on?: Plane | FaceRef): RailRevolveSurface {
  if (!Array.isArray(section?.curve)) throw new Error("railRevolveSurface: the section must be open; end its path with open(), or use railRevolve for a solid");
  return new RailRevolveSurface(section, rail, on, callerSrc());
}
/**
 * Thickens a smooth surface, with no creases, into a solid along its normal, or against it when negative. Faces: top on the normal's side, bottom,
 * and the edges u0 u1 v0 v1. For a railRevolveSurface, top and bottom are followed by the section segment's name or
 * index, such as top.rim or top[0], when it has more than one segment or a name, and the walls are start and end.
 */
export function thicken(surface: Surface, thickness: number): Solid {
  if (!Number.isFinite(thickness) || thickness === 0) throw new Error(`thicken: thickness must be a non-zero number, got ${thickness}`);
  return new Solid("thicken", { surface, thickness }, surface.inputs);
}
/**
 * Cage faces by group name, or points by set name: a name selects its group or set and those under it, "eave"
 * selecting "eave" and "eave.side". move and scale take the points of either; extrude and crease take face groups.
 */
export type Selector = string | string[];
export type CageOp = "subd" | "move" | "scale" | "extrude" | "crease" | "offset" | "extend";
/**
 * A subdivision surface: a control cage smoothed by Catmull-Clark subdivision into a mesh. Each edit of the cage is a
 * step of its own, on the one before, so changing an early step carries through the later ones.
 */
export class Subd extends Surface {
  readonly op: CageOp;
  readonly args: Record<string, unknown>;
  readonly base?: Subd;
  readonly levels: number;
  constructor(op: CageOp, args: Record<string, unknown>, base: Subd | undefined, levels: number, src: Src, name?: string) {
    super(src, name);
    this.op = op;
    this.args = args;
    if (base) this.base = base;
    this.levels = levels;
    if (base?.color_) Object.assign(this, { color_: base.color_ });
  }
  named(name: string): Subd {
    const s = new Subd(this.op, this.args, this.base, this.levels, this.src, name);
    return this.color_ ? s.withColor(this.color_) : s;
  }
  private step(op: CageOp, args: Record<string, unknown>) {
    const sheetOps = ["offset", "extend"];
    if (sheetOps.includes(this.op) && !sheetOps.includes(op)) {
      throw new Error(`${op}: after ${this.op}, which moves the subdivided sheet, a subd takes only offset and extend; edit the cage first`);
    }
    for (const v of [args.sel, args.other, args.from].filter((x) => x !== undefined)) {
      const list = typeof v === "string" ? [v] : v;
      if (!Array.isArray(list) || !list.length || list.some((x) => typeof x !== "string" || !x)) throw new Error(`${op}: select faces by one or more group names`);
    }
    return new Subd(op, args, this, this.levels, callerSrc());
  }
  /**
   * Moves the selected points by `by`. With falloff, in mm, points at the border stay and the move grows smoothly to
   * all of it that far from the border, so the edit blends into the faces around it. The border is the points of
   * `from`, else the selected points next to unselected ones.
   */
  move(sel: Selector, by: Vec3, opts: { falloff?: number; from?: Selector } = {}): Subd {
    if (by.length !== 3 || !by.every(Number.isFinite)) throw new Error("move: by needs three finite numbers");
    return this.step("move", { sel, by, ...falloffOf("move", opts) });
  }
  /** Scales the selected points about origin, by one factor or one per axis, a zero flattening onto origin's plane. falloff as for move. */
  scale(sel: Selector, factor: number | Vec3, origin: Vec3 = [0, 0, 0], opts: { falloff?: number; from?: Selector } = {}): Subd {
    const f = typeof factor === "number" ? [factor, factor, factor] : factor;
    if (f.length !== 3 || !f.every(Number.isFinite) || !origin.every(Number.isFinite)) throw new Error("scale: factor and origin need finite numbers");
    return this.step("scale", { sel, factor: f, origin, ...falloffOf("scale", opts) });
  }
  /**
   * Extrudes the selected faces along their normal by distance, as one region: they move out as the cap, keeping
   * their groups, and new faces round the region's edge are the group named after this step.
   */
  extrude(sel: Selector, distance: number): Subd {
    if (!Number.isFinite(distance) || distance === 0) throw new Error(`extrude: distance must be a non-zero number, got ${distance}`);
    return this.step("extrude", { sel, distance });
  }
  /** Keeps sharp the edges between the selected faces and the other selection, or else round the selection's edge. */
  crease(sel: Selector, other?: Selector): Subd {
    return this.step("crease", other === undefined ? { sel } : { sel, other });
  }
  /**
   * The subdivided sheet moved distance along its normal at each point, as thicken moves its far side. It applies to
   * the sheet, not the cage, so it is a subd's last step.
   */
  override offset(distance: number): Subd {
    if (!Number.isFinite(distance) || distance === 0) throw new Error(`offset: distance must be a non-zero number, got ${distance}`);
    return this.step("offset", { distance });
  }
  /** The subdivided sheet run on past its open edges by distance, along the surface. Like offset, a step on the sheet. */
  override extend(distance: number): Subd {
    if (!(distance > 0)) throw new Error(`extend: distance must be positive, got ${distance}`);
    return this.step("extend", { distance });
  }
  cut(): never {
    throw new Error("cut: a subd takes thicken and extrude's upTo; cut the solid instead");
  }
  trim(): never {
    throw new Error("trim: a subd takes thicken and extrude's upTo; cut the solid instead");
  }
  fillet(): never {
    throw new Error("fillet: a subd's edges round by subdivision; leave out a crease instead");
  }
  mirror(): never {
    throw new Error("mirror: mirror the solid made from the subd instead");
  }
  union(): never {
    throw new Error("union: build one cage, or union the solids");
  }
  /** Only the geometry, so a feature's key does not change when the call moves. */
  toJSON(): unknown {
    return { op: this.op, args: this.args, levels: this.levels, ...(this.op === "extrude" && { name: this.name }), ...(this.base && { base: this.base.toJSON() }) };
  }
}
function falloffOf(op: string, opts: { falloff?: number; from?: Selector }) {
  if (opts.falloff === undefined) {
    if (opts.from !== undefined) throw new Error(`${op}: from needs a falloff`);
    return {};
  }
  if (!(opts.falloff > 0)) throw new Error(`${op}: falloff must be a positive distance, got ${opts.falloff}`);
  return { falloff: opts.falloff, ...(opts.from !== undefined && { from: opts.from }) };
}
/**
 * A subdivision surface from a control cage: points, and faces of point indices grouped by name, counterclockwise
 * seen from the side the normal faces. levels, default 3, is how many times each face splits in four. creases are
 * point index pairs kept sharp; open edges always are. Its edits, such as move and extrude, chain on it; thicken makes
 * it a mesh body.
 */
export function subd(cage: Cage, opts: { levels?: number } = {}): Subd {
  const levels = opts.levels ?? 3;
  if (!Number.isInteger(levels) || levels < 1 || levels > 5) throw new Error(`subd: levels must be an integer from 1 to 5, got ${levels}`);
  if (!cage.points.length || cage.points.some((q) => q.length !== 3 || !q.every(Number.isFinite))) throw new Error("subd: every point needs three finite numbers");
  if (!Object.keys(cage.faces).length) throw new Error("subd: the cage needs faces");
  for (const [k, v] of Object.entries(cage.sets ?? {})) {
    if (v.some((i) => !Number.isInteger(i) || i < 0 || i >= cage.points.length)) throw new Error(`subd: set "${k}" needs indices of cage points`);
  }
  return new Subd("subd", { cage }, undefined, levels, callerSrc());
}

/** Loads a STEP file, relative to the calling source file. Faces: face[i], in file order. */
export function importStep(file: string): Solid {
  const src = callerSrc();
  return new Solid("importStep", { path: resolve(dirname(src.file), file) }, [], src);
}
export const STEP_FILE = /\.(step|stp)$/i;
/** A STEP file opened directly as an entry: one part named after the file. */
export function stepEntry(file: string): Instance {
  const src: Src = { file, line: 1, col: 1 };
  const name = basename(file).replace(STEP_FILE, "");
  const solid = new Solid("importStep", { path: resolve(file) }, [], src, name);
  return new Instance({ typeName: name, params: {}, src, bodies: { [BODY]: solid } });
}
/** Fuses solids into one. */
export function union(first: Solid, ...rest: Array<Solid | Solid[]>): Solid {
  return first.union(...rest);
}

// --- Parts, assemblies, ports -----------------------------------------------

/** A connection frame in a part's local coordinates. +z points out of the part. */
export interface PortDef {
  at: Vec3;
  z: Vec3;
  x?: Vec3;
}
export function port(at: Vec3, z: Vec3 = [0, 0, 1], x?: Vec3): PortDef {
  return x ? { at, z, x } : { at, z };
}

export interface PortRef {
  owner: Instance;
  name: string;
}

export interface MateDef {
  a: PortRef;
  b: PortRef;
  /** Separation along a's port normal. */
  gap: number;
  /** Rotation of b around the mated axis, in degrees. */
  angle: number;
  src: Src;
}
/** Places b's port against a's port, facing it. */
export function mate(a: PortRef, b: PortRef, opts: { gap?: number; angle?: number } = {}): MateDef {
  return { a, b, gap: opts.gap ?? 0, angle: opts.angle ?? 0, src: callerSrc() };
}

/** A mate that can move. Its value is an angle in degrees, or a travel in model units. */
export interface JointDef extends MateDef {
  kind: "revolute" | "slider";
  min: number;
  max: number;
}
const clamp = (v: number, min: number, max: number) => Math.min(Math.max(v, min), max);
/** Turns the moving part about its own port's +z. The value is `angle`, -180 to 180 by default. */
export function revolute(
  a: PortRef,
  b: PortRef,
  opts: { angle?: number; min?: number; max?: number; gap?: number } = {},
): JointDef {
  const min = opts.min ?? -180, max = opts.max ?? 180;
  return {
    kind: "revolute", a, b, min, max, gap: opts.gap ?? 0,
    angle: opts.angle ?? clamp(0, min, max), src: callerSrc(),
  };
}
/** Slides the ports apart along the fixed port's +z. The value is `travel`. */
export function slider(
  a: PortRef,
  b: PortRef,
  opts: { min: number; max: number; travel?: number; angle?: number },
): JointDef {
  return {
    kind: "slider", a, b, min: opts.min, max: opts.max,
    gap: opts.travel ?? clamp(0, opts.min, opts.max), angle: opts.angle ?? 0, src: callerSrc(),
  };
}

/** How a joint moves into a key from the one before: cubic `in`, `out` and `inOut`; `step` jumps at the key. */
export type Ease = "linear" | "in" | "out" | "inOut" | "step";
export const EASES: readonly Ease[] = ["linear", "in", "out", "inOut", "step"];
/** A keyframe: `t` in seconds, and joint values by path from this assembly, `sub/name` for a sub-assembly's.
 * `ease` shapes the way into this key, else the motion's. */
export interface MotionKey {
  t: number;
  pose: Record<string, number>;
  ease?: Ease;
}
/** A named animation of an assembly's joints. Each joint eases between the keys that set it. */
export interface MotionDef {
  keys: MotionKey[];
  ease: Ease;
  src: Src;
}
/** Animates joints through keyframes, in rising `t`. `ease` is the default for its keys, `linear` by default.
 * The viewer plays it in a loop; it never changes the source pose. */
export function motion(keys: MotionKey[], opts: { ease?: Ease } = {}): MotionDef {
  return { keys, ease: opts.ease ?? "linear", src: callerSrc() };
}

export interface Query {
  /** Minimum distance between two solids, 0 when touching or overlapping. */
  distance(a: Instance, b: Instance): number;
  volume(a: Instance): number;
  /** Volume shared by two solids. */
  overlap(a: Instance, b: Instance): number;
  bbox(a: Instance): { min: Vec3; max: Vec3; size: Vec3 };
  /** The same queries with one joint moved. Other joints keep their values. */
  at(joint: JointDef, value: number): Query;
}
export interface CheckDef {
  name: string;
  fn: (q: Query) => boolean;
  src: Src;
  /** Runs fn across a joint's range, only in `vibecad test`. */
  sweep?: { joint: JointDef; steps: number };
}
/** A design rule, evaluated on every build. */
export function check(name: string, fn: (q: Query) => boolean): CheckDef {
  return { name, fn, src: callerSrc() };
}
export function minClearance(a: Instance, b: Instance, min: number): CheckDef {
  return {
    name: `clearance(${a.typeName}, ${b.typeName}) >= ${min}`,
    fn: (q) => q.distance(a, b) >= min,
    src: callerSrc(),
  };
}
export function noOverlap(a: Instance, b: Instance): CheckDef {
  return {
    name: `no overlap(${a.typeName}, ${b.typeName})`,
    fn: (q) => q.overlap(a, b) < 1e-6,
    src: callerSrc(),
  };
}

/** Fails if the parts overlap at any sampled value of the joint. Collisions between samples can be missed. */
export function noCollision(a: Instance, b: Instance, opts: { joint: JointDef; steps?: number }): CheckDef {
  return {
    name: `no collision(${a.typeName}, ${b.typeName}) across joint range`,
    fn: (q) => q.overlap(a, b) < 1e-6,
    src: callerSrc(),
    sweep: { joint: opts.joint, steps: opts.steps ?? 13 },
  };
}

const INSTANCE = Symbol.for("vibecad.instance");
/** Works across copies of this module, such as a revision checked out by `diff`. */
export function isInstance(v: unknown): v is Instance {
  return typeof v === "object" && v !== null && INSTANCE in v;
}

export class Instance<P extends string = string> {
  readonly [INSTANCE] = true;
  readonly typeName: string;
  readonly params: unknown;
  readonly src: Src;
  /** A part's bodies by name, each one solid with its own feature history; absent on an assembly. */
  readonly bodies?: Record<string, Solid>;
  /** A part's surfaces shown as sheets, by name. */
  readonly surfaces?: Record<string, Surface>;
  readonly ports: Record<string, PortDef | PortRef>;
  readonly children: Record<string, Instance>;
  readonly mates: MateDef[];
  readonly joints: Record<string, JointDef>;
  readonly motions: Record<string, MotionDef>;
  readonly checks: CheckDef[];
  readonly ground?: MateDef;

  constructor(init: {
    typeName: string;
    params: unknown;
    src: Src;
    bodies?: Record<string, Solid>;
    surfaces?: Record<string, Surface>;
    ports?: Record<string, PortDef | PortRef>;
    children?: Record<string, Instance>;
    mates?: MateDef[];
    joints?: Record<string, JointDef>;
    motions?: Record<string, MotionDef>;
    checks?: CheckDef[];
    ground?: MateDef;
  }) {
    this.typeName = init.typeName;
    if (init.ground) this.ground = init.ground;
    this.params = init.params;
    this.src = init.src;
    if (init.bodies) this.bodies = init.bodies;
    if (init.surfaces) this.surfaces = init.surfaces;
    this.ports = init.ports ?? {};
    this.children = init.children ?? {};
    this.mates = init.mates ?? [];
    this.joints = init.joints ?? {};
    this.motions = init.motions ?? {};
    this.checks = init.checks ?? [];
  }

  port(name: P): PortRef {
    if (!(name in this.ports)) {
      throw new Error(
        `${this.typeName} has no port "${name}". Ports: ${Object.keys(this.ports).join(", ") || "none"}`,
      );
    }
    return { owner: this, name };
  }
}

const WORLD = Symbol.for("vibecad.world");
/** True for the world frame's owner, across copies of this module. */
export function isWorld(inst: Instance): boolean {
  return WORLD in inst;
}
/** The world frame as a port: the origin, +z up, x along +X. Use it only in an assembly's `ground`. */
export const world: PortRef = {
  owner: Object.assign(new Instance({ typeName: "world", params: {}, src: { file: "vibecad", line: 0, col: 0 }, ports: { origin: port([0, 0, 0], [0, 0, 1], [1, 0, 0]) } }), { [WORLD]: true }),
  name: "origin",
};

type Args<P> = {} extends P ? [params?: P] : [params: P];

/** The name of a part's only body when it gives one `solid`. */
export const BODY = "body";
function bodiesOf(r: { solid?: Solid; bodies?: Record<string, Solid>; surfaces?: Record<string, Surface> }, typeName: string): Record<string, Solid> {
  if (r.solid && r.bodies) throw new Error(`${typeName} gives both solid and bodies; give one`);
  if (r.solid) return { [BODY]: r.solid };
  const bodies = Object.entries(r.bodies ?? {});
  for (const [name, f] of Object.entries(r.surfaces ?? {})) {
    if (!(f instanceof Surface)) throw new Error(`${typeName}'s surface "${name}" is not a surface`);
  }
  // A part of surfaces alone is a sketch of a shape, with no solid yet.
  if (!bodies.length && Object.keys(r.surfaces ?? {}).length) return {};
  if (!bodies.length) throw new Error(`${typeName} has no bodies; give solid, bodies or surfaces`);
  for (const [name, b] of bodies) {
    if (!(b instanceof Solid)) throw new Error(`${typeName}'s body "${name}" is not a solid`);
  }
  return r.bodies!;
}

/** Defines a part factory. Params are its dimension interface; ports its connections. Each call makes one part. */
export function part<P extends object, K extends string = never>(
  typeName: string,
  build: (params: P) => Solid | ({ ports?: Record<K, PortDef>; checks?: CheckDef[]; surfaces?: Record<string, Surface> } & ({ solid: Solid } | { bodies: Record<string, Solid> } | { surfaces: Record<string, Surface> })),
) {
  return (...args: Args<P>): Instance<K> => {
    const params = (args[0] ?? {}) as P;
    const src = callerSrc();
    const saved = opCounts;
    opCounts = new Map();
    try {
      const r = build(params);
      return r instanceof Solid
        ? new Instance<K>({ typeName, params, src, bodies: { [BODY]: r } })
        : new Instance<K>({
            typeName, params, src, bodies: bodiesOf(r, typeName),
            ...(r.surfaces && { surfaces: r.surfaces }),
            ...(r.ports && { ports: r.ports }),
            ...(r.checks && { checks: r.checks }),
          });
    } finally {
      opCounts = saved;
    }
  };
}

const ORIGIN = Symbol.for("vibecad.origin");
/** The instance a placement was made from. An instance is its own origin. */
export function originOf<P extends string>(inst: Instance<P>): Instance<P> {
  return (inst as any)[ORIGIN] ?? inst;
}
/** Places an instance once more: the same part or assembly, in a place of its own. */
export function place<P extends string>(inst: Instance<P>): Instance<P> {
  const copy = new Instance<P>({
    typeName: inst.typeName, params: inst.params, src: callerSrc(),
    ...(inst.bodies && { bodies: inst.bodies }),
    ...(inst.surfaces && { surfaces: inst.surfaces }),
    ports: inst.ports, children: inst.children, mates: inst.mates, joints: inst.joints, motions: inst.motions, checks: inst.checks,
    ...(inst.ground && { ground: inst.ground }),
  });
  return Object.assign(copy, { [ORIGIN]: originOf(inst) });
}

/** Defines an assembly factory: named instances joined by mates and joints. Each call makes one assembly. */
export function assembly<P extends object, K extends string = never>(
  typeName: string,
  build: (params: P) => {
    parts: Record<string, Instance<any>>;
    mates?: MateDef[];
    joints?: Record<string, JointDef>;
    /** Named animations of the joints, played from the viewer. */
    motions?: Record<string, MotionDef>;
    ports?: Record<K, PortRef>;
    checks?: CheckDef[];
    /** `mate(world, port)`: fixes that part to the world frame, used only when this assembly is the entry. */
    ground?: MateDef;
  },
) {
  return (...args: Args<P>): Instance<K> => {
    const params = (args[0] ?? {}) as P;
    const src = callerSrc();
    const r = build(params);
    return new Instance<K>({
      typeName, params, src,
      children: r.parts,
      ...(r.ground && { ground: r.ground }),
      ...(r.mates && { mates: r.mates }),
      ...(r.joints && { joints: r.joints }),
      ...(r.motions && { motions: r.motions }),
      ...(r.ports && { ports: r.ports }),
      ...(r.checks && { checks: r.checks }),
    });
  };
}
