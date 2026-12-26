'use strict';
{
const $ = id => document.getElementById(id);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch { return false; } }
};
const PROFILE = { foot: 'hiking-mountain', bike: 'trekking', car: 'car-fast' };
const TRAVEL = { foot: 'walking', bike: 'bicycling', car: 'driving' };
// Steigungsklassen: [ab, Farbe, Legende]
const GRADES = [[.15, '#6d1230', 'über 15 %'], [.10, '#b8261f', '10–15 %'], [.06, '#e0601f', '6–10 %'], [.03, '#f2ae1c', '3–6 %'], [-.03, '#7fae8b', 'flach'], [-9, '#7d9fc0', 'bergab']];

let mode = store.get('mode', 'foot');
let stops = [{ label: '' }, { label: '' }];
let route = null, track = null;          // route: speicherbar, track: berechnet
let progress = null, offRoute = null, lastFix = null, fixAt = 0;
let watch = null, lock = null, zoom = 0, scrub = null, editing = false;
let map, layer, me, spot, following = true, scrubTimer;
let variants = [], varRun = 0;           // variants: [{alt, pts, track}], varRun bricht alte Suchen ab

const km = m => m >= 99950 ? Math.round(m / 1000) + '' : (m / 1000).toFixed(1);
const dist = m => m < 1000 ? Math.round(m / 10) * 10 + ' m' : km(m) + ' km';
const dur = s => { const m = Math.round(s / 60); return m < 60 ? m + ' min' : Math.floor(m / 60) + ' h ' + String(m % 60).padStart(2, '0'); };
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };
const say = t => { $('msg').hidden = !t; $('msg').textContent = t || ''; };

// ---------- Planung ----------
const labelOf = p => [p.name || [p.street, p.housenumber].filter(Boolean).join(' '), p.city || p.county, p.countrycode !== 'CH' ? p.country : p.state]
  .filter((x, i, a) => x && a.indexOf(x) === i).join(', ');
async function search(q, limit = 5) {
  const near = stops.find(s => s.lat !== undefined);
  const bias = near ? `&lat=${near.lat.toFixed(2)}&lon=${near.lon.toFixed(2)}` : '';
  const r = await fetch(`https://photon.komoot.io/api/?lang=de&limit=${limit}&q=${encodeURIComponent(q)}${bias}`);
  if (!r.ok) throw new Error('Die Ortssuche antwortet nicht.');
  return (await r.json()).features.map(f => ({ label: labelOf(f.properties), lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] }));
}
function drawStops() {
  $('stops').replaceChildren(...stops.map((s, i) => {
    const name = i === 0 ? 'Start' : i === stops.length - 1 ? 'Ziel' : 'Zwischenziel';
    const input = el('input', { type: 'text', value: s.label, placeholder: name, autocomplete: 'off', id: 'stop' + i });
    input.setAttribute('aria-label', name);
    const box = el('div', { className: 'stop' }, input);
    let timer, sug;
    const close = () => { sug?.remove(); sug = null; };
    input.oninput = () => {
      stops[i] = { label: input.value };
      clearTimeout(timer); close();
      const q = input.value.trim();
      if (q.length < 3 || Core.coord(q)) return;
      timer = setTimeout(async () => {
        try {
          const hits = await search(q);
          if (input.value.trim() !== q || !input.isConnected || document.activeElement !== input) return;
          close();
          if (!hits.length) return;
          sug = el('div', { className: 'sug' }, ...hits.map(h => el('button', {
            type: 'button', textContent: h.label,
            onpointerdown: e => e.preventDefault(),
            onclick: () => { stops[i] = h; drawStops(); }
          })));
          box.append(sug);
        } catch { /* Vorschläge sind nur Komfort; Fehler zeigt die Berechnung */ }
      }, 350);
    };
    input.onblur = e => { if (!box.contains(e.relatedTarget)) { clearTimeout(timer); close(); } };
    input.onkeydown = e => { if (e.key === 'Enter') { close(); calc(); } if (e.key === 'Escape') close(); };
    if (stops.length > 2) {
      const x = el('button', { type: 'button', textContent: 'Weg', onclick: () => { stops.splice(i, 1); drawStops(); } });
      x.setAttribute('aria-label', name + ' entfernen');
      box.append(x);
    }
    return box;
  }));
}
function drawMode() { for (const b of $('mode').children) b.setAttribute('aria-pressed', b.dataset.m === mode); }
$('mode').onclick = e => { const m = e.target.dataset.m; if (m) { mode = m; store.set('mode', m); drawMode(); } };
$('addStop').onclick = () => { stops.splice(stops.length - 1, 0, { label: '' }); drawStops(); $('stop' + (stops.length - 2)).focus(); };
$('here').onclick = () => {
  if (!navigator.geolocation) return say('Dieses Gerät gibt keinen Standort frei.');
  $('here').disabled = true;
  navigator.geolocation.getCurrentPosition(p => {
    $('here').disabled = false; say();
    stops[0] = { label: 'Mein Standort', lat: p.coords.latitude, lon: p.coords.longitude }; drawStops();
  }, e => { $('here').disabled = false; say(geoError(e)); }, { enableHighAccuracy: true, timeout: 15000 });
};

async function fetchRoute(list, m, alt = 0) {
  const ll = list.map(s => s.lon.toFixed(6) + ',' + s.lat.toFixed(6)).join('|');
  const url = `https://brouter.de/brouter?lonlats=${encodeURIComponent(ll)}&profile=${alt === 'r' ? 'fastbike' : PROFILE[m]}&alternativeidx=${alt === 'r' ? 0 : alt}&format=geojson`;
  let text = '';
  for (let i = 0; i < 3; i++) {
    if (i) await new Promise(r => setTimeout(r, 2500));   // der Gratisdienst bricht unter Last manchmal ab
    let r;
    try { r = await fetch(url, { signal: AbortSignal.timeout(60000) }); } catch { throw new Error('Keine Verbindung zum Routendienst. Hast du Empfang?'); }
    if (r.ok) {
      const f = (await r.json()).features[0], tm = f.properties.times;
      return f.geometry.coordinates.map((c, j) => [c[1], c[0], c[2], tm ? tm[j] : undefined]);
    }
    text = await r.text();
    if (!/watchdog|timeout|busy/i.test(text) && r.status < 500 && r.status !== 429) break;
  }
  if (/not mapped/i.test(text)) throw new Error('In der Nähe eines Punktes gibt es keinen passenden Weg.');
  if (/watchdog|timeout/i.test(text)) throw new Error('Der Routendienst ist überlastet, oder die Strecke ist zu lang. Versuche es nochmals oder teile die Strecke auf.');
  throw new Error('Für diese Punkte wurde keine Route gefunden.');
}
async function calc(alt = 0, anchors = []) {
  say(); $('calc').disabled = true; $('calc').textContent = 'Route wird berechnet …';
  try {
    const list = stops.filter((s, i) => i === 0 || i === stops.length - 1 || s.label.trim());
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (s.lat !== undefined) continue;
      if (!s.label.trim()) throw new Error(i ? 'Gib ein Ziel ein.' : 'Gib einen Start ein.');
      const c = Core.coord(s.label);
      if (c) { list[i] = { label: s.label, lat: c[0], lon: c[1] }; continue; }
      let hit;
      try { [hit] = await search(s.label, 1); } catch { throw new Error('Die Ortssuche ist nicht erreichbar. Hast du Empfang?'); }
      if (!hit) throw new Error(`«${s.label}» wurde nicht gefunden.`);
      list[i] = hit;
    }
    stops = list; drawStops();
    const pts = await fetchRoute(stops, mode, alt);
    const ends = stops.filter(s => !s.via);
    open({ name: ends[0].label.split(',')[0] + ' – ' + ends[ends.length - 1].label.split(',')[0], mode, stops, alt, anchors, pts });
    loadVariants();
  } catch (e) { say(e.message); }
  $('calc').disabled = false; $('calc').textContent = 'Höhenprofil anzeigen';
}
$('calc').onclick = () => calc();

$('useLink').onclick = () => {
  say();
  try {
    const g = Core.parseGoogle($('link').value);
    stops = g.stops; if (g.mode) mode = g.mode;
    drawStops(); drawMode(); $('link').value = '';
    if (stops[0].label || stops[0].lat !== undefined) calc();
    else say('Im Link fehlt der Start. Tippe auf «Start: mein Standort» oder gib ihn ein.');
  } catch (e) {
    say(e.message === 'SHORT' ? 'Kurzlinks aus der Google-Maps-App lassen sich hier nicht lesen. Öffne den Link am Computer und kopiere die lange Adresse, oder gib Start und Ziel direkt ein.' : e.message);
  }
  if (!$('msg').hidden) $('msg').scrollIntoView({ block: 'center' });
};
$('gpx').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  say();
  try {
    const x = new DOMParser().parseFromString(await f.text(), 'text/xml');
    let p = [...x.getElementsByTagNameNS('*', 'trkpt')];
    if (!p.length) p = [...x.getElementsByTagNameNS('*', 'rtept')];
    if (!p.length) throw new Error('In dieser Datei ist keine GPX-Strecke.');
    const pts = p.map(n => { const h = n.getElementsByTagNameNS('*', 'ele')[0]; return [+n.getAttribute('lat'), +n.getAttribute('lon'), h ? parseFloat(h.textContent) : NaN]; });
    open({ name: f.name.replace(/\.gpx$/i, ''), mode, stops: null, pts });
  } catch (err) { say(err.message); $('msg').scrollIntoView({ block: 'center' }); }
  e.target.value = '';
};

function drawSaved() {
  const list = store.get('routes', []);
  $('savedBox').hidden = !list.length;
  $('saved').replaceChildren(...list.map((r, i) => {
    const x = el('button', { textContent: 'Löschen', onclick: () => { list.splice(i, 1); store.set('routes', list); drawSaved(); } });
    x.setAttribute('aria-label', r.name + ' löschen');
    return el('div', { className: 'saved' }, el('button', { onclick: () => open(r) }, el('span', { textContent: r.name }), el('small', { textContent: km(r.len) + ' km' })), x);
  }));
}
function save(r) {
  let list = [r, ...store.get('routes', []).filter(o => o.name !== r.name || o.mode !== r.mode)].slice(0, 8);
  while (list.length && !store.set('routes', list)) list.pop();   // Speicher voll: älteste zuerst weg
}

// ---------- Unterwegs ----------
function open(r, keep) {
  track = Core.build(r.pts);
  route = { ...r, alt: r.alt || 0, len: track.total, pts: r.pts.map(p => [+p[0].toFixed(6), +p[1].toFixed(6), Number.isFinite(p[2]) ? +p[2].toFixed(1) : null, p[3] === undefined || p[3] === null ? undefined : Math.round(p[3])].slice(0, p[3] == null ? 3 : 4)) };
  save(route);
  if (!keep) { varRun++; variants = route.stops ? [{ alt: route.alt, pts: route.pts, track }] : []; $('varNote').textContent = ''; stopGps(); progress = null; offRoute = null; lastFix = null; zoom = 0; }
  scrub = null; following = true;
  $('plan').hidden = true; $('ride').hidden = false; $('clear').hidden = true; if (!keep) scrollTo(0, 0);
  document.title = route.name;
  const has = !!route.stops;
  $('gmaps').hidden = $('edit').hidden = $('share').hidden = !has;
  if (has) {
    const c = s => s.lat.toFixed(6) + ',' + s.lon.toFixed(6), a = withAnchors();
    const q = new URLSearchParams({ api: 1, origin: c(a[0]), destination: c(a[a.length - 1]), travelmode: TRAVEL[route.mode] });
    if (a.length > 2) q.set('waypoints', a.slice(1, -1).map(c).join('|'));
    $('gmaps').href = 'https://www.google.com/maps/dir/?' + q;
  }
  drawVariants(); drawMap(!keep); setEdit(keep && editing);
  if (lastFix) onFix(lastFix); else draw();
}
$('back').onclick = () => {
  varRun++; stopGps(); setEdit(false);
  if (route.stops) { stops = route.stops.map(s => ({ ...s })); mode = route.mode; drawStops(); drawMode(); }
  $('ride').hidden = true; $('plan').hidden = false; document.title = 'Höhenprofil unterwegs'; drawSaved(); scrollTo(0, 0);
};

function drawMap(fit) {
  if (!window.L) { $('map').hidden = true; return; }
  if (!map) {
    map = L.map('map', { zoomControl: false });
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
    layer = L.layerGroup().addTo(map);
    map.on('click', e => {
      if (editing) return addVia(e.latlng);
      const m = Core.match(track, [e.latlng.lat, e.latlng.lng], scrub ?? progress);
      if (map.latLngToContainerPoint(Core.posAt(track, m.d)).distanceTo(e.containerPoint) < 45) setScrub(m.d, true);
      else setScrub(null);
    });
    map.on('dragstart', () => { if (watch !== null) { following = false; $('follow').hidden = false; } });
  }
  map.invalidateSize();
  layer.clearLayers(); me = spot = null;
  if (!editing) for (const v of variants) if (v.alt !== route.alt)
    L.polyline(v.pts.map(p => [p[0], p[1]]), { color: '#5a6b7d', weight: 6, opacity: .65 }).on('click', e => { L.DomEvent.stopPropagation(e); choose(v); }).addTo(layer);
  const line = L.polyline(track.pts.map(p => [p[0], p[1]]), { color: '#14161a', weight: 9, interactive: false }).addTo(layer);
  drawGrades();
  const pin = (p, color, size) => L.marker(p, { icon: L.divIcon({ className: '', iconSize: [size, size], html: `<div class="pin" style="width:${size}px;height:${size}px;background:${color}"></div>` }) }).addTo(layer);
  const a = track.pts[0], b = track.pts[track.pts.length - 1];
  pin([a[0], a[1]], '#fff', 18); pin([b[0], b[1]], '#14161a', 18);
  route.stops?.slice(1, -1).forEach(s => pin([s.lat, s.lon], '#ffd400', 22).on('click', () => {
    if (editing) reroute(withAnchors().filter(o => o !== s));
  }));
  if (fit) map.fitBounds(line.getBounds(), { padding: [24, 24] });
}
// Route auf der Karte in denselben Steigungsfarben wie im Profil
const gradeColor = s => GRADES.find(k => s >= k[0])[1];
function drawGrades() {
  const n = Math.max(2, Math.min(500, Math.round(track.total / 40))), len = track.total / n;
  const cut = [];
  for (let i = 0; i < n; i++) {
    const c = gradeColor(Core.gradeAt(track, (i + .5) * len, Math.max(100, len)));
    if (cut.length && cut[cut.length - 1].c === c) cut[cut.length - 1].b = (i + 1) * len; else cut.push({ a: i * len, b: (i + 1) * len, c });
  }
  for (const s of cut) {
    const pts = track.pts.filter((_, i) => track.cum[i] > s.a && track.cum[i] < s.b).map(p => [p[0], p[1]]);
    L.polyline([Core.posAt(track, s.a), ...pts, Core.posAt(track, s.b)], { color: s.c, weight: 5, lineCap: 'butt', interactive: false }).addTo(layer);
  }
}
// Gewählte Stelle: gleichzeitig auf Karte und Profil
function setScrub(d, fromMap) {
  scrub = d; clearTimeout(scrubTimer);
  $('clear').hidden = d === null;
  if (d !== null && watch !== null) scrubTimer = setTimeout(() => setScrub(null), 15000);
  if (map) {
    if (d === null) { spot?.remove(); spot = null; if (watch !== null && following && lastFix) map.panTo([lastFix.coords.latitude, lastFix.coords.longitude]); }
    else {
      const p = Core.posAt(track, d);
      if (!spot) spot = L.circleMarker(p, { radius: 8, color: '#fff', weight: 3, fillColor: '#d6006c', fillOpacity: 1, interactive: false }).addTo(layer);
      spot.setLatLng(p);
      if (!fromMap && !map.getBounds().pad(-.1).contains(p)) map.panTo(p, { animate: false });
    }
  }
  // Stelle liegt ausserhalb des Profil-Ausschnitts: ganze Route zeigen
  if (d !== null && fromMap && view && (d < view.from || d > view.to)) { zoom = 0; draw(); } else chart();
}
$('clear').onclick = () => setScrub(null);
$('follow').onclick = () => { following = true; $('follow').hidden = true; setScrub(null); };
function fitZoom() {
  if (!map) return;
  const a = zoom ? progress ?? 0 : 0, b = zoom ? Math.min(track.total, a + zoom) : track.total, pts = [];
  for (let i = 0; i <= 60; i++) pts.push(Core.posAt(track, a + (b - a) * i / 60));
  map.fitBounds(pts, { padding: [24, 24] });
}
function setEdit(on) {
  editing = !!on; $('edit').setAttribute('aria-pressed', editing); $('edit').textContent = editing ? 'Fertig' : 'Route anpassen';
  $('mapNote').textContent = editing ? 'Tippe auf die Karte, damit die Route dort durchführt. Tippe auf einen gelben Punkt, um ihn zu entfernen.'
    : route?.stops ? 'Diese Route kann von der in Google Maps abweichen. Mit «Route anpassen» bringst du sie zur Deckung.' : '';
}
$('edit').onclick = () => { setEdit(!editing); drawMap(false); if (lastFix) onFix(lastFix); };
function addVia(p) {
  reroute(Core.insertVia(track, withAnchors(), [p.lat, p.lng]));
}
// Stützpunkte halten eine gewählte Variante fest, auch in Google Maps und beim Anpassen
const withAnchors = () => (route.anchors || []).reduce((s, p) => Core.insertVia(track, s, p), route.stops);

// ---------- Varianten ----------
async function loadVariants() {
  const run = ++varRun, base = route;
  $('varLoad').hidden = true; $('varNote').textContent = 'Suche weitere Varianten …';
  let failed = 0;
  for (const alt of [0, 1, 2, 3, ...(base.mode === 'bike' ? ['r'] : [])]) {
    if (variants.some(v => v.alt === alt)) continue;
    try {
      const pts = await fetchRoute(base.stops, base.mode, alt);
      if (run !== varRun) return;
      const t = Core.build(pts);
      if (variants.some(v => Core.isSame(t, v.track))) continue;
      variants.push({ alt, pts, track: t });
      drawVariants(); drawMap(false); if (lastFix) onFix(lastFix);
    } catch { if (run !== varRun) return; failed++; }
  }
  $('varNote').textContent = failed ? 'Nicht alle Varianten konnten geladen werden.' : variants.length < 2 ? 'Keine deutlich andere Variante gefunden.' : '';
  $('varLoad').hidden = !failed;
}
$('varLoad').onclick = loadVariants;
function choose(v) {
  if (v.alt === route.alt) return;
  const main = variants.find(o => o.alt === 0);
  progress = null; offRoute = null;
  open({ ...route, alt: v.alt, pts: v.pts, anchors: v.alt === 0 || !main ? [] : Core.anchors(v.track, main.track) }, true);
  if (watch === null) map?.fitBounds(track.pts.map(p => [p[0], p[1]]), { padding: [24, 24] });
}
function drawVariants() {
  $('varBox').hidden = !route.stops || watch !== null;
  $('varLoad').hidden = variants.length > 1;
  const all = variants.flatMap(v => v.track.e), lo = all.reduce((a, b) => Math.min(a, b), Infinity), hi = Math.max(lo + 60, all.reduce((a, b) => Math.max(a, b), -Infinity));
  const far = Math.max(...variants.map(v => v.track.total));
  $('vars').replaceChildren(...(variants.length < 2 ? [] : variants).map((v, i) => {
    const t = v.track, l = Core.left(t, 0), w = 100 * t.total / far;
    let d = 'M0 34';
    for (let k = 0; k <= 50; k++) d += `L${(w * k / 50).toFixed(1)} ${(32 - 30 * (Core.eleAt(t, t.total * k / 50) - lo) / (hi - lo)).toFixed(1)}`;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    svg.setAttribute('viewBox', '0 0 100 34'); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('aria-hidden', 'true');
    path.setAttribute('d', d + `L${w} 34Z`); svg.append(path);
    const b = el('button', { type: 'button', onclick: () => choose(v) }, el('b', { textContent: dist(t.total) }), el('br'),
      `${Math.round(l.up)} m Aufstieg`, el('br'), (l.time === null ? '' : dur(l.time)) + (v.alt === 'r' ? ', Rennvelo' : ''), svg);
    b.setAttribute('aria-pressed', v.alt === route.alt); b.setAttribute('aria-label', `Variante ${i + 1}: ${dist(t.total)}, ${Math.round(l.up)} m Aufstieg`);
    return b;
  }));
}
let busy = false;
async function reroute(s) {
  if (busy) return;
  busy = true; const was = route; $('mapNote').textContent = 'Route wird neu berechnet …';
  try {
    const pts = await fetchRoute(s, was.mode);
    if (route === was && !$('ride').hidden) { varRun++; variants = [{ alt: 0, pts, track: Core.build(pts) }]; $('varNote').textContent = ''; open({ ...was, stops: s, alt: 0, anchors: [], pts }, true); }
  } catch (e) { if (route === was) $('mapNote').textContent = e.message; }
  busy = false;
}
$('share').onclick = async () => {
  const u = location.href.split('#')[0] + '#r=' + encodeURIComponent(JSON.stringify([route.mode, route.stops.map(s => [s.label, +s.lat.toFixed(6), +s.lon.toFixed(6), s.via ? 1 : 0]), route.alt || 0, (route.anchors || []).map(p => p.map(x => +x.toFixed(6)))]));
  try { await navigator.clipboard.writeText(u); $('mapNote').textContent = 'Link kopiert. Schick ihn dir aufs Handy und öffne ihn dort.'; }
  catch { $('mapNote').textContent = u; }
};

const geoError = e => e.code === 1 ? 'Der Standort ist gesperrt. Erlaube ihn in den Einstellungen des Browsers.' : e.code === 3 ? 'Noch kein GPS-Signal.' : 'Der Standort ist gerade nicht verfügbar.';
async function wake() { try { if (watch !== null && !document.hidden) lock = await navigator.wakeLock.request('screen'); } catch { /* ältere Geräte: Bildschirm bleibt nicht an */ } }
document.addEventListener('visibilitychange', wake);
function stopGps() {
  if (watch !== null) navigator.geolocation.clearWatch(watch);
  watch = null; lock?.release().catch(() => {}); lock = null;
  $('gps').textContent = 'GPS starten'; $('gps').classList.remove('on'); if (route) $('varBox').hidden = !route.stops;
  $('ride').classList.remove('on'); $('follow').hidden = true; following = true; clearTimeout(scrubTimer); $('gpsNote').textContent = '';
}
$('gps').onclick = () => {
  if (watch !== null) return stopGps();
  if (!navigator.geolocation) { $('gpsNote').textContent = 'Dieses Gerät gibt keinen Standort frei.'; return; }
  $('gps').textContent = 'GPS stoppen'; $('gps').classList.add('on'); $('varBox').hidden = true; $('ride').classList.add('on'); following = true; setScrub(null); scrollTo(0, 0); $('gpsNote').textContent = 'Suche GPS-Signal …';
  watch = navigator.geolocation.watchPosition(onFix, e => {
    if (e.code === 1) stopGps();
    $('gpsNote').textContent = geoError(e);
  }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
  wake();
};
function onFix(p) {
  lastFix = p; fixAt = p.timestamp || Date.now();
  const c = [p.coords.latitude, p.coords.longitude], acc = p.coords.accuracy || 0;
  const m = Core.match(track, c, progress);
  const far = m.off > Math.max(60, Math.min(200, acc * 1.5));
  offRoute = far ? m.off : null;
  if (!far) progress = m.d;
  if (map) {
    if (!me) { me = L.circleMarker(c, { radius: 9, color: '#fff', weight: 3, fillColor: '#1769e0', fillOpacity: 1, interactive: false }).addTo(layer); map.setView(c, Math.max(map.getZoom(), 14)); }
    me.setLatLng(c);
    if (!editing && following && scrub === null && !map.getBounds().pad(-.2).contains(c)) map.panTo(c);
  }
  $('gpsNote').textContent = far ? `Du bist ${dist(m.off)} neben der Route.` + (progress !== null ? ' Die Werte gelten ab deiner letzten Position darauf.' : '')
    : acc > 60 ? `GPS ungenau (±${Math.round(acc)} m).` : 'GPS läuft. Lass die App offen.';
  draw();
}
setInterval(() => { if (watch !== null && lastFix && Date.now() - fixAt > 45000) $('gpsNote').textContent = 'Seit über 45 Sekunden kein neues GPS-Signal.'; }, 10000);

function draw() {
  if (!track || $('ride').hidden) return;
  const d = progress ?? 0, l = Core.left(track, d), on = progress !== null;
  const done = on && l.dist < 30;
  $('bigLabel').textContent = done ? 'Am Ziel' : on ? 'Noch' : 'Ganze Strecke';
  const [v, u] = dist(l.dist).split(' ');
  $('big').replaceChildren(v, el('small', { textContent: u }));
  $('fUp').textContent = Math.round(l.up) + ' m'; $('fDown').textContent = Math.round(l.down) + ' m';
  $('fTime').textContent = l.time === null ? '–' : dur(l.time);
  $('fTimeL').textContent = on ? 'Restzeit ca.' : 'Dauer ca.';
  const c = track.climbs.find(c => c.to > d + 30);
  const pct = (g, len) => Math.round(g / len * 100) + ' %';
  $('climb').textContent = done ? '' : !c ? (on ? 'Kein grösserer Anstieg mehr.' : 'Kein grösserer Anstieg auf dieser Route.')
    : c.from > d + 30 ? `${on ? 'Nächster' : 'Erster'} Anstieg in ${dist(c.from - d)}: ${Math.round(c.gain)} m hoch auf ${dist(c.to - c.from)}, im Schnitt ${pct(c.gain, c.to - c.from)}.`
    : (() => { const h = Math.max(0, Core.eleAt(track, c.to) - Core.eleAt(track, d)); return `${on ? 'Im Anstieg: noch' : 'Es geht gleich bergauf:'} ${Math.round(h)} m hoch auf ${dist(c.to - d)}, im Schnitt ${pct(h, c.to - d)}.`; })();
  for (const b of $('zoom').children) b.setAttribute('aria-pressed', +b.dataset.z === zoom);
  chart();
}
$('zoom').onclick = e => { if (e.target.dataset.z) { zoom = +e.target.dataset.z; setScrub(null); draw(); fitZoom(); } };

let view = null;
function chart() {
  const cv = $('chart'), W = cv.clientWidth, H = cv.clientHeight, dpr = devicePixelRatio || 1;
  if (!W) return;
  cv.width = W * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d'); g.scale(dpr, dpr);
  const css = n => getComputedStyle($(n)).color;
  const ink = css('read'), soft = getComputedStyle($('key')).color;
  const d = progress ?? 0, span = zoom ? Math.min(track.total, zoom * 1.08) : track.total;
  const from = zoom ? Math.max(0, Math.min(track.total - span, d - zoom * .08)) : 0, to = from + span;
  const L0 = 46, R0 = W - 12, T = 16, B = H - 26;
  const xs = x => L0 + (x - from) / span * (R0 - L0), dx = x => from + (x - L0) / (R0 - L0) * span;
  view = { dx, L0, R0, from, to };
  let lo = Infinity, hi = -Infinity;
  for (let i = Math.floor(from / track.step); i <= Math.min(track.n - 1, Math.ceil(to / track.step)); i++) { lo = Math.min(lo, track.e[i]); hi = Math.max(hi, track.e[i]); }
  const room = Math.max(hi - lo, zoom ? 60 : 80), mid = (lo + hi) / 2;
  const y0 = Math.min(lo, mid - room / 2) - room * .08, y1 = Math.max(hi, mid + room / 2) + room * .06;
  const ys = h => B - (h - y0) / (y1 - y0) * (B - T);
  const nice = r => { const p = 10 ** Math.floor(Math.log10(r)); return [1, 2, 5, 10].map(k => k * p).find(k => k >= r); };
  // Fläche, spaltenweise nach Steigung eingefärbt
  const px = span / (R0 - L0);
  for (let x = L0; x < R0; x++) {
    const m = dx(x + .5), s = Core.gradeAt(track, m, Math.max(100, px * 3));
    g.globalAlpha = progress !== null && m < d ? .28 : 1;
    g.fillStyle = gradeColor(s);
    const y = ys(Core.eleAt(track, m)); g.fillRect(x, y, 1.05, B - y);
  }
  g.globalAlpha = 1;
  g.beginPath();
  for (let x = L0; x <= R0; x++) g.lineTo(x, ys(Core.eleAt(track, dx(x))));
  g.strokeStyle = ink; g.lineWidth = 2; g.lineJoin = 'round'; g.stroke();
  g.font = '13px system-ui,sans-serif'; g.fillStyle = soft; g.strokeStyle = soft; g.lineWidth = 1;
  const sy = nice((y1 - y0) / 4);
  g.textAlign = 'right'; g.textBaseline = 'middle';
  for (let h = Math.ceil(y0 / sy) * sy; h <= y1; h += sy) {
    const y = ys(h); if (y > B - 4) continue;
    g.fillText(Math.round(h), L0 - 7, y);
    g.globalAlpha = .22; g.beginPath(); g.moveTo(L0, y); g.lineTo(R0, y); g.stroke(); g.globalAlpha = 1;
  }
  const org = zoom ? d : 0, sx = nice(span / 5);
  g.textBaseline = 'top'; g.textAlign = 'center';
  for (let m = org + Math.ceil((from - org) / sx) * sx; m <= to + 1; m += sx) {
    const k = +((m - org) / 1000).toFixed(2), x = xs(m);
    if (zoom && k < 0) continue;
    if (x < R0 - 26) g.fillText(k === 0 && zoom ? 'hier' : (zoom ? '+' : '') + k, x, B + 7);
  }
  g.textAlign = 'right'; g.fillText('km', R0 + 8, B + 7);
  const mark = (m, color, r) => {
    const x = xs(m), y = ys(Core.eleAt(track, m));
    g.strokeStyle = ink; g.lineWidth = 1.5; g.beginPath(); g.moveTo(x, T - 8); g.lineTo(x, B); g.stroke();
    g.beginPath(); g.arc(x, y, r, 0, 7); g.fillStyle = color; g.fill(); g.strokeStyle = '#fff'; g.lineWidth = 3; g.stroke();
  };
  if (progress !== null) mark(d, '#1769e0', 9);
  if (scrub !== null) mark(Math.max(from, Math.min(to, scrub)), '#d6006c', 7);
  const pctAt = m => { const s = Math.round(Core.gradeAt(track, m) * 100); return s > 0 ? s + ' % bergauf' : s < 0 ? -s + ' % bergab' : 'flach'; };
  if (scrub !== null) {
    const r = scrub - d;
    $('read').textContent = (progress === null ? 'Bei ' + dist(scrub) : r >= 0 ? 'In ' + dist(r) : 'Vor ' + dist(-r)) + `: ${Math.round(Core.eleAt(track, scrub))} m ü. M., ${pctAt(scrub)}`;
  } else $('read').textContent = progress === null ? 'Tippe auf Karte oder Profil' : `Hier: ${Math.round(Core.eleAt(track, d))} m ü. M., ${pctAt(d)}`;
}
const move = e => {
  if (e.type === 'pointermove' && e.pointerType !== 'mouse' && !e.buttons) return;
  const x = e.clientX - $('chart').getBoundingClientRect().left;
  setScrub(Math.max(0, Math.min(track.total, view.dx(Math.max(view.L0, Math.min(view.R0, x))))));
};
$('chart').addEventListener('pointerdown', move);
$('chart').addEventListener('pointermove', move);
$('chart').addEventListener('pointerleave', e => { if (e.pointerType === 'mouse' && track) setScrub(null); });
const ro = new ResizeObserver(() => { if (track && !$('ride').hidden) chart(); });
ro.observe($('chart'));
matchMedia('(prefers-color-scheme:dark)').addEventListener('change', () => draw());

$('key').replaceChildren(...[...GRADES].reverse().map(([, c, t]) => { const i = el('i'); i.style.background = c; return el('span', {}, i, t); }));
drawMode(); drawStops(); drawSaved();
function fromHash() {
  if (!location.hash.startsWith('#r=')) return;
  try {
    const [m, s, alt = 0, anch = []] = JSON.parse(decodeURIComponent(location.hash.slice(3)));
    if (!PROFILE[m] || s.length < 2 || !s.every(x => Number.isFinite(x[1]) && Number.isFinite(x[2])) || ![0, 1, 2, 3, 'r'].includes(alt)) throw 0;
    if (!$('ride').hidden) $('back').onclick();
    mode = m; stops = s.map(x => ({ label: String(x[0]), lat: x[1], lon: x[2], via: !!x[3] }));
    history.replaceState(null, '', location.pathname); drawMode(); drawStops(); calc(alt, anch.filter(p => p.length === 2 && p.every(Number.isFinite)));
  } catch { say('Der Routen-Link ist unvollständig.'); }
}
fromHash(); addEventListener('hashchange', fromHash);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
