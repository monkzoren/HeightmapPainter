Heightmap Painter 0.3.1

## Downloads
- **Windows:** `HeightmapPainter-portable.exe` (just run it), or the `-setup.exe` / `.msi` installer. Uses the WebView2 runtime that ships with Windows 10/11.
- **macOS:** `.dmg`
- **Linux:** `.deb` or `.AppImage`
- **Unreal Engine 5.2 plugin:** `HeightmapPainterLink-plugin.zip` (source; unzip into your project's `Plugins` folder, see [unreal/README.md](https://github.com/monkzoren/HeightmapPainter/blob/main/unreal/README.md))

Builds are not code-signed yet: on Windows choose **More info → Run anyway** at the SmartScreen prompt; on macOS right-click → Open.

## Fixed in 0.3.1
- **Windows: "Can't start the 3D renderer — link error".** Direct3D's shader compiler (which WebView2 uses on Windows) took over two minutes to compile the 2D view shader, and the app gave up. It now compiles in about 2 seconds; the picture is unchanged. CI now compiles every shader on Windows on each change, and the renderer error names the failing shader and the GPU.

## New in 0.3.0
- **Unreal live link:** a small editor plugin for Unreal Engine 5.2. Press **Unreal** in the top bar to pull a landscape's heights straight from the open level, paint the surface here, and send it back as paint-layer weights (mapped to your layers, summing to 1) and/or textures (weights RGB, albedo, satellite) under `/Game/HeightmapPainter/`. **Live** re-reads the landscape whenever you sculpt it in Unreal and re-sends whenever you change the paint here.
- The plugin was written against the 5.2 API but has not been compiled in an engine yet; the app side is tested against a mock of the plugin. Please report build errors as an issue.

## New in 0.2.0
- **Calibrate from a reference photo:** load a satellite or aerial photo of the same area (north up, same extent), set the sun to match it, press **Calibrate**. The app measures open sand, sand ramps, debris and rock in the photo, then renders its own satellite view and corrects the colours until they match (typically within a few percent for sand and rock).
- **Desert colours measured on real data:** the Desert colour model is calibrated on Sentinel-2 imagery over the Copernicus DEM of Wadi Rum. Colour follows the distance to the rock edge: red open sand, pale sand ramps that build up onto the rock, pale rock with dark walls and joint cracks. No more hard cut-out outlines.
- **Jebels generator:** blocks build up gradually from the sand (ramp, wall, dome) and are weathered by erosion.
- **Satellite image export:** the lit satellite view at full resolution.
- **Fix:** hydraulic erosion no longer digs runaway trenches along the map border.

## Highlights
- Generate terrain from presets (hills, mountains, alpine, dunes, mesas, canyons, island) or open 16-bit PNG, R16, RAW, R32 and TIFF heightmaps
- Non-destructive height layers with Add / Replace / Max / Min blending, opacity, merge and reorder
- Sculpt brushes: raise/lower, smooth, flatten, terrace, noise, erode, ramp/road, pick height – in 2D or directly on the 3D view
- Hydraulic and thermal erosion, smooth, terraces, noise, edge falloff, levels, normalise, invert, resize – each lands on its own layer
- Surface workspace (the Desert Sediment & Albedo Painter): simulated sediment, flow and wind drive albedo, splat, weightmap and index maps you can paint over
- Export for Unreal (16-bit PNG / R16 + scale values), Unity (RAW), Houdini (zip with masks + loader script), OBJ mesh, normal map and slope mask
- Projects save automatically to a library folder that can live in Google Drive, Dropbox or OneDrive
