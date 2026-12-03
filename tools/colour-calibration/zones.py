"""Reflectance percentiles per zone (by signed distance to the rock outline).

usage: python zones.py data.npz sd.npy
"""
import sys, numpy as np
d = np.load(sys.argv[1]); sd = np.load(sys.argv[2])[0]
refl = np.clip((np.dstack([d['B04'], d['B03'], d['B02']]) - 1000) / 10000, 0.001, 1)
for name, m in [('open sand (< -150 m)', sd < -150), ('near the rock (-150..-10 m)', (sd > -150) & (sd < -10)), ('rock interior (> 40 m)', sd > 40)]:
    a = refl[m]; o = np.argsort(a.mean(1))
    print(name)
    for q in [5, 25, 50, 75, 95]:
        k = int(len(o) * q / 100)
        print('  p%02d' % q, np.median(a[o[max(0, k - 500):k + 500]], 0).round(3))
