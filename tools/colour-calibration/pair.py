import sys, numpy as np
from PIL import Image
d = np.load(sys.argv[1]); app = Image.open(sys.argv[2]).convert('RGB'); out = sys.argv[3]
refl = np.clip((np.dstack([d['B04'], d['B03'], d['B02']]) - 1000) / 10000, 0, 1)
lin = refl * 2.05; lin = lin / (1 + lin * .18) * 1.02
c = np.where(lin <= .0031308, lin * 12.92, 1.055 * np.clip(lin, 0, None) ** (1 / 2.4) - .055)
y = (c * [.2126, .7152, .0722]).sum(-1, keepdims=True); c = y + (c - y) * .95; c = c * .98 + np.array([.62, .66, .72]) * .02
real = Image.fromarray((np.clip(c, 0, 1) * 255).astype(np.uint8)).resize((800, 800))
a = np.array(app); m = a.mean(2) > 40
ys, xs = np.where(m); app = app.crop((xs.min(), ys.min(), xs.max() + 1, ys.max() + 1)).resize((800, 800))
cmp = Image.new('RGB', (1600, 800)); cmp.paste(real, (0, 0)); cmp.paste(app, (800, 0)); cmp.save(out)
z = lambda im, box: im.crop(box).resize((800, 800))
zz = Image.new('RGB', (1600, 800)); zz.paste(z(real, (300, 380, 560, 640)), (0, 0)); zz.paste(z(app, (300, 380, 560, 640)), (800, 0)); zz.save(out.replace('.png', '-zoom.png'))
