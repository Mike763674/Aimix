package com.aimix.mobile;

import java.io.StringReader;
import java.util.ArrayList;
import java.util.List;

public final class ReplyNotificationPolicyTest {
    private static int checks;
    private static final String EPOCH = "11111111-2222-3333-4444-555555555555";
    private static void check(boolean value) { if (!value) throw new AssertionError("check " + (checks + 1)); checks++; }
    private static void rejects(String value) throws Exception {
        boolean rejected = false;
        try { ReplyEventStream.read(new StringReader(value), (event, id, data) -> true); }
        catch (java.io.IOException expected) { rejected = true; }
        check(rejected);
    }
    public static void main(String[] args) throws Exception {
        check(ReplyNotificationPolicy.profile("codex"));
        check(!ReplyNotificationPolicy.profile("pal-cli-lab"));
        check(ReplyNotificationPolicy.profile("claude-xx"));
        check(!ReplyNotificationPolicy.profile("lab-claude"));
        check(!ReplyNotificationPolicy.profile("https://attacker.invalid"));
        check(ReplyNotificationPolicy.kind("completed"));
        check(ReplyNotificationPolicy.kind("question"));
        check(!ReplyNotificationPolicy.kind("reply"));
        check(!ReplyNotificationPolicy.kind("progress"));
        check(!ReplyNotificationPolicy.kind(null));
        check(ReplyNotificationPolicy.kind("alert"));
        check(ReplyNotificationPolicy.alert("certificate-renewal", "system"));
        check(!ReplyNotificationPolicy.alert("certificate-renewal", "codex"));
        check(ReplyNotificationPolicy.alert("quota-reset", "claude-xx"));
        check(!ReplyNotificationPolicy.alert("quota-reset", "system"));
        check(!ReplyNotificationPolicy.alert("https://attacker.invalid", "system"));
        check(!ReplyNotificationPolicy.alert(null, null));
        check("XX 专线 额度已重置".equals(ReplyNotificationPolicy.alertTitle("quota-reset", "claude-xx")));
        check(ReplyNotificationPolicy.alertTitle("quota-reset", "lab-claude") == null);
        check(ReplyNotificationPolicy.alertText("certificate-renewal", 30).contains("30 小时"));
        check(ReplyNotificationPolicy.alertText("unknown", 1) == null);
        check((UrlPolicy.HOME + "#notify=system").equals(ReplyNotificationPolicy.view("system")));
        check((UrlPolicy.HOME + "#notify=quota").equals(ReplyNotificationPolicy.view(ReplyNotificationPolicy.alertView("quota-reset"))));
        check(ReplyNotificationPolicy.view("javascript:alert(1)") == null);
        check(ReplyNotificationPolicy.view(null) == null);
        check(ReplyNotificationPolicy.cursor(EPOCH + ":0"));
        check(!ReplyNotificationPolicy.cursor(EPOCH + ":1\nCookie: bad"));
        check(!ReplyNotificationPolicy.cursor(EPOCH + ":-1"));
        check(!ReplyNotificationPolicy.cursor("old:1"));
        check(!ReplyNotificationPolicy.cursor(EPOCH + ":01"));
        check(ReplyNotificationPolicy.cursor(EPOCH + ":9007199254740991"));
        check(!ReplyNotificationPolicy.cursor(EPOCH + ":9007199254740992"));
        check(ReplyNotificationPolicy.newer(EPOCH + ":2", EPOCH + ":3"));
        check(!ReplyNotificationPolicy.newer(EPOCH + ":2", EPOCH + ":2"));
        check(!ReplyNotificationPolicy.newer(EPOCH + ":2", EPOCH + ":1"));
        check(!ReplyNotificationPolicy.newer(EPOCH + ":2", "11111111-2222-3333-4444-666666666666:3"));
        check(ReplyNotificationPolicy.replyIdentity("codex", "codex-" + EPOCH, EPOCH));
        check(!ReplyNotificationPolicy.replyIdentity("codex", "pal-cli-lab", EPOCH));
        check(!ReplyNotificationPolicy.replyIdentity("codex", "codex-" + EPOCH, null));
        check(!ReplyNotificationPolicy.replyIdentity("pal-cli-lab", "pal-cli-lab", null));
        check(!ReplyNotificationPolicy.replyIdentity("pal-cli-lab", "claude-xx", null));
        check(ReplyNotificationPolicy.target("codex", EPOCH).equals(UrlPolicy.HOME + "#notify=codex&thread=" + EPOCH));
        check(ReplyNotificationPolicy.target("pal-cli-lab", null) == null);
        check(ReplyNotificationPolicy.target("codex", "bad&thread=evil") == null);
        check(ReplyNotificationPolicy.target("unknown", null) == null);
        check(ReplyNotificationPolicy.target("pal-cli-lab", EPOCH) == null);
        String xxWindow = "claude-xx--0123456789abcdef01234567";
        String secondWindow = "claude-xx--fedcba9876543210fedcba98";
        String palWindow = "pal-cli-lab--0123456789abcdef01234567";
        check(ReplyNotificationPolicy.replyIdentity("claude-xx", xxWindow, null));
        check(!ReplyNotificationPolicy.replyIdentity("pal-cli-lab", palWindow, ""));
        check(!ReplyNotificationPolicy.replyIdentity("pal-cli-lab", xxWindow, null));
        check(!ReplyNotificationPolicy.replyIdentity("claude-xx", palWindow, null));
        check(!ReplyNotificationPolicy.replyIdentity(xxWindow, xxWindow, null));
        check(!ReplyNotificationPolicy.replyIdentity("claude-xx", "claude-xx--01234567", null));
        check(!ReplyNotificationPolicy.replyIdentity("claude-xx", xxWindow.toUpperCase(java.util.Locale.ROOT), null));
        check(!ReplyNotificationPolicy.replyIdentity("claude-xx", xxWindow + "0", null));
        check(!ReplyNotificationPolicy.replyIdentity("claude-xx", "https://attacker.invalid", null));
        check(!ReplyNotificationPolicy.replyIdentity("claude-xx", xxWindow, EPOCH));
        check(ReplyNotificationPolicy.target("claude-xx", xxWindow, null).equals(UrlPolicy.HOME + "#notify=claude-xx&source=" + xxWindow));
        check(!ReplyNotificationPolicy.target("claude-xx", xxWindow, null).equals(ReplyNotificationPolicy.target("claude-xx", secondWindow, null)));
        check(ReplyNotificationPolicy.target("pal-cli-lab", palWindow, null) == null);
        check(ReplyNotificationPolicy.label("pal-cli-lab") == null);
        check(!ReplyNotificationPolicy.alert("quota-reset", "pal-cli-lab"));
        check(ReplyNotificationPolicy.target("pal-cli-lab", xxWindow, null) == null);
        check(ReplyNotificationPolicy.target("claude-xx", xxWindow + "&source=evil", null) == null);
        check(ReplyNotificationPolicy.target("claude-xx", xxWindow + "\n", null) == null);
        check(ReplyNotificationPolicy.target("claude-xx", xxWindow, EPOCH) == null);
        check(ReplyNotificationPolicy.target("codex", xxWindow, EPOCH) == null);
        check(ReplyNotificationPolicy.target("codex", "codex-" + EPOCH, EPOCH).equals(UrlPolicy.HOME + "#notify=codex&thread=" + EPOCH));
        check(ReplyNotificationPolicy.target("claude-xx", "claude-xx", null).equals(ReplyNotificationPolicy.target("claude-xx", null)));
        check("XX 专线".equals(ReplyNotificationPolicy.label("claude-xx")));
        String line02Window = xxWindow.replace("claude-xx", "claude-line02");
        check(ReplyNotificationPolicy.profile("claude-line02"));
        check("专线 02".equals(ReplyNotificationPolicy.label("claude-line02")));
        check("专线 02 额度已重置".equals(ReplyNotificationPolicy.alertTitle("quota-reset", "claude-line02")));
        check(ReplyNotificationPolicy.target("claude-line02", line02Window, null).equals(UrlPolicy.HOME + "#notify=claude-line02&source=" + line02Window));
        check(ReplyNotificationPolicy.target("claude-line02", null).equals(UrlPolicy.HOME + "#notify=claude-line02"));
        check(ReplyNotificationPolicy.target("claude-line02", xxWindow, null) == null);
        check(ReplyNotificationPolicy.target("claude-xx", line02Window, null) == null);
        check(ReplyNotificationPolicy.target("claude-line02", line02Window, EPOCH) == null);
        check(!ReplyNotificationPolicy.profile("claude-spare"));
        check(ReplyNotificationPolicy.target("claude-spare", null) == null);
        check(!ReplyNotificationPolicy.profile("claude-moss"));
        check(!ReplyNotificationPolicy.account("claude-moss"));
        check(ReplyNotificationPolicy.label("claude-moss") == null);
        check(!ReplyNotificationPolicy.alert("quota-reset", "claude-moss"));
        check(!ReplyNotificationPolicy.replyIdentity("claude-moss", "claude-moss--0123456789abcdef01234567", null));
        check(ReplyNotificationPolicy.target("claude-moss", null) == null);
        check(ReplyNotificationPolicy.target("claude-xx", "claude-moss--0123456789abcdef01234567", null) == null);
        check(ReplyNotificationPolicy.target("codex", null, null).equals(UrlPolicy.HOME + "#notify=codex"));
        check(ReplyNotificationPolicy.target("codex", null, "bad&source=evil") == null);
        String desktop = "claude-desktop--" + "a1b2c3d4e5f6a1b2c3d4e5f6";
        check(!ReplyNotificationPolicy.profile("claude-desktop"));
        check(!ReplyNotificationPolicy.replyIdentity("claude-desktop", desktop, null));
        check(!ReplyNotificationPolicy.replyIdentity("claude-desktop", "claude-desktop", null));
        check(!ReplyNotificationPolicy.replyIdentity("claude-desktop", desktop.toUpperCase(java.util.Locale.ROOT), null));
        check(!ReplyNotificationPolicy.replyIdentity("claude-desktop", "pal-cli-lab--a1b2c3d4e5f6a1b2c3d4e5f6", null));
        check(!ReplyNotificationPolicy.replyIdentity("claude-desktop", desktop, EPOCH));
        check(!ReplyNotificationPolicy.replyIdentity("pal-cli-lab", desktop, null));
        check(ReplyNotificationPolicy.label("claude-desktop") == null);
        check(ReplyNotificationPolicy.target("claude-desktop", desktop, null) == null);
        check(ReplyNotificationPolicy.target("claude-desktop", null) == null);
        check(!ReplyNotificationPolicy.alert("quota-reset", "claude-desktop"));
        check(ReplyNotificationPolicy.alert("quota-reset", "claude-xx"));
        check(ReplyNotificationPolicy.backoff(0) == 3000L);
        check(ReplyNotificationPolicy.backoff(2) == 6000L);
        check(ReplyNotificationPolicy.backoff(100) == 300000L);
        // A stream that gave up for the newest start request stops the service.
        check(ReplyNotificationPolicy.afterStream(true, false, 7, 7, true) == ReplyNotificationPolicy.STREAM_STOP);
        // A start request that arrived after its last look gets a new stream,
        check(ReplyNotificationPolicy.afterStream(true, false, 7, 8, true) == ReplyNotificationPolicy.STREAM_RESTART);
        // unless the reminders are switched off or no longer permitted.
        check(ReplyNotificationPolicy.afterStream(true, false, 7, 8, false) == ReplyNotificationPolicy.STREAM_STOP);
        // A worker that was already replaced never stops its successor's service,
        check(ReplyNotificationPolicy.afterStream(false, false, 7, 7, true) == ReplyNotificationPolicy.STREAM_IGNORE);
        check(ReplyNotificationPolicy.afterStream(false, false, 7, 8, true) == ReplyNotificationPolicy.STREAM_IGNORE);
        // and nothing is started or stopped for a service that is being destroyed.
        check(ReplyNotificationPolicy.afterStream(true, true, 7, 8, true) == ReplyNotificationPolicy.STREAM_IGNORE);
        List<String> frames = new ArrayList<>();
        ReplyEventStream.read(new StringReader(": keepalive\r\nevent: cursor\r\nid: " + EPOCH + ":0\r\ndata: {}\r\n\r\nevent: reply\nid: " + EPOCH + ":1\ndata: first\ndata: second\n\n"),
                (event, id, data) -> { frames.add(event + "|" + id + "|" + data); return true; });
        check(frames.size() == 2);
        check(frames.get(0).equals("cursor|" + EPOCH + ":0|{}"));
        check(frames.get(1).equals("reply|" + EPOCH + ":1|first\nsecond"));
        frames.clear();
        ReplyEventStream.read(new StringReader("event: reply\ndata: incomplete"), (event, id, data) -> { frames.add(data); return true; });
        check(frames.isEmpty());
        ReplyEventStream.read(new StringReader("event: revoked\n\nevent: reply\ndata: x\n\n"), (event, id, data) -> { frames.add(event); return false; });
        check(frames.size() == 1 && frames.get(0).equals("revoked"));
        rejects("event: reply\ndata: bad\u0000\n\n");
        rejects("data: " + new String(new char[ReplyNotificationPolicy.MAX_LINE]).replace('\0', 'x') + "\n\n");
        String big = "data: " + new String(new char[2000]).replace('\0', 'x') + "\n";
        rejects(big + big + big + big + big + "\n");
        System.out.println(checks + " checks passed");
    }
}
