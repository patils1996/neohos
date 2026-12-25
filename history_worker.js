/*! Copyright (c) 2026 the copyright owner(s) of this project. All rights reserved. See LICENSE. */
/* history_worker.js — downloads, compresses and saves uptime history in the background (see history_core.js) */
importScripts('history_core.js');
var chain = Promise.resolve();
self.onmessage = function (e) {
  var m = e.data;
  // one job at a time: keeps memory low and writes in order
  chain = chain.then(function () { return HistoryCore.ops[m.op](m.args); })
    .then(function (r) { self.postMessage({ id: m.id, ok: true, result: r }); },
      function (err) { self.postMessage({ id: m.id, ok: false, error: (err && err.message) || String(err) }); });
};
