package com.aimix.mobile;

import java.util.ArrayList;
import java.util.List;

/** Drives the production asynchronous presentation controller without Android or a network. */
public final class WebViewPresentationTest {
    private static int checks;
    private static void check(boolean value, String label) { if (!value) throw new AssertionError(label); checks++; }
    private static final class Clock implements WebViewPresentation.Scheduler {
        long now;
        final List<Task> tasks = new ArrayList<>();
        final class Task implements WebViewPresentation.Cancel {
            final long at; final Runnable run; boolean cancelled, ran;
            Task(long at, Runnable run) { this.at = at; this.run = run; }
            public void cancel() { cancelled = true; }
        }
        public WebViewPresentation.Cancel after(long delay, Runnable action) { Task task = new Task(now + delay, action); tasks.add(task); return task; }
        void advance(long target) {
            while (true) {
                Task next = null;
                for (Task task : tasks) if (!task.cancelled && !task.ran && task.at <= target && (next == null || task.at < next.at)) next = task;
                if (next == null) break;
                now = next.at; next.ran = true; next.run.run();
            }
            now = target;
        }
        int pending() { int count = 0; for (Task task : tasks) if (!task.cancelled && !task.ran) count++; return count; }
    }
    private static final class Page {
        boolean foreground = true, alive = true, failed, drawable = true, covered, raster, visible;
        long navigation;
        final Object pageState = new Object();
        final String draft = "unchanged draft\nsecond line";
        int reveals, fallbacks, errors;
    }
    private static final class Host implements WebViewPresentation.Host {
        final Page page; final long navigation;
        boolean captured, originalRaster, throwVisual, throwPrepare;
        int prepares, restores;
        final List<WebViewPresentation.Decision> css = new ArrayList<>();
        final List<Runnable> visuals = new ArrayList<>();
        final List<Draw> draws = new ArrayList<>();
        final class Draw implements WebViewPresentation.Cancel {
            final Runnable callback; boolean cancelled;
            Draw(Runnable callback) { this.callback = callback; }
            public void cancel() { cancelled = true; }
            void fire() { if (!cancelled) callback.run(); }
        }
        Host(Page page) { this.page = page; navigation = page.navigation; }
        public boolean current() { return page.foreground && page.alive && !page.failed && navigation == page.navigation; }
        public boolean drawable() { return page.drawable; }
        public void cover() { page.covered = true; }
        public void prepare() {
            prepares++;
            if (!captured) { captured = true; originalRaster = page.raster; }
            page.raster = true; page.visible = true;
            if (throwPrepare) throw new IllegalStateException("synthetic raster preparation failure");
        }
        public void checkDarkCanvas(WebViewPresentation.Decision decision) { css.add(decision); }
        public void visualState(long id, Runnable ready) { if (throwVisual) throw new IllegalStateException("synthetic unavailable visual callback"); visuals.add(ready); }
        public WebViewPresentation.Cancel afterDraw(Runnable ready) { Draw draw = new Draw(ready); draws.add(draw); return draw; }
        public void restoreRasterSetting() { restores++; if (captured) page.raster = originalRaster; }
        public void reveal(boolean fallback) { page.covered = false; page.visible = true; page.reveals++; if (fallback) page.fallbacks++; }
        public void fail() { page.covered = false; page.visible = false; page.errors++; }
    }
    public static void main(String[] ignored) {
        {
            Clock clock = new Clock(); Page page = new Page(); Host host = new Host(page); Object original = page.pageState;
            WebViewPresentation gate = new WebViewPresentation(clock); gate.present(host, true, false);
            check(page.covered && page.visible && page.raster, "retained page remains attached under cover");
            check(host.visuals.size() == 1 && host.css.isEmpty(), "warm presentation does not wait for JS or networking");
            host.visuals.get(0).run(); check(page.covered && page.reveals == 0, "visual ready alone does not uncover before draw");
            host.draws.get(0).fire(); check(!page.covered && page.reveals == 1 && page.fallbacks == 0, "first actual draw reveals immediately");
            check(clock.now == 0 && clock.pending() == 0, "no mandatory cover duration and no late timer");
            check(!page.raster && page.pageState == original && page.draft.equals("unchanged draft\nsecond line"), "raster setting restored and page state retained");
            clock.advance(5000); host.visuals.get(0).run(); check(page.reveals == 1, "late callbacks are inert after reveal");
        }
        {
            Clock clock = new Clock(); Page page = new Page(); Host host = new Host(page); WebViewPresentation gate = new WebViewPresentation(clock);
            gate.present(host, true, false); clock.advance(WebViewPresentation.RETRY_MS);
            check(host.visuals.size() == 2 && page.covered, "one retry asks for a fresh renderer state");
            host.visuals.get(1).run(); host.draws.get(0).fire();
            check(page.reveals == 1 && page.fallbacks == 0 && !page.raster, "retry can settle without waiting for deadline");
            host.visuals.get(0).run(); check(page.reveals == 1, "older visual request cannot reveal twice");
        }
        {
            Clock clock = new Clock(); Page page = new Page(); Host host = new Host(page); WebViewPresentation gate = new WebViewPresentation(clock);
            gate.present(host, true, false); clock.advance(WebViewPresentation.WARM_DEADLINE_MS);
            check(!page.covered && page.reveals == 0 && page.fallbacks == 0 && page.errors == 1, "lost warm callbacks show recovery instead of an unproved page");
            check(!page.raster && !gate.active() && clock.pending() == 0, "warm fallback releases all owned state");
            for (Runnable callback : host.visuals) callback.run(); check(page.reveals == 0, "timeout retires all visual requests");
            Object retained = page.pageState; long navigation = page.navigation;
            Host retry = new Host(page); gate.present(retry, true, false); retry.visuals.get(0).run(); retry.draws.get(0).fire();
            check(page.reveals == 1 && page.pageState == retained && page.navigation == navigation && page.draft.equals("unchanged draft\nsecond line"), "recovery retries presentation of the same page and draft without navigation");
        }
        for (boolean warm : new boolean[] { false, true }) {
            Clock clock = new Clock(); Page page = new Page(); Host host = new Host(page); WebViewPresentation gate = new WebViewPresentation(clock);
            gate.present(host, warm, false); host.visuals.get(0).run();
            clock.advance(warm ? WebViewPresentation.WARM_DEADLINE_MS : WebViewPresentation.COLD_DEADLINE_MS);
            check(!page.covered && host.draws.get(0).cancelled, "missing draw is bounded even after visual confirmation");
            check(page.fallbacks == 0 && page.errors == 1 && page.reveals == 0, "missing draw never reveals either a warm or cold surface");
            int reveals = page.reveals; host.draws.get(0).callback.run(); check(page.reveals == reveals, "late draw cannot change a settled timeout");
        }
        {
            // onPageFinished may set loaded=true before the first compositor
            // callback. It is still a cold page after pause and resume.
            Clock clock = new Clock(); Page page = new Page(); WebViewPresentation gate = new WebViewPresentation(clock);
            Host first = new Host(page); gate.present(first, false, true); first.css.get(0).accept(true);
            page.foreground = false; gate.cancel(); page.covered = true;
            page.foreground = true; Host resumed = new Host(page); gate.present(resumed, false, true);
            first.visuals.get(0).run(); check(page.covered && resumed.visuals.isEmpty(), "old cold callback cannot uncover a resumed attempt");
            resumed.css.get(0).accept(true); clock.advance(WebViewPresentation.WARM_DEADLINE_MS);
            check(page.covered && page.errors == 0 && page.reveals == 0, "cold resume receives the wider deadline even though the document is loaded");
            clock.advance(WebViewPresentation.COLD_DEADLINE_MS);
            check(page.reveals == 0 && page.errors == 1 && !page.covered && !page.visible, "loaded-but-never-shown cannot use warm fail-open");
            check(!page.raster && clock.pending() == 0, "cold timeout leaves native retry unobscured");
        }
        {
            Clock clock = new Clock(); Page page = new Page(); Host host = new Host(page); WebViewPresentation gate = new WebViewPresentation(clock);
            gate.present(host, false, true); clock.advance(WebViewPresentation.WARM_DEADLINE_MS);
            check(page.covered && page.errors == 0, "slow cold CSS is not rejected at the warm deadline");
            clock.advance(WebViewPresentation.COLD_DEADLINE_MS);
            check(host.css.size() == 2 && page.errors == 1, "lost CSS callback is also bounded");
            for (WebViewPresentation.Decision callback : host.css) callback.accept(true);
            check(page.reveals == 0 && host.visuals.isEmpty(), "late CSS cannot overwrite native error");
            page.failed = false; page.navigation++; Host retry = new Host(page); long retryStarted = clock.now; gate.present(retry, false, true);
            retry.css.get(0).accept(true); retry.visuals.get(0).run(); retry.draws.get(0).fire();
            check(page.reveals == 1 && !page.covered, "explicit new navigation can recover after a failed first frame");
            check(clock.now == retryStarted, "a successful cold frame never waits for its five-second safety deadline");
        }
        {
            Clock clock = new Clock(); Page page = new Page(); Host host = new Host(page); WebViewPresentation gate = new WebViewPresentation(clock);
            gate.present(host, false, true); host.css.get(0).accept(false);
            check(page.errors == 1 && page.reveals == 0 && clock.pending() == 0, "nonblack cold document uses native error without a wait");
        }
        {
            Clock clock = new Clock(); Page page = new Page(); WebViewPresentation gate = new WebViewPresentation(clock);
            Host a = new Host(page); gate.present(a, true, false); a.visuals.get(0).run();
            page.foreground = false; gate.cancel(); page.covered = true;
            page.foreground = true; Host b = new Host(page); gate.present(b, true, false);
            a.draws.get(0).callback.run(); check(page.covered && page.reveals == 0, "queued old draw cannot uncover a new resume");
            b.visuals.get(0).run(); page.foreground = false; gate.cancel(); b.draws.get(0).callback.run();
            check(page.covered && page.reveals == 0 && !page.raster, "rapid second pause cancels the second draw");
            page.foreground = true; Host c = new Host(page); gate.present(c, true, false); c.visuals.get(0).run(); c.draws.get(0).fire();
            check(page.reveals == 1 && !page.covered && !page.raster, "latest resume alone can reveal");
        }
        {
            Clock clock = new Clock(); Page page = new Page(); WebViewPresentation gate = new WebViewPresentation(clock);
            Host old = new Host(page); gate.present(old, true, false); old.visuals.get(0).run();
            page.navigation++; gate.cancel(); Host next = new Host(page); gate.present(next, false, true);
            old.draws.get(0).callback.run(); check(page.covered && page.reveals == 0, "navigation generation rejects an old document draw");
            next.css.get(0).accept(true); next.visuals.get(0).run(); next.draws.get(0).fire();
            check(page.reveals == 1 && page.fallbacks == 0, "new cold document needs its own CSS and frame proof");
        }
        {
            Clock clock = new Clock(); Page page = new Page(); WebViewPresentation gate = new WebViewPresentation(clock);
            Host portrait = new Host(page); gate.present(portrait, true, false); portrait.visuals.get(0).run();
            Host landscape = new Host(page); gate.present(landscape, true, false);
            portrait.draws.get(0).callback.run(); check(page.covered && page.reveals == 0, "same-document rotation invalidates the older draw attempt");
            landscape.visuals.get(0).run(); landscape.draws.get(0).fire();
            check(page.reveals == 1 && page.navigation == 0 && !page.raster, "rotation redraws without changing document identity");
        }
        {
            Clock clock = new Clock(); Page page = new Page(); Host host = new Host(page); WebViewPresentation gate = new WebViewPresentation(clock);
            page.drawable = false; gate.present(host, false, false);
            check(host.visuals.isEmpty() && page.covered, "no visual request before attach and layout");
            page.drawable = true; host.draws.get(0).fire(); check(host.visuals.size() == 1, "layout draw enables visual-state request");
            host.visuals.get(0).run(); host.draws.get(1).fire(); check(page.reveals == 1, "attached cold view is shown after confirmed draw");
        }
        {
            Clock clock = new Clock(); Page page = new Page(); Host host = new Host(page); WebViewPresentation gate = new WebViewPresentation(clock);
            page.drawable = false; gate.present(host, false, false); clock.advance(WebViewPresentation.COLD_DEADLINE_MS);
            check(page.errors == 1 && !page.covered && host.visuals.isEmpty(), "missing layout cannot strand the loading cover");
        }
        {
            Clock clock = new Clock(); Page page = new Page(); Host host = new Host(page); WebViewPresentation gate = new WebViewPresentation(clock);
            Object original = page.pageState; page.drawable = false;
            gate.present(host, true, false); clock.advance(WebViewPresentation.WARM_DEADLINE_MS);
            check(page.errors == 1 && page.reveals == 0 && !page.covered && !gate.active(), "visible warm window with persistently mismatched layout reaches bounded recovery instead of revealing or covering forever");
            check(host.prepares == 2 && host.visuals.isEmpty() && clock.pending() == 0, "mismatched warm layout still gets preparation retry and a deadline");
            page.drawable = true; Host recovered = new Host(page); gate.present(recovered, true, false);
            host.draws.get(0).callback.run(); check(page.covered && page.reveals == 0, "late old layout callback cannot reveal the new attempt");
            recovered.visuals.get(0).run(); recovered.draws.get(0).fire();
            check(page.reveals == 1 && page.pageState == original && page.navigation == 0, "corrected viewport needs a fresh successful attempt and preserves the same document");
        }
        {
            Clock clock = new Clock(); Page a = new Page(), b = new Page(); b.raster = true;
            WebViewPresentation first = new WebViewPresentation(clock), second = new WebViewPresentation(clock);
            Host ah = new Host(a), bh = new Host(b); first.present(ah, true, false); second.present(bh, true, false);
            first.cancel(); check(!a.raster && b.raster && b.covered, "one Activity restores only its own view setting");
            bh.visuals.get(0).run(); bh.draws.get(0).fire(); check(b.raster && b.reveals == 1, "preexisting preraster=true is retained");
        }
        {
            Clock clock = new Clock(); Page page = new Page(); Host host = new Host(page); WebViewPresentation gate = new WebViewPresentation(clock);
            gate.present(host, true, false); page.alive = false; page.covered = false; host.visuals.get(0).run();
            check(page.reveals == 0 && !gate.active() && clock.pending() == 0, "renderer replacement retires old presentation without covering its error");
            Page replacement = new Page(); Host fresh = new Host(replacement); gate.present(fresh, false, true);
            host.visuals.get(0).run(); check(replacement.covered && replacement.reveals == 0, "retired view cannot reveal its replacement");
            fresh.css.get(0).accept(true); fresh.visuals.get(0).run(); fresh.draws.get(0).fire();
            check(replacement.reveals == 1, "new renderer has an independent cold path");
        }
        for (boolean warm : new boolean[] { false, true }) {
            Clock clock = new Clock(); Page page = new Page(); Host host = new Host(page); host.throwVisual = true;
            WebViewPresentation gate = new WebViewPresentation(clock); gate.present(host, warm, false);
            check(!page.covered && !page.raster && clock.pending() == 0, "visual API exception is bounded");
            check(page.fallbacks == 0 && page.errors == 1 && page.reveals == 0, "visual API exception cannot fabricate warm frame evidence");
        }
        {
            Clock clock = new Clock(); Page page = new Page(); Host host = new Host(page); host.throwPrepare = true;
            WebViewPresentation gate = new WebViewPresentation(clock); gate.present(host, true, false);
            check(!page.raster && !page.covered && page.fallbacks == 0 && page.errors == 1, "partially applied raster preparation is restored without exposing an unproved surface");
        }
        System.out.println("Presentation: " + checks + " state checks passed");
    }
}
