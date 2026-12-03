import sys, numpy as np
sys.path.insert(0, sys.argv[2])
from feat import features
from sklearn.cluster import KMeans
from PIL import Image
d = np.load(sys.argv[1]); out = sys.argv[3]; K = int(sys.argv[4])
rgb = np.clip((np.dstack([d['B04'], d['B03'], d['B02']]) - 1000) / 10000, 0.002, 1)
h = d['dem'].astype(np.float32); cell = 10.
gy, gx = np.gradient(h, cell)
az, el = np.radians(115.5), np.radians(71.2)
L = np.array([np.sin(az) * np.cos(el), np.cos(az) * np.cos(el), np.sin(el)])
n = np.dstack([-gx, gy, np.ones_like(h)]); n /= np.linalg.norm(n, axis=2, keepdims=True)
s = (0.25 + 0.75 * np.clip(n @ L, 0, 1)) / (0.25 + 0.75 * np.sin(el))
alb = rgb / np.clip(s, 0.3, 2)[..., None]
# smooth a little: we want material colour, not 10 m crack shading
from scipy import ndimage as nd
albS = np.stack([nd.uniform_filter(alb[..., i], 3) for i in range(3)], -1)
Y = albS.reshape(-1, 3); br = Y.mean(1); ch = Y / Y.sum(1, keepdims=True)
Z = np.stack([np.log(br) * 1.0, ch[:, 0] * 6, ch[:, 1] * 6], 1)
km = KMeans(K, n_init=4, random_state=0).fit(Z[::23])
lab = km.predict(Z).reshape(h.shape)
F, names = features(h, cell)
pal = []
for k in range(K):
    m = lab == k
    med = np.median(alb[m], 0)
    q = np.percentile(alb[m].mean(1), [10, 90]) / alb[m].mean(1).mean()
    pal.append(med)
    print(k, 'share %.2f' % m.mean(), 'albedo', med.round(3), 'spread', q.round(2), ' '.join('%s=%.2f' % (nm, np.median(F[m][:, i])) for i, nm in enumerate(names)))
def show(a): a = np.clip(a * 2.2, 0, 1); return np.where(a <= .0031308, a * 12.92, 1.055 * a ** (1 / 2.4) - .055)
pal = np.array(pal)
img = np.concatenate([show(alb), show(pal[lab])], 1)
Image.fromarray((img * 255).astype(np.uint8)).resize((1600, 800)).save(out)
np.save(out + '.lab.npy', lab.astype(np.uint8)); np.save(out + '.pal.npy', pal)
