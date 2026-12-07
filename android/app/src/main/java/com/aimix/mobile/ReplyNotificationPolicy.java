package com.aimix.mobile;

import java.util.Locale;
import java.util.regex.Pattern;

/** Small, platform-free protocol policy; notifications never accept arbitrary URLs or text. */
final class ReplyNotificationPolicy {
    static final String ENDPOINT = UrlPolicy.ORIGIN + "/gateway/notifications";
    static final int MAX_LINE = 4096;
    static final int MAX_FRAME = 8192;
    private static final Pattern UUID = Pattern.compile("[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}");
    private static final Pattern CLAUDE_SOURCE = Pattern.compile("(?:claude-xx|claude-line02)(?:--[a-f0-9]{24})?");
    private static final Pattern CURSOR = Pattern.compile("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(0|[1-9][0-9]{0,15})");
    private ReplyNotificationPolicy() { }

    static boolean account(String id) { return "codex".equals(id) || "claude-xx".equals(id) || "claude-line02".equals(id); }
    static boolean profile(String id) { return account(id); }
    static boolean kind(String kind) { return "completed".equals(kind) || "question".equals(kind) || "alert".equals(kind); }
    // Alerts carry only a fixed code and account; their text and target are fixed here.
    static boolean alert(String code, String profile) {
        if ("certificate-renewal".equals(code)) return "system".equals(profile);
        if ("quota-reset".equals(code)) return account(profile);
        return false;
    }
    static String alertTitle(String code, String profile) {
        if (!alert(code, profile)) return null;
        return "certificate-renewal".equals(code) ? "AImix 证书即将到期" : label(profile) + " 额度已重置";
    }
    static String alertText(String code, long hours) {
        if ("certificate-renewal".equals(code)) return hours >= 0 && hours <= 10000 ? "剩余约 " + hours + " 小时，自动续期还没有成功，点按查看系统状态" : "自动续期还没有成功，点按查看系统状态";
        return "quota-reset".equals(code) ? "点按查看额度总览" : null;
    }
    static String view(String view) {
        return "system".equals(view) || "quota".equals(view) ? UrlPolicy.HOME + "#notify=" + view : null;
    }
    static String alertView(String code) { return "certificate-renewal".equals(code) ? "system" : "quota-reset".equals(code) ? "quota" : null; }
    static boolean uuid(String id) { return id != null && UUID.matcher(id).matches(); }
    static boolean cursor(String id) { return id != null && id.length() <= 160 && CURSOR.matcher(id).matches() && Long.parseLong(id.substring(37)) <= 9007199254740991L; }
    static String epoch(String id) { return cursor(id) ? id.substring(0, 36).toLowerCase(Locale.ROOT) : ""; }
    static long sequence(String id) { return cursor(id) ? Long.parseLong(id.substring(37)) : -1; }
    static boolean newer(String previous, String next) {
        return cursor(previous) && cursor(next) && epoch(previous).equals(epoch(next)) && sequence(next) > sequence(previous);
    }
    static boolean replyIdentity(String profile, String source, String thread) {
        if (!profile(profile)) return false;
        if ("codex".equals(profile)) return uuid(thread) && ("codex-" + thread).equals(source);
        return source != null && CLAUDE_SOURCE.matcher(source).matches()
                && (profile.equals(source) || source.startsWith(profile + "--")) && (thread == null || thread.isEmpty());
    }
    static String label(String id) {
        if ("codex".equals(id)) return "Codex";
        if ("claude-xx".equals(id)) return "XX 专线";
        if ("claude-line02".equals(id)) return "专线 02";
        return null;
    }
    static String target(String profile, String thread) {
        return target(profile, null, thread);
    }
    static String target(String profile, String source, String thread) {
        if (!profile(profile)) return null;
        // Old saved notification intents had no source. Preserve those fixed
        // account/thread targets; a supplied window source must match its account.
        if (source == null || source.isEmpty()) {
            if ("codex".equals(profile) && (thread == null || thread.isEmpty())) return UrlPolicy.HOME + "#notify=codex";
            source = "codex".equals(profile) ? "codex-" + thread : profile;
        }
        if (!replyIdentity(profile, source, thread)) return null;
        return UrlPolicy.HOME + "#notify=" + profile + ("codex".equals(profile) ? "&thread=" + thread.toLowerCase(Locale.ROOT)
                : source.equals(profile) ? "" : "&source=" + source);
    }
    static long backoff(int failures) { return Math.min(300000L, 3000L << Math.min(7, Math.max(0, failures - 1))); }

    // What the service does once a stream worker has ended. seenStart is the
    // newest start request that worker had seen when it last read the settings
    // it acted on; latestStart is the newest one the service has received.
    static final int STREAM_IGNORE = 0, STREAM_RESTART = 1, STREAM_STOP = 2;
    static int afterStream(boolean current, boolean destroyed, int seenStart, int latestStart, boolean wanted) {
        // A newer worker already serves the service, or the service is going away.
        if (!current || destroyed) return STREAM_IGNORE;
        // A request that arrived after the worker's last look (pairing again,
        // switching the reminders back on, granting the permission) is not
        // answered by that worker's decision to give up: it gets a new stream.
        if (seenStart != latestStart && wanted) return STREAM_RESTART;
        return STREAM_STOP;
    }
}
