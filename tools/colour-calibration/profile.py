import sys, numpy as np
sys.path.insert(0, sys.argv[2])
from feat import features
from scipy import ndimage as nd
d = np.load(sys.argv[1]); lab = np.load(sys.argv[3])
rgb = np.clip((np.dstack([d['B04'], d['B03'], d['B02']]) - 1000) / 10000, 0.002, 1)
h = d['dem'].astype(np.float32); cell = 10.
gy, gx = np.gradient(h, cell)
az, el = np.radians(115.5), np.radians(71.2)
L = np.array([np.sin(az) * np.cos(el), np.cos(az) * np.cos(el), np.sin(el)])
n = np.dstack([-gx, gy, np.ones_like(h)]); n /= np.linalg.norm(n, axis=2, keepdims=True)
s = (0.25 + 0.75 * np.clip(n @ L, 0, 1)) / (0.25 + 0.75 * np.sin(el))
alb = rgb / np.clip(s, 0.3, 2)[..., None]
rock = np.isin(lab, [1, 4])
rock = nd.binary_opening(nd.binary_closing(rock, iterations=2), iterations=2)
rock = nd.binary_opening(rock, iterations=3)  # only real outcrops
dout = nd.distance_transform_edt(~rock) * cell; din = nd.distance_transform_edt(rock) * cell
sd = np.where(rock, din, -dout)
F, names = features(h, cell)
print('rock share %.2f' % rock.mean())
print(' signed dist m |  albedo R G B   | redness | share px')
for a, b in [(-2000, -600), (-600, -300), (-300, -150), (-150, -80), (-80, -40), (-40, -20), (-20, 0), (0, 20), (20, 40), (40, 80), (80, 160), (160, 400)]:
    m = (sd >= a) & (sd < b)
    if m.sum() < 100: continue
    med = np.median(alb[m], 0)
    print('%6d..%5d | %.3f %.3f %.3f | %.2f | %.3f' % (a, b, *med, med[0] / med.sum(), m.mean()))
# rock vs non-rock from terrain: simple logistic on features
from sklearn.linear_model import LogisticRegression
from sklearn.neural_network import MLPClassifier
def tf(F):
    a, sl, t50, t200, p1, p3, rel = np.moveaxis(F, -1, 0)
    return np.stack([np.log1p(np.maximum(a, 0)) / 3, sl / 30, np.tanh(t50 / 10), np.tanh(t200 / 40), p1, p3, rel], -1)
X = tf(F).reshape(-1, 7); y = rock.ravel()
N = h.shape[0]; col = np.tile(np.arange(N), N); tr = col < N * 0.66; te = ~tr
idx = np.random.default_rng(0).choice(np.where(tr)[0], 200000, replace=False)
m = MLPClassifier(hidden_layer_sizes=(12,), max_iter=80, random_state=0, early_stopping=True).fit(X[idx], y[idx])
p = m.predict_proba(X)[:, 1]
print('rock acc train %.3f test %.3f (majority %.3f)' % (((p > .5) == y)[tr].mean(), ((p > .5) == y)[te].mean(), max(y[te].mean(), 1 - y[te].mean())))
np.save(sys.argv[4], np.stack([sd, p.reshape(N, N)]).astype(np.float32))
