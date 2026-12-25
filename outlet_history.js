/*! Copyright (c) 2026 the copyright owner(s) of this project. All rights reserved. See LICENSE. */
/* ==========================================================================
   outlet_history.js — "Outlet History" (Monitoring menu)
   --------------------------------------------------------------------------
   Continuous status of every outlet, morning to night, and its record over
   Today / 3 / 7 / 30 / 60 / 90 days / All history.

   Where the history comes from (nothing new has to be set up):
     1. IndexedDB "history" — every Google Sheet sync whose data changed and
        every Excel upload is saved there by app.js / trend.js (per-RO status).
        Records imported from the shared "HistoryArchive" tab are included.
     2. Comparison EOD captures (10:00 PM snapshots).
     3. The data loaded right now (live).
   Demo records seeded by the Trend page are ignored.

   Status = either Equipment (computed from online vs onboarded MPD + ATG counts,
   matching the main Dashboard / RO Explorer Equipment Status) or 2 Slot Uptime
   (Column V / ro_online_status, falling back to MPD + ATG 2-slot rules),
   switchable via the Equipment / 2 Slot Uptime toggle.

   Timeline rule: a status holds until the next reading.
     - gap ≤ 6 h                          → previous status carried forward
     - gap ≤ 72 h and same status on both  → that status for the whole gap
     - otherwise                           → 6 h carried, rest "No data" (grey)
   Downtime = Partial + Offline. "Down since" walks back through continuous
   Partial/Offline time (bridging No-data gaps that are down on both sides),
   so an RO that went down 5 days ago and is still down shows "5d …".
   ========================================================================== */
(function () {
  'use strict';

  var H = 3600000, D = 86400000;
  var HOLD = 6 * H, BRIDGE = 72 * H;
  function pageSize() { return (typeof window !== 'undefined' && (window.innerWidth || 1024) <= 768) ? 35 : 80; }
  function nextTick() { return new Promise(function (r) { setTimeout(r, 0); }); }
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var PERIODS = [
    { key: 'today', label: 'Today', days: 1 },
    { key: '3d', label: '3 Days', days: 3 },
    { key: '7d', label: '7 Days', days: 7 },
    { key: '30d', label: '30 Days', days: 30 },
    { key: '60d', label: '60 Days', days: 60 },
    { key: '90d', label: '90 Days', days: 90 },
    { key: 'all', label: 'All History', days: 0 }
  ];
  var PREF_KEY = 'bpcl_outlet_history_prefs';
  var BASIS_LABEL = { equipment: 'Equipment', twoslot: '2 Slot Uptime' };
  var ST_CODE = { Online: 1, Partial: 2, Offline: 3 };
  var CODE_ST = [null, 'Online', 'Partial', 'Offline'];
  function codeOf(st) { return ST_CODE[st] || 0; }
  function packCode(eqSt, tsSt) { return (codeOf(eqSt) << 2) | codeOf(tsSt); }

  var state = {
    period: 'today',
    basis: 'equipment', // 'equipment' | 'twoslot'
    sort: { field: 'downFor', asc: false },
    shown: pageSize(),
    model: null,       // { basis, ros: Map roid -> {info, ts, pk, segs, firstT, streak}, firstT, snapshots, sources }
    rows: [],          // computed rows for the current period
    filtered: [],
    building: null,
    dirty: true
  };
  try {
    var p = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
    if (p.period && PERIODS.some(function (x) { return x.key === p.period; })) state.period = p.period;
    if (p.basis === 'equipment' || p.basis === 'twoslot') state.basis = p.basis;
  } catch (e) { /* ignore */ }
  function savePrefs() {
    try { localStorage.setItem(PREF_KEY, JSON.stringify({ period: state.period, basis: state.basis })); } catch (e) { /* ignore */ }
  }

  var $ = function (id) { return document.getElementById(id); };
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function cleanId(v) { return String(v == null ? '' : v).trim().replace(/\.0+$/, ''); }
  function pad(n) { return String(n).padStart(2, '0'); }
  function dayStart(t) { var d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
  function addDays(t, n) { var d = new Date(t); d.setDate(d.getDate() + n); return d.getTime(); }
  function fmtDate(t) { var d = new Date(t); return pad(d.getDate()) + ' ' + MONTHS[d.getMonth()]; }
  function fmtDateY(t) { var d = new Date(t); return pad(d.getDate()) + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear(); }
  function fmtTime(t) {
    var d = new Date(t), h = d.getHours();
    return ((h + 11) % 12 + 1) + ':' + pad(d.getMinutes()) + ' ' + (h >= 12 ? 'PM' : 'AM');
  }
  function fmtWhen(t) {
    var today = dayStart(Date.now());
    if (t >= today) return 'Today ' + fmtTime(t);
    if (t >= today - D) return 'Yesterday ' + fmtTime(t);
    return fmtDate(t) + ', ' + fmtTime(t);
  }
  function fmtDur(ms) {
    if (ms == null || ms < 0) return '—';
    var m = Math.round(ms / 60000);
    if (m < 60) return m + 'm';
    var h = Math.floor(m / 60), mm = m % 60;
    if (h < 24) return h + 'h' + (mm ? ' ' + mm + 'm' : '');
    var d = Math.floor(h / 24), hh = h % 24;
    return d + 'd' + (hh ? ' ' + hh + 'h' : '');
  }
  function hrs(ms) { return ms > 0 ? (ms / H).toFixed(ms < 10 * H ? 1 : 0) : '0'; }
  function pct(a, b) { return b > 0 ? Math.round((a / b) * 1000) / 10 : null; }
  var isDown = function (st) { return st === 'Partial' || st === 'Offline'; };

  /* ------------------------------------------------------------------ status */
  // Equipment status: mirrors app.js ro.status (online vs onboarded MPD + ATG units)
  function equipmentStatus(r) {
    if (!r) return null;
    var hasTel = r.onb_mpd !== undefined || r.onb_tnk !== undefined || r.onl_mpd !== undefined || r.onl_tnk !== undefined;
    if (hasTel) {
      if (r.status) {
        var s = norm(r.status);
        if (s) return s;
      }
      var mo = Number(r.onb_mpd) || 0, mp = Number(r.onl_mpd) || 0;
      var ao = Number(r.onb_tnk) || 0, ap = Number(r.onl_tnk) || 0;
      var tb = mo + ao, tl = mp + ap;
      if (tb > 0 && tl > 0) return tl >= tb ? 'Online' : 'Partial';
      return 'Offline';
    }
    return norm(r.status) || norm(r.ro_online_status) || norm(r.new_logic_status);
  }
  // 2-Slot status: mirrors app.js new_logic_status (Column V / RO's Online, with 2-slot telemetry fallback)
  function twoSlotStatus(r) {
    if (!r) return null;
    if (r.new_logic_status) return norm(r.new_logic_status);
    var raw = r.ro_online_status;
    if (raw != null && String(raw).trim() !== '') {
      var s = norm(raw);
      if (s) return s;
    }
    var mo = +r.onb_mpd, mp = +r.onl_mpd, ao = +r.onb_tnk, ap = +r.onl_tnk;
    if ([mo, mp, ao, ap].some(function (v) { return !isNaN(v) && v > 0; })) {
      if ((isNaN(mp) || mp === 0) && (isNaN(ap) || ap === 0)) return 'Offline';
      if ((!isNaN(mo) && !isNaN(mp) && mp < mo) || (!isNaN(ao) && !isNaN(ap) && ap < ao)) return 'Partial';
      return 'Online';
    }
    return norm(r.status);
  }
  function statusOf(r, basis) {
    return (basis || state.basis) === 'equipment' ? equipmentStatus(r) : twoSlotStatus(r);
  }
  function norm(v) {
    var s = String(v == null ? '' : v).toLowerCase().trim();
    if (!s) return null;
    if (s.indexOf('part') !== -1) return 'Partial';
    if (s.indexOf('off') !== -1 || s.indexOf('not online') !== -1 || s.indexOf('not communicated') !== -1) return 'Offline';
    if (s.indexOf('online') !== -1 || s === 'on' || s === 'communicated') return 'Online';
    return null;
  }

  /* ------------------------------------------------------------- data model */
  function isMock(rec) {
    var b = rec.fileBlob;
    return !!(b && typeof b.size === 'number' && b.size < 200 && /^Belgaum_Territory_RawData_/.test(rec.filename || ''));
  }

  async function streamHistoryRecords(onRec) {
    var db = (typeof DB !== 'undefined') ? DB : window.DB;
    if (!db) return;
    try { if (!db.db) await db.open(); } catch (e) { return; }
    try {
      if (typeof db.forEachRecord === 'function') {
        await db.forEachRecord(onRec);
      } else {
        var list = await db.getAllRecords();
        for (var i = 0; i < list.length; i++) onRec(list[i]);
      }
    } catch (e) { console.warn('[OutletHistory] history read failed', e); }
  }
  async function loadCaptures() {
    var db = (typeof DB !== 'undefined') ? DB : window.DB;
    var caps = null;
    try { if (db && db.db) caps = await db.get('config', 'bpcl_eod_snapshots_v4'); } catch (e) { /* ignore */ }
    if (!caps) { try { caps = JSON.parse(localStorage.getItem('bpcl_eod_snapshots_v4') || 'null'); } catch (e) { caps = null; } }
    return caps && typeof caps === 'object' ? caps : {};
  }

  /** One outlet's readings in time order: { ts: times, pk: status codes } */
  function readingsOf(codes, times, order) {
    var ts = [], pk = [];
    if (codes) for (var i = 0; i < order.length; i++) { var c = codes[order[i]]; if (c) { ts.push(times[order[i]]); pk.push(c); } }
    return { ts: ts, pk: pk };
  }

  function buildSegmentsFromPacked(ts, pk, basis, now) {
    var segs = [], shift = basis === 'equipment' ? 2 : 0;
    function push(s, e, st) {
      if (e <= s) return;
      var last = segs[segs.length - 1];
      if (last && last.st === st && last.e >= s) { if (e > last.e) last.e = e; return; }
      if (last && s < last.e) s = last.e;
      if (e <= s) return;
      segs.push({ s: s, e: e, st: st });
    }
    for (var i = 0; i < ts.length; i++) {
      var st = CODE_ST[(pk[i] >> shift) & 3];
      if (!st) continue;
      var t = ts[i];
      var j = i + 1;
      while (j < ts.length && !CODE_ST[(pk[j] >> shift) & 3]) j++;
      var hasNext = j < ts.length;
      var end = hasNext ? ts[j] : now;
      var nextSt = hasNext ? CODE_ST[(pk[j] >> shift) & 3] : null;
      if (end < t) continue;
      var gap = end - t;
      if (gap <= HOLD || (hasNext && nextSt === st && gap <= BRIDGE)) push(t, end, st);
      else { push(t, t + HOLD, st); push(t + HOLD, end, 'NoData'); }
    }
    return segs;
  }

  function firstTimeForBasis(ts, pk, basis) {
    var shift = basis === 'equipment' ? 2 : 0;
    for (var i = 0; i < ts.length; i++) {
      if ((pk[i] >> shift) & 3) return ts[i];
    }
    return null;
  }

  function rebuildModelForBasis(model, basis) {
    if (!model || !model.ros) return;
    var firstT = Infinity;
    model.ros.forEach(function (ro) {
      var p = readingsOf(ro.codes, model.times, model.order);
      var ft = firstTimeForBasis(p.ts, p.pk, basis);
      if (ft != null && ft < firstT) firstT = ft;
      var segs = buildSegmentsFromPacked(p.ts, p.pk, basis, model.builtAt);
      ro.segs = segs;
      ro.firstT = ft;
      ro.streak = streakOf(segs, ft);
    });
    model.firstT = isFinite(firstT) ? firstT : null;
    model.basis = basis;
  }

  async function buildModel(basis) {
    basis = basis || state.basis;
    var now = Date.now();
    var captures = await loadCaptures();
    var live = Array.isArray(window.calculatedROs) ? window.calculatedROs : [];
    var maps = window.activeMappings || {};
    var useLive = live.length > 0 && window.dashboardMode !== 'evcs';

    // Universe: outlets in the loaded data (already filtered by login role + Territory scope).
    var universe = null;
    if (useLive) {
      universe = new Map();
      live.forEach(function (ro) { var id = cleanId(ro.roid); if (id) universe.set(id, ro); });
    }

    // One shared time line; each outlet keeps one byte per reading (0 = not in that reading)
    var times = [], obs = new Map();   // roid -> Uint8Array
    var slots = 0;
    try { slots = (await DB.getAllIds()).length; } catch (e) { /* no history yet */ }
    slots += Object.keys(captures).length + 2;
    var meta = new Map();  // roid -> info from history rows (fallback when not in live data)
    var snapshots = 0, sources = { sync: 0, archive: 0, capture: 0 };

    function addPacked(id, slot, pk) {
      if (!id || !pk) return;
      if (universe && !universe.has(id)) return;
      if (slot >= slots) slots = slot + 32;
      var a = obs.get(id);
      if (!a) { a = new Uint8Array(slots); obs.set(id, a); }
      else if (slot >= a.length) { var b = new Uint8Array(slots); b.set(a); obs.set(id, a = b); }
      a[slot] = pk;
    }

    await streamHistoryRecords(function (rec) {
      if (!rec || !Array.isArray(rec.rawData) || !rec.rawData.length || isMock(rec)) return;
      var t = +rec.timestamp;
      var da = +rec.dataAt;
      if (da && da <= t && t - da <= HOLD) t = da; // sheet's own update time, when it is plausible
      if (!t || t > now + 5 * 60000) return;
      snapshots++;
      if (/HistoryArchive/i.test(rec.filename || '') || (rec.rawData[0] && rec.rawData[0].onb_mpd === undefined && rec.rawData[0].ro_online_status === undefined)) sources.archive++;
      else sources.sync++;
      var raw = rec.rawData, slot = times.push(t) - 1;
      for (var i = 0; i < raw.length; i++) {
        var r = raw[i];
        var id = cleanId(r.roid);
        if (!id) continue;
        if (!universe && window.GlobalScope && !GlobalScope.matchRow(r)) continue;
        // rows that did not change since the last reading are the same object: reuse the code
        if (r._pk === undefined) r._pk = packCode(equipmentStatus(r), twoSlotStatus(r)) || 0;
        addPacked(id, slot, r._pk);
        if (!universe && !meta.has(id) && (r.outlet_name || r.sales_area)) meta.set(id, {
          outlet_name: r.outlet_name, sales_area: r.sales_area, vendor: r.vendor,
          eo_name: r.eo_name, so_name: r.so_name, mst_name: r.mst_name,
          iot_status: r.iot_status, territory: r.territory
        });
      }
    });

    Object.keys(captures).forEach(function (date) {
      var snap = captures[date];
      if (!snap || !snap.records) return;
      var t = new Date(date + 'T' + (snap.time || '22:00') + ':00').getTime();
      if (isNaN(t) || t > now) return;
      snapshots++; sources.capture++;
      var slot = times.push(t) - 1;
      Object.keys(snap.records).forEach(function (cc) {
        var r = snap.records[cc];
        var id = cleanId(cc);
        if (!universe && window.GlobalScope && !GlobalScope.match(r.territory)) return;
        addPacked(id, slot, packCode(r.eq || r.colv || null, r.colv || r.eq || null));
        if (!universe && !meta.has(id)) meta.set(id, { outlet_name: r.name, sales_area: r.area, vendor: r.vendor, territory: r.territory });
      });
    });

    // Live reading, stamped with the sheet's own "last updated" time when known
    var liveT = null;
    if (useLive) {
      var fr = window.DataFreshness ? DataFreshness.get() : {};
      var syncedAt = (window.__sheetSync && +window.__sheetSync.at) || now;
      liveT = (+fr.dataAt && +fr.dataAt <= now) ? +fr.dataAt : syncedAt;
      if (liveT > now) liveT = now;
      var liveSlot = times.push(liveT) - 1;
      live.forEach(function (ro) { addPacked(cleanId(ro.roid), liveSlot, packCode(equipmentStatus(ro), twoSlotStatus(ro))); });
    }

    var order = times.map(function (_, i) { return i; }).sort(function (a, b) { return times[a] - times[b]; });
    var ros = new Map();
    var firstT = Infinity;
    var ids = universe ? Array.from(universe.keys()) : Array.from(obs.keys());
    ids.forEach(function (id) {
      var codes = obs.get(id) || null;
      var pair = readingsOf(codes, times, order);
      var src = (universe && universe.get(id)) || meta.get(id) || {};
      var m = maps[id] || {};
      var info = {
        roid: id,
        name: src.outlet_name || m.outlet_name || ('RO ' + id),
        area: src.sales_area || m.sales_area || 'Unmapped',
        vendor: src.vendor || m.vendor || 'Unmapped',
        eo: (src.eo_name && src.eo_name !== 'Unmapped') ? src.eo_name : (m.eo_name || 'Unmapped'),
        so: (src.so_name && src.so_name !== 'Unmapped') ? src.so_name : (m.so_name || 'Unmapped'),
        mst: (src.mst_name && src.mst_name !== 'Unmapped') ? src.mst_name : (m.mst_name || 'Unmapped'),
        tech: src.iot_status || '',
        territory: src.territory || m.territory || ''
      };
      // Role scope when there is no live list to inherit it from
      if (!universe && window.currentUser) {
        var u = window.currentUser;
        if (u.role === 'eo' && info.eo !== u.username) return;
        if (u.role === 'so' && info.so !== u.username) return;
        if (u.role === 'vendor' && info.vendor !== u.username) return;
      }
      var ft = firstTimeForBasis(pair.ts, pair.pk, basis);
      if (ft != null && ft < firstT) firstT = ft;
      var segs = buildSegmentsFromPacked(pair.ts, pair.pk, basis, now);
      ros.set(id, { info: info, codes: codes, segs: segs, firstT: ft, readings: pair.ts.length, streak: streakOf(segs, ft) });
    });

    return { basis: basis, times: times, order: order, ros: ros, firstT: isFinite(firstT) ? firstT : null, snapshots: snapshots, sources: sources, liveT: liveT, builtAt: now };
  }

  // Readings -> continuous segments [{s, e, st}] up to now
  function buildSegments(a, now) {
    var segs = [];
    function push(s, e, st) {
      if (e <= s) return;
      var last = segs[segs.length - 1];
      if (last && last.st === st && last.e >= s) { if (e > last.e) last.e = e; return; }
      if (last && s < last.e) s = last.e;
      if (e <= s) return;
      segs.push({ s: s, e: e, st: st });
    }
    for (var i = 0; i < a.length; i++) {
      var t = a[i][0], st = a[i][1];
      var next = a[i + 1];
      var end = next ? next[0] : now;
      if (end < t) continue;
      var gap = end - t;
      if (gap <= HOLD || (next && next[1] === st && gap <= BRIDGE)) push(t, end, st);
      else { push(t, t + HOLD, st); push(t + HOLD, end, 'NoData'); }
    }
    return segs;
  }

  // Current run: how long the outlet has been down (or up)
  function streakOf(segs, firstT) {
    var i = segs.length - 1;
    while (i >= 0 && segs[i].st === 'NoData') i--;
    if (i < 0) return { status: 'NoData' };
    var cur = segs[i].st;
    var lastSeen = segs[i].e;
    var stale = segs.length - 1 > i; // ended in No data
    var res = { status: stale ? 'NoData' : cur, lastStatus: cur, lastSeen: lastSeen };

    // run of the same exact status (e.g. "Offline since")
    var j = i, sameStart = segs[i].s;
    while (j - 1 >= 0) {
      var p = segs[j - 1];
      if (p.st === cur) { sameStart = p.s; j--; continue; }
      if (p.st === 'NoData' && j - 2 >= 0 && segs[j - 2].st === cur) { sameStart = segs[j - 2].s; j -= 2; continue; }
      break;
    }
    res.statusSince = sameStart;

    // down episode (Partial + Offline together)
    var k = i;
    if (isDown(cur)) {
      var start = segs[i].s;
      while (k - 1 >= 0) {
        var q = segs[k - 1];
        if (isDown(q.st)) { start = q.s; k--; continue; }
        if (q.st === 'NoData' && k - 2 >= 0 && isDown(segs[k - 2].st)) { start = segs[k - 2].s; k -= 2; continue; }
        break;
      }
      res.downSince = start;
      res.openStart = firstT != null && start <= firstT; // down from the first reading we have
      res.downFor = (stale ? lastSeen : segs[segs.length - 1].e) - start;
    } else {
      // last down episode before this online run
      var m = i;
      while (m >= 0 && !isDown(segs[m].st)) m--;
      if (m >= 0) {
        var epEnd = segs[m].e, epStart = segs[m].s;
        while (m - 1 >= 0) {
          var r = segs[m - 1];
          if (isDown(r.st)) { epStart = r.s; m--; continue; }
          if (r.st === 'NoData' && m - 2 >= 0 && isDown(segs[m - 2].st)) { epStart = segs[m - 2].s; m -= 2; continue; }
          break;
        }
        res.lastDownStart = epStart;
        res.lastDownEnd = epEnd;
      }
      res.upFor = segs[i].e - sameStart;
    }
    return res;
  }


  // Time per status inside [from, to)
  function windowStats(segs, from, to) {
    var r = { Online: 0, Partial: 0, Offline: 0, NoData: 0, incidents: 0 };
    var prevReal = null;
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i];
      if (s.e <= from) { if (s.st !== 'NoData') prevReal = s.st; continue; }
      if (s.s >= to) break;
      var a = Math.max(s.s, from), b = Math.min(s.e, to);
      r[s.st] += b - a;
      if (isDown(s.st) && (prevReal === null ? true : prevReal === 'Online')) r.incidents++;
      if (s.st !== 'NoData') prevReal = s.st;
    }
    r.covered = r.Online + r.Partial + r.Offline;
    r.down = r.Partial + r.Offline;
    return r;
  }

  // Per-day breakdown, days = [dayStartMs...]
  function dailyStats(segs, days) {
    var out = days.map(function () { return { Online: 0, Partial: 0, Offline: 0, NoData: 0 }; });
    if (!days.length) return out;
    var idx = 0;
    segs.forEach(function (s) {
      while (idx < days.length - 1 && addDays(days[idx], 1) <= s.s) idx++;
      for (var k = idx; k < days.length; k++) {
        var ds = days[k], de = addDays(ds, 1);
        if (ds >= s.e) break;
        var a = Math.max(s.s, ds), b = Math.min(s.e, de);
        if (b > a) out[k][s.st] += b - a;
      }
    });
    return out;
  }
  function dayClass(d) {
    var cov = d.Online + d.Partial + d.Offline;
    if (cov < 60000) return 'nd';
    var down = d.Partial + d.Offline;
    if (down < 60000) return 'on';
    if (d.Offline / cov >= 0.5) return 'off';
    if (down / cov >= 0.5) return 'part';
    return 'brief';
  }

  /* ---------------------------------------------------------------- periods */
  function periodWindow(key, model) {
    var now = (model && model.builtAt) || Date.now();
    var p = PERIODS.find(function (x) { return x.key === key; }) || PERIODS[0];
    var from;
    if (p.key === 'all') from = model && model.firstT ? dayStart(model.firstT) : dayStart(now);
    else from = addDays(dayStart(now), -(p.days - 1));
    return { from: from, to: now, period: p };
  }
  function daysIn(from, to) {
    var out = [], t = dayStart(from);
    while (t < to) { out.push(t); t = addDays(t, 1); }
    return out;
  }

  // Zero-allocation day count helper (avoids allocating days × ROs objects)
  function countDays(segs, days) {
    var n = days.length;
    if (!n || !segs.length) return { seen: 0, down: 0 };
    var daysSeen = 0, daysDown = 0, sIdx = 0;
    for (var k = 0; k < n; k++) {
      var ds = days[k], de = addDays(ds, 1), cov = 0, down = 0;
      while (sIdx < segs.length && segs[sIdx].e <= ds) sIdx++;
      for (var i = sIdx; i < segs.length; i++) {
        var s = segs[i];
        if (s.s >= de) break;
        if (s.st === 'NoData') continue;
        var dur = Math.min(s.e, de) - Math.max(s.s, ds);
        if (dur > 0) {
          cov += dur;
          if (s.st === 'Partial' || s.st === 'Offline') down += dur;
        }
      }
      if (cov >= 60000) daysSeen++;
      if (down >= 60000) daysDown++;
    }
    return { seen: daysSeen, down: daysDown };
  }

  function computeRows() {
    var model = state.model;
    if (!model) { state.rows = []; return; }
    var w = periodWindow(state.period, model);
    var days = daysIn(w.from, w.to);
    var rows = [];
    model.ros.forEach(function (ro) {
      var st = windowStats(ro.segs, w.from, w.to);
      var dc = countDays(ro.segs, days);
      var sk = ro.streak;
      rows.push({
        ro: ro, info: ro.info, st: st,
        daysDown: dc.down, daysSeen: dc.seen,
        now: sk.status,
        downFor: isDown(sk.status) ? sk.downFor : (sk.status === 'NoData' && isDown(sk.lastStatus) ? sk.downFor : 0),
        avail: st.covered ? st.Online / st.covered : null,
        recovered: !isDown(sk.status) && sk.status !== 'NoData' && st.down > 0
      });
    });
    state.rows = rows;
    state.window = w;
    state.days = days;
  }

  /* ----------------------------------------------------------------- filters */
  function bucketOf(r) {
    if (r.now === 'Online') return 'up';
    if (r.now === 'NoData' && !r.downFor) return 'nodata';
    var d = r.downFor;
    if (d < D) return 'lt1';
    if (d < 3 * D) return '1to3';
    if (d < 7 * D) return '3to7';
    if (d < 30 * D) return '7to30';
    return 'gt30';
  }

  function applyFilters() {
    var q = ($('oh-search') ? $('oh-search').value : '').toLowerCase().trim();
    var V = window.MS ? MS.vals : function (id) { var e = $(id); return e && e.value ? [e.value] : []; };
    var ok = window.MS ? MS.ok : function (a, v) { return !a.length || a.indexOf(v) !== -1; };
    var fArea = V('oh-f-area'), fVendor = V('oh-f-vendor'), fEo = V('oh-f-eo'), fNow = V('oh-f-now'), fDown = V('oh-f-downfor');
    var show = $('oh-f-show') ? $('oh-f-show').value : 'downtime';

    var list = state.rows.filter(function (r) {
      var i = r.info;
      if (!ok(fArea, i.area) || !ok(fVendor, i.vendor) || !ok(fEo, i.eo)) return false;
      if (!ok(fNow, r.now)) return false;
      if (fDown.length && fDown.indexOf(bucketOf(r)) === -1) return false;
      if (show === 'downtime' && !(r.st.down > 0 || isDown(r.now))) return false;
      if (show === 'down' && !isDown(r.now)) return false;
      if (show === 'recovered' && !r.recovered) return false;
      if (show === 'clean' && (r.st.down > 0 || r.st.covered === 0)) return false;
      if (q) {
        var hay = (i.roid + ' ' + i.name + ' ' + i.area + ' ' + i.vendor + ' ' + i.eo + ' ' + i.mst + ' ' + i.so).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });

    var f = state.sort.field, dir = state.sort.asc ? 1 : -1;
    var val = {
      roid: function (r) { return r.info.roid; }, name: function (r) { return r.info.name; },
      area: function (r) { return r.info.area; }, vendor: function (r) { return r.info.vendor; },
      eo: function (r) { return r.info.eo; },
      now: function (r) { return { Offline: 3, Partial: 2, NoData: 1, Online: 0 }[r.now] || 0; },
      downSince: function (r) { return r.ro.streak.downSince || 0; },
      downFor: function (r) { return r.downFor || 0; },
      avail: function (r) { return r.avail == null ? 2 : r.avail; },
      offline: function (r) { return r.st.Offline; }, partial: function (r) { return r.st.Partial; },
      downtime: function (r) { return r.st.down; },
      incidents: function (r) { return r.st.incidents; }, daysDown: function (r) { return r.daysDown; }
    }[f] || function (r) { return r.downFor; };
    list.sort(function (a, b) {
      var x = val(a), y = val(b);
      var c = (typeof x === 'string') ? x.localeCompare(y, undefined, { numeric: true }) : (x - y);
      if (c === 0) c = (b.st.down - a.st.down) || (window.compareBySalesArea ? window.compareBySalesArea({ sales_area: a.info.area, roid: a.info.roid }, { sales_area: b.info.area, roid: b.info.roid }) : 0);
      else c *= dir;
      return c;
    });
    state.filtered = list;
  }

  function fillSelect(id, values, allLabel) {
    var el = $(id);
    if (!el) return;
    var keep = window.MS ? MS.vals(el) : (el.value ? [el.value] : []);
    el.innerHTML = '<option value="">' + esc(allLabel) + '</option>' + values.map(function (v) { return '<option value="' + esc(v) + '">' + esc(v) + '</option>'; }).join('');
    if (window.MS) MS.set(el, keep.filter(function (v) { return values.indexOf(v) !== -1; }));
    else el.value = values.indexOf(keep[0]) !== -1 ? keep[0] : '';
  }
  function populateFilters() {
    var areas = new Set(), vendors = new Set(), eos = new Set();
    state.rows.forEach(function (r) { areas.add(r.info.area); vendors.add(r.info.vendor); eos.add(r.info.eo); });
    fillSelect('oh-f-area', Array.from(areas).filter(Boolean).sort(), 'All Sales Areas');
    fillSelect('oh-f-vendor', Array.from(vendors).filter(Boolean).sort(), 'All Vendors');
    fillSelect('oh-f-eo', Array.from(eos).filter(Boolean).sort(), 'All TEs');
  }

  /* ----------------------------------------------------------------- render */
  var STATUS_LABEL = { Online: 'Online', Partial: 'Partial', Offline: 'Offline', NoData: 'No data' };
  function chip(st) { return '<span class="oh-chip oh-' + st.toLowerCase() + '">' + STATUS_LABEL[st] + '</span>'; }

  function ganttBar(segs, from, to, opts) {
    opts = opts || {};
    var span = to - from;
    if (span <= 0) return '';
    var slices = [];
    for (var i = 0; i < segs.length; i++) {
      var s = segs[i];
      if (s.e <= from) continue;
      if (s.s >= to) break;
      var a = Math.max(s.s, from), b = Math.min(s.e, to);
      if (b > a) slices.push([a, b, s.st]);
    }
    // Coalesce sub-pixel micro-segments on dense timelines so mobile DOM stays light
    if (slices.length > 48) {
      var minSpan = span * 0.004;
      var merged = [];
      for (var j = 0; j < slices.length; j++) {
        var cur = slices[j], prev = merged[merged.length - 1];
        if (prev && (prev[2] === cur[2] || (cur[1] - cur[0]) < minSpan)) {
          prev[1] = cur[1];
        } else {
          merged.push([cur[0], cur[1], cur[2]]);
        }
      }
      slices = merged;
    }
    var html = '';
    for (var k = 0; k < slices.length; k++) {
      var sl = slices[k], sa = sl[0], sb = sl[1], sst = sl[2];
      var l = ((sa - from) / span) * 100, w = ((sb - sa) / span) * 100;
      html += '<i class="oh-seg oh-' + sst.toLowerCase() + '" style="left:' + l.toFixed(2) + '%;width:' + Math.max(w, 0.2).toFixed(2) + '%" title="' +
        esc(STATUS_LABEL[sst] + ': ' + fmtWhen(sa) + ' → ' + (state.model && sb >= state.model.builtAt - 60000 ? 'now' : fmtWhen(sb)) + ' (' + fmtDur(sb - sa) + ')') + '"></i>';
    }
    // day separators / now marker
    if (opts.dayLines) {
      for (var t = addDays(dayStart(from), 1); t < to; t = addDays(t, 1)) {
        html += '<b class="oh-dayline" style="left:' + (((t - from) / span) * 100).toFixed(2) + '%"></b>';
      }
    }
    if (opts.dayEnd && opts.dayEnd > to) {
      // rest of today (future) shown empty
      return '<div class="oh-gantt' + (opts.cls ? ' ' + opts.cls : '') + '">' + rescale(html, span, opts.dayEnd - from) + '<b class="oh-now" style="left:' + (span / (opts.dayEnd - from) * 100).toFixed(2) + '%"></b></div>';
    }
    return '<div class="oh-gantt' + (opts.cls ? ' ' + opts.cls : '') + '">' + html + '</div>';
  }
  // re-express percentages when the bar represents a longer span than the data window
  function rescale(html, span, full) {
    var k = span / full;
    return html.replace(/(left|width):([\d.]+)%/g, function (_, p, v) { return p + ':' + (parseFloat(v) * k).toFixed(3) + '%'; });
  }

  function dayStrip(daily, days) {
    var n = days.length;
    var cells = daily.map(function (d, i) {
      var cov = d.Online + d.Partial + d.Offline;
      var tip = fmtDateY(days[i]) + ' — ' + (cov < 60000 ? 'no data' :
        'Online ' + fmtDur(d.Online) + ', Partial ' + fmtDur(d.Partial) + ', Offline ' + fmtDur(d.Offline) + (d.NoData > 60000 ? ', no data ' + fmtDur(d.NoData) : ''));
      return '<i class="oh-day oh-d-' + dayClass(d) + '" title="' + esc(tip) + '"></i>';
    }).join('');
    return '<div class="oh-days' + (n > 45 ? ' oh-days-dense' : '') + '" style="--n:' + n + '">' + cells + '</div>';
  }

  function timelineCell(r) {
    var w = state.window;
    if (state.period === 'today') {
      return ganttBar(r.ro.segs, w.from, w.to, { dayEnd: addDays(w.from, 1) });
    }
    if (state.period === '3d' || state.period === '7d') {
      return ganttBar(r.ro.segs, w.from, w.to, { dayLines: true, dayEnd: addDays(dayStart(w.to), 1) });
    }
    var days = state.days.length > 120 ? state.days.slice(-120) : state.days;
    return dayStrip(dailyStats(r.ro.segs, days), days);
  }

  function availBar(r) {
    var s = r.st;
    if (!s.covered) return '<span class="oh-muted">No data</span>';
    var on = s.Online / s.covered * 100, pa = s.Partial / s.covered * 100, of = s.Offline / s.covered * 100;
    return '<div class="oh-avail" title="Online ' + on.toFixed(1) + '% · Partial ' + pa.toFixed(1) + '% · Offline ' + of.toFixed(1) + '%' +
      (s.NoData ? ' · not covered ' + fmtDur(s.NoData) : '') + '"><div class="oh-avail-bar"><i class="oh-online" style="width:' + on + '%"></i><i class="oh-partial" style="width:' + pa + '%"></i><i class="oh-offline" style="width:' + of + '%"></i></div><span>' + on.toFixed(on >= 99.95 || on === 0 ? 0 : 1) + '%</span></div>';
  }

  function downSinceCell(r) {
    var sk = r.ro.streak;
    if (isDown(sk.status) || (sk.status === 'NoData' && isDown(sk.lastStatus))) {
      return '<div class="oh-since"><strong>' + (sk.openStart ? '≤ ' : '') + esc(fmtWhen(sk.downSince)) + '</strong>' +
        (sk.status === 'NoData' ? '<small>last seen ' + esc(fmtWhen(sk.lastSeen)) + '</small>' : (sk.statusSince > sk.downSince ? '<small>' + esc(sk.lastStatus) + ' since ' + esc(fmtWhen(sk.statusSince)) + '</small>' : '')) + '</div>';
    }
    if (sk.status === 'Online') {
      return sk.lastDownEnd ? '<div class="oh-since oh-up"><strong>Up since ' + esc(fmtWhen(sk.statusSince)) + '</strong><small>was down ' + esc(fmtDur(sk.lastDownEnd - sk.lastDownStart)) + '</small></div>'
        : '<div class="oh-since oh-up"><strong>No downtime</strong><small>in history</small></div>';
    }
    return '<span class="oh-muted">—</span>';
  }
  function downForCell(r) {
    if (!r.downFor) return r.now === 'Online' ? '<span class="oh-muted">Up</span>' : '<span class="oh-muted">—</span>';
    var d = r.downFor, cls = d >= 7 * D ? 'crit' : d >= 3 * D ? 'high' : d >= D ? 'med' : 'low';
    var days = Math.floor(d / D);
    return '<span class="oh-dur oh-dur-' + cls + '">' + (r.ro.streak.openStart ? '≥ ' : '') + esc(fmtDur(d)) + '</span>' +
      (days >= 1 ? '<small class="oh-dur-days">' + days + ' day' + (days > 1 ? 's' : '') + '</small>' : '');
  }

  function renderKPIs() {
    var el = $('oh-kpis');
    if (!el) return;
    var rows = state.rows, w = state.window;
    var tot = rows.length, off = 0, part = 0, d1 = 0, d7 = 0, rec = 0, inc = 0, on = 0, cov = 0, hadDown = 0;
    rows.forEach(function (r) {
      if (r.now === 'Offline') off++; else if (r.now === 'Partial') part++;
      if (isDown(r.now) && r.downFor >= D) d1++;
      if (isDown(r.now) && r.downFor >= 7 * D) d7++;
      if (r.recovered) rec++;
      if (r.st.down > 0) hadDown++;
      inc += r.st.incidents; on += r.st.Online; cov += r.st.covered;
    });
    var label = w.period.key === 'today' ? 'today' : 'in ' + w.period.label.toLowerCase();
    var tiles = [
      { k: 'Outlets tracked', v: tot, s: hadDown + ' had downtime ' + label, c: 'navy', f: '' },
      { k: 'Down now', v: off + part, s: off + ' offline · ' + part + ' partial', c: 'red', f: 'down' },
      { k: 'Down > 24 hours', v: d1, s: 'continuously, as of now', c: 'orange', f: 'gt1' },
      { k: 'Down > 7 days', v: d7, s: 'long-pending sites', c: 'crit', f: 'gt7' },
      { k: 'Recovered ' + label, v: rec, s: 'were down, online now', c: 'green', f: 'recovered' },
      { k: 'Online time ' + label, v: cov ? (on / cov * 100).toFixed(1) + '%' : '—', s: inc + ' down incident' + (inc === 1 ? '' : 's'), c: 'blue', f: '' }
    ];
    el.innerHTML = tiles.map(function (t) {
      return '<button type="button" class="oh-kpi oh-kpi-' + t.c + '"' + (t.f ? ' data-quick="' + t.f + '"' : ' disabled') + '><span class="oh-kpi-k">' + esc(t.k) + '</span><span class="oh-kpi-v">' + esc(t.v) + '</span><span class="oh-kpi-s">' + esc(t.s) + '</span></button>';
    }).join('');
  }

  function renderChart() {
    var el = $('oh-chart');
    if (!el) return;
    var w = state.window, rows = state.rows, now = state.model.builtAt;
    var cols = [], mode;
    if (w.period.key === 'today' || w.period.key === '3d' || w.period.key === '7d') {
      mode = 'sample';
      var step = w.period.key === 'today' ? H : w.period.key === '3d' ? 3 * H : 6 * H;
      var end = addDays(dayStart(now), 1);
      var sampleT = [];
      for (var t = w.from; t < end; t += step) {
        var at = Math.min(t + step, now), future = t > now;
        var d = new Date(t);
        cols.push({
          label: w.period.key === 'today' ? (d.getHours() % 3 === 0 ? ((d.getHours() + 11) % 12 + 1) + (d.getHours() >= 12 ? 'p' : 'a') : '')
            : (d.getHours() === 0 ? fmtDate(t) : ''),
          off: 0, part: 0, on: 0, future: future, tip: '',
          baseTip: (w.period.key === 'today' ? fmtTime(t) + '–' + fmtTime(t + step) : fmtDate(t) + ' ' + fmtTime(t) + '–' + fmtTime(t + step))
        });
        sampleT.push(future ? -1 : at - 1);
      }
      // Single forward scan per RO instead of O(cols * log(segs)) binary searches
      for (var ri = 0; ri < rows.length; ri++) {
        var segs = rows[ri].ro.segs, sLen = segs.length, sIdx = 0;
        for (var ci = 0; ci < sampleT.length; ci++) {
          var targetT = sampleT[ci];
          if (targetT < 0) continue;
          while (sIdx < sLen && segs[sIdx].e <= targetT) sIdx++;
          if (sIdx < sLen && segs[sIdx].s <= targetT) {
            var st = segs[sIdx].st;
            if (st === 'Offline') cols[ci].off++;
            else if (st === 'Partial') cols[ci].part++;
            else if (st === 'Online') cols[ci].on++;
          }
        }
      }
      for (var cIdx = 0; cIdx < cols.length; cIdx++) {
        var cc = cols[cIdx];
        cc.tip = cc.baseTip + (cc.future ? ' (not yet)' : ': ' + cc.off + ' offline, ' + cc.part + ' partial, ' + cc.on + ' online');
      }
    } else {
      mode = 'daily';
      var days = state.days.length > 120 ? state.days.slice(-120) : state.days;
      var dn = days.length;
      var dayEnds = new Array(dn), offA = new Int32Array(dn), partA = new Int32Array(dn), onA = new Int32Array(dn);
      for (var di = 0; di < dn; di++) dayEnds[di] = addDays(days[di], 1);
      // Zero-allocation per-day count directly from segments
      for (var rj = 0; rj < rows.length; rj++) {
        var rSegs = rows[rj].ro.segs;
        var idx = 0;
        var dOn = new Float64Array(dn), dPart = new Float64Array(dn), dOff = new Float64Array(dn);
        for (var si = 0; si < rSegs.length; si++) {
          var seg = rSegs[si];
          if (seg.st === 'NoData') continue;
          while (idx < dn - 1 && dayEnds[idx] <= seg.s) idx++;
          for (var k = idx; k < dn; k++) {
            var ds = days[k], de = dayEnds[k];
            if (ds >= seg.e) break;
            var a = seg.s > ds ? seg.s : ds, b = seg.e < de ? seg.e : de;
            if (b > a) {
              var dur = b - a;
              if (seg.st === 'Online') dOn[k] += dur;
              else if (seg.st === 'Partial') dPart[k] += dur;
              else if (seg.st === 'Offline') dOff[k] += dur;
            }
          }
        }
        for (var k2 = 0; k2 < dn; k2++) {
          var cov = dOn[k2] + dPart[k2] + dOff[k2];
          if (cov < 60000) continue;
          var down = dPart[k2] + dOff[k2];
          if (down < 60000) onA[k2]++;
          else if (dOff[k2] / cov >= 0.5) offA[k2]++;
          else partA[k2]++;
        }
      }
      for (var dIdx = 0; dIdx < dn; dIdx++) {
        var dStart = days[dIdx];
        cols.push({
          off: offA[dIdx], part: partA[dIdx], on: onA[dIdx],
          label: (dn <= 31 ? (dIdx % 5 === 0) : (new Date(dStart).getDate() === 1)) ? fmtDate(dStart) : '',
          tip: fmtDateY(dStart) + ': ' + offA[dIdx] + ' mostly offline, ' + partA[dIdx] + ' with downtime, ' + onA[dIdx] + ' fully online'
        });
      }
    }
    var max = 1;
    cols.forEach(function (c) { max = Math.max(max, c.off + c.part); });
    var title = mode === 'sample'
      ? (w.period.key === 'today' ? 'Sites down through the day (hour by hour, morning to night)' : 'Sites down over the last ' + w.period.label.toLowerCase())
      : 'Sites with downtime per day';
    el.innerHTML = '<div class="oh-chart-head"><h4>' + esc(title) + '</h4><div class="oh-legend"><span><i class="oh-offline"></i>' + (mode === 'daily' ? 'Mostly offline' : 'Offline') + '</span><span><i class="oh-partial"></i>' + (mode === 'daily' ? 'Some downtime' : 'Partial') + '</span><span class="oh-muted">peak ' + max + ' sites</span></div></div>' +
      '<div class="oh-cols" style="--n:' + cols.length + '">' + cols.map(function (c) {
        var ho = (c.off / max) * 100, hp = (c.part / max) * 100;
        return '<div class="oh-col' + (c.future ? ' oh-future' : '') + '" title="' + esc(c.tip) + '"><div class="oh-col-stack"><i class="oh-partial" style="height:' + hp + '%"></i><i class="oh-offline" style="height:' + ho + '%"></i></div><span>' + esc(c.label) + '</span></div>';
      }).join('') + '</div>';
  }

  function renderTable() {
    var tbody = $('oh-tbody');
    if (!tbody) return;
    var list = state.filtered;
    var periodLabel = state.window.period.label;
    var thTl = $('oh-th-timeline');
    if (thTl) thTl.textContent = state.period === 'today' ? 'Today 12 AM → 12 AM' : state.period === '3d' || state.period === '7d' ? 'Timeline (' + periodLabel + ')' : 'Day by day (' + (state.days.length > 120 ? 'last 120 days' : periodLabel) + ')';
    document.querySelectorAll('#oh-table th[data-sort]').forEach(function (th) {
      th.classList.remove('sort-asc', 'sort-desc');
      if (th.dataset.sort === state.sort.field) th.classList.add(state.sort.asc ? 'sort-asc' : 'sort-desc');
    });

    if (!state.rows.length) {
      tbody.innerHTML = '<tr><td colspan="11" class="oh-empty">No outlet data yet. Sync the Google Sheet or upload the uptime file — every sync is saved and builds this history.</td></tr>';
      $('oh-more').hidden = true;
      return;
    }
    if (!list.length) {
      tbody.innerHTML = '<tr><td colspan="11" class="oh-empty">No outlets match these filters for ' + esc(periodLabel.toLowerCase()) + '.</td></tr>';
      $('oh-more').hidden = true;
      return;
    }
    var slice = list.slice(0, state.shown);
    tbody.innerHTML = slice.map(function (r) {
      var i = r.info;
      return '<tr data-roid="' + esc(i.roid) + '" title="Click for full history" tabindex="0" class="oh-row' + (isDown(r.now) ? ' oh-row-down' : '') + '">' +
        '<td class="oh-id">' + esc(i.roid) + '</td>' +
        '<td class="oh-name" title="' + esc(i.name + ' — ' + i.area + ' · ' + i.vendor + ' · TE ' + i.eo) + '"><span>' + esc(i.name) + '</span><small>' + esc(i.area) + ' · ' + esc(i.vendor) + ' · ' + esc(i.eo) + '</small></td>' +
        '<td>' + chip(r.now) + '</td>' +
        '<td>' + downSinceCell(r) + '</td>' +
        '<td class="oh-num">' + downForCell(r) + '</td>' +
        '<td>' + availBar(r) + '</td>' +
        '<td class="oh-num">' + (r.st.Offline ? '<b class="oh-t-off">' + hrs(r.st.Offline) + '</b>' : '<span class="oh-muted">0</span>') + '</td>' +
        '<td class="oh-num">' + (r.st.Partial ? '<b class="oh-t-part">' + hrs(r.st.Partial) + '</b>' : '<span class="oh-muted">0</span>') + '</td>' +
        '<td class="oh-num">' + (r.st.incidents || '<span class="oh-muted">0</span>') + '</td>' +
        '<td class="oh-num">' + (state.period === 'today' ? (r.daysDown ? 'Yes' : '<span class="oh-muted">No</span>') : r.daysDown + '<small class="oh-muted"> / ' + r.daysSeen + '</small>') + '</td>' +
        '<td class="oh-tl">' + timelineCell(r) + '</td>' +
        '</tr>';
    }).join('');
    var more = $('oh-more');
    var step = pageSize();
    if (list.length > state.shown) {
      more.hidden = false;
      more.textContent = 'Show ' + Math.min(step, list.length - state.shown) + ' more (' + (list.length - state.shown) + ' remaining)';
    } else more.hidden = true;
  }

  function renderMeta() {
    var el = $('oh-meta');
    if (!el) return;
    var m = state.model;
    if (!m) { el.textContent = ''; return; }
    var cnt = $('oh-count');
    if (cnt) cnt.innerHTML = state.filtered.length + ' of ' + state.rows.length + ' outlets';
    var parts = [];
    parts.push('basis: <b>' + esc(BASIS_LABEL[state.basis]) + '</b>');
    parts.push('<b>' + m.snapshots + '</b> saved readings' + (m.firstT ? ' since <b>' + esc(fmtDateY(m.firstT)) + '</b>' : ''));
    if (m.liveT) parts.push('live data as of <b>' + esc(fmtWhen(m.liveT)) + '</b>');
    var w = state.window;
    if (m.firstT && w.period.key !== 'all' && m.firstT > w.from + D) parts.push('<span class="oh-warn">history starts ' + esc(fmtDate(m.firstT)) + ', so ' + esc(w.period.label) + ' is partly empty</span>');
    if (window.CloudSync && CloudSync.historyStatus()) parts.push(esc(CloudSync.historyStatus()));
    el.innerHTML = parts.join(' · ') + ' <button type="button" class="oh-linkbtn" id="oh-howto">How is this tracked?</button>';
  }

  function syncBasisButtons() {
    document.querySelectorAll('#oh-basis button').forEach(function (b) {
      var on = b.dataset.basis === state.basis;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  function renderAll() {
    if (!state.model) return;
    computeRows();
    populateFilters();
    applyFilters();
    renderKPIs();
    renderChart();
    renderTable();
    renderMeta();
    document.querySelectorAll('#oh-periods button').forEach(function (b) {
      var on = b.dataset.period === state.period;
      b.classList.toggle('is-on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    syncBasisButtons();
  }
  function rerenderList() { state.shown = pageSize(); applyFilters(); renderTable(); renderMeta(); }

  /* ----------------------------------------------------------------- detail */
  function openDetail(roid) {
    var ro = state.model && state.model.ros.get(String(roid));
    if (!ro) return;
    var modal = $('oh-modal'), body = $('oh-modal-body');
    if (!modal || !body) return;
    var i = ro.info, sk = ro.streak, now = state.model.builtAt;

    var head = '<div class="oh-d-head"><div><span class="oh-d-id">RO ' + esc(i.roid) + '</span><h3 id="oh-modal-title">' + esc(i.name) + '</h3>' +
      '<p>' + [i.area, i.vendor, 'TE: ' + i.eo, 'MST: ' + i.mst, i.tech].filter(function (x) { return x && x.indexOf('Unmapped') === -1; }).map(esc).join(' · ') + '</p></div>' +
      '<div class="oh-d-now">' + chip(sk.status) + '<span class="oh-basis-tag">' + esc(BASIS_LABEL[state.basis]) + '</span><div>' +
      (isDown(sk.status) || (sk.status === 'NoData' && isDown(sk.lastStatus))
        ? '<strong class="oh-t-off">Down for ' + (sk.openStart ? '≥ ' : '') + esc(fmtDur(sk.downFor)) + '</strong><small>since ' + esc(fmtWhen(sk.downSince)) + (sk.openStart ? ' (start of saved history)' : '') + '</small>'
        : sk.status === 'Online' ? '<strong class="oh-t-on">Online for ' + esc(fmtDur(sk.upFor)) + '</strong><small>since ' + esc(fmtWhen(sk.statusSince)) + (sk.lastDownEnd ? ' · last down ' + esc(fmtWhen(sk.lastDownStart)) + ' for ' + esc(fmtDur(sk.lastDownEnd - sk.lastDownStart)) : '') + '</small>'
          : '<strong>No recent reading</strong><small>' + (sk.lastSeen ? 'last seen ' + esc(fmtWhen(sk.lastSeen)) : 'not in saved history') + '</small>') +
      '</div></div></div>';

    // period summary
    var ptab = '<table class="oh-d-table"><thead><tr><th>Period</th><th>Online</th><th>Partial</th><th>Offline</th><th>Downtime</th><th>Incidents</th><th>Days down</th><th>Covered</th></tr></thead><tbody>' +
      PERIODS.map(function (p) {
        var w = periodWindow(p.key, state.model);
        var s = windowStats(ro.segs, w.from, w.to);
        var days = daysIn(w.from, w.to), daily = dailyStats(ro.segs, days), dd = 0, seen = 0;
        daily.forEach(function (d) { if (d.Online + d.Partial + d.Offline >= 60000) seen++; if (d.Partial + d.Offline >= 60000) dd++; });
        var span = w.to - w.from;
        return '<tr' + (p.key === state.period ? ' class="is-on"' : '') + '><th>' + esc(p.label) + '</th>' +
          '<td>' + (s.covered ? '<b class="oh-t-on">' + pct(s.Online, s.covered) + '%</b>' : '—') + '</td>' +
          '<td>' + (s.Partial ? fmtDur(s.Partial) : '0') + '</td>' +
          '<td>' + (s.Offline ? '<b class="oh-t-off">' + fmtDur(s.Offline) + '</b>' : '0') + '</td>' +
          '<td>' + (s.down ? fmtDur(s.down) : '0') + '</td>' +
          '<td>' + s.incidents + '</td>' +
          '<td>' + dd + ' / ' + seen + '</td>' +
          '<td>' + (span ? Math.round(s.covered / span * 100) : 0) + '%</td></tr>';
      }).join('') + '</tbody></table>';

    // last 7 days, each morning → night
    var t0 = dayStart(now), ticks = '';
    for (var h = 0; h <= 24; h += 3) ticks += '<span style="left:' + (h / 24 * 100) + '%">' + (h === 24 ? '12a' : ((h + 11) % 12 + 1) + (h >= 12 && h < 24 ? 'p' : 'a')) + '</span>';
    var dayRows = '';
    for (var k = 0; k < 7; k++) {
      var ds = addDays(t0, -k), de = addDays(ds, 1);
      var s7 = windowStats(ro.segs, ds, Math.min(de, now));
      dayRows += '<div class="oh-d-dayrow"><label>' + (k === 0 ? 'Today' : k === 1 ? 'Yesterday' : esc(fmtDate(ds))) + '</label>' +
        ganttBar(ro.segs, ds, Math.min(de, now), k === 0 ? { dayEnd: de } : {}) +
        '<em>' + (s7.covered ? (s7.down ? '<b class="oh-t-off">' + fmtDur(s7.down) + ' down</b>' : '<b class="oh-t-on">all online</b>') : '<span class="oh-muted">no data</span>') + '</em></div>';
    }
    var days7 = '<div class="oh-d-sec"><h4>Morning to night — last 7 days</h4><div class="oh-d-ticks">' + ticks + '</div>' + dayRows + '</div>';

    // day strip, last 90 days (or all history)
    var stripFrom = state.model.firstT ? Math.max(dayStart(state.model.firstT), addDays(t0, -89)) : addDays(t0, -89);
    var sdays = daysIn(stripFrom, now);
    var strip = '<div class="oh-d-sec"><h4>Day by day — ' + esc(fmtDate(stripFrom)) + ' to today</h4>' + dayStrip(dailyStats(ro.segs, sdays), sdays) +
      '<div class="oh-legend oh-legend-days"><span><i class="oh-d-on"></i>All online</span><span><i class="oh-d-brief"></i>Short downtime</span><span><i class="oh-d-part"></i>Mostly partial</span><span><i class="oh-d-off"></i>Mostly offline</span><span><i class="oh-d-nd"></i>No data</span></div></div>';

    // change log: real status changes only (No-data gaps are noted, not listed)
    var runs = [];
    ro.segs.forEach(function (sg) {
      if (sg.st === 'NoData') { if (runs.length) runs[runs.length - 1].gap += sg.e - sg.s; return; }
      var last = runs[runs.length - 1];
      if (last && last.st === sg.st) { last.e = sg.e; return; }
      runs.push({ st: sg.st, s: sg.s, e: sg.e, gap: 0, from: last ? last.st : null, afterGap: !!(last && sg.s > last.e), prevEnd: last ? last.e : null });
    });
    var events = runs.slice().reverse();
    var lastSeg = ro.segs[ro.segs.length - 1];
    var log = '<div class="oh-d-sec"><h4>Status changes (' + Math.max(0, runs.length - 1) + ')</h4>' + (events.length ? '<ol class="oh-log">' + events.slice(0, 300).map(function (e, idx) {
      var ongoing = idx === 0 && lastSeg && lastSeg.st !== 'NoData';
      var note = e.afterGap ? '<small>changed between ' + esc(fmtWhen(e.prevEnd)) + ' and ' + esc(fmtTime(e.s)) + ' (no readings)</small>' : '';
      return '<li class="oh-log-' + e.st.toLowerCase() + '"><time>' + esc(fmtWhen(e.s)) + '</time><span>' + (e.from ? chip(e.from) + ' → ' : 'First reading: ') + chip(e.st) + note + '</span><em>' + (ongoing ? 'ongoing, ' : '') + esc(fmtDur(e.e - e.s)) + (e.gap > H ? ' <span class="oh-muted">(' + esc(fmtDur(e.gap)) + ' no data)</span>' : '') + '</em></li>';
    }).join('') + '</ol>' + (events.length > 300 ? '<p class="oh-muted">Showing latest 300.</p>' : '') : '<p class="oh-muted">No saved readings for this outlet yet.</p>') + '</div>';

    body.innerHTML = head + '<div class="oh-d-sec"><h4>Summary by period</h4><div class="oh-d-tablewrap">' + ptab + '</div></div>' + days7 + strip + log;
    modal.style.display = 'flex';
    modal.dataset.roid = i.roid;
    document.body.classList.add('oh-modal-open');
    var close = $('oh-modal-close');
    if (close) close.focus();
  }
  function closeDetail() {
    var modal = $('oh-modal');
    if (modal) modal.style.display = 'none';
    document.body.classList.remove('oh-modal-open');
  }

  function showHowTo() {
    var modal = $('oh-modal'), body = $('oh-modal-body');
    if (!modal || !body) return;
    var m = state.model || { sources: {} };
    body.innerHTML = '<div class="oh-d-head"><div><h3 id="oh-modal-title">How Outlet History is tracked</h3></div></div><div class="oh-d-sec oh-howto">' +
      '<p>Each time the dashboard syncs the Google Sheet and the outlet data has changed, a reading of every outlet\'s status (Online / Partial / Offline) is saved on this device. Excel uploads, 10:00 PM EOD captures and the shared HistoryArchive tab are added too.</p>' +
      '<ul><li><b>Equipment vs 2 Slot Uptime:</b> Switch anytime with the toggle at the top. <b>Equipment</b> derives status from online vs onboarded MPD + ATG unit counts; <b>2 Slot Uptime</b> uses Column V (RO\'s Online) with 2-slot telemetry fallback.</li>' +
      '<li><b>' + (m.sources.sync || 0) + '</b> sync / upload readings, <b>' + (m.sources.capture || 0) + '</b> EOD captures, <b>' + (m.sources.archive || 0) + '</b> archive readings.</li>' +
      '<li>A status is carried forward until the next reading — up to 6 hours, or up to 72 hours when the readings on both sides agree. Longer gaps show grey as <i>No data</i> and are left out of the percentages.</li>' +
      '<li><b>Down since</b> = start of the current continuous Partial/Offline run (No-data gaps that are down on both sides are bridged). <b>≤ / ≥</b> means the outlet was already down at the first saved reading, so the real figure is at least that long.</li>' +
      '<li><b>Incidents</b> = times an outlet went from Online to Partial/Offline. <b>Days down</b> = days with at least one minute of downtime, out of days with data.</li></ul>' +
      '<p>All readings are also kept in Google Drive (folder <b>BPCL Uptime History</b>). The backend reads the uptime Google Sheet every 10 minutes, even when nobody has the dashboard open, and every dashboard downloads the same shared history — so every user sees the same record.</p></div>';
    modal.style.display = 'flex';
    document.body.classList.add('oh-modal-open');
  }

  /* ----------------------------------------------------------------- export */
  function exportCSV() {
    var w = state.window;
    if (!w) return;
    var head = ['RO ID', 'RO Name', 'Sales Area', 'Vendor', 'TE', 'SO', 'MST', 'Status Basis', 'Status Now', 'Down Since', 'Down For (hours)', 'Down For',
      'Period', 'Online %', 'Partial Hours', 'Offline Hours', 'Downtime Hours', 'Incidents', 'Days Down', 'Days With Data', 'Last Down Ended'];
    var lines = [head];
    state.filtered.forEach(function (r) {
      var i = r.info, sk = r.ro.streak;
      lines.push([i.roid, i.name, i.area, i.vendor, i.eo, i.so, i.mst, BASIS_LABEL[state.basis], STATUS_LABEL[r.now],
        sk.downSince && (isDown(sk.status) || isDown(sk.lastStatus)) ? (sk.openStart ? '<= ' : '') + fmtDateY(sk.downSince) + ' ' + fmtTime(sk.downSince) : '',
        r.downFor ? (r.downFor / H).toFixed(1) : '0', r.downFor ? fmtDur(r.downFor) : '',
        w.period.label, r.avail == null ? '' : (r.avail * 100).toFixed(1),
        (r.st.Partial / H).toFixed(2), (r.st.Offline / H).toFixed(2), (r.st.down / H).toFixed(2), r.st.incidents, r.daysDown, r.daysSeen,
        sk.lastDownEnd ? fmtDateY(sk.lastDownEnd) + ' ' + fmtTime(sk.lastDownEnd) : '']);
    });
    var csv = lines.map(function (row) {
      return row.map(function (v) { var s = String(v == null ? '' : v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }).join(',');
    }).join('\r\n');
    var blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' });
    var a = document.createElement('a');
    var d = new Date();
    a.href = URL.createObjectURL(blob);
    a.download = 'Outlet_History_' + (state.basis === 'equipment' ? 'Equipment_' : '2Slot_') + w.period.label.replace(/\s+/g, '_') + '_' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '.csv';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    if (window.showToast) showToast('Exported ' + state.filtered.length + ' outlets (' + w.period.label + ')', 'success');
  }

  /* ------------------------------------------------------------ public / wiring */
  async function refresh(force) {
    if (state.building) return state.building;
    var loading = $('oh-loading');
    if (loading) loading.hidden = false;
    state.building = (async function () {
      try {
        await nextTick();
        if (force || state.dirty || !state.model) {
          state.model = await buildModel(state.basis);
          state.dirty = false;
        } else if (state.model.basis !== state.basis) {
          rebuildModelForBasis(state.model, state.basis);
        }
        await nextTick();
        if (state.model) renderAll();
      } catch (e) {
        console.error('[OutletHistory]', e);
        if (window.showToast) showToast('Outlet History could not be built: ' + e.message, 'error');
      } finally {
        if (loading) loading.hidden = true;
        state.building = null;
      }
    })();
    return state.building;
  }
  function setBasis(b) {
    if (b !== 'equipment' && b !== 'twoslot') return;
    if (b === state.basis && state.model && state.model.basis === b && !state.dirty) return;
    state.basis = b;
    state.shown = pageSize();
    savePrefs();
    syncBasisButtons();
    if (state.model && !state.dirty && !state.building) {
      rebuildModelForBasis(state.model, b);
      renderAll();
      return Promise.resolve();
    }
    if (state.building) return state.building.then(function () { return refresh(false); });
    return refresh(false);
  }
  function isOpen() { var p = $('tab-outlet-history'); return !!(p && p.classList.contains('active')); }

  var dataTimer = null;
  window.onOutletHistoryDataUpdated = function () {
    state.dirty = true;
    if (!isOpen()) {
      // Free heavy model memory while Outlet History is hidden
      state.model = null;
      return;
    }
    clearTimeout(dataTimer);
    // the sync saves its history reading right after the screens refresh — wait for it
    dataTimer = setTimeout(function () { if (window.DB && DB.invalidate) DB.invalidate(); refresh(true); }, 1500);
  };
  window.renderOutletHistory = function () { return refresh(false); };
  window.OutletHistory = { refresh: refresh, open: openDetail, statusOf: statusOf, setBasis: setBasis, buildSegments: buildSegments, streakOf: streakOf, windowStats: windowStats };

  function init() {
    var panel = $('tab-outlet-history');
    if (!panel) return;
    ['oh-f-area', 'oh-f-vendor', 'oh-f-eo', 'oh-f-now', 'oh-f-downfor'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      if (window.MS && MS.enhance) MS.enhance(el);
      el.addEventListener('change', rerenderList);
    });
    var show = $('oh-f-show');
    if (show) show.addEventListener('change', rerenderList);
    var search = $('oh-search'), st;
    if (search) search.addEventListener('input', function () { clearTimeout(st); st = setTimeout(rerenderList, 180); });

    $('oh-periods').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-period]');
      if (!b || b.dataset.period === state.period) return;
      state.period = b.dataset.period;
      state.shown = pageSize();
      savePrefs();
      renderAll();
    });
    syncBasisButtons();
    var basisEl = $('oh-basis');
    if (basisEl) {
      basisEl.addEventListener('click', function (e) {
        var b = e.target.closest('button[data-basis]');
        if (!b) return;
        setBasis(b.dataset.basis);
      });
    }
    $('oh-kpis').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-quick]');
      if (!b) return;
      var q = b.dataset.quick, showEl = $('oh-f-show');
      ['oh-f-now', 'oh-f-downfor'].forEach(function (id) { var el = $(id); if (el) { if (window.MS) MS.set(el, []); else el.value = ''; } });
      if (q === 'down') showEl.value = 'down';
      else if (q === 'recovered') showEl.value = 'recovered';
      else if (q === 'gt1') { showEl.value = 'down'; if (window.MS) MS.set($('oh-f-downfor'), ['1to3', '3to7', '7to30', 'gt30']); }
      else if (q === 'gt7') { showEl.value = 'down'; if (window.MS) MS.set($('oh-f-downfor'), ['7to30', 'gt30']); }
      state.sort = { field: 'downFor', asc: false };
      rerenderList();
      var tbl = $('oh-table');
      if (tbl) tbl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    $('oh-table').querySelector('thead').addEventListener('click', function (e) {
      var th = e.target.closest('th[data-sort]');
      if (!th) return;
      var f = th.dataset.sort;
      if (state.sort.field === f) state.sort.asc = !state.sort.asc;
      else state.sort = { field: f, asc: ['roid', 'name', 'area', 'vendor', 'eo', 'avail'].indexOf(f) !== -1 };
      rerenderList();
    });
    $('oh-tbody').addEventListener('click', function (e) {
      var tr = e.target.closest('tr[data-roid]');
      if (tr) openDetail(tr.dataset.roid);
    });
    $('oh-tbody').addEventListener('keydown', function (e) {
      if (e.key !== 'Enter') return;
      var tr = e.target.closest('tr[data-roid]');
      if (tr) openDetail(tr.dataset.roid);
    });
    $('oh-more').addEventListener('click', function () { state.shown += pageSize(); renderTable(); });
    $('oh-export').addEventListener('click', exportCSV);
    $('oh-refresh').addEventListener('click', function () { if (window.DB && DB.invalidate) DB.invalidate(); refresh(true); });
    $('oh-reset').addEventListener('click', function () {
      ['oh-f-area', 'oh-f-vendor', 'oh-f-eo', 'oh-f-now', 'oh-f-downfor'].forEach(function (id) { var el = $(id); if (el) { if (window.MS) MS.set(el, []); else el.value = ''; } });
      $('oh-f-show').value = 'downtime';
      $('oh-search').value = '';
      state.sort = { field: 'downFor', asc: false };
      rerenderList();
    });
    $('oh-meta').addEventListener('click', function (e) { if (e.target.id === 'oh-howto') showHowTo(); });

    var modal = $('oh-modal');
    $('oh-modal-close').addEventListener('click', closeDetail);
    modal.addEventListener('click', function (e) { if (e.target === modal) closeDetail(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && modal.style.display === 'flex') closeDetail(); });

    // keep "now" moving while the page is open
    setInterval(function () { if (isOpen() && !document.hidden) { state.dirty = true; refresh(); } }, 5 * 60000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
