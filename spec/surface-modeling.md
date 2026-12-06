# Surface Modeling

Status: proposal, on hold. Nothing here is built.

## Idea

Every operation works on sets of faces, trimming, offsetting and joining them, as CATIA's surface design and Rhino do.
A solid is not a separate kind of value. It is what a set of faces is when it closes: once a part's operations are done,
its faces are sewn, and if they close, the part is a solid with an inside; if not, the build reports the open edges.

The kernel already sees it this way: a solid is a closed shell whose faces' orientation marks the inside, and booleans
take shells and faces as well as solids.

## Why

A boolean finds where two shapes meet by intersecting every pair of faces whose boxes overlap, then decides which pieces
are inside. Nearly all of its time goes to the intersections. Where the shapes meet is often known already: a groove's
walls start on the skin they are cut into, and its floor is the skin offset. An operation on faces can use what it
knows, and intersect nothing it does not have to.

The turtle shell's hex grooves show it. Cutting thicken(groove network) from the shell took 28 s of a 38 s build in
single-threaded wasm: the tool's top lies on the skin and every wall starts on it, so each pair is a hard one. Knurl
is already built this way, face by face with no booleans.

## Limits

- Cutting one closed shape from another, where nothing says how they meet, still needs the face intersections and the
  inside test. That is a boolean however it is written; working on faces does not make it faster.
- Keeping a part closed is the modeler's job: faces must meet within tolerance, or the part is open.
- Offset faces and the walls between them must agree to well within the sewing tolerance, 0.01 mm. thicken's walls
  today are ruled between fitted edges at the same share of each, not along the normal; two walls from one edge at
  different depths part by up to 0.02 mm where the turtle shell's eaves meet its skin. Walls along the normal need a
  fast way to evaluate the normal; projecting each point onto the face made thicken several times slower.

## Operations

| Now | On faces |
| --- | --- |
| a part returns a Solid | a part returns faces; closed faces are a solid, with volume; open ones report their open edges |
| extrude, revolve, sweep, loft make solids | they make faces: walls, and caps when asked |
| thicken | offset faces, walls along the edges, join |
| cut a groove, emboss | trim by a curve projected onto a face, offset, join; only the faces touched change |
| box, cut, union, fillet | kept as a layer of kernel booleans, moved onto faces one at a time |

## Order

1. Core: faces as the value a part returns, and the closing check at the end.
2. Surface operations: trim by a projected curve, offset, walls between two edges, join, caps.
3. Model: the turtle shell built this way, against today's build for time and volume.
4. Solid operations moved onto faces one at a time; until then they work as they do.

## Tried

- A groove on a solid's faces (2026-12-06): split the faces by the tools, thicken the pieces inside inward, cut the
  faces beyond the edge by the grooves alone, sew. It closed on a box and a dome, 2.0 s against 3.3 s for the boolean,
  with the same volume. On the turtle shell the walls parted by 0.02 mm, as above, so it fell back to the boolean, and
  cutting each face beyond by the whole groove solid was slow. Rolled back.
