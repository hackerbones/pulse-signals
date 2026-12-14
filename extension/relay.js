// Passes messages from page.js to the extension's background worker.
window.addEventListener('message', e => {
  if (e.source !== window || !e.data || e.data.__pulse !== 1) return;
  const t = e.data.t, d = String(e.data.d || '').slice(0, 10000);
  if (t === 'auth' || t === 'asset') {
    try { chrome.runtime.sendMessage({ t, d }); } catch (err) { /* extension was reloaded */ }
  }
});
