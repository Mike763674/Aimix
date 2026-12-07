package com.aimix.mobile;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Rect;
import android.graphics.drawable.GradientDrawable;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.SslErrorHandler;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.PopupMenu;
import android.widget.TextView;
import android.widget.Toast;
import java.io.ByteArrayInputStream;
import java.util.Collections;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;

/** First-party HTTPS workbench container. It has no native JavaScript bridge. */
public final class MainActivity extends Activity {
    private static final int CANVAS = Color.BLACK;
    private static final int INK = Color.WHITE;
    private static final int MUTED = Color.rgb(175, 175, 175);
    private static final String CHECKPOINT = "window.dispatchEvent(new Event('aimix:checkpoint'));";
    private static final String RESUME = "window.dispatchEvent(new Event('aimix:resume'));";
    private static final String NETWORK_CHANGE = "window.dispatchEvent(new Event('aimix:networkchange'));";
    private static final String PAUSE = "window.dispatchEvent(new Event('aimix:pause'));";
    private static final String DARK_CANVAS_READY = "(function(){var b=document.body;if(!b)return false;"
            + "var c=getComputedStyle(b).backgroundColor;return c==='rgb(0, 0, 0)'||c==='rgba(0, 0, 0, 1)';})()";
    private static final String BACK = "(function(){"
            + "var open=Array.from(document.querySelectorAll('dialog[open]'));"
            + "if(open.length){var d=open[open.length-1];if(d.dispatchEvent(new Event('cancel',{cancelable:true})))d.close();return true;}"
            + "if(document.body.classList.contains('nav-open')&&window.AImixUIShell){window.AImixUIShell.mount(document,window).closeNavigation();return true;}"
            + "return false;})()";

    private static final int REQUEST_FILE = 141;
    private final Handler main = new Handler(Looper.getMainLooper());
    // The page's own file picker; the chosen document is read by the WebView only.
    private ValueCallback<Uri[]> pendingFiles;
    private final ExecutorService cookieWriter = Executors.newSingleThreadExecutor(runnable -> {
        Thread thread = new Thread(runnable, "aimix-cookie-store"); thread.setDaemon(true); return thread;
    });
    private LinearLayout root;
    private FrameLayout content;
    private ImageView frameCover;
    private Button retry;
    private final WindowFrameCache frameCache = new WindowFrameCache();
    private WebViewPresentation.Cancel cacheFrame;
    private Runnable cacheRefresh, cacheExpiry;
    private long lastCacheRequest, cacheGeneration, presentationEpoch = -1;
    private boolean presentationPending, presentationRecovery;
    private LinearLayout errorPanel;
    private TextView connectionStatus;
    private TextView brandTitle;
    private TextView errorTitle;
    private TextView errorBody;
    private ProgressBar progress;
    private WebView web;
    private CookieManager cookies;
    private ConnectivityManager connectivity;
    private ConnectivityManager.NetworkCallback networkCallback;
    private boolean resumed;
    private boolean destroyed;
    private boolean loaded;
    private boolean loadFailed;
    private boolean pagePresented;
    private boolean imeVisible;
    private boolean networkKnown;
    private boolean networkAvailable = true;
    private long activeNetworkHandle;
    private boolean resumeQueued;
    private boolean networkResumePending;
    private final FirstFramePolicy firstFrame = new FirstFramePolicy();
    private final WebViewPresentation presentation = new WebViewPresentation((delay, task) -> {
        main.postDelayed(task, delay); return () -> main.removeCallbacks(task);
    });
    private Object backCallback;
    private PopupMenu openMenu;
    private OnlineUpdater updater;
    private String availableUpdate;
    private ReplyNotifications replyNotifications;
    private String notificationTarget;
    private OriginMigration originMigration;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
        buildLayout();
        updater = new OnlineUpdater(this, version -> {
            String previous = availableUpdate; availableUpdate = version;
            if (version != null && !version.equals(previous) && !destroyed) Toast.makeText(this, getString(R.string.update_found, version), Toast.LENGTH_LONG).show();
        });
        replyNotifications = new ReplyNotifications(this);
        readNotificationIntent(getIntent());
        configureInsets();
        observeNetwork();
        if (Build.VERSION.SDK_INT >= 33) backCallback = Api33.register(this, this::handleBack);
        // Never restore serialized WebView history or a saved POST. A new
        // process starts at the fixed GET entry; the page restores its state.
        openHome();
    }

    private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }

    private TextView text(String value, int sp, int color) {
        TextView view = new TextView(this); view.setText(value); view.setTextSize(sp); view.setTextColor(color); return view;
    }

    private Button action(int label, Runnable callback) {
        Button button = new Button(this); button.setText(label); button.setTextSize(13); button.setAllCaps(false);
        button.setTextColor(INK); button.setMinWidth(dp(44)); button.setMinimumWidth(dp(44));
        button.setMinHeight(dp(44)); button.setMinimumHeight(dp(44)); button.setPadding(dp(8), 0, dp(8), 0);
        GradientDrawable background = new GradientDrawable(); background.setColor(Color.rgb(48, 48, 48)); background.setCornerRadius(dp(22));
        button.setBackground(background); button.setOnClickListener(view -> callback.run()); return button;
    }

    private void buildLayout() {
        root = new LinearLayout(this); root.setOrientation(LinearLayout.VERTICAL); root.setBackgroundColor(CANVAS);
        LinearLayout toolbar = new LinearLayout(this); toolbar.setGravity(Gravity.CENTER_VERTICAL); toolbar.setPadding(dp(12), 0, dp(4), 0);
        toolbar.setMinimumHeight(dp(44));
        TextView name = text(getString(R.string.app_name), 18, INK); brandTitle = name;
        android.text.SpannableString brand = new android.text.SpannableString(getString(R.string.app_name));
        brand.setSpan(new android.text.style.StyleSpan(android.graphics.Typeface.BOLD), 0, 2, android.text.Spanned.SPAN_EXCLUSIVE_EXCLUSIVE); name.setText(brand);
        name.setSingleLine(true); name.setEllipsize(android.text.TextUtils.TruncateAt.END);
        toolbar.addView(name, new LinearLayout.LayoutParams(0, -2, 1)); name.setGravity(Gravity.CENTER_VERTICAL);
        Button more = action(R.string.more, () -> { }); more.setText("⋯"); more.setTextSize(android.util.TypedValue.COMPLEX_UNIT_DIP, 23); more.setContentDescription(getString(R.string.more));
        more.setOnClickListener(view -> showMenu(view));
        toolbar.addView(more, new LinearLayout.LayoutParams(dp(44), dp(44)));
        root.addView(toolbar, new LinearLayout.LayoutParams(-1, -2));
        connectionStatus = text(getString(R.string.loading), 11, MUTED); connectionStatus.setPadding(dp(14), 0, dp(14), dp(4));
        connectionStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        root.addView(connectionStatus, new LinearLayout.LayoutParams(-1, -2));
        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal); progress.setMax(100);
        root.addView(progress, new LinearLayout.LayoutParams(-1, dp(2)));
        content = new FrameLayout(this); root.addView(content, new LinearLayout.LayoutParams(-1, 0, 1));
        content.addOnLayoutChangeListener((view, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom) -> {
            if (web instanceof FrameWebView && (right - left != oldRight - oldLeft || bottom - top != oldBottom - oldTop)) {
                FrameWebView observed = (FrameWebView) web;
                frameGeometryChanged(observed); observed.windowEnvironmentChanged();
            }
        });
        frameCover = new ImageView(this); frameCover.setBackgroundColor(CANVAS); frameCover.setClickable(true);
        frameCover.setScaleType(ImageView.ScaleType.FIT_XY);
        frameCover.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        content.addView(frameCover, new FrameLayout.LayoutParams(-1, -1)); frameCover.setVisibility(View.GONE);
        errorPanel = new LinearLayout(this); errorPanel.setOrientation(LinearLayout.VERTICAL); errorPanel.setGravity(Gravity.CENTER_VERTICAL);
        errorPanel.setClickable(true); // Never pass taps through an error layer to the workbench below.
        errorPanel.setBackgroundColor(CANVAS); errorPanel.setPadding(dp(28), dp(20), dp(28), dp(20));
        errorTitle = text("", 22, INK); errorBody = text("", 15, MUTED); errorBody.setLineSpacing(dp(5), 1);
        errorPanel.addView(errorTitle); LinearLayout.LayoutParams description = new LinearLayout.LayoutParams(-1, -2); description.setMargins(0, dp(16), 0, dp(20)); errorPanel.addView(errorBody, description);
        retry = action(R.string.retry, () -> { if (presentationRecovery) retryPresentation(); else openHome(); }); retry.setTextColor(Color.BLACK);
        GradientDrawable primary = new GradientDrawable(); primary.setColor(Color.WHITE); primary.setCornerRadius(dp(24)); retry.setBackground(primary);
        LinearLayout.LayoutParams primaryLayout = new LinearLayout.LayoutParams(-1, dp(48)); primaryLayout.setMargins(0, 0, 0, dp(10)); errorPanel.addView(retry, primaryLayout);
        errorPanel.addView(action(R.string.open_browser, () -> openExternal(UrlPolicy.HOME)), new LinearLayout.LayoutParams(-1, dp(48)));
        content.addView(errorPanel, new FrameLayout.LayoutParams(-1, -1)); errorPanel.setVisibility(View.GONE);
        setContentView(root);
    }

    private void configureInsets() {
        if (Build.VERSION.SDK_INT >= 30) getWindow().setDecorFitsSystemWindows(false);
        else getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                Insets keyboard = insets.getInsets(WindowInsets.Type.ime()); imeVisible = insets.isVisible(WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, Math.max(bars.bottom, keyboard.bottom));
            } else view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(), insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets;
        });
        if (Build.VERSION.SDK_INT < 30) root.getViewTreeObserver().addOnGlobalLayoutListener(() -> {
            Rect visible = new Rect(); root.getWindowVisibleDisplayFrame(visible);
            imeVisible = root.getRootView().getHeight() - visible.bottom > dp(140);
        });
        root.requestApplyInsets();
    }

    @SuppressLint("SetJavaScriptEnabled")
    private boolean createWebView() {
        if (web != null) return true;
        try {
            WebView.setWebContentsDebuggingEnabled(false);
            // A legacy worker must never contact the retired address, including
            // during local draft migration. Worker requests have their own hook.
            ServiceWorkerController.getInstance().setServiceWorkerClient(new ServiceWorkerClient() {
                @Override public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                    return UrlPolicy.isTrusted(request.getUrl().toString()) ? null : OriginMigration.blockedResponse();
                }
            });
            FrameWebView created = new FrameWebView(this); web = created; web.setBackgroundColor(CANVAS);
            created.allowVisibleUnfocusedWindow(this::isInMultiWindowMode);
            created.observe(() -> frameStateChanged(created), () -> frameDrawn(created), () -> frameGeometryChanged(created));
            // Cold content stays hidden until its black CSS is confirmed. The
            // presentation controller then draws it under the native cover.
            web.setVisibility(View.INVISIBLE);
            web.setSaveEnabled(false); // No saved form/POST history or pairing URL in Activity state.
            WebSettings settings = web.getSettings();
            settings.setJavaScriptEnabled(true); settings.setDomStorageEnabled(true);
            settings.setAllowFileAccess(false); settings.setAllowContentAccess(false);
            settings.setAllowFileAccessFromFileURLs(false); settings.setAllowUniversalAccessFromFileURLs(false);
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
            settings.setSafeBrowsingEnabled(true); settings.setJavaScriptCanOpenWindowsAutomatically(false);
            settings.setSupportMultipleWindows(true); settings.setMediaPlaybackRequiresUserGesture(true);
            settings.setSupportZoom(true); settings.setBuiltInZoomControls(true); settings.setDisplayZoomControls(false);
            settings.setUseWideViewPort(true); settings.setLoadWithOverviewMode(true);
            settings.setTextZoom(Math.max(50, Math.min(300, Math.round(100 * getResources().getConfiguration().fontScale))));
            settings.setCacheMode(WebSettings.LOAD_DEFAULT);
            if (Build.VERSION.SDK_INT >= 29) settings.setForceDark(WebSettings.FORCE_DARK_OFF);
            cookies = CookieManager.getInstance(); cookies.setAcceptCookie(true); cookies.setAcceptThirdPartyCookies(web, false);
            web.setWebViewClient(new WorkbenchClient()); web.setWebChromeClient(new WorkbenchChrome());
            web.setDownloadListener((url, userAgent, contentDisposition, mimeType, length) -> {
                if (!UrlPolicy.isTrusted(url) && !UrlPolicy.isExternalHttps(url)) { blocked(); return; }
                new AlertDialog.Builder(this).setTitle(R.string.download_title).setMessage(R.string.download_body)
                        .setNegativeButton(android.R.string.cancel, null).setPositiveButton(R.string.open_browser, (dialog, which) -> openExternal(url)).show();
            });
            content.addView(web, 0, new FrameLayout.LayoutParams(-1, -1));
            return true;
        } catch (RuntimeException | LinkageError unavailable) {
            if (web != null) { content.removeView(web); try { web.destroy(); } catch (RuntimeException ignored) { } web = null; }
            showError(R.string.webview_missing_title, getString(R.string.webview_missing_body)); return false;
        }
    }

    private void checkpoint(Runnable after) {
        if (web == null || (!loaded && !pagePresented) || !UrlPolicy.isTrusted(web.getUrl())) { after.run(); return; }
        boolean[] completed = { false };
        Runnable once = () -> { if (completed[0] || destroyed) return; completed[0] = true; after.run(); };
        // A dead renderer must not strand the native retry/home controls.
        main.postDelayed(once, 600);
        try { web.evaluateJavascript(CHECKPOINT, ignored -> once.run()); }
        catch (RuntimeException unavailable) { once.run(); }
    }

    private void openHome() {
        if (destroyed) return;
        checkpoint(() -> {
            if (!createWebView()) return;
            if (originMigration == null) originMigration = new OriginMigration(this, content, cookies);
            connectionStatus.setVisibility(View.VISIBLE); connectionStatus.setText(R.string.origin_migration);
            originMigration.run(migrated -> {
                if (destroyed || web == null) return;
                if (!migrated) Toast.makeText(this, R.string.origin_migration_kept, Toast.LENGTH_LONG).show();
                loadFailed = false; loaded = false; errorPanel.setVisibility(View.GONE); progress.setVisibility(View.VISIBLE);
                connectionStatus.setVisibility(View.VISIBLE); connectionStatus.setText(R.string.loading);
                beginPageNavigation(web);
                // Explicit user reload is always a GET of the fixed entry. No
                // WebView.reload(), restoreState() or arbitrary Intent URL is used.
                String target = notificationTarget == null ? UrlPolicy.HOME : notificationTarget;
                notificationTarget = null;
                try { web.loadUrl(target); }
                catch (RuntimeException unavailable) { showError(R.string.renderer_error_title, getString(R.string.renderer_error_body)); }
            });
        });
    }

    private void showError(int title, String body) {
        presentation.cancel(); presentationPending = false; presentationRecovery = false; retry.setText(R.string.retry);
        cancelFrameCapture(true); pagePresented = false; frameCover.setVisibility(View.GONE);
        firstFrame.fail();
        if (web != null) web.setVisibility(View.INVISIBLE);
        loadFailed = true; loaded = false; errorTitle.setText(title); errorBody.setText(body);
        errorPanel.setVisibility(View.VISIBLE); errorPanel.bringToFront(); progress.setVisibility(View.GONE);
        connectionStatus.setVisibility(View.VISIBLE);
        connectionStatus.setText(networkAvailable ? getString(R.string.network_online) : getString(R.string.network_offline));
    }

    private void blocked() { Toast.makeText(this, R.string.blocked_link, Toast.LENGTH_SHORT).show(); }

    private void openExternal(String url) {
        if (!UrlPolicy.isTrusted(url) && !UrlPolicy.isExternalHttps(url)) { blocked(); return; }
        try { startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE)); }
        catch (ActivityNotFoundException | SecurityException unavailable) { Toast.makeText(this, R.string.browser_unavailable, Toast.LENGTH_LONG).show(); }
    }

    private boolean navigate(String url, boolean userGesture, boolean mainFrame) {
        if (UrlPolicy.isTrusted(url)) return false;
        if (mainFrame && userGesture && UrlPolicy.isExternalHttps(url)) openExternal(url);
        else if (mainFrame) blocked();
        return true;
    }

    private boolean requiredResource(WebResourceRequest request) {
        if (!UrlPolicy.isTrusted(request.getUrl().toString())) return false;
        String path = request.getUrl().getPath();
        return "/src/styles.css".equals(path) || "/src/app.js".equals(path)
                || "/src/bridge-client.js".equals(path) || "/src/ui-shell.js".equals(path)
                || "/src/timeline-window.js".equals(path) || "/src/session-memory.js".equals(path)
                || "/src/connection-health.js".equals(path) || "/src/safety-policy.js".equals(path)
                || "/src/message-renderer.js".equals(path) || "/src/device-viewport.js".equals(path)
                || "/src/device-info.js".equals(path) || "/src/install-app.js".equals(path)
                || "/src/app-transfer.js".equals(path)
                || "/src/app-claude-panels.js".equals(path)
                || "/src/app-codex-directory.js".equals(path)
                || "/src/app-applications.js".equals(path)
                || "/src/app-questions.js".equals(path)
                || "/src/app-offline-demo.js".equals(path)
                || "/src/app-dialogs.js".equals(path)
                || "/gateway/pair.css".equals(path) || "/gateway/pair.js".equals(path);
    }

    private void resourceFailure(WebResourceRequest request, int code, boolean http, CharSequence description) {
        // Only callers that passed the fixed requiredResource allowlist enter
        // here. Log no URL query/fragment, cookie, credential or page content.
        String reason = "";
        if (!http && description != null) {
            java.util.regex.Matcher match = java.util.regex.Pattern.compile("(?:net::)?ERR_[A-Z0-9_]+").matcher(description);
            if (match.find()) reason = " reason=" + match.group();
        }
        android.util.Log.w("AImixResource", "asset=" + request.getUrl().getPath() + " transport=" + (http ? "HTTP" : "NETWORK") + " code=" + code + reason);
        showError(R.string.resource_error_title, getString(R.string.resource_error_body) + (http ? "\nHTTP " + code : ""));
    }

    private void beginPageNavigation(WebView view) {
        presentation.cancel(); presentationPending = false; presentationRecovery = false; retry.setText(R.string.retry);
        cancelFrameCapture(true); pagePresented = false; frameCover.setVisibility(View.GONE);
        firstFrame.begin();
        view.setVisibility(View.INVISIBLE);
    }

    private boolean currentPage(WebView view, String url, long generation) {
        return !destroyed && web == view && !loadFailed && firstFrame.current(generation, url, view.getUrl());
    }

    private void revealPageWhenReady(WebView view, String url, boolean finished) {
        final long generation = firstFrame.generation();
        if (!resumed || !currentPage(view, url, generation) || pagePresented || presentation.active()) return;
        if (finished) { presentPage(view, url, false, true); return; }
        try {
            // onPageCommitVisible can precede external CSS. A black Android
            // View background cannot cover the renderer's opaque page canvas.
            view.evaluateJavascript(DARK_CANVAS_READY, ready -> {
                if (!resumed || !currentPage(view, url, generation) || pagePresented || presentation.active()) return;
                // Linked CSS may still be loading at commit; onPageFinished
                // performs a bounded check even if this early callback is lost.
                if ("true".equals(ready)) presentPage(view, url, false, false);
            });
        } catch (RuntimeException unavailable) {
            if (currentPage(view, url, generation)) showError(R.string.renderer_error_title, getString(R.string.renderer_error_body));
        }
    }

    private WebViewPresentation.Cancel afterWebDraw(WebView observed, Runnable ready) {
        return ((FrameWebView) observed).afterNextDraw(ready);
    }

    private void cancelFrameCapture(boolean clear) {
        cacheGeneration++;
        if (cacheRefresh != null) main.removeCallbacks(cacheRefresh); cacheRefresh = null;
        if (cacheExpiry != null) main.removeCallbacks(cacheExpiry); cacheExpiry = null;
        if (cacheFrame != null) cacheFrame.cancel(); cacheFrame = null;
        frameCache.invalidatePending(); if (clear) frameCache.clear(frameCover);
    }

    private boolean cacheable(FrameWebView observed) {
        return !destroyed && resumed && web == observed && !loadFailed && pagePresented && !presentationRecovery &&
                observed.drawable() && observed.hasCommitApi() && frameCover.getVisibility() == View.GONE && errorPanel.getVisibility() != View.VISIBLE;
    }

    private void frameDrawn(FrameWebView observed) {
        if (!cacheable(observed)) return;
        // Keep the last successful image until a newer submitted frame is
        // copied. It is only a touch-blocking cover, never an interactive page.
        if (cacheFrame != null || cacheRefresh != null || frameCache.copying()) return;
        final long request = ++cacheGeneration, document = firstFrame.generation(), epoch = observed.frameEpoch();
        final String url = observed.getUrl();
        cacheRefresh = () -> {
            cacheRefresh = null;
            if (request != cacheGeneration || !cacheable(observed) || epoch != observed.frameEpoch() || !currentPage(observed, url, document)) return;
            lastCacheRequest = SystemClock.uptimeMillis();
            try {
                cacheFrame = observed.afterNextDraw(() -> {
                    if (request != cacheGeneration) return;
                    cacheFrame = null; if (cacheExpiry != null) main.removeCallbacks(cacheExpiry); cacheExpiry = null;
                    if (!cacheable(observed) || epoch != observed.frameEpoch() || !currentPage(observed, url, document)) return;
                    frameCache.capture(getWindow(), observed, content, document, main, () -> request == cacheGeneration && cacheable(observed) &&
                            epoch == observed.frameEpoch() && currentPage(observed, url, document));
                });
                cacheExpiry = () -> { if (request == cacheGeneration && cacheFrame != null) { cacheFrame.cancel(); cacheFrame = null; cacheExpiry = null; } };
                main.postDelayed(cacheExpiry, 1000);
            } catch (RuntimeException | LinkageError unavailable) { cacheFrame = null; }
        };
        main.postDelayed(cacheRefresh, Math.max(0, 250 - (SystemClock.uptimeMillis() - lastCacheRequest)));
    }

    private void coverFrame(WebView observed) {
        observed.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        frameCache.cover(frameCover, observed, content, firstFrame.generation());
    }

    private void frameGeometryChanged(FrameWebView observed) {
        if (destroyed || web != observed) return;
        cancelFrameCapture(false);
        frameCache.retainForViewport(frameCover, observed, content, firstFrame.generation());
    }

    private void frameStateChanged(FrameWebView observed) {
        if (destroyed || web != observed) return;
        cancelFrameCapture(false);
        if (loadFailed || presentationRecovery || (!presentationPending && frameCover.getVisibility() != View.VISIBLE)) return;
        if (presentationEpoch != observed.frameEpoch()) presentation.cancel();
        presentationPending = true;
        if (resumed && observed.windowReady()) presentRetainedPage();
    }

    private void showPresentationRecovery(WebView observed, String url, long document) {
        if (!currentPage(observed, url, document)) return;
        presentationPending = false; presentationRecovery = true; cancelFrameCapture(true);
        frameCover.setVisibility(View.GONE); observed.setVisibility(View.INVISIBLE);
        errorTitle.setText("画面尚未恢复"); errorBody.setText("页面和草稿仍保留。点击“恢复显示”重新准备画面，不会重新发送消息或刷新页面。");
        retry.setText("恢复显示"); errorPanel.setVisibility(View.VISIBLE); errorPanel.bringToFront(); progress.setVisibility(View.GONE);
    }

    private void retryPresentation() {
        if (destroyed || web == null || loadFailed) return;
        presentationRecovery = false; presentationPending = true; errorPanel.setVisibility(View.GONE);
        coverFrame(web); presentRetainedPage();
    }

    private void presentPage(final WebView observed, final String url, boolean retainedPage, boolean checkDark) {
        final long generation = firstFrame.generation();
        if (!resumed || !currentPage(observed, url, generation)) return;
        final FrameWebView framed = (FrameWebView) observed;
        presentationPending = true;
        if (!framed.windowReady()) return;
        final long epoch = framed.frameEpoch();
        if (presentation.active() && presentationEpoch == epoch) return;
        presentationEpoch = epoch;
        presentation.present(new WebViewPresentation.Host() {
            private boolean rasterCaptured, originalRaster;
            @Override public boolean current() { return resumed && epoch == framed.frameEpoch() && framed.windowReady() && currentPage(observed, url, generation); }
            @Override public boolean drawable() { return framed.drawable(); }
            @Override public void cover() { coverFrame(observed); }
            @Override public void prepare() {
                WebSettings settings = observed.getSettings();
                if (!rasterCaptured) { originalRaster = settings.getOffscreenPreRaster(); rasterCaptured = true; }
                settings.setOffscreenPreRaster(true);
                // Keep the existing page attached and drawable under a native
                // cover. Never reload or clear the page to repair its surface.
                observed.setVisibility(View.VISIBLE); observed.requestLayout(); observed.invalidate();
            }
            @Override public void checkDarkCanvas(WebViewPresentation.Decision decision) {
                observed.evaluateJavascript(DARK_CANVAS_READY, ready -> decision.accept("true".equals(ready)));
            }
            @Override public void visualState(long requestId, Runnable ready) {
                observed.postVisualStateCallback(requestId, new WebView.VisualStateCallback() {
                    @Override public void onComplete(long returnedId) { if (returnedId == requestId) ready.run(); }
                });
            }
            @Override public WebViewPresentation.Cancel afterDraw(Runnable ready) { return afterWebDraw(observed, ready); }
            @Override public void restoreRasterSetting() { if (rasterCaptured) observed.getSettings().setOffscreenPreRaster(originalRaster); }
            @Override public void reveal(boolean retainedFallback) {
                if (!current()) return;
                presentationPending = false; presentationRecovery = false; errorPanel.setVisibility(View.GONE); retry.setText(R.string.retry);
                pagePresented = true; observed.setVisibility(View.VISIBLE);
                observed.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
                observed.invalidate(); frameCover.setVisibility(View.GONE);
                frameCover.setImageDrawable(null);
            }
            @Override public void fail() {
                if (current()) showPresentationRecovery(observed, url, generation);
            }
        }, retainedPage, checkDark);
    }

    private void presentRetainedPage() {
        WebView observed = web;
        if (!resumed || observed == null || loadFailed || presentationRecovery || !UrlPolicy.isTrusted(observed.getUrl()) || (!loaded && !pagePresented && !presentationPending)) return;
        presentPage(observed, observed.getUrl(), pagePresented, !pagePresented);
    }

    private final class WorkbenchClient extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) { return navigate(request.getUrl().toString(), request.hasGesture(), request.isForMainFrame()); }
        @Override public boolean shouldOverrideUrlLoading(WebView view, String url) { return navigate(url, false, true); }
        @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl(); String scheme = uri.getScheme();
            if (("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) && !UrlPolicy.isTrusted(uri.toString()))
                return new WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", Collections.emptyMap(), new ByteArrayInputStream(new byte[0]));
            return null;
        }
        @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
            if (destroyed || view != web) return;
            beginPageNavigation(view);
            if (!UrlPolicy.isTrusted(url)) { view.stopLoading(); showError(R.string.connection_error_title, getString(R.string.blocked_link)); return; }
            loadFailed = false; loaded = false; progress.setVisibility(View.VISIBLE); errorPanel.setVisibility(View.GONE); connectionStatus.setVisibility(View.VISIBLE); connectionStatus.setText(R.string.loading);
        }
        @Override public void onPageCommitVisible(WebView view, String url) {
            revealPageWhenReady(view, url, false);
        }
        @Override public void onPageFinished(WebView view, String url) {
            if (!currentPage(view, url, firstFrame.generation())) return;
            loaded = true; progress.setVisibility(View.GONE); if (!presentationRecovery) errorPanel.setVisibility(View.GONE);
            connectionStatus.setText(networkAvailable ? R.string.network_online : R.string.network_offline);
            connectionStatus.setVisibility(networkAvailable ? View.GONE : View.VISIBLE);
            revealPageWhenReady(view, url, true);
            flushCookies(); if (resumed) { queueResume(); if (updater != null) updater.check(false); checkTaskNotifications(); }
        }
        @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (destroyed || view != web) return;
            if (request.isForMainFrame()) showError(R.string.connection_error_title, getString(R.string.connection_error_body));
            else if (requiredResource(request)) resourceFailure(request, error.getErrorCode(), false, error.getDescription());
        }
        @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse error) {
            if (destroyed || view != web) return;
            if (!request.isForMainFrame()) {
                if (error.getStatusCode() >= 400 && requiredResource(request))
                    resourceFailure(request, error.getStatusCode(), true, null);
                return;
            }
            int status = error.getStatusCode();
            String detail = status == 401 ? "设备连接需要重新确认，请点“重新连接”检查已有配对。" : status == 403 ? "服务器拒绝了当前页面请求，请点“重新连接”重新检查入口。" : getString(R.string.connection_error_body);
            showError(R.string.connection_error_title, detail + "\nHTTP " + status);
        }
        @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            handler.cancel(); if (!destroyed && view == web) showError(R.string.tls_error_title, getString(R.string.tls_error_body));
        }
        @Override public void onFormResubmission(WebView view, Message dontResend, Message resend) { dontResend.sendToTarget(); }
        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            boolean current = web == view;
            if (current) web = null; content.removeView(view); view.destroy();
            if (current) showError(R.string.renderer_error_title, getString(R.string.renderer_error_body)); return true;
        }
    }

    private final class WorkbenchChrome extends WebChromeClient {
        @Override public void onProgressChanged(WebView view, int value) { progress.setProgress(value); }
        @Override public void onPermissionRequest(PermissionRequest request) { request.deny(); }
        @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (view != web || !loaded || !UrlPolicy.isTrusted(view.getUrl())) { callback.onReceiveValue(null); return true; }
            if (pendingFiles != null) pendingFiles.onReceiveValue(null);
            pendingFiles = callback;
            try { startActivityForResult(params.createIntent(), REQUEST_FILE); }
            catch (ActivityNotFoundException | SecurityException unavailable) { pendingFiles = null; callback.onReceiveValue(null); }
            return true;
        }
        @Override public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
            if (!isUserGesture) return false;
            WebView.HitTestResult hit = view.getHitTestResult(); String url = hit == null ? null : hit.getExtra();
            if (UrlPolicy.isTrusted(url)) { view.loadUrl(url); return false; }
            if (UrlPolicy.isExternalHttps(url)) { openExternal(url); return false; }
            if (resultMsg != null && resultMsg.obj instanceof WebView.WebViewTransport) {
                try {
                    final WebView probe = new WebView(MainActivity.this);
                    WebSettings settings = probe.getSettings();
                    settings.setJavaScriptEnabled(false); settings.setBlockNetworkLoads(true);
                    settings.setAllowFileAccess(false); settings.setAllowContentAccess(false);
                    final boolean[] resolved = { false };
                    final Runnable cleanup = () -> { if (resolved[0]) return; resolved[0] = true; try { probe.stopLoading(); probe.destroy(); } catch (RuntimeException ignored) { } };
                    main.postDelayed(cleanup, 2000);
                    probe.setWebViewClient(new WebViewClient() {
                        @Override public boolean shouldOverrideUrlLoading(WebView ignored, WebResourceRequest request) {
                            String next = request == null || request.getUrl() == null ? null : request.getUrl().toString();
                            cleanup.run();
                            if (!destroyed) {
                                if (UrlPolicy.isTrusted(next) && web != null) web.loadUrl(next);
                                else if (UrlPolicy.isExternalHttps(next)) openExternal(next);
                                else blocked();
                            }
                            return true;
                        }
                        @Override public WebResourceResponse shouldInterceptRequest(WebView ignored, WebResourceRequest request) { return OriginMigration.blockedResponse(); }
                        @Override public boolean onRenderProcessGone(WebView ignored, RenderProcessGoneDetail detail) { cleanup.run(); return true; }
                    });
                    ((WebView.WebViewTransport) resultMsg.obj).setWebView(probe);
                    resultMsg.sendToTarget();
                    return true;
                } catch (RuntimeException | LinkageError unavailable) { blocked(); return false; }
            }
            blocked();
            return false;
        }
    }

    private void flushCookies() {
        if (cookies == null || cookieWriter.isShutdown()) return;
        try { cookieWriter.execute(() -> {
            try { cookies.flush(); }
            catch (RuntimeException unavailable) { main.post(() -> { if (!destroyed) { connectionStatus.setVisibility(View.VISIBLE); connectionStatus.setText(R.string.cookie_storage_error); } }); }
        }); }
        catch (RejectedExecutionException ignored) { }
    }

    private void observeNetwork() {
        connectivity = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
        if (connectivity == null) return;
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(Network network) { main.post(MainActivity.this::updateNetwork); }
            @Override public void onLost(Network network) { main.post(MainActivity.this::updateNetwork); }
            @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities capabilities) { main.post(MainActivity.this::updateNetwork); }
        };
        try { connectivity.registerDefaultNetworkCallback(networkCallback); updateNetwork(); }
        catch (RuntimeException unsupported) { networkCallback = null; }
    }

    private void updateNetwork() {
        if (destroyed || connectivity == null) return;
        Network network; NetworkCapabilities capabilities;
        try { network = connectivity.getActiveNetwork(); capabilities = network == null ? null : connectivity.getNetworkCapabilities(network); }
        catch (RuntimeException unsupported) { return; }
        boolean available = capabilities != null && capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        long handle = network == null ? 0 : network.getNetworkHandle();
        boolean recovered = networkKnown && available && (!networkAvailable || handle != activeNetworkHandle);
        networkKnown = true; networkAvailable = available; activeNetworkHandle = handle;
        if (loaded || loadFailed) { connectionStatus.setText(available ? R.string.network_online : R.string.network_offline); connectionStatus.setVisibility(loaded && available ? View.GONE : View.VISIBLE); }
        if (recovered) { networkResumePending = true; queueResume(); }
    }

    private void queueResume() {
        if (resumeQueued || destroyed) return;
        resumeQueued = true;
        main.postDelayed(() -> {
            resumeQueued = false;
            if (!resumed || (!loaded && !pagePresented) || web == null || !UrlPolicy.isTrusted(web.getUrl())) return;
            // A Wi-Fi/mobile handoff can leave the page's old stream looking
            // connected. Preserve this reason through coalesced lifecycle events.
            try {
                web.evaluateJavascript(networkResumePending ? NETWORK_CHANGE : RESUME, null);
                networkResumePending = false;
            } catch (RuntimeException ignored) { }
            if (updater != null) updater.check(false);
        }, 250);
    }

    private void handleBack() {
        if (openMenu != null) { openMenu.dismiss(); return; }
        if (imeVisible && web != null) {
            InputMethodManager input = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
            if (input != null) { input.hideSoftInputFromWindow(web.getWindowToken(), 0); return; }
        }
        if (web == null || !loaded || !UrlPolicy.isTrusted(web.getUrl())) { moveTaskToBack(true); return; }
        try { web.evaluateJavascript(BACK, handled -> {
            if (destroyed || web == null || "true".equals(handled)) return;
            if (!UrlPolicy.isHomeEntry(web.getUrl())) openHome();
            else checkpoint(() -> { flushCookies(); moveTaskToBack(true); });
        }); } catch (RuntimeException unavailable) { moveTaskToBack(true); }
    }

    @Override public void onBackPressed() { handleBack(); }
    private boolean notificationWorkbench(String url) { return UrlPolicy.isTrusted(url) && ("/".equals(Uri.parse(url).getPath()) || "/index.html".equals(Uri.parse(url).getPath())); }
    private void checkTaskNotifications() {
        if (!resumed || !loaded || web == null || replyNotifications == null || !notificationWorkbench(web.getUrl())) return;
        WebView observed = web;
        // The gateway can serve its pairing form at the root URL. Require the
        // actual workbench DOM; a stale cookie alone does not imply pairing.
        try { observed.evaluateJavascript("Boolean(document.getElementById('composer')&&!document.getElementById('pair-code'))", ready -> {
            if (!destroyed && resumed && loaded && web == observed && "true".equals(ready)) replyNotifications.onPageReady();
        }); } catch (RuntimeException ignored) { }
    }
    @Override protected void onResume() {
        super.onResume(); resumed = true;
        if (web != null) {
            if (!loadFailed && (loaded || pagePresented)) {
                presentationRecovery = false; presentationPending = true; errorPanel.setVisibility(View.GONE); coverFrame(web);
            }
            web.onResume(); presentRetainedPage();
        }
        updateNetwork(); queueResume(); if (updater != null) updater.onResume(); checkTaskNotifications();
    }
    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent); setIntent(intent);
        if (!readNotificationIntent(intent)) return;
        String target = notificationTarget;
        // The workbench is already open: loading the same page with only a new
        // fragment is a same-document navigation, which neither reloads the
        // page nor reports the page events that reveal the hidden WebView.
        // Hand the fixed target to the running page instead; it opens it once
        // it is in the foreground. Nothing is hidden and nothing reloads.
        if (target != null && web != null && !loadFailed && (loaded || pagePresented) && notificationWorkbench(web.getUrl())) {
            Uri parsed = Uri.parse(target);
            String path = parsed.getPath(), fragment = parsed.getEncodedFragment();
            if (UrlPolicy.isTrusted(target) && (path == null || path.isEmpty() || "/".equals(path) || "/index.html".equals(path))
                    && fragment != null && fragment.startsWith("notify=")) {
                notificationTarget = null;
                String hash = org.json.JSONObject.quote("#" + fragment);
                try {
                    web.evaluateJavascript("(function(h){try{history.replaceState(null,'',location.pathname+location.search+h);}catch(e){location.hash=h;}"
                            + "window.dispatchEvent(new Event('aimix:notification'));})(" + hash + ");", null);
                } catch (RuntimeException unavailable) { notificationTarget = target; openHome(); }
                return;
            }
        }
        openHome();
    }
    private boolean readNotificationIntent(Intent intent) {
        if (intent == null || !ReplyNotifications.ACTION_OPEN.equals(intent.getAction())) return false;
        // Only validated fixed-origin GET targets can come from notification
        // intents. No supplied Intent URL, script, command or text is loaded.
        String profile = intent.getStringExtra("profileId"), source = intent.getStringExtra("sourceId"), thread = intent.getStringExtra("threadId"), view = intent.getStringExtra("view");
        notificationTarget = view != null ? ReplyNotificationPolicy.view(view) : profile == null ? UrlPolicy.HOME : ReplyNotificationPolicy.target(profile, source, thread);
        return notificationTarget != null;
    }
    @Override protected void onActivityResult(int request, int result, Intent data) {
        if (request != REQUEST_FILE) { super.onActivityResult(request, result, data); return; }
        ValueCallback<Uri[]> callback = pendingFiles; pendingFiles = null;
        if (callback != null) callback.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(result, data));
    }
    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (request == ReplyNotifications.REQUEST_PERMISSION && replyNotifications != null) replyNotifications.permissionResult();
    }
    @Override protected void onPause() {
        resumed = false;
        WebView pausing = web;
        cancelFrameCapture(false);
        if (pausing != null && !loadFailed && !presentationRecovery && (loaded || pagePresented)) { presentationPending = true; coverFrame(pausing); }
        presentation.cancel();
        if (pausing != null && (loaded || pagePresented) && UrlPolicy.isTrusted(pausing.getUrl())) {
            boolean[] completed = { false };
            Runnable pauseView = () -> {
                if (completed[0]) return; completed[0] = true;
                if (!destroyed && !resumed && web == pausing) pausing.onPause();
                else if (!destroyed && resumed) queueResume();
                flushCookies();
            };
            // Let the page checkpoint drafts and close its read streams before
            // WebView processing is paused. A renderer failure cannot block the
            // Activity lifecycle, and a quick resume cannot leave it paused.
            main.postDelayed(pauseView, 600);
            try { pausing.evaluateJavascript(PAUSE, ignored -> {
                pauseView.run();
                // The 600ms native fallback may already have run before this
                // page finally processes PAUSE. Resume the same live page again
                // when needed; queueResume coalesces it with normal lifecycle work.
                if (!destroyed && resumed && web == pausing) queueResume();
            }); }
            catch (RuntimeException unavailable) { pauseView.run(); }
        } else { if (pausing != null) pausing.onPause(); flushCookies(); }
        super.onPause();
    }
    @Override public void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        if (web != null) web.getSettings().setTextZoom(Math.max(50, Math.min(300, Math.round(100 * configuration.fontScale))));
        brandTitle.setTextSize(18); connectionStatus.setTextSize(11); errorTitle.setTextSize(22); errorBody.setTextSize(15);
        root.requestApplyInsets();
        presentRetainedPage();
    }
    @Override public void onMultiWindowModeChanged(boolean inMultiWindowMode, Configuration configuration) {
        super.onMultiWindowModeChanged(inMultiWindowMode, configuration);
        if (web instanceof FrameWebView) ((FrameWebView) web).windowEnvironmentChanged();
    }
    @Override protected void onDestroy() {
        destroyed = true; presentation.cancel(); cancelFrameCapture(true); main.removeCallbacksAndMessages(null);
        if (originMigration != null) originMigration.destroy();
        if (pendingFiles != null) { pendingFiles.onReceiveValue(null); pendingFiles = null; }
        if (updater != null) updater.destroy();
        if (networkCallback != null && connectivity != null) try { connectivity.unregisterNetworkCallback(networkCallback); } catch (RuntimeException ignored) { }
        if (Build.VERSION.SDK_INT >= 33 && backCallback != null) Api33.unregister(this, backCallback);
        flushCookies(); cookieWriter.shutdown();
        if (web != null) { content.removeView(web); web.destroy(); web = null; }
        super.onDestroy();
    }

    private void showHelp() {
        String version = ""; String provider = "不可用";
        try { PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0); version = info.versionName; } catch (Exception ignored) { }
        try { PackageInfo info = WebView.getCurrentWebViewPackage(); if (info != null) provider = info.versionName; } catch (RuntimeException ignored) { }
        new AlertDialog.Builder(this).setTitle(getString(R.string.help_title) + " · " + version)
                .setMessage(getString(R.string.help_body) + "\n\n页面内核版本：" + provider)
                .setPositiveButton(android.R.string.ok, null).setNeutralButton(R.string.open_browser, (dialog, which) -> openExternal(UrlPolicy.HOME)).show();
    }

    private void showMenu(View anchor) {
        if (openMenu != null) openMenu.dismiss();
        PopupMenu menu = new PopupMenu(this, anchor); openMenu = menu;
        menu.getMenu().add(0, 1, 0, R.string.reload);
        menu.getMenu().add(0, 2, 1, R.string.home);
        menu.getMenu().add(0, 4, 2, getString(R.string.update_check_title) + (availableUpdate == null ? "" : " · " + availableUpdate));
        menu.getMenu().add(0, 5, 3, "任务通知" + (ReplyNotifications.enabled(this) ? " · 已开启" : " · 未开启"));
        menu.getMenu().add(0, 3, 4, R.string.help);
        menu.setOnMenuItemClickListener(item -> { if (item.getItemId() == 3) showHelp(); else if (item.getItemId() == 4) updater.check(true); else if (item.getItemId() == 5) replyNotifications.showSettings(); else openHome(); return true; });
        menu.setOnDismissListener(ignored -> { if (openMenu == menu) openMenu = null; });
        menu.show();
    }

    private static final class Api33 {
        static Object register(Activity activity, Runnable action) {
            android.window.OnBackInvokedCallback callback = action::run;
            activity.getOnBackInvokedDispatcher().registerOnBackInvokedCallback(android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, callback);
            return callback;
        }
        static void unregister(Activity activity, Object callback) { activity.getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback((android.window.OnBackInvokedCallback) callback); }
    }
}
