# Surface types

A **surface type** says how the analysis of a terrain becomes a surface: its colour, its three
weights, its masks and its index map. It is a node graph (`src/core/surftype.ts`). The graph is
compiled to shader code, and the settings an artist sees in the Surface workspace are read off the
same graph: every **Slider** node is a slider, every **Colour** node a swatch. A new kind of
ground is a new graph; nothing else in the app has to know about it.

Three types are built in:

| Type | What it is |
| --- | --- |
| **Desert** | The rock and sand model, as one ready-made node. Looks: Sahara, Namib, Wadi Rum, Rub' al Khali. |
| **Sediment** | The original sediment & albedo painter, as one ready-made node. Look: Painter default. |
| **Alpine** | Rock, scree, grass, meadows and snow, wired from small nodes. The example to copy from. |

Pick one under **Surface → Layer colours → Surface type**. The base and every surface over it has
a type of its own, so one terrain can mix them.

## What a type gives

Every type ends in one **Surface output** node, and every type gives the same things, so the
exports and the Unreal link work with all of them:

- **Colour**: the albedo.
- **Weight 1, Weight 2**: two of the three weights. The third is whatever is left, so they add up to 1.
- **Extra mask**: a third mask of its own (the blue channel of the splat map).
- **Index**: the slot, 0 to 4, for the index map. The **Index slots** node makes it from four masks.

A type also names its three weights, its masks and its five slots; those names are what the
export dialog and **Send to Unreal** show.

An input of the output that is left open comes from its **Surface** input. That is how a type
builds on a ready-made model: wire the model into Surface, take its colour with **Colour of**,
change it, and wire the result into Colour. The weights and the index stay the model's.

## Nodes

| Group | Node | Gives |
| --- | --- | --- |
| Model | **Sediment model**, **Desert model** | A whole surface, with the model's own colours and sliders |
| Model | **Colour of**, **Mask of** | The colour, or one mask or weight, of a surface |
| Input | **Terrain data** | One thing the analysis knows about every place (list below) |
| Input | **Noise** | Cloudy noise, 0 to 1, at a scale in metres |
| Input | **Number** | A fixed number |
| Setting | **Slider** | A number the artist sets. Its label, range, default and section are the node's |
| Setting | **Colour** | A colour the artist sets |
| Maths | **Add**, **Subtract**, **Multiply**, **Min**, **Max** | Work on numbers and on colours |
| Maths | **Mix** | A where the mask is 0, B where it is 1 |
| Maths | **Scale and shift** | Value × Times + Plus |
| Maths | **Invert** | 1 − value |
| Maths | **Range** | A mask from a value: 0 at From, 1 at To, smooth in between. From and To can be wired to sliders |
| Maths | **Index slots** | The index from four masks: the highest slot whose mask is more than half |
| Output | **Surface output** | The type's result |

A number wired into a colour input becomes a grey; a colour wired into a number input becomes
its brightness.

## Terrain data

Height (0 to 1), slope (degrees), facing the wind, deposited sediment, erosion, water flow,
standing water, wind-laid sand, wind scour, channel bed, ridges and hollows (fine and broad),
channel corridor, sediment sheets, upland or lowland (local and regional), ruggedness, near
water, rock outcrop, distance into rock (metres), and the four paint channels.

All of it comes from the one analysis (**Analyse** in the Surface workspace), which is the same
for every type.

## Where this stands

Types are data, but the app does not yet have an editor for them: the built-in ones are written
in `src/core/surftype.ts` (see `ALPINE` for a type made of small nodes). The node editor for
surface types and saving your own types with a project come next.
