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

On top of those come the **biomes**: grounds of the Earth and of a few other worlds, all wired
from small nodes by one recipe (`biome` in `src/core/surftype.ts`): a base colour, and layers over
it that each have a colour and a mask made from the analysis. Every limit a mask uses is a slider.

| Where | Types |
| --- | --- |
| Earth | Mountain forest, Rainforest, Monsoon forest, Savanna, Outback, Arid mountains, Steppe, Taiga, Fjords, Atlantic moor, Arctic tundra, Polar ice, Volcanic |
| Moon | Moon: pale highlands, dark maria in the lowlands, bright crater walls and rims |
| Mars | Mars: rust dust, bright drifts, dark sand where the wind strips, outcrops, polar frost |
| Neptune | Triton. Neptune itself has no ground; this is its largest moon: nitrogen ice, cantaloupe terrain, dark wind streaks, frost |

The Sahara, the Namib, Wadi Rum and the Rub' al Khali are looks of the **Desert** type. The Moon,
Mars and Triton read only the shape of the ground and the wind, as no water ran there. A biome
colours the ground it is given: it does not make fjords or craters. They are starting points:
move their sliders, or **Edit a copy…** and rewire them.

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

## Making your own

Under the Surface type list are the buttons for it:

- **Edit nodes…** opens the type in the node editor. A built-in type is not changed: you get a
  copy of it in the project (**Edit a copy…**), and the copy opens.
- **New type** starts one from a small graph: two colours mixed by slope, with one slider.
- **More…**: duplicate the type, save it as a file, add one from a file, keep it in your library,
  delete it from the project.

The editor is the one node graph layers use: a library of nodes on the left, the canvas, and the
selected node's settings on the right. Drag from a dot to connect; right-click for everything
else. The dots are coloured by what flows through them: numbers, colours (amber) and whole
surfaces (green). Every change is compiled and shown on the terrain at once, and is one undo step.

- **Settings are nodes.** Add a **Slider** node and the Surface panel has a new slider: its
  label, the section it is in, its range, step and starting value are the node's settings. A
  **Colour** node is a swatch. The **Key** is what a look stores the value under: rename the label
  freely, but change the key and looks saved before lose that value.
- **Names.** With no node selected, the right panel has the type's name, what its three weights
  and the extra mask are called, and its five index slots. Those names are what the export dialog
  and Send to Unreal show.
- **What is wrong.** If the graph cannot be used as it is (nothing wired to the output, a number
  wired where a whole surface goes), the editor and the Surface panel say so, and the surface is
  flat grey until it is fixed.
- **The Surface output stays.** Every type has exactly one; it cannot be deleted or copied.

### Where types are kept

- **In the project.** The types you make or edit are saved in the project file, so a project
  always carries the types its surfaces use.
- **My library.** *More… → Keep it in my library* stores a type on this computer; every project
  then lists it under **My library**, and picking it copies it into that project. Changing it in
  one project does not change the others until you keep it again.
- **As a file.** *More… → Save … as a file* writes a `.surface.json` you can hand to someone;
  *Add a type from a file* reads one. A file is checked when it is read: it can only describe
  nodes and their settings, never code.

## Limits

- Painting (silt, debris, flow, rock) acts on the two ready-made models. A type of your own
  reads the paint through **Terrain data → Paint 1 to 4** if it wants it.
- **Calibrate** and **Match** fit the colours of the ready-made models only.
- The editor shows the result on the terrain, not a preview inside each node.
- The types are written in `src/core/surftype.ts`: `SOPS` is the list of nodes, and a new node
  is one entry there (its inputs and the shader code it gives) plus its settings in
  `src/ui/surfnodes.ts`.
