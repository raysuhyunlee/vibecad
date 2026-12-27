// Measures the least distance between two parts, bodies or faces of a build, and where it is.
import type { OcctKernel, ShapeHandle } from "occt-wasm";
import { CadError, type BuildOutput } from "./eval.ts";
import type { Vec3 } from "./lang.ts";

/** The two faces found closest are meshed this fine for the points; the distance is the kernel's. */
const FINE = { linearDeflection: 0.01, angularDeflection: 0.1 };

interface Face { part: string; body?: string; face: string; shape: ShapeHandle }
interface Target { shape: ShapeHandle; faces: Face[]; mesh: boolean }
export interface Spot { part: string; body?: string; face: string; point: Vec3 }
export interface Measured { distance: number; at?: [Spot, Spot]; also?: Array<[string, string]>; inside?: true }

/** A target: `part`, `part/body`, either followed by `:face`, a face's id or name, or a feature's name for all its faces. */
export function target(k: OcctKernel, out: BuildOutput, spec: string): Target {
  const colon = spec.indexOf(":");
  const where = colon < 0 ? spec : spec.slice(0, colon), face = colon < 0 ? undefined : spec.slice(colon + 1);
  let path = where, body: string | undefined;
  if (!out.shapes.has(where) && where.includes("/")) [path, body] = [where.slice(0, where.lastIndexOf("/")), where.slice(where.lastIndexOf("/") + 1)];
  const placed = out.shapes.get(path), p = out.model.parts.find((x) => x.path === path);
  if (placed === undefined || !p) {
    throw new CadError("NO_SUCH_PART", `No part "${path}"`, undefined, `Parts: ${[...out.shapes.keys()].join(", ")}. A body is part/body`);
  }
  const bodyAt = body === undefined ? -1 : p.bodies.findIndex((b) => b.name === body);
  if (body !== undefined && bodyAt < 0) {
    throw new CadError("NO_SUCH_BODY", `No body "${body}" in ${path}`, undefined, `Bodies: ${p.bodies.map((b) => b.name).join(", ")}`);
  }
  // Model faces follow the kernel's order, but a mesh body's face becomes several, so the exact faces pair up alone.
  const kernel = k.getSubShapes(placed, "face").filter((f) => !(k.surfaceType(f) === "other" && !k.getSubShapes(f, "edge").length));
  const shapes: Array<ShapeHandle | undefined> = [];
  let next = 0;
  for (const f of p.faces) shapes.push(f.surface === "mesh" ? undefined : kernel[next++]);
  const bodyOf = (i: number) => p.bodies.find((b) => b.faces.includes(i))?.name;

  let picked = (bodyAt < 0 ? p.faces.map((_, i) => i) : p.bodies[bodyAt]!.faces);
  if (face !== undefined) {
    const scope = picked;
    picked = scope.filter((i) => {
      const f = p.faces[i]!;
      return f.id === face || [f.name, ...(f.also ?? [])].some((n) => n === face || n.startsWith(`${face}.`));
    });
    if (!picked.length) {
      throw new CadError("NO_SUCH_FACE", `No face "${face}" in ${where}`, undefined, `Faces: ${scope.map((i) => p.faces[i]!.id).join(", ")}`);
    }
  }
  const mesh = picked.some((i) => !shapes[i]);
  const faces = picked.flatMap((i) => (shapes[i] ? [{ part: path, ...(bodyOf(i) && { body: bodyOf(i) }), face: p.faces[i]!.id, shape: shapes[i]! }] : []));
  if (face !== undefined && mesh) {
    throw new CadError("MESH_BODY", `Face "${face}" is on a mesh body, whose faces cannot be measured`, undefined, `Measure the body: ${path}/${bodyOf(picked[0]!)}`);
  }
  let shape = placed;
  if (face !== undefined) shape = k.makeCompound(faces.map((f) => f.shape));
  else if (bodyAt >= 0) {
    const solids = k.getSubShapes(placed, "solid");
    shape = solids.length === p.bodies.length ? solids[bodyAt]! : k.makeCompound(faces.map((f) => f.shape));
  }
  return { shape, faces, mesh };
}

/** The kernel's least distance, 0 where they touch or overlap, and the two faces and points where it is. */
export function measure(k: OcctKernel, a: Target, b: Target): Measured {
  const distance = k.distanceBetween(a.shape, b.shape);
  // The kernel cannot measure a mesh body's faces; its distance is Manifold's.
  if (a.mesh || b.mesh) return { distance };
  const box = (f: Face) => k.getBoundingBox(f.shape, { precise: false });
  const ba = a.faces.map(box), bb = b.faces.map(box);
  const pairs: Array<[number, number, number]> = [];
  ba.forEach((x, i) => bb.forEach((y, j) => {
    const gap = Math.hypot(Math.max(0, x.xmin - y.xmax, y.xmin - x.xmax), Math.max(0, x.ymin - y.ymax, y.ymin - x.ymax), Math.max(0, x.zmin - y.zmax, y.zmin - x.zmax));
    pairs.push([gap, i, j]);
  }));
  pairs.sort((x, y) => x[0] - y[0]);
  // Every face pair as close as the closest, so a contact names all the faces that touch.
  let best = Infinity, ties: Array<[Face, Face]> = [];
  for (const [gap, i, j] of pairs) {
    if (gap > best + TIE) break;
    const d = k.distanceBetween(a.faces[i]!.shape, b.faces[j]!.shape), pair: [Face, Face] = [a.faces[i]!, b.faces[j]!];
    if (d < best - TIE) [best, ties] = [d, []];
    if (d <= best + TIE) best = Math.min(best, d), ties.push(pair);
  }
  const rounded = round(distance, 1e6);
  // Closer solids than faces: one is inside the other.
  if (!ties.length || best > distance + TIE) return { distance: rounded, inside: true };
  const [fa, fb] = ties[0]!;
  const [p, q] = closestPoints(k.meshShape(fa.shape, FINE), k.meshShape(fb.shape, FINE));
  const name = (f: Face) => `${f.part}${f.body ? `/${f.body}` : ""}:${f.face}`;
  const spot = (f: Face, x: Vec3): Spot => ({ part: f.part, ...(f.body && { body: f.body }), face: f.face, point: x.map((v) => round(v, 1e4)) as Vec3 });
  return { distance: rounded, at: [spot(fa, p), spot(fb, q)], ...(ties.length > 1 && { also: ties.slice(1).map(([x, y]): [string, string] => [name(x), name(y)]) }) };
}

const TIE = 1e-6;
const round = (v: number, by: number) => Math.round(v * by) / by + 0;

// --- Closest points between two triangle meshes -----------------------------
type Mesh = { positions: ArrayLike<number>; indices: ArrayLike<number> };
type Tri = { v: [Vec3, Vec3, Vec3]; c: Vec3; r: number };

function tris(m: Mesh): Tri[] {
  const out: Tri[] = [];
  const at = (i: number): Vec3 => [m.positions[3 * i]!, m.positions[3 * i + 1]!, m.positions[3 * i + 2]!];
  for (let t = 0; t < m.indices.length; t += 3) {
    const v: [Vec3, Vec3, Vec3] = [at(m.indices[t]!), at(m.indices[t + 1]!), at(m.indices[t + 2]!)];
    const c = scale(add(add(v[0], v[1]), v[2]), 1 / 3);
    out.push({ v, c, r: Math.max(...v.map((x) => len(sub(x, c)))) });
  }
  return out;
}

export function closestPoints(a: Mesh, b: Mesh): [Vec3, Vec3] {
  const ta = tris(a), tb = tris(b);
  let best = Infinity, pair: [Vec3, Vec3] = [ta[0]?.c ?? [0, 0, 0], tb[0]?.c ?? [0, 0, 0]];
  for (const x of ta) {
    for (const y of tb) {
      if (len(sub(x.c, y.c)) - x.r - y.r >= best) continue;
      const [p, q] = triTri(x.v, y.v), d = len(sub(p, q));
      if (d < best) [best, pair] = [d, [p, q]];
      if (best === 0) return pair;
    }
  }
  return pair;
}

function triTri(a: Vec3[], b: Vec3[]): [Vec3, Vec3] {
  for (const [s, t] of [[a, b], [b, a]] as const) {
    for (let i = 0; i < 3; i++) {
      const hit = segTriHit(s[i]!, s[(i + 1) % 3]!, t);
      if (hit) return [hit, hit];
    }
  }
  let best = Infinity, out: [Vec3, Vec3] = [a[0]!, b[0]!];
  const keep = (p: Vec3, q: Vec3) => {
    const d = len(sub(p, q));
    if (d < best) [best, out] = [d, [p, q]];
  };
  for (const p of a) keep(p, pointTri(p, b));
  for (const q of b) keep(pointTri(q, a), q);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) keep(...segSeg(a[i]!, a[(i + 1) % 3]!, b[j]!, b[(j + 1) % 3]!));
  return out;
}

/** Where segment pq crosses triangle t, if it does (Moller-Trumbore). */
function segTriHit(p: Vec3, q: Vec3, [a, b, c]: Vec3[]): Vec3 | undefined {
  const d = sub(q, p), e1 = sub(b!, a!), e2 = sub(c!, a!), h = cross(d, e2), det = dot(e1, h);
  if (Math.abs(det) < 1e-14) return undefined;
  const s = sub(p, a!), u = dot(s, h) / det;
  if (u < 0 || u > 1) return undefined;
  const qv = cross(s, e1), v = dot(d, qv) / det;
  if (v < 0 || u + v > 1) return undefined;
  const t = dot(e2, qv) / det;
  return t >= 0 && t <= 1 ? add(p, scale(d, t)) : undefined;
}

/** The point of triangle abc closest to p (Ericson, Real-Time Collision Detection 5.1.5). */
function pointTri(p: Vec3, [a, b, c]: Vec3[]): Vec3 {
  const ab = sub(b!, a!), ac = sub(c!, a!), ap = sub(p, a!);
  const d1 = dot(ab, ap), d2 = dot(ac, ap);
  if (d1 <= 0 && d2 <= 0) return a!;
  const bp = sub(p, b!), d3 = dot(ab, bp), d4 = dot(ac, bp);
  if (d3 >= 0 && d4 <= d3) return b!;
  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) return add(a!, scale(ab, d1 / (d1 - d3)));
  const cp = sub(p, c!), d5 = dot(ab, cp), d6 = dot(ac, cp);
  if (d6 >= 0 && d5 <= d6) return c!;
  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) return add(a!, scale(ac, d2 / (d2 - d6)));
  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) return add(b!, scale(sub(c!, b!), (d4 - d3) / (d4 - d3 + (d5 - d6))));
  const den = 1 / (va + vb + vc);
  return add(a!, add(scale(ab, vb * den), scale(ac, vc * den)));
}

/** The closest points of segments p1q1 and p2q2 (Ericson 5.1.9). */
function segSeg(p1: Vec3, q1: Vec3, p2: Vec3, q2: Vec3): [Vec3, Vec3] {
  const d1 = sub(q1, p1), d2 = sub(q2, p2), r = sub(p1, p2);
  const a = dot(d1, d1), e = dot(d2, d2), f = dot(d2, r);
  const clamp = (x: number) => Math.min(1, Math.max(0, x));
  let s = 0, t = 0;
  if (a <= 1e-12 && e <= 1e-12) return [p1, p2];
  if (a <= 1e-12) t = clamp(f / e);
  else {
    const c = dot(d1, r);
    if (e <= 1e-12) s = clamp(-c / a);
    else {
      const b = dot(d1, d2), den = a * e - b * b;
      s = den > 1e-12 ? clamp((b * f - c * e) / den) : 0;
      t = (b * s + f) / e;
      if (t < 0) [t, s] = [0, clamp(-c / a)];
      else if (t > 1) [t, s] = [1, clamp((b - c) / a)];
    }
  }
  return [add(p1, scale(d1, s)), add(p2, scale(d2, t))];
}

const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
