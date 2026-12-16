// Pocket Option prices on the Android app.
// Uses Pulse's native PoSocket plugin (android-extra/PoSocketPlugin.java) for the connection, and exposes the same
// window.poBridge the Windows app has, so the rest of Pulse works unchanged. Does nothing on the web or on Windows.
(function () {
  var C = window.Capacitor;
  if (!C || !C.isNativePlatform || !C.isNativePlatform()) return;
  var P = C.registerPlugin ? C.registerPlugin('PoSocket') : (C.Plugins && C.Plugins.PoSocket);
  if (!P) return;

  var Q = '/socket.io/?EIO=4&transport=websocket';
  var DEMO = ['wss://demo-api-eu.po.market', 'wss://try-demo-eu.po.market'].map(function (h) { return h + Q; });
  var REAL = ['api-eu', 'api-sc', 'api-hk', 'api-fr2', 'api-us4', 'api-us3', 'api-us2', 'api-us-north',
    'api-fr', 'api-fin', 'api-asia', 'api-l', 'api-c', 'api-us-south', 'api-in', 'api-spb']
    .map(function (h) { return 'wss://' + h + '.po.market' + Q; });
  var ASSET_KEYS = ['id', 'asset', 'label', 'type', 'digits', 'payout', 'default_expiration', 'min_expiration',
    'expiration_step', 'is_otc', 'otc_id', 'real_id', 'signals', 'exp_time', 'active'];
  var UA = navigator.userAgent.replace('; wv', '').replace(/ Version\/[\d.]+/, '');
  var SAFE = /^[#A-Za-z0-9_.\-]{2,40}$/;

  var handlers = {};
  function emit(ch, d) { (handlers[ch] || []).forEach(function (f) { try { f(d); } catch (e) {} }); }

  function parse(raw) {
    var s = String(raw || '').trim();
    if (s.indexOf('42["auth"') !== 0) throw new Error('Paste the whole message that starts with 42["auth",');
    var arr;
    try { arr = JSON.parse(s.slice(2)); } catch (e) { throw new Error('That message is cut off or changed. Copy the whole line again.'); }
    var o = arr && arr[1];
    if (!o || typeof o.session !== 'string' || !o.session) throw new Error('No "session" value found in that message.');
    return { msg: s, demo: Number(o.isDemo) === 1 };
  }

  // ---- the client (same protocol as electron/po-client.js)
  var c = { ssid: null, demo: true, asset: null, watch: [], stopped: true, authed: false, authFailed: false,
    pendingBin: null, offset: null, urls: [], idx: 0, fails: 0, pingT: null, dealT: null, retryT: null, holdT: null, held: [], tickN: 0, lastErr: '' };

  function send(s) { if (!c.stopped) P.send({ data: s }).catch(function () {}); }
  function start(raw) {
    var info = parse(raw);
    stop();
    c.ssid = info.msg; c.demo = info.demo; c.urls = info.demo ? DEMO : REAL;
    c.idx = 0; c.fails = 0; c.stopped = false; c.authFailed = false; c.offset = null; c.held = [];
    clearTimeout(c.holdT);
    open();
    return { demo: info.demo };
  }
  function stop() {
    c.stopped = true;
    clearInterval(c.pingT); clearInterval(c.dealT); clearTimeout(c.retryT); clearTimeout(c.holdT);
    c.authed = false;
    P.close().catch(function () {});
  }
  function open() {
    var url = c.urls[c.idx % c.urls.length];
    emit('po:status', { state: 'connecting', server: url.split('/')[2] });
    c.authed = false; c.pendingBin = null; c.lastErr = '';
    P.connect({ url: url, origin: 'https://pocketoption.com', userAgent: UA }).catch(function (e) { c.lastErr = String(e && e.message || e); onClose(); });
  }
  function onClose(err) {
    clearInterval(c.pingT); clearInterval(c.dealT);
    if (c.stopped || c.authFailed) return;
    var was = c.authed; c.authed = false;
    if (!was) { c.idx++; c.fails++; }
    var wait = was ? 2000 : Math.min(30000, 2000 * Math.max(1, c.fails));
    emit('po:status', { state: 'reconnecting', error: err || c.lastErr || 'connection closed' });
    c.retryT = setTimeout(open, wait);
  }
  function subscribe() {
    if (!c.asset) return;
    send('42' + JSON.stringify(['changeSymbol', { asset: c.asset, period: 60 }]));
    send('42' + JSON.stringify(['subscribeSymbol', c.asset]));
  }
  function onAuth() {
    if (c.authed) return;
    c.authed = true; c.fails = 0;
    emit('po:status', { state: 'live', demo: c.demo });
    clearInterval(c.pingT); c.pingT = setInterval(function () { send('42["ps"]'); }, 20000);
    clearInterval(c.dealT); c.tickN = 0;
    send('42["updateOpenedDeals"]');
    c.dealT = setInterval(function () { send('42["updateOpenedDeals"]'); if (++c.tickN % 10 === 0) send('42["getBalance"]'); }, 3000);
    // history and trades wait for the first live price (it sets the server clock shift); after 15 s go on anyway
    clearTimeout(c.holdT);
    c.holdT = setTimeout(function () { if (c.offset === null) { c.offset = 0; flushHeld(); } }, 15000);
    subscribe();
    send('42["getBalance"]');
    c.watch.forEach(function (a) { send('42' + JSON.stringify(['subscribeSymbol', a])); });
  }
  // Only LIVE prices may set the server clock shift; history and trades are old on purpose and just use it.
  function liveTime(sec) {
    var t = Number(sec) * 1000, first = c.offset === null;
    if (first || Math.abs(t - c.offset - Date.now()) > 20 * 60e3) c.offset = Math.round((t - Date.now()) / 1800000) * 1800000;
    if (first) setTimeout(flushHeld, 0);
    return t - c.offset;
  }
  function oldTime(sec) { return Number(sec) * 1000 - (c.offset || 0); }
  function hold(ev, d) { if (c.offset !== null) return false; if (c.held.length < 60) c.held.push([ev, d]); return true; }
  function flushHeld() { var h = c.held; c.held = []; h.forEach(function (x) { try { if (x[0] === '__req') reqHistory(x[1][0], x[1][1], x[1][2]); else onEvent(x[0], x[1]); } catch (e) {} }); }
  // a history request is in server time, so it waits until the server clock shift is known
  function reqHistory(asset, seconds, before) {
    if (!c.authed || !SAFE.test(String(asset))) return;
    if (c.offset === null) { if (c.held.length < 60) c.held.push(['__req', [asset, seconds, before]]); return; }
    var now = Math.floor(Date.now() / 1000) + Math.round((c.offset || 0) / 1000) - Math.max(0, Math.min(172800, Number(before) || 0));
    send('42' + JSON.stringify(['loadHistoryPeriod', { asset: String(asset), index: now * 100, time: now, offset: Math.min(14400, seconds || 7200), period: 5 }]));
  }
  function onMessage(data, bin) {
    if (bin) { var ev = c.pendingBin; c.pendingBin = null; var j; try { j = JSON.parse(data); } catch (e) { return; } onEvent(ev, j); return; }
    var s = String(data);
    if (s === '2') return send('3');
    if (s[0] === '0') return send('40');
    if (s.indexOf('40') === 0) return send(c.ssid);
    if (s.indexOf('NotAuthorized') >= 0) {
      c.authFailed = true;
      emit('po:status', { state: 'auth_error', error: 'Pocket Option rejected this session. It has expired or you logged out — log in again.' });
      return stop();
    }
    var m = /^45\d*-(\[[\s\S]*)$/.exec(s) || /^42(\[[\s\S]*)$/.exec(s);
    if (!m) return;
    var arr; try { arr = JSON.parse(m[1]); } catch (e) { return; }
    var evn = arr[0], payload = arr[1];
    if (evn === 'successauth') onAuth();
    if (payload && payload._placeholder) c.pendingBin = evn; else onEvent(evn, payload);
  }
  function deals(kind, list) {
    var out = [];
    list.forEach(function (x) {
      if (!x || typeof x !== 'object' || x.id == null || typeof x.asset !== 'string') return;
      var dt = function (sec) { var t = Number(sec) * 1000; return (!sec || !isFinite(t) || t <= 0) ? null : t - (c.offset || 0); };
      out.push({ id: String(x.id), asset: x.asset, dir: Number(x.command) === 1 ? 'down' : 'up',
        amount: Number(x.amount) || 0, pct: Number(x.percentProfit) || 0,
        open: Number(x.openPrice) || null, close: x.closePrice != null && Number(x.closePrice) > 0 ? Number(x.closePrice) : null,
        profit: x.profit != null ? Number(x.profit) : null, openT: dt(x.openTimestamp), closeT: dt(x.closeTimestamp),
        demo: x.isDemo != null ? (x.isDemo === true || Number(x.isDemo) === 1) : !!c.demo, currency: String(x.currency || 'USD') });
    });
    if (out.length || kind === 'openList') emit('po:deals', { kind: kind, deals: out });
  }
  function onEvent(ev, d) {
    var isDeal = ev === 'successopenOrder' || ev === 'updateOpenedDeals' || ev === 'successcloseOrder' || ev === 'updateClosedDeals';
    var isHist = ev === 'loadHistoryPeriodFast' || ev === 'loadHistoryPeriod' || (ev !== 'updateStream' && d && typeof d === 'object' && Array.isArray(d.history));
    if ((isDeal || isHist) && hold(ev, d)) return;
    if ((ev === 'successupdateBalance' || ev === 'successauth' || !ev) && d && typeof d === 'object' && d.balance != null && isFinite(Number(d.balance))) {
      emit('po:balance', { balance: Number(d.balance), demo: Number(d.isDemo) === 1 });
      if (ev) return;
    }
    if (ev === 'successopenOrder' && d && typeof d === 'object' && !Array.isArray(d)) return deals('opened', [d]);
    if (ev === 'updateOpenedDeals' && Array.isArray(d)) return deals('openList', d);
    if (ev === 'successcloseOrder' && d && Array.isArray(d.deals)) return deals('closed', d.deals);
    if (ev === 'updateClosedDeals' && Array.isArray(d)) return deals('closed', d);
    if ((ev === 'loadHistoryPeriodFast' || ev === 'loadHistoryPeriod') && d && typeof d.asset === 'string') {
      var rows = Array.isArray(d.data) ? d.data : Array.isArray(d.candles) ? d.candles : [], per = Number(d.period) || 5, hk = [];
      rows.forEach(function (it) {
        var t = it && typeof it === 'object' && !Array.isArray(it) ? it.time : Array.isArray(it) ? it[0] : null;
        var cl = it && typeof it === 'object' && !Array.isArray(it) ? it.close : Array.isArray(it) ? it[2] : null;
        if (Number(cl) > 0 && Number(t) > 0) hk.push([oldTime(Number(t) + per), Number(cl)]);
      });
      if (hk.length) emit('po:history', { asset: d.asset, ticks: hk.sort(function (a, b) { return a[0] - b[0]; }), source: 'candles' });
      return;
    }
    if (ev === 'updateStream' && Array.isArray(d)) {
      var by = {};
      d.forEach(function (it) {
        if (!Array.isArray(it) || !(Number(it[2]) > 0)) return;
        if (it[0] !== c.asset && c.watch.indexOf(it[0]) < 0) return;
        (by[it[0]] = by[it[0]] || []).push([liveTime(it[1]), Number(it[2])]);
      });
      Object.keys(by).forEach(function (a) { emit('po:ticks', { asset: a, ticks: by[a] }); });
    } else if (ev === 'updateAssets' && Array.isArray(d)) {
      var list = [];
      d.forEach(function (it) {
        if (!Array.isArray(it)) return;
        var o = {}; ASSET_KEYS.forEach(function (k, i) { o[k] = it[i]; });
        if (typeof o.asset === 'string' && o.active !== false && o.active !== 0) {
          list.push({ asset: o.asset, label: String(o.label || o.asset), payout: Number(o.payout) || null,
            digits: Number.isInteger(o.digits) ? o.digits : null, otc: !!o.is_otc, type: String(o.type || '') });
        }
      });
      if (list.length) emit('po:assets', list);
    } else if (d && typeof d === 'object' && (d.asset === c.asset || c.watch.indexOf(d.asset) >= 0) && Array.isArray(d.history)) {
      var tk = [];
      d.history.forEach(function (it) { if (Array.isArray(it) && Number(it[1]) > 0) tk.push([oldTime(it[0]), Number(it[1])]); });
      var now = Date.now();
      var ok = tk.filter(function (x) { return x[0] > now - 4 * 3600e3 && x[0] <= now + 5000; }).sort(function (a, b) { return a[0] - b[0]; });
      if (ok.length) emit('po:history', { asset: d.asset, ticks: ok, source: 'ticks' });
    }
  }

  P.addListener('message', function (m) { if (m) onMessage(m.data, !!m.bin); });
  P.addListener('close', function (m) { onClose(m && (m.error || m.reason)); });

  // ---- pages: the login screen reports the page's login line and the pair you open
  function loadSaved() { return P.loadSession().then(function (r) { return r && r.session ? r.session : ''; }); }
  P.addListener('frame', function (f) {
    var d = f && f.d; if (typeof d !== 'string') return;
    if (d.indexOf('42["auth"') === 0) {
      var info; try { info = parse(d); } catch (e) { return; }
      loadSaved().then(function (old) {
        var changed = old !== d.trim();
        return P.saveSession({ session: d.trim() }).then(function () {
          if (changed || !c.authed) start(d);
          emit('po:captured', { source: 'the Pocket Option page', demo: info.demo, changed: changed });
        });
      }).catch(function (e) { emit('po:captured', { source: 'the Pocket Option page', error: String(e && e.message || e) }); });
    } else if (d.indexOf('42["changeSymbol"') === 0) {
      try { var a = JSON.parse(d.slice(2))[1].asset; if (SAFE.test(a)) emit('po:viewAsset', { asset: a, source: 'the Pocket Option page' }); } catch (e) {}
    }
  });

  // ---- the screen: Full hides the phone's status and navigation bars; Mini, Full and Auto signals keep the screen on
  var scr = { full: false, mode: false, auto: false };
  function pushScreen() { return P.setScreen({ full: scr.full, keepOn: scr.mode || scr.auto }).catch(function () {}); }

  window.poBridge = {
    mobile: true,
    winMode: function (m) { scr.full = m === 'max'; scr.mode = m === 'mini' || m === 'max'; return pushScreen(); },
    screenOn: function (on) { scr.auto = !!on; return pushScreen(); },
    hasSaved: function () { return loadSaved().then(function (s) { return !!s; }); },
    save: function (raw) { var info = parse(raw); return P.saveSession({ session: String(raw).trim() }).then(function () { return { demo: info.demo }; }); },
    connect: function () { return loadSaved().then(function (s) { if (!s) throw new Error('No saved session yet.'); return start(s); }); },
    disconnect: function () { stop(); emit('po:status', { state: 'stopped' }); return Promise.resolve(); },
    forget: function () { stop(); emit('po:status', { state: 'stopped' }); return P.forgetSession(); },
    setAsset: function (a) { if (SAFE.test(String(a))) { c.asset = String(a); if (c.authed) subscribe(); } return Promise.resolve(); },
    setWatch: function (list) {
      var next = (Array.isArray(list) ? list : []).map(String).filter(function (a) { return SAFE.test(a); }).slice(0, 16);
      if (c.authed) {
        c.watch.forEach(function (a) { if (next.indexOf(a) < 0 && a !== c.asset) send('42' + JSON.stringify(['unSubscribeSymbol', a])); });
        next.forEach(function (a) { if (c.watch.indexOf(a) < 0) send('42' + JSON.stringify(['subscribeSymbol', a])); });
      }
      c.watch = next; return Promise.resolve();
    },
    requestHistory: function (asset, seconds, before) { reqHistory(asset, seconds, before); return Promise.resolve(); },
    openLogin: function () { return P.openLogin(); },
    openApp: function () { try { return Promise.resolve(P.openPocketOption()); } catch (e) { return Promise.reject(e); } },
    // background check (every 15 minutes, even with Pulse closed) that the linked PC is still practising
    setWatchdog: function (o) { return P.setWatchdog ? P.setWatchdog(o || {}).catch(function () {}) : Promise.resolve(); },
    on: function (ch, cb) { if (/^po:/.test(ch)) (handlers[ch] = handlers[ch] || []).push(cb); }
  };
})();
