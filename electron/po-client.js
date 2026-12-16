// Read-only Pocket Option price feed, using the user's own session message.
// Runs in the Electron main process only; the session never reaches the page.
const WebSocket = require('ws');
const { EventEmitter } = require('events');

const Q = '/socket.io/?EIO=4&transport=websocket';
const DEMO = ['wss://demo-api-eu.po.market', 'wss://try-demo-eu.po.market'].map(h => h + Q);
const REAL = ['api-eu', 'api-sc', 'api-hk', 'api-fr2', 'api-us4', 'api-us3', 'api-us2', 'api-us-north',
  'api-fr', 'api-fin', 'api-asia', 'api-l', 'api-c', 'api-us-south', 'api-in', 'api-spb']
  .map(h => 'wss://' + h + '.po.market' + Q);
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// Field order of the asset list Pocket Option sends after login.
const ASSET_KEYS = ['id', 'asset', 'label', 'type', 'digits', 'payout', 'default_expiration', 'min_expiration',
  'expiration_step', 'is_otc', 'otc_id', 'real_id', 'signals', 'exp_time', 'active'];

class POClient extends EventEmitter {
  constructor() {
    super();
    this.ws = null; this.ssid = null; this.asset = null; this.stopped = true;
    this.authed = false; this.pendingBin = null; this.offset = null; this.idx = 0; this.fails = 0; this.watch = new Set();
  }

  // Accepts the whole 42["auth",{...}] message copied from the browser.
  static parse(raw) {
    const s = String(raw || '').trim();
    if (!s.startsWith('42["auth"')) throw new Error('Paste the whole message that starts with 42["auth",');
    let arr;
    try { arr = JSON.parse(s.slice(2)); } catch (e) { throw new Error('That message is cut off or changed. Copy the whole line again.'); }
    const o = arr && arr[1];
    if (!o || typeof o.session !== 'string' || !o.session) throw new Error('No "session" value found in that message.');
    return { msg: s, demo: Number(o.isDemo) === 1 };
  }

  start(raw) {
    const info = POClient.parse(raw);
    this.stop();
    this.ssid = info.msg; this.demo = info.demo;
    this.urls = process.env.PO_TEST_URL ? [process.env.PO_TEST_URL] : (info.demo ? DEMO : REAL);
    this.idx = 0; this.fails = 0; this.stopped = false; this.authFailed = false; this.offset = null; this.held = [];
    clearTimeout(this.holdT);
    this._open();
    return { demo: info.demo };
  }

  stop() {
    this.stopped = true;
    clearInterval(this.pingT); clearInterval(this.dealT); clearTimeout(this.retryT); clearTimeout(this.holdT);
    if (this.ws) { this.ws.removeAllListeners(); try { this.ws.terminate(); } catch (e) {} }
    this.ws = null; this.authed = false;
  }

  setAsset(a) {
    this.asset = a;
    if (this.authed) this._subscribe();
  }

  // Extra pairs to stream at the same time (used by auto-pick to compare markets).
  setWatch(list) {
    const next = new Set((list || []).filter(a => typeof a === 'string' && /^[#A-Za-z0-9_.\-]{2,40}$/.test(a)).slice(0, 24));
    if (this.authed) {
      for (const a of this.watch) if (!next.has(a) && a !== this.asset) this._send('42' + JSON.stringify(['unSubscribeSymbol', a]));
      for (const a of next) if (!this.watch.has(a)) this._send('42' + JSON.stringify(['subscribeSymbol', a]));
    }
    this.watch = next;
  }

  _open() {
    const url = this.urls[this.idx % this.urls.length];
    this.emit('status', { state: 'connecting', server: url.split('/')[2] });
    this.authed = false; this.pendingBin = null; this.lastErr = '';
    const ws = new WebSocket(url, { headers: { Origin: 'https://pocketoption.com', 'User-Agent': UA }, handshakeTimeout: 10000 });
    this.ws = ws;
    ws.on('message', (d, bin) => { try { this._onMessage(d, bin); } catch (e) { /* ignore one bad frame */ } });
    ws.on('error', e => { this.lastErr = e.message; });
    ws.on('close', () => this._onClose());
  }

  _onClose() {
    clearInterval(this.pingT); clearInterval(this.dealT);
    if (this.stopped || this.authFailed) return;
    const was = this.authed;
    this.authed = false;
    if (!was) { this.idx++; this.fails++; }
    const wait = was ? 2000 : Math.min(30000, 2000 * Math.max(1, this.fails));
    this.emit('status', { state: 'reconnecting', error: this.lastErr || 'connection closed' });
    this.retryT = setTimeout(() => this._open(), wait);
  }

  _send(s) { if (this.ws && this.ws.readyState === 1) this.ws.send(s); }

  _onMessage(data, isBinary) {
    if (isBinary) {
      const ev = this.pendingBin; this.pendingBin = null;
      this._event(ev, JSON.parse(Buffer.from(data).toString('utf8')));
      return;
    }
    const s = data.toString();
    if (s === '2') return this._send('3');
    if (s[0] === '0') return this._send('40');
    if (s.startsWith('40')) return this._send(this.ssid);
    if (s.includes('NotAuthorized')) {
      this.authFailed = true;
      this.emit('status', { state: 'auth_error', error: 'Pocket Option rejected this session. It has expired or you logged out — copy a fresh one.' });
      return this.stop();
    }
    const m = /^45\d*-(\[.*)$/s.exec(s) || /^42(\[.*)$/s.exec(s);
    if (!m) return;
    const [ev, payload] = JSON.parse(m[1]);
    if (ev === 'successauth') this._onAuth();
    if (payload && payload._placeholder) this.pendingBin = ev; // data arrives in the next binary frame
    else this._event(ev, payload);
  }

  _onAuth() {
    if (this.authed) return;
    this.authed = true; this.fails = 0;
    this.emit('status', { state: 'live', demo: this.demo });
    clearInterval(this.pingT);
    this.pingT = setInterval(() => this._send('42["ps"]'), 20000);
    // Ask for the account's open trades now and every few seconds, so trades placed on the website show up here.
    clearInterval(this.dealT);
    this._send('42["updateOpenedDeals"]');
    this.dealT = setInterval(() => { this._send('42["updateOpenedDeals"]'); if (++this.tickN % 10 === 0) this._send('42["getBalance"]'); }, 3000);
    this.tickN = 0;
    // History and trades wait for the first live price, which sets the server clock shift. If no price comes
    // (every watched market closed), go on after 15 s assuming the server clock matches this PC's.
    clearTimeout(this.holdT);
    this.holdT = setTimeout(() => { if (this.offset === null) { this.offset = 0; this._flushHeld(); } }, 15000);
    this._subscribe();
    this._send('42["getBalance"]');
    for (const a of this.watch) this._send('42' + JSON.stringify(['subscribeSymbol', a]));
  }

  // Ask for recent price history of a pair (best effort: Pocket Option's history request is undocumented).
  // `before` (seconds) asks for an older stretch, ending that long ago; Pulse fetches up to a day in 4-hour pieces.
  requestHistory(asset, seconds, before) {
    if (!this.authed || typeof asset !== 'string') return;
    // the request is in server time, so it waits until the server clock shift is known
    if (this.offset === null) { this.held = this.held || []; if (this.held.length < 60) this.held.push(['__req', [asset, seconds, before]]); return; }
    const now = Math.floor(Date.now() / 1000) + Math.round((this.offset || 0) / 1000) - Math.max(0, Math.min(172800, Number(before) || 0));
    this._send('42' + JSON.stringify(['loadHistoryPeriod', { asset, index: now * 100, time: now, offset: Math.min(14400, seconds || 7200), period: 5 }]));
  }

  _subscribe() {
    if (!this.asset) return;
    this._send('42' + JSON.stringify(['changeSymbol', { asset: this.asset, period: 60 }]));
    this._send('42' + JSON.stringify(['subscribeSymbol', this.asset]));
  }

  // Server times can be shifted by whole hours; line them up with this PC's clock.
  // Only LIVE prices may set the shift: they are "now" by definition. History and trades are old on purpose,
  // so they use the shift as it is (an old price must never move the clock).
  _liveTime(sec) {
    const t = Number(sec) * 1000;
    const first = this.offset === null;
    if (first || Math.abs(t - this.offset - Date.now()) > 20 * 60e3) {
      this.offset = Math.round((t - Date.now()) / 1800000) * 1800000;
    }
    if (first) setImmediate(() => this._flushHeld());
    return t - this.offset;
  }
  _oldTime(sec) { return Number(sec) * 1000 - (this.offset || 0); }

  // Hold history and trade messages until the clock shift is known.
  _hold(ev, d) {
    if (this.offset !== null) return false;
    this.held = this.held || [];
    if (this.held.length < 60) this.held.push([ev, d]);
    return true;
  }
  _flushHeld() {
    const h = this.held || []; this.held = [];
    for (const [ev, d] of h) { try { if (ev === '__req') this.requestHistory(d[0], d[1], d[2]); else this._event(ev, d); } catch (e) { /* ignore one bad message */ } }
  }

  _dealTime(sec) {
    const t = Number(sec) * 1000;
    if (!sec || !isFinite(t) || t <= 0) return null;
    return t - (this.offset || 0);
  }

  _deals(kind, list) {
    const out = [];
    for (const x of list) {
      if (!x || typeof x !== 'object' || x.id == null || typeof x.asset !== 'string') continue;
      out.push({
        id: String(x.id), asset: x.asset, dir: Number(x.command) === 1 ? 'down' : 'up',
        amount: Number(x.amount) || 0, pct: Number(x.percentProfit) || 0,
        open: Number(x.openPrice) || null, close: x.closePrice != null && Number(x.closePrice) > 0 ? Number(x.closePrice) : null,
        profit: x.profit != null ? Number(x.profit) : null,
        openT: this._dealTime(x.openTimestamp), closeT: this._dealTime(x.closeTimestamp),
        // trust the trade's own flag when present, otherwise the account this session belongs to
        demo: x.isDemo != null ? (x.isDemo === true || Number(x.isDemo) === 1) : !!this.demo, currency: String(x.currency || 'USD')
      });
    }
    if (out.length || kind === 'openList') this.emit('deals', { kind, deals: out });
  }

  _event(ev, d) {
    const isDeal = ev === 'successopenOrder' || ev === 'updateOpenedDeals' || ev === 'successcloseOrder' || ev === 'updateClosedDeals';
    const isHist = ev === 'loadHistoryPeriodFast' || ev === 'loadHistoryPeriod' || (ev !== 'updateStream' && d && typeof d === 'object' && Array.isArray(d.history));
    if ((isDeal || isHist) && this._hold(ev, d)) return;
    if (ev === 'successopenOrder' && d && typeof d === 'object' && !Array.isArray(d)) return this._deals('opened', [d]);
    if (ev === 'updateOpenedDeals' && Array.isArray(d)) return this._deals('openList', d);
    if (ev === 'successcloseOrder' && d && Array.isArray(d.deals)) return this._deals('closed', d.deals);
    if (ev === 'updateClosedDeals' && Array.isArray(d)) return this._deals('closed', d);
    if ((ev === 'successupdateBalance' || ev === 'successauth' || !ev) && d && typeof d === 'object' && d.balance != null && isFinite(Number(d.balance))) {
      this.emit('balance', { balance: Number(d.balance), demo: Number(d.isDemo) === 1 });
      if (ev) return;
    }
    if ((ev === 'loadHistoryPeriodFast' || ev === 'loadHistoryPeriod') && d && typeof d.asset === 'string') {
      const rows = Array.isArray(d.data) ? d.data : Array.isArray(d.candles) ? d.candles : [];
      const per = Number(d.period) || 5, ticks = [];
      for (const it of rows) {
        const t = it && typeof it === 'object' && !Array.isArray(it) ? it.time : Array.isArray(it) ? it[0] : null;
        const c = it && typeof it === 'object' && !Array.isArray(it) ? it.close : Array.isArray(it) ? it[2] : null;
        if (Number(c) > 0 && Number(t) > 0) ticks.push([this._oldTime(Number(t) + per), Number(c)]);
      }
      if (ticks.length) this.emit('history', { asset: d.asset, ticks: ticks.sort((a, b) => a[0] - b[0]), source: 'candles' });
      return;
    }
    if (ev === 'updateStream' && Array.isArray(d)) {
      const by = new Map();
      for (const it of d) {
        if (!Array.isArray(it) || !(Number(it[2]) > 0)) continue;
        if (it[0] !== this.asset && !this.watch.has(it[0])) continue;
        if (!by.has(it[0])) by.set(it[0], []);
        by.get(it[0]).push([this._liveTime(it[1]), Number(it[2])]);
      }
      for (const [asset, ticks] of by) this.emit('ticks', { asset, ticks });
    } else if (ev === 'updateAssets' && Array.isArray(d)) {
      const list = [];
      for (const it of d) {
        if (!Array.isArray(it)) continue;
        const o = {};
        ASSET_KEYS.forEach((k, i) => { o[k] = it[i]; });
        if (typeof o.asset === 'string' && o.active !== false && o.active !== 0) {
          list.push({ asset: o.asset, label: String(o.label || o.asset), payout: Number(o.payout) || null,
            digits: Number.isInteger(o.digits) ? o.digits : null, otc: !!o.is_otc, type: String(o.type || '') });
        }
      }
      if (list.length) this.emit('assets', list);
    } else if (d && typeof d === 'object' && (d.asset === this.asset || this.watch.has(d.asset)) && Array.isArray(d.history)) {
      // Recent price history for the chosen pair, used to warm up the indicators.
      const ticks = [];
      for (const it of d.history) {
        if (Array.isArray(it) && Number(it[1]) > 0) ticks.push([this._oldTime(it[0]), Number(it[1])]);
      }
      const now = Date.now();
      const ok = ticks.filter(x => x[0] > now - 4 * 3600e3 && x[0] <= now + 5000).sort((a, b) => a[0] - b[0]);
      if (ok.length) this.emit('history', { asset: d.asset, ticks: ok, source: 'ticks' });
    }
  }
}

module.exports = POClient;
