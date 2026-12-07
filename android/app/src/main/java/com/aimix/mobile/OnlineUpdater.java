package com.aimix.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.provider.Settings;
import android.webkit.CookieManager;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONObject;

/** Authenticated, same-origin and same-signer updates, with system installation consent. */
final class OnlineUpdater {
    interface Listener { void available(String version); }
    private final Activity activity;
    private final Listener listener;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "aimix-app-update"); thread.setDaemon(true); return thread;
    });
    private final ExecutorService disconnector = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "aimix-app-update-disconnect"); thread.setDaemon(true); return thread;
    });
    private final SharedPreferences settings;
    private volatile HttpsURLConnection connection;
    private volatile boolean cancelled;
    private boolean busy;
    private boolean destroyed;
    private boolean waitingPermission;
    private volatile int operation;
    private AlertDialog dialog;
    private Uri stagedUri;
    private UpdatePolicy.Release offered;

    OnlineUpdater(Activity activity, Listener listener) {
        this.activity = activity; this.listener = listener;
        settings = activity.getSharedPreferences("aimix_update_checks", Context.MODE_PRIVATE);
    }

    private boolean alive() { return !destroyed && !activity.isFinishing() && !activity.isDestroyed(); }
    private String cookie() {
        try { return UpdatePolicy.deviceCookie(CookieManager.getInstance().getCookie(UpdatePolicy.ORIGIN)); }
        catch (RuntimeException unavailable) { return null; }
    }
    private void toast(int text) { if (alive()) Toast.makeText(activity, text, Toast.LENGTH_LONG).show(); }
    private void dismiss() { if (dialog != null) { dialog.dismiss(); dialog = null; } }
    private void post(int generation, Runnable action) { main.post(() -> { if (alive() && generation == operation) action.run(); }); }

    void check(boolean manual) {
        if (!alive()) return;
        if (busy) { if (manual) toast(R.string.update_busy); return; }
        String credential = cookie();
        if (credential == null) { if (manual) toast(R.string.update_pair_first); return; }
        long now = System.currentTimeMillis(), previous = settings.getLong("lastCheck", 0);
        if (!manual && previous <= now && now - previous < UpdatePolicy.AUTO_CHECK_INTERVAL) return;
        long attempted = settings.getLong("lastAttempt", 0);
        if (!manual && attempted <= now && now - attempted < 60000) return;
        settings.edit().putLong("lastAttempt", now).apply();
        busy = true; cancelled = false; int generation = ++operation;
        if (manual) {
            dismiss();
            dialog = new AlertDialog.Builder(activity).setTitle(R.string.update_check_title).setMessage(R.string.update_checking)
                    .setNegativeButton(android.R.string.cancel, (ignored, which) -> cancel()).create();
            dialog.setOnCancelListener(ignored -> cancel()); dialog.show();
        }
        // A verified download kept from an earlier check is reused only when the
        // server still offers exactly that release; otherwise the newer release
        // is offered. Main-thread state is captured here, not read by the worker.
        final Uri existingStaged = stagedUri;
        final UpdatePolicy.Release existingOffer = offered;
        worker.execute(() -> {
            try {
                UpdateFiles.sweepStale(activity);
                UpdatePolicy.Release release = fetchRelease(credential, generation);
                PackageInfo installed = UpdateFiles.installed(activity);
                long installedVersion = UpdateFiles.version(installed);
                if (release.versionCode > installedVersion) UpdatePolicy.verifyInstalledIdentity(release, installedVersion, UpdateFiles.signers(installed));
                boolean sameOffer = existingOffer != null && release.versionCode == existingOffer.versionCode && release.sha256.equals(existingOffer.sha256);
                boolean stagedValid = sameOffer && existingStaged != null && UpdateFiles.isGrantValid(activity, existingStaged);
                post(generation, () -> {
                    busy = false; dismiss();
                    settings.edit().putLong("lastCheck", System.currentTimeMillis()).apply();
                    if (release.versionCode <= installedVersion) {
                        offered = null; stagedUri = null; listener.available(null);
                        if (manual) toast(R.string.update_current);
                        return;
                    }
                    if (!stagedValid) stagedUri = null;
                    offered = release; listener.available(release.versionName);
                    if (manual) { if (stagedUri != null) showInstall(); else showOffer(); }
                });
            } catch (Exception failure) {
                post(generation, () -> { busy = false; dismiss(); if (manual) showFailure(failure); });
            }
        });
    }

    private static long integer(JSONObject object, String key) throws Exception {
        Object value = object.get(key);
        if (!(value instanceof Number) || !Double.isFinite(((Number) value).doubleValue())
                || ((Number) value).doubleValue() != ((Number) value).longValue()) throw new Exception("INVALID_RELEASE_METADATA");
        return ((Number) value).longValue();
    }

    private UpdatePolicy.Release fetchRelease(String cookie, int generation) throws Exception {
        HttpsURLConnection request = open(UpdatePolicy.METADATA_URL, cookie, "application/json");
        long began = SystemClock.elapsedRealtime();
        try {
            requireSuccess(request);
            String type = request.getContentType();
            if (type == null || !type.toLowerCase(java.util.Locale.ROOT).startsWith("application/json")) throw new Exception("INVALID_RELEASE_METADATA");
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            try (InputStream input = request.getInputStream()) {
                byte[] buffer = new byte[4096]; int count;
                while ((count = input.read(buffer)) != -1) {
                    if (cancelled || generation != operation) throw new Exception("UPDATE_CANCELLED");
                    if (SystemClock.elapsedRealtime() - began > 30000 || bytes.size() + count > 16384) throw new Exception("INVALID_RELEASE_METADATA");
                    bytes.write(buffer, 0, count);
                }
            }
            JSONObject value = new JSONObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8));
            if (!Boolean.TRUE.equals(value.opt("ok"))) throw new Exception("INVALID_RELEASE_METADATA");
            return new UpdatePolicy.Release(value.getString("packageName"), value.getString("versionName"), integer(value, "versionCode"),
                    integer(value, "size"), value.getString("sha256"), value.getString("signingCertificateSha256"), value.getString("downloadPath"));
        } finally { request.disconnect(); if (connection == request) connection = null; }
    }

    private HttpsURLConnection open(String address, String cookie, String accept) throws Exception {
        if (!UpdatePolicy.METADATA_URL.equals(address) && !(UpdatePolicy.ORIGIN + UpdatePolicy.DOWNLOAD_PATH).equals(address)) throw new Exception("UPDATE_ORIGIN_REJECTED");
        HttpsURLConnection request = (HttpsURLConnection) new URL(address).openConnection();
        request.setInstanceFollowRedirects(false); request.setConnectTimeout(10000); request.setReadTimeout(15000);
        request.setUseCaches(false); request.setRequestMethod("GET"); request.setRequestProperty("Accept", accept);
        request.setRequestProperty("Cookie", cookie); request.setRequestProperty("Cache-Control", "no-store");
        // Android's default trust manager and hostname verifier remain intact.
        connection = request; if (cancelled) { request.disconnect(); throw new Exception("UPDATE_CANCELLED"); }
        return request;
    }

    private static void requireSuccess(HttpsURLConnection request) throws Exception {
        int status = request.getResponseCode();
        if (status == 401 || status == 403) throw new Exception("UPDATE_AUTH_REQUIRED");
        if (status >= 300 && status < 400) throw new Exception("UPDATE_REDIRECT_REJECTED");
        if (status != 200) throw new Exception("UPDATE_SERVER_UNAVAILABLE");
    }

    private void showOffer() {
        if (!alive() || offered == null) return;
        UpdatePolicy.Release release = offered;
        dialog = new AlertDialog.Builder(activity).setTitle(activity.getString(R.string.update_found, release.versionName))
                .setMessage(activity.getString(R.string.update_offer_body, String.format(java.util.Locale.ROOT, "%.1f", release.size / 1024.0)))
                .setNegativeButton(R.string.update_later, null).setPositiveButton(R.string.update_download, (ignored, which) -> download(release)).create();
        dialog.show();
    }

    private void download(UpdatePolicy.Release release) {
        if (!alive() || busy) return;
        String credential = cookie(); if (credential == null) { toast(R.string.update_pair_first); return; }
        busy = true; cancelled = false; int generation = ++operation;
        LinearLayout body = new LinearLayout(activity); body.setOrientation(LinearLayout.VERTICAL);
        int padding = Math.round(24 * activity.getResources().getDisplayMetrics().density); body.setPadding(padding, padding / 2, padding, 0);
        TextView text = new TextView(activity); text.setText(R.string.update_downloading); text.setTextColor(0xffafafaf); text.setTextSize(14);
        ProgressBar progress = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal); progress.setMax(100);
        body.addView(text); body.addView(progress, new LinearLayout.LayoutParams(-1, Math.round(12 * activity.getResources().getDisplayMetrics().density)));
        dialog = new AlertDialog.Builder(activity).setTitle(R.string.update_download_title).setView(body)
                .setNegativeButton(android.R.string.cancel, (ignored, which) -> cancel()).create();
        dialog.setCancelable(false); dialog.show();
        worker.execute(() -> {
            File temporary = null;
            try {
                PackageInfo current = UpdateFiles.installed(activity);
                UpdatePolicy.verifyInstalledIdentity(release, UpdateFiles.version(current), UpdateFiles.signers(current));
                UpdateFiles.sweepStale(activity);
                temporary = UpdateFiles.temporary(activity);
                HttpsURLConnection request = open(UpdatePolicy.ORIGIN + UpdatePolicy.DOWNLOAD_PATH, credential, UpdatePolicy.APK_MIME);
                long total = 0; int lastProgress = -1;
                long began = SystemClock.elapsedRealtime();
                MessageDigest hash = MessageDigest.getInstance("SHA-256");
                try {
                    requireSuccess(request);
                    String type = request.getContentType();
                    if (type == null || !UpdatePolicy.APK_MIME.equals(type.split(";", 2)[0].trim())) throw new Exception("UPDATE_FILE_MISMATCH");
                    long contentLength = request.getContentLengthLong();
                    if (contentLength >= 0 && contentLength != release.size) throw new Exception("UPDATE_FILE_MISMATCH");
                    try (InputStream input = request.getInputStream(); FileOutputStream output = new FileOutputStream(temporary)) {
                        byte[] buffer = new byte[65536]; int count;
                        while ((count = input.read(buffer)) != -1) {
                            if (cancelled || generation != operation) throw new Exception("UPDATE_CANCELLED");
                            if (SystemClock.elapsedRealtime() - began > 10 * 60000) throw new Exception("UPDATE_DOWNLOAD_TIMEOUT");
                            total += count;
                            if (total > release.size || total > UpdatePolicy.MAX_APK_BYTES) throw new Exception("UPDATE_FILE_MISMATCH");
                            output.write(buffer, 0, count); hash.update(buffer, 0, count);
                            int percent = (int) (total * 100 / release.size);
                            if (percent != lastProgress) { lastProgress = percent; post(generation, () -> progress.setProgress(percent)); }
                        }
                        output.getFD().sync();
                    }
                } finally { request.disconnect(); if (connection == request) connection = null; }
                if (total != release.size || !release.sha256.equals(UpdateFiles.hex(hash.digest()))) throw new Exception("UPDATE_FILE_MISMATCH");
                if (cancelled || generation != operation) throw new Exception("UPDATE_CANCELLED");
                Uri uri = UpdateFiles.stage(activity, temporary, release); temporary = null;
                post(generation, () -> { busy = false; stagedUri = uri; offered = release; dismiss(); showInstall(); });
            } catch (Exception failure) {
                post(generation, () -> { busy = false; dismiss(); showFailure(failure); });
            } finally { if (temporary != null) temporary.delete(); }
        });
    }

    private void showInstall() {
        if (!alive() || stagedUri == null || offered == null) return;
        dismiss();
        dialog = new AlertDialog.Builder(activity).setTitle(R.string.update_verified)
                .setMessage(activity.getString(R.string.update_install_body, offered.versionName))
                .setNegativeButton(R.string.update_later, null).setPositiveButton(R.string.update_install, (ignored, which) -> install()).create();
        dialog.show();
    }

    private void install() {
        if (!alive() || stagedUri == null || busy) return;
        if (!activity.getPackageManager().canRequestPackageInstalls()) {
            dialog = new AlertDialog.Builder(activity).setTitle(R.string.update_permission_title).setMessage(R.string.update_permission_body)
                    .setNegativeButton(android.R.string.cancel, null).setPositiveButton(R.string.update_permission_open, (ignored, which) -> {
                        waitingPermission = true;
                        try { activity.startActivity(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:" + activity.getPackageName()))); }
                        catch (ActivityNotFoundException | SecurityException unavailable) { waitingPermission = false; toast(R.string.update_installer_unavailable); }
                    }).create();
            dialog.show(); return;
        }
        busy = true; int generation = ++operation; Uri uri = stagedUri; UpdatePolicy.Release release = offered;
        worker.execute(() -> {
            try {
                File apk = UpdateFiles.resolve(activity, uri, true); UpdateFiles.verify(activity, apk, release);
                post(generation, () -> {
                    busy = false;
                    Intent install = new Intent(Intent.ACTION_INSTALL_PACKAGE).setDataAndType(uri, UpdatePolicy.APK_MIME)
                            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    install.setClipData(ClipData.newRawUri("AImix update", uri));
                    try { activity.startActivity(install); }
                    catch (ActivityNotFoundException | SecurityException unavailable) { toast(R.string.update_installer_unavailable); }
                });
            } catch (Exception failure) { post(generation, () -> { busy = false; stagedUri = null; showFailure(failure); }); }
        });
    }

    void onResume() {
        if (waitingPermission) { waitingPermission = false; if (activity.getPackageManager().canRequestPackageInstalls()) showInstall(); }
    }

    private void showFailure(Exception failure) {
        if (!alive()) return;
        String code = failure.getMessage();
        int message = "UPDATE_AUTH_REQUIRED".equals(code) ? R.string.update_pair_first
                : code != null && (code.contains("MISMATCH") || code.contains("INVALID") || code.contains("REJECTED") || code.contains("MISSING")) ? R.string.update_validation_failed
                : R.string.update_failed;
        dialog = new AlertDialog.Builder(activity).setTitle(R.string.update_not_completed).setMessage(message)
                .setPositiveButton(android.R.string.ok, null).setNeutralButton(R.string.update_check_again, (ignored, which) -> check(true)).create();
        dialog.show();
    }

    private void disconnectAsync(HttpsURLConnection current) {
        if (current == null) return;
        if (Looper.myLooper() == Looper.getMainLooper()) {
            try { disconnector.execute(() -> { try { current.disconnect(); } catch (RuntimeException ignored) { } }); }
            catch (RuntimeException ignored) { }
        } else {
            try { current.disconnect(); } catch (RuntimeException ignored) { }
        }
    }

    void cancel() {
        cancelled = true; operation++; busy = false;
        HttpsURLConnection current = connection; connection = null;
        disconnectAsync(current);
        dismiss();
    }

    // The disconnect queued by cancel() still runs; only the update worker is interrupted.
    void destroy() { destroyed = true; cancel(); worker.shutdownNow(); disconnector.shutdown(); main.removeCallbacksAndMessages(null); }
}
