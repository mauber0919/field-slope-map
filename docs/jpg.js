'use strict';
/* A small baseline JPEG reader. Browsers can only read JPEGs of one or three colour bands, but GIS software
   also writes four (red, green, blue and see-through) inside a TIFF, so those are decoded here.
   Takes the pieces of the file in order (shared tables first) and returns each band as its own plane. */
const JPG_ZZ = Uint8Array.of(0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63);
const JPG_AAN = [1, 1.387039845, 1.306562965, 1.175875602, 1, 0.785694958, 0.541196100, 0.275899379];

function jpgDecode(pieces) {
  const quant = [], dc = [], ac = [];
  let frame = null, restart = 0, out = null;
  const table = (counts, syms) => {       // Huffman codes: a quick look-up for the short ones, ranges for the rest
    const look = new Int32Array(512).fill(-1), maxcode = new Int32Array(17).fill(-1), mincode = new Int32Array(17), valptr = new Int32Array(17);
    for (let l = 1, code = 0, k = 0; l <= 16; l++, code <<= 1) {
      valptr[l] = k; mincode[l] = code;
      for (let i = 0; i < counts[l - 1]; i++, k++, code++) if (l <= 9) look.fill((l << 8) | syms[k], code << (9 - l), (code + 1) << (9 - l));
      if (counts[l - 1]) maxcode[l] = code - 1;
    }
    return { look, maxcode, mincode, valptr, syms };
  };
  for (const d of pieces) {
    let p = 0;
    while (p + 3 < d.length) {
      if (d[p] !== 0xff) { p++; continue; }
      const m = d[p + 1];
      if (m === 0xd8 || m === 0xff || m === 0) { p += m === 0xff ? 1 : 2; continue; }
      if (m === 0xd9) break;
      const len = (d[p + 2] << 8) | d[p + 3], end = p + 2 + len;
      let q = p + 4;
      if (m === 0xdb) while (q < end) {
        const wide = d[q] >> 4, id = d[q] & 15, t = new Float32Array(64); q++;
        for (let i = 0; i < 64; i++) { const v = wide ? (d[q] << 8) | d[q + 1] : d[q], n = JPG_ZZ[i]; q += wide ? 2 : 1; t[n] = v * JPG_AAN[n >> 3] * JPG_AAN[n & 7] / 8; }
        quant[id] = t;
      } else if (m === 0xc4) while (q < end) {
        const kind = d[q] >> 4, id = d[q] & 15, counts = d.subarray(q + 1, q + 17), n = counts.reduce((a, b) => a + b, 0);
        (kind ? ac : dc)[id] = table(counts, d.subarray(q + 17, q + 17 + n)); q += 17 + n;
      } else if (m === 0xc0 || m === 0xc1) {
        if (d[q] !== 8) throw new Error('kind');
        frame = { h: (d[q + 1] << 8) | d[q + 2], w: (d[q + 3] << 8) | d[q + 4], comps: [] };
        for (let i = 0; i < d[q + 5]; i++) {
          if (d[q + 7 + i * 3] !== 0x11) throw new Error('kind');          // bands stored at different sizes are not handled
          frame.comps.push({ id: d[q + 6 + i * 3], q: d[q + 8 + i * 3] });
        }
      } else if (m === 0xc2 || (m > 0xc4 && m < 0xd0 && m !== 0xc8 && m !== 0xcc)) throw new Error('kind');     // progressive and the rarer kinds
      else if (m === 0xdd) restart = (d[q] << 8) | d[q + 1];
      else if (m === 0xda) {
        const n = d[q], order = [];
        for (let i = 0; i < n; i++) { const c = frame.comps.find(c => c.id === d[q + 1 + i * 2]); c.dc = dc[d[q + 2 + i * 2] >> 4]; c.ac = ac[d[q + 2 + i * 2] & 15]; order.push(c); }
        out = jpgScan(d, end, frame, order, quant, restart);
        p = d.length; continue;
      }
      p = end;
    }
  }
  if (!out) throw new Error('kind');
  return out;
}

function jpgScan(d, start, frame, comps, quant, restart) {
  const bw = Math.ceil(frame.w / 8), bh = Math.ceil(frame.h / 8), W = bw * 8, planes = comps.map(() => new Uint8Array(W * bh * 8));
  const f = new Float32Array(64), pred = new Int32Array(comps.length);
  let pos = start, buf = 0, cnt = 0;
  const fill = () => {
    while (cnt <= 24) {
      let b = d[pos];
      if (b === 0xff) { if (d[pos + 1] === 0) pos += 2; else b = 0; }      // at a marker: feed zeros and stay
      else if (pos < d.length) pos++; else b = 0;
      buf = (buf << 8) | b; cnt += 8;
    }
  };
  const bits = n => { if (cnt < n) fill(); cnt -= n; return (buf >>> cnt) & ((1 << n) - 1); };
  const sym = h => {
    if (cnt < 16) fill();
    const e = h.look[(buf >>> (cnt - 9)) & 511];
    if (e >= 0) { cnt -= e >> 8; return e & 255; }
    for (let l = 10; l <= 16; l++) { const code = (buf >>> (cnt - l)) & ((1 << l) - 1); if (code <= h.maxcode[l]) { cnt -= l; return h.syms[h.valptr[l] + code - h.mincode[l]]; } }
    throw new Error('kind');
  };
  const signed = (v, s) => v < (1 << (s - 1)) ? v - (1 << s) + 1 : v;
  const clamp = v => v < 0 ? 0 : v > 255 ? 255 : v;
  for (let by = 0, count = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++, count++) {
    if (restart && count && count % restart === 0) {
      cnt = 0; buf = 0; pred.fill(0);
      while (pos < d.length - 1 && !(d[pos] === 0xff && d[pos + 1] >= 0xd0 && d[pos + 1] <= 0xd7)) pos++;
      pos += 2;
    }
    for (let c = 0; c < comps.length; c++) {
      const comp = comps[c], qt = quant[comp.q], plane = planes[c], at = by * 8 * W + bx * 8;
      const t = sym(comp.dc);
      pred[c] += t ? signed(bits(t), t) : 0;
      let flat = true;
      for (let k = 1; k < 64;) {
        const rs = sym(comp.ac), s = rs & 15;
        if (!s) { if (rs === 0xf0) { k += 16; continue; } break; }
        k += rs >> 4;
        if (flat) { f.fill(0); flat = false; }
        const n = JPG_ZZ[k++]; f[n] = signed(bits(s), s) * qt[n];
      }
      if (flat) {                 // one value for the whole block: the usual case outside the picture's edges
        const v = clamp(Math.round(pred[c] * qt[0]) + 128);
        for (let r = 0; r < 8; r++) plane.fill(v, at + r * W, at + r * W + 8);
        continue;
      }
      f[0] = pred[c] * qt[0];
      // inverse cosine transform, columns then rows (the floating-point method of the reference JPEG code)
      for (let pass = 0; pass < 2; pass++) for (let i = 0; i < 8; i++) {
        const o = pass ? i * 8 : i, st = pass ? 1 : 8;
        let t0 = f[o], t1 = f[o + 2 * st], t2 = f[o + 4 * st], t3 = f[o + 6 * st];
        const a10 = t0 + t2, a11 = t0 - t2, a13 = t1 + t3, a12 = (t1 - t3) * 1.414213562 - a13;
        t0 = a10 + a13; t3 = a10 - a13; t1 = a11 + a12; t2 = a11 - a12;
        let t4 = f[o + st], t5 = f[o + 3 * st], t6 = f[o + 5 * st], t7 = f[o + 7 * st];
        const z13 = t6 + t5, z10 = t6 - t5, z11 = t4 + t7, z12 = t4 - t7, z5 = (z10 + z12) * 1.847759065;
        t7 = z11 + z13; t6 = z5 - z10 * 2.613125930 - t7; t5 = (z11 - z13) * 1.414213562 - t6; t4 = z12 * 1.082392200 - z5 + t5;
        f[o] = t0 + t7; f[o + 7 * st] = t0 - t7; f[o + st] = t1 + t6; f[o + 6 * st] = t1 - t6;
        f[o + 2 * st] = t2 + t5; f[o + 5 * st] = t2 - t5; f[o + 4 * st] = t3 + t4; f[o + 3 * st] = t3 - t4;
      }
      for (let r = 0, k = 0; r < 8; r++) for (let q = 0; q < 8; q++, k++) plane[at + r * W + q] = clamp(Math.round(f[k]) + 128);
    }
  }
  return { w: frame.w, h: frame.h, stride: W, planes };
}
