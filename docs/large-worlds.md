# Large worlds

A large world is a second kind of project, beside the classic terrain. A classic terrain is one
grid held in memory (up to about 8k a side). A world is never held whole: it is worked out in
tiles, on demand, at the level of detail the view asks for. Start one from **New ▾ → New large
world…**; it appears in the project library like any other project.

The code is in `src/world/`, with tests in `tests/world.test.ts`.

## How it is built

| Part | File | What it does |
|---|---|---|
| Grid | `grid.ts` | A quadtree of 128 × 128-sample tiles. Level 0 is the finest; each level above has half the samples, on the same lattice. Two operators move heights between levels: linear interpolation down, full-weighting average up. |
| Sculpt storage | `pyramid.ts` | A sculpt layer stores, per level, only what that level adds to the one above. A stroke is written at the level that fits the brush; its broad shape is handed to the coarser levels, so they always show the fine work averaged. Tiles exist only where something was sculpted, and are read from disk when needed. |
| Generated ground | `generator.ts` | Fractal noise laid out in metres. Octaves too fine for a level fade out, so a coarse level is the fine one averaged. |
| Erosion | `erosion.ts` | One droplet pass over the whole world at a coarse level (512 – 2048 samples a side), then each finer level adds detail of its own scale in fixed 192-sample blocks that overlap by 32 and cross-fade. Every block depends on world position only and the weights add up to one, so tiles cut from the result meet exactly. |
| Engine | `host.ts` | Runs in a worker. Bakes tiles in the order the view asks for, applies brush stamps, keeps undo, saves the sculpted tiles that changed, and bakes exports piece by piece. |
| Bake workers | `job.ts`, `pool.ts` | The engine owns the document and every cache; what it hands to the bake workers are self-contained jobs (blend these layers over this window, optionally erode). Several tiles are tried at once so that many jobs are in the air; a finished job wakes whatever waited for it. |
| Erosion on the graphics card | `gpuerode.ts` | The droplet model in WebGL2, inside each bake worker: droplets step in batches (one pass works out every droplet's move and load, a second draws what they took and left onto the ground as points). Used where the card has float render targets with blending and is not emulated in software; the processor does it otherwise. |
| Level of detail | `lod.ts`, `render.ts` | A tile nearer than K tile-sizes is replaced by its children. Each tile blends into its parent's shape towards the far end of its range, which is what keeps tiles of different levels from cracking or popping. Positions are made camera-relative before they reach the GPU. |
| Workspace | `view.ts` | Camera, brushes, layers, new-world, import and export dialogs. |

On disk a world is `project.json` (settings and layers), `w-index.json` (which sculpted tiles
exist) and one `w-<layer>-<level>_<x>_<y>.f32.gz` per sculpted tile.

## What is tested

`npm test` covers: the level operators; that a stroke reads back exactly at its own level, as
its average above and its interpolation below; that tiles baked in any order share identical
border samples, with and without erosion; that a large window equals the tiles it is made of;
undo and redo; saving and reading tiles back from disk on demand; that exported tiles share
their border rows; and that the level-of-detail rule covers the world exactly once with
neighbours never more than one level apart and matching edges.

## Limits of this version

- **Unreal:** worlds go to Unreal through **Export** (tiles for World Composition's tiled
  import). The live link still works on classic terrains only.
- **Surface colours:** the satellite view, weightmaps and paint layers of the Surface workspace
  are not available for worlds. The world view has one shaded display.
- **Layers:** generated ground, sculpt and erosion. Shapes, biomes and node graphs are classic-only.
- **Brushes:** raise, lower, smooth and flatten. A flatten or smooth made with a large brush
  levels the ground at that brush's level of detail; ground generated at finer scales keeps
  its small roughness.
- **Erosion:** hydraulic only. Sculpting on a layer *under* the erosion layer shows at once,
  and the world is eroded again shortly after the stroke ends, which re-bakes what is on
  screen. Keep the sculpt layer above the erosion layer for fast strokes. Each level of detail
  is eroded separately from the level above it, so gullies sharpen as you move closer rather
  than being a magnified copy of the far view.
- **Erosion on the graphics card:** on by default (erosion layer → *Worked out on*). It gives
  the same kind of ground as the processor from the same settings, not the same numbers:
  compared on the same ground, what the two changed correlated 0.93 – 0.95 with equal depth
  and volume. So a world looks slightly different on a machine that falls back to the
  processor; pick *Processor* in the layer if several machines must agree exactly. Its speed
  on a real graphics card is **not measured**: it was built and checked on a card emulated in
  software, where it is slower than the processor (and is therefore not used there).
- **Baking speed:** the heavy pieces (generated ground, erosion blocks, the whole-world
  erosion pass) are worked out on bake workers: one per processor core, less two for the view
  and the engine, eight at most. One thread takes about 10 ms a tile without erosion and a few
  hundred with it until the blocks around the view are cached; a 1009 export tile takes about
  0.6 s without erosion and 7 – 20 s with it, in about 250 MB of memory whatever the size of the
  world. Measured on a 4-core machine, going from one bake worker to six (more than it has
  cores) took a close-up of an eroded world from 51 s to 15 s and an eroded 1009 export tile
  from 7.6 s to 3.9 s; more cores should give more, but that is not measured. The result is the
  same numbers whatever the number of workers. A whole 100 km world at 1 m is 2 500 tiles of
  2017, which is still hours with erosion, so export the area you need.
