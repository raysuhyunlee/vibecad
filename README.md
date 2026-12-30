<p align="center">
  <img src="docs/assets/logo.png" alt="vibecad" width="720">
</p>

A CAD for agents, and a feedback system for humans. Parts are typed TypeScript objects, dimensions are their interfaces, and you steer the agent by pointing at the live model and talking.

## Try it

Needs Node 24+. Feedback needs a logged-in `claude` or `codex` CLI.

```bash
npm install
npm run app           # run the desktop app
just build            # package it into dist/
```

Open a project folder in the app, for example `examples/servo-bracket`, and pick a file. Click faces or edges to measure them. Press `D` for the pen, click a face to pin it, then hold Space and talk, or type. `X` cuts a section. `F` fits, `Esc` clears.

Settings live in `~/.vibecad/config.json`: `agent`, `model`. Voice runs locally; its model downloads on first use.

## A part

A part or an assembly is one instance, something you produce. A factory is the code that makes them. A modeling file, `*.cad.ts`, is one instance: its default export. Other `.ts` files are plain code, such as factories several instances share. STEP files open directly in the app, and `importStep("motor.step")` brings one into a part.

```ts
const Plate = part("Plate", (p: { hole: number }) => ({
  solid: box(40, 20, 5).named("base")
    .cut(cylinder(p.hole, 10).named("bore").translate(0, 0, -1)),
  ports: { top: port([0, 0, 5]) },
}));
export default Plate({ hole: 3 });
```

Sketch on a named face, sweep along a spine, loft through sections, wrap a sketch onto a curved face, shape freeform surfaces from a control net, or blend one through section and guide curves, tangent to a face. Trim a surface with solids, with curves drawn on it, or against another surface, round its seams, and sew surfaces into one sheet before thickening it. Click a surface in the model tree and drag its control points; the app writes them back to the source. For organic shapes, `subd(cage)` smooths a control cage into a mesh body, whose booleans with any solid take milliseconds; its cage edits, such as `move`, `scale` and `extrude`, are steps in the tree like features.

```ts
const base = box(40, 20, 5).named("base");
const post = extrude(circle(3), 10, onFace(base, "base.top")).named("post");
const pipe = sweep(circle(1), spine([0, 0, 0]).line([0, 0, 20]).tangentArc([0, 10, 30])).named("pipe");
const neck = loft([{ profile: rect(20, 20), on: plane([0, 0, 0]) }, { profile: circle(5), on: plane([0, 0, 30]) }]).named("neck");
const vent = neck.emboss(roundedRect(6, 3, 1), "neck.side[0]", -2).named("vent");
const skin = surface([[[-10, -10, 6], [-10, 10, 6]], [[0, -10, 12], [0, 10, 12]], [[10, -10, 6], [10, 10, 6]]]);
const lid = thicken(skin, 2).named("lid");
const flap = multiSection([onEdge(base, edges.between("base.top", "base.right"), { tangent: "base.top" }), spine([35, -8, 0]).line([35, 8, 0])]);
const roof = box(16, 16, 10).split(skin).named("roof");
const cap = thicken(railRevolveSurface(path([30, 0]).spline([[24, 12], [0, 20]], { start: [0, 1], end: [-1, 0] }).open(), circle(30)), 2).named("cap");
```

Standard and shared parts come from libraries, folders of instances: `import bolt from "lib:std/bolt-m3x8"`. Factories that make them come from factory folders: `import { bearing } from "factory:std"`. Add your own as folders in the project's `libs/` or `factories/`, or in `~/.vibecad/`.

An assembly imports other files' instances, `import plate from "./plate.cad.ts"`, and `place(plate)` places one again. Each part is built once and kept in `.vibecad/builds`, so an assembly reuses it.

Joints make an assembly move, and `motions` animate them; play one from the app's joint panel. Drag a joint's slider in the app, or set a pose from the CLI with `--pose pan=30`. `vibecad test` checks `noCollision` across the joint's range.

```ts
const pan = revolute(servo.port("shaft"), horn.port("hub"), { min: -90, max: 90 });
const sweep = motion([{ t: 0, pose: { pan: -90 } }, { t: 1, pose: { pan: 90 } }, { t: 2, pose: { pan: -90 } }]);
return { parts: { servo, horn }, joints: { pan }, motions: { sweep }, checks: [noCollision(horn, servo, { joint: pan })] };
```

## Directory Structure

```text
src/       language, evaluator, CLI, preview server, agent adapters
viewer/    live preview
libs/      built-in libraries of instances
factories/ built-in factories
examples/  sample projects
spec/      specifications
docs/      tutorials
test/      tests
```

## Spec Index

| Document | Ownership |
| --- | --- |
| `spec/overview.md` | Tech spec: principles, stack, language, feedback loop, sessions |
| `spec/surface-modeling.md` | Proposal, on hold: every operation on faces, solids judged when the faces close |
| `docs/tutorial.md` | Modeling tutorial for agents: project layout, instances and factories |
| `docs/guide-ko.md` | Install and usage guide for Korean users |
| `docs/release-notes-guide.md` | Guide for editing GitHub release drafts and `release-notes.json` |
