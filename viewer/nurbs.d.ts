/** Every basis function's value at t, for flat clamped knots. */
export function basis(knots: number[], count: number, degree: number, t: number): Float64Array;
export function sampleSurface(
  s: { net: number[][][]; degree: [number, number]; weights?: number[][]; knots?: [number[], number[]] },
  res?: number,
): { positions: Float32Array; indices: number[]; res: number };
