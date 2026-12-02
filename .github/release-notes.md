Heightmap Painter 0.1.0

## Downloads
- **Windows:** `HeightmapPainter-portable.exe` (just run it), or the `-setup.exe` / `.msi` installer. Uses the WebView2 runtime that ships with Windows 10/11.
- **macOS:** `.dmg`
- **Linux:** `.deb` or `.AppImage`

Builds are not code-signed yet: on Windows choose **More info → Run anyway** at the SmartScreen prompt; on macOS right-click → Open.

## Highlights
- Generate terrain from presets (hills, mountains, alpine, dunes, mesas, canyons, island) or open 16-bit PNG, R16, RAW, R32 and TIFF heightmaps
- Non-destructive height layers with Add / Replace / Max / Min blending, opacity, merge and reorder
- Sculpt brushes: raise/lower, smooth, flatten, terrace, noise, erode, ramp/road, pick height – in 2D or directly on the 3D view
- Hydraulic and thermal erosion, smooth, terraces, noise, edge falloff, levels, normalise, invert, resize – each lands on its own layer
- Surface workspace (the Desert Sediment & Albedo Painter): simulated sediment, flow and wind drive albedo, splat, weightmap and index maps you can paint over
- Export for Unreal (16-bit PNG / R16 + scale values), Unity (RAW), Houdini (zip with masks + loader script), OBJ mesh, normal map and slope mask
- Projects save automatically to a library folder that can live in Google Drive, Dropbox or OneDrive
