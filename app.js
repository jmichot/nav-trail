(() => {
const $ = id => document.getElementById(id);
const R = 6371000, rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
const OFF_ROUTE_M = 40;

// ---------- Carte ----------
const ign = (layer, fmt, style = 'normal') =>
  `https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=${layer}&STYLE=${style}&FORMAT=${fmt}&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}`;
const attrIGN = '© IGN / Géoportail';
const layers = {
  'IGN Plan': L.tileLayer(ign('GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2', 'image/png'), { maxZoom: 18, attribution: attrIGN }),
  'OpenTopoMap': L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', { maxZoom: 17, attribution: '© OpenTopoMap, OSM' }),
  'OSM': L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }),
  'IGN Photo': L.tileLayer(ign('ORTHOIMAGERY.ORTHOPHOTOS', 'image/jpeg'), { maxZoom: 19, attribution: attrIGN }),
};
const map = L.map('map', { zoomControl: false, layers: [layers['IGN Plan']] }).setView([45.9, 6.9], 8);
L.control.layers(layers, null, { position: 'topright' }).addTo(map);
L.control.zoom({ position: 'topright' }).addTo(map);
L.control.scale({ imperial: false }).addTo(map);

// ---------- État ----------
let track = null;       // {pts:[{lat,lon,ele,d}], total, turns, dplusAt[], name}
let routeLine, doneLine, meMarker, turnLayer = L.layerGroup().addTo(map);
let watchId = null, simTimer = null, simDist = 0, wakeLock = null;
let lastIdx = 0, follow = true, voice = true, lastSpoken = {};
let cur = null; // dernière position projetée

// ---------- GPX ----------
function parseGPX(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('GPX invalide');
  let nodes = [...doc.getElementsByTagName('trkpt')];
  if (!nodes.length) nodes = [...doc.getElementsByTagName('rtept')];
  if (nodes.length < 2) throw new Error('Aucun point de trace trouvé');
  const pts = nodes.map(n => {
    const e = n.getElementsByTagName('ele')[0];
    return { lat: +n.getAttribute('lat'), lon: +n.getAttribute('lon'), ele: e ? +e.textContent : null };
  });
  const wpts = [...doc.getElementsByTagName('wpt')].map(n => ({
    lat: +n.getAttribute('lat'), lon: +n.getAttribute('lon'),
    name: (n.getElementsByTagName('name')[0] || {}).textContent || 'Point'
  }));
  const nm = doc.querySelector('trk > name, metadata > name');
  return { pts, wpts, name: nm ? nm.textContent : 'Trace' };
}

function dist(a, b) {
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function bearing(a, b) {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}
const angDiff = (a, b) => ((b - a + 540) % 360) - 180;

function buildTrack(g) {
  // dédoublonnage des points identiques
  const pts = g.pts.filter((p, i) => i === 0 || p.lat !== g.pts[i - 1].lat || p.lon !== g.pts[i - 1].lon);
  let d = 0;
  pts.forEach((p, i) => { if (i) d += dist(pts[i - 1], p); p.d = d; });
  // lissage altitude + D+ restant
  const hasEle = pts.every(p => p.ele != null);
  if (hasEle) {
    const k = 3;
    const sm = pts.map((_, i) => {
      let s = 0, n = 0;
      for (let j = Math.max(0, i - k); j <= Math.min(pts.length - 1, i + k); j++) { s += pts[j].ele; n++; }
      return s / n;
    });
    pts.forEach((p, i) => p.ele = sm[i]);
  }
  const gain = new Array(pts.length).fill(0); // D+ cumulé
  let loss = 0;
  if (hasEle) {
    let ref = pts[0].ele, acc = 0;
    for (let i = 0; i < pts.length; i++) {
      const diff = pts[i].ele - ref;
      if (Math.abs(diff) >= 3) { if (diff > 0) acc += diff; else loss -= diff; ref = pts[i].ele; }
      gain[i] = acc;
    }
  }
  const t = { pts, total: d, name: g.name, wpts: g.wpts, hasEle, gain, dplus: gain[gain.length - 1], dminus: loss };
  t.turns = detectTurns(pts, d);
  return t;
}

function detectTurns(pts, total) {
  const W = 30, thr = 35, supp = 40;
  const delta = new Array(pts.length).fill(0);
  let b = 0, a = 0;
  for (let i = 1; i < pts.length - 1; i++) {
    while (a < i - 1 && pts[i].d - pts[a + 1].d >= W) a++;
    if (b <= i) b = i + 1;
    while (b < pts.length - 1 && pts[b].d - pts[i].d < W) b++;
    if (pts[i].d - pts[a].d < W * 0.5 || pts[b].d - pts[i].d < W * 0.5) continue;
    delta[i] = angDiff(bearing(pts[a], pts[i]), bearing(pts[i], pts[b]));
  }
  const turns = [];
  for (let i = 1; i < pts.length - 1; i++) {
    const v = Math.abs(delta[i]);
    if (v < thr) continue;
    let isMax = true;
    for (let j = i - 1; j >= 0 && pts[i].d - pts[j].d <= supp; j--) if (Math.abs(delta[j]) > v) { isMax = false; break; }
    for (let j = i + 1; j < pts.length && pts[j].d - pts[i].d <= supp && isMax; j++) if (Math.abs(delta[j]) >= v) { isMax = false; }
    if (isMax) turns.push({ i, d: pts[i].d, lat: pts[i].lat, lon: pts[i].lon, ...describe(delta[i]) });
  }
  turns.push({ i: pts.length - 1, d: total, lat: pts[pts.length - 1].lat, lon: pts[pts.length - 1].lon, icon: '🏁', text: 'Arrivée' });
  return turns;
}

function describe(delta) {
  const right = delta > 0, v = Math.abs(delta);
  if (v >= 150) return { icon: right ? '↩️' : '↪️', text: 'Demi-tour' };
  if (v >= 110) return { icon: right ? '↘️' : '↙️', text: `Virage serré à ${right ? 'droite' : 'gauche'}` };
  if (v >= 60) return { icon: right ? '➡️' : '⬅️', text: `Tourner à ${right ? 'droite' : 'gauche'}` };
  return { icon: right ? '↗️' : '↖️', text: `Légèrement à ${right ? 'droite' : 'gauche'}` };
}

// ---------- Affichage de la trace ----------
function showTrack(t) {
  track = t; lastIdx = 0; cur = null; lastSpoken = {};
  [routeLine, doneLine].forEach(l => l && map.removeLayer(l));
  turnLayer.clearLayers();
  const ll = t.pts.map(p => [p.lat, p.lon]);
  routeLine = L.polyline(ll, { color: '#fc4c02', weight: 5, opacity: .9 }).addTo(map);
  doneLine = L.polyline([], { color: '#888', weight: 5, opacity: .9 }).addTo(map);
  t.turns.forEach(tn => L.marker([tn.lat, tn.lon], {
    icon: L.divIcon({ className: '', html: `<div class="turn-pin">${tn.icon}</div>`, iconSize: [22, 22] })
  }).bindTooltip(`${(tn.d / 1000).toFixed(2)} km — ${tn.text}`).addTo(turnLayer));
  (t.wpts || []).forEach(w => L.marker([w.lat, w.lon]).bindTooltip(w.name).addTo(turnLayer));
  L.circleMarker(ll[0], { radius: 7, color: '#fff', fillColor: '#2e7d32', fillOpacity: 1 }).addTo(turnLayer);
  map.fitBounds(routeLine.getBounds(), { padding: [40, 40] });
  $('empty').hidden = true; $('panel').hidden = false;
  $('trackInfo').textContent = `${t.name} — ${(t.total / 1000).toFixed(1)} km · D+ ${Math.round(t.dplus)} m · D− ${Math.round(t.dminus)} m · ${t.turns.length - 1} changements de direction`;
  updateUI(0, null);
}

// ---------- Projection sur la trace ----------
function project(pos) {
  const pts = track.pts, cosLat = Math.cos(rad(pos.lat));
  const toXY = p => [rad(p.lon - pos.lon) * R * cosLat, rad(p.lat - pos.lat) * R];
  const search = (from, to) => {
    let best = { dist: Infinity };
    for (let i = from; i < Math.min(to, pts.length - 1); i++) {
      const [x1, y1] = toXY(pts[i]), [x2, y2] = toXY(pts[i + 1]);
      const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
      let u = l2 ? -(x1 * dx + y1 * dy) / l2 : 0; u = Math.max(0, Math.min(1, u));
      const px = x1 + u * dx, py = y1 + u * dy, dd = Math.hypot(px, py);
      if (dd < best.dist) best = { dist: dd, i, u, along: pts[i].d + u * (pts[i + 1].d - pts[i].d) };
    }
    return best;
  };
  let best = search(Math.max(0, lastIdx - 30), lastIdx + 300);
  if (best.dist > OFF_ROUTE_M) { const g = search(0, pts.length); if (g.dist < best.dist) best = g; }
  return best;
}

function pointAt(d) {
  const pts = track.pts;
  d = Math.max(0, Math.min(track.total, d));
  let lo = 0, hi = pts.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; pts[m].d <= d ? lo = m : hi = m; }
  const l = pts[hi].d - pts[lo].d, u = l ? (d - pts[lo].d) / l : 0;
  return { lat: pts[lo].lat + u * (pts[hi].lat - pts[lo].lat), lon: pts[lo].lon + u * (pts[hi].lon - pts[lo].lon),
    ele: pts[lo].ele != null ? pts[lo].ele + u * (pts[hi].ele - pts[lo].ele) : null, i: lo };
}

// ---------- Position / guidage ----------
function onPosition(pos) {
  if (!track) return;
  const pr = project(pos);
  lastIdx = pr.i;
  const off = pr.dist > OFF_ROUTE_M;
  cur = { ...pos, along: pr.along, off, offDist: pr.dist };
  if (!meMarker) meMarker = L.marker([pos.lat, pos.lon], { icon: L.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [18, 18] }), zIndexOffset: 1000 }).addTo(map);
  meMarker.setLatLng([pos.lat, pos.lon]);
  if (follow) map.setView([pos.lat, pos.lon], Math.max(map.getZoom(), 16), { animate: true });
  if (!off) {
    const idx = pr.i;
    doneLine.setLatLngs(track.pts.slice(0, idx + 1).map(p => [p.lat, p.lon]));
  }
  updateUI(pr.along, cur);
  speakLogic();
}

function nextTurn(along) { return track.turns.find(t => t.d > along + 5); }

function updateUI(along, c) {
  const left = track.total - along;
  $('stDone').textContent = (along / 1000).toFixed(1);
  $('stLeft').textContent = (left / 1000).toFixed(1);
  $('stDplus').textContent = track.hasEle ? Math.round(track.dplus - interpGain(along)) : '—';
  const p = pointAt(along);
  $('stAlt').textContent = p.ele != null ? Math.round(c && c.alt != null ? c.alt : p.ele) : '—';
  const nt = nextTurn(along);
  if (nt) {
    const dd = nt.d - along;
    $('instrIcon').textContent = nt.icon;
    $('instrDist').textContent = dd >= 1000 ? (dd / 1000).toFixed(1) + ' km' : Math.round(dd / 10) * 10 + ' m';
    $('instrText').textContent = nt.text;
  } else {
    $('instrIcon').textContent = '🏁'; $('instrDist').textContent = '0 m'; $('instrText').textContent = 'Vous êtes arrivé';
  }
  const off = c && c.off;
  $('offroute').hidden = !off;
  if (off) $('offDist').textContent = Math.round(c.offDist);
  drawProfile(along);
}
function interpGain(d) {
  const i = pointAt(d).i; return track.gain[i];
}

function speak(text) {
  if (!voice || !('speechSynthesis' in window)) return;
  const u = new SpeechSynthesisUtterance(text); u.lang = 'fr-FR';
  speechSynthesis.cancel(); speechSynthesis.speak(u);
}
function speakLogic() {
  if (!cur) return;
  if (cur.off) {
    if (!lastSpoken.off) { speak('Vous êtes hors itinéraire'); lastSpoken.off = true; }
    return;
  }
  if (lastSpoken.off) { speak('De retour sur l\'itinéraire'); lastSpoken.off = false; }
  const nt = nextTurn(cur.along); if (!nt) return;
  const dd = nt.d - cur.along;
  const key = nt.i;
  for (const [th, label] of [[300, 'Dans 300 mètres, '], [50, 'Maintenant, ']]) {
    if (dd <= th && !lastSpoken[key + ':' + th]) {
      lastSpoken[key + ':' + th] = true;
      // marquer les seuils plus grands comme dits
      speak(label + nt.text.toLowerCase());
      break;
    }
  }
}

// ---------- Profil d'altitude ----------
function drawProfile(along) {
  const cv = $('profile'); if (!track || !track.hasEle) { cv.style.display = 'none'; return; }
  cv.style.display = 'block';
  const dpr = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight;
  if (cv.width !== w * dpr) { cv.width = w * dpr; cv.height = h * dpr; }
  const ctx = cv.getContext('2d'); ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, w, h);
  const pts = track.pts, eles = pts.map(p => p.ele);
  const mn = Math.min(...eles), mx = Math.max(...eles), rng = Math.max(mx - mn, 10);
  const X = d => d / track.total * w, Y = e => h - 6 - (e - mn) / rng * (h - 16);
  ctx.beginPath(); ctx.moveTo(0, h);
  const step = Math.max(1, Math.floor(pts.length / w));
  for (let i = 0; i < pts.length; i += step) ctx.lineTo(X(pts[i].d), Y(pts[i].ele));
  ctx.lineTo(w, h); ctx.closePath();
  ctx.fillStyle = 'rgba(252,76,2,.45)'; ctx.fill();
  ctx.save(); ctx.beginPath(); ctx.rect(0, 0, X(along), h); ctx.clip();
  ctx.fillStyle = 'rgba(150,150,150,.6)'; ctx.fill(); ctx.restore();
  ctx.fillStyle = '#fff'; ctx.font = '10px sans-serif';
  ctx.fillText(Math.round(mx) + ' m', 4, 11); ctx.fillText(Math.round(mn) + ' m', 4, h - 2);
  const x = X(along); ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
}
$('profile').addEventListener('click', e => {
  if (!track) return;
  const r = e.target.getBoundingClientRect();
  const p = pointAt((e.clientX - r.left) / r.width * track.total);
  follow = false; $('btnFollow').classList.remove('active');
  map.setView([p.lat, p.lon], Math.max(map.getZoom(), 15));
});
window.addEventListener('resize', () => track && drawProfile(cur ? cur.along : 0));

// ---------- GPS réel ----------
async function lockScreen() { try { wakeLock = await navigator.wakeLock.request('screen'); } catch {} }
function startGPS() {
  stopSim();
  if (!navigator.geolocation) return alert('Géolocalisation non disponible');
  watchId = navigator.geolocation.watchPosition(
    p => onPosition({ lat: p.coords.latitude, lon: p.coords.longitude, alt: p.coords.altitude, acc: p.coords.accuracy }),
    err => alert('GPS : ' + err.message), { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
  lockScreen(); setRunning('gps');
}
function stopGPS() {
  if (watchId != null) navigator.geolocation.clearWatch(watchId); watchId = null;
  if (wakeLock) { wakeLock.release(); wakeLock = null; }
}
// ---------- Simulation ----------
function startSim() {
  stopGPS(); stopSim();
  simDist = cur && cur.along < track.total - 10 ? cur.along : 0; follow = true; $('btnFollow').classList.add('active');
  lastSpoken = {};
  simTimer = setInterval(() => {
    simDist += +$('simSpeed').value;
    if (simDist >= track.total) { simDist = track.total; stopSim(); }
    const p = pointAt(simDist); onPosition({ lat: p.lat, lon: p.lon, alt: p.ele, acc: 5 });
  }, 1000);
  setRunning('sim');
}
function stopSim() { if (simTimer) clearInterval(simTimer); simTimer = null; if (!watchId) setRunning(null); }
function setRunning(mode) {
  $('btnStart').textContent = mode === 'gps' ? '⏹ Arrêter' : '▶ Démarrer';
  $('btnStart').classList.toggle('primary', mode !== 'gps');
  $('btnSim').textContent = mode === 'sim' ? '⏹ Stop' : '🧪 Simuler';
}

// ---------- Événements ----------
function loadText(text, save = true) {
  try {
    showTrack(buildTrack(parseGPX(text)));
    if (save) try { localStorage.setItem('lastGPX', text); } catch {}
  } catch (e) { alert(e.message); }
}
$('gpxFile').addEventListener('change', async e => {
  const f = e.target.files[0]; if (f) loadText(await f.text()); e.target.value = '';
});
$('btnStart').onclick = () => { if (watchId != null) { stopGPS(); setRunning(null); } else startGPS(); };
$('btnSim').onclick = () => { if (simTimer) stopSim(); else startSim(); };
$('btnLocate').onclick = () => navigator.geolocation.getCurrentPosition(
  p => map.setView([p.coords.latitude, p.coords.longitude], 15), e => alert(e.message), { enableHighAccuracy: true });
$('btnVoice').onclick = () => { voice = !voice; $('btnVoice').classList.toggle('off', !voice); $('btnVoice').textContent = voice ? '🔊' : '🔇'; };
$('btnFollow').onclick = () => { follow = !follow; $('btnFollow').classList.toggle('active', follow); if (follow && cur) map.setView([cur.lat, cur.lon], 16); };
map.on('dragstart', () => { follow = false; $('btnFollow').classList.remove('active'); });
$('btnFollow').classList.add('active');

// Glisser-déposer
['dragover', 'drop'].forEach(ev => document.addEventListener(ev, async e => {
  e.preventDefault();
  if (ev === 'drop' && e.dataTransfer.files[0]) loadText(await e.dataTransfer.files[0].text());
}));

const saved = localStorage.getItem('lastGPX'); if (saved) loadText(saved, false);
})();
