package com.aimix.mobile;

import java.net.URI;
import java.net.URISyntaxException;

/** No credentials, alternate ports or local/native URL schemes enter WebView. */
public final class UrlPolicy {
    private static final String HOST = "203.0.113.10";
    // The previous home used the same dedicated port; the one before it used the default port.
    private static final String LEGACY_HOST = "203.0.113.20";
    private static final String EARLIER_HOST = "203.0.113.30";
    // Retired two moves ago. No longer migrated, but never treated as an ordinary external site.
    private static final String OLDEST_HOST = "203.0.113.40";
    private static final String AUTHORITY = HOST + ":4443";
    public static final String ORIGIN = "https://" + AUTHORITY;
    public static final String HOME = ORIGIN + "/";
    public static final String LEGACY_ORIGIN = "https://" + LEGACY_HOST + ":4443";
    public static final String EARLIER_ORIGIN = "https://" + EARLIER_HOST;

    private UrlPolicy() { }

    private static URI parseHttps(String value) {
        if (value == null || value.length() > 16384 || value.indexOf('\\') >= 0) return null;
        for (int index = 0; index < value.length(); index++) {
            if (Character.isISOControl(value.charAt(index)) || Character.isWhitespace(value.charAt(index))) return null;
        }
        try {
            URI uri = new URI(value);
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null
                    || uri.getHost().isEmpty() || uri.getRawUserInfo() != null) return null;
            return uri;
        } catch (URISyntaxException invalid) { return null; }
    }

    public static boolean isTrusted(String value) {
        URI uri = parseHttps(value);
        return uri != null && AUTHORITY.equals(uri.getRawAuthority());
    }

    public static boolean isExternalHttps(String value) {
        URI uri = parseHttps(value);
        return uri != null && !HOST.equalsIgnoreCase(uri.getHost()) && !LEGACY_HOST.equalsIgnoreCase(uri.getHost())
                && !EARLIER_HOST.equalsIgnoreCase(uri.getHost()) && !OLDEST_HOST.equalsIgnoreCase(uri.getHost());
    }

    public static boolean isHomeEntry(String value) {
        URI uri = parseHttps(value);
        if (uri == null || !isTrusted(value)) return false;
        String path = uri.getPath();
        return path == null || path.isEmpty() || "/".equals(path) || "/index.html".equals(path) || "/gateway/pair".equals(path);
    }
}
