import numpy as np
from scipy import ndimage as nd
def box(a, r_cells):
    r = max(1, int(round(r_cells))); return nd.uniform_filter(a, 2 * r + 1, mode='nearest')
def features(h, cell):
    """Terrain features in metres; the same maths runs in the app's surface worker."""
    hs = box(h, 10 / cell) if cell < 10 else h
    gy, gx = np.gradient(hs, cell)
    slope = np.degrees(np.arctan(np.hypot(gx, gy)))
    R = 180 / cell
    fl = box(nd.minimum_filter(h, size=2 * int(R) + 1, mode='nearest'), R * 0.6)
    above = h - fl
    tpi50 = h - box(h, 50 / cell)
    tpi200 = h - box(h, 200 / cell)
    steep = (slope > 25).astype(np.float32)
    prox = box(steep, 100 / cell)
    prox300 = box(steep, 300 / cell)
    mx = nd.maximum_filter(above, size=2 * int(300 / cell) + 1, mode='nearest')
    rel = above / (mx + 5)
    F = np.stack([above, slope, tpi50, tpi200, prox, prox300, rel], -1).astype(np.float32)
    return F, ['above', 'slope', 'tpi50', 'tpi200', 'prox100', 'prox300', 'rel']
