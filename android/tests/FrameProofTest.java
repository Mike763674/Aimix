package com.aimix.mobile;

public final class FrameProofTest {
    private static int checks;
    private static void check(boolean value, String label) { if (!value) throw new AssertionError(label); checks++; }
    public static void main(String[] ignored) {
        FrameProof hardware = new FrameProof(7, true);
        check(!hardware.ready(7, true), "a ready window alone is not a frame");
        hardware.committed(7, true); hardware.drew(7, true);
        check(!hardware.ready(7, true), "commit before this view's draw cannot prove the later draw");
        hardware.committed(7, true); check(hardware.ready(7, true), "draw then same-epoch commit is ready");
        check(!hardware.ready(8, true), "a resize retires the previous commit");
        check(!hardware.ready(7, false), "a hidden or unfocused window cannot reveal");
        hardware.cancel(); check(!hardware.ready(7, true), "posted delivery after pause is inert");
        FrameProof replaced = new FrameProof(9, true); replaced.drew(10, true); replaced.committed(9, true);
        check(!replaced.ready(9, true), "a mismatched draw cancels proof permanently");
        FrameProof lostFocus = new FrameProof(11, true); lostFocus.drew(11, false); lostFocus.committed(11, true);
        check(!lostFocus.ready(11, true), "regaining focus needs a new proof");
        FrameProof latest = new FrameProof(12, true); latest.drew(12, true); latest.committed(12, true);
        check(latest.ready(12, true), "a fresh window epoch can recover");
        FrameProof legacy = new FrameProof(13, false); legacy.committed(13, true);
        check(!legacy.ready(13, true), "legacy timer or callback cannot replace draws");
        legacy.drew(13, true); check(!legacy.ready(13, true), "legacy first draw remains covered");
        legacy.drew(13, true); check(legacy.ready(13, true), "legacy uses two current draws as a conservative fallback, not GPU proof");
        legacy.cancel(); check(!legacy.ready(13, true), "legacy queued delivery is also cancellable");
        Object view = new Object(); FrameSnapshotPolicy.Stamp stamp = new FrameSnapshotPolicy.Stamp(view, 4, 1200, 2400);
        check(stamp.matches(view, 4, 1200, 2400), "snapshot belongs to the same view, document and dimensions");
        check(!stamp.matches(new Object(), 4, 1200, 2400), "snapshot cannot cross a replaced renderer");
        check(!stamp.matches(view, 5, 1200, 2400), "snapshot cannot cross a navigation");
        check(!stamp.matches(view, 4, 2400, 1200), "snapshot cannot cross folded or rotated geometry");
        check(!stamp.matches(view, 4, 1200, 1), "keyboard or transient viewport sizes cannot reuse the image");
        for (int[] source : new int[][] {{ 1, 1 }, { 720, 1280 }, { 3184, 2232 }, { Integer.MAX_VALUE, 1 }, { Integer.MAX_VALUE, Integer.MAX_VALUE }}) {
            int[] target = FrameSnapshotPolicy.dimensions(source[0], source[1]);
            check(target[0] > 0 && target[1] > 0 && target[0] <= source[0] && target[1] <= source[1], "snapshot dimensions stay positive and never upscale");
            check((long) target[0] * target[1] * 4 * 2 <= 4 * 1024 * 1024, "cached plus in-flight images fit the total 4 MiB pixel budget");
        }
        boolean rejected = false; try { FrameSnapshotPolicy.dimensions(0, 100); } catch (IllegalArgumentException expected) { rejected = true; }
        check(rejected, "unmeasured content is not captured");
        System.out.println("Frame proof: " + checks + " checks passed");
    }
}
