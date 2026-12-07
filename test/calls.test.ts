import assert from "node:assert/strict";
import { test } from "node:test";
import { applyEdits, callsAt } from "../src/calls.ts";

test("a call's arguments read as text, with a path's chained calls and its literal points", () => {
  const text = 'const p = path([0, 0]) // start\n  .line([10, s.w]).spline([[5, 5], [0, 1]], { start: [1, 0] }).named("a, b").close();';
  const calls = callsAt(text, 1, 11, true);
  assert.deepEqual(calls.map((c) => [c.name, c.args.map((a) => a.text)]), [
    ["path", ["[0, 0]"]], ["line", ["[10, s.w]"]], ["spline", ["[[5, 5], [0, 1]]", "{ start: [1, 0] }"]], ["named", ['"a, b"']], ["close", []],
  ]);
  // A spline's tangents are directions, and a point with a param is not a literal.
  assert.deepEqual(calls.flatMap((c) => c.args.flatMap((a) => a.points.map((p) => p.at))), [[0, 0], [5, 5], [0, 1]]);
  assert.deepEqual(callsAt(text, 1, 11).map((c) => c.name), ["path"]);
  assert.throws(() => callsAt(text, 1, 1), /no call/);
});

test("edits land from the last back, and refuse a file that changed", () => {
  const text = "thicken(sheet, -s.wall)";
  const [arg0, arg1] = callsAt(text, 1, 1)[0]!.args;
  assert.equal(applyEdits(text, [arg0!, arg1!].map((a, i) => ({ ...a, old: a.text, text: ["skin", "-2"][i]! }))), "thicken(skin, -2)");
  assert.throws(() => applyEdits(text, [{ start: arg1!.start, end: arg1!.end, old: "-3", text: "1" }]), /changed/);
});
