package com.aimix.mobile.resumeframeprobe;

import android.app.Activity;
import android.app.AlertDialog;
import android.app.Instrumentation;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.graphics.Bitmap;
import android.graphics.Rect;
import android.graphics.drawable.BitmapDrawable;
import android.net.ConnectivityManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.Message;
import android.os.SystemClock;
import android.provider.Settings;
import android.view.FrameMetrics;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewTreeObserver;
import android.view.Window;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebResourceError;
import android.webkit.SslErrorHandler;
import android.webkit.RenderProcessGoneDetail;
import android.net.http.SslError;
import android.widget.ImageView;
import java.io.ByteArrayOutputStream;
import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FileInputStream;
import java.io.InputStream;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import org.json.JSONArray;
import org.json.JSONObject;

/** Same-signer, explicitly installed test APK only. Never packaged in AImix. */
public final class ResumeFrameProbe extends Instrumentation {
    private static final String TARGET = "com.aimix.mobile";
    private static final String DRAFT = "AIMIX_RESUME_DRAFT_中文🙂";
    private final List<JSONObject> events = Collections.synchronizedList(new ArrayList<JSONObject>());
    private final List<JSONObject> samples = Collections.synchronizedList(new ArrayList<JSONObject>());
    private final List<JSONObject> frameMetrics = Collections.synchronizedList(new ArrayList<JSONObject>());
    private final List<JSONObject> nativeStates = Collections.synchronizedList(new ArrayList<JSONObject>());
    private volatile Activity activity;
    private volatile JSONObject viewState = new JSONObject();
    private volatile boolean capturing;
    private volatile String captureError;
    private Thread captureThread;
    private HandlerThread metricThread;
    private Window.OnFrameMetricsAvailableListener metricListener;
    private ViewTreeObserver.OnDrawListener drawListener;
    private ViewTreeObserver.OnWindowFocusChangeListener focusListener;
    private Bundle arguments;
    private File output;
    private String scenario;
    private JSONObject captureHandshake;

    /** Only the fixed main-document bytes are local; real client callbacks stay intact. */
    private static final class LocalDocumentClient extends WebViewClient {
        final WebViewClient original; final String base; final byte[] document;
        LocalDocumentClient(WebViewClient original, String base, String html) { this.original = original; this.base = base; this.document = html.getBytes(StandardCharsets.UTF_8); }
        @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            if (request.isForMainFrame() && base.equals(request.getUrl().toString().split("#", 2)[0])) return new WebResourceResponse("text/html", "UTF-8", 200, "OK", Collections.singletonMap("Cache-Control", "no-store"), new ByteArrayInputStream(document));
            return original.shouldInterceptRequest(view, request);
        }
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) { return original.shouldOverrideUrlLoading(view, request); }
        @Override public boolean shouldOverrideUrlLoading(WebView view, String url) { return original.shouldOverrideUrlLoading(view, url); }
        @Override public void onPageStarted(WebView view, String url, Bitmap icon) { original.onPageStarted(view, url, icon); }
        @Override public void onPageCommitVisible(WebView view, String url) { original.onPageCommitVisible(view, url); }
        @Override public void onPageFinished(WebView view, String url) { original.onPageFinished(view, url); }
        @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) { original.onReceivedError(view, request, error); }
        @Override public void onReceivedError(WebView view, int code, String description, String url) { original.onReceivedError(view, code, description, url); }
        @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse error) { original.onReceivedHttpError(view, request, error); }
        @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) { original.onReceivedSslError(view, handler, error); }
        @Override public void onFormResubmission(WebView view, Message no, Message yes) { original.onFormResubmission(view, no, yes); }
        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) { return original.onRenderProcessGone(view, detail); }
    }

    private static JSONObject object(Object... values) {
        JSONObject result = new JSONObject();
        try { for (int i = 0; i < values.length; i += 2) result.put(String.valueOf(values[i]), values[i + 1] == null ? JSONObject.NULL : values[i + 1]); }
        catch (Exception failure) { throw new IllegalStateException(failure); }
        return result;
    }
    private void mark(String name) { events.add(object("name", name, "elapsedNs", SystemClock.elapsedRealtimeNanos(), "uptimeNs", System.nanoTime())); }
    private static JSONArray snapshot(List<JSONObject> values) { synchronized (values) { return new JSONArray(new ArrayList<JSONObject>(values)); } }
    private int eventCount(String name, long after) { int count = 0; synchronized (events) { for (JSONObject event : events) if (name.equals(event.optString("name")) && event.optLong("elapsedNs") >= after) count++; } return count; }
    private void waitEvent(String name, long after, long timeout) throws Exception { long end = SystemClock.elapsedRealtime() + timeout; while (eventCount(name, after) == 0) { if (SystemClock.elapsedRealtime() > end) throw new IllegalStateException("LIFECYCLE_NOT_OBSERVED:" + name); SystemClock.sleep(15); } }
    private static Object field(Object target, String name) {
        if (target == null) return null;
        try { Field value = target.getClass().getDeclaredField(name); value.setAccessible(true); return value.get(target); }
        catch (Exception unavailable) { return null; }
    }
    private WebView web() { Object value = field(activity, "web"); return value instanceof WebView ? (WebView) value : null; }
    private static Boolean visible(Object value) { return value instanceof View ? ((View) value).getVisibility() == View.VISIBLE && ((View) value).getAlpha() > 0 : null; }
    private void updateViewState() {
        Activity target = activity; if (target == null) return;
        WebView view = web(); Object content = field(target, "content"); Rect bounds = new Rect();
        if (content instanceof View) ((View) content).getGlobalVisibleRect(bounds);
        Object cover = field(target, "frameCover"), cache = field(target, "frameCache"), stamp = field(cache, "stamp");
        Bitmap bitmap = cover instanceof ImageView && ((ImageView) cover).getDrawable() instanceof BitmapDrawable ? ((BitmapDrawable) ((ImageView) cover).getDrawable()).getBitmap() : null;
        JSONArray proofs = new JSONArray(); Object waiting = field(view, "waiting");
        if (waiting instanceof List<?>) for (Object request : new ArrayList<Object>((List<?>) waiting)) {
            Object proof = field(request, "proof"); if (proof != null) proofs.put(object("epoch", field(proof, "epoch"), "draws", field(proof, "draws"), "committed", field(proof, "committed"), "cancelled", field(proof, "cancelled")));
        }
        viewState = object("atNs", SystemClock.elapsedRealtimeNanos(), "windowFocused", target.hasWindowFocus(), "resumed", field(target, "resumed"),
                "loaded", field(target, "loaded"), "pagePresented", field(target, "pagePresented"), "loadFailed", field(target, "loadFailed"), "presentationPending", field(target, "presentationPending"), "presentationRecovery", field(target, "presentationRecovery"),
                "firstFrameFailed", field(field(target, "firstFrame"), "failed"), "webUrl", view == null ? null : view.getUrl(),
                "webIdentity", view == null ? null : System.identityHashCode(view), "width", view == null ? 0 : view.getWidth(), "height", view == null ? 0 : view.getHeight(),
                "contentViewportWidth", content instanceof View ? Math.max(0, ((View) content).getWidth() - ((View) content).getPaddingLeft() - ((View) content).getPaddingRight()) : null,
                "contentViewportHeight", content instanceof View ? Math.max(0, ((View) content).getHeight() - ((View) content).getPaddingTop() - ((View) content).getPaddingBottom()) : null,
                "webVisible", visible(view), "coverVisible", visible(field(target, "frameCover")), "errorVisible", visible(field(target, "errorPanel")),
                "coverBitmapPresent", bitmap != null && !bitmap.isRecycled(), "coverBitmapWidth", bitmap == null || bitmap.isRecycled() ? 0 : bitmap.getWidth(), "coverBitmapHeight", bitmap == null || bitmap.isRecycled() ? 0 : bitmap.getHeight(),
                "cacheStampWidth", field(stamp, "width"), "cacheStampHeight", field(stamp, "height"), "cacheStampDocument", field(stamp, "document"), "cacheStampSameView", stamp == null ? null : field(stamp, "view") == view,
                "documentGeneration", field(field(target, "firstFrame"), "generation"), "frameEpoch", field(view, "epoch"), "pendingProofs", proofs,
                "roi", new JSONArray().put(bounds.left).put(bounds.top).put(bounds.width()).put(bounds.height()));
        if (nativeStates.size() < 10000) nativeStates.add(viewState);
    }
    @Override public void callActivityOnPause(Activity target) { if (TARGET.equals(target.getPackageName())) mark("pause_begin"); super.callActivityOnPause(target); if (TARGET.equals(target.getPackageName())) { updateViewState(); mark("pause_end"); } }
    @Override public void callActivityOnResume(Activity target) { if (TARGET.equals(target.getPackageName())) { activity = target; mark("resume_begin"); } super.callActivityOnResume(target); if (TARGET.equals(target.getPackageName())) { updateViewState(); mark("resume_end"); } }
    @Override public void onCreate(Bundle value) { super.onCreate(value); arguments = value; start(); }
    private String evaluate(String script) throws Exception {
        final String[] result = { "null" }; CountDownLatch done = new CountDownLatch(1);
        runOnMainSync(() -> { WebView view = web(); if (view == null) { done.countDown(); return; }
            try { view.evaluateJavascript(script, value -> { result[0] = value; done.countDown(); }); } catch (RuntimeException unavailable) { done.countDown(); } });
        if (!done.await(3, TimeUnit.SECONDS)) throw new IllegalStateException("JS_CALLBACK_TIMEOUT"); return result[0];
    }
    private void require(boolean value, String code) { if (!value) throw new AssertionError(code); }
    private void waitReady() throws Exception {
        long end = SystemClock.elapsedRealtime() + 10000;
        do { if ("true".equals(evaluate("Boolean(window.__resumeProbe&&document.getElementById('conversation')?.dataset.profile===window.__resumeProbe.profile&&document.getElementById('prompt')&&!document.getElementById('prompt').disabled&&!document.getElementById('send').disabled)"))) return;
            SystemClock.sleep(40); } while (SystemClock.elapsedRealtime() < end);
        throw new IllegalStateException("LOCAL_FIXTURE_NOT_READY");
    }
    private boolean nativeReady(JSONObject state) { return state.optBoolean("resumed") && state.optBoolean("windowFocused") && state.optBoolean("webVisible") && state.optBoolean("pagePresented") && !state.optBoolean("coverVisible") && !state.optBoolean("errorVisible") && !state.optBoolean("loadFailed") && state.optInt("width") > 64 && state.optInt("height") > 64; }
    private void waitNativePresented() throws Exception {
        long end = SystemClock.elapsedRealtime() + 7000;
        do { runOnMainSync(this::updateViewState); if (nativeReady(viewState)) return; SystemClock.sleep(25); } while (SystemClock.elapsedRealtime() < end);
        throw new IllegalStateException("INITIAL_NATIVE_PRESENTATION_NOT_READY:" + viewState.toString());
    }
    private String fixture() throws Exception {
        try (InputStream input = getContext().getAssets().open("fixture.html"); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192]; int size; while ((size = input.read(buffer)) >= 0) bytes.write(buffer, 0, size); return bytes.toString("UTF-8");
        }
    }
    private void installFixture(boolean seed) throws Exception {
        String html = fixture();
        Class<?> policy = Class.forName("com.aimix.mobile.UrlPolicy", true, getTargetContext().getClassLoader()); Field home = policy.getDeclaredField("HOME"); home.setAccessible(true); String base = (String) home.get(null);
        // Do not race the production migration completion's later openHome GET.
        // Observe its terminal state on the UI thread, never a blind sleep.
        long deadline = SystemClock.elapsedRealtime() + 12000; final boolean[] settled = { false };
        do {
            runOnMainSync(() -> { Object migration = field(activity, "originMigration"); settled[0] = web() != null && Boolean.TRUE.equals(field(migration, "finished")) &&
                    (Boolean.TRUE.equals(field(activity, "loadFailed")) || Boolean.TRUE.equals(field(activity, "loaded"))); });
            if (settled[0]) break; SystemClock.sleep(25);
        } while (SystemClock.elapsedRealtime() < deadline);
        require(settled[0], "INITIAL_OFFLINE_NAVIGATION_NOT_TERMINAL");
        require(web() != null, "WEBVIEW_MISSING");
        runOnMainSync(() -> { WebView view = web(); view.stopLoading(); view.getSettings().setBlockNetworkLoads(true); updateViewState();
            WebViewClient original = view.getWebViewClient(); if (original instanceof LocalDocumentClient) original = ((LocalDocumentClient) original).original;
            view.setWebViewClient(new LocalDocumentClient(original, base, html)); mark("fixture_fixed_home_local_get"); view.loadUrl(base); });
        waitReady(); waitNativePresented();
        if (seed) {
            evaluate("(function(){var p=document.getElementById('prompt');p.value=" + JSONObject.quote(DRAFT) + ";p.dispatchEvent(new Event('input',{bubbles:true}));return true})()");
            seedReadingGesture(); evaluate("window.dispatchEvent(new Event('aimix:checkpoint'));true");
        }
        waitNativePresented();
    }
    private void seedReadingGesture() throws Exception {
        JSONObject box = new JSONObject(evaluate("(function(){var r=document.getElementById('conversation').getBoundingClientRect();return {x:r.left,y:r.top,width:r.width,height:r.height,viewport:innerWidth}})()"));
        final int[] location = new int[2]; final int[] physicalWidth = new int[1]; runOnMainSync(() -> { web().getLocationOnScreen(location); physicalWidth[0] = web().getWidth(); });
        double scale = physicalWidth[0] / box.getDouble("viewport"); float x = (float) (location[0] + (box.getDouble("x") + box.getDouble("width") / 2) * scale);
        float y0 = (float) (location[1] + (box.getDouble("y") + box.getDouble("height") * .28) * scale), y1 = (float) (location[1] + (box.getDouble("y") + box.getDouble("height") * .72) * scale);
        long down = SystemClock.uptimeMillis(); pointer(down, MotionEvent.ACTION_DOWN, x, y0);
        for (int step = 1; step <= 10; step++) { SystemClock.sleep(30); pointer(down, MotionEvent.ACTION_MOVE, x, y0 + (y1 - y0) * step / 10); }
        SystemClock.sleep(220); pointer(down, MotionEvent.ACTION_UP, x, y1);
        long until = SystemClock.elapsedRealtime() + 3000;
        do { if ("true".equals(evaluate("(function(){var c=document.getElementById('conversation');return c.aimixScroll?.isFollowing()===false&&c.scrollTop<c.scrollHeight-c.clientHeight-8})()"))) return; SystemClock.sleep(25); } while (SystemClock.elapsedRealtime() < until);
        throw new IllegalStateException("READING_GESTURE_NOT_OBSERVED");
    }
    private void pointer(long down, int action, float x, float y) { MotionEvent event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, x, y, 0); event.setSource(InputDevice.SOURCE_TOUCHSCREEN); try { sendPointerSync(event); } finally { event.recycle(); } }
    private JSONObject state() throws Exception {
        String value = evaluate("(function(){var q=window.__resumeProbe,p=document.getElementById('prompt'),c=document.getElementById('conversation');if(!q||!p||!c)return null;var cr=c.getBoundingClientRect(),anchor=null;for(var n of c.querySelectorAll('.message-content p')){var match=n.textContent.match(/NATIVE_FRAME_ROW_([0-9]+)/),r=n.getBoundingClientRect();if(match&&r.bottom>cr.top+1&&r.top<cr.bottom-1){anchor={marker:match[0],offset:r.top-cr.top,text:n.textContent};break;}}return {documentId:q.documentId,draft:p.value,scrollTop:c.scrollTop,scrollHeight:c.scrollHeight,clientHeight:c.clientHeight,following:c.aimixScroll?.isFollowing(),readingAnchor:anchor,profile:c.dataset.profile,postAttempts:q.postAttempts,externalAttempts:q.externalAttempts,reads:q.reads.length,errors:q.errors}})()");
        return "null".equals(value) ? null : new JSONObject(value);
    }
    private void awaitCaptureStart(String run) throws Exception {
        runOnMainSync(this::updateViewState); JSONObject page = state();
        require(nativeReady(viewState) && page != null && !page.optBoolean("following", true) && page.optJSONObject("readingAnchor") != null, "CAPTURE_READY_REQUIRES_LIVE_NATIVE_READING");
        captureHandshake = object("readyElapsedNs", SystemClock.elapsedRealtimeNanos(), "readyUnixMs", System.currentTimeMillis(), "run", run, "scenario", scenario);
        try (FileOutputStream file = new FileOutputStream(new File(output, "ready-metadata.json"))) { file.write(captureHandshake.toString(2).getBytes(StandardCharsets.UTF_8)); }
        Bundle ready = new Bundle(); ready.putString("phase", "ready_to_capture"); ready.putString("output", output.getAbsolutePath()); ready.putString("run", run); ready.putString("scenario", scenario);
        ready.putLong("readyElapsedNs", captureHandshake.getLong("readyElapsedNs")); sendStatus(1, ready);
        File marker = new File(output, "start"); long end = SystemClock.elapsedRealtime() + 30000; String expected = run + "|" + scenario;
        while (SystemClock.elapsedRealtime() < end) {
            if (marker.isFile() && marker.length() > 0 && marker.length() <= 128 && output.getCanonicalFile().equals(marker.getCanonicalFile().getParentFile())) {
                try (FileInputStream input = new FileInputStream(marker); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) { byte[] chunk = new byte[128]; int length; while ((length = input.read(chunk)) > 0) bytes.write(chunk, 0, length);
                    if (expected.equals(bytes.toString("UTF-8").trim())) { captureHandshake.put("startObservedElapsedNs", SystemClock.elapsedRealtimeNanos()); captureHandshake.put("startObservedUnixMs", System.currentTimeMillis()); mark("capture_start_signal_received"); return; }
                }
            }
            SystemClock.sleep(10);
        }
        throw new IllegalStateException("CAPTURE_START_SIGNAL_TIMEOUT");
    }
    private void attachObservers() {
        metricThread = new HandlerThread("aimix-resume-metrics"); metricThread.start();
        runOnMainSync(() -> {
            metricListener = (window, frame, dropped) -> {
                if (frameMetrics.size() < 10000) frameMetrics.add(object("observedElapsedNs", SystemClock.elapsedRealtimeNanos(), "vsyncNs", frame.getMetric(FrameMetrics.VSYNC_TIMESTAMP),
                        "intendedVsyncNs", frame.getMetric(FrameMetrics.INTENDED_VSYNC_TIMESTAMP), "totalNs", frame.getMetric(FrameMetrics.TOTAL_DURATION), "droppedCallbacks", dropped));
            };
            activity.getWindow().addOnFrameMetricsAvailableListener(metricListener, new Handler(metricThread.getLooper()));
            drawListener = this::updateViewState; focusListener = focused -> { mark(focused ? "focus_gained" : "focus_lost"); updateViewState(); };
            activity.getWindow().getDecorView().getViewTreeObserver().addOnDrawListener(drawListener);
            activity.getWindow().getDecorView().getViewTreeObserver().addOnWindowFocusChangeListener(focusListener); updateViewState();
        });
    }
    private void capture() {
        capturing = true; captureThread = new Thread(() -> {
            long prior = 0; int index = 0;
            while (capturing && index < 1500) {
                long begin = SystemClock.elapsedRealtimeNanos(); Bitmap bitmap = null;
                try {
                    bitmap = getUiAutomation().takeScreenshot(); long captured = SystemClock.elapsedRealtimeNanos();
                    if (bitmap == null) throw new IllegalStateException("SCREENSHOT_NULL");
                    if (bitmap.getConfig() == Bitmap.Config.HARDWARE) { Bitmap readable = bitmap.copy(Bitmap.Config.ARGB_8888, false); bitmap.recycle(); bitmap = readable; if (bitmap == null) throw new IllegalStateException("SCREENSHOT_COPY_FAILED"); }
                    JSONObject nativeState = new JSONObject(viewState.toString()); JSONArray r = nativeState.optJSONArray("roi");
                    int left = r == null ? 0 : Math.max(0, r.optInt(0)), top = r == null ? 0 : Math.max(0, r.optInt(1));
                    int width = r == null ? bitmap.getWidth() : Math.min(r.optInt(2), bitmap.getWidth() - left), height = r == null ? bitmap.getHeight() : Math.min(r.optInt(3), bitmap.getHeight() - top);
                    long white = 0, black = 0, pixels = 0; int step = Math.max(1, Math.min(width, height) / 160);
                    for (int y = top; y < top + height; y += step) for (int x = left; x < left + width; x += step) {
                        int rgb = bitmap.getPixel(x, y), red = (rgb >> 16) & 255, green = (rgb >> 8) & 255, blue = rgb & 255; pixels++;
                        if (Math.min(red, Math.min(green, blue)) >= 245) white++; if (Math.max(red, Math.max(green, blue)) <= 24) black++;
                    }
                    String filename = String.format(java.util.Locale.US, "frame-%05d.png", index++);
                    try (FileOutputStream file = new FileOutputStream(new File(output, filename))) { require(bitmap.compress(Bitmap.CompressFormat.PNG, 100, file), "PNG_ENCODING_FAILED"); }
                    samples.add(object("file", filename, "beginElapsedNs", begin, "capturedElapsedNs", captured, "captureDurationNs", captured - begin, "gapNs", prior == 0 ? 0 : begin - prior,
                            "width", bitmap.getWidth(), "height", bitmap.getHeight(), "whiteFraction", pixels == 0 ? null : (double) white / pixels, "blackFraction", pixels == 0 ? null : (double) black / pixels, "native", nativeState));
                    prior = begin;
                } catch (Throwable failure) { captureError = failure.getClass().getSimpleName() + ":" + failure.getMessage(); break; }
                finally { if (bitmap != null) bitmap.recycle(); }
                long remaining = 16 - (SystemClock.elapsedRealtimeNanos() - begin) / 1000000L; if (remaining > 0) SystemClock.sleep(remaining);
            }
        }, "aimix-resume-capture"); captureThread.start();
    }
    private void returnToApp() throws Exception {
        long requestedAt = SystemClock.elapsedRealtimeNanos(); mark("return_requested"); Intent intent = new Intent().setComponent(new ComponentName(TARGET, TARGET + ".MainActivity"));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT | Intent.FLAG_ACTIVITY_SINGLE_TOP); getTargetContext().startActivity(intent);
        long deadline = SystemClock.elapsedRealtime() + 5000;
        while (eventCount("resume_end", requestedAt) == 0 || !Boolean.TRUE.equals(field(activity, "resumed")) || !activity.hasWindowFocus()) { if (SystemClock.elapsedRealtime() > deadline) throw new IllegalStateException("RETURN_NOT_FOCUSED_OR_RESUMED"); SystemClock.sleep(15); }
        mark("return_focused");
    }
    private void away(boolean settings, long duration) throws Exception {
        long requestedAt = SystemClock.elapsedRealtimeNanos(); mark(settings ? "settings_requested" : "home_requested");
        Intent intent = settings ? new Intent(Settings.ACTION_DISPLAY_SETTINGS) : new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK); getTargetContext().startActivity(intent); waitEvent("pause_begin", requestedAt, 5000); mark("away_observed"); SystemClock.sleep(duration);
    }
    private void scenario() throws Exception {
        if ("home".equals(scenario) || "settings".equals(scenario)) { away("settings".equals(scenario), 750); returnToApp(); SystemClock.sleep(2200); }
        else if ("rapid".equals(scenario)) { for (int i = 0; i < 5; i++) { away(false, 140); returnToApp(); SystemClock.sleep(150); } SystemClock.sleep(1700); }
        else if ("focus".equals(scenario)) {
            long lostAfter = SystemClock.elapsedRealtimeNanos();
            final AlertDialog[] dialog = new AlertDialog[1]; runOnMainSync(() -> { dialog[0] = new AlertDialog.Builder(activity).setMessage("Synthetic focus fixture").create(); dialog[0].show(); });
            waitEvent("focus_lost", lostAfter, 5000); SystemClock.sleep(550); long gainedAfter = SystemClock.elapsedRealtimeNanos(); runOnMainSync(() -> dialog[0].dismiss()); waitEvent("focus_gained", gainedAfter, 5000); SystemClock.sleep(2200);
        } else if ("geometry".equals(scenario)) {
            WebView observed = web(); final int[] prior = new int[2];
            runOnMainSync(() -> { ViewGroup.LayoutParams params = observed.getLayoutParams(); prior[0] = params.width; prior[1] = params.height; params.width = 1; params.height = 1; observed.setLayoutParams(params); }); mark("one_pixel_geometry");
            away(false, 300); returnToApp(); SystemClock.sleep(150);
            runOnMainSync(() -> { ViewGroup.LayoutParams params = observed.getLayoutParams(); params.width = prior[0]; params.height = prior[1]; observed.setLayoutParams(params); }); mark("geometry_restored"); SystemClock.sleep(2300);
        } else if ("renderer".equals(scenario)) {
            require(Build.VERSION.SDK_INT >= 29, "RENDERER_TERMINATE_UNAVAILABLE"); evaluate("window.dispatchEvent(new Event('aimix:checkpoint'));true");
            final WebView originalRenderer = web();
            final boolean[] terminated = { false }; runOnMainSync(() -> { WebView observed = web(); if (observed != null && observed.getWebViewRenderProcess() != null) terminated[0] = observed.getWebViewRenderProcess().terminate(); });
            require(terminated[0], "RENDERER_TERMINATE_REJECTED"); mark("renderer_terminated");
            long goneDeadline = SystemClock.elapsedRealtime() + 5000; final boolean[] gone = { false };
            do { runOnMainSync(() -> { gone[0] = web() != originalRenderer && Boolean.TRUE.equals(visible(field(activity, "errorPanel"))); }); if (gone[0]) break; SystemClock.sleep(25); } while (SystemClock.elapsedRealtime() < goneDeadline);
            require(gone[0], "RENDERER_GONE_NOT_OBSERVED"); mark("renderer_gone_observed"); SystemClock.sleep(500);
            mark("explicit_test_retry"); runOnMainSync(() -> { try { Method retry = activity.getClass().getDeclaredMethod("openHome"); retry.setAccessible(true); retry.invoke(activity); } catch (Exception failure) { throw new IllegalStateException(failure); } });
            installFixture(false); SystemClock.sleep(1300);
        } else throw new IllegalArgumentException("UNKNOWN_SCENARIO");
    }
    @Override public void onStart() {
        Bundle result = new Bundle(); JSONObject report = object("passed", false, "realAiRequests", 0, "productionPairing", false, "nativePixelEvidence", true,
                "captureMethod", "UiAutomation screen captures with timestamps and Window FrameMetrics; actual gaps retained, no claim of capturing every refresh.");
        try {
            String run = arguments == null ? "" : arguments.getString("run", ""); scenario = arguments == null ? "" : arguments.getString("scenario", "");
            require(run.matches("[a-z0-9-]{1,80}"), "RUN_ID_INVALID"); require(scenario.matches("home|settings|rapid|focus|geometry|renderer"), "SCENARIO_INVALID");
            ConnectivityManager network = getTargetContext().getSystemService(ConnectivityManager.class); require(network != null && network.getActiveNetwork() == null, "GUEST_MUST_BE_OFFLINE_BEFORE_ACTIVITY_START");
            output = new File(getTargetContext().getExternalFilesDir("resume-probe"), run + "-" + scenario); require(!output.exists() && output.mkdirs(), "OUTPUT_MUST_BE_NEW");
            report.put("scenario", scenario); report.put("run", run); report.put("output", output.getAbsolutePath()); report.put("androidApi", Build.VERSION.SDK_INT); report.put("model", Build.MODEL);
            PackageInfo apk = getTargetContext().getPackageManager().getPackageInfo(TARGET, 0); report.put("versionName", apk.versionName); report.put("versionCode", apk.versionCode);
            PackageInfo provider = WebView.getCurrentWebViewPackage(); report.put("webView", provider == null ? JSONObject.NULL : object("package", provider.packageName, "version", provider.versionName));
            activity = startActivitySync(new Intent().setComponent(new ComponentName(TARGET, TARGET + ".MainActivity")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            installFixture(true); attachObservers(); JSONObject before = state(); require(before != null && DRAFT.equals(before.optString("draft")), "DRAFT_FIXTURE_MISSING"); awaitCaptureStart(run);
            capture(); SystemClock.sleep(300); runOnMainSync(this::updateViewState); before = state(); report.put("before", before); report.put("beforeNative", viewState); require(nativeReady(viewState), "WARM_SCENARIO_REQUIRES_PRESENTED_PAGE"); require(before != null && !before.optBoolean("following", true), "WARM_SCENARIO_REQUIRES_READING_STATE");
            long scenarioStart = SystemClock.elapsedRealtimeNanos(); mark("scenario_begin"); scenario(); mark("scenario_end"); SystemClock.sleep(350);
            JSONObject after = state(); report.put("after", after); require(after != null && DRAFT.equals(after.optString("draft")), "DRAFT_NOT_PRESERVED");
            runOnMainSync(this::updateViewState); JSONObject afterNative = viewState; report.put("afterNative", afterNative);
            require(afterNative.optBoolean("webVisible") && !afterNative.optBoolean("coverVisible") && !afterNative.optBoolean("errorVisible") && afterNative.optBoolean("resumed") && afterNative.optInt("width") > 64 && afterNative.optInt("height") > 64, "NATIVE_PAGE_NOT_ACTUALLY_REVEALED");
            int expectedCycles = "rapid".equals(scenario) ? 5 : ("home".equals(scenario) || "settings".equals(scenario) || "geometry".equals(scenario)) ? 1 : 0;
            int pauses = eventCount("pause_begin", scenarioStart), resumes = eventCount("resume_end", scenarioStart), lost = eventCount("focus_lost", scenarioStart), gained = eventCount("focus_gained", scenarioStart);
            boolean coverage = pauses >= expectedCycles && resumes >= expectedCycles && (!"focus".equals(scenario) || lost > 0 && gained > 0) && (!"renderer".equals(scenario) || eventCount("renderer_gone_observed", scenarioStart) > 0);
            report.put("scenarioCoverage", object("expectedCycles", expectedCycles, "observedPauseCount", pauses, "observedResumeCount", resumes, "observedFocusLost", lost, "observedFocusGained", gained, "passed", coverage)); require(coverage, "SCENARIO_LIFECYCLE_COVERAGE_INCOMPLETE");
            require(before.optString("profile").equals(after.optString("profile")), "SOURCE_CHANGED"); require(after.optInt("postAttempts") == 0 && after.optInt("externalAttempts") == 0, "UNEXPECTED_PAGE_WRITE_OR_EXTERNAL_REQUEST");
            if (!"renderer".equals(scenario)) require(before.optString("documentId").equals(after.optString("documentId")), "UNEXPECTED_DOCUMENT_RELOAD");
            JSONObject beforeAnchor = before.optJSONObject("readingAnchor"), afterAnchor = after.optJSONObject("readingAnchor");
            double rawDelta = after.optDouble("scrollTop") - before.optDouble("scrollTop"), anchorDelta = beforeAnchor == null || afterAnchor == null ? Double.NaN : afterAnchor.optDouble("offset") - beforeAnchor.optDouble("offset");
            report.put("readingComparison", object("method", "renderer".equals(scenario) ? "same_content_anchor" : "raw_scroll_top", "rawScrollTopDelta", rawDelta,
                    "beforeMarker", beforeAnchor == null ? null : beforeAnchor.optString("marker"), "afterMarker", afterAnchor == null ? null : afterAnchor.optString("marker"), "anchorOffsetDelta", Double.isNaN(anchorDelta) ? null : anchorDelta));
            if ("renderer".equals(scenario)) require(beforeAnchor != null && afterAnchor != null && beforeAnchor.optString("marker").equals(afterAnchor.optString("marker")) && beforeAnchor.optString("text").equals(afterAnchor.optString("text")) && Math.abs(anchorDelta) <= 3, "READING_CONTENT_ANCHOR_CHANGED");
            else require(Math.abs(rawDelta) <= 3, "READING_POSITION_CHANGED");
            require(after.optJSONArray("errors") != null && after.optJSONArray("errors").length() == 0, "PAGE_ERROR"); report.put("passed", true);
        } catch (Throwable failure) { try { report.put("failure", object("type", failure.getClass().getSimpleName(), "message", String.valueOf(failure.getMessage()))); } catch (Exception ignored) { } }
        finally {
            capturing = false; if (captureThread != null) try { captureThread.join(5000); if (captureThread.isAlive()) captureError = "CAPTURE_THREAD_DID_NOT_STOP"; } catch (InterruptedException ignored) { captureError = "CAPTURE_JOIN_INTERRUPTED"; }
            try {
                if (activity != null) runOnMainSync(() -> { if (metricListener != null) activity.getWindow().removeOnFrameMetricsAvailableListener(metricListener);
                    ViewTreeObserver observer = activity.getWindow().getDecorView().getViewTreeObserver(); if (observer.isAlive()) { if (drawListener != null) observer.removeOnDrawListener(drawListener); if (focusListener != null) observer.removeOnWindowFocusChangeListener(focusListener); } });
                if (metricThread != null) { metricThread.quitSafely(); metricThread.join(1000); }
                report.put("nativePixelEvidence", captureError == null && samples.size() > 0);
                if (captureHandshake != null) { captureHandshake.put("finishedElapsedNs", SystemClock.elapsedRealtimeNanos()); captureHandshake.put("finishedUnixMs", System.currentTimeMillis()); report.put("captureHandshake", captureHandshake); }
                report.put("captureError", captureError == null ? JSONObject.NULL : captureError); report.put("frames", snapshot(samples)); report.put("events", snapshot(events)); report.put("windowFrames", snapshot(frameMetrics)); report.put("nativeStates", snapshot(nativeStates));
                if (captureError != null || samples.size() < 10) report.put("passed", false);
                if (output != null) try (FileOutputStream file = new FileOutputStream(new File(output, "manifest.json"))) { file.write(report.toString(2).getBytes(StandardCharsets.UTF_8)); }
                result.putBoolean("passed", report.optBoolean("passed")); result.putString("output", output == null ? "" : output.getAbsolutePath()); result.putInt("samples", samples.size()); result.putString("scenario", scenario);
            } catch (Throwable failure) { result.putBoolean("passed", false); result.putString("finalizationFailure", failure.getClass().getSimpleName()); }
            finish(result.getBoolean("passed") ? Activity.RESULT_OK : Activity.RESULT_CANCELED, result);
        }
    }
}
