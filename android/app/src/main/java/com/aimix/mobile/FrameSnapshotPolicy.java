package com.aimix.mobile;

/** Pixel storage is at most 2 MiB per image; cached + in-flight <= 4 MiB. */
final class FrameSnapshotPolicy {
    static final int MAX_PIXELS = 512 * 1024;
    static int[] dimensions(int width, int height) {
        if (width <= 0 || height <= 0) throw new IllegalArgumentException("No drawable dimensions");
        double scale = Math.min(1d, Math.sqrt((double) MAX_PIXELS / ((long) width * height)));
        int w = Math.max(1, (int) Math.floor(width * scale)), h = Math.max(1, (int) Math.floor(height * scale));
        if ((long) w * h > MAX_PIXELS) { if (w >= h) w = Math.max(1, MAX_PIXELS / h); else h = Math.max(1, MAX_PIXELS / w); }
        return new int[] { w, h };
    }
    static final class Stamp {
        final Object view; final long document; final int width, height;
        Stamp(Object view, long document, int width, int height) { this.view = view; this.document = document; this.width = width; this.height = height; }
        boolean matches(Object view, long document, int width, int height) { return this.view == view && this.document == document && this.width == width && this.height == height && width > 0 && height > 0; }
    }
}
