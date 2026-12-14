// Preload for the built-in Pocket Option window. Adds a tiny watcher to the page that notices
// its own login message and pair changes (it never changes what the page sends), and passes them to Pulse.
const { contextBridge, ipcRenderer, webFrame } = require('electron');

function hook() {
  if (window.__pulseLink) return;
  window.__pulseLink = true;
  const send = WebSocket.prototype.send;
  WebSocket.prototype.send = function (data) {
    try {
      if (typeof data === 'string' && (data.startsWith('42["auth"') || data.startsWith('42["changeSymbol"'))) {
        window.postMessage({ __pulse: 1, d: data }, location.origin);
      }
    } catch (e) { /* never break the page */ }
    return send.apply(this, arguments);
  };
}

try {
  if (contextBridge.executeInMainWorld) contextBridge.executeInMainWorld({ func: hook });
  else webFrame.executeJavaScript('(' + hook.toString() + ')()');
} catch (e) {
  try { webFrame.executeJavaScript('(' + hook.toString() + ')()'); } catch (err) {}
}

window.addEventListener('message', e => {
  if (e.source !== window || !e.data || e.data.__pulse !== 1) return;
  ipcRenderer.send('po:frame', String(e.data.d || '').slice(0, 10000));
});
