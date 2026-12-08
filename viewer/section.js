// The section view's geometry: where a plane cuts a part's triangles, and whether a point on it lies inside the cut.
import * as THREE from "three";

/**
 * Segments where a plane cuts a mesh, by face index: Map<face, number[]>, 6 numbers per segment. The plane is in the
 * mesh's frame. Each crossing is computed from its edge's points in one order, so faces that keep their own copies of a
 * shared point cut it at the same place.
 */
export function cutMesh(positions, index, groups, plane) {
  const n = plane.normal, c = plane.constant;
  const d = new Float64Array(positions.length / 3);
  for (let v = 0; v < d.length; v++) d[v] = n.x * positions[3 * v] + n.y * positions[3 * v + 1] + n.z * positions[3 * v + 2] + c;
  const out = new Map();
  const cross = (a, b, seg) => {
    if (d[a] >= 0 === d[b] >= 0) return;
    if (d[a] >= 0) [a, b] = [b, a];
    const t = d[a] / (d[a] - d[b]);
    for (let k = 0; k < 3; k++) seg.push(positions[3 * a + k] + t * (positions[3 * b + k] - positions[3 * a + k]));
  };
  for (let g = 0; g < groups.length; g += 3) {
    for (let t = groups[g]; t < groups[g] + groups[g + 1]; t++) {
      const a = index[3 * t], b = index[3 * t + 1], e = index[3 * t + 2];
      const seg = [];
      cross(a, b, seg);
      cross(b, e, seg);
      cross(e, a, seg);
      if (seg.length !== 6) continue;
      let list = out.get(groups[g + 2]);
      if (!list) out.set(groups[g + 2], (list = []));
      list.push(...seg);
    }
  }
  return out;
}

/** Joins segments, 6 numbers each, into polylines of Vector3 at shared ends; a closed one ends on its first point. */
export function chain(segs) {
  const key = (i) => `${Math.round(segs[i] * 1e5)},${Math.round(segs[i + 1] * 1e5)},${Math.round(segs[i + 2] * 1e5)}`;
  const ends = new Map(); // point key -> segment ends there, as start offsets into segs
  const count = segs.length / 6;
  for (let s = 0; s < count; s++) {
    for (const i of [6 * s, 6 * s + 3]) {
      const k = key(i);
      const list = ends.get(k);
      if (list) list.push(i);
      else ends.set(k, [i]);
    }
  }
  const used = new Uint8Array(count);
  const other = (i) => (i % 6 === 0 ? i + 3 : i - 3);
  const point = (i) => new THREE.Vector3(segs[i], segs[i + 1], segs[i + 2]);
  // The points past end i of a used segment, following unused segments that meet there.
  const extend = (i) => {
    const pts = [];
    for (;;) {
      const next = ends.get(key(i))?.find((x) => !used[Math.floor(x / 6)]);
      if (next === undefined) return pts;
      used[Math.floor(next / 6)] = 1;
      i = other(next);
      pts.push(point(i));
    }
  };
  const lines = [];
  for (let s = 0; s < count; s++) {
    if (used[s]) continue;
    used[s] = 1;
    const forward = extend(6 * s + 3);
    const back = extend(6 * s).reverse();
    lines.push([...back, point(6 * s), point(6 * s + 3), ...forward]);
  }
  return lines;
}

/** True when point p, on the plane, lies inside the closed outline of segments (world, 6 numbers each): even-odd. */
export function insideCut(segs, p, u, v) {
  const px = p.dot(u), py = p.dot(v);
  let inside = false;
  const a = new THREE.Vector3(), b = new THREE.Vector3();
  for (let i = 0; i < segs.length; i += 6) {
    a.fromArray(segs, i);
    b.fromArray(segs, i + 3);
    const ay = a.dot(v), by = b.dot(v);
    if (ay > py === by > py) continue;
    const ax = a.dot(u), bx = b.dot(u);
    if (ax + ((py - ay) / (by - ay)) * (bx - ax) > px) inside = !inside;
  }
  return inside;
}

/** "line" when every point lies within tol of the line through the ends, else "curve". */
export function kindOf(points, tol = 1e-3) {
  const a = points[0], dir = points.at(-1).clone().sub(a);
  const len = dir.length();
  if (len < tol) return "curve";
  dir.divideScalar(len);
  const w = new THREE.Vector3();
  return points.every((p) => w.copy(p).sub(a).cross(dir).length() <= tol) ? "line" : "curve";
}
