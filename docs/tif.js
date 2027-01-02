'use strict';
/* Reads a georeferenced TIFF picked on the device and cuts it into map tiles, all in the browser.
   Handles what GIS software normally exports: 8-bit RGB, RGBA, grey or palette; tiles or strips;
   no compression, LZW, deflate or JPEG (the usual choice for air photos). */

// TIFF-flavoured LZW: codes are packed high bit first and grow one code early
function lzwDecode(src, outLen) {
  const out = new Uint8Array(outLen + 4096), prefix = new Uint16Array(4096), suffix = new Uint8Array(4096), lens = new Uint16Array(4096).fill(1);
  let op = 0, ip = 0, buf = 0, nb = 0, bits = 9, next = 258, prev = -1;
  const emit = (code, at, l) => { for (let k = at + l - 1, c = code; k >= at; k--) { if (c < 256) { out[k] = c; } else { out[k] = suffix[c]; c = prefix[c]; } } };
  while (op < outLen) {
    while (nb < bits) { if (ip >= src.length) return out.subarray(0, outLen); buf = (buf << 8) | src[ip++]; nb += 8; }
    const code = (buf >>> (nb - bits)) & ((1 << bits) - 1);
    nb -= bits; buf &= (1 << nb) - 1;
    if (code === 256) { bits = 9; next = 258; prev = -1; continue; }
    if (code === 257) break;
    if (prev === -1) { out[op++] = code; prev = code; continue; }
    let l;
    if (code < next) { l = lens[code]; emit(code, op, l); }
    else { l = lens[prev] + 1; emit(prev, op, l - 1); out[op + l - 1] = out[op]; }
    if (next < 4096) { prefix[next] = prev; suffix[next] = out[op]; lens[next] = lens[prev] + 1; next++; }
    if (next >= (1 << bits) - 1 && bits < 12) bits++;
    op += l; prev = code;
  }
  return out.subarray(0, outLen);
}

async function openTiff(file) {
  const bytes = async (pos, n) => new DataView(await file.slice(pos, pos + n).arrayBuffer());
  const head = await bytes(0, 8), mark = head.getUint16(0);
  if (mark !== 0x4949 && mark !== 0x4d4d) throw new Error('not tiff');
  const le = mark === 0x4949;
  if (head.getUint16(2, le) !== 42) throw new Error('bigtiff');
  const at = head.getUint32(4, le), count = (await bytes(at, 2)).getUint16(0, le), dir = await bytes(at + 2, count * 12);
  const SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 6: 1, 7: 1, 8: 2, 9: 4, 11: 4, 12: 8 }, tags = {};
  for (let i = 0; i < count; i++) {
    const tag = dir.getUint16(i * 12, le), type = dir.getUint16(i * 12 + 2, le), n = dir.getUint32(i * 12 + 4, le), size = (SIZE[type] || 1) * n;
    tags[tag] = async () => {
      const d = size <= 4 ? new DataView(dir.buffer, i * 12 + 8, 4) : await bytes(dir.getUint32(i * 12 + 8, le), size);
      if (type === 2) return new TextDecoder('latin1').decode(new Uint8Array(d.buffer, d.byteOffset, size));
      return Array.from({ length: n }, (_, k) => type === 3 ? d.getUint16(k * 2, le) : type === 4 ? d.getUint32(k * 4, le) : type === 12 ? d.getFloat64(k * 8, le) : d.getUint8(k));
    };
  }
  const get = async (t, dflt) => tags[t] ? tags[t]() : dflt;
  const width = (await get(256))[0], height = (await get(257))[0], bits = await get(258, [1]), comp = (await get(259, [1]))[0];
  const photo = (await get(262, [1]))[0], spp = (await get(277, [1]))[0], planar = (await get(284, [1]))[0], pred = (await get(317, [1]))[0];
  const extra = await get(338, []), cmap = await get(320, null), jpeg = comp === 7;
  if (bits.some(b => b !== 8) || planar !== 1 || ![1, 2, 3, 6].includes(photo) || (photo === 2 && spp < 3) || (photo === 6 && !jpeg) || (jpeg && spp !== 3 && spp !== 4)) throw new Error('kind');
  if (![1, 5, 7, 8, 32946].includes(comp)) throw new Error('compression');
  // JPEG blocks share one set of tables kept apart from them; each block becomes a small JPEG the browser can read
  const tables = jpeg && tags[347] ? Uint8Array.from(await get(347)) : null;
  const jc = jpeg ? document.createElement('canvas') : null, jg = jc?.getContext('2d', { willReadFrequently: true });
  let tw, th, offs, lens;
  if (tags[322]) { tw = (await get(322))[0]; th = (await get(323))[0]; offs = await get(324); lens = await get(325); }
  else { tw = width; th = Math.min((await get(278, [height]))[0], height); offs = await get(273); lens = await get(279); }
  const across = Math.ceil(width / tw), colour = photo === 2 ? 3 : 1, alpha = spp > colour && (extra[0] === 1 || extra[0] === 2) ? colour : -1;

  // without a see-through band, the "no data" value written by GIS software marks the empty surroundings (exact only in lossless files)
  const none = alpha < 0 && !jpeg && tags[42113] ? parseFloat(await get(42113)) : NaN;
  // where it is on the ground
  const scale = await get(33550, null), tie = await get(33922, null), keys = await get(34735, []), ascii = await get(34737, '');
  if (!scale || !tie) throw new Error('no position');
  const ox = tie[3] - tie[0] * scale[0], oy = tie[4] + tie[1] * scale[1];
  const key = id => { for (let i = 4; i + 3 < keys.length; i += 4) if (keys[i] === id && keys[i + 1] === 0) return keys[i + 3]; return 0; };
  const model = key(1024), pcs = key(3072), gcs = key(2048);
  if (/TWD_?67|Hu_Tzu_Shan/i.test(ascii) || [3821, 3828].includes(pcs) || gcs === 3821) throw new Error('twd67');
  let crs;
  if (model === 2 || (Math.abs(ox) <= 180 && Math.abs(oy) <= 90)) crs = 'lonlat';
  else if ([3857, 102100, 900913].includes(pcs)) crs = 'mercator';
  else if (pcs === 3826 || ((pcs === 0 || pcs === 32767) && ox > 90000 && ox < 420000 && oy > 2300000 && oy < 2950000)) crs = 'tm2';
  else throw new Error('crs');

  // one block of the picture as RGBA; the few most recent ones are kept because neighbouring map tiles share them
  const kept = new Map(), room = Math.max(12, Math.floor(64e6 / (tw * Math.min(th, height) * 4)));
  if (tw * Math.min(th, height) > 40e6) throw new Error('strips');
  async function block(i) {
    if (kept.has(i)) { const v = kept.get(i); kept.delete(i); kept.set(i, v); return v; }
    const bw = tw, bh = tags[322] ? th : Math.min(th, height - i * th), raw = new Uint8Array(await file.slice(offs[i], offs[i] + lens[i]).arrayBuffer()), need = bw * bh * spp;
    if (jpeg && (spp === 4 || self.TIF_OWN_JPEG) && photo === 2) {
      // four bands (colour plus see-through): browsers cannot read such a JPEG, so it is decoded here
      const r = jpgDecode([tables || new Uint8Array(0), raw]), out = new Uint8Array(bw * bh * 4), [R, G, B, A] = r.planes;
      for (let y = 0, k = 0; y < bh; y++) for (let x = 0, s = y * r.stride; x < bw; x++, s++, k += 4) {
        out[k] = R[s]; out[k + 1] = G[s]; out[k + 2] = B[s]; out[k + 3] = alpha >= 0 && A ? A[s] : 255;
      }
      kept.set(i, out);
      if (kept.size > room) kept.delete(kept.keys().next().value);
      return out;
    }
    if (jpeg) {
      if (spp !== 3) throw new Error('kind');
      // colours stored as plain RGB need a note saying so, or the browser reads them as YCbCr
      const note = photo === 2 ? Uint8Array.of(0xff, 0xee, 0, 14, 65, 100, 111, 98, 101, 0, 100, 0, 0, 0, 0, 0) : new Uint8Array(0);
      const bmp = await createImageBitmap(new Blob([Uint8Array.of(0xff, 0xd8), note, tables ? tables.subarray(2, tables.length - 2) : new Uint8Array(0),
        raw[0] === 0xff && raw[1] === 0xd8 ? raw.subarray(2) : raw], { type: 'image/jpeg' }));
      jc.width = bw; jc.height = bh; jg.drawImage(bmp, 0, 0); bmp.close?.();
      const out = new Uint8Array(jg.getImageData(0, 0, bw, bh).data.buffer);
      kept.set(i, out);
      if (kept.size > room) kept.delete(kept.keys().next().value);
      return out;
    }
    let px = comp === 1 ? raw : comp === 5 ? lzwDecode(raw, need)
      : new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate'))).arrayBuffer());
    if (pred === 2) { px = px.slice(); for (let r = 0; r < bh; r++) for (let k = r * bw * spp + spp, end = (r + 1) * bw * spp; k < end; k++) px[k] += px[k - spp]; }
    const out = new Uint8Array(bw * bh * 4);
    for (let p = 0, q = 0, n = bw * bh; p < n; p++, q += spp) {
      if (photo === 2) { out[p * 4] = px[q]; out[p * 4 + 1] = px[q + 1]; out[p * 4 + 2] = px[q + 2]; }
      else if (photo === 3 && cmap) { const c = px[q], m = cmap.length / 3; out[p * 4] = cmap[c] >> 8; out[p * 4 + 1] = cmap[m + c] >> 8; out[p * 4 + 2] = cmap[2 * m + c] >> 8; }
      else out[p * 4] = out[p * 4 + 1] = out[p * 4 + 2] = px[q];
      out[p * 4 + 3] = alpha >= 0 ? px[q + alpha] : px[q] === none && (colour === 1 || (px[q + 1] === none && px[q + 2] === none)) ? 0 : 255;
    }
    kept.set(i, out);
    if (kept.size > room) kept.delete(kept.keys().next().value);
    return out;
  }
  return { width, height, tw, th, across, ox, oy, sx: scale[0], sy: scale[1], crs, block };
}

/* Cuts the picture into 256-pixel Web Mercator tiles and hands each to put(z, x, y, blob).
   fwd(lon, lat) gives TWD97 metres. Returns the box in degrees and the zoom range that was made. */
async function tiffToTiles(file, fwd, put, getBlob, progress, signal) {
  const t = await openTiff(file), R = Math.PI / 180, M = 20037508.342789244;
  const lonOf = (x, z) => x / 2 ** z * 360 - 180, latOf = (y, z) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / 2 ** z))) / R;
  // ground position of a lon/lat in the picture's own coordinates
  const ground = t.crs === 'tm2' ? fwd : t.crs === 'lonlat' ? (lon, lat) => [lon, lat] : (lon, lat) => [lon * M / 180, Math.asinh(Math.tan(lat * R)) * M / Math.PI];
  // and back, by stepping towards the answer (only needed for the four corners)
  const back = (X, Y) => {
    if (t.crs === 'lonlat') return [X, Y];
    if (t.crs === 'mercator') return [X / M * 180, Math.atan(Math.sinh(Y / M * Math.PI)) / R];
    let lon = 121 + (X - 250000) / 102000, lat = Y / 110700;
    for (let i = 0; i < 8; i++) { const [e, n] = fwd(lon, lat); lon += (X - e) / (111320 * Math.cos(lat * R)); lat += (Y - n) / 110574; }
    return [lon, lat];
  };
  const corners = [[0, 0], [t.width, 0], [0, t.height], [t.width, t.height]].map(([i, j]) => back(t.ox + i * t.sx, t.oy - j * t.sy));
  const box = [Math.min(...corners.map(c => c[0])), Math.min(...corners.map(c => c[1])), Math.max(...corners.map(c => c[0])), Math.max(...corners.map(c => c[1]))];
  if (!(box[0] > 118.5 && box[2] < 123.5 && box[1] > 20.8 && box[3] < 26.5)) throw new Error('far');
  // finest level: the first whose pixels are no more than about 1.2 times the picture's
  const metres = t.crs === 'lonlat' ? t.sx * 111320 * Math.cos(box[1] * R) : t.crs === 'mercator' ? t.sx * Math.cos(box[1] * R) : t.sx;
  const zmax = Math.max(10, Math.min(21, Math.ceil(Math.log2(156543.034 * Math.cos(box[1] * R) / metres) - 0.27)));
  const zmin = Math.max(8, zmax - Math.ceil(Math.log2(Math.max(t.width, t.height) / 256)) - 1);
  const range = z => [Math.floor((box[0] + 180) / 360 * 2 ** z), Math.floor((1 - Math.asinh(Math.tan(box[3] * R)) / Math.PI) / 2 * 2 ** z),
    Math.floor((box[2] + 180) / 360 * 2 ** z), Math.floor((1 - Math.asinh(Math.tan(box[1] * R)) / Math.PI) / 2 * 2 ** z)];
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 256;
  const g = canvas.getContext('2d', { willReadFrequently: true });
  let webp = true, bytes = 0, made = 0;
  // smallest file that keeps the picture: WebP where the browser can write it, else JPEG, or PNG when part is see-through
  const encode = async solid => {
    const as = (type, q) => new Promise(r => canvas.toBlob(r, type, q));
    if (webp) { const b = await as('image/webp', 0.9); if (b && b.type === 'image/webp') return b; webp = false; }
    return solid ? as('image/jpeg', 0.9) : as('image/png');
  };
  const [x0, y0, x1, y1] = range(zmax), total = (x1 - x0 + 1) * (y1 - y0 + 1) * 1.34;
  let done = 0;
  const img = g.createImageData(256, 256), d = img.data, bw = t.tw, bh = t.th;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    if (signal.aborted) throw new Error('stopped');
    // picture coordinates of the tile's corners; inside one tile they change evenly enough to interpolate
    const c = [[x, y], [x + 1, y], [x, y + 1], [x + 1, y + 1]].map(([a, b]) => { const [X, Y] = ground(lonOf(a, zmax), latOf(b, zmax)); return [(X - t.ox) / t.sx - 0.5, (t.oy - Y) / t.sy - 0.5]; });
    const us = c.map(p => p[0]), vs = c.map(p => p[1]);
    const i0 = Math.max(0, Math.floor(Math.min(...us)) - 1), i1 = Math.min(t.width - 1, Math.ceil(Math.max(...us)) + 1), j0 = Math.max(0, Math.floor(Math.min(...vs)) - 1), j1 = Math.min(t.height - 1, Math.ceil(Math.max(...vs)) + 1);
    done++;
    if (i0 > i1 || j0 > j1) continue;
    const bx0 = Math.floor(i0 / bw), by0 = Math.floor(j0 / bh), nbx = Math.floor(i1 / bw) - bx0 + 1, nby = Math.floor(j1 / bh) - by0 + 1, blocks = [];
    for (let b = 0; b < nby; b++) for (let a = 0; a < nbx; a++) blocks.push(await t.block((by0 + b) * t.across + bx0 + a));
    let seen = false, solid = true;
    for (let r = 0, k = 0; r < 256; r++) {
      const fv = (r + 0.5) / 256, ua = us[0] + (us[2] - us[0]) * fv, ub = us[1] + (us[3] - us[1]) * fv, va = vs[0] + (vs[2] - vs[0]) * fv, vb = vs[1] + (vs[3] - vs[1]) * fv;
      for (let q = 0; q < 256; q++, k += 4) {
        const fu = (q + 0.5) / 256, u = ua + (ub - ua) * fu, v = va + (vb - va) * fu, i = Math.floor(u), j = Math.floor(v), du = u - i, dv = v - j;
        let R_ = 0, G = 0, B = 0, A = 0;
        for (let n = 0; n < 4; n++) {
          const w = (n & 1 ? du : 1 - du) * (n & 2 ? dv : 1 - dv), ii = i + (n & 1), jj = j + (n >> 1);
          if (w === 0 || ii < 0 || jj < 0 || ii >= t.width || jj >= t.height) continue;
          const blk = blocks[(Math.floor(jj / bh) - by0) * nbx + Math.floor(ii / bw) - bx0], o = ((jj % bh) * bw + ii % bw) * 4, a = blk[o + 3] * w;
          R_ += blk[o] * a; G += blk[o + 1] * a; B += blk[o + 2] * a; A += a;
        }
        if (A >= 127.5) { d[k] = R_ / A; d[k + 1] = G / A; d[k + 2] = B / A; d[k + 3] = 255; seen = true; }
        else { d[k] = d[k + 1] = d[k + 2] = d[k + 3] = 0; solid = false; }
      }
    }
    if (seen) { g.putImageData(img, 0, 0); const b = await encode(solid); await put(zmax, x, y, b); bytes += b.size; made++; }
    if (done % 8 === 0) { progress(done / total); await new Promise(r => setTimeout(r)); }
  }
  // coarser levels: each tile is its four finer ones drawn at half size
  let step = (x1 - x0 + 1) * (y1 - y0 + 1);
  for (let z = zmax - 1; z >= zmin; z--) {
    const [a0, b0, a1, b1] = range(z);
    for (let y = b0; y <= b1; y++) for (let x = a0; x <= a1; x++) {
      if (signal.aborted) throw new Error('stopped');
      g.clearRect(0, 0, 256, 256);
      let any = false;
      for (let n = 0; n < 4; n++) {
        const blob = await getBlob(z + 1, x * 2 + (n & 1), y * 2 + (n >> 1));
        if (!blob) continue;
        const bmp = await createImageBitmap(blob);
        g.drawImage(bmp, (n & 1) * 128, (n >> 1) * 128, 128, 128); bmp.close?.(); any = true;
      }
      if (!any) continue;
      const p = g.getImageData(0, 0, 256, 256).data;
      let solid = true; for (let k = 3; k < p.length; k += 4) if (p[k] < 255) { solid = false; break; }
      const b = await encode(solid); await put(z, x, y, b); bytes += b.size; made++;
    }
    step /= 4; done += step; progress(Math.min(1, done / total));
  }
  return { box, z: [zmin, zmax], bytes, n: made };
}
