// Evaluates a control-net surface as the kernel builds it: a NURBS with uniform clamped knots unless it gives its own, so the app can
// draw a sheet and follow a dragged point without a rebuild.

/** The clamped uniform knots of `count` poles at `degree`, as eval.ts gives them. */
function knots(count, degree) {
  const spans = count - degree;
  const out = [];
  for (let i = 0; i <= degree; i++) out.push(0);
  for (let i = 1; i < spans; i++) out.push(i / spans);
  for (let i = 0; i <= degree; i++) out.push(1);
  return out;
}

/** Every basis function's value at t, by Cox-de Boor. */
export function basis(U, count, degree, t) {
  const n = new Float64Array(count);
  // The span holding t; t = 1 falls in the last one.
  let span = degree;
  while (span < count - 1 && t >= U[span + 1]) span++;
  const N = new Float64Array(degree + 1);
  N[0] = 1;
  const left = new Float64Array(degree + 1), right = new Float64Array(degree + 1);
  for (let j = 1; j <= degree; j++) {
    left[j] = t - U[span + 1 - j];
    right[j] = U[span + j] - t;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const tmp = N[r] / (right[r + 1] + left[j - r]);
      N[r] = saved + right[r + 1] * tmp;
      saved = left[j - r] * tmp;
    }
    N[j] = saved;
  }
  for (let r = 0; r <= degree; r++) n[span - degree + r] = N[r];
  return n;
}

/**
 * Samples the surface on a grid of `res` x `res` points. Returns positions and triangle indices, rows along u.
 * `s` is { net, degree, weights, knots }.
 */
export function sampleSurface(s, res = 40) {
  const rows = s.net.length, cols = s.net[0].length;
  const U = s.knots?.[0] ?? knots(rows, s.degree[0]), V = s.knots?.[1] ?? knots(cols, s.degree[1]);
  const bu = [], bv = [];
  for (let a = 0; a < res; a++) bu.push(basis(U, rows, s.degree[0], a / (res - 1)));
  for (let b = 0; b < res; b++) bv.push(basis(V, cols, s.degree[1], b / (res - 1)));
  const positions = new Float32Array(res * res * 3);
  for (let a = 0; a < res; a++) {
    for (let b = 0; b < res; b++) {
      let x = 0, y = 0, z = 0, w = 0;
      for (let i = 0; i < rows; i++) {
        const nu = bu[a][i];
        if (!nu) continue;
        for (let j = 0; j < cols; j++) {
          const f = nu * bv[b][j] * (s.weights ? s.weights[i][j] : 1);
          if (!f) continue;
          const p = s.net[i][j];
          x += f * p[0];
          y += f * p[1];
          z += f * p[2];
          w += f;
        }
      }
      positions.set([x / w, y / w, z / w], (a * res + b) * 3);
    }
  }
  const indices = [];
  for (let a = 0; a < res - 1; a++) {
    for (let b = 0; b < res - 1; b++) {
      const p = a * res + b;
      // Wound so the front faces the normal, u cross v.
      indices.push(p, p + res, p + 1, p + 1, p + res, p + res + 1);
    }
  }
  return { positions, indices, res };
}
