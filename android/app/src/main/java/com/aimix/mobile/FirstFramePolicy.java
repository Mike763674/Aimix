package com.aimix.mobile;

import java.net.URI;
import java.net.URISyntaxException;

/** Navigation tokens for the asynchronous CSS and compositor callbacks. */
final class FirstFramePolicy {
    private long generation;
    private boolean failed = true;

    long begin() { generation++; failed = false; return generation; }
    void fail() { generation++; failed = true; }
    long generation() { return generation; }

    boolean current(long expected, String callbackUrl, String currentUrl) {
        return !failed && expected == generation && UrlPolicy.isTrusted(callbackUrl) && UrlPolicy.isTrusted(currentUrl)
                && sameDocument(callbackUrl, currentUrl);
    }

    private static boolean sameDocument(String left, String right) {
        // Pairing codes and notification targets are removed with replaceState.
        // Preserve the exact path/query while ignoring that fragment change.
        try { return new URI(left.split("#", 2)[0]).equals(new URI(right.split("#", 2)[0])); }
        catch (URISyntaxException invalid) { return false; }
    }
}
