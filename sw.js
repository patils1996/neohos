/*! Copyright (c) 2026 the copyright owner(s) of this project. All rights reserved. See LICENSE. */
const CACHE_NAME = 'bpcl-dashboard-v76';
const ASSETS = [
  './',
  './index.html',
  './tank_stock_dashboard.html',
  './manifest.json',
  './pwa-install.js',
  './tank_stock.js',
  './day_end_mis.js',
  './day_end_mis.css',
  './territory_performance.js',
  './territory_performance.css',
  './filter_drawer.js',
  './filter_drawer.css',
  './data_freshness.js',
  './data_freshness.css',
  './dashboard_extra_charts.js',
  './dashboard_extra_charts.css',
  './share_kit.js',
  './share_kit.css',
  './tank_stock_ui.css',
  './overview_layout.css',
  './multiselect.js',
  './multiselect.css',
  './scope_filter.js',
  './workbook_reader.js',
  './xlsx_worker.js',
  './html2canvas.min.js',
  './jspdf.umd.min.js',
  './styles.css',
  './ui-refresh.css',
  './ui-refresh.js',
  './app.js',
  './trend.js',
  './comparison.js',
  './history_core.js',
  './history_store.js',
  './history_worker.js',
  './new_logic_dashboard.js',
  './outlets_status.js',
  './outlet_history.js',
  './outlet_history.css',
  './cloud_sync.js',
  './firebase_live.js',
  './whatsapp_alerts.js',
  './whatsapp_config.js',
  './day_monitoring_config.js',
  './mapping.json',
  './xlsx.full.min.js',
  './chart.umd.min.js',
  './favicon-32x32.png',
  './favicon.ico',
  './bpcl_logo_card.png',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-192.png',
  './icon-maskable-512.png',
  './apple-touch-icon.png'
];

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(ASSETS).catch(err => console.warn('Cache addAll failed:', err));
    })
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME && key.indexOf('bpcl-fb-live') !== 0) { // keep the saved live data copy
            return caches.delete(key);
          }
        })
      );
    }).then(() => self.clients.claim())
  );
});

const CACHE_FIRST_RE = /\/(xlsx\.full\.min\.js|chart\.umd\.min\.js|html2canvas\.min\.js|jspdf\.umd\.min\.js|favicon\.ico|favicon-32x32\.png|icon-192\.png|icon-512\.png|icon-maskable-192\.png|icon-maskable-512\.png|apple-touch-icon\.png|bpcl_logo_card\.png)$/i;

self.addEventListener('fetch', (e) => {
  const req = e.request;
  // Only handle same-origin GET requests; let API calls (Apps Script, Google Sheets, POSTs) go straight to the network
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Heavy third-party libs & static icons: cache-first so mobile cold opens skip 1.6+ MB network roundtrips
  if (CACHE_FIRST_RE.test(url.pathname)) {
    e.respondWith(
      caches.match(req, { ignoreSearch: true }).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res && res.ok && res.type === 'basic') {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        });
      })
    );
    return;
  }

  // App code & HTML: network-first with a 2.5s timeout so slow mobile connections fall back to cached shell fast
  const offlineFallback = () =>
    caches.match(req, { ignoreSearch: true }).then((res) => res || (req.mode === 'navigate' ? caches.match('./index.html') : undefined));

  e.respondWith(
    new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        offlineFallback().then((cached) => {
          if (!settled && cached) {
            settled = true;
            resolve(cached);
          }
        });
      }, 2500);

      fetch(req).then((res) => {
        clearTimeout(timer);
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
        }
        if (!settled) {
          settled = true;
          resolve(res);
        }
      }).catch((err) => {
        clearTimeout(timer);
        if (settled) return;
        offlineFallback().then((cached) => {
          if (settled) return;
          settled = true;
          if (cached) resolve(cached);
          else resolve(Response.error ? Response.error() : new Response('', { status: 504 }));
        });
      });
    })
  );
});
