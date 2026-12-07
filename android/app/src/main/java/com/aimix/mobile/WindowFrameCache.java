package com.aimix.mobile;

import android.graphics.Bitmap;
import android.graphics.Rect;
import android.os.Handler;
import android.view.PixelCopy;
import android.view.View;
import android.view.Window;
import android.widget.ImageView;
import java.util.function.BooleanSupplier;

/** One memory-only confirmed window image plus at most one bounded copy. */
final class WindowFrameCache {
    private Bitmap cached;
    private FrameSnapshotPolicy.Stamp stamp;
    private boolean copying;
    private long serial;

    void invalidatePending() { serial++; }
    void clear(ImageView cover) {
        serial++; cover.setImageDrawable(null);
        if (cached != null) { cached.recycle(); cached = null; } stamp = null;
    }
    private static int width(View viewport) { return viewport.getWidth() - viewport.getPaddingLeft() - viewport.getPaddingRight(); }
    private static int height(View viewport) { return viewport.getHeight() - viewport.getPaddingTop() - viewport.getPaddingBottom(); }
    void retainForViewport(ImageView cover, View view, View viewport, long document) {
        invalidatePending();
        if (cached != null && (stamp == null || !stamp.matches(view, document, width(viewport), height(viewport)))) clear(cover);
    }
    void cover(ImageView cover, View view, View viewport, long document) {
        // The cover fills the content viewport. A temporarily smaller child
        // does not invalidate a complete image of that unchanged viewport.
        boolean usable = cached != null && !cached.isRecycled() && stamp != null && stamp.matches(view, document, width(viewport), height(viewport));
        if (!usable && cached != null) clear(cover);
        cover.setImageBitmap(usable ? cached : null); cover.setVisibility(View.VISIBLE);
    }
    boolean copying() { return copying; }
    void capture(Window window, View view, View viewport, long document, Handler handler, BooleanSupplier current) {
        if (copying || !current.getAsBoolean() || width(viewport) <= 0 || height(viewport) <= 0 || view.getWidth() != width(viewport) || view.getHeight() != height(viewport)) return;
        final long request = ++serial;
        final FrameSnapshotPolicy.Stamp target = new FrameSnapshotPolicy.Stamp(view, document, width(viewport), height(viewport));
        final int[] dimensions = FrameSnapshotPolicy.dimensions(target.width, target.height);
        final Bitmap image;
        try { image = Bitmap.createBitmap(dimensions[0], dimensions[1], Bitmap.Config.ARGB_8888); }
        catch (RuntimeException | OutOfMemoryError unavailable) { return; }
        int[] location = new int[2]; view.getLocationInWindow(location);
        Rect source = new Rect(location[0], location[1], location[0] + target.width, location[1] + target.height);
        copying = true;
        try {
            PixelCopy.request(window, source, image, result -> {
                copying = false;
                if (result == PixelCopy.SUCCESS && request == serial && current.getAsBoolean() && target.matches(view, document, width(viewport), height(viewport)) && view.getWidth() == target.width && view.getHeight() == target.height) {
                    if (cached != null) cached.recycle(); cached = image; stamp = target;
                } else image.recycle();
            }, handler);
        } catch (RuntimeException | LinkageError unavailable) { copying = false; image.recycle(); }
    }
}
