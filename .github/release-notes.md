Heightmap Painter 0.5.2

## Downloads
- **Windows:** `HeightmapPainter-portable.exe` (just run it), or the `-setup.exe` / `.msi` installer. Uses the WebView2 runtime that ships with Windows 10/11.
- **macOS:** `.dmg`
- **Linux:** `.deb` or `.AppImage`
- **Unreal Engine 5.2 plugin:** `HeightmapPainterLink-plugin.zip` (source; unzip into your project's `Plugins` folder, replacing the old one, see [unreal/README.md](https://github.com/monkzoren/HeightmapPainter/blob/main/unreal/README.md))

Builds are not code-signed yet: on Windows choose **More info → Run anyway** at the SmartScreen prompt; on macOS right-click → Open.

## New in 0.5.2
- **A ridge that changes along its length:** click a point of a ridge (or any line shape) and the layer's properties show that point's own **Height** and **Width**, as a share of the line's. The line runs smoothly from one point to the next, so a ridge can swell, pinch and run out to nothing; a ridge that drops from point to point drops evenly, without a step at each point. The selected point also gets a handle on the dashed outline to drag its width. The line's own Height and Width still scale all of it. No plugin change.
- **Roads that slope:** on a line set to **Level**, a selected point has its own **Level** instead. The ground is pulled to a height that runs smoothly from point to point and never overshoots, level across the line. **To ground** gives a point the height of the terrain under it, **All to ground** does it for every point, so a road follows the land. The line's own Level moves all of it.
- **A side panel that folds:** click **Layers** or **Surface** to fold that card down to its title, and the other one gets the height. Each workspace remembers its own. Inside the cards, **Shape**, **Biome and surface**, **Surfaces** and every surface section fold too and stay the way you left them. In the Surface workspace the surface list and the looks now scroll with the rest, and the card you select in gets the room: selecting a layer folds the Surface card, selecting a surface folds the layers, and a click on a card's title swaps them (**Settings → Side panel** turns that off).
- **A full node editor:** the canvas pans (middle-drag or Space-drag) and zooms (wheel), with an overview map in the corner. A **library** on the left lists every node (search, click, or drag one onto the canvas); a **settings panel** on the right shows the selected node with number fields, what feeds each input, and what the graph is doing. **Right-click** anything for what can be done with it: the canvas (add, paste, tidy up), a node (duplicate, copy, disconnect, remove but keep the wiring, reset), a connection (insert a node on it, delete), a dot (add a node wired to it). Select several nodes with a drag or Shift-click and move, copy, paste (also into another graph), duplicate or delete them together. Drop a connection on the empty canvas to pick the node it should go to; drag a connected input's dot to move or remove its wire. **Tab** or a double-click searches for a node to add; **Tidy up** lays the graph out in columns; the editor can fill the window.
- **Every node shows its result:** a small preview in each node (heights lit like the terrain, masks as black to white), and a larger one in the settings panel. They follow the sliders as you drag, also for nodes the result does not use yet. An erosion node shows its last result until the new one is ready. The image button in the editor's toolbar hides them. Nodes are taller for it: if an older graph now overlaps, press **Tidy up**.
- **Index map to Unreal:** **Send to Unreal → Textures** now has **Index map**, the same map as the file export's: the topmost colour layer per texel as index / 4. It arrives as `T_<Landscape>_Index_map`, linear. With the plugin from this release it is also uncompressed, unfiltered and without mips, so `round(sample × 4)` in a material is exactly the layer; an older plugin stores it compressed and filtered, so replace the plugin for this one.
- **Shapes with Replace, Max and Min stay in their own area:** a shape set to anything but **Add** used to count the ground around it as height 0, so Replace and Min flattened the whole terrain. Now these modes work only inside the shape, out to its outer outline, and ease in from there; outside it nothing changes. The shape's **Height** is measured from the **ground at its rim** (the typical height along the outer outline; a neighbour that cuts into less than half of it does not count), so a pit of −14 m on **Min** is 14 m deep wherever it sits, and overlapping pits on Min merge instead of adding up; hills on **Max** do the same. **Replace** gives the shape a level top or floor at that height. Sculpt the ground under such a shape and it follows. No plugin change.
- **Surface types:** how the terrain is coloured is no longer fixed in the app. A **surface type** is a node graph that turns the analysis (slope, water, wind, …) into colour, weights, masks and the index map, and the settings you see are read off that graph: its Slider nodes are your sliders, its Colour nodes your swatches. **Surface → Layer colours → Surface type** replaces the Colour model switch. **Desert** and **Sediment** are the two models as before, each one ready-made node, and look exactly as they did; **Alpine** is new and made of small nodes: rock, scree, grass, meadows, and snow above a line. The base and each surface over it has its own type, so one terrain can mix them. Exports and Send to Unreal work with every type and use its names for the weights and index slots. No plugin change.
- **Biomes:** sixteen more surface types, each made of small nodes with its own colours and sliders. Earth: Mountain forest, Rainforest, Monsoon forest, Savanna, Outback, Arid mountains, Steppe, Taiga, Fjords, Atlantic moor, Arctic tundra, Polar ice, Volcanic. Other worlds: Moon, Mars, and Triton (Neptune has no ground, so this is its moon). They colour the terrain you give them; they do not shape it. Use them as they are, mix them as surfaces over a base, or copy one and rewire it.
- **Make your own surface types:** **Edit nodes…** under the Surface type list opens the type in the node editor (a built-in type is copied first), **New type** starts one from a small graph. Wire terrain data, noise and maths into the Surface output; add a **Slider** or **Colour** node and the Surface panel gets that setting, with the label, section and range you give it. The terrain shows every change as you make it, and each is one undo step. Name the type's weights, extra mask and index slots in the editor: the exports and Send to Unreal use those names. Your types are saved in the project; **More…** keeps one in a library on this computer for every project, or saves and reads it as a `.surface.json` file to share ([docs/surface-types.md](https://github.com/monkzoren/HeightmapPainter/blob/main/docs/surface-types.md)).

## Fixed in 0.5.1
- **Unreal plugin: tiles load from the app in every build.** The 0.5.0 plugin loaded World Composition tiles through an engine header that many engine builds do not have, and then said "This plugin build cannot load tiles itself". It now uses Unreal's public level streaming calls, so **Pull**, **Load**, **Unload**, **Update from Unreal** and **Send** load tiles everywhere. Replace the plugin with the one from this release. This code has not been compiled in an engine yet: please report build errors as an issue. If Unreal's World Composition window still shows a tile the app loaded as unloaded, reopen that window.

## New in 0.5.0
**Update the Unreal plugin too** (protocol 5). With the 0.4 plugin the app still pulls and sends a single landscape; tiles need the new one. The new plugin code has not been compiled in an engine yet: please report build errors as an issue.

- **World Composition:** when the level open in Unreal is a World Composition world, the **Unreal** dialog lists every tile of it, loaded or not, with a map you can click or drag across. Tick tiles and press **Pull**: the app loads them in Unreal, and stitches their landscapes into one terrain. **Load** and **Unload** do just that. A project remembers its tiles; **Update from Unreal** and **Send** load them again if they are not.
- **Tiles stay seamless:** the terrain is one raster over all its tiles, so a vertex two tiles share is sent to both with the same value. Towards tiles that are *not* part of the project, height changes ease out over 48 vertices and the shared border keeps exactly the heights it has in Unreal, so the border cannot tear (**Keep the borders to neighbouring tiles closed**, on by default).
- **Works either way tiles are built:** one landscape per tile, or one landscape whose proxies are spread over the tiles (also when its `ALandscape` is in a tile that is not loaded). The same goes for World Partition: only the loaded parts are read and written, and what is not loaded shows as flat ground.
- **A simpler Unreal dialog:** a connection line, three tabs (**Tiles / Landscape**, **Read from Unreal**, **Send to Unreal**) and a footer with **Send** and **Live** that is always in view. The port sits behind the gear.
- Projects linked with 0.4 keep their link.

## New in 0.4.4
- **Curved ridges:** a ridge (or any line shape) can follow a curve. Drag the line on the terrain to bend it through a new point, drag the points to reshape it, double-click a point to remove it. **Draw path** in the layer's properties lets you draw the whole path freehand in one stroke; it becomes a smooth curve through a few points you can still edit. Works in 2D and 3D, and for line shapes in node graphs.
- **Drawn outlines:** plateaus, pits, hills and levelled areas can have any outline. Press **Draw outline** in the layer's properties and drag a loop on the terrain: the shape takes that outline as a smooth closed curve. Drag its points to reshape it, drag the outline to add a point, double-click a point to remove it. Falloff, profile, roughness, biomes and effects work as on any shape.

## New in 0.4.3
- **Send the final colour to paint layers:** under **Send paint layers**, a row's source can now be **Final colour · Red / Green / Blue** (the Albedo view) or **Lit colour · Red / Green / Blue** (the Satellite view). Map the three to three paint layers and a material can put them back together as RGB. Values are sent linear, ready for Base Color. Layers named like `Mask_R`, `Mask_G`, `Mask_B` start out mapped this way. No plugin change.

## Fixed in 0.4.2
- **Unreal plugin: build error** `'CalcComponentsBoundingBoxInLocalSpace': is not a member of 'AActor'`. The plugin now works out a biome actor's bounds itself. Replace the plugin with the one from this release.

## New in 0.4.1
- **The node editor can be resized:** drag its bottom-right corner. It stays inside the window and remembers its size.

## New in 0.4.0
**Update the Unreal plugin too.** The app and the plugin now speak protocol 4; with the 0.3 plugin, pulling and sending paint layers still work, and the app tells you what needs the new one. The new plugin code has not been compiled in an engine yet: please report build errors as an issue.

- **Shapes:** non-destructive hills, plateaus, pits, ridges and levelled areas (Layers → the circle button). Drag their handles on the terrain in 2D or 3D. A shape can raise or lower the ground, level it to a height, or apply noise, terraces, smoothing or levels inside itself only. **Rasterise** turns one into a sculpt layer.
- **Biomes:** tick **Biome** on a shape. Its area colours the surface and can be sent to Unreal as a paint layer. Neighbouring biomes cross-fade over a blend band instead of meeting in a line.
- **Biomes from Unreal volumes:** tag any actor `Biome:Name` (and `BiomeShape:Ellipse` for a round one), press **Read biome volumes**, and each becomes a biome layer that follows the actor. Needs the 0.4 plugin.
- **Node graphs:** a layer made from the terrain below by nodes you wire up: generator, noise, terraces, smooth, levels, edge falloff, thermal and hydraulic erosion, masks (slope, height, shape), mix by mask, blend. Erosion nodes are worked out in the background.
- **Send the heightmap to Unreal:** tick **Heightmap** in the Send section. The app keeps its heights in an edit layer of its own, **Heightmap Painter**, and never changes your other edit layers. Needs **Enable Edit Layers** on the landscape and the 0.4 plugin.
- **Choose what goes to which paint layer:** each row sends a weight, a mask, a colour layer or a biome to the Unreal layer you pick; add and remove rows.
- **Read paint layers from Unreal:** use the landscape's existing paint layers to colour the surface, as silt, debris, water, rock or a colour ramp. Needs the 0.4 plugin.
- **Quick previews:** Simulation and Wind sliders show a coarse preview while you drag instead of waiting for the full run.
- **Fixes:** the window can be dragged from anywhere on the top bar; the Export button is one piece again; the Projects strip has its panel back and no longer covers the side panel; the erosion / filter panel can be moved.
- **Known cost:** a full recomposite of plain layers takes about 1.5 to 2 times as long as in 0.3. Brush strokes are not affected.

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
