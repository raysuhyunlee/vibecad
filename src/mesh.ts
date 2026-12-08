/**
 * Mesh bodies: Catmull-Clark subdivision, thickening a subdivided sheet, booleans in Manifold, and the BRep text that
 * carries a mesh into the OCCT pipeline as faces with a triangulation and no surface, one face per name.
 */
import Module from "manifold-3d";

type Vec3 = [number, number, number];

/** A control cage: points, and faces as point indices grouped by name, counterclockwise seen from the normal's side. */
export interface Cage {
  points: Vec3[];
  faces: Record<string, number[][]>;
  /** Edges kept sharp, as point index pairs. Open edges are always sharp. */
  creases?: Array<[number, number]>;
  /** Points by name, for edits that move some points of a face and not others, such as one ring of a cage. */
  sets?: Record<string, number[]>;
}

/** Triangles with a group per triangle. */
export interface Tris {
  pos: Float64Array | Float32Array;
  tri: Uint32Array;
  group: Uint32Array;
}

type Manifold = InstanceType<ManifoldWasm["Manifold"]>;
type ManifoldWasm = Awaited<ReturnType<typeof Module>>;
let wasm: ManifoldWasm | undefined;
let loading: Promise<ManifoldWasm> | undefined;
/** Loads Manifold once; booleans of mesh bodies need it loaded. */
export function loadManifold() {
  return (loading ??= Module().then((m) => {
    m.setup();
    return (wasm = m);
  }));
}
const mf = () => {
  if (!wasm) throw new Error("Manifold is not loaded");
  return wasm;
};

const ekey = (a: number, b: number) => (a < b ? `${a},${b}` : `${b},${a}`);

/** The groups a selector picks: a name picks its group and those under it. Picking none is an error naming the groups. */
function picked(c: Cage, sel: string | string[], op: string, facesOnly = false): { groups: Set<string>; points: Set<number> } {
  const names = Object.keys(c.faces), sets = facesOnly ? [] : Object.keys(c.sets ?? {});
  const groups = new Set<string>(), points = new Set<number>();
  const under = (g: string, s: string) => g === s || g.startsWith(`${s}.`);
  for (const s of typeof sel === "string" ? [sel] : sel) {
    const hit = names.filter((g) => under(g, s)), sh = sets.filter((g) => under(g, s));
    if (!hit.length && !sh.length) {
      throw new Error(`${op}: "${s}" selects nothing; the face groups are ${names.join(", ")}${sets.length ? `, the point sets ${sets.join(", ")}` : ""}`);
    }
    for (const g of hit) groups.add(g), c.faces[g]!.forEach((f) => f.forEach((i) => points.add(i)));
    for (const g of sh) c.sets![g]!.forEach((i) => points.add(i));
  }
  return { groups, points };
}

/**
 * How much of an edit each selected point takes: all of it, or with a falloff, nothing at the border, rising smoothly
 * to all of it that far from the border. The border is the points of `from`, else the selected points next to
 * unselected ones.
 */
function weights(c: Cage, chosen: Set<number>, falloff: number | undefined, from: Set<number> | undefined): Map<number, number> {
  const out = new Map([...chosen].map((i): [number, number] => [i, 1]));
  if (!falloff) return out;
  const border = from ?? new Set<number>();
  if (!from) for (const fs of Object.values(c.faces)) {
    for (const f of fs) {
      f.forEach((a, j) => {
        const b = f[(j + 1) % f.length]!;
        if (chosen.has(a) !== chosen.has(b)) border.add(chosen.has(a) ? a : b);
      });
    }
  }
  if (!border.size) return out;
  for (const i of chosen) {
    const x = Math.min(1, Math.min(...[...border].map((b) => dist(c.points[i]!, c.points[b]!))) / falloff);
    out.set(i, x * x * (3 - 2 * x));
  }
  return out;
}

/** One edit of a cage, by its op. `name` names the faces an extrude adds. Points no face uses are dropped. */
export function editCage(c: Cage, op: "move" | "scale" | "extrude" | "crease", args: any, name: string): Cage {
  const { groups, points: used } = picked(c, args.sel, op, op === "extrude" || op === "crease");
  const faces: Record<string, number[][]> = Object.fromEntries(Object.entries(c.faces).map(([g, fs]) => [g, fs.map((f) => [...f])]));
  const points = c.points.map((p) => [...p] as Vec3);
  let creases = [...(c.creases ?? [])];
  let sets = c.sets;
  const chosen = [...groups].flatMap((g) => faces[g]!);
  if (op === "move" || op === "scale") {
    const [f, o] = [args.factor as Vec3, args.origin as Vec3];
    const from = args.from === undefined ? undefined : picked(c, args.from, op).points;
    for (const [i, w] of weights(c, used, args.falloff, from)) {
      const p = points[i]!, to = op === "move" ? add(p, args.by) : [0, 1, 2].map((k) => o[k]! + (p[k]! - o[k]!) * f[k]!) as Vec3;
      points[i] = [0, 1, 2].map((k) => p[k]! + (to[k]! - p[k]!) * w) as Vec3;
    }
  } else if (op === "extrude") {
    if (faces[name]) throw new Error(`extrude: its name "${name}" is already a group`);
    // Each point moves along the region's normal there, weighted by face area.
    const normal = new Map<number, Vec3>();
    for (const f of chosen) {
      const n = polyNormal(f.map((i) => points[i]!));
      for (const i of f) normal.set(i, add(normal.get(i) ?? [0, 0, 0], n));
    }
    const moved = new Map<number, number>();
    for (const [i, n] of normal) moved.set(i, points.push(add(points[i]!, scale(unit(n), args.distance))) - 1);
    const half = new Set(chosen.flatMap((f) => f.map((a, j) => `${a},${f[(j + 1) % f.length]}`)));
    const sides: number[][] = [];
    for (const f of chosen) {
      f.forEach((a, j) => {
        const b = f[(j + 1) % f.length]!;
        // The new faces face away from the region whichever way it moves, so the sheet keeps its side.
        if (!half.has(`${b},${a}`)) sides.push([a, b, moved.get(b)!, moved.get(a)!]);
      });
      f.forEach((i, j) => (f[j] = moved.get(i)!));
    }
    creases = creases.map(([a, b]) => (moved.has(a) && moved.has(b) ? [moved.get(a)!, moved.get(b)!] : [a, b]));
    // Named points on the moved faces go with them.
    if (sets) sets = Object.fromEntries(Object.entries(sets).map(([k, v]) => [k, v.map((i) => moved.get(i) ?? i)]));
    faces[name] = sides;
  } else {
    const other = args.other === undefined ? undefined : picked(c, args.other, op, true).groups;
    const edgeGroups = new Map<string, { a: number; b: number; groups: string[] }>();
    for (const [g, fs] of Object.entries(faces)) {
      for (const f of fs) {
        f.forEach((a, j) => {
          const b = f[(j + 1) % f.length]!, k = a < b ? `${a},${b}` : `${b},${a}`;
          const e = edgeGroups.get(k) ?? { a, b, groups: [] };
          e.groups.push(g);
          edgeGroups.set(k, e);
        });
      }
    }
    let count = 0;
    for (const e of edgeGroups.values()) {
      if (e.groups.length !== 2) continue;
      const [x, y] = e.groups as [string, string];
      const hit = other
        ? (groups.has(x) && other.has(y)) || (groups.has(y) && other.has(x))
        : groups.has(x) !== groups.has(y);
      if (hit) creases.push([e.a, e.b]), count++;
    }
    if (!count) throw new Error("crease: the selections share no edge");
  }
  return compact({ points, faces, creases, ...(sets && { sets }) });
}

/** Drops points no face uses, renumbering the rest. */
function compact(c: Cage): Cage {
  const keep = new Map<number, number>();
  for (const fs of Object.values(c.faces)) for (const f of fs) for (const i of f) if (!keep.has(i)) keep.set(i, keep.size);
  const order = [...keep.keys()].sort((a, b) => a - b);
  order.forEach((i, j) => keep.set(i, j));
  return {
    points: order.map((i) => c.points[i]!),
    faces: Object.fromEntries(Object.entries(c.faces).map(([g, fs]) => [g, fs.map((f) => f.map((i) => keep.get(i)!))])),
    creases: (c.creases ?? []).filter(([a, b]) => keep.has(a) && keep.has(b)).map(([a, b]) => [keep.get(a)!, keep.get(b)!]),
    ...(c.sets && { sets: Object.fromEntries(Object.entries(c.sets).map(([k, v]) => [k, v.filter((i) => keep.has(i)).map((i) => keep.get(i)!)])) }),
  };
}

/** The subdivided sheet as triangles, a group per cage group. */
export function sheetTris(sheet: ReturnType<typeof subdivide>): Tris {
  const pos = new Float64Array(3 * sheet.points.length);
  sheet.points.forEach((p, i) => pos.set(p, 3 * i));
  const tri: number[] = [], group: number[] = [];
  sheet.faces.forEach((f, i) => {
    for (let j = 1; j + 1 < f.length; j++) tri.push(f[0]!, f[j]!, f[j + 1]!), group.push(sheet.group[i]!);
  });
  return { pos, tri: Uint32Array.from(tri), group: Uint32Array.from(group) };
}

/**
 * Catmull-Clark subdivision. Open edges and creases follow the cubic B-spline of their points, a point on three or
 * more sharp edges or on one face only stays put, and each new face keeps its parent's group.
 */
export function subdivide(cage: Cage, levels: number): { points: Vec3[]; faces: number[][]; group: number[]; names: string[] } {
  const names = Object.keys(cage.faces);
  let points = cage.points.map((p) => [...p] as Vec3);
  let faces = names.flatMap((n) => cage.faces[n]!);
  let group = names.flatMap((n, g) => cage.faces[n]!.map(() => g));
  let creases = new Set((cage.creases ?? []).map(([a, b]) => ekey(a, b)));
  for (const f of faces) {
    if (f.length < 3 || f.some((i) => !Number.isInteger(i) || i < 0 || i >= points.length)) throw new Error(`subd: face [${f}] needs 3 or more indices of cage points`);
  }
  for (let level = 0; level < levels; level++) {
    const edges = new Map<string, { a: number; b: number; faces: number[]; i: number }>();
    faces.forEach((f, fi) => f.forEach((a, j) => {
      const b = f[(j + 1) % f.length]!, k = ekey(a, b);
      let e = edges.get(k);
      if (!e) edges.set(k, (e = { a, b, faces: [], i: edges.size }));
      e.faces.push(fi);
    }));
    for (const e of edges.values()) {
      if (e.faces.length > 2) throw new Error(`subd: the cage edge ${e.a}-${e.b} has ${e.faces.length} faces; each edge needs one or two`);
    }
    const V = points.length, E = edges.size;
    const fp = faces.map((f) => avg(f.map((i) => points[i]!)));
    const sharp = (e: { a: number; b: number; faces: number[] }) => e.faces.length === 1 || creases.has(ekey(e.a, e.b));
    const ep: Vec3[] = new Array(E);
    for (const e of edges.values()) {
      const mid = avg([points[e.a]!, points[e.b]!]);
      ep[e.i] = sharp(e) ? mid : avg([points[e.a]!, points[e.b]!, fp[e.faces[0]!]!, fp[e.faces[1]!]!]);
    }
    const around = Array.from({ length: V }, () => ({ edges: [] as Array<{ a: number; b: number; faces: number[]; i: number }>, faces: new Set<number>() }));
    for (const e of edges.values()) {
      around[e.a]!.edges.push(e);
      around[e.b]!.edges.push(e);
      for (const f of e.faces) around[e.a]!.faces.add(f), around[e.b]!.faces.add(f);
    }
    const vp = points.map((p, v): Vec3 => {
      const { edges: es, faces: fs } = around[v]!;
      if (!es.length) return p;
      const hard = es.filter(sharp);
      if (hard.length >= 3 || fs.size === 1) return p;
      if (hard.length === 2) {
        const [q, r] = hard.map((e) => points[e.a === v ? e.b : e.a]!) as [Vec3, Vec3];
        return [0, 1, 2].map((i) => (q[i]! + 6 * p[i]! + r[i]!) / 8) as Vec3;
      }
      const n = es.length;
      const Q = avg([...fs].map((f) => fp[f]!)), R = avg(es.map((e) => avg([points[e.a]!, points[e.b]!])));
      return [0, 1, 2].map((i) => (Q[i]! + 2 * R[i]! + (n - 3) * p[i]!) / n) as Vec3;
    });
    const next: number[][] = [], nextGroup: number[] = [];
    faces.forEach((f, fi) => f.forEach((a, j) => {
      const b = f[(j + 1) % f.length]!, z = f[(j + f.length - 1) % f.length]!;
      next.push([a, V + edges.get(ekey(a, b))!.i, V + E + fi, V + edges.get(ekey(z, a))!.i]);
      nextGroup.push(group[fi]!);
    }));
    const nextCreases = new Set<string>();
    for (const k of creases) {
      const e = edges.get(k);
      if (e) nextCreases.add(ekey(e.a, V + e.i)), nextCreases.add(ekey(V + e.i, e.b));
    }
    points = [...vp, ...ep, ...fp];
    faces = next;
    group = nextGroup;
    creases = nextCreases;
  }
  return { points, faces, group, names };
}

/**
 * The subdivided sheet thickened along its point normals: top on the normal's side, bottom, and a wall along the open
 * edges. Groups: top.<name> and bottom.<name> per cage group, then wall.
 */
/** Each point moved distance along its normal, the faces' around it weighted by area. */
function moveAlongNormals(points: Vec3[], faces: number[][], distance: number): Vec3[] {
  const normal = points.map((): Vec3 => [0, 0, 0]);
  for (const f of faces) {
    const n = polyNormal(f.map((i) => points[i]!));
    for (const i of f) normal[i] = add(normal[i]!, n);
  }
  return points.map((p, i) => add(p, scale(unit(normal[i]!), distance)));
}

/** The subdivided sheet moved distance along its normals, as thicken moves its far side. */
export function offsetSheet(sheet: ReturnType<typeof subdivide>, distance: number): ReturnType<typeof subdivide> {
  return { ...sheet, points: moveAlongNormals(sheet.points, sheet.faces, distance) };
}

/**
 * The subdivided sheet run on past its open edges by distance, along the surface: a strip of faces at each open edge,
 * in its face's group, out from each edge point square to the edge in the sheet's tangent plane.
 */
export function extendSheet(sheet: ReturnType<typeof subdivide>, distance: number): ReturnType<typeof subdivide> {
  const { points, faces, group } = sheet;
  const half = new Set(faces.flatMap((f) => f.map((a, j) => `${a},${f[(j + 1) % f.length]}`)));
  const normal = points.map((): Vec3 => [0, 0, 0]);
  for (const f of faces) {
    const n = polyNormal(f.map((i) => points[i]!));
    for (const i of f) normal[i] = add(normal[i]!, n);
  }
  // Each open edge, as its face runs it, and the outward direction at each of its points.
  const open: Array<{ a: number; b: number; g: number }> = [];
  const out = new Map<number, Vec3>();
  faces.forEach((f, fi) => f.forEach((a, j) => {
    const b = f[(j + 1) % f.length]!;
    if (half.has(`${b},${a}`)) return;
    open.push({ a, b, g: group[fi]! });
    const d = [0, 1, 2].map((k) => points[b]![k]! - points[a]![k]!) as Vec3;
    for (const i of [a, b]) {
      const n = unit(normal[i]!), side = cross(d, n);
      out.set(i, add(out.get(i) ?? [0, 0, 0], unit(side)));
    }
  }));
  if (!open.length) throw new Error("extend: the sheet has no open edge");
  const moved = new Map<number, number>();
  const all = points.map((p) => [...p] as Vec3);
  for (const [i, o] of out) moved.set(i, all.push(add(points[i]!, scale(unit(o), distance))) - 1);
  return {
    ...sheet,
    points: all,
    faces: [...faces, ...open.map(({ a, b }) => [b, a, moved.get(a)!, moved.get(b)!])],
    group: [...group, ...open.map((e) => e.g)],
  };
}

export function thickenSheet(sheet: ReturnType<typeof subdivide>, thickness: number): Tris & { names: string[] } {
  const { points, faces, group, names } = sheet;
  const V = points.length;
  const moved = moveAlongNormals(points, faces, thickness);
  const pos = new Float64Array(6 * V);
  [...points, ...moved].forEach((p, i) => pos.set(p, 3 * i));
  const tri: number[] = [], grp: number[] = [];
  const G = names.length;
  const quad = (q: number[], g: number) => {
    // Split along the shorter diagonal.
    const P = (i: number) => (i < V ? points[i]! : moved[i - V]!);
    const [a, b, c, d] = q as [number, number, number, number];
    if (dist(P(a), P(c)) <= dist(P(b), P(d))) tri.push(a, b, c, a, c, d);
    else tri.push(a, b, d, b, c, d);
    grp.push(g, g);
  };
  const up = thickness > 0;
  faces.forEach((f, fi) => {
    const g = group[fi]!;
    // The original sheet is bottom when it grows along the normal, else top; bottom faces turn inward.
    quad(up ? [...f].reverse() : f, up ? G + g : g);
    const m = f.map((i) => i + V);
    quad(up ? m : [...m].reverse(), up ? g : G + g);
  });
  const half = new Set(faces.flatMap((f) => f.map((a, j) => `${a},${f[(j + 1) % f.length]}`)));
  for (const f of faces) {
    f.forEach((a, j) => {
      const b = f[(j + 1) % f.length]!;
      if (half.has(`${b},${a}`)) return;
      quad(up ? [a, b, b + V, a + V] : [a, a + V, b + V, b], 2 * G);
    });
  }
  return {
    pos, tri: Uint32Array.from(tri), group: Uint32Array.from(grp),
    names: [...names.map((n) => `top.${n}`), ...names.map((n) => `bottom.${n}`), "wall"],
  };
}

/** The subdivided sheet moved along its normals by offset, then swept back along -dir by length into a closed solid. */
export function sweepSheet(sheet: ReturnType<typeof subdivide>, offset: number, dir: Vec3, length: number): Tris {
  const { points, faces } = sheet;
  const V = points.length;
  const top = moveAlongNormals(points, faces, offset);
  // The sheet's normal must face along dir for the swept solid to lie behind it.
  const along = faces.reduce((s, f) => s + dot(polyNormal(f.map((i) => top[i]!)), dir), 0) > 0;
  const back = top.map((p) => add(p, scale(dir, -length)));
  const pos = new Float64Array(6 * V);
  [...top, ...back].forEach((p, i) => pos.set(p, 3 * i));
  const tri: number[] = [], grp: number[] = [];
  const poly = (q: number[], g: number) => {
    for (let i = 1; i + 1 < q.length; i++) tri.push(q[0]!, q[i]!, q[i + 1]!), grp.push(g);
  };
  for (const f of faces) {
    const o = along ? f : [...f].reverse();
    poly(o, 0);
    poly([...o].reverse().map((i) => i + V), 1);
  }
  const half = new Set(faces.flatMap((f) => f.map((a, j) => `${a},${f[(j + 1) % f.length]}`)));
  for (const f of faces) {
    f.forEach((a, j) => {
      const b = f[(j + 1) % f.length]!;
      if (half.has(`${b},${a}`)) return;
      poly(along ? [b, a, a + V, b + V] : [a, b, b + V, a + V], 2);
    });
  }
  return { pos, tri: Uint32Array.from(tri), group: Uint32Array.from(grp) };
}

/** A Manifold from triangles, merging points that coincide; group becomes each triangle's face ID. */
export function toManifold(t: Tris): Manifold {
  const { Manifold, Mesh } = mf();
  const mesh = new Mesh({ numProp: 3, vertProperties: Float32Array.from(t.pos), triVerts: t.tri, faceID: t.group });
  mesh.merge();
  const m = new Manifold(mesh);
  const status = m.status();
  if (status !== "NoError") throw new Error(`the mesh is not a closed solid (${status})`);
  return m;
}

export function fromManifold(m: Manifold): Tris {
  const mesh = m.getMesh();
  const n = mesh.numProp, p = mesh.vertProperties;
  const pos = new Float32Array((p.length / n) * 3);
  for (let i = 0, j = 0; i < p.length; i += n, j += 3) pos[j] = p[i]!, pos[j + 1] = p[i + 1]!, pos[j + 2] = p[i + 2]!;
  return { pos, tri: mesh.triVerts, group: mesh.faceID };
}

export function boolean(op: "union" | "cut" | "intersect", parts: Tris[]): Tris {
  const ms = parts.map(toManifold);
  const r = op === "union" ? mf().Manifold.union(ms) : op === "cut" ? mf().Manifold.difference(ms) : mf().Manifold.intersection(ms);
  const out = fromManifold(r);
  for (const m of [...ms, r]) m.delete();
  return out;
}

/** The least distance between two solids, 0 where they touch or overlap. */
export function gap(a: Tris, b: Tris): number {
  const [x, y] = [toManifold(a), toManifold(b)];
  const box = (m: Manifold) => m.boundingBox();
  const [p, q] = [box(x), box(y)];
  const far = Math.hypot(...[0, 1, 2].map((i) => Math.max(p.max[i]!, q.max[i]!) - Math.min(p.min[i]!, q.min[i]!)));
  // Its cost grows with how far it searches, so it looks near first and twice as far each time it finds nothing.
  let d = Infinity;
  for (let reach = 1; d === Infinity; reach *= 2) {
    const r = x.minGap(y, Math.min(reach, far + 1));
    if (r < reach || reach > far) d = r;
  }
  x.delete(), y.delete();
  return d;
}

/** The volume two solids share. */
export function overlap(a: Tris, b: Tris): number {
  const [x, y] = [toManifold(a), toManifold(b)];
  const both = mf().Manifold.intersection(x, y), v = both.volume();
  for (const m of [x, y, both]) m.delete();
  return v;
}

/** Moves points by a 3 x 4 row-major matrix. */
export function transformTris(t: Tris, m: number[]): Tris {
  const pos = new Float64Array(t.pos.length);
  for (let i = 0; i < pos.length; i += 3) {
    const [x, y, z] = [t.pos[i]!, t.pos[i + 1]!, t.pos[i + 2]!];
    for (let r = 0; r < 3; r++) pos[i + r] = m[4 * r]! * x + m[4 * r + 1]! * y + m[4 * r + 2]! * z + m[4 * r + 3]!;
  }
  // A reflection turns the triangles inside out.
  const det = m[0]! * (m[5]! * m[10]! - m[6]! * m[9]!) - m[1]! * (m[4]! * m[10]! - m[6]! * m[8]!) + m[2]! * (m[4]! * m[9]! - m[5]! * m[8]!);
  if (det >= 0) return { ...t, pos };
  const tri = Uint32Array.from(t.tri);
  for (let i = 0; i < tri.length; i += 3) [tri[i + 1], tri[i + 2]] = [tri[i + 2]!, tri[i + 1]!];
  return { pos, tri, group: t.group };
}

/**
 * BRep text for a solid of faces that carry only a triangulation: one face per group, in the order of `groups`,
 * so the kernel meshes, measures and stores it like any solid. Groups with no triangles make no face.
 */
export function brepOf(t: Tris, groups: number[], sheet = false): { text: string; faces: number[] } {
  const by = new Map<number, number[]>();
  for (let i = 0; i < t.group.length; i++) {
    let list = by.get(t.group[i]!);
    if (!list) by.set(t.group[i]!, (list = []));
    list.push(i);
  }
  const used = groups.filter((g) => by.has(g));
  const fmt = (x: number) => (Math.abs(x) < 1e-12 ? "0" : String(Math.fround(x) === x ? x : +x.toPrecision(12)));
  const tris = used.map((g) => {
    const local = new Map<number, number>(), pts: string[] = [], ix: number[] = [];
    for (const i of by.get(g)!) {
      for (let c = 0; c < 3; c++) {
        const v = t.tri[3 * i + c]!;
        let j = local.get(v);
        if (j === undefined) {
          local.set(v, (j = local.size + 1));
          pts.push(fmt(t.pos[3 * v]!), fmt(t.pos[3 * v + 1]!), fmt(t.pos[3 * v + 2]!));
        }
        ix.push(j);
      }
    }
    return `${local.size} ${ix.length / 3} 0 0 0\n${pts.join(" ")} ${ix.join(" ")}\n`;
  });
  // Shapes are numbered from the last written: faces, the shell, then the solid as 1. A sheet stops at the shell.
  const n = used.length, wraps = sheet ? 1 : 2;
  const shapes = [
    ...used.map((_, i) => `Fa\n0  1e-07 0 0\n2  ${i + 1}\n0101000\n*\n`),
    `Sh\n\n0101100\n${used.map((_, i) => `+${n + wraps - i} 0`).join(" ")} *\n`,
    ...(sheet ? [] : ["So\n\n0100000\n+2 0 *\n"]),
  ];
  const text = "CASCADE Topology V3, (c) Open Cascade\nLocations 0\nCurve2ds 0\nCurves 0\nPolygon3D 0\nPolygonOnTriangulations 0\nSurfaces 0\n"
    + `Triangulations ${n}\n${tris.join("")}\nTShapes ${n + wraps}\n${shapes.join("")}\n+1 0\n`;
  return { text, faces: used };
}

function avg(ps: Vec3[]): Vec3 {
  const s: Vec3 = [0, 0, 0];
  for (const p of ps) s[0] += p[0], s[1] += p[1], s[2] += p[2];
  return [s[0] / ps.length, s[1] / ps.length, s[2] / ps.length];
}
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a: Vec3, b: Vec3): Vec3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scale = (a: Vec3, s: number): Vec3 => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dist = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const unit = (a: Vec3): Vec3 => scale(a, 1 / (Math.hypot(...a) || 1));
/** A polygon's normal times its area (Newell). */
function polyNormal(ps: Vec3[]): Vec3 {
  const n: Vec3 = [0, 0, 0];
  ps.forEach((p, i) => {
    const q = ps[(i + 1) % ps.length]!;
    n[0] += (p[1] - q[1]) * (p[2] + q[2]);
    n[1] += (p[2] - q[2]) * (p[0] + q[0]);
    n[2] += (p[0] - q[0]) * (p[1] + q[1]);
  });
  return scale(n, 0.5);
}

/**
 * Each triangle's region: triangles sharing an edge are in one region unless their normals part by more than
 * creaseDeg, so a region runs on without a fold. Points are joined by place, as faces may keep their own copies.
 */
export function creaseRegions(t: Tris, creaseDeg: number): Uint32Array {
  const ids = new Map<string, number>();
  const at = (v: number) => {
    const s = `${Math.round(t.pos[3 * v]! * 1e5)},${Math.round(t.pos[3 * v + 1]! * 1e5)},${Math.round(t.pos[3 * v + 2]! * 1e5)}`;
    let j = ids.get(s);
    if (j === undefined) ids.set(s, (j = ids.size));
    return j;
  };
  const n = t.tri.length / 3, normals: Vec3[] = [];
  const root = Array.from({ length: n }, (_, i) => i), find = (i: number): number => (root[i] === i ? i : (root[i] = find(root[i]!)));
  const sides = new Map<string, number[]>();
  for (let f = 0; f < n; f++) {
    const p = [0, 1, 2].map((c) => t.tri[3 * f + c]!);
    const q = p.map((v): Vec3 => [t.pos[3 * v]!, t.pos[3 * v + 1]!, t.pos[3 * v + 2]!]);
    // A sliver's normal is noise, so it folds into its neighbors.
    const nv = cross(sub(q[1]!, q[0]!), sub(q[2]!, q[0]!));
    normals.push(Math.hypot(...nv) < 1e-6 ? [0, 0, 0] : unit(nv));
    const w = p.map(at);
    for (let c = 0; c < 3; c++) {
      const a = w[c]!, b = w[(c + 1) % 3]!;
      if (a === b) continue;
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      (sides.get(key) ?? sides.set(key, []).get(key)!).push(f);
    }
  }
  const cos = Math.cos((creaseDeg * Math.PI) / 180);
  const flat = (f: number) => normals[f]![0] === 0 && normals[f]![1] === 0 && normals[f]![2] === 0;
  for (const fs of sides.values()) {
    if (fs.length !== 2) continue;
    const [a, b] = fs as [number, number];
    if (!flat(a) && !flat(b) && dot(normals[a]!, normals[b]!) >= cos) root[find(a)] = find(b);
  }
  // A sliver has no normal to fold by, so it joins a neighbor's region afterwards and never bridges two.
  const near = new Map<number, number[]>();
  for (const fs of sides.values()) for (const f of fs) near.set(f, [...(near.get(f) ?? []), ...fs.filter((g) => g !== f)]);
  for (let pass = 0, left = true; left && pass < 8; pass++) {
    left = false;
    for (let f = 0; f < n; f++) {
      if (!flat(f) || root[f] !== f) continue; // only slivers not yet placed, each still alone
      const to = (near.get(f) ?? []).find((g) => !flat(g) || root[g] !== g);
      if (to === undefined) left = true;
      else root[f] = find(to);
    }
  }
  return Uint32Array.from(root, (_, i) => find(i));
}
