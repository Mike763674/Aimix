package com.aimix.mobile;

import android.content.Context;
import android.graphics.Canvas;
import android.os.Build;
import android.view.ViewTreeObserver;

public final class FrameWebViewTest {
    private static int checks;
    private static void check(boolean value, String label) { if (!value) throw new AssertionError(label); checks++; }
    private static FrameWebView view() { FrameWebView view = new FrameWebView(new Context()); view.onDraw(new Canvas(true)); view.flushPosts(); return view; }
    public static void main(String[] ignored) {
        Build.VERSION.SDK_INT = 29;
        FrameWebView view = view(); int[] shown = {0}; ViewTreeObserver tree = view.getViewTreeObserver();
        view.afterNextDraw(() -> shown[0]++); tree.commit();
        view.onDraw(new Canvas(true)); view.flushPosts();
        check(shown[0] == 0, "commit received before own draw cannot be upgraded by a later UI delivery");
        tree.commit(); view.flushPosts(); check(shown[0] == 1, "later same-window commit proves the observed draw");
        view.afterNextDraw(() -> shown[0]++); view.onDraw(new Canvas(false)); tree.commit(); view.flushPosts();
        check(shown[0] == 1, "software snapshot does not prove a hardware window frame");
        view.onDraw(new Canvas(true)); tree.commit(); view.flushPosts(); check(shown[0] == 2, "real hardware draw can satisfy that pending proof");
        view.afterNextDraw(() -> shown[0]++); view.onDraw(new Canvas(true)); tree.commit();
        view.onWindowFocusChanged(false); view.flushPosts(); check(shown[0] == 2, "focus loss invalidates a commit already queued for main-thread delivery");
        view.onWindowFocusChanged(true); view.flushPosts();
        view.afterNextDraw(() -> shown[0]++); view.onDraw(new Canvas(true)); tree.commit();
        view.parent.viewportWidth = 1200; view.parent.viewportHeight = 1000;
        view.onSizeChanged(1200, 1000, 1000, 2000); view.flushPosts(); check(shown[0] == 2, "resize invalidates an old queued delivery");
        view.afterNextDraw(() -> shown[0]++); view.onDraw(new Canvas(true)); tree.commit(); view.flushPosts(); check(shown[0] == 3, "fresh resized epoch is independently provable");
        tree.failRegister = true; tree.failUnregister = true; boolean rejected = false;
        try { view.afterNextDraw(() -> shown[0]++); } catch (LinkageError expected) { rejected = true; }
        check(rejected && shown[0] == 3, "unimplemented callback registration remains a safe failed attempt even if unregister also throws");
        tree.failRegister = false;
        WebViewPresentation.Cancel pending = view.afterNextDraw(() -> shown[0]++);
        pending.cancel(); pending.cancel(); view.onPause(); view.destroy(); view.flushPosts();
        check(shown[0] == 3, "cancel and destroy survive unsupported unregister without revealing");
        Build.VERSION.SDK_INT = 28; FrameWebView legacy = view(); int[] oldShown = {0};
        legacy.getViewTreeObserver().failRegister = true;
        legacy.afterNextDraw(() -> oldShown[0]++); legacy.onDraw(new Canvas(true)); legacy.flushPosts();
        check(oldShown[0] == 0, "legacy path never invokes unavailable commit API and keeps first draw covered");
        legacy.onDraw(new Canvas(true)); legacy.flushPosts(); check(oldShown[0] == 1, "legacy path reveals only after a second valid window draw");
        legacy.afterNextDraw(() -> oldShown[0]++); legacy.onDraw(new Canvas(true)); legacy.onWindowVisibilityChanged(8); legacy.onDraw(new Canvas(true)); legacy.flushPosts();
        check(oldShown[0] == 1, "hidden legacy window never supplies a frame");
        Build.VERSION.SDK_INT = 29; FrameWebView split = view(); boolean[] multiWindow = {false}; int[] splitShown = {0};
        split.allowVisibleUnfocusedWindow(() -> multiWindow[0]); split.onWindowFocusChanged(false); split.flushPosts();
        check(!split.windowReady(), "ordinary single-window resume waits for focus");
        multiWindow[0] = true; split.windowEnvironmentChanged(); split.flushPosts();
        check(split.windowReady(), "visible resumed split-screen window remains drawable without focus");
        split.afterNextDraw(() -> splitShown[0]++); split.onDraw(new Canvas(true)); split.getViewTreeObserver().commit(); split.flushPosts();
        check(splitShown[0] == 1, "unfocused multi-window still needs and accepts a fresh committed frame");
        split.afterNextDraw(() -> splitShown[0]++); split.onDraw(new Canvas(true)); split.getViewTreeObserver().commit();
        multiWindow[0] = false; split.windowEnvironmentChanged(); split.flushPosts();
        check(splitShown[0] == 1 && !split.windowReady(), "leaving multi-window invalidates queued proof until focus returns");
        split.allowVisibleUnfocusedWindow(() -> { throw new NoSuchMethodError("synthetic compatibility mode"); });
        check(!split.windowReady(), "missing compatibility multi-window API conservatively waits without crashing");
        FrameWebView sizing = view(); int[] sizedShown = {0};
        sizing.onSizeChanged(1, 1, 1000, 2000); sizing.flushPosts();
        check(sizing.windowReady() && !sizing.drawable(), "a 1x1 child is not drawable for the real viewport, but its visible window can run a bounded presentation attempt");
        sizing.afterNextDraw(() -> sizedShown[0]++); sizing.onDraw(new Canvas(true)); sizing.getViewTreeObserver().commit(); sizing.flushPosts();
        check(sizedShown[0] == 0, "committing the mismatched tiny surface cannot complete presentation");
        sizing.onSizeChanged(1000, 2000, 1, 1); sizing.flushPosts();
        check(sizing.drawable(), "restored real viewport can rearm without navigation");
        sizing.afterNextDraw(() -> sizedShown[0]++); sizing.onDraw(new Canvas(true)); sizing.getViewTreeObserver().commit(); sizing.flushPosts();
        check(sizedShown[0] == 1, "restored dimensions require their own draw and commit");
        sizing.parent.viewportWidth = 30; sizing.parent.viewportHeight = 40; sizing.onSizeChanged(30, 40, 1000, 2000); sizing.flushPosts();
        check(sizing.drawable(), "genuinely small parent viewport is supported without arbitrary pixel minimum");
        sizing.parent.laidOut = false; check(sizing.windowReady() && !sizing.drawable(), "unlaid-out parent cannot prove a frame but does not bypass the presentation deadline");
        System.out.println("Frame driver: " + checks + " checks passed");
    }
}
