import numpy as np, rasterio, sys
from rasterio.warp import reproject, Resampling, transform_bounds
from rasterio.windows import from_bounds
from pyproj import Transformer
out = sys.argv[1]; scene = sys.argv[2] if len(sys.argv) > 2 else 'S2C_36RYT_20260723_0_L2A'
lat, lon, half = 29.55, 35.43, 8000
y, m = scene.split('_')[2][:4], str(int(scene.split('_')[2][4:6]))
base = f'https://sentinel-cogs.s3.us-west-2.amazonaws.com/sentinel-s2-l2a-cogs/36/R/YT/{y}/{m}/{scene}/'
tr = Transformer.from_crs(4326, 32636, always_xy=True)
cx, cy = tr.transform(lon, lat)
b = (cx - half, cy - half, cx + half, cy + half)
bands = {}
for name in ['B04', 'B03', 'B02', 'B08', 'B11', 'SCL']:
    with rasterio.open(base + name + '.tif') as src:
        win = from_bounds(*b, src.transform)
        a = src.read(1, window=win, boundless=True, fill_value=0).astype(np.float32)
        if name in ('B11', 'SCL'):  # 20 m → 10 m
            a = np.kron(a, np.ones((2, 2), np.float32))
        bands[name] = a
        print(name, a.shape, a.min(), a.max(), src.tags().get('OFFSET'))
N = bands['B04'].shape[0]
dst_t = rasterio.transform.from_bounds(*b, N, N)
dem = np.zeros((N, N), np.float32)
url = 'https://copernicus-dem-30m.s3.amazonaws.com/Copernicus_DSM_COG_10_N29_00_E035_00_DEM/Copernicus_DSM_COG_10_N29_00_E035_00_DEM.tif'
with rasterio.open(url) as src:
    reproject(rasterio.band(src, 1), dem, dst_transform=dst_t, dst_crs='EPSG:32636', resampling=Resampling.cubic)
print('dem', dem.min(), dem.max())
np.savez_compressed(out, dem=dem, **{k: v[:N, :N] for k, v in bands.items()})
