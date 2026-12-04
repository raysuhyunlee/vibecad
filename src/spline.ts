import type { Vec3 } from "./lang.ts";

/**
 * A cubic B-spline through points with given end tangents, built as OCCT's GeomAPI_Interpolate builds it:
 * chord-length parameters, the points as knots, and each tangent scaled to the derivative of a parabola
 * through the three points at its own end.
 *
 * OCCT's ScaleTangents scales the end tangent from the first three points instead (its index never advances
 * when only the ends have tangents), so the end tangent comes out too long and the curve bulges and kinks there.
 */
export function interpolateWithTangents(points: Vec3[], start: Vec3, end: Vec3) {
  const n = points.length - 1;
  const u = [0];
  for (let i = 1; i <= n; i++) u.push(u[i - 1]! + dist(points[i - 1]!, points[i]!));

  // Derivative at u[at] of the Lagrange polynomial through points from..from+deg.
  const lagrange = (from: number, deg: number, at: number): Vec3 => {
    const out: Vec3 = [0, 0, 0];
    for (let j = from; j <= from + deg; j++) {
      let w = 0;
      for (let m = from; m <= from + deg; m++) {
        if (m === j) continue;
        let term = 1 / (u[j]! - u[m]!);
        for (let l = from; l <= from + deg; l++) if (l !== j && l !== m) term *= (u[at]! - u[l]!) / (u[j]! - u[l]!);
        w += term;
      }
      for (let c = 0; c < 3; c++) out[c]! += w * points[j]![c]!;
    }
    return out;
  };
  const deg = n === 1 ? 1 : 2;
  const l1 = (v: Vec3) => Math.abs(v[0]) + Math.abs(v[1]) + Math.abs(v[2]);
  const scaled = (t: Vec3, d: Vec3): Vec3 => t.map((c) => (c * l1(d)) / l1(t)) as Vec3;
  const d0 = scaled(start, lagrange(0, deg, 0)), d1 = scaled(end, lagrange(n - deg, deg, n));

  // Clamped cubic: knots at the parameters, n + 3 poles.
  const flat = [u[0]!, u[0]!, u[0]!, ...u, u[n]!, u[n]!, u[n]!];
  const count = n + 3;
  const basis = (t: number) => {
    let span = 3;
    while (span < count - 1 && t >= flat[span + 1]!) span++;
    const N = [1], left = [0], right = [0];
    for (let j = 1; j <= 3; j++) {
      left[j] = t - flat[span + 1 - j]!;
      right[j] = flat[span + j]! - t;
      let saved = 0;
      for (let r = 0; r < j; r++) {
        const tmp = N[r]! / (right[r + 1]! + left[j - r]!);
        N[r] = saved + right[r + 1]! * tmp;
        saved = left[j - r]! * tmp;
      }
      N[j] = saved;
    }
    const row = new Array<number>(count).fill(0);
    for (let j = 0; j <= 3; j++) row[span - 3 + j] = N[j]!;
    return row;
  };

  // Rows: the start point, its tangent, the inner points, the end tangent, the end point.
  const A: number[][] = [], B: Vec3[] = [];
  const unit = (i: number) => new Array<number>(count).fill(0).map((_, j) => (j === i ? 1 : 0));
  A.push(unit(0)); B.push(points[0]!);
  const a = 3 / (u[1]! - u[0]!);
  A.push(unit(1).map((v, j) => (j === 0 ? -a : v * a))); B.push(d0);
  for (let i = 1; i < n; i++) { A.push(basis(u[i]!)); B.push(points[i]!); }
  const b = 3 / (u[n]! - u[n - 1]!);
  A.push(unit(count - 1).map((v, j) => (j === count - 2 ? -b : v * b))); B.push(d1);
  A.push(unit(count - 1)); B.push(points[n]!);

  return { poles: solve(A, B), knots: u, mults: u.map((_, i) => (i === 0 || i === n ? 4 : 1)) };
}

/**
 * A periodic cubic B-spline through points, closing back to the first: chord-length parameters, the points as
 * simple knots, so it is C2 everywhere and its shape does not depend on which point comes first.
 *
 * Not OCCT's periodic GeomAPI_Interpolate: it doubles the knot at the first point and guesses a tangent there,
 * so the curvature jumps at that point and symmetric points give an asymmetric curve.
 */
export function interpolatePeriodic(points: Vec3[]) {
  const n = points.length;
  const u = [0];
  for (let i = 1; i <= n; i++) u.push(u[i - 1]! + dist(points[i - 1]!, points[i % n]!));
  const L = u[n]!;
  // One period unrolled with knots past each end; unrolled pole j is pole j mod n.
  const flat = [u[n - 3]! - L, u[n - 2]! - L, u[n - 1]! - L, ...u, u[1]! + L];
  // The cubic basis at its knot flat[t], t = i + 3, where only unrolled poles i, i + 1 and i + 2 count.
  const A = points.map((_, i) => {
    const row = new Array<number>(n).fill(0), t = i + 3;
    const span = flat[t + 1]! - flat[t - 1]!;
    const w0 = (flat[t + 1]! - flat[t]!) ** 2 / (span * (flat[t + 1]! - flat[t - 2]!));
    const w2 = (flat[t]! - flat[t - 1]!) ** 2 / (span * (flat[t + 2]! - flat[t - 1]!));
    row[i]! += w0;
    row[(i + 1) % n]! += 1 - w0 - w2;
    row[(i + 2) % n]! += w2;
    return row;
  });
  return { poles: solve(A, points), knots: u, mults: u.map(() => 1) };
}

function dist(a: Vec3, b: Vec3) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

/** Gaussian elimination with partial pivoting. Each row of B is one equation's right-hand sides, solved together. */
export function solve<T extends number[]>(A: number[][], B: T[]): T[] {
  const n = A.length, M = A.map((r) => [...r]), R = B.map((v) => [...v] as T), sides = B[0]!.length;
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r]![c]!) > Math.abs(M[p]![c]!)) p = r;
    [M[c], M[p]] = [M[p]!, M[c]!];
    [R[c], R[p]] = [R[p]!, R[c]!];
    for (let r = c + 1; r < n; r++) {
      const f = M[r]![c]! / M[c]![c]!;
      if (f === 0) continue;
      for (let j = c; j < n; j++) M[r]![j]! -= f * M[c]![j]!;
      for (let j = 0; j < sides; j++) R[r]![j]! -= f * R[c]![j]!;
    }
  }
  for (let c = n - 1; c >= 0; c--) {
    for (let j = c + 1; j < n; j++) for (let d = 0; d < sides; d++) R[c]![d]! -= M[c]![j]! * R[j]![d]!;
    for (let d = 0; d < sides; d++) R[c]![d]! /= M[c]![c]!;
  }
  return R;
}

/** A NURBS curve, with each knot once beside its multiplicity. */
export type Nurbs = { degree: number; poles: Vec3[]; weights: number[]; knots: number[]; mults: number[]; periodic: boolean };

/**
 * The curve cut into pieces, in order, at each knot repeated as often as the degree, where it can kink. A periodic
 * curve opens at its seam. Exact: it only inserts knots.
 */
export function smoothPieces(c: Nurbs): Nurbs[] {
  const p = c.degree, first = c.knots[0]!, last = c.knots.at(-1)!;
  // Weighted poles, so inserting a knot into a rational curve is linear.
  let poles = c.poles.map((q, i) => [...q.map((x) => x * c.weights[i]!), c.weights[i]!]);
  let flat = c.knots.flatMap((t, i) => Array<number>(c.mults[i]!).fill(t));
  if (c.periodic) {
    // Unrolled past both ends of one period, so the seam can be cut like any other knot.
    const m = c.mults[0]!, around = flat.slice(0, flat.length - m), n = around.length;
    flat = Array.from({ length: n + 2 * p + 2 - m }, (_, j) => {
      const i = j - (p + 1 - m);
      return around[((i % n) + n) % n]! + (last - first) * Math.floor(i / n);
    });
    poles = Array.from({ length: flat.length - p - 1 }, (_, i) => poles[i % n]!);
  }
  const same = (a: number, b: number) => Math.abs(a - b) < 1e-12 * Math.max(1, last - first);
  const count = (t: number) => flat.filter((x) => same(x, t)).length;
  const cuts = c.knots.filter((_, i) => i === 0 || i === c.knots.length - 1 || c.mults[i]! >= p);
  for (const t of cuts) {
    for (let m = count(t); m < p; m++) {
      const span = flat.findLastIndex((x) => x < t || same(x, t));
      const old = poles;
      poles = Array.from({ length: old.length + 1 }, (_, i) => {
        if (i <= span - p) return old[i]!;
        if (i > span - m) return old[i - 1]!;
        const f = (t - flat[i]!) / (flat[i + p]! - flat[i]!);
        return old[i]!.map((x, d) => f * x + (1 - f) * old[i - 1]![d]!);
      });
      flat.splice(span + 1, 0, t);
    }
  }
  return cuts.slice(0, -1).map((a, i) => {
    const b = cuts[i + 1]!;
    const own = poles.slice(flat.findLastIndex((x) => x < a || same(x, a)) - p, flat.findIndex((x) => same(x, b)));
    const inner = c.knots.filter((t) => t > a && t < b);
    return {
      degree: p, poles: own.map((q) => [q[0]! / q[3]!, q[1]! / q[3]!, q[2]! / q[3]!] as Vec3), weights: own.map((q) => q[3]!),
      knots: [a, ...inner, b], mults: [p + 1, ...inner.map(count), p + 1], periodic: false,
    };
  });
}
/** A piece run the other way. */
export function reversed(c: Nurbs): Nurbs {
  const ends = c.knots[0]! + c.knots.at(-1)!;
  return {
    ...c, poles: [...c.poles].reverse(), weights: [...c.weights].reverse(),
    knots: c.knots.map((t) => ends - t).reverse(), mults: [...c.mults].reverse(),
  };
}
