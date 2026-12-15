package com.hackerbones.pulse;

import android.app.Dialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.security.crypto.EncryptedSharedPreferences;
import androidx.security.crypto.MasterKey;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

/**
 * Pulse's connection to Pocket Option on Android.
 * A native WebSocket can send the same Origin header as the Pocket Option website, which the app's web layer cannot.
 * It only reads prices and the account's trades; it never places trades.
 */
@CapacitorPlugin(name = "PoSocket")
public class PoSocketPlugin extends Plugin {

    private static final String PO_URL = "https://pocketoption.com/en/cabinet/demo-quick-high-low/";
    // Watches the Pocket Option page's own outgoing messages for its login line and pair changes; never changes them.
    private static final String HOOK =
        "(function(){if(window.__pulseLink)return;window.__pulseLink=1;var S=WebSocket.prototype.send;" +
        "WebSocket.prototype.send=function(d){try{if(typeof d==='string'&&(d.indexOf('42[\"auth\"')===0||d.indexOf('42[\"changeSymbol\"')===0)" +
        "&&window.PulseLink)window.PulseLink.frame(d)}catch(e){}return S.apply(this,arguments)}})();";

    private OkHttpClient client;
    private WebSocket ws;
    private int gen = 0;
    private Dialog loginDialog;

    @Override
    public void load() {
        client = new OkHttpClient.Builder()
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .connectTimeout(12, TimeUnit.SECONDS)
            .build();
    }

    // ---- the connection
    @PluginMethod
    public void connect(PluginCall call) {
        String url = call.getString("url");
        String origin = call.getString("origin", "https://pocketoption.com");
        String ua = call.getString("userAgent", "Mozilla/5.0");
        if (url == null || !url.startsWith("wss://")) { call.reject("Bad address"); return; }
        closeSocket();
        final int my = ++gen;
        Request req = new Request.Builder().url(url).header("Origin", origin).header("User-Agent", ua).build();
        ws = client.newWebSocket(req, new WebSocketListener() {
            @Override public void onOpen(WebSocket s, Response r) {
                if (my != gen) return;
                notifyListeners("open", new JSObject());
            }
            @Override public void onMessage(WebSocket s, String text) {
                if (my != gen) return;
                JSObject o = new JSObject(); o.put("data", text); o.put("bin", false);
                notifyListeners("message", o);
            }
            @Override public void onMessage(WebSocket s, ByteString bytes) {
                if (my != gen) return;
                JSObject o = new JSObject(); o.put("data", bytes.utf8()); o.put("bin", true);
                notifyListeners("message", o);
            }
            @Override public void onClosing(WebSocket s, int code, String reason) { s.close(1000, null); }
            @Override public void onClosed(WebSocket s, int code, String reason) {
                if (my != gen) return;
                JSObject o = new JSObject(); o.put("code", code); o.put("reason", reason == null ? "" : reason);
                notifyListeners("close", o);
            }
            @Override public void onFailure(WebSocket s, Throwable t, Response r) {
                if (my != gen) return;
                JSObject o = new JSObject(); o.put("error", t == null ? "connection failed" : String.valueOf(t.getMessage()));
                notifyListeners("close", o);
            }
        });
        call.resolve();
    }

    @PluginMethod
    public void send(PluginCall call) {
        String d = call.getString("data");
        if (ws != null && d != null) ws.send(d);
        call.resolve();
    }

    @PluginMethod
    public void close(PluginCall call) { closeSocket(); call.resolve(); }

    private void closeSocket() {
        gen++;
        if (ws != null) { try { ws.cancel(); } catch (Exception e) { /* already closed */ } ws = null; }
    }

    // ---- the session, stored with Android Keystore encryption, inside this app only
    private SharedPreferences prefs() throws Exception {
        MasterKey key = new MasterKey.Builder(getContext()).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build();
        return EncryptedSharedPreferences.create(getContext(), "pulse_secure", key,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM);
    }

    @PluginMethod
    public void saveSession(PluginCall call) {
        try { prefs().edit().putString("po", call.getString("session", "")).apply(); call.resolve(); }
        catch (Exception e) { call.reject("Could not store the session securely: " + e.getMessage()); }
    }

    @PluginMethod
    public void loadSession(PluginCall call) {
        try {
            String s = prefs().getString("po", "");
            JSObject o = new JSObject(); o.put("session", s == null ? "" : s);
            call.resolve(o);
        } catch (Exception e) { call.reject("Could not read the saved session: " + e.getMessage()); }
    }

    @PluginMethod
    public void forgetSession(PluginCall call) {
        try { prefs().edit().remove("po").apply(); } catch (Exception e) { /* nothing saved */ }
        call.resolve();
    }

    // ---- built-in Pocket Option page: log in there and the session is picked up by itself
    @PluginMethod
    public void openLogin(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            if (loginDialog != null && loginDialog.isShowing()) { call.resolve(); return; }
            final Dialog d = new Dialog(getActivity(), android.R.style.Theme_Black_NoTitleBar_Fullscreen);

            LinearLayout root = new LinearLayout(getActivity());
            root.setOrientation(LinearLayout.VERTICAL);
            root.setBackgroundColor(Color.parseColor("#06222e"));

            LinearLayout bar = new LinearLayout(getActivity());
            bar.setOrientation(LinearLayout.HORIZONTAL);
            bar.setPadding(24, 16, 16, 16);
            TextView title = new TextView(getActivity());
            title.setText("Log in to Pocket Option, then tap Back");
            title.setTextColor(Color.WHITE);
            title.setLayoutParams(new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));
            Button back = new Button(getActivity());
            back.setText("Back to Pulse");
            back.setOnClickListener(v -> d.dismiss());
            bar.addView(title);
            bar.addView(back);

            final WebView wv = new WebView(getActivity());
            wv.setLayoutParams(new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
            WebSettings st = wv.getSettings();
            st.setJavaScriptEnabled(true);
            st.setDomStorageEnabled(true);
            // Look like the phone's normal Chrome rather than an in-app view.
            st.setUserAgentString(st.getUserAgentString().replace("; wv", "").replaceAll(" Version/\\d+(\\.\\d+)*", ""));
            CookieManager.getInstance().setAcceptCookie(true);
            CookieManager.getInstance().setAcceptThirdPartyCookies(wv, true);

            wv.addJavascriptInterface(new Object() {
                @JavascriptInterface
                public void frame(String data) {
                    if (data == null) return;
                    JSObject o = new JSObject();
                    o.put("d", data.length() > 10000 ? data.substring(0, 10000) : data);
                    notifyListeners("frame", o);
                }
            }, "PulseLink");

            boolean early = false;
            if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
                Set<String> rules = new HashSet<>();
                rules.add("https://pocketoption.com");
                rules.add("https://*.pocketoption.com");
                WebViewCompat.addDocumentStartJavaScript(wv, HOOK, rules);
                early = true;
            }
            final boolean injectedEarly = early;
            wv.setWebViewClient(new WebViewClient() {
                @Override public void onPageStarted(WebView v, String url, Bitmap favicon) {
                    if (!injectedEarly) v.evaluateJavascript(HOOK, null);
                }
                @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                    String h = r.getUrl().getHost();
                    if (h != null && (h.equals("pocketoption.com") || h.endsWith(".pocketoption.com"))) return false;
                    try { getActivity().startActivity(new Intent(Intent.ACTION_VIEW, r.getUrl())); } catch (Exception e) { /* no browser */ }
                    return true;
                }
            });
            wv.setWebChromeClient(new WebChromeClient());

            root.addView(bar);
            root.addView(wv);
            d.setContentView(root);
            d.setOnDismissListener(x -> {
                try { wv.destroy(); } catch (Exception e) { /* already gone */ }
                loginDialog = null;
                notifyListeners("loginClosed", new JSObject());
            });
            wv.loadUrl(PO_URL);
            d.show();
            loginDialog = d;
            call.resolve();
        });
    }
}
