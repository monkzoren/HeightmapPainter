# Heightmap Painter Link (Unreal Engine plugin)

A live link between the Unreal Editor and the Heightmap Painter desktop app:

- The app reads a landscape's heights straight from the open level.
- You paint the surface in the app (simulation, looks, calibration, brushes).
- The app writes the result back:
  - **Paint-layer weights** go into the landscape's paint layers, on the edit layer selected in Landscape mode, or the first edit layer.
  - **Textures** are created as assets under `/Game/HeightmapPainter/`:
    - Weights RGB (linear);
    - Albedo (sRGB);
    - Satellite (sRGB).
- **Live** mode re-reads the landscape whenever you sculpt it in Unreal, re-analyses it and sends the new layers back. It also re-sends whenever you change the colours or paint in the app.

Written for **Unreal Engine 5.2** (Windows, macOS, Linux; editor only).

> **Status:** I wrote the plugin against the 5.2 engine API, but it has not been compiled in an engine yet. The app side has been tested end to end against a mock server that speaks the same protocol (`tools/unreal-mock/server.mjs`). If it does not compile on your engine version, please open an issue with the build log.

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
3. In Heightmap Painter, press **Unreal** in the top bar, then **Connect**.
4. Choose the landscape and press **Pull heightmap**. It opens as a new project, linked to that landscape. Later pulls update it in place, and your paint and colours stay.
5. Switch to **Surface** and let it analyse. Pick a look, calibrate, paint.
6. Optional: under **Read paint layers**, use paint layers you already have in Unreal to colour the surface in the app. For each layer choose what it colours as:
   - **Silt / Sand, Debris, Flow / Wadi (water), Rock:** the layer acts like surface paint of that kind, so the app colours it with its own model and it also shows up in the weights you send.
   - **Colour ramp:** the layer gets its own gradient over the albedo, from the first colour where the layer starts to the second where it is full.
   - **Curve from … to …** sets which weights count as nothing and as full, for a harder or softer edge.
   - Layers are read when you choose a use, when you press **Read layers**, and with every pull. They are not saved in the project: they are read again from Unreal.
   - A layer cannot be both read and sent back.
7. Under **Send paint layers**, each row sends one thing from the app to one Unreal paint layer. It starts with the three weights (Sand/Silt, Debris, Rock/Bedrock), matched to your layers by name. Change either side of a row, remove it, or press **Add a layer** for more. The app can send:
   - **Weights:** the three blended weights. They add up to 1.
   - **Masks:** single masks such as Flow (runoff channels), or dune sand and wadi floors in the desert model. They overlap the weights, so use them for layers without weight blending.
   - **Colour layers:** the five colour slots of the index map, each as a hard-edged mask. The five add up to 1.
   - **Final colour** and **Lit colour:** the red, green and blue of the Albedo view, or of the Satellite view with sun and shadows. Send the three to three paint layers **without weight blending** and combine them in the landscape material (three Landscape Layer Sample nodes into an Append) to get the colour back. Values are linear.
   - Tick **Set the other paint layers to 0** so all layers add up to 1.
   - Tick the textures you want.
8. Optional: **biomes from volumes.** In Unreal, give any actor (a box, a trigger volume) the tag `Biome:Name`, for example `Biome:Dunes`. Press **Read biome volumes** in the app.
   - Each tagged actor becomes a biome layer whose area is the actor's box on the landscape. Add the tag `BiomeShape:Ellipse` for a round one.
   - Move, turn or scale the actor in Unreal and read again (or tick **Live**): the biome follows. Its falloff, effect and colour are set in the app and stay.
   - A biome whose actor is deleted stays in the app where it was.
   - Biomes blend. Each has a **Blend** width (never less than 6 texels). Where two biomes meet or overlap they cross-fade over the wider of their two blend widths and share the ground between them, so their areas never add up to more than 1.
   - A biome's area can be sent as a paint layer: choose **Biome · Name** as the source of a row under **Send paint layers**.
9. Optional: tick **Heightmap** to make the terrain as it is in the app the landscape's heights.
   - The app keeps its heights in an edit layer of its own, called **Heightmap Painter**, on top of your other edit layers. It never changes those.
   - What you pull from Unreal is the landscape *without* that layer, so sending and pulling do not feed each other. Sculpt on your own edit layers in Unreal as before; the app picks that up and adds its part on top.
   - Hide or delete the **Heightmap Painter** layer in Unreal to get the landscape back as it was.
   - The heightmap can be sent before the surface is analysed; paint layers and textures follow once it is.
10. Press **Send to Unreal**, or tick **Live**.

Each send is one undo step in Unreal. The landscape and the new textures are marked as modified; save them in Unreal to keep them.

### Using the textures

- **Weights RGB:** R/G/B = the three weights.
  - Sample it in the landscape material with landscape-aligned UVs (*LandscapeLayerCoords*, Mapping Scale = 1 / landscape size in quads).
  - Use it instead of paint layers when you want the exact weights without Unreal's weight blending.
- **Albedo** and **Satellite:** baked colour. Use them for a far-distance material, a runtime virtual texture, or a map.
- Landscape-sized textures (for example 2017 × 2017) are not powers of two. Unreal keeps them without mip maps.

## Limitations

- The app's terrain must have the same resolution as the landscape when you send. Pull from Unreal first; don't resize the terrain in the app.
- Reading paint layers needs this version of the plugin (protocol 2). With an older plugin the app asks you to update it; everything else keeps working.
- Live mode notices height edits in Unreal, not paint edits. After painting layers in Unreal, press **Read again**.
- Sending the heightmap needs edit layers on the landscape (**Enable Edit Layers** in its Details panel) and this version of the plugin (protocol 3). Without them the app says so and sends only paint layers and textures.
- World Partition landscapes: only the loaded regions are read and written. Load the whole landscape first.
- A landscape whose X and Y scales differ is read with the X scale.
- Live mode re-reads the whole landscape after each edit. On very large landscapes (8k), expect a pause of a few seconds after each sculpt stroke.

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
| `GET /hp/status` | | JSON: `plugin`, `protocol` (1), `engine`, `project`, `landscapes[]` |
| `GET /hp/heights?landscape=ID&y0=&y1=` | | rows `y0 … y1-1`, `uint16` little-endian |
| `POST /hp/blob?id=&offset=&total=` | bytes | stores one chunk of an upload (chunks of ≤ 4 MB) |
| `POST /hp/weights?landscape=ID` | JSON `{ width, height, clearOthers, layers: [{ name, blob }] }` | `{ ok, layers, editLayer }` |
| `POST /hp/texture` | JSON `{ path, width, height, blob, srgb }` | `{ ok, path }` |

Each landscape in `status` has:
- `id`: the actor path;
- `label`;
- `width` and `height`: vertices;
- `scale {x, y, z}`: actor scale, in cm;
- `locationZ`;
- `layers [{ name, hasInfo }]`;
- `editLayers`;
- `revision`: goes up when the heights change. Live mode uses it.

Weight blobs are `width × height` bytes (0–255). Texture blobs are RGBA8.
Errors are plain text with a 4xx/5xx status.
