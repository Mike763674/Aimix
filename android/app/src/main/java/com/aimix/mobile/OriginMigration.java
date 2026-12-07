package com.aimix.mobile;

import android.app.Activity;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ServiceWorkerController;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import org.json.JSONObject;
import org.json.JSONTokener;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** One bounded, local-only origin migration before any workbench navigation. */
final class OriginMigration {
    interface Completion { void done(boolean migrated); }
    private interface JsonResult { void accept(JSONObject value); }
    private static final OriginMigrationCoordinator PROCESS = new OriginMigrationCoordinator(new OriginMigrationCoordinator.Network() {
        @Override public boolean blocked() { return ServiceWorkerController.getInstance().getServiceWorkerWebSettings().getBlockNetworkLoads(); }
        @Override public void block(boolean value) { ServiceWorkerController.getInstance().getServiceWorkerWebSettings().setBlockNetworkLoads(value); }
    });
    private static final String HTML = "<!doctype html><meta charset=utf-8><meta http-equiv=Content-Security-Policy content=\"default-src 'none'; script-src 'unsafe-inline'; connect-src 'none'\"><title>AImix local migration</title><body></body>";
    private final Activity activity;
    private final ViewGroup container;
    private final CookieManager cookies;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService disk = Executors.newSingleThreadExecutor();
    private final Runnable deadline = () -> finish(false);
    private WebView temporary;
    private Completion completion;
    private boolean started, finished;
    private OriginMigrationCoordinator.Ticket processTicket;
    private String libraries;
    private String[] legacyOrigins;
    private int legacyIndex;

    OriginMigration(Activity activity, ViewGroup container, CookieManager cookies) {
        this.activity = activity; this.container = container; this.cookies = cookies;
    }

    void run(Completion callback) {
        // A failed first attempt does not delay every subsequent Reload. A new
        // app process can retry; the old draft key remains intact on failure.
        if (finished) { callback.done(true); return; }
        completion = callback;
        if (started) return;
        started = true;
        try {
            SharedPreferences preferences = activity.getPreferences(Context.MODE_PRIVATE);
            if (preferences.getBoolean(OriginMigrationPolicy.PREFERENCE, false)) { finish(true); return; }
            // A migration that keeps failing (a damaged old record, no room for
            // its drafts) is not retried on every launch forever. The old record
            // stays on the device untouched as the recoverable backup.
            if (preferences.getInt(OriginMigrationPolicy.ATTEMPTS, 0) >= OriginMigrationPolicy.MAX_ATTEMPTS) { finish(true); return; }
            legacyOrigins = OriginMigrationPolicy.legacyOrigins(preferences.getBoolean(OriginMigrationPolicy.PREVIOUS_MIGRATION, false));
        } catch (RuntimeException unavailable) { finish(false); return; }
        processTicket = PROCESS.join(this::finishLocal);
        if (finished || !processTicket.isLeader()) return;
        try {
            SharedPreferences preferences = activity.getPreferences(Context.MODE_PRIVATE);
            preferences.edit().putInt(OriginMigrationPolicy.ATTEMPTS, preferences.getInt(OriginMigrationPolicy.ATTEMPTS, 0) + 1).apply();
        } catch (RuntimeException ignored) { /* Counting is best effort; the migration itself is unchanged. */ }
        main.postDelayed(deadline, OriginMigrationPolicy.TIMEOUT_MS);
        migrateOrigin();
    }

    private void migrateOrigin() {
        if (finished) return;
        String legacyOrigin = legacyOrigins[legacyIndex];
        disk.execute(() -> {
            try {
                String oldHeader = cookies.getCookie(legacyOrigin + "/"), currentHeader = cookies.getCookie(UrlPolicy.HOME);
                String target = OriginMigrationPolicy.preferredCookie(oldHeader, currentHeader);
                main.post(() -> {
                    if (finished) return;
                    if (target == null && OriginMigrationPolicy.hasDeviceCookie(oldHeader)) { finish(false); return; }
                    if (!OriginMigrationPolicy.hasDeviceCookie(oldHeader)) { verifyLegacyRemoval(); return; }
                    if (target == null || target.equals(UpdatePolicy.deviceCookie(currentHeader))) { persistCurrentCookie(target); return; }
                    try { cookies.setCookie(UrlPolicy.HOME, OriginMigrationPolicy.cookieToSet(target), saved -> {
                        if (finished) return;
                        if (!Boolean.TRUE.equals(saved)) { finish(false); return; }
                        persistCurrentCookie(target);
                    }); } catch (RuntimeException unavailable) { finish(false); }
                });
            } catch (RuntimeException unavailable) { main.post(() -> finish(false)); }
        });
    }

    private void persistCurrentCookie(String expected) {
        if (finished) return;
        disk.execute(() -> {
            try {
                cookies.flush();
                boolean verified = expected == null || expected.equals(UpdatePolicy.deviceCookie(cookies.getCookie(UrlPolicy.HOME)));
                main.post(() -> {
                    if (finished) return;
                    if (!verified) { finish(false); return; }
                    try { cookies.setCookie(legacyOrigins[legacyIndex] + "/", OriginMigrationPolicy.expireLegacyCookie(), cleared -> {
                        if (finished) return;
                        verifyLegacyRemoval();
                    }); } catch (RuntimeException unavailable) { finish(false); }
                });
            } catch (RuntimeException unavailable) { main.post(() -> finish(false)); }
        });
    }

    private void verifyLegacyRemoval() {
        if (finished) return;
        disk.execute(() -> {
            try {
                cookies.flush();
                boolean cleared = !OriginMigrationPolicy.hasDeviceCookie(cookies.getCookie(legacyOrigins[legacyIndex] + "/"));
                String source = libraries != null ? libraries : readAsset("migration-session-memory.js") + "\n" + readAsset("origin-migration.js");
                main.post(() -> {
                    if (finished) return;
                    if (!cleared) { finish(false); return; }
                    libraries = source; captureDrafts();
                });
            } catch (Exception unavailable) { main.post(() -> finish(false)); }
        });
    }

    private String readAsset(String name) throws Exception {
        try (InputStream input = activity.getAssets().open(name); ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[4096]; int count;
            while ((count = input.read(buffer)) >= 0) { output.write(buffer, 0, count); if (output.size() > 1024 * 1024) throw new IllegalStateException("MIGRATION_ASSET_TOO_LARGE"); }
            return new String(output.toByteArray(), StandardCharsets.UTF_8);
        }
    }

    private void completeOrigin() {
        if (++legacyIndex == legacyOrigins.length) finish(true);
        else migrateOrigin();
    }

    private void captureDrafts() {
        String legacyOrigin = legacyOrigins[legacyIndex], originArgument = JSONObject.quote(legacyOrigin);
        loadLocal(legacyOrigin, "AImixOriginMigration.capture(localStorage," + originArgument + ")", captured -> {
            if (!captured.optBoolean("ok")) { finish(false); return; }
            if (!captured.has("raw")) { finish(false); return; }
            if (captured.isNull("raw")) { completeOrigin(); return; }
            Object rawValue = captured.opt("raw");
            if (!(rawValue instanceof String) || ((String) rawValue).length() > 16 * 1024 * 1024) { finish(false); return; }
            final String raw = (String) rawValue;
            String argument = JSONObject.quote(raw).replace("\u2028", "\\u2028").replace("\u2029", "\\u2029");
            // A draft the user already changed at the new address is newer than
            // the old one and is kept; the other old drafts are still imported.
            // The old record itself is never changed, so its text stays recoverable.
            loadLocal(UrlPolicy.ORIGIN, "AImixOriginMigration.importDrafts(" + argument + ",localStorage," + originArgument + ",{preferExisting:true})", imported -> {
                if (!imported.optBoolean("ok") || !imported.optBoolean("verified")) { finish(false); return; }
                // Only drafts are copied. Keep the original snapshot, including
                // its untransferred reading/selection/preferences, on the device.
                // The retired origin cannot navigate or make network requests.
                completeOrigin();
            });
        });
    }

    private void loadLocal(String origin, String expression, JsonResult callback) {
        if (finished) return;
        closeTemporary();
        try {
            final WebView view = new WebView(activity); temporary = view;
            view.setVisibility(View.INVISIBLE); view.setSaveEnabled(false);
            WebSettings settings = view.getSettings();
            settings.setBlockNetworkLoads(true); settings.setBlockNetworkImage(true);
            settings.setAllowFileAccess(false); settings.setAllowContentAccess(false);
            settings.setAllowFileAccessFromFileURLs(false); settings.setAllowUniversalAccessFromFileURLs(false);
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
            settings.setJavaScriptCanOpenWindowsAutomatically(false); settings.setSupportMultipleWindows(false);
            settings.setCacheMode(WebSettings.LOAD_NO_CACHE); settings.setDomStorageEnabled(true); settings.setJavaScriptEnabled(true);
            cookies.setAcceptThirdPartyCookies(view, false);
            view.setWebViewClient(new WebViewClient() {
                private boolean evaluated;
                @Override public boolean shouldOverrideUrlLoading(WebView ignored, WebResourceRequest request) { return true; }
                @Override public boolean shouldOverrideUrlLoading(WebView ignored, String url) { return true; }
                @Override public WebResourceResponse shouldInterceptRequest(WebView ignored, WebResourceRequest request) { return blockedResponse(); }
                @Override public void onPageFinished(WebView observed, String url) {
                    if (finished || temporary != observed || evaluated) return;
                    evaluated = true;
                    String script = "(function(){if(window.origin!==" + JSONObject.quote(origin) + ")return JSON.stringify({ok:false});\n" + libraries + "\nreturn JSON.stringify(" + expression + ");})()";
                    try { observed.evaluateJavascript(script, result -> {
                        if (finished || temporary != observed) return;
                        try {
                            Object decoded = new JSONTokener(result).nextValue();
                            if (!(decoded instanceof String)) { finish(false); return; }
                            callback.accept(new JSONObject((String) decoded));
                        } catch (Exception invalid) { finish(false); }
                    }); } catch (RuntimeException unavailable) { finish(false); }
                }
                @Override public boolean onRenderProcessGone(WebView observed, RenderProcessGoneDetail detail) {
                    if (temporary == observed) temporary = null;
                    try { container.removeView(observed); observed.destroy(); } catch (RuntimeException ignored) { }
                    finish(false);
                    return true;
                }
            });
            container.addView(view, new FrameLayout.LayoutParams(1, 1));
            // This supplies owned HTML directly; it never navigates to or fetches
            // the old server. All network loads and resource requests are denied.
            view.loadDataWithBaseURL(origin + "/", HTML, "text/html", "UTF-8", null);
        } catch (RuntimeException | LinkageError unavailable) { finish(false); }
    }

    static WebResourceResponse blockedResponse() {
        return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
    }

    private void closeTemporary() {
        WebView prior = temporary; temporary = null;
        if (prior != null) { try { prior.stopLoading(); container.removeView(prior); prior.destroy(); } catch (RuntimeException ignored) { } }
    }

    private void finish(boolean success) {
        if (finished) return;
        closeTemporary();
        if (processTicket != null && processTicket.isLeader()) { processTicket.complete(success); return; }
        if (processTicket != null) processTicket.cancel();
        finishLocal(success);
    }

    private void finishLocal(boolean success) {
        if (finished) return;
        finished = true; main.removeCallbacks(deadline); closeTemporary(); libraries = null; disk.shutdown();
        if (success) { try { activity.getPreferences(Context.MODE_PRIVATE).edit().putBoolean(OriginMigrationPolicy.PREFERENCE, true).apply(); } catch (RuntimeException ignored) { /* A later launch may safely retry; verified drafts are already durable. */ } }
        Completion next = completion; completion = null;
        if (next != null && !activity.isFinishing() && !activity.isDestroyed()) next.done(success);
    }

    void destroy() { completion = null; finish(false); }
}
