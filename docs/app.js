'use strict';
const SLOPE = 'https://landslide.geologycloud.tw/jlwmts/jetlink/Slp20/GoogleMapsCompatible/';
const GEO = SLOPE.replace('Slp20', 'gm50000');   // 1:50,000 geology
const DEM = new URL('dem/', location.href).href;
// This site shares its address with the owner's other GitHub Pages sites, so stored names carry a prefix
const CACHE = 'fsm-tiles-v1', K_VIEW = 'fsm.view', K_AREAS = 'fsm.areas', K_PACKS = 'fsm.packs';
// tiles cut from a map picture (GeoTIFF) imported on this device are stored under this made-up address
const PACK = new URL('pack/', location.href).href;
// National Land Surveying and Mapping Center: general map with contours, orthophoto, and a transparent label layer
// (its addresses put the row before the column)
const nlsc = n => (z, x, y) => `https://wmts.nlsc.gov.tw/wmts/${n}/default/GoogleMapsCompatible/${z}/${y}/${x}`;
// where each kind of tile comes from
const URLS = { slope: (z, x, y) => `${SLOPE}${z}/${x}/${y}.png`, geo: (z, x, y) => `${GEO}${z}/${x}/${y}.png`,
  dem: (z, x, y) => `${DEM}${z}/${x}/${y}.webp`, emap: nlsc('EMAP5'), photo: nlsc('PHOTO2'), label: nlsc('EMAP2') };
const DAYS = 30;               // a saved area older than this is marked in the list
// The layer list, top first, in an order the owner fixed. The geology map is half see-through so the slope map shows under it;
// the others are solid, so a ticked one hides those under it. Imported pictures always lie above all of these.
// The general map is not in the list: it is the ground under everything, seen wherever nothing ticked covers it.
const LAYERS = [['geo', '地質圖'], ['slope', '坡度圖'], ['photo', '正射影像']];
const SLOPE_BOX = [119.86, 21.81, 122.06, 25.44];
// z15 is 4.4 m per pixel, finer than the 6 m source. z8-9 are a handful of tiles
// that keep the wider surroundings visible when zoomed out without network.
const SLOPE_Z = [8, 15];
const DEM_Z = [8, 13];
const MAX_TILES = 7000;        // per area over all five kinds of map, to stay light on the public servers
// Average tile size by zoom (bytes), measured in mountain terrain
const AVG = { 8: 91e3, 9: 135e3, 10: 119e3, 11: 141e3, 12: 136e3, 13: 126e3, 14: 108e3, 15: 68e3 };
const AVG_GEO = { 8: 66e3, 9: 80e3, 10: 60e3, 11: 37e3, 12: 32e3, 13: 26e3, 14: 17e3, 15: 10e3 };
const AVG_NLSC = { emap: 22e3, photo: 32e3, label: 15e3 };      // rough, from a few mountain tiles
// Block with no elevation in the source DEM, as TWD97 cell edges and as an outline to draw
const GAP_E = [250830, 263470], GAP_N = [2704690, 2717430];
const GAP = [[121.0083, 24.4488], [121.1328, 24.4488], [121.1329, 24.5636], [121.0083, 24.5637], [121.0083, 24.4488]];

const $ = id => document.getElementById(id);
const warn = t => { $('warn').textContent = t; $('warn').hidden = false; };

/* ---------- storage: the app must keep working when the browser refuses it ---------- */
// what was saved in this visit is also kept in memory, so the list stays right when the browser refuses to store it
const mem = {};
const load = (k, d) => { if (k in mem) return mem[k]; try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const save = (k, v) => { mem[k] = v; try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } };   // false: kept for this visit only
const store = () => self.caches ? caches.open(CACHE) : Promise.reject(new Error('no storage'));

// Without the tile list every elevation tile would be flat, so say so instead
let demIndex = { tiles: {}, minzoom: 6, maxzoom: 13 };
const ready = fetch('dem/index.json').then(r => r.json()).then(j => { demIndex = j; }).catch(() => warn(location.protocol === 'file:'
  ? '直接點兩下開啟網頁檔時，3D 高度和離線功能無法使用。請改用資料夾裡的「在電腦上開啟.bat」。'
  : '地形資料讀取失敗，3D 會是平的。請連上網路後重新整理。'));
if (!isSecureContext) warn('這個網址不是 https，離線地圖和定位無法使用。');

/* ---------- tiles: saved copy first, then network ---------- */
async function getTile(url, signal) {
  const hit = await store().then(c => c.match(url)).catch(() => null);
  if (hit) return hit.arrayBuffer();
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error('tile ' + r.status);
  return r.arrayBuffer();
}
let seaTile;
function flatTile() {          // sea level everywhere, terrarium encoding
  seaTile ||= new Promise(done => {
    const c = document.createElement('canvas'); c.width = c.height = 256;
    const g = c.getContext('2d'); g.fillStyle = 'rgb(128,0,0)'; g.fillRect(0, 0, 256, 256);
    c.toBlob(b => done(b.arrayBuffer()), 'image/png');
  });
  return seaTile.then(b => b.slice(0));
}
// Outside a saved area there is no detailed tile, so enlarge the nearest saved
// coarser one. It keeps the surroundings visible in 3D when there is no network.
async function fromCoarser(kind, key, minz, isDem) {
  const [z, x, y] = key.split('/').map(Number), cache = await store().catch(() => null);
  for (let d = 1; cache && z - d >= minz; d++) {
    const n = 2 ** d, hit = await cache.match(URLS[kind](z - d, Math.floor(x / n), Math.floor(y / n)));
    if (!hit) continue;
    const img = await createImageBitmap(await hit.blob(), { colorSpaceConversion: 'none' });
    const c = document.createElement('canvas'); c.width = c.height = 256;
    const g = c.getContext('2d', { willReadFrequently: isDem }), s = 256 / n, ox = x % n * s, oy = y % n * s;
    if (isDem) {               // heights are packed in RGB, so interpolate the decoded values
      g.drawImage(img, 0, 0);
      const p = g.getImageData(0, 0, 256, 256).data, out = g.createImageData(256, 256), lim = v => Math.max(0, Math.min(255, v));
      const h = (i, j) => { const k = (lim(j) * 256 + lim(i)) * 4; return p[k] * 256 + p[k + 1] + p[k + 2] / 256; };
      for (let j = 0, k = 0; j < 256; j++) for (let i = 0; i < 256; i++, k += 4) {
        const u = ox + (i + .5) / n - .5, v = oy + (j + .5) / n - .5, a = Math.floor(u), b = Math.floor(v), fu = u - a, fv = v - b;
        const e = (h(a, b) * (1 - fu) + h(a + 1, b) * fu) * (1 - fv) + (h(a, b + 1) * (1 - fu) + h(a + 1, b + 1) * fu) * fv;
        out.data[k] = e >> 8; out.data[k + 1] = e & 255; out.data[k + 2] = (e % 1) * 256; out.data[k + 3] = 255;
      }
      g.putImageData(out, 0, 0);
    } else g.drawImage(img, ox, oy, s, s, 0, 0, 256, 256);
    return new Promise(r => c.toBlob(b => r(b.arrayBuffer()), 'image/png'));
  }
  return null;
}
async function tileOrCoarser(kind, key, minz, isDem, signal) {
  try { return await getTile(URLS[kind](...key.split('/')), signal); }
  catch (e) {
    const alt = signal.aborted ? null : await fromCoarser(kind, key, minz, isDem);
    if (alt) return alt;
    throw e;
  }
}
for (const kind of ['slope', 'geo', 'emap', 'photo']) maplibregl.addProtocol(kind, async (p, ac) =>
  ({ data: await tileOrCoarser(kind, p.url.slice(kind.length + 3), SLOPE_Z[0], false, ac.signal) }));
// Imported map pictures: the one chosen in the menu is drawn; past its finest level the tile is enlarged
const packs = () => { const a = load(K_PACKS, []); return Array.isArray(a) ? a.filter(p => p && okBox(p.box) && Array.isArray(p.z)) : []; };
let clearTile;
const blankTile = () => (clearTile ||= new Promise(done => {
  const c = document.createElement('canvas'); c.width = c.height = 256; c.toBlob(b => done(b.arrayBuffer()), 'image/png');
})).then(b => b.slice(0));
maplibregl.addProtocol('pack', async p => {
  const [id, z, x, y] = p.url.slice(7).split('/'), cache = await store().catch(() => null);
  const hit = cache && await cache.match(`${PACK}${id}/${z}/${x}/${y}`);
  return { data: hit ? await hit.arrayBuffer() : await blankTile() };
});
maplibregl.addProtocol('dem', async (p, ac) => {
  const k = p.url.slice(6);
  await ready;
  return { data: demIndex.tiles[k] ? await tileOrCoarser('dem', k, DEM_Z[0], true, ac.signal) : await flatTile() };
});

/* ---------- coordinates ---------- */
function twd97(lon, lat) {
  const a = 6378137, f = 1 / 298.257222101, k0 = 0.9999, e2 = f * (2 - f), ep2 = e2 / (1 - e2), R = Math.PI / 180;
  const p = lat * R, l = (lon - 121) * R, s = Math.sin(p), c = Math.cos(p), t = Math.tan(p) ** 2;
  const n = a / Math.sqrt(1 - e2 * s * s), cc = ep2 * c * c, A = l * c;
  const m = a * ((1 - e2 / 4 - 3 * e2 ** 2 / 64 - 5 * e2 ** 3 / 256) * p
    - (3 * e2 / 8 + 3 * e2 ** 2 / 32 + 45 * e2 ** 3 / 1024) * Math.sin(2 * p)
    + (15 * e2 ** 2 / 256 + 45 * e2 ** 3 / 1024) * Math.sin(4 * p) - 35 * e2 ** 3 / 3072 * Math.sin(6 * p));
  return [250000 + k0 * n * (A + (1 - t + cc) * A ** 3 / 6),
    k0 * (m + n * Math.tan(p) * (A * A / 2 + (5 - t + 9 * cc + 4 * cc * cc) * A ** 4 / 24))];
}
const tx = (lon, z) => (lon + 180) / 360 * 2 ** z;
const ty = (lat, z) => (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * 2 ** z;
function inGap(lon, lat) {
  const [e, n] = twd97(lon, lat);
  return e > GAP_E[0] && e < GAP_E[1] && n > GAP_N[0] && n < GAP_N[1];
}
async function elevation(lon, lat) {
  const z = 13, x = tx(lon, z), y = ty(lat, z), k = `${z}/${Math.floor(x)}/${Math.floor(y)}`;
  if (inGap(lon, lat) || !demIndex.tiles[k]) return null;
  const img = await createImageBitmap(new Blob([await getTile(DEM + k + '.webp')]), { colorSpaceConversion: 'none' });
  const c = document.createElement('canvas'); c.width = c.height = 1;
  const g = c.getContext('2d');
  g.drawImage(img, -Math.floor(x % 1 * 256), -Math.floor(y % 1 * 256));
  const d = g.getImageData(0, 0, 1, 1).data;
  return d[0] * 256 + d[1] + d[2] / 256 - 32768;
}

/* ---------- map ---------- */
const seen = load(K_VIEW, null);
const start = seen && Array.isArray(seen.c) && seen.c.length === 2 && seen.c[0] >= 118.5 && seen.c[0] <= 123.5 && seen.c[1] >= 20.8 && seen.c[1] <= 26.5 && seen.z >= 6 && seen.z <= 18
  ? seen : { c: [121.0, 23.7], z: 7.5 };
// Every visit starts with only the slope map ticked (the owner's choice); ticks last for this visit.
// Imported pictures are in here as 'pack:<id>'.
const on = new Set(['slope']);
let shown = ['slope'], gone = new Set();
const vis = id => shown.includes(id) ? 'visible' : 'none';
const map = new maplibregl.Map({
  aroundCenter: false,       // dragging sideways turns the same way wherever the pointer is, as in desktop GIS
  // tilting is only allowed in 3D (set3d raises maxPitch), so a 2D view is always straight down
  container: 'map', center: start.c, zoom: start.z, minZoom: 6, maxZoom: 21, maxPitch: 0,
  maxBounds: [[118.5, 20.8], [123.5, 26.5]], attributionControl: false, fadeDuration: 0,
  pixelRatio: Math.min(devicePixelRatio, 2),       // phones with 3x screens draw much faster at 2x and look nearly the same
  style: {
    version: 8,
    sources: {
      slope: { type: 'raster', tiles: ['slope://{z}/{x}/{y}'], tileSize: 256, minzoom: 7, maxzoom: SLOPE_Z[1],
        bounds: SLOPE_BOX, attribution: '坡度圖：地礦中心山崩雲' },
      geo: { type: 'raster', tiles: ['geo://{z}/{x}/{y}'], tileSize: 256, minzoom: 7, maxzoom: SLOPE_Z[1], bounds: SLOPE_BOX,
        attribution: '地質圖：地礦中心山崩雲' },
      emap: { type: 'raster', tiles: ['emap://{z}/{x}/{y}'], tileSize: 256, maxzoom: 19, attribution: '電子地圖：內政部國土測繪中心' },
      photo: { type: 'raster', tiles: ['photo://{z}/{x}/{y}'], tileSize: 256, maxzoom: 19, attribution: '正射影像：內政部國土測繪中心' },
      dem: { type: 'raster-dem', tiles: ['dem://{z}/{x}/{y}'], tileSize: 256, minzoom: 6, maxzoom: 13, encoding: 'terrarium', attribution: '地形：內政部 20m DEM' },
      gap: { type: 'geojson', data: { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [GAP] } } },
      saved: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
      track: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } }
    },
    layers: [
      { id: 'bg', type: 'background', paint: { 'background-color': '#dfe9f3' } },
      // bottom to top, the reverse of the list; imported pictures are added just under 'saved' as they come
      { id: 'emap', type: 'raster', source: 'emap', layout: { visibility: vis('emap') } },
      { id: 'photo', type: 'raster', source: 'photo', layout: { visibility: vis('photo') } },
      { id: 'slope', type: 'raster', source: 'slope', layout: { visibility: vis('slope') } },
      { id: 'geo', type: 'raster', source: 'geo', layout: { visibility: vis('geo') }, paint: { 'raster-opacity': 0.5 } },
      // line colours are from a set that people with colour-blindness can tell apart (Okabe-Ito), each on a white edge so it stands out on any map
      { id: 'saved-edge', type: 'line', source: 'saved', paint: { 'line-color': '#fff', 'line-width': 6 } },
      { id: 'saved', type: 'line', source: 'saved', paint: { 'line-color': '#d55e00', 'line-width': 3 } },
      // imported tracks: in 3D MapLibre lays these on the terrain surface by itself
      { id: 'track-edge', type: 'line', source: 'track', filter: ['==', ['geometry-type'], 'LineString'],
        layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#fff', 'line-width': 7 } },
      { id: 'track', type: 'line', source: 'track', filter: ['==', ['geometry-type'], 'LineString'],
        layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#0072b2', 'line-width': 4 } },
      { id: 'track-pt', type: 'circle', source: 'track', filter: ['==', ['geometry-type'], 'Point'],
        paint: { 'circle-radius': 7, 'circle-color': '#0072b2', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2.5 } }
    ]
  }
});
map.addControl(new maplibregl.AttributionControl({ compact: false }), 'bottom-right');
map.addControl(new maplibregl.NavigationControl({ showZoom: false, visualizePitch: true }), 'top-right');
map.addControl(new maplibregl.GeolocateControl({
  positionOptions: { enableHighAccuracy: true, timeout: 20000 }, trackUserLocation: true, showUserHeading: true
}), 'top-right');
map.addControl(new maplibregl.ScaleControl({ maxWidth: 110 }), 'bottom-left');
map.on('moveend', () => {
  const c = map.getCenter();
  save(K_VIEW, { c: [c.lng, c.lat], z: map.getZoom() });
  showLayers();
  if (!$('sheet').hidden) showEstimate();
});

let is3d = false;
function set3d(on) {
  is3d = on;
  $('b2d').setAttribute('aria-pressed', !on); $('b3d').setAttribute('aria-pressed', on);
  if (on) {
    map.setMaxPitch(80);
    map.setTerrain({ source: 'dem', exaggeration: 1 });
    if (!map.getLayer('gap')) map.addLayer({ id: 'gap', type: 'line', source: 'gap',
      paint: { 'line-color': '#c2255c', 'line-width': 3, 'line-dasharray': [2, 2] } });
    map.setSky({ 'sky-color': '#7fb0d0', 'horizon-color': '#dfe9f3', 'fog-color': '#dfe9f3', 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.5, 'fog-ground-blend': 0.9 });
    // tilt only after the heights are in, or the camera ends up against the mountainside
    Promise.race([new Promise(r => map.once('idle', r)), new Promise(r => setTimeout(r, 4000))])
      .then(() => { if (is3d) map.easeTo({ pitch: 65, duration: 800 }); });
  } else {
    if (map.getLayer('gap')) map.removeLayer('gap');
    map.once('moveend', () => { if (!is3d) { map.setTerrain(null); map.setMaxPitch(0); } });
    map.easeTo({ pitch: 0, bearing: 0, duration: 500 });
  }
}
$('b2d').onclick = () => is3d && set3d(false);
$('b3d').onclick = () => !is3d && set3d(true);

// Holding the wheel button and dragging also turns and tilts, as in desktop GIS (same rates as the right button)
map.getCanvas().addEventListener('mousedown', e => {
  if (e.button !== 1) return;
  e.preventDefault();                               // no browser auto-scroll
  let x = e.clientX, y = e.clientY;
  const move = m => {
    map.jumpTo({ bearing: map.getBearing() + (m.clientX - x) * 0.8, pitch: Math.max(0, Math.min(map.getMaxPitch(), map.getPitch() - (m.clientY - y) * 0.5)) });
    x = m.clientX; y = m.clientY;
  };
  const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); };
  addEventListener('mousemove', move); addEventListener('mouseup', up);
});

// A ticked layer that lies wholly under another ticked one is neither fetched nor drawn.
// The orthophoto and the general map cover everything; the slope map only its own area from zoom 7; the geology map is see-through.
function showLayers() {
  const v = map.getBounds(), slopeFull = map.getZoom() >= 7 && v.getWest() >= SLOPE_BOX[0] && v.getSouth() >= SLOPE_BOX[1] && v.getEast() <= SLOPE_BOX[2] && v.getNorth() <= SLOPE_BOX[3];
  shown = [];
  let covered = false;
  for (const [id] of LAYERS) if (on.has(id)) { shown.push(id); if (id === 'photo' || (id === 'slope' && slopeFull)) { covered = true; break; } }
  if (!covered) shown.push('emap');
  for (const id of ['slope', 'photo', 'geo', 'emap']) if (map.getLayoutProperty(id, 'visibility') !== vis(id)) map.setLayoutProperty(id, 'visibility', vis(id));
}
// each imported picture is a layer of its own, the newest on top
const drawn = new Set();
function showPacks() {
  const want = packs().filter(p => !gone.has(p.id));
  for (const id of [...drawn]) if (!want.some(p => 'pack:' + p.id === id)) { map.removeLayer(id); map.removeSource(id); drawn.delete(id); on.delete(id); }
  for (const p of want) {
    const id = 'pack:' + p.id;
    if (!drawn.has(id)) {
      map.addSource(id, { type: 'raster', tiles: [`pack://${p.id}/{z}/{x}/{y}`], tileSize: 256, minzoom: p.z[0], maxzoom: p.z[1], bounds: p.box });
      map.addLayer({ id, type: 'raster', source: id, layout: { visibility: 'none' } }, 'saved-edge');
      drawn.add(id);
    }
    const want = on.has(id) ? 'visible' : 'none';
    if (map.getLayoutProperty(id, 'visibility') !== want) map.setLayoutProperty(id, 'visibility', want);
    map.moveLayer(id, 'saved-edge');               // in stored order, so the last one ends on top
  }
}
// move an imported picture one place up or down the list; the order is kept for later visits
function movePack(id, up) {
  const all = packs(), i = all.findIndex(p => p.id === id), j = i + (up ? 1 : -1);      // the list shows the last one first
  if (i < 0 || j < 0 || j >= all.length) return;
  [all[i], all[j]] = [all[j], all[i]];
  save(K_PACKS, all); drawPacks();
  // the list was redrawn: put the keyboard back on this picture's arrow (the other one if this is now at the end)
  const row = [...$('lay').children].find(l => l.dataset.id === id), bs = row ? [...row.querySelectorAll('button')] : [];
  (bs[up ? 0 : 1]?.disabled ? bs[up ? 1 : 0] : bs[up ? 0 : 1])?.focus();
}
function apply() {
  const go = () => { showLayers(); showPacks(); };
  map.style?._loaded ? go() : map.once('styledata', go);
  const list = packs().filter(p => !gone.has(p.id)).reverse();
  $('lay').replaceChildren(...[...list.map(p => ['pack:' + p.id, p.name, p]), ...LAYERS].map(([id, name, p]) => {
    const l = document.createElement('label'), c = Object.assign(document.createElement('input'), { type: 'checkbox', checked: on.has(id) }), s = document.createElement('span');
    s.textContent = name; if (p) l.dataset.id = p.id;
    c.onchange = () => {
      c.checked ? on.add(id) : on.delete(id); go();
      // ticking an imported picture while it is out of sight, or too small to make out, goes to it; otherwise the view stays for comparing
      const v = map.getBounds();
      if (p && c.checked && (!touches(p.box, [v.getWest(), v.getSouth(), v.getEast(), v.getNorth()]) || map.getZoom() < p.z[0])) map.fitBounds(p.box, { padding: 30 });
    };
    l.append(c, s);
    if (p && list.length > 1) for (const up of [true, false]) {
      const b = Object.assign(document.createElement('button'), { type: 'button', textContent: up ? '▲' : '▼', className: 'quiet' });
      b.setAttribute('aria-label', (up ? '上移 ' : '下移 ') + name);
      b.disabled = p === (up ? list[0] : list[list.length - 1]);
      b.onclick = e => { e.preventDefault(); movePack(p.id, up); };
      l.append(b);
    }
    return l;
  }));
}
$('blay').onclick = () => { const open = $('lay').hidden; $('lay').hidden = !open; $('blay').setAttribute('aria-expanded', open); };

let pin, tapNo = 0;
map.on('click', async e => {
  const my = ++tapNo, { lng, lat } = e.lngLat, [E, N] = twd97(lng, lat);
  pin ||= new maplibregl.Marker({ color: '#d55e00' });
  pin.setLngLat(e.lngLat).addTo(map);
  // a tap on or near an imported point or line also shows its name
  const near = e.point ? map.queryRenderedFeatures([[e.point.x - 14, e.point.y - 14], [e.point.x + 14, e.point.y + 14]], { layers: ['track-pt', 'track'] }) : [];
  const label = near.map(q => q.properties.name).find(Boolean), tag = label ? esc(label) + '<br>' : '';
  // a slow answer for an earlier tap must not overwrite the newer one
  const draw = h => { if (my === tapNo) $('infot').innerHTML = `${tag}<b>${h}</b><br>TWD97　${E.toFixed(0)}, ${N.toFixed(0)}<br>經緯度　${lat.toFixed(5)}, ${lng.toFixed(5)}`; };
  draw('讀取高程…'); $('info').hidden = false;
  try {
    const h = await elevation(lng, lat);
    draw(h === null ? '此處沒有 DEM 高程' : `正高約 ${h.toFixed(0)} 公尺`);
  } catch { draw('高程未下載'); }
});
$('infox').onclick = () => { $('info').hidden = true; pin?.remove(); };

/* ---------- offline areas ---------- */
function areas() {
  const a = load(K_AREAS, []);
  return Array.isArray(a) ? a.filter(q => q && okBox(q.box)) : [];
}
// full = with the general map and orthophoto too; areas saved before those were added do not have them
// An area is one or more saved views (boxes) that touch each other; a.box is the frame around them all
const okBox = b => Array.isArray(b) && b.length === 4 && b.every(Number.isFinite) && b[2] > b[0] && b[3] > b[1];
const boxesOf = a => Array.isArray(a.boxes) && a.boxes.length && a.boxes.every(okBox) ? a.boxes : [a.box];
const touches = (a, b) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
const covers = (a, b) => a[0] <= b[0] && a[1] <= b[1] && a[2] >= b[2] && a[3] >= b[3];
const frame = bs => [Math.min(...bs.map(b => b[0])), Math.min(...bs.map(b => b[1])), Math.max(...bs.map(b => b[2])), Math.max(...bs.map(b => b[3]))];
function tilesOf(a, full = a.v === 2, old = false) {
  const seen = new Set();
  return boxesOf(a).flatMap(b => tilesFor(b, full, old)).filter(t => !seen.has(t.url) && seen.add(t.url));
}
// old: also the place-name overlay that earlier versions saved with the orthophoto, so that deleting an area removes it
function tilesFor(b, full = true, old = false) {
  const out = [];
  const each = ([z0, z1], fn) => {
    for (let z = z0; z <= z1; z++)
      for (let x = Math.floor(tx(b[0], z)); x <= Math.floor(tx(b[2], z)); x++)
        for (let y = Math.floor(ty(b[3], z)); y <= Math.floor(ty(b[1], z)); y++) fn(z, x, y);
  };
  each(SLOPE_Z, (z, x, y) => out.push({ url: URLS.slope(z, x, y), size: AVG[z] }));
  each(SLOPE_Z, (z, x, y) => out.push({ url: URLS.geo(z, x, y), size: AVG_GEO[z] }));
  each(DEM_Z, (z, x, y) => { const s = demIndex.tiles[`${z}/${x}/${y}`]; if (s) out.push({ url: URLS.dem(z, x, y), size: s }); });
  if (full) for (const k of old ? ['emap', 'photo', 'label'] : ['emap', 'photo']) each(SLOPE_Z, (z, x, y) => out.push({ url: URLS[k](z, x, y), size: AVG_NLSC[k] }));
  return out;
}
function viewBox() {
  const b = map.getBounds();
  return [Math.max(b.getWest(), 119.86), Math.max(b.getSouth(), 21.81), Math.min(b.getEast(), 122.06), Math.min(b.getNorth(), 25.44)];
}
const mb = n => !(n >= 1e6) ? '不到 1 MB' : Math.round(n / 1e6) + ' MB';
// Real sizes ran from about half the estimate (coast, half sea) to 1.4 times it (city), so a range is shown
const span = n => { const a = Math.max(1, Math.round(n * 0.5 / 1e6)), b = Math.round(n * 1.5 / 1e6); return b <= 1 ? '不到 1 MB' : a === b ? `約 ${a} MB` : `約 ${a} 到 ${b} MB`; };
function km(b) {
  const h = (b[3] - b[1]) * 110.8, w = (b[2] - b[0]) * 111.32 * Math.cos((b[1] + b[3]) / 2 * Math.PI / 180);
  return `${w.toFixed(1)} × ${h.toFixed(1)} 公里`;
}
let job = null;
function showEstimate() {
  if (job) return;
  const b = viewBox(), ok = b[2] > b[0] && b[3] > b[1];
  // the count is checked before listing tiles, so a whole-island view stays quick
  const n = ok ? (tx(b[2], 15) - tx(b[0], 15) + 1) * (ty(b[1], 15) - ty(b[3], 15) + 1) : 0;
  const t = ok && n < MAX_TILES * 2 ? tilesFor(b) : null;
  const fits = t && t.length <= MAX_TILES;
  $('go').disabled = !fits || !navigator.onLine || is3d;
  $('est').textContent = is3d ? '請先切回 2D，再選要下載的範圍。'
    : !ok ? '畫面中沒有坡度圖。'
    : !fits ? `目前畫面 ${km(b)}，範圍太大。請放大地圖再下載。`
    : `下載目前畫面，${span(t.reduce((s, q) => s + q.size, 0))}` + (navigator.onLine ? '' : '（需要網路）');
}
// One tile, given up after 15 s so a stalled connection cannot hang the download
async function fetchBuf(url, signal) {
  const c = new AbortController(), t = setTimeout(() => c.abort(), 15000), stop = () => c.abort();
  signal.addEventListener('abort', stop);
  try {
    const r = await fetch(url, { signal: c.signal });
    if (!r.ok) throw new Error(r.status);
    return [await r.arrayBuffer(), r.headers.get('content-type')];
  } finally { clearTimeout(t); signal.removeEventListener('abort', stop); }
}
// Downloads the current view as a new area, or fills in the missing tiles of an existing one
async function download(fix) {
  if (job) return;
  const ac = new AbortController(); job = ac;      // set before any wait, so a double tap cannot start two
  // A new view joins every saved area it touches into one; views it covers completely are dropped
  // (areas saved before the general map and orthophoto were added stay apart until they are completed with 補齊,
  // so that joining one never starts a much larger download than the estimate showed)
  const view = fix ? null : viewBox(), joined = fix ? [fix] : areas().filter(a => a.v === 2 && boxesOf(a).some(b => touches(b, view)));
  const old = joined.flatMap(boxesOf);
  const boxes = fix ? boxesOf(fix) : old.some(b => covers(b, view)) ? old : [...old.filter(b => !covers(view, b)), view];
  const box = frame(boxes), list = tilesOf({ box, boxes }, true);
  let name = fix ? fix.name : $('name').value.trim() || joined[0]?.name;
  if (!name) { const used = new Set(areas().map(a => a.name)); let n = 1; while (used.has(`範圍 ${n}`)) n++; name = `範圍 ${n}`; }
  const cache = await store().catch(() => null);
  if (!cache) { job = null; $('msg').textContent = '這個瀏覽器不允許儲存檔案，無法下載離線地圖。'; return; }
  let done = 0, bytes = 0, failed = 0, bad = 0, full = false, lost = false, i = 0;
  $('go').disabled = true; $('prog').hidden = false; $('msg').textContent = '';
  navigator.storage?.persist?.();
  const stopped = () => ac.signal.aborted || lost;
  const worker = async () => {
    while (i < list.length && !stopped()) {
      const { url } = list[i++];
      let ok = false;
      for (let a = 0; a < 3 && !ok && !stopped(); a++) {
        try {
          const old = await cache.match(url);
          if (old) { const n = (await old.arrayBuffer()).byteLength; bytes += n; }
          else {
            const [buf, type] = await fetchBuf(url, ac.signal);
            await cache.put(url, new Response(buf, { headers: { 'content-type': type || 'image/png' } }));
            bytes += buf.byteLength;
          }
          ok = true; bad = 0;
        } catch (e) {
          if (e.name === 'QuotaExceededError') { full = true; ac.abort(); }
          // phones often still say 'online' with no signal, so several failures in a row also count as no network
          else if (!navigator.onLine || ++bad >= 6) lost = true;   // the rest cannot succeed either: stop instead of retrying each
          else await new Promise(s => setTimeout(s, 600 * (a + 1)));
        }
      }
      if (!ok) failed++;
      done++;
      $('bar').value = done / list.length;
      $('progt').textContent = `${done} / ${list.length}　${mb(bytes)}`;
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  failed += list.length - i;                       // tiles never started because the network went away
  job = null; $('prog').hidden = true;
  if (ac.signal.aborted) {
    if (!fix) await prune(list.map(t => t.url));
    $('msg').textContent = full ? '手機空間不足，這次下載沒有保存。' : fix ? '已取消。' : '已取消，沒有保存。';
  } else {
    const entry = { id: joined[0]?.id ?? Date.now(), name, box, boxes, bytes, failed, v: 2, at: Date.now() };
    const gone = new Set(joined.map(a => a.id));
    const kept = save(K_AREAS, [...areas().filter(a => !gone.has(a.id)), entry]);
    if (!fix) $('name').value = '';
    $('msg').textContent = !kept ? '手機儲存空間不足，這個範圍在重新開啟後不會出現在清單。請先刪除一些匯入的軌跡。' : lost ? `連線中斷或訊號太弱，「${name}」還缺 ${failed} 張圖。有網路時請按「補齊」。`
      : failed ? `「${name}」有 ${failed} 張圖沒下載成功，請按「補齊」。` : `「${name}」已可離線使用。`;
  }
  drawAreas(); showEstimate();
}
// delete the given tiles unless a saved area still uses them
async function prune(urls) {
  const keep = new Set(areas().flatMap(a => tilesOf(a).map(t => t.url))), cache = await store().catch(() => null);
  if (cache) for (const u of urls) if (!keep.has(u)) await cache.delete(u);
}
// The browser may clear saved tiles on its own, so look at a few before calling an area ready
async function stillThere(a) {
  const t = tilesOf(a), cache = await store().catch(() => null);
  if (!cache) return false;
  for (let k = 0; k < 6; k++) if (!await cache.match(t[Math.floor(k * (t.length - 1) / 5)].url)) return false;
  return true;
}
const aged = a => Date.now() - (a.at || a.id) > DAYS * 864e5;
$('old').onclick = async () => {
  if (job) { $('msg').textContent = '下載中，請等下載完成再刪除。'; return; }
  const out = areas().filter(aged);
  if (!confirm(`刪除 ${out.length} 個超過 ${DAYS} 天的範圍？`)) return;
  save(K_AREAS, areas().filter(a => !aged(a))); $('msg').textContent = '';
  drawAreas(); await prune(out.flatMap(a => tilesOf(a, true, true).map(t => t.url)));
};
async function drawAreas() {
  const all = areas(), gone = await Promise.all(all.map(a => a.failed ? false : stillThere(a).then(ok => !ok)));
  $('list').replaceChildren(...all.map((a, n) => {
    const li = document.createElement('li'), d = document.createElement('div'), s = document.createElement('small');
    const btn = (text, fn) => { const b = Object.assign(document.createElement('button'), { textContent: text, className: 'quiet' }); b.onclick = fn; return b; };
    d.textContent = a.name || '未命名';
    s.textContent = `${km(a.box)}，${mb(a.bytes)}，${new Date(a.at || a.id).toLocaleDateString('zh-TW')}` + (gone[n] ? '，圖檔已被手機清除' : a.failed ? `，缺 ${a.failed} 張` : a.v !== 2 ? '，未含電子地圖和正射影像' : '')
      + (aged(a) ? `，已超過 ${DAYS} 天` : '');
    d.append(s); li.append(d, btn('前往', () => { closeSheet(); map.fitBounds(a.box, { padding: 10 }); }));
    if (gone[n] || a.failed || a.v !== 2) li.append(btn('補齊', () => download(a)));
    li.append(btn('刪除', async () => {
      if (job) { $('msg').textContent = '下載中，請等下載完成再刪除。'; return; }
      if (!confirm(`刪除「${a.name}」的離線地圖？`)) return;
      save(K_AREAS, areas().filter(q => q.id !== a.id));
      drawAreas(); await prune(tilesOf(a, true, true).map(t => t.url));
    }));
    return li;
  }));
  if (!all.length) $('list').innerHTML = '<li>還沒有下載任何範圍。</li>';
  $('old').hidden = !all.some(aged);
  const show = () => map.getSource('saved').setData({ type: 'FeatureCollection', features: all.flatMap(boxesOf).map(b => ({ type: 'Feature', properties: {},
    geometry: { type: 'LineString', coordinates: [[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [b[0], b[1]]] } })) });
  map.getSource('saved') ? show() : map.once('load', show);
}
// The sheet is a step in the browser history, so the phone's back button closes it instead of leaving the app
function closeSheet() {
  if ($('sheet').contains(document.activeElement)) $('bdl').focus();      // keyboard users are not left nowhere
  $('sheet').hidden = true; if (history.state?.sheet) history.back();
}
const closeLayers = () => { $('lay').hidden = true; $('blay').setAttribute('aria-expanded', false); };
addEventListener('keydown', e => {
  if (e.key !== 'Escape') return;
  if (!$('sheet').hidden) closeSheet();
  else if (!$('lay').hidden) { closeLayers(); $('blay').focus(); }
});
addEventListener('popstate', () => { $('sheet').hidden = true; });
if (history.state?.sheet) history.back();        // reloaded with the sheet open: drop its leftover history step
$('bdl').onclick = () => {
  $('info').hidden = true; pin?.remove(); $('sheet').hidden = false; $('msg').textContent = '';
  if (innerWidth < 800) closeLayers();            // on a phone the page would lie over the list
  if (!history.state?.sheet) history.pushState({ sheet: 1 }, '');
  showEstimate(); drawAreas();
};
$('sheetx').onclick = closeSheet;
$('go').onclick = () => download();
$('stop').onclick = () => job?.abort();

/* ---------- imported tracks (GPX, KML) ---------- */
const esc = s => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
function parseTrack(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('xml');
  const all = (el, n) => [...el.getElementsByTagNameNS('*', n)];
  const name = el => { const c = [...el.children].find(q => q.localName === 'name'); return c ? c.textContent.trim().slice(0, 80) : ''; };
  const ok = p => p.length === 2 && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;      // also false for NaN
  const r6 = v => Math.round(parseFloat(v) * 1e6) / 1e6;
  const ll = el => [r6(el.getAttribute('lon')), r6(el.getAttribute('lat'))];
  // KML: lon,lat,height separated by blanks; some files also put a blank after each comma
  const pairs = s => s.trim().replace(/\s*,\s*/g, ',').split(/\s+/).map(t => t.split(',').slice(0, 2).map(r6));
  const out = [];
  const line = (c, n) => {
    c = c.filter(ok);
    // a logger track can hold 100,000 points; 5,000 draw the same line and still fit in the phone's small storage
    if (c.length > 5000) { const k = Math.ceil(c.length / 5000), end = c[c.length - 1]; c = c.filter((p, i) => i % k === 0); c.push(end); }
    if (c.length > 1) out.push({ type: 'Feature', properties: { name: n }, geometry: { type: 'LineString', coordinates: c } });
  };
  const point = (c, n) => { if (c && ok(c)) out.push({ type: 'Feature', properties: { name: n }, geometry: { type: 'Point', coordinates: c } }); };
  for (const s of all(doc, 'trkseg')) line(all(s, 'trkpt').map(ll), name(s.parentNode));
  for (const r of all(doc, 'rte')) line(all(r, 'rtept').map(ll), name(r));
  for (const w of all(doc, 'wpt')) point(ll(w), name(w));
  for (const p of all(doc, 'Placemark')) {
    const n = name(p);
    for (const g of [...all(p, 'LineString'), ...all(p, 'LinearRing')]) for (const c of all(g, 'coordinates')) line(pairs(c.textContent), n);
    for (const g of all(p, 'Point')) for (const c of all(g, 'coordinates')) point(pairs(c.textContent)[0], n);
    for (const t of all(p, 'Track')) line(all(t, 'coord').map(c => c.textContent.trim().split(/\s+/).slice(0, 2).map(r6)), n);
  }
  return out;
}
// Files from older Taiwanese software are often Big5, not UTF-8: follow the byte mark or the declared encoding,
// and when a file is not valid UTF-8 read it as Big5
function decode(u8) {
  const as = (enc, fatal) => new TextDecoder(enc, { fatal }).decode(u8);
  if (u8[0] === 0xff && u8[1] === 0xfe) return as('utf-16le');
  if (u8[0] === 0xfe && u8[1] === 0xff) return as('utf-16be');
  const said = /encoding\s*=\s*["']([\w-]+)/i.exec(String.fromCharCode(...u8.subarray(0, 200)))?.[1];
  for (const enc of [said, 'utf-8']) { try { if (enc) return as(enc, true); } catch { /* unknown name or wrong bytes: try the next */ } }
  return as('big5');
}
// A KMZ is a zip file holding a KML: find the first .kml in it and unpack that one
async function kmlFromKmz(buf) {
  const v = new DataView(buf), u8 = new Uint8Array(buf);
  let e = buf.byteLength - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;       // end-of-archive record
  if (e < 0) throw new Error('zip');
  for (let p = v.getUint32(e + 16, true), n = v.getUint16(e + 10, true); n-- > 0;) {
    if (v.getUint32(p, true) !== 0x02014b50) throw new Error('zip');
    const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true), nameLen = v.getUint16(p + 28, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nameLen)), at = v.getUint32(p + 42, true);
    p += 46 + nameLen + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    if (!/\.kml$/i.test(name) || /(^|\/)(__MACOSX\/|\._)/.test(name)) continue;       // skip the Mac's shadow copies
    const data = u8.subarray(at + 30 + v.getUint16(at + 26, true) + v.getUint16(at + 28, true)).subarray(0, size);
    if (method === 0) return decode(data);
    if (method !== 8) throw new Error('zip');
    return decode(new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()));
  }
  throw new Error('empty');
}
const K_TRACKS = 'fsm.tracks';
let tracks = load(K_TRACKS, []);
if (!Array.isArray(tracks)) tracks = [];
tracks = tracks.filter(t => t && Array.isArray(t.features) && t.features.every(f => f && f.properties && f.geometry && Array.isArray(f.geometry.coordinates)));
function boundsOf(features) {
  const b = [180, 90, -180, -90];
  for (const f of features) for (const c of f.geometry.type === 'Point' ? [f.geometry.coordinates] : f.geometry.coordinates) {
    b[0] = Math.min(b[0], c[0]); b[1] = Math.min(b[1], c[1]); b[2] = Math.max(b[2], c[0]); b[3] = Math.max(b[3], c[1]);
  }
  return b;
}
function drawTracks() {
  const show = () => map.getSource('track').setData({ type: 'FeatureCollection', features: tracks.flatMap(t => t.features) });
  map.getSource('track') ? show() : map.once('load', show);
  $('tlist').replaceChildren(...tracks.map(t => {
    const li = document.createElement('li'), d = document.createElement('div'), s = document.createElement('small');
    const btn = (text, fn) => { const b = Object.assign(document.createElement('button'), { textContent: text, className: 'quiet' }); b.onclick = fn; return b; };
    const lines = t.features.filter(f => f.geometry.type === 'LineString').length;
    d.textContent = t.name; s.textContent = `${lines} 條路線，${t.features.length - lines} 個點`; d.append(s);
    li.append(d, btn('前往', () => { closeSheet(); map.fitBounds(boundsOf(t.features), { padding: 50, maxZoom: 15 }); }),
      btn('刪除', () => { if (confirm(`移除「${t.name}」？`)) { tracks = tracks.filter(q => q.id !== t.id); save(K_TRACKS, tracks); drawTracks(); } }));
    return li;
  }));
  if (!tracks.length) $('tlist').innerHTML = '<li>還沒有匯入軌跡。</li>';
}
/* ---------- imported map pictures (GeoTIFF) ---------- */
async function dropPack(id) {
  const c = await store().catch(() => null);
  for (const k of c ? await c.keys() : []) if (k.url.startsWith(`${PACK}${id}/`)) await c.delete(k);
}
async function importPack(file) {
  if (job) throw new Error('busy');
  const ac = new AbortController(); job = ac;
  const id = Date.now().toString(36), name = file.name.replace(/\.[^.]+$/, '').slice(0, 60);
  $('info').hidden = true; pin?.remove(); $('sheet').hidden = false;
  if (innerWidth < 800) closeLayers();
  if (!history.state?.sheet) history.pushState({ sheet: 1 }, '');
  $('go').disabled = true; $('prog').hidden = false; $('bar').value = 0; $('progt').textContent = name; $('msg').textContent = '';
  navigator.storage?.persist?.();
  // converting a large picture takes minutes: keep the screen on, or the phone suspends the page half way
  const awake = navigator.wakeLock?.request('screen').catch(() => null);        // not waited for: on some browsers it never answers
  let first;
  try {
    const cache = await store(), url = (z, x, y) => `${PACK}${id}/${z}/${x}/${y}`;
    const made = await tiffToTiles(file, twd97, (z, x, y, b) => { first ||= url(z, x, y); return cache.put(url(z, x, y), new Response(b)); },
      async (z, x, y) => { const h = await cache.match(url(z, x, y)); return h ? h.blob() : null; }, v => { $('bar').value = v; $('progt').textContent = `${name}　${Math.round(v * 100)}%`; }, ac.signal);
    const old = packs().filter(p => p.name === name);             // a file imported again replaces its earlier copy
    const kept = save(K_PACKS, [...packs().filter(p => p.name !== name), { id, name, ...made, k: first, at: Date.now() }]);
    for (const p of old) await dropPack(p.id);
    return { id, name, box: made.box, kept };
  } catch (e) { await dropPack(id); throw e; }
  finally { awake?.then(l => l?.release()).catch(() => {}); job = null; $('prog').hidden = true; showEstimate(); drawPacks(); }
}
async function drawPacks() {
  apply();
  // phones clear stored pictures when short of space; say so instead of showing an empty map
  const cache = await store().catch(() => null), lost = new Set();
  for (const p of cache ? packs() : []) if (p.k && !await cache.match(p.k)) lost.add(p.id);
  gone = lost;
  if (gone.size) apply();
  $('plist').replaceChildren(...packs().reverse().map(p => {        // same order as the layer list
    const li = document.createElement('li'), d = document.createElement('div'), s = document.createElement('small');
    const btn = (text, fn) => { const b = Object.assign(document.createElement('button'), { textContent: text, className: 'quiet' }); b.onclick = fn; return b; };
    d.textContent = p.name; s.textContent = `${km(p.box)}，${mb(p.bytes)}，${new Date(p.at).toLocaleDateString('zh-TW')}` + (gone.has(p.id) ? '，圖檔已被手機清除' : ''); d.append(s);
    li.append(d, ...(gone.has(p.id) ? [] : [btn('前往', () => { closeSheet(); on.add('pack:' + p.id); apply(); map.fitBounds(p.box, { padding: 30 }); })]),
      btn('刪除', async () => {
        if (job) { $('msg').textContent = '處理中，請稍後再刪除。'; return; }
        if (!confirm(`移除「${p.name}」？`)) return;
        save(K_PACKS, packs().filter(q => q.id !== p.id));
        drawPacks(); await dropPack(p.id);
      }));
    return li;
  }));
  if (!packs().length) $('plist').innerHTML = '<li>還沒有匯入圖資。</li>';
}
const PACK_ERR = { bigtiff: '檔案超過 4 GB 的格式（BigTIFF）不支援', kind: '只支援 8 位元的彩色或灰階 TIF，匯出時請勾選 Use Renderer', compression: '壓縮方式不支援，請改用 LZW 或 JPEG',
  'no position': '檔案裡沒有坐標資訊', crs: '坐標系統不支援，請用 TWD97（TWD_1997_TM_Taiwan）匯出', twd67: '坐標是 TWD67，請改用 TWD97 匯出', far: '不在臺灣範圍內',
  strips: '檔案的內部分塊太大，請用 ArcGIS Pro 重新匯出', stopped: '已取消', busy: '正在下載或轉換，請等它完成' };
$('btrk').onclick = () => $('file').click();
$('file').onchange = async e => {
  const say = t => { pin?.remove(); $('infot').textContent = t; $('info').hidden = false; };
  let added = [], bad = [], far = [], kept = true, maps = [], notes = [];
  for (const file of e.target.files) {
    try {
      const sig = new Uint8Array(await file.slice(0, 4).arrayBuffer()).join();
      if (/^(73,73,4[23],0|77,77,0,4[23])$/.test(sig)) {           // a TIFF: a map picture, not a track
        try {
          const m = await importPack(file); maps.push(m);
          if (!m.kept) notes.push('手機儲存空間不足，這次匯入的圖資在重新開啟後不會出現在清單。');
        } catch (err) {
          notes.push(`「${file.name}」${PACK_ERR[err.message] || (err.name === 'QuotaExceededError' ? '存不下，手機空間不足' : '讀取失敗')}。`);
        }
        continue;
      }
      if (file.size > 30e6) throw new Error('big');
      const zip = sig.startsWith('80,75');   // starts with PK
      const features = parseTrack(zip ? await kmlFromKmz(await file.arrayBuffer()) : decode(new Uint8Array(await file.arrayBuffer())));
      if (!features.length) throw new Error('empty');
      // nothing of it lies on this map: say so instead of jumping to an empty corner
      if (!touches(boundsOf(features), [118.5, 20.8, 123.5, 26.5])) { far.push(file.name); continue; }
      added.push({ id: Date.now() + Math.random(), name: file.name.slice(0, 80), features });
    } catch { bad.push(file.name); }
  }
  e.target.value = '';                             // so the same file can be chosen again
  if (added.length) {
    const again = new Set(added.map(t => t.name));  // a file imported again replaces its earlier copy
    tracks = [...tracks.filter(t => !again.has(t.name)), ...added]; kept = save(K_TRACKS, tracks); drawTracks();
    map.fitBounds(boundsOf(added.flatMap(t => t.features)), { padding: 50, maxZoom: 15 });
  }
  if (maps.length) { for (const m of maps) on.add('pack:' + m.id); apply(); map.fitBounds(maps[maps.length - 1].box, { padding: 30 }); }
  // something came in: show the map. Nothing did: stay on the page and say why there, where the person is looking
  if (maps.length || added.length) closeSheet();
  const n = added.flatMap(t => t.features), lines = n.filter(f => f.geometry.type === 'LineString').length;
  ($('sheet').hidden ? say : t => { $('msg').textContent = t; })((maps.length ? `已匯入圖資「${maps.map(m => m.name).join('」「')}」。` : '') + notes.join('')
    + (added.length ? `已匯入 ${lines} 條路線、${n.length - lines} 個點。` : '')
    + (kept ? '' : '手機儲存空間不足，這次匯入的軌跡在重新開啟後會消失。')
    + (far.length ? `「${far.join('」「')}」不在臺灣範圍內。` : '')
    + (bad.length ? `讀不到「${bad.join('」「')}」。請確認是 GPX、KML、KMZ 或 TIF 檔。` : ''));
};
drawTracks(); drawPacks();
store().then(async c => {
  const mine = new Set(packs().map(p => p.id));
  for (const k of await c.keys()) if (k.url.startsWith(PACK) && !job && !mine.has(k.url.slice(PACK.length).split('/')[0])) await c.delete(k);
}).catch(() => {});

/* ---------- start ---------- */
const net = () => { $('net').textContent = navigator.onLine ? '' : '離線'; if (!$('sheet').hidden) showEstimate(); };
addEventListener('online', net); addEventListener('offline', net); net();
Promise.all([ready, new Promise(r => map.once('load', r))]).then(drawAreas);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
