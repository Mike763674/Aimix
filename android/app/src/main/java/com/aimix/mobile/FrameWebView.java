package com.aimix.mobile;

import android.content.Context;
import android.graphics.Canvas;
import android.os.Build;
import android.view.View;
import android.view.ViewTreeObserver;
import android.webkit.WebView;
import java.util.ArrayList;
import java.util.function.BooleanSupplier;

/** Draw evidence belongs to this view and this exact window/geometry epoch. */
final class FrameWebView extends WebView {
    private final ArrayList<DrawRequest> waiting = new ArrayList<>();
    private long epoch;
    private Runnable changed, drew, geometryChanged;
    private boolean changeQueued;
    private int windowX, windowY;
    private final int[] windowLocation = new int[2];
    private boolean positionKnown;
    private BooleanSupplier visibleUnfocusedWindow = () -> false;
    private final Runnable notifyChange = () -> { changeQueued = false; if (changed != null) changed.run(); };

    FrameWebView(Context context) { super(context); }
    void observe(Runnable changed, Runnable drew, Runnable geometryChanged) { this.changed = changed; this.drew = drew; this.geometryChanged = geometryChanged; }
    void allowVisibleUnfocusedWindow(BooleanSupplier allowed) { visibleUnfocusedWindow = allowed; }
    void windowEnvironmentChanged() { stateChanged(false); }
    long frameEpoch() { return epoch; }
    private boolean usableFocus() {
        if (hasWindowFocus()) return true;
        try { return visibleUnfocusedWindow != null && visibleUnfocusedWindow.getAsBoolean(); }
        catch (RuntimeException | LinkageError unavailable) { return false; }
    }
    private boolean matchesContentViewport() {
        // MainActivity installs this view MATCH_PARENT in its content frame.
        // A transient child size (for example 1x1 during reparent/resize) is
        // not evidence for the real viewport, even if it can draw and commit.
        if (!isLaidOut() || !(getParent() instanceof View)) return false;
        View viewport = (View) getParent();
        return viewport.isLaidOut() && getWidth() == viewport.getWidth() - viewport.getPaddingLeft() - viewport.getPaddingRight() &&
                getHeight() == viewport.getHeight() - viewport.getPaddingTop() - viewport.getPaddingBottom();
    }
    boolean windowReady() { return isAttachedToWindow() && getWindowVisibility() == View.VISIBLE && usableFocus(); }
    boolean drawable() { return windowReady() && isShown() && getWidth() > 0 && getHeight() > 0 && matchesContentViewport(); }
    boolean hasCommitApi() { return Build.VERSION.SDK_INT >= 29 && isHardwareAccelerated(); }

    private final class DrawRequest implements WebViewPresentation.Cancel {
        final FrameProof proof;
        final boolean hardwareCanvas = isHardwareAccelerated(), hardware = Build.VERSION.SDK_INT >= 29 && hardwareCanvas;
        final Runnable delivery, commit;
        ViewTreeObserver observer;
        boolean cancelled;
        DrawRequest(Runnable ready) {
            final long requestedEpoch = epoch; proof = new FrameProof(requestedEpoch, hardware);
            delivery = () -> {
                if (cancelled) return;
                if (!proof.current(epoch, drawable())) { cancel(); return; }
                if (proof.ready(epoch, drawable())) { cancel(); ready.run(); }
                else {
                    try { if (hardware) registerCommit(); postInvalidateOnAnimation(); }
                    catch (RuntimeException | LinkageError unavailable) { cancel(); }
                }
            };
            commit = () -> { proof.committed(requestedEpoch, true); post(delivery); };
        }
        void registerCommit() {
            if (cancelled || !hardware) return;
            observer = getViewTreeObserver();
            if (!observer.isAlive()) throw new IllegalStateException("View tree retired");
            Api29.register(observer, commit);
        }
        @Override public void cancel() {
            if (cancelled) return; cancelled = true; proof.cancel(); waiting.remove(this); removeCallbacks(delivery);
            try { if (hardware && observer != null && observer.isAlive()) Api29.unregister(observer, commit); }
            catch (RuntimeException | LinkageError unavailable) { /* A queued callback still checks this cancelled proof. */ }
        }
    }
    WebViewPresentation.Cancel afterNextDraw(Runnable ready) {
        DrawRequest request = new DrawRequest(ready); waiting.add(request);
        try { request.registerCommit(); invalidate(); return request; }
        catch (RuntimeException | LinkageError unavailable) { request.cancel(); throw unavailable; }
    }
    @Override protected void onDraw(Canvas canvas) {
        getLocationInWindow(windowLocation);
        if (!positionKnown || windowX != windowLocation[0] || windowY != windowLocation[1]) {
            positionKnown = true; windowX = windowLocation[0]; windowY = windowLocation[1]; stateChanged(true);
        }
        super.onDraw(canvas);
        if (drew != null) drew.run();
        if (waiting.isEmpty()) return;
        for (DrawRequest request : new ArrayList<>(waiting)) {
            if (!request.proof.current(epoch, drawable())) { request.cancel(); continue; }
            // Software snapshots of a hardware-backed view are not window draws.
            if (canvas.isHardwareAccelerated() != request.hardwareCanvas) continue;
            request.proof.drew(epoch, drawable());
            if (!request.hardware) {
                if (request.proof.ready(epoch, drawable())) post(request.delivery);
                else postInvalidateOnAnimation();
            }
        }
    }
    private void stateChanged(boolean geometry) {
        epoch++;
        // View's constructor may invoke an override before our fields exist.
        if (waiting != null) for (DrawRequest request : new ArrayList<>(waiting)) request.cancel();
        if (geometry && geometryChanged != null) geometryChanged.run();
        if (changed != null && !changeQueued) { changeQueued = true; post(notifyChange); }
    }
    @Override protected void onSizeChanged(int w, int h, int oldw, int oldh) { super.onSizeChanged(w, h, oldw, oldh); if (w != oldw || h != oldh) stateChanged(true); }
    @Override protected void onLayout(boolean changed, int left, int top, int right, int bottom) { super.onLayout(changed, left, top, right, bottom); if (changed) stateChanged(true); }
    @Override protected void onWindowVisibilityChanged(int visibility) { super.onWindowVisibilityChanged(visibility); stateChanged(false); }
    @Override public void onWindowFocusChanged(boolean focused) { super.onWindowFocusChanged(focused); stateChanged(false); }
    @Override protected void onAttachedToWindow() { super.onAttachedToWindow(); stateChanged(true); }
    @Override protected void onDetachedFromWindow() { stateChanged(true); super.onDetachedFromWindow(); }
    @Override public void destroy() { changed = null; drew = null; geometryChanged = null; removeCallbacks(notifyChange); stateChanged(true); super.destroy(); }

    private static final class Api29 {
        static void register(ViewTreeObserver observer, Runnable callback) { observer.registerFrameCommitCallback(callback); }
        static void unregister(ViewTreeObserver observer, Runnable callback) { observer.unregisterFrameCommitCallback(callback); }
    }
}
