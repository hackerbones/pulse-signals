const $ = id => document.getElementById(id);
const ago = t => { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? s + 's ago' : s < 3600 ? Math.round(s / 60) + ' min ago' : Math.round(s / 3600) + ' h ago'; };

function refresh() {
  chrome.runtime.sendMessage({ t: 'ping' }, r => {
    const el = $('app');
    if (r && r.ok) { el.className = 'ok'; el.textContent = r.data.live ? 'Pulse app running · reading Pocket Option prices' : 'Pulse app running · not connected yet'; }
    else { el.className = 'bad'; el.textContent = 'Pulse app not running — open it, then reload the Pocket Option tab.'; }
  });
  chrome.storage.local.get(['lastSession', 'lastAsset'], s => {
    const L = s.lastSession, A = s.lastAsset;
    $('sess').textContent = L ? (L.ok ? 'Session sent ' + ago(L.time) + (L.demo ? ' (demo)' : ' (REAL account)') : 'Last send failed: ' + L.error) : 'No session seen yet — open or reload pocketoption.com.';
    $('pair').textContent = A ? 'Pair: ' + A.asset + ' · ' + ago(A.time) : '';
  });
}

$('again').addEventListener('click', () => {
  $('again').disabled = true;
  chrome.runtime.sendMessage({ t: 'resend' }, () => { $('again').disabled = false; refresh(); });
});
refresh();
