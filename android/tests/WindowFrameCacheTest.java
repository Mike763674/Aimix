package com.aimix.mobile;

import android.graphics.Bitmap;
import android.os.Handler;
import android.view.PixelCopy;
import android.view.View;
import android.view.Window;
import android.widget.ImageView;
import java.util.concurrent.atomic.AtomicBoolean;

public final class WindowFrameCacheTest {
    private static int checks;
    private static void check(boolean value, String label) { if (!value) throw new AssertionError(label); checks++; }
    public static void main(String[] ignored) {
        WindowFrameCache cache = new WindowFrameCache(); Window window = new Window(); Handler handler = new Handler();
        View view = new View(), viewport = new View(); view.width = viewport.width = 3184; view.height = viewport.height = 2232; ImageView cover = new ImageView();
        AtomicBoolean current = new AtomicBoolean(false);
        cache.capture(window, view, viewport, 1, handler, current::get);
        check(PixelCopy.requests == 0 && Bitmap.liveBytes == 0, "no copy before caller's committed, uncovered window proof");
        current.set(true); cache.capture(window, view, viewport, 1, handler, current::get);
        for (int draw = 0; draw < 100; draw++) cache.capture(window, view, viewport, 1, handler, current::get);
        check(PixelCopy.requests == 1 && cache.copying(), "continuous draw requests cannot create concurrent copies");
        PixelCopy.complete(PixelCopy.SUCCESS); cache.cover(cover, view, viewport, 1); Bitmap first = cover.image;
        check(first != null && !first.isRecycled() && cover.visibility == View.VISIBLE, "first completed copy supplies a read-only cover");
        cover.setVisibility(View.GONE); cover.setImageDrawable(null);
        cache.capture(window, view, viewport, 1, handler, current::get);
        for (int draw = 0; draw < 100; draw++) cache.capture(window, view, viewport, 1, handler, current::get);
        cache.cover(cover, view, viewport, 1);
        check(cover.image == first && !first.isRecycled(), "last valid frame survives continuous drawing while replacement is in flight");
        check(Bitmap.peakBytes <= 4 * 1024 * 1024, "cached plus in-flight pixels stay within total 4 MiB budget");
        current.set(false); PixelCopy.complete(PixelCopy.SUCCESS);
        check(!cache.copying() && !first.isRecycled() && cover.image == first, "late copy after pause or cover cannot replace the retained image");
        cover.setVisibility(View.GONE); cover.setImageDrawable(null); current.set(true);
        cache.capture(window, view, viewport, 1, handler, current::get); PixelCopy.complete(PixelCopy.SUCCESS); cache.cover(cover, view, viewport, 1);
        Bitmap second = cover.image;
        check(second != null && second != first && first.isRecycled(), "new successful complete window copy atomically replaces the earlier image");
        cover.setVisibility(View.GONE); cover.setImageDrawable(null);
        cache.capture(window, view, viewport, 1, handler, current::get);
        view.width = 1; view.height = 1;
        cache.retainForViewport(cover, view, viewport, 1); cache.cover(cover, view, viewport, 1);
        check(cover.image == second && !second.isRecycled(), "temporary 1x1 child retains a complete image of the unchanged content viewport");
        PixelCopy.complete(PixelCopy.SUCCESS);
        check(cover.image == second && !second.isRecycled() && !cache.copying(), "late copy from a retired child geometry cannot replace the retained viewport image");
        int beforeMismatchCopy = PixelCopy.requests; cover.setVisibility(View.GONE); cover.setImageDrawable(null);
        cache.capture(window, view, viewport, 1, handler, current::get);
        check(PixelCopy.requests == beforeMismatchCopy && PixelCopy.pending == null, "mismatched child cannot be captured as the full content viewport");
        view.width = viewport.width; view.height = viewport.height; cache.cover(cover, view, viewport, 1);
        check(cover.image == second, "restored child can still use the same read-only viewport cover");
        int completedRequests = PixelCopy.requests;
        check(!cache.copying() && PixelCopy.pending == null && PixelCopy.requests == completedRequests, "copy completion itself schedules no recurring capture");
        cover.setVisibility(View.GONE); cover.setImageDrawable(null);
        cache.capture(window, view, viewport, 1, handler, current::get); cache.clear(cover);
        check(second.isRecycled() && cover.image == null && cache.copying(), "navigation clears cache while retaining one owned in-flight allocation");
        cache.capture(window, view, viewport, 2, handler, current::get);
        check(PixelCopy.requests == completedRequests + 1, "new document cannot allocate a second in-flight copy");
        PixelCopy.complete(PixelCopy.SUCCESS); cache.cover(cover, view, viewport, 2);
        check(cover.image == null && Bitmap.liveBytes == 0, "late result from retired document is discarded and released");
        cover.setVisibility(View.GONE); cache.capture(window, view, viewport, 2, handler, current::get); PixelCopy.complete(PixelCopy.SUCCESS);
        view.width = 1; view.height = 1; viewport.height = 1300;
        cache.retainForViewport(cover, view, viewport, 2); cache.cover(cover, view, viewport, 2);
        check(cover.image == null && Bitmap.liveBytes == 0, "real parent viewport resize clears the old image even while the child stays 1x1");
        view.width = viewport.width; view.height = viewport.height;
        cover.setVisibility(View.GONE); cache.capture(window, view, viewport, 2, handler, current::get); PixelCopy.complete(1);
        cache.cover(cover, view, viewport, 2); check(cover.image == null && Bitmap.liveBytes == 0, "failed PixelCopy does not pretend a valid image exists");
        cover.setVisibility(View.GONE); PixelCopy.throwRequest = true; cache.capture(window, view, viewport, 2, handler, current::get);
        check(!cache.copying() && Bitmap.liveBytes == 0, "unsupported copy API releases allocated pixels safely");
        System.out.println("Frame cache: " + checks + " checks passed");
    }
}
