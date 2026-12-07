package com.aimix.mobile;

/** Local-only migration rules. No credential is logged or stored in preferences. */
final class OriginMigrationPolicy {
    static final String PREFERENCE = "origin-migration-203-0-113-10-4443-v1";
    // Launches that attempted the migration without completing it.
    static final String ATTEMPTS = PREFERENCE + "-attempts";
    static final int MAX_ATTEMPTS = 3;
    // Exactly the key that 0.21.13 – 0.21.20 stored once they had moved to 203.0.113.20:4443.
    static final String PREVIOUS_MIGRATION = "origin-migration-203-0-113-20-4443-v1";
    static final long TIMEOUT_MS = 6000L;
    private static final String COOKIE = "__Host-aimix_device";
    private OriginMigrationPolicy() { }

    static String[] legacyOrigins(boolean earlierMigrationCompleted) {
        // The oldest store is retained as a backup after migration. Reading it a
        // second time could bring back drafts the user later cleared.
        return earlierMigrationCompleted ? new String[] { UrlPolicy.LEGACY_ORIGIN }
                : new String[] { UrlPolicy.LEGACY_ORIGIN, UrlPolicy.EARLIER_ORIGIN };
    }

    static String preferredCookie(String legacyHeader, String currentHeader) {
        String current = UpdatePolicy.deviceCookie(currentHeader);
        return current != null ? current : UpdatePolicy.deviceCookie(legacyHeader);
    }

    static String cookieToSet(String cookie) {
        if (cookie == null || !cookie.equals(UpdatePolicy.deviceCookie(cookie))) throw new IllegalArgumentException("INVALID_DEVICE_COOKIE");
        return cookie + "; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=34560000";
    }

    static String expireLegacyCookie() {
        return COOKIE + "=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0";
    }

    static boolean hasDeviceCookie(String header) {
        if (header == null || header.isEmpty()) return false;
        if (header.length() > 8192) return true;
        for (String entry : header.split(";")) {
            int split = entry.indexOf('=');
            if (split >= 0 && COOKIE.equals(entry.substring(0, split).trim())) return true;
        }
        return false;
    }
}
