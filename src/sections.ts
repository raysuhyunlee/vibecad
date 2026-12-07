// Multi-section surfaces: the math that turns section and guide curves into one NURBS surface, with no kernel.
import { solve } from "./spline.ts";
import type { Vec3 } from "./lang.ts";
import { basis } from "../viewer/nurbs.js";

/** A guide this close to a section meets it, in mm, and is bent to meet it exactly. */
export const MEET = 0.05;
/** A guide within this angle of the tangent plane leaves along it, and so does a joint of a smooth curve, in degrees. */
export const SMOOTH = 1;
/** How far the surface may be from the exact blend of its curves, in mm. */
export const FIT = 1e-3;
/** How far it may be from tangent, in degrees. */
const FIT_ANGLE = 0.02;
const MAX_SPANS = 128;

const add = (a: Vec3, b: Vec3, s = 1): Vec3 => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
const sub = (a: Vec3, b: Vec3) => add(a, b, -1);
const times = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: Vec3) => Math.hypot(...a);
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const angle = (a: Vec3, b: Vec3) => (Math.atan2(len(cross(a, b)), dot(a, b)) * 180) / Math.PI;

/**
 * One edge of a track: its points and unit tangents by its own parameter, run from `from` to `to`, either way, and the
 * parameters of its knots, where it can be less smooth.
 */
export interface TrackEdge {
  from: number;
  to: number;
  knots?: number[];
  at(t: number): Vec3;
  tangent(t: number): Vec3;
}

type Piece = { s: number; h: number; t0: number; t1: number; edge: number };
const PIECES = 64;
// Gauss-Legendre nodes and weights on [0, 1].
const GAUSS = [[0.5, 0.2844444444444444], [0.2307653449471585, 0.2393143352496832], [0.7692346550528415, 0.2393143352496832],
  [0.0469100770306680, 0.1184634425280945], [0.9530899229693320, 0.1184634425280945]] as const;

/**
 * A chain of edges as one curve by distance along it. It reads each edge's own curve wherever it is asked, so it is as
 * smooth as the edges; only the distance is worked out, by quadrature, to well under a nanometre. A closed one wraps around.
 */
export class Track {
  readonly length: number;
  readonly closed: boolean;
  /** Where two edges meet, and the angle between them there. */
  readonly joints: Array<{ s: number; angle: number }> = [];
  private readonly pieces: Piece[] = [];
  private readonly found = new Map<number, number>();
  private readonly edges: TrackEdge[];
  constructor(edges: TrackEdge[], closed: boolean) {
    this.edges = edges;
    let s = 0;
    edges.forEach((e, edge) => {
      // Pieces end at the knots, so quadrature never runs across one, and are no longer than a 64th of the edge.
      const x = (t: number) => (t - e.from) / (e.to - e.from);
      const stops = [0, ...(e.knots ?? []).map(x).filter((v) => v > 1e-9 && v < 1 - 1e-9).sort((a, b) => a - b), 1];
      stops.slice(1).forEach((b, i) => {
        const a = stops[i]!, count = Math.ceil((b - a) * PIECES - 1e-9);
        for (let q = 0; q < count; q++) {
          const t0 = e.from + (e.to - e.from) * (a + ((b - a) * q) / count), t1 = e.from + (e.to - e.from) * (a + ((b - a) * (q + 1)) / count);
          const h = this.reach(edge, t0, t1);
          if (h < 1e-12) continue;
          this.pieces.push({ s, h, t0, t1, edge });
          s += h;
        }
      });
    });
    this.length = s;
    this.closed = closed;
    edges.forEach((e, i) => {
      const next = i + 1 < edges.length ? i + 1 : closed ? 0 : -1;
      if (next < 0) return;
      const start = this.pieces.find((p) => p.edge === next);
      if (start) this.joints.push({ s: next ? start.s : 0, angle: angle(this.dir(i, e.to), this.dir(next, edges[next]!.from)) });
    });
  }
  /** The unit tangent along the run. */
  private dir(edge: number, t: number): Vec3 {
    const e = this.edges[edge]!;
    return times(e.tangent(t), Math.sign(e.to - e.from));
  }
  /** How fast the point moves with the parameter, from its points either side, within the edge. */
  private speed(edge: number, t: number) {
    const e = this.edges[edge]!, lo = Math.min(e.from, e.to), hi = Math.max(e.from, e.to), d = (hi - lo) * 1e-5;
    const a = Math.max(lo, t - d), b = Math.min(hi, t + d);
    return len(sub(e.at(b), e.at(a))) / (b - a);
  }
  /** The length between two parameters of an edge. */
  private reach(edge: number, t0: number, t1: number) {
    return GAUSS.reduce((sum, [x, w]) => sum + w * this.speed(edge, t0 + (t1 - t0) * x), 0) * Math.abs(t1 - t0);
  }
  private piece(s: number): [Piece, number] {
    if (this.closed) s = ((s % this.length) + this.length) % this.length;
    let lo = 0, hi = this.pieces.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.pieces[mid]!.s <= s) lo = mid;
      else hi = mid - 1;
    }
    return [this.pieces[lo]!, s - this.pieces[lo]!.s];
  }
  /** The edge and its parameter at a distance, by Newton on the length. */
  private param(s: number): [number, number] {
    const [p, into] = this.piece(s);
    let t = this.found.get(s);
    if (t === undefined) {
      const run = p.t1 - p.t0;
      let x = Math.min(1, Math.max(0, into / p.h));
      for (let i = 0; i < 12; i++) {
        const at = p.t0 + run * x, step = (this.reach(p.edge, p.t0, at) - into) / (this.speed(p.edge, at) * Math.abs(run));
        x = Math.min(1, Math.max(0, x - step));
        if (Math.abs(step) * p.h < 1e-12) break;
      }
      t = p.t0 + run * x;
      if (this.found.size > 50000) this.found.clear();
      this.found.set(s, t);
    }
    return [p.edge, t];
  }
  at(s: number): Vec3 {
    const [edge, t] = this.param(s);
    return this.edges[edge]!.at(t);
  }
  /** Unit. */
  tangent(s: number): Vec3 {
    const [edge, t] = this.param(s);
    return this.dir(edge, t);
  }
  edgeAt(s: number) {
    return this.piece(s)[0].edge;
  }
  /** The middle of one edge. */
  middleOf(edge: number) {
    const own = this.pieces.filter((p) => p.edge === edge);
    return (own[0]!.s + own.at(-1)!.s + own.at(-1)!.h) / 2;
  }
  /** The given distances strictly between two others, going around a closed track as they do. */
  within(from: number, to: number, list: number[]) {
    const [a, b] = from < to ? [from, to] : [to, from], out: number[] = [];
    const turns = this.closed ? [-2, -1, 0, 1, 2] : [0];
    for (const t of turns) for (const v of list) {
      const s = v + t * this.length;
      if (s > a + 1e-6 && s < b - 1e-6) out.push(s);
    }
    return out;
  }
  /** The joints strictly between two distances. */
  jointsIn(from: number, to: number) {
    return this.joints.flatMap((j) => this.within(from, to, [j.s]).map((s) => ({ s, angle: j.angle })));
  }
}

/** Where two tracks come closest: the distance along each, and the gap left. */
export function meet(a: Track, b: Track): { a: number; b: number; gap: number } {
  const COUNT = 256;
  const points = (t: Track) => Array.from({ length: COUNT + 1 }, (_, i) => t.at((t.length * i) / COUNT));
  const pa = points(a), pb = points(b);
  let x = 0, y = 0, best = Infinity;
  pa.forEach((p, i) => pb.forEach((q, j) => {
    const d = len(sub(p, q));
    if (d < best) [x, y, best] = [(a.length * i) / COUNT, (b.length * j) / COUNT, d];
  }));
  const keep = (t: Track, s: number) => (t.closed ? s : Math.min(t.length, Math.max(0, s)));
  // Newton on the two closest points, each kept on its track.
  for (let i = 0; i < 40; i++) {
    const r = sub(a.at(x), b.at(y)), ta = a.tangent(x), tb = b.tangent(y);
    const c = dot(ta, tb), f = dot(r, ta), g = -dot(r, tb), det = 1 - c * c + 1e-9;
    let nx = keep(a, x - (f + c * g) / det), ny = keep(b, y - (g + c * f) / det);
    // Where one is held at its end, the other goes to the point nearest that end.
    if (nx === 0 || nx === a.length) ny = keep(b, y + dot(sub(a.at(nx), b.at(y)), tb));
    else if (ny === 0 || ny === b.length) nx = keep(a, x + dot(sub(b.at(ny), a.at(x)), ta));
    const d = len(sub(a.at(nx), b.at(ny)));
    if (d > best + 1e-12) break;
    const moved = Math.abs(nx - x) + Math.abs(ny - y);
    [x, y, best] = [nx, ny, d];
    if (moved < 1e-11) break;
  }
  // An end that close is the end.
  const snap = (t: Track, s: number) => (t.closed ? s : s < MEET ? 0 : s > t.length - MEET ? t.length : s);
  return { a: snap(a, x), b: snap(b, y), gap: best };
}

/**
 * The cubic spline through values at x, as weights on those values, so one set serves any data. A clamped end takes its
 * slope as one more value, start then end; a free end is natural. One x is a constant. Returns weights and their slopes.
 */
function cardinal(x: number[], start = false, end = false) {
  const n = x.length, cols = n + (start ? 1 : 0) + (end ? 1 : 0);
  if (n === 1) return (_: number) => ({ w: [1], d: [0] });
  const h = x.slice(1).map((v, i) => v - x[i]!);
  const A = x.map(() => new Array<number>(n).fill(0)), R = x.map(() => new Array<number>(cols).fill(0));
  const slope = (row: number, i: number, f: number) => {
    R[row]![i + 1]! += f / h[i]!;
    R[row]![i]! -= f / h[i]!;
  };
  for (let i = 1; i < n - 1; i++) {
    A[i]![i - 1] = h[i - 1]!;
    A[i]![i] = 2 * (h[i - 1]! + h[i]!);
    A[i]![i + 1] = h[i]!;
    slope(i, i, 6);
    slope(i, i - 1, -6);
  }
  A[0]![0] = A[n - 1]![n - 1] = 1;
  if (start) {
    A[0]![0] = 2 * h[0]!;
    A[0]![1] = h[0]!;
    slope(0, 0, 6);
    R[0]![n]! -= 6;
  }
  if (end) {
    A[n - 1]![n - 1] = 2 * h[n - 2]!;
    A[n - 1]![n - 2] = h[n - 2]!;
    slope(n - 1, n - 2, -6);
    R[n - 1]![cols - 1]! += 6;
  }
  const M = solve(A, R);
  return (t: number) => {
    let i = 0;
    while (i < n - 2 && t > x[i + 1]!) i++;
    const s = h[i]!, b = (t - x[i]!) / s, a = 1 - b;
    const w = M[i]!.map((m, c) => (((a ** 3 - a) * m + (b ** 3 - b) * M[i + 1]![c]!) * s * s) / 6);
    const d = M[i]!.map((m, c) => (((1 - 3 * a * a) * m + (3 * b * b - 1) * M[i + 1]![c]!) * s) / 6);
    w[i]! += a;
    w[i + 1]! += b;
    d[i]! -= 1 / s;
    d[i + 1]! += 1 / s;
    return { w, d };
  };
}

/** A track by the surface's own parameter, through given distances at given parameters. */
function along(track: Track, x: number[], s: number[]) {
  const map = cardinal(x);
  const dist = (t: number) => {
    const { w, d } = map(t);
    return { s: w.reduce((q, v, i) => q + v * s[i]!, 0), d: d.reduce((q, v, i) => q + v * s[i]!, 0) };
  };
  /** The parameters where it reaches the given distances, strictly between its ends. */
  const paramsAt = (list: number[]) => track.within(s[0]!, s.at(-1)!, list).map((target) => {
    let lo = 0, hi = 1;
    const up = s.at(-1)! > s[0]!;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      if (dist(mid).s < target === up) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  });
  return {
    dist: (t: number) => dist(t).s,
    at: (t: number) => track.at(dist(t).s),
    slope: (t: number) => {
      const m = dist(t);
      return times(track.tangent(m.s), m.d);
    },
    /** Whether the distance only ever rises or only falls. */
    steady: () => Array.from({ length: 201 }, (_, i) => dist(i / 200).d).every((d, _, all) => d * all[0]! > 0),
    /** The parameters where its edges join. */
    joints: () => paramsAt(track.joints.map((j) => j.s)),
    paramsAt,
  };
}

/** The face a surface leaves at an end section, by distance along that section. */
export interface Support {
  normal(s: number): Vec3;
  /** Along the face, square to the section, and off the face. */
  out(s: number): Vec3;
  /** Distances along the section where the face's normal may change its curvature at once, such as across its knots. */
  breaks: number[];
}
export interface SectionSurface {
  net: Vec3[][];
  degree: [number, number];
  knots: [number[], number[]];
}

/**
 * Blends sections, with u along them, into a surface that follows the guides, with v along them. A cubic spline in v
 * runs through the sections at each u, with its slope in the tangent plane at a supported end. Each guide then adds how
 * far it is from the same spline through its own points at the sections. That is zero, with no slope, at the sections, so
 * the surface holds every section and stays tangent. Between guides it is spread by a cubic spline in u.
 */
export function blendSections(
  sections: Track[], guides: Track[], support: { start?: Support | undefined; end?: Support | undefined },
  fail: (message: string, hint: string) => never,
): SectionSurface {
  const last = sections.length - 1;
  // Where each guide meets each section, as distances along both.
  const met = sections.map((s, i) => guides.map((g, j) => {
    const m = meet(s, g);
    if (m.gap > MEET) fail(`guide ${j + 1} misses section ${i + 1} by ${m.gap.toFixed(3)} mm`, `Every guide must cross every section; within ${MEET} mm counts.`);
    return m;
  }));
  // On a closed section, the part used leaves out the widest gap between guides.
  const onSection = sections.map((t, i) => {
    const s = met[i]!.map((m) => m.a);
    if (!t.closed) return s;
    if (guides.length < 2) fail(`section ${i + 1} is closed`, "Sections are open curves. On a closed edge, give two or more guides: they mark the part to use.");
    const wrap = s.map((v) => ((v % t.length) + t.length) % t.length), sorted = [...wrap].sort((a, b) => a - b);
    let from = sorted[0]!, widest = sorted[0]! + t.length - sorted.at(-1)!;
    sorted.forEach((v, q) => {
      if (q && v - sorted[q - 1]! > widest) [from, widest] = [v, v - sorted[q - 1]!];
    });
    return wrap.map((v) => (v < from ? v + t.length : v));
  });
  let order = guides.map((_, j) => j).sort((a, b) => onSection[0]![a]! - onSection[0]![b]!);
  // Each section's distances at the surface's u parameters: its guides, and with fewer than two, its own ends.
  let spots = sections.map((t, i) => {
    const s = order.map((j) => onSection[i]![j]!);
    if (guides.length >= 2) return s;
    const ends = [t.at(0), t.at(t.length)] as const, first = sections[0]!;
    const same = len(sub(ends[0], first.at(0))) + len(sub(ends[1], first.at(first.length)));
    const flipped = len(sub(ends[1], first.at(0))) + len(sub(ends[0], first.at(first.length)));
    const inner = s.filter((v) => v > 0 && v < t.length);
    return flipped < same ? [t.length, ...inner, 0] : [0, ...inner, t.length];
  });
  const rising = (a: number[]) => a.every((v, i) => !i || v > a[i - 1]! + 1e-6);
  const crossed = () => fail("the guides and sections do not make a grid", "Each guide must cross the sections in the order given, without crossing another guide, and one at a section's end must be at that end of every section.");
  if (spots.some((s) => s.length !== spots[0]!.length || !(rising(s) || rising([...s].reverse())))) crossed();

  // A supported surface's normal agrees with its face's, so thickening goes the same way on both.
  const end = support.start ? 0 : last, held = support.start ?? support.end;
  if (held) {
    const s = spots[end]!, mid = (s[0]! + s.at(-1)!) / 2;
    const du = times(sections[end]!.tangent(mid), Math.sign(s.at(-1)! - s[0]!));
    const dv = times(held.out(mid), support.start ? 1 : -1);
    if (dot(cross(du, dv), held.normal(mid)) < 0) {
      spots = spots.map((x) => [...x].reverse());
      order = [...order].reverse();
    }
  }

  /** Parameters from 0 to 1 at the spots, averaged over the curves so each strays least from its own length. */
  const shared = (all: number[][]) => all[0]!.map((_, q) => all.reduce((sum, s) => sum + (s[q]! - s[0]!) / (s.at(-1)! - s[0]!), 0) / all.length);
  const us = shared(spots);
  const S = sections.map((t, i) => along(t, us, spots[i]!));
  const guideSpots = order.map((j) => sections.map((_, i) => met[i]![j]!.b));
  if (guideSpots.some((s) => !(rising(s) || rising([...s].reverse())))) crossed();
  const samples = Array.from({ length: 33 }, (_, i) => i / 32);
  let vs: number[];
  if (guides.length) vs = shared(guideSpots);
  else {
    const steps = S.slice(1).map((c, i) => samples.reduce((sum, u) => sum + len(sub(c.at(u), S[i]!.at(u))), 0));
    vs = shared([steps.reduce((at, d) => [...at, at.at(-1)! + d], [0])]);
  }
  const G = order.map((j, q) => along(guides[j]!, vs, guideSpots[q]!));
  S.slice(1).forEach((c, i) => {
    if (samples.some((u) => len(sub(c.at(u), S[i]!.at(u))) < 1e-3)) fail(`sections ${i + 1} and ${i + 2} touch`, "Keep the sections apart all along.");
  });
  if ([...S, ...G].some((c) => !c.steady())) fail("the guides cross the sections too unevenly", "Space the crossings more alike on each section and guide, or use fewer guides.");
  const smooth = (what: string, t: Track, s: number[]) => {
    const corner = t.jointsIn(s[0]!, s.at(-1)!).find((j) => j.angle > SMOOTH);
    if (corner) fail(`${what} has a ${corner.angle.toFixed(1)} degree corner at [${t.at(corner.s).map((v) => +v.toFixed(3))}]`, "Sections and guides must be smooth. Use an arc or a spline at the corner, or a surface on each side of it.");
  };
  sections.forEach((t, i) => smooth(`section ${i + 1}`, t, spots[i]!));
  order.forEach((j, q) => smooth(`guide ${j + 1}`, guides[j]!, guideSpots[q]!));

  const inU = cardinal(guides.length >= 2 ? us : [0]);
  const inV = cardinal(vs, !!support.start, !!support.end);
  // With one guide, its u is where it meets the sections, which may be an end.
  const hits = spots.map((s, i) => s.findIndex((v) => Math.abs(v - onSection[i]![0]!) < 1e-9));
  if (guides.length === 1 && hits.some((q) => q !== hits[0])) crossed();
  const guideU = guides.length === 1 ? [us[hits[0]!]!] : us;

  /** The slope across a supported end, in the face's tangent plane and through each guide's own slope. */
  const slopeAt = (side: "start" | "end") => {
    const face = support[side]!, i = side === "start" ? 0 : last, next = side === "start" ? 1 : last - 1, sign = side === "start" ? 1 : -1;
    const plain = (u: number) => times(face.out(S[i]!.dist(u)), (sign * len(sub(S[next]!.at(u), S[i]!.at(u)))) / Math.abs(vs[next]! - vs[i]!));
    const off = G.map((g, q) => {
      const s = S[i]!.dist(guideU[q]!), d = g.slope(vs[i]!), n = face.normal(s);
      const tilt = (Math.asin(Math.min(1, Math.abs(dot(d, n)) / len(d))) * 180) / Math.PI;
      if (tilt > SMOOTH) {
        fail(`guide ${order[q]! + 1} leaves section ${i + 1} ${tilt.toFixed(1)} degrees off its tangent face`,
          "End the guide there with a spline, which takes the face's direction by itself, or draw it tangent to the face.");
      }
      if (sign * dot(d, face.out(s)) <= 0) fail(`guide ${order[q]! + 1} runs back over the face at section ${i + 1}`, "The guide must leave the section away from its tangent face.");
      return sub(d, plain(guideU[q]!));
    });
    return (u: number): Vec3 => {
      const s = S[i]!.dist(u), n = face.normal(s), { w } = inU(u);
      const d = off.reduce((sum, o, q) => add(sum, o, w[q]), plain(u));
      const t = sub(d, times(n, dot(d, n)));
      if (sign * dot(t, face.out(s)) <= 0) fail(`the surface would fold back over the face at section ${i + 1}`, "Point the guides more squarely away from the section.");
      return t;
    };
  };
  const slopes = (["start", "end"] as const).filter((side) => support[side]).map(slopeAt);

  // Everything at one u, and everything at one v, is worked out once, so a grid of points costs little.
  const mix = (w: number[], data: Vec3[]) => data.reduce((sum, p, i) => add(sum, p, w[i]), [0, 0, 0] as Vec3);
  const columns = new Map<number, { data: Vec3[]; w: number[] }>(), rows = new Map<number, { w: number[]; off: Vec3[] }>();
  const guideData = G.map((g) => [...vs.map((v) => g.at(v)), ...(support.start ? [g.slope(0)] : []), ...(support.end ? [g.slope(1)] : [])]);
  const point = (u: number, v: number): Vec3 => {
    let c = columns.get(u), r = rows.get(v);
    if (!c) columns.set(u, (c = { data: [...S.map((s) => s.at(u)), ...slopes.map((f) => f(u))], w: inU(u).w }));
    if (!r) {
      const { w } = inV(v);
      rows.set(v, (r = { w, off: G.map((g, q) => sub(g.at(v), mix(w, guideData[q]!))) }));
    }
    return add(mix(r.w, c.data), mix(c.w, r.off));
  };

  // A cubic with a double knot where curves join, since only their direction is continuous there, and where a face's
  // normal breaks, and four spans a unit to start. Only spans that miss are halved, so a bend adds knots near it alone.
  // Sites are the Greville points, where interpolation always has one answer.
  const tidy = (a: number[]) => [...a].sort((x, y) => x - y).filter((v, i, all) => v > 1e-6 && v < 1 - 1e-6 && (!i || v - all[i - 1]! > 1e-6));
  const start = (simple: number[], double: number[]) => {
    const twice = tidy(double), once = tidy(simple).filter((v) => twice.every((d) => Math.abs(v - d) > 1e-6));
    const ends = [0, ...[...twice, ...once].sort((a, b) => a - b), 1];
    const stops = ends.slice(1).flatMap((b, i) => {
      const a = ends[i]!, count = Math.max(1, Math.ceil((b - a) * 4 - 1e-9));
      return Array.from({ length: count }, (_, q) => a + ((b - a) * q) / count);
    });
    return { stops: [...stops, 1], twice: new Set(twice) };
  };
  // Where a tangent face's normal changes its curvature at once, so does the slope it sets, so the net may too.
  const breaks = (["start", "end"] as const).flatMap((side) => support[side] ? S[side === "start" ? 0 : last]!.paramsAt(support[side]!.breaks) : []);
  const u0 = start(us, [...S.flatMap((c) => c.joints()), ...breaks]), v0 = start(vs, G.flatMap((c) => c.joints()));
  let stopsU = u0.stops, stopsV = v0.stops;
  for (;;) {
    const U = cubicAxis(stopsU, u0.twice), V = cubicAxis(stopsV, v0.twice);
    const half = solve(U.sites.map(U.row), U.sites.map((u) => V.sites.flatMap((v) => point(u, v))));
    const byV = V.sites.map((_, j) => half.flatMap((r) => r.slice(3 * j, 3 * j + 3)));
    const full = solve(V.sites.map(V.row), byV);
    const net = U.sites.map((_, i) => full.map((r) => r.slice(3 * i, 3 * i + 3) as Vec3));
    const at = (bu: number[], bv: number[]) => bu.reduce((sum, w, i) => (w ? add(sum, mix(bv, net[i]!), w) : sum), [0, 0, 0] as Vec3);
    const miss = (a: number[], b: number[]) => {
      const rowsV = b.map(V.row);
      return a.map((u) => {
        const bu = U.row(u);
        return b.map((v, j) => len(sub(at(bu, rowsV[j]!), point(u, v))));
      });
    };
    const eu = miss(U.middles, V.sites).map((r) => Math.max(...r));
    const byMiddleV = miss(U.sites, V.middles);
    const ev = V.middles.map((_, j) => Math.max(...byMiddleV.map((r) => r[j]!)));
    // Tangency: on the sites only more spans along v help, beside the supported edge, and between them, along u.
    for (const side of ["start", "end"] as const) {
      if (!support[side]) continue;
      const [edge, inner, i] = side === "start" ? [0, 1, 0] : [V.count - 1, V.count - 2, last];
      const tilted = (u: number) => {
        const bu = U.row(u), n = support[side]!.normal(S[i]!.dist(u));
        const d = bu.reduce((sum, w, q) => add(sum, sub(net[q]![inner!]!, net[q]![edge!]!), w), [0, 0, 0] as Vec3);
        return (Math.asin(Math.min(1, Math.abs(dot(d, n)) / len(d))) * 180) / Math.PI > FIT_ANGLE;
      };
      if (U.sites.some(tilted)) ev[side === "start" ? 0 : ev.length - 1] = Infinity;
      else U.middles.forEach((u, q) => { if (tilted(u)) eu[q] = Infinity; });
    }
    if (Math.max(...eu, ...ev) <= FIT / 2) return { net, degree: [3, 3], knots: [U.knots, V.knots] };
    stopsU = halve(stopsU, eu, FIT / 2);
    stopsV = halve(stopsV, ev, FIT / 2);
    if (stopsU.length > MAX_SPANS * 4 || stopsV.length > MAX_SPANS * 4) {
      fail(`the surface cannot follow its curves within ${FIT} mm`, "A curve or the tangent face bends too sharply. Use smoother curves, or split the surface there.");
    }
  }
}

/** A knot the fit must have, where the surface may bend less smoothly; twice where only its slope is continuous. */
export type Break = { t: number; twice: boolean };

/** Cubic knots over [0, 1] on the stops, a stop in twice doubled, with Greville sites and each span's middle. */
function cubicAxis(stops: number[], twice: Set<number>) {
  const knots = [0, 0, 0, 0];
  for (const b of stops.slice(1, -1)) knots.push(...(twice.has(b) ? [b, b] : [b]));
  knots.push(1, 1, 1, 1);
  const count = knots.length - 4;
  const sites = Array.from({ length: count }, (_, i) => (knots[i + 1]! + knots[i + 2]! + knots[i + 3]!) / 3);
  const middles = stops.slice(1).map((b, i) => (stops[i]! + b) / 2);
  return { knots, count, sites, middles, row: (t: number) => [...basis(knots, count, 3, t)], at: (t: number) => cubicAt(knots, count, t) };
}
/** A cubic B-spline's basis at t, as its four values that can be nonzero and the index of the first. */
type Row = { first: number; w: [number, number, number, number] };
function cubicAt(U: number[], count: number, t: number): Row {
  // The span holding t, found by halving; t = 1 falls in the last one.
  let lo = 3, hi = count - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (t >= U[mid]!) lo = mid;
    else hi = mid - 1;
  }
  const span = lo, N = [1, 0, 0, 0], left = [0, 0, 0, 0], right = [0, 0, 0, 0];
  for (let j = 1; j <= 3; j++) {
    left[j] = t - U[span + 1 - j]!;
    right[j] = U[span + j]! - t;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const tmp = N[r]! / (right[r + 1]! + left[j - r]!);
      N[r] = saved + right[r + 1]! * tmp;
      saved = left[j - r]! * tmp;
    }
    N[j] = saved;
  }
  return { first: span - 3, w: N as Row["w"] };
}
/** The points of poles mixed by a row. */
const mixRow = (row: Row, poles: Vec3[]): Vec3 => {
  let x = 0, y = 0, z = 0;
  for (let q = 0; q < 4; q++) {
    const w = row.w[q]!, p = poles[row.first + q];
    if (w && p) {
      x += w * p[0];
      y += w * p[1];
      z += w * p[2];
    }
  }
  return [x, y, z];
};
/** The stops on [0, 1]: its ends and the breaks between, and the breaks to double. */
function stopsOf(breaks: Break[]) {
  const inner = [...breaks].sort((a, b) => a.t - b.t).filter((b, i, all) => b.t > 1e-9 && b.t < 1 - 1e-9 && (!i || b.t - all[i - 1]!.t > 1e-9));
  return { stops: [0, ...inner.map((b) => b.t), 1], twice: new Set(inner.filter((b) => b.twice).map((b) => b.t)) };
}
/** The stops with each span whose miss is over tol halved. */
const halve = (stops: number[], miss: number[], tol: number) =>
  stops.flatMap((a, i) => (i < stops.length - 1 && miss[i]! > tol ? [a, (a + stops[i + 1]!) / 2] : [a]));
/** The most spans an axis takes before a fit gives up. */
const MOST = 1000;

/**
 * A bicubic net through a surface given by its points over [0, 1] in u and v, within tol. Its knots start at the breaks
 * on each axis, where the surface may bend less smoothly, and only the spans that miss between their sites are halved,
 * so a bend in one place adds knots there alone. Undefined past MOST spans.
 */
export function fitGrid(point: (u: number, v: number) => Vec3, breaksU: Break[], breaksV: Break[], tol: number): SectionSurface | undefined {
  const u0 = stopsOf(breaksU), v0 = stopsOf(breaksV);
  let stopsU = u0.stops, stopsV = v0.stops;
  for (;;) {
    const U = cubicAxis(stopsU, u0.twice), V = cubicAxis(stopsV, v0.twice);
    const half = banded(U.sites.map(U.at), U.sites.map((u) => V.sites.flatMap((v) => point(u, v))));
    const full = banded(V.sites.map(V.at), V.sites.map((_, j) => half.flatMap((r) => r.slice(3 * j, 3 * j + 3))));
    const net = U.sites.map((_, i) => full.map((r) => r.slice(3 * i, 3 * i + 3) as Vec3));
    /** The farthest the net is from the surface at each u, over each v. */
    const miss = (us: number[], vs: number[]) => {
      const rowsV = vs.map(V.at);
      return us.map((u) => {
        const bu = U.at(u), along = [0, 1, 2, 3].map((q) => net[bu.first + q]);
        return vs.map((v, j) => {
          const at = along.map((col) => (col ? mixRow(rowsV[j]!, col) : ([0, 0, 0] as Vec3)));
          return len(sub(mixRow({ first: 0, w: bu.w }, at), point(u, v)));
        });
      });
    };
    const eu = miss(U.middles, V.sites).map((r) => Math.max(...r));
    const byV = miss(U.sites, V.middles);
    const ev = V.middles.map((_, j) => Math.max(...byV.map((r) => r[j]!)));
    if (Math.max(...eu, ...ev) <= tol / 2) return { net, degree: [3, 3], knots: [U.knots, V.knots] };
    stopsU = halve(stopsU, eu, tol / 2);
    stopsV = halve(stopsV, ev, tol / 2);
    if (stopsU.length > MOST || stopsV.length > MOST) return undefined;
  }
}

/**
 * A cubic through a curve given by its points over [0, 1], within tol, with ends exactly on its own. Like fitGrid, only
 * the spans that miss are halved, so a kink costs a few knots near it. Undefined past MOST spans.
 */
export function fitCurve(point: (t: number) => Vec3, tol: number): { poles: Vec3[]; knots: number[] } | undefined {
  let stops = [0, 1];
  for (;;) {
    const A = cubicAxis(stops, new Set());
    const poles = banded(A.sites.map(A.at), A.sites.map((t) => point(t))) as Vec3[];
    const miss = A.middles.map((t) => len(sub(mixRow(A.at(t), poles), point(t))));
    if (Math.max(...miss) <= tol / 2) return { poles, knots: A.knots };
    stops = halve(stops, miss, tol / 2);
    if (stops.length > MOST) return undefined;
  }
}

/**
 * Solves a cubic B-spline's collocation at its Greville sites: each row has its few nonzero entries together, and the
 * matrix is totally positive, so elimination needs no pivoting and stays within the band. Rows keep only their band.
 */
function banded(A: Row[], B: number[][]): number[][] {
  const n = A.length, sides = B[0]!.length, R = B.map((r) => [...r]);
  const lo = A.map((r) => r.first), vals = A.map((r) => [...r.w]);
  const at = (r: number, j: number) => (j >= lo[r]! && j < lo[r]! + vals[r]!.length ? vals[r]![j - lo[r]!]! : 0);
  const hi = (r: number) => lo[r]! + vals[r]!.length - 1;
  for (let c = 0; c < n; c++) {
    const pivot = at(c, c);
    for (let r = c + 1; r < n && at(r, c) !== 0 && r <= c + 4; r++) {
      const f = at(r, c) / pivot, end = hi(c);
      while (hi(r) < end) vals[r]!.push(0);
      for (let j = c; j <= end; j++) vals[r]![j - lo[r]!]! -= f * at(c, j);
      for (let d = 0; d < sides; d++) R[r]![d]! -= f * R[c]![d]!;
    }
  }
  for (let c = n - 1; c >= 0; c--) {
    for (let j = c + 1; j <= hi(c); j++) for (let d = 0; d < sides; d++) R[c]![d]! -= at(c, j) * R[j]![d]!;
    for (let d = 0; d < sides; d++) R[c]![d]! /= at(c, c);
  }
  return R;
}
