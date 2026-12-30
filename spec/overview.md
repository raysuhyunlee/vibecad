# vibecad tech spec

- summary: a CAD for agents, and a feedback system for humans

## key principles

- occt kernel, pinned as wasm: same binary and geometry on every OS; mesh bodies use Manifold, also pinned as wasm
- declarative: code is pure TypeScript that returns a feature graph; only `src/eval.ts` and `src/mesh.ts` touch the kernels
- a part or an assembly is one instance, made to be produced, so a project has a finite set of them; a factory is the code that makes them
- object oriented: a factory is typed, params are its dimension interface, ports are its connections
- a part is made of bodies: a body is one connected solid with its own feature history; a feature is one operation vibecad supports, a primitive, a boolean, a transform and the like
- one file, one instance: a `*.cad.ts` file default-exports one part or assembly, so every one can be built and viewed alone
- files are modules: assemblies import the instances of other `*.cad.ts` files; factories live in plain `.ts` files
- libraries and factories are shelves anyone can add to: a library is a folder of instances, a factory folder holds code that makes them; built-in features like `extrude` are factories too
- everything is a function: built-in features and user functions have the same shape
- general and simple tools: a tool does one thing that many models need, and a special case is made by combining tools, not by an option or a tool for that case alone, as a cutter that crosses a skin is `thicken(skin.offset(d), t)`, not a thicken with a range
- agent first: every capability is a CLI command that prints JSON; errors carry code, source line and hint
- the CLI takes actions; settings live in `~/.vibecad/config.json`
- select by meaning, never by index: `edges.of("base.top").parallel("x")`
- every face traces back to a name and a source line, through kernel history
- git is the source of truth: source and lockfile are tracked, build output in `.vibecad/` is not
- bring your own agent: vibecad never ships or embeds one

## tech stack

- cad language: TypeScript, run with Node type stripping (Node 24+)
- kernel: OCCT 8 via `occt-wasm` (exact version pinned, LGPL-2.1)
- mesh kernel: Manifold via `manifold-3d` (exact version pinned, Apache-2.0)
- renderer: three.js in a local web page, no build step; agents use `vibecad render` (shaded PNG of the build's meshes)
- server: Node `http` with server-sent events, bound to 127.0.0.1
- voice: Whisper small, run locally with transformers.js
- agents: `claude` and `codex` CLIs
- desktop app: Electron, which runs `vibecad dev` on its own bundled Node and shows it in a window

## language

- primitives: `box cylinder cone sphere knurl thread extrude revolve railRevolve sweep loft thicken`
- placement: `box` is centered on XY with its base at z=0, not centered on z; `cylinder` and `cone` stand on z=0 about +z; `sphere` is centered on the origin
- every primitive takes `on`, a `plane` or `onFace`, as its last argument, and is built on it as on XY: `cylinder(r, h, plane([x, y, z]))`, `knurl(r, h, opts, on)`; face names do not change
- cost: each boolean is a full kernel operation, so hundreds of cuts one by one can take minutes or run out of memory; combine tool bodies into one first, or build a pattern another way
- `knurl(radius, height, { pitch, depth, pattern, angle })` is a knurled cylinder placed like `cylinder`, with `radius` over the crests and faces `side top bottom`; `pattern` is `diamond` (grooves at +-`angle` from the axis, default 30), `pyramid` (grooves along and around the axis) or `straight`
- a knurl is built from flat faces between crests and groove crossings, with no booleans, so it takes well under a second; the tooth count around and the row count up are rounded to whole numbers, so the pitch and a diamond's angle shift slightly to fit, and a pyramid's ends lie on a ring groove
- `thread(radius, height, { pitch, depth, left })` is a threaded rod with 60 degree flanks placed like `cylinder`, with `radius` over the crests, flat ends and faces `side top bottom`; `depth` defaults to 0.5413 x `pitch`; cut it from a part to tap a hole, with `radius` the hole's major radius
- a thread is built from flat triangles like a knurl, because the kernel silently fails to cut a swept helix where it crosses a coaxial cylinder; renders draw every triangle edge, so a thread looks dark
- a `cut` that removes no volume fails with `CUT_NO_EFFECT`; it is told by the result having no face on a tool, not by volumes
- the volumes a build reports, of each part and each step, are measured on the display mesh, within about 0.1 percent, because the kernel's exact volume takes seconds on a solid of many spline faces; exact mass properties are left for a later feature
- so are the area and center `model.json` lists for a spline face; other faces' are exact
- a `union` smaller than one of its inputs fails with `BAD_SHAPE`, since the kernel can lose a body that only touches another
- import: `importStep(file)` loads a STEP file as a solid, with its path relative to the calling source file
- a STEP file is an assembly: a body that stays several solids from one import becomes a body per solid, named after the lowest STEP instance that holds it, with the file's `__:1` suffix dropped and repeats numbered `-1`, `-2`; the part's only `body` takes the names as they are, another body prefixes its own, `motor.HORN`; each lists the body's features
- an imported file has no feature names, so its faces are `<feature>.face[i]` in file order; replacing the file can renumber them, so prefer selecting the whole feature, `edges.of("motor").curve("circle")`
- STEP files are tracked in git, because `diff` builds revisions from git; saving one in the project rebuilds
- a STEP file is also an entry: every command and the app open it directly as one part named after the file, with no ports and no TypeScript source
- profiles: `polygon rect circle roundedRect path closedSpline offset project sketch`
- `circle(r, c)`, `rect(w, h, c)` and `roundedRect(w, h, r, c)` are centered on `c`, by default the origin
- `path(start)` builds a closed outline: `line(to) arc(center, to, ccw) forward(length) tangentArc(to) spline(through, { start, end }) tangentSpline(through, end) round(r) named(name) close()`; `open()` in place of `close()` ends it as an open curve, only for making surfaces
- a spline passes through its points as one curve; an end with no given tangent takes the direction of a parabola through the nearest three points, and a spline to one point needs both tangents
- a spline is a cubic with chord-length knots, as OCCT builds it, but vibe-cad scales each end tangent from the points at that end; OCCT scales the end tangent from the first points, which bulges the end
- `round` cannot touch a spline; put a line or arc between them
- `closedSpline(points)` is a smooth closed outline with no seam, and one wall, `side`
- it is a periodic cubic with chord-length knots, smooth to curvature at every point, so its shape does not depend on which point comes first; OCCT's periodic interpolation is not used, since it doubles the knot at the first point
- `offset(profile, distance)` moves an outline outward, or inward when negative, whichever way it was drawn; corners stay sharp, and offsets chain; where the kernel cannot keep them sharp, as at a joint a fraction of a degree off tangent or on a long spline bent tighter than the distance, the outline is approximated within 0.001 mm by tangent arcs, which the kernel offsets with round corners, and the offset is fitted again as one cubic per source segment and smooth run, so a notch narrower than the distance closes cleanly
- an offset wall keeps the name of its nearest segment; the kernel can split an offset spline, so its wall gets `~2` and so on
- an offset that leaves anything but one outline is `BAD_OFFSET`
- `offset(curve, distance)` of an open curve, from `path().open()`, is the outline around it, `distance` away on both sides, with round ends, like a slot an end mill cuts; its wall is `side`, and `distance` is positive
- `project(onEdge(solid, edges), on)` is the selected edges, which must make one closed chain, projected along the plane's z onto it, as an outline in its sketch; use the plane of the feature that takes it, by default XY; it is exact, since projecting moves a curve's poles; its wall is `side`, and it offsets and sketches like any outline
- a chain that is not one, or whose projection does not close or crosses itself, is `BAD_PROFILE`
- `sketch({ name: outline, ... })` takes closed outlines, an array of them named `name[i]`, and splits the plane into the regions they bound, its profiles; a profile's id is the names of the loops it lies inside joined by `&`, in any order, so two overlapping circles `a` and `b` make `a`, `b` and `a&b`; pieces that share an id are picked together
- `sk.profile(...ids)`, `sk.at(...points)` and `sk.all()` pick profiles as one profile for an extrude or revolve; picked neighbors are one face, with no wall between them; an id or point that picks nothing is `BAD_PROFILE`, and its hint lists the ids
- a picked profile's walls are named for their loops: the loop's name for an outline of one segment, else `name.<segment name>` or `name.side[i]`
- offset an outline before sketching it; sweep, loft, railRevolve and emboss take one outline; picked profiles apart make several solids, so they suit a cut tool, not a body
- sketch planes: `plane(at, z, x)`; `extrude(profile, height, on)` and `revolve(profile, axis, degrees, on)` sketch on it and sweep along its +z, or turn about the sketch's own axis
- `extrude(profile, height, on, { upTo, offset })` stops at the surface `upTo`, moved `offset` along its normal, as a pocket or pad up to a surface does: it keeps the prism where it lies before the surface along the extrude; the surface must stop the whole profile, as CATIA's must, so where it does not reach under the profile, seen along the extrude, is `BAD_SURFACE`, since nothing says where the extrude should end there; the face on the surface takes the far cap's name; a height that stops short of the surface, or a prism wholly past it, is `BAD_SURFACE` too; a nonzero offset is the surface thickened by it, with thicken's limits, and its far skin is what must cover the profile, which it misses near an edge the surface falls toward
- a groove pattern on a sheet is cut from the sheet itself, as CATIA does: trim the panels out with `surface.cut` and prisms of their outlines, which projects them onto the sheet, thicken what is left by the depth, and cut that from the solid; the grooves are as deep everywhere along the normal and end where the sheet does
- `extrude(..., { cut: body })` is `body` with the extrude cut away, in one feature: the walls take the extrude's name, and a cut that removes nothing is `CUT_NO_EFFECT`
- a plane's sketch y is z cross x; without x, the sketch's x is world X projected onto the plane, or world Y when z is near X
- face names are the same on any plane
- sketching on a face: `onFace(solid, face, { x, at })` works wherever a plane does, and stays on the face when the solid's dimensions change
- `face` is a face id of that solid at that feature; +z points out of the solid, and the origin is the center of the face's outline, moved by `at` in sketch units, so a hole does not move it
- x follows the plane rule; a sketch going into the solid has a negative height
- a curved face is `FACE_NOT_FLAT`; a face split in pieces is `AMBIGUOUS_FACE`, and its hint lists the ids `base.top~1`, `base.top~2`; plain `base.top` names every piece
- `spine(start)` builds an open 3D curve: `line(to) arc(through, to) tangentArc(to) spline(through)`; `helix(radius, pitch, height, { left })` runs about +z from `[radius, 0, 0]`
- `sweep(profile, spine, { x })` puts the sketch's origin on the spine's start, with +z along the spine, and x follows the plane rule; to place a helix, move the solid
- a sweep keeps its profile from twisting and miters sharp corners; on a helix the profile turns with the curve
- each further spine segment repeats the wall names with `~2` and so on
- `loft([{ profile, on }, ...], { ruled })` blends two or more sections, each on a plane or a face; `ruled` makes straight walls between them
- loft walls are named from the first section's segments, and a section with fewer or more segments can split them with `~2`
- a sweep or loft that is not one valid solid is `BAD_SHAPE`
- `railRevolve(profile, rail, on)` turns a section a full turn about the plane's +z, following the rail; the rail is a closed outline in the plane's x and y around the axis, at height 0
- the section is the true cut on +x, x the radius and y the height, and must pass through the point where the rail crosses +x; that point traces the rail, and each other direction scales the section from the axis by the rail's reach there over its reach on +x
- a rail revolve is exact: each face is the product of a rail segment and a section segment as NURBS; walls take their section segment's name, with `~2` for each further rail segment, and a segment on the axis makes no face, and a flat segment makes a plane
- a section across the axis or off the rail is `BAD_PROFILE`; a rail that does not go around the axis, or crosses +x more than once, is `BAD_RAIL`, and one that another ray from the axis crosses twice can make `BAD_SHAPE`
- `surface(net, { degree, weights })` is a freeform NURBS surface from a grid of control points, `net[i][j]` with i along u and j along v; it passes through the four corners and is pulled toward the other points, harder with a larger weight; degree is per direction, default cubic or less, and knots are uniform; the normal is u cross v
- `surface.named(name)` names it; the name is not part of a feature's key
- a surface is a value, not a solid: `thicken(surface, thickness)` makes it a solid along the normal, or against it when negative, with faces `top` on the normal's side, `bottom`, and a wall per net edge, `u0 u1 v0 v1`; one as thick as or thicker than the surface's tightest bend toward the side it grows is `BAD_SHAPE`, with the radius and place, since its far side would fold over itself; the bend is sampled on a grid over each face, so a fold narrower than the grid can pass
- fits are within 0.001 mm, the usual tolerance of CAD models: a tighter one adds spans that slow every boolean after it many times over; a fit starts from the knots it must have and halves only the spans that miss, so a bend adds knots near it alone
- the far side of a thickened surface is fitted as bicubic NURBS, starting from its own face's knots doubled, since an offset's curvature jumps there; its curved edges are cubics and the walls from them are ruled again, and planes stay planes; the kernel's own offset faces give wrong volumes where the surface has many spans, and its conversion gives degree 14 and hundreds of poles, which slow every later boolean several times; where the fit fails, the kernel's conversion is used
- `thicken` takes only a surface that is tangent-continuous to 0.1 degree, and curvature need not match; one with a crease is `BAD_SURFACE`, with its angle and place: between faces, at a kink in a degree 1 net, or at the tip where a section reaches the axis at a slope; showing a surface and `split` allow creases
- a crease within 0.1 degree is kept, not smoothed, and parts or overlaps the far side by about the thickness times the angle in radians, 0.0035 mm at 2 mm; the kernel can still fail on one, which is `BAD_SHAPE`
- `multiSection([a, b, ...], { guides })` is a surface through two or more open section curves in order, following the guides; a curve is a `spine` or `onEdge(solid, edges, { tangent })`, the solid's selected edges as one chain; u runs along the sections and v from the first to the last
- every guide crosses every section, within 0.05 mm, and is bent to meet it exactly; the outer two of several guides trim the sections; a closed edge needs two, and the part used leaves out the widest gap between them; of several chains, the one nearest the guides is used
- `tangent` names the solid's faces along the first or last section, one beside each edge; the surface leaves them in their tangent plane, and its normal agrees with theirs, the first section's if both have one; a guide that ends there with a spline takes its direction from the face, and any other guide must leave within 1 degree of it
- sections and guides are smooth to 1 degree, and each is used only between its crossings, so a corner past them is allowed; sections do not touch
- the surface is a bicubic net fitted within 0.001 mm of the exact blend and 0.02 degrees of tangent where it is checked, at and between its interpolation sites, with the net's own knots; the blend reads each curve exactly, and the net has a double knot where a section's edges join and where a tangent face's spline knots cross its section, since the blend's curvature can change at once there; its points cannot be dragged; curves that do not fit these rules are `BAD_SURFACE`
- `railRevolveSurface(section, rail, on)` is `railRevolve` with an open section, and makes a surface; tools that make a surface are separate from those that make a solid, so the result's type never depends on whether an outline is closed
- it follows the same rules, and may reach the axis only at its ends; its normal is on the right of the section's direction of travel, so a section drawn upward has it facing out; a section and rail that do not make one connected shell are `BAD_SURFACE`
- it is a shell, not one net: each rail curve and section curve make a face, so a spline makes one however many points it has, and a `closedSpline` rail makes one all the way around; an arc over a quarter turn is cut, exactly, because the kernel cannot thicken a full circle as one face; a flat piece makes one plane
- thickened, its skins are `top` and `bottom`, followed by the section segment when it has a name, `top.rim`, or there are several, `top[0]`; plain `top` names them all; its walls are `start` and `end`, by the section's ends, and an end on the axis has none
- thickening makes walls square to the surface, so to join a thickened surface to the solid it leaves, the solid's wall there must be square to its face too, or run under the new wall; a wedge between them leaves the bodies touching only along an edge; a union with faces from a `multiSection` treats gaps up to 0.01 mm as touching
- `surface.cut(...solids)` trims a surface, removing what lies inside the solids; `surface.union(...surfaces)` sews surfaces that meet edge to edge, within 0.01 mm, into one sheet whose normal agrees with the first's; both make a surface, and one that removes nothing or all of it, or does not join into one sheet, is `BAD_SURFACE`
- a surface's faces are named: a net's or multiSection's face takes the surface's name, `eave`, a rail revolve's faces add their section segment's, `skin.shoulder`, as its thickened skins do, and a cut or union keeps the names of the faces it came from
- `surface.trim({ key: spine, ... }, { keep })` splits a surface by curves drawn on it and keeps the pieces nearest the `keep` points; each curve is pulled onto the surface along its normal, passing through every point it is drawn through, so a point on the surface stays put; between a spline's points the cut blends smoothly rather than following the spline exactly, so a few points make a light edge that later features handle faster; an open curve must run past the surface's edges; the new edges are named `<trim name>.<key>`, as in `edges.between("skin.shoulder", "trimmed.openFront")`; a trim that cuts nothing off is `BAD_SURFACE`
- `surface.trim(other, { keep: [a, b, ...] })` splits both surfaces where they cross, in one pass so the pieces share the new edges, and keeps the pieces that hold the keep points, joined across edges the split did not make, sewn into one sheet whose normal agrees with the first's; it needs a kept piece of each; where they cross must run to the edges of both, or a surface is not split there and both of its sides stay; surfaces that do not cross, or kept pieces that do not join, are `BAD_SURFACE`; the faces keep their surfaces' names, so the seam is `edges.between("skin.shoulder", "eave")`
- `surface.fillet(r, edges)` rounds edges between two faces of a sheet: a ball of radius r rolled along each chain, on the side where the faces meet at less than a flat angle, touches each face along a line; each face is cut back to its line, along its normal as trim cuts, and a strip blended tangent to both, as a `multiSection` with `tangent` at both ends, fills the gap; the strip is a face named after the fillet; it is a tangent blend, not an exact circular arc, within a few percent of r; the lines are carried on past an open chain's ends until they leave their faces, so the chain should run to the sheet's edges; a ball that does not fit, faces that meet nearly flat, or a cut that leaves no sheet are `BAD_SURFACE`
- `subd(cage, { levels })` is a subdivision surface: `cage` is `{ points, faces: { name: [[i, j, k, ...], ...] }, creases, sets }`, `sets` naming groups of point indices for edits that move some points of a face and not others, such as one ring, faces of point indices counterclockwise seen from the normal's side, grouped by name; Catmull-Clark splits each face in four `levels` times, default 3, from 1 to 5; open edges and `creases`, point index pairs, stay sharp and follow the cubic B-spline of their points, and a point on one face only, or on three or more sharp edges, stays put
- an edge with more than two faces, or a face with fewer than three points or an index off the cage, is `BAD_CAGE`
- a subd's cage edits chain on it, each a step on the one before, so a change to an early one carries through: `move(sel, by, { falloff, from })` and `scale(sel, factor, origin, { falloff, from })` move the selected points, a zero factor flattening them onto origin's plane; with `falloff`, in mm, a point takes none of the edit at the border and all of it that far away, rising smoothly, the border being the points of `from`, else the selected points next to unselected ones; `extrude(sel, distance)` moves the selected faces out along their normal as one region, keeping their groups, and adds faces round its edge as the group named after the step; `crease(sel, other)` keeps sharp the edges between two selections, or round one without `other`; `sel` is a face group or point set name, or several, and a name selects its group or set and those under it, `skirt` selecting `skirt.front`; `extrude` and `crease` take face groups only; a selection of no faces is `BAD_CAGE`, with the groups
- a subd and each of its edits are surfaces in `model.json`, op `subd` or the edit's, each with `from` the step before, so the model tree lists the edits under the feature that uses the last, a row shows the subdivided sheet as it was after that edit with its control cage, `cage: { points, edges }`, drawn over it in grey points and accent lines, and double-clicking edits that call
- `thicken(subd, thickness)` makes a mesh body: the subdivided sheet moved along its point normals, faces `top.<group>` and `bottom.<group>` as thicken names them, and `wall` along the open edges; it is a mesh, so a thickness that folds the sheet over itself is `BAD_SHAPE`
- `extrude(profile, height, on, { upTo: subd, offset })` stops at the subdivided sheet as at a surface, and makes a mesh body
- a mesh body's faces carry only triangles, one face per name; the face list and the viewer split them instead where the triangles fold by 28 degrees or more, the angle the viewer draws a step's lines at, above the 17 degrees a meshed curved tool can fold by and below any real corner; slivers never join two faces, so a smooth run is one face whatever its names and a groove parts two; each takes the name over most of its area and lists the rest in `also`; selections still take the faces by name; it takes `union`, `cut` and `intersect` with any solid, which are done in Manifold on the other solid meshed within 0.01 mm, so a mesh body boolean takes milliseconds where a spline one takes seconds; it takes `translate`, `rotate`, `mirror` and `scale`; any other feature is `MESH_BODY`, so fillet and shape a tool before it meets one
- a mesh body's sizes, areas and volumes are its triangles', and its faces' `surface` is `mesh`; its edges are where two faces of different names meet, chained from the triangles and fitted as cubics through points about 1 mm apart, with pieces under 0.05 mm, left where three faces meet, closed up; `edges.of` and `between` select them, so `onEdge` and `project` take them as a solid's, and other filters select none; the app does not draw them
- the kernel cannot move, measure or intersect a mesh body's faces, so placing one moves its triangles, and a check's distance and overlap with one are Manifold's
- `surface.offset(distance)` moves a surface along its normal, against it when negative, keeping its side and its faces' names; a net, multiSection or rail revolve surface takes thicken's far skin, with its fit and its limits, and its open edges lose their names; a subd's offset moves the subdivided sheet's points along their normals, as thicken does, so it, and `extend`, are a subd's last steps, and a cage edit after either is an error
- `surface.extend(distance)` runs a surface on past its open edges along itself, keeping its faces' names; only a subd takes it so far, adding a strip at each open edge of its subdivided sheet, square to the edge in the tangent plane; a closed sheet is `BAD_SURFACE`
- a boolean cutter should cross the faces it cuts, not lie on them: two mesh faces on the same place, such as a cutter's top on the skin it was made from, leave zero-thickness films; offset the cutter's surface past the skin first, and extend it past the skin's edge where it reaches one
- `surface.mirror(normal, point)` reflects a surface in the plane through point square to normal; its faces and open edges keep their names, so half of a symmetric sheet can be built and joined to its reflection with `union`, which is cheaper than building the whole and cheaper than mirroring the thickened solid
- `onEdge` takes a surface too; a trimmed surface's new edges lie beside the tool face that cut them, so `edges.between("skin.shoulder", "open.edge")` selects them, and `tangent` names the surface's faces
- thickened, a cut or union has `top.<face>` and `bottom.<face>` for each of its faces and `wall.<face>` for the wall rising from each face's open edges; it must be smooth across its seams like any surface, so a joined surface should leave the other tangent, as a multiSection with `tangent` does
- the kernel cannot thicken some trims, such as a sphere trimmed by a cone through its center, which is `BAD_SHAPE`
- `solid.split(surface, { keep })` trims the solid, keeping the side against the normal, or along it with `keep: "above"`; it cuts the surface swept along its mean normal, so the surface must reach past the solid and every line along that normal must cross it once; the new face takes the feature's name; a surface that falls short, misses the solid, or removes all of it is `BAD_SURFACE`, and so is a `railRevolveSurface` with an overhang or a face along its mean normal, such as a tube or an upright wall
- `pointsOn(curve, step)` is points along a path, open or closed, or a closed spline or circle, in order and no farther apart than about `step`, each on the curve exactly as the kernel builds it, so a drawn curve can lay out other geometry such as a subd cage's rings; it takes lines, arcs and splines
- `round(r)` rounds the corner at the current point, against lines or arcs; to round the start, end on it with an explicit `line(start)`
- bad geometry stops at the call: an arc end off its circle, a round that does not fit or has no corner
- `outerTangent(c1, r1, c2, r2, side)` gives the touch points of a line tangent to two circles
- features: `union cut intersect fillet chamfer shell offset emboss split translate rotate mirror scale`
- `solid.emboss(profile, face, depth, { x, at })` wraps a sketch onto a face of any shape and thickens it along the face's normal, cutting when depth is negative and adding when positive; a cut through a wall needs a depth past it
- the sketch is the face unrolled: x is distance along the surface in one parameter direction, then y in the other, so it is exact on a face that bends one way, such as a cylinder or a cone, and stretches slightly on one that bends both ways
- the origin is the middle of the face's parameter range, moved by `at`; x follows the plane rule in the tangent plane there, snapped to the nearer parameter direction, and y is the normal cross x
- a sketch crosses a closed face's seam, and runs past an edge of a plane, cylinder or cone, whose surface runs on; past the edge of any other face, or where a face closes up, such as a pole, or when it does not wrap as one patch, it is `BAD_PROFILE`; to open the edge of a NURBS face, extend the face past it and cut the extra off
- emboss walls take their segment's name, and the far face is `floor` for a cut and `top` for a raise
- an emboss on a NURBS face can take seconds, because the kernel intersects its walls with the solid's spline faces
- `solid.offset(distance)` moves every face out, or in when negative, rounding edges as they grow; faces keep their names, and new round faces take the feature's; one that does not leave one valid solid is `BAD_SHAPE`
- `solid.scale(sx, sy, sz, origin)` scales about origin, one factor scaling evenly; factors are positive, so flip with `mirror`; an uneven scale turns analytic faces into splines, but faces keep their names
- structure: `part assembly port mate revolute slider named place`; `part` and `assembly` define factories, and each call makes one instance
- a part's build returns a solid, `{ solid }`, or `{ bodies: { name: solid } }`, and may add `surfaces: { name: surface }` to show them as sheets; a part of surfaces alone has no bodies and an empty shape; one solid is the body `body`; giving both, or neither bodies nor surfaces, is an error, and a body that is not exactly one solid, and not split by its STEP instances, is `NOT_ONE_SOLID`
- `solid.color("#rrggbb")`, or `"#rgb"`, colors the body it makes; it is not a feature and leaves the geometry and feature keys alone; a transform, boolean, fillet, chamfer, shell, offset, emboss, split or cutting extrude keeps its first input's color, so a body takes the color of the solid it was built up from; `model.json` lists it as the body's `color`; the app and `render` shade the body in it, uncolored bodies grey, and a STEP export carries it; STEP colors are not read on import
- `surface.color("#rrggbb")`, or `"#rgb"`, uses the same interface to color the sheet a surface makes; a surface op (`cut`, `trim`, `union`, `fillet`, `mirror`, `offset`) or `subd` edit keeps its base surface's color, and `named()` preserves it; `model.json` lists it as the surface's `color`; the app and `render` shade the sheet in it, uncolored sheets blue-grey; STEP export carries no surfaces
- a part's faces keep their feature names across bodies, so face ids do not name the body; `model.json` lists each part's `bodies` as `{ name, steps }`, the ids of the steps first reached from that body in build order, the body last
- links: mates and joints join parts into one tree, growing from the ground, or else the first part; a closed loop is `OVER_CONSTRAINED`
- ground: an assembly's `ground: mate(world, port)` fixes that part facing the world frame (origin, +z up, x along +X), with `gap` and `angle` as in a mate; only the entry's ground counts, and `world` anywhere else is `BAD_MATE`
- joints: `revolute(a, b, { angle, min, max, gap })`, default range -180 to 180; `slider(a, b, { min, max, travel, angle })`; both are named in an assembly's `joints`
- motions: `motion([{ t, pose }, ...])` animates joints through keyframes, `t` in seconds rising from 0, `pose` by joint path from its assembly; each joint eases between the keys that set it and holds outside them; `ease` (`linear in out inOut step`, cubic, `step` jumps at the key) shapes the way into a key, set per key or as `motion(keys, { ease })`, `linear` by default; named in an assembly's `motions`, a path like a joint's. A bad `t` or ease, or an empty motion, is `BAD_MOTION`; an unknown joint or out-of-range value is `NO_SUCH_JOINT` or `JOINT_OUT_OF_RANGE`
- assembly sequence: every assembly has one, derived from its links with no source of its own; a part goes in once the part it mates or joints to is in, and of the parts ready, the first in the leaf order of `parts` goes first; the ground part, or else the first part, starts it
- each step comes in along its link's fixed port +z at the build pose, the direction a positive gap separates; a grounded part comes in along world +z; `model.json` carries it as `sequence: [{ part, on, axis }]`, and build output lists the part paths
- a joint's value lives in the source; `--pose` and the viewer only override it. Its path is `sub/name`, and a value outside its range is an error
- a positive angle turns the moving part about its own port's +z; a positive travel separates the ports along the fixed port's +z
- instance: a `.cad.ts` file's default export, `export default Bracket({ ... })`; without one it is `BAD_ENTRY`, and a second exported instance is `MANY_INSTANCES`
- a factory used by one instance can stay unexported in its file; one shared by several goes in a plain `.ts` file
- an assembly places only `.cad.ts` files' instances, at every depth, else `NOT_EXPORTED`
- `place(x)` places an instance again; the same one twice in one assembly is `PLACED_TWICE`

## libraries and factories

- a library is a folder of `.cad.ts` files, a finite set of instances; `import bolt from "lib:std/bolt-m3x8"` imports `std/bolt-m3x8.cad.ts`, and it is placed like a project file's
- a factory folder holds plain `.ts` code; `import { bolt } from "factory:std"` imports `std/index.ts`, and `factory:std/x` imports `std/x.ts`
- a folder is looked up in the project's `libs/` or `factories/`, then `~/.vibecad/libs/` or `~/.vibecad/factories/`, then vibecad's own; the first folder of that name wins whole, so a project pins a library by copying it in
- a name with no folder, or a library path with no file, is `NO_LIBRARY` or `NO_FACTORY`, and the hint lists where it looked
- vibecad ships `lib:std` and `factory:std`: ISO 4762 socket head cap screws, ISO 4032 hex nuts, ISO 7089 washers and deep groove ball bearings, at nominal size without threads; each sits on z=0 with `seat`/`tip` or `bottom`/`top` ports
- adding a library or factory is adding a folder; there is no install command yet
- mates, joints and checks name the places of their own assembly; a joint's path is the place path, so a placed assembly's joints are each its own
- rules: `check minClearance noOverlap`, run on every build
- sweeps: `noCollision(a, b, { joint, steps })` samples a joint's range, only in `vibecad test`, and reports the first failing value; collisions between samples can be missed
- a check reads other poses with `q.at(joint, value)`
- face names: `<feature>.<face>`, for example `mount[2].side`; a split face gets `~2`
- a boolean merges faces on one surface, as most CAD does, so a fused plate and rib share one top; a merged face keeps a name from the first input where it has one, lists the others in `also`, and selects by any of them; an edge between the pieces is gone
- a swept profile's wall takes its segment's name, or else `side[i]`, its place in the outline counting rounds; an outline of one segment gives `side`
- caps are `top` and `bottom` on an extrude, `start` and `end` on a partial revolve, a sweep and a loft; these and `side` are reserved as segment names
- `fillet` and `chamfer` follow the kernel: they carry on along edges tangent to the selection
- when the kernel refuses a fillet or returns a broken solid, vibecad builds it directly: the fillet's section is swept along each edge, clipped to both faces' outlines, then added to a concave corner or removed from a convex one
- where the section keeps its shape along the edge, it is exact; where it changes, or a face curves across the edge, as on a cone or sphere, the rolling ball is solved against both surfaces at stations along the edge and the sections are lofted
- a kernel fillet that grows a solid whose edges are all convex, or shrinks one whose edges are all concave, counts as broken
- each edge is built alone: only selected edges are filleted, with no carrying on along tangent edges, and a fillet stops flat at the end of its edge
- where two selected edges meet at a corner, both fillets run straight on past it and meet on the plane halfway between the edges, a miter, as the kernel builds it; along a curved edge the straight run strays slightly from the true fillet
- in a corner wider than square, each half of the section is clipped to its own face only, so where a face ends, the other face's half stops at the end of the edge rather than flush with it
- a refused fillet stays an error when the radius fits nowhere along the edge, when three or more selected edges meet at one corner, which needs a blended patch, or when a convex and a concave selected edge meet

## cli

- `build test query render export profile diff dev show`, see `vibecad --help`
- `query --measure a,b` gives the kernel's least distance between two targets, 0 where they touch or overlap; a target is a part path, `part/body`, either then `:face`, a face's id or name, or a feature's name for all its faces
- it names where: `at` holds each side's part, body, face and point, the points from the two faces meshed within 0.01 mm; `also` lists the other face pairs as close, so a contact names every pair that touches; `inside: true`, with no `at`, is one solid inside the other
- a mesh body gives the distance alone, Manifold's, and its faces cannot be targets
- `--pose joint=value,...` sets joint values for any command that builds, except `diff` and `dev`
- `build` writes the file's kept build; a posed build is not the source's instance, and a file outside the project and its libraries is kept nowhere, so both go to `.vibecad/out`
- a command that builds, except `profile`, stops after 60 seconds with `BUILD_TIMEOUT`, or `VIBECAD_BUILD_TIMEOUT` seconds; a watcher process keeps the time, since the kernel blocks the build's own
- `profile` builds from scratch, ignoring kept builds, and prints where the time went, slowest first: each feature's own time, without the features inside it, with its op, name, source and top kernel calls; the time per op; each design check; each part's meshing and measuring and the assembly's placing; and the time per kernel call; `--top n` sets how many of each, 20 by default

## builds

- each file's build is kept in `.vibecad/builds/<file>/` until someone deletes it; a part's also holds its solid as BRep
- builds are kept by scope: a project file's, including the project's own `libs/`, in the project; a home or built-in library instance's in `~/.vibecad/builds/lib/<name>/<file>`, which every project reuses; a home folder hides vibecad's of the same name, so they share it
- inside the project an input's path is relative, so the project can move; outside it is absolute
- an assembly reuses the kept build of each part while it is fresh, and builds and keeps the rest; sub-assemblies at any depth compose from the same part builds, and each part is built once however often it is placed
- each build records what it read in `inputs.json`: a content digest of the file and every file it imports, any STEP file it loads, and vibecad's own source, and whether it has feature meshes; and each library or factory folder that would replace one it used, which must stay absent; a build is fresh while all of them match
- the app and the CLI share kept builds, so an agent's build serves the app too
- a part's build also keeps its features: their BReps one after another in `features.brep`, and in `features.json` each one's key, face names and place in that file; a part that changed rebuilds only the features its change reaches
- a feature's key is a digest of its op, name, arguments and inputs, and a loaded STEP file's content, but not its source line, so moving code keeps it; a kept face points at the line of the feature that made it in the current source
- `features.json` holds only the features of the part's last build, and records `FEATURES_VERSION` in `src/eval.ts` with the kernel version; from another version it is ignored and the part builds from scratch
- bump `FEATURES_VERSION` with any change to evaluation that can change a feature's solid or face names, or stale geometry is reused
- `render` shades the build's meshes with a z-buffer and draws edges where the face or depth changes; it draws no hidden edges, since the kernel's exact hidden-line removal took minutes per view on swept threads
- `render --labels` draws all six views and iso with a number on each face, and prints each number's part, face id and views, plus the faces no view can see
- each face is tagged in the view that shows it best, moved aside with a leader line when crowded, and in other views where its tag fits
- the PNG holds only numbers because the kernel's bitmap font lacks many letters; it reads the kernel package's layout and font files, so a kernel upgrade must recheck this

## settings

- `~/.vibecad/config.json`, per user because the app starts before any project opens; read when the app starts
- `agent` (unset), `model` (agent default), `effort` (agent default): the thinking level, as the agent names it
- a codex bundled by a desktop app counts as on PATH, after the PATH folders: ChatGPT.app's on macOS, the Codex app's newest `%LOCALAPPDATA%\OpenAI\Codex\bin\<build>` on Windows
- on Windows `~/.local/bin` also counts as on PATH, after the PATH folders, because Claude's installer does not add it; quotes around a PATH folder are ignored
- at start, when `agent` is unset or not on PATH, the app writes the first of `claude`, `codex` on PATH to the file, dropping `model`; with none on PATH there is no agent, the file is left as it is, and a turn says how to install one
- the chat's agent picker writes `agent`, keeping the other keys; a change of agent drops `model` and `effort`, which belong to one agent
- the chat's model and thinking pickers write `model` and `effort`, Default dropping the key
- `mouse` (`"vibecad"`), `rotation` (`"turntable"`): the view's controls, written by the settings dialog, a default dropping the key
- `language` (`"auto"`): UI language (`"auto"` follows the system locale, `"en"`, or `"ko"`), written by the settings dialog, `"auto"` dropping the key; CLI output stays English
- `onboarded` (unset): set to `true` once the welcome onboarding is finished or skipped; restarting it drops the key
- every key is optional; invalid JSON, an unknown key, or a bad value logs a warning and shows it in the viewer banner while valid settings still load

## app and projects

- the desktop app is the only way to run the app; it starts with nothing open
- the app uses the approved diamond-cut orange V icon and dark wordmark splash from `design/vibecad-logo.pen`; the splash shows the app version at its bottom left; exports live in `app/assets/`, including macOS, Windows and Linux icons
- startup shows the splash before resolving the login shell's PATH or starting the server; the main window stays hidden until its first paint and the viewer's first server state, then replaces the splash without an artificial delay
- closing the splash cancels startup; a startup timeout or load failure shows an error and quits
- the desktop app runs `vibecad dev --socket <path>` as a child, on a local socket in its data folder, and its window loads `vibecad://app/`, whose requests it passes to that socket; so it opens no port and clashes with no other app; one runs at a time; `dev` takes no file
- the server stopping, or failing to start, shows an error and quits the desktop app
- quitting, or installing an update, stops the server with every process it started (the whole process tree on Windows), so none keeps the install folder locked
- `.vibecad/dev.json` records the server's socket, so `vibecad show` reaches it
- the desktop app reads PATH from the login shell, so the agent CLIs are found when started from Finder; builds and the agent run vibecad's CLI on the app's own Node, with `ELECTRON_RUN_AS_NODE`; the agent runs it as `vibecad`, through the launcher below, whose folder the app puts first on the server's PATH
- each start of the app writes a `vibecad` launcher that runs its CLI on its own Node (`vibecad.cmd` on Windows, plus a script for Git Bash); when it cannot, the app shows the error and quits; the unpackaged app writes it in its own data folder; the packaged one writes it in `~/.vibecad/bin` and puts that folder on PATH once: a line in `~/.zshrc` or `~/.bashrc` (and `~/.bash_profile` on macOS) for zsh or bash, the user PATH on Windows; other shells get no PATH line; an AppImage mounts at a new path each run, so its launcher runs the AppImage with `VIBECAD_CLI=1`, and the app relays its arguments to the CLI and exits with its code
- `just build` packages the desktop app into `dist/` for this OS; `--mac --win --linux` pick others; macOS gets a dmg and a zip, signed and notarized when `.env` holds the keys (see `.env.example`), with the microphone entitlement voice needs; Windows gets an unsigned NSIS installer; Linux gets an AppImage; each build ships only its own OS and arch's onnxruntime-node binary, and no onnxruntime-web (transformers.js bundles what it needs)
- work lands on `dev`; a pull request merges it to `main`; CI tests and typechecks both
- a `v<version>` tag on `main`, matching `package.json`, makes CI build macOS arm64 (signed and notarized from repo secrets), Windows x64 and Linux x64 and upload them to a draft GitHub release of `raysuhyunlee/vibecad`; its notes start with direct links to the DMG, EXE and AppImage, then a `What's New` list of commit subjects since the previous tag (version bumps left out) to edit before publishing, then generated release notes, plus a `release-notes.json` asset holding localized Markdown notes (e.g. `"ko"`) so the release page stays English-only; a tag whose commit is not on `main` fails before the draft or any build; publishing the draft ships the update
- the packaged app checks GitHub releases at start and every 4 hours and downloads nothing on its own; a newer release opens a modal titled `New version is out!` with the version and the release's localized entry from `release-notes.json` when present (for non-English UI), falling back to the release body's `What's New` (or GitHub's `What's Changed`) section, which scrolls when long; a failed check is only logged. macOS updates from the zip, Windows from the installer
- `Install and Restart` downloads with a progress bar, then installs and reopens the app; on Windows the installer shows its progress window as soon as the app closes; `Cancel` or closing stops the download; `Later` or closing puts that version off until the next manual check; a failed download shows its error in the modal
- `Check for Updates...` lives below About in the macOS Vibecad menu, and in Help on Windows and Linux; a manual check shows checking status and opens the modal, or reports the latest version or an error
- the person opens a project root with the desktop app's own folder dialog; where the folder cannot be opened, an in-app folder picker says why
- opening a project runs its TypeScript in a build process, so only the person's own action opens one
- one app serves one project: the server's working directory is the root, and builds, agents and `.vibecad/` resolve against it
- the left panel lists the root's `*.cad.ts` and STEP files, skipping dot folders and `node_modules`, and updates as files change
- selecting a file opens it in a tab; a project opens on `main.cad.ts` when it has one
- the new-file button takes a name or `folder/name`, creates an empty `.cad.ts` and opens it; a name that exists, leaves the root, or goes through a dot folder is refused
- an empty file (or an empty project folder with no files yet) is not built: its view offers to add a photo or sketch, or click an example prompt to type in the chat; sending a prompt works without an open file and auto-opens the first file created, while uploading a photo in an empty project lazily creates `main.cad.ts`
- a tab shows a fresh kept build without a rebuild, so a file reopened after a restart renders at once
- a tab shown with an out-of-date build does not show it: it builds as if for the first time
- only the tab on screen holds its build in memory; the others read theirs from disk when shown
- pins, the draft message, the pose and the camera stay with their tab until it closes, even when its build is out of date; a pin goes when its face no longer exists
- a message carries only the pins of the tab it is sent from
- an error shows in a red banner over the view, below the image strip when an image is open; its close button hides that error until a different one comes or the build succeeds
- only the tab on screen builds; a save rebuilds it over the kept model, unless its build is still fresh
- stopping the app stops its running build; a build whose working directory is gone fails with `NO_WORKING_DIR`
- right-clicking a file in the left panel, or Cmd/Ctrl+E for the file on screen, opens a menu to export it as STEP or STL; a STEP file is an assembly named after the root type with one component per part, named by its path, or one named part; the server runs `vibecad export`, which reuses a fresh kept build, and the browser downloads the file named after the source; an STL file has the display mesh's triangles, 0.05 mm and 0.3 rad; a failed export shows in the banner
- other `.ts` files are plain code: not listed, but saving one rebuilds
- the left panel has a slider per joint; moving one changes the view without a rebuild, using the joint data in `model.json`, and never writes the source
- above the sliders, a row per motion toggles playing it in a loop over the view's pose; one plays at a time, and moving a slider, resetting one or switching tabs stops it where it is
- an assembly of two or more parts gets an `Assembly` row first, which plays its sequence once over the view's pose: parts not in yet are hidden, and each in turn slides 0.6 s into place from a few of its own sizes away, at least a quarter of the model's diagonal, 0.8 s per part; it ends on the whole model
- the assembly plays like a motion: one plays at a time, and anything that stops a motion, previewing a feature step, or pressing it again stops it and shows the whole model; it starts by clearing the picks
- the viewer's pose stays with its tab through rebuilds; a message carries the joints moved away from the source
- while the tab on screen builds, the view says so with a bar of the share of its features and meshes done, the same for a first build and a rebuild over the kept model; the build sends its count over an IPC channel, and the bar slides until the count arrives; an empty view keeps it full until the model is drawn
- a tab's first build fits the camera to the model; a rebuild keeps the camera unless the model's bounds change, then fits again keeping the view direction
- drag orbits; right drag or shift-drag pans; on a trackpad two-finger scroll pans and pinch zooms, and a mouse wheel zooms
- the native menu's Settings item (`CmdOrCtrl+,`) opens the settings dialog, with tabs for View (mouse and rotation, picked apart), Agent (agent, model, and thinking), and General (UI language), plus a Restart onboarding button
- on first launch (when `onboarded` is unset), a 4-step welcome onboarding flow guides: (0) Welcome screen with the app icon, Skip, and Get Started, (1) agent CLI detection and selection with Recheck agents, (2) a view preset (`Vibecad` = vibecad mouse + turntable, or `CATIA` = catia mouse + trackball), and (3) starting with either the bundled `servo-bracket` sample or opening a folder
- mouse Vibecad: as above, and middle drag zooms
- mouse CATIA: middle drag pans, middle and right drag together orbits; left drag does nothing, so a trackpad orbits only with the view cube; right does nothing else
- with either mouse, a middle click without a drag glides the view to center the point under it, the face hit or the depth of the target, which becomes the rotation center
- rotation turntable keeps +Z up; trackball turns freely about the target and rolls the view, keeping the roll; like CATIA, while it turns a dashed circle shows around the rotation center, a drag starting inside it turns like a ball and one starting outside rolls about the view direction; switching to turntable, or a view cube turn, stands the view up again
- while a trackball drag or a CATIA orbit turns the view, a red dot marks the rotation center
- otherwise the rotation center is the model's center from the last fit
- a view cube in the corner turns with the camera and shows the world axes; side labels read upright with +Z up, top and bottom with +Y up, and the camera matches; clicking a face, named like `render`'s views, an edge or a corner turns the camera to look from that side, keeping target and distance
- the agent session survives a file switch, and each message names the file being viewed
- opening another project is refused while the agent runs
- the window remembers the last project and its tabs, and reopens them on start; a reopened tab loads its build from disk when first shown, and builds only if it is out of date
- projects anywhere on disk import the language as `"vibecad"`; the CLI resolves it

## friction-free human-agent feedback loop

- in draw mode, click a face to pin it, numbered, with its source line shown
- drag in draw mode to mark an area; the stroke resolves to the faces under it
- draw mode turns off after one pin or stroke; a click that hits nothing keeps it on
- hold Space to talk; pins made while talking land in the sentence where they were said: "this [1] should match that [2]"
- speech never leaves the machine: the window records it, and the server transcribes it with Whisper in the OS language, with each word's time; a pin goes after the words said before it
- the speech model, about 260 MB, downloads into `~/.vibecad/models` on first use; it loads while the person talks
- sending carries text, face ids, source lines, 3D points and a screenshot
- the agent edits the source, the preview rebuilds on save, changed faces glow
- the agent points back with `vibecad show`
- the model tree floats over the view's top left with no panel behind it, each row on its own background: a placed sub-assembly folds its parts, a part its bodies, a body its features; a file of one part opens on it, and a part of one body on that body; everything else starts folded
- each row starts with an icon of its kind: assembly, part, body, or the feature's op; a sub-assembly or a placed part also shows its type, and hovering one tints all its parts
- selecting a part row tints it in the view; hovering it tints it lighter; the grounded part has a pin icon
- a sub-assembly, part or body row has an eye button that hides it in the view, and in picking, edge measuring and the section; a hidden row is dimmed and keeps its eye shown; what is hidden stays with its tab through rebuilds
- `model.json` lists each body's `faces` and `edges`, indices in the part's `faces` and mesh `edges`; the viewer hides a body by collapsing its faces' triangles, so face indices hold
- every feature is a row, named transforms and unnamed ones alike, in build order, named by its feature name
- a feature folds over what it is made from: a boolean's tool features, its surface, then its sketches; a surface folds over what it is made from: for a cut or union, its surfaces, then a cut's tool features, then its sketches; all start folded
- a sketch is named by its role, `profile`, `section`, `rail`, `spine` or `guide`, numbered where there are several; a multiSection's curve taken by `onEdge` shows as those edges, with the multiSection's source line; an embossed sketch shows as it lies on its face
- clicking a sketch, or a surface with no net, shows it over the ghosted model, with the source line that drew it; clicking it again, empty space, or `Esc` goes back, and a rebuild keeps it
- a sketch shows its control points as accent dots: its curves' ends and a whole spline's poles; control points of nets and profiles are round dots
- a sketch or surface under a feature in the tree shows over the part as it was after that top feature, ghosted, not over the finished part
- `model.json` lists a feature's `sketches`, each with its name, source and index, `at`, a flat one's `frame` (its origin and x and y axes in the part's frame), in the part's `sketches` in `meshes.json`, polylines in the part's frame, with its control points in `sketchPoints` at the same index, and its `surface`, an index in the part's `surfaces`; a sketch's source line is not part of a feature's key
- clicking a feature shows its part as it was after it, the rest ghosted, with its source; clicking it again goes back
- a part's or body's play button plays its features in build order, 0.7 s each, marking the row playing; each step shows every solid made so far that no later feature has used, tools faint; a translate or rotate moves its input into place; anything else wipes from its input to its result along the extrude's direction, or +z, with a boolean's tools fading as the wipe passes; it ends on the whole model
- its stop button, clicking a feature, playing a motion or the assembly, or switching tabs stops it

## reference images

- a reference image is a photo of a real object or a hand sketch; the agent models it by asking for dimensions drawn over it
- it lives in the project as `refs/<name>.jpg` and `refs/<name>.json`, tracked in git like STEP files
- the app shrinks an added image so the agent sees it at full size: at most 1568 px on a side and 1.15 megapixels, saved as JPEG
- an image belongs to one modeling file, its `entry`, set when it is added; it is added to the file on screen, so a new part starts as a new file
- `<name>.json` is `{ image, size: [w, h], entry, dims: [{ id, label, kind, a: [x, y], b: [x, y], c?, r?, value }] }`, with points and r in image pixels from the top left
- `kind` is `length` (a to b, the default), `diameter` (c the center and r the radius, no a or b; an older a and b across the circle read as its center and radius), `radius` (a the center, b on the arc, where it shows) or `angle` (c the vertex, a and b on each ray); values are mm, or degrees for an angle
- a dim with `value: null` is the agent asking; a number is the person's, measured on the object or meant on a sketch, and wins over the image
- an end point need not be exact: the label and the value carry the meaning
- the person adds images, several at once, by the button or a drop on the view, the model or the images alike; adding starts no turn and shows the image browser: the images wait as thumbnails above the message box, to open or leave out, and go with the next message, which needs no text
- with them the agent models a draft in `entry` with every dimension a named param, marks guessed ones `// estimated`, and asks for the dims it needs, each once, on the image that shows it best, with end points on the features themselves even when dims crowd
- the agent asks in rounds, the most important first; it never changes or removes a value the person gave
- a bar at the bottom of the view switches between the model and the image browser, `I` too; it shows once the file has an image; switching files goes back to the model
- an image with asked dims the person has not filled shows their count, `N to measure` on its tile and a number on its strip thumbnail, counting unsent values as they are typed
- the image browser shows the file's images in a grid, with a tile to add more; deleting one, after a confirm, removes its jpg and json
- opening an image shows a strip of the file's images on top, the open one marked, and the image below; a grid button goes back to the grid; going to the model and back reopens it
- the browser's button sends a message with no text: `Model from N new images` while there are added images, else `Update model`, enabled while some image's dims changed
- an open image fills the space below the strip with its dims; the person types values, drags end points (a diameter's or radius's are its center and a point on its circle at its arrow, which sizes a diameter or moves a radius along), drags on the image to add a dim, or removes one
- dims are drawn CAD style, with arrows at both ends; a radius has one, on the circle; a dim the agent asks for is dashed
- a label holds the value, with `Ø` or `R` before a diameter or radius; its name shows on hover or while typing
- a length's label reads along its line, above or below it; when it does not fit between the arrows it goes beyond one end, and the line runs on to it; when it covers another label, a line or an end point, or runs close beside another dim's line, arrows or label, the line and its arrows move off its points, parallel, with an extension line square to it from each point
- a diameter draws its circle, a radius the arc of its circle around its end; its line turns about the center instead of moving off, so concentric ones turn apart, and its label follows the length rules, a diameter's also sitting off its center
- an angle is an arc between its rays, its label outside the arc; when the label does not fit, it goes beyond one end and the arc runs on to it; the arc grows to clear other labels, and rays reach it with extension lines
- the person draws lengths; the agent may ask any kind
- the person's unsent dims stay with their image when another opens, and go with the next message
- every message sent with an image open, added, or with changed dims lists all the images of its file with their dims, as views of one object; sending saves the person's dims first, and needs no text when they changed
- an update from the agent keeps the person's unsent edits

## editing surfaces

- `model.json` lists each part's `surfaces`: those it gives, `shown`, then those its features use, then those a cut, union or subd edit is made from, each with its name, `op`, sketches and source, and, unless it is a `railRevolveSurface`, its net, degree, weights, and `editable`; a cut or union also lists `from`, its surfaces' indices, and a cut `tools`, its tool steps' ids, listed in the part's `steps` even when no body uses the surface, per point whether its three numbers are written as numbers in the `surface(...)` call; a surface with no name of its own takes its key in `surfaces`, else `surface<n>`
- the app draws a shown surface as a two-sided sheet, evaluated in `viewer/nurbs.js` the way the kernel builds it; one with no net is drawn from its kernel mesh, in its part's `sheets` in `meshes.json`, with its faces' edges; `render` draws both, untagged
- a surface is a row under each feature that uses it in the model tree, and under its part when the part gives it; clicking the row, or a sheet, opens its control net, drawn over the model, and shows its source; clicking again or `Esc` closes it
- a point the app can move is accent, a computed one grey; a point moves only in a part file's own view, not in an assembly
- dragging a point moves it in the plane facing the camera, to 0.01; the surface follows live, a sheet in place and a used surface as a faint preview, and on release the server rewrites that point's numbers in the source, and the save rebuilds like any edit
- Cmd/Ctrl+Z writes back the point's last value; a write that cannot land, because the net is not a literal or the file changed, shows in the banner and the point returns

## editing calls

- double-clicking a feature or surface row opens a modal with the call that made it as code, a field per argument holding its source text; Apply, or Enter, rewrites the changed arguments in the source and the save rebuilds; Shift+Enter breaks a line
- double-clicking a sketch row opens the profile editor: the sketch shows over the ghosted model, and a panel lists the call that drew it and the calls chained on it, such as a path's segments, each argument a field, applied the same way
- in a part file's own view, a flat sketch's points written as `[x, y]` with two numbers show as accent dots; dragging one moves it in the sketch's plane, to 0.01, and on release rewrites that point; a spline's tangents are directions, not points
- an edit whose text changed in the file since it was read is refused and shown; `Esc`, the close button, or showing anything else closes the editor

## measuring

- outside draw mode, a click picks a face, or an edge within a few pixels of the pointer; picking it again drops it, and empty space clears all, including a part or feature selected in the tree
- the picks' dimensions show in the view's lower right corner, at the current pose
- one face: area, and diameter for a cylinder or sphere; one edge: diameter for a circle, radius and length for an arc, else length
- two circles: center distance, and the least and greatest distance between them
- any other two: least distance; two lines, two planes, or a line and a plane add their distance when parallel, else their angle; two parallel cylinders add their axis distance
- three or more: total length of edges or total area of faces
- circles and planes are exact from the kernel; other least distances are over the display mesh, within its 0.05 mm deflection
- a build's `meshes.json` carries each face's surface and each edge as a polyline, with a circle's exact parameters; seams and degenerate edges are left out
- a rebuild or tab switch clears the picks

## section view

- `X`, or the section button by the tools, cuts the view with one plane through the model's middle, square to Z; `X` again or `Esc` takes it away
- a bar above the tools picks `XY`, `YZ` or `ZX`, or `Face`, after which a click on a flat face sets a plane parallel to it, hiding the side the face looks to; `Esc` cancels the face pick
- a slider and a field move the plane in mm, from the origin along the axis, or from the face; flip shows the other side
- the plane clips everything drawn; where it is inside a part, a hatched cap closes the cut, found with the stencil buffer, and the cut is outlined
- where the plane crosses a face is a section edge, cut from the display mesh in the viewer; it hovers and measures like an edge, a straight one as a line, so two parallel ones give a wall's thickness; moving the plane or the pose drops picked ones
- picking ignores the hidden side and stops at the cap; a click on the cap measures nothing, and in draw mode pins the part at that point, inside it
- a part ghosted by a preview or hidden by the assembly is not cut
- the section stays with its tab through rebuilds and is never written to the source; a message carries the plane, and a pin on the cap is sent as inside the part

## agent sessions

- the preview starts one agent turn per message, prompt through stdin
- the chat header names the agent in use and opens a menu of all agents, the ones not on PATH greyed with their install command as a tooltip, so a person sees what else they can use; switching is refused while the agent runs, and shows that agent's current session in the project
- a button beside the mic names the model in use, with its version: the picked one, else the agent's default; it opens a popover above it: the model, which opens the model list, the thinking level in use as a label, a slider to pick it, and a reset to the default level; the list starts with `Default (<model>)`, and a default level shows as `Default thinking (<level>)`; a pick applies from the next turn, even while a turn runs; an effort the picked model lacks falls back to the default; with no models known the button is hidden
- claude's models, versions, levels and default model come from the CLI's answer to an `initialize` request, read in the background without starting a turn; its default level is `effortLevel` in `~/.claude/settings.json`
- codex's come from its cache `~/.codex/models_cache.json` by priority; the default model and level are the top-level `model` and `model_reasoning_effort` in `~/.codex/config.toml`, else the first model and that model's default level
- with no agent on PATH the chat shows each agent's install command and `Check again`, which looks again without a restart and saves the agent it finds; it first adds to the app's PATH the folders of a fresh one, from the registry on Windows (installers change it without reaching running apps) and from the login shell elsewhere, never removing or reordering what is there; when that PATH cannot be read it logs the cause and asks for a restart
- each turn first looks for the agent's CLI on PATH (with PATHEXT on Windows); a missing one is an error naming what to install, or the installed agent to set, never the shell's own message
- on Windows an agent's `.exe` starts directly and a `.cmd` shim through cmd.exe with every argument escaped, so claude's permission rule arrives whole; claude allows `vibecad` as both `Bash` and `PowerShell`, since without Git Bash it runs PowerShell
- the first prompt points the agent at `AGENTS.md` and `docs/tutorial.md`
- vibecad owns its sessions and never touches the person's open terminal sessions
- one session per agent per git branch, in gitignored `.vibecad/sessions.json`
- a session is a disposable cache: durable decisions live in code, commits and `AGENTS.md`
- the chat is read back from the agent's own transcript: opening a project shows its current session's conversation
- a sent message shows what went with it, also when read back: the screenshot when it has pins or strokes, and thumbnails of the images added, open or with changed dims; a click shows one large; an image deleted from the project no longer shows
- the history button lists the project's past sessions, newest first, titled by their first message; opening one continues it from the next turn
- vibecad's sessions are the transcripts whose first prompt starts with its intro, so the person's own sessions in the folder stay out
- claude's transcripts are under `~/.claude/projects/`; codex's are under `$CODEX_HOME` (default `~/.codex`) `/sessions/`, matched to the project by the cwd they record
- messages sent during a turn queue and go in the next turn; stop is one button
- permissions are preset for the session: file edits and the vibecad CLI
- codex runs with `--skip-git-repo-check`, since a project need not be a git repo or trusted in codex
- no MCP: claude runs with `--strict-mcp-config` and no servers; codex `exec` refuses MCP calls, since it never asks for approval

## status

- modeling priority, draft: constraint solver is next
- todo: a build in under a second. Booleans spend nearly all their time intersecting face pairs, many of which only share a box. A groove pattern cut into a thickened sheet is the slow case: the tool's top lies on the skin and its walls start on it, so every pair is a hard one. Modeling on faces instead of solids would avoid it; see [surface-modeling.md](surface-modeling.md)
- todo: multi-threaded booleans, from an occt-wasm built with pthreads or a native addon; native OCCT cut 3.4 times faster in parallel
- wip: closed-loop linkages and more joint kinds (cylindrical, ball, planar)
- wip: drawn strokes stay in place when a joint moves; pins follow their part
- wip: sketch constraint solver, draft, drawings, sheet metal
- wip: isolating the agent from the person's global settings
- wip: reference images: zoom the image
- not yet verified: how close the agent places asked dims on real photos and sketches
- wip: npm distribution. Node will not strip types under `node_modules`, so vibecad runs from this repo today; a release needs compiled output
- not yet verified: identical geometry across macOS, Linux and Windows; large assemblies; real microphone input; a successful codex turn

## revision history

- 2026-11-09: initial spec
- 2026-11-09: separate app start from loading; add project root and file browser
- 2026-11-09: `*.cad.ts` is the modeling file standard, with a required default export
- 2026-11-09: open files stay in tabs and keep their last build
- 2026-11-09: limit kept builds; pins and drafts stay with their tab
- 2026-11-09: move app settings from CLI flags to a config file
- 2026-11-09: import STEP files as solids
- 2026-11-09: open STEP files directly as entries
- 2026-11-09: add revolute and slider joints, poses, and range sweeps in `test`
- 2026-11-09: add the path builder; walls take their segment's name through kernel history
- 2026-11-09: fill refused fillets on straight concave edges between flat faces
- 2026-11-09: builds stop with the app and fail when their working directory is gone
- 2026-11-09: add sketch planes, sketch offset and splines; add face labels to `render`
- 2026-11-09: add `onFace`, `sweep` and `loft`; build refused fillets on convex edges and curved walls
- 2026-11-10: tint the selected and hovered part from the parts list
- 2026-11-10: ground an assembly on the world frame
- 2026-11-10: add entry options, switched from the app or `--option`
- 2026-11-10: keep each build on disk; drop `keepMb`
- 2026-11-10: a part or assembly is an instance, and a `.cad.ts` file is one, replacing options; assemblies place files' instances and reuse their kept builds
- 2026-11-11: show the parts list as the instance tree of sub-assemblies
- 2026-11-12: click to measure faces and edges; pins move to draw mode
- 2026-11-12: keep each feature's result, so a changed part rebuilds only what its change reaches
- 2026-11-12: build refused fillets whose section changes along the edge, or whose face curves across it
- 2026-11-12: add libraries of instances and factory folders, imported as `lib:` and `factory:`, with a built-in `std`
- 2026-11-13: add reference images: the agent models a photo or sketch and asks for dimensions over it
- 2026-11-16: add the `knurl` primitive, built face by face
- 2026-11-16: package the app as an Electron desktop app, served over a local socket
- 2026-11-17: drop the browser app; voice runs locally with Whisper
- 2026-11-17: update the desktop app from GitHub releases; Windows gets an installer
- 2026-11-22: ask before downloading an update, since a release is over 200MB
- 2026-11-22: animate joints with named motions, played from the viewer
- 2026-11-23: play an assembly's sequence, derived from its links, from the viewer
- 2026-11-24: a part is made of named bodies; the model tree moves into the view, lists every feature with an icon of its kind, and plays a part's features in order
- 2026-11-24: a STEP import of several solids gives a body per STEP instance
- 2026-11-29: add `railRevolve`, solid `offset` and `scale`
- 2026-11-29: build splines with given tangents without OCCT's end-tangent scaling bug
- 2026-11-29: miter refused fillets where two selected edges meet at a corner
- 2026-11-29: add `emboss`; accept `~1` for a split face's first piece
- 2026-11-29: add control-net NURBS `surface`, `thicken` and `split`
- 2026-11-29: parts show the surfaces they give as sheets; drag a surface's control points in the app, written back to the source
- 2026-11-30: add `multiSection` surfaces with guides and tangent faces, and `onEdge`; a union that loses an input is `BAD_SHAPE`
- 2026-11-30: add `railRevolveSurface`, a surface of several faces, and `path().open()`; surface tools are separate from solid ones; `thicken` takes only smooth surfaces; its far side is fitted as NURBS, so volumes are right
- 2026-11-30: the model tree shows each feature's surface and sketches
- 2026-12-04: `multiSection` reads its curves exactly, and keeps tangent across a spline face's knots, so it fits where it used to fail
- 2026-12-04: `closedSpline` is smooth to curvature at its first point too, and symmetric points give a symmetric curve; shapes made with it move slightly
- 2026-12-04: add surface `cut` and `union`, named surface faces, and `onEdge` on a surface, so a trimmed surface and the surfaces it grows can thicken as one
- 2026-12-04: `thicken` refuses a surface that bends tighter than the thickness toward the side it grows, which used to fold its far side silently
- 2026-12-04: reported volumes come from the display mesh, and `CUT_NO_EFFECT` from the cut's faces, so a shell of spline faces builds about three times faster
- 2026-12-04: a spline face's listed area and center come from the display mesh, and thickening finds renamed faces by their boxes, so the turtle shell builds in 6 s
- 2026-12-04: `extrude` takes `upTo` and `offset`, to stop at a surface, so grooves follow a curved sheet in one feature
- 2026-12-05: `thicken` fits its far side and walls as light cubics, so later booleans run several times faster
- 2026-12-05: `sketch({...})` splits outlines into profiles named by the loops they lie inside, so a pattern of cuts is one extrude
- 2026-12-05: `offset` of an open curve makes a slot outline, `project` takes a solid's edges into a sketch, and `extrude` takes `cut`
- 2026-12-06: fits are within 0.001 mm and refine only the spans that miss, so surfaces carry a fraction of the spans and booleans on them run several times faster
- 2026-12-06: `extrude` with `upTo` fails where the surface does not stop the whole profile, instead of keeping nothing there; groove patterns are cut from the sheet itself
- 2026-12-06: thicken's light far side works where faces have holes or a flat skin, and naming faces after a cut measures only faces whose box holds them, so the turtle shell builds in about 20 s, not 38 s
- 2026-12-07: primitives take a plane or face to stand on, and `rect` and `roundedRect` a center, so placing one needs no translate
- 2026-12-07: add `surface.trim`, which splits a surface by curves pulled onto it along its normal
- 2026-12-07: `surface.trim` takes a surface, trimming both where they cross, and add `surface.fillet`, which rounds a sheet's seams with a strip tangent to both faces
- 2026-12-07: add `surface.mirror`
- 2026-12-08: an inward `offset` the kernel cannot make goes through tangent arcs, so a projected spline outline insets 5 mm and more past its tight bends and notches
- 2026-12-08: a boolean merges faces on one surface, and a mesh body lists and picks its faces split at folds, not by name
- 2026-12-08: the viewer draws a part's lines where its listed faces meet, so a plane running smoothly into a fillet shows its edge
- 2026-12-08: add the section view: one clipping plane with a hatched cap, whose cut edges measure
- 2026-12-21: chat messages show the images, pins and strokes sent with them
- 2026-12-27: `solid.color()` colors a body in the app, `render` and STEP export
- 2026-12-27: view controls: a CATIA mouse and a trackball rotation
- 2026-12-29: `surface.color()` colors a surface sheet in the app and `render`, using the same interface as `solid.color()`
