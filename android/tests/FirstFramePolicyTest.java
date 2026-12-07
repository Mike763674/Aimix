package com.aimix.mobile;

/** Pure callback-token contract; real Android rendering is a separate check. */
public final class FirstFramePolicyTest {
    private static int checks;
    private static void check(boolean value) { if (!value) throw new AssertionError("check " + (checks + 1)); checks++; }
    public static void main(String[] ignored) {
        String home = UrlPolicy.HOME, pair = home + "gateway/pair";
        FirstFramePolicy gate = new FirstFramePolicy();
        check(!gate.current(gate.generation(), home, home));
        long first = gate.begin();
        check(gate.current(first, home, home));
        long second = gate.begin();
        check(!gate.current(first, home, home));
        check(gate.current(second, pair + "#pair=synthetic", pair));
        check(gate.current(second, home + "#notify=codex", home));
        check(!gate.current(second, home, pair));
        check(!gate.current(second, pair + "?view=a", pair + "?view=b"));
        check(!gate.current(second, "http://203.0.113.40/", home));
        check(!gate.current(second, "https://other.invalid/", home));
        check(!gate.current(second, home, null));
        check(!gate.current(second, "https://user:password@203.0.113.40/", home));
        // A TLS/resource/renderer error invalidates both queued CSS and visual
        // callbacks, including a late callback for the exact same URL.
        gate.fail();
        check(!gate.current(second, pair, pair));
        check(!gate.current(gate.generation(), pair, pair));
        long retry = gate.begin();
        check(gate.current(retry, pair, pair));
        check(!gate.current(second, pair, pair));
        // A warm presentation attempt does not change the document identity.
        long beforeResume = gate.generation();
        check(gate.current(beforeResume, pair, pair));
        check(gate.generation() == beforeResume);
        System.out.println(checks + " navigation checks passed");
    }
}
