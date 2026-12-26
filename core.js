// Rechenkern ohne Browser-Abhängigkeiten: Strecke, Höhenprofil, Position, Google-Links
const Core = (() => {
  const R = 6371000, rad = Math.PI / 180;
  const hav = (a, b) => {
    const s = Math.sin((b[0] - a[0]) * rad / 2) ** 2 +
      Math.cos(a[0] * rad) * Math.cos(b[0] * rad) * Math.sin((b[1] - a[1]) * rad / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  };

  // Zerlegt ein Profil in Auf- und Abstiege; Schwankungen unter thr zählen nicht
  function legs(e, thr) {
    const out = [];
    let lo = 0, hi = 0, dir = 0, a = 0;
    for (let i = 1; i < e.length; i++) {
      if (e[i] > e[hi]) hi = i;
      if (e[i] < e[lo]) lo = i;
      if (dir >= 0 && e[hi] - e[i] >= thr) {
        if (hi > a) out.push([a, hi, 1]);
        a = hi; dir = -1; lo = i;
      } else if (dir <= 0 && e[i] - e[lo] >= thr) {
        if (lo > a) out.push([a, lo, -1]);
        a = lo; dir = 1; hi = i;
      }
    }
    if (dir) {
      const b = dir > 0 ? hi : lo;
      if (b > a) out.push([a, b, dir]);
    }
    return out;
  }

  // pts: [lat, lon, höhe, zeit?]
  function build(pts) {
    pts = pts.filter((p, i) => !i || p[0] !== pts[i - 1][0] || p[1] !== pts[i - 1][1]);
    if (pts.length < 2) throw new Error('Die Route hat zu wenig Punkte.');
    const known = pts.map((p, i) => Number.isFinite(p[2]) ? i : -1).filter(i => i >= 0);
    if (!known.length) throw new Error('Diese Datei enthält keine Höhenangaben.');
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + hav(pts[i - 1], pts[i]));
    let k = 0;
    const ele = pts.map((p, i) => {
      if (Number.isFinite(p[2])) return p[2];
      while (k < known.length - 1 && known[k + 1] < i) k++;
      const a = known[k], b = known[Math.min(k + 1, known.length - 1)];
      if (i < a || a === b) return pts[a][2];
      return pts[a][2] + (pts[b][2] - pts[a][2]) * (cum[i] - cum[a]) / (cum[b] - cum[a] || 1);
    });
    const total = cum[cum.length - 1];
    const n = Math.max(2, Math.min(6000, Math.ceil(total / 10) + 1)), step = total / (n - 1);
    const raw = [];
    for (let i = 0, j = 0; i < n; i++) {
      const d = i * step;
      while (j < cum.length - 2 && cum[j + 1] < d) j++;
      const f = Math.min(1, (d - cum[j]) / (cum[j + 1] - cum[j] || 1));
      raw.push(ele[j] + (ele[j + 1] - ele[j]) * f);
    }
    const w = Math.max(1, Math.round(50 / step));
    const e = raw.map((_, i) => {
      let s = 0, q = 0;
      for (let j = Math.max(0, i - w); j <= Math.min(n - 1, i + w); j++) {
        const g = w + 1 - Math.abs(i - j); s += raw[j] * g; q += g;
      }
      return s / q;
    });
    const up = new Array(n).fill(0), down = new Array(n).fill(0);
    let end = 0;
    for (const [a, b, dir] of legs(e, 5)) {
      const u = up[a], v = down[a];
      let m = 0;
      for (let i = a + 1; i <= b; i++) {
        m = Math.max(m, dir * (e[i] - e[a]));
        up[i] = u + (dir > 0 ? m : 0); down[i] = v + (dir < 0 ? m : 0);
      }
      end = b;
    }
    for (let i = end + 1; i < n; i++) { up[i] = up[end]; down[i] = down[end]; }

    const t = { pts, cum, total, step, e, up, down, n };
    // Anstiege: flache An- und Ausläufe abschneiden
    const q = Math.max(1, Math.round(200 / step));
    t.climbs = legs(e, 15).filter(l => l[2] > 0).map(([a, b]) => {
      while (a + q < b && (e[a + q] - e[a]) / (q * step) < .02) a++;
      while (b - q > a && (e[b] - e[b - q]) / (q * step) < .02) b--;
      return { from: a * step, to: b * step, gain: e[b] - e[a] };
    }).filter(c => c.gain >= 25 && c.gain / (c.to - c.from) >= .02);
    return t;
  }

  const lerp = (t, arr, d) => {
    const x = Math.max(0, Math.min(t.n - 1, d / t.step)), i = Math.min(t.n - 2, Math.floor(x));
    return arr[i] + (arr[i + 1] - arr[i]) * (x - i);
  };
  const eleAt = (t, d) => lerp(t, t.e, d);
  const gradeAt = (t, d, span = 100) => {
    const a = Math.max(0, d - span / 2), b = Math.min(t.total, d + span / 2);
    return b > a ? (eleAt(t, b) - eleAt(t, a)) / (b - a) : 0;
  };
  function segAt(t, d) {
    let a = 0, b = t.cum.length - 2;
    while (a < b) { const m = (a + b + 1) >> 1; t.cum[m] <= d ? a = m : b = m - 1; }
    return [a, Math.max(0, Math.min(1, (d - t.cum[a]) / (t.cum[a + 1] - t.cum[a] || 1)))];
  }
  const posAt = (t, d) => {
    const [i, f] = segAt(t, d), a = t.pts[i], b = t.pts[i + 1];
    return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
  };
  const timeLeft = (t, d) => {
    const last = t.pts[t.pts.length - 1][3];
    if (!Number.isFinite(last)) return null;
    const [i, f] = segAt(t, d), a = t.pts[i][3], b = t.pts[i + 1][3];
    return Math.max(0, last - a - (b - a) * f);
  };
  function left(t, d) {
    return { dist: t.total - d, up: t.up[t.n - 1] - lerp(t, t.up, d), down: t.down[t.n - 1] - lerp(t, t.down, d), time: timeLeft(t, d) };
  }

  // Position auf die Strecke legen. last = bisheriger Fortschritt: hält Schleifen
  // und Hin-und-zurück-Wege auseinander, Sprünge kosten höchstens 60 m.
  function match(t, p, last = null) {
    const kx = R * rad * Math.cos(p[0] * rad), ky = R * rad;
    let best = null;
    for (let i = 0; i < t.pts.length - 1; i++) {
      const a = t.pts[i], b = t.pts[i + 1];
      const ax = (a[1] - p[1]) * kx, ay = (a[0] - p[0]) * ky;
      const dx = (b[1] - a[1]) * kx, dy = (b[0] - a[0]) * ky, l = dx * dx + dy * dy;
      const f = l ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l)) : 0;
      const off = Math.hypot(ax + f * dx, ay + f * dy);
      const d = t.cum[i] + f * (t.cum[i + 1] - t.cum[i]);
      const jump = last === null ? d * 1e-4 : Math.min(60, d >= last ? (d - last) * .02 : (last - d) * .04);
      if (!best || off + jump < best.c) best = { d, off, c: off + jump };
    }
    return best;
  }

  // Stücke von t, die mehr als 40 m neben o liegen: [von, bis] in Metern
  function differs(t, o) {
    const n = Math.max(60, Math.min(400, Math.round(t.total / 50))), out = [];
    let a = null;
    for (let i = 0; i <= n; i++) {
      const d = t.total * i / n, off = match(o, posAt(t, d)).off > 40;
      if (off && a === null) a = d;
      if (!off && a !== null) { out.push([a, d]); a = null; }
    }
    if (a !== null) out.push([a, t.total]);
    return out;
  }
  const isSame = (t, o) => [[t, o], [o, t]].every(([x, y]) => differs(x, y).reduce((s, [a, b]) => s + b - a, 0) < .05 * x.total);
  // Bis zu drei Punkte, die t von o unterscheiden, in Fahrtrichtung
  const anchors = (t, o) => differs(t, o).sort((x, y) => y[1] - y[0] - x[1] + x[0]).slice(0, 3)
    .map(([a, b]) => (a + b) / 2).sort((x, y) => x - y).map(d => posAt(t, d));
  function insertVia(t, stops, p) {
    const d = match(t, p).d;
    let last = 0, at = stops.length - 1;
    for (let i = 1; i < stops.length - 1; i++) {
      last = match(t, [stops[i].lat, stops[i].lon], last).d;
      if (last > d) { at = i; break; }
    }
    const s = [...stops]; s.splice(at, 0, { label: 'Wegpunkt', lat: p[0], lon: p[1], via: true });
    return s;
  }

  const coord = s => {
    const m = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(s || '');
    return m && Math.abs(m[1]) <= 90 && Math.abs(m[2]) <= 180 ? [+m[1], +m[2]] : null;
  };
  // Googles data=!4m…-Block ist ein Baum: !<Feld><Typ><Wert>, m = Anzahl folgender Einträge
  function tree(data) {
    const tok = data.split('!').filter(Boolean).map(s => /^(\d+)([a-z])(.*)$/.exec(s)).filter(Boolean);
    let i = 0;
    const read = end => {
      const out = [];
      while (i < end) {
        const [, id, ty, v] = tok[i++];
        out.push(ty === 'm' ? { id: +id, kids: read(Math.min(end, i + +v)) } : { id: +id, ty, v });
      }
      return out;
    };
    return read(tok.length);
  }
  const pair = kids => {
    const x = kids.find(k => k.id === 1 && k.ty === 'd'), y = kids.find(k => k.id === 2 && k.ty === 'd');
    return x && y ? [+y.v, +x.v] : null;
  };
  // Ergebnis: { mode, stops: [{label, lat?, lon?, via?}] }
  function parseGoogle(text) {
    const m = /https?:\/\/\S+/.exec(text || '');
    if (!m) throw new Error('Das ist kein Link.');
    const u = new URL(m[0]);
    if (/(^|\.)goo\.gl$/.test(u.hostname)) throw new Error('SHORT');
    if (!/(^|\.)google\.(com|[a-z]{2}|com?\.[a-z]{2})$/.test(u.hostname)) throw new Error('Das ist kein Google-Maps-Link.');
    const mk = s => { const c = coord(s); return c ? { label: s.trim(), lat: c[0], lon: c[1] } : { label: s.trim() }; };
    const q = u.searchParams;
    if (q.get('destination')) {
      const names = [q.get('origin') || '', ...(q.get('waypoints') || '').split('|').filter(Boolean), q.get('destination')];
      const mode = { walking: 'foot', bicycling: 'bike', driving: 'car' }[q.get('travelmode')] || null;
      return { mode, stops: names.map(mk) };
    }
    const at = u.pathname.indexOf('/maps/dir/');
    if (at < 0) throw new Error('Der Link enthält keine Route. Öffne in Google Maps zuerst eine Route.');
    const names = [];
    for (const s of u.pathname.slice(at + 10).split('/')) {
      if (s.startsWith('@') || s.startsWith('data=') || s.startsWith('am=')) break;
      names.push(decodeURIComponent(s.replace(/\+/g, ' ')));
    }
    while (names.length > 2 && !names[names.length - 1]) names.pop();
    const stops = names.map(mk);
    let mode = null, ways = null;
    const data = /data=([^/?]+)/.exec(u.pathname + '/');
    const walk = ks => {
      const w = ks.filter(k => k.id === 1 && k.kids);
      const e = ks.find(k => k.id === 3 && k.ty === 'e');
      if (e) mode = { 0: 'car', 1: 'bike', 2: 'foot' }[e.v] || null;
      if (w.length >= 2 && w.length === stops.length && !ways) ways = w;
      ks.forEach(k => k.kids && walk(k.kids));
    };
    if (data) walk(tree(decodeURIComponent(data[1])));
    const out = [];
    stops.forEach((s, i) => {
      const w = ways && ways[i].kids;
      const loc = w && w.find(k => k.id === 2 && k.kids), c = loc && pair(loc.kids);
      if (c && s.lat === undefined) { s.lat = c[0]; s.lon = c[1]; }
      out.push(s);
      if (w) for (const v of w.filter(k => k.id === 3 && k.kids)) {
        const in1 = v.kids.find(k => k.id === 1 && k.kids), vc = in1 && pair(in1.kids);
        if (vc) out.push({ label: 'Wegpunkt', lat: vc[0], lon: vc[1], via: true });
      }
    });
    if (out.length < 2) throw new Error('Der Link enthält kein Ziel.');
    return { mode, stops: out };
  }
  return { hav, legs, build, eleAt, gradeAt, posAt, left, match, isSame, anchors, insertVia, parseGoogle, coord };
})();
if (typeof module !== 'undefined') module.exports = Core;
