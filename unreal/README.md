# Heightmap Painter Link (Unreal Engine plugin)

A live link between the Unreal Editor and the Heightmap Painter desktop app:

- The app reads a landscape's heights straight from the open level.
- In a **World Composition** world it lists every tile, loads and unloads tiles for you, and works on several tiles as one terrain.
- You paint the surface in the app (simulation, looks, calibration, brushes).
- The app writes the result back:
  - The **heightmap** goes into an edit layer of its own.
  - **Paint-layer weights** go into the landscape's paint layers, on the edit layer selected in Landscape mode, or the first edit layer.
  - **Textures** are created as assets under `/Game/HeightmapPainter/`:
    - Weights RGB (linear);
    - Albedo (sRGB);
    - Satellite (sRGB).
- **Live** mode re-reads the landscape whenever you sculpt it in Unreal, re-analyses it and sends the new layers back. It also re-sends whenever you change the colours or paint in the app.

Written for **Unreal Engine 5.2** (Windows, macOS, Linux; editor only).

> **Status:** the plugin is written against the 5.2 engine API. The World Composition part added in 0.5 (tiles, landscapes without an `ALandscape`, rectangles) has not been compiled in an engine yet; the app side is tested end to end against a mock server that speaks the same protocol (`tools/unreal-mock/server.mjs`, with a `tiles` and a `shared` mode). If it does not compile on your engine version, please open an issue with the build log.

## Install

1. Download `HeightmapPainterLink-plugin.zip` from the [latest release](https://github.com/monkzoren/HeightmapPainter/releases/latest), or copy `unreal/HeightmapPainterLink` from this repository.
2. Put the `HeightmapPainterLink` folder in your project's `Plugins` folder: `<YourProject>/Plugins/HeightmapPainterLink/HeightmapPainterLink.uplugin`.
3. Open the project. Unreal offers to build the plugin; answer **Yes**.
   - This needs a C++ toolchain: Visual Studio 2022 with the "Game development with C++" workload on Windows, or Xcode on macOS.
   - A Blueprint-only project builds plugins too, as long as the toolchain is installed.
4. Check **Edit → Plugins → Editor → Heightmap Painter Link** is enabled.

The link starts with the editor on `127.0.0.1:30090`. You can change the port or turn the link off in **Edit → Editor Preferences → Plugins → Heightmap Painter Link**. If you change the port, set the same port in the app.

## Use

1. In Unreal, open the level with your landscape.
2. For each paint layer you want to fill, make sure it has a **layer info** asset (Landscape mode → Paint → **+** next to the layer).
3. In Heightmap Painter, press **Unreal** in the top bar. The dialog connects by itself; the port is behind the gear.
   - The dialog has three tabs: **Landscape** (or **Tiles**), **Read from Unreal** and **Send to Unreal**. **Send to Unreal** and **Live** are at the bottom of every tab.
4. Under **Landscape**, choose the landscape and press **Pull heightmap**. It opens as a new project, linked to that landscape. **Update from Unreal** reads it again in place, and your paint and colours stay.
   - In a World Composition world this tab is **Tiles**: see [World Composition](#world-composition) below.
5. Switch to **Surface** and let it analyse. Pick a look, calibrate, paint.
6. Optional: under **Read from Unreal**, use paint layers you already have in Unreal to colour the surface in the app. For each layer choose what it colours as:
   - **Silt / Sand, Debris, Flow / Wadi (water), Rock:** the layer acts like surface paint of that kind, so the app colours it with its own model and it also shows up in the weights you send.
   - **Colour ramp:** the layer gets its own gradient over the albedo, from the first colour where the layer starts to the second where it is full.
   - **Colour: red / green / blue:** a colour kept in three paint layers, as **Final colour** is sent. Read the three together and they become the colour of the surface in the app. The values are taken as linear.
   - **Index map:** a paint layer that holds which colour slot each place is, as slot ÷ 4 (0, 25 %, 50 %, 75 %, 100 % for slots 0 to 4, as the index map is sent). Every slot is shown in its own colour; they start as the colours of the surface and can be changed in the row.
   - **Curve from … to …** sets which weights count as nothing and as full, for a harder or softer edge.
   - Layers are read when you choose a use, when you press **Read layers**, and with every pull. They are not saved in the project: they are read again from Unreal.
   - A layer cannot be both read and sent back.
7. Under **Send to Unreal**, each row sends one thing from the app to one Unreal paint layer. It starts with the three weights (Sand/Silt, Debris, Rock/Bedrock), matched to your layers by name. Change either side of a row, remove it, or press **Add a layer** for more. The app can send:
   - **Weights:** the three blended weights. They add up to 1.
   - **Masks:** single masks such as Flow (runoff channels), or dune sand and wadi floors in the desert model. They overlap the weights, so use them for layers without weight blending.
   - **Colour layers:** the five colour slots of the index map, each as a hard-edged mask. The five add up to 1.
   - **Index map:** the same five in **one** paint layer, as slot ÷ 4 (0, 25 %, 50 %, 75 %, 100 %), the values the index texture holds. Send it to a layer **without weight blending**; in the landscape material `round(sample × 4)` is the layer. Unreal blends paint layers between vertices, so the value is only a whole slot at a vertex: round it in the material.
   - **Final colour** and **Lit colour:** the red, green and blue of the Albedo view, or of the Satellite view with sun and shadows. Send the three to three paint layers **without weight blending** and combine them in the landscape material (three Landscape Layer Sample nodes into an Append) to get the colour back. Values are linear.
   - Tick **Set the other paint layers to 0** so all layers add up to 1.
   - Tick the textures you want. They are written to `/Game/HeightmapPainter/`: **Weights RGB**, **Index map** (the topmost colour layer per texel as index / 4, uncompressed and unfiltered; in a material `round(sample × 4)` is the layer), **Albedo** and **Satellite**.
8. Optional: **biomes from volumes.** In Unreal, give any actor (a box, a trigger volume) the tag `Biome:Name`, for example `Biome:Dunes`. Press **Read biome volumes** in the app.
   - Each tagged actor becomes a biome layer whose area is the actor's box on the landscape. Add the tag `BiomeShape:Ellipse` for a round one.
   - Move, turn or scale the actor in Unreal and read again (or tick **Live**): the biome follows. Its falloff, effect and colour are set in the app and stay.
   - A biome whose actor is deleted stays in the app where it was.
   - Biomes blend. Each has a **Blend** width (never less than 6 texels). Where two biomes meet or overlap they cross-fade over the wider of their two blend widths and share the ground between them, so their areas never add up to more than 1.
   - A biome's area can be sent as a paint layer: choose **Biome · Name** as the source of a row under **Send to Unreal**.
9. Optional: tick **Send the heights** to make the terrain as it is in the app the landscape's heights.
   - The app keeps its heights in an edit layer of its own, called **Heightmap Painter**, on top of your other edit layers. It never changes those.
   - What you pull from Unreal is the landscape *without* that layer, so sending and pulling do not feed each other. Sculpt on your own edit layers in Unreal as before; the app picks that up and adds its part on top.
   - Hide or delete the **Heightmap Painter** layer in Unreal to get the landscape back as it was.
   - The heightmap can be sent before the surface is analysed; paint layers and textures follow once it is.
10. Press **Send to Unreal**, or tick **Live**.

Each send is one undo step per landscape in Unreal. The landscapes and the new textures are marked as modified; save them in Unreal to keep them.

### World Composition

When the level open in Unreal is a World Composition world, the first tab is **Tiles**. It shows every tile of the world, loaded or not.

1. Tick the tiles to work on, in the list or on the map (click a tile, or drag across several). **Find a tile** filters the list by name; **Loaded** and **Ticked** narrow it.
2. Press **Pull**. The app asks Unreal to load the ticked tiles that are not loaded, then reads their landscapes into **one terrain**. Neighbouring tiles share their border row, so 2 × 2 tiles of 1017 vertices make a terrain of 2033 × 2033.
3. Work on it as on any landscape, then **Send to Unreal**. Each landscape gets its own part. A vertex that two tiles share gets the same height and the same weights in both, so the tiles still fit.
4. **Load** and **Unload** load and unload the ticked tiles in Unreal, like its World Composition window. A tile with unsaved changes is not unloaded: save it in Unreal first.

More to know:

- **Borders to tiles outside the project.** A tile that is not part of the terrain (not ticked, or not loaded) keeps its heights, so the app must not move the border it shares with it. With **Keep the borders to neighbouring tiles closed** (on by default), height changes ease out over 48 vertices towards such a tile, and on the border the heights stay exactly as they are in Unreal. Turn it off only if you will fix those borders yourself. Paint layers are not eased: for paint that runs on across a border, pull both tiles together.
- **The project remembers its tiles.** **Update from Unreal** and **Send to Unreal** load them again if they are not loaded. Live mode does not load tiles: while one is missing it waits.
- **Both ways of building a tiled world work:** a landscape of its own in every tile, or one landscape whose streaming proxies are spread over the tiles. In the second case the `ALandscape` actor can be in a tile that is not loaded; sending the heightmap needs it loaded, because edit layers belong to it.
- Tiles on the same grid are stitched: same scale, no rotation, placed a whole number of vertices apart. A landscape that is not on the grid of the others is pulled on its own.
- A hole in the ticked tiles (a tile in the middle that has no landscape, or that is not ticked) shows as flat ground at the lowest height, and nothing is sent there.
- Up to 8193 vertices a side can be pulled at once.
- Unreal blocks while it loads tiles; many tiles take a while.

### Using the textures

- **Weights RGB:** R/G/B = the three weights.
  - Sample it in the landscape material with landscape-aligned UVs (*LandscapeLayerCoords*, Mapping Scale = 1 / landscape size in quads).
  - Use it instead of paint layers when you want the exact weights without Unreal's weight blending.
- **Albedo** and **Satellite:** baked colour. Use them for a far-distance material, a runtime virtual texture, or a map.
- Landscape-sized textures (for example 2017 × 2017) are not powers of two. Unreal keeps them without mip maps.

## Limitations

- The app's terrain must have the same resolution as what it was pulled from when you send. Don't resize the terrain in the app.
- A terrain that was not pulled from Unreal can still send paint layers and textures to a landscape of the same size (not in a World Composition world). Sending the heightmap needs a pull.
- Reading paint layers needs this version of the plugin (protocol 2). With an older plugin the app asks you to update it; everything else keeps working.
- Live mode notices height edits in Unreal, not paint edits. After painting layers in Unreal, press **Read again**.
- Sending the heightmap needs edit layers on the landscape (**Enable Edit Layers** in its Details panel) and this version of the plugin (protocol 3). Without them the app says so and sends only paint layers and textures.
- World Partition landscapes: only the loaded regions are read and written; the rest shows as flat ground. Load the regions you want in Unreal first (the app loads World Composition tiles, not World Partition regions).
- A landscape whose X and Y scales differ is read with the X scale.
- Tiled landscapes that do not share one landscape (one landscape per tile) are lit by Unreal one by one, as before: the app makes the heights fit across a border, not the normals Unreal works out from them.
- Live mode re-reads the whole terrain after each edit. On very large landscapes (8k), expect a pause of a few seconds after each sculpt stroke.

## Security

The link only accepts requests from this computer:

- the peer address must be loopback;
- the `Host` header must be `127.0.0.1`, `localhost` or `[::1]`;
- requests that carry a browser `Origin` header are refused.

These rules stop web pages open in a browser from reaching the editor, so only the desktop app can use the link.

Textures can only be written under `/Game/HeightmapPainter/`.

The engine's HTTP server binds to `localhost` by default (`[HTTPServer.Listeners] DefaultBindAddress` in the engine config); leave it that way.

Turning the link off or changing the port removes its routes, but the engine keeps the old port open until the editor restarts. It answers there with "not found".

## Protocol

HTTP on `127.0.0.1:<port>`. All paths are under `/hp/`.

| Request | Body | Answer |
|---|---|---|
| `GET /hp/status` | | JSON: `plugin`, `protocol` (5), `engine`, `project`, `landscapes[]`, `world` |
| `GET /hp/heights?landscape=ID&x0=&y0=&x1=&y1=` | | that rectangle of heights, `uint16` little-endian. Without the app's own edit layer. |
| `GET /hp/layer?landscape=ID&layer=NAME&x0=&y0=&x1=&y1=` | | that rectangle of one paint layer's weights, `uint8` |
| `GET /hp/volumes?landscape=ID` | | `{ volumes: [{ id, label, biome, shape, x, y, hx, hy, yaw }] }`, counted from the landscape's first loaded vertex |
| `POST /hp/tiles` | JSON `{ load: [package], unload: [package] }` | `{ ok, loaded, unloaded, skipped: [{ package, why }] }` |
| `POST /hp/blob?id=&offset=&total=` | bytes | stores one chunk of an upload (chunks of ≤ 4 MB) |
| `POST /hp/heights/set?landscape=ID` | JSON `{ x, y, width, height, blob }` | `{ ok, editLayer, created }` |
| `POST /hp/weights?landscape=ID` | JSON `{ x, y, width, height, clearOthers, layers: [{ name, blob }] }` | `{ ok, layers, editLayer }` |
| `POST /hp/texture` | JSON `{ path, width, height, blob, srgb }` | `{ ok, path }` |

Rectangles are in **landscape coordinates** (vertices): `x0, y0` is the first vertex and `x1, y1` one past the last; a write covers `width` × `height` vertices from `x, y`. They must lie inside what is loaded. Apps before protocol 5 send only `y0, y1` (rows of the whole landscape) and no `x, y` (the whole landscape); the plugin still takes that.

Each landscape in `status` is everything loaded that shares one landscape guid, and has:
- `id`: the landscape guid; `actor`: the path of its `ALandscape`, empty if only streaming proxies are loaded (the plugin also accepts it as the id);
- `label`;
- `width` and `height`: vertices loaded, and `min {x, y}`: the landscape coordinates of the first one;
- `origin {x, y}`: where landscape coordinate (0, 0) is in the world, in vertices (centimetres / scale). Landscapes with the same scale whose origins are whole vertices apart lie on one grid; the app stitches them;
- `yaw`;
- `parts [{ tile, x, y, w, h }]`: one per loaded proxy, the level package it is in and the vertices it covers;
- `scale {x, y, z}`: actor scale, in cm;
- `locationZ`;
- `layers [{ name, hasInfo }]`;
- `editLayers`, and `canPushHeights`: true if it has edit layers;
- `revision`: goes up when the heights change. Live mode uses it.

`world` has `composition` (true in a World Composition world), `canLoadTiles` and `tiles [{ package, name, layer, loaded, dirty, bounds {x, y, w, h} }]`; `bounds` is the tile's box in the world in centimetres, and is missing for a tile that has none yet.

Weight blobs are `width × height` bytes (0–255). Texture blobs are RGBA8.
Errors are plain text with a 4xx/5xx status.
