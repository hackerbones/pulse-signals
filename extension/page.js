// Runs inside the Pocket Option page. Watches the page's own outgoing WebSocket messages for
// the login message and for pair changes, and hands them to relay.js. It never changes what is sent.
(() => {
  if (window.__pulseLink) return;
  window.__pulseLink = true;
  const send = WebSocket.prototype.send;
  const post = (t, d) => { try { window.postMessage({ __pulse: 1, t, d }, location.origin); } catch (e) {} };
  WebSocket.prototype.send = function (data) {
    try {
      if (typeof data === 'string') {
        if (data.startsWith('42["auth"')) post('auth', data);
        else if (data.startsWith('42["changeSymbol"')) {
          const a = JSON.parse(data.slice(2))[1];
          if (a && typeof a.asset === 'string') post('asset', a.asset);
        }
      }
    } catch (e) { /* never break the page */ }
    return send.apply(this, arguments);
  };
})();
