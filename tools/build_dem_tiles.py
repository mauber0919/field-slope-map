"""Turn the MOI 20 m DEM (TWD97 / TM2 zone 121) into Web Mercator elevation tiles.

Usage: python build_dem_tiles.py <dem.tif> <output folder>

The source file is opened read-only. Tiles are 256 px lossless WebP in
"terrarium" encoding (elevation = R*256 + G + B/256 - 32768), rounded to 0.25 m.
Zoom 13 is about 17.5 m per pixel in Taiwan, which holds all of the 20 m data.
"""
import json
import math
import os
import sys

import numpy as np
from PIL import Image

SRC, OUT = sys.argv[1], sys.argv[2]
WIDTH, HEIGHT, OFFSET = 10035, 18852, 8      # uncompressed float32, one strip per row
E0, N0, CELL = 150980.0, 2799160.0, 20.0     # centre of the top-left cell (.tfw)
ZMIN, ZMAX = 6, 13
STEP = 0.25

dem = np.memmap(SRC, dtype="<f4", mode="r", offset=OFFSET, shape=(HEIGHT, WIDTH))


def to_twd97(lon, lat):
    """WGS84/TWD97 degrees to TM2 zone 121 metres."""
    a, f, k0 = 6378137.0, 1 / 298.257222101, 0.9999
    e2 = f * (2 - f)
    ep2 = e2 / (1 - e2)
    p, l = np.radians(lat), np.radians(lon - 121.0)
    s, c, t = np.sin(p), np.cos(p), np.tan(p) ** 2
    n = a / np.sqrt(1 - e2 * s * s)
    cc, A = ep2 * c * c, l * c
    m = a * ((1 - e2 / 4 - 3 * e2**2 / 64 - 5 * e2**3 / 256) * p
             - (3 * e2 / 8 + 3 * e2**2 / 32 + 45 * e2**3 / 1024) * np.sin(2 * p)
             + (15 * e2**2 / 256 + 45 * e2**3 / 1024) * np.sin(4 * p)
             - (35 * e2**3 / 3072) * np.sin(6 * p))
    e = 250000 + k0 * n * (A + (1 - t + cc) * A**3 / 6
                           + (5 - 18 * t + t * t + 72 * cc - 58 * ep2) * A**5 / 120)
    nn = k0 * (m + n * np.tan(p) * (A * A / 2 + (5 - t + 9 * cc + 4 * cc * cc) * A**4 / 24
               + (61 - 58 * t + t * t + 600 * cc - 330 * ep2) * A**6 / 720))
    return e, nn


def sample(z, x, y):
    """Bilinear sample at pixel centres. Cells without data are NaN."""
    n = 2**z * 256
    px = (x * 256 + np.arange(256) + 0.5) / n
    py = (y * 256 + np.arange(256) + 0.5) / n
    lon = px * 360 - 180
    lat = np.degrees(np.arctan(np.sinh(math.pi * (1 - 2 * py))))
    e, nn = to_twd97(*np.meshgrid(lon, lat))
    c, r = (e - E0) / CELL, (N0 - nn) / CELL
    c0, r0 = np.floor(c).astype(int), np.floor(r).astype(int)
    if c0.max() < 0 or r0.max() < 0 or c0.min() >= WIDTH - 1 or r0.min() >= HEIGHT - 1:
        return None
    ra, rb = max(r0.min(), 0), min(r0.max() + 2, HEIGHT)
    ca, cb = max(c0.min(), 0), min(c0.max() + 2, WIDTH)
    win = np.array(dem[ra:rb, ca:cb], dtype="f8")
    win[win < -1000] = np.nan
    if np.isnan(win).all():
        return None
    ok = (c0 >= ca) & (c0 + 1 < cb) & (r0 >= ra) & (r0 + 1 < rb)
    ci, ri = np.where(ok, c0 - ca, 0), np.where(ok, r0 - ra, 0)
    fc, fr = c - c0, r - r0
    total, weight = np.zeros(c.shape), np.zeros(c.shape)
    for dr, dc, w in ((0, 0, (1 - fr) * (1 - fc)), (0, 1, (1 - fr) * fc),
                      (1, 0, fr * (1 - fc)), (1, 1, fr * fc)):
        v = win[ri + dr, ci + dc]
        good = ok & ~np.isnan(v)
        total += np.where(good, np.nan_to_num(v) * w, 0)
        weight += np.where(good, w, 0)
    with np.errstate(invalid="ignore", divide="ignore"):
        out = np.where(weight > 0, total / weight, np.nan)
    return None if np.isnan(out).all() else out


index = {}


def save(z, x, y, elev):
    q = np.round((np.nan_to_num(elev, nan=0.0) + 32768) / STEP) * STEP
    whole = np.floor(q).astype(int)
    rgb = np.dstack([whole // 256, whole % 256, ((q - whole) * 256).astype(int)]).astype("uint8")
    folder = os.path.join(OUT, str(z), str(x))
    os.makedirs(folder, exist_ok=True)
    path = os.path.join(folder, f"{y}.webp")
    Image.fromarray(rgb).save(path, lossless=True, quality=60, method=4)
    index[f"{z}/{x}/{y}"] = os.path.getsize(path)


def build(z, x, y):
    if z == ZMAX:
        elev = sample(z, x, y)
    else:
        full, any_data = np.full((512, 512), np.nan), False
        for dy in (0, 1):
            for dx in (0, 1):
                child = build(z + 1, 2 * x + dx, 2 * y + dy)
                if child is not None:
                    full[dy * 256:dy * 256 + 256, dx * 256:dx * 256 + 256] = child
                    any_data = True
        if not any_data:
            return None
        blocks = full.reshape(256, 2, 256, 2)
        count = (~np.isnan(blocks)).sum(axis=(1, 3))
        with np.errstate(invalid="ignore", divide="ignore"):
            elev = np.where(count > 0, np.nansum(blocks, axis=(1, 3)) / count, np.nan)
    if elev is not None:
        save(z, x, y, elev)
    return elev


def tile_of(lon, lat, z):
    n, r = 2**z, math.radians(lat)
    return int((lon + 180) / 360 * n), int((1 - math.asinh(math.tan(r)) / math.pi) / 2 * n)


if __name__ == "__main__":
    # sanity check of the projection: zone origin must land on E 250000
    e, _ = to_twd97(np.array([121.0]), np.array([23.5]))
    assert abs(e[0] - 250000) < 1e-6
    x0, y0 = tile_of(119.9, 25.5, ZMIN)
    x1, y1 = tile_of(122.1, 21.7, ZMIN)
    for ty in range(y0, y1 + 1):
        for tx in range(x0, x1 + 1):
            build(ZMIN, tx, ty)
    with open(os.path.join(OUT, "index.json"), "w") as fh:
        json.dump({"minzoom": ZMIN, "maxzoom": ZMAX, "tiles": index}, fh, separators=(",", ":"))
    for z in range(ZMIN, ZMAX + 1):
        sizes = [v for k, v in index.items() if k.startswith(f"{z}/")]
        print(z, len(sizes), "tiles", round(sum(sizes) / 1e6, 1), "MB")
    print("total", len(index), round(sum(index.values()) / 1e6, 1), "MB")
