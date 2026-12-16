/*! Copyright (c) 2026 the copyright owner(s) of this project. All rights reserved. See LICENSE. */
/* ==========================================================================
   cloud_sync.js — one shared copy of the data for every user
   --------------------------------------------------------------------------
   Synchronizes shared Remarks & Uptime History with the cloud backend.

   1. Remarks (Day Monitoring + Outlets Status)
      • The "Remarks" sheet is the only source of truth: one row per RO with
        Responsibility, Complaint Remark, Target Date, BROMA No, Complaint Date.
      • Every edit is queued on this device (survives reload / no network),
        sent within a second, and merged on the server field by field.
      • Every 15 s (and when the tab comes back into view) the dashboard asks
        the server for the version number; the full list is only downloaded
        when somebody changed something.
      • Browser copies (day_remarks_*, outlets_status_*) are rewritten from the
        shared data, so no screen can show an old local value.

   2. Uptime history (Performance Trend, Outlet History, Comparison)
      • Every sync / upload is sent to Google Drive (duplicates are dropped).
      • The shared history is downloaded into this browser's history store,
        so every menu shows the same history on every device.
      • History already kept on this device is uploaded once.
   ========================================================================== */
(function () {
  'use strict';

  /* ------------------------------------------------------------ helpers */
  var LS = {
    get: function (k, d) { try { var v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { console.warn('[CloudSync] storage full', k); return false; } }
  };
  function toast(m, t) { if (typeof window.showToast === 'function') window.showToast(m, t || 'info'); }
  function cfg() {
    var c = window.DAY_MONITORING_CONFIG || {};
    return {
      url: (localStorage.getItem('day_monitoring_api_url') || c.apiUrl || '').trim(),
      key: localStorage.getItem('day_monitoring_api_key') || c.apiKey || ''
    };
  }
  function authorizedOrigin() {
    try {
      var p = String(window.location.protocol || '').toLowerCase();
      var h = String(window.location.hostname || '').toLowerCase();
      return p === 'file:' || h === 'patils1996.github.io' || h === 'bpclautomation.in' || h === 'www.bpclautomation.in' || h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
    } catch (e) { return false; }
  }
  function configured() { if (!authorizedOrigin()) return false; var c = cfg(); return !!(c.url && c.url !== 'CHANGE_ME' && c.key && c.key !== 'CHANGE_THIS_KEY'); }
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
  function pad(n) { return String(n).padStart(2, '0'); }
  function ymd(t) { var d = new Date(t); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function normDate(v) {
    if (v == null) return '';
    var s = String(v).trim();
    if (!s) return '';
    var m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return m[1] + '-' + pad(m[2]) + '-' + pad(m[3]);
    m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
    if (m) return m[3] + '-' + pad(m[2]) + '-' + pad(m[1]);
    return s;
  }
  function userName() {
    return (window.currentUser && window.currentUser.username) || localStorage.getItem('bpcl_dashboard_user_name') || 'Unknown User';
  }
  function cleanId(v) { return String(v == null ? '' : v).trim().replace(/\.0+$/, ''); }

  async function apiGet(params, timeoutMs) {
    var c = cfg();
    var q = new URLSearchParams(Object.assign({ apiKey: c.key, _: Date.now() }, params));
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 25000) : null;
    try {
      var res = await fetch(c.url + '?' + q.toString(), { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
      if (!res.ok) throw new Error('Cloud read failed (' + res.status + ')');
      var j = await res.json();
      if (j && j.success === false) throw new Error(j.message || 'Cloud read failed');
      return j;
    } finally { if (timer) clearTimeout(timer); }
  }
  async function apiPost(payload, timeoutMs) {
    var c = cfg();
    var body = JSON.stringify(payload);
    if (body.length > 200000 && typeof CompressionStream !== 'undefined') {
      body = JSON.stringify({ gz: await gzipB64(body), action: payload.action });
    }
    var form = new URLSearchParams();
    form.set('action', payload.action);
    form.set('apiKey', c.key);
    form.set('payload', body);
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs || 45000) : null;
    try {
      var res = await fetch(c.url, { method: 'POST', body: form, cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
      if (!res.ok) throw new Error('Cloud save failed (' + res.status + ')');
      var j = await res.json();
      if (!j || j.success === false) throw new Error((j && j.message) || 'Cloud save failed');
      return j;
    } finally { if (timer) clearTimeout(timer); }
  }
  function bufToB64(buf) {
    var bytes = new Uint8Array(buf), out = '', CH = 0x8000;
    for (var i = 0; i < bytes.length; i += CH) out += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    return btoa(out);
  }
  async function gzipB64(str) {
    var stream = new Blob([str]).stream().pipeThrough(new CompressionStream('gzip'));
    return bufToB64(await new Response(stream).arrayBuffer());
  }
  async function gunzipB64(b64) {
    var bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return await new Response(stream).text();
  }

  /* ===================================================================== */
  /*  1. REMARKS                                                            */
  /* ===================================================================== */
  var RK_CACHE = 'bpcl_remarks_cache_v2', RK_OUTBOX = 'bpcl_remarks_outbox_v2';
  var R = {
    server: {}, version: '', loaded: false, outbox: [], flushing: false, fails: 0,
    lastOk: 0, lastError: '', retryTimer: null, renderPending: false, backendOld: false
  };

  (function restore() {
    var c = LS.get(RK_CACHE, null);
    if (c && Array.isArray(c.rows)) {
      c.rows.forEach(function (r) { if (r && r.roid) R.server[cleanId(r.roid)] = r; });
      R.version = ''; // always confirm with the server once
      R.loaded = true;
    }
    R.outbox = (LS.get(RK_OUTBOX, []) || []).filter(function (e) { return e && e.roid && e.fields; });
    R.outbox.forEach(function (e) { e.inflight = false; });
  })();

  function saveCache() {
    var rows = Object.keys(R.server).map(function (k) { return R.server[k]; });
    LS.set(RK_CACHE, { version: R.version, at: Date.now(), rows: rows });
  }
  function saveOutbox() { LS.set(RK_OUTBOX, R.outbox.map(function (e) { var c = Object.assign({}, e); delete c.inflight; return c; })); }

  function viewRow(roid) {
    var s = R.server[roid];
    var pend = R.outbox.filter(function (e) { return e.roid === roid; });
    if (!s && !pend.length) return null;
    var v = {
      roid: roid,
      responsibility: s ? s.responsibility || '' : '',
      remark: s ? s.remark || '' : '',
      targetDate: s ? s.targetDate || '' : '',
      bromaNo: s ? s.bromaNo || '' : '',
      complaintDate: s ? s.complaintDate || '' : '',
      updatedBy: s ? s.updatedBy || '' : '',
      updatedAt: s ? s.updatedAt || '' : '',
      territory: s ? s.territory || '' : '',
      outletName: s ? s.outletName || '' : '',
      salesArea: s ? s.salesArea || '' : '',
      vendor: s ? s.vendor || '' : '',
      pending: pend.length > 0
    };
    pend.forEach(function (e) {
      Object.keys(e.fields).forEach(function (f) { v[f] = e.fields[f]; });
      v.updatedBy = e.user; v.updatedAt = e.editedAt;
    });
    // names used by the existing screens
    v.broma_no = v.bromaNo;
    v.date = v.complaintDate;
    v.target_date = v.targetDate;
    return v;
  }

  function rebuildShared() {
    var ids = {};
    Object.keys(R.server).forEach(function (k) { ids[k] = 1; });
    R.outbox.forEach(function (e) { ids[e.roid] = 1; });
    var obj = {};
    Object.keys(ids).forEach(function (k) { var v = viewRow(k); if (v) obj[k] = v; });
    window.dayMonitoringShared = obj;
    if (R.loaded) mirrorLocal(obj);
  }

  // Browser copies follow the shared data exactly, so every "shared || local" read agrees.
  function mirrorLocal(obj) {
    try {
      var drop = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (!k) continue;
        var m = k.match(/^(day_remarks_|outlets_status_)(.+)$/);
        if (m && !obj[m[2]]) drop.push(k);
      }
      drop.forEach(function (k) { localStorage.removeItem(k); });
      Object.keys(obj).forEach(function (id) {
        var v = obj[id];
        var a = JSON.stringify({ responsibility: v.responsibility, remark: v.remark, targetDate: v.targetDate, broma_no: v.bromaNo, date: v.complaintDate, updatedBy: v.updatedBy, updatedAt: v.updatedAt });
        var b = JSON.stringify({ responsibility: v.responsibility, remark: v.remark, broma_no: v.bromaNo, date: v.complaintDate, target_date: v.targetDate });
        if (localStorage.getItem('day_remarks_' + id) !== a) localStorage.setItem('day_remarks_' + id, a);
        if (localStorage.getItem('outlets_status_' + id) !== b) localStorage.setItem('outlets_status_' + id, b);
      });
    } catch (e) { console.warn('[CloudSync] could not mirror remarks', e); }
  }

  function isEditing() {
    var a = document.activeElement;
    return !!(a && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName) && (a.closest('#day-monitoring-tbody') || a.closest('#outlets-status-tbody')));
  }
  function rerender() {
    if (isEditing()) { R.renderPending = true; return; }
    R.renderPending = false;
    try { if (typeof window.renderDayMonitoringTable === 'function') window.renderDayMonitoringTable(); else if (typeof renderDayMonitoringTable === 'function') renderDayMonitoringTable(); } catch (e) { console.warn(e); }
    try { if (typeof window.renderOutletsStatusTable === 'function') window.renderOutletsStatusTable(); } catch (e) { console.warn(e); }
  }
  document.addEventListener('focusout', function () {
    if (R.renderPending) setTimeout(function () { if (R.renderPending && !isEditing()) rerender(); }, 250);
  }, true);

  function statusText() {
    if (!configured()) return 'Shared data: cloud not configured';
    var wait = R.outbox.length;
    var t = R.lastOk ? new Date(R.lastOk).toLocaleTimeString() : '—';
    if (R.backendOld) return 'Shared data: cloud backend needs update. Using fallback sync.';
    if (R.fails && wait) return 'Shared data: ' + wait + ' change' + (wait > 1 ? 's' : '') + ' waiting to sync (no connection) · retrying automatically';
    return 'Shared Live Sync: same data for all users · checked ' + t + (wait ? ' · saving ' + wait + '…' : '');
  }
  function showStatus() {
    var txt = statusText();
    ['day-monitoring-cloud-status', 'outlets-status-cloud-status'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) { el.textContent = txt; el.style.color = (R.fails && R.outbox.length) ? '#b45309' : ''; }
    });
  }

  function territoryOf(roid) {
    var ro = (window.calculatedROs || []).find(function (r) { return String(r.roid) === String(roid); });
    return (ro && ro.territory) || (window.activeMappings && window.activeMappings[roid] && window.activeMappings[roid].territory) || '';
  }

  function queueEdit(ro, fields, source, notify) {
    var roid = cleanId(ro.roid);
    if (!roid || !Object.keys(fields).length) return;
    var s = R.server[roid];
    var baseAt = {};
    Object.keys(fields).forEach(function (f) { baseAt[f] = (s && s.fieldTimes && s.fieldTimes[f]) || ''; });
    var now = new Date().toISOString();
    var e = R.outbox.find(function (x) { return x.roid === roid && !x.inflight; });
    if (e) {
      Object.assign(e.fields, fields);
      Object.keys(baseAt).forEach(function (f) { if (!(f in e.baseAt)) e.baseAt[f] = baseAt[f]; });
      e.editedAt = now;
      e.notify = e.notify || !!notify;
    } else {
      R.outbox.push({
        id: uid(), roid: roid, fields: Object.assign({}, fields), baseAt: baseAt, editedAt: now, user: userName(), source: source || 'dashboard',
        notify: !!notify,
        meta: { territory: ro.territory || territoryOf(roid), outletName: ro.outlet_name || ro.outletName || '', salesArea: ro.sales_area || ro.salesArea || '', vendor: ro.vendor || '' }
      });
    }
    saveOutbox();
    rebuildShared();
    showStatus();
    scheduleFlush(150);
  }

  var flushTimer = null;
  function scheduleFlush(ms) {
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, ms || 0);
  }

  async function flush() {
    if (R.flushing || !R.outbox.length || !configured()) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) { R.fails = Math.max(R.fails, 1); showStatus(); return; }
    R.flushing = true;
    var batch = R.outbox.filter(function (e) { return !e.inflight; }).slice(0, 60);
    batch.forEach(function (e) { e.inflight = true; });
    var notify = batch.some(function (e) { return e.notify; });
    try {
      var res = await apiPost({
        action: 'saveRemarks',
        edits: batch.map(function (e) { return { id: e.id, roid: e.roid, fields: e.fields, baseAt: e.baseAt, editedAt: e.editedAt, user: e.user, source: e.source, meta: e.meta }; })
      });
      if (!res.applied) { R.backendOld = true; throw new Error('Backend has no saveRemarks'); }
      R.backendOld = false;
      (res.rows || []).forEach(function (r) { if (r && r.roid) R.server[cleanId(r.roid)] = r; });
      var sent = {};
      batch.forEach(function (e) { sent[e.id] = 1; });
      R.outbox = R.outbox.filter(function (e) { return !sent[e.id]; });
      R.fails = 0; R.lastOk = Date.now(); R.lastError = '';
      saveOutbox(); saveCache(); rebuildShared();
      if (res.conflicts && res.conflicts.length) {
        var c = res.conflicts[0];
        toast('RO ' + c.roid + ': a newer change by ' + (c.keptBy || 'another user') + ' was kept' + (res.conflicts.length > 1 ? ' (+' + (res.conflicts.length - 1) + ' more)' : '') + '.', 'warning');
        rerender();
      } else if (notify) {
        toast('Saved for all users.', 'success');
      }
    } catch (err) {
      batch.forEach(function (e) { e.inflight = false; });
      R.fails++;
      R.lastError = err.message || String(err);
      saveOutbox();
      if (R.backendOld) legacySave(batch);
      var wait = Math.min(60000, 3000 * Math.pow(2, Math.min(R.fails - 1, 4)));
      clearTimeout(R.retryTimer);
      R.retryTimer = setTimeout(flush, wait);
      if (R.fails === 1 && notify && !R.backendOld) toast('No connection — your change is kept and will be saved automatically.', 'warning');
    } finally {
      R.flushing = false;
      showStatus();
      if (R.outbox.some(function (e) { return !e.inflight; }) && R.fails === 0) scheduleFlush(50);
    }
  }

  // Backend not updated yet: fall back to the old full-row save so nothing is lost
  async function legacySave(batch) {
    try {
      var rows = batch.map(function (e) {
        var v = viewRow(e.roid) || {};
        return { date: ymd(Date.now()), roid: e.roid, outletName: e.meta.outletName, salesArea: e.meta.salesArea, vendor: e.meta.vendor,
          responsibility: v.responsibility, remark: v.remark, targetDate: v.targetDate, bromaNo: v.bromaNo,
          updatedBy: e.user, updatedAt: new Date().toISOString(), territory: e.meta.territory || 'Belgaum' };
      });
      await apiPost({ action: 'saveRows', rows: rows });
      var sent = {};
      batch.forEach(function (e) { sent[e.id] = 1; });
      R.outbox = R.outbox.filter(function (e) { return !sent[e.id]; });
      R.fails = 0; R.lastOk = Date.now();
      saveOutbox(); showStatus();
    } catch (e) { /* keep queued */ }
  }

  var loading = null;
  async function loadRemarks(force) {
    if (!configured()) return false;
    if (loading) return loading;
    loading = (async function () {
      try {
        var res = await apiGet({ action: 'remarks', since: force ? '' : R.version }, 20000);
        R.lastOk = Date.now();
        if (res.unchanged) return false;
        if (!Array.isArray(res.rows)) {
          // old backend: answer of action "get" (rows of today) — still better than nothing
          R.backendOld = true;
          var old = await apiGet({ action: 'get', date: ymd(Date.now()), territory: 'Belgaum' }, 20000);
          var map0 = {};
          (old.rows || []).forEach(function (r) { var id = cleanId(r.roid); map0[id] = Object.assign({}, r, { roid: id, complaintDate: r.complaintDate || '' }); });
          R.server = map0;
        } else {
          R.backendOld = false;
          var map = {};
          res.rows.forEach(function (r) { var id = cleanId(r.roid); if (id) map[id] = r; });
          R.server = map;
          R.version = String(res.version || '');
        }
        R.loaded = true;
        window.dayMonitoringSyncState = window.dayMonitoringSyncState || {};
        window.dayMonitoringSyncState.lastSync = new Date();
        saveCache();
        rebuildShared();
        rerender();
        return true;
      } finally {
        loading = null;
        showStatus();
      }
    })();
    return loading;
  }

  async function poll(force) {
    if (!configured()) return;
    try {
      if (R.outbox.length) await flush();
      await loadRemarks(force);
    } catch (e) {
      R.lastError = e.message || String(e);
      showStatus();
    }
  }

  /* ------------------------------------------- replace the old sync functions */
  function installRemarkOverrides() {
    window.getSharedDayData = function (roid) { return (window.dayMonitoringShared || {})[String(roid)] || {}; };

    window.loadSharedDayMonitoring = async function (silent) {
      try {
        if (R.outbox.length) await flush();
        await loadRemarks(silent === false);
        if (silent === false) toast('Latest shared remarks loaded.', 'success');
      } catch (e) {
        if (silent === false) toast(e.message || 'Could not load shared data.', 'error');
      }
      startPolling();
    };

    window.saveSharedDayMonitoringRow = function (ro, responsibility, remark, targetDate, showMessage, bromaNo, entryDate) {
      var n = arguments.length;
      var roid = cleanId(ro && ro.roid);
      if (!roid) return Promise.resolve();
      var cur = viewRow(roid) || {};
      var want = { responsibility: responsibility || '', remark: remark || '', targetDate: normDate(targetDate) };
      if (n >= 6) want.bromaNo = bromaNo || '';
      if (n >= 7) want.complaintDate = normDate(entryDate);
      var fields = {};
      Object.keys(want).forEach(function (f) { if ((cur[f] || '') !== want[f]) fields[f] = want[f]; });
      queueEdit(ro, fields, n >= 6 ? 'outlets-status' : 'day-monitoring', !!showMessage);
      return Promise.resolve();
    };

    // Outlets Status Excel import calls this directly with "saveRows"
    var origApi = window.dayMonitoringApiRequest;
    window.dayMonitoringApiRequest = async function (method, payload) {
      if (method === 'POST' && payload && (!payload.action || payload.action === 'saveRows') && Array.isArray(payload.rows)) {
        payload.rows.forEach(function (r) {
          var roid = cleanId(r.roid);
          if (!roid) return;
          var cur = viewRow(roid) || {};
          var want = { responsibility: r.responsibility || '', remark: r.remark || '', targetDate: normDate(r.targetDate) };
          if (r.bromaNo != null) want.bromaNo = r.bromaNo || '';
          if (r.date) want.complaintDate = normDate(r.date);
          var fields = {};
          Object.keys(want).forEach(function (f) { if ((cur[f] || '') !== want[f]) fields[f] = want[f]; });
          queueEdit({ roid: roid, outlet_name: r.outletName, sales_area: r.salesArea, vendor: r.vendor }, fields, 'excel-import', false);
        });
        await flush();
        return { success: true, queued: R.outbox.length };
      }
      if (method === 'GET') {
        await loadRemarks(true);
        return { success: true, rows: Object.keys(window.dayMonitoringShared || {}).map(function (k) { return window.dayMonitoringShared[k]; }) };
      }
      return origApi ? origApi(method, payload) : { success: false };
    };

    function statusRows() {
      var list = (window.calculatedROs || []).filter(function (ro) { return ro.status === 'Partially Online' || ro.status === 'Offline'; });
      return list.map(function (ro) {
        return {
          roid: String(ro.roid), outletName: ro.outlet_name || '', salesArea: ro.sales_area || '', vendor: ro.vendor || '',
          status: ro.status || '', iot: ro.iot_status || '', uptime: Number(ro.uptime || 0),
          offlineMpd: Number(ro.off_mpd || 0), offlineTank: Number(ro.off_tnk || 0), territory: ro.territory || 'Belgaum'
        };
      });
    }

    // Keeps the daily archive (DayMonitoring sheet) current. Sends status only — never remarks.
    window.autoSyncDayMonitoringToCloud = async function (silent) {
      if (!configured() || R.backendOld) return;
      var rows = statusRows();
      if (!rows.length) return;
      try { await apiPost({ action: 'saveStatus', rows: rows }); }
      catch (e) { if (silent === false) toast(e.message || 'Status sync failed.', 'error'); }
    };

    window.saveDailyDayMonitoringToDrive = async function () {
      var rows = statusRows();
      if (!rows.length) { toast('No offline or partially online sites to save.', 'error'); return; }
      var btn = document.getElementById('save-day-monitoring-drive-btn');
      if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }
      try {
        if (R.outbox.length) await flush();
        var res = await apiPost({ action: 'saveDaily', date: ymd(Date.now()), territory: (window.calculatedROs[0] && window.calculatedROs[0].territory) || 'Belgaum', rows: rows });
        if (res.fileUrl) { toast('Daily data saved to Google Drive: ' + (res.fileName || 'archive file'), 'success'); window.open(res.fileUrl, '_blank'); }
        else toast('Daily monitoring data saved to Google Drive.', 'success');
      } catch (e) {
        toast(e.message || 'Could not save daily data to Google Drive.', 'error');
      } finally {
        if (btn) { btn.disabled = false; btn.innerHTML = 'Save Daily Data to Drive'; }
      }
    };

    window.startAutomaticDayMonitoringSync = function () { startPolling(); };
  }

  var pollTimer = null, statusTimer = null;
  function startPolling() {
    if (pollTimer) return;
    var tick = function () {
      clearTimeout(pollTimer);
      pollTimer = setTimeout(function () { poll(false).finally(tick); }, document.hidden ? 60000 : 15000);
    };
    tick();
    if (!statusTimer) {
      statusTimer = setInterval(function () { window.autoSyncDayMonitoringToCloud(true); }, 10 * 60000);
      setTimeout(function () { window.autoSyncDayMonitoringToCloud(true); }, 8000);
    }
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { poll(false); syncHistory(false); } });
  window.addEventListener('online', function () { R.fails = 0; poll(false); flushHistory(); });

  /* ===================================================================== */
  /*  2. UPTIME HISTORY                                                     */
  /* ===================================================================== */
  var HS_STATE = 'bpcl_hist_sync_v2', HS_OUTBOX = 'cloud_hist_outbox_v2';
  var MAX_DAYS = 180, FULL_DAYS = 7, THIN_MS = 3 * 3600000;
  var HS = LS.get(HS_STATE, null) || { indexVersion: '', days: {}, backfill: '' };
  var Hst = { syncing: null, pushing: false, outbox: [], done: 0, total: 0, lastSync: 0, error: '', fails: 0 };

  function saveHS() { LS.set(HS_STATE, HS); }
  function getDB() { return (typeof DB !== 'undefined') ? DB : window.DB; }
  async function dbReady() { var db = getDB(); if (!db) return null; if (!db.db) { try { await db.open(); } catch (e) { return null; } } return db; }

  var CODE_LABEL = { F: 'Fully Online', P: 'Partially Online', O: 'Offline' };
  function colvCode(v) {
    var s = String(v == null ? '' : v).trim().toLowerCase();
    if (!s) return '';
    if (s.indexOf('part') !== -1) return 'P';
    if (s.indexOf('off') !== -1) return 'O';
    if (s.indexOf('on') !== -1) return 'F';
    return '';
  }
  function n3(v) { v = Number(v); return isFinite(v) ? Math.round(v * 1000) / 1000 : 0; }
  function compactRows(rawRows) {
    var rows = [], meta = {};
    (rawRows || []).forEach(function (r) {
      var id = cleanId(r.roid);
      if (!id || r.onb_mpd === undefined) return;
      rows.push([id, n3(r.onb_mpd), n3(r.onl_mpd), n3(r.onb_tnk), n3(r.onl_tnk), colvCode(r.ro_online_status), /^yes$/i.test(String(r.auto_rsp || '').trim()) ? 1 : 0]);
      meta[id] = [r.outlet_name || '', r.sales_area || '', r.vendor || '', r.territory || ''];
    });
    return { rows: rows, meta: meta };
  }
  function effTime(rec) {
    var t = +rec.timestamp, da = +rec.dataAt;
    return (da && da <= t && t - da <= 6 * 3600000) ? da : t;
  }

  async function loadHistOutbox() {
    var db = await dbReady();
    if (!db) return;
    try { Hst.outbox = (await db.get('config', HS_OUTBOX)) || []; } catch (e) { Hst.outbox = []; }
  }
  async function saveHistOutbox() {
    var db = await dbReady();
    if (db) { try { await db.set('config', HS_OUTBOX, Hst.outbox); } catch (e) { /* ignore */ } }
  }

  /** Called after each sheet sync / upload that saved a history record. */
  async function pushRecord(rec, src) {
    if (!rec || !Array.isArray(rec.rawData) || !configured()) return;
    var c = compactRows(rec.rawData);
    if (!c.rows.length) return;
    Hst.outbox.push({ t: effTime(rec), rows: c.rows, meta: c.meta, src: src || (rec.fileBlob ? 'upload' : 'sync') });
    if (Hst.outbox.length > 40) Hst.outbox = Hst.outbox.slice(-40);
    await saveHistOutbox();
    flushHistory();
  }

  async function flushHistory() {
    if (Hst.pushing || !Hst.outbox.length || !configured()) return;
    Hst.pushing = true;
    try {
      while (Hst.outbox.length) {
        var batch = Hst.outbox.slice(0, 4);
        await apiPost({ action: 'pushHistory', readings: batch }, 90000);
        Hst.outbox = Hst.outbox.slice(batch.length);
        await saveHistOutbox();
        Hst.fails = 0;
      }
      setTimeout(function () { syncHistory(false); }, 2000);
    } catch (e) {
      Hst.fails++;
      Hst.error = e.message || String(e);
      setTimeout(flushHistory, Math.min(300000, 15000 * Hst.fails));
    } finally {
      Hst.pushing = false;
    }
  }

  /* ---- day file → history records ---- */
  function telemetryStatus(onbM, onlM, onbT, onlT) {
    var onb = onbM + onbT, onl = onlM + onlT;
    if (onb > 0 && onl > 0) return onl >= onb ? 'Fully Online' : 'Partially Online';
    return 'Offline';
  }
  function expandRow(r, m) {
    m = m || [];
    return {
      roid: r[0], outlet_name: m[0] || '', sales_area: m[1] || 'Unmapped', vendor: m[2] || '', territory: m[3] || '',
      onb_mpd: r[1], onl_mpd: r[2], onb_tnk: r[3], onl_tnk: r[4],
      ro_online_status: CODE_LABEL[r[5]] || '', status: telemetryStatus(r[1], r[2], r[3], r[4]),
      auto_rsp: r[6] ? 'Yes' : 'No'
    };
  }
  function metricsOf(rows) {
    var m = { totalROs: 0, fullyOnline: 0, partiallyOnline: 0, offline: 0, onbM: 0, onlM: 0, onbT: 0, onlT: 0, rsp: 0 };
    rows.forEach(function (r) {
      m.totalROs++;
      if (r.status === 'Fully Online') m.fullyOnline++; else if (r.status === 'Partially Online') m.partiallyOnline++; else m.offline++;
      m.onbM += r.onb_mpd; m.onlM += r.onl_mpd; m.onbT += r.onb_tnk; m.onlT += r.onl_tnk;
      if (r.auto_rsp === 'Yes') m.rsp++;
    });
    return {
      totalROs: m.totalROs, fullyOnline: m.fullyOnline, partiallyOnline: m.partiallyOnline, offline: m.offline,
      uptime: (m.onbM + m.onbT) ? (m.onlM + m.onlT) / (m.onbM + m.onbT) : 0,
      mpdUptime: m.onbM ? m.onlM / m.onbM : 0,
      tankUptime: m.onbT ? m.onlT / m.onbT : 0,
      autoRspPct: m.totalROs ? m.rsp / m.totalROs : 0
    };
  }
  function statusSig(state) {
    var ids = Object.keys(state).sort(), s = '';
    for (var i = 0; i < ids.length; i++) {
      var r = state[ids[i]];
      s += ids[i] + (r[5] || telemetryStatus(r[1], r[2], r[3], r[4]).charAt(0)) + ',';
    }
    return s;
  }
  var SRC_LABEL = { server: 'Cloud history (Google Sheet)', sync: 'Cloud history (dashboard sync)', upload: 'Cloud history (uploaded file)', capture: 'Cloud history (10 PM capture)' };

  function recordsFromDay(date, data) {
    var readings = (data.readings || []), state = {}, snaps = [];
    readings.forEach(function (rd) {
      if (rd.f) { state = {}; rd.f.forEach(function (r) { state[r[0]] = r; }); }
      else {
        state = Object.assign({}, state);
        (rd.d || []).forEach(function (r) { state[r[0]] = r; });
        (rd.x || []).forEach(function (id) { delete state[id]; });
      }
      snaps.push({ t: rd.t, src: rd.src, state: state });
    });
    snaps.sort(function (a, b) { return a.t - b.t; });
    var old = date < ymd(Date.now() - FULL_DAYS * 86400000);
    var keep = snaps;
    if (old && snaps.length > 2) {
      keep = [];
      var lastSig = null, lastT = 0;
      snaps.forEach(function (s, i) {
        var sig = statusSig(s.state);
        if (sig !== lastSig || s.t - lastT >= THIN_MS || i === snaps.length - 1) { keep.push(s); lastSig = sig; lastT = s.t; }
      });
    }
    var meta = data.meta || {};
    return keep.map(function (s) {
      var raw = Object.keys(s.state).map(function (id) { return expandRow(s.state[id], meta[id]); });
      var d = new Date(s.t);
      return {
        id: s.t, timestamp: s.t, date: date, time: pad(d.getHours()) + ':' + pad(d.getMinutes()),
        filename: SRC_LABEL[s.src] || 'Cloud history', cloud: true, src: s.src,
        metrics: metricsOf(raw), rawData: raw, dataAt: s.t
      };
    });
  }

  /** Replace this day's cloud records; drop local sync copies of the same readings. */
  function mergeDayIntoDB(db, date, recs) {
    return new Promise(function (resolve, reject) {
      var times = recs.map(function (r) { return r.timestamp; });
      var near = function (t) { for (var i = 0; i < times.length; i++) if (Math.abs(times[i] - t) <= 120000) return times[i]; return null; };
      var skip = {};
      var tx = db.db.transaction('history', 'readwrite');
      var store = tx.objectStore('history');
      var req = store.index('date').openCursor(IDBKeyRange.only(date));
      req.onsuccess = function (e) {
        var cur = e.target.result;
        if (cur) {
          var v = cur.value;
          if (v.cloud) cur.delete();
          else if (Array.isArray(v.rawData)) {
            var m = near(effTime(v));
            if (m !== null) {
              if (v.fileBlob) skip[m] = 1;            // keep the uploaded file (it can be downloaded)
              else if (/Live_Sync/i.test(v.filename || '')) cur.delete();
            }
          }
          cur.continue();
        } else {
          recs.forEach(function (r) {
            if (skip[r.timestamp]) return;
            store.put(r);
          });
        }
      };
      req.onerror = function () { reject(req.error); };
      tx.oncomplete = function () { resolve(); };
      tx.onerror = function () { reject(tx.error); };
      tx.onabort = function () { reject(tx.error || new Error('aborted')); };
    });
  }

  async function fetchDays(dates) {
    var gz = typeof DecompressionStream !== 'undefined';
    var res = await apiGet({ action: 'historyDays', dates: dates.join(','), gz: gz ? '1' : '0' }, 90000);
    if (res.gz) return JSON.parse(await gunzipB64(res.gz));
    return { days: res.days || {}, more: res.more || [] };
  }

  async function syncHistory(force) {
    if (!configured()) return;
    if (Hst.syncing) return Hst.syncing;
    Hst.syncing = (async function () {
      var db = await dbReady();
      if (!db) return;
      try {
        var idx = await apiGet({ action: 'historyIndex', since: force ? '' : HS.indexVersion }, 30000);
        if (!idx.days && !idx.unchanged) return; // old backend
        Hst.lastSync = Date.now();
        if (idx.unchanged) return;
        var cutoff = ymd(Date.now() - MAX_DAYS * 86400000);
        var want = idx.days.filter(function (d) { return d[0] >= cutoff && String(HS.days[d[0]] || '') !== String(d[2]); })
          .map(function (d) { return d[0]; }).sort().reverse(); // newest first
        Hst.total = want.length; Hst.done = 0;
        var isMob = (typeof navigator !== 'undefined' && navigator.deviceMemory && navigator.deviceMemory <= 4) || (typeof window !== 'undefined' && window.innerWidth <= 768);
        var batchSize = isMob ? 2 : 5;
        var changed = 0;
        while (want.length) {
          var batch = want.splice(0, batchSize);
          var res = await fetchDays(batch);
          (res.more || []).forEach(function (d) { if (want.indexOf(d) === -1) want.unshift(d); });
          for (var date in res.days) {
            var day = res.days[date];
            delete res.days[date];
            if (!day || !day.json) continue;
            var upd = day.upd;
            var recs = recordsFromDay(date, JSON.parse(day.json));
            day = null;
            await mergeDayIntoDB(db, date, recs);
            recs = null;
            HS.days[date] = upd;
            Hst.done++; changed++;
            saveHS();
            await new Promise(function (r) { setTimeout(r, 30); });
          }
          if (changed) { db.invalidate(); notifyPages(false); }
        }
        HS.indexVersion = String(idx.version || '');
        saveHS();
        if (changed) { db.invalidate(); notifyPages(true); }
        Hst.error = '';
        backfill(); // once per device
      } catch (e) {
        Hst.error = e.message || String(e);
        console.warn('[CloudSync] history sync failed', e);
      }
    })().finally(function () { Hst.syncing = null; });
    return Hst.syncing;
  }

  var notifyTimer = null;
  function notifyPages(final) {
    clearTimeout(notifyTimer);
    notifyTimer = setTimeout(function () {
      var active = document.querySelector('.tab-panel.active');
      var id = active ? active.id : '';
      if (id === 'tab-performance-trend' && typeof window.loadUploadHistory === 'function') window.loadUploadHistory();
      // While downloading many days, rebuild Outlet History after the newest first batch and at the end (prevents mobile thrashing)
      if ((final || Hst.done <= 6) && typeof window.onOutletHistoryDataUpdated === 'function') window.onOutletHistoryDataUpdated();
      if (id === 'tab-comparison' && typeof window.render3DayComparison === 'function') window.render3DayComparison({ reload: true });
      if (final && Hst.total > 3) toast('Shared history updated (' + Hst.done + ' day' + (Hst.done > 1 ? 's' : '') + ').', 'success');
    }, final ? 200 : 1500);
  }

  /** Upload the history this device already has (once), so every user gets it. */
  var backfilling = false;
  async function backfill() {
    if (HS.backfill === 'done' || backfilling || !configured()) return;
    backfilling = true;
    try {
      var db = await dbReady();
      if (!db) return;
      var since = Number(HS.backfill || 0);
      var isEligible = function (r) {
        if (!r || r.cloud || !Array.isArray(r.rawData) || !r.rawData.length || r.rawData[0].onb_mpd === undefined) return false;
        if (r.fileBlob && r.fileBlob.size < 200 && /^Belgaum_Territory_RawData_/.test(r.filename || '')) return false; // demo data
        return effTime(r) > since;
      };
      var list = [];
      if (typeof db.forEachRecord === 'function') {
        await db.forEachRecord(function (r) {
          if (isEligible(r)) list.push({ rawData: r.rawData, timestamp: r.timestamp, dataAt: r.dataAt, fileBlob: r.fileBlob });
        });
      } else {
        list = (await db.getAllRecords()).filter(isEligible);
      }
      list.sort(function (a, b) { return effTime(a) - effTime(b); });

      // 10 PM captures from the Comparison page
      var caps = null;
      try { caps = await db.get('config', 'bpcl_eod_snapshots_v4'); } catch (e) { caps = null; }
      var capReadings = [];
      if (caps && HS.backfillCaps !== 'done') {
        Object.keys(caps).forEach(function (date) {
          var s = caps[date];
          if (!s || !s.records || (s.source && s.source !== 'capture' && s.source !== 'import')) return;
          var t = new Date(date + 'T' + (s.time || '22:00') + ':00').getTime();
          var rows = [], meta = {};
          Object.keys(s.records).forEach(function (cc) {
            var r = s.records[cc];
            if (r.onb_mpd === undefined) return;
            rows.push([cleanId(cc), n3(r.onb_mpd), n3(r.onl_mpd), n3(r.onb_tnk), n3(r.onl_tnk), colvCode(r.colv_raw || r.colv), 0]);
            meta[cleanId(cc)] = [r.name || '', r.area || '', r.vendor || '', r.territory || ''];
          });
          if (rows.length && !isNaN(t)) capReadings.push({ t: t, rows: rows, meta: meta, src: 'capture' });
        });
      }

      for (var i = 0; i < list.length; i += 4) {
        var batch = list.slice(i, i + 4).map(function (r) {
          var c = compactRows(r.rawData);
          return { t: effTime(r), rows: c.rows, meta: c.meta, src: r.fileBlob ? 'upload' : 'sync' };
        }).filter(function (x) { return x.rows.length; });
        if (batch.length) await apiPost({ action: 'pushHistory', readings: batch }, 120000);
        HS.backfill = String(effTime(list[Math.min(i + 3, list.length - 1)]));
        saveHS();
      }
      for (var j = 0; j < capReadings.length; j += 4) {
        await apiPost({ action: 'pushHistory', readings: capReadings.slice(j, j + 4) }, 120000);
      }
      HS.backfillCaps = 'done';
      HS.backfill = 'done';
      saveHS();
      if (list.length || capReadings.length) setTimeout(function () { syncHistory(false); }, 1500);
    } catch (e) {
      console.warn('[CloudSync] history upload of this device paused', e);
    } finally {
      backfilling = false;
    }
  }

  function historyStatus() {
    if (!configured()) return '';
    if (Hst.syncing && Hst.total) return 'Shared history: downloading ' + Hst.done + ' / ' + Hst.total + ' days…';
    if (Hst.error) return 'Shared history: last sync failed (' + Hst.error + ') — will retry';
    if (Hst.outbox.length) return 'Shared history: ' + Hst.outbox.length + ' reading(s) waiting to upload';
    if (Hst.lastSync) return 'Shared history: up to date (' + new Date(Hst.lastSync).toLocaleTimeString() + ')';
    return 'Shared history: connecting…';
  }

  /* ------------------------------------------------------------------ start */
  window.CloudSync = {
    pushRecord: pushRecord,
    syncHistory: syncHistory,
    loadRemarks: loadRemarks,
    flush: flush,
    historyStatus: historyStatus,
    remarksStatus: statusText,
    pending: function () { return { remarks: R.outbox.length, history: Hst.outbox.length }; },
    _state: { R: R, Hst: Hst, HS: HS }
  };

  // Replace the old sync functions right away (app.js is already loaded)
  installRemarkOverrides();

  function init() {
    if (R.loaded || R.outbox.length) rebuildShared();
    showStatus();
    if (!configured()) return;
    poll(true).then(function () { startPolling(); });
    setTimeout(async function () {
      if (window.__sheetSync && window.__sheetSync.busy) {
        try { await window.__sheetSync.busy; } catch (e) { /* ignore */ }
      }
      await loadHistOutbox();
      flushHistory();
      syncHistory(false);
    }, 4000);
    setInterval(function () { if (!document.hidden) syncHistory(false); }, 10 * 60000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
