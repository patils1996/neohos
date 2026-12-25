/*! Copyright (c) 2026 the copyright owner(s) of this project. All rights reserved. See LICENSE. */
/* ==========================================================================
   history_core.js — compressed all-India uptime history on this device
   --------------------------------------------------------------------------
   The complete history (every outlet in India, every hourly reading) lives in
   the cloud as one small file per day. This device keeps the same files
   compressed and split by territory:

     recs   one small entry per reading: time, totals, totals per territory
     packs  one entry per day (or per uploaded file): list of territories
     parts  'pack|territory' → compressed readings of that territory only
     files  uploaded Excel files

   A screen that shows Belgaum opens only the Belgaum parts. Trend charts use
   the ready totals and open no parts at all. Nothing ever loads the readings
   of all outlets for all days together.

   Runs inside history_worker.js (background). The page also loads this file
   for reading, and for writing when a worker is not available.
   ========================================================================== */
(function (root) {
  'use strict';

  var NAME = 'bpcl_history_v3', LEGACY = 'automation_monitoring_db';
  var F = 9; // totals per territory: outlets, fully, partial, offline, onbMPD, onlMPD, onbTank, onlTank, autoRSP
  var NEAR = 120000, SAME_DAY = 6 * 3600000;

  /* ------------------------------------------------------------ IndexedDB */
  function P(req) { return new Promise(function (ok, no) { req.onsuccess = function () { ok(req.result); }; req.onerror = function () { no(req.error); }; }); }
  function done(tx) {
    return new Promise(function (ok, no) {
      tx.oncomplete = function () { ok(); };
      tx.onerror = function () { no(tx.error); };
      tx.onabort = function () { no(tx.error || new Error('Storage write aborted')); };
    });
  }
  var opening = null;
  function open() {
    if (opening) return opening;
    opening = new Promise(function (ok, no) {
      var r = indexedDB.open(NAME, 1);
      r.onupgradeneeded = function () {
        var db = r.result;
        db.createObjectStore('recs', { keyPath: 'id' }).createIndex('date', 'date');
        db.createObjectStore('packs', { keyPath: 'pack' });
        db.createObjectStore('parts');
        db.createObjectStore('files');
      };
      r.onsuccess = function () {
        r.result.onversionchange = function () { r.result.close(); opening = null; };
        r.result.onclose = function () { opening = null; };
        ok(r.result);
      };
      r.onerror = function () { opening = null; no(r.error); };
    });
    return opening;
  }

  /* ----------------------------------------------------------- compression */
  var canGz = typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined';
  async function pack(obj) {
    var s = JSON.stringify(obj);
    if (!canGz) return s;
    return new Uint8Array(await new Response(new Blob([s]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer());
  }
  async function unpack(v) {
    if (v == null) return null;
    if (typeof v === 'string') return JSON.parse(v);
    return JSON.parse(await new Response(new Blob([v]).stream().pipeThrough(new DecompressionStream('gzip'))).text());
  }
  async function gunzipB64(b64) {
    var bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
  }

  /* --------------------------------------------------------------- helpers */
  function two(n) { return String(n).padStart(2, '0'); }
  function hhmm(t) { var d = new Date(t); return two(d.getHours()) + ':' + two(d.getMinutes()); }
  function terrName(t) { t = t == null ? '' : String(t).trim(); return t === 'Unmapped' ? '' : t; }
  function effTime(r) { var t = +r.timestamp, da = +r.dataAt; return (da && da <= t && t - da <= SAME_DAY) ? da : t; }
  function add(a, o, onbM, onlM, onbT, onlT, rsp, sign) {
    onbM = +onbM || 0; onlM = +onlM || 0; onbT = +onbT || 0; onlT = +onlT || 0;
    var onb = onbM + onbT, onl = onlM + onlT;
    a[o] += sign;
    a[o + ((onb > 0 && onl > 0) ? (onl >= onb ? 1 : 2) : 3)] += sign;
    a[o + 4] += sign * onbM; a[o + 5] += sign * onlM; a[o + 6] += sign * onbT; a[o + 7] += sign * onlT;
    if (rsp) a[o + 8] += sign;
  }
  /** Totals of the chosen territories (indexes), or of all when idx is null. */
  function metrics(agg, idx) {
    var m = [0, 0, 0, 0, 0, 0, 0, 0, 0], n = agg.length / F;
    for (var k = 0, c = idx ? idx.length : n; k < c; k++) {
      var o = (idx ? idx[k] : k) * F;
      for (var j = 0; j < F; j++) m[j] += agg[o + j];
    }
    return {
      totalROs: m[0], fullyOnline: m[1], partiallyOnline: m[2], offline: m[3],
      uptime: (m[4] + m[6]) ? (m[5] + m[7]) / (m[4] + m[6]) : 0,
      mpdUptime: m[4] ? m[5] / m[4] : 0,
      tankUptime: m[6] ? m[7] / m[6] : 0,
      autoRspPct: m[0] ? m[8] / m[0] : 0
    };
  }
  var SRC_LABEL = { server: 'Cloud history (Google Sheet)', sync: 'Cloud history (dashboard sync)', upload: 'Cloud history (uploaded file)', capture: 'Cloud history (10 PM capture)' };

  /* ---------------------------------------- cloud day file → territory parts */
  function splitDay(date, data) {
    var meta = data.meta || {}, readings = data.readings || [];
    var names = [], at = {}, terrOf = {};
    function ti(id) {
      var i = terrOf[id];
      if (i !== undefined) return i;
      var t = terrName(meta[id] && meta[id][3]);
      i = at[t];
      if (i === undefined) { i = at[t] = names.length; names.push(t); }
      return (terrOf[id] = i);
    }
    Object.keys(meta).forEach(ti);
    readings.forEach(function (rd) { (rd.f || rd.d || []).forEach(function (r) { ti(r[0]); }); });

    var T = names.length;
    var parts = names.map(function () { return { meta: {}, snaps: [] }; });
    Object.keys(meta).forEach(function (id) { var m = meta[id]; parts[terrOf[id]].meta[id] = [m[0], m[1], m[2]]; });

    var state = {}, cur = new Float64Array(T * F), snaps = [];
    readings.forEach(function (rd) {
      var i, by;
      if (rd.f) {
        state = {}; cur = new Float64Array(T * F);
        by = names.map(function () { return []; });
        rd.f.forEach(function (r) {
          var k = ti(r[0]);
          if (state[r[0]]) { var p = state[r[0]]; add(cur, k * F, p[1], p[2], p[3], p[4], p[6], -1); }
          state[r[0]] = r; by[k].push(r);
          add(cur, k * F, r[1], r[2], r[3], r[4], r[6], 1);
        });
        for (i = 0; i < T; i++) parts[i].snaps.push({ f: by[i] });
      } else {
        by = names.map(function () { return 0; });
        (rd.d || []).forEach(function (r) {
          var k = ti(r[0]), p = state[r[0]];
          if (p) add(cur, k * F, p[1], p[2], p[3], p[4], p[6], -1);
          state[r[0]] = r;
          add(cur, k * F, r[1], r[2], r[3], r[4], r[6], 1);
          if (!by[k]) by[k] = {};
          (by[k].d = by[k].d || []).push(r);
        });
        (rd.x || []).forEach(function (id) {
          var p = state[id];
          if (!p) return;
          var k = ti(id);
          add(cur, k * F, p[1], p[2], p[3], p[4], p[6], -1);
          delete state[id];
          if (!by[k]) by[k] = {};
          (by[k].x = by[k].x || []).push(id);
        });
        for (i = 0; i < T; i++) parts[i].snaps.push(by[i]);
      }
      snaps.push({ t: rd.t, src: rd.src, agg: new Float32Array(cur) });
    });
    return { terrs: names, parts: parts, snaps: snaps };
  }

  async function writeDay(date, upd, data) {
    var db = await open(), key = 'D' + date;
    var s = splitDay(date, data);
    var gz = [];
    for (var i = 0; i < s.parts.length; i++) gz.push(await pack(s.parts[i]));
    var old = await P(db.transaction('packs').objectStore('packs').get(key));

    var tx = db.transaction(['recs', 'packs', 'parts', 'files'], 'readwrite');
    var recs = tx.objectStore('recs'), parts = tx.objectStore('parts');
    if (old) old.terrs.forEach(function (t) { parts.delete(key + '|' + t); });
    gz.forEach(function (g, n) { parts.put(g, key + '|' + s.terrs[n]); });
    tx.objectStore('packs').put({ pack: key, date: date, upd: String(upd), terrs: s.terrs });
    // This day's readings replace the ones stored before, and local copies of the same readings
    recs.index('date').getAll(date).onsuccess = function (e) {
      var skip = {};
      e.target.result.forEach(function (r) {
        if (r.cloud) {
          recs.delete(r.id);
          if (r.pack !== key) { parts.delete(IDBKeyRange.bound(r.pack + '|', r.pack + '|\uffff')); tx.objectStore('packs').delete(r.pack); }
          return;
        }
        var t = effTime(r);
        var m = s.snaps.filter(function (x) { return Math.abs(x.t - t) <= NEAR; })[0];
        if (!m) return;
        if (r.hasBlob) skip[m.t] = 1;                      // keep the uploaded file, it can be downloaded
        else if (/Live_Sync/i.test(r.filename || '')) {
          recs.delete(r.id);
          parts.delete(IDBKeyRange.bound(r.pack + '|', r.pack + '|\uffff'));
          tx.objectStore('packs').delete(r.pack);
        }
      });
      s.snaps.forEach(function (x, n) {
        if (skip[x.t]) return;
        recs.put({
          id: x.t, timestamp: x.t, date: date, time: hhmm(x.t), filename: SRC_LABEL[x.src] || 'Cloud history',
          cloud: true, src: x.src, dataAt: x.t, metrics: metrics(x.agg, null), agg: x.agg, pack: key, n: n, hasRaw: x.agg.length > 0, auto: true
        });
      });
    };
    await done(tx);
    return s.snaps.map(function (x) { return x.t; });
  }

  /* --------------------------------- upload / local reading → territory parts */
  async function writeLocal(rec) {
    var db = await open(), key = 'L' + rec.id;
    var raw = Array.isArray(rec.rawData) ? rec.rawData : [];
    var names = [], at = {}, rows = [], cols = [], colAt = {};
    var full = !!(raw[0] && raw[0].onb_mpd !== undefined);
    raw.forEach(function (r) {
      if (!r || typeof r !== 'object') return;
      var t = terrName(r.territory), i = at[t];
      if (i === undefined) { i = at[t] = names.length; names.push(t); rows.push([]); }
      var out = [];
      for (var k in r) {
        var c = colAt[k];
        if (c === undefined) { c = colAt[k] = cols.length; cols.push(k); }
        out[c] = r[k];
      }
      rows[i].push(out);
    });
    var agg = null;
    if (full) {
      agg = new Float32Array(names.length * F);
      raw.forEach(function (r) {
        add(agg, at[terrName(r.territory)] * F, r.onb_mpd, r.onl_mpd, r.onb_tnk, r.onl_tnk, /^yes$/i.test(String(r.auto_rsp || '')), 1);
      });
    }
    var gz = [];
    for (var i = 0; i < names.length; i++) gz.push(await pack({ cols: cols, rows: rows[i] }));
    var r0 = raw[0] || {};
    var tx = db.transaction(['recs', 'packs', 'parts', 'files'], 'readwrite');
    var parts = tx.objectStore('parts');
    parts.delete(IDBKeyRange.bound(key + '|', key + '|\uffff'));
    gz.forEach(function (g, n) { parts.put(g, key + '|' + names[n]); });
    tx.objectStore('packs').put({ pack: key, date: rec.date, upd: '', terrs: names });
    if (rec.fileBlob instanceof Blob) tx.objectStore('files').put(rec.fileBlob, rec.id);
    tx.objectStore('recs').put({
      id: rec.id, timestamp: rec.timestamp, date: rec.date, time: rec.time, filename: rec.filename, cloud: !!rec.cloud, src: rec.src || '',
      dataAt: rec.dataAt || null, dataFp: rec.dataFp || '', metrics: rec.metrics || {}, agg: agg, pack: key, n: 0, hasRaw: raw.length > 0,
      auto: r0.station_name === undefined && r0.roid !== undefined,
      hasBlob: rec.fileBlob instanceof Blob, blobSize: rec.fileBlob ? rec.fileBlob.size || 0 : 0, blobType: rec.fileBlob ? rec.fileBlob.type || '' : '',
      googleDriveFileId: rec.googleDriveFileId || ''
    });
    await done(tx);
  }

  async function remove(id) {
    var db = await open();
    var r = await P(db.transaction('recs').objectStore('recs').get(id));
    if (!r) return;
    var tx = db.transaction(['recs', 'packs', 'parts', 'files'], 'readwrite');
    tx.objectStore('recs').delete(id);
    tx.objectStore('files').delete(id);
    if (r.pack === 'L' + id) {
      tx.objectStore('packs').delete(r.pack);
      tx.objectStore('parts').delete(IDBKeyRange.bound(r.pack + '|', r.pack + '|\uffff'));
    }
    await done(tx);
  }

  /* ---------------------------------------------------------------- reading */
  var LABEL = { F: 'Fully Online', P: 'Partially Online', O: 'Offline' };
  function rowOf(r, m, terr) {
    var onb = r[1] + r[3], onl = r[2] + r[4];
    return {
      roid: r[0], outlet_name: m[0] || '', sales_area: m[1] || 'Unmapped', vendor: m[2] || '', territory: terr,
      onb_mpd: r[1], onl_mpd: r[2], onb_tnk: r[3], onl_tnk: r[4],
      ro_online_status: LABEL[r[5]] || '', status: (onb > 0 && onl > 0) ? (onl >= onb ? 'Fully Online' : 'Partially Online') : 'Offline',
      auto_rsp: r[6] ? 'Yes' : 'No'
    };
  }
  function sameRow(a, b) { for (var i = 1; i < 7; i++) if (a[i] !== b[i]) return false; return true; }

  /**
   * Rows of one pack for the chosen territories.
   * want: list of reading numbers inside the pack. cb(n, rows) is called in time order.
   * Outlets that did not change between readings share the same row object.
   */
  async function readPack(pk, terrs, want, cb) {
    var db = await open();
    var store = db.transaction('parts').objectStore('parts');
    var blobs = await Promise.all(terrs.map(function (t) { return P(store.get(pk + '|' + t)); }));
    var parts = [];
    for (var i = 0; i < blobs.length; i++) { var p = await unpack(blobs[i]); blobs[i] = null; if (p) parts.push({ t: terrs[i], p: p, st: new Map() }); }
    if (!parts.length) { want.forEach(function (n) { cb(n, []); }); return; }
    if (parts[0].p.cols) {
      var rows = [];
      parts.forEach(function (x) {
        x.p.rows.forEach(function (r) {
          var o = {};
          for (var c = 0; c < r.length; c++) if (r[c] !== null && r[c] !== undefined) o[x.p.cols[c]] = r[c];
          rows.push(o);
        });
      });
      cb(0, rows);
      return;
    }
    var last = Math.max.apply(null, want), need = {};
    want.forEach(function (n) { need[n] = 1; });
    for (var n = 0; n <= last; n++) {
      var out = need[n] ? [] : null;
      parts.forEach(function (x) {
        var s = x.p.snaps[n], st = x.st;
        if (s) {
          if (s.f) {
            var nx = new Map();
            s.f.forEach(function (r) { var o = st.get(r[0]); nx.set(r[0], o && sameRow(o.r, r) ? o : { r: r, v: null }); });
            st = x.st = nx;
          } else {
            (s.d || []).forEach(function (r) { st.set(r[0], { r: r, v: null }); });
            (s.x || []).forEach(function (id) { st.delete(id); });
          }
        }
        if (out) st.forEach(function (o, id) { out.push(o.v || (o.v = rowOf(o.r, x.p.meta[id] || [], x.t))); });
      });
      if (out) cb(n, out);
    }
  }

  /* --------------------------------------------- download from the cloud */
  async function fetchDays(a) {
    var q = new URLSearchParams({ apiKey: a.key, _: Date.now(), action: 'historyDays', dates: a.dates.join(','), gz: canGz ? '1' : '0' });
    var res = await fetch(a.url + '?' + q.toString(), { cache: 'no-store' });
    if (!res.ok) throw new Error('Cloud read failed (' + res.status + ')');
    var j = await res.json();
    if (j && j.success === false) throw new Error(j.message || 'Cloud read failed');
    if (j.gz) j = JSON.parse(await gunzipB64(j.gz));
    var days = j.days || {}, saved = [];
    for (var date in days) {
      var day = days[date];
      days[date] = null;
      if (!day || !day.json) continue;
      var times = await writeDay(date, day.upd, JSON.parse(day.json));
      day = null;
      await dropLegacy(times);
      saved.push(date);
    }
    return { saved: saved, more: j.more || [] };
  }

  /* ------------------------------------- old (uncompressed) history → new */
  var legacyDb = null;
  async function legacy() {
    if (legacyDb) return legacyDb;
    legacyDb = await new Promise(function (ok, no) {
      var r = indexedDB.open(LEGACY), fresh = false;
      r.onupgradeneeded = function () { fresh = true; r.transaction.abort(); };   // never create it from here
      r.onsuccess = function () { ok(r.result); };
      r.onerror = function (e) { if (fresh) { e.preventDefault(); ok(null); } else no(r.error); };
    });
    if (legacyDb) legacyDb.onversionchange = function () { legacyDb.close(); legacyDb = null; };
    if (legacyDb && !legacyDb.objectStoreNames.contains('history')) return null;
    return legacyDb;
  }
  /** The compressed copy of these readings is saved: remove the old big ones. */
  async function dropLegacy(ids) {
    var db = await legacy();
    if (!db) return;
    var tx = db.transaction('history', 'readwrite'), st = tx.objectStore('history');
    ids.forEach(function (id) { st.delete(id); });
    await done(tx);
  }
  /** Whatever is left in the old history (uploads, local readings): convert one at a time. */
  async function migrate(a) {
    var db = await legacy();
    if (!db) return { moved: 0 };
    var ids = await P(db.transaction('history').objectStore('history').getAllKeys());
    var v3 = await open(), moved = 0, stop = a && a.limit ? Math.min(a.limit, ids.length) : ids.length;
    for (var i = 0; i < stop; i++) {
      var r = await P(db.transaction('history').objectStore('history').get(ids[i]));
      if (r) {
        var day = await P(v3.transaction('recs').objectStore('recs').index('date').getAll(String(r.date || '')));
        var t = effTime(r);
        var dup = day.some(function (x) { return x.cloud && Math.abs(x.timestamp - t) <= NEAR; });
        var hasFile = r.fileBlob instanceof Blob;
        if (hasFile || !(dup && (r.cloud || /Live_Sync/i.test(r.filename || '')))) { await writeLocal(r); moved++; }
        if (hasFile && dup) {
          var tx = v3.transaction('recs', 'readwrite');
          day.forEach(function (x) { if (x.cloud && Math.abs(x.timestamp - t) <= NEAR && x.id !== r.id) tx.objectStore('recs').delete(x.id); });
          await done(tx);
        }
        r = null;
      }
      await dropLegacy([ids[i]]);
    }
    return { moved: moved, left: ids.length - stop };
  }

  root.HistoryCore = {
    F: F, open: open, metrics: metrics, readPack: readPack, effTime: effTime, P: P,
    ops: { fetchDays: fetchDays, writeDay: function (a) { return writeDay(a.date, a.upd, a.data); }, writeLocal: writeLocal, remove: remove, migrate: migrate }
  };
})(typeof self !== 'undefined' ? self : this);
