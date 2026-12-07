package com.aimix.mobile;

import java.util.Locale;
import java.util.Set;

/** Pure validation rules shared by the network client and installer handoff. */
public final class UpdatePolicy {
    public static final String ORIGIN = UrlPolicy.ORIGIN;
    public static final String METADATA_URL = ORIGIN + "/gateway/app-release";
    public static final String DOWNLOAD_PATH = "/gateway/app-update.apk";
    public static final String APK_MIME = "application/vnd.android.package-archive";
    public static final String PACKAGE = "com.aimix.mobile";
    public static final long MAX_APK_BYTES = 50L * 1024L * 1024L;
    public static final long AUTO_CHECK_INTERVAL = 6L * 60L * 60L * 1000L;

    private UpdatePolicy() { }

    public static String deviceCookie(String header) {
        if (header == null || header.length() > 8192) return null;
        String token = null;
        int found = 0;
        for (String entry : header.split(";")) {
            int separator = entry.indexOf('=');
            if (separator < 0 || !"__Host-aimix_device".equals(entry.substring(0, separator).trim())) continue;
            found++;
            String value = entry.substring(separator + 1).trim();
            if (!value.matches("[A-Za-z0-9_-]{43}")) return null;
            token = value;
        }
        return found == 1 ? "__Host-aimix_device=" + token : null;
    }

    public static String hash(String value) {
        if (value == null || !value.matches("[A-Fa-f0-9]{64}")) throw new IllegalArgumentException("INVALID_RELEASE_HASH");
        return value.toLowerCase(Locale.ROOT);
    }

    public static final class Release {
        public final String versionName;
        public final long versionCode;
        public final long size;
        public final String sha256;
        public final String signingCertificateSha256;

        public Release(String packageName, String versionName, long versionCode, long size,
                       String sha256, String certificate, String downloadPath) {
            if (!PACKAGE.equals(packageName) || !DOWNLOAD_PATH.equals(downloadPath)
                    || versionName == null || !versionName.matches("[0-9A-Za-z][0-9A-Za-z._-]{0,39}")
                    || versionCode < 1 || versionCode > Integer.MAX_VALUE || size < 1024 || size > MAX_APK_BYTES) {
                throw new IllegalArgumentException("INVALID_RELEASE_METADATA");
            }
            this.versionName = versionName;
            this.versionCode = versionCode;
            this.size = size;
            this.sha256 = hash(sha256);
            this.signingCertificateSha256 = hash(certificate);
        }
    }

    public static void verifyInstalledIdentity(Release release, long installedVersion, Set<String> installedSigners) {
        if (release.versionCode <= installedVersion) throw new IllegalArgumentException("UPDATE_NOT_NEWER");
        if (installedSigners == null || installedSigners.size() != 1 || !installedSigners.contains(release.signingCertificateSha256)) {
            throw new IllegalArgumentException("UPDATE_SIGNER_MISMATCH");
        }
    }

    public static void verifyArchive(Release release, long installedVersion, String archivePackage,
                                     long archiveVersion, long actualSize, String actualHash,
                                     Set<String> installedSigners, Set<String> archiveSigners) {
        verifyInstalledIdentity(release, installedVersion, installedSigners);
        if (!PACKAGE.equals(archivePackage) || archiveVersion != release.versionCode) throw new IllegalArgumentException("UPDATE_PACKAGE_MISMATCH");
        if (actualSize != release.size || !release.sha256.equals(hash(actualHash))) throw new IllegalArgumentException("UPDATE_FILE_MISMATCH");
        if (!installedSigners.equals(archiveSigners)) throw new IllegalArgumentException("UPDATE_SIGNER_MISMATCH");
    }
}
