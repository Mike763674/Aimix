package com.aimix.mobile;

/** Bounded presentation of one retained WebView; never navigates or edits page state. */
final class WebViewPresentation {
    static final long RETRY_MS = 400L;
    static final long WARM_DEADLINE_MS = 1600L;
    static final long COLD_DEADLINE_MS = 5000L;
    interface Cancel { void cancel(); }
    interface Scheduler { Cancel after(long delayMillis, Runnable task); }
    interface Decision { void accept(boolean ready); }
    interface Host {
        boolean current();
        boolean drawable();
        void cover();
        void prepare();
        void checkDarkCanvas(Decision decision);
        void visualState(long requestId, Runnable ready);
        Cancel afterDraw(Runnable ready);
        void restoreRasterSetting();
        void reveal(boolean retainedFallback);
        void fail();
    }
    private static final class Attempt {
        final Host host;
        final long id;
        final boolean retained;
        boolean darkReady, visualReady;
        Cancel retry, deadline, draw, layout;
        Attempt(Host host, long id, boolean retained, boolean checkDark) {
            this.host = host; this.id = id; this.retained = retained; this.darkReady = !checkDark;
        }
    }
    private final Scheduler scheduler;
    private long nextId;
    private Attempt active;

    WebViewPresentation(Scheduler scheduler) { this.scheduler = scheduler; }

    boolean active() { return active != null && current(active); }

    void present(Host host, boolean alreadyPresented, boolean checkDark) {
        cancel();
        Attempt attempt = new Attempt(host, ++nextId, alreadyPresented, checkDark); active = attempt;
        if (!current(attempt)) return;
        try {
            host.cover(); host.prepare();
            attempt.retry = scheduler.after(RETRY_MS, () -> {
                if (!current(attempt)) return;
                try { host.prepare(); advance(attempt); } catch (RuntimeException | LinkageError unavailable) { unavailable(attempt); }
            });
            attempt.deadline = scheduler.after(attempt.retained ? WARM_DEADLINE_MS : COLD_DEADLINE_MS, () -> unavailable(attempt));
            advance(attempt);
        } catch (RuntimeException | LinkageError unavailable) { unavailable(attempt); }
    }

    private boolean current(Attempt attempt) {
        if (active != attempt) return false;
        boolean valid;
        try { valid = attempt.host.current(); } catch (RuntimeException unavailable) { valid = false; }
        if (!valid) cancel();
        return valid;
    }

    private void advance(Attempt attempt) {
        if (!current(attempt)) return;
        if (!attempt.darkReady) {
            attempt.host.checkDarkCanvas(ready -> {
                if (!current(attempt) || attempt.darkReady) return;
                if (!ready) { settle(attempt, false, false); return; }
                attempt.darkReady = true;
                try { advance(attempt); } catch (RuntimeException | LinkageError unavailable) { unavailable(attempt); }
            });
            return;
        }
        if (!attempt.host.drawable()) {
            if (attempt.layout == null) {
                Cancel waiting = attempt.host.afterDraw(() -> {
                    if (!current(attempt)) return;
                    attempt.layout = null;
                    try { advance(attempt); } catch (RuntimeException | LinkageError unavailable) { unavailable(attempt); }
                });
                if (active == attempt) attempt.layout = waiting; else waiting.cancel();
            }
            return;
        }
        if (attempt.visualReady) { waitForDraw(attempt); return; }
        attempt.host.visualState(attempt.id, () -> {
            if (!current(attempt)) return;
            attempt.visualReady = true;
            try { waitForDraw(attempt); } catch (RuntimeException | LinkageError unavailable) { unavailable(attempt); }
        });
    }

    private void waitForDraw(Attempt attempt) {
        if (!current(attempt) || attempt.draw != null) return;
        Cancel waiting = attempt.host.afterDraw(() -> settle(attempt, true, false));
        if (active == attempt) attempt.draw = waiting; else waiting.cancel();
    }

    private void unavailable(Attempt attempt) {
        if (!current(attempt)) return;
        // A previously displayed document is not proof that its new surface
        // contains a frame. Keep that document and offer a presentation retry.
        settle(attempt, false, false);
    }

    private void settle(Attempt attempt, boolean reveal, boolean fallback) {
        if (!current(attempt)) return;
        active = null; cleanup(attempt);
        if (reveal) attempt.host.reveal(fallback); else attempt.host.fail();
    }

    void cancel() {
        Attempt previous = active; active = null;
        if (previous != null) cleanup(previous);
    }

    private static void cancel(Cancel task) { if (task != null) task.cancel(); }
    private static void cleanup(Attempt attempt) {
        cancel(attempt.retry); cancel(attempt.deadline); cancel(attempt.draw); cancel(attempt.layout);
        try { attempt.host.restoreRasterSetting(); } catch (RuntimeException | LinkageError unavailable) { /* A retired provider cannot affect another view. */ }
    }
}
