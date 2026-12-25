/*! Copyright (c) 2026 the copyright owner(s) of this project. All rights reserved. See LICENSE. */
/* ==========================================================================
   history_store.js — every menu reads the uptime history through this file
   --------------------------------------------------------------------------
   Replaces the history functions of DB (trend.js) with the compressed store of
   history_core.js. Differences for the menus:
     • rows are opened for the selected territories only (GlobalScope)
     • lists (Trend, Monitoring, Comparison dates) use small entries, no rows
     • one day is open at a time, never the whole history
   DB.get / DB.set (settings, captures) stay in the old database as before.
   ========================================================================== */
(function () {
  'use strict';
  var C = window.HistoryCore, DB = window.DB;
  if (!C || !DB) return;

  /* ------------------------------------------------------- background worker */
  var worker = null, broken = false, seq = 0, waiting = {};
  function getWorker() {
    if (worker || broken) return worker;
    try {
      worker = new Worker('history_worker.js');
      worker.onmessage = function (e) {
        var w = waiting[e.data.id];
        if (!w) return;
        delete waiting[e.data.id];
        if (e.data.ok) w.ok(e.data.result); else w.no(new Error(e.data.error));
      };
      worker.onerror = function (e) {
        console.warn('[History] background worker not available, using the page', e && e.message);
        broken = true; worker = null;
        Object.keys(waiting).forEach(function (id) { var w = waiting[id]; delete waiting[id]; C.ops[w.op](w.args).then(w.ok, w.no); });
      };
    } catch (e) { broken = true; worker = null; }
    return worker;
  }
  function run(op, args) {
    var w = getWorker();
    if (!w) return C.ops[op](args);
    return new Promise(function (ok, no) {
      var id = ++seq;
      waiting[id] = { ok: ok, no: no, op: op, args: args };
      w.postMessage({ id: id, op: op, args: args });
    });
  }

  /* --------------------------------------------- list of readings (no rows) */
  var index = null;    // { recs: newest first, byId, packs }
  function invalidate() { index = null; }
  async function getIndex() {
    if (index) return index;
    var mine = index = (async function () {
      var db = await C.open(), tx = db.transaction(['recs', 'packs']);
      var r = C.P(tx.objectStore('recs').getAll()), p = C.P(tx.objectStore('packs').getAll());
      var recs = await r, packs = {}, byId = new Map();
      (await p).forEach(function (x) { packs[x.pack] = x; });
      recs.sort(function (a, b) { return b.timestamp - a.timestamp; });
      recs.forEach(function (x) { byId.set(x.id, x); });
      return { recs: recs, byId: byId, packs: packs };
    })();
    mine.catch(function () { if (index === mine) index = null; });
    return mine;
  }
  function inScope(t) { return !window.GlobalScope || window.GlobalScope.match(t); }
  function scoped() { return !!(window.GlobalScope && window.GlobalScope.active()); }
  function isMock(r) { return !!(r.hasBlob && r.blobSize < 200 && /^Belgaum_Territory_RawData_/.test(r.filename || '')); }
  function light(r) {
    return {
      id: r.id, timestamp: r.timestamp, date: r.date, time: r.time, filename: r.filename, metrics: r.metrics,
      dataAt: r.dataAt || null, dataFp: r.dataFp || '', cloud: !!r.cloud, src: r.src || '', hasRaw: r.hasRaw, auto: r.auto, isMock: isMock(r),
      googleDriveFileId: r.googleDriveFileId || '',
      fileBlob: r.hasBlob ? { size: r.blobSize, type: r.blobType } : undefined
    };
  }
  function terrsFor(x, r, all) {
    var t = (x.packs[r.pack] || { terrs: [] }).terrs;
    return all ? t : t.filter(inScope);
  }

  /** Opens the rows of these readings, day by day (newest day first). */
  async function eachWithRows(recs, fn, all) {
    var x = await getIndex(), groups = [], at = {};
    recs.forEach(function (r) {
      if (!at[r.pack]) { at[r.pack] = []; groups.push(at[r.pack]); }
      at[r.pack].push(r);
    });
    for (var g = 0; g < groups.length; g++) {
      var list = groups[g], byN = {};
      list.forEach(function (r) { byN[r.n] = r; });
      await C.readPack(list[0].pack, terrsFor(x, list[0], all), list.map(function (r) { return r.n; }), function (n, rows) {
        var rec = light(byN[n]);
        rec.rawData = rows;
        fn(rec);
      });
      if (g % 3 === 2) await new Promise(function (r) { setTimeout(r, 0); });   // keep the page responsive
    }
  }

  var openOld = DB.open.bind(DB);
  Object.assign(DB, {
    open: async function () { var r = await openOld(); await C.open(); return r; },
    invalidate: invalidate,
    getAllIds: async function () { return (await getIndex()).recs.map(function (r) { return r.id; }); },
    getAllMeta: async function () { return (await getIndex()).recs.map(light); },
    getMetaRange: async function (a, b) {
      return (await getIndex()).recs.filter(function (r) { return (a == null || r.timestamp >= a) && (b == null || r.timestamp < b); }).map(light);
    },
    /** Trend: every reading with the totals of the selected territories (no rows opened). */
    getTrendRecords: async function () {
      var x = await getIndex(), sel = scoped(), idx = {};
      return x.recs.map(function (r) {
        var o = light(r);
        o.__scoped = true;
        if (sel && r.agg) {
          var i = idx[r.pack];
          if (!i) { i = idx[r.pack] = []; (x.packs[r.pack] || { terrs: [] }).terrs.forEach(function (t, k) { if (inScope(t)) i.push(k); }); }
          var m = C.metrics(r.agg, i);
          if (m.totalROs) o.metrics = Object.assign({}, r.metrics, m);
        }
        return o;
      });
    },
    getLatestMeta: async function () { var x = await getIndex(); return x.recs[0] ? light(x.recs[0]) : null; },
    /** One reading with rows: selected territories, or { full: true } for all outlets. */
    getRecord: async function (id, opts) {
      var x = await getIndex(), r = x.byId.get(id), out = null;
      if (!r) return null;
      await eachWithRows([r], function (v) { out = v; }, !!(opts && opts.full));
      return out;
    },
    getLatestRecord: async function () { var x = await getIndex(); return x.recs[0] ? DB.getRecord(x.recs[0].id, { full: true }) : null; },
    getRecordsByDate: async function (date) {
      var x = await getIndex(), out = [];
      await eachWithRows(x.recs.filter(function (r) { return r.date === date; }), function (v) { out.push(v); });
      return out.sort(function (a, b) { return b.timestamp - a.timestamp; });
    },
    forEachRecord: async function (fn) { return eachWithRows((await getIndex()).recs, fn); },
    getAllRecords: async function () {
      console.warn('[History] getAllRecords opens every reading at once — use getAllMeta / getRecord / forEachRecord');
      var out = [];
      await eachWithRows((await getIndex()).recs, function (v) { out.push(v); });
      return out.sort(function (a, b) { return b.timestamp - a.timestamp; });
    },
    getFile: async function (id) { var db = await C.open(); return (await C.P(db.transaction('files').objectStore('files').get(id))) || null; },
    saveRecord: async function (rec) { await run('writeLocal', rec); invalidate(); return rec.id; },
    saveRecordsBatch: async function (list) { for (var i = 0; i < (list || []).length; i++) await run('writeLocal', list[i]); invalidate(); return (list || []).length; },
    deleteRecord: async function (id) { await run('remove', id); invalidate(); }
  });

  window.HistoryStore = {
    /** { 'YYYY-MM-DD': cloud version } of the days already saved on this device */
    savedDays: async function () {
      var db = await C.open(), out = {};
      (await C.P(db.transaction('packs').objectStore('packs').getAll())).forEach(function (p) { if (p.pack[0] === 'D') out[p.date] = p.upd; });
      return out;
    },
    fetchDays: async function (url, key, dates) { var r = await run('fetchDays', { url: url, key: key, dates: dates }); invalidate(); return r; },
    migrate: async function () { var r = await run('migrate', {}); if (r.moved) invalidate(); return r; }
  };
})();
