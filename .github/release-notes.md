Heightmap Painter 0.2.0

## Downloads
- **Windows:** `HeightmapPainter-portable.exe` (just run it), or the `-setup.exe` / `.msi` installer. Uses the WebView2 runtime that ships with Windows 10/11.
- **macOS:** `.dmg`
- **Linux:** `.deb` or `.AppImage`

Builds are not code-signed yet: on Windows choose **More info → Run anyway** at the SmartScreen prompt; on macOS right-click → Open.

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
