package com.aimix.mobile;

/** One window/geometry epoch's draw evidence. Timers never create evidence. */
final class FrameProof {
    private final long epoch;
    private final boolean hardwareCommit;
    private int draws;
    private boolean committed, cancelled;

    FrameProof(long epoch, boolean hardwareCommit) { this.epoch = epoch; this.hardwareCommit = hardwareCommit; }
    synchronized void cancel() { cancelled = true; }
    synchronized boolean current(long observedEpoch, boolean drawable) { return !cancelled && drawable && observedEpoch == epoch; }
    synchronized void drew(long observedEpoch, boolean drawable) { if (current(observedEpoch, drawable)) draws++; else cancel(); }
    synchronized void committed(long observedEpoch, boolean drawable) {
        // A commit queued before this view's draw cannot satisfy a later draw.
        if (current(observedEpoch, drawable) && draws > 0) committed = true;
    }
    synchronized boolean ready(long observedEpoch, boolean drawable) {
        // Legacy Android has no frame-commit API. It still needs visual-state
        // confirmation (owned by the caller) plus two valid draws, never time.
        return current(observedEpoch, drawable) && (hardwareCommit ? committed && draws > 0 : draws >= 2);
    }
}
