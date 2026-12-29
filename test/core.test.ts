import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assembly, box, check, circle, closedSpline, cone, cylinder, edges, extrude, helix, importStep, knurl, loft, mate, minClearance, motion, multiSection, noCollision, offset, onEdge, onFace, outerTangent, part, path,
  plane, pointsOn, polygon, port, project, railRevolve, railRevolveSurface, rect, revolute, revolve, roundedRect, sketch, slider, sphere, spine, subd, surface, sweep, thicken, thread, world,
} from "../src/index.ts";
import { build as buildModel, CadError, getKernel, type KeptFeature, type PartResult, type PartStore } from "../src/eval.ts";
import type { Vec3 } from "../src/lang.ts";
import { renderLabeled } from "../src/render.ts";

/** Builds, with each part's volume exact: a build reports it from the mesh, and these tests measure geometry by it. */
const build: typeof buildModel = async (...args) => {
  const out = await buildModel(...args), k = await getKernel();
  for (const p of out.model.parts) {
    const shape = out.shapes.get(p.path);
    if (shape && k.getSubShapes(shape, "solid").length) p.volume = k.getVolume(shape);
  }
  return out;
};

const plate = part("Plate", (p: { hole?: number }) =>
  box(40, 20, 5).named("base").cut(cylinder(p.hole ?? 2, 10).named("bore").translate(0, 0, -1)),
);

test("faces keep their names through booleans, and point at source", async () => {
  const { model } = await build(plate());
  const faces = model.parts[0]!.faces;
  const bore = faces.find((f) => f.id === "bore.side");
  assert.equal(bore?.surface, "cylinder");
  assert.match(bore!.src.file, /core\.test\.ts$/);
  assert.equal(bore!.src.line, 26);
  assert.ok(faces.find((f) => f.id === "base.top"));
  assert.equal(new Set(faces.map((f) => f.id)).size, faces.length);
});

test("names survive a parameter change, so selectors stay stable", async () => {
  const a = await build(plate({ hole: 2 }));
  const b = await build(plate({ hole: 5 }));
  const ids = (m: typeof a) => m.model.parts[0]!.faces.map((f) => f.id).sort();
  assert.deepEqual(ids(a), ids(b));
  assert.notEqual(a.model.hash, b.model.hash);
});

test("fillet selects edges by meaning, and its faces get the feature name", async () => {
  const solid = box(20, 20, 20).named("b").fillet(2, edges.of("b.top").parallel("x")).named("round");
  const { model } = await build(part("F", () => solid)());
  assert.equal(model.parts[0]!.faces.filter((f) => f.name === "round").length, 2);
});

test("an empty selection reports the source line and the available faces", async () => {
  const solid = box(20, 20, 20).named("b").fillet(1, edges.of("nope"));
  await assert.rejects(build(part("F", () => solid)()), (e: CadError) => {
    assert.equal(e.code, "EMPTY_SELECTION");
    assert.match(e.src!.file, /core\.test\.ts$/);
    assert.match(e.hint!, /b\.top/);
    return true;
  });
});

const facesOf = async (solid: ReturnType<typeof box>) => (await build(part("P", () => solid)())).model.parts[0]!;
const closeTo = (a: number, b: number, tol = 1e-6) => assert.ok(Math.abs(a - b) < tol, `${a} is not ${b}`);

test("a union merges faces on one surface, keeping the first input's name and answering to the other's", async () => {
  // Two boxes side by side, flush top and bottom: their tops are one plane.
  const p = await facesOf(box(20, 10, 5).named("a").union(box(10, 10, 5).named("b").translate(15, 0, 0)).fillet(1, edges.of("b.top")));
  const top = p.faces.filter((f) => f.name === "a.top");
  assert.equal(top.length, 1);
  assert.deepEqual(top[0]!.also, ["b.top"]);
  // b.top still selects: the fillet takes the merged top's whole outline, so the flat top shrinks.
  assert.ok(top[0]!.area > 200 && top[0]!.area < 25 * 10 - 1, `top ${top[0]!.area}`);
  assert.ok(!p.faces.some((f) => f.name === "b.top"));
});

test("a path names each wall after its segment, and unnamed walls by their place in the outline", async () => {
  const outline = path([0, 0]).line([20, 0]).named("floor")
    .arc([20, 5], [20, 10]).named("nose")
    .line([0, 10])
    .arc([0, 5], [0, 0], false).named("dent")
    .close();
  const { faces } = await facesOf(extrude(outline, 4).named("p"));
  const at = (id: string) => faces.find((f) => f.id === id)!;
  assert.deepEqual(faces.map((f) => f.id).sort(), ["p.bottom", "p.dent", "p.floor", "p.nose", "p.side[2]", "p.top"]);
  assert.equal(at("p.floor").surface, "plane");
  closeTo(at("p.floor").center[1], 0);
  closeTo(at("p.side[2]").center[1], 10);
  assert.equal(at("p.nose").surface, "cylinder");
  assert.ok(at("p.nose").center[0] > 20);
  assert.ok(at("p.dent").center[0] > 0);
});

test("side[i] follows the profile, whatever order the kernel returns faces in", async () => {
  const { faces } = await facesOf(extrude(polygon([[0, 0], [10, 0], [10, 10], [0, 10]]), 2).named("p"));
  const centers = [[5, 0], [10, 5], [5, 10], [0, 5]];
  centers.forEach(([x, y], i) => {
    const f = faces.find((g) => g.id === `p.side[${i}]`)!;
    closeTo(f.center[0], x!);
    closeTo(f.center[1], y!);
  });
});

test("a named wall selects its edges for a chamfer, which the kernel carries along tangent edges", async () => {
  const chamfered = async (center: [number, number]) => {
    const outline = path([0, 0]).line([20, 0]).arc(center, [20, 10]).named("nose").line([0, 10]).close();
    return facesOf(extrude(outline, 4).named("p").chamfer(1, edges.between("p.nose", "p.top")).named("c"));
  };
  assert.equal((await chamfered([15, 5])).faces.filter((f) => f.name === "c").length, 1);
  assert.equal((await chamfered([20, 5])).faces.filter((f) => f.name === "c").length, 3);
});

test("round matches an exact rounded rectangle, and takes a name", async () => {
  const [x, y, r] = [10, 5, 2];
  const outline = path([-x, -y]).line([x, -y]).round(r).line([x, y]).round(r).named("corner")
    .line([-x, y]).round(r).line([-x, -y]).round(r).close();
  const rounded = await facesOf(extrude(outline, 3).named("p"));
  const exact = await facesOf(extrude(roundedRect(2 * x, 2 * y, r), 3));
  closeTo(rounded.volume, exact.volume);
  assert.equal(rounded.faces.filter((f) => f.surface === "cylinder").length, 4);
  assert.ok(rounded.faces.find((f) => f.id === "p.corner")!.center[1] > 0);
});

test("round and tangent steps leave the outline connected and smooth, on lines and arcs", async () => {
  const outline = path([0, 0]).line([30, 0]).round(3)
    .line([30, 20]).round(4)
    .arc([15, 10], [0, 20]).round(2)
    .line([-5, 25]).forward(5).tangentArc([-12, 30]).round(1)
    .line([-20, 10]).close();
  const { segments } = outline;
  assert.equal(segments.length, 12);
  // Ends as [point, direction]. An arc is stored counter-clockwise, so only the direction's line is compared.
  const ends = segments.map((s) => {
    if (s.t === "line") {
      const d = [s.b[0] - s.a[0], s.b[1] - s.a[1]];
      return [{ p: s.a, d }, { p: s.b, d }];
    }
    if (s.t !== "arc") throw new Error("a path has no full circle segment here");
    return [s.a0, s.a1].map((t) => ({
      p: [s.c[0] + s.r * Math.cos(t), s.c[1] + s.r * Math.sin(t)],
      d: [-Math.sin(t), Math.cos(t)],
    }));
  });
  const parallel = (u: number[], v: number[]) => Math.abs(u[0]! * v[1]! - u[1]! * v[0]!) / (Math.hypot(u[0]!, u[1]!) * Math.hypot(v[0]!, v[1]!)) < 1e-6;
  ends.forEach((own, i) => {
    const next = ends[(i + 1) % ends.length]!;
    const meets = own.flatMap((a) => next.filter((b) => Math.hypot(a.p[0]! - b.p[0]!, a.p[1]! - b.p[1]!) < 1e-9).map((b) => [a, b] as const));
    assert.equal(meets.length, 1, `segment ${i} does not meet the next`);
    // Only the two unrounded joints around the closing line may have a corner.
    const [a, b] = meets[0]!;
    if (i < 10) assert.ok(parallel(a.d, b.d), `joint after segment ${i} has a corner`);
  });
  assert.ok((await facesOf(extrude(outline, 2))).volume > 0);
});

test("a clockwise path, rounded against an arc, builds the right solid", async () => {
  const outline = path([0, 0]).line([0, 20]).line([30, 20]).arc([25, 10], [30, 0], false).round(2).close();
  const { volume, bbox } = await facesOf(extrude(outline, 1));
  assert.ok(volume > 600 && volume < 600 + 150, `${volume}`);
  closeTo(bbox.max[0], 25 + Math.hypot(5, 10));
});

test("outerTangent touches both circles at a right angle to the radius", () => {
  for (const side of ["left", "right"] as const) {
    const [a, b] = outerTangent([0, 0], 5, [20, 3], 2, side);
    const d = [b[0] - a[0], b[1] - a[1]];
    closeTo(Math.hypot(...a), 5);
    closeTo(Math.hypot(b[0] - 20, b[1] - 3), 2);
    closeTo(a[0] * d[0]! + a[1] * d[1]!, 0);
    closeTo((b[0] - 20) * d[0]! + (b[1] - 3) * d[1]!, 0);
    const cross = d[0]! * a[1] - d[1]! * a[0];
    assert.equal(cross > 0, side === "left");
  }
});

test("a revolved path names its walls and its caps", async () => {
  const outline = path([5, 0]).line([10, 0]).named("outer").line([10, 8]).line([5, 8]).close();
  const half = await facesOf(revolve(outline, "y", 180).named("r"));
  const ids = half.faces.map((f) => f.id).sort();
  assert.deepEqual(ids, ["r.end", "r.outer", "r.side[1]", "r.side[2]", "r.side[3]", "r.start"]);
  const full = await facesOf(revolve(outline, "y").named("r"));
  assert.ok(!full.faces.some((f) => f.id === "r.start"));
  assert.ok(full.faces.some((f) => f.id === "r.outer"));
});

test("a path reports bad geometry where it was written", () => {
  assert.throws(() => path([0, 0]).line([10, 0]).arc([10, 5], [10, 9]), /arc end/);
  assert.throws(() => path([0, 0]).line([10, 0]).round(30).line([10, 10]).close(), /does not fit/);
  assert.throws(() => path([0, 0]).line([10, 0]).round(1).forward(5).line([0, 5]).close(), /no corner to round/);
  assert.throws(() => path([0, 0]).line([10, 0]).round(6).line([10, 8]).round(6).line([0, 8]).close(), /overlap|does not fit/);
  assert.throws(() => path([0, 0]).tangentArc([1, 1]), /tangent/);
  assert.throws(() => path([0, 0]).line([5, 0]).tangentArc([9, 0]), /straight ahead/);
  assert.throws(() => path([0, 0]).line([5, 0]).named("top"), /bad segment name/);
});

test("a fillet the kernel refuses is filled, and stops where the wall's outline curves in", async () => {
  // The fillet reaches 3 up the wall, but its side curves in from 2 up.
  const outline = path([-20, 0]).line([20, 0]).line([20, 2])
    .arc([10, 2], [15, 2 + 10 * Math.sin(Math.PI / 3)])
    .line([-15, 2 + 10 * Math.sin(Math.PI / 3)])
    .arc([-10, 2], [-20, 2]).close();
  const wall = extrude(outline, 2).named("wall").rotate("x", 90).translate(0, 2, 0);
  const body = wall.union(box(40, 30, 2).named("floor").translate(0, 0, -2));
  const r = 3;
  const plain = await build(part("P", () => body)());
  const out = await build(part("P", () => body.fillet(r, edges.between("wall.bottom", "floor.top")).named("f"))());
  const m = out.model.parts[0]!;
  assert.ok((await getKernel()).isValid([...out.shapes.values()][0]!));
  assert.ok(m.faces.some((f) => f.name === "f" && f.surface === "cylinder"));
  const added = m.volume - plain.model.parts[0]!.volume;
  const full = (1 - Math.PI / 4) * r ** 2 * 40;
  assert.ok(added > 0.95 * full && added < full, `${added} of ${full}`);
});

test("a refused fillet on a straight convex edge removes the corner, and stops where the outline curves in", async () => {
  // The end wall is 2 tall, so the fillet of 3 on its top edge runs out over the arc above it.
  const outline = path([-20, 0]).line([20, 0]).line([20, 2])
    .arc([10, 2], [15, 2 + 10 * Math.sin(Math.PI / 3)])
    .line([-15, 2 + 10 * Math.sin(Math.PI / 3)])
    .arc([-10, 2], [-20, 2]).close();
  const body = extrude(outline, 30).named("b");
  const r = 3;
  const plain = await facesOf(body);
  const out = await build(part("P", () => body.fillet(r, edges.between("b.side[1]", "b.top")).named("f"))());
  const m = out.model.parts[0]!;
  assert.ok((await getKernel()).isValid([...out.shapes.values()][0]!));
  assert.ok(m.faces.some((f) => f.name === "f" && f.surface === "cylinder"));
  closeTo(plain.volume - m.volume, (1 - Math.PI / 4) * r ** 2 * 2, 1e-3);
  assert.ok(m.faces.some((f) => f.id === "b.top"));
});

test("a refused fillet on a curved convex edge follows the wall, and stops at the cut through it", async () => {
  const body = cylinder(10, 10).named("c").cut(box(4, 12, 4).named("k").translate(9, 0, 8));
  const r = 3;
  const plain = await facesOf(body);
  const out = await build(part("P", () => body.fillet(r, edges.between("c.top", "c.side")).named("f"))());
  const m = out.model.parts[0]!;
  assert.ok((await getKernel()).isValid([...out.shapes.values()][0]!));
  assert.ok(m.faces.some((f) => f.name === "f" && f.surface === "torus"));
  // Pappus: the section's area around its centroid's circle, over the part of the turn the cut leaves.
  const area = (1 - Math.PI / 4) * r ** 2;
  const centroid = 10 - (r * (10 - 3 * Math.PI)) / (12 - 3 * Math.PI);
  const turn = 2 * Math.PI - 2 * Math.asin(0.6);
  const removed = plain.volume - m.volume;
  assert.ok(removed > 0.95 * area * centroid * turn && removed < 1.05 * area * centroid * turn, `${removed}`);
});

test("a broken fillet from the kernel is rebuilt where a curved wall runs off a narrow floor", async () => {
  const body = cylinder(5, 10).named("boss").union(box(40, 6, 2).named("floor").translate(0, 0, -2));
  const out = await build(part("P", () => body.fillet(1, edges.between("boss.side", "floor.top")).named("f"))());
  const m = out.model.parts[0]!;
  assert.ok((await getKernel()).isValid([...out.shapes.values()][0]!));
  assert.ok(m.faces.some((f) => f.name === "f" && f.surface === "torus"));
  assert.ok(m.volume > (await facesOf(body)).volume);
});

const floorOf = (width: number) => box(40, width, 2).named("floor").translate(0, 0, -2);
const wideFloor = floorOf(30);

test("a fillet built along a cone or sphere matches the kernel's where it can build one too", async () => {
  const k = await getKernel();
  const cases = [
    cone(5, 3, 10).named("c").union(wideFloor).fillet(1, edges.between("c.side", "floor.top")),
    cone(10, 6, 10).named("c").fillet(1, edges.between("c.top", "c.side")),
    sphere(5).named("c").translate(0, 0, 2).union(wideFloor).fillet(1, edges.between("c.side", "floor.top")),
  ];
  const kernel = k.filletWithHistory;
  for (const solid of cases) {
    const want = (await facesOf(solid)).volume;
    k.filletWithHistory = () => { throw new Error("refused for the test"); };
    try {
      closeTo((await facesOf(solid)).volume, want, 1e-3);
    } finally {
      k.filletWithHistory = kernel;
    }
  }
});

test("a refused fillet whose edges meet at a corner is mitered as the kernel does it", async () => {
  const k = await getKernel();
  const L = polygon([[0, 0], [40, 0], [40, 20], [20, 20], [20, 40], [0, 40]]);
  const star = polygon(Array.from({ length: 10 }, (_, i) => {
    const a = (i * Math.PI) / 5, r = i % 2 ? 8 : 20;
    return [r * Math.cos(a), r * Math.sin(a)] as [number, number];
  }));
  const floor = box(120, 120, 5).named("floor").translate(0, 0, -5);
  const solids = [
    box(20, 20, 20).named("b").fillet(2, edges.of("b.top")),
    extrude(L, 10).named("b").fillet(2, edges.of("b.top")),
    extrude(star, 10).named("b").union(floor).fillet(1.5, edges.between("b", "floor.top")),
  ];
  const kernel = k.filletWithHistory;
  for (const solid of solids) {
    const volume = async () => (await build(part("F", () => solid)())).model.parts[0]!.volume;
    const want = await volume();
    k.filletWithHistory = () => { throw new Error("refused for the test"); };
    try {
      assert.ok(Math.abs((await volume()) - want) < 1e-4 * want);
    } finally {
      k.filletWithHistory = kernel;
    }
  }
});

test("a refused fillet with three edges at one corner stays an error", async () => {
  const k = await getKernel();
  const solid = box(20, 20, 20).named("b").fillet(2, edges.of("b"));
  const kernel = k.filletWithHistory;
  k.filletWithHistory = () => { throw new Error("refused for the test"); };
  try {
    await assert.rejects(build(part("F", () => solid)()), (e: CadError) => {
      assert.equal(e.code, "OP_FAILED");
      assert.match(e.message, /three or more selected edges meet/);
      return true;
    });
  } finally {
    k.filletWithHistory = kernel;
  }
});

test("a fillet on a cone runs off a narrow floor", async () => {
  // The kernel refuses the widening cone, and fills the narrowing one the wrong way.
  for (const [c, width, flush] of [[cone(3, 5, 10), 5, true], [cone(5, 3, 10), 4, false]] as const) {
    const body = c.named("c").union(floorOf(width));
    const out = await build(part("P", () => body.fillet(1, edges.between("c.side", "floor.top")).named("f"))());
    const m = out.model.parts[0]!;
    assert.ok((await getKernel()).isValid([...out.shapes.values()][0]!));
    const added = m.volume - (await facesOf(body)).volume;
    const ring = (await facesOf(c.named("c").union(wideFloor).fillet(1, edges.between("c.side", "floor.top")))).volume
      - (await facesOf(c.named("c").union(wideFloor))).volume;
    assert.ok(added > 0 && added < ring, `${added} of ${ring}`);
    // In a corner no wider than square, the ends are cut where the floor ends.
    if (!flush) continue;
    const ends = m.faces.filter((f) => f.name === "f" && f.surface === "plane");
    assert.equal(ends.length, 4);
    for (const f of ends) closeTo(Math.abs(f.center[1]), width / 2);
  }
});

const centerIs = (f: { center: Vec3 }, want: Vec3) => f.center.forEach((v, i) => closeTo(v, want[i]!));

test("a sketch on a face sits on it, and follows the solid's size", async () => {
  const on = (height: number) => {
    const base = box(40, 20, height).named("base");
    return base.union(extrude(circle(3), 10, onFace(base, "base.top", { at: [5, 0] })).named("post"));
  };
  for (const height of [5, 8]) {
    const post = (await facesOf(on(height))).faces.find((f) => f.id === "post.top")!;
    centerIs(post, [5, 0, height + 10]);
  }
});

test("a sketch points out of its face on any side, and a negative height cuts in", async () => {
  const base = box(40, 20, 5).named("base");
  const out = await facesOf(extrude(circle(1), 3, onFace(base, "base.right")).named("p"));
  centerIs(out.faces.find((f) => f.id === "p.top")!, [23, 0, 2.5]);
  const under = await facesOf(extrude(circle(1), 3, onFace(base.mirror("z"), "base.top")).named("p"));
  centerIs(under.faces.find((f) => f.id === "p.top")!, [0, 0, -8]);
  const pocket = await facesOf(base.cut(extrude(rect(10, 10), -2, onFace(base, "base.top")).named("pocket")));
  closeTo(pocket.volume, 40 * 20 * 5 - 200);
});

test("primitives stand on a plane or face, keeping their face names; rects take a center", async () => {
  const box1 = await facesOf(box(10, 10, 4, plane([5, 0, 0], "x")).named("b"));
  centerIs(box1.faces.find((f) => f.id === "b.top")!, [9, 0, 0]);
  const base = box(40, 20, 5).named("base");
  const peg = await facesOf(base.union(cylinder(2, 6, onFace(base, "base.top", { at: [10, 0] })).named("peg")));
  centerIs(peg.faces.find((f) => f.id === "peg.top")!, [10, 0, 11]);
  const ball = await facesOf(sphere(1, plane([3, 4, 5])).named("s"));
  centerIs(ball.faces.find((f) => f.id.startsWith("s"))!, [3, 4, 5]);
  const r = await facesOf(extrude(rect(4, 2, [10, 5]), 1).named("r"));
  centerIs(r.faces.find((f) => f.id === "r.top")!, [10, 5, 1]);
  const rr = await facesOf(extrude(roundedRect(4, 2, 0.5, [-10, 5]), 1).named("rr"));
  centerIs(rr.faces.find((f) => f.id === "rr.top")!, [-10, 5, 1]);
});

test("a hole in a face does not move a sketch on it", async () => {
  const holed = box(40, 20, 5).named("base").cut(cylinder(2, 10).named("bore").translate(10, 0, -1));
  const p = await facesOf(extrude(circle(1), 3, onFace(holed, "base.top")).named("p"));
  centerIs(p.faces.find((f) => f.id === "p.top")!, [0, 0, 8]);
});

test("a sketch needs one flat face", async () => {
  const fails = (s: ReturnType<typeof box>, code: string, hint: RegExp) =>
    assert.rejects(build(part("P", () => s)()), (e: CadError) => {
      assert.equal(e.code, code);
      assert.match(e.hint!, hint);
      return true;
    });
  const split = box(40, 20, 5).named("base").cut(box(5, 30, 10).named("slot"));
  await fails(extrude(circle(1), 3, onFace(split, "base.top")), "AMBIGUOUS_FACE", /base\.top~1, base\.top~2/);
  await fails(extrude(circle(1), 3, onFace(split, "nope")), "EMPTY_SELECTION", /base\.top/);
  await fails(extrude(circle(1), 3, onFace(cylinder(5, 5).named("c"), "c.side")), "FACE_NOT_FLAT", /flat/);
  await facesOf(extrude(circle(1), 3, onFace(split, "base.top~1")));
  const piece = await facesOf(extrude(circle(1), 3, onFace(split, "base.top~2")).named("p"));
  assert.equal(Math.abs(piece.faces.find((f) => f.id === "p.top")!.center[0]), 11.25);
});

test("a sweep starts on its spine, miters corners, and names its walls", async () => {
  const m = await facesOf(sweep(rect(4, 2), spine([0, 0, 0]).line([0, 0, 20]).line([0, 20, 20])).named("s"));
  closeTo(m.volume, 8 * 40);
  centerIs(m.faces.find((f) => f.id === "s.start")!, [0, 0, 0]);
  centerIs(m.faces.find((f) => f.id === "s.end")!, [0, 20, 20]);
  assert.ok(m.faces.some((f) => f.id === "s.side[0]") && m.faces.some((f) => f.id === "s.side[0]~2"));

  const named = path([-1, -1]).line([1, -1]).named("floor").line([1, 1]).line([-1, 1]).close();
  const along = await facesOf(sweep(named, spine([5, 5, 5]).line([25, 5, 5]), { x: "y" }).named("s"));
  centerIs(along.faces.find((f) => f.id === "s.start")!, [5, 5, 5]);
  assert.ok(along.faces.some((f) => f.id === "s.floor"));
});

test("a sweep follows arcs and splines, tangent to what came before", async () => {
  const arc = await facesOf(sweep(circle(1), spine([0, 0, 0]).line([0, 0, 20]).tangentArc([0, 10, 30])).named("s"));
  centerIs(arc.faces.find((f) => f.id === "s.end")!, [0, 10, 30]);
  const curve = await facesOf(sweep(rect(2, 2), spine([0, 0, 0]).spline([[10, 5, 5], [20, 0, 10]])).named("s"));
  centerIs(curve.faces.find((f) => f.id === "s.end")!, [20, 0, 10]);
});

test("a sweep along a helix keeps its section, either way around", async () => {
  const length = 4 * Math.hypot(2 * Math.PI * 10, 5);
  const square = await facesOf(sweep(rect(2, 2), helix(10, 5, 20)).named("h"));
  closeTo(square.volume / (4 * length), 1, 1e-3);
  const right = await facesOf(sweep(circle(1), helix(10, 5, 20)).named("h"));
  const left = await facesOf(sweep(circle(1), helix(10, 5, 20, { left: true })).named("h"));
  closeTo(left.volume, right.volume, 1e-3);
});

test("a sweep that cannot make a solid says so", async () => {
  const tight = sweep(rect(30, 30), spine([0, 0, 0]).line([0, 0, 10]).arc([0, 2, 12], [0, 4, 10]));
  await assert.rejects(build(part("P", () => tight)()), (e: CadError) => e.code === "BAD_SHAPE");
});

test("a loft blends sections on planes and faces, and names walls from the first", async () => {
  const frustum = await facesOf(loft([
    { profile: rect(20, 20), on: plane([0, 0, 0]) },
    { profile: rect(10, 10), on: plane([0, 0, 30]) },
  ]).named("l"));
  closeTo(frustum.volume, 7000);
  assert.deepEqual(frustum.faces.map((f) => f.id).sort(), ["l.end", "l.side[0]", "l.side[1]", "l.side[2]", "l.side[3]", "l.start"]);

  const base = box(40, 20, 5).named("base");
  const mixed = await facesOf(loft([
    { profile: rect(10, 10), on: onFace(base, "base.top") },
    { profile: circle(2), on: plane([0, 0, 20]) },
  ]).named("l"));
  centerIs(mixed.faces.find((f) => f.id === "l.start")!, [0, 0, 5]);
  centerIs(mixed.faces.find((f) => f.id === "l.end")!, [0, 0, 20]);

  const three = (ruled: boolean) => loft([
    { profile: rect(20, 20), on: plane([0, 0, 0]) },
    { profile: rect(30, 30), on: plane([0, 0, 15]) },
    { profile: rect(10, 10), on: plane([0, 0, 30]) },
  ], { ruled }).named("l");
  closeTo((await facesOf(three(true))).volume, 16000, 1e-3);
  assert.ok((await facesOf(three(false))).volume > 16000);
  assert.throws(() => loft([{ profile: rect(1, 1), on: plane([0, 0, 0]) }]), /at least 2/);
});

test("a fillet still fails when its radius fits nowhere along the edge", async () => {
  const roundOuter = extrude(path([0, 0]).line([10, 0]).line([10, 10]).line([0, 10]).close(), 5).named("b")
    .fillet(20, edges.between("b.side[0]", "b.top"));
  await assert.rejects(build(part("P", () => roundOuter)()), (e: CadError) => e.code === "OP_FAILED");
});

test("creating a folder fails, not spins, when the working directory is gone", () => {
  const fsModule = new URL("../src/fs.ts", import.meta.url).href;
  const dir = mkdtempSync(join(tmpdir(), "vibecad-gone-"));
  const script = `
    import { rmdirSync } from "node:fs";
    import { ensureDir } from ${JSON.stringify(fsModule)};
    process.cwd();
    rmdirSync(${JSON.stringify(dir)});
    try { ensureDir(".vibecad/preview"); console.log("created"); } catch (e) { console.log(e.code); }`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { cwd: dir, encoding: "utf8", timeout: 20_000 });
  assert.match(out, /NO_WORKING_DIR|ENOENT/);
});

test("a sketch on a plane sweeps along its normal, keeping sketch axes and face names", async () => {
  // A 10 by 4 rectangle on a plane through x = 5 facing +X, with the sketch's x along world Y.
  const on = plane([5, 0, 0], "x", "y");
  const m = await facesOf(extrude(rect(10, 4), 3, on).named("p"));
  assert.deepEqual(m.bbox.min, [5, -5, -2]);
  assert.deepEqual(m.bbox.max, [8, 5, 2]);
  closeTo(m.faces.find((f) => f.id === "p.bottom")!.center[0], 5);
  closeTo(m.faces.find((f) => f.id === "p.top")!.center[0], 8);
  // side[0] is the sketch's -y edge, and the sketch's y is z cross x, here world Z.
  closeTo(m.faces.find((f) => f.id === "p.side[0]")!.center[2], -2);

  const tilted = await facesOf(extrude(circle(2), 10, plane([1, 2, 3], [1, 1, 0])).named("c"));
  closeTo(tilted.volume, Math.PI * 4 * 10);
  const end = 10 / Math.SQRT2;
  tilted.faces.find((f) => f.id === "c.top")!.center.forEach((v, i) => closeTo(v, [1 + end, 2 + end, 3][i]!));
});

test("a revolve on a plane turns about the sketch's axis", async () => {
  const ring = polygon([[5, 0], [7, 0], [7, 2], [5, 2]]);
  const m = await facesOf(revolve(ring, "y", 360, plane([0, 0, 10], "x", "y")).named("r"));
  // The sketch's y axis is world Z here, so the ring turns about Z and stays 2 tall, starting at the plane.
  closeTo(m.bbox.size[2], 2);
  closeTo(m.bbox.min[2], 10);
  closeTo(m.bbox.size[0], 14);
});

test("a bad plane stops at the call", () => {
  assert.throws(() => plane([0, 0, 0], [0, 0, 0]), /no direction/);
  assert.throws(() => plane([0, 0, 0], "z", [0, 0, 2]), /parallel/);
});

test("offset grows outward and shrinks inward whichever way the outline runs, keeping names and corners", async () => {
  const points: Array<[number, number]> = [[0, 0], [10, 0], [10, 10], [0, 10]];
  for (const pts of [points, [...points].reverse()]) {
    const grown = await facesOf(extrude(offset(polygon(pts), 1), 1).named("p"));
    closeTo(grown.volume, 144);
    assert.equal(grown.faces.length, 6);
    closeTo((await facesOf(extrude(offset(polygon(pts), -1), 1))).volume, 64);
  }
  const outline = path([0, 0]).line([20, 0]).named("floor").arc([20, 5], [20, 10]).named("nose").line([0, 10]).close();
  const { faces, volume } = await facesOf(extrude(offset(outline, 2), 3).named("p"));
  const at = (id: string) => faces.find((f) => f.id === id)!;
  closeTo(at("p.floor").center[1], -2);
  assert.equal(at("p.nose").surface, "cylinder");
  assert.ok(at("p.nose").center[0] > 20);
  closeTo(at("p.side[2]").center[1], 12);
  assert.equal(at("p.side[3]").surface, "plane");
  assert.ok(volume > 3 * 200);
});

test("offsets chain, make a wall with a cut, and refuse to use up or split an outline", async () => {
  const twice = await facesOf(extrude(offset(offset(rect(10, 10), 1), 2), 1));
  closeTo(twice.volume, 256);
  const wall = extrude(roundedRect(30, 20, 4), 5).named("o").cut(extrude(offset(roundedRect(30, 20, 4), -2), 7).named("i").translate(0, 0, -1));
  const out = await build(part("P", () => wall)());
  assert.ok((await getKernel()).isValid([...out.shapes.values()][0]!));
  const eats = (d: number, p = rect(10, 10)) => build(part("P", () => extrude(offset(p, d), 1))());
  await assert.rejects(eats(-6), (e: CadError) => e.code === "BAD_OFFSET");
  const dumbbell = polygon([[0, 0], [10, 0], [10, 4], [20, 4], [20, 0], [30, 0], [30, 10], [20, 10], [20, 6], [10, 6], [10, 10], [0, 10]]);
  await assert.rejects(eats(-3, dumbbell), (e: CadError) => e.code === "BAD_OFFSET");
  assert.throws(() => offset(rect(1, 1), 0), /non-zero/);
});

test("a projected spline outline offsets inward past its tight bends and shallow notches", async () => {
  // A subdivided skin's top edge seen from above: long splines, convex bends of 2.4 mm, and notches 2-3 mm deep.
  const slab = () => importStep("fixtures/notched-outline.step").named("slab").union(box(300, 300, 1).named("cap").translate(0, 0, 1));
  const inset = (d: number) => facesOf(extrude(offset(project(onEdge(slab(), edges.of("slab").of("cap"))), -d), 1).named("in"));
  // Areas of outlines checked within 0.001 mm of d, at 3 mm also against the kernel's own Arc offset.
  for (const [d, area] of [[3, 23359.585], [5, 22268.05], [8, 20682.19]] as const) {
    const m = await inset(d);
    closeTo(m.faces.find((f) => f.id === "in.bottom")!.area, area, 0.5);
    assert.ok(m.faces.length < 20, `${m.faces.length} faces at ${d}`);
  }
});

test("a sketch's outlines split it into profiles, picked by the loops they lie inside or by a point", async () => {
  const sk = sketch({ a: circle(2), b: circle(2, [2, 0]), hole: circle(0.5, [-1, 0]) });
  const lens = await facesOf(extrude(sk.profile("b&a"), 1).named("e"));
  // Circles of radius r = 2 with centers d = 2 apart overlap in 2 r^2 acos(d / 2r) - (d / 2) sqrt(4 r^2 - d^2).
  const lensArea = 8 * Math.acos(0.5) - Math.sqrt(12);
  closeTo(lens.volume, lensArea, 1e-3);
  assert.deepEqual(lens.faces.map((f) => f.id).sort(), ["e.a", "e.b", "e.bottom", "e.top"]);
  // Neighbors picked together are one face; the hole is left out, and a point picks it alone.
  const both = await facesOf(extrude(sk.profile("a", "a&b"), 1));
  closeTo(both.volume, 4 * Math.PI - Math.PI / 4, 1e-3);
  closeTo((await facesOf(extrude(sk.at([-1, 0]), 1))).volume, Math.PI / 4, 1e-3);
  closeTo((await facesOf(extrude(sk.all(), 1))).volume, 2 * 4 * Math.PI - lensArea, 1e-3);
  // Arrays are numbered; an outline of several segments names its walls under its own name.
  const plate = sketch({ outer: rect(20, 10), bore: [circle(1, [-5, 0]), circle(1, [5, 0])] });
  const holed = await facesOf(extrude(plate.profile("outer"), 1).named("p"));
  closeTo(holed.volume, 200 - 2 * Math.PI, 1e-3);
  assert.ok(["p.bore[0]", "p.bore[1]", "p.outer.side[0]"].every((id) => holed.faces.some((f) => f.id === id)));
  await assert.rejects(build(part("P", () => extrude(sk.profile("b&hole"), 1))()), (e: CadError) => /no profile "b&hole"/.test(e.message) && e.hint!.includes("a&b, a&hole, b"));
  assert.throws(() => sweep(sk.all(), spine([0, 0, 0]).line([0, 0, 5])), /one outline/);
});

test("a spline passes through its points, names its wall, and hands its tangent to the next step", async () => {
  const k = await getKernel();
  const through: Array<[number, number]> = [[5, 3], [10, 2], [15, 6]];
  const outline = path([0, 0]).spline(through).named("curve").forward(5).line([20, -5]).line([0, -5]).close();
  const seg = outline.segments[0]!;
  assert.equal(seg.t, "spline");
  if (seg.t !== "spline") return;
  // The line after the spline continues along its end tangent.
  const line = outline.segments[1]!;
  if (line.t !== "line") throw new Error("expected a line");
  const d = [line.b[0] - line.a[0], line.b[1] - line.a[1]];
  closeTo(d[0]! * seg.end[1] - d[1]! * seg.end[0], 0);

  const out = await build(part("P", () => extrude(outline, 2).named("p"))());
  const m = out.model.parts[0]!;
  const curve = m.faces.find((f) => f.id === "p.curve")!;
  assert.equal(curve.surface, "extrusion");
  for (const [x, y] of through) {
    const shape = [...out.shapes.values()][0]!;
    closeTo(k.distanceBetween(shape, k.makeVertex(x, y, 1)), 0, 1e-5);
  }
  assert.ok(k.isValid([...out.shapes.values()][0]!));
});

test("a spline honors given tangents, and tangentSpline leaves the last segment smoothly", () => {
  const given = path([0, 0]).spline([[10, 0]], { start: [0, 2], end: [0, -3] }).close().segments[0]!;
  if (given.t !== "spline") throw new Error("expected a spline");
  assert.deepEqual(given.start, [0, 1]);
  assert.deepEqual(given.end, [0, -1]);
  const smooth = path([0, 0]).line([5, 0]).tangentSpline([[8, 2], [12, 6]]).close().segments[1]!;
  if (smooth.t !== "spline") throw new Error("expected a spline");
  assert.deepEqual(smooth.start, [1, 0]);
});

test("a spline through mirrored points is mirrored, with no bulge at its end", async () => {
  // OCCT's own interpolation scales the end tangent from the first points, which breaks this symmetry.
  const arch = path([-40, 0]).spline([[-30, 25], [-10, 31], [10, 31], [30, 25], [40, 0]], { start: [0, 1], end: [0, -1] }).line([-40, 0]).close();
  const k = await getKernel();
  const solid = [...(await build(part("Arch", () => ({ solid: extrude(arch, 1) }))())).shapes.values()][0]!;
  const spline = k.getSubShapes(solid, "edge").find((e) => k.curveData(e).kind === "bspline" && k.getBoundingBox(e).zmax < 0.5)!;
  const r = k.curveParameters(spline);
  for (let i = 0; i <= 20; i++) {
    const p = k.curvePointAtParam(spline, r.first + ((r.last - r.first) * i) / 20);
    assert.ok(k.distanceBetween(k.makeVertex(-p.x, p.y, p.z), spline) < 1e-6, `mirror of point ${i} is off the curve`);
  }
});

test("a closed spline is symmetric, and the same whichever point comes first", async () => {
  // OCCT's periodic interpolation doubles the knot at the first point, which breaks both.
  const pts: [number, number][] = [[0, 72], [60, 40], [80, -6], [50, -80], [0, -105], [-50, -80], [-80, -6], [-60, 40]];
  const k = await getKernel();
  const curve = async (from: number) => {
    const solid = [...(await build(part("Blob", () => ({ solid: extrude(closedSpline([...pts.slice(from), ...pts.slice(0, from)]), 1) }))())).shapes.values()][0]!;
    return k.getSubShapes(solid, "edge").find((e) => k.curveData(e).kind === "bspline" && k.getBoundingBox(e).zmax < 0.5)!;
  };
  const a = await curve(0), b = await curve(3), r = k.curveParameters(a);
  for (let i = 0; i < 40; i++) {
    const p = k.curvePointAtParam(a, r.first + ((r.last - r.first) * i) / 40);
    assert.ok(k.distanceBetween(k.makeVertex(-p.x, p.y, p.z), a) < 1e-6, `mirror of point ${i} is off the curve`);
    assert.ok(k.distanceBetween(k.makeVertex(p.x, p.y, p.z), b) < 1e-6, `point ${i} moves with the first point`);
  }
});

test("a closed spline and its offset build a smooth solid with one named wall", async () => {
  const blob = closedSpline([[10, 0], [0, 7], [-10, 0], [0, -7]]);
  const m = await facesOf(extrude(blob, 2).named("b"));
  assert.deepEqual(m.faces.map((f) => f.id).sort(), ["b.bottom", "b.side", "b.top"]);
  const grown = await facesOf(extrude(offset(blob, 1), 2).named("b"));
  assert.ok(grown.volume > m.volume);
  assert.ok(grown.faces.every((f) => f.name.startsWith("b.")));
});

test("a rail revolve follows its rail, and on a circle matches a revolve", async () => {
  const dome = path([0, 0]).line([30, 0]).named("rim").spline([[24, 12], [0, 20]], { start: [0, 1], end: [-1, 0] }).named("skin").close();
  const round = await facesOf(railRevolve(dome, circle(30)).named("d"));
  closeTo(round.volume, (await facesOf(revolve(dome, "y"))).volume, 0.05);
  assert.deepEqual(round.faces.map((f) => f.id).sort(), ["d.rim", "d.skin"]);
  const rail = closedSpline([[30, 0], [0, 25], [-28, 0], [0, -25]]);
  const egg = await facesOf(railRevolve(dome, rail).named("d"));
  const top = (await facesOf(extrude(rail, 1))).bbox;
  [0, 1].forEach((i) => (closeTo(egg.bbox.min[i]!, top.min[i]!), closeTo(egg.bbox.max[i]!, top.max[i]!)));
  closeTo(egg.bbox.max[2], 20);
  // A ring with no axis segment, one edge around one edge.
  const ring = await facesOf(railRevolve(circle(3, [27, 0]), circle(30)));
  closeTo(ring.volume, Math.PI * 9 * 2 * Math.PI * 27, 1e-3);
  // The point on the rail follows it, so a section may reach past the rail.
  const flare = path([0, 0]).line([30, 0]).line([34, 10]).line([0, 10]).close();
  closeTo((await facesOf(railRevolve(flare, circle(30)))).volume, (await facesOf(revolve(flare, "y"))).volume, 0.05);
  const fail = (f: () => ReturnType<typeof box>) => build(part("P", f)());
  await assert.rejects(fail(() => railRevolve(rect(10, 10), circle(30))), (e: CadError) => e.code === "BAD_PROFILE");
  // A section drawn in fractions of the rail is not on it.
  await assert.rejects(fail(() => railRevolve(path([0, 0]).line([1, 0]).line([0, 1]).close(), circle(30))), (e: CadError) => e.code === "BAD_PROFILE" && /\[30, 0\]/.test(e.hint ?? ""));
  await assert.rejects(fail(() => railRevolve(dome, circle(5, [50, 0]))), (e: CadError) => e.code === "BAD_RAIL");
});

// A thickened surface's far side is fitted within 0.001 mm, so a volume can be off by half that over the area.
const FAR_SIDE = 1;

test("a rail revolve surface thickens evenly around any rail, with named skins and walls", async () => {
  const names = (m: { faces: Array<{ name: string }> }) => [...new Set(m.faces.map((f) => f.name))].sort();
  // Upright on a circle it is a pipe. Drawn upward, its normal faces out.
  const pipe = railRevolveSurface(path([30, 0]).line([30, 10]).open(), circle(30));
  const out = await facesOf(thicken(pipe, 1).named("t"));
  closeTo(out.volume, Math.PI * (31 ** 2 - 30 ** 2) * 10, FAR_SIDE);
  assert.deepEqual(names(out), ["t.bottom", "t.end", "t.start", "t.top"]);
  for (const f of out.faces) if (f.name === "t.start" || f.name === "t.end") closeTo(f.center[2], f.name === "t.start" ? 0 : 10);
  closeTo((await facesOf(thicken(pipe, -1))).volume, Math.PI * (30 ** 2 - 29 ** 2) * 10, FAR_SIDE);
  const down = railRevolveSurface(path([30, 10]).line([30, 0]).open(), circle(30));
  closeTo((await facesOf(thicken(down, 1))).volume, Math.PI * (30 ** 2 - 29 ** 2) * 10, FAR_SIDE);
  // An arc drawn clockwise runs the same way as its path.
  const bulge = railRevolveSurface(path([30, 0]).arc([20, 5], [30, 10]).open(), circle(30));
  const pinch = railRevolveSurface(path([30, 0]).arc([40, 5], [30, 10], false).open(), circle(30));
  for (const s of [bulge, pinch]) {
    const [grown, shrunk] = [(await facesOf(thicken(s, 1))).bbox.max[0], (await facesOf(thicken(s, -1))).bbox.max[0]];
    assert.ok(grown > shrunk + 0.5, `${grown} > ${shrunk}`);
  }
  // A dome closes on the axis, so it has no wall at its end. The rails are a spline, then lines and arcs.
  const rails = [closedSpline([[30, 0], [0, 25], [-28, 0], [0, -25]]), roundedRect(60, 60, 8)];
  for (const rail of rails) {
    const dome = railRevolveSurface(path([30, 0]).spline([[24, 12], [0, 20]], { start: [0, 1], end: [-1, 0] }).open(), rail);
    const up = await facesOf(thicken(dome, 1).named("d"));
    assert.deepEqual(names(up), ["d.bottom", "d.start", "d.top"]);
    closeTo(up.bbox.max[2], 21, 1e-3);
    const area = up.faces.filter((f) => f.name === "d.bottom").reduce((t, f) => t + f.area, 0);
    const under = await facesOf(thicken(dome, -1));
    // Growing and shrinking even out, up to the surface's total curvature.
    closeTo((up.volume + under.volume) / (2 * area), 1, 0.003);
  }
  // A wall, a rounded corner and a flat lid, with each side's skins named after them.
  const section = path([30, 0]).line([30, 10]).named("wall").round(3).named("bend").line([0, 10]).named("lid").open();
  const cup = railRevolveSurface(section, circle(30));
  for (const t of [1, -1]) {
    const made = await facesOf(thicken(cup, t).named("c"));
    assert.deepEqual(names(made), ["c.bottom.bend", "c.bottom.lid", "c.bottom.wall", "c.start", "c.top.bend", "c.top.lid", "c.top.wall"]);
    closeTo(made.bbox.max[2], t > 0 ? 11 : 10, 1e-3);
  }
  const ring = path([30, 0]).line([30, 10]).round(3).line([20, 10]).open();
  for (const t of [1, -1]) {
    const made = await facesOf(thicken(railRevolveSurface(ring, roundedRect(60, 60, 8)), t).named("r"));
    assert.deepEqual(names(made), [0, 1, 2].map((i) => `r.bottom[${i}]`).concat("r.end", "r.start", [0, 1, 2].map((i) => `r.top[${i}]`) as never[]).sort());
  }
});

test("a thickened spline is one face however many points it has, and its volume is right", async () => {
  const k = await getKernel();
  const meshVolume = (out: Awaited<ReturnType<typeof build>>) => {
    const { positions: p, indices } = k.meshShape(out.shapes.get("")!, { linearDeflection: 0.01, angularDeflection: 0.1 });
    let sum = 0;
    for (let i = 0; i < indices.length; i += 3) {
      const [a, b, c] = [0, 1, 2].map((j) => [...p.subarray(3 * indices[i + j]!, 3 * indices[i + j]! + 3)]) as [number[], number[], number[]];
      sum += (a[0]! * (b[1]! * c[2]! - b[2]! * c[1]!) - a[1]! * (b[0]! * c[2]! - b[2]! * c[0]!) + a[2]! * (b[0]! * c[1]! - b[1]! * c[0]!)) / 6;
    }
    return sum;
  };
  const rail = closedSpline(Array.from({ length: 20 }, (_, i): [number, number] => {
    const a = (i * Math.PI) / 10;
    return [30 * Math.cos(a), 24 * Math.sin(a)];
  }));
  const section = path([30, 0]).spline([[28, 8], [15, 15]], { start: [0, 1], end: [-1, 0] }).named("shoulder").line([0, 15]).named("crown").open();
  for (const t of [1, -1]) {
    const out = await build(part("P", () => thicken(railRevolveSurface(section, rail), t).named("s"))());
    const { faces, volume } = out.model.parts[0]!;
    assert.deepEqual(faces.map((f) => f.id).sort(), ["s.bottom.crown", "s.bottom.shoulder", "s.start", "s.top.crown", "s.top.shoulder"]);
    assert.deepEqual(faces.filter((f) => f.name.endsWith("crown")).map((f) => f.surface), ["plane", "plane"]);
    assert.ok(faces.every((f) => f.surface !== "offset"));
    closeTo(volume / meshVolume(out), 1, 2e-3);
  }
  // A net of many spans is measured right too.
  const net = Array.from({ length: 8 }, (_, i) => Array.from({ length: 8 }, (_, j): Vec3 => [(i * 80) / 7, (j * 80) / 7, 8 * Math.sin(i * 1.3) * Math.cos(j * 1.1)]));
  const wavy = await build(part("W", () => thicken(surface(net), 1).named("w"))());
  closeTo(wavy.model.parts[0]!.volume / meshVolume(wavy), 1, 2e-3);
  assert.deepEqual(wavy.model.parts[0]!.faces.map((f) => f.id).sort(), ["w.bottom", "w.top", "w.u0", "w.u1", "w.v0", "w.v1"]);
});

test("only a smooth surface thickens", async () => {
  const bends = (degrees: number, at: string) => (e: CadError) =>
    e.code === "BAD_SURFACE" && e.message.includes(`bends ${degrees} degrees at `) && e.message.endsWith(at);
  const thick = (s: Parameters<typeof thicken>[0], t = 1) => build(part("P", () => thicken(s, t))());
  const upright = path([30, 0]).line([30, 10]);
  // A section corner, on either side and on any rail, though some of these would pass the kernel. It bends more
  // where the rail reaches farther, as at a rounded square's corners.
  const corner = path([30, 0]).line([30, 10]).line([20, 20]).open();
  for (const [rail, degrees] of [[circle(30), 45], [roundedRect(60, 60, 8), 52.39]] as const) {
    for (const t of [1, -1]) await assert.rejects(thick(railRevolveSurface(corner, rail), t), bends(degrees, ", 10]"));
  }
  // A rail corner, and a tip on the axis, also away from the origin.
  await assert.rejects(thick(railRevolveSurface(upright.open(), rect(60, 60))), (e: CadError) => e.code === "BAD_SURFACE" && /bends 90 degrees/.test(e.message));
  // A rail of one spline that comes back to its start at a corner, so its faces meet themselves there.
  const drop = path([30, 0]).spline([[0, 20], [-20, 0], [0, -20], [30, 0]], { start: [-1, 1], end: [1, 1] }).close();
  await assert.rejects(thick(railRevolveSurface(upright.open(), drop)), bends(90, "]"));
  const cone = path([30, 0]).line([0, 30]).open();
  await assert.rejects(thick(railRevolveSurface(cone, circle(30))), bends(45, "[0, 0, 30]"));
  await assert.rejects(thick(railRevolveSurface(cone, circle(30), plane([5, 0, 0], "x"))), bends(45, "[35, 0, 0]"));
  // A net of degree 1 is creased where it bends, and not where it is flat. A creased surface can still be shown.
  const roof = (z: number, degree: number) => surface([[[0, 0, 0], [0, 10, 0]], [[10, 0, z], [10, 10, z]], [[20, 0, 0], [20, 10, 0]]], { degree: [degree, 1] });
  await assert.rejects(thick(roof(10, 1)), bends(90, ", 10]"));
  await thick(roof(2, 2));
  await build(part("Shown", () => ({ surfaces: { roof: roof(10, 1), sharp: railRevolveSurface(corner, circle(30)) } }))());
  // Up to 0.1 degree counts as smooth.
  const slight = (degrees: number) => railRevolveSurface(path([30, 0]).line([30, 10]).line([30 - 10 * Math.tan((degrees * Math.PI) / 180), 20]).open(), circle(30));
  await assert.rejects(thick(slight(0.12)), bends(0.12, ", 10]"));
  await thick(slight(0.08));
});

test("a rail revolve surface follows its plane or face, shows as a sheet, and splits", async () => {
  const dome = path([30, 0]).spline([[24, 12], [0, 20]], { start: [0.3, 1], end: [-1, 0] });
  const section = path([30, 0]).spline([[18, 14], [0, 20]], { start: [-1, 1], end: [-1, 0] }).open();
  const base = box(100, 100, 5).named("base");
  const on = onFace(base, "base.top", { x: "x" });
  const cap = railRevolveSurface(section, circle(30), on).named("cap");
  const solid = await facesOf(thicken(cap, 1).named("t"));
  closeTo(solid.bbox.max[2], 26, 1e-3);
  assert.deepEqual([...new Set(solid.faces.map((f) => f.name))].sort(), ["t.bottom", "t.start", "t.top"]);
  const side = await facesOf(thicken(railRevolveSurface(section, circle(30), plane([0, 0, 0], "x")), 1).named("t"));
  closeTo(side.bbox.max[0], 21, 1e-3);
  assert.deepEqual([...new Set(side.faces.map((f) => f.name))].sort(), ["t.bottom", "t.start", "t.top"]);

  const out = await build(part("Sheet", () => ({ surfaces: { cap } }))());
  const info = out.model.parts[0]!.surfaces[0]!;
  assert.deepEqual([info.name, info.shown, info.net], ["cap", true, undefined]);
  assert.equal(out.meshes[0]!.sheets!.length, 1);
  assert.ok(out.meshes[0]!.sheets![0]!.edges.length > 0);
  closeTo(out.model.parts[0]!.bbox.max[2], 25, 1e-3);
  // In an assembly the sheet moves with its part.
  const Held = part("Held", () => ({ solid: base, surfaces: { cap }, ports: { top: port([0, 0, 25]) } }));
  const Post = part("Post", () => ({ solid: box(1, 1, 1), ports: { at: port([0, 0, 100], [0, 0, -1]) } }));
  const placed = await build(assembly("A", () => {
    const post = Post(), held = Held();
    return { parts: { post, held }, mates: [mate(post.port("at"), held.port("top"))] };
  })());
  const i = placed.model.parts.findIndex((p) => p.path === "held");
  const z = placed.meshes[i]!.sheets![0]!.positions.filter((_, j) => j % 3 === 2);
  closeTo(Math.max(...z), 100, 1e-3);

  // The block is inside the rail, so the dome covers it.
  const low = railRevolveSurface(section, circle(30));
  const block = box(20, 20, 30).named("block");
  const below = await facesOf(block.split(low).named("roof")), above = await facesOf(block.split(low, { keep: "above" }).named("roof"));
  closeTo(below.volume + above.volume, 12000, 1e-2);
  closeTo(below.bbox.max[2], 20, 1e-3);
  assert.ok(below.faces.some((f) => f.name === "roof"));
  const fail = (f: () => ReturnType<typeof box>) => build(part("P", f)());
  const code = (c: string, text: RegExp) => (e: CadError) => e.code === c && text.test(e.message);
  await assert.rejects(fail(() => box(100, 100, 30).split(low)), code("BAD_SURFACE", /reach past/));
  const pipe = railRevolveSurface(path([30, 0]).line([30, 10]).open(), circle(30));
  await assert.rejects(fail(() => block.split(pipe)), code("BAD_SURFACE", /cross it once/));
  await assert.rejects(fail(() => block.split(railRevolveSurface(path([30, 0]).line([30, 10]).line([0, 10]).open(), circle(30)))), code("BAD_SURFACE", /cross it once/));

  await assert.rejects(fail(() => thicken(railRevolveSurface(path([20, 0]).line([20, 10]).open(), circle(30)), 1)), code("BAD_PROFILE", /touch the rail/));
  // An extrude down from above stops at the dome, or a set depth under it, so cutting it pockets the dome evenly.
  const shell = thicken(low, -3).named("shell");
  const sq = rect(10, 10), above20 = plane([0, 0, 40], [0, 0, -1]);
  const pocket = await facesOf(extrude(sq, 50, above20, { upTo: low, offset: -1 }).named("p"));
  closeTo(pocket.bbox.min[2], 20 - 1 - 0.6, 0.6);
  assert.deepEqual([...new Set(pocket.faces.map((f) => f.name))].sort(), ["p.bottom", "p.side[0]", "p.side[1]", "p.side[2]", "p.side[3]", "p.top"]);
  const flush = await facesOf(extrude(sq, 50, above20, { upTo: low }));
  const deeper = await facesOf(extrude(sq, 50, above20, { upTo: low, offset: -1 }));
  closeTo(deeper.volume - flush.volume, 100, 2);
  const cut = await facesOf(shell.cut(extrude(sq, 50, above20, { upTo: low, offset: -1 }).named("groove")));
  closeTo((await facesOf(shell)).volume - cut.volume, deeper.volume - flush.volume, 1e-2);
  await assert.rejects(fail(() => extrude(sq, 10, above20, { upTo: low })), code("BAD_SURFACE", /stops short/));
  // The surface must stop the whole profile: past the dome's edge nothing would stop it.
  const misses = code("BAD_SURFACE", /does not stop the whole profile/);
  await assert.rejects(fail(() => extrude(rect(100, 100), 50, above20, { upTo: low })), misses);
  await assert.rejects(fail(() => extrude(sq, 5, plane([0, 0, -1], [0, 0, -1]), { upTo: low })), code("BAD_SURFACE", /no part/));
  // Where a surface falls toward its edge, its skin moved deeper ends short of it, so a profile out to the edge is not
  // stopped there either.
  const falls = railRevolveSurface(path([30, 0]).spline([[15, 12], [0, 15]], { start: [-1, 1], end: [-1, 0] }).open(), circle(30));
  const ring = sketch({ rim: circle(29.9), inner: circle(26) }).profile("rim");
  await facesOf(extrude(ring, 50, above20, { upTo: falls }));
  await assert.rejects(fail(() => extrude(ring, 50, above20, { upTo: falls, offset: -1 })), code("BAD_SURFACE", /moved by the offset, does not stop/));
  // So a groove pattern is cut from the sheet itself: the panels trimmed out, the rest thickened by the depth and cut away.
  const hexAt = (cx: number, cy: number) => polygon(Array.from({ length: 6 }, (_, q) => [cx + 9 * Math.cos(q * Math.PI / 3), cy + 9 * Math.sin(q * Math.PI / 3)] as [number, number]));
  const panels = extrude(sketch({ cell: [hexAt(0, 0), hexAt(17, 0), hexAt(-17, 0)] }).all(), 40, plane([0, 0, -5]))
    .intersect(extrude(circle(28.5), 40, plane([0, 0, -5])));
  const net = falls.cut(panels), body = thicken(falls, -3).named("body"), tool = thicken(net, -1).named("groove");
  const grooved = await facesOf(body.cut(tool));
  closeTo((await facesOf(body)).volume - grooved.volume, (await facesOf(tool)).volume, 5);
  assert.ok(grooved.faces.some((f) => f.name.startsWith("groove.wall")) && grooved.faces.some((f) => f.name.startsWith("groove.bottom")));
  await assert.rejects(fail(() => thicken(railRevolveSurface(path([30, 0]).line([0, 10]).line([30, 20]).open(), circle(30)), 1)), code("BAD_SURFACE", /one connected/));
  assert.throws(() => railRevolveSurface(dome.close() as never, circle(30)), /must be open/);
  assert.throws(() => path([0, 0]).line([1, 0]).line([0, 1]).line([0, 0]).open(), /use close/);
  assert.throws(() => path([0, 0]).line([1, 0]).round(0.1).open(), /end of an open path/);
});

test("trim splits a surface by curves pulled onto it along its normal, and keeps the pieces at its points", async () => {
  const fail = async (f: () => unknown) => build(part("P", f as never)());
  const code = (c: string, text: RegExp) => (e: CadError) => e.code === c && text.test(e.message);
  const meshX = async (solid: ReturnType<typeof box>) => {
    const x = (await build(part("P", () => solid)())).meshes[0]!.positions.filter((_, i) => i % 3 === 0);
    return [Math.min(...x), Math.max(...x)] as const;
  };
  const dome = railRevolveSurface(path([30, 0]).spline([[15, 12], [0, 15]], { start: [-1, 1], end: [-1, 0] }).open(), circle(30)).named("s");
  const hole = spine([-7, 0, 20]).spline([[-12, 5, 20], [-17, 0, 20], [-12, -5, 20], [-7, 0, 20]]);
  const t = dome.trim({ hole, edge: spine([20, -40, 12]).line([20, 40, 12]) }, { keep: [0, 0, 15] }).named("t");
  const whole = (await facesOf(thicken(dome, -1))).volume, kept = await facesOf(thicken(t, -1).named("k"));
  assert.ok(kept.volume < whole - 50 && kept.volume > whole / 2, `${kept.volume} of ${whole}`);
  // The line is pulled onto the dome along its normal, which leans out, so it lands short of x = 20.
  const [, edgeX] = await meshX(thicken(t, -1));
  assert.ok(edgeX > 17 && edgeX < 20, `${edgeX}`);
  // The new edges are named by the trim and the curve's key, so a surface can grow from them.
  const lip = multiSection([onEdge(t, edges.between("s", "t.edge"), { tangent: "s" }), spine([25, -25, 0]).line([25, 25, 0])]);
  await facesOf(thicken(t.union(lip), -1));
  // Keeping the flap instead keeps only it.
  const line = { edge: spine([20, -40, 12]).line([20, 40, 12]) };
  const [flapX] = await meshX(thicken(dome.trim(line, { keep: [28, 0, 1] }), -1));
  assert.ok(flapX > 10, `${flapX}`);
  // Both sides together are the whole, since their walls run along the same normals.
  const sides = await Promise.all([[28, 0, 1], [0, 0, 15]].map(async (p) => (await facesOf(thicken(dome.trim(line, { keep: p as Vec3 }), -1))).volume));
  closeTo(sides[0]! + sides[1]!, whole, whole * 1e-4);
  await assert.rejects(fail(() => thicken(dome.trim({ short: spine([20, -5, 12]).line([20, 5, 12]) }, { keep: [0, 0, 15] }), -1)), code("BAD_SURFACE", /whole surface/));
});

test("trim by a surface keeps a piece of each, and fillet rounds the seam so the sheet can thicken", async () => {
  const fail = async (f: () => unknown) => build(part("P", f as never)());
  const code = (c: string, text: RegExp) => (e: CadError) => e.code === c && text.test(e.message);
  const dome = railRevolveSurface(path([30, 0]).spline([[15, 12], [0, 15]], { start: [-1, 1], end: [-1, 0] }).open(), circle(30)).named("s");
  // A sheet rising outward from the dome's rim height, so where they cross runs from edge to edge of both.
  const eave = surface([0, 1, 2, 3].map((i) => [0, 1, 2, 3].map((j): Vec3 => [-30 + 20 * i, 17 + 8 * j, 6 * j]))).named("e");
  const joined = dome.trim(eave, { keep: [[0, 0, 15], [0, 35, 14]] }).named("j");
  // The seam is a crease, which thicken refuses; rounded, the sheet thickens, and the strip is named after the fillet.
  await assert.rejects(fail(() => thicken(joined, -1)), code("BAD_SURFACE", /not smooth/));
  const rounded = await facesOf(thicken(joined.fillet(3, edges.between("s", "e")).named("f"), -1).named("t"));
  for (const name of ["t.top.s", "t.top.e", "t.top.f"]) assert.ok(rounded.faces.some((f) => f.name === name), name);
  // The dome keeps its top and loses what lies under the eave; the eave keeps what lies outside the dome.
  const whole = (await facesOf(thicken(dome, -1))).volume;
  assert.ok(rounded.volume > whole / 2, `${rounded.volume} of ${whole}`);
  await assert.rejects(fail(() => thicken(dome.trim(eave, { keep: [[0, 0, 15], [0, 0, 14]] }), -1)), code("BAD_SURFACE", /only one surface/));
  const far = surface([[[-5, 50, 0], [5, 50, 0]], [[-5, 60, 0], [5, 60, 0]]]);
  await assert.rejects(fail(() => thicken(dome.trim(far, { keep: [[0, 0, 15], [0, 55, 0]] }), -1)), code("BAD_SURFACE", /do not cross/));
  await assert.rejects(fail(() => thicken(joined.fillet(40, edges.between("s", "e")), -1)), (e: CadError) => e.code === "BAD_SURFACE");
  assert.throws(() => joined.fillet(0, edges.between("s", "e")), /positive/);
  assert.throws(() => dome.trim(eave, { keep: [0, 0, 15] }), /a point on each/);
});

test("a surface mirrors, keeping its faces' names, so half a symmetric sheet can be built and joined to its reflection", async () => {
  // Level where it meets the plane, so the two halves join smoothly and their walls there lie in it.
  const half = surface([[[0, 0, 0], [0, 10, 0]], [[5, 0, 0], [5, 10, 0]], [[10, 0, 3], [10, 10, 3]]]).named("h");
  const joined = await facesOf(thicken(half.union(half.mirror("x")), -1).named("t"));
  closeTo(joined.volume, 2 * (await facesOf(thicken(half, -1))).volume, 1e-3);
  assert.ok(joined.faces.filter((f) => f.name === "t.top.h").length === 2);
});

test("each feature lists the sketches and surface it is made from, placed in the part", async () => {
  const sketches = async (f: () => ReturnType<typeof box>) => {
    const out = await build(part("P", f)());
    const p = out.model.parts[0]!, curves = out.meshes[0]!.sketches ?? [];
    const of = (o: { sketches?: Array<{ name: string; at: number }> }) =>
      Object.fromEntries((o.sketches ?? []).map((s) => {
        const at = curves[s.at]!.flat();
        return [s.name, [0, 1, 2].map((d) => {
          const v = at.filter((_, i) => i % 3 === d);
          return [Math.min(...v), Math.max(...v)];
        })];
      }));
    return { p, of, last: of(p.steps.at(-1)!) };
  };
  const near = (box: number[][] | undefined, want: number[][]) => want.forEach((r, d) => r.forEach((v, i) => closeTo(box![d]![i]!, v, 0.01)));
  near((await sketches(() => extrude(rect(4, 2), 5, plane([0, 0, 7], "x", "y")))).last.profile, [[0, 0], [-2, 2], [6, 8]]);
  // On a face, and offset: the outline as it is used.
  near((await sketches(() => {
    const base = box(10, 10, 5).named("base");
    return base.union(extrude(offset(circle(2), 1), 3, onFace(base, "base.top")).named("post"));
  }).then(({ p, of }) => of(p.steps.find((s) => s.name === "post")!))).profile, [[-3, 3], [-3, 3], [5, 5]]);
  const swept = (await sketches(() => sweep(circle(1), spine([0, 0, 2]).line([10, 0, 2])))).last;
  near(swept.profile, [[0, 0], [-1, 1], [1, 3]]);
  near(swept.spine, [[0, 10], [0, 0], [2, 2]]);
  const lofted = (await sketches(() => loft([{ profile: rect(4, 4), on: plane([0, 0, 0]) }, { profile: circle(1), on: plane([0, 0, 9]) }]))).last;
  near(lofted["section 1"], [[-2, 2], [-2, 2], [0, 0]]);
  near(lofted["section 2"], [[-1, 1], [-1, 1], [9, 9]]);
  // A section stands on +x, for the solid and the surface alike.
  const dome = path([0, 0]).line([30, 0]).spline([[24, 12], [0, 20]], { start: [0, 1], end: [-1, 0] }).close();
  const solid = (await sketches(() => railRevolve(dome, circle(30), plane([0, 0, 5])))).last;
  near(solid.section, [[0, 30], [0, 0], [5, 25]]);
  near(solid.rail, [[-30, 30], [-30, 30], [5, 5]]);
  const open = path([30, 0]).spline([[24, 12], [0, 20]], { start: [0, 1], end: [-1, 0] }).open();
  const skin = await sketches(() => thicken(railRevolveSurface(open, circle(30), plane([0, 0, 5])).named("skin"), 1));
  const step = skin.p.steps.at(-1)!, used = skin.p.surfaces[step.surface!]!;
  assert.deepEqual([step.sketches, used.name, used.op, used.shown], [undefined, "skin", "railRevolveSurface", false]);
  near(skin.of(used).section, [[0, 30], [0, 0], [5, 25]]);
  // A surface that is only used does not grow the part's box beyond its solid.
  closeTo(skin.p.bbox.max[2], 26, 1e-3);
  // An embossed sketch lies on its face.
  const embossed = (await sketches(() => cylinder(10, 20).named("c").emboss(rect(6, 4), "c.side", 1))).last;
  assert.ok(Math.abs(embossed.profile![2]![1]! - embossed.profile![2]![0]! - 4) < 0.01);
  // A sketch's source is the line that drew it, not the one that used it.
  const here = Number(/core\.test\.ts:(\d+)/.exec(new Error().stack!)![1]);
  const drawn = circle(3);
  const made = await sketches(() => extrude(drawn, 2));
  assert.equal(made.p.steps.at(-1)!.sketches![0]!.src.line, here + 1);
  assert.equal(made.p.steps.at(-1)!.src.line, here + 2);
  // Control points: a rect's four corners, once each.
  const rectOut = await build(part("P", () => extrude(rect(4, 2), 5))());
  assert.equal(rectOut.meshes[0]!.sketchPoints![rectOut.model.parts[0]!.steps.at(-1)!.sketches![0]!.at]!.length, 12);
  // A multiSection's section taken by onEdge shows as those edges.
  const b = box(10, 10, 10).named("b");
  const sheet = multiSection([onEdge(b, edges.between("b.front", "b.top")), spine([0, 0, 20]).line([10, 0, 20])]);
  const taken = await build(part("S", () => ({ surfaces: { sheet } }))());
  const names = taken.model.parts[0]!.surfaces[0]!.sketches!.map((x) => x.name);
  assert.deepEqual(names, ["section 1", "section 2"]);
  // A shown cut surface's tools are steps, though no body uses them.
  const flat = multiSection([spine([-20, 0, 0]).line([20, 0, 0]), spine([-20, 20, 0]).line([20, 20, 0])]);
  const trimmed = flat.cut(box(5, 5, 5).translate(0, 10, 0));
  const shown = (await build(part("T", () => ({ surfaces: { trimmed } }))())).model.parts[0]!;
  const ids = new Set(shown.steps.map((x) => x.id));
  assert.ok(shown.surfaces[0]!.tools!.length && shown.surfaces[0]!.tools!.every((t) => ids.has(t)));
});

test("scale stretches along each axis and keeps face names", async () => {
  const even = await facesOf(cylinder(5, 10).named("c").scale(2));
  closeTo(even.volume, 8 * Math.PI * 250);
  const uneven = await facesOf(box(10, 10, 10).named("b").scale(2, 1, 0.5, [5, 0, 0]));
  closeTo(uneven.volume, 1000);
  uneven.bbox.min.forEach((v, i) => closeTo(v, [-15, -5, 0][i]!, 1e-6));
  assert.deepEqual(uneven.faces.map((f) => f.id).sort(), ["b.back", "b.bottom", "b.front", "b.left", "b.right", "b.top"]);
  assert.throws(() => box(1, 1, 1).scale(-1), /positive/);
});

test("a solid offset grows or shrinks every face", async () => {
  const grown = await facesOf(box(10, 10, 10).named("b").offset(1));
  // Faces move out by 1, edges become quarter cylinders and corners eighth spheres.
  closeTo(grown.volume, 1000 + 600 + 30 * Math.PI + (4 / 3) * Math.PI, 1e-3);
  assert.ok(grown.faces.some((f) => f.id === "b.top"));
  closeTo((await facesOf(box(10, 10, 10).named("b").offset(-1))).volume, 512);
  assert.throws(() => box(1, 1, 1).offset(0), /non-zero/);
});

test("emboss wraps a sketch onto a curved face by distance along it", async () => {
  const tube = cylinder(10, 20).named("t").cut(cylinder(8, 30).named("in").translate(0, 0, -5));
  const full = Math.PI * 36 * 20;
  // A 10 by 6 slot is a tenth of the radius around, so it removes 1 radian of the wall over 6 high.
  const slot = await facesOf(tube.emboss(rect(10, 6), "t.side", -3).named("e"));
  closeTo(slot.volume, full - 18 * 6, 1e-4);
  assert.ok(["e.side[0]", "e.side[1]", "e.side[2]", "e.side[3]"].every((id) => slot.faces.some((f) => f.id === id)));
  // Across the seam, and past the top edge, where the cylinder runs on.
  closeTo((await facesOf(tube.emboss(rect(10, 6), "t.side", -3, { at: [Math.PI * 10, 0] }))).volume, full - 108, 1e-4);
  closeTo((await facesOf(tube.emboss(rect(10, 6), "t.side", -3, { at: [0, 8] }))).volume, full - 18 * 5, 1e-4);
  const up = await facesOf(tube.emboss(circle(3), "t.side", 1).named("b"));
  closeTo(up.volume, full + 9 * Math.PI * 1.05, 1e-4);
  assert.ok(up.faces.some((f) => f.id === "b.top"));
  const down = await facesOf(tube.emboss(circle(3), "t.side", -1).named("b"));
  closeTo(down.volume, full - 9 * Math.PI * 0.95, 1e-4);
  assert.ok(down.faces.some((f) => f.id === "b.floor"));
  await assert.rejects(build(part("P", () => sphere(10).named("s").emboss(circle(3), "s.side", -1, { at: [0, 20] }))()), (e: CadError) => e.code === "BAD_PROFILE");
  // A spline face stops at its edges.
  const flare = loft([{ profile: circle(10), on: plane([0, 0, 0]) }, { profile: circle(14), on: plane([0, 0, 10]) }, { profile: circle(12), on: plane([0, 0, 20]) }]).named("l");
  await assert.rejects(build(part("P", () => flare.emboss(rect(40, 40), "l.side", -1))()), (e: CadError) => e.code === "BAD_PROFILE" && /extend the face/.test(e.hint ?? ""));
  assert.throws(() => tube.emboss(circle(1), "t.side", 0), /non-zero/);
});

// A 4 x 4 net over [-15, 15]^2 with its middle four points raised to `h`.
const bump = (h: number, size = 15) => surface([0, 1, 2, 3].map((i) => [0, 1, 2, 3].map((j): Vec3 => [((i - 1.5) * 2 * size) / 3, ((j - 1.5) * 2 * size) / 3, i % 3 && j % 3 ? h : 0])));

test("a control-net surface thickens into a solid with named skins and walls", async () => {
  // A flat net is a plane, so its thickening is a box.
  const flat = await facesOf(thicken(surface([[[0, 0, 0], [0, 10, 0]], [[10, 0, 0], [10, 10, 0]]]), 2).named("t"));
  closeTo(flat.volume, 200, 1e-4);
  closeTo(flat.bbox.max[2], 2, 1e-6);
  assert.deepEqual(flat.faces.map((f) => f.id).sort(), ["t.bottom", "t.top", "t.u0", "t.u1", "t.v0", "t.v1"]);
  const down = await facesOf(thicken(surface([[[0, 0, 0], [0, 10, 0]], [[10, 0, 0], [10, 10, 0]]]), -2).named("t"));
  closeTo(down.bbox.min[2], -2, 1e-6);
  // The net pulls the surface up without reaching its raised points.
  const shell = await facesOf(thicken(bump(8), 1).named("s"));
  assert.ok(shell.bbox.max[2] > 3 && shell.bbox.max[2] < 8, `top at ${shell.bbox.max[2]}`);
  assert.equal(new Set(shell.faces.map((f) => f.id)).size, 6);
  // A weight pulls harder toward its point.
  const w = [0, 1, 2, 3].map((i) => [0, 1, 2, 3].map((j) => (i % 3 && j % 3 ? 4 : 1)));
  assert.ok((await facesOf(thicken(surface(bump(8).net, { weights: w }), 1))).bbox.max[2] > shell.bbox.max[2]);
  assert.throws(() => surface([[[0, 0, 0]]]), /2 x 2/);
  assert.throws(() => surface(bump(1).net, { degree: 4 }), /degree 4/);
  assert.throws(() => thicken(bump(1), 0), /non-zero/);
});

test("split trims a solid with a surface and names the new face after the feature", async () => {
  const block = box(20, 20, 20).named("b").translate(0, 0, -10);
  const below = await facesOf(block.split(bump(8, 20)).named("roof"));
  const above = await facesOf(block.split(bump(8, 20), { keep: "above" }).named("roof"));
  closeTo(below.volume + above.volume, 8000, 1e-3);
  assert.ok(below.volume > 4000, "the bump is kept below");
  assert.ok(below.faces.some((f) => f.id === "roof") && below.faces.some((f) => f.id === "b.bottom") && !below.faces.some((f) => f.id === "b.top"));
  const fail = (f: () => ReturnType<typeof box>) => build(part("P", f)());
  await assert.rejects(fail(() => block.split(bump(8, 5))), (e: CadError) => e.code === "BAD_SURFACE" && /reach past/.test(e.message));
  const high = surface(bump(0, 20).net.map((r) => r.map(([x, y]): Vec3 => [x, y, 50])));
  await assert.rejects(fail(() => block.split(high)), (e: CadError) => e.code === "BAD_SURFACE" && /nothing/.test(e.message));
  await assert.rejects(fail(() => block.split(high, { keep: "above" })), (e: CadError) => e.code === "BAD_SURFACE" && /whole/.test(e.message));
});

test("a part shows the surfaces it gives, lists those its features use, and marks which points are numbers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibecad-net-"));
  try {
    const file = join(dir, "s.cad.ts");
    writeFileSync(file, [
      `import { part, surface, thicken } from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};`,
      "const h = 4;",
      "const skin = surface([",
      "  [[-10, -10, 0], [-10, 10, 0]], // a comment",
      "  [[10, -10, h], [10, 10, 0]],",
      "]);",
      "export const both = part(\"Both\", () => ({ solid: thicken(skin, 1), surfaces: { skin } }))();",
      "export const used = part(\"Used\", () => thicken(skin, 1))();",
      "export const bare = part(\"Bare\", () => ({ surfaces: { skin } }))();",
    ].join("\n"));
    const m = await import(file);
    const both = (await build(m.both)).model.parts[0]!;
    assert.deepEqual(both.surfaces.map((f) => [f.name, f.shown]), [["skin", true]]);
    assert.deepEqual(both.surfaces[0]!.editable, [[true, true], [false, true]]);
    assert.equal(both.surfaces[0]!.src.line, 3);
    assert.deepEqual((await build(m.used)).model.parts[0]!.surfaces.map((f) => [f.name, f.shown]), [["surface1", false]]);
    const bare = (await build(m.bare)).model.parts[0]!;
    assert.equal(bare.faces.length, 0);
    assert.deepEqual(bare.bbox.size, [20, 20, 4]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const surfaceOf = async (s: ReturnType<typeof multiSection>) => (await build(part("S", () => ({ surfaces: { s } }))())).model.parts[0]!.surfaces[0]!;
/** The point and unit normal of a built surface at u, v. */
const evalNet = (s: Awaited<ReturnType<typeof surfaceOf>>, u: number, v: number) => {
  const at = (a: number, b: number) => {
    const bu = basis(s.knots![0], s.net!.length, 3, a), bv = basis(s.knots![1], s.net![0]!.length, 3, b);
    return [0, 1, 2].map((c) => s.net!.reduce((t, r, i) => t + r.reduce((q, p, j) => q + bu[i]! * bv[j]! * p[c]!, 0), 0));
  };
  const e = 1e-5, slope = (p: number[], q: number[]) => p.map((x, i) => x - q[i]!);
  const du = slope(at(Math.min(1, u + e), v), at(Math.max(0, u - e), v)), dv = slope(at(u, Math.min(1, v + e)), at(u, Math.max(0, v - e)));
  const n = [du[1]! * dv[2]! - du[2]! * dv[1]!, du[2]! * dv[0]! - du[0]! * dv[2]!, du[0]! * dv[1]! - du[1]! * dv[0]!];
  return { p: at(u, v), n: n.map((x) => x / Math.hypot(...n)) };
};

test("a multi-section surface runs through its sections and follows its guides", async () => {
  // Straight sections and no guides make a flat sheet, whichever way each section is drawn.
  const flat = multiSection([spine([0, 0, 0]).line([10, 0, 0]), spine([10, 10, 0]).line([0, 10, 0])]);
  closeTo((await facesOf(thicken(flat, 2).named("t"))).volume, 200, 1e-4);
  // The middle section is an arc, so the surface bulges to it.
  const three = await surfaceOf(multiSection([spine([0, 0, 0]).line([10, 0, 0]), spine([0, 10, 0]).arc([5, 10, 3], [10, 10, 0]), spine([0, 20, 0]).line([10, 20, 0])]));
  closeTo(evalNet(three, 0.5, 0.5).p[2]!, 3, 1e-3);
  assert.ok(three.editable!.flat().every((e) => !e));
  // Guides bow the sides by 2 and 4; past their ends the sections are trimmed, corner and all.
  const bowed = await surfaceOf(multiSection([
    spine([-5, 0, 5]).line([-5, 0, 0]).line([15, 0, 0]), spine([0, 20, 0]).line([10, 20, 0]),
  ], { guides: [spine([10, 0, 0]).arc([10, 10, 4], [10, 20, 0]), spine([0, 0, 0]).arc([0, 10, 2], [0, 20, 0])] }));
  closeTo(evalNet(bowed, 0, 0.5).p[2]!, 2, 1e-3);
  closeTo(evalNet(bowed, 1, 0.5).p[2]!, 4, 1e-3);
  closeTo(evalNet(bowed, 0.5, 0.5).p[2]!, 3, 1e-3);
  closeTo(evalNet(bowed, 0, 0).p[0]!, 0, 1e-3);
});

test("a multi-section surface leaves a curved shell smoothly, and joins it", async () => {
  const R = 50, T = 2, Z = 15, r = Math.sqrt(R * R - Z * Z);
  const on = (a: number, rr = r, z = Z): Vec3 => [rr * Math.cos(a), rr * Math.sin(a), z];
  // A cone from the center cuts the rim square to the sphere.
  const ring = box(200, 200, 30).cut(cone(0, 2 * r, 2 * Z).named("k"));
  const dome = sphere(R).named("outer").cut(sphere(R - T).named("inner")).cut(box(200, 200, 200).translate(0, 0, -200).union(ring)).named("dome");
  const rim = edges.between("outer.side", "k.side");
  const tips = [on(-0.4, r + 14, -7), on(-0.05, r + 18, -9), on(0.3, r + 14, -7)] as const;
  const end = spine(tips[0]).spline([tips[1], tips[2]]);
  const guides = [spine(on(-0.5)).spline([on(-0.45, r + 6, 5), tips[0]]), spine(on(0.4)).spline([on(0.35, r + 6, 5), tips[2]])];
  const skin = multiSection([onEdge(dome, rim, { tangent: "outer.side" }), end], { guides });
  const s = await surfaceOf(skin);
  // Along the rim it lies on the sphere, and its normal is the sphere's, outward.
  for (const u of [0, 0.13, 0.5, 0.77, 1]) {
    const { p, n } = evalNet(s, u, 0);
    closeTo(Math.hypot(...p), R, 2e-4);
    assert.ok(p.reduce((q, x, i) => q + (x / R) * n[i]!, 0) > Math.cos((0.1 * Math.PI) / 180), `normal at u = ${u}`);
  }
  const sleeve = thicken(skin, -T).named("sleeve");
  const [a, b, joined] = [await facesOf(dome), await facesOf(sleeve), await facesOf(dome.union(sleeve))];
  closeTo(joined.volume, a.volume + b.volume, 0.1);
  // Below the equator a flat rim runs under the sleeve's wall, so they overlap. Above it, a wedge is left between them.
  const flatRim = (z: number) => {
    const host = sphere(R).named("outer").cut(sphere(R - T).named("inner")).cut(box(200, 200, 200).named("floor").translate(0, 0, z - 200));
    const ends = [on(-0.4, r + 14, z - 22), on(-0.05, r + 18, z - 24), on(0.3, r + 14, z - 22)] as const;
    const flap = multiSection([onEdge(host, edges.between("outer.side", "floor.top"), { tangent: "outer.side" }), spine(ends[0]).spline([ends[1], ends[2]])], {
      guides: [spine(on(-0.5, r, z)).spline([on(-0.45, r + 6, z - 10), ends[0]]), spine(on(0.4, r, z)).spline([on(0.35, r + 6, z - 10), ends[2]])],
    });
    return { host, flap: thicken(flap, -T).named("flap") };
  };
  const under = flatRim(-Z), alone = (await facesOf(under.host)).volume;
  const lapped = (await facesOf(under.host.union(under.flap))).volume;
  assert.ok(lapped > alone + 2000 && lapped < alone + (await facesOf(under.flap)).volume, `joined to ${lapped}`);
  const wedge = flatRim(Z);
  await assert.rejects(build(part("P", () => wedge.host.union(wedge.flap))()), (e: CadError) => e.code === "NOT_ONE_SOLID" || e.code === "BAD_SHAPE");

  const fails = (f: () => ReturnType<typeof multiSection>, message: RegExp) =>
    assert.rejects(surfaceOf(f()), (e: CadError) => e.code === "BAD_SURFACE" && message.test(e.message));
  await fails(() => multiSection([onEdge(dome, rim), end]), /closed/);
  await fails(() => multiSection([onEdge(dome, rim), end], { guides: [guides[0]!, spine(on(0.4, r + 1)).line(tips[2])] }), /guide 2 misses section 1/);
  await fails(() => multiSection([onEdge(dome, rim, { tangent: "outer.side" }), end], { guides: [guides[0]!, spine(on(0.4)).line(tips[2])] }), /degrees off/);
  await fails(() => multiSection([onEdge(dome, rim, { tangent: "inner" }), end], { guides }), /no inner faces/);
  await fails(() => multiSection([spine([0, 0, 0]).line([5, 0, 0]).line([5, 5, 0]), spine([0, 0, 9]).line([5, 5, 9])]), /90.0 degree corner/);
  await fails(() => multiSection([spine([0, 0, 0]).line([5, 0, 0]), spine([0, 0, 0]).line([5, 5, 0])]), /touch/);
  assert.throws(() => multiSection([end]), /at least 2/);
  assert.throws(() => multiSection([end, end], { guides: [onEdge(dome, rim, { tangent: "outer" })] }), /only the first and last/);
});

test("a multi-section surface stays tangent to a spline face across its knots", async () => {
  // An eave over an opening cut in a rail revolve: the rail's points are knots of the shell, where its normal changes
  // its curvature at once, and the cut edge is a dense spline. Both used to keep the fit from closing in.
  const e = 2 / 2.4, halfW = 80, widestY = -6, top = 43, reach = (front: boolean) => (front ? 105 + widestY : 72 - widestY);
  const planAt = (t: number, sign: 1 | -1): [number, number] => {
    const c = Math.cos(t);
    return [sign * halfW * Math.sin(t) ** e, widestY - reach(c > 0) * Math.sign(c) * Math.abs(c) ** e];
  };
  // The rail passes through where it crosses +x, and the section is the cut there.
  const t0 = Math.acos(-((6 / reach(false)) ** (1 / e))), rimX = planAt(t0, 1)[0];
  const ts = [...Array.from({ length: 15 }, (_, i) => ((i + 1) / 16) * Math.PI).filter((t) => Math.abs(t - t0) > 1e-3), t0].sort((x, y) => x - y);
  const rail = closedSpline([[0, 72], ...ts.toReversed().map((t) => planAt(t, -1)), [0, -105], ...ts.map((t) => planAt(t, 1))]);
  const flare = Math.PI / 6, section = path([rimX + 12 * Math.cos(flare), -12 * Math.sin(flare)])
    .spline([[rimX, 0], [rimX / 2, top]], { start: [-Math.cos(flare), Math.sin(flare)], end: [-1, 0] }).named("shoulder").line([0, top]).open();
  const skin = railRevolveSurface(section, rail, plane([0, 0, 0]));
  const tip = (7 * Math.PI) / 16, q = planAt(tip, 1), mid = -105 * 0.77, r = (q[0] ** 2 + (q[1] - mid) ** 2) / (2 * (q[1] - mid)), c = mid + r;
  const angle = Math.atan2(q[1] - c, q[0]) + 0.2, end: [number, number] = [r * Math.cos(angle), c + r * Math.sin(angle)];
  const opening = extrude(path([-end[0], end[1]]).arc([0, c], end).named("edge").line([160, end[1]]).line([160, -210]).line([-160, -210]).line([-160, end[1]]).close(),
    top + 40, plane([0, 0, -20])).named("opening");
  const host = thicken(skin, -2.5).named("shell").cut(opening);
  const at = (t: number, f: number, z: number): Vec3 => {
    const [x, y] = planAt(Math.abs(t), t < 0 ? -1 : 1);
    return [x * f, y * f, z];
  };
  const a1 = -tip + 0.12, b1 = tip - 0.12;
  const outer = [0.2, 0.35, 0.5, 0.65, 0.8].map((x) => at(a1 + (b1 - a1) * x, 1 + 0.03 * Math.sin(Math.PI * x), 17 * Math.sin(Math.PI * x)));
  const eave = multiSection([
    onEdge(host, edges.between("shell.top.shoulder", "opening.edge"), { tangent: "shell.top.shoulder" }),
    spine(at(a1, 1, 0)).spline([...outer, at(b1, 1, 0)]),
  ], { guides: [spine(at(-tip, 1, 0)).spline([at(-tip + 0.06, 1, 0), at(a1, 1, 0)]), spine(at(tip, 1, 0)).spline([at(tip - 0.06, 1, 0), at(b1, 1, 0)])] });
  const s = await surfaceOf(eave);
  assert.ok(s.net!.length > 4);
});

import { basis } from "../viewer/nurbs.js";
import { movePoint, netCoords } from "../src/net.ts";

test("a net point is found and rewritten only where it is a number", () => {
  const text = "const s = surface( /* net */ [\n  [[0, 0, 0], [1, 2, 3e1]],\n  [[.5, -1, 0], [a, 0, f(1, 2)]],\n], { degree: 1 });";
  const net = netCoords(text, 1, 11)!;
  assert.equal(net.length, 2);
  assert.deepEqual(net[1]![1]!.map((c) => c && text.slice(c.start, c.end)), [null, "0", null]);
  assert.equal(movePoint(text, 1, 11, 0, 1, [1.234, -0, 20]).split("\n")[1], "  [[0, 0, 0], [1.23, 0, 20]],");
  assert.throws(() => movePoint(text, 1, 11, 1, 1, [0, 0, 0]), /computed in code/);
  assert.throws(() => movePoint(text, 1, 11, 2, 0, [0, 0, 0]), /no point/);
  assert.throws(() => movePoint("surface(net)", 1, 1, 0, 0, [0, 0, 0]), /not written as a literal/);
});

test("a spline reports bad input where it was written", () => {
  assert.throws(() => path([0, 0]).spline([]), /needs a point/);
  assert.throws(() => path([0, 0]).spline([[5, 5]]), /both tangents/);
  assert.throws(() => path([0, 0]).spline([[5, 5], [5, 5]]), /repeats/);
  assert.throws(() => path([0, 0]).spline([[5, 5]], { start: [0, 0], end: [1, 0] }), /no direction/);
  assert.throws(() => path([0, 0]).line([5, 0]).round(1).spline([[8, 2], [9, 5]]).close(), /round cannot touch a spline/);
  assert.throws(() => closedSpline([[0, 0], [1, 1]]), /at least 3/);
});

test("labels name each face once, say where it shows, and leave out enclosed faces", async () => {
  const k = await getKernel();
  const solid = box(20, 20, 20).named("b").cut(box(4, 4, 4).named("void").translate(0, 0, 8));
  const out = await build(part("P", () => solid)());
  const r = await renderLabeled(k, [...out.shapes.values()][0]!, out);
  assert.deepEqual(r.labels.map((l) => l.face).sort(), ["b.back", "b.bottom", "b.front", "b.left", "b.right", "b.top"]);
  assert.deepEqual(r.labels.map((l) => l.n), [1, 2, 3, 4, 5, 6]);
  assert.equal(r.unseen.length, 6);
  assert.ok(r.unseen.every((u) => u.face.startsWith("void.")));
  const shown = (face: string) => r.labels.find((l) => l.face === face)!.views;
  assert.deepEqual(shown("b.top"), ["top", "iso"]);
  assert.deepEqual(shown("b.front"), ["front"]);
  assert.deepEqual(shown("b.right"), ["right", "iso"]);
});

test("labels cover every part of an assembly, or just the one asked for", async () => {
  const k = await getKernel();
  const block = part("Block", () => ({ solid: box(10, 10, 10).named("b"), ports: { top: port([0, 0, 10]), bottom: port([0, 0, 0], [0, 0, -1]) } }));
  const top = assembly("T", () => {
    const a = block(), c = block();
    return { parts: { a, c }, mates: [mate(a.port("top"), c.port("bottom"))] };
  });
  const out = await build(top());
  const shape = k.makeCompound([...out.shapes.values()]);
  const all = await renderLabeled(k, shape, out);
  assert.ok(all.labels.some((l) => l.part === "a") && all.labels.some((l) => l.part === "c"));
  // Where the blocks touch, each face is hidden by the other part.
  assert.deepEqual(all.unseen.map((u) => u.part + ":" + u.face).sort(), ["a:b.top", "c:b.bottom"]);
  const one = await renderLabeled(k, out.shapes.get("c")!, out, "c");
  assert.ok(one.labels.every((l) => l.part === "c"));
  assert.equal(one.labels.length, 6);
  assert.deepEqual([...one.png.subarray(1, 4)].map((c) => String.fromCharCode(c)).join(""), "PNG");
});

test("the CLI prints the number of each labeled face", () => {
  const args = ["src/cli.ts", "render", "examples/servo-bracket/main.cad.ts", "--labels", "--out", ".vibecad/out/test-labels.png"];
  const out = JSON.parse(execFileSync(process.execPath, args, { stdio: ["ignore", "pipe", "ignore"] }).toString());
  assert.equal(out.ok, true);
  assert.ok(out.labels.length > 10);
  assert.ok(out.labels.every((l: { n: number; face: string; part: string; views: string[] }) => l.n > 0 && l.face && l.part && l.views.length > 0));
});

test("the CLI builds a file outside the project into .vibecad/out", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibecad-outside-"));
  try {
    writeFileSync(join(dir, "a.cad.ts"), 'import { box, part } from "vibecad";\nexport default part("A", () => box(1, 1, 1))();\n');
    const out = JSON.parse(execFileSync(process.execPath, ["src/cli.ts", "build", join(dir, "a.cad.ts")], { stdio: ["ignore", "pipe", "ignore"] }).toString());
    assert.equal(out.artifacts, ".vibecad/out/model.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mates place parts, nest through assemblies, and run checks", async () => {
  const block = part("Block", () => ({
    solid: box(10, 10, 10).named("b"),
    ports: { top: port([0, 0, 10]), bottom: port([0, 0, 0], [0, 0, -1]) },
  }));
  const stack = assembly("Stack", () => {
    const a = block(), b = block();
    return { parts: { a, b }, mates: [mate(a.port("top"), b.port("bottom"))], ports: { top: b.port("top") } };
  });
  const top = assembly("Top", () => {
    const s = stack(), c = block(), far = block();
    return {
      parts: { s, c, far },
      mates: [mate(s.port("top"), c.port("bottom")), mate(c.port("top"), far.port("bottom"), { gap: 3 })],
      checks: [
        minClearance(c, far, 3),
        check("impossible", () => false),
      ],
    };
  });
  const { model } = await build(top());
  const at = (path: string) => model.parts.find((p) => p.path === path)!.bbox;
  assert.deepEqual(at("s/b").min, [-5, -5, 10]);
  assert.deepEqual(at("c").min, [-5, -5, 20]);
  assert.deepEqual(at("far").min, [-5, -5, 33]);
  assert.deepEqual(model.checks.map((c) => c.pass), [true, false]);
  assert.deepEqual(model.assemblies.map((a) => [a.path, a.type]), [["s", "Stack"]]);
});

test("an unconnected part is an error, not a part at the origin", async () => {
  const b = part("B", () => box(1, 1, 1));
  const top = assembly("T", () => ({ parts: { a: b(), loose: b() } }));
  await assert.rejects(build(top()), (e: CadError) => e.code === "UNPLACED_PART");
});

const bar = part("Bar", () => ({
  solid: box(20, 2, 2).named("b").translate(10, 0, 0),
  ports: {
    hub: port([0, 0, 0], [0, 0, -1]),
    tip: port([20, 0, 2]),
  },
}));

test("a revolute joint turns the moving part, and carries the parts after it", async () => {
  const arm = assembly("Arm", () => {
    const base = bar(), link = bar(), end = bar();
    return {
      parts: { base, link, end },
      mates: [mate(link.port("tip"), end.port("hub"))],
      joints: { pan: revolute(base.port("tip"), link.port("hub"), { min: -90, max: 90 }) },
    };
  });
  const rest = (await build(arm())).model;
  assert.deepEqual(rest.joints[0]!.moves, ["link", "end"]);
  const { model } = await build(arm(), { pose: { pan: 90 } });
  const at = (path: string) => model.parts.find((p) => p.path === path)!.bbox;
  assert.deepEqual(at("base"), rest.parts.find((p) => p.path === "base")!.bbox);
  assert.ok(Math.abs(at("link").size[1] - 20) < 1e-3);
  assert.equal(model.joints[0]!.value, 90);
});

test("a joint means the same whichever side is fixed", async () => {
  const relative = async (swap: boolean) => {
    const top = assembly("T", () => {
      const a = bar(), b = bar();
      const j = revolute(a.port("tip"), b.port("hub"), { angle: 30 });
      return { parts: swap ? { b, a } : { a, b }, joints: { j } };
    });
    const { model } = await build(top());
    const size = (path: string) => model.parts.find((p) => p.path === path)!.bbox.size;
    return [size("a"), size("b")].flat().map((v) => Math.round(v * 1e3)).sort();
  };
  assert.deepEqual(await relative(false), await relative(true));
});

test("the joint data reproduces a rebuilt pose, as the viewer uses it", async () => {
  const chain = assembly("Chain", () => {
    const base = bar(), one = bar(), two = bar();
    return {
      parts: { base, one, two },
      joints: {
        first: revolute(base.port("tip"), one.port("hub"), { angle: 10 }),
        second: revolute(one.port("tip"), two.port("hub"), { angle: -20 }),
      },
    };
  });
  const rest = (await build(chain())).model;
  const posed = (await build(chain(), { pose: { first: 55, second: 40 } })).model;
  const turn = (p: Vec3, o: Vec3, a: Vec3, deg: number): Vec3 => {
    const r = (deg * Math.PI) / 180, c = Math.cos(r), s = Math.sin(r);
    const v = [p[0] - o[0], p[1] - o[1], p[2] - o[2]] as Vec3;
    const d = a[0] * v[0] + a[1] * v[1] + a[2] * v[2];
    const x: Vec3 = [a[1] * v[2] - a[2] * v[1], a[2] * v[0] - a[0] * v[2], a[0] * v[1] - a[1] * v[0]];
    return [0, 1, 2].map((i) => v[i]! * c + x[i]! * s + a[i]! * d * (1 - c) + o[i]!) as Vec3;
  };
  const values: Record<string, number> = { first: 55, second: 40 };
  for (const part of rest.parts) {
    for (const face of part.faces) {
      let p = face.center;
      // Innermost first, which is the matrix product the viewer builds from the outermost.
      for (const j of [...rest.joints].reverse()) {
        if (j.moves.includes(part.path)) p = turn(p, j.origin, j.axis, values[j.path]! - j.value);
      }
      const want = posed.parts.find((x) => x.path === part.path)!.faces.find((f) => f.id === face.id)!.center;
      p.forEach((v, i) => assert.ok(Math.abs(v - want[i]!) < 1e-3, `${part.path} ${face.id}`));
    }
  }
});

test("a slider moves along the fixed port, and out-of-range values are errors", async () => {
  const rail = assembly("Rail", () => {
    const a = bar(), b = bar();
    return { parts: { a, b }, joints: { lift: slider(a.port("tip"), b.port("hub"), { min: 0, max: 50, travel: 10 }) } };
  });
  const z = async (lift: number) => (await build(rail(), { pose: { lift } })).model.parts.find((p) => p.path === "b")!.bbox.min[2];
  assert.equal((await z(30)) - (await z(5)), 25);
  await assert.rejects(build(rail(), { pose: { lift: 51 } }), (e: CadError) => e.code === "JOINT_OUT_OF_RANGE");
  await assert.rejects(build(rail(), { pose: { nope: 1 } }), (e: CadError) => e.code === "NO_SUCH_JOINT" && /lift/.test(e.hint!));
});

test("a motion becomes per-joint tracks by full path, and is checked against its joints", async () => {
  const rail = (keys: Parameters<typeof motion>[0]) => assembly("Rail", () => {
    const a = bar(), b = bar();
    return { parts: { a, b }, joints: { lift: slider(a.port("tip"), b.port("hub"), { min: 0, max: 50 }) }, motions: { up: motion(keys) } };
  })();
  const { model } = await build(rail([{ t: 0, pose: { lift: 0 } }, { t: 2, pose: { lift: 50 } }]));
  assert.deepEqual(model.motions.map((m) => [m.path, m.duration, m.tracks]), [["up", 2, [{ joint: "lift", keys: [[0, 0, "linear"], [2, 50, "linear"]] }]]]);
  const eased = (await build(rail([{ t: 0, pose: { lift: 0 } }, { t: 1, pose: { lift: 9 }, ease: "step" }]))).model.motions[0]!;
  assert.equal(eased.tracks[0]!.keys[1]![2], "step");
  await assert.rejects(build(rail([{ t: 0, pose: { lift: 0 }, ease: "bounce" as any }])), (e: CadError) => e.code === "BAD_MOTION");
  await assert.rejects(build(rail([{ t: 0, pose: { lift: 60 } }])), (e: CadError) => e.code === "JOINT_OUT_OF_RANGE");
  await assert.rejects(build(rail([{ t: 0, pose: { nope: 1 } }])), (e: CadError) => e.code === "NO_SUCH_JOINT");
  await assert.rejects(build(rail([{ t: 1, pose: { lift: 1 } }, { t: 1, pose: { lift: 2 } }])), (e: CadError) => e.code === "BAD_MOTION");
});

test("ground fixes a part facing the world frame, and joints move the parts away from it", async () => {
  const hung = assembly("Hung", () => {
    const a = bar(), b = bar();
    return { parts: { a, b }, ground: mate(world, b.port("tip")), joints: { j: revolute(a.port("tip"), b.port("hub")) } };
  });
  const { model } = await build(hung());
  const b = model.parts.find((p) => p.path === "b")!.bbox;
  assert.deepEqual([b.min, b.max].map((v) => v.map((n) => Math.round(n))), [[-20, -1, 0], [0, 1, 2]]);
  assert.deepEqual(model.joints[0]!.moves, ["a"]);
  assert.equal(model.ground, "b");

  const misplaced = assembly("Misplaced", () => {
    const a = bar(), b = bar();
    return { parts: { a, b }, mates: [mate(world, a.port("tip")), mate(a.port("tip"), b.port("hub"))] };
  });
  await assert.rejects(build(misplaced()), (e: CadError) => e.code === "BAD_MATE");
});

test("the assembly sequence puts each part after the one it mates to, in the order parts are placed", async () => {
  const chain = assembly("Chain", () => {
    const c = bar(), a = bar(), b = bar();
    return { parts: { c, a, b }, ground: mate(world, b.port("hub")), mates: [mate(a.port("tip"), c.port("hub")), mate(b.port("tip"), a.port("hub"))] };
  });
  const { sequence } = (await build(chain())).model;
  assert.deepEqual(sequence.map((s) => [s.part, s.on]), [["b", undefined], ["a", "b"], ["c", "a"]]);
  assert.deepEqual(sequence[0]!.axis, [0, 0, 1]);
  assert.ok(sequence.every((s) => s.axis && Math.hypot(...s.axis) > 0.999));

  const loose = assembly("Loose", () => {
    const a = bar(), b = bar();
    return { parts: { a, b }, mates: [mate(a.port("tip"), b.port("hub"))] };
  });
  assert.deepEqual((await build(loose())).model.sequence, [{ part: "a" }, { part: "b", on: "a", axis: [0, 0, 1] }]);
});

test("a closed loop of joints is refused", async () => {
  const loop = assembly("Loop", () => {
    const a = bar(), b = bar();
    return { parts: { a, b }, mates: [mate(a.port("tip"), b.port("hub"))], joints: { j: revolute(a.port("tip"), b.port("hub")) } };
  });
  await assert.rejects(build(loop()), (e: CadError) => e.code === "OVER_CONSTRAINED");
});

test("sweeps run only when asked, and report the first colliding value", async () => {
  // The arm turns from +x toward -y, into a post standing at y = -15.
  const stand = part("Stand", () => ({
    bodies: { base: box(10, 10, 1).named("base"), post: box(2, 2, 10).named("post").translate(0, -15, 0) },
    ports: { pivot: port([0, 0, 1]) },
  }));
  const swing = (max: number) => assembly("Swing", () => {
    const base = stand(), arm = bar();
    const pan = revolute(base.port("pivot"), arm.port("hub"), { min: 0, max });
    return {
      parts: { base, arm },
      joints: { pan },
      checks: [
        noCollision(arm, base, { joint: pan, steps: max / 10 + 1 }),
        check("query at a pose", (q) => q.at(pan, max).bbox(arm).size[1] > q.bbox(arm).size[1]),
      ],
    };
  })();
  const plain = await build(swing(90));
  assert.deepEqual(plain.model.checks.map((c) => c.name), ["query at a pose"]);
  assert.equal(plain.model.checks[0]!.pass, true);

  const hit = (await build(swing(90), { sweeps: true })).model.checks[0]!;
  assert.equal(hit.pass, false);
  assert.deepEqual(hit.failedAt, { joint: "pan", value: 90 });
  assert.equal((await build(swing(80), { sweeps: true })).model.checks[0]!.pass, true);
});

test("the CLI builds deterministically across processes and prints pure JSON", () => {
  const run = () =>
    JSON.parse(execFileSync(process.execPath, ["src/cli.ts", "build", "examples/servo-bracket/main.cad.ts"], { stdio: ["ignore", "pipe", "ignore"] }).toString());
  const a = run(), b = run();
  assert.equal(a.ok, true);
  assert.equal(a.hash, b.hash);
  assert.ok(a.checks.every((c: { pass: boolean }) => c.pass));
});

test("STEP export stays valid JSON on stdout despite kernel chatter", () => {
  const out = execFileSync(
    process.execPath,
    ["src/cli.ts", "export", "examples/servo-bracket/main.cad.ts", "--out", ".vibecad/out/test.step"],
    { stdio: ["ignore", "pipe", "ignore"] },
  ).toString();
  assert.equal(JSON.parse(out).ok, true);
});

test("an imported STEP solid keeps its geometry, takes features, and points at source", async () => {
  const k = await getKernel();
  const original = await build(plate());
  mkdirSync(".vibecad/out", { recursive: true });
  writeFileSync(".vibecad/out/plate.step", k.exportStep([...original.shapes.values()][0]!));

  const imported = () => importStep("../.vibecad/out/plate.step").named("plate");
  const { model } = await build(part("Imported", imported)());
  const p = model.parts[0]!;
  assert.ok(Math.abs(p.volume - original.model.parts[0]!.volume) < 1e-3);
  assert.equal(p.faces.length, original.model.parts[0]!.faces.length);
  assert.equal(p.faces[0]!.id, "plate.face[0]");
  assert.match(p.faces[0]!.src.file, /core\.test\.ts$/);

  const edited = imported().translate(0, 0, 5).cut(box(4, 4, 20).named("slot").translate(10, 0, 0));
  const after = (await build(part("Edited", () => edited)())).model.parts[0]!;
  assert.ok(after.faces.some((f) => f.name === "slot.left"));
  assert.ok(after.faces.some((f) => f.name.startsWith("plate.face[")));
  assert.equal(after.bbox.min[2], 5);
});

test("a STEP file of several solids gives a body per solid, named after its instance", async () => {
  const k = await getKernel();
  const doc = k.createXCAFDocument();
  const solids = [(await build(plate())).shapes, (await build(part("Pin", () => box(2, 2, 2).translate(40, 0, 0))())).shapes];
  const asm = doc.addShape(k.makeCompound(solids.map((m) => [...m.values()][0]!)), { assembly: true, name: "kit" });
  doc.getChildren(asm).forEach((c, i) => doc.setName(c, ["PLATE__:1", "PIN__:1"][i]!));
  mkdirSync(".vibecad/out", { recursive: true });
  writeFileSync(".vibecad/out/kit.step", doc.exportSTEP());
  doc.close();
  const kit = () => importStep("../.vibecad/out/kit.step").named("kit");
  const p = (await build(part("Kit", kit)())).model.parts[0]!;
  assert.deepEqual(p.bodies.map((b) => b.name), ["PLATE", "PIN"]);
  const two = (await build(part("Two", () => ({ bodies: { kit: kit(), post: box(1, 1, 1).translate(0, 40, 0) } }))())).model.parts[0]!;
  assert.deepEqual(two.bodies.map((b) => b.name), ["kit.PLATE", "kit.PIN", "post"]);
});

test("a bad STEP file reports its code and source line", async () => {
  await assert.rejects(build(part("Missing", () => importStep("nope.step"))()), (e: CadError) => {
    assert.equal(e.code, "STEP_NOT_FOUND");
    assert.match(e.src!.file, /core\.test\.ts$/);
    return true;
  });
  mkdirSync(".vibecad/out", { recursive: true });
  writeFileSync(".vibecad/out/bad.step", "not a step file");
  await assert.rejects(build(part("Bad", () => importStep("../.vibecad/out/bad.step"))()), (e: CadError) => {
    assert.ok(["OP_FAILED", "EMPTY_RESULT"].includes(e.code));
    assert.match(e.hint!, /valid STEP/);
    return true;
  });
});

test("mesh face groups cover every triangle exactly once", async () => {
  const { meshes } = await build(plate());
  const m = meshes[0]!;
  let next = 0;
  for (let i = 0; i < m.faceGroups.length; i += 3) {
    assert.equal(m.faceGroups[i], next);
    assert.ok(m.faceGroups[i + 2]! >= 0);
    next += m.faceGroups[i + 1]!;
  }
  assert.equal(next, m.indices.length / 3);
});

test("kept features are reused, keep their source lines, and give the same model", async () => {
  const kept = new Map<string, KeptFeature>();
  const used: string[] = [];
  const store: PartStore = {
    get: () => undefined,
    put: () => {},
    features: () => ({
      get: (key) => {
        const f = kept.get(key);
        if (f) used.push(f.faces[0]!.name);
        return f;
      },
      put: (key, f) => void kept.set(key, f),
    }),
  };
  await build(plate({ hole: 2 }), { store });
  used.length = 0;
  const warm = await build(plate({ hole: 3 }), { store });
  assert.deepEqual([...new Set(used)], ["base.left"], "only the unchanged box is reused");
  const plain = await build(plate({ hole: 3 }));
  assert.equal(warm.model.hash, plain.model.hash);
  assert.deepEqual(warm.model.parts[0]!.faces, plain.model.parts[0]!.faces);

  // The same feature written on another line points at that line.
  const moved = part("Moved", () =>
    box(40, 20, 5).named("base"),
  );
  const out = await build(moved(), { store });
  assert.ok(used.length > 1, "the box is reused");
  const line = out.model.parts[0]!.faces[0]!.src.line;
  assert.notEqual(line, plain.model.parts[0]!.faces.find((f) => f.name.startsWith("base."))!.src.line);
  assert.equal(line, out.model.parts[0]!.steps[0]!.src.line);
});

test("a knurl builds face by face in each pattern, named like a cylinder", async () => {
  for (const pattern of ["diamond", "pyramid", "straight"] as const) {
    const m = await facesOf(knurl(7, 10, { pitch: 1.2, depth: 0.4, pattern }).named("k"));
    assert.ok(m.volume > Math.PI * 6.6 ** 2 * 10 && m.volume < Math.PI * 7 ** 2 * 10, `${pattern} volume ${m.volume}`);
    closeTo(m.bbox.max[2] - m.bbox.min[2], 10);
    const kinds = new Set(m.faces.map((f) => f.id.replace(/~\d+$/, "")));
    assert.deepEqual([...kinds].sort(), ["k.bottom", "k.side", "k.top"], pattern);
  }
  await assert.rejects(build(part("P", () => knurl(2, 5, { pitch: 1, depth: 3 }))()), (e: CadError) => e.code === "BAD_KNURL");
});

test("a thread builds face by face, and taps a bored hole that a swept helix cannot", async () => {
  const rod = await facesOf(thread(5, 6, { pitch: 1, depth: 0.5 }).named("t"));
  const mid = Math.PI * 4.75 ** 2 * 6;
  closeTo(rod.volume / mid, 1, 2e-3);
  assert.deepEqual([...new Set(rod.faces.map((f) => f.id.replace(/~\d+$/, "")))].sort(), ["t.bottom", "t.side", "t.top"]);
  const ring = () => cylinder(8, 4).cut([cylinder(4.6, 6).translate(0, 0, -1).named("bore")]).named("ring");
  const tapped = await facesOf(ring().cut([thread(5, 6, { pitch: 1, depth: 0.5 }).translate(0, 0, -1).named("tap")]));
  const plain = await facesOf(ring());
  assert.ok(plain.volume - tapped.volume > Math.PI * (4.75 ** 2 - 4.6 ** 2) * 4 * 0.9);
  const groove = sweep(polygon([[-0.2, -0.4], [0.5, -0.05], [0.5, 0.05], [-0.2, 0.4]]), helix(4.6, 1, 5)).named("groove");
  await assert.rejects(build(part("P", () => ring().cut([groove]))()), (e: CadError) => e.code === "CUT_NO_EFFECT");
});

test("a part's bodies each list their own features, and a body must be one solid", async () => {
  const pair = part("Pair", () => {
    const base = box(10, 10, 2).named("base");
    const post = extrude(circle(2), 5, onFace(base, "base.top")).named("post");
    return { bodies: { base, post: post.translate(20, 0, 0) } };
  });
  const { model } = await build(pair());
  const p = model.parts[0]!;
  const name = (id: number) => p.steps.find((s) => s.id === id)!.name;
  assert.deepEqual(p.bodies.map((b) => [b.name, b.steps.map(name)]), [["base", ["base"]], ["post", ["post", "translate1"]]]);
  assert.deepEqual(p.steps.find((s) => s.name === "post")!.dir, [0, 0, 1]);
  assert.ok(p.faces.some((f) => f.id === "post.top") && p.faces.some((f) => f.id === "base.top"));
  const [base, post] = p.bodies.map((b) => b.faces.map((i) => p.faces[i]!.name));
  assert.ok(base!.length === 6 && base!.every((f) => f.startsWith("base.")) && post!.length === 3 && post!.every((f) => f.startsWith("post.")));
  assert.deepEqual(p.bodies.map((b) => b.edges.length), [12, 2]);
  const split = part("Split", () => box(4, 4, 1).union(box(4, 4, 1).translate(10, 0, 0)));
  await assert.rejects(build(split()), (e: CadError) => e.code === "NOT_ONE_SOLID");
});

test("a body keeps its color through transforms and booleans, and naming", async () => {
  const two = part("Two", () => ({
    bodies: {
      base: box(10, 10, 2).color("#E03").named("base").cut(cylinder(1, 5).color("#00ff00")).translate(0, 0, 1),
      post: box(2, 2, 5).named("post").translate(20, 0, 0),
    },
  }));
  const p = (await build(two())).model.parts[0]!;
  assert.deepEqual(p.bodies.map((b) => b.color), ["#ee0033", undefined]);
  assert.deepEqual(p.steps.map((s) => s.name).filter((n) => n === "base"), ["base"]);
  assert.throws(() => box(1, 1, 1).color("red"), /color/);
});

test("a surface keeps its color through surface ops, subd edits, and naming", async () => {
  const flat = surface([[[0, 0, 0], [10, 0, 0]], [[0, 10, 0], [10, 10, 0]]]);
  const plain = surface([[[20, 0, 0], [30, 0, 0]], [[20, 10, 0], [30, 10, 0]]]);
  const partWithSheets = part("Sheets", () => ({
    surfaces: {
      colored: flat.color("#0A4").named("colored").offset(1),
      plain,
    },
  }));
  const p = (await build(partWithSheets())).model.parts[0]!;
  const byName = Object.fromEntries((p.surfaces ?? []).map((s) => [s.name, s]));
  assert.equal(byName.colored?.color, "#00aa44");
  assert.equal(byName.plain?.color, undefined);
  const cage = subd({ points: [[0, 0, 0], [10, 0, 0], [10, 10, 0], [0, 10, 0]], faces: { top: [[0, 1, 2, 3]] } }).color("#f08").named("cage").extrude("top", 2);
  assert.equal(cage.color_, "#ff0088");
  assert.equal(cage.name, undefined);
  assert.throws(() => flat.color("blue"), /color/);
});

test("a surface trims with solids, joins an eave off its new edge, and thickens as one", async () => {
  const R = 50, Z = 15, r = Math.sqrt(R * R - Z * Z);
  const on = (a: number, rr = r, z = Z): Vec3 => [rr * Math.cos(a), rr * Math.sin(a), z];
  const dome = railRevolveSurface(path([R, 0]).arc([0, 0], [0, R], true).open(), circle(R)).named("dome");
  const ring = box(200, 200, 40).translate(0, 0, -20).cut(cylinder(r, 50).named("k").translate(0, 0, -25)).named("ring");
  const cap = dome.cut(ring);
  const tips = [on(-0.4, r + 14, -7), on(-0.05, r + 18, -9), on(0.3, r + 14, -7)] as const;
  const eave = multiSection([onEdge(cap, edges.between("dome", "k.side"), { tangent: "dome" }), spine(tips[0]).spline([tips[1], tips[2]])], {
    guides: [spine(on(-0.5)).spline([on(-0.45, r + 6, 5), tips[0]]), spine(on(0.4)).spline([on(0.35, r + 6, 5), tips[2]])],
  }).named("eave");
  const [alone, flap, joined] = (await Promise.all([thicken(cap, -2), thicken(eave, -2), thicken(cap.union(eave), -2).named("t")].map(facesOf))) as [PartResult, PartResult, PartResult];
  closeTo(joined.volume, alone.volume + flap.volume, 1);
  const ids = new Set(joined.faces.map((f) => f.name));
  for (const id of ["t.top.dome", "t.bottom.dome", "t.top.eave", "t.bottom.eave", "t.wall.eave"]) assert.ok(ids.has(id), `${id} in ${[...ids]}`);
  // The tree shows how the sheet was built: the union over its surfaces, the cut over its surface and tool.
  assert.deepEqual(joined.surfaces.map((f) => [f.name, f.op, f.from]), [["surface1", "union", [1, 2]], ["surface2", "cut", [3]], ["eave", "multiSection", undefined], ["dome", "railRevolveSurface", undefined]]);
  assert.deepEqual(joined.surfaces[1]!.tools, [ring.id]);

  const fails = (s: Parameters<typeof thicken>[0], message: RegExp) =>
    assert.rejects(facesOf(thicken(s, -2)), (e: CadError) => e.code === "BAD_SURFACE" && message.test(e.message));
  await fails(dome.cut(box(5, 5, 5).translate(0, 0, 200)), /removed nothing/);
  await fails(cap.union(surface([[[0, 0, 90], [0, 10, 90]], [[10, 0, 90], [10, 10, 90]]])), /one sheet/);
  assert.throws(() => dome.cut(), /at least one/);
});

test("a surface thicker than its tightest bend toward its far side is refused, not folded", async () => {
  // A tube of radius 3 with its normal out: thickening out never folds, thickening in folds at 3.
  const tube = railRevolveSurface(path([3, 0]).line([3, 10]).open(), circle(3));
  const thick = (t: number) => build(part("P", () => thicken(tube, t))());
  await thick(4);
  await thick(-2);
  await assert.rejects(thick(-3.5), (e: CadError) => e.code === "BAD_SHAPE" && /bends tighter than the thickness: radius 3 at/.test(e.message));
});

test("an open curve offsets to a slot, edges project into a sketch, and an extrude can cut", async () => {
  const fail = (f: () => ReturnType<typeof box>) => build(part("P", f)());
  const code = (c: string, text: RegExp) => (e: CadError) => e.code === c && text.test(e.message);
  // A slot around an L: two straight runs of 10, 1 to each side, round ends and a sharp outer corner.
  const slot = await facesOf(extrude(offset(path([0, 0]).line([10, 0]).line([10, 10]).open(), 1), 2).named("s"));
  closeTo(slot.volume, 2 * (2 * 20 + Math.PI), 1e-3);
  assert.deepEqual([...new Set(slot.faces.map((f) => f.name))].sort(), ["s.bottom", "s.side", "s.top"]);
  assert.throws(() => offset(path([0, 0]).line([1, 0]).open(), -1), /must be positive/);

  // A tilted cylinder's top circle seen from above is an ellipse.
  const c = cylinder(5, 10).named("c").rotate("x", 30);
  const shadow = await facesOf(extrude(project(onEdge(c, edges.of("c.top"))), 1).named("e"));
  // The kernel's volume of a wall swept from a rational spline is off by a few percent, so the cap's area tells.
  closeTo(shadow.faces.find((f) => f.name === "e.bottom")!.area, Math.PI * 25 * Math.cos(Math.PI / 6), 1e-6);
  // Offset inward and sketched, it is a ring.
  const rim = project(onEdge(c, edges.of("c.top")));
  const ring = await facesOf(extrude(sketch({ rim, inner: offset(rim, -1) }).profile("rim"), 1));
  assert.ok(ring.volume > 0 && ring.volume < shadow.volume * 0.5);
  const b = box(20, 20, 5).named("b");
  await assert.rejects(fail(() => extrude(project(onEdge(b, edges.of("b.top").parallel("x"))), 1)), code("BAD_PROFILE", /2 separate chains/));

  // A pocket cut straight into the body, named as one feature.
  const pocket = await facesOf(extrude(rect(4, 4), -2, onFace(b, "b.top"), { cut: b }).named("pocket"));
  closeTo(pocket.volume, 2000 - 32, 1e-6);
  assert.ok(pocket.faces.some((f) => f.name === "pocket.side[0]") && pocket.faces.some((f) => f.name === "b.top"));
  await assert.rejects(fail(() => extrude(rect(4, 4), 2, plane([0, 0, 10]), { cut: b })), code("CUT_NO_EFFECT", /removed nothing/));
});

test("a subd cage thickens into a mesh body that takes booleans, an upTo extrude and moves, keeping names", async () => {
  // A 3 x 3 grid of quads whose middle points are raised: a dome with its corners held.
  const points: Vec3[] = [];
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) points.push([i * 20 - 30, j * 20 - 30, i % 3 && j % 3 ? 20 : 0]);
  const quads = [0, 1, 2].flatMap((j) => [0, 1, 2].map((i) => [j * 4 + i, j * 4 + i + 1, j * 4 + i + 5, j * 4 + i + 4]));
  const skin = subd({ points, faces: { dome: quads } });
  const shell = thicken(skin, -2).named("shell");
  const post = extrude(circle(4), 40, plane([0, 0, -5]), { upTo: skin, offset: -1 }).named("post");
  const p = await facesOf(shell.union(post).cut(cylinder(1.5, 60).named("hole").translate(0, 0, -10)).translate(5, 0, 0));
  // The wall folds at the square's corners, so it lists as four faces.
  assert.deepEqual(p.faces.map((f) => f.id).sort(), ["hole.side", "post.bottom", "post.side", "shell.bottom.dome", "shell.top.dome", "shell.wall", "shell.wall~2", "shell.wall~3", "shell.wall~4"]);
  closeTo(p.bbox.min[0], -25, 1e-4);
  closeTo(p.bbox.min[2], -5, 1e-4);
  // The dome stays under its raised points, and the corners stay put.
  assert.ok(p.bbox.max[2] > 5 && p.bbox.max[2] < 20, `top at ${p.bbox.max[2]}`);
  // The post adds the column from its base up under the dome, which stands about 15 above it.
  const alone = await facesOf(shell);
  assert.ok(p.volume - alone.volume > Math.PI * 16 * 12 && p.volume - alone.volume < Math.PI * 16 * 25, `post ${p.volume - alone.volume}`);
  await assert.rejects(facesOf(shell.fillet(1, edges.of("shell.wall"))), (e: CadError) => e.code === "MESH_BODY");
  await assert.rejects(facesOf(extrude(circle(4), 40, plane([60, 0, -5]), { upTo: skin })), (e: CadError) => e.code === "BAD_SURFACE");
  assert.throws(() => subd({ points, faces: { a: quads } }, { levels: 0 }), /levels/);
});

test("a subd's cage edits chain as steps, each on the one before, and name the faces they add", async () => {
  // A flat 3 x 3 grid, its middle face a group of its own.
  const points: Vec3[] = [];
  for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) points.push([i * 20 - 30, j * 20 - 30, 0]);
  const quad = (i: number, j: number) => [j * 4 + i, j * 4 + i + 1, j * 4 + i + 5, j * 4 + i + 4];
  const rim = [0, 1, 2].flatMap((j) => [0, 1, 2].filter((i) => i !== 1 || j !== 1).map((i) => quad(i, j)));
  const flat = subd({ points, faces: { rim, mid: [quad(1, 1)] } }).named("flat");
  const boss = flat.extrude("mid", 10).named("boss").move("rim", [0, 0, -2]).named("sunk").crease("boss", "mid").named("sharp");
  const built = await build(part("P", () => ({ solid: thicken(boss, -1).named("t"), surfaces: { boss } }))());
  const p = built.model.parts[0]!;
  // Faces split at folds, not names: the boss's sides run on smoothly into a neighbor and are listed under it.
  const names = p.faces.flatMap((f) => [f.name, ...(f.also ?? [])]);
  for (const n of ["t.bottom.boss", "t.bottom.mid", "t.bottom.rim", "t.top.boss", "t.top.mid", "t.top.rim", "t.wall"]) assert.ok(names.includes(n), n);
  assert.ok(p.faces.some((f) => f.name === "t.top.mid" && !f.also), "the creased top of the boss is a face of its own");
  // The boss rises from the sunk rim; the steps list back to the first cage.
  assert.ok(p.bbox.max[2] > 5 && p.bbox.min[2] < -2, `z ${p.bbox.min[2]} to ${p.bbox.max[2]}`);
  const chain: string[] = [];
  for (let s = p.surfaces!.find((x) => x.shown); s; s = s.from ? p.surfaces![s.from[0]!] : undefined) chain.push(`${s.op} ${s.name}`);
  assert.deepEqual(chain, ["crease sharp", "move sunk", "extrude boss", "subd flat"]);
  await assert.rejects(build(part("P", () => thicken(flat.move("nope", [0, 0, 1]), 1))()), (e: CadError) => e.code === "BAD_CAGE" && /rim, mid/.test(e.message));
  // The shown surface carries its cage: the grid's points and its 24 edges.
  const shown = p.surfaces!.find((x) => x.op === "subd")!;
  assert.equal(shown.cage!.points.length, 48);
  assert.equal(shown.cage!.edges.length, 48);
});

test("a cage edit takes named points, and fades out over its falloff from a border", async () => {
  // A row of points along x, rising by a move of the set "row" that fades out from the point at x = -30.
  const points: Vec3[] = [];
  for (let j = 0; j < 2; j++) for (let i = 0; i < 7; i++) points.push([i * 10 - 30, j * 10, 0]);
  const quads = [0, 1, 2, 3, 4, 5].map((i) => [i, i + 1, i + 8, i + 7]);
  const flat = subd({ points, faces: { a: quads.slice(0, 1), b: quads.slice(1) }, sets: { row: [1, 2, 3, 4, 5, 6] } }, { levels: 1 });
  const lifted = flat.move("row", [0, 0, 10], { falloff: 20, from: "a" });
  const zOf = async (s: typeof flat) => (await build(part("P", () => ({ surfaces: { s } }))())).model.parts[0]!.surfaces![0]!.cage!.points;
  const z = (await zOf(lifted)).filter((_, i) => i % 3 === 2);
  // Points of "a", at x = -30 and -20, stay; x = -10 is halfway through the falloff, and x = 0 past it.
  assert.deepEqual(z.slice(0, 7), [0, 0, 5, 10, 10, 10, 10]);
  const half = (await zOf(flat.move("row", [0, 0, 10], { falloff: 40, from: "a" }))).filter((_, i) => i % 3 === 2);
  closeTo(half[2]!, 10 * (0.25 * 0.25 * (3 - 0.5)), 1e-6);
  assert.throws(() => flat.move("row", [0, 0, 1], { from: "a" }), /needs a falloff/);
  await assert.rejects(build(part("P", () => thicken(flat.extrude("row", 1), 1))()), (e: CadError) => e.code === "BAD_CAGE");
});

test("offset moves a surface along its normal, keeping its side and names, for a net and a subd alike", async () => {
  const plate = surface([[[0, 0, 0], [0, 10, 0]], [[10, 0, 0], [10, 10, 0]]]).named("plate");
  const up = await facesOf(thicken(plate.offset(1), 1).named("t"));
  closeTo(up.bbox.min[2], 1, 1e-6);
  closeTo(up.bbox.max[2], 2, 1e-6);
  // Thickened like a cut or union, its skins are named after the face they lie over.
  assert.deepEqual(up.faces.map((f) => f.id).sort().slice(0, 3), ["t.bottom.plate", "t.top.plate", "t.wall.plate"]);
  // Against the normal, the offset still faces up, so thickening by 1 grows back to the original plane.
  const down = await facesOf(thicken(plate.offset(-1), 1));
  closeTo(down.bbox.min[2], -1, 1e-6);
  closeTo(down.bbox.max[2], 0, 1e-6);
  const points: Vec3[] = [];
  for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) points.push([i * 10, j * 10, 0]);
  const flat = subd({ points, faces: { a: [[0, 1, 4, 3], [1, 2, 5, 4], [3, 4, 7, 6], [4, 5, 8, 7]] } });
  const sheet = await facesOf(thicken(flat.offset(2), -1).named("s"));
  closeTo(sheet.bbox.min[2], 1, 1e-4);
  closeTo(sheet.bbox.max[2], 2, 1e-4);
  assert.ok(sheet.faces.some((f) => f.id === "s.top.a"));
  assert.throws(() => flat.offset(2).move("a", [0, 0, 1]), /only offset and extend/);
});

test("extend runs a subd's sheet on past its open edges, and a mesh body's named edges project like a solid's", async () => {
  const points: Vec3[] = [];
  for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) points.push([i * 10, j * 10, 0]);
  const flat = subd({ points, faces: { a: [[0, 1, 4, 3], [1, 2, 5, 4], [3, 4, 7, 6], [4, 5, 8, 7]] } });
  const wide = await facesOf(thicken(flat.extend(5), -1));
  closeTo(wide.bbox.min[0], -5, 1e-4);
  closeTo(wide.bbox.max[1], 25, 1e-4);
  assert.throws(() => flat.extend(5).move("a", [0, 0, 1]), /only offset and extend/);
  // The plate's top edge, where it meets its wall, projected as an outline: a 20 x 20 square, extruded 1.
  const plate = thicken(flat, -1).named("p");
  const outline = project(onEdge(plate, edges.of("p.top").of("p.wall")));
  const block = await facesOf(extrude(outline, 1, plane([0, 0, 5])));
  closeTo(block.volume, 400, 1);
});

test("a placed mesh body moves with its place, and checks measure it", async () => {
  const points: Vec3[] = [];
  for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) points.push([i * 10 - 10, j * 10 - 10, 0]);
  const flat = subd({ points, faces: { a: [[0, 1, 4, 3], [1, 2, 5, 4], [3, 4, 7, 6], [4, 5, 8, 7]] } });
  const Plate = part("Plate", () => ({ solid: thicken(flat, -1).named("plate"), ports: { base: port([0, 0, -1], [0, 0, -1]) } }));
  const Block = part("Block", () => ({ solid: box(10, 10, 10).named("block"), ports: { top: port([0, 0, 10]) } }));
  const built = await build(assembly("A", () => {
    const plate = Plate(), block = Block();
    return {
      parts: { block, plate },
      mates: [mate(block.port("top"), plate.port("base"), { gap: 3 })],
      checks: [minClearance(plate, block, 2.5), minClearance(plate, block, 3.5)],
    };
  })());
  const placed = built.model.parts.find((p) => p.type === "Plate")!;
  closeTo(placed.bbox.min[2], 13, 1e-3);
  assert.deepEqual(built.model.checks.map((c) => c.pass), [true, false]);
});

test("pointsOn walks a drawn curve as the kernel builds it", () => {
  const open = pointsOn(path([0, 0]).spline([[10, 5], [20, 0]], { start: [1, 1], end: [1, -1] }).line([30, 0]).open(), 0.01);
  const near = (q: [number, number]) => Math.min(...open.map((p) => Math.hypot(p[0] - q[0], p[1] - q[1])));
  assert.deepEqual(open[0], [0, 0]);
  assert.deepEqual(open.at(-1), [30, 0]);
  assert.ok(near([10, 5]) < 0.01 && near([20, 0]) < 1e-9);
  // Points are no farther apart than about the step.
  assert.ok(open.every((p, i) => i === 0 || Math.hypot(p[0] - open[i - 1]![0], p[1] - open[i - 1]![1]) < 0.02));
  const ring = pointsOn(circle(10), 1);
  assert.ok(ring.every((p) => Math.abs(Math.hypot(...p) - 10) < 1e-9));
});
