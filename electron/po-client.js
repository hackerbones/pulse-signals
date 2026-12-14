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
    this.authed = false; this.pendingBin = null; this.offset = null; this.idx = 0; this.fails = 0;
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
    this.idx = 0; this.fails = 0; this.stopped = false; this.authFailed = false; this.offset = null;
    this._open();
    return { demo: info.demo };
  }

  stop() {
    this.stopped = true;
    clearInterval(this.pingT); clearTimeout(this.retryT);
    if (this.ws) { this.ws.removeAllListeners(); try { this.ws.terminate(); } catch (e) {} }
    this.ws = null; this.authed = false;
  }

  setAsset(a) {
    this.asset = a;
    if (this.authed) this._subscribe();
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
    clearInterval(this.pingT);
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
    this._subscribe();
  }

  _subscribe() {
    if (!this.asset) return;
    this._send('42' + JSON.stringify(['changeSymbol', { asset: this.asset, period: 60 }]));
    this._send('42' + JSON.stringify(['subscribeSymbol', this.asset]));
  }

  // Server times can be shifted by whole hours; line them up with this PC's clock.
  _time(sec) {
    const t = Number(sec) * 1000;
    if (this.offset === null || Math.abs(t - this.offset - Date.now()) > 20 * 60e3) {
      this.offset = Math.round((t - Date.now()) / 1800000) * 1800000;
    }
    return t - this.offset;
  }

  _event(ev, d) {
    if (ev === 'updateStream' && Array.isArray(d)) {
      const ticks = [];
      for (const it of d) {
        if (Array.isArray(it) && it[0] === this.asset && Number(it[2]) > 0) ticks.push([this._time(it[1]), Number(it[2])]);
      }
      if (ticks.length) this.emit('ticks', { asset: this.asset, ticks });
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
    } else if (d && typeof d === 'object' && d.asset === this.asset && Array.isArray(d.history)) {
      // Recent price history for the chosen pair, used to warm up the indicators.
      const ticks = [];
      for (const it of d.history) {
        if (Array.isArray(it) && Number(it[1]) > 0) ticks.push([this._time(it[0]), Number(it[1])]);
      }
      const now = Date.now();
      const ok = ticks.filter(x => x[0] > now - 30 * 60e3 && x[0] <= now + 5000).sort((a, b) => a[0] - b[0]);
      if (ok.length) this.emit('history', { asset: this.asset, ticks: ok });
    }
  }
}

module.exports = POClient;
