/*! Copyright (c) 2026 the copyright owner(s) of this project. All rights reserved. See LICENSE. */
/* ==========================================================================
   firebase_live.js — instant live data from Firebase Realtime Database
   --------------------------------------------------------------------------
   The Apps Script backend (publishLive, every minute) copies each changed tab
   of the uptime Google Sheet to Firebase as small compressed parts:
     /live/meta                       versions, stamps, 'Last Updated' + TE-SO map
     /live/tab/uptime/_all            whole uptime tab
     /live/tab/<latest|hourly|onboarded>/<territory>   tank tabs per territory
     /signals/remarks                 remarks changed → reload them at once
   This page keeps one open connection (EventSource) to /live/meta. When a new
   version arrives, only the changed part is downloaded (a few hundred KB
   instead of the 19 MB Excel export) and every menu refreshes by itself.
   Tank Stock downloads only the territories in scope, and only when opened.

   If Firebase is not set up or not reachable, the dashboard keeps using the
   Google Sheet export exactly as before.

   API: FirebaseLive.start() → Promise<boolean>   connected and data shown
        FirebaseLive.loadCached() → Promise<boolean> show last live copy (startup)
        FirebaseLive.connected() / refresh() / status()
   ========================================================================== */
(function () {
  'use strict';

  var LS_URL = 'bpcl_fb_url';
  var CACHE = 'bpcl-fb-live-v1';
  var cfg = window.DAY_MONITORING_CONFIG || {};
  var dbUrl = String(cfg.firebaseUrl || safeGet(LS_URL) || '').replace(/\/+$/, '');

  var meta = null;            // last /live/meta
  var shownUptimeV = 0;       // uptime version on screen
  var shownExtraSig = '';     // 'Last Updated' content on screen
  var es = null, esRemarks = null;
  var live = false;           // connection open and data from Firebase on screen
  var lastEventAt = 0;
  var applying = null;
  var tankCache = {};         // 'tab/part' → { v, rows }
  var tankSel = '';

  function safeGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function safeSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  function authorizedOrigin() {
    try {
      var p = String(window.location.protocol || '').toLowerCase();
      var h = String(window.location.hostname || '').toLowerCase();
      return p === 'file:' || h === 'patils1996.github.io' || h === 'bpclautomation.in' || h === 'www.bpclautomation.in' || h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
    } catch (e) { return false; }
  }
  function supported() { return authorizedOrigin() && typeof EventSource !== 'undefined' && typeof DecompressionStream !== 'undefined' && typeof fetch !== 'undefined'; }

  /** Firebase keys cannot hold . # $ [ ] / */
  function fbKey(s) {
    s = String(s == null ? '' : s).trim();
    if (!s) return '_none';
    return s.replace(/[.#$\[\]\/%]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); });
  }

  /* ------------------------------------------------------------ transport */
  async function discover() {
    if (!authorizedOrigin()) return '';
    if (dbUrl) return dbUrl;
    if (!cfg.apiUrl) return '';
    try {
      var r = await fetch(cfg.apiUrl + '?action=ping&apiKey=' + encodeURIComponent(cfg.apiKey || ''), { cache: 'no-store' });
      var j = await r.json();
      if (j && j.live && j.live.dbUrl) { dbUrl = String(j.live.dbUrl).replace(/\/+$/, ''); safeSet(LS_URL, dbUrl); }
    } catch (e) { /* no live backend yet */ }
    return dbUrl;
  }

  async function getJson(path) {
    var r = await fetch(dbUrl + '/' + path + '.json', { cache: 'no-store' });
    if (!r.ok) throw new Error('Firebase ' + path + ' → ' + r.status);
    return r.json();
  }

  async function unpack(b64) {
    var bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return JSON.parse(await new Response(stream).text());
  }

  /** null cells → holes, exactly like the Excel reader (sheet_to_json header:1) */
  function toAoa(rows) {
    var out = new Array(rows.length);
    for (var r = 0; r < rows.length; r++) {
      var src = rows[r] || [], row = new Array(src.length);
      for (var c = 0; c < src.length; c++) if (src[c] !== null && src[c] !== undefined) row[c] = src[c];
      out[r] = row;
    }
    return out;
  }

  /* --------------------------------------------------------- local copy */
  async function cachePut(key, value) {
    try { var c = await caches.open(CACHE); await c.put('/__fb/' + key, new Response(JSON.stringify(value))); } catch (e) { /* ignore */ }
  }
  async function cacheGet(key) {
    try { var c = await caches.open(CACHE); var r = await c.match('/__fb/' + key); return r ? r.json() : null; } catch (e) { return null; }
  }

  /* ----------------------------------------------------- book for app.js */
  function buildBook(m, uptimeAoa) {
    var sheets = [], rows = {};
    var upName = (m.tabs && m.tabs.uptime && m.tabs.uptime.name) || 'Uptime';
    sheets.push({ name: upName, kind: 'other' });
    rows[upName] = uptimeAoa;
    if (m.lastUpdated && m.lastUpdated.rows) { sheets.push({ name: 'Last Updated', kind: 'meta' }); rows['Last Updated'] = toAoa(m.lastUpdated.rows); }
    if (m.mapping && m.mapping.rows) { sheets.push({ name: m.mapping.name || 'TE-SO Map', kind: 'mapping' }); rows[m.mapping.name || 'TE-SO Map'] = toAoa(m.mapping.rows); }
    var kinds = { latest: 'tank_latest', hourly: 'tank_hourly', onboarded: 'tank_onboarded' };
    Object.keys(kinds).forEach(function (k) { if (m.tabs && m.tabs[k]) sheets.push({ name: m.tabs[k].name, kind: kinds[k] }); });
    return {
      sheets: sheets,
      rows: rows,
      byKind: function (kind) { var s = sheets.filter(function (x) { return x.kind === kind; })[0]; return s && rows[s.name] ? rows[s.name] : null; },
      nameOf: function (kind) { var s = sheets.filter(function (x) { return x.kind === kind; })[0]; return s ? s.name : null; }
    };
  }

  function extraSig(m) { return JSON.stringify([m.lastUpdated || null, m.mapping ? m.mapping.rows.length : 0]); }
  function tankVersion(m) { return ['latest', 'hourly', 'onboarded'].map(function (k) { return m.tabs && m.tabs[k] ? m.tabs[k].v : 0; }).join('-'); }
  function hasTanks(m) { return !!(m.tabs && (m.tabs.latest || m.tabs.hourly || m.tabs.onboarded)); }

  /* ------------------------------------------------- tank rows on demand */
  var KEYS = {
    hourly: { ro: ['RO ID', 'ROID'], tank: ['Tank ID', 'Local tank id'], product: ['Product Name', 'Product_Name'] },
    latest: { ro: ['RO ID', 'ROID'], tank: null, product: ['Product Name', 'Product_Name'] },
    onboarded: { ro: ['ROID', 'RO ID'], tank: ['Local tank id', 'Tank ID'], product: ['Product_Name', 'Product Name'] }
  };
  function pick(row, names) {
    if (!names) return '';
    for (var i = 0; i < names.length; i++) { var v = row[names[i]]; if (v !== undefined && v !== null && v !== '') return v; }
    return '';
  }
  function key(v) { return String(v == null ? '' : v).trim().toUpperCase(); }
  function two(n) { return (n < 10 ? '0' : '') + n; }
  function serialDate(v) { var d = new Date(Math.round((v - 25569) * 86400000)); return d.getUTCFullYear() + '-' + two(d.getUTCMonth() + 1) + '-' + two(d.getUTCDate()); }
  function serialTime(v) { var s = Math.round(v * 86400) % 86400; return two(Math.floor(s / 3600)) + ':' + two(Math.floor(s / 60) % 60) + ':' + two(s % 60); }
  function fixDates(row) {
    Object.keys(row).forEach(function (k) {
      var v = row[k];
      if (typeof v !== 'number') return;
      if (/time$/i.test(k) && v >= 0 && v < 1) row[k] = serialTime(v);
      else if (/(date|updated)/i.test(k) && v > 20000 && v < 80000) row[k] = serialDate(v);
    });
  }
  /** Same objects as xlsx_worker.js tankObjects() */
  function tankObjects(aoa, tab, out) {
    var cfgK = KEYS[tab], head = (aoa[0] || []).map(function (h) { return String(h == null ? '' : h).trim(); });
    for (var r = 1; r < aoa.length; r++) {
      var src = aoa[r] || [], o = {};
      for (var c = 0; c < head.length; c++) {
        var v = src[c];
        if (v !== null && v !== undefined && head[c]) o[head[c]] = v;
      }
      var ro = key(pick(o, cfgK.ro)).replace(/\.0+$/, '');
      if (!/^\d{3,10}$/.test(ro)) continue;
      o._ro = ro;
      o._product = key(pick(o, cfgK.product));
      if (cfgK.tank) o._tank = key(pick(o, cfgK.tank)).replace(/\.0+$/, '');
      fixDates(o);
      out.push(o);
    }
    return out;
  }

  function scopeParts(tab) {
    var all = (meta && meta.tabs && meta.tabs[tab] && meta.tabs[tab].parts) || [];
    var sel = window.GlobalScope ? window.GlobalScope.get() : [];
    if (!sel.length) return all;
    var want = sel.map(fbKey).concat(['_none', fbKey('Unmapped')]);
    return all.filter(function (p) { return want.indexOf(p) !== -1; });
  }

  async function loadTanks() {
    var m = meta, res = { latest: null, hourly: null, onboarded: null };
    if (!m) return res;
    await Promise.all(['latest', 'hourly', 'onboarded'].map(async function (tab) {
      var t = m.tabs && m.tabs[tab];
      if (!t) return;
      var parts = scopeParts(tab);
      var lists = await Promise.all(parts.map(async function (p) {
        var ck = tab + '/' + p, hit = tankCache[ck];
        if (hit && hit.v === t.v) return hit.rows;
        var b64 = await getJson('live/tab/' + tab + '/' + encodeURIComponent(p));
        var rows = b64 ? tankObjects(toAoa(await unpack(b64)), tab, []) : [];
        tankCache[ck] = { v: t.v, rows: rows };
        return rows;
      }));
      res[tab] = [].concat.apply([], lists);
    }));
    tankSel = scopeKey();
    return res;
  }
  function scopeKey() { return window.GlobalScope ? window.GlobalScope.get().slice().sort().join('|') : ''; }

  function tankSource(m) {
    return { kind: 'live', fp: 'fb:' + tankVersion(m) + ':' + scopeKey(), found: hasTanks(m), at: Date.now(), load: loadTanks };
  }

  /* ------------------------------------------------------ apply a version */
  async function apply(m, opts) {
    opts = opts || {};
    if (!m || !m.tabs || !m.tabs.uptime) throw new Error('Live data has no uptime tab yet');
    var upV = m.tabs.uptime.v;
    var prevMeta = meta;
    meta = m;
    if (opts.force || upV !== shownUptimeV) {
      var b64 = opts.uptimeB64 || await getJson('live/tab/uptime/_all');
      if (!b64) throw new Error('Live uptime data missing');
      var aoa = toAoa(await unpack(b64));
      var book = buildBook(m, aoa);
      await window.processSheetWorkbook(null, 'fb:' + upV, { book: book, live: true, fromCache: !!opts.fromCache, tankSource: tankSource(m) });
      shownUptimeV = upV;
      shownExtraSig = extraSig(m);
      if (!opts.fromCache) {
        cachePut('meta', m);
        cachePut('uptime', b64);
      }
      return 'uptime';
    }
    // uptime unchanged: refresh the "data as of" stamp and tank stock only
    var sig = extraSig(m);
    if (sig !== shownExtraSig) {
      shownExtraSig = sig;
      if (window.DataFreshness) window.DataFreshness.fromWorkbook(buildBook(m, []));
      cachePut('meta', m);
    }
    if (!prevMeta || tankVersion(prevMeta) !== tankVersion(m)) {
      if (window.TankStock && window.TankStock.setDeferredSource) window.TankStock.setDeferredSource(tankSource(m));
      return 'tank';
    }
    return 'none';
  }

  function queue(m, opts) {
    var run = function () { return apply(m, opts); };
    applying = (applying || Promise.resolve()).then(run, run);
    return applying;
  }

  /* -------------------------------------------------------- connection */
  function setStatus(on) {
    live = on;
    document.documentElement.toggleAttribute('data-fb-live', on);
    var el = document.getElementById('file-meta');
    if (on && el && Array.isArray(window.rawDataRows) && window.rawDataRows.length) {
      el.textContent = 'Loaded: Live (instant updates) · ' + window.rawDataRows.length + ' rows';
    }
  }

  function openStream() {
    closeStream();
    es = new EventSource(dbUrl + '/live/meta.json');
    var onData = function (ev) {
      lastEventAt = Date.now();
      var msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg) return;
      if (msg.path === '/' && ev.type === 'put') {
        if (msg.data) queue(msg.data).then(function (what) { setStatus(true); if (what === 'uptime') notify(); }).catch(function (e) { console.warn('[Live] update failed', e); });
      } else {
        getJson('live/meta').then(function (m) { return queue(m); }).then(function (what) { setStatus(true); if (what === 'uptime') notify(); }).catch(function () { });
      }
    };
    es.addEventListener('put', onData);
    es.addEventListener('patch', onData);
    es.addEventListener('keep-alive', function () { lastEventAt = Date.now(); });
    es.addEventListener('cancel', function () { closeStream(); setStatus(false); });
    es.onerror = function () { if (es && es.readyState === EventSource.CLOSED) setStatus(false); };

    var first = true;
    esRemarks = new EventSource(dbUrl + '/signals/remarks.json');
    esRemarks.addEventListener('put', function () {
      if (first) { first = false; return; }      // the current value arrives on connect
      if (window.CloudSync && window.CloudSync.loadRemarks) window.CloudSync.loadRemarks(true).catch(function () { });
    });
  }
  function closeStream() {
    if (es) { try { es.close(); } catch (e) { /* ignore */ } es = null; }
    if (esRemarks) { try { esRemarks.close(); } catch (e) { /* ignore */ } esRemarks = null; }
  }

  var notifiedAt = 0;
  function notify() {
    if (!notifiedAt) { notifiedAt = Date.now(); return; }   // first load: no toast
    notifiedAt = Date.now();
    if (window.showToast) window.showToast('Live update: ' + (window.rawDataRows || []).length + ' outlets refreshed', 'success');
  }

  /* ------------------------------------------------------------- public */
  var FL = {
    enabled: function () { return supported(); },
    connected: function () { return live && !!es && es.readyState !== 2; },
    status: function () { return { live: live, dbUrl: dbUrl, version: shownUptimeV, lastEventAt: lastEventAt, meta: meta }; },

    /** Show the last live copy saved on this device (no network). */
    loadCached: async function () {
      if (!supported() || !dbUrl) return false;
      var m = await cacheGet('meta'), b64 = await cacheGet('uptime');
      if (!m || !b64) return false;
      try { await queue(m, { uptimeB64: b64, fromCache: true, force: true }); notifiedAt = 0; return true; }
      catch (e) { console.warn('[Live] saved copy unusable', e); return false; }
    },

    /** Connect; resolves true once current live data is on screen. */
    start: async function () {
      if (!supported()) return false;
      if (!(await discover())) return false;
      try {
        var m = await getJson('live/meta');
        if (!m || !m.tabs || !m.tabs.uptime) return false;
        await queue(m);
        setStatus(true);
        notify();
        openStream();
        return true;
      } catch (e) {
        console.warn('[Live] Firebase not reachable, using the Google Sheet', e);
        setStatus(false);
        return false;
      }
    },

    /** Manual Sync button while live: re-read the current version. */
    refresh: async function (loud) {
      var m = await getJson('live/meta');
      var what = await queue(m, { force: !!loud });
      if (!FL.connected()) openStream();
      setStatus(true);
      if (loud && window.showToast) window.showToast('Live data is current: ' + (window.rawDataRows || []).length + ' outlets', 'success');
      return what;
    }
  };
  window.FirebaseLive = FL;

  // Phone woke up / tab came back: the stream may have been dropped
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible' || !dbUrl || !meta) return;
    if (!es || es.readyState === 2 || Date.now() - lastEventAt > 90000) {
      FL.refresh(false).catch(function () { setStatus(false); });
    }
  });

  // Territory changed: Tank Stock needs the parts now in scope (downloaded when it is opened)
  function hookScope() {
    var GS = window.GlobalScope;
    if (!GS || GS.__fbHooked) return;
    var orig = GS.set;
    GS.set = function () {
      var out = orig.apply(this, arguments);
      if (live && meta && hasTanks(meta) && scopeKey() !== tankSel && window.TankStock && window.TankStock.setDeferredSource) {
        window.TankStock.setDeferredSource(tankSource(meta));
      }
      return out;
    };
    GS.__fbHooked = true;
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', hookScope); else hookScope();
})();
