import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { Line2 } from "three/addons/lines/Line2.js";
import { LineGeometry } from "three/addons/lines/LineGeometry.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { measure } from "./measure.js";
import { ARROW, layoutDims } from "./dims.js";
import { sampleSurface } from "./nurbs.js";
import { chain, cutMesh, insideCut, kindOf } from "./section.js";
import { applyI18n, initI18n, t } from "./i18n.js";

const $ = (id) => document.getElementById(id);
const stage = $("stage"), viewport = $("viewport"), ink = $("ink"), input = $("input");
const accent = new THREE.Color("#e8590c");
const CLICK_SLOP = 4;
const EDGE_PX = 6; // how near the pointer an edge must pass to be picked over a face
const MAX_SHOT = 1400;

// --- Scene ------------------------------------------------------------------
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true, stencil: true });
renderer.setPixelRatio(devicePixelRatio);
viewport.append(renderer.domElement);
const scene = new THREE.Scene();
scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f99, 1.6));
const sun = new THREE.DirectionalLight(0xffffff, 1.6);
scene.add(sun);
const camera = new THREE.PerspectiveCamera(35, 1, 1, 1e5);
const Z_UP = new THREE.Vector3(0, 0, 1);
camera.up.copy(Z_UP);
camera.position.set(1, -1, 0.8);
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.15;
let world = new THREE.Group(); // the group of the view on screen
scene.add(world);
const raycaster = new THREE.Raycaster();

const dark = matchMedia("(prefers-color-scheme: dark)");
const partMaterial = new THREE.MeshStandardMaterial({
  color: 0xb4b8bf, metalness: 0.05, roughness: 0.65,
  polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
});
const selectedMaterial = partMaterial.clone();
selectedMaterial.color.lerp(accent, 0.55);
// A part's mesh carries each body's color per point, so its materials are white over that color.
// A selected part takes the accent; a part row under the pointer, a lighter one.
const bodyMaterial = partMaterial.clone();
bodyMaterial.vertexColors = true;
bodyMaterial.color.set(0xffffff);
const selectedBodyMaterial = bodyMaterial.clone();
selectedBodyMaterial.color.lerp(accent, 0.55);
const hoverBodyMaterial = bodyMaterial.clone();
hoverBodyMaterial.color.lerp(accent, 0.3);
const ghostMaterial = new THREE.MeshStandardMaterial({ color: 0xb4b8bf, transparent: true, opacity: 0.12, depthWrite: false });
const edgeMaterial = new THREE.LineBasicMaterial({ color: 0x24262b });
const hoverMaterial = new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.35, depthWrite: false, side: THREE.DoubleSide });
const pickedMaterial = new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.6, depthWrite: false, side: THREE.DoubleSide });
// WebGL draws plain lines 1px wide, so highlighted edges use screen-space fat lines.
const EDGE_HIGHLIGHT_PX = 3.5;
const hoverEdgeMaterial = new LineMaterial({ color: accent, linewidth: EDGE_HIGHLIGHT_PX, transparent: true, opacity: 0.6 });
const pickedEdgeMaterial = new LineMaterial({ color: accent, linewidth: EDGE_HIGHLIGHT_PX });
// A surface the part gives shows as a two-sided sheet; its net draws over everything while it is open.
const sheetMaterial = new THREE.MeshStandardMaterial({
  color: 0x9db3cf, metalness: 0.05, roughness: 0.6, side: THREE.DoubleSide,
  polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
});
const sheetPreviewMaterial = new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.3, depthWrite: false, side: THREE.DoubleSide });
const sheetMaterials = new Map();
function sheetMaterialFor(surface) {
  if (!surface?.color) return sheetMaterial;
  if (!sheetMaterials.has(surface.color)) {
    const m = sheetMaterial.clone();
    m.color.set(surface.color);
    sheetMaterials.set(surface.color, m);
  }
  return sheetMaterials.get(surface.color);
}
const sketchMaterial = new LineMaterial({ color: accent, linewidth: EDGE_HIGHLIGHT_PX, depthTest: false, transparent: true });
const netLineMaterial = new THREE.LineBasicMaterial({ color: accent, transparent: true, opacity: 0.7, depthTest: false });
// Control points draw as round dots: a disc texture cut out of the square sprite.
const dotTexture = (() => {
  const c = document.createElement("canvas");
  c.width = c.height = 64;
  const g = c.getContext("2d");
  g.fillStyle = "#fff";
  g.beginPath();
  g.arc(32, 32, 30, 0, Math.PI * 2);
  g.fill();
  return new THREE.CanvasTexture(c);
})();
const netPointMaterial = new THREE.PointsMaterial({ size: 10, sizeAttenuation: false, vertexColors: true, depthTest: false, transparent: true, map: dotTexture, alphaTest: 0.5 });
const cagePointMaterial = new THREE.PointsMaterial({ color: 0x8a8f99, size: 7, sizeAttenuation: false, depthTest: false, transparent: true, map: dotTexture, alphaTest: 0.5 });
const sketchPointMaterial = new THREE.PointsMaterial({ color: accent, size: 10, sizeAttenuation: false, depthTest: false, transparent: true, map: dotTexture, alphaTest: 0.5 });
const NET_PX = 10; // how near the pointer a control point must be to grab it
const flashMaterial = new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0, depthWrite: false, side: THREE.DoubleSide });

// --- State ------------------------------------------------------------------
let model = null;
let parts = new Map(); // path -> { info, mesh, edges, groups, geometry, matrix }
let assemblyAt = null; // part path -> offset while assembling, null for a part not in yet
let pose = {}; // joint path -> value the person set; kept by tab, never written to the source
let stepMeshes = {};
let selectedPart = null;
let hoveredPart = null; // part or sub-assembly path of the row under the pointer
let hiddenKeys = new Set(); // hidden in the view: a place or part path, or "<part path>#<body>"
let previewStep = null;
let previewObject = null;
let previous = null; // last model, to flash what changed
let hoverOverlay = null;
let flashOverlays = [];
let flashUntil = 0;
const refs = []; // { n, part, face, point, overlay, el } | { n, stroke, faces }
let nextRef = 1;
const measured = []; // { key, part, face } | { key, part, edge }: what the person picked to measure
let drawMode = false;
let running = false;
let hoverKey = "";
let opened = { root: null, entry: null, files: [], truncated: false, tabs: [] };
const views = new Map(); // open file -> its kept build: { world, model, parts, stepMeshes, version }
const keptByTab = new Map(); // open file -> what outlives its build: { refs, nextRef, draft, pose, camera }
let buildPending = false; // the tab on screen is building
let drawing = 0; // loads of a build into an empty view
let loadToken = 0;
const collapsed = new Set();
const LAST_OPENED = "vibecad.lastOpened";
// The open reference image. edited and removed hold the person's unsent changes, by dim id.
const photo = { name: null, doc: null, edited: new Set(), removed: new Set(), drag: null };
let photoList = []; // { name, entry } of every image in the project
const added = new Set(); // images added since the last send; they go with the next message
const drafts = new Map(); // name -> { dims, edited, removed }: unsent dims of images not open
let view = "model"; // "model" or "images", the image browser
let lastPhoto = null; // the image to reopen when going back to the images
let shownEntry = null; // the file the view last showed
let sheets = []; // { path, surface, group, mesh }: shown surfaces of the model on screen
let net = null; // the open control net: { key, path, surface, points, editable, group, lines, dots, preview }
let netKey = null; // which surface's net is open, kept across rebuilds
let peek = null; // the sketch, or surface with no net, on show: { key, object }
let peekKey = null; // which one it is, kept across rebuilds
let contextAt = null; // { path, id }: the feature the shown sketch or surface lies under, whose mesh ghosts behind it
let contextObject = null;
let dragging = null; // { i, j, plane, before, moved }
const netUndo = []; // { src, i, j, point }: moves of control points, newest last
let section = null; // the tab's section: { name, axis, at, base, flip }, the plane axis . p = at, hiding the side axis points to, or the other when flipped; offsets show from base
let sectionArmed = false; // the next click on a flat face sets the plane
const sectionPlane = new THREE.Plane(); // the side where it is >= 0 shows
let cuts = new Map(); // part path -> { segs, edges: [{ face, kind, length, points }], lines }: where the plane cuts it, in world coordinates
let cutLift = 0; // how far the cap and its lines sit off the plane, on the shown side, so the plane's clipping keeps them

function decode(b64, Type) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return new Type(bytes.buffer);
}
function geometryOf(m) {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(decode(m.positions, Float32Array), 3));
  g.setAttribute("normal", new THREE.BufferAttribute(decode(m.normals, Float32Array), 3));
  g.setIndex(new THREE.BufferAttribute(decode(m.indices, Uint32Array), 1));
  return g;
}
/** Colors each point by its body's color, else the plain part grey. Faces keep their own points, so a point has one body. */
function paintBodies(geometry, groups, info) {
  const plain = partMaterial.color, colorOf = new Map();
  for (const b of info?.bodies ?? []) if (b.color) for (const f of b.faces) colorOf.set(f, new THREE.Color(b.color));
  const n = geometry.getAttribute("position").count, colors = new Float32Array(3 * n), ix = geometry.index.array;
  for (let v = 0; v < n; v++) plain.toArray(colors, 3 * v);
  for (let g = 0; g < groups.length; g += 3) {
    const c = colorOf.get(groups[g + 2]);
    if (!c) continue;
    for (let t = groups[g] * 3, end = t + groups[g + 1] * 3; t < end; t++) c.toArray(colors, 3 * ix[t]);
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
}
/**
 * Lines where two of a part's faces meet, smooth or not, and along open edges: faces keep their own copies of shared
 * points, so points are joined by place.
 */
function faceLines(geometry, groups) {
  const pos = geometry.getAttribute("position").array, ix = geometry.index.array;
  const ids = new Map();
  const id = (v) => {
    const k = `${Math.round(pos[3 * v] * 1e4)},${Math.round(pos[3 * v + 1] * 1e4)},${Math.round(pos[3 * v + 2] * 1e4)}`;
    let j = ids.get(k);
    if (j === undefined) ids.set(k, (j = ids.size));
    return j;
  };
  const sides = new Map(); // "a,b" -> { v: [vertex, vertex], faces: Set }
  for (let g = 0; g < groups.length; g += 3) {
    for (let t = groups[g]; t < groups[g] + groups[g + 1]; t++) {
      for (let c = 0; c < 3; c++) {
        const v = ix[3 * t + c], w = ix[3 * t + ((c + 1) % 3)], a = id(v), b = id(w);
        if (a === b) continue;
        const key = a < b ? `${a},${b}` : `${b},${a}`;
        const s = sides.get(key) ?? { v: [v, w], faces: new Set(), n: 0 };
        s.faces.add(groups[g + 2]);
        s.n++;
        sides.set(key, s);
      }
    }
  }
  const out = [];
  for (const s of sides.values()) {
    if (s.faces.size < 2 && s.n > 1) continue;
    for (const v of s.v) out.push(pos[3 * v], pos[3 * v + 1], pos[3 * v + 2]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(out, 3));
  return g;
}
/** Puts an object on a part's pose matrix, which applyPose changes in place. */
function bindPose(o, matrix) {
  o.matrixAutoUpdate = false;
  o.matrix = matrix;
  o.matrixWorldNeedsUpdate = true;
}
function disposeTree(o) {
  o.traverse((c) => c.geometry?.dispose());
}

/** Loads and draws the tab's build. An empty view keeps "Building..." with a full bar until the model shows. */
async function loadModel() {
  const empty = parts.size === 0;
  if (empty) {
    drawing++;
    showProgress(true, 1, 1);
    renderEmpty();
  }
  try {
    await drawModel();
  } finally {
    if (empty && --drawing === 0) {
      if (!buildPending) showProgress(false);
      renderEmpty();
    }
  }
}
async function drawModel() {
  const file = opened.entry;
  const token = ++loadToken;
  const res = await fetch(`/model?file=${encodeURIComponent(file)}`);
  if (!res.ok || token !== loadToken) return;
  const data = await res.json();
  if (token !== loadToken) return;
  previous = model;
  model = data.model;
  stepMeshes = data.meshes.steps;

  disposeTree(world);
  world.clear();
  parts = new Map();
  playback = null; // its objects went with the world
  previewStep = null;
  previewObject = null;
  hoverOverlay = null;
  hoverKey = "";
  flashOverlays = [];
  measured.length = 0; // edge indices do not survive a rebuild
  renderMeasure();

  for (const m of data.meshes.parts) {
    const info = model.parts.find((p) => p.path === m.path);
    keyOwners(info);
    const geometry = geometryOf(m);
    paintBodies(geometry, m.faceGroups, info);
    const mesh = new THREE.Mesh(geometry, bodyMaterial);
    mesh.userData.path = m.path;
    const edges = new THREE.LineSegments(faceLines(geometry, m.faceGroups), edgeMaterial);
    const part = {
      info, mesh, edges, geometry, groups: m.faceGroups, matrix: new THREE.Matrix4(),
      baseIndex: geometry.index.array.slice(), hiddenFaces: "", hiddenEdges: new Set(),
      faceGeom: m.faceGeom ?? [], edgeGeom: m.edges ?? [], sheets: m.sheets ?? [], sketches: m.sketches ?? [], sketchPoints: m.sketchPoints ?? [],
    };
    bindPose(mesh, part.matrix);
    bindPose(edges, part.matrix);
    world.add(mesh, edges);
    addStencil(part);
    parts.set(m.path, part);
  }
  sheets = [];
  for (const [path, part] of parts) {
    for (const [i, surface] of (part.info.surfaces ?? []).entries()) {
      if (!surface.shown) continue;
      const group = surface.net ? sheetObject(surface, surface.net, sheetMaterialFor(surface)) : meshedSheet(part.sheets.find((s) => s.surface === i), sheetMaterialFor(surface));
      bindPose(group, part.matrix);
      world.add(group);
      sheets.push({ path, surface, group, mesh: group.children[0] });
    }
  }
  dragging = null;
  net = null;
  contextObject = null; // it went with the world
  openNet(netKey);
  peek = null;
  setPeek(peekKey);
  refreshProfileEditor();
  // The open net's numbers may have just been written, so its source shows as it is now.
  if (net) showSource(net.surface.src);
  applyPose();
  if (selectedPart && !parts.has(selectedPart)) selectedPart = null;
  paintParts();

  // A tab's first build fits; a rebuild keeps the camera unless the model's
  // bounds moved, so the view stays centered as an assembly grows.
  const box = modelBox();
  const before = views.get(file)?.box;
  if (before ? !sameBox(before, box) : !keptByTab.get(file)?.camera) fit();
  views.set(file, { world, model, parts, stepMeshes, version: data.version, box });
  // Refs stay on the model through rebuilds when their face still exists.
  for (const r of [...refs]) {
    if (!r.part || r.cut) continue;
    if (parts.get(r.part)?.info.faces.some((f) => f.id === r.face)) {
      r.overlay = overlayFor(r.part, r.face, pickedMaterial);
    } else removeRef(r);
  }
  flashChanges();
  renderDesign();
  renderRefs();
  renderEmpty();
}

/** Puts a tab on screen with its pins, draft and camera, and its scene once it has a build. */
function showView(file) {
  loadToken++;
  cancelListening();
  clearMeasure();
  selectedPart = hoveredPart = null;
  setPreview(null);
  setPeek(null);
  dropOverlay(hoverOverlay);
  flashOverlays.forEach(dropOverlay);
  hoverOverlay = previous = null;
  flashOverlays = [];
  hoverKey = "";
  $("tip").hidden = true;
  $("source").hidden = true;

  if (opened.entry) {
    keptByTab.set(opened.entry, {
      refs: [...refs], nextRef, draft: input.value, pose, section, hiddenKeys,
      camera: views.has(opened.entry)
        ? { position: camera.position.clone(), target: controls.target.clone(), near: camera.near, far: camera.far }
        : keptByTab.get(opened.entry)?.camera,
    });
  }
  const kept = keptByTab.get(file);
  refs.length = 0;
  refs.push(...(kept?.refs ?? []));
  nextRef = kept?.nextRef ?? 1;
  input.value = kept?.draft ?? "";
  pose = kept?.pose ?? {};
  section = kept?.section ?? null;
  hiddenKeys = kept?.hiddenKeys ?? new Set();
  sectionArmed = false;
  placePlane();
  stopMotion();
  const view = views.get(file);
  scene.remove(world);
  world = view?.world ?? new THREE.Group();
  scene.add(world);
  model = view?.model ?? null;
  parts = view?.parts ?? new Map();
  stepMeshes = view?.stepMeshes ?? {};
  applyPose();
  paintParts();
  if (kept?.camera) {
    camera.position.copy(kept.camera.position);
    controls.target.copy(kept.camera.target);
    camera.near = kept.camera.near;
    camera.far = kept.camera.far;
    camera.updateProjectionMatrix();
  }
  renderSectionBar();
  renderDesign();
  renderRefs();
}
function dropView(file) {
  disposeTree(views.get(file).world);
  views.delete(file);
}

/** Faces whose semantic id is new, or whose geometry moved, glow for a moment. */
function flashChanges() {
  if (!previous) return;
  const before = new Map(previous.parts.map((p) => [p.path, new Map(p.faces.map((f) => [f.id, f]))]));
  for (const [path, part] of parts) {
    const old = before.get(path);
    const changed = part.info.faces.filter((f) => {
      const o = old?.get(f.id);
      return !o || o.area !== f.area || String(o.center) !== String(f.center);
    });
    for (const f of changed) flashOverlays.push(overlayFor(path, f.id, flashMaterial));
  }
  if (flashOverlays.length) flashUntil = performance.now() + 2500;
}

function faceIndexAtTriangle(groups, tri) {
  for (let i = 0; i < groups.length; i += 3) {
    if (tri >= groups[i] && tri < groups[i] + groups[i + 1]) return groups[i + 2];
  }
  return -1;
}

function overlayFor(path, faceId, material) {
  const part = parts.get(path);
  const faceIndex = part.info.faces.findIndex((f) => f.id === faceId);
  const source = part.geometry.index.array;
  const idx = [];
  for (let i = 0; i < part.groups.length; i += 3) {
    if (part.groups[i + 2] !== faceIndex) continue;
    const start = part.groups[i] * 3, end = start + part.groups[i + 1] * 3;
    for (let t = start; t < end; t++) idx.push(source[t]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", part.geometry.getAttribute("position"));
  g.setIndex(idx);
  const m = new THREE.Mesh(g, material);
  m.renderOrder = 2;
  bindPose(m, part.matrix);
  world.add(m);
  return m;
}
function dropOverlay(o) {
  if (!o) return;
  world.remove(o);
  o.geometry.deleteAttribute("position"); // shared with the part
  o.geometry.dispose();
}

function modelBox() {
  const box = new THREE.Box3();
  for (const p of parts.values()) box.expandByObject(p.mesh);
  for (const s of sheets) box.expandByObject(s.group);
  return box;
}
/** True when two boxes match within 1% of their size. */
function sameBox(a, b) {
  if (a.isEmpty() || b.isEmpty()) return a.isEmpty() === b.isEmpty();
  const tol = 0.01 * a.getSize(new THREE.Vector3()).length();
  return a.min.distanceTo(b.min) <= tol && a.max.distanceTo(b.max) <= tol;
}
function fit() {
  const box = modelBox();
  if (box.isEmpty()) return;
  const center = box.getCenter(new THREE.Vector3());
  const radius = box.getBoundingSphere(new THREE.Sphere()).radius;
  const dist = (radius * 1.15) / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2));
  const dir = camera.position.clone().sub(controls.target);
  if (dir.lengthSq() < 1e-9) dir.set(1, -1, 0.8);
  camera.position.copy(center).add(dir.normalize().multiplyScalar(dist));
  camera.near = dist / 100;
  camera.far = dist * 20;
  camera.updateProjectionMatrix();
  controls.target.copy(center);
}

// --- View gizmo -------------------------------------------------------------
// A cube named like `render`'s views, and the world axes. Clicking a face, an
// edge or a corner turns the camera to look from that side, keeping target and
// distance.
const GIZMO_PX = 112;
const TURN_MS = 250;
const CUBE = 1.2; // cube size, in gizmo units
const RIM = 0.22; // width of the edge and corner regions
const gizmo = {
  el: $("gizmo"),
  scene: new THREE.Scene(),
  camera: new THREE.OrthographicCamera(-1.3, 1.3, 1.3, -1.3, 0.1, 10),
  regions: [], // faces, edges and corners, each with userData.dir
  tags: [], // axis labels, each with userData.dir
  hovered: null,
  turn: null, // { q, from, dist, t0 }
};
gizmo.renderer = new THREE.WebGLRenderer({ canvas: gizmo.el, antialias: true, alpha: true });
gizmo.renderer.setPixelRatio(devicePixelRatio);
gizmo.renderer.setSize(GIZMO_PX, GIZMO_PX, false);
gizmo.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f99, 2.4));
{
  const label = (text, color, size) => {
    const c = document.createElement("canvas");
    c.width = c.height = 256;
    const ctx = c.getContext("2d");
    ctx.font = `600 ${size}px system-ui, sans-serif`;
    ctx.fillStyle = color;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, 128, 132);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  };
  // A region per direction in {-1, 0, 1}^3: 6 faces, 12 edges, 8 corners.
  const inner = CUBE - 2 * RIM;
  for (const x of [-1, 0, 1]) for (const y of [-1, 0, 1]) for (const z of [-1, 0, 1]) {
    const d = [x, y, z];
    if (!x && !y && !z) continue;
    const region = new THREE.Mesh(
      new THREE.BoxGeometry(...d.map((v) => (v ? RIM : inner))),
      new THREE.MeshLambertMaterial({ color: 0xf4f5f7 }),
    );
    region.position.set(...d.map((v) => (v * (CUBE - RIM)) / 2));
    region.userData.dir = new THREE.Vector3(...d).normalize();
    gizmo.scene.add(region);
    gizmo.regions.push(region);
  }
  gizmo.scene.add(new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(CUBE, CUBE, CUBE)),
    new THREE.LineBasicMaterial({ color: 0x8a8f99 }),
  ));
  // Side labels read upright with +Z up; top and bottom with +Y (back) up.
  const faces = [
    ["FRONT", [0, -1, 0], [0, 0, 1]], ["BACK", [0, 1, 0], [0, 0, 1]],
    ["RIGHT", [1, 0, 0], [0, 0, 1]], ["LEFT", [-1, 0, 0], [0, 0, 1]],
    ["TOP", [0, 0, 1], [0, 1, 0]], ["BOTTOM", [0, 0, -1], [0, 1, 0]],
  ];
  // One font size for every face: the longest name spans the cube.
  const measure = document.createElement("canvas").getContext("2d");
  measure.font = "600 100px system-ui, sans-serif";
  const longest = Math.max(...faces.map(([name]) => measure.measureText(name).width));
  const faceFont = Math.floor((100 * 244) / longest);
  for (const [name, n, u] of faces) {
    const normal = new THREE.Vector3(...n), up = new THREE.Vector3(...u);
    const tag = new THREE.Mesh(
      new THREE.PlaneGeometry(CUBE, CUBE),
      new THREE.MeshBasicMaterial({ map: label(name, "#3a3d44", faceFont), transparent: true, depthWrite: false }),
    );
    tag.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(up.clone().cross(normal), up, normal));
    tag.position.copy(normal).multiplyScalar(CUBE / 2 + 0.001);
    tag.raycast = () => {}; // clicks reach the face under it
    gizmo.scene.add(tag);
  }
  for (const [name, d, color] of [["X", [1, 0, 0], "#e03131"], ["Y", [0, 1, 0], "#2f9e44"], ["Z", [0, 0, 1], "#1c7ed6"]]) {
    const dir = new THREE.Vector3(...d);
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), dir.clone().multiplyScalar(0.92)]),
      new THREE.LineBasicMaterial({ color }),
    );
    const tag = new THREE.Sprite(new THREE.SpriteMaterial({ map: label(name, color, 144), depthTest: false, transparent: true }));
    tag.position.copy(dir).multiplyScalar(1.06);
    tag.scale.setScalar(0.38);
    tag.userData.dir = dir;
    gizmo.scene.add(line, tag);
    gizmo.tags.push(tag);
  }
}

/** The cube region under a gizmo pointer event, or null. */
function gizmoHit(e) {
  const r = gizmo.el.getBoundingClientRect();
  const p = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(p, gizmo.camera);
  return raycaster.intersectObjects(gizmo.regions, false)[0]?.object ?? null;
}

function setGizmoHover(region) {
  if (region === gizmo.hovered) return;
  gizmo.hovered?.material.color.set(0xf4f5f7);
  region?.material.color.copy(accent).lerp(new THREE.Color(0xffffff), 0.45);
  gizmo.hovered = region;
  gizmo.el.style.cursor = region ? "pointer" : "";
}

/** Turns the camera around its target to look from `dir`. */
// The camera's orientation is slerped in one rotation; orbit controls would
// re-aim it with +Z up each frame and roll it late near the poles.
function viewFrom(dir) {
  // Settle leftover orbit damping now, so it does not add to the turn.
  controls.enableDamping = false;
  controls.update();
  controls.enableDamping = true;
  const dist = camera.position.distanceTo(controls.target) || 1;
  const to = dir.clone().normalize();
  // Top and bottom keep +Y (back) up, like their labels.
  if (Math.abs(to.z) > 0.999) to.set(0, -1e-4 * Math.sign(to.z), Math.sign(to.z)).normalize();
  // The orientation orbit controls will hold there, so the hand-over does not jump.
  // A trackball may have rolled the view; the cube's views stand upright with +Z up.
  camera.up.copy(Z_UP);
  const end = new THREE.Matrix4().lookAt(to, new THREE.Vector3(), Z_UP);
  gizmo.turn = {
    from: camera.quaternion.clone(),
    to: new THREE.Quaternion().setFromRotationMatrix(end),
    dist,
    t0: performance.now(),
  };
}

/** Advances a gizmo turn; true while it owns the camera. */
function stepTurn(now) {
  const t = gizmo.turn;
  if (!t) return false;
  const k = Math.min(1, (now - t.t0) / TURN_MS);
  const ease = 1 - (1 - k) ** 3;
  camera.quaternion.slerpQuaternions(t.from, t.to, ease);
  // The camera looks down its -Z, so it sits on its +Z from the target.
  camera.position.set(0, 0, t.dist).applyQuaternion(camera.quaternion).add(controls.target);
  if (k === 1) gizmo.turn = null;
  return true;
}

gizmo.el.addEventListener("pointermove", (e) => setGizmoHover(gizmoHit(e)));
gizmo.el.addEventListener("pointerleave", () => setGizmoHover(null));
gizmo.el.addEventListener("click", (e) => {
  const region = gizmoHit(e);
  if (region) viewFrom(region.userData.dir);
});
controls.addEventListener("start", () => (gizmo.turn = null));

function renderGizmo() {
  const view = camera.position.clone().sub(controls.target).normalize();
  gizmo.camera.position.copy(view).multiplyScalar(4);
  gizmo.camera.quaternion.copy(camera.quaternion);
  // An axis pointing at the viewer would sit on the face label, so it fades out.
  for (const o of gizmo.tags) {
    o.material.opacity = THREE.MathUtils.clamp((0.95 - Math.abs(o.userData.dir.dot(view))) / 0.15, 0, 1);
  }
  gizmo.renderer.render(gizmo.scene, gizmo.camera);
}

function resize() {
  const { clientWidth: w, clientHeight: h } = stage;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  ink.width = w * devicePixelRatio;
  ink.height = h * devicePixelRatio;
  renderPhoto();
}
new ResizeObserver(resize).observe(stage);

// --- Surfaces: sheets and their control nets ------------------------------------
const surfaceKey = (s) => `${s.src.file}:${s.src.line}:${s.src.col}:${s.name}`;
/** A sheet over a surface with its four edges, for the net given, which may be one being dragged. */
function sheetObject(surface, points, material = sheetMaterial) {
  const { positions, indices, res } = sampleSurface({ ...surface, net: points });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  g.setIndex(indices);
  g.computeVertexNormals();
  const group = new THREE.Group();
  group.add(new THREE.Mesh(g, material));
  if (material !== sheetPreviewMaterial) {
    const rim = [];
    const at = (a, b) => rim.push(...positions.subarray((a * res + b) * 3, (a * res + b) * 3 + 3));
    for (let k = 0; k < res - 1; k++) {
      at(0, k), at(0, k + 1), at(res - 1, k), at(res - 1, k + 1);
      at(k, 0), at(k + 1, 0), at(k, res - 1), at(k + 1, res - 1);
    }
    const e = new THREE.BufferGeometry();
    e.setAttribute("position", new THREE.Float32BufferAttribute(rim, 3));
    group.add(new THREE.LineSegments(e, edgeMaterial));
  }
  return group;
}
/** A sheet the kernel meshed, over a surface with no control net, with its faces' edges. */
function meshedSheet(s, material = sheetMaterial) {
  const group = new THREE.Group();
  group.add(new THREE.Mesh(geometryOf(s), material));
  const lines = s.edges.flatMap((e) => {
    const out = [];
    for (let i = 0; i + 5 < e.length; i += 3) out.push(...e.slice(i, i + 6));
    return out;
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(lines, 3));
  group.add(new THREE.LineSegments(g, edgeMaterial));
  return group;
}
/** A subd's control cage over its sheet: its edges and points, which only the source moves. */
function cageObjects({ points, edges }) {
  const seg = [];
  for (let i = 0; i < edges.length; i += 2) seg.push(...points.slice(3 * edges[i], 3 * edges[i] + 3), ...points.slice(3 * edges[i + 1], 3 * edges[i + 1] + 3));
  const lg = new THREE.BufferGeometry();
  lg.setAttribute("position", new THREE.Float32BufferAttribute(seg, 3));
  const pg = new THREE.BufferGeometry();
  pg.setAttribute("position", new THREE.Float32BufferAttribute(points, 3));
  const lines = new THREE.LineSegments(lg, netLineMaterial), dots = new THREE.Points(pg, cagePointMaterial);
  lines.renderOrder = dots.renderOrder = 5;
  return [lines, dots];
}
/** Shows the net of the surface with this key, if the model still has it. Only a part file's own surfaces can be moved. */
function openNet(key) {
  closeNetObjects();
  netKey = null;
  if (!key) return renderDesign();
  setPeek(null);
  for (const [path, part] of parts) {
    const surface = (part.info.surfaces ?? []).find((s) => surfaceKey(s) === key);
    if (!surface?.net) continue;
    const solo = model.parts.length === 1 && path === "";
    const group = new THREE.Group();
    const lines = new THREE.LineSegments(new THREE.BufferGeometry(), netLineMaterial);
    const dots = new THREE.Points(new THREE.BufferGeometry(), netPointMaterial);
    lines.renderOrder = dots.renderOrder = 5;
    group.add(lines, dots);
    bindPose(group, part.matrix);
    world.add(group);
    netKey = key;
    net = {
      key, path, surface, group, lines, dots, preview: null,
      points: surface.net.map((r) => r.map((p) => [...p])),
      editable: surface.editable.map((r) => r.map((e) => e && solo)),
    };
    drawNet();
    break;
  }
  drawContext();
  renderDesign();
}
function closeNetObjects() {
  if (!net) return;
  world.remove(net.group);
  disposeTree(net.group);
  net = null;
}
function toggleNet(path, surface, at) {
  contextAt = at === undefined ? null : { path, id: at };
  if (!surface.net) return togglePeek(peekId(path, surface), surface.src);
  const key = surfaceKey(surface);
  openNet(netKey === key ? null : key);
  if (netKey) showSource(surface.src);
}
/** Redraws the open net from its points, and the surface it makes. */
function drawNet() {
  const { points } = net;
  const seg = [];
  points.forEach((r, i) => r.forEach((p, j) => {
    if (j + 1 < r.length) seg.push(...p, ...r[j + 1]);
    if (i + 1 < points.length) seg.push(...p, ...points[i + 1][j]);
  }));
  net.lines.geometry.setAttribute("position", new THREE.Float32BufferAttribute(seg, 3));
  const at = [], colors = [];
  const free = new THREE.Color(accent), locked = new THREE.Color(0x8a8f99), held = new THREE.Color(0xffffff);
  points.forEach((r, i) => r.forEach((p, j) => {
    at.push(...p);
    const c = dragging && dragging.i === i && dragging.j === j ? held : net.editable[i][j] ? free : locked;
    colors.push(c.r, c.g, c.b);
  }));
  net.dots.geometry.setAttribute("position", new THREE.Float32BufferAttribute(at, 3));
  net.dots.geometry.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  net.lines.geometry.computeBoundingSphere();
  net.dots.geometry.computeBoundingSphere();
}
/** While a point moves, the surface follows: a shown sheet changes, and a used one shows as a faint preview until the rebuild. */
function drawNetSurface() {
  const sheet = sheets.find((s) => surfaceKey(s.surface) === net.key);
  const target = sheet ? sheet.group : net.group;
  const old = sheet ? sheet.group.children.splice(0) : net.preview ? [net.preview] : [];
  for (const o of old) {
    o.removeFromParent();
    o.geometry.dispose();
  }
  const made = sheetObject(net.surface, net.points, sheet ? sheetMaterialFor(sheet.surface) : sheetPreviewMaterial);
  const children = [...made.children];
  target.add(...children);
  if (sheet) sheet.mesh = children[0];
  else net.preview = children[0];
}
/** The open net's point nearest the pointer on screen, within NET_PX. */
function pickNetPoint(e) {
  if (!net) return null;
  const r = stage.getBoundingClientRect();
  const v = new THREE.Vector3();
  let best = null;
  net.points.forEach((row, i) => row.forEach((p, j) => {
    v.fromArray(p).applyMatrix4(parts.get(net.path).matrix).project(camera);
    if (Math.abs(v.z) > 1) return;
    const d = Math.hypot(((v.x + 1) / 2) * r.width - (e.clientX - r.left), ((1 - v.y) / 2) * r.height - (e.clientY - r.top));
    if (d <= NET_PX && (!best || d < best.d)) best = { i, j, d };
  }));
  return best;
}
function startDrag(e, hit) {
  const matrix = parts.get(net.path).matrix;
  const at = new THREE.Vector3().fromArray(net.points[hit.i][hit.j]).applyMatrix4(matrix);
  // The point moves in the plane facing the camera; turn the view to move it another way.
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(camera.getWorldDirection(new THREE.Vector3()), at);
  dragging = { i: hit.i, j: hit.j, plane, before: [...net.points[hit.i][hit.j]], moved: false };
  controls.enabled = false;
  canvas.setPointerCapture(e.pointerId);
  drawNet();
}
function moveDrag(e) {
  raycaster.setFromCamera(ndc(e), camera);
  const p = raycaster.ray.intersectPlane(dragging.plane, new THREE.Vector3());
  if (!p) return;
  p.applyMatrix4(parts.get(net.path).matrix.clone().invert());
  net.points[dragging.i][dragging.j] = p.toArray().map((v) => Math.round(v * 100) / 100);
  dragging.moved = true;
  drawNet();
  drawNetSurface();
  const [x, y, z] = net.points[dragging.i][dragging.j];
  showTip(e, `${net.surface.name} [${dragging.i}][${dragging.j}]  ${x}, ${y}, ${z}`);
}
async function endDrag() {
  const d = dragging;
  dragging = null;
  controls.enabled = !drawMode;
  $("tip").hidden = true;
  if (!net) return;
  drawNet();
  if (!d.moved) return;
  const point = net.points[d.i][d.j];
  if (await movePoint(net.surface.src, d.i, d.j, point)) netUndo.push({ key: net.key, src: net.surface.src, i: d.i, j: d.j, point: d.before });
  else if (net) {
    net.points[d.i][d.j] = d.before;
    drawNet();
    drawNetSurface();
  }
}
/** Writes a point into the source; the save rebuilds the model. */
async function movePoint(src, i, j, point) {
  const res = await post("/surface/point", { file: src.file, line: src.line, col: src.col, i, j, point });
  if (res.ok) return true;
  const { error } = await res.json().catch(() => ({ error: "The app could not reach its server" }));
  showBanner({ message: "Could not move the point", hint: error });
  return false;
}
async function undoNetMove() {
  const last = netUndo.pop();
  if (!last) return;
  if (await movePoint(last.src, last.i, last.j, last.point) && net?.key === last.key) {
    net.points[last.i][last.j] = last.point;
    drawNet();
    drawNetSurface();
  }
}
// --- Editing calls: a feature's or surface's arguments in a modal, a sketch's calls in the profile editor ---
// Arguments are edited as source text; a profile's points written as two numbers can also be dragged.
async function readCalls(src, chain) {
  const res = await post("/source/calls", { file: src.file, line: src.line, col: src.col, chain });
  const d = await res.json().catch(() => ({ error: "The app could not reach its server." }));
  if (!res.ok) throw new Error(d.error);
  return d.calls;
}
/** Writes text spans into a file; the save rebuilds the model. Returns an error, or null. */
async function writeEdits(file, edits) {
  const res = await post("/source/edit", { file, edits });
  if (res.ok) return null;
  return (await res.json().catch(() => ({}))).error ?? "The app could not reach its server.";
}
/** The calls as code with a field per argument, and the edits made in them. Enter applies; Shift+Enter breaks a line. */
function callFields(calls, apply) {
  const fields = [];
  const els = calls.map((c, n) => {
    const el = document.createElement("div");
    el.className = "call";
    el.append(`${n ? "." : ""}${c.name}(`);
    c.args.forEach((a, k) => {
      const t = document.createElement("textarea");
      t.className = "arg";
      t.rows = 1;
      t.spellcheck = false;
      t.value = a.text;
      t.setAttribute("aria-label", `${c.name} argument ${k + 1}`);
      t.onkeydown = (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          apply();
        }
      };
      fields.push({ arg: a, input: t });
      el.append(t);
      if (k + 1 < c.args.length) el.append(",");
    });
    el.append(")");
    return el;
  });
  const edits = () => fields.filter((f) => f.input.value !== f.arg.text)
    .map((f) => ({ start: f.arg.start, end: f.arg.end, old: f.arg.text, text: f.input.value }));
  return { els, edits };
}
function callsError(id, text) {
  $(id).textContent = text;
  $(id).hidden = !text;
}

let callEdit = null; // the call open in the modal: { src, fields }
async function editCall(src, label) {
  callEdit = null;
  callsError("call-edit-error", "");
  $("call-edit-title").textContent = label;
  $("call-edit-body").replaceChildren();
  $("call-edit").showModal();
  try {
    const fields = callFields(await readCalls(src, false), applyCall);
    callEdit = { src, fields };
    $("call-edit-body").replaceChildren(...fields.els);
    $("call-edit-body").querySelector("textarea")?.focus();
  } catch (e) {
    callsError("call-edit-error", `Could not read the call: ${e.message}`);
  }
}
async function applyCall() {
  if (!callEdit) return;
  const edits = callEdit.fields.edits();
  const error = edits.length ? await writeEdits(callEdit.src.file, edits) : null;
  if (error) return callsError("call-edit-error", `Could not write the change: ${error}`);
  $("call-edit").close();
}
$("call-edit-apply").onclick = applyCall;
$("call-edit-close").onclick = () => $("call-edit").close();

let profileEdit = null; // { key, path, sketch, fields, points, group, dots }
let profileDrag = null; // { i, plane, moved }
/** Opens a sketch in the profile editor: shown over the ghosted model, with its calls to edit and its literal points to drag. */
function openProfileEditor(path, owner, sketch) {
  const key = peekId(path, owner, sketch);
  closeProfileEditor();
  setPeek(key);
  showSource(sketch.src);
  renderDesign();
  if (peekKey !== key) return;
  profileEdit = { key, path, sketch, fields: null, points: [], group: null, dots: null };
  $("profile-edit-title").textContent = sketch.name;
  $("profile-edit").hidden = false;
  loadProfileEditor();
}
function closeProfileEditor() {
  if (!profileEdit) return;
  if (profileEdit.group) {
    world.remove(profileEdit.group);
    disposeTree(profileEdit.group);
  }
  profileEdit = profileDrag = null;
  $("profile-edit").hidden = true;
  $("profile-edit-body").replaceChildren();
}
/** Reads the sketch's calls again, as after a write or a rebuild, which can move them. */
async function loadProfileEditor() {
  const pe = profileEdit;
  callsError("profile-edit-error", "");
  let calls;
  try {
    calls = await readCalls(pe.sketch.src, true);
  } catch (e) {
    if (profileEdit === pe) callsError("profile-edit-error", `Could not read the sketch: ${e.message}`);
    return;
  }
  if (profileEdit !== pe) return;
  pe.fields = callFields(calls, applyProfile);
  $("profile-edit-body").replaceChildren(...pe.fields.els);
  // Points move only in a part file's own view, on a flat sketch.
  const solo = model.parts.length === 1 && pe.path === "";
  const f = pe.sketch.frame;
  pe.points = solo && f ? calls.flatMap((c) => c.args.flatMap((a) => a.points)).map((p) => ({ ...p, pos: framePoint(f, p.at) })) : [];
  drawProfilePoints();
}
const framePoint = (f, [u, v]) => f.at.map((a, i) => a + u * f.x[i] + v * f.y[i]);
function drawProfilePoints() {
  const pe = profileEdit;
  if (pe.group) {
    world.remove(pe.group);
    disposeTree(pe.group);
  }
  pe.group = pe.dots = null;
  if (!pe.points.length) return;
  const at = [], colors = [], free = new THREE.Color(accent), held = new THREE.Color(0xffffff);
  pe.points.forEach((p, i) => {
    at.push(...p.pos);
    const c = profileDrag?.i === i ? held : free;
    colors.push(c.r, c.g, c.b);
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute(at, 3));
  g.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
  pe.dots = new THREE.Points(g, netPointMaterial);
  pe.dots.renderOrder = 6;
  pe.group = new THREE.Group();
  pe.group.add(pe.dots);
  bindPose(pe.group, parts.get(pe.path).matrix);
  world.add(pe.group);
}
async function applyProfile() {
  const pe = profileEdit;
  if (!pe?.fields) return;
  const edits = pe.fields.edits();
  if (!edits.length) return;
  const error = await writeEdits(pe.sketch.src.file, edits);
  if (error) return callsError("profile-edit-error", `Could not write the change: ${error}`);
  loadProfileEditor();
}
/** After a rebuild: the sketch as the new model has it, or the editor closes when it is gone. */
function refreshProfileEditor() {
  if (!profileEdit) return;
  if (peekKey !== profileEdit.key) return closeProfileEditor();
  const info = parts.get(profileEdit.path)?.info;
  const sketch = [...(info?.steps ?? []), ...(info?.surfaces ?? [])]
    .flatMap((o) => (o.sketches ?? []).filter((s) => peekId(profileEdit.path, o, s) === profileEdit.key))[0];
  if (!sketch) return closeProfileEditor();
  profileEdit.sketch = sketch;
  loadProfileEditor();
}
$("profile-edit-apply").onclick = applyProfile;
$("profile-edit-close").onclick = () => {
  setPeek(null);
  renderDesign();
};
/** The profile point nearest the pointer on screen, within NET_PX. */
function pickProfilePoint(e) {
  if (!profileEdit?.points.length) return null;
  const r = stage.getBoundingClientRect(), v = new THREE.Vector3(), matrix = parts.get(profileEdit.path).matrix;
  let best = null;
  profileEdit.points.forEach((p, i) => {
    v.fromArray(p.pos).applyMatrix4(matrix).project(camera);
    if (Math.abs(v.z) > 1) return;
    const d = Math.hypot(((v.x + 1) / 2) * r.width - (e.clientX - r.left), ((1 - v.y) / 2) * r.height - (e.clientY - r.top));
    if (d <= NET_PX && (!best || d < best.d)) best = { i, d };
  });
  return best;
}
function startProfileDrag(e, hit) {
  const f = profileEdit.sketch.frame, matrix = parts.get(profileEdit.path).matrix;
  const at = new THREE.Vector3().fromArray(f.at).applyMatrix4(matrix);
  const x = new THREE.Vector3().fromArray(f.x).transformDirection(matrix), y = new THREE.Vector3().fromArray(f.y).transformDirection(matrix);
  // The point moves in its sketch's plane.
  profileDrag = { i: hit.i, plane: new THREE.Plane().setFromNormalAndCoplanarPoint(x.cross(y).normalize(), at), moved: false };
  controls.enabled = false;
  canvas.setPointerCapture(e.pointerId);
  drawProfilePoints();
}
function moveProfileDrag(e) {
  raycaster.setFromCamera(ndc(e), camera);
  const p = raycaster.ray.intersectPlane(profileDrag.plane, new THREE.Vector3());
  if (!p) return;
  p.applyMatrix4(parts.get(profileEdit.path).matrix.clone().invert());
  const f = profileEdit.sketch.frame, d = p.toArray().map((v, i) => v - f.at[i]);
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const uv = [f.x, f.y].map((axis) => Math.round((dot(d, axis) / dot(axis, axis)) * 100) / 100);
  const point = profileEdit.points[profileDrag.i];
  point.next = uv;
  point.pos = framePoint(f, uv);
  profileDrag.moved = true;
  drawProfilePoints();
  showTip(e, `${profileEdit.sketch.name}  ${uv.join(", ")}`);
}
async function endProfileDrag() {
  const d = profileDrag;
  profileDrag = null;
  controls.enabled = !drawMode;
  $("tip").hidden = true;
  if (!profileEdit) return;
  const p = profileEdit.points[d.i];
  if (!d.moved || !p.next) return drawProfilePoints();
  const error = await writeEdits(profileEdit.sketch.src.file, [{ start: p.start, end: p.end, old: p.text, text: `[${p.next.join(", ")}]` }]);
  if (error) {
    showBanner({ message: "Could not move the point", hint: error });
    p.pos = framePoint(profileEdit.sketch.frame, p.at);
  }
  if (profileEdit) loadProfileEditor();
}

function showTip(e, text) {
  const tip = $("tip"), r = stage.getBoundingClientRect();
  tip.textContent = text;
  tip.hidden = false;
  tip.style.left = `${e.clientX - r.left + 12}px`;
  tip.style.top = `${e.clientY - r.top + 12}px`;
}
function pickSheet(e) {
  raycaster.setFromCamera(ndc(e), camera);
  const hit = shownHit(sheets.filter((s) => s.group.visible).map((s) => s.mesh));
  return hit && sheets.find((s) => s.mesh === hit.object);
}

// --- Picking ----------------------------------------------------------------
function ndc(e) {
  const r = stage.getBoundingClientRect();
  return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
}
function pick(e) {
  raycaster.setFromCamera(ndc(e), camera);
  const meshes = [...parts.values()].filter((p) => p.mesh.visible).map((p) => p.mesh);
  const hit = shownHit(meshes);
  const onCap = capHit(raycaster.ray);
  if (onCap && (!hit || onCap.distance < hit.distance)) return onCap;
  if (!hit) return null;
  const path = hit.object.userData.path;
  const part = parts.get(path);
  const face = part.info.faces[faceIndexAtTriangle(part.groups, hit.faceIndex)];
  return face ? { part: path, face, point: hit.point } : null;
}
function worldAt(e) {
  const hit = pick(e);
  if (hit) return { point: hit.point, hit };
  raycaster.setFromCamera(ndc(e), camera);
  const n = camera.getWorldDirection(new THREE.Vector3());
  const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(n, controls.target);
  const point = raycaster.ray.intersectPlane(plane, new THREE.Vector3());
  return point ? { point, hit: null } : null;
}


/** The visible edge nearest the pointer, within EDGE_PX on screen. */
function pickEdge(e) {
  if (previewStep !== null || peek) return null;
  const r = stage.getBoundingClientRect();
  const mx = e.clientX - r.left, my = e.clientY - r.top;
  const a = new THREE.Vector3(), b = new THREE.Vector3(), sa = new THREE.Vector3(), sb = new THREE.Vector3();
  const near = [];
  // The point of a polyline of count points, at(k, out) giving each, nearest the pointer, skipping the side the section hides.
  const nearest = (count, at) => {
    let best = null;
    for (let k = 1; k < count; k++) {
      at(k - 1, a);
      at(k, b);
      if (section && sectionPlane.distanceToPoint(a) < -SHOWN_TOL && sectionPlane.distanceToPoint(b) < -SHOWN_TOL) continue;
      sa.copy(a).project(camera);
      sb.copy(b).project(camera);
      if (Math.abs(sa.z) > 1 || Math.abs(sb.z) > 1) continue;
      const ax = ((sa.x + 1) / 2) * r.width, ay = ((1 - sa.y) / 2) * r.height;
      const dx = ((sb.x + 1) / 2) * r.width - ax, dy = ((1 - sb.y) / 2) * r.height - ay;
      const len2 = dx * dx + dy * dy;
      const t = len2 ? THREE.MathUtils.clamp(((mx - ax) * dx + (my - ay) * dy) / len2, 0, 1) : 0;
      const d = Math.hypot(ax + t * dx - mx, ay + t * dy - my);
      if (d <= EDGE_PX && (!best || d < best.d)) best = { d, point: a.clone().lerp(b, t) };
    }
    return best;
  };
  for (const [path, part] of parts) {
    if (!part.mesh.visible) continue;
    part.edgeGeom.forEach((edge, i) => {
      if (part.hiddenEdges.has(i)) return;
      const best = nearest(edge.points.length / 3, (k, out) => out.fromArray(edge.points, 3 * k).applyMatrix4(part.matrix));
      if (best) near.push({ part: path, edge: i, ...best });
    });
  }
  for (const [path, c] of cuts) {
    if (!c.lines.visible) continue;
    c.edges.forEach((edge, i) => {
      const best = nearest(edge.points.length, (k, out) => out.copy(edge.points[k]));
      if (best) near.push({ part: path, cut: i, ...best });
    });
  }
  near.sort((x, y) => x.d - y.d);
  // An edge behind the model is hidden: a face lies between it and the camera.
  const meshes = [...parts.values()].filter((p) => p.mesh.visible).map((p) => p.mesh);
  for (const c of near.slice(0, 8)) {
    const dir = c.point.clone().sub(camera.position);
    const dist = dir.length();
    raycaster.set(camera.position, dir.normalize());
    const first = Math.min(shownHit(meshes)?.distance ?? Infinity, capHit(raycaster.ray)?.distance ?? Infinity);
    if (first >= dist - (0.1 + dist * 1e-3)) return c.cut !== undefined ? { part: c.part, cut: c.cut, point: c.point } : { part: c.part, edge: c.edge, point: c.point };
  }
  return null;
}
/** An edge near the pointer, else the face under it. */
function pickAny(e) {
  return pickEdge(e) ?? pick(e);
}
const keyOf = (hit) => (hit.cap ? `${hit.part}|cap` : hit.cut !== undefined ? `${hit.part}|cut ${hit.cut}`
  : hit.edge !== undefined ? `${hit.part}|edge ${hit.edge}` : `${hit.part}|${hit.face.id ?? hit.face}`);
function labelOf(hit) {
  if (hit.cap) return `${hit.part}/section`;
  if (hit.cut !== undefined) return `${hit.part}/${parts.get(hit.part).info.faces[cuts.get(hit.part).edges[hit.cut].face].id} section edge`;
  if (hit.edge === undefined) return `${hit.part}/${hit.face.id ?? hit.face}`;
  return `${hit.part}/${parts.get(hit.part).edgeGeom[hit.edge].kind} edge`;
}
function edgeOverlay(path, i, material) {
  const part = parts.get(path);
  const g = new LineGeometry();
  g.setPositions(part.edgeGeom[i].points);
  const line = new Line2(g, material);
  line.renderOrder = 3;
  bindPose(line, part.matrix);
  world.add(line);
  return line;
}
function highlight(hit, faceMaterial, edgeMaterial) {
  if (hit.cap) return null;
  if (hit.cut !== undefined) return cutOverlay(hit.part, hit.cut, edgeMaterial);
  return hit.edge !== undefined ? edgeOverlay(hit.part, hit.edge, edgeMaterial) : overlayFor(hit.part, hit.face.id ?? hit.face, faceMaterial);
}

function hover(e) {
  const hit = e ? (drawMode || sectionArmed ? pick(e) : pickAny(e)) : null;
  const key = hit ? keyOf(hit) : "";
  const tip = $("tip");
  if (key !== hoverKey) {
    hoverKey = key;
    dropOverlay(hoverOverlay);
    hoverOverlay = hit ? highlight(hit, hoverMaterial, hoverEdgeMaterial) : null;
    if (hit) tip.textContent = labelOf(hit);
  }
  tip.hidden = !hit;
  if (hit) {
    const r = stage.getBoundingClientRect();
    tip.style.left = `${e.clientX - r.left + 12}px`;
    tip.style.top = `${e.clientY - r.top + 12}px`;
  }
}

// --- Pointing ---------------------------------------------------------------
function addPin(hit) {
  const r = {
    n: nextRef++, part: hit.part, ...(hit.cap ? { cut: true } : { face: hit.face.id }), point: hit.point.clone(),
    base: hit.point.clone().applyMatrix4(parts.get(hit.part).matrix.clone().invert()),
    overlay: hit.cap ? null : overlayFor(hit.part, hit.face.id, pickedMaterial),
  };
  refs.push(r);
  insertToken(r.n);
  if (!hit.cap) showSource(hit.face.src);
  renderRefs();
}
function removeRef(r) {
  const i = refs.indexOf(r);
  if (i >= 0) refs.splice(i, 1);
  dropOverlay(r.overlay);
  input.value = input.value.replace(new RegExp(`\\s?\\[${r.n}\\]`), "");
  renderRefs();
}
function clearRefs() {
  for (const r of refs) dropOverlay(r.overlay);
  refs.length = 0;
  nextRef = 1;
  renderRefs();
}
function renderRefs() {
  const box = $("refs");
  box.replaceChildren(...refs.map((r) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    chip.title = `Remove [${r.n}]`;
    const b = document.createElement("b");
    b.textContent = r.n;
    const span = document.createElement("span");
    span.textContent = r.stroke ? (r.faces.length ? `${r.faces.length} faces` : "drawing") : `${r.part}/${r.cut ? "section" : r.face}`;
    chip.append(b, span);
    chip.insertAdjacentHTML("beforeend", '<svg><use href="#i-x"/></svg>');
    chip.onclick = () => removeRef(r);
    return chip;
  }));
  const pins = $("pins");
  pins.replaceChildren(...refs.map((r) => {
    const el = document.createElement("button");
    el.className = "pin";
    el.textContent = r.n;
    el.setAttribute("aria-label", `Remove reference ${r.n}`);
    el.onclick = () => removeRef(r);
    r.el = el;
    return el;
  }));
}

// --- Measuring --------------------------------------------------------------
/** A picked face or edge in world coordinates at the current pose, as measure.js takes it. */
function entityOf(m) {
  if (m.cut !== undefined) {
    const c = cuts.get(m.part).edges[m.cut];
    return { type: "edge", kind: c.kind, length: c.length, points: c.points };
  }
  const part = parts.get(m.part);
  const at = (v) => new THREE.Vector3(...v).applyMatrix4(part.matrix);
  const along = (v) => new THREE.Vector3(...v).transformDirection(part.matrix);
  if (m.edge !== undefined) {
    const g = part.edgeGeom[m.edge];
    const points = [];
    for (let k = 0; k < g.points.length; k += 3) points.push(new THREE.Vector3().fromArray(g.points, k).applyMatrix4(part.matrix));
    const out = { type: "edge", kind: g.kind, length: g.length, points };
    if (g.kind === "circle") {
      const axis = along(g.axis), x = along(g.x);
      out.circle = { center: at(g.center), axis, x, y: axis.clone().cross(x), radius: g.radius, first: g.first, last: g.last };
    }
    return out;
  }
  const index = part.info.faces.findIndex((f) => f.id === m.face);
  const g = part.faceGeom[index] ?? { kind: part.info.faces[index].surface };
  const pos = part.geometry.getAttribute("position"), source = part.geometry.index.array;
  const tris = [], v = new THREE.Vector3();
  for (let i = 0; i < part.groups.length; i += 3) {
    if (part.groups[i + 2] !== index) continue;
    for (let t = part.groups[i] * 3, end = t + part.groups[i + 1] * 3; t < end; t++) {
      tris.push(...v.fromBufferAttribute(pos, source[t]).applyMatrix4(part.matrix).toArray());
    }
  }
  const out = { type: "face", kind: g.kind, area: part.info.faces[index].area, tris };
  if (g.normal) out.plane = { origin: at(g.origin), normal: along(g.normal) };
  if (g.axis) out.axis = { origin: at(g.origin), dir: along(g.axis), radius: g.radius };
  return out;
}
/** Adds a picked face or edge to the measurement, or takes it out when picked again; empty space clears it. */
function toggleMeasure(hit) {
  if (!hit) return clearMeasure();
  const key = keyOf(hit);
  const i = measured.findIndex((m) => m.key === key);
  if (i >= 0) dropOverlay(measured.splice(i, 1)[0].overlay);
  else {
    const m = hit.cut !== undefined ? { part: hit.part, cut: hit.cut }
      : hit.edge !== undefined ? { part: hit.part, edge: hit.edge } : { part: hit.part, face: hit.face.id };
    measured.push({ ...m, key, overlay: highlight(hit, pickedMaterial, pickedEdgeMaterial) });
  }
  renderMeasure();
}
function clearMeasure() {
  for (const m of measured) dropOverlay(m.overlay);
  measured.length = 0;
  renderMeasure();
}
function renderMeasure() {
  const box = $("measure");
  box.hidden = !measured.length;
  if (!measured.length) return;
  const head = document.createElement("div");
  head.className = "head";
  head.textContent = measured.length === 1 ? labelOf(measured[0]) : `${measured.length} selected`;
  box.replaceChildren(head, ...measure(measured.map(entityOf)).map((r) => {
    const row = document.createElement("div");
    row.className = "measure-row";
    const label = document.createElement("span");
    label.textContent = r.label;
    const value = document.createElement("b");
    value.textContent = r.value;
    row.append(label, value);
    return row;
  }));
}

// --- Section ----------------------------------------------------------------
// One plane cuts the view. Its cap is drawn with the stencil buffer where a ray from the plane is inside a part, and
// where the plane crosses each face is an edge to measure, computed from the mesh.
const PLANES = { XY: [0, 0, 1], YZ: [1, 0, 0], ZX: [0, 1, 0] };
const SHOWN_TOL = 1e-4; // mm a hit may lie on the hidden side and still count as shown
const HATCH_TILES = 100; // hatch tiles across the cap, which is twice the model's diagonal
const hatch = (() => {
  const c = document.createElement("canvas");
  c.width = c.height = 16;
  const ctx = c.getContext("2d");
  ctx.fillStyle = "#dcc9bd";
  ctx.fillRect(0, 0, 16, 16);
  ctx.strokeStyle = "#e8590c";
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (const k of [-16, 0, 16]) {
    ctx.moveTo(k, 16);
    ctx.lineTo(k + 16, 0);
  }
  ctx.stroke();
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.repeat.set(HATCH_TILES, HATCH_TILES);
  return t;
})();
// Back faces past the plane count up and front faces down: a pixel whose count is not zero looks into a part.
const stencilMaterial = (side, op) => new THREE.MeshBasicMaterial({
  side, colorWrite: false, depthWrite: false, depthTest: false,
  stencilWrite: true, stencilFunc: THREE.AlwaysStencilFunc, stencilFail: op, stencilZFail: op, stencilZPass: op,
});
const stencilBack = stencilMaterial(THREE.BackSide, THREE.IncrementWrapStencilOp);
const stencilFront = stencilMaterial(THREE.FrontSide, THREE.DecrementWrapStencilOp);
const cap = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({
  map: hatch, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1, // its lines draw over it
  stencilWrite: true, stencilRef: 0, stencilFunc: THREE.NotEqualStencilFunc,
  stencilFail: THREE.ReplaceStencilOp, stencilZFail: THREE.ReplaceStencilOp, stencilZPass: THREE.ReplaceStencilOp,
}));
cap.renderOrder = 2;
cap.frustumCulled = false;
cap.visible = false;
cap.onAfterRender = (r) => r.clearStencil();
scene.add(cap);
const cutLines = new THREE.Group();
scene.add(cutLines);

function addStencil(part) {
  part.stencil = [stencilBack, stencilFront].map((material) => {
    const s = new THREE.Mesh(part.geometry, material);
    s.renderOrder = 1;
    s.visible = false;
    bindPose(s, part.matrix);
    world.add(s);
    return s;
  });
}
/** The first hit of the raycaster's ray on the side the section shows. */
function shownHit(objects) {
  const hits = raycaster.intersectObjects(objects, false);
  return section ? hits.find((h) => sectionPlane.distanceToPoint(h.point) >= -SHOWN_TOL) : hits[0];
}
/** Where a ray meets the cap, and the part it is in there. */
function capHit(ray) {
  if (!section) return null;
  const point = ray.intersectPlane(sectionPlane, new THREE.Vector3());
  if (!point) return null;
  const n = sectionPlane.normal;
  const u = (Math.abs(n.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0)).cross(n).normalize();
  const v = n.clone().cross(u);
  for (const [path, c] of cuts) {
    if (c.lines.visible && insideCut(c.segs, point, u, v)) return { part: path, cap: true, point, distance: ray.origin.distanceTo(point) };
  }
  return null;
}
function cutOverlay(path, i, material) {
  const g = new LineGeometry();
  g.setPositions(cuts.get(path).edges[i].points.flatMap((p) => p.clone().addScaledVector(sectionPlane.normal, 2 * cutLift).toArray()));
  const line = new Line2(g, material);
  line.renderOrder = 4;
  world.add(line);
  return line;
}
/** The range of axis . p over the model. */
function sectionRange(axis) {
  const box = modelBox();
  if (box.isEmpty()) return [0, 0];
  let lo = Infinity, hi = -Infinity;
  for (const x of [box.min.x, box.max.x]) for (const y of [box.min.y, box.max.y]) for (const z of [box.min.z, box.max.z]) {
    const d = axis.x * x + axis.y * y + axis.z * z;
    lo = Math.min(lo, d);
    hi = Math.max(hi, d);
  }
  return [lo, hi];
}
function setSection(next) {
  section = next;
  sectionArmed = false;
  placePlane();
  recut();
  renderSectionBar();
}
function toggleSection() {
  if (section) setSection(null);
  else sectionAlong("XY");
}
/** A plane square to a world axis, through the model's middle. */
function sectionAlong(name) {
  const [lo, hi] = sectionRange(new THREE.Vector3(...PLANES[name]));
  setSection({ name, axis: PLANES[name], at: (lo + hi) / 2, base: 0, flip: false });
}
/** A plane parallel to a picked flat face, through the model's middle, hiding the side the face looks to. */
function sectionFromFace(hit) {
  const part = hit && !hit.cap && parts.get(hit.part);
  const g = part && part.faceGeom[part.info.faces.findIndex((f) => f.id === hit.face.id)];
  if (!g?.normal) return; // stays armed until a flat face is clicked
  const axis = new THREE.Vector3(...g.normal).transformDirection(part.matrix);
  const [lo, hi] = sectionRange(axis);
  const base = new THREE.Vector3(...g.origin).applyMatrix4(part.matrix).dot(axis);
  setSection({ name: `${hit.part}/${hit.face.id}`, axis: axis.toArray(), at: (lo + hi) / 2, base, flip: false });
}
function moveSection(offset) {
  section.at = section.base + offset;
  placePlane();
  recut();
  renderSectionBar();
}
function placePlane() {
  renderer.clippingPlanes = section ? [sectionPlane] : [];
  if (!section) return;
  const axis = new THREE.Vector3(...section.axis);
  sectionPlane.normal.copy(axis).multiplyScalar(section.flip ? 1 : -1);
  sectionPlane.constant = section.flip ? -section.at : section.at;
}
/** Cuts every part with the plane, after the plane, the pose or the model changed. */
function recut() {
  for (const c of cuts.values()) c.lines.geometry.dispose();
  cutLines.clear();
  cuts = new Map();
  const stale = measured.filter((x) => x.cut !== undefined);
  for (const m of stale) {
    dropOverlay(m.overlay);
    measured.splice(measured.indexOf(m), 1);
  }
  if (stale.length) renderMeasure();
  if (/\|(cut \d+|cap)$/.test(hoverKey)) hover(null);
  cap.visible = !!section;
  if (!section) return;
  const box = modelBox();
  const size = box.isEmpty() ? 1 : box.getSize(new THREE.Vector3()).length();
  const n = sectionPlane.normal;
  cutLift = size * 1e-5;
  cap.position.copy(sectionPlane.projectPoint(box.isEmpty() ? new THREE.Vector3() : box.getCenter(new THREE.Vector3()), new THREE.Vector3()))
    .addScaledVector(n, cutLift);
  // It faces the hidden side, the only side the cut shows from; from the shown side it would fight the part's faces.
  cap.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), n.clone().negate());
  cap.scale.setScalar(2 * size);
  const inverse = new THREE.Matrix4(), w = new THREE.Vector3();
  for (const [path, p] of parts) {
    const local = sectionPlane.clone().applyMatrix4(inverse.copy(p.matrix).invert());
    const byFace = cutMesh(p.geometry.getAttribute("position").array, p.geometry.index.array, p.groups, local);
    const segs = [], edges = [];
    for (const [face, list] of byFace) {
      const flat = new Array(list.length);
      for (let i = 0; i < list.length; i += 3) {
        w.fromArray(list, i).applyMatrix4(p.matrix);
        flat[i] = w.x;
        flat[i + 1] = w.y;
        flat[i + 2] = w.z;
      }
      for (const v of flat) segs.push(v);
      for (const points of chain(flat)) {
        let length = 0;
        for (let k = 1; k < points.length; k++) length += points[k].distanceTo(points[k - 1]);
        edges.push({ face, kind: kindOf(points), length, points });
      }
    }
    const lifted = new Float32Array(segs.length);
    for (let i = 0; i < segs.length; i += 3) {
      lifted[i] = segs[i] + 2 * cutLift * n.x;
      lifted[i + 1] = segs[i + 1] + 2 * cutLift * n.y;
      lifted[i + 2] = segs[i + 2] + 2 * cutLift * n.z;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(lifted, 3));
    const lines = new THREE.LineSegments(g, edgeMaterial);
    lines.renderOrder = 3;
    cutLines.add(lines);
    cuts.set(path, { segs, edges, lines });
  }
}
/** A part is cut only while it shows solid: not hidden, and not ghosted behind a preview. */
function syncSection() {
  for (const [path, p] of parts) {
    const on = !!section && p.mesh.visible && p.mesh.material !== ghostMaterial;
    for (const s of p.stencil) s.visible = on;
    const c = cuts.get(path);
    if (c) c.lines.visible = on;
  }
}
function renderSectionBar() {
  $("section").setAttribute("aria-pressed", String(!!section));
  $("section-bar").hidden = !section;
  stage.classList.toggle("picking-plane", sectionArmed);
  if (!section) return;
  for (const b of $("section-bar").querySelectorAll("[data-plane]")) {
    const on = b.dataset.plane === "face" ? sectionArmed || !PLANES[section.name] : !sectionArmed && b.dataset.plane === section.name;
    b.setAttribute("aria-pressed", String(on));
  }
  const [lo, hi] = sectionRange(new THREE.Vector3(...section.axis));
  const range = $("section-range"), offset = section.at - section.base;
  range.min = String(Math.min(lo, section.at) - section.base);
  range.max = String(Math.max(hi, section.at) - section.base);
  range.step = String((hi - lo) / 1000 || 0.01);
  range.value = String(offset);
  if (document.activeElement !== $("section-at")) $("section-at").value = String(Number(offset.toFixed(2)));
  $("section-name").textContent = sectionArmed ? t("stage.sectionClickFace") : PLANES[section.name] ? "" : section.name;
}
$("section").onclick = toggleSection;
for (const b of $("section-bar").querySelectorAll("[data-plane]")) {
  b.onclick = () => {
    if (b.dataset.plane !== "face") return sectionAlong(b.dataset.plane);
    sectionArmed = !sectionArmed;
    setDraw(false);
    renderSectionBar();
  };
}
$("section-range").oninput = (e) => moveSection(Number(e.target.value));
$("section-at").onchange = (e) => {
  const v = Number(e.target.value);
  if (e.target.value !== "" && Number.isFinite(v)) moveSection(v);
  else renderSectionBar();
};
$("section-flip").onclick = () => {
  section.flip = !section.flip;
  placePlane();
  recut();
  renderSectionBar();
};

// --- View controls --------------------------------------------------------------
// Mouse "vibecad": drag turns, right or shift drag pans, middle drag zooms, through orbit controls.
// Mouse "catia": middle drag pans, middle and right drag turns; the left button only picks.
// With either, a middle click centers the view on that point, which the view then turns around. Rotation "trackball" turns freely about the target, and outside its
// circle rolls the view; "turntable" keeps +Z up. A drag the orbit controls do not make is a `turning`.
const TRACKBALL = 0.4; // the trackball's radius, a share of the view's shorter side
const viewControls = { mouse: "vibecad", rotation: "turntable" };
let turning = null;
function applyViewControls(next) {
  const wasTrackball = viewControls.rotation === "trackball";
  Object.assign(viewControls, next);
  const catia = viewControls.mouse === "catia";
  controls.mouseButtons = { LEFT: catia ? -1 : THREE.MOUSE.ROTATE, MIDDLE: catia ? -1 : THREE.MOUSE.DOLLY, RIGHT: catia ? -1 : THREE.MOUSE.PAN };
  // A trackball drag is ours; orbit controls keep shift-drag panning.
  controls.enableRotate = viewControls.rotation === "turntable";
  if (wasTrackball && controls.enableRotate) camera.up.copy(Z_UP); // the view rights itself
  renderSettings();
}
let settingsTab = "view";
function settingsError(text) {
  $("settings-error").textContent = text;
  $("settings-error").hidden = !text;
}
function setSettingsTab(tab) {
  settingsTab = tab;
  for (const b of $("settings-tabs").querySelectorAll("button")) {
    b.setAttribute("aria-selected", b.dataset.tab === tab);
  }
  $("settings-view").hidden = tab !== "view";
  $("settings-agent").hidden = tab !== "agent";
  $("settings-general").hidden = tab !== "general";
  settingsError("");
}
let languageSetting = "auto";
function mouseHints(mode) {
  return mode === "catia"
    ? [
        { buttons: "MR", action: t("settings.orbit"), input: t("settings.middleRightDrag") },
        { buttons: "M", action: t("settings.pan"), input: t("settings.middleDrag"), glyph: "pan" },
        { buttons: "W", action: t("settings.zoom"), input: t("settings.scrollPinch"), glyph: "zoom" },
        { buttons: "C", action: t("settings.center"), input: t("settings.middleClick") },
      ]
    : [
        { buttons: "L", action: t("settings.orbit"), input: t("settings.leftDrag") },
        { buttons: "R", action: t("settings.pan"), input: t("settings.rightShiftDrag") },
        { buttons: "M", action: t("settings.zoom"), input: t("settings.middleDrag"), glyph: "zoom" },
        { buttons: "C", action: t("settings.center"), input: t("settings.middleClick") },
      ];
}
function mouseIcon(buttons, glyph) {
  const hasL = buttons.includes("L");
  const hasR = buttons.includes("R");
  const hasM = buttons.includes("M");
  const left = hasL ? '<path d="M11 1.5v10H3.1A8 8 0 0 1 11 1.5Z" class="on"/>' : "";
  const right = hasR ? '<path d="M11 1.5a8 8 0 0 1 7.9 10H11v-10Z" class="on"/>' : "";
  const wheelFill = hasM ? 'fill="var(--accent)"' : 'fill="var(--panel)"';
  const dot = buttons === "C" ? '<circle cx="11" cy="7.6" r="1.35" class="on"/>' : "";
  const extra = glyph === "pan"
    ? '<path d="M11 14v7M7.5 17.5h7M9.6 15.4 11 14l1.4 1.4M9.6 19.6 11 21l1.4-1.4M8.9 16.1 7.5 17.5l1.4 1.4M13.1 16.1 14.5 17.5l-1.4 1.4" class="accent" stroke-width="1.2" stroke-linecap="round"/>'
    : glyph === "zoom"
      ? '<path d="M11 14.2v6.6M9.3 15.9 11 14.2l1.7 1.7M9.3 19.1 11 20.8l1.7-1.7" class="accent" stroke-width="1.2" stroke-linecap="round"/>'
      : "";
  return `<svg viewBox="0 0 22 26" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true">
    ${left}${right}
    <rect x="3" y="1.5" width="16" height="23" rx="8"/>
    <line x1="11" y1="1.5" x2="11" y2="11.5"/>
    <line x1="3.1" y1="11.5" x2="18.9" y2="11.5"/>
    <rect x="9.1" y="4.2" width="3.8" height="6.8" rx="1.9" fill="var(--panel)" stroke="var(--panel)" stroke-width="1.8"/>
    <rect x="9.4" y="4.5" width="3.2" height="6.2" rx="1.6" ${wheelFill} stroke="currentColor" stroke-width="1.2"/>
    ${dot}${extra}
  </svg>`;
}
function renderMouseHint(el = $("settings-mouse-hint")) {
  const note = viewControls.mouse === "catia"
    ? `<div class="hint-note">${t("settings.catiaNote")}</div>`
    : "";
  el.innerHTML = mouseHints(viewControls.mouse).map((h) => `
    <div class="hint-item">
      ${mouseIcon(h.buttons, h.glyph)}
      <div class="hint-text"><strong>${h.action}</strong><span>${h.input}</span></div>
    </div>`).join("") + note;
}
function renderRotationHint(el = $("settings-rotation-hint")) {
  el.classList.add("rotation");
  if (viewControls.rotation === "turntable") {
    el.innerHTML = `
      <svg class="hint-diagram" viewBox="0 0 44 44" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
        <line x1="22" y1="36" x2="22" y2="8" class="accent"/>
        <polyline points="18 12 22 8 26 12" class="accent"/>
        <ellipse cx="22" cy="24" rx="15" ry="6"/>
        <circle cx="22" cy="24" r="2.2" fill="#e03131" stroke="none"/>
      </svg>
      <div class="hint-facts">
        <div class="hint-fact"><strong>${t("settings.turntableFact")}</strong></div>
      </div>`;
  } else {
    el.innerHTML = `
      <svg class="hint-diagram" viewBox="0 0 44 44" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
        <circle cx="22" cy="22" r="14" stroke-dasharray="4 3"/>
        <path d="M12 24a12 12 0 0 1 18-6" class="accent"/>
        <path d="M35 11a18 18 0 0 1 0 22" stroke-width="1.4"/>
        <circle cx="22" cy="22" r="2.2" fill="#e03131" stroke="none"/>
      </svg>
      <div class="hint-facts">
        <div class="hint-fact"><strong>${t("settings.trackballFact")}</strong></div>
      </div>`;
  }
}
function renderSettings() {
  for (const b of $("settings-view").querySelectorAll("button")) {
    b.setAttribute("aria-pressed", b.dataset.mouse ? b.dataset.mouse === viewControls.mouse : b.dataset.rotation === viewControls.rotation);
  }
  renderMouseHint();
  renderRotationHint();
  const agentSel = $("settings-agent-pick");
  agentSel.replaceChildren(...agents.map((a) => {
    const opt = new Option(a.installed ? a.name : t("common.installedWith", { name: a.name }), a.id, false, a.id === agentId);
    opt.disabled = !a.installed;
    return opt;
  }));
  agentSel.disabled = !agents.some((a) => a.installed);

  const modelSel = $("settings-model-pick");
  const modelDefault = modelState.defaultModel ? t("common.defaultWith", { value: nameOf(modelState.defaultModel) }) : t("common.default");
  modelSel.replaceChildren(
    new Option(modelDefault, "", false, !modelState.model),
    ...modelState.models.map((m) => new Option(m.name, m.id, false, m.id === modelState.model)),
  );
  modelSel.disabled = agentSel.disabled || modelState.models.length === 0;

  const effortSel = $("settings-effort-pick");
  const levels = efforts();
  const effortDefault = modelState.defaultEffort ?? current().entry?.defaultEffort;
  const effortDefaultLabel = effortDefault ? t("common.defaultWith", { value: titleCase(effortDefault) }) : t("common.default");
  effortSel.replaceChildren(
    new Option(effortDefaultLabel, "", false, !modelState.effort),
    ...levels.map((l) => new Option(titleCase(l), l, false, l === modelState.effort)),
  );
  effortSel.disabled = modelSel.disabled || levels.length === 0;
  $("settings-language-pick").value = languageSetting;
}
function openSettings() {
  settingsError("");
  setSettingsTab(settingsTab);
  renderSettings();
  if (!$("settings").open) $("settings").showModal();
}
window.vibecadDesktop?.onOpenSettings(openSettings);
$("settings-close").onclick = () => $("settings").close();
$("settings").addEventListener("click", (e) => {
  if (e.target === $("settings")) $("settings").close();
});
for (const b of $("settings-tabs").querySelectorAll("button")) {
  b.onclick = () => setSettingsTab(b.dataset.tab);
}
for (const b of $("settings-view").querySelectorAll("button")) {
  b.onclick = () => {
    settingsError("");
    applyViewControls(b.dataset.mouse ? { mouse: b.dataset.mouse } : { rotation: b.dataset.rotation });
    post("/view", viewControls).then(async (res) => {
      if (!res.ok) settingsError((await res.json()).error);
    });
  };
}
$("settings-agent-pick").onchange = async (e) => {
  settingsError("");
  const res = await post("/agent", { id: e.target.value });
  if (!res.ok) {
    settingsError((await res.json()).error);
    renderSettings();
  }
};
$("settings-model-pick").onchange = (e) => {
  settingsError("");
  pickModel(e.target.value || null, modelState.effort);
};
$("settings-effort-pick").onchange = (e) => {
  settingsError("");
  pickModel(modelState.model, e.target.value || null);
};
$("settings-language-pick").onchange = async (e) => {
  settingsError("");
  const next = e.target.value;
  const res = await post("/language", { language: next });
  if (!res.ok) {
    settingsError((await res.json()).error);
    renderSettings();
    return;
  }
  languageSetting = next;
  await applyLocale();
};
async function applyLocale() {
  await initI18n(languageSetting);
  applyI18n(document);
  renderEmpty();
  renderSettings();
  if ($("onboarding").open) renderOnboarding();
  renderAgent();
  renderModel();
  updateSend();
  renderMeasure();
}

// --- Onboarding & inline hints ----------------------------------------------
let onboarded = true;
let onboardingStep = 0;
let configWarningShown = false;

function onboardingError(text) {
  $("onboarding-error").textContent = text;
  $("onboarding-error").hidden = !text;
}
function radioBadge() {
  const el = document.createElement("span");
  el.className = "onb-radio";
  el.setAttribute("aria-hidden", "true");
  el.innerHTML = '<svg><use href="#i-check"/></svg>';
  return el;
}
function renderOnboardingAgents() {
  const list = $("onboarding-agents");
  list.replaceChildren(...agents.map((a) => {
    const selected = a.installed && a.id === agentId;
    const card = document.createElement(a.installed ? "button" : "div");
    card.className = "onb-agent" + (selected ? " selected" : "") + (a.installed ? "" : " missing");
    if (a.installed) {
      card.type = "button";
      card.setAttribute("role", "radio");
      card.setAttribute("aria-checked", String(selected));
      card.onclick = async () => {
        if (a.id === agentId) return;
        onboardingError("");
        try {
          const res = await post("/agent", { id: a.id });
          if (!res.ok) onboardingError((await res.json()).error);
        } catch {
          onboardingError(t("onboarding.errSwitchAgent"));
        }
      };
    }

    const top = document.createElement("div");
    top.className = "onb-agent-top";

    const icon = document.createElement("span");
    icon.className = "onb-agent-icon";
    icon.innerHTML = '<svg><use href="#i-terminal"/></svg>' + (a.installed ? '<span class="onb-dot" aria-hidden="true"></span>' : "");

    const meta = document.createElement("div");
    meta.className = "onb-agent-meta";
    const name = document.createElement("strong");
    name.textContent = a.name;
    const sub = document.createElement("span");
    sub.textContent = a.installed ? t("common.installed") : t("common.notInstalled");
    meta.append(name, sub);

    top.append(icon, meta);
    if (a.installed) top.append(radioBadge());
    card.append(top);

    if (!a.installed) {
      const cmd = document.createElement("div");
      cmd.className = "onb-cmd";
      const code = document.createElement("code");
      code.textContent = a.install;
      const copy = document.createElement("button");
      copy.type = "button";
      copy.className = "icon";
      copy.setAttribute("aria-label", t("onboarding.copyInstallCommand", { name: a.name }));
      copy.title = t("onboarding.copyCommand");
      copy.innerHTML = '<svg><use href="#i-copy"/></svg>';
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(a.install);
          copy.classList.add("copied");
          copy.innerHTML = '<svg><use href="#i-check"/></svg>';
          setTimeout(() => {
            copy.classList.remove("copied");
            copy.innerHTML = '<svg><use href="#i-copy"/></svg>';
          }, 1400);
        } catch {
          onboardingError(t("onboarding.errCopy"));
        }
      };
      cmd.append(code, copy);
      card.append(cmd);
    }

    return card;
  }));
}
function orbitDiagramSvg(mode) {
  if (mode === "turntable") {
    return `<svg class="hint-diagram" viewBox="0 0 44 44" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
      <line x1="22" y1="36" x2="22" y2="8" class="accent"/>
      <polyline points="18 12 22 8 26 12" class="accent"/>
      <ellipse cx="22" cy="24" rx="15" ry="6"/>
      <circle cx="22" cy="24" r="2.2" fill="#e03131" stroke="none"/>
    </svg>`;
  }
  return `<svg class="hint-diagram" viewBox="0 0 44 44" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
    <circle cx="22" cy="22" r="14" stroke-dasharray="4 3"/>
    <path d="M12 24a12 12 0 0 1 18-6" class="accent"/>
    <path d="M35 11a18 18 0 0 1 0 22" stroke-width="1.4"/>
    <circle cx="22" cy="22" r="2.2" fill="#e03131" stroke="none"/>
  </svg>`;
}
async function pickOnboardingView(patch) {
  onboardingError("");
  const next = { ...viewControls, ...patch };
  applyViewControls(next);
  renderOnboardingView();
  try {
    const res = await post("/view", next);
    if (!res.ok) onboardingError((await res.json()).error);
  } catch {
    onboardingError(t("onboarding.errSaveView"));
  }
}
function renderOnboardingView() {
  const grid = $("onboarding-view-presets");
  const presets = [
    { id: "vibecad", title: "Vibecad", mouse: "vibecad", rotation: "turntable", orbitTitle: t("settings.turntable"), orbitSub: t("onboarding.turntableSub") },
    { id: "catia", title: "CATIA", mouse: "catia", rotation: "trackball", orbitTitle: t("settings.trackball"), orbitSub: t("onboarding.trackballSub"), note: t("onboarding.mouseRecommended") },
  ];
  grid.replaceChildren(...presets.map((p) => {
    const selected = viewControls.mouse === p.mouse && viewControls.rotation === p.rotation;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "onb-choice";
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", String(selected));
    btn.onclick = () => void pickOnboardingView({ mouse: p.mouse, rotation: p.rotation });

    const head = document.createElement("div");
    head.className = "onb-choice-head";
    const title = document.createElement("strong");
    title.textContent = p.title;
    head.append(title, radioBadge());

    const hints = document.createElement("div");
    hints.className = "onb-mouse-list";
    hints.innerHTML = mouseHints(p.mouse).slice(0, 3).map((h) => `
      <div class="onb-mouse-row">
        ${mouseIcon(h.buttons, h.glyph)}
        <strong>${h.action}</strong>
        <span>${h.input}</span>
      </div>`).join("");

    const orbit = document.createElement("div");
    orbit.className = "onb-orbit-row";
    orbit.innerHTML = orbitDiagramSvg(p.rotation);
    const orbitText = document.createElement("div");
    orbitText.className = "onb-orbit-text";
    const oTitle = document.createElement("strong");
    oTitle.textContent = p.orbitTitle;
    const oSub = document.createElement("span");
    oSub.textContent = p.orbitSub;
    orbitText.append(oTitle, oSub);
    orbit.append(orbitText);

    btn.append(head, hints, orbit);
    if (p.note) {
      const note = document.createElement("div");
      note.className = "onb-mouse-note";
      note.textContent = p.note;
      btn.append(note);
    }
    return btn;
  }));
}
function renderOnboarding() {
  onboardingError("");
  const steps = $("onboarding-steps");
  steps.setAttribute("aria-label", t("onboarding.stepOf", { step: onboardingStep + 1, total: 4 }));
  for (const ind of steps.querySelectorAll(".onb-ind")) {
    const s = Number(ind.dataset.step);
    if (s === onboardingStep) ind.setAttribute("aria-current", "step");
    else ind.removeAttribute("aria-current");
  }
  for (const panel of $("onboarding").querySelectorAll(".onboarding-panel")) {
    panel.hidden = Number(panel.dataset.step) !== onboardingStep;
  }
  $("onboarding-top").hidden = onboardingStep !== 0;
  $("onboarding-back").hidden = onboardingStep === 0;
  $("onboarding-next").hidden = onboardingStep === 0 || onboardingStep === 3;
  renderOnboardingAgents();
  renderOnboardingView();
}
function openOnboarding(step = 0) {
  onboardingStep = step;
  renderOnboarding();
  if (!$("onboarding").open) $("onboarding").showModal();
}
async function finishOnboarding() {
  onboarded = true;
  if ($("onboarding").open) $("onboarding").close();
  await post("/onboarding", { done: true });
}
$("onboarding").addEventListener("cancel", (e) => {
  e.preventDefault();
  void finishOnboarding();
});
$("onboarding-skip").onclick = finishOnboarding;
$("onboarding-start").onclick = () => {
  onboardingStep = 1;
  renderOnboarding();
};
$("onboarding-back").onclick = () => {
  onboardingStep = Math.max(0, onboardingStep - 1);
  renderOnboarding();
};
$("onboarding-next").onclick = () => {
  onboardingStep = Math.min(3, onboardingStep + 1);
  renderOnboarding();
};
$("onboarding-agents-check").onclick = async () => {
  const b = $("onboarding-agents-check");
  b.disabled = true;
  b.classList.add("spinning");
  onboardingError("");
  try {
    const res = await post("/agents", {});
    const d = await res.json();
    if (!res.ok) return onboardingError(d.error);
  } catch {
    onboardingError(t("onboarding.errCheckAgents"));
  } finally {
    b.classList.remove("spinning");
    b.disabled = false;
  }
};
$("onboarding-sample").onclick = async () => {
  const b = $("onboarding-sample");
  const tail = b.querySelector(".onb-action-tail");
  b.disabled = true;
  tail.classList.add("spinning");
  tail.innerHTML = '<svg><use href="#i-reset"/></svg>';
  onboardingError("");
  try {
    const res = await post("/project/sample", {});
    if (!res.ok) {
      onboardingError((await res.json()).error);
      return;
    }
    await finishOnboarding();
  } catch {
    onboardingError(t("onboarding.errOpenSample"));
  } finally {
    tail.classList.remove("spinning");
    tail.innerHTML = '<svg><use href="#i-arrow-right"/></svg>';
    b.disabled = false;
  }
};
$("onboarding-open").onclick = async () => {
  onboardingError("");
  await finishOnboarding();
  await openProject();
};
$("restart-onboarding").onclick = async () => {
  $("settings").close();
  onboarded = false;
  await post("/onboarding", { done: false });
  openOnboarding(0);
};
for (const chip of $("empty-prompts").querySelectorAll(".prompt-chip")) {
  chip.onclick = () => {
    const input = $("input");
    input.value = chip.dataset.prompt ?? "";
    input.focus();
  };
}

const stagePoint = (e) => {
  const r = stage.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
};
/** Starts a turning drag; `by` is "left" for a trackball drag, "catia" for the middle button. */
function startTurning(e, by) {
  gizmo.turn = null;
  hover(null);
  canvas.setPointerCapture(e.pointerId);
  const p = stagePoint(e);
  turning = { by, start: p, last: p, moved: false, rotating: false };
  if (by === "left") beginRotate(p);
}
/** Fixes the trackball's circle where the rotation starts; starting outside it rolls. */
function beginRotate(p) {
  const c = project(controls.target);
  const r = TRACKBALL * Math.min(stage.clientWidth, stage.clientHeight);
  turning.rotating = true;
  turning.circle = { x: c.x, y: c.y, r };
  turning.roll = Math.hypot(p.x - c.x, p.y - c.y) > r;
}
function moveTurning(e) {
  const t = turning;
  const p = stagePoint(e);
  if (Math.hypot(p.x - t.start.x, p.y - t.start.y) > CLICK_SLOP) t.moved = true;
  if (t.by === "left") rotateView(t.last, p);
  else if (e.buttons & 4 && e.buttons & 2) {
    if (!t.rotating) beginRotate(p);
    t.moved = true;
    rotateView(t.last, p);
  } else if (e.buttons & 4) {
    t.rotating = false;
    controls._pan(p.x - t.last.x, p.y - t.last.y);
  }
  t.last = p;
}
function endTurning(e) {
  const t = turning;
  turning = null;
  if (t.by === "catia" && !t.moved && e.button === 1) centerOn(e);
}
/** Centers the view on the point under the pointer, gliding there with the pan damping; the view then turns around it. */
function centerOn(e) {
  const at = worldAt(e);
  if (at) controls._panOffset.add(at.point.clone().sub(controls.target));
}
let middleDown = null; // a middle press the orbit controls zoom with, which is a click if it does not move
function rotateView(from, to) {
  if (viewControls.rotation === "turntable") {
    // As orbit controls turn a drag.
    const h = canvas.clientHeight;
    controls._rotateLeft((2 * Math.PI * (to.x - from.x)) / h);
    controls._rotateUp((2 * Math.PI * (to.y - from.y)) / h);
    return;
  }
  const c = turning.circle;
  let q;
  if (turning.roll) {
    const angle = (p) => Math.atan2(c.y - p.y, p.x - c.x);
    q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), angle(to) - angle(from));
  } else q = new THREE.Quaternion().setFromUnitVectors(onTrackball(from, c), onTrackball(to, c));
  // q turns the model in camera space; the camera turns the other way about the target, in world space.
  const world = camera.quaternion.clone().multiply(q.invert()).multiply(camera.quaternion.clone().invert());
  camera.position.sub(controls.target).applyQuaternion(world).add(controls.target);
  camera.quaternion.premultiply(world);
  // Orbit controls aim the camera with its up each frame, so up follows the roll.
  camera.up.set(0, 1, 0).applyQuaternion(camera.quaternion);
}
/** A screen point on the trackball, in camera space: a sphere inside, a hyperbola outside, so the rim turns smoothly. */
function onTrackball(p, c) {
  const x = (p.x - c.x) / c.r, y = (c.y - p.y) / c.r;
  const d = x * x + y * y;
  return new THREE.Vector3(x, y, d <= 0.5 ? Math.sqrt(1 - d) : 0.5 / Math.sqrt(d)).normalize();
}
/** The rotation center, with the trackball's circle in trackball rotation. */
function drawTurning(ctx, scale) {
  const c = turning.circle;
  ctx.save();
  ctx.scale(scale, scale);
  if (viewControls.rotation === "trackball") {
    ctx.beginPath();
    ctx.arc(c.x, c.y, c.r, 0, 2 * Math.PI);
    ctx.fillStyle = "rgb(128 128 128 / .1)";
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = "rgb(128 128 128 / .7)";
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.beginPath();
  ctx.arc(c.x, c.y, 4, 0, 2 * Math.PI);
  ctx.fillStyle = "#e03131";
  ctx.fill();
  ctx.restore();
}

// Pointer gestures: click measures, drag orbits; in draw mode, click pins a face and drag draws.
let down = null;
let stroke = null;
const canvas = renderer.domElement;
// The middle button must not start the browser's autoscroll.
canvas.addEventListener("mousedown", (e) => e.button === 1 && e.preventDefault());
canvas.addEventListener("pointerdown", (e) => {
  if (e.button === 1 && controls.enabled) {
    if (viewControls.mouse === "catia") return startTurning(e, "catia");
    middleDown = stagePoint(e);
    return;
  }
  if (e.button !== 0) return;
  const corner = !drawMode && pickProfilePoint(e);
  if (corner) return startProfileDrag(e, corner);
  const point = !drawMode && pickNetPoint(e);
  if (point && net.editable[point.i][point.j]) return startDrag(e, point);
  down = { x: e.clientX, y: e.clientY };
  if (drawMode) {
    stroke = { points: [], faces: new Map() };
    canvas.setPointerCapture(e.pointerId);
    extendStroke(e);
  } else if (viewControls.mouse === "vibecad" && viewControls.rotation === "trackball" && !e.shiftKey && controls.enabled) startTurning(e, "left");
});
canvas.addEventListener("pointercancel", () => (turning = null));
canvas.addEventListener("pointermove", (e) => {
  if (stroke) return extendStroke(e);
  if (turning) return moveTurning(e);
  if (dragging) return moveDrag(e);
  if (profileDrag) return moveProfileDrag(e);
  const corner = !e.buttons && !drawMode && pickProfilePoint(e);
  if (corner) {
    hover(null);
    canvas.style.cursor = "grab";
    return showTip(e, `${profileEdit.sketch.name}  ${profileEdit.points[corner.i].at.join(", ")}`);
  }
  const point = !e.buttons && !drawMode && pickNetPoint(e);
  canvas.style.cursor = point && net.editable[point.i][point.j] ? "grab" : "";
  if (point) {
    hover(null);
    const name = `${net.surface.name} [${point.i}][${point.j}]`;
    return showTip(e, net.editable[point.i][point.j] ? `${name}  ${net.points[point.i][point.j].join(", ")}`
      : model.parts.length > 1 ? `${name}: open the part's file to move it` : `${name} is computed in code`);
  }
  if (!e.buttons) hover(e);
  else hover(null);
});
canvas.addEventListener("pointerleave", () => hover(null));
// Trackpad: two-finger scroll pans and pinch zooms; a mouse wheel zooms.
// Chrome and Safari report a trackpad's wheelDeltaY as -3x its deltaY.
stage.addEventListener("wheel", (e) => {
  if (!controls.enabled || e.ctrlKey || e.target !== canvas) return;
  const trackpad = e.wheelDeltaY ? e.wheelDeltaY === -3 * e.deltaY : e.deltaMode === 0 && e.deltaX !== 0;
  if (!trackpad) return;
  e.preventDefault();
  e.stopPropagation();
  gizmo.turn = null;
  controls._pan(-e.deltaX, -e.deltaY);
}, { capture: true, passive: false });
canvas.addEventListener("pointerup", (e) => {
  if (turning?.by === "catia") return endTurning(e);
  if (e.button === 1 && middleDown) {
    const p = stagePoint(e);
    if (Math.hypot(p.x - middleDown.x, p.y - middleDown.y) <= CLICK_SLOP) centerOn(e);
    middleDown = null;
    return;
  }
  if (turning) turning = null;
  if (dragging) return endDrag();
  if (profileDrag) return endProfileDrag();
  if (!down) return;
  const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
  down = null;
  if (stroke) {
    // One pin or stroke per press of the draw tool.
    if (moved > CLICK_SLOP) {
      if (finishStroke()) setDraw(false);
      return;
    }
    stroke = null;
    const hit = pick(e);
    if (hit) {
      addPin(hit);
      setDraw(false);
    }
    return;
  }
  if (moved > CLICK_SLOP) return;
  if (sectionArmed) return sectionFromFace(pick(e));
  const hit = pickAny(e);
  if (hit?.cap) return; // the cap is no face to measure
  // A sheet is no face to measure: clicking it opens its net.
  const sheet = !hit && pickSheet(e);
  if (sheet) return toggleNet(sheet.path, sheet.surface);
  toggleMeasure(hit);
  // Empty space also clears the tree selection.
  if (!hit && (selectedPart !== null || previewStep !== null || peek)) {
    selectedPart = null;
    setPreview(null);
    setPeek(null);
    renderDesign();
  }
});
function extendStroke(e) {
  const at = worldAt(e);
  if (!at) return;
  stroke.points.push(at.point.clone());
  if (at.hit && !at.hit.cap) stroke.faces.set(`${at.hit.part}|${at.hit.face.id}`, { part: at.hit.part, face: at.hit.face.id, point: at.point.clone() });
}
function finishStroke() {
  const s = stroke;
  stroke = null;
  if (s.points.length < 2) return false;
  const r = { n: nextRef++, stroke: s.points, faces: [...s.faces.values()].slice(0, 12), point: s.points[0] };
  refs.push(r);
  insertToken(r.n);
  renderRefs();
  return true;
}
function setDraw(on) {
  drawMode = on;
  controls.enabled = !on;
  hover(null); // draw mode hovers faces only
  $("draw").setAttribute("aria-pressed", on);
  stage.classList.toggle("drawing", on);
}

// --- Frame ------------------------------------------------------------------
function project(v) {
  const p = v.clone().project(camera);
  return { x: ((p.x + 1) / 2) * stage.clientWidth, y: ((1 - p.y) / 2) * stage.clientHeight, front: p.z < 1 };
}
function drawInk(ctx, scale) {
  ctx.lineWidth = 3 * scale;
  ctx.lineJoin = ctx.lineCap = "round";
  ctx.strokeStyle = "#e8590c";
  const line = (points) => {
    ctx.beginPath();
    points.forEach((p, i) => {
      const s = project(p);
      ctx[i ? "lineTo" : "moveTo"](s.x * scale, s.y * scale);
    });
    ctx.stroke();
  };
  for (const r of refs) if (r.stroke) line(r.stroke);
  if (stroke) line(stroke.points);
}
function frame(now) {
  requestAnimationFrame(frame);
  if (!stepTurn(now)) controls.update();
  sun.position.copy(camera.position);
  if (flashOverlays.length) {
    const left = flashUntil - now;
    flashMaterial.opacity = Math.max(0, Math.min(1, left / 1200)) * 0.7;
    if (left <= 0) {
      flashOverlays.forEach(dropOverlay);
      flashOverlays = [];
    }
  }
  stepMotion(now);
  stepPlayback(now);
  syncSection();
  renderer.render(scene, camera);
  renderGizmo();
  const ctx = ink.getContext("2d");
  ctx.clearRect(0, 0, ink.width, ink.height);
  drawInk(ctx, devicePixelRatio);
  if (turning?.rotating) drawTurning(ctx, devicePixelRatio);
  for (const r of refs) {
    if (!r.el) continue;
    const s = project(r.point);
    r.el.style.transform = `translate(${s.x}px, ${s.y}px)`;
    r.el.style.visibility = s.front && !assemblyHides(r.part) ? "visible" : "hidden";
  }
}
requestAnimationFrame(frame);

/** What the person sees, including their pins and strokes. */
function screenshot() {
  renderer.render(scene, camera);
  const src = renderer.domElement;
  const scale = Math.min(1, MAX_SHOT / Math.max(src.width, src.height));
  const out = document.createElement("canvas");
  out.width = src.width * scale;
  out.height = src.height * scale;
  const ctx = out.getContext("2d");
  ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.drawImage(src, 0, 0, out.width, out.height);
  const k = out.width / stage.clientWidth;
  drawInk(ctx, k);
  for (const r of refs) {
    const s = project(r.point);
    ctx.fillStyle = "#e8590c";
    ctx.beginPath();
    ctx.arc(s.x * k, s.y * k, 11 * k, 0, 7);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.font = `600 ${12 * k}px system-ui`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(r.n), s.x * k, s.y * k);
  }
  return out.toDataURL("image/png");
}

// --- Joints: the model moves without a rebuild ------------------------------
const jointValue = (j) => Math.min(j.max, Math.max(j.min, pose[j.path] ?? j.value));
const jointUnit = (j) => (j.kind === "revolute" ? "°" : "mm");
const jointNumber = (v) => String(Math.round(v * 100) / 100);

/** Meshes hold the build's pose. Each part gets the joints that carry it, outermost first. */
function applyPose() {
  for (const p of parts.values()) p.matrix.identity();
  const pivot = new THREE.Matrix4(), turn = new THREE.Matrix4(), step = new THREE.Matrix4();
  for (const j of model?.joints ?? []) {
    const delta = jointValue(j) - j.value;
    if (delta === 0) continue;
    const [ox, oy, oz] = j.origin, axis = new THREE.Vector3(...j.axis);
    if (j.kind === "revolute") {
      step.makeTranslation(ox, oy, oz)
        .multiply(turn.makeRotationAxis(axis, THREE.MathUtils.degToRad(delta)))
        .multiply(pivot.makeTranslation(-ox, -oy, -oz));
    } else step.makeTranslation(axis.x * delta, axis.y * delta, axis.z * delta);
    for (const path of j.moves) parts.get(path).matrix.multiply(step);
  }
  // A part going in sits off its place along its mate axis, in the build frame, so it follows the pose.
  for (const [path, off] of assemblyAt ?? []) {
    if (off) parts.get(path)?.matrix.multiply(step.makeTranslation(off.x, off.y, off.z));
  }
  world.updateMatrixWorld(true);
  for (const r of refs) {
    const part = r.base && parts.get(r.part);
    if (part) r.point.copy(r.base).applyMatrix4(part.matrix);
  }
  recut();
  if (measured.length) renderMeasure();
}
/** The joints the person moved away from the source, for the agent. */
function movedJoints() {
  const moved = (model?.joints ?? []).filter((j) => jointValue(j) !== j.value);
  return Object.fromEntries(moved.map((j) => [j.path, jointValue(j)]));
}
function jointRow(j) {
  const el = document.createElement("div");
  el.className = "joint";
  const head = document.createElement("div");
  head.className = "joint-head";
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = j.path;
  name.title = j.path;
  const number = document.createElement("input");
  number.type = "number";
  number.step = "any";
  number.min = j.min;
  number.max = j.max;
  number.setAttribute("aria-label", `${j.path} value`);
  const unit = document.createElement("span");
  unit.className = "dim";
  unit.textContent = jointUnit(j);
  const reset = document.createElement("button");
  reset.type = "button";
  reset.className = "icon";
  reset.title = `Reset to ${jointNumber(j.value)}${jointUnit(j)}`;
  reset.setAttribute("aria-label", `Reset ${j.path}`);
  reset.innerHTML = '<svg><use href="#i-reset"/></svg>';
  head.append(name, number, unit, reset);
  const range = document.createElement("input");
  range.type = "range";
  range.min = j.min;
  range.max = j.max;
  range.step = j.kind === "revolute" ? 1 : (j.max - j.min) / 200;
  range.setAttribute("aria-label", j.path);
  el.append(head, range);

  const show = () => {
    const v = jointValue(j);
    range.value = v;
    if (document.activeElement !== number) number.value = jointNumber(v);
    reset.style.visibility = v === j.value ? "hidden" : "visible";
  };
  const set = (v) => {
    if (!Number.isFinite(v)) return;
    stopMotion();
    pose[j.path] = v;
    applyPose();
    show();
  };
  range.oninput = () => set(range.valueAsNumber);
  number.oninput = () => set(number.valueAsNumber);
  number.onblur = show;
  reset.onclick = () => {
    stopMotion();
    delete pose[j.path];
    applyPose();
    show();
  };
  show();
  jointShows.push(show);
  return el;
}

// --- Motions: the source's animations, played in a loop over the pose -------
let playing = null; // { path, start } of the motion playing on screen
let jointShows = []; // refreshes each joint row from the pose
/** Each ease maps progress 0..1 into a key to progress of the value; see `Ease` in lang.ts. */
const EASE = {
  linear: (u) => u,
  in: (u) => u ** 3,
  out: (u) => 1 - (1 - u) ** 3,
  inOut: (u) => (u < 0.5 ? 4 * u ** 3 : 1 - (-2 * u + 2) ** 3 / 2),
  step: (u) => (u < 1 ? 0 : 1),
};
const motionAt = (keys, t) => {
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    const [t1, v1, ease] = keys[i];
    if (t > t1) continue;
    const [t0, v0] = keys[i - 1];
    return v0 + (v1 - v0) * (EASE[ease] ?? EASE.linear)((t - t0) / (t1 - t0));
  }
  return keys.at(-1)[1];
};
function stepMotion(now) {
  if (!playing) return;
  if (playing.assembly) return stepAssembly(now);
  const m = (model?.motions ?? []).find((x) => x.path === playing.path);
  if (!m) return stopMotion();
  const t = m.duration > 0 ? ((now - playing.start) / 1000) % m.duration : 0;
  for (const { joint, keys } of m.tracks) pose[joint] = motionAt(keys, t);
  applyPose();
  for (const show of jointShows) show();
}
function stopMotion() {
  if (!playing) return;
  const was = playing;
  playing = null;
  for (const b of document.querySelectorAll(".motion button")) b.setAttribute("aria-pressed", "false");
  if (was.assembly) {
    // Stopping the assembly shows the whole model again, at the pose.
    assemblyAt = null;
    for (const o of world.children) o.visible = true;
    applyPose();
    paintParts();
  }
}

// --- Assembly: parts go in one by one, in the build's sequence --------------
const ASSEMBLY_STEP = 0.8; // s per part
const ASSEMBLY_SLIDE = 0.6; // s of each step spent sliding in
const assemblyDuration = () => (model?.sequence?.length ?? 0) * ASSEMBLY_STEP;
const assemblyHides = (path) => !!assemblyAt && assemblyAt.has(path) && !assemblyAt.get(path);

/** How far a part starts from its place: a few of its own sizes, at least a share of the model's. */
function approachDistance(path, reach) {
  const g = parts.get(path)?.geometry;
  if (!g) return 0;
  if (!g.boundingSphere) g.computeBoundingSphere();
  return Math.max(3 * g.boundingSphere.radius, 0.25 * reach);
}
function stepAssembly(now) {
  const seq = model?.sequence ?? [];
  const t = (now - playing.start) / 1000;
  if (t >= assemblyDuration()) return stopMotion();
  assemblyAt = new Map();
  seq.forEach((s, i) => {
    const u = (t - i * ASSEMBLY_STEP) / ASSEMBLY_SLIDE;
    if (u < 0) return assemblyAt.set(s.part, null);
    const k = (1 - EASE.out(Math.min(u, 1))) * (s.axis ? approachDistance(s.part, playing.reach) : 0);
    assemblyAt.set(s.part, new THREE.Vector3(...(s.axis ?? [0, 0, 0])).multiplyScalar(k));
  });
  applyPose();
  // Overlays share their part's matrix, so they hide with it.
  const hidden = new Set([...assemblyAt].filter(([path, off]) => !off || partHidden(path)).map(([path]) => parts.get(path)?.matrix));
  for (const o of world.children) o.visible = !hidden.has(o.matrix);
}
function assemblyRow() {
  const b = row("Assembly", `${jointNumber(assemblyDuration())}s`, false, () => {
    const on = !playing?.assembly;
    stopMotion();
    if (on) {
      setPreview(null);
      clearMeasure();
      playing = { assembly: true, start: performance.now(), reach: modelBox().getSize(new THREE.Vector3()).length() };
    }
    b.setAttribute("aria-pressed", String(on));
  });
  b.title = t("tree.playSequence");
  b.setAttribute("aria-pressed", String(!!playing?.assembly));
  b.insertAdjacentHTML("afterbegin", '<svg aria-hidden="true" class="off"><use href="#i-play"/></svg><svg aria-hidden="true" class="on"><use href="#i-pause"/></svg>');
  const el = document.createElement("div");
  el.className = "motion";
  el.append(b);
  return el;
}
function motionRow(m) {
  const b = row(m.path, `${jointNumber(m.duration)}s`, false, () => {
    const on = playing?.path !== m.path;
    stopMotion();
    if (on && playback) {
      setPreview(null);
      renderDesign();
    }
    if (on) playing = { path: m.path, start: performance.now() };
    b.setAttribute("aria-pressed", String(on));
  });
  b.title = `Play ${m.path}`;
  b.setAttribute("aria-pressed", String(playing?.path === m.path));
  b.insertAdjacentHTML("afterbegin", '<svg aria-hidden="true" class="off"><use href="#i-play"/></svg><svg aria-hidden="true" class="on"><use href="#i-pause"/></svg>');
  const el = document.createElement("div");
  el.className = "motion";
  el.append(b);
  return el;
}

// --- Design panel: parts, joints, feature history, source, checks --
function row(label, dim, current, onclick) {
  const b = document.createElement("button");
  b.className = "row";
  if (current) b.setAttribute("aria-current", "true");
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = label;
  const d = document.createElement("span");
  d.className = "dim spacer";
  d.textContent = dim;
  b.append(name, d);
  b.onclick = onclick;
  return b;
}
// Folds of the model tree by key: a place or part path, or "<part path>#<body>". A file of one
// part opens on it and its only body; everything else starts folded.
const folds = new Map();
const leafName = (path) => path.slice(path.lastIndexOf("/") + 1);
const isOpen = (key, byDefault = false) => folds.get(key) ?? byDefault;
function toggleFold(key, byDefault) {
  folds.set(key, !isOpen(key, byDefault));
  renderDesign();
}
const indent = (b, depth) => (b.style.marginLeft = `${depth * 16}px`);
const TWISTY = '<svg class="twisty" aria-hidden="true"><use href="#i-chevron"/></svg>';
/** The model tree: places fold over their parts, a part over its bodies, a body over its features. */
function partRows() {
  const types = new Map((model.assemblies ?? []).map((a) => [a.path, a.type]));
  const solo = model.parts.length === 1;
  const out = [], shown = new Set();
  for (const p of model.parts) {
    const segs = p.path ? p.path.split("/") : [];
    let hidden = false;
    for (let i = 1; i < segs.length && !hidden; i++) {
      const path = segs.slice(0, i).join("/");
      if (!shown.has(path)) {
        shown.add(path);
        out.push(placeRow(path, types.get(path) ?? "", i - 1));
      }
      hidden = !isOpen(path);
    }
    if (hidden) continue;
    const depth = Math.max(segs.length - 1, 0);
    const open = isOpen(p.path, solo);
    const b = row(p.path ? leafName(p.path) : p.type, p.path ? p.type : "", selectedPart === p.path && previewStep === null, (e) => {
      if (e.target.closest(".twisty")) return toggleFold(p.path, solo);
      selectedPart = selectedPart === p.path ? null : p.path;
      setPreview(null);
      setPeek(null);
      renderDesign();
    });
    b.title = p.path || p.type;
    b.setAttribute("aria-expanded", open);
    kindIcon(b, "i-part", "Part");
    b.insertAdjacentHTML("afterbegin", TWISTY);
    if (model.ground === p.path) {
      b.querySelector(".name").insertAdjacentHTML("afterend", '<svg class="ground" role="img" aria-label="Ground"><title>Ground</title><use href="#i-pin"/></svg>');
    }
    b.onpointerenter = () => setHoveredPart(p.path);
    b.onpointerleave = () => setHoveredPart(null);
    out.push(withEye(withPlay(b, p.path, "", p.steps.map((s) => s.id), p.type, depth), p.path, p.path ? leafName(p.path) : p.type));
    if (open) out.push(...bodyRows(p, depth + 1), ...(p.surfaces ?? []).filter((s) => s.shown).flatMap((s) => surfaceRows(p, s, depth + 1)));
  }
  return out;
}
function bodyRows(p, depth) {
  const byId = new Map(p.steps.map((s) => [s.id, s]));
  const one = p.bodies.length === 1;
  return p.bodies.flatMap((body) => {
    const key = `${p.path}#${body.name}`;
    const open = isOpen(key, one);
    const b = row(body.name, "", false, () => toggleFold(key, one));
    b.setAttribute("aria-expanded", open);
    kindIcon(b, "i-body", "Body");
    b.insertAdjacentHTML("afterbegin", TWISTY);
    return [withEye(withPlay(b, p.path, body.name, body.steps, body.name, depth), key, body.name), ...(open ? body.steps.flatMap((id) => featureRows(p, byId.get(id), depth + 1)) : [])];
  });
}
/** An icon before a row's name that says what kind of thing it is. */
function kindIcon(b, id, label) {
  b.querySelector(".name").insertAdjacentHTML("beforebegin", `<svg class="kind" role="img" aria-label="${label}"><title>${label}</title><use href="#${id}"/></svg>`);
}
const opIcon = (op) => ($(`i-op-${op}`) ? `i-op-${op}` : "i-op-feature");
/** A row that folds over what it is made from, if anything; with nothing to fold it keeps the space, so icons line up. */
function foldRows(b, key, children) {
  if (!children.length) {
    b.insertAdjacentHTML("afterbegin", '<span class="twisty"></span>');
    return [b];
  }
  const open = isOpen(key), act = b.onclick;
  b.onclick = (e) => (e.target.closest(".twisty") ? toggleFold(key) : act(e));
  b.setAttribute("aria-expanded", open);
  b.insertAdjacentHTML("afterbegin", TWISTY);
  return [b, ...(open ? children.flatMap((make) => make()) : [])];
}
/** A row with a button that plays its features in build order. */
function withPlay(b, path, key, ids, label, depth) {
  const el = document.createElement("div");
  el.className = "item";
  indent(el, depth);
  const play = document.createElement("button");
  play.type = "button";
  play.className = "icon";
  const on = playback?.path === path && playback.key === key;
  play.setAttribute("aria-pressed", String(on));
  play.setAttribute("aria-label", on ? "Stop" : `Play ${label}`);
  play.title = on ? "Stop" : `Play ${label} feature by feature`;
  play.innerHTML = '<svg class="off"><use href="#i-play"/></svg><svg class="on"><use href="#i-stop"/></svg>';
  play.onclick = () => {
    if (on) stopPlayback();
    else startPlayback(path, key, ids);
    renderDesign();
  };
  el.append(b, play);
  return el;
}
/** A feature over its surface and sketches: clicking shows the part as it was after it, with its source. */
function featureRows(p, s, depth, at = s.id) {
  const path = p.path;
  const current = previewStep === s.id && selectedPart === path;
  const b = row(s.name, "", current, () => {
    stopPlayback();
    selectedPart = path;
    setPreview(current ? null : s.id);
    showSource(s.src);
    renderDesign();
  });
  b.title = `${s.op}: double-click to edit`;
  b.ondblclick = () => editCall(s.src, s.name);
  kindIcon(b, opIcon(s.op), s.op);
  indent(b, depth);
  const byId = new Map(p.steps.map((x) => [x.id, x]));
  const tools = BOOLEANS.has(s.op) ? s.inputs.slice(1).filter((t) => byId.has(t)) : [];
  return foldRows(b, peekId(path, s), [
    ...tools.map((t) => () => featureRows(p, byId.get(t), depth + 1)),
    ...(s.surface === undefined ? [] : [() => surfaceRows(p, p.surfaces[s.surface], depth + 1, at)]),
    ...sketchRows(path, s, depth + 1, at),
  ]);
}
/**
 * A surface over its sketches: clicking opens its control net to drag, or shows it alone when it has none.
 * `at` is the top feature it lies under, whose mesh ghosts behind it.
 */
function surfaceRows(p, s, depth, at) {
  const id = peekId(p.path, s);
  const b = row(s.name, "", s.net ? netKey === surfaceKey(s) : peekKey === id, () => toggleNet(p.path, s, at));
  b.title = s.net ? `${s.op}: click to show its control net, double-click to edit` : `${s.op}: double-click to edit`;
  b.ondblclick = () => editCall(s.src, s.name);
  kindIcon(b, s.op === "surface" ? "i-surface" : opIcon(s.op), s.op);
  indent(b, depth);
  const byId = new Map(p.steps.map((x) => [x.id, x]));
  return foldRows(b, id, [
    ...(s.from ?? []).map((i) => () => surfaceRows(p, p.surfaces[i], depth + 1, at)),
    ...(s.tools ?? []).filter((t) => byId.has(t)).map((t) => () => featureRows(p, byId.get(t), depth + 1, at)),
    ...sketchRows(p.path, s, depth + 1, at),
  ]);
}
/** A row for each sketch or spine of a feature or surface: clicking shows it with the rest ghosted, and its source. */
function sketchRows(path, owner, depth, at) {
  return (owner.sketches ?? []).map((s) => () => {
    const id = peekId(path, owner, s);
    const b = row(s.name, "", peekKey === id, () => {
      contextAt = at === undefined ? null : { path, id: at };
      togglePeek(id, s.src);
    });
    b.title = t("tree.sketchDoubleClick");
    b.ondblclick = () => openProfileEditor(path, owner, s);
    kindIcon(b, "i-sketch", "Sketch");
    b.insertAdjacentHTML("afterbegin", '<span class="twisty"></span>');
    indent(b, depth);
    return [b];
  });
}
function placeRow(path, type, depth) {
  const open = isOpen(path);
  const b = row(leafName(path), type, false, () => toggleFold(path));
  b.classList.add("place");
  b.title = path;
  b.setAttribute("aria-expanded", open);
  kindIcon(b, "i-assembly", "Assembly");
  b.insertAdjacentHTML("afterbegin", TWISTY);
  b.onpointerenter = () => setHoveredPart(path);
  b.onpointerleave = () => setHoveredPart(null);
  const el = document.createElement("div");
  el.className = "item";
  indent(el, depth);
  el.append(b);
  return withEye(el, path, leafName(path));
}
function renderDesign() {
  $("parts").hidden = !model;
  if (!model) {
    $("joints").hidden = $("checks").hidden = true;
    return;
  }
  if (selectedPart !== null && !parts.has(selectedPart)) selectedPart = null;
  $("parts").replaceChildren(...partRows());
  const assembles = (model.sequence?.length ?? 0) > 1;
  $("joints").hidden = model.joints.length === 0 && !assembles;
  jointShows = [];
  $("joints").replaceChildren(...(assembles ? [assemblyRow()] : []), ...(model.motions ?? []).map(motionRow), ...model.joints.map(jointRow));
  const checks = $("checks");
  checks.hidden = model.checks.length === 0;
  checks.replaceChildren(...model.checks.map((c) => {
    const el = document.createElement("div");
    el.className = `check ${c.pass ? "pass" : "fail"}`;
    el.textContent = `${c.pass ? "✓" : "✗"} ${c.name}`;
    return el;
  }));
}
/** Gives each feature and surface a key that a rebuild keeps. Names can repeat, so a repeat is counted. */
function keyOwners(info) {
  const seen = new Map();
  for (const [kind, owners] of [["step", info.steps], ["surface", info.surfaces ?? []]]) {
    for (const o of owners) {
      const name = `${kind}:${o.name}`, n = (seen.get(name) ?? 0) + 1;
      seen.set(name, n);
      o.key = `${name}~${n}`;
    }
  }
}
/** Names a feature or surface in the tree, or one of its sketches. */
const peekId = (path, owner, sketch) => JSON.stringify([path, owner.key, ...(sketch ? [sketch.name] : [])]);
/** Shows a sketch, or a surface with no net, over the ghosted model, if the model still has it. */
function setPeek(key) {
  if (peek) {
    world.remove(peek.object);
    disposeTree(peek.object);
  }
  peek = peekKey = null;
  if (profileEdit && key !== profileEdit.key) closeProfileEditor();
  if (key) {
    if (playing?.assembly) stopMotion();
    setPreview(null);
    if (netKey) openNet(null);
    for (const [path, part] of parts) {
      const object = peekObject(path, part, key);
      if (!object) continue;
      bindPose(object, part.matrix);
      world.add(object);
      peek = { key, object };
      peekKey = key;
      selectedPart = null;
      break;
    }
  }
  drawContext();
}
/** Ghosts the part as it was at the feature the shown sketch or surface lies under, in place of the whole part. */
function drawContext() {
  if (contextObject) {
    world.remove(contextObject);
    contextObject.geometry.dispose();
    contextObject = null;
  }
  const at = (peek || net) && contextAt;
  const data = at && stepMeshes[at.path]?.[at.id];
  if (data) {
    contextObject = new THREE.Mesh(geometryOf(data), ghostMaterial);
    contextObject.userData.path = at.path;
    bindPose(contextObject, parts.get(at.path).matrix);
    world.add(contextObject);
  }
  paintParts();
}
function peekObject(path, part, key) {
  const surfaces = part.info.surfaces ?? [];
  const i = surfaces.findIndex((s) => !s.net && peekId(path, s) === key);
  if (i >= 0) {
    const sheet = meshedSheet(part.sheets.find((s) => s.surface === i), sheetMaterialFor(surfaces[i]));
    if (surfaces[i].cage) sheet.add(...cageObjects(surfaces[i].cage));
    return sheet;
  }
  for (const owner of [...part.info.steps, ...surfaces]) {
    const sketch = owner.sketches?.find((s) => peekId(path, owner, s) === key);
    if (!sketch) continue;
    const group = new THREE.Group();
    for (const points of part.sketches[sketch.at]) {
      const g = new LineGeometry();
      g.setPositions(points);
      const line = new Line2(g, sketchMaterial);
      line.renderOrder = 5;
      group.add(line);
    }
    const at = part.sketchPoints[sketch.at];
    if (at?.length) {
      const g = new THREE.BufferGeometry();
      g.setAttribute("position", new THREE.Float32BufferAttribute(at, 3));
      const dots = new THREE.Points(g, sketchPointMaterial);
      dots.renderOrder = 6;
      group.add(dots);
    }
    return group;
  }
  return null;
}
function togglePeek(key, src) {
  const open = peekKey !== key;
  setPeek(open ? key : null);
  if (open) showSource(src);
  renderDesign();
}
/** Shows the part as it was at one step of its feature history. */
function setPreview(id) {
  if (id !== null) setPeek(null);
  if (id !== null && playing?.assembly) stopMotion();
  if (id === null) stopPlayback();
  previewStep = id;
  if (previewObject) {
    world.remove(previewObject);
    disposeTree(previewObject);
    previewObject = null;
  }
  paintParts();
  if (id === null) return;
  const data = stepMeshes[selectedPart]?.[id];
  if (!data) return;
  const g = geometryOf(data);
  previewObject = new THREE.Group();
  previewObject.add(new THREE.Mesh(g, partMaterial), new THREE.LineSegments(new THREE.EdgesGeometry(g, 28), edgeMaterial));
  bindPose(previewObject, parts.get(selectedPart).matrix);
  world.add(previewObject);
}

// --- Feature playback: a part's or body's features made one after another ------
// Each step shows what exists then: every solid made so far that no later feature has used yet.
// A move turns or slides its input; anything else wipes from its input to its result along the
// way it grows, with a boolean's tools faint until the wipe passes. It ends on the whole model.
const STEP_S = 0.7;
const MODIFIES = new Set(["union", "cut", "intersect", "fillet", "chamfer", "shell", "offset", "translate", "rotate", "mirror", "scale"]);
const BOOLEANS = new Set(["union", "cut", "intersect"]);
let playback = null; // { path, key, steps, i, start, holder, geometries }
renderer.localClippingEnabled = true;
const clipped = (base) => {
  const m = base.clone();
  m.side = THREE.DoubleSide;
  m.clippingPlanes = [new THREE.Plane()];
  return m;
};
const buildAfterMaterial = clipped(selectedMaterial);
const buildBeforeMaterial = clipped(partMaterial);
const buildToolMaterial = new THREE.MeshBasicMaterial({ color: accent, transparent: true, opacity: 0.25, depthWrite: false, side: THREE.DoubleSide });
// Edges wipe with the faces they bound, so they share their planes.
const buildAfterEdgeMaterial = Object.assign(edgeMaterial.clone(), { clippingPlanes: buildAfterMaterial.clippingPlanes });
const buildBeforeEdgeMaterial = Object.assign(edgeMaterial.clone(), { clippingPlanes: buildBeforeMaterial.clippingPlanes });
const liveToolMaterial = new THREE.MeshStandardMaterial({ color: 0xb4b8bf, transparent: true, opacity: 0.35, depthWrite: false });
function startPlayback(path, key, ids) {
  setPeek(null);
  stopMotion();
  stopPlayback();
  clearMeasure();
  const info = parts.get(path)?.info;
  if (!info) return;
  const byId = new Map(info.steps.map((s) => [s.id, s]));
  const steps = ids.map((id) => byId.get(id)).filter((s) => stepMeshes[path]?.[s.id]);
  if (!steps.length) return;
  selectedPart = path;
  const holder = new THREE.Group();
  bindPose(holder, parts.get(path).matrix);
  world.add(holder);
  playback = { path, key, steps, i: -1, start: performance.now(), holder, geometries: new Map(), edges: new Map() };
}
/** A step's mesh with its edges, both kept for the rest of the playback. */
function playbackSolid(id, material, edges) {
  const p = playback;
  const g = playbackGeometry(id);
  if (!p.edges.has(id)) p.edges.set(id, new THREE.EdgesGeometry(g, 28));
  const o = new THREE.Group();
  o.add(new THREE.Mesh(g, material), new THREE.LineSegments(p.edges.get(id), edges));
  return o;
}
function playbackGeometry(id) {
  const p = playback;
  if (!p.geometries.has(id)) p.geometries.set(id, geometryOf(stepMeshes[p.path][id]));
  return p.geometries.get(id);
}
/** Lays out step i: the solids alive before it, and the feature itself, ready to animate. */
function showPlaybackStep(i) {
  const p = playback, s = p.steps[i];
  p.i = i;
  for (const c of [...p.holder.children]) p.holder.remove(c);
  setPreview(s.id);
  if (previewObject) previewObject.visible = false;
  renderDesign();
  $("parts").querySelector('.row[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  const used = (x) => (MODIFIES.has(x.op) ? x.inputs : []);
  const consumed = new Set(p.steps.slice(0, i + 1).flatMap(used));
  const last = p.steps.at(-1);
  // The body's own line runs back from its result along first inputs; anything else is a tool.
  const main = new Set();
  const byId = new Map(p.steps.map((x) => [x.id, x]));
  for (let x = byId.get(last.id); x; x = byId.get(x.inputs[0])) main.add(x.id);
  for (const x of p.steps.slice(0, i)) {
    if (consumed.has(x.id)) continue;
    p.holder.add(main.has(x.id) ? playbackSolid(x.id, partMaterial, edgeMaterial) : new THREE.Mesh(playbackGeometry(x.id), liveToolMaterial));
  }
  const meshes = stepMeshes[p.path];
  const before = MODIFIES.has(s.op) && meshes[s.inputs[0]] ? playbackGeometry(s.inputs[0]) : null;
  const tools = BOOLEANS.has(s.op) ? s.inputs.slice(1).filter((id) => meshes[id]).map(playbackGeometry) : [];
  const after = playbackGeometry(s.id);
  const group = new THREE.Group();
  group.matrixAutoUpdate = false;
  p.moving = !!s.move && !!before;
  group.add(p.moving ? playbackSolid(s.inputs[0], selectedMaterial, edgeMaterial) : playbackSolid(s.id, buildAfterMaterial, buildAfterEdgeMaterial));
  if (before && !p.moving) group.add(playbackSolid(s.inputs[0], buildBeforeMaterial, buildBeforeEdgeMaterial));
  for (const g of tools) group.add(new THREE.Mesh(g, buildToolMaterial));
  p.holder.add(group);
  p.group = group;
  p.dir = new THREE.Vector3(...(s.dir ?? [0, 0, 1])).normalize();
  let lo = Infinity, hi = -Infinity;
  for (const g of [after, before].filter(Boolean)) {
    const pos = g.getAttribute("position");
    for (let k = 0; k < pos.count; k++) {
      const d = p.dir.x * pos.getX(k) + p.dir.y * pos.getY(k) + p.dir.z * pos.getZ(k);
      lo = Math.min(lo, d);
      hi = Math.max(hi, d);
    }
  }
  const pad = (hi - lo) * 0.01 + 1e-6;
  p.lo = lo - pad;
  p.hi = hi + pad;
}
function stepPlayback(now) {
  const p = playback;
  if (!p) return;
  const t = (now - p.start) / 1000 / STEP_S;
  if (t >= p.steps.length) {
    stopPlayback();
    setPreview(null);
    renderDesign();
    return;
  }
  const i = Math.floor(t);
  if (i !== p.i) showPlaybackStep(i);
  const s = p.steps[i], k = EASE.inOut(t - i);
  if (p.moving) {
    if ("by" in s.move) p.group.matrix.makeTranslation(...s.move.by.map((v) => v * k));
    else {
      const [ox, oy, oz] = s.move.origin;
      p.group.matrix.makeTranslation(ox, oy, oz)
        .multiply(new THREE.Matrix4().makeRotationAxis(new THREE.Vector3(...s.move.axis).normalize(), THREE.MathUtils.degToRad(s.move.degrees * k)))
        .multiply(new THREE.Matrix4().makeTranslation(-ox, -oy, -oz));
    }
  } else {
    // Clipping planes live in world space; the wipe moves in the part's frame.
    const matrix = parts.get(p.path).matrix;
    const local = new THREE.Plane(p.dir.clone().negate(), p.lo + (p.hi - p.lo) * k);
    buildAfterMaterial.clippingPlanes[0].copy(local).applyMatrix4(matrix);
    buildBeforeMaterial.clippingPlanes[0].copy(local.negate()).applyMatrix4(matrix);
    buildToolMaterial.opacity = 0.25 * (1 - k);
  }
  p.group.matrixWorldNeedsUpdate = true;
}
function stopPlayback() {
  if (!playback) return;
  world.remove(playback.holder);
  for (const g of [...playback.geometries.values(), ...playback.edges.values()]) g.dispose();
  playback = null;
  if (previewObject) previewObject.visible = true;
}
function setHoveredPart(path) {
  hoveredPart = path;
  paintParts();
}
/** Colors each part: ghosted around a step preview, sketch or surface, else by selection and row hover. */
function paintParts() {
  const previewing = previewStep !== null || peek !== null;
  for (const [path, p] of parts) {
    const off = partHidden(path);
    showBodies(p);
    p.edges.visible = !previewing && !off;
    p.mesh.visible = !off && (previewStep === null || path !== selectedPart) && contextObject?.userData.path !== path;
    p.mesh.material = previewing ? ghostMaterial
      : path === selectedPart ? selectedBodyMaterial
      : hoveredPart !== null && (path === hoveredPart || path.startsWith(`${hoveredPart}/`)) ? hoverBodyMaterial
      : bodyMaterial;
  }
  for (const s of sheets) s.group.visible = !partHidden(s.path);
}
/** Hidden by its own eye or a place's above it, or with all its bodies hidden. */
function partHidden(path) {
  const segs = path.split("/");
  if (segs.some((_, i) => hiddenKeys.has(segs.slice(0, i + 1).join("/")))) return true;
  const bodies = parts.get(path)?.info.bodies ?? [];
  return bodies.length > 0 && bodies.every((b) => hiddenKeys.has(`${path}#${b.name}`));
}
/** Drops a part's hidden bodies from its mesh, lines and edge picking: their triangles collapse to a point, so face indices hold. */
function showBodies(p) {
  const hidden = p.info.bodies.filter((b) => hiddenKeys.has(`${p.info.path}#${b.name}`));
  const key = hidden.map((b) => b.name).join("\n");
  if (key === p.hiddenFaces) return;
  p.hiddenFaces = key;
  const faces = new Set(hidden.flatMap((b) => b.faces ?? []));
  p.hiddenEdges = new Set(hidden.flatMap((b) => b.edges ?? []));
  const ix = p.baseIndex.slice(), shown = [];
  for (let g = 0; g < p.groups.length; g += 3) {
    if (!faces.has(p.groups[g + 2])) {
      shown.push(p.groups[g], p.groups[g + 1], p.groups[g + 2]);
      continue;
    }
    for (let t = p.groups[g] * 3, end = t + p.groups[g + 1] * 3; t < end; t += 3) ix[t + 1] = ix[t + 2] = ix[t];
  }
  p.geometry.index.array.set(ix);
  p.geometry.index.needsUpdate = true;
  p.edges.geometry.dispose();
  p.edges.geometry = faceLines(p.geometry, shown);
}
/** An eye button that hides or shows a tree item in the view. */
function withEye(el, key, label) {
  const off = hiddenKeys.has(key);
  const eye = document.createElement("button");
  eye.type = "button";
  eye.className = "icon eye";
  eye.setAttribute("aria-pressed", String(off));
  eye.setAttribute("aria-label", `${off ? "Show" : "Hide"} ${label}`);
  eye.title = off ? t("common.show") : t("common.hide");
  eye.innerHTML = '<svg class="off"><use href="#i-eye"/></svg><svg class="on"><use href="#i-eye-off"/></svg>';
  eye.onclick = () => {
    if (off) hiddenKeys.delete(key);
    else hiddenKeys.add(key);
    paintParts();
    renderDesign();
  };
  el.classList.toggle("hidden-item", off);
  el.append(eye);
  return el;
}
async function showSource(src) {
  const box = $("source");
  const res = await fetch(`/source?file=${encodeURIComponent(src.file)}`);
  if (!res.ok) {
    box.hidden = true;
    return;
  }
  const { lines } = await res.json();
  const from = Math.max(0, src.line - 4), to = Math.min(lines.length, src.line + 3);
  const file = document.createElement("div");
  file.className = "file";
  file.textContent = `${src.file}:${src.line}`;
  box.replaceChildren(file, ...lines.slice(from, to).map((text, i) => {
    const l = document.createElement("div");
    l.className = `line${from + i + 1 === src.line ? " at" : ""}`;
    const num = document.createElement("span");
    num.className = "num";
    num.textContent = from + i + 1;
    const code = document.createElement("span");
    code.textContent = text;
    l.append(num, code);
    return l;
  }));
  box.hidden = false;
}

// --- Project: file tree, folder picker --------------------------------------
const post = (path, body) => fetch(path, { method: "POST", body: JSON.stringify(body) });

async function openFile(file) {
  if (file === opened.entry) return;
  const res = await post("/entry", { file });
  if (!res.ok) showBanner({ message: (await res.json()).error });
}
function treeOf(files) {
  const top = { dirs: new Map(), files: [] };
  for (const file of files) {
    const names = file.split("/");
    let at = top, path = "";
    for (const name of names.slice(0, -1)) {
      path += `${name}/`;
      if (!at.dirs.has(name)) at.dirs.set(name, { path, dirs: new Map(), files: [] });
      at = at.dirs.get(name);
    }
    at.files.push({ path: file, name: names.at(-1) });
  }
  return top;
}
function treeRow(name, depth) {
  const b = document.createElement("button");
  b.className = "row";
  b.style.paddingLeft = `calc(var(--s2) + ${depth * 16}px)`;
  const label = document.createElement("span");
  label.className = "name";
  label.textContent = name;
  b.append(label);
  return b;
}
function treeRows(node, depth = 0) {
  const out = [];
  for (const [name, dir] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b))) {
    const open = !collapsed.has(dir.path);
    const b = treeRow(name, depth);
    b.setAttribute("aria-expanded", open);
    b.insertAdjacentHTML("afterbegin", '<svg aria-hidden="true"><use href="#i-chevron"/></svg>');
    b.onclick = () => {
      if (open) collapsed.add(dir.path);
      else collapsed.delete(dir.path);
      renderTree();
    };
    out.push(b, ...(open ? treeRows(dir, depth + 1) : []));
  }
  for (const f of node.files) {
    const b = treeRow(f.name, depth);
    b.title = f.path;
    if (f.path === opened.entry) b.setAttribute("aria-current", "true");
    b.onclick = () => openFile(f.path);
    b.oncontextmenu = (e) => {
      e.preventDefault();
      showFileMenu(f.path, e.clientX, e.clientY);
    };
    out.push(b);
  }
  return out;
}
// --- Export -------------------------------------------------------------------
let menuFile = null;
let exporting = false;
function showFileMenu(file, x, y) {
  const menu = $("file-menu");
  menuFile = file;
  menu.hidden = false;
  menu.style.left = `${Math.min(x, innerWidth - menu.offsetWidth - 8)}px`;
  menu.style.top = `${Math.min(y, innerHeight - menu.offsetHeight - 8)}px`;
  menu.querySelector("button").focus();
}
function hideFileMenu() {
  $("file-menu").hidden = true;
  menuFile = null;
}
/** Opens the export menu for the file on screen, under its row in the file list. */
function exportOpenFile() {
  if (!opened.entry) return;
  const row = [...$("tree").querySelectorAll(".row")].find((r) => r.title === opened.entry);
  const box = row?.getBoundingClientRect();
  showFileMenu(opened.entry, box ? box.left + 16 : 16, box ? box.bottom : 16);
}
async function exportFile(file, format) {
  if (exporting) return;
  exporting = true;
  for (const b of $("file-menu").querySelectorAll("button")) b.disabled = true;
  try {
    const res = await fetch(`/export?file=${encodeURIComponent(file)}&format=${format}`);
    if (!res.ok) return showBanner({ message: (await res.json()).error });
    const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? `export.${format}`;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(await res.blob());
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  } finally {
    exporting = false;
    for (const b of $("file-menu").querySelectorAll("button")) b.disabled = false;
  }
}
for (const b of $("file-menu").querySelectorAll("button")) {
  b.onclick = () => {
    const file = menuFile;
    hideFileMenu();
    if (file) exportFile(file, b.dataset.format);
  };
}
addEventListener("pointerdown", (e) => {
  if (!$("file-menu").hidden && !$("file-menu").contains(e.target)) hideFileMenu();
});

function note(text) {
  const el = document.createElement("div");
  el.className = "note";
  el.textContent = text;
  return el;
}
function renderTree() {
  $("files").hidden = !opened.root;
  $("project-name").textContent = opened.name ?? "";
  $("project-name").title = opened.root ?? "";
  const rows = treeRows(treeOf(opened.files));
  if (!rows.length) rows.push(note("No .cad.ts or STEP files in this folder"));
  if (opened.truncated) rows.push(note(`Showing the first ${opened.files.length} files`));
  $("tree").replaceChildren(...rows);
}
/** The bar under "Building..." while the file on screen builds: sliding until its features are counted. */
function showProgress(on, done, total) {
  const bar = $("build-progress");
  bar.hidden = !on;
  const value = on && total ? Math.round((100 * done) / total) : undefined;
  if (value === undefined) bar.removeAttribute("aria-valuenow");
  else bar.setAttribute("aria-valuenow", String(value));
  bar.firstElementChild.style.width = value === undefined ? "" : `${value}%`;
}
function renderEmpty() {
  const blankProject = !!opened.root && !opened.entry && opened.files.length === 0 && view === "model";
  const blankFile = !!opened.tabs.find((t) => t.file === opened.entry)?.empty && view === "model";
  const blank = blankProject || blankFile;
  const text = !opened.root || blank ? "" : !opened.entry ? t("files.createOrSelect") : buildPending || drawing ? t("stage.building") : "";
  $("open-first").hidden = !!opened.root;
  $("empty-file").hidden = !blank;
  $("empty-label").textContent = text;
  $("empty-text").hidden = !text;
  $("empty").hidden = !!opened.root && !text && !blank;
}
function showNewFile(on) {
  $("new-file-form").hidden = !on;
  $("new-file-error").hidden = true;
  $("new-file-name").value = "";
  if (on) $("new-file-name").focus();
}
$("new-file").onclick = () => showNewFile($("new-file-form").hidden);
$("new-file-name").onkeydown = (e) => {
  if (e.key === "Escape") showNewFile(false);
};
$("new-file-form").onsubmit = async (e) => {
  e.preventDefault();
  const res = await post("/file/new", { path: $("new-file-name").value });
  if (res.ok) return showNewFile(false);
  $("new-file-error").textContent = (await res.json()).error;
  $("new-file-error").hidden = false;
};
function renderTabs() {
  const bar = $("tabs");
  bar.hidden = !opened.tabs.length;
  bar.replaceChildren(...opened.tabs.map((t) => {
    const current = t.file === opened.entry;
    const name = t.file.split("/").at(-1);
    const tab = document.createElement("div");
    tab.className = `tab${t.failed ? " failed" : ""}`;
    if (current) tab.setAttribute("aria-current", "true");
    const open = document.createElement("button");
    open.className = "tab-name";
    open.setAttribute("role", "tab");
    open.setAttribute("aria-selected", current);
    open.title = t.file;
    open.textContent = name;
    open.onclick = () => openFile(t.file);
    const close = document.createElement("button");
    close.className = "icon";
    close.setAttribute("aria-label", `Close ${name}`);
    close.title = `Close ${name}`;
    close.innerHTML = '<svg><use href="#i-x"/></svg>';
    close.onclick = () => post("/tab/close", { file: t.file });
    tab.append(open, close);
    return tab;
  }));
  bar.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
}
/** Applies the server's open tabs, and fetches the on-screen tab's build if it is newer. */
function applyEntry(e) {
  // A tab without a fresh build shows nothing, the one on screen too.
  const stale = (file) => !e.tabs.find((t) => t.file === file)?.version;
  if (e.entry !== opened.entry) {
    showView(e.entry);
    lastPhoto = null;
  }
  opened = { ...opened, entry: e.entry, tabs: e.tabs };
  for (const file of [...views.keys()]) {
    if (!stale(file)) continue;
    const onScreen = views.get(file).world === world;
    dropView(file);
    if (onScreen) {
      scene.remove(world);
      world = new THREE.Group();
      scene.add(world);
      model = null;
      parts = new Map();
      stepMeshes = {};
      renderDesign();
    }
  }
  for (const file of [...keptByTab.keys()]) {
    if (!e.tabs.some((t) => t.file === file)) keptByTab.delete(file);
  }
  const pending = !!e.entry && e.building === e.entry;
  if (pending !== buildPending) showProgress(pending || drawing > 0, drawing ? 1 : undefined, drawing ? 1 : undefined);
  buildPending = pending;
  if (photo.name && photo.doc?.entry !== e.entry) closePhoto(); // an image belongs to its file
  if (!photo.name && e.entry !== shownEntry) view = "model";
  shownEntry = e.entry;
  renderGallery();
  renderAdded();
  updateSend();
  renderTabs();
  renderTree();
  renderEmpty();
  showBanner(e.buildError);
  const tab = e.tabs.find((t) => t.file === e.entry);
  if (tab?.version && tab.version !== views.get(e.entry)?.version) loadModel();
  try {
    if (opened.root) {
      localStorage.setItem(LAST_OPENED, JSON.stringify({ path: opened.root, entry: e.entry, tabs: e.tabs.map((t) => t.file) }));
    }
  } catch {
    // Without storage the app just starts on the open-project screen.
  }
}
function applyProject(e) {
  if (e.root !== opened.root) {
    showView(null);
    for (const file of [...views.keys()]) dropView(file);
    keptByTab.clear();
    opened.entry = null;
    closePhoto();
    added.clear();
    drafts.clear();
  }
  opened = { ...opened, root: e.root, name: e.name, files: e.files, truncated: e.truncated };
  photoList = e.photos ?? [];
  applyEntry(e);
  if (e.root) return;
  try {
    const last = localStorage.getItem(LAST_OPENED);
    if (last) post("/project", JSON.parse(last));
  } catch {
    // Same as above.
  }
}

let browseToken = 0;
async function browse(path) {
  const token = ++browseToken;
  const res = await fetch(path ? `/dirs?path=${encodeURIComponent(path)}` : "/dirs");
  const d = await res.json();
  if (token !== browseToken) return;
  pickerError(res.ok ? "" : d.error);
  if (!res.ok) return;
  $("picker-path").value = d.path;
  $("picker-up").disabled = !d.parent;
  $("picker-up").onclick = () => browse(d.parent);
  const list = $("picker-list");
  list.replaceChildren(...d.dirs.map((name) =>
    row(name, "", false, () => browse(`${d.path.replace(/[\\/]$/, "")}/${name}`)),
  ));
  if (!d.dirs.length) list.append(note("No folders here"));
  list.scrollTop = 0;
}
function pickerError(text) {
  $("picker-error").textContent = text;
  $("picker-error").hidden = !text;
}
// The app's own folder dialog; the in-app picker says why a folder cannot be opened.
let picking = false;
async function openProject() {
  if (picking) return;
  picking = true;
  try {
    const res = await post("/project/pick", {});
    const d = await res.json();
    if (!d.path) return;
    const opened = await post("/project", { path: d.path });
    if (opened.ok) return;
    // Say why in the in-app picker, already at that folder.
    const { error } = await opened.json();
    $("picker").showModal();
    await browse(d.path);
    pickerError(error);
  } finally {
    picking = false;
  }
}
$("open-project").onclick = $("open-first").onclick = openProject;
$("picker-close").onclick = () => $("picker").close();
$("picker").addEventListener("click", (e) => {
  if (e.target === $("picker")) $("picker").close();
});
// A listing still on its way must not overwrite what the person is typing.
$("picker-path").addEventListener("input", () => browseToken++);
$("picker-form").addEventListener("submit", (e) => {
  e.preventDefault();
  browse($("picker-path").value);
});
$("picker-open").onclick = async () => {
  const open = $("picker-open");
  open.disabled = true;
  const res = await post("/project", { path: $("picker-path").value });
  open.disabled = false;
  pickerError(res.ok ? "" : (await res.json()).error);
  if (res.ok) $("picker").close();
};

// --- Reference images: the agent asks for dims over a photo or sketch -------
const SVG_NS = "http://www.w3.org/2000/svg";
const PHOTO_PX = 1568; // the agent sees an image this size or smaller as is, so its pixels match ours
const PHOTO_AREA = 1.15e6;
const photoDirty = () => !!photo.name && (photo.edited.size > 0 || photo.removed.size > 0);

const photoUrl = (name) => `/photo/image?name=${encodeURIComponent(name)}`;
/** The dims the agent asks on an image that the person has not filled yet, unsent edits counted. */
function askedOn(name) {
  const dims = name === photo.name ? photo.doc?.dims : drafts.get(name)?.dims;
  return dims ? dims.filter((d) => d.value == null).length : photoList.find((p) => p.name === name)?.asked ?? 0;
}
function askedBadge(name) {
  const b = document.createElement("span");
  b.className = "asked-badge";
  b.dataset.asked = name;
  return b;
}
/** Marks each image that still needs dims; cheap enough to run on every keystroke. */
function renderAsked() {
  for (const b of document.querySelectorAll("[data-asked]")) {
    const n = askedOn(b.dataset.asked);
    b.hidden = !n;
    b.textContent = b.closest("#strip-list") ? n : `${n} to measure`;
    b.title = `${n} ${n === 1 ? "dimension" : "dimensions"} to measure`;
  }
}
const photosHere = () => photoList.filter((p) => p.entry === opened.entry).map((p) => p.name);
/** The images with dims changed since the last send, the open one included. */
const dimsChanged = () => [...new Set([...photosHere().filter((name) => drafts.has(name)), ...(photoDirty() ? [photo.name] : [])])];

/** The image browser: a grid of the file's images, or a strip of them over the open one. */
function renderGallery() {
  if (!opened.entry) view = "model";
  const images = view === "images";
  const names = opened.entry ? photosHere() : [];
  const open = !!photo.name;
  $("gallery").hidden = !images;
  $("grid").hidden = open;
  $("strip").hidden = $("photo").hidden = !open;
  $("photo-bar").hidden = !opened.entry || (!names.length && !images);
  $("show-model").setAttribute("aria-pressed", !images);
  $("show-images").setAttribute("aria-pressed", images);
  $("show-images").textContent = names.length ? `Images (${names.length})` : "Images";
  if (images && !open) $("grid").replaceChildren(...names.map(gridTile), addTile());
  if (open) {
    $("strip-list").replaceChildren(...names.map(stripThumb));
    $("strip-list").querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  renderAsked();
  renderPhotoSend();
  renderEmpty();
}
/** The browser's send: active when there are new images or changed dims. */
function renderPhotoSend() {
  const b = $("photo-send");
  const n = addedHere().length;
  b.hidden = view !== "images";
  b.textContent = n ? `Model from ${n === 1 ? "new image" : `${n} new images`}` : "Update model";
  b.disabled = !n && !dimsChanged().length;
}
function gridTile(name) {
  const box = document.createElement("div");
  box.className = "tile";
  const open = document.createElement("button");
  open.type = "button";
  open.title = `Open ${name}`;
  const frame = document.createElement("div");
  frame.className = "frame";
  const img = document.createElement("img");
  img.alt = "";
  img.src = photoUrl(name);
  frame.append(img, askedBadge(name));
  const caption = document.createElement("span");
  caption.className = "caption";
  caption.textContent = name;
  open.append(frame, caption);
  open.onclick = () => openPhoto(name);
  const del = document.createElement("button");
  del.type = "button";
  del.className = "icon";
  del.title = del.ariaLabel = `Delete ${name}`;
  del.innerHTML = '<svg><use href="#i-x"/></svg>';
  del.onclick = () => deletePhoto(name);
  box.append(open, del);
  return box;
}
function addTile() {
  const box = document.createElement("div");
  box.className = "tile add";
  const b = document.createElement("button");
  b.type = "button";
  b.innerHTML = '<svg><use href="#i-plus"/></svg><span>Add or drop a photo or sketch</span>';
  b.onclick = () => $("photo-file").click();
  box.append(b);
  return box;
}
function stripThumb(name) {
  const b = document.createElement("button");
  b.type = "button";
  b.title = b.ariaLabel = name;
  if (name === photo.name) b.setAttribute("aria-current", "true");
  const img = document.createElement("img");
  img.alt = "";
  img.src = photoUrl(name);
  b.append(img, askedBadge(name));
  b.onclick = () => openPhoto(name);
  return b;
}
function setView(v) {
  if (!opened.entry) return;
  if (v === "model") {
    lastPhoto = photo.name;
    view = "model";
    if (photo.name) return closePhoto();
  } else {
    view = "images";
    if (!photo.name && lastPhoto && photosHere().includes(lastPhoto)) return openPhoto(lastPhoto);
  }
  renderGallery();
}
async function deletePhoto(name) {
  if (!confirm(t("stage.deletePhotoConfirm", { name }))) return;
  const res = await post("/photo/delete", { name });
  if (!res.ok) return showBanner({ message: (await res.json()).error });
  photoList = photoList.filter((p) => p.name !== name);
  added.delete(name);
  drafts.delete(name);
  if (lastPhoto === name) lastPhoto = null;
  renderAdded();
  renderGallery();
}
async function fetchPhoto(name) {
  const res = await fetch(`/photo?name=${encodeURIComponent(name)}`);
  return res.ok ? res.json() : null;
}
/** Takes the saved doc, keeping the person's unsent edits. */
function mergeDims(doc, { dims, edited, removed }) {
  const mine = new Map(dims.filter((d) => edited.has(d.id)).map((d) => [d.id, d]));
  doc.dims = doc.dims.filter((d) => !removed.has(d.id)).map((d) => mine.get(d.id) ?? d);
  for (const [id, d] of mine) if (!doc.dims.some((x) => x.id === id)) doc.dims.push(d);
  return doc;
}
/** Keeps the open image's unsent dims when it closes, to send later. */
function keepDraft() {
  if (photoDirty()) drafts.set(photo.name, { dims: photo.doc.dims, edited: new Set(photo.edited), removed: new Set(photo.removed) });
}
async function openPhoto(name) {
  const doc = await fetchPhoto(name);
  if (!doc) return;
  keepDraft();
  const draft = drafts.get(name);
  drafts.delete(name);
  Object.assign(photo, { name, doc: draft ? mergeDims(doc, draft) : doc, drag: null, edited: draft?.edited ?? new Set(), removed: draft?.removed ?? new Set() });
  $("photo-img").src = photoUrl(name);
  view = "images";
  renderGallery();
  renderPhoto();
  updateSend();
}
function closePhoto() {
  keepDraft();
  Object.assign(photo, { name: null, doc: null, drag: null, edited: new Set(), removed: new Set() });
  renderGallery();
  updateSend();
}
/** The agent rewrote the image's json: take it, keeping the person's unsent edits. */
async function photosChanged(e) {
  photoList = e.photos;
  for (const name of added) if (!photoList.some((p) => p.name === name)) added.delete(name);
  renderAdded();
  for (const name of drafts.keys()) if (!photoList.some((p) => p.name === name)) drafts.delete(name);
  const open = photoList.find((p) => p.name === photo.name);
  if (photo.name && open?.entry !== opened.entry) closePhoto();
  renderGallery();
  if (!photo.name || !e.changed.includes(photo.name) || photo.drag) return;
  const name = photo.name;
  const doc = await fetchPhoto(name);
  if (!doc || photo.name !== name) return;
  photo.doc = mergeDims(doc, { dims: photo.doc.dims, edited: photo.edited, removed: photo.removed });
  renderAsked();
  renderPhoto();
  updateSend();
}
function imagePoint(e) {
  const p = new DOMPoint(e.clientX, e.clientY).matrixTransform($("photo-svg").getScreenCTM().inverse());
  const [w, h] = photo.doc.size;
  return [Math.min(w, Math.max(0, p.x)), Math.min(h, Math.max(0, p.y))];
}
function svgEl(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}
function editDim(d) {
  photo.edited.add(d.id);
  renderAsked();
  updateSend();
}
const unitOf = (d) => (d.kind === "angle" ? "°" : "mm");
const PREFIX = { diameter: "Ø", radius: "R" };
function dimLabel(d) {
  const el = document.createElement("div");
  el.className = `dim-label${d.value == null ? " asked" : ""}`;
  el.dataset.id = d.id;
  if (d.label) {
    const label = document.createElement("span");
    label.className = "name";
    label.textContent = d.label;
    el.append(label);
  }
  if (PREFIX[d.kind]) {
    const prefix = document.createElement("b");
    prefix.textContent = PREFIX[d.kind];
    el.append(prefix);
  }
  const value = document.createElement("input");
  value.type = "number";
  value.step = "any";
  value.min = "0";
  value.placeholder = "?";
  value.value = d.value ?? "";
  value.setAttribute("aria-label", `${d.label || "Dimension"} in ${unitOf(d)}`);
  value.oninput = () => {
    d.value = value.valueAsNumber >= 0 ? value.valueAsNumber : null;
    el.classList.toggle("asked", d.value == null);
    document.querySelector(`#photo-decor g[data-id="${CSS.escape(d.id)}"]`)?.classList.toggle("asked", d.value == null);
    editDim(d);
  };
  value.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) send();
  };
  const unit = document.createElement("span");
  unit.textContent = unitOf(d);
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "icon";
  remove.title = t("stage.removeDimension");
  remove.setAttribute("aria-label", t("stage.removeDimension"));
  remove.innerHTML = '<svg><use href="#i-x"/></svg>';
  remove.onclick = () => {
    photo.doc.dims = photo.doc.dims.filter((x) => x !== d);
    photo.edited.delete(d.id);
    photo.removed.add(d.id);
    renderPhoto();
    renderAsked();
    updateSend();
  };
  el.append(value, unit, remove);
  return el;
}
/**
 * The points to drag, in image pixels. A diameter or radius has its center and a rim point,
 * at its arrow as laid out: dragging the rim sizes a diameter and moves a radius's point on its arc.
 */
function renderHandles(rims) {
  const svg = $("photo-svg");
  const k = svg.getScreenCTM()?.a || 1;
  const out = [];
  for (const [i, d] of photo.doc.dims.entries()) {
    const ends = d.kind === "diameter" ? [["c", d.c], ["rim", rims[i]]]
      : d.kind === "radius" ? [["a", d.a], ["rim", rims[i]]]
      : ["a", "b", "c"].map((end) => [end, d[end]]);
    for (const [end, at] of ends) {
      if (!at) continue;
      const c = svgEl("circle", { cx: at[0], cy: at[1], r: 5 / k });
      c.onpointerdown = (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        photo.drag = { d, end };
        svg.setPointerCapture(e.pointerId);
      };
      out.push(c);
    }
  }
  svg.replaceChildren(...out);
}
const pt = (p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`;
function arcPath({ c, r, from, to }) {
  const p = [c[0] + r * Math.cos(from), c[1] + r * Math.sin(from)], q = [c[0] + r * Math.cos(to), c[1] + r * Math.sin(to)];
  return `M${pt(p)} A${r} ${r} 0 ${Math.abs(to - from) > Math.PI ? 1 : 0} ${to > from ? 1 : 0} ${pt(q)}`;
}
function arrowPath({ at, dir }) {
  const back = [at[0] - dir[0] * ARROW, at[1] - dir[1] * ARROW], n = [-dir[1] * 3.2, dir[0] * 3.2];
  return `M${pt(at)} L${pt([back[0] + n[0], back[1] + n[1]])} L${pt([back[0] - n[0], back[1] - n[1]])}Z`;
}
/** Draws the dims CAD style: arrows, extension lines and labels along their lines, laid out by dims.js. */
function renderPhoto() {
  if (!photo.doc || $("photo").hidden) return;
  const svg = $("photo-svg");
  svg.setAttribute("viewBox", `0 0 ${photo.doc.size[0]} ${photo.doc.size[1]}`);
  const m = svg.getScreenCTM();
  if (!m) return;
  const layer = $("photo-labels");
  const box = layer.getBoundingClientRect();
  const toLayer = (p) => {
    const q = new DOMPoint(p[0], p[1]).matrixTransform(m);
    return [q.x - box.left, q.y - box.top];
  };
  const dims = photo.doc.dims;
  const labels = dims.map(dimLabel);
  const decor = svgEl("svg", { id: "photo-decor" });
  layer.replaceChildren(decor, ...labels);
  const fromLayer = (p) => {
    const q = new DOMPoint(p[0] + box.left, p[1] + box.top).matrixTransform(m.inverse());
    return [q.x, q.y];
  };
  const laid = layoutDims(dims.map((d, i) => ({
    kind: d.kind ?? "length",
    ...(d.kind === "diameter"
      ? { a: toLayer([d.c[0] - d.r, d.c[1]]), b: toLayer([d.c[0] + d.r, d.c[1]]) }
      : { a: toLayer(d.a), b: toLayer(d.b), ...(d.c && { c: toLayer(d.c) }) }),
    w: labels[i].offsetWidth, h: labels[i].offsetHeight,
  })), box.width, box.height);
  laid.forEach((g, i) => {
    const el = labels[i];
    el.style.left = `${g.label.c[0]}px`;
    el.style.top = `${g.label.c[1]}px`;
    el.style.transform = `translate(-50%, -50%) rotate(${g.label.deg}deg)`;
    const group = svgEl("g", { "data-id": dims[i].id, class: dims[i].value == null ? "asked" : "" });
    for (const [p, q] of g.ext) group.append(svgEl("line", { x1: p[0], y1: p[1], x2: q[0], y2: q[1], class: "ext" }));
    for (const [p, q] of g.lines) group.append(svgEl("line", { x1: p[0], y1: p[1], x2: q[0], y2: q[1], class: "dim" }));
    if (g.arc) group.append(svgEl("path", { d: arcPath(g.arc), class: "dim" }));
    const o = g.outline;
    if (o) group.append(o.to - o.from >= 2 * Math.PI - 1e-6
      ? svgEl("circle", { cx: o.c[0], cy: o.c[1], r: o.r, class: "ext outline" })
      : svgEl("path", { d: arcPath(o), class: "ext outline" }));
    for (const a of g.arrows) group.append(svgEl("path", { d: arrowPath(a), class: "arrow" }));
    decor.append(group);
  });
  renderHandles(laid.map((g, i) => (dims[i].kind === "diameter" || dims[i].kind === "radius" ? fromLayer(g.arrows.at(-1).at) : undefined)));
}
{
  const svg = $("photo-svg");
  // Drag on the image to add a dim; drag an end point to move it.
  svg.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !photo.doc) return;
    const p = imagePoint(e);
    const d = { id: `p${Date.now().toString(36)}`, label: "", a: p, b: [...p], value: null };
    photo.doc.dims.push(d);
    photo.drag = { d, end: "b", fresh: true, x: e.clientX, y: e.clientY };
    svg.setPointerCapture(e.pointerId);
    renderPhoto();
  });
  svg.addEventListener("pointermove", (e) => {
    if (!photo.drag) return;
    const { d, end } = photo.drag, p = imagePoint(e);
    if (end !== "rim") d[end] = p;
    else if (d.kind === "diameter") d.r = Math.max(1, Math.hypot(p[0] - d.c[0], p[1] - d.c[1]));
    else d.b = p;
    renderPhoto();
  });
  const finish = (e) => {
    const g = photo.drag;
    photo.drag = null;
    if (!g) return;
    if (g.fresh && Math.hypot(e.clientX - g.x, e.clientY - g.y) < 8) {
      photo.doc.dims = photo.doc.dims.filter((x) => x !== g.d);
      return renderPhoto();
    }
    editDim(g.d);
    renderPhoto();
    if (g.fresh) $("photo-labels").querySelector(`[data-id="${g.d.id}"] input`)?.focus();
  };
  svg.addEventListener("pointerup", finish);
  svg.addEventListener("pointercancel", finish);
}
/** The added images of the file on screen, which go with the next message. */
function addedHere() {
  return photoList.filter((p) => added.has(p.name) && p.entry === opened.entry).map((p) => p.name);
}
function renderAdded() {
  const names = addedHere();
  $("added").replaceChildren(...names.map((name) => {
    const box = document.createElement("div");
    box.className = "thumb";
    const open = document.createElement("button");
    open.type = "button";
    open.title = open.ariaLabel = `Open ${name}`;
    const img = document.createElement("img");
    img.alt = "";
    img.src = photoUrl(name);
    open.append(img);
    open.onclick = () => (name === photo.name ? setView("model") : openPhoto(name));
    const drop = document.createElement("button");
    drop.type = "button";
    drop.className = "icon";
    drop.title = drop.ariaLabel = `Leave ${name} out of the next message`;
    drop.innerHTML = '<svg><use href="#i-x"/></svg>';
    drop.onclick = () => {
      added.delete(name);
      renderAdded();
    };
    box.append(open, drop);
    return box;
  }));
  updateSend();
}
/** Adds images one after another; they wait to go with the next message. */
async function addPhotos(files) {
  for (const file of files) await addPhoto(file);
}
/** Shrinks the image so the agent sees it at full size and saves it. */
async function addPhoto(file) {
  if (!file || !opened.entry) return;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return showBanner({ message: `Could not read ${file.name}`, hint: "Use a JPEG or PNG" });
  }
  const s = Math.min(1, PHOTO_PX / Math.max(bitmap.width, bitmap.height), Math.sqrt(PHOTO_AREA / (bitmap.width * bitmap.height)));
  const c = document.createElement("canvas");
  c.width = Math.round(bitmap.width * s);
  c.height = Math.round(bitmap.height * s);
  c.getContext("2d").drawImage(bitmap, 0, 0, c.width, c.height);
  const res = await post("/photo", { name: file.name, image: c.toDataURL("image/jpeg", 0.9), size: [c.width, c.height] });
  const d = await res.json();
  if (!res.ok) return showBanner({ message: d.error });
  const targetEntry = d.entry ?? opened.entry;
  if (!photoList.some((p) => p.name === d.name)) photoList.push({ name: d.name, entry: targetEntry, asked: 0 });
  added.add(d.name);
  view = "images"; // the browser shows what was just added
  renderAdded();
  renderGallery();
}
$("empty-photo").onclick = () => $("photo-file").click();
$("photo-file").onchange = () => {
  addPhotos([...$("photo-file").files]);
  $("photo-file").value = "";
};
stage.addEventListener("dragover", (e) => {
  if (opened.entry && e.dataTransfer.types.includes("Files")) e.preventDefault();
});
stage.addEventListener("drop", (e) => {
  e.preventDefault();
  addPhotos([...e.dataTransfer.files].filter((f) => f.type.startsWith("image/")));
});
$("show-model").onclick = () => setView("model");
$("show-images").onclick = () => setView("images");
$("all-photos").onclick = () => {
  lastPhoto = null;
  closePhoto();
};
$("photo-send").onclick = () => send();

// --- Conversation -----------------------------------------------------------
/** An image that went with a message; a click shows it large. One deleted since shows nothing. */
function sentImage(src, label, kind) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = kind;
  b.title = b.ariaLabel = label;
  const img = document.createElement("img");
  img.alt = "";
  img.onerror = () => b.remove();
  img.src = src;
  b.append(img);
  b.onclick = () => {
    $("sent-image").querySelector("img").src = src;
    $("sent-image").showModal();
  };
  return b;
}
$("sent-image").onclick = () => $("sent-image").close();
function addMessage(m) {
  const log = $("log");
  const el = document.createElement("div");
  el.className = `msg ${m.role === "user" ? "user" : m.kind}`;
  el.textContent = m.text;
  if (m.kind === "tool") el.title = m.text;
  const images = [
    ...(m.shot ? [sentImage(`/shot?name=${encodeURIComponent(m.shot)}`, "Your pins and strokes", "shot")] : []),
    ...(m.photos ?? []).map((name) => sentImage(photoUrl(name), name, "photo")),
  ];
  if (images.length) {
    const box = document.createElement("div");
    box.className = "sent";
    box.append(...images);
    el.prepend(box);
  }
  log.append(el);
  log.scrollTop = log.scrollHeight;
}
// --- Past sessions -----------------------------------------------------------
function historyError(text) {
  $("history-error").textContent = text;
  $("history-error").hidden = !text;
}
const when = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
$("open-history").onclick = async () => {
  historyError("");
  $("history-list").replaceChildren();
  $("history").showModal();
  const res = await post("/sessions", {});
  const d = await res.json();
  if (!res.ok) return historyError(d.error);
  const list = $("history-list");
  list.replaceChildren(...d.sessions.map((s) => {
    return row(s.title || "Untitled", when.format(s.updated), s.id === d.current, async () => {
      if (s.id === d.current) return $("history").close();
      const opened = await post("/session/open", { id: s.id });
      if (opened.ok) $("history").close();
      else historyError(`Opening the session failed: ${(await opened.json()).error}`);
    });
  }));
  if (!d.sessions.length) list.append(note("No past sessions in this project"));
};
$("history-close").onclick = () => $("history").close();
$("history").addEventListener("click", (e) => {
  if (e.target === $("history")) $("history").close();
});

// --- Agent picker: the agents on PATH, the one in use first -----------------------
let agents = [];
let agentId = null;
function renderAgent() {
  const found = agents.filter((a) => a.installed);
  const current = agents.find((a) => a.id === agentId);
  const btn = $("agent");
  btn.hidden = !found.length;
  $("agent-name").textContent = current?.name ?? "";
  btn.setAttribute("aria-label", `Agent: ${current?.name ?? ""}`);
  btn.title = running ? t("chat.stopToSwitchAgent") : t("chat.switchAgent");
  btn.disabled = running;
  $("no-agent").hidden = !!found.length;
  $("no-agent-list").replaceChildren(...agents.map((a) => {
    const item = document.createElement("div");
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = a.name;
    const code = document.createElement("code");
    code.textContent = a.install;
    item.append(name, code);
    return item;
  }));
}
// One menu serves the agent, model and thinking pickers, under the button that opened it.
let menuOwner = null;
function hideAgentMenu() {
  $("agent-menu").hidden = true;
  menuOwner?.setAttribute("aria-expanded", "false");
  menuOwner = null;
}
/** items: { label, dim?, current, disabled?, title?, pick } */
function openMenu(owner, items) {
  const again = menuOwner === owner;
  hideAgentMenu();
  if (again) return;
  const menu = $("agent-menu");
  menu.replaceChildren(...items.map((it) => {
    const b = row(it.label, it.dim ?? "", it.current, () => {
      if (it.disabled) return;
      hideAgentMenu();
      if (!it.current) it.pick();
    });
    b.setAttribute("role", "menuitemradio");
    b.setAttribute("aria-checked", String(it.current));
    // Not disabled, so its tooltip still shows.
    if (it.disabled) b.setAttribute("aria-disabled", "true");
    if (it.title) b.title = it.title;
    return b;
  }));
  const box = owner.getBoundingClientRect();
  menu.hidden = false;
  menu.style.left = `${Math.max(8, Math.min(box.left, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${box.bottom + 4}px`;
  menuOwner = owner;
  owner.setAttribute("aria-expanded", "true");
  menu.querySelector("button")?.focus();
}
$("agent").onclick = () => openMenu($("agent"), agents.map((a) => ({
  label: a.name,
  dim: a.installed ? "" : "Not installed",
  current: a.id === agentId,
  disabled: !a.installed,
  title: a.installed ? "" : a.install,
  pick: async () => {
    const res = await post("/agent", { id: a.id });
    if (!res.ok) addMessage({ role: "agent", kind: "error", text: (await res.json()).error });
  },
})));
addEventListener("pointerdown", (e) => {
  if (!$("agent-menu").hidden && !$("agent-menu").contains(e.target) && !menuOwner?.contains(e.target)) hideAgentMenu();
});
function noAgentError(text) {
  $("no-agent-error").textContent = text;
  $("no-agent-error").hidden = !text;
}
$("agents-check").onclick = async () => {
  const b = $("agents-check");
  b.disabled = true;
  noAgentError("");
  try {
    const res = await post("/agents", {});
    const d = await res.json();
    if (!res.ok) return noAgentError(d.error);
    // A found agent hides this panel; otherwise the press needs an answer.
    if (!d.installed.length) noAgentError("Still no agent found. Check that the install finished.");
  } catch {
    noAgentError("Could not reach Vibecad's server. Restart Vibecad.");
  } finally {
    b.disabled = false;
  }
};

// --- Model and thinking level of the agent in use; unset is the agent's default ------------
// The button by the mic names the model; its popover sets the level on a slider, and the model from a list.
let modelState = { model: null, effort: null, models: [], defaultModel: null, defaultEffort: null };
const titleCase = (s) => s[0].toUpperCase() + s.slice(1);
const nameOf = (id) => modelState.models.find((m) => m.id === id)?.name ?? id;
/** The model in use: the picked one, else the agent's default. */
const current = () => {
  const id = modelState.model ?? modelState.defaultModel;
  return { id, entry: modelState.models.find((m) => m.id === id) };
};
const modelName = () => (current().id ? nameOf(current().id) : "Default model");
/** The level in use: the picked one, else the agent's default for the model. */
const effortInUse = () => modelState.effort ?? modelState.defaultEffort ?? current().entry?.defaultEffort ?? null;
/** The levels of the model in use; when it is unknown, every level some model has, in order. */
function efforts() {
  const { entry } = current();
  return entry ? entry.efforts : [...new Set(modelState.models.flatMap((x) => x.efforts))];
}
function renderModel() {
  const show = !$("agent").hidden && modelState.models.length > 0;
  $("model").hidden = !show;
  $("model").querySelector("span").textContent = modelName();
  $("model").setAttribute("aria-label", `Model: ${modelName()}`);
  if (!show) hideModelPop();
  else if (!$("model-pop").hidden) renderModelPop();
  if ($("settings").open) renderSettings();
}
/** Draws the slider at step i of levels; -1 draws no thumb, for the default. */
function drawSlider(levels, i) {
  const el = $("effort-slider");
  const at = (j) => `calc(var(--pad) + (100% - 2 * var(--pad)) * ${levels.length > 1 ? j / (levels.length - 1) : 0.5})`;
  const parts = [];
  if (i >= 0) {
    const fill = document.createElement("div");
    fill.className = "fill";
    fill.style.width = `calc(${at(i)} + var(--pad))`;
    parts.push(fill);
  }
  levels.forEach((_, j) => {
    if (j <= i) return;
    const dot = document.createElement("div");
    dot.className = "dot";
    dot.style.left = at(j);
    parts.push(dot);
  });
  if (i >= 0) {
    const thumb = document.createElement("div");
    thumb.className = "thumb";
    thumb.style.left = at(i);
    parts.push(thumb);
  }
  el.replaceChildren(...parts);
  el.setAttribute("aria-valuemin", "0");
  el.setAttribute("aria-valuemax", String(Math.max(0, levels.length - 1)));
  el.setAttribute("aria-valuenow", String(Math.max(0, i)));
  el.setAttribute("aria-valuetext", i >= 0 ? titleCase(levels[i]) : "Default");
}
/** The level as a label: a default one says so. */
function effortLabel() {
  const e = effortInUse();
  if (modelState.effort) return `${titleCase(e)} thinking`;
  return e ? `Default thinking (${titleCase(e)})` : "Default thinking";
}
function renderModelPop() {
  const levels = efforts();
  $("model-list-open").querySelector("span").textContent = modelName();
  $("effort-name").textContent = effortLabel();
  $("effort-reset").disabled = !modelState.effort;
  $("effort-slider").hidden = levels.length === 0;
  drawSlider(levels, levels.indexOf(effortInUse()));
  const { defaultModel } = modelState;
  $("model-list").replaceChildren(
    ...[{ id: null, name: defaultModel ? `Default (${nameOf(defaultModel)})` : "Default" }, ...modelState.models].map((m) => {
      const b = row(m.name, "", m.id === modelState.model, () => {
        showModelList(false);
        if (m.id !== modelState.model) pickModel(m.id, modelState.effort);
      });
      b.setAttribute("role", "menuitemradio");
      b.setAttribute("aria-checked", String(m.id === modelState.model));
      return b;
    }),
  );
}
function showModelList(on) {
  $("effort-view").hidden = on;
  $("model-list").hidden = !on;
  (on ? $("model-list").querySelector("[aria-current]") ?? $("model-list").querySelector("button") : $("effort-slider")).focus();
}
function hideModelPop() {
  $("model-pop").hidden = true;
  $("model").setAttribute("aria-expanded", "false");
}
$("model").onclick = () => {
  if (!$("model-pop").hidden) return hideModelPop();
  hideAgentMenu();
  const pop = $("model-pop");
  pop.hidden = false;
  renderModelPop();
  $("effort-view").hidden = false;
  $("model-list").hidden = true;
  const box = $("model").getBoundingClientRect();
  pop.style.left = `${Math.max(8, Math.min(box.left, innerWidth - pop.offsetWidth - 8))}px`;
  // Anchored by its bottom, so the taller model list grows upward.
  pop.style.bottom = `${innerHeight - box.top + 8}px`;
  $("model").setAttribute("aria-expanded", "true");
  pop.focus();
};
$("model-list-open").onclick = () => showModelList(true);
$("effort-reset").onclick = () => pickModel(modelState.model, null);
function pickModel(model, effort) {
  // Shown at once; the server's hello confirms it.
  modelState = { ...modelState, model, effort };
  renderModel();
  post("/model", { model, effort }).then(async (res) => {
    if (!res.ok) addMessage({ role: "agent", kind: "error", text: (await res.json()).error });
  });
}
const pickEffort = (i) => {
  const levels = efforts();
  if (levels[i] && levels[i] !== modelState.effort) pickModel(modelState.model, levels[i]);
};
{
  const slider = $("effort-slider");
  const stepAt = (x) => {
    const n = efforts().length;
    const box = slider.getBoundingClientRect();
    const pad = 14;
    return Math.round(Math.min(1, Math.max(0, (x - box.left - pad) / (box.width - 2 * pad))) * (n - 1));
  };
  let dragging = false;
  slider.addEventListener("pointerdown", (e) => {
    dragging = true;
    slider.setPointerCapture(e.pointerId);
    drawSlider(efforts(), stepAt(e.clientX));
  });
  slider.addEventListener("pointermove", (e) => {
    if (dragging) drawSlider(efforts(), stepAt(e.clientX));
  });
  slider.addEventListener("pointerup", (e) => {
    if (!dragging) return;
    dragging = false;
    pickEffort(stepAt(e.clientX));
  });
  slider.addEventListener("keydown", (e) => {
    const n = efforts().length;
    const i = efforts().indexOf(effortInUse());
    const to = { ArrowLeft: i - 1, ArrowDown: i - 1, ArrowRight: i + 1, ArrowUp: i + 1, Home: 0, End: n - 1 }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    pickEffort(Math.min(n - 1, Math.max(0, to)));
  });
}
$("model-pop").addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  e.stopPropagation();
  if (!$("model-list").hidden) return showModelList(false);
  hideModelPop();
  $("model").focus();
});
addEventListener("pointerdown", (e) => {
  // The path, not contains(): the slider redraws under the pointer first, detaching the target.
  const path = e.composedPath();
  if (!$("model-pop").hidden && !path.includes($("model-pop")) && !path.includes($("model"))) hideModelPop();
});

function setRunning(on, queued = 0) {
  running = on;
  if (on && menuOwner === $("agent")) hideAgentMenu();
  renderAgent();
  renderModel();
  updateSend();
  const q = $("queued");
  q.hidden = queued === 0;
  q.textContent = `${queued} waiting for the agent`;
  $("new-session").disabled = $("open-history").disabled = on || !opened.root;
}
function updateSend() {
  const send = $("send");
  const images = addedHere().length;
  const stop = running && !input.value.trim() && !images;
  const label = stop ? t("chat.stopAgent") : images ? (images === 1 ? t("chat.modelFromOneImage") : t("chat.modelFromImages", { count: images })) : t("chat.send");
  send.className = `icon ${stop ? "danger" : "primary"}`;
  send.setAttribute("aria-label", label);
  send.title = label;
  send.querySelector("use").setAttribute("href", stop ? "#i-stop" : "#i-send");
  send.dataset.stop = stop ? "1" : "";
  const target = opened.entry || photo.name || !!opened.root;
  send.disabled = !stop && !target;
  input.disabled = !target;
  $("mic").disabled = !target || $("composer").classList.contains("transcribing");
  renderPhotoSend();
}
function insertToken(n) {
  if (listening) {
    speechTokens.push({ n, t: (performance.now() - speechStart) / 1000 });
    renderSpeech();
    return;
  }
  const v = input.value;
  input.value = `${v}${v && !v.endsWith(" ") ? " " : ""}[${n}] `;
  updateSend();
}
function payload() {
  const out = [];
  for (const r of refs) {
    if (r.stroke) {
      for (const f of r.faces) out.push({ n: r.n, part: f.part, face: f.face, point: f.point.toArray() });
    } else out.push({ n: r.n, part: r.part, ...(r.cut ? { cut: true } : { face: r.face }), point: r.point.toArray() });
  }
  return out;
}
/** Sends the draft. Added images and an open one go along, the open one with the person's dims when they changed. */
async function send() {
  const text = input.value.trim();
  const changed = dimsChanged();
  const images = addedHere();
  if (!opened.root) return;
  if (!text && !changed.length && !images.length) return;
  const body = { text, refs: payload(), pose: movedJoints(), ...(model && { screenshot: screenshot() }) };
  if (refs.length) body.marked = true;
  if (section && model) body.section = { normal: sectionPlane.normal.toArray(), point: sectionPlane.coplanarPoint(new THREE.Vector3()).toArray() };
  if (photo.name) body.photo = { name: photo.name };
  if (changed.length) body.dims = Object.fromEntries(changed.map((name) => [name, name === photo.name ? photo.doc.dims : drafts.get(name).dims]));
  if (images.length) body.photos = images;
  input.value = "";
  clearRefs();
  for (const name of images) added.delete(name);
  renderAdded();
  const res = await fetch("/feedback", { method: "POST", body: JSON.stringify(body) });
  if (res.ok) {
    for (const name of changed) drafts.delete(name);
    if (changed.includes(photo.name)) {
      photo.edited.clear();
      photo.removed.clear();
    }
    updateSend();
  }
  if (!res.ok) {
    for (const name of images) added.add(name);
    renderAdded();
  }
  if (!res.ok) {
    input.value = text;
    addMessage({ role: "agent", kind: "error", text: "Sending failed because the preview server did not accept it. Check that vibecad dev is running, then send again." });
    updateSend();
  }
}
$("composer").addEventListener("submit", (e) => {
  e.preventDefault();
  if ($("send").dataset.stop) fetch("/stop", { method: "POST" });
  else send();
});
input.addEventListener("input", updateSend);
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});
$("draw").onclick = () => setDraw(!drawMode);
$("fit").onclick = fit;
$("new-session").onclick = () => fetch("/session/new", { method: "POST" });

// --- Voice: Whisper runs in the app; pins made while talking land where they were said ---
// The OS language picks Whisper's; without one it translates to English.
const SPEECH_LANG = (navigator.language || "en").split("-")[0];
let recorder = null;
let listening = false;
let stopWanted = false;
let speechStart = 0;
let speechBase = "";
let speechTokens = [];
let voiceReady = false;
/** The draft: what was typed before, then the words heard, each pin after the words said before it. */
function renderSpeech(words = []) {
  let out = "", i = 0;
  for (const t of [...speechTokens].sort((a, b) => a.t - b.t)) {
    while (i < words.length && (words[i].start + words[i].end) / 2 <= t.t) out += words[i++].text;
    out += ` [${t.n}] `;
  }
  while (i < words.length) out += words[i++].text;
  input.value = `${speechBase} ${out}`.replace(/ {2,}/g, " ").trimStart();
  updateSend();
}
function micNote(text, error) {
  const el = $("mic-error");
  el.textContent = text;
  el.classList.toggle("note", !error);
  el.hidden = !text;
}
/** idle, listening or transcribing. */
function setMic(state) {
  const mic = $("mic");
  const on = state === "listening";
  mic.className = `icon${on ? " danger" : ""}`;
  mic.querySelector("use").setAttribute("href", on ? "#i-stop" : "#i-mic");
  mic.setAttribute("aria-label", on ? t("chat.stopTalking") : t("chat.talk"));
  mic.title = mic.getAttribute("aria-label");
  $("composer").classList.toggle("listening", on);
  $("composer").classList.toggle("transcribing", state === "transcribing");
  updateSend();
}
async function startListening() {
  if (listening || $("composer").classList.contains("transcribing") || (!opened.entry && !photo.name)) return;
  micNote("");
  listening = true;
  stopWanted = false;
  speechBase = input.value;
  speechTokens = [];
  speechStart = performance.now();
  setMic("listening");
  // Loading the model while the person talks hides most of its start.
  fetch("/voice/load", { method: "POST" }).then((r) => r.json()).then((d) => (voiceReady = d.ready), () => {});
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch {
    listening = false;
    setMic("idle");
    return micNote("Voice input failed because microphone access is blocked. Allow vibecad in the system's microphone settings, then try again.", true);
  }
  if (!listening) return stream.getTracks().forEach((t) => t.stop());
  const chunks = [];
  const r = (recorder = new MediaRecorder(stream));
  r.ondataavailable = (e) => chunks.push(e.data);
  r.onstart = () => (speechStart = performance.now());
  r.onstop = () => {
    stream.getTracks().forEach((t) => t.stop());
    if (!r.cancelled) transcribeSpeech(new Blob(chunks, { type: r.mimeType }));
  };
  r.start();
  if (stopWanted) r.stop();
}
async function transcribeSpeech(blob) {
  listening = false;
  recorder = null;
  setMic("transcribing");
  micNote(voiceReady ? "Transcribing..." : "Loading the speech model. The first time downloads about 260 MB.");
  // A tap too short to record anything leaves the draft as it was.
  const ctx = new AudioContext({ sampleRate: 16000 });
  const audio = await ctx.decodeAudioData(await blob.arrayBuffer()).catch(() => null).finally(() => ctx.close());
  if (!audio) {
    micNote("");
    renderSpeech();
    return setMic("idle");
  }
  try {
    const res = await fetch(`/voice?lang=${SPEECH_LANG}`, { method: "POST", body: audio.getChannelData(0) });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error);
    voiceReady = true;
    micNote("");
    renderSpeech(d.words);
    setMic("idle");
    send();
  } catch (e) {
    renderSpeech();
    setMic("idle");
    micNote(`Voice input failed (${e.message}). Try again, or type instead.`, true);
  }
}
function stopListening() {
  if (!listening) return;
  if (recorder) recorder.stop();
  else stopWanted = true;
}
/** Ends voice input without sending, keeping the pins made as the draft. */
function cancelListening() {
  if (!listening) return;
  if (recorder) {
    recorder.cancelled = true;
    recorder.stop();
  }
  listening = false;
  recorder = null;
  renderSpeech();
  setMic("idle");
}
$("mic").onclick = () => (listening ? stopListening() : startListening());

// --- Keyboard ---------------------------------------------------------------
const typing = () => document.activeElement === input || ["number", "text", "textarea"].includes(document.activeElement?.type) || $("picker").open || $("call-edit").open || $("sent-image").open;
addEventListener("keydown", (e) => {
  if (!$("file-menu").hidden && e.key === "Escape") return hideFileMenu();
  if (!$("agent-menu").hidden && e.key === "Escape") return hideAgentMenu();
  if ((e.metaKey || e.ctrlKey) && (e.key === "e" || e.key === "E") && !$("picker").open) {
    e.preventDefault();
    return exportOpenFile();
  }
  if (typing()) {
    if (e.key === "Escape" && !$("picker").open) document.activeElement.blur();
    return;
  }
  if (e.code === "Space") {
    e.preventDefault();
    if (!e.repeat) startListening();
  }
  else if (e.key === "i" || e.key === "I") setView(view === "model" ? "images" : "model");
  else if (e.key === "d" || e.key === "D") setDraw(!drawMode);
  else if (e.key === "f" || e.key === "F") fit();
  else if (e.key === "x" || e.key === "X") toggleSection();
  else if ((e.metaKey || e.ctrlKey) && (e.key === "z" || e.key === "Z") && netUndo.length) {
    e.preventDefault();
    undoNetMove();
  }
  else if (e.key === "Escape" && sectionArmed) {
    sectionArmed = false;
    renderSectionBar();
  }
  else if (e.key === "Escape") {
    setSection(null);
    setPeek(null);
    openNet(null);
    clearRefs();
    clearMeasure();
    input.value = "";
    updateSend();
    setDraw(false);
  }
});
addEventListener("keyup", (e) => {
  if (e.code === "Space" && !typing()) stopListening();
});

// --- Server events ----------------------------------------------------------
let bannerClosed = null; // the closed error's text, kept hidden until a different one comes
function showBanner(error) {
  const b = $("banner");
  const text = error && (error.hint ? `${error.message}. ${error.hint}` : error.message);
  const where = error?.src ? `${error.src.file}:${error.src.line}` : "";
  if (!error) bannerClosed = null;
  b.hidden = !error || bannerClosed === text + where;
  if (b.hidden) return;
  const msg = document.createElement("div");
  msg.className = "text";
  msg.textContent = text;
  const body = document.createElement("div");
  body.append(msg);
  if (where) {
    const w = document.createElement("div");
    w.className = "where";
    w.textContent = where;
    body.append(w);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "icon";
  close.ariaLabel = close.title = t("common.close");
  close.innerHTML = '<svg><use href="#i-x"/></svg>';
  close.onclick = () => { bannerClosed = text + where; b.hidden = true; };
  b.replaceChildren(body, close);
}
const events = new EventSource("/events");
let desktopReady = false;
events.onmessage = (ev) => {
  const e = JSON.parse(ev.data);
  if (e.type === "hello") {
    applyProject(e);
    $("log").replaceChildren();
    e.log.forEach(addMessage);
    agents = e.agents;
    agentId = e.agent;
    applyViewControls({ mouse: e.mouse, rotation: e.rotation });
    modelState = { model: e.model, effort: e.effort, models: e.models, defaultModel: e.defaultModel, defaultEffort: e.defaultEffort };
    onboarded = e.onboarded !== false;
    setRunning(e.running, e.queued);
    if ($("onboarding").open) {
      renderOnboardingAgents();
      renderOnboardingView();
    } else if (!desktopReady && !onboarded) {
      openOnboarding(0);
    }
    languageSetting = e.language ?? "auto";
    void initI18n(languageSetting).then(() => {
      applyI18n(document);
      renderEmpty();
      renderSettings();
      if ($("onboarding").open) renderOnboarding();
      renderAgent();
      renderModel();
      updateSend();
      renderMeasure();
      if (!configWarningShown && e.configWarnings?.length) {
        configWarningShown = true;
        showBanner({ message: t("banner.configIgnored", { warnings: e.configWarnings.join("; ") }) });
      }
    });
    if (!desktopReady) {
      desktopReady = true;
      requestAnimationFrame(() => window.vibecadDesktop?.ready());
    }
  } else if (e.type === "entry") {
    applyEntry(e);
  } else if (e.type === "progress") {
    if (buildPending && e.file === opened.entry) showProgress(true, e.done, e.total);
  } else if (e.type === "files") {
    opened = { ...opened, files: e.files, truncated: e.truncated };
    renderTree();
    renderEmpty();
  } else if (e.type === "photos") {
    photosChanged(e);
  } else if (e.type === "message") {
    addMessage(e);
  } else if (e.type === "status") {
    setRunning(e.running, e.queued);
  } else if (e.type === "reset") {
    $("log").replaceChildren();
  } else if (e.type === "show") {
    const part = parts.get(e.part);
    if (!part) return;
    const faces = e.face ? part.info.faces.filter((f) => f.id === e.face || f.name === e.face) : part.info.faces;
    for (const f of faces) flashOverlays.push(overlayFor(e.part, f.id, flashMaterial));
    if (faces.length) flashUntil = performance.now() + 4000;
  }
};
window.vibecad = { parts: () => parts, refs, measured, camera, controls };
dark.addEventListener("change", () => {
  edgeMaterial.color.set(dark.matches ? 0x0d0e10 : 0x24262b);
});
edgeMaterial.color.set(dark.matches ? 0x0d0e10 : 0x24262b);
resize();
