package com.aimix.mobile;

/** Synthetic values only; no device CookieManager or private storage access. */
public final class OriginMigrationPolicyTest {
    private static int checks;
    private static void check(boolean condition) { if (!condition) throw new AssertionError("origin policy check " + (checks + 1)); checks++; }
    private static String token(char ch) { StringBuilder value = new StringBuilder(); for (int i = 0; i < 43; i++) value.append(ch); return value.toString(); }
    public static void main(String[] ignored) {
        String oldCookie = "__Host-aimix_device=" + token('A'), newCookie = "__Host-aimix_device=" + token('B');
        check("https://203.0.113.10:4443/".equals(UrlPolicy.HOME));
        check(UrlPolicy.isTrusted(UrlPolicy.HOME));
        check(UrlPolicy.isTrusted("https://203.0.113.10:4443/gateway/app-release"));
        check(!UrlPolicy.isTrusted("https://203.0.113.10/"));
        check(!UrlPolicy.isTrusted("https://203.0.113.10:443/"));
        check(!UrlPolicy.isTrusted("https://203.0.113.10:04443/"));
        check(!UrlPolicy.isExternalHttps("https://203.0.113.10:443/"));
        check(!UrlPolicy.isTrusted("https://203.0.113.10:33133/"));
        check("https://203.0.113.20:4443".equals(UrlPolicy.LEGACY_ORIGIN));
        check(!UrlPolicy.isTrusted(UrlPolicy.LEGACY_ORIGIN + "/"));
        check(!UrlPolicy.isExternalHttps(UrlPolicy.LEGACY_ORIGIN + "/"));
        check(!UrlPolicy.isExternalHttps("https://203.0.113.20:443/secret"));
        check(!UrlPolicy.isTrusted("https://user:pass@203.0.113.10:4443/"));
        check(!UrlPolicy.isTrusted("http://203.0.113.10:4443/"));
        check(UrlPolicy.isExternalHttps("https://example.com/"));
        check(!UrlPolicy.isTrusted(UrlPolicy.EARLIER_ORIGIN + "/"));
        check(!UrlPolicy.isExternalHttps(UrlPolicy.EARLIER_ORIGIN + "/"));
        check(!UrlPolicy.isExternalHttps(UrlPolicy.EARLIER_ORIGIN + ":443/secret"));
        check(!UrlPolicy.isTrusted("https://203.0.113.40/"));
        check(!UrlPolicy.isExternalHttps("https://203.0.113.40/"));
        check(!UrlPolicy.isTrusted("https://203.0.113.10.evil.invalid/"));
        check(java.util.Arrays.equals(OriginMigrationPolicy.legacyOrigins(false),
                new String[] { "https://203.0.113.20:4443", "https://203.0.113.30" }));
        check(java.util.Arrays.equals(OriginMigrationPolicy.legacyOrigins(true), new String[] { "https://203.0.113.20:4443" }));
        check(!OriginMigrationPolicy.PREFERENCE.equals(OriginMigrationPolicy.PREVIOUS_MIGRATION));
        // Devices that already moved to 203.0.113.20:4443 stored exactly this key.
        check("origin-migration-203-0-113-20-4443-v1".equals(OriginMigrationPolicy.PREVIOUS_MIGRATION));
        check("origin-migration-203-0-113-10-4443-v1".equals(OriginMigrationPolicy.PREFERENCE));
        check(UpdatePolicy.ORIGIN.equals(UrlPolicy.ORIGIN));
        check(UpdatePolicy.METADATA_URL.equals(UrlPolicy.ORIGIN + "/gateway/app-release"));
        check(ReplyNotificationPolicy.ENDPOINT.equals(UrlPolicy.ORIGIN + "/gateway/notifications"));
        check(OriginMigrationPolicy.preferredCookie(null, null) == null);
        check(oldCookie.equals(OriginMigrationPolicy.preferredCookie("unrelated=do-not-copy; " + oldCookie, null)));
        check(newCookie.equals(OriginMigrationPolicy.preferredCookie(oldCookie, newCookie)));
        check(OriginMigrationPolicy.preferredCookie(oldCookie + "; " + oldCookie, null) == null);
        check(OriginMigrationPolicy.preferredCookie("__Host-aimix_device=short", null) == null);
        check(OriginMigrationPolicy.preferredCookie("other=" + token('A'), null) == null);
        check(OriginMigrationPolicy.preferredCookie(oldCookie + "\r\nX-Injected: yes", null) == null);
        check(OriginMigrationPolicy.hasDeviceCookie(oldCookie));
        check(OriginMigrationPolicy.hasDeviceCookie("__Host-aimix_device="));
        check(!OriginMigrationPolicy.hasDeviceCookie("other=" + token('A')));
        check(!OriginMigrationPolicy.hasDeviceCookie(null));
        String set = OriginMigrationPolicy.cookieToSet(oldCookie);
        check(set.startsWith(oldCookie + "; Path=/;"));
        check(set.contains("Secure; HttpOnly; SameSite=Strict"));
        check(!set.contains("Domain="));
        check(!set.contains("unrelated"));
        boolean rejected = false; try { OriginMigrationPolicy.cookieToSet("other=" + token('A')); } catch (IllegalArgumentException expected) { rejected = true; } check(rejected);
        check(OriginMigrationPolicy.expireLegacyCookie().contains("Max-Age=0"));
        check(OriginMigrationPolicy.expireLegacyCookie().contains("Secure; HttpOnly; SameSite=Strict"));
        check(OriginMigrationPolicy.TIMEOUT_MS == 6000L);
        System.out.println(checks + " origin migration checks passed");
    }
}
