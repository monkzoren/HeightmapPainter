<p align="center">
  <img src="assets/icon.svg" width="72" alt="">
</p>

<h1 align="center">Heightmap Painter</h1>

<p align="center">
  <b>Generate, sculpt, erode and paint game terrain on your own computer, then send it to Unreal, Unity, Houdini or Blender.</b><br>
  Free desktop app for Windows, macOS and Linux. Offline: nothing leaves your machine.
</p>

<p align="center">
  <a href="https://github.com/monkzoren/HeightmapPainter/releases/latest"><b>⬇ Download the latest release</b></a>
  &nbsp;·&nbsp; <a href="#features">Features</a>
  &nbsp;·&nbsp; <a href="unreal/README.md">Unreal live link</a>
  &nbsp;·&nbsp; <a href="docs/colour-from-data.md">Colours from real data</a>
</p>

<p align="center">
  <img src="docs/images/hero.jpg" alt="Heightmap Painter: an 8 km Wadi Rum-style desert in the 3D satellite view, with the Surface panel open">
</p>

## What it does

1. **Start a terrain.** Use a generator (hills, mountains, alpine peaks, dunes, Wadi Rum jebels, mesas, canyons, islands) or open a heightmap you already have.
2. **Shape it.** Sculpt with brushes in 2D or right on the 3D view. Hydraulic and thermal erosion run on their own layer, so you can dial them back.
3. **Paint the surface.** Sand, rock, scree and runoff grow from the terrain itself: erosion, flow and wind are simulated on your heights. Pick a look (Sahara, Namib, Wadi Rum, Rub' al Khali), calibrate it to a reference photo, and touch it up with paint brushes.
4. **Use it in your engine.** Export heightmaps, weightmaps, splat, albedo and satellite images, or send the paint straight into an Unreal landscape with the live link.

| | |
|---|---|
| <img src="docs/images/sculpt.jpg" alt="Sculpt workspace: 3D shaded relief with the layer stack"> | <img src="docs/images/new-terrain.jpg" alt="New terrain dialog with generator presets and live preview"> |
| **Sculpt** with non-destructive layers, in 2D or 3D | **Generate** from presets with a live preview |
| <img src="docs/images/surface-top.jpg" alt="Top-down satellite view of desert jebels"> | <img src="docs/images/dunes-3d.jpg" alt="3D view of a Sahara dune sea"> |
| **Satellite view**: colours calibrated on real imagery | **Dune seas** shaped by wind, with matching sand colours |
| <img src="docs/images/unreal.jpg" alt="Unreal live link dialog: the tiles of a World Composition world, with Send and Live"> | <img src="docs/images/export.jpg" alt="Export dialog with engine presets"> |
| **Unreal live link**: pull a landscape or World Composition tiles, send heights and paint layers back | **Export** presets with the exact import scale values |

## Download

Get the [latest release](https://github.com/monkzoren/HeightmapPainter/releases/latest):

| System | File |
|---|---|
| Windows 10 / 11 | `HeightmapPainter-portable.exe` (just run it), or the `-setup.exe` / `.msi` installer |
| macOS (Apple Silicon) | `.dmg` |
| Linux | `.AppImage` or `.deb` |
| Unreal Engine 5.2 plugin | `HeightmapPainterLink-plugin.zip`: see [unreal/README.md](unreal/README.md) |

> The builds aren't code-signed yet. On Windows, choose **More info → Run anyway** at the SmartScreen prompt. On macOS, right-click the app and choose **Open**.

## Features

| | |
|---|---|
| **New terrain** | Presets with live previews: rolling hills, mountains, alpine peaks, dunes, Wadi Rum jebels, desert mesas, canyons, island, flat, and landforms worn by rain: glaciated alps, rounded ranges, karst towers, volcano, fjords, canyon country, badlands, barchan and linear dunes, sand sea, cratered plain. **Weathering** adds that wear to any of them. Tune scale, detail, roughness, warp, island falloff, terraces and height; reroll the seed. Unreal (505 … 4033) and Unity (513 … 4097) sizes. |
| **Open** | 16-bit PNG, R16 / RAW (16-bit, either byte order, size auto-detected), R32 float, uncompressed TIFF (16-bit or float), and 8-bit images. Set world size and height range, or type the Unreal Z scale. Drop a file on the window to open it. |
| **Layers** | Every edit is non-destructive: a stack of height layers with **Add**, **Replace**, **Max** and **Min** blending, opacity, hide, lock, rename, reorder (drag), duplicate, merge down. Erosion and filters land on their own layer, so opacity becomes an "amount" slider. |
| **Sculpt** | Raise / lower, smooth, flatten (Alt+click picks a height; raise-only / lower-only), terrace, noise, erode (water droplets under the brush), ramp / road between two heights, pick height. Size, strength, hardness, pen pressure. Works in 2D and directly on the 3D view. |
| **Process** | Hydraulic erosion, thermal erosion, smooth (with "keep fine detail"), terraces, add noise (optionally only on slopes), edge falloff / island, levels, normalise, invert, resize. Fast ones preview live; erosion previews before you apply. |
| **Surface** | Droplet erosion, basin fill, flow accumulation and wind transport, all measured on your terrain, drive the albedo, splat, weightmaps and a layer index. Five layer colours and two mineral tints, looks you can save and load, paint-over brushes (silt, debris, flow, bare rock, erase). The *Desert* colour model is calibrated on Sentinel-2 imagery over the Copernicus DEM ([how](docs/colour-from-data.md)). **Calibrate** fits the colours to your own reference photo of the same area; **Match** takes them from any photo. |
| **View** | 2D or 3D (orbit, pan, zoom). Display as shaded relief, raw height, elevation colours, slope, satellite or the surface maps; wipe-compare against a reference. Overlays: contour lines, water plane, clipped-height warning. Sun direction and height, 3D height exaggeration. Live readout of position, height in metres and slope. |
| **Shapes** | Non-destructive hills, plateaus, pits, ridges and levelled areas, and landforms you draw: canyons with stepped walls, gorges, fjords, river valleys, mountain ranges, mesas and volcanic cones (Layers → the circle button). Each is a layer described by a footprint (ellipse, rectangle, line or a drawn outline) and a falloff: drag its handles on the terrain in 2D or 3D to move, size and turn it, bend a ridge along a curve by dragging its line or draw its path freehand (**Draw path**), give a plateau, pit or levelled area any outline by drawing a loop (**Draw outline**), click a point of a ridge to give it a width and height of its own (or, on a levelled line, a level of its own: a road that slopes), and set height, profile and edge roughness in the layer's properties. A shape can raise or lower the ground, level it to a height, or apply a process (noise, terraces, smoothing, levels) inside itself only. **Rasterise** turns it into a sculpt layer. |
| **Surfaces** | The surface is a stack, like the layers. Over the **Base** (the whole terrain) you add surfaces (Surface workspace → **Surfaces** → +), each with a look of its own: its **surface type** (Desert, Sediment, Alpine, sixteen biomes from rainforest and savanna to the Moon, Mars and Triton, or one you make: a node graph that makes the colour and the layers and decides which settings you get. **Edit nodes…** opens it in the node editor, **New type** starts one, and your types are saved with the project, in a library for all projects, or as files to share; see [docs/surface-types.md](docs/surface-types.md)), its colours and its settings. Each has a mask that says where it shows: the area of one or more **shapes or biomes** (it follows the shape when it moves), what you **paint** with the Surface mask brush (M; Alt paints it out), or the whole terrain, optionally limited to a **height or slope range** (plateau tops, basin floors, cliffs). From a shape, **Surface → New surface…** in its layer settings does it in one step. The albedo, satellite view, splat, weights and index map all come out blended across the surfaces. The simulation and the wind direction are shared by all of them. |
| **Biomes** | Tick **Biome** on a shape: its area can then colour the surface (as silt, debris, water, rock or its own colour) and be sent to Unreal as a paint layer. Neighbouring biomes cross-fade over a blend band instead of meeting in a line. With the live link, actors tagged `Biome:Name` in Unreal become biome layers that follow the actor. |
| **Node graphs** | A node graph layer (Layers → the circle button → Node graph) makes its result from the terrain below it through nodes you wire up: generator, noise, terraces, smooth, levels, edge falloff, thermal and hydraulic erosion, normalise, invert, slope, height and shape masks, mix by mask, blend. A shape node is placed on the terrain with the same handles as a shape layer: select it in the editor. Erosion is worked out in a background worker: the terrain keeps showing the node's previous result until the new one is ready. The editor is a canvas that pans and zooms, with a searchable node library on the left, the selected node's settings on the right and an overview map. Drag from a node's output to an input to connect (drop on the empty canvas to pick a new node); right-click the canvas, a node, a connection or a dot for what can be done with it; select several nodes with a drag or Shift-click to move, copy, paste, duplicate or delete them; Tab searches for a node to add. Every node shows a small preview of what it makes. The node marked **Result** is what the layer becomes. Every change is an undo step, and only the nodes downstream of a change are recomputed. |
| **Export** | Presets for **Unreal** (16-bit PNG or R16 + the exact X/Y/Z scale to type in), **Unity** (RAW, Windows or Mac byte order, 2ⁿ+1 sizes), **Houdini** (zip with 16-bit masks, simulation layers and a loader script), **Blender / generic** (PNG, OBJ mesh, normal map). Also R32 float in metres, slope mask, albedo, satellite image, splat, weightmaps, index. Resample on export; pick a folder once and exports overwrite in place. <kbd>Ctrl+Shift+E</kbd> repeats the last export. |
| **Unreal live link** | A small editor plugin for **Unreal Engine 5.2** ([unreal/](unreal/README.md)). Press **Unreal** in the top bar to pull a landscape's heights straight from the open level, paint the surface here, read your existing **paint layers** to colour the surface (as silt, debris, water, rock or a colour ramp), then send it back as the **heightmap** (in an edit layer of its own), **paint-layer weights** (you choose which weight, mask or colour layer goes to which of your layers) and/or **textures** (weights RGB, albedo, satellite). In a **World Composition** world it lists every tile, loads and unloads tiles for you, and pulls several tiles as one terrain that goes back without opening the borders between them. **Live** re-reads the landscape whenever you sculpt it in Unreal and re-sends whenever you change the paint here. |
| **Large worlds (preview)** | **New ▾ → New large world…** opens a workspace for worlds from 5 to 200 km across at down to 0.5 m per sample. Nothing is held whole: the world is a quadtree of 128-sample tiles, baked in the background only where you look and only as finely as you look, and drawn with continuous level of detail. Generated ground, sculpt layers and an erosion layer stack as usual. A brush writes at the level of detail that fits its size, so a 20 km stroke costs what a 20 m one does; sculpted tiles are the only heights saved to disk, and they are read back as they are needed. Erosion runs once over the whole world at a coarse level and then adds finer detail per tile, in overlapping blocks that cross-fade, so tiles meet without seams. **Export** bakes full-resolution tiles for Unreal World Composition (shared border rows, `_x0_y0` names, the scale to type in) or one overview image. See [docs/large-worlds.md](docs/large-worlds.md) for how it works and what it does not do yet. |
| **Projects** | Autosaved to a library folder (Documents/Heightmap Painter by default). Put it in Google Drive, Dropbox or OneDrive to sync. Projects strip at the bottom edge, searchable gallery with <kbd>Ctrl+H</kbd>. Undo / redo for every stroke, process and layer change. |
| **Clean by default** | Tool options appear in a small bar only for the active tool. The projects strip hides until you move to the bottom edge; the layers panel can be pinned or left to slide in, and its cards and sections fold away (click a title) and stay folded. <kbd>Tab</kbd> toggles focus mode. |

<details>
<summary><b>Keyboard shortcuts</b></summary>

| Key | Action | Key | Action |
|---|---|---|---|
| H | Navigate | B | Raise / lower (Alt lowers) |
| S | Smooth | F | Flatten (Alt+click picks height) |
| T | Terrace | N | Noise |
| E | Erode | R | Ramp / road |
| I | Pick height | ` | 2D / 3D |
| [ / ] | Brush size (Alt+wheel too) | Shift+[ / ] | Brush hardness |
| 1 … 9, 0 | Strength 10 % … 100 % | Shift+1 … 9 | Display mode |
| Space+drag | Pan (orbit in 3D) | Right-drag | Pan |
| Ctrl+0 / Ctrl+1 | Fit / 100 % | Tab | Focus mode |
| Ctrl+Z / Ctrl+Shift+Z | Undo / redo | Ctrl+N / Ctrl+O | New terrain / open heightmap |
| Ctrl+E / Ctrl+Shift+E | Export / repeat last export | Ctrl+S | Save now (it autosaves anyway) |
| Ctrl+Shift+N | New layer | Ctrl+J | Duplicate layer |

Surface workspace: S silt, D debris, W flow, K bare rock, E erase, M surface mask (Alt paints it out). On macOS, use ⌘ for Ctrl.

</details>

## Develop

Built like [SnapNote](https://github.com/monkzoren/SnapNote): [Tauri 2](https://tauri.app) (Rust backend, system webview) and a dependency-free TypeScript + WebGL2 front end.

Requirements: Node 20+, Rust (stable), and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS.

```bash
npm install
```

```bash
npm run tauri dev
```

runs the app with hot reload. `npm run tauri build` makes a release build with installers in `src-tauri/target/release/bundle`, and `npm test` runs the unit tests.

`npm run dev` alone serves the whole app in a normal browser (Chrome / Edge) with a fallback backend: projects in IndexedDB, files through the browser's open / save pickers.

Every push builds Windows, macOS and Linux packages in GitHub Actions (**Actions → Build → Artifacts**); green builds of `main` are published as a release.

<details>
<summary><b>How it works</b></summary>

- **Heights are floats.** Every layer is a `Float32Array` (0 = bottom, 1 = top of the height range), so sculpting and erosion never band. 16-bit is only the export format.
- **Layers composite on the CPU, only where something changed.** A brush stroke recomposites its own rectangle and uploads just that region to an `R32F` texture.
- **One WebGL2 renderer** draws the 2D map (per-pixel bilinear height, hillshade, overlays) and the 3D mesh (vertex shader displacement from the same texture, per-pixel normals). The surface look renders per pixel in 2D, is baked once for 3D, and renders in strips at full resolution for export. Each surface over the base is one more pass with its own settings, laid over the result through its mask.
- **Undo is tile-based.** Before a stroke first touches a 64 × 64 tile of a layer, that tile is copied; undo and redo swap tiles back. A stroke on a 4k map costs only what it touched.
- **Heavy work runs in workers:** generators and processes in one, the surface simulation (which keeps its cache so wind re-runs instantly) in another. Long jobs show progress and can be cancelled.
- **Erosion works on real slopes:** heights are converted to metres per texel first, so the result doesn't depend on resolution or height range.
- **The Unreal link** goes through the Rust backend to `127.0.0.1` only; the plugin refuses anything that isn't local or comes from a browser. `tools/unreal-mock/server.mjs` stands in for the editor during development.

```
src/                     front end (TypeScript)
  core/terrain.ts        layers, compositing, sampling, resampling
  core/brush.ts          sculpt brushes and the ramp tool
  core/history.ts        tile-based undo / redo
  core/generate.ts       terrain generators
  core/filters.ts        erosion and processes
  core/graph.ts          evaluation core: operator graph, tiled and cached by content
  core/ops.ts            the operators (blend, processes, generator); the layer stack as a graph
  core/shapes.ts         shape layers: ellipse, rectangle and line footprints with a falloff
  core/nodegraph.ts      node graph layers: the editable graph and its edits
  core/surface.ts        surface (sediment & albedo) settings, surfaces over the base and their masks
  core/surftype.ts       surface types: the node graph behind a look, compiled to the surface shader
  core/calibrate.ts      colour calibration from a reference photo
  workers/               terrain jobs, surface simulation
  render/                WebGL2 renderer and shaders
  io/formats.ts          PNG / RAW / TIFF / OBJ / ZIP readers and writers
  link/                  Unreal live link (protocol, controller)
  ui/                    panels, dialogs, project library
  export.ts              export presets and writers
  project.ts             project files
  platform.ts            backend bridge (Tauri / browser fallback)
src-tauri/src/           backend (Rust)
  library.rs             projects on disk, index, library folder
  files.rs               open / save dialogs, writes limited to paths you picked
  unreal.rs              requests to the Unreal plugin (loopback only)
unreal/                  Unreal Engine 5.2 editor plugin
tools/                   colour calibration scripts, Unreal mock server
tests/                   vitest unit tests
```

Library layout:

```
<library>/index.json                         list used by the projects strip + gallery (rebuilt if missing)
<library>/projects/<id>/project.json         layers, scale, surface look, view
<library>/projects/<id>/layer-<id>.f32.gz    one gzip'd float grid per layer
<library>/projects/<id>/paint.u8.gz          surface paint
<library>/projects/<id>/surface-<id>.u8.gz   mask of a surface over the base
<library>/projects/<id>/thumb.jpg            thumbnail
```

</details>

## Known limitations

- The Unreal plugin is written against the 5.2 API. Its World Composition part (0.5) hasn't been compiled in an engine yet; the app side is tested against a mock of the plugin.
- EXR and compressed / tiled TIFF can't be opened yet; save those as 16-bit PNG or uncompressed TIFF.
- The surface simulation runs at up to 4096 px (2048 is a good default for big maps); its masks are upsampled to the terrain size on export.
- No in-app auto-update yet; download new versions from Releases.
- Maps larger than the GPU's texture limit (usually 16384 px) can't be displayed.
