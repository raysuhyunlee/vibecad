import assert from "node:assert/strict";
import { test } from "node:test";
import { assembly, box, cylinder, mate, part, port } from "../src/index.ts";
import { build, CadError, getKernel } from "../src/eval.ts";
import { measure, target } from "../src/measure.ts";

// A bolt head rests on a carrier; its 3 mm shank sits 0.05 mm off center in a 3.3 mm hole.
const Carrier = part("Carrier", () => ({
  solid: box(30, 30, 4).named("plate").cut(cylinder(1.65, 10).named("hole").translate(-10, 0, -1)),
  ports: { o: port([0, 0, 0], [0, 0, 1]) },
}));
const bolt = (x: number) => cylinder(2.75, 3).named("head").translate(x, 0, 4).union(cylinder(1.5, 10).named("shank").translate(x + 0.05, 0, -6));
const Bolts = part("Bolts", () => ({ bodies: { L: bolt(-10), far: bolt(40) }, ports: { o: port([0, 0, 0], [0, 0, -1]) } }));
const Kit = assembly("Kit", () => {
  const carrier = Carrier(), bolts = Bolts();
  return { parts: { carrier, bolts }, mates: [mate(carrier.port("o"), bolts.port("o"))] };
});

test("measure gives the least distance between parts, bodies or faces, and where it is", async () => {
  const out = await build(Kit()), k = await getKernel();
  const m = (a: string, b: string) => measure(k, target(k, out, a), target(k, out, b));

  const touch = m("bolts/L", "carrier");
  assert.equal(touch.distance, 0);
  const faces = [touch.at!.map((s) => s.face), ...touch.also!.map(([a, b]) => [a.split(":")[1], b.split(":")[1]])];
  assert.ok(faces.some(([a, b]) => a === "head.bottom" && b === "plate.top"), JSON.stringify(faces));

  const gap = m("bolts/L:shank.side", "carrier:hole");
  assert.ok(Math.abs(gap.distance - 0.1) < 1e-6, String(gap.distance));
  assert.deepEqual(gap.at!.map((s) => [s.body, s.face]), [["L", "shank.side"], ["body", "hole.side"]]);
  assert.ok(Math.abs(gap.at![0]!.point[0] - -8.45) < 0.02 && Math.abs(gap.at![1]!.point[0] - -8.35) < 0.02);

  assert.ok(Math.abs(m("bolts/far", "carrier").distance - 22.25) < 1e-6);
  for (const [spec, code] of [["nope", "NO_SUCH_PART"], ["bolts/nope", "NO_SUCH_BODY"], ["bolts/L:nope", "NO_SUCH_FACE"]]) {
    assert.throws(() => target(k, out, spec!), (e: CadError) => e.code === code);
  }
});

test("measure says when one solid is inside another", async () => {
  const Outer = part("Outer", () => ({ solid: box(10, 10, 10), ports: { o: port([0, 0, 0], [0, 0, 1]) } }));
  const Inner = part("Inner", () => ({ solid: box(2, 2, 2).translate(0, 0, 4), ports: { o: port([0, 0, 0], [0, 0, -1]) } }));
  const out = await build(assembly("Nest", () => {
    const a = Outer(), b = Inner();
    return { parts: { a, b }, mates: [mate(a.port("o"), b.port("o"))] };
  })()), k = await getKernel();
  assert.deepEqual(measure(k, target(k, out, "a"), target(k, out, "b")), { distance: 0, inside: true });
});
