import { test } from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
// @ts-expect-error the viewer is plain JavaScript
import { chain, cutMesh, insideCut, kindOf } from "../viewer/section.js";

// A 10 mm cube around the origin, its six faces as groups of [first triangle, triangles, face].
const cube = () => {
  const g = new THREE.BoxGeometry(10, 10, 10);
  return { pos: g.getAttribute("position").array, index: g.index!.array, groups: g.groups.flatMap((x, i) => [x.start / 3, x.count / 3, i]) };
};

test("a plane through a cube cuts its four sides into four 10 mm lines that close", () => {
  const { pos, index, groups } = cube();
  const byFace: Map<number, number[]> = cutMesh(pos, index, groups, new THREE.Plane(new THREE.Vector3(0, 0, 1), -1));
  assert.deepEqual([...byFace.keys()].sort(), [0, 1, 2, 3]);
  for (const segs of byFace.values()) {
    const lines: [THREE.Vector3[]] = chain(segs);
    assert.equal(lines.length, 1);
    assert.equal(kindOf(lines[0]), "line");
    assert.ok(Math.abs(lines[0][0]!.distanceTo(lines[0].at(-1)!) - 10) < 1e-9);
    assert.ok(lines[0].every((p) => Math.abs(p.z - 1) < 1e-9));
  }
  const all = [...byFace.values()].flat();
  const u = new THREE.Vector3(1, 0, 0), v = new THREE.Vector3(0, 1, 0);
  assert.equal(insideCut(all, new THREE.Vector3(2, 3, 1), u, v), true);
  assert.equal(insideCut(all, new THREE.Vector3(6, 0, 1), u, v), false);
});

test("chained segments of a closed loop end on their first point", () => {
  const square = [0, 0, 0, 1, 0, 0, 1, 1, 0, 1, 0, 0, 0, 1, 0, 1, 1, 0, 0, 0, 0, 0, 1, 0];
  const [loop] = chain(square);
  assert.equal(loop.length, 5);
  assert.ok(loop[0].equals(loop.at(-1)));
  assert.equal(kindOf(loop), "curve");
});
