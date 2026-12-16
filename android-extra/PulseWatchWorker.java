package com.hackerbones.pulse;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Build;

import androidx.annotation.NonNull;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.concurrent.TimeUnit;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/**
 * Runs every 15 minutes in the background (even with Pulse closed). Asks the sync server when the linked PC
 * was last seen and when it last practised, and warns once per outage if it has stopped.
 */
public class PulseWatchWorker extends Worker {
    private static final long STALE_MS = 20 * 60 * 1000L;
    private static final String CHANNEL = "pc_watch";

    public PulseWatchWorker(@NonNull Context ctx, @NonNull WorkerParameters params) { super(ctx, params); }

    @NonNull
    @Override
    public Result doWork() {
        try {
            SharedPreferences p = PoSocketPlugin.securePrefs(getApplicationContext());
            if (!p.getBoolean("w_on", false)) return Result.success();
            String code = p.getString("w_code", ""), url = p.getString("w_url", ""), key = p.getString("w_key", "");
            if (code == null || code.length() < 24 || url == null || !url.startsWith("https://")) return Result.success();

            OkHttpClient http = new OkHttpClient.Builder().connectTimeout(15, TimeUnit.SECONDS).readTimeout(20, TimeUnit.SECONDS).build();
            JSONObject body = new JSONObject().put("p_code", code);
            Request req = new Request.Builder().url(url + "/rest/v1/rpc/sync_status")
                .header("apikey", key == null ? "" : key)
                .post(RequestBody.create(body.toString(), MediaType.get("application/json"))).build();
            JSONObject res;
            try (Response r = http.newCall(req).execute()) {
                if (!r.isSuccessful() || r.body() == null) return Result.success();
                res = new JSONObject(r.body().string());
            }
            long now = res.optLong("now", System.currentTimeMillis());
            JSONArray devs = res.optJSONArray("devices");
            if (devs == null) return Result.success();

            // the freshest PC
            long seen = 0, practised = 0; boolean live = false;
            for (int i = 0; i < devs.length(); i++) {
                JSONObject d = devs.optJSONObject(i);
                if (d == null || !d.optString("d", "").startsWith("PC-")) continue;
                long s = d.optLong("seen", 0);
                if (s > seen) {
                    seen = s;
                    JSONObject info = d.optJSONObject("i");
                    practised = info == null ? 0 : info.optLong("pt", 0);
                    live = info != null && info.optInt("live", 0) == 1;
                }
            }
            if (seen == 0) return Result.success();

            String problem = null, outage = null;
            if (now - seen > STALE_MS) {
                problem = "Your PC stopped syncing " + ((now - seen) / 60000) + " min ago. It may be asleep, switched off or offline, so Pulse isn't practising.";
                outage = "seen:" + seen;
            } else if (practised > 0 && now - practised > STALE_MS) {
                problem = "Your PC is on but hasn't practised for " + ((now - practised) / 60000) + " min" + (live ? "." : ". Pocket Option may have disconnected or logged it out.");
                outage = "pt:" + practised;
            }
            if (problem == null) { p.edit().remove("w_alerted").apply(); return Result.success(); }
            if (outage.equals(p.getString("w_alerted", ""))) return Result.success();   // once per outage
            p.edit().putString("w_alerted", outage).apply();
            notifyUser(problem);
        } catch (Exception e) {
            // network or storage trouble: try again next time
        }
        return Result.success();
    }

    private void notifyUser(String text) {
        Context ctx = getApplicationContext();
        try {
            if (Build.VERSION.SDK_INT >= 26) {
                NotificationManager nm = (NotificationManager) ctx.getSystemService(Context.NOTIFICATION_SERVICE);
                if (nm != null && nm.getNotificationChannel(CHANNEL) == null) {
                    NotificationChannel ch = new NotificationChannel(CHANNEL, "PC check", NotificationManager.IMPORTANCE_HIGH);
                    ch.setDescription("Warns you when your PC stops practising");
                    nm.createNotificationChannel(ch);
                }
            }
            Intent open = ctx.getPackageManager().getLaunchIntentForPackage(ctx.getPackageName());
            PendingIntent pi = open == null ? null : PendingIntent.getActivity(ctx, 7, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            NotificationCompat.Builder b = new NotificationCompat.Builder(ctx, CHANNEL)
                .setSmallIcon(ctx.getApplicationInfo().icon)
                .setContentTitle("Pulse: your PC stopped practising")
                .setContentText(text)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true);
            if (pi != null) b.setContentIntent(pi);
            NotificationManagerCompat.from(ctx).notify(4242, b.build());
        } catch (SecurityException e) {
            // notifications not allowed on this phone
        }
    }
}
