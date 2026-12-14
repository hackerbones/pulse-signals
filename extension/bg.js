// Sends the session and chosen pair to the Pulse Signals app on this PC (127.0.0.1 only).
const BASE = 'http://127.0.0.1:47321';

async function post(path, body) {
  try {
    const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { ok: r.ok, data: await r.json().catch(() => ({})) };
  } catch (e) {
    return { ok: false, data: { error: 'The Pulse Signals app is not running on this PC.' } };
  }
}

async function sendSession(auth) {
  // Kept only in this browser session's memory (cleared when Brave closes) so it can be re-sent from the popup.
  await chrome.storage.session.set({ auth });
  const r = await post('/session', { auth });
  await chrome.storage.local.set({ lastSession: { time: Date.now(), ok: r.ok, demo: /"isDemo":1/.test(auth), error: r.ok ? '' : (r.data.error || 'failed') } });
  return r;
}

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m && m.t === 'auth' && sender.tab) {
    chrome.storage.session.get('auth').then(s => { if (s.auth !== m.d) sendSession(m.d); });
  } else if (m && m.t === 'asset' && sender.tab) {
    post('/asset', { asset: m.d }).then(() => chrome.storage.local.set({ lastAsset: { time: Date.now(), asset: m.d } }));
  } else if (m && m.t === 'resend') {
    chrome.storage.session.get('auth').then(s => s.auth ? sendSession(s.auth).then(r => reply(r)) : reply({ ok: false, data: { error: 'No session seen yet — reload the Pocket Option tab.' } }));
    return true;
  } else if (m && m.t === 'ping') {
    post('/ping', {}).then(reply);
    return true;
  }
});
