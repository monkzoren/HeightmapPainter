# Desert colours measured from real data

The **Wadi Rum** look and the *Desert* colour model are calibrated against real
data rather than picked by eye:

- **Elevation:** Copernicus DEM GLO-30 (30 m), tile `N29 E035`.
- **Colour:** Sentinel-2 L2A surface reflectance (bands B04/B03/B02, 10 m),
  scene `S2C_36RYT_20260723_0_L2A`, sun elevation 71° (few shadows).
- **Area:** a 16 × 16 km window centred on 29.55° N, 35.43° E, both resampled to
  one 10 m UTM grid (EPSG:32636).

Only the measured numbers below are used by the app. No imagery or elevation data is
shipped.

## What drives the colour

Terrain shape alone does **not** predict the sand colour. A classifier from local
terrain features (height above the valley floor, slope, curvature, rock nearness) was no
better than guessing the majority class on a held-out strip. Red versus orange sand is a
regional, wind and sediment effect, so the app keeps it as broad noise patches.

Distance to the rock outline does. Median albedo (shading-corrected) by signed distance
to the rock edge:

| distance to rock | R | G | B | |
|---|---|---|---|---|
| 600 m + out | .257 | .092 | .028 | deep red open sand |
| 150–300 m out | .249 | .097 | .032 | |
| 40–150 m out | .227 | .104 | .038 | |
| 0–20 m out | .248 | .134 | .060 | fallen blocks and grus |
| 0–20 m in | .293 | .168 | .081 | rock rim |
| 80 m + in | .356 | .204 | .108 | pale rock |

With shadows excluded (upper percentiles), sand within ~150 m of the rock is paler and
less red than open sand. Those are the sand ramps that climb onto the rock. The darker
medians close to the rock come from shadows and rock fragments.

## How the app uses it

- The surface worker detects rock from the heightmap: raised and sloping, steep, or well
  above the valley floor at massif scale (600 m). The thresholds were calibrated against
  the rock outline in the image.
- The worker stores the signed distance to the rock outline in metres (`F.a`).
- The *Desert* shader colours by that distance:
  - open sand: red / orange patches with pale wind sheets;
  - pale sand ramps over the last ~200 m before the rock;
  - a little debris at the foot;
  - pale rock with a slightly darker rim, dark steep walls and joint cracks.
- Rendered over the same DEM with the satellite view's sun set to the scene's sun
  (azimuth 115°, elevation 71°), median colours match the image within about 5 % for
  sand and 6 % for rock.

The remaining difference is mostly geometry: the 30 m DEM has none of the fins, slots and
domes that give the real rock its texture. A sharper heightmap closes that gap.

## Calibrating in the app

Load a reference photo of the same ground as the heightmap (north up, same extent) with
**Reference image…**, set the sun to the photo's sun, analyse the surface and press
**Calibrate**. The app:

1. Measures seven zones in the photo by distance to the rock outline, using brightness
   bands that skip shadows:
   - open sand, split into its redder and more orange halves;
   - sand ramps;
   - debris at the foot;
   - rock in three brightness bands.
2. Makes a first guess of each colour slot by undoing flat-ground lighting.
3. Renders its own satellite view, measures the same zones and corrects each slot. The step
   size comes from how strongly that zone responded to its slot on the previous pass. A
   slot whose zone barely responds is left at its first guess instead of being pushed to an
   extreme.

On the Wadi Rum data it gets the sand and rock tops within ~6 % of the photo, starting from
the Sahara colours. The darkest rock tones stay lighter than the photo's (~50 %). Those are
shadows in slots and fins that the 30 m DEM does not have, so the app reports them
separately instead of turning the colours black.

## Repeating it for another place

`tools/colour-calibration/` has the scripts. Set up and fetch the data first:

```bash
pip install -r tools/colour-calibration/requirements.txt
```

```bash
python tools/colour-calibration/fetch.py data.npz S2C_36RYT_20260723_0_L2A
```

Then run the scripts in this order:

1. **Fetch:** `fetch.py` downloads the DEM and the Sentinel-2 bands (edit the centre
   point and the tile path for another place).
2. **Materials:** `mats.py` clusters the image into materials and gives their albedo.
3. **Distance:** `profile.py` builds the rock outline and the signed distance, and prints
   the colour-by-distance table.
4. **Zones:** `zones.py` gives reflectance percentiles per zone.
5. **Compare:** `pair.py` puts an app render next to the image at matched exposure.

## Attribution

- Contains modified Copernicus Sentinel data 2026.
- Copernicus DEM © DLR e.V. 2010-2014 and © Airbus Defence and Space GmbH 2014-2018,
  provided under COPERNICUS by the European Union and ESA; all rights reserved.
