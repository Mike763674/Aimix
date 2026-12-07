package com.aimix.mobile;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.Uri;
import android.os.Build;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.security.MessageDigest;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;

/** Only verified update files inside this app's private cache are exposed. */
final class UpdateFiles {
    private static final String PREFS = "aimix_verified_update";
    private static final long GRANT_LIFETIME = 2L * 60L * 60L * 1000L;
    private static final long STALE_PART_AGE = 60L * 60L * 1000L;

    private UpdateFiles() { }

    static File directory(Context context) throws IOException {
        File cache = context.getCacheDir().getCanonicalFile();
        File directory = new File(cache, "updates");
        if ((!directory.isDirectory() && !directory.mkdirs()) || !directory.getCanonicalFile().equals(directory)) {
            throw new IOException("UPDATE_CACHE_UNAVAILABLE");
        }
        return directory;
    }

    static File temporary(Context context) throws IOException {
        return new File(directory(context), "download-" + UUID.randomUUID().toString() + ".part");
    }

    static void sweepStale(Context context) {
        try {
            File dir = directory(context);
            File[] children = dir.listFiles();
            if (children == null) return;
            SharedPreferences preferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
            String activeToken = preferences.getString("token", "");
            long expires = preferences.getLong("expiresAt", 0), now = System.currentTimeMillis();
            boolean activeValid = activeToken != null && activeToken.matches("[a-f0-9]{32}")
                    && expires > now && expires - now <= GRANT_LIFETIME;
            for (File child : children) {
                if (!child.isFile() || !child.getCanonicalFile().equals(child)) continue;
                String name = child.getName();
                if (name.startsWith("download-") && name.endsWith(".part")) {
                    if (now - child.lastModified() > STALE_PART_AGE) child.delete();
                } else if (name.startsWith("install-") && name.endsWith(".apk")) {
                    if (!activeValid || !("install-" + activeToken + ".apk").equals(name)) child.delete();
                }
            }
        } catch (Exception ignored) { }
    }

    static boolean isGrantValid(Context context, Uri uri) {
        try { resolve(context, uri, false); return true; }
        catch (Exception invalid) { return false; }
    }

    static String hex(byte[] bytes) {
        StringBuilder result = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) result.append(String.format(java.util.Locale.ROOT, "%02x", value & 255));
        return result.toString();
    }

    static String sha256(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (FileInputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[65536]; int count;
            while ((count = input.read(buffer)) != -1) digest.update(buffer, 0, count);
        }
        return hex(digest.digest());
    }

    static int signatureFlags() {
        return Build.VERSION.SDK_INT >= 28 ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
    }

    static long version(PackageInfo info) {
        return Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode;
    }

    static Set<String> signers(PackageInfo info) throws Exception {
        Signature[] signatures = Build.VERSION.SDK_INT >= 28
                ? (info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners()) : info.signatures;
        Set<String> result = new HashSet<>();
        if (signatures != null) for (Signature signature : signatures) result.add(hex(MessageDigest.getInstance("SHA-256").digest(signature.toByteArray())));
        if (result.isEmpty()) throw new IOException("UPDATE_SIGNER_MISSING");
        return result;
    }

    static PackageInfo installed(Context context) throws PackageManager.NameNotFoundException {
        return context.getPackageManager().getPackageInfo(context.getPackageName(), signatureFlags());
    }

    static void verify(Context context, File file, UpdatePolicy.Release release) throws Exception {
        File directory = directory(context);
        if (!file.isFile() || !file.getCanonicalFile().getParentFile().equals(directory) || file.length() != release.size) {
            throw new IOException("UPDATE_FILE_MISMATCH");
        }
        PackageInfo current = installed(context);
        PackageInfo archive = context.getPackageManager().getPackageArchiveInfo(file.getAbsolutePath(), signatureFlags());
        if (archive == null) throw new IOException("UPDATE_PACKAGE_INVALID");
        UpdatePolicy.verifyArchive(release, version(current), archive.packageName, version(archive), file.length(), sha256(file), signers(current), signers(archive));
    }

    static Uri stage(Context context, File source, UpdatePolicy.Release release) throws Exception {
        verify(context, source, release);
        String token = UUID.randomUUID().toString().replace("-", "");
        File output = new File(directory(context), "install-" + token + ".apk");
        if (!source.renameTo(output)) throw new IOException("UPDATE_CACHE_UNAVAILABLE");
        SharedPreferences preferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        String previous = preferences.getString("token", null);
        if (!preferences.edit().putString("token", token).putLong("expiresAt", System.currentTimeMillis() + GRANT_LIFETIME)
                .putLong("size", release.size).putString("sha256", release.sha256).putString("version", release.versionName).commit()) {
            output.delete(); throw new IOException("UPDATE_CACHE_UNAVAILABLE");
        }
        if (previous != null && previous.matches("[a-f0-9]{32}")) {
            context.revokeUriPermission(uri(context, previous), android.content.Intent.FLAG_GRANT_READ_URI_PERMISSION);
            File old = new File(directory(context), "install-" + previous + ".apk");
            if (old.getCanonicalFile().equals(old)) old.delete();
        }
        return uri(context, token);
    }

    private static Uri uri(Context context, String token) {
        return new Uri.Builder().scheme("content").authority(context.getPackageName() + ".updates").appendPath("apk").appendPath(token).build();
    }

    static File resolve(Context context, Uri uri, boolean verifyHash) throws Exception {
        if (uri == null || !"content".equals(uri.getScheme()) || !(context.getPackageName() + ".updates").equals(uri.getAuthority())
                || uri.getQuery() != null || uri.getFragment() != null || uri.getPathSegments().size() != 2
                || !"apk".equals(uri.getPathSegments().get(0)) || !uri.getPathSegments().get(1).matches("[a-f0-9]{32}")) {
            throw new IOException("UPDATE_URI_REJECTED");
        }
        String token = uri.getPathSegments().get(1);
        SharedPreferences preferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        long expires = preferences.getLong("expiresAt", 0), now = System.currentTimeMillis();
        if (!token.equals(preferences.getString("token", "")) || expires <= now || expires - now > GRANT_LIFETIME) throw new IOException("UPDATE_URI_EXPIRED");
        File file = new File(directory(context), "install-" + token + ".apk");
        if (!file.getCanonicalFile().equals(file) || !file.isFile() || file.length() != preferences.getLong("size", -1)) throw new IOException("UPDATE_FILE_MISMATCH");
        if (verifyHash && !sha256(file).equals(preferences.getString("sha256", ""))) throw new IOException("UPDATE_FILE_MISMATCH");
        return file;
    }

    static String displayName(Context context) {
        String version = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString("version", "update");
        return "AImix-" + (version.matches("[0-9A-Za-z._-]{1,40}") ? version : "update") + ".apk";
    }
}
