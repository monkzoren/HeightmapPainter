# Heightmap Painter

Generate → sculpt → erode → texture → export. A local, offline heightmap suite for game terrain: paint height with brushes in 2D or straight on the 3D view, run hydraulic and thermal erosion, grow sediment / albedo / splat maps from the terrain itself, and export straight to Unreal, Unity, Houdini or Blender.

Built like [SnapNote](https://github.com/monkzoren/SnapNote): [Tauri 2](https://tauri.app) (Rust backend, system webview) and a dependency-free TypeScript + WebGL2 front end. Nothing leaves your computer.

## Features

| | |
|---|---|
| **New terrain** | Presets with live previews: rolling hills, mountains, alpine peaks, dunes, desert mesas, canyons, island, flat. Tune scale, detail, roughness, warp, island falloff, terraces and height; reroll the seed. Unreal (505 … 4033) and Unity (513 … 4097) sizes. |
| **Open** | 16-bit PNG, R16 / RAW (16-bit, either byte order, size auto-detected), R32 float, uncompressed TIFF (16-bit or float), and 8-bit images. Set world size and height range, or type the Unreal Z scale. Drop a file on the window to open it. |
| **Layers** | Every edit is non-destructive: a stack of height layers with **Add**, **Replace**, **Max** and **Min** blending, opacity, hide, lock, rename, reorder (drag), duplicate, merge down. Erosion and filters land on their own layer, so opacity becomes an "amount" slider. |
| **Sculpt** | Raise / lower, smooth, flatten (Alt+click picks a height; raise-only / lower-only), terrace, noise, erode (water droplets under the brush), ramp / road between two heights, pick height. Size, strength, hardness, pen pressure. Works in 2D and directly on the 3D view. |
| **Process** | Hydraulic erosion, thermal erosion, smooth (with "keep fine detail"), terraces, add noise (optionally only on slopes), edge falloff / island, levels, normalise, invert, resize. Fast ones preview live; erosion previews before you apply. |
| **Surface** | The Desert Sediment & Albedo Painter, built in: droplet erosion, basin fill, flow accumulation and wind transport measured on your terrain drive albedo, splat, weightmaps and a layer index. All of its sliders, five layer colours + two mineral tints, reference-image colour matching and wipe compare, and paint-over brushes (silt, debris, flow, bare rock, erase). Looks save and load as JSON (old Sediment Painter settings files load too). The *Desert* colour model and the Wadi Rum look are calibrated on Sentinel-2 imagery over the Copernicus DEM ([how](docs/colour-from-data.md)), and **Calibrate** fits the colours to your own reference photo of the same area. |
| **View** | 2D or 3D (orbit, pan, zoom). Display as shaded relief, raw height, elevation colours, slope, or the surface maps. Overlays: contour lines, water plane, clipped-height warning. Sun direction and height, 3D height exaggeration. Live readout of position, height in metres and slope. |
| **Export** | Presets for **Unreal** (16-bit PNG or R16 + the exact X/Y/Z scale to type in), **Unity** (RAW, Windows or Mac byte order, 2ⁿ+1 sizes), **Houdini** (zip with 16-bit masks, simulation layers and a loader script), **Blender / generic** (PNG, OBJ mesh, normal map). Also R32 float in metres, slope mask, albedo, splat, weightmaps, index. Resample on export; pick a folder once and exports overwrite in place. <kbd>Ctrl+Shift+E</kbd> repeats the last export. |
| **Unreal live link** | A small editor plugin for **Unreal Engine 5.2** ([unreal/](unreal/README.md)). Press **Unreal** in the top bar to pull a landscape's heights straight from the open level, paint the surface here, then send it back as **paint-layer weights** (mapped to your layers, summing to 1) and/or **textures** (weights RGB, albedo, satellite). **Live** re-reads the landscape whenever you sculpt it in Unreal and re-sends whenever you change the paint here. |
| **Projects** | Autosaved to a library folder (Documents/Heightmap Painter by default). Put it in Google Drive, Dropbox or OneDrive to sync. Projects strip at the bottom edge, searchable gallery with <kbd>Ctrl+H</kbd>. Undo / redo for every stroke, process and layer change. |
| **Clean by default** | Tool options appear in a small bar only for the active tool. The projects strip hides until you move to the bottom edge; the layers panel can be pinned or left to slide in. <kbd>Tab</kbd> toggles focus mode. |

### Keyboard shortcuts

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

Surface workspace: S silt, D debris, W flow, K bare rock, E erase.

## Download

Every push builds Windows, macOS and Linux packages in GitHub Actions (**Actions → Build → Artifacts**). Builds of `main` are published as a GitHub Release:

- `HeightmapPainter-windows`: `HeightmapPainter-portable.exe` (just run it), plus an NSIS installer and an MSI.
- `HeightmapPainter-macos`: `.dmg`
- `HeightmapPainter-linux`: `.deb` and `.AppImage`

> The builds are not code-signed yet, so Windows SmartScreen will warn on first run (**More info → Run anyway**); on macOS right-click → Open.

## Develop

Requirements: Node 20+, Rust (stable), and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your OS.

```bash
npm install
npm run tauri dev      # run the app with hot reload
npm run tauri build    # release build + installers in src-tauri/target/release/bundle
npm test               # unit tests (formats, layers, undo, brushes, generators, erosion)
```

`npm run dev` alone serves the whole app in a normal browser (Chrome / Edge) with a fallback backend: projects in IndexedDB, files through the browser's open / save pickers.

## How it works

- **Heights are floats.** Every layer is a `Float32Array` (0 = bottom, 1 = top of the height range), so sculpting and erosion never band. 16-bit is only the export format.
- **Layers composite on the CPU, only where something changed.** A brush stroke recomposites its own rectangle and uploads just that region to an `R32F` texture.
- **One WebGL2 renderer** draws the 2D map (per-pixel bilinear height, hillshade, overlays) and the 3D mesh (vertex shader displacement from the same texture, per-pixel normals). The surface look renders per pixel in 2D, is baked once for 3D, and renders in strips at full resolution for export.
- **Undo is tile-based.** Before a stroke first touches a 64 × 64 tile of a layer, that tile is copied; undo and redo swap tiles back. A stroke on a 4k map costs only what it touched.
- **Heavy work runs in workers:** generators and processes in one, the surface simulation (which keeps its cache so wind re-runs instantly) in another. Long jobs show progress and can be cancelled.
- **Erosion works on real slopes:** heights are converted to metres per texel first, so the result doesn't depend on resolution or height range.

```
src/                     front end (TypeScript)
  core/terrain.ts        layers, compositing, sampling, resampling
  core/brush.ts          sculpt brushes and the ramp tool
  core/history.ts        tile-based undo / redo
  core/generate.ts       terrain generators
  core/filters.ts        erosion and processes
  core/surface.ts        surface (sediment & albedo) settings
  workers/               terrain jobs, surface simulation
  render/                WebGL2 renderer and shaders
  io/formats.ts          PNG / RAW / TIFF / OBJ / ZIP readers and writers
  ui/                    panels, dialogs, project library
  export.ts              export presets and writers
  project.ts             project files
  platform.ts            backend bridge (Tauri / browser fallback)
src-tauri/src/           backend (Rust)
  library.rs             projects on disk, index, library folder
  files.rs               open / save dialogs, writes limited to paths you picked
tests/                   vitest unit tests
```

### Library layout

```
<library>/index.json                         list used by the projects strip + gallery (rebuilt if missing)
<library>/projects/<id>/project.json         layers, scale, surface look, view
<library>/projects/<id>/layer-<id>.f32.gz    one gzip'd float grid per layer
<library>/projects/<id>/paint.u8.gz          surface paint
<library>/projects/<id>/thumb.jpg            thumbnail
```

## Known limitations

- The Unreal plugin was written against the 5.2 API but has not been compiled in an engine yet; the app side is tested against a mock of the plugin.

- EXR and compressed / tiled TIFF can't be opened yet; save those as 16-bit PNG or uncompressed TIFF.
- The surface simulation runs at up to 4096 px (2048 is a good default for big maps); its masks are upsampled to the terrain size on export.
- No in-app auto-update yet (needs a signing key in the repo secrets); download new versions from Releases.
- Maps larger than the GPU's texture limit (usually 16384 px) can't be displayed.
