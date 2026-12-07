package com.aimix.mobile;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.URL;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadLocalRandom;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/** One read-only authenticated stream for all three tools; never holds a wake lock. */
public final class ReplyNotificationService extends Service {
    private static final int CONNECTION_ID = 1400;
    private final Object signal = new Object();
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService disconnector = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "aimix-reply-disconnect"); thread.setDaemon(true); return thread;
    });
    private volatile boolean stopped;
    private volatile boolean foregroundStarted;
    private volatile int latestStartId;
    // The newest start request the stream worker had seen when it last read the
    // settings it acts on. A request that arrives later (pairing again,
    // switching the reminders back on) is served by a new stream.
    private volatile int seenStartId;
    // Set by the worker itself when it gives up; it then ends without waiting.
    private volatile boolean finishing;
    private volatile HttpsURLConnection connection;
    private volatile String activeIdentity;
    private Thread worker;
    private ConnectivityManager connectivity;
    private ConnectivityManager.NetworkCallback callback;
    private long lastNetwork;
    private boolean lastConnected;
    // Guarded by signal. Every reason for the worker to try again at once (a
    // network change, a new start request) is counted here, so one that falls
    // between the worker's last look and its wait is not lost. retryFresh marks
    // a reason that also makes the earlier failures irrelevant.
    private long wakeEpoch;
    private boolean retryFresh;
    private SharedPreferences settings;
    private volatile String currentStatus;

    @Override public void onCreate() {
        super.onCreate();
        settings = ReplyNotifications.settings(this);
        ReplyNotifications.channels(this);
        connectivity = getSystemService(ConnectivityManager.class);
        if (connectivity != null) {
            callback = new ConnectivityManager.NetworkCallback() {
                @Override public void onAvailable(Network network) { networkChanged(); }
                @Override public void onLost(Network network) { networkChanged(); }
                @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities capabilities) { networkChanged(); }
            };
            try { connectivity.registerDefaultNetworkCallback(callback); } catch (RuntimeException unsupported) { callback = null; }
        }
    }
    private void enterForeground(String message) {
        Notification notification = connectionNotification(message);
        if (Build.VERSION.SDK_INT >= 34) startForeground(CONNECTION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING);
        else startForeground(CONNECTION_ID, notification);
        foregroundStarted = true;
    }
    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        latestStartId = startId;
        if (intent != null && ReplyNotifications.ACTION_STOP.equals(intent.getAction())) {
            settings.edit().putBoolean("enabled", false).putString("status", "任务通知已关闭").apply();
            if (!foregroundStarted) { try { enterForeground("任务通知已关闭"); } catch (RuntimeException ignored) { } }
            stopForeground(STOP_FOREGROUND_REMOVE); foregroundStarted = false;
            stopSelf(startId); return START_NOT_STICKY;
        }
        if (!ReplyNotifications.enabled(this) || !ReplyNotifications.permitted(this)) {
            if (!foregroundStarted) { try { enterForeground("任务通知已关闭"); } catch (RuntimeException ignored) { } }
            stopForeground(STOP_FOREGROUND_REMOVE); foregroundStarted = false;
            stopSelf(startId); return START_NOT_STICKY;
        }
        stopped = false;
        try { enterForeground(currentStatus == null ? "正在连接任务通知" : currentStatus); }
        catch (RuntimeException refused) {
            // Android can refuse a foreground start from the background, for
            // example when it restarts this sticky service by itself. A stream
            // that is already running keeps running; otherwise the service ends
            // quietly and the next time the app is opened starts it again.
            if (worker != null && worker.isAlive()) return START_STICKY;
            settings.edit().putString("status", "系统暂停了通知连接，打开 App 后恢复").apply();
            stopSelf(startId); return START_NOT_STICKY;
        }
        // Initialize the shared WebView cookie store on the main thread only
        // after satisfying the foreground-service startup deadline.
        ReplyNotifications.cookie();
        if (worker == null || !worker.isAlive()) startWorker();
        else {
            String cookie = ReplyNotifications.cookie();
            if (cookie == null || (activeIdentity != null && !activeIdentity.equals(digest(cookie)))) disconnect();
            // The app was just opened or its settings changed: a worker that is
            // waiting out a failure tries again now, with a fresh retry delay.
            synchronized (signal) { wakeEpoch++; retryFresh = true; signal.notifyAll(); }
        }
        return START_STICKY;
    }
    @Override public IBinder onBind(Intent intent) { return null; }
    private boolean networkAvailable() {
        if (connectivity == null) return true;
        try {
            Network network = connectivity.getActiveNetwork();
            NetworkCapabilities caps = network == null ? null : connectivity.getNetworkCapabilities(network);
            return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        } catch (RuntimeException unknown) { return true; }
    }
    private void networkChanged() {
        if (stopped || connectivity == null) return;
        Network network = connectivity.getActiveNetwork();
        long handle = network == null ? 0 : network.getNetworkHandle();
        boolean available = networkAvailable();
        synchronized (signal) {
            if (handle == lastNetwork && available == lastConnected) return;
            lastNetwork = handle; lastConnected = available; wakeEpoch++;
            if (available) retryFresh = true;
            signal.notifyAll();
        }
        disconnect();
    }
    private void pause(long delay, long seenEpoch) {
        synchronized (signal) {
            if (stopped || wakeEpoch != seenEpoch) return;
            try { signal.wait(delay); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
        }
    }
    private void disconnect() {
        final HttpsURLConnection current = connection;
        if (current != null) {
            if (Looper.myLooper() == Looper.getMainLooper()) {
                try { disconnector.execute(() -> { try { current.disconnect(); } catch (RuntimeException ignored) { } }); }
                catch (RuntimeException ignored) { }
            } else {
                try { current.disconnect(); } catch (RuntimeException ignored) { }
            }
        }
        synchronized (signal) { signal.notifyAll(); }
    }
    private static String digest(String cookie) {
        try {
            byte[] value = MessageDigest.getInstance("SHA-256").digest(cookie.getBytes(StandardCharsets.UTF_8));
            StringBuilder result = new StringBuilder(); for (byte b : value) result.append(String.format(Locale.ROOT, "%02x", b & 255)); return result.toString();
        } catch (Exception impossible) { throw new IllegalStateException("COOKIE_IDENTITY_UNAVAILABLE"); }
    }
    // Main thread only. Every worker reports its end back on the main thread,
    // which alone decides what follows (see ReplyNotificationPolicy.afterStream):
    // a start request that arrived while the worker was giving up gets a new
    // stream instead of a foreground service without one, and a worker that
    // was already replaced never stops the service of its successor.
    private void startWorker() {
        finishing = false; seenStartId = latestStartId;
        final Thread[] created = new Thread[1];
        created[0] = new Thread(() -> {
            try { runStream(); }
            finally { main.post(() -> workerEnded(created[0])); }
        }, "aimix-reply-stream");
        worker = created[0]; worker.setDaemon(true); worker.start();
    }
    private void workerEnded(Thread ended) {
        boolean current = worker == ended;
        if (current) worker = null;
        int next = ReplyNotificationPolicy.afterStream(current, stopped, seenStartId, latestStartId,
                ReplyNotifications.enabled(this) && ReplyNotifications.permitted(this));
        if (next == ReplyNotificationPolicy.STREAM_RESTART) { startWorker(); return; }
        if (next != ReplyNotificationPolicy.STREAM_STOP) return;
        stopForeground(STOP_FOREGROUND_REMOVE); foregroundStarted = false;
        stopSelf(latestStartId);
    }
    private void runStream() {
        int failures = 0;
        for (;;) {
            // Read before the settings below: a start request that arrives
            // after this line is newer than anything this pass decides.
            seenStartId = latestStartId;
            if (stopped || finishing || !ReplyNotifications.enabled(this)) return;
            if (!ReplyNotifications.permitted(this)) { finish("请在系统设置允许任务通知"); return; }
            long epoch;
            // A network that came back, also while this worker was waiting out
            // a failure, starts with a fresh retry delay.
            synchronized (signal) { epoch = wakeEpoch; if (retryFresh) failures = 0; retryFresh = false; }
            if (!networkAvailable()) { status("等待手机网络恢复"); pause(callback == null ? 300000L : 0, epoch); continue; }
            String cookie = ReplyNotifications.cookie();
            if (cookie == null) { finish("等待此 App 完成配对"); return; }
            String identity = digest(cookie); activeIdentity = identity;
            if (!identity.equals(settings.getString("identity", ""))) {
                if (!settings.edit().putString("identity", identity).remove("cursor").commit()) { finish("通知状态暂未写入，请检查存储空间"); return; }
            }
            long started = SystemClock.elapsedRealtime();
            try {
                status("正在连接任务通知");
                HttpsURLConnection request = (HttpsURLConnection) new URL(ReplyNotificationPolicy.ENDPOINT).openConnection();
                connection = request;
                request.setInstanceFollowRedirects(false); request.setConnectTimeout(10000); request.setReadTimeout(100000);
                request.setUseCaches(false); request.setRequestMethod("GET");
                request.setRequestProperty("Accept", "text/event-stream"); request.setRequestProperty("Cache-Control", "no-store");
                request.setRequestProperty("Cookie", cookie);
                String cursor = settings.getString("cursor", "");
                if (ReplyNotificationPolicy.cursor(cursor)) request.setRequestProperty("Last-Event-ID", cursor);
                if (stopped) break;
                int code = request.getResponseCode();
                if (code == 401) { settings.edit().remove("identity").remove("cursor").apply(); finish("设备连接已失效，打开 App 核对配对"); return; }
                if (code != 200) throw new IOException("NOTIFICATION_HTTP_REJECTED");
                String type = request.getContentType();
                if (type == null || !type.toLowerCase(Locale.ROOT).startsWith("text/event-stream")) throw new IOException("INVALID_NOTIFICATION_STREAM");
                status("任务通知已连接");
                try (BufferedReader reader = new BufferedReader(new InputStreamReader(request.getInputStream(), StandardCharsets.UTF_8.newDecoder()
                        .onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)), 4096)) {
                    ReplyEventStream.read(reader, this::frame);
                }
            } catch (Exception failure) {
                // No URL, cookie, server body or exception text enters logs or notifications.
                if (!stopped && !finishing) status("连接暂不可用，稍后自动恢复");
            } finally { HttpsURLConnection previous = connection; connection = null; if (previous != null) previous.disconnect(); }
            // A stream that gave up (finish) ends now, not after a retry delay.
            if (stopped || finishing) return;
            long postEpoch;
            boolean recovered;
            synchronized (signal) { postEpoch = wakeEpoch; recovered = retryFresh; }
            // The network changed, or the app was opened, while this attempt
            // ran: try again at once.
            if (recovered) continue;
            failures = SystemClock.elapsedRealtime() - started > 120000 ? 1 : Math.min(failures + 1, 8);
            pause(ReplyNotificationPolicy.backoff(failures) + ThreadLocalRandom.current().nextLong(1000), postEpoch);
        }
    }
    private boolean frame(String event, String id, String data) throws Exception {
        // Each event is a new look at the settings; see runStream.
        seenStartId = latestStartId;
        if (stopped || !ReplyNotifications.enabled(this)) return false;
        if ("revoked".equals(event)) { settings.edit().remove("identity").remove("cursor").apply(); finish("设备连接已退出，打开 App 重新连接"); return false; }
        if (!"cursor".equals(event) && !"reply".equals(event)) return true;
        JSONObject value = new JSONObject(data);
        if (!ReplyNotificationPolicy.cursor(id) || !id.equals(value.optString("id", ""))) throw new IOException("INVALID_NOTIFICATION_CURSOR");
        Object when = value.opt("createdAt");
        if (!(when instanceof Number) || ((Number) when).longValue() <= 0 || ((Number) when).doubleValue() != ((Number) when).longValue()) throw new IOException("INVALID_NOTIFICATION_TIME");
        String previous = settings.getString("cursor", "");
        if ("cursor".equals(event)) {
            if (id.equals(previous)) return true;
            boolean baseline = !ReplyNotificationPolicy.cursor(previous), reset = Boolean.TRUE.equals(value.opt("reset"));
            if (!baseline && !reset && !ReplyNotificationPolicy.newer(previous, id)) throw new IOException("INVALID_NOTIFICATION_BASELINE");
            persist(id); return true;
        }
        // A stream establishes a cursor before delivering replies; replayed or
        // duplicated sequence numbers do not produce repeated notifications.
        if (!ReplyNotificationPolicy.epoch(previous).equals(ReplyNotificationPolicy.epoch(id))) throw new IOException("MISSING_NOTIFICATION_BASELINE");
        if (!ReplyNotificationPolicy.newer(previous, id)) return true;
        String kind = value.optString("kind", "");
        if (!ReplyNotificationPolicy.kind(kind)) { persist(id); return true; }
        if ("alert".equals(kind)) {
            // An unknown alert from a newer bridge is skipped, never shown as free text.
            String code = value.optString("alertCode", ""), account = value.optString("profileId", "");
            if (!ReplyNotificationPolicy.alert(code, account)) { persist(id); return true; }
            if (!ReplyNotifications.permitted(this)) { finish("请在系统设置允许任务通知"); return false; }
            Object hours = value.opt("hours");
            showAlert(id, code, account, hours instanceof Number && ((Number) hours).doubleValue() == ((Number) hours).longValue() ? ((Number) hours).longValue() : -1, ((Number) when).longValue());
            persist(id); return true;
        }
        String profile = value.optString("profileId", ""), source = value.optString("sourceId", ""), thread = value.optString("threadId", null);
        // A replay can still contain events emitted before the Pal account retired.
        if ("pal-cli-lab".equals(profile)) { persist(id); return true; }
        if (!ReplyNotificationPolicy.replyIdentity(profile, source, thread)) throw new IOException("INVALID_NOTIFICATION_TARGET");
        if (!ReplyNotifications.permitted(this)) { finish("请在系统设置允许任务通知"); return false; }
        showReply(id, kind, profile, source, thread, ((Number) when).longValue());
        persist(id); return true;
    }
    private void persist(String cursor) throws IOException { if (!settings.edit().putString("cursor", cursor).commit()) throw new IOException("NOTIFICATION_STORAGE_UNAVAILABLE"); }
    private PendingIntent openIntent(String profile, String source, String thread, String eventId) {
        Intent intent = new Intent(this, MainActivity.class).setAction(ReplyNotifications.ACTION_OPEN)
                .setData(android.net.Uri.parse("aimix-notification://event/" + android.net.Uri.encode(eventId)))
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        if (profile != null) intent.putExtra("profileId", profile);
        if (source != null) intent.putExtra("sourceId", source);
        if (thread != null) intent.putExtra("threadId", thread);
        return PendingIntent.getActivity(this, 1402, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }
    private Notification connectionNotification(String message) {
        PendingIntent stop = PendingIntent.getService(this, 1401, new Intent(this, ReplyNotificationService.class).setAction(ReplyNotifications.ACTION_STOP), PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Builder(this, ReplyNotifications.CHANNEL_CONNECTION).setSmallIcon(R.drawable.ic_notification)
                .setContentTitle("AImix 任务通知").setContentText(message).setContentIntent(openIntent(null, null, null, "home"))
                .setOngoing(true).setOnlyAlertOnce(true).setShowWhen(false).setCategory(Notification.CATEGORY_SERVICE)
                .setVisibility(Notification.VISIBILITY_PRIVATE).addAction(new Notification.Action.Builder(null, "关闭通知", stop).build()).build();
    }
    private void showAlert(String id, String code, String profile, long hours, long time) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        Intent intent = new Intent(this, MainActivity.class).setAction(ReplyNotifications.ACTION_OPEN)
                .setData(android.net.Uri.parse("aimix-notification://event/" + android.net.Uri.encode(id)))
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra("view", ReplyNotificationPolicy.alertView(code));
        Notification notification = new Notification.Builder(this, ReplyNotifications.CHANNEL_REPLIES).setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(ReplyNotificationPolicy.alertTitle(code, profile)).setContentText(ReplyNotificationPolicy.alertText(code, hours))
                .setContentIntent(PendingIntent.getActivity(this, 1403, intent, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE))
                .setAutoCancel(true).setOnlyAlertOnce(true).setWhen(time).setShowWhen(true).setCategory(Notification.CATEGORY_STATUS)
                .setGroup("aimix-replies").setVisibility(Notification.VISIBILITY_PRIVATE).build();
        manager.notify(id, 1402, notification);
        remember(manager, id);
    }
    private void showReply(String id, String kind, String profile, String source, String thread, long time) {
        NotificationManager manager = getSystemService(NotificationManager.class);
        if (manager == null) return;
        // Stable event-specific identities make an interruption before cursor
        // persistence replace the same notification instead of ringing twice.
        Notification notification = new Notification.Builder(this, ReplyNotifications.CHANNEL_REPLIES).setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(ReplyNotificationPolicy.label(profile) + ("question".equals(kind) ? " 需要你回答" : " 任务已完成"))
                .setContentText("question".equals(kind) ? "点按查看问题并回答" : "点按查看任务结果")
                .setContentIntent(openIntent(profile, source, thread, id)).setAutoCancel(true).setOnlyAlertOnce(true)
                .setWhen(time).setShowWhen(true).setCategory(Notification.CATEGORY_MESSAGE).setGroup("aimix-replies")
                .setVisibility(Notification.VISIBILITY_PRIVATE).build();
        manager.notify(id, 1402, notification);
        remember(manager, id);
    }
    private void remember(NotificationManager manager, String id) {
        // Keep the notification drawer and durable state bounded without storing conversation content.
        String[] old = settings.getString("shown", "").split("\\n");
        java.util.LinkedHashSet<String> ids = new java.util.LinkedHashSet<>();
        for (String value : old) if (ReplyNotificationPolicy.cursor(value)) ids.add(value);
        ids.add(id);
        while (ids.size() > 12) { String first = ids.iterator().next(); ids.remove(first); manager.cancel(first, 1402); }
        settings.edit().putString("shown", String.join("\n", ids)).apply();
    }
    private void status(String value) {
        if (value.equals(currentStatus)) return;
        currentStatus = value; settings.edit().putString("status", value).apply();
        main.post(() -> { if (!stopped) { NotificationManager manager = getSystemService(NotificationManager.class); if (manager != null) manager.notify(CONNECTION_ID, connectionNotification(value)); } });
    }
    // Worker thread only: the stream gives up. The service itself is stopped,
    // or given a new stream, by workerEnded() on the main thread.
    private void finish(String message) { status(message); finishing = true; }
    @Override public void onDestroy() {
        stopped = true; foregroundStarted = false; main.removeCallbacksAndMessages(null); disconnect();
        if (worker != null) worker.interrupt();
        // The queued disconnect still runs, so a blocked read ends now instead of
        // at its read timeout.
        disconnector.shutdown();
        if (callback != null && connectivity != null) try { connectivity.unregisterNetworkCallback(callback); } catch (RuntimeException ignored) { }
        stopForeground(STOP_FOREGROUND_REMOVE); super.onDestroy();
    }
}
