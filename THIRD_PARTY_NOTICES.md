# Third-Party Notices

Vibecad is licensed under Apache-2.0 (see `LICENSE`). It bundles the
components below under their own licenses.

## Open CASCADE Technology (OCCT)

- Used via: `occt-wasm` (`node_modules/occt-wasm/dist/occt-wasm.wasm`)
- License: LGPL-2.1-only (see `licenses/LGPL-2.1.txt`)
- Source: https://github.com/Open-Cascade-SAS/OCCT and
  https://github.com/andymai/occt-wasm

The WASM file ships as a separate, unmodified file. You may replace it with
your own build of the same library.

## Manifold

- Used via: `manifold-3d` (`node_modules/manifold-3d/manifold.wasm`)
- License: Apache-2.0 (see `node_modules/manifold-3d/LICENSE`)
- Source: https://github.com/elalish/manifold

## Clipper2

- Used via: compiled into `manifold-3d`'s `manifold.wasm`
- License: BSL-1.0 (see `licenses/BSL-1.0.txt`)
- Source: https://github.com/AngusJohnson/Clipper2
