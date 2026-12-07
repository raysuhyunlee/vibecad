// Reads a call's arguments from the source as text, so the app can show and rewrite them.

import { offsetOf } from "./net.ts";

/** A literal 2D point, [x, y] written as two numbers, inside an argument. */
export interface LiteralPoint {
  at: [number, number];
  text: string;
  start: number;
  end: number;
}
export interface CallArg {
  text: string;
  start: number;
  end: number;
  points: LiteralPoint[];
}
export interface Call {
  name: string;
  args: CallArg[];
}

const NUM = String.raw`-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?`;
const POINT = new RegExp(String.raw`\[\s*(${NUM})\s*,\s*(${NUM})\s*\]`, "gi");
// Arguments that hold directions, not points: a spline's tangents.
const DIRECTIONS: Record<string, number> = { spline: 1, tangentSpline: 1 };

/** The call at a 1-based line and column, and with chain the methods called on its result, such as a path's segments. */
export function callsAt(text: string, line: number, col: number, chain = false): Call[] {
  let i = offsetOf(text, line, col);
  if (i < 0) throw new Error("the file has changed since the build");
  const calls: Call[] = [];
  for (;;) {
    const from = i;
    while (i < text.length && /[\w$]/.test(text[i]!)) i++;
    const name = text.slice(from, i);
    i = skip(text, i);
    if (!name || text[i] !== "(") {
      if (calls.length) return calls;
      throw new Error("no call where the build says; the file may have changed since the build");
    }
    const { args, close } = argsAt(text, i);
    calls.push({
      name,
      args: args.map(({ start, end }, k) => ({
        text: text.slice(start, end), start, end, points: DIRECTIONS[name] === k ? [] : pointsIn(text, start, end),
      })),
    });
    i = skip(text, close + 1);
    if (!chain || text[i] !== ".") return calls;
    i = skip(text, i + 1);
  }
}

function pointsIn(text: string, start: number, end: number): LiteralPoint[] {
  return [...text.slice(start, end).matchAll(POINT)].map((m) => ({
    at: [Number(m[1]), Number(m[2])], text: m[0], start: start + m.index, end: start + m.index + m[0].length,
  }));
}

/** Past whitespace and comments. */
function skip(text: string, i: number) {
  for (;;) {
    while (i < text.length && /\s/.test(text[i]!)) i++;
    if (text.startsWith("//", i)) i = text.indexOf("\n", i) < 0 ? text.length : text.indexOf("\n", i);
    else if (text.startsWith("/*", i)) i = text.indexOf("*/", i) < 0 ? text.length : text.indexOf("*/", i) + 2;
    else return i;
  }
}

/** Past a string or template literal starting at i. */
function pastString(text: string, i: number) {
  const q = text[i]!;
  for (i++; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === q) return i + 1;
    else if (q === "`" && text.startsWith("${", i)) i = pastGroup(text, i + 1) - 1;
  }
  return i;
}

/** Past the bracketed group opening at i. */
function pastGroup(text: string, i: number) {
  let depth = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") {
      i = pastString(text, i);
      continue;
    }
    if (text.startsWith("//", i) || text.startsWith("/*", i)) {
      i = skip(text, i);
      continue;
    }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c) && --depth === 0) return i + 1;
    i++;
  }
  throw new Error("a bracket is not closed");
}

/** The top-level arguments of the parenthesis at open, trimmed, and where it closes. */
function argsAt(text: string, open: number) {
  const close = pastGroup(text, open) - 1;
  const args: Array<{ start: number; end: number }> = [];
  let i = open + 1, start = i;
  const push = (end: number) => {
    let s = skip(text, start), e = end;
    while (e > s && /\s/.test(text[e - 1]!)) e--;
    if (e > s) args.push({ start: s, end: e });
  };
  while (i < close) {
    const c = text[i]!;
    if (c === '"' || c === "'" || c === "`") i = pastString(text, i);
    else if (text.startsWith("//", i) || text.startsWith("/*", i)) i = skip(text, i);
    else if ("([{".includes(c)) i = pastGroup(text, i);
    else if (c === ",") {
      push(i);
      start = ++i;
    } else i++;
  }
  push(close);
  return { args, close };
}

/** The text with each span replaced, if it still holds what it held when read. Throws otherwise. */
export function applyEdits(text: string, edits: Array<{ start: number; end: number; old: string; text: string }>): string {
  const sorted = edits.toSorted((a, b) => b.start - a.start);
  sorted.forEach((e, k) => {
    if (!(e.start >= 0 && e.end >= e.start && e.end <= text.length) || text.slice(e.start, e.end) !== e.old) {
      throw new Error("the file has changed since it was read; try again");
    }
    if (k > 0 && e.end > sorted[k - 1]!.start) throw new Error("two edits overlap");
  });
  return sorted.reduce((t, e) => t.slice(0, e.start) + e.text + t.slice(e.end), text);
}
