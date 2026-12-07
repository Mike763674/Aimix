package com.aimix.mobile;

import java.util.Arrays;
import java.util.Collections;
import java.util.HashSet;

public final class UpdatePolicyTest {
    private static int checks;
    private static String repeat(char value, int count) { char[] text = new char[count]; Arrays.fill(text, value); return new String(text); }
    private static void check(boolean condition) { checks++; if (!condition) throw new AssertionError("Update policy check failed"); }
    private static void rejects(Runnable test) { checks++; try { test.run(); } catch (IllegalArgumentException expected) { return; } throw new AssertionError("Unsafe update accepted"); }
    private static UpdatePolicy.Release release(String pkg, long code, long size, String digest, String signer, String path) {
        return new UpdatePolicy.Release(pkg, "0.13.0", code, size, digest, signer, path);
    }
    public static void main(String[] args) {
        String token = repeat('A', 43), hash = repeat('a', 64), other = repeat('b', 64);
        String credential = "__Host-aimix_device=" + token;
        check(credential.equals(UpdatePolicy.deviceCookie("unrelated=private; " + credential)));
        check(UpdatePolicy.deviceCookie(credential + "; " + credential) == null);
        check(UpdatePolicy.deviceCookie("__Host-aimix_device=" + repeat('A', 42)) == null);
        check(UpdatePolicy.deviceCookie("__Host-aimix_device=" + token + "\r\nInjected: true") == null);
        check(UpdatePolicy.deviceCookie(repeat('x', 8193)) == null);
        check(UpdatePolicy.deviceCookie("__Host-other=" + token) == null);
        check(UpdatePolicy.deviceCookie(null) == null);
        UpdatePolicy.Release valid = release(UpdatePolicy.PACKAGE, 13, 4096, hash.toUpperCase(), hash, UpdatePolicy.DOWNLOAD_PATH);
        check(valid.sha256.equals(hash));
        rejects(() -> release("com.other.app", 13, 4096, hash, hash, UpdatePolicy.DOWNLOAD_PATH));
        rejects(() -> release(UpdatePolicy.PACKAGE, 13, 4096, hash, hash, "https://outside.invalid/app.apk"));
        rejects(() -> release(UpdatePolicy.PACKAGE, 13, 4096, hash, hash, UpdatePolicy.DOWNLOAD_PATH + "?token=secret"));
        rejects(() -> release(UpdatePolicy.PACKAGE, 0, 4096, hash, hash, UpdatePolicy.DOWNLOAD_PATH));
        rejects(() -> release(UpdatePolicy.PACKAGE, Long.MAX_VALUE, 4096, hash, hash, UpdatePolicy.DOWNLOAD_PATH));
        rejects(() -> release(UpdatePolicy.PACKAGE, 13, 0, hash, hash, UpdatePolicy.DOWNLOAD_PATH));
        rejects(() -> release(UpdatePolicy.PACKAGE, 13, UpdatePolicy.MAX_APK_BYTES + 1, hash, hash, UpdatePolicy.DOWNLOAD_PATH));
        rejects(() -> release(UpdatePolicy.PACKAGE, 13, 4096, repeat('g', 64), hash, UpdatePolicy.DOWNLOAD_PATH));
        UpdatePolicy.verifyInstalledIdentity(valid, 12, Collections.singleton(hash)); checks++;
        rejects(() -> UpdatePolicy.verifyInstalledIdentity(valid, 13, Collections.singleton(hash)));
        rejects(() -> UpdatePolicy.verifyInstalledIdentity(valid, 12, Collections.singleton(other)));
        rejects(() -> UpdatePolicy.verifyInstalledIdentity(valid, 12, new HashSet<>(Arrays.asList(hash, other))));
        UpdatePolicy.verifyArchive(valid, 12, UpdatePolicy.PACKAGE, 13, 4096, hash, Collections.singleton(hash), Collections.singleton(hash)); checks++;
        rejects(() -> UpdatePolicy.verifyArchive(valid, 12, "com.other.app", 13, 4096, hash, Collections.singleton(hash), Collections.singleton(hash)));
        rejects(() -> UpdatePolicy.verifyArchive(valid, 12, UpdatePolicy.PACKAGE, 14, 4096, hash, Collections.singleton(hash), Collections.singleton(hash)));
        rejects(() -> UpdatePolicy.verifyArchive(valid, 12, UpdatePolicy.PACKAGE, 13, 4095, hash, Collections.singleton(hash), Collections.singleton(hash)));
        rejects(() -> UpdatePolicy.verifyArchive(valid, 12, UpdatePolicy.PACKAGE, 13, 4096, other, Collections.singleton(hash), Collections.singleton(hash)));
        rejects(() -> UpdatePolicy.verifyArchive(valid, 12, UpdatePolicy.PACKAGE, 13, 4096, hash, Collections.singleton(hash), Collections.singleton(other)));
        System.out.println("UpdatePolicy: " + checks + " checks passed");
    }
}
