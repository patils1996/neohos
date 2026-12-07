/**
 * BPCL Automation Dashboard - Shared Day Monitoring backend
 *
 * Deploy as: Web app
 * Execute as: Me
 * Who has access: Anyone
 *
 * This script stores today's Dependency/Responsibility + Remarks in a
 * shared Google Sheet and creates a daily CSV snapshot in Google Drive.
 */

const CONFIG = {
  API_KEY: 'BPCL_Auto1312',
  DATA_SHEET: 'DayMonitoring',
  SNAPSHOT_SHEET: 'DayMonitoringSnapshots',
  DRIVE_FOLDER: 'BPCL Uptime Backups',
  DRIVE_FOLDER_ID: '1x3giWLl-yft4JiXrVwaJURbDi7UYkvG-'
};

function doGet(e) {
  try {
    validateKey_(e && e.parameter ? e.parameter.apiKey : '');
    const action = (e.parameter && e.parameter.action) || 'get';

    // ---- Tank Stock Google Drive Sync (RO-Wise Tank Stock menu) ----
    if (action === 'getTankStockFiles') {
      const folderId = (e.parameter && e.parameter.folderId) || '17C1s0lqJ0jCZqc_xmRB2H_YGOro1pUk4';
      const folder = DriveApp.getFolderById(folderId);
      const files = folder.getFiles();
      const result = {};
      while (files.hasNext()) {
        const file = files.next();
        const name = file.getName();
        if (name.endsWith('.xlsx')) {
          result[name] = {
            name: name,
            id: file.getId(),
            updated: file.getLastUpdated().toISOString(),
            base64: Utilities.base64Encode(file.getBlob().getBytes())
          };
        }
      }
      return json_({success: true, folderId: folderId, files: result});
    }

    // ---- Shared data v2 (same data for every user) ----
    if (action === 'remarks') return json_(apiGetRemarks_(e.parameter.since));
    if (action === 'historyIndex') return json_(apiHistoryIndex_(e.parameter.since));
    if (action === 'historyDays') return historyDaysOutput_(e.parameter.dates, e.parameter.gz === '1');
    if (action === 'ping') return json_({success:true, serverTime:new Date().toISOString(), version:3,
      live: propGet_('FIREBASE_DB_URL') ? { dbUrl: propGet_('FIREBASE_DB_URL').replace(/\/+$/, '') } : null});

    if (action !== 'get') return json_({success:false, message:'Unsupported GET action'});

    // Older dashboard versions: answer with the shared current remarks of every RO,
    // so they show the same data as everyone else.
    return json_({success:true, rows:legacyRemarkRows_()});
  } catch (err) {
    return json_({success:false, message:String(err.message || err)});
  }
}

function doPost(e) {
  try {
    const params = e && e.parameter ? e.parameter : {};
    validateKey_(params.apiKey);

    let payload = JSON.parse(params.payload || '{}');
    if (payload.gz) payload = JSON.parse(Utilities.ungzip(Utilities.newBlob(Utilities.base64Decode(payload.gz), 'application/x-gzip')).getDataAsString());
    const action = payload.action || params.action || 'saveRows';

    // ---- Shared data v2 ----
    if (action === 'saveRemarks') return json_(apiSaveRemarks_(payload));
    if (action === 'saveStatus') {
      upsertStatusRows_(Array.isArray(payload.rows) ? payload.rows : []);
      return json_({success:true});
    }
    if (action === 'pushHistory') return json_(apiPushHistory_(payload));

    if (action === 'saveRows') {
      // Older dashboard versions. Remark fields are only taken when the edit is
      // newer than what is stored, so an old browser's background re-upload can
      // no longer overwrite somebody else's newer remark.
      const rows = Array.isArray(payload.rows) ? payload.rows : [];
      legacySaveRows_(rows);
      return json_({success:true, saved:rows.length});
    }

    if (action === 'saveDaily') {
      const rows = Array.isArray(payload.rows) ? payload.rows : [];
      upsertStatusRows_(rows);
      const date = payload.date || today_();
      const territory = payload.territory || 'Belgaum';
      const file = createDailySnapshot_(date, territory);
      return json_({
        success:true,
        saved:rows.length,
        fileId:file.id,
        fileName:file.name,
        fileUrl:file.url
      });
    }

    // ---- WhatsApp dealer alerts (Monitoring menu) ----
    if (action === 'waStatus') {
      return json_(waStatus_(payload.date || today_()));
    }
    if (action === 'saveContacts') {
      return json_(waSaveContacts_(payload));
    }
    if (action === 'sendAlerts') {
      return json_(waSendAlerts_(payload));
    }

    return json_({success:false, message:'Unsupported POST action: ' + action});
  } catch (err) {
    return json_({success:false, message:String(err.message || err)});
  }
}

function validateKey_(key) {
  if (!CONFIG.API_KEY || CONFIG.API_KEY === 'CHANGE_THIS_KEY') {
    throw new Error('Configure API_KEY in Code.gs before deployment.');
  }
  if (String(key || '') !== String(CONFIG.API_KEY)) {
    throw new Error('Unauthorized request.');
  }
}

function getSpreadsheet_() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('SPREADSHEET_ID');

  if (id) return SpreadsheetApp.openById(id);

  const ss = SpreadsheetApp.create('BPCL Automation Shared Day Monitoring');
  props.setProperty('SPREADSHEET_ID', ss.getId());
  setupSheets_(ss);
  return ss;
}

function setupSheets_(ss) {
  let sheet = ss.getSheetByName(CONFIG.DATA_SHEET);
  if (!sheet) sheet = ss.insertSheet(CONFIG.DATA_SHEET);
  const headers = [
    'Date','ROID','Outlet Name','Sales Area','Vendor','Status','IOT/WFCC',
    'Uptime','Offline MPD','Offline Tank','Responsibility','Remark',
    'Updated By','Updated At','Territory','Target Date','BROMA No','Complaint Date'
  ];
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(headers);
    sheet.setFrozenRows(1);
  } else {
    const firstRow = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    ['Target Date', 'BROMA No', 'Complaint Date'].forEach(function (h, k) {
      if (firstRow.indexOf(h) === -1) sheet.getRange(1, 16 + k).setValue(h);
    });
  }

  let snapshots = ss.getSheetByName(CONFIG.SNAPSHOT_SHEET);
  if (!snapshots) snapshots = ss.insertSheet(CONFIG.SNAPSHOT_SHEET);
  if (snapshots.getLastRow() === 0) {
    snapshots.appendRow(['Date','Territory','File Name','File ID','Drive URL','Created At']);
    snapshots.setFrozenRows(1);
  }
}

function getRows_(date, territory) {
  const ss = getSpreadsheet_();
  setupSheets_(ss);
  const sheet = ss.getSheetByName(CONFIG.DATA_SHEET);
  const values = sheet.getDataRange().getValues();
  if (values.length <= 1) return [];

  const headers = values[0];
  const rows = [];
  for (let i = 1; i < values.length; i++) {
    const obj = {};
    headers.forEach((h, j) => obj[h] = values[i][j]);
    const rowDate = normalizeDate_(obj['Date']);
    const rowTerritory = String(obj['Territory'] || '');
    if (rowDate === date && (!territory || territory === '*' || rowTerritory === territory)) {
      rows.push({
        date: rowDate,
        roid: String(obj['ROID'] || ''),
        outletName: String(obj['Outlet Name'] || ''),
        salesArea: String(obj['Sales Area'] || ''),
        vendor: String(obj['Vendor'] || ''),
        status: String(obj['Status'] || ''),
        iot: String(obj['IOT/WFCC'] || ''),
        uptime: Number(obj['Uptime'] || 0),
        offlineMpd: Number(obj['Offline MPD'] || 0),
        offlineTank: Number(obj['Offline Tank'] || 0),
        responsibility: String(obj['Responsibility'] || ''),
        remark: String(obj['Remark'] || ''),
        targetDate: String(obj['Target Date'] || ''),
        updatedBy: String(obj['Updated By'] || ''),
        updatedAt: obj['Updated At'] instanceof Date ? obj['Updated At'].toISOString() : String(obj['Updated At'] || ''),
        territory: rowTerritory,
        bromaNo: String(obj['BROMA No'] || ''),
        complaintDate: normalizeDate_(obj['Complaint Date'] || '')
      });
    }
  }
  // Today's rows always carry the current shared remarks (one source of truth).
  if (date === today_()) {
    const state = readRemarks_().map;
    rows.forEach(r => {
      const st = state[r.roid];
      if (!st) return;
      r.responsibility = st.responsibility; r.remark = st.remark; r.targetDate = st.targetDate;
      r.bromaNo = st.bromaNo; r.complaintDate = st.complaintDate;
      r.updatedBy = st.updatedBy || r.updatedBy; r.updatedAt = st.updatedAt || r.updatedAt;
    });
  }
  return rows;
}

function upsertRows_(rows) {
  if (!rows.length) return;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);

  try {
    const ss = getSpreadsheet_();
    setupSheets_(ss);
    const sheet = ss.getSheetByName(CONFIG.DATA_SHEET);
    const data = sheet.getDataRange().getValues();
    const existing = new Map();

    for (let i = 1; i < data.length; i++) {
      const key = normalizeDate_(data[i][0]) + '|' + String(data[i][1]) + '|' + String(data[i][14] || '');
      existing.set(key, i + 1);
    }

    rows.forEach(r => {
      const date = r.date || today_();
      const territory = r.territory || 'Belgaum';
      const values = [
        date,
        String(r.roid || ''),
        String(r.outletName || ''),
        String(r.salesArea || ''),
        String(r.vendor || ''),
        String(r.status || ''),
        String(r.iot || ''),
        Number(r.uptime || 0),
        Number(r.offlineMpd || 0),
        Number(r.offlineTank || 0),
        String(r.responsibility || ''),
        String(r.remark || ''),
        String(r.updatedBy || 'Unknown User'),
        r.updatedAt ? new Date(r.updatedAt) : new Date(),
        territory,
        String(r.targetDate || '')
      ];
      const key = date + '|' + String(r.roid || '') + '|' + territory;
      const rowNo = existing.get(key);
      if (rowNo) sheet.getRange(rowNo, 1, 1, values.length).setValues([values]);
      else {
        sheet.appendRow(values);
        existing.set(key, sheet.getLastRow());
      }
    });
  } finally {
    lock.releaseLock();
  }
}

function createDailySnapshot_(date, territory) {
  const rows = getRows_(date, territory);
  const folder = getOrCreateFolder_(CONFIG.DRIVE_FOLDER);
  const fileName = 'Automation_Day_Monitoring_' + date + '.csv';

  const headers = [
    'Date','ROID','Outlet Name','Sales Area','Vendor','Status','IOT/WFCC',
    'Uptime %','Offline MPD','Offline Tank','Responsibility','Remark',
    'Target Date','BROMA No','Complaint Date','Updated By','Updated At','Territory'
  ];

  const lines = [headers.map(csv_).join(',')];
  rows.forEach(r => {
    lines.push([
      r.date, r.roid, r.outletName, r.salesArea, r.vendor, r.status, r.iot,
      (Number(r.uptime || 0) * 100).toFixed(2) + '%',
      r.offlineMpd, r.offlineTank, r.responsibility, r.remark,
      r.targetDate || '', r.bromaNo || '', r.complaintDate || '',
      r.updatedBy, r.updatedAt, r.territory
    ].map(csv_).join(','));
  });

  const blob = Utilities.newBlob(
    lines.join('\r\n'),
    'text/csv',
    fileName
  );

  // Replace the same day's snapshot rather than generating endless duplicates.
  const old = folder.getFilesByName(fileName);
  while (old.hasNext()) old.next().setTrashed(true);

  const file = folder.createFile(blob);
  const ss = getSpreadsheet_();
  setupSheets_(ss);
  const snapshotSheet = ss.getSheetByName(CONFIG.SNAPSHOT_SHEET);
  const snapshotValues = snapshotSheet.getDataRange().getValues();
  for (let i = snapshotValues.length - 1; i >= 1; i--) {
    if (normalizeDate_(snapshotValues[i][0]) === date && String(snapshotValues[i][1] || '') === String(territory || '')) {
      snapshotSheet.deleteRow(i + 1);
    }
  }
  snapshotSheet.appendRow([
    date, territory, fileName, file.getId(), file.getUrl(), new Date()
  ]);

  return {id:file.getId(), name:fileName, url:file.getUrl()};
}

function getOrCreateFolder_(name) {
  if (CONFIG.DRIVE_FOLDER_ID) {
    try {
      return DriveApp.getFolderById(CONFIG.DRIVE_FOLDER_ID);
    } catch (e) {
      // Fall back to name-based creation if the configured folder is inaccessible.
    }
  }
  const folders = DriveApp.getFoldersByName(name);
  return folders.hasNext() ? folders.next() : DriveApp.createFolder(name);
}

function normalizeDate_(value) {
  if (value instanceof Date) {
    return Utilities.formatDate(value, Session.getScriptTimeZone(), 'yyyy-MM-dd');
  }
  const s = String(value || '').trim();
  if (!s) return '';
  // Handles common ISO timestamp values.
  if (s.indexOf('T') > 0) return s.substring(0, 10);
  return s.substring(0, 10);
}

function today_() {
  return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

function csv_(value) {
  const s = String(value == null ? '' : value);
  return '"' + s.replace(/"/g, '""') + '"';
}

function json_(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Creates the automatic daily Google Drive backup trigger.
 * The trigger runs independently of the GitHub Pages website/browser.
 * Run setupBackend() once after deployment; it installs this trigger.
 */
function installDailyBackupTrigger_() {
  const handler = 'automaticDailyBackup';
  ScriptApp.getProjectTriggers().forEach(function(trigger) {
    if (trigger.getHandlerFunction() === handler) {
      ScriptApp.deleteTrigger(trigger);
    }
  });

  ScriptApp.newTrigger(handler)
    .timeBased()
    .everyDays(1)
    .atHour(23)
    .nearMinute(55)
    .create();
}

/**
 * Runs automatically every day around 11:55 PM in the Apps Script project
 * timezone. It creates/replaces the day's Day Monitoring archive in Drive.
 */
function automaticDailyBackup() {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const date = today_();
    const ss = getSpreadsheet_();
    setupSheets_(ss);
    freezeRemarksIntoDay_(date); // DayMonitoring keeps a correct per-day archive
    const sheet = ss.getSheetByName(CONFIG.DATA_SHEET);
    const values = sheet.getDataRange().getValues();

    // Back up every territory represented in the shared data for today.
    const territories = {};
    for (let i = 1; i < values.length; i++) {
      if (normalizeDate_(values[i][0]) === date) {
        territories[String(values[i][14] || 'Belgaum')] = true;
      }
    }

    const names = Object.keys(territories);
    if (!names.length) {
      // Still create an archive marker so the trigger can be monitored.
      const folder = getOrCreateFolder_(CONFIG.DRIVE_FOLDER);
      const fileName = 'Automation_Day_Monitoring_' + date + '_NO_DATA.txt';
      const old = folder.getFilesByName(fileName);
      while (old.hasNext()) old.next().setTrashed(true);
      folder.createFile(fileName, 'Automatic backup ran successfully at ' + new Date().toISOString() + '\nNo shared Day Monitoring rows were available for ' + date + '.');
      return;
    }

    names.forEach(function(territory) {
      createDailySnapshot_(date, territory);
    });
    try { writeHistoryDayCsv_(date); } catch (err) { Logger.log('History CSV not written: ' + err); }
  } finally {
    lock.releaseLock();
  }
}

/** Run this manually to test the Drive archive without waiting for the trigger. */
function testDailyBackupNow() {
  automaticDailyBackup();
  Logger.log('Manual automatic-backup test completed for ' + today_());
}

/**
 * Run this ONCE manually from the Apps Script editor after adding your API key.
 * It creates the shared spreadsheet immediately and stores its ID.
 */
function setupBackend() {
  const ss = getSpreadsheet_();
  setupSheets_(ss);
  Logger.log('Shared spreadsheet: ' + ss.getUrl());
  Logger.log('Drive folder: ' + getOrCreateFolder_(CONFIG.DRIVE_FOLDER).getUrl());
  installDailyBackupTrigger_();
  Logger.log('Automatic daily backup trigger installed for approximately 11:55 PM.');
  setupSharedDataV2();
}

/* =====================================================================
 * WhatsApp dealer alerts (Monitoring menu)
 * ---------------------------------------------------------------------
 * Script Properties (Project Settings > Script properties):
 *   WA_TOKEN            WhatsApp Cloud API permanent access token   (required)
 *   WA_PHONE_NUMBER_ID  Sender phone-number ID from Meta            (required)
 *   WA_TEMPLATE         Approved template name (default ro_automation_alert)
 *   WA_LANG             Template language code (default en)
 *   WA_MODE             template (default) | text  (text only works inside a 24h chat window)
 *   WA_DAILY_LIMIT      Max alerts per day for the whole territory (default 300)
 *   ADMIN_KEY           Secret needed to upload dealer numbers from the dashboard
 *   WA_TEST_NUMBER      Your own number, used by testWhatsAppAlert()
 *
 * Safety: the dashboard's API key is visible in public JS, so this backend
 *  - only sends to numbers in its own DealerContacts sheet (looked up by ROID),
 *  - builds the message text itself from the alert type and equipment counts,
 *  - de-duplicates per ROID + alert type per day and caps alerts per RO and per day,
 *  - never returns full phone numbers (masked only).
 * ===================================================================== */

const WA = {
  CONTACTS_SHEET: 'DealerContacts',
  LOG_SHEET: 'WhatsAppAlertLog',
  GRAPH_VERSION: 'v21.0',
  KINDS: ['OFFLINE', 'MPD', 'ATG', 'MPD_ATG', 'PARTIAL'],
  SIGNATURE: 'BPCL Belgaum Territory Retail Engineering.'
};

function waProps_() {
  const p = PropertiesService.getScriptProperties();
  return {
    token: p.getProperty('WA_TOKEN') || '',
    phoneId: p.getProperty('WA_PHONE_NUMBER_ID') || '',
    template: p.getProperty('WA_TEMPLATE') || 'ro_automation_alert',
    lang: p.getProperty('WA_LANG') || 'en',
    mode: (p.getProperty('WA_MODE') || 'template').toLowerCase(),
    dailyLimit: Number(p.getProperty('WA_DAILY_LIMIT') || 300),
    adminKey: p.getProperty('ADMIN_KEY') || '',
    testNumber: p.getProperty('WA_TEST_NUMBER') || ''
  };
}

function waSheets_() {
  const ss = getSpreadsheet_();
  let c = ss.getSheetByName(WA.CONTACTS_SHEET);
  if (!c) {
    c = ss.insertSheet(WA.CONTACTS_SHEET);
    c.appendRow(['ROID', 'Dealer Name', 'WhatsApp Number', 'Active', 'Updated At', 'Updated By']);
    c.setFrozenRows(1);
    c.getRange('C:C').setNumberFormat('@'); // keep numbers as text
  }
  let l = ss.getSheetByName(WA.LOG_SHEET);
  if (!l) {
    l = ss.insertSheet(WA.LOG_SHEET);
    l.appendRow(['Date', 'Time', 'ROID', 'Outlet', 'Alert Type', 'Status', 'Previous Status', 'To', 'Result', 'Detail', 'Message ID', 'Sent By']);
    l.setFrozenRows(1);
  }
  return { contacts: c, log: l };
}

function waNormPhone_(v) {
  let d = String(v == null ? '' : v).replace(/\.0+$/, '').replace(/\D/g, '');
  if (d.length === 11 && d.charAt(0) === '0') d = d.substring(1);
  if (d.length === 10) d = '91' + d;
  return (d.length >= 11 && d.length <= 15) ? d : '';
}
function waMask_(p) { p = String(p || ''); return p.length > 6 ? p.substring(0, 4) + 'XXXX' + p.substring(p.length - 3) : p; }
function waClean_(s, max) {
  // Template parameters may not contain new lines, tabs or more than 4 consecutive spaces
  return String(s == null ? '' : s).replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim().substring(0, max || 200);
}
function waNum_(n) { n = Number(n); return isFinite(n) && n >= 0 && n < 1000 ? n : 0; }
function waFmt_(n) { return Math.abs(n - Math.round(n)) < 0.001 ? String(Math.round(n)) : n.toFixed(2); }
function waIsInt_(n) { return Math.abs(n - Math.round(n)) < 0.001; }

function waContacts_() {
  const sh = waSheets_().contacts;
  const v = sh.getDataRange().getValues();
  const map = {};
  for (let i = 1; i < v.length; i++) {
    const roid = String(v[i][0] || '').trim().replace(/\.0+$/, '');
    const phone = waNormPhone_(v[i][2]);
    if (!roid || !phone) continue;
    const active = String(v[i][3] === '' ? 'Y' : v[i][3]).toUpperCase().charAt(0) !== 'N';
    map[roid] = { roid: roid, dealerName: String(v[i][1] || ''), phone: phone, active: active };
  }
  return map;
}

function waTodayLog_(date) {
  const sh = waSheets_().log;
  const v = sh.getDataRange().getValues();
  const out = [];
  for (let i = 1; i < v.length; i++) {
    if (normalizeDate_(v[i][0]) !== date) continue;
    out.push({
      date: date,
      time: v[i][1] instanceof Date ? Utilities.formatDate(v[i][1], Session.getScriptTimeZone(), 'HH:mm') : String(v[i][1] || '').substring(0, 5),
      roid: String(v[i][2]), kind: String(v[i][4]), result: String(v[i][8]), detail: String(v[i][9] || '')
    });
  }
  return out;
}

// ---- Message rules (kept identical to whatsapp_alerts.js) ----
function waAction_(a) {
  const offM = waNum_(a.offMpd), onbM = waNum_(a.onbMpd), offT = waNum_(a.offTnk), onbT = waNum_(a.onbTnk);
  const mpd = (waIsInt_(offM) && waIsInt_(onbM)
      ? waFmt_(offM) + ' of ' + waFmt_(onbM) + ' MPD' + (onbM === 1 ? ' is' : 's are') + ' not communicating.'
      : 'MPD data is not communicating fully.') +
    ' Please Turn ON all MPDs and make sure they are connected to the automation system.';
  const atg = (waIsInt_(offT) && waIsInt_(onbT)
      ? 'ATG data for ' + waFmt_(offT) + ' of ' + waFmt_(onbT) + ' tank' + (onbT === 1 ? '' : 's') + ' is not communicating.'
      : 'ATG (tank gauge) data is not communicating fully.') +
    ' Please restart the ATG console and check that it is powered ON.';
  switch (a.kind) {
    case 'OFFLINE': return 'Your outlet automation is showing OFFLINE. Please make sure the internet connection is working (router/modem ON, SIM or broadband active with data balance) and that the automation FCC is switched ON and the HOS status is green.';
    case 'MPD': return mpd;
    case 'ATG': return atg;
    case 'MPD_ATG': return mpd + ' Also: ' + atg;
    default: return 'Some equipment at your outlet is not communicating. Please check that all MPDs and the ATG console are switched ON and connected.';
  }
}

function waBuild_(a) {
  // Template variables: {{1}} RO name, {{2}} CC code, {{3}} current status,
  // {{4}} yesterday's status, {{5}} time stamp, {{6}} action needed
  const curr = waClean_(a.currStatus, 40);
  const prev = waClean_(a.prevStatus, 40) || 'not available';
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'h:mm a, d MMM');
  const action = waAction_(a);
  const params = [waClean_(a.outletName, 80), waClean_(a.roid, 20), curr, prev, stamp, waClean_(action, 600)];
  const text = [
    '*BPCL Automation Alert*',
    'RO: ' + params[0] + ' (CC ' + params[1] + ')',
    'Current Status: ' + curr,
    'Yesterday Status: was ' + prev + ' as of ' + stamp,
    '',
    '*Action needed:* ' + action,
    '',
    'If the problem continues after these checks, or there is any technical fault in the equipment, please raise a complaint with the Automation vendor / automation helpdesk immediately and share the complaint number with your Sales Officer.',
    '',
    '– ' + WA.SIGNATURE
  ].join('\n');
  return { params: params, text: text };
}

function waSendOne_(cfg, to, msg) {
  const url = 'https://graph.facebook.com/' + WA.GRAPH_VERSION + '/' + cfg.phoneId + '/messages';
  const body = cfg.mode === 'text'
    ? { messaging_product: 'whatsapp', to: to, type: 'text', text: { body: msg.text, preview_url: false } }
    : { messaging_product: 'whatsapp', to: to, type: 'template', template: {
        name: cfg.template, language: { code: cfg.lang },
        components: [{ type: 'body', parameters: msg.params.map(function (t) { return { type: 'text', text: t }; }) }]
      } };
  const res = UrlFetchApp.fetch(url, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + cfg.token }, payload: JSON.stringify(body)
  });
  const code = res.getResponseCode();
  let json = {};
  try { json = JSON.parse(res.getContentText()); } catch (e) { /* ignore */ }
  if (code >= 200 && code < 300 && json.messages && json.messages[0]) {
    return { ok: true, id: json.messages[0].id };
  }
  const err = (json.error && (json.error.error_data && json.error.error_data.details || json.error.message)) || ('HTTP ' + code);
  return { ok: false, detail: String(err).substring(0, 200) };
}

function waStatus_(date) {
  const cfg = waProps_();
  const contacts = waContacts_();
  const log = waTodayLog_(date);
  return {
    success: true,
    configured: !!(cfg.token && cfg.phoneId),
    message: (cfg.token && cfg.phoneId) ? '' : 'Set WA_TOKEN and WA_PHONE_NUMBER_ID in Script Properties',
    template: cfg.mode === 'text' ? '(text mode)' : cfg.template,
    sentToday: log.filter(function (e) { return e.result === 'sent'; }).length,
    contacts: Object.keys(contacts).map(function (k) {
      const c = contacts[k]; return { roid: c.roid, dealerName: c.dealerName, masked: waMask_(c.phone), active: c.active };
    }),
    log: log
  };
}

function waSaveContacts_(payload) {
  const cfg = waProps_();
  if (!cfg.adminKey) throw new Error('Set ADMIN_KEY in Script Properties before uploading contacts.');
  if (String(payload.adminKey || '') !== cfg.adminKey) throw new Error('Wrong admin key.');
  const rows = Array.isArray(payload.contacts) ? payload.contacts : [];
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sh = waSheets_().contacts;
    const v = sh.getDataRange().getValues();
    const idx = {};
    for (let i = 1; i < v.length; i++) idx[String(v[i][0]).replace(/\.0+$/, '')] = i + 1;
    let saved = 0;
    const append = [];
    rows.forEach(function (r) {
      const roid = String(r.roid || '').trim().replace(/\.0+$/, '');
      const phone = waNormPhone_(r.phone);
      if (!roid || !phone) return;
      const vals = [roid, waClean_(r.dealerName, 80), phone, r.active === false ? 'N' : 'Y', new Date(), waClean_(payload.updatedBy || 'Dashboard', 40)];
      if (idx[roid]) sh.getRange(idx[roid], 1, 1, vals.length).setValues([vals]);
      else append.push(vals);
      saved++;
    });
    if (append.length) sh.getRange(sh.getLastRow() + 1, 1, append.length, append[0].length).setValues(append);
    return { success: true, saved: saved };
  } finally {
    lock.releaseLock();
  }
}

function waSendAlerts_(payload) {
  const cfg = waProps_();
  if (!cfg.token || !cfg.phoneId) return { success: false, message: 'WhatsApp is not configured (WA_TOKEN / WA_PHONE_NUMBER_ID).' };
  const date = today_();
  const alerts = (Array.isArray(payload.alerts) ? payload.alerts : []).slice(0, 50);
  const maxPerRo = Math.max(1, Math.min(5, Number(payload.maxPerRo || 2)));
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const sheets = waSheets_();
    const contacts = waContacts_();
    const log = waTodayLog_(date);
    const sentKeys = {}, perRo = {};
    let sentToday = 0;
    log.forEach(function (e) {
      if (e.result !== 'sent') return;
      sentKeys[e.roid + '|' + e.kind] = true;
      perRo[e.roid] = (perRo[e.roid] || 0) + 1;
      sentToday++;
    });
    const results = [], rowsOut = [];
    const tz = Session.getScriptTimeZone();
    alerts.forEach(function (a) {
      const roid = String(a.roid || '').trim();
      const kind = WA.KINDS.indexOf(a.kind) >= 0 ? a.kind : 'PARTIAL';
      const res = { roid: roid, kind: kind };
      const c = contacts[roid];
      let msg = null;
      if (!c || !c.active) { res.result = 'no_contact'; }
      else if (sentKeys[roid + '|' + kind]) { res.result = 'duplicate'; }
      else if ((perRo[roid] || 0) >= maxPerRo || sentToday >= cfg.dailyLimit) { res.result = 'limit'; }
      else {
        msg = waBuild_(Object.assign({}, a, { kind: kind, roid: roid }));
        const r = waSendOne_(cfg, c.phone, msg);
        if (r.ok) {
          res.result = 'sent'; res.id = r.id;
          sentKeys[roid + '|' + kind] = true; perRo[roid] = (perRo[roid] || 0) + 1; sentToday++;
        } else { res.result = 'failed'; res.detail = r.detail; }
      }
      results.push(res);
      if (res.result !== 'duplicate') {
        rowsOut.push([date, Utilities.formatDate(new Date(), tz, 'HH:mm'), roid, waClean_(a.outletName, 80), kind,
          waClean_(a.currStatus, 40), waClean_(a.prevStatus, 40), c ? waMask_(c.phone) : '', res.result, res.detail || '', res.id || '', waClean_(a.sentBy, 40)]);
      }
    });
    if (rowsOut.length) sheets.log.getRange(sheets.log.getLastRow() + 1, 1, rowsOut.length, rowsOut[0].length).setValues(rowsOut);
    return { success: true, results: results };
  } finally {
    lock.releaseLock();
  }
}

/** Run once from the editor to create the WhatsApp sheets. */
function setupWhatsAppAlerts() {
  waSheets_();
  Logger.log('DealerContacts and WhatsAppAlertLog sheets ready in ' + getSpreadsheet_().getUrl());
}

/** Sends a sample OFFLINE alert to WA_TEST_NUMBER so you can check the template. */
function testWhatsAppAlert() {
  const cfg = waProps_();
  const to = waNormPhone_(cfg.testNumber);
  if (!to) throw new Error('Set WA_TEST_NUMBER in Script Properties');
  const msg = waBuild_({ kind: 'OFFLINE', roid: '116218', outletName: 'TEST OUTLET', currStatus: 'Offline', prevStatus: 'Fully Online', helpdesk: 'the Pine Labs automation helpdesk' });
  Logger.log(JSON.stringify(waSendOne_(cfg, to, msg)));
}


/* =====================================================================
 * SHARED DATA v2 — one copy of the truth for every user
 * ---------------------------------------------------------------------
 * 1. Remarks (Day Monitoring + Outlets Status)
 *    Sheet "Remarks" holds ONE row per RO with its current Responsibility,
 *    Complaint Remark, Target Date, BROMA No and Complaint Date. Edits are
 *    merged field by field, so two people editing different fields of the
 *    same RO never overwrite each other. Every change is written to
 *    "RemarksLog" (who, when, old value, new value).
 *
 * 2. Uptime history (Performance Trend, Outlet History, Comparison)
 *    Every change of the uptime sheet is stored in Google Drive, folder
 *    "BPCL Uptime History", one JSON file per day, listed in the
 *    "HistoryIndex" sheet. Readings come from
 *      - a timer in this script that reads the uptime Google Sheet every
 *        10 minutes (works even when nobody has the dashboard open), and
 *      - every dashboard that syncs or uploads data (duplicates are dropped).
 *    A readable CSV of each day is also written at night.
 *
 * Setup: run setupSharedDataV2() once (setupBackend() also runs it),
 * then Deploy > Manage deployments > Edit > New version.
 * ===================================================================== */

const SHARED = {
  TZ: 'Asia/Kolkata',
  REMARKS_SHEET: 'Remarks',
  REMARKS_LOG_SHEET: 'RemarksLog',
  HISTORY_INDEX_SHEET: 'HistoryIndex',
  HISTORY_FOLDER: 'BPCL Uptime History',
  // The uptime Google Sheet the dashboard reads (same ID as in app.js)
  UPTIME_SHEET_ID: '14KDPhrCgKmZzLKNzSdS6YtPIeXdDtlXPbbPWMVxFA5I',
  // An edit that waited offline longer than this is not applied over a newer change by someone else
  STALE_EDIT_MS: 10 * 60 * 1000,
  MAX_DAYS_PER_CALL_BYTES: 6 * 1024 * 1024,
  DUP_WINDOW_MS: 30 * 60 * 1000
};
const REMARK_FIELDS = ['responsibility', 'remark', 'targetDate', 'bromaNo', 'complaintDate'];
const REMARK_HEADERS = ['ROID', 'Territory', 'Outlet Name', 'Sales Area', 'Vendor',
  'Responsibility', 'Remark', 'Target Date', 'BROMA No', 'Complaint Date',
  'Updated By', 'Updated At', 'Field Times'];
const RC = { roid: 0, territory: 1, outletName: 2, salesArea: 3, vendor: 4, responsibility: 5, remark: 6,
  targetDate: 7, bromaNo: 8, complaintDate: 9, updatedBy: 10, updatedAt: 11, fieldTimes: 12 };

/** Run once from the editor (setupBackend() runs it too). */
function setupSharedDataV2() {
  const ss = getSpreadsheet_();
  setupSheets_(ss);
  remarksSheets_();
  migrateRemarksFromDayMonitoring_();
  histIndexSheet_();
  histFolder_();
  installHistoryTrigger_();
  Logger.log('Remarks sheet: ' + ss.getUrl());
  Logger.log('History folder: ' + histFolder_().getUrl());
  try {
    const r = recordUptimeHistory();
    Logger.log('First history reading: ' + JSON.stringify(r));
  } catch (e) {
    Logger.log('Could not read the uptime sheet yet (' + e + '). Dashboards will still send their readings.');
  }
}

function cleanId_(v) { return String(v == null ? '' : v).trim().replace(/\.0+$/, ''); }
function cleanText_(v, max) { return String(v == null ? '' : v).replace(/\r\n?/g, '\n').trim().substring(0, max || 1000); }
function cleanDateText_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, SHARED.TZ, 'yyyy-MM-dd');
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
  m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})$/);
  if (m) return m[3] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[1]).slice(-2);
  return s.substring(0, 20);
}
function fieldValue_(f, v) {
  if (f === 'targetDate' || f === 'complaintDate') return cleanDateText_(v);
  if (f === 'remark') return cleanText_(v, 2000);
  return cleanText_(v, 200);
}

/* ------------------------------------------------------------- cache helpers */
function cachePutBig_(key, str, seconds) {
  const cache = CacheService.getScriptCache();
  const size = 90000, parts = Math.ceil(str.length / size) || 1, obj = {};
  for (let i = 0; i < parts; i++) obj[key + '_' + i] = str.substring(i * size, (i + 1) * size);
  obj[key + '_n'] = String(parts);
  try { cache.putAll(obj, seconds || 21600); } catch (e) { /* too big for cache: fine */ }
}
function cacheGetBig_(key) {
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get(key + '_n') || 0);
  if (!n) return null;
  const keys = [];
  for (let i = 0; i < n; i++) keys.push(key + '_' + i);
  const got = cache.getAll(keys);
  let out = '';
  for (let i = 0; i < n; i++) { if (got[keys[i]] == null) return null; out += got[keys[i]]; }
  return out;
}
function cacheDrop_(key) {
  const cache = CacheService.getScriptCache();
  const n = Number(cache.get(key + '_n') || 0);
  const keys = [key + '_n'];
  for (let i = 0; i < n; i++) keys.push(key + '_' + i);
  cache.removeAll(keys);
}
function propGet_(k) { return PropertiesService.getScriptProperties().getProperty(k) || ''; }
function propSet_(k, v) { PropertiesService.getScriptProperties().setProperty(k, String(v)); }

/* ================================================================= REMARKS */
function remarksSheets_() {
  const ss = getSpreadsheet_();
  let sh = ss.getSheetByName(SHARED.REMARKS_SHEET);
  if (!sh) {
    sh = ss.insertSheet(SHARED.REMARKS_SHEET);
    sh.getRange(1, 1, 1, REMARK_HEADERS.length).setValues([REMARK_HEADERS]);
    sh.setFrozenRows(1);
    // plain text, so Sheets never turns RO codes or dates into numbers
    sh.getRange(1, 1, sh.getMaxRows(), REMARK_HEADERS.length).setNumberFormat('@');
  }
  let log = ss.getSheetByName(SHARED.REMARKS_LOG_SHEET);
  if (!log) {
    log = ss.insertSheet(SHARED.REMARKS_LOG_SHEET);
    log.appendRow(['Time', 'ROID', 'Field', 'Old Value', 'New Value', 'Changed By', 'Source']);
    log.setFrozenRows(1);
    log.getRange(1, 1, log.getMaxRows(), 7).setNumberFormat('@');
  }
  return { sheet: sh, log: log };
}

function rowToRemark_(r) {
  let ft = {};
  try { ft = JSON.parse(r[RC.fieldTimes] || '{}') || {}; } catch (e) { ft = {}; }
  return {
    roid: cleanId_(r[RC.roid]),
    territory: String(r[RC.territory] || ''),
    outletName: String(r[RC.outletName] || ''),
    salesArea: String(r[RC.salesArea] || ''),
    vendor: String(r[RC.vendor] || ''),
    responsibility: String(r[RC.responsibility] || ''),
    remark: String(r[RC.remark] || ''),
    targetDate: cleanDateText_(r[RC.targetDate]),
    bromaNo: String(r[RC.bromaNo] || ''),
    complaintDate: cleanDateText_(r[RC.complaintDate]),
    updatedBy: String(r[RC.updatedBy] || ''),
    updatedAt: r[RC.updatedAt] instanceof Date ? r[RC.updatedAt].toISOString() : String(r[RC.updatedAt] || ''),
    fieldTimes: ft
  };
}
function remarkToRow_(o) {
  return [o.roid, o.territory || '', o.outletName || '', o.salesArea || '', o.vendor || '',
    o.responsibility || '', o.remark || '', o.targetDate || '', o.bromaNo || '', o.complaintDate || '',
    o.updatedBy || '', o.updatedAt || '', JSON.stringify(o.fieldTimes || {})];
}

function readRemarks_() {
  const sh = remarksSheets_().sheet;
  const last = sh.getLastRow();
  const map = {}, order = [];
  if (last >= 2) {
    const values = sh.getRange(2, 1, last - 1, REMARK_HEADERS.length).getValues();
    values.forEach(function (r) {
      const o = rowToRemark_(r);
      if (!o.roid) return;
      if (!map[o.roid]) order.push(o.roid);
      map[o.roid] = o;
    });
  }
  return { sheet: sh, map: map, order: order };
}

function remarksVersion_() { return propGet_('REMARKS_VERSION') || '0'; }

function remarksPayload_() {
  const ver = remarksVersion_();
  const cached = cacheGetBig_('remarks_v' + ver);
  if (cached) return cached;
  const st = readRemarks_();
  const rows = st.order.map(function (id) { return st.map[id]; });
  const str = JSON.stringify({ success: true, version: ver, serverTime: new Date().toISOString(), rows: rows });
  cachePutBig_('remarks_v' + ver, str);
  return str;
}

function apiGetRemarks_(since) {
  const ver = remarksVersion_();
  if (since && String(since) === ver) return { success: true, unchanged: true, version: ver, serverTime: new Date().toISOString() };
  return JSON.parse(remarksPayload_());
}

/**
 * payload.edits = [{ id, roid, fields:{remark:'..', ...}, editedAt, baseAt:{remark:'<server time seen>'}, user, meta:{...}, source }]
 */
function apiSaveRemarks_(payload) {
  const edits = Array.isArray(payload.edits) ? payload.edits : [];
  if (!edits.length) return { success: true, version: remarksVersion_(), rows: [], applied: [] };
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const st = readRemarks_();
    const now = new Date(), nowIso = now.toISOString();
    const changed = {}, applied = [], conflicts = [], logRows = [];
    edits.forEach(function (ed) {
      const roid = cleanId_(ed.roid);
      if (!roid || !ed.fields) return;
      let o = st.map[roid];
      if (!o) {
        o = { roid: roid, territory: '', outletName: '', salesArea: '', vendor: '', responsibility: '', remark: '',
          targetDate: '', bromaNo: '', complaintDate: '', updatedBy: '', updatedAt: '', fieldTimes: {} };
        st.map[roid] = o; st.order.push(roid);
      }
      const meta = ed.meta || {};
      ['territory', 'outletName', 'salesArea', 'vendor'].forEach(function (k) { if (meta[k]) o[k] = cleanText_(meta[k], 200); });
      const editedAt = Date.parse(ed.editedAt || '') || now.getTime();
      const stale = now.getTime() - editedAt > SHARED.STALE_EDIT_MS;
      const user = cleanText_(ed.user || 'Unknown User', 80);
      let touched = false;
      Object.keys(ed.fields).forEach(function (f) {
        if (REMARK_FIELDS.indexOf(f) === -1) return;
        const val = fieldValue_(f, ed.fields[f]);
        if (val === o[f]) return;
        const seen = ed.baseAt && ed.baseAt[f] != null ? String(ed.baseAt[f]) : null;
        const cur = o.fieldTimes[f] || '';
        if (stale && seen !== null && cur && cur > seen) {
          conflicts.push({ roid: roid, field: f, kept: o[f], keptBy: o.updatedBy, rejected: val });
          return;
        }
        logRows.push([nowIso, roid, f, o[f], val, user, cleanText_(ed.source || 'dashboard', 40)]);
        o[f] = val;
        o.fieldTimes[f] = nowIso;
        touched = true;
      });
      if (touched) { o.updatedBy = user; o.updatedAt = nowIso; changed[roid] = true; }
      applied.push(ed.id || roid);
    });

    const ids = Object.keys(changed);
    if (ids.length) {
      const all = st.order.map(function (id) { return remarkToRow_(st.map[id]); });
      st.sheet.getRange(2, 1, all.length, REMARK_HEADERS.length).setNumberFormat('@').setValues(all);
      if (logRows.length) {
        const log = remarksSheets_().log;
        log.getRange(log.getLastRow() + 1, 1, logRows.length, 7).setNumberFormat('@').setValues(logRows);
      }
      propSet_('REMARKS_VERSION', String(now.getTime()));
      signalRemarks_();
    }
    return {
      success: true,
      version: remarksVersion_(),
      serverTime: nowIso,
      applied: applied,
      conflicts: conflicts,
      rows: edits.map(function (ed) { return st.map[cleanId_(ed.roid)]; }).filter(Boolean)
    };
  } finally {
    lock.releaseLock();
  }
}

/** Older dashboards: remark fields count only when the row is newer than the stored one. */
function legacySaveRows_(rows) {
  if (!rows.length) return;
  const st = readRemarks_();
  const edits = [];
  rows.forEach(function (r) {
    const roid = cleanId_(r.roid);
    if (!roid) return;
    const cur = st.map[roid];
    const t = Date.parse(r.updatedAt || '') || 0;
    const curT = cur ? (Date.parse(cur.updatedAt || '') || 0) : 0;
    if (!cur || t > curT + 1000) {
      const fields = { responsibility: r.responsibility, remark: r.remark, targetDate: r.targetDate };
      if (r.bromaNo != null && r.bromaNo !== '') fields.bromaNo = r.bromaNo;
      edits.push({ roid: roid, fields: fields, editedAt: new Date().toISOString(), user: r.updatedBy, source: 'old dashboard',
        meta: { territory: r.territory, outletName: r.outletName, salesArea: r.salesArea, vendor: r.vendor } });
    }
  });
  if (edits.length) apiSaveRemarks_({ edits: edits });
  upsertStatusRows_(rows);
}

/** Older dashboards read rows in this shape. */
function legacyRemarkRows_() {
  const st = readRemarks_();
  const date = today_();
  return st.order.map(function (id) {
    const o = st.map[id];
    return { date: date, roid: o.roid, outletName: o.outletName, salesArea: o.salesArea, vendor: o.vendor,
      responsibility: o.responsibility, remark: o.remark, targetDate: o.targetDate, bromaNo: o.bromaNo,
      complaintDate: o.complaintDate, updatedBy: o.updatedBy, updatedAt: o.updatedAt, territory: o.territory };
  });
}

/** Today's status rows for the daily archive; remark columns always come from the shared Remarks sheet. */
function upsertStatusRows_(rows) {
  if (!rows.length) return;
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const ss = getSpreadsheet_();
    setupSheets_(ss);
    const sheet = ss.getSheetByName(CONFIG.DATA_SHEET);
    const data = sheet.getDataRange().getValues();
    const state = readRemarks_().map;
    const date = today_();
    const existing = {};
    for (let i = 1; i < data.length; i++) {
      if (normalizeDate_(data[i][0]) === date) existing[cleanId_(data[i][1])] = i + 1;
    }
    const appends = [];
    rows.forEach(function (r) {
      const roid = cleanId_(r.roid);
      if (!roid) return;
      const s = state[roid] || {};
      const values = [date, roid, String(r.outletName || ''), String(r.salesArea || ''), String(r.vendor || ''),
        String(r.status || ''), String(r.iot || ''), Number(r.uptime || 0), Number(r.offlineMpd || 0), Number(r.offlineTank || 0),
        s.responsibility || '', s.remark || '', s.updatedBy || '', s.updatedAt ? new Date(s.updatedAt) : new Date(),
        String(r.territory || s.territory || 'Belgaum'), s.targetDate || '', s.bromaNo || '', s.complaintDate || ''];
      const rowNo = existing[roid];
      if (rowNo) sheet.getRange(rowNo, 1, 1, values.length).setValues([values]);
      else appends.push(values);
    });
    if (appends.length) sheet.getRange(sheet.getLastRow() + 1, 1, appends.length, appends[0].length).setValues(appends);
  } finally {
    lock.releaseLock();
  }
}

function freezeRemarksIntoDay_(date) {
  const ss = getSpreadsheet_();
  const sheet = ss.getSheetByName(CONFIG.DATA_SHEET);
  const data = sheet.getDataRange().getValues();
  const state = readRemarks_().map;
  let n = 0;
  for (let i = 1; i < data.length; i++) {
    if (normalizeDate_(data[i][0]) !== date) continue;
    const s = state[cleanId_(data[i][1])];
    if (!s) continue;
    sheet.getRange(i + 1, 11, 1, 2).setValues([[s.responsibility, s.remark]]);
    sheet.getRange(i + 1, 16, 1, 3).setValues([[s.targetDate, s.bromaNo, s.complaintDate]]);
    n++;
  }
  return n;
}

/** One-time: start the Remarks sheet from the latest DayMonitoring entry of every RO. */
function migrateRemarksFromDayMonitoring_() {
  if (propGet_('REMARKS_MIGRATED') === '1') return;
  const st = readRemarks_();
  if (st.order.length) { propSet_('REMARKS_MIGRATED', '1'); return; }
  const ss = getSpreadsheet_();
  const sheet = ss.getSheetByName(CONFIG.DATA_SHEET);
  const values = sheet ? sheet.getDataRange().getValues() : [];
  const best = {};
  for (let i = 1; i < values.length; i++) {
    const r = values[i];
    const roid = cleanId_(r[1]);
    if (!roid || !(r[10] || r[11] || r[15])) continue;
    const t = r[13] instanceof Date ? r[13].getTime() : (Date.parse(r[13]) || 0);
    if (!best[roid] || t >= best[roid].t) best[roid] = { t: t, r: r };
  }
  const rows = Object.keys(best).map(function (roid) {
    const r = best[roid].r;
    const iso = best[roid].t ? new Date(best[roid].t).toISOString() : new Date().toISOString();
    return remarkToRow_({ roid: roid, territory: String(r[14] || ''), outletName: String(r[2] || ''), salesArea: String(r[3] || ''),
      vendor: String(r[4] || ''), responsibility: String(r[10] || ''), remark: String(r[11] || ''), targetDate: cleanDateText_(r[15]),
      bromaNo: String(r[16] || ''), complaintDate: cleanDateText_(r[17] || r[0]), updatedBy: String(r[12] || ''), updatedAt: iso,
      fieldTimes: { responsibility: iso, remark: iso, targetDate: iso } });
  });
  if (rows.length) {
    st.sheet.getRange(2, 1, rows.length, REMARK_HEADERS.length).setNumberFormat('@').setValues(rows);
    propSet_('REMARKS_VERSION', String(Date.now()));
  }
  propSet_('REMARKS_MIGRATED', '1');
  Logger.log('Remarks started from DayMonitoring: ' + rows.length + ' outlets');
}

/* =========================================================== UPTIME HISTORY
 * Day file JSON:
 *   { v:1, date:'yyyy-MM-dd',
 *     meta: { roid: [outletName, salesArea, vendor, territory] },
 *     readings: [ { t, fp, src, f:[rows] } | { t, fp, src, d:[changed rows], x:[removed roids] } ] }
 * Row: [roid, onbMpd, onlMpd, onbTank, onlTank, colV ('F'|'P'|'O'|''), autoRsp (1|0)]
 * A reading with "f" holds every RO; "d"/"x" are changes from the reading
 * stored just before it in the file.
 * ========================================================================= */
function histFolder_() {
  const id = propGet_('HIST_FOLDER_ID');
  if (id) { try { return DriveApp.getFolderById(id); } catch (e) { /* recreate */ } }
  const parent = getOrCreateFolder_(CONFIG.DRIVE_FOLDER);
  const it = parent.getFoldersByName(SHARED.HISTORY_FOLDER);
  const folder = it.hasNext() ? it.next() : parent.createFolder(SHARED.HISTORY_FOLDER);
  propSet_('HIST_FOLDER_ID', folder.getId());
  return folder;
}
function histIndexSheet_() {
  const ss = getSpreadsheet_();
  let sh = ss.getSheetByName(SHARED.HISTORY_INDEX_SHEET);
  if (!sh) {
    sh = ss.insertSheet(SHARED.HISTORY_INDEX_SHEET);
    sh.appendRow(['Date', 'File ID', 'Readings', 'Bytes', 'Updated At (ms)', 'First Reading', 'Last Reading', 'Last Fingerprint']);
    sh.setFrozenRows(1);
    sh.getRange(1, 1, sh.getMaxRows(), 8).setNumberFormat('@');
  }
  return sh;
}
function histVersion_() { return propGet_('HIST_VERSION') || '0'; }

function readHistIndex_() {
  const sh = histIndexSheet_();
  const last = sh.getLastRow();
  const map = {};
  if (last >= 2) {
    sh.getRange(2, 1, last - 1, 8).getValues().forEach(function (r, i) {
      const date = cleanDateText_(r[0]);
      if (!date) return;
      map[date] = { row: i + 2, fileId: String(r[1]), n: Number(r[2]) || 0, bytes: Number(r[3]) || 0,
        upd: Number(r[4]) || 0, firstT: Number(r[5]) || 0, lastT: Number(r[6]) || 0, lastFp: String(r[7] || '') };
    });
  }
  return { sheet: sh, map: map };
}

function apiHistoryIndex_(since) {
  const ver = histVersion_();
  if (since && String(since) === ver) return { success: true, unchanged: true, version: ver };
  const idx = readHistIndex_();
  const days = Object.keys(idx.map).sort().map(function (d) { const x = idx.map[d]; return [d, x.n, x.upd, x.bytes, x.firstT, x.lastT]; });
  return { success: true, version: ver, days: days, serverTime: new Date().toISOString() };
}

function historyDaysOutput_(datesParam, gz) {
  const idx = readHistIndex_().map;
  const dates = String(datesParam || '').split(',').map(function (d) { return d.trim(); }).filter(Boolean);
  const out = {}, more = [];
  let total = 0;
  dates.forEach(function (d) {
    const x = idx[d];
    if (!x) return;
    if (total > SHARED.MAX_DAYS_PER_CALL_BYTES) { more.push(d); return; }
    try {
      const txt = DriveApp.getFileById(x.fileId).getBlob().getDataAsString();
      out[d] = { upd: x.upd, json: txt };
      total += txt.length;
    } catch (e) { out[d] = { error: String(e) }; }
  });
  const body = JSON.stringify({ days: out, more: more });
  if (gz) {
    const b = Utilities.gzip(Utilities.newBlob(body, 'application/json'));
    return json_({ success: true, gz: Utilities.base64Encode(b.getBytes()), more: more });
  }
  return ContentService.createTextOutput(JSON.stringify({ success: true, days: out, more: more })).setMimeType(ContentService.MimeType.JSON);
}

function histFp_(rows) {
  const bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(rows), Utilities.Charset.UTF_8);
  return Utilities.base64Encode(bytes).substring(0, 16);
}
function normHistRow_(r) {
  const n = function (v) { v = Number(v); return isFinite(v) ? Math.round(v * 1000) / 1000 : 0; };
  const c = String(r[5] || '').toUpperCase().charAt(0);
  return [cleanId_(r[0]), n(r[1]), n(r[2]), n(r[3]), n(r[4]), (c === 'F' || c === 'P' || c === 'O') ? c : '', r[6] ? 1 : 0];
}
function dayOf_(t) { return Utilities.formatDate(new Date(t), SHARED.TZ, 'yyyy-MM-dd'); }

function loadDayFile_(entry, date) {
  if (entry && entry.fileId) {
    try { return { file: DriveApp.getFileById(entry.fileId), data: JSON.parse(DriveApp.getFileById(entry.fileId).getBlob().getDataAsString()) }; }
    catch (e) { /* start again */ }
  }
  return { file: null, data: { v: 1, date: date, meta: {}, readings: [] } };
}
/** state (roid -> row) after applying the file's readings in stored order */
function replayDay_(data) {
  let state = {};
  (data.readings || []).forEach(function (rd) {
    if (rd.f) { state = {}; rd.f.forEach(function (r) { state[r[0]] = r; }); }
    else {
      (rd.d || []).forEach(function (r) { state[r[0]] = r; });
      (rd.x || []).forEach(function (id) { delete state[id]; });
    }
  });
  return state;
}

/**
 * readings: [{ t, rows:[...], meta:{roid:[name,area,vendor,territory]}, src }]
 * Returns { stored, duplicates }.
 */
function addReadings_(readings) {
  const byDay = {};
  readings.forEach(function (rd) {
    const t = Number(rd.t);
    if (!t || !Array.isArray(rd.rows) || !rd.rows.length) return;
    if (t > Date.now() + 10 * 60000) return; // clock far ahead
    const rows = rd.rows.map(normHistRow_).filter(function (r) { return r[0]; });
    rows.sort(function (a, b) { return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0; });
    (byDay[dayOf_(t)] = byDay[dayOf_(t)] || []).push({ t: t, rows: rows, fp: histFp_(rows), meta: rd.meta || {}, src: String(rd.src || 'dashboard').substring(0, 20) });
  });
  const dates = Object.keys(byDay).sort();
  if (!dates.length) return { stored: 0, duplicates: 0 };

  const lock = LockService.getScriptLock();
  lock.waitLock(60000);
  let stored = 0, dups = 0;
  try {
    const idx = readHistIndex_();
    dates.forEach(function (date) {
      const entry = idx.map[date];
      const loaded = loadDayFile_(entry, date);
      const data = loaded.data;
      let changed = false;
      const list = byDay[date].sort(function (a, b) { return a.t - b.t; });
      list.forEach(function (rd) {
        // the reading just before this time (this day, else the previous stored day)
        let prevFp = null, prevT = -1;
        data.readings.forEach(function (x) { if (x.t <= rd.t && x.t > prevT) { prevT = x.t; prevFp = x.fp; } });
        if (prevFp === null) {
          const prevDays = Object.keys(idx.map).filter(function (d) { return d < date; }).sort();
          if (prevDays.length) { const pd = idx.map[prevDays[prevDays.length - 1]]; prevFp = pd.lastFp; prevT = pd.lastT || -1; }
        }
        // Same reading sent by several dashboards / the timer around the same time → keep one.
        // An unchanged reading later in the day is kept: it confirms the status still held (tiny, stored as "no changes").
        if (data.readings.some(function (x) { return x.t === rd.t; }) || (prevFp === rd.fp && rd.t - prevT < SHARED.DUP_WINDOW_MS)) { dups++; return; }
        // names / sales area / vendor / territory
        Object.keys(rd.meta).forEach(function (id) {
          const m = rd.meta[id];
          if (Array.isArray(m)) data.meta[cleanId_(id)] = m.slice(0, 4).map(function (v) { return cleanText_(v, 120); });
        });
        const lastStored = data.readings[data.readings.length - 1];
        let entryOut;
        if (lastStored && rd.t > lastStored.t) {
          const prev = replayDay_(data);
          const d = [], x = [], seen = {};
          rd.rows.forEach(function (r) {
            seen[r[0]] = 1;
            const p = prev[r[0]];
            if (!p || JSON.stringify(p) !== JSON.stringify(r)) d.push(r);
          });
          Object.keys(prev).forEach(function (id) { if (!seen[id]) x.push(id); });
          entryOut = (d.length + x.length) > rd.rows.length * 0.6
            ? { t: rd.t, fp: rd.fp, src: rd.src, f: rd.rows }
            : { t: rd.t, fp: rd.fp, src: rd.src, d: d, x: x };
        } else {
          entryOut = { t: rd.t, fp: rd.fp, src: rd.src, f: rd.rows }; // first or out-of-order reading: store in full
        }
        data.readings.push(entryOut);
        changed = true;
        stored++;
      });
      if (!changed) return;
      const txt = JSON.stringify(data);
      let file = loaded.file;
      if (file) file.setContent(txt);
      else file = histFolder_().createFile('uptime_history_' + date + '.json', txt, 'application/json');
      let firstT = Infinity, lastT = 0, lastFp = '';
      data.readings.forEach(function (x) { if (x.t < firstT) firstT = x.t; if (x.t >= lastT) { lastT = x.t; lastFp = x.fp; } });
      const rowVals = [[date, file.getId(), String(data.readings.length), String(txt.length), String(Date.now()), String(firstT), String(lastT), lastFp]];
      if (entry) idx.sheet.getRange(entry.row, 1, 1, 8).setValues(rowVals);
      else {
        idx.sheet.appendRow(rowVals[0]);
        idx.map[date] = { row: idx.sheet.getLastRow(), fileId: file.getId(), n: data.readings.length, lastT: lastT, lastFp: lastFp };
      }
      if (entry) { entry.lastT = lastT; entry.lastFp = lastFp; }
    });
    if (stored) propSet_('HIST_VERSION', String(Date.now()));
  } finally {
    lock.releaseLock();
  }
  return { stored: stored, duplicates: dups };
}

function apiPushHistory_(payload) {
  const readings = Array.isArray(payload.readings) ? payload.readings : [];
  const r = addReadings_(readings);
  return { success: true, stored: r.stored, duplicates: r.duplicates, version: histVersion_() };
}

/* ------------------------------------- server timer: read the uptime sheet */
function installHistoryTrigger_() {
  const handler = 'recordUptimeHistory';
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === handler) ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger(handler).timeBased().everyMinutes(10).create();
}

/** Runs every 10 minutes: stores a reading when the uptime sheet changed. */
function recordUptimeHistory() {
  const ss = SpreadsheetApp.openById(SHARED.UPTIME_SHEET_ID);
  const stamp = readUptimeStamp_(ss);
  if (stamp && String(stamp) === propGet_('HIST_LAST_SRC_T')) return { skipped: 'unchanged' };
  const sh = pickUptimeTab_(ss);
  if (!sh) throw new Error('Uptime tab not found');
  const parsed = parseUptimeValues_(sh.getDataRange().getValues());
  if (!parsed.rows.length) return { skipped: 'no rows' };
  const t = stamp && stamp <= Date.now() + 5 * 60000 ? stamp : Date.now();
  let res;
  try {
    res = addReadings_([{ t: t, rows: parsed.rows, meta: parsed.meta, src: 'server' }]);
  } catch (e) {
    // Another save was holding the history lock: not an error — the next run records this reading
    if (/lock/i.test(String(e && e.message))) { Logger.log('History busy, will retry on the next run'); return { skipped: 'busy' }; }
    throw e;
  }
  if (stamp) propSet_('HIST_LAST_SRC_T', String(stamp));
  return res;
}

function pickUptimeTab_(ss) {
  const sheets = ss.getSheets();
  const skip = /last updated|stock|tank|map|history|mapping/i;
  const byName = function (re) { return sheets.filter(function (s) { return re.test(s.getName().trim()) && !skip.test(s.getName()); })[0]; };
  return byName(/^raw data$/i) || byName(/^uptime$/i) || byName(/raw|uptime|automation/i) || sheets.filter(function (s) { return !skip.test(s.getName()); })[0] || null;
}

function readUptimeStamp_(ss) {
  const sh = ss.getSheetByName('Last Updated');
  if (!sh) return 0;
  const v = sh.getDataRange().getValues();
  if (v.length < 2) return 0;
  const head = v[0].map(function (h) { return String(h).toLowerCase(); });
  const iIso = head.findIndex(function (h) { return /iso/.test(h); });
  let best = 0, up = 0;
  for (let r = 1; r < v.length; r++) {
    const cell = iIso >= 0 ? v[r][iIso] : '';
    const t = cell instanceof Date ? cell.getTime() : Date.parse(String(cell || ''));
    if (!t) continue;
    if (/uptime|raw/i.test(String(v[r][0] || ''))) up = t;
    if (t > best) best = t;
  }
  return up || best;
}

/** Same column rules as the dashboard (app.js parseAutomationData). */
function parseUptimeValues_(rows) {
  let headerRowIdx = -1;
  for (let i = 0; i < Math.min(10, rows.length); i++) {
    if (rows[i].some(function (c) { const s = String(c).toLowerCase(); return s.indexOf('roid') !== -1 || s === 'ro id' || s === 'ro_id'; })) { headerRowIdx = i; break; }
  }
  if (headerRowIdx === -1) headerRowIdx = 2;
  const headers = (rows[headerRowIdx] || []).map(function (h) { return h ? String(h).trim().toLowerCase() : ''; });
  const find = function (fn) { return headers.findIndex(fn); };
  const roidCol = find(function (h) { return h === 'roid' || h === 'ro id' || h === 'ro_id'; });
  const nameCol = find(function (h) { return h.indexOf('retail') !== -1 || h.indexOf('ro name') !== -1 || h.indexOf('outlet name') !== -1 || h === 'outlet'; });
  const vendorCol = find(function (h) { return h.indexOf('vendor') !== -1 || h.indexOf('ra vendo') !== -1; });
  const areaCol = find(function (h) { return h.indexOf('sales area') !== -1 || h.indexOf('salesarea') !== -1 || h.indexOf('sales_area') !== -1; });
  const terrCol = find(function (h) { return h === 'territory' || h === 'territory name' || h === 'territory_name'; });
  let onbM = find(function (h) { return h.indexOf('on-boarded mpd') !== -1 || h.indexOf('onbmpd') !== -1 || h.indexOf('onb_mpd') !== -1 || h === 'onbd mpd'; });
  let onlM = find(function (h) { return h.indexOf('online mpd') !== -1 || h.indexOf('onlmpd') !== -1 || h.indexOf('onl_mpd') !== -1; });
  let onbT = find(function (h) { return h.indexOf('on-boarded tank') !== -1 || h.indexOf('onbtnk') !== -1 || h.indexOf('onb_tnk') !== -1 || h === 'onbd tank'; });
  let onlT = find(function (h) { return h.indexOf('online tank') !== -1 || h.indexOf('onltnk') !== -1 || h.indexOf('onl_tnk') !== -1; });
  if (onbM === -1) onbM = headers.indexOf('no. of on');
  if (onlM === -1) onlM = headers.indexOf('no. of onl');
  if (onbT === -1) { onbT = headers.lastIndexOf('no. of on'); if (onbT === onbM) onbT = -1; }
  if (onlT === -1) { onlT = headers.lastIndexOf('no. of onl'); if (onlT === onlM) onlT = -1; }
  const rspCol = find(function (h) { return h.indexOf('auto rsp') !== -1 || h.indexOf('autorsp') !== -1 || h.indexOf('auto_rsp') !== -1; });
  let roOn = find(function (h) { return h === "ro's online" || h === 'ro online status' || h === "ro's online status" || h === 'ro online' || h === 'ro status'; });
  if (roOn === -1) roOn = find(function (h) { return h.indexOf('online') !== -1 && (h.indexOf('ro') !== -1) && h.indexOf('%') === -1 && h.indexOf('avg') === -1 && h.indexOf('mpd') === -1 && h.indexOf('tank') === -1; });
  if (roOn === -1 && headers.length > 21) roOn = 21;
  if (roidCol === -1) throw new Error("No 'ROID' column in the uptime tab");

  const code = function (v) {
    const s = String(v == null ? '' : v).trim().toLowerCase();
    if (!s) return '';
    if (s.indexOf('part') !== -1) return 'P';
    if (s.indexOf('off') !== -1) return 'O';
    if (s.indexOf('on') !== -1) return 'F';
    return '';
  };
  const num = function (row, c) { if (c === -1) return 0; const v = parseFloat(row[c]); return isFinite(v) ? v : 0; };
  const out = [], meta = {};
  for (let r = headerRowIdx + 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.length <= roidCol) continue;
    const id = parseInt(row[roidCol], 10);
    if (isNaN(id)) continue;
    let cv = roOn !== -1 ? code(row[roOn]) : '';
    if (!cv && row.length > 21) cv = code(row[21]);
    if (!cv && row.length > 23) cv = code(row[23]);
    const roid = String(id);
    out.push([roid, num(row, onbM), num(row, onlM), num(row, onbT), num(row, onlT), cv,
      rspCol !== -1 && /^yes$/i.test(String(row[rspCol] || '').trim()) ? 1 : 0]);
    meta[roid] = [nameCol !== -1 ? String(row[nameCol] || '').trim() : '', areaCol !== -1 ? String(row[areaCol] || '').trim() : 'Unmapped',
      vendorCol !== -1 ? String(row[vendorCol] || '').trim() : '', terrCol !== -1 ? String(row[terrCol] || '').trim() : ''];
  }
  return { rows: out, meta: meta };
}

/** Night job: a readable CSV of the day's history next to the JSON file. */
function writeHistoryDayCsv_(date) {
  const entry = readHistIndex_().map[date];
  if (!entry) return;
  const data = loadDayFile_(entry, date).data;
  const lines = [['Date', 'Time', 'ROID', 'Outlet', 'Sales Area', 'Vendor', 'Territory', 'Onboarded MPD', 'Online MPD', 'Onboarded Tank', 'Online Tank', 'RO Status (Column V)', 'Auto RSP', 'Source'].map(csv_).join(',')];
  let state = {};
  const label = { F: 'Fully Online', P: 'Partially Online', O: 'Offline' };
  data.readings.forEach(function (rd) {
    if (rd.f) { state = {}; rd.f.forEach(function (r) { state[r[0]] = r; }); }
    else { (rd.d || []).forEach(function (r) { state[r[0]] = r; }); (rd.x || []).forEach(function (id) { delete state[id]; }); }
    const time = Utilities.formatDate(new Date(rd.t), SHARED.TZ, 'HH:mm');
    Object.keys(state).forEach(function (id) {
      const r = state[id], m = data.meta[id] || [];
      lines.push([date, time, id, m[0] || '', m[1] || '', m[2] || '', m[3] || '', r[1], r[2], r[3], r[4], label[r[5]] || '', r[6] ? 'Yes' : 'No', rd.src].map(csv_).join(','));
    });
  });
  const folder = histFolder_();
  const name = 'uptime_history_' + date + '.csv';
  const old = folder.getFilesByName(name);
  while (old.hasNext()) old.next().setTrashed(true);
  folder.createFile(name, lines.join('\r\n'), 'text/csv');
}

/** Manual test from the editor. */
function testHistoryNow() { Logger.log(JSON.stringify(recordUptimeHistory())); Logger.log(JSON.stringify(apiHistoryIndex_(''))); }

/* =====================================================================
 * LIVE DATA — Firebase Realtime Database (instant updates for every user)
 * ---------------------------------------------------------------------
 * Every minute: if a tab of the uptime Google Sheet changed ('Last Updated'
 * tab stamps), its rows are published to Firebase. Dashboards keep an open
 * connection to /live/meta and download only what changed, in a small
 * compressed form — no 19 MB Excel download, no waiting for a refresh.
 * Day history stays in Google Drive (recordUptimeHistory, above).
 *
 * Firebase layout
 *   /live/meta                      { v, at, tabs:{uptime|latest|hourly|onboarded:{v, stamp, name, rows, parts}}, lastUpdated, territories }
 *   /live/tab/uptime/_all           base64(gzip(JSON rows))   — whole uptime tab (every page compares territories)
 *   /live/tab/<tank tab>/<territory> base64(gzip(JSON rows))  — tank tabs split by territory (loaded on demand)
 *   /signals/remarks                remarks version (dashboards reload remarks at once)
 *
 * Setup (once): Script property FIREBASE_DB_URL, then run setupLiveData(). The script signs in to
 * Firebase as its owner (appsscript.json oauthScopes include firebase.database + userinfo.email),
 * so the owner of this script must be an owner/editor of the Firebase project. No secret key needed.
 * ===================================================================== */

const LIVE = {
  TABS: [
    { key: 'uptime', match: null, split: false },
    { key: 'latest', match: /^(last|latest|current)\s*(updated)?\s*stock/i, split: true },
    { key: 'hourly', match: /hourly/i, split: true },
    { key: 'onboarded', match: /onboard|tank\s*(map|master|list)/i, split: true }
  ],
  MAPPING_RE: /^(te|eo)[-\s]?so\s*map/i
};

function fbUrl_() {
  const u = propGet_('FIREBASE_DB_URL').replace(/\/+$/, '');
  if (!u) throw new Error('Set the script property FIREBASE_DB_URL first');
  return u;
}

function fbRequest_(method, path, body) {
  // Signs in to Firebase as the script owner (Google OAuth: scopes firebase.database + userinfo.email
  // in appsscript.json) — no secret key needed. A legacy FIREBASE_SECRET is used only if OAuth is refused.
  const base = fbUrl_() + '/' + path.replace(/^\/+/, '') + '.json';
  const opts = { method: method, contentType: 'application/json', muteHttpExceptions: true };
  if (body !== undefined) opts.payload = JSON.stringify(body);
  let res = UrlFetchApp.fetch(base, Object.assign({ headers: { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() } }, opts));
  let code = res.getResponseCode(), mode = 'oauth';
  const secret = propGet_('FIREBASE_SECRET');
  if ((code === 401 || code === 403) && secret) {
    res = UrlFetchApp.fetch(base + '?auth=' + encodeURIComponent(secret), opts);
    code = res.getResponseCode(); mode = 'secret';
  }
  if (propGet_('FIREBASE_AUTH_MODE') !== mode) propSet_('FIREBASE_AUTH_MODE', mode);
  if (code >= 300) throw new Error('Firebase ' + method + ' ' + path + ' → ' + code + ' (' + mode + '): ' + res.getContentText().substring(0, 300));
  const txt = res.getContentText();
  return txt ? JSON.parse(txt) : null;
}

/** Run from the editor: checks that the backend can write to Firebase and how it signs in. */
function testFirebaseAuth() {
  fbRequest_('PUT', 'signals/authCheck', { at: Date.now() });
  Logger.log('Firebase write OK, signed in with: ' + propGet_('FIREBASE_AUTH_MODE'));
}

/** Firebase keys may not contain . # $ [ ] / */
function fbKey_(s) {
  s = String(s == null ? '' : s).trim();
  if (!s) return '_none';
  return s.replace(/[.#$\[\]\/%]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); });
}

function gzipB64_(obj) {
  const blob = Utilities.newBlob(JSON.stringify(obj), 'application/json');
  return Utilities.base64Encode(Utilities.gzip(blob).getBytes());
}

/** Same values the dashboard gets from the Excel export: dates → Excel serial numbers, blanks → null, trailing blanks dropped. */
function liveRows_(values, tz) {
  const out = new Array(values.length);
  for (let r = 0; r < values.length; r++) {
    const src = values[r];
    let end = src.length;
    while (end > 0 && (src[end - 1] === '' || src[end - 1] == null)) end--;
    const row = new Array(end);
    for (let c = 0; c < end; c++) {
      const v = src[c];
      if (v === '' || v == null) row[c] = null;
      else if (v instanceof Date) row[c] = dateSerial_(v, tz);
      else row[c] = v;
    }
    out[r] = row;
  }
  return out;
}

function dateSerial_(d, tz) {
  const p = Utilities.formatDate(d, tz, 'yyyy,MM,dd,HH,mm,ss').split(',').map(Number);
  const ms = Date.UTC(p[0], p[1] - 1, p[2], p[3], p[4], p[5]);
  const serial = ms / 86400000 + 25569;            // 1970-01-01 = 25569
  return Math.round(serial * 86400) / 86400;
}

function findTab_(ss, def) {
  if (def.key === 'uptime') return pickUptimeTab_(ss);
  return ss.getSheets().filter(function (s) { return def.match.test(s.getName().trim()); })[0] || null;
}

/** Per-tab stamps from the 'Last Updated' tab: { 'uptime': iso, 'last stock': iso, ... } (lower-case tab names) */
function readTabStamps_(ss) {
  const sh = ss.getSheetByName('Last Updated');
  if (!sh) return { values: [], stamps: {} };
  const v = sh.getDataRange().getValues();
  const stamps = {};
  if (v.length) {
    const head = v[0].map(function (h) { return String(h).toLowerCase(); });
    const iIso = head.findIndex(function (h) { return /iso/.test(h); });
    for (let r = 1; r < v.length; r++) {
      const name = String(v[r][0] || '').trim().toLowerCase();
      const cell = iIso >= 0 ? v[r][iIso] : '';
      const t = cell instanceof Date ? cell.getTime() : Date.parse(String(cell || ''));
      if (name && t) stamps[name] = t;
    }
  }
  return { values: v, stamps: stamps };
}

function territoryCol_(header) {
  return header.findIndex(function (h) {
    const s = String(h == null ? '' : h).trim().toLowerCase();
    return s === 'territory' || s === 'territory name' || s === 'territory_name';
  });
}

/** Runs every minute. Publishes only the tabs whose stamp changed. */
function publishLive(force) {
  force = force === true;   // a time trigger passes an event object here — that is not "force"
  if (!propGet_('FIREBASE_DB_URL')) return { skipped: 'no FIREBASE_DB_URL' };
  // Own "busy" flag (not the script lock): dashboard history saves hold the script lock for up to
  // a minute and must never hold up the live upload.
  const cache = CacheService.getScriptCache();
  const busy = cache.get('LIVE_BUSY');
  if (busy && Date.now() - Number(busy) < 5 * 60000) { Logger.log('Previous upload still running'); return { skipped: 'busy' }; }
  cache.put('LIVE_BUSY', String(Date.now()), 360);
  let result = null, uptimeChanged = false;
  try {
    const ss = SpreadsheetApp.openById(SHARED.UPTIME_SHEET_ID);
    const tz = ss.getSpreadsheetTimeZone() || SHARED.TZ;
    const info = readTabStamps_(ss);
    // What was last uploaded is read back from Firebase itself (not from Script properties,
    // which can be overwritten when someone saves the Project Settings page).
    let fbMeta = null;
    try { fbMeta = fbRequest_('GET', 'live/meta'); } catch (e) { Logger.log('meta read: ' + e); }
    const metaPrev = { tabs: {}, territories: (fbMeta && fbMeta.territories) || [], extraSig: (fbMeta && fbMeta.extraSig) || '' };
    if (fbMeta && fbMeta.tabs) Object.keys(fbMeta.tabs).forEach(function (k) { metaPrev.tabs[k] = fbMeta.tabs[k]; });
    const why = [];
    const update = {};
    const changed = [];
    const now = Date.now();

    LIVE.TABS.forEach(function (def) {
      const sh = findTab_(ss, def);
      if (!sh) return;
      const name = sh.getName();
      const stamp = info.stamps[name.trim().toLowerCase()] || 0;
      const prev = metaPrev.tabs[def.key];
      // No stamp for this tab → fall back to the sheet's size as a change signal
      const sig = stamp ? 'T' + stamp : 'N' + sh.getLastRow() + 'x' + sh.getLastColumn();
      if (!force && prev && prev.sig === sig) return;
      why.push(def.key + ': ' + (prev ? prev.sig : 'none') + ' -> ' + sig);
      const values = liveRows_(sh.getDataRange().getValues(), tz);
      const header = values[0] || [];
      const v = now;
      const entry = { v: v, sig: sig, stamp: stamp ? new Date(stamp).toISOString() : '', name: name, rows: Math.max(0, values.length - 1) };
      if (!def.split) {
        update['live/tab/' + def.key + '/_all'] = gzipB64_(values);
        entry.parts = ['_all'];
      } else {
        const tc = territoryCol_(header);
        const groups = {};
        for (let r = 1; r < values.length; r++) {
          const k = fbKey_(tc >= 0 ? values[r][tc] : '');
          (groups[k] = groups[k] || [header]).push(values[r]);
        }
        // remove territories that disappeared
        (prev && prev.parts || []).forEach(function (k) { if (!groups[k]) update['live/tab/' + def.key + '/' + k] = null; });
        entry.parts = Object.keys(groups);
        entry.parts.forEach(function (k) { update['live/tab/' + def.key + '/' + k] = gzipB64_(groups[k]); });
      }
      metaPrev.tabs[def.key] = entry;
      changed.push(def.key);
      if (def.key === 'uptime') {
        uptimeChanged = true;
        const tc = territoryCol_(header), set = {};
        if (tc >= 0) for (let r = 1; r < values.length; r++) { const t = values[r][tc]; if (t) set[String(t).trim()] = 1; }
        metaPrev.territories = Object.keys(set).sort();
      }
    });

    // small extra tabs ride along in meta: 'Last Updated' and the TE-SO map
    const lastUpd = liveRows_(info.values, tz);
    const mapSh = ss.getSheets().filter(function (s) { return LIVE.MAPPING_RE.test(s.getName().trim()); })[0];
    const mapping = mapSh ? liveRows_(mapSh.getDataRange().getValues(), tz) : null;
    const extraSig = String(JSON.stringify([lastUpd, mapping]).length) + ':' + Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify([lastUpd, mapping])));
    if (!changed.length && !force && metaPrev.extraSig === extraSig) { result = { skipped: 'unchanged' }; return result; }

    metaPrev.v = now;
    metaPrev.at = new Date(now).toISOString();
    metaPrev.extraSig = extraSig;
    const meta = {
      v: now, at: metaPrev.at, tabs: {}, extraSig: extraSig,
      territories: metaPrev.territories || [],
      lastUpdated: { name: 'Last Updated', rows: lastUpd },
      mapping: mapping ? { name: mapSh.getName(), rows: mapping } : null
    };
    Object.keys(metaPrev.tabs).forEach(function (k) {
      const t = metaPrev.tabs[k];
      meta.tabs[k] = { v: t.v, sig: t.sig || '', stamp: t.stamp, name: t.name, rows: t.rows, parts: t.parts };
    });
    update['live/meta'] = meta;
    fbRequest_('PATCH', '', update);       // one atomic multi-path write: data first, meta in the same commit
    Logger.log('Published ' + (changed.join(', ') || 'stamps only') + ' in ' + Math.round((Date.now() - now) / 1000) + ' s. ' + why.join('; '));

    result = { published: changed, at: metaPrev.at };
  } finally {
    cache.remove('LIVE_BUSY');
  }
  // Day history in Google Drive follows the same change (after the lock: it takes its own)
  if (uptimeChanged) { try { recordUptimeHistory(); } catch (e) { Logger.log('history: ' + e); } }
  return result;
}

/** Tell every open dashboard that remarks changed (called after a save). */
function signalRemarks_() {
  if (!propGet_('FIREBASE_DB_URL')) return;
  try { fbRequest_('PUT', 'signals/remarks', { v: remarksVersion_(), at: Date.now() }); } catch (e) { Logger.log('signal: ' + e); }
}

/** Run once from the editor after setting FIREBASE_DB_URL. */
function setupLiveData() {
  ['publishLive', 'recordUptimeHistory'].forEach(function (h) {
    ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === h) ScriptApp.deleteTrigger(t); });
  });
  ScriptApp.newTrigger('publishLive').timeBased().everyMinutes(1).create();
  // History still has its own safety net (in case Firebase is unreachable)
  ScriptApp.newTrigger('recordUptimeHistory').timeBased().everyMinutes(30).create();
  Logger.log(JSON.stringify(publishLive(true)));
  signalRemarks_();
}

function testLiveNow() { Logger.log(JSON.stringify(publishLive(true))); }
