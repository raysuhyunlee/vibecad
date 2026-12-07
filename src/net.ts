// Finds a surface's control net written as a literal in its call, so the app can move one point by rewriting its numbers.

/** One number of a point: where its text is, or null when it is not a plain number, such as a param. */
type Coord = { start: number; end: number } | null;

/** Offset of a 1-based line and column. */
export function offsetOf(text: string, line: number, col: number) {
  let at = 0;
  for (let l = 1; l < line; l++) {
    at = text.indexOf("\n", at);
    if (at < 0) return -1;
    at++;
  }
  return at + col - 1;
}

/**
 * The net's numbers in the call at line and col: per point its three coordinates, or undefined when the first
 * argument is not a literal array of arrays of points.
 */
export function netCoords(text: string, line: number, col: number): Coord[][][] | undefined {
  let i = offsetOf(text, line, col);
  if (i < 0) return undefined;
  // The call's name, then its parenthesis.
  while (i < text.length && /[\w$.]/.test(text[i]!)) i++;
  const skip = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i]!)) i++;
      if (text.startsWith("//", i)) i = text.indexOf("\n", i) < 0 ? text.length : text.indexOf("\n", i);
      else if (text.startsWith("/*", i)) i = text.indexOf("*/", i) < 0 ? text.length : text.indexOf("*/", i) + 2;
      else return;
    }
  };
  const eat = (c: string) => {
    skip();
    if (text[i] !== c) return false;
    i++;
    return true;
  };
  /** An element up to the next comma or closing bracket at this depth: a number, or anything else as null. */
  const element = (): Coord => {
    skip();
    const start = i;
    let depth = 0;
    while (i < text.length) {
      const c = text[i]!;
      if ("([{".includes(c)) depth++;
      else if (")]}".includes(c)) {
        if (depth === 0) break;
        depth--;
      } else if (c === "," && depth === 0) break;
      i++;
    }
    let end = i;
    while (end > start && /\s/.test(text[end - 1]!)) end--;
    return /^-?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(text.slice(start, end)) ? { start, end } : null;
  };
  /** A bracketed list, each item read by `item`; undefined when it is not one. */
  const list = <T>(item: () => T | undefined): T[] | undefined => {
    if (!eat("[")) return undefined;
    const out: T[] = [];
    for (;;) {
      skip();
      if (text[i] === "]") return i++, out;
      const v = item();
      if (v === undefined) return undefined;
      out.push(v);
      if (!eat(",")) return eat("]") ? out : undefined;
    }
  };
  if (!eat("(")) return undefined;
  const net = list(() => list(() => list(element)));
  if (!net || net.some((r) => r.some((p) => p.length !== 3))) return undefined;
  return net;
}

/** Writes a number short: two decimals at most, and no trailing zeros. */
const short = (v: number) => String(Math.round(v * 100) / 100 || 0);

/** The text with point [i][j] of the net in the call at line and col moved to p. Throws when it cannot be written. */
export function movePoint(text: string, line: number, col: number, i: number, j: number, p: number[]): string {
  const net = netCoords(text, line, col);
  if (!net) throw new Error("the surface's net is not written as a literal list of points in its call");
  const point = net[i]?.[j];
  if (!point) throw new Error(`the net has no point [${i}][${j}]; the file may have changed since the build`);
  if (point.some((c) => c === null)) throw new Error(`point [${i}][${j}] is computed in code; change it there`);
  let out = text;
  // From the last number back, so earlier offsets still hold.
  for (let k = 2; k >= 0; k--) {
    const c = point[k]!;
    out = out.slice(0, c.start) + short(p[k]!) + out.slice(c.end);
  }
  return out;
}
