package com.aimix.mobile.notificationprobe;

import android.app.Activity;
import android.app.Instrumentation;
import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import android.content.ContextWrapper;
import android.os.Bundle;
import android.service.notification.StatusBarNotification;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import org.json.JSONObject;

/** Explicitly installed test instrumentation; never packaged in the production app. */
public final class NotificationProbe extends Instrumentation {
    private static final String EPOCH = "a1400000-0000-4000-8000-000000000001";
    private static final String THREAD = "11111111-2222-3333-4444-555555555555";
    private Bundle arguments;
    private int checks;
    private String checking = "initialization";
    @Override public void onCreate(Bundle value) { super.onCreate(value); arguments = value; start(); }
    private void require(boolean passed, String label) { checking = label; if (!passed) throw new AssertionError(label); checks++; }
    private int active(NotificationManager manager) {
        int count = 0; for (StatusBarNotification item : manager.getActiveNotifications()) if (item.getTag() != null && item.getTag().startsWith(EPOCH + ":")) count++; return count;
    }
    private int awaitCount(NotificationManager manager, int expected) {
        long until = android.os.SystemClock.elapsedRealtime() + 3000;
        int value;
        do { value = active(manager); if (value == expected) return value; android.os.SystemClock.sleep(50); }
        while (android.os.SystemClock.elapsedRealtime() < until);
        return value;
    }
    private JSONObject data(int sequence, String kind, String profile, String source, String thread) throws Exception {
        JSONObject value = new JSONObject().put("id", EPOCH + ":" + sequence).put("createdAt", System.currentTimeMillis());
        if (kind != null) value.put("kind", kind);
        if (profile != null) value.put("profileId", profile);
        if (source != null) value.put("sourceId", source);
        if (thread != null) value.put("threadId", thread);
        value.put("title", "Untrusted title must not be displayed"); return value;
    }
    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            Context context = getTargetContext();
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            require(manager != null, "notification manager");
            for (StatusBarNotification item : manager.getActiveNotifications()) if (item.getTag() != null && item.getTag().startsWith(EPOCH + ":")) manager.cancel(item.getTag(), item.getId());
            if (awaitCount(manager, 0) != 0) throw new AssertionError("owned notification cleanup");
            if (arguments != null && "cleanup".equals(arguments.getString("phase"))) {
                result.putBoolean("passed", true); result.putInt("checks", checks); finish(Activity.RESULT_OK, result); return;
            }
            require(manager.areNotificationsEnabled(), "user granted system notification permission");
            require(context.getSharedPreferences("aimix_reply_notifications", Context.MODE_PRIVATE).getBoolean("enabled", false), "user enabled task notifications");
            Class<?> type = Class.forName("com.aimix.mobile.ReplyNotificationService", true, context.getClassLoader());
            Object service = type.getDeclaredConstructor().newInstance();
            Method attach = ContextWrapper.class.getDeclaredMethod("attachBaseContext", Context.class); attach.setAccessible(true); attach.invoke(service, context);
            Field settings = type.getDeclaredField("settings"); settings.setAccessible(true);
            android.content.SharedPreferences state = context.getSharedPreferences("aimix_notification_probe", Context.MODE_PRIVATE);
            state.edit().clear().commit(); settings.set(service, state);
            Method frame = type.getDeclaredMethod("frame", String.class, String.class, String.class); frame.setAccessible(true);
            frame.invoke(service, "cursor", EPOCH + ":0", data(0, null, null, null, null).toString());
            require(active(manager) == 0, "baseline produces no historical notification");
            frame.invoke(service, "reply", EPOCH + ":1", data(1, "progress", "codex", "codex-" + THREAD, THREAD).toString());
            require(active(manager) == 0, "progress does not notify");
            frame.invoke(service, "reply", EPOCH + ":2", data(2, null, "codex", "codex-" + THREAD, THREAD).toString());
            require(active(manager) == 0, "missing kind does not notify");
            frame.invoke(service, "reply", EPOCH + ":3", data(3, "completed", "codex", "codex-" + THREAD, THREAD).toString());
            require(awaitCount(manager, 1) == 1, "completion reaches system notification manager");
            frame.invoke(service, "reply", EPOCH + ":3", data(3, "completed", "codex", "codex-" + THREAD, THREAD).toString());
            require(active(manager) == 1, "replay does not duplicate notification");
            frame.invoke(service, "reply", EPOCH + ":4", data(4, "question", "pal-cli-lab", "pal-cli-lab", null).toString());
            require(active(manager) == 1, "retired Pal notification is skipped");
            frame.invoke(service, "reply", EPOCH + ":5", data(5, "question", "claude-xx", "claude-xx", null).toString());
            require(awaitCount(manager, 2) == 2, "question reaches system notification manager");
            boolean completion = false, question = false;
            for (StatusBarNotification item : manager.getActiveNotifications()) {
                if (item.getTag() == null || !item.getTag().startsWith(EPOCH + ":")) continue;
                Notification notification = item.getNotification();
                String title = notification.extras.getString(Notification.EXTRA_TITLE);
                completion |= "Codex 任务已完成".equals(title); question |= "XX 专线 需要你回答".equals(title);
                require(!"Untrusted title must not be displayed".equals(title), "server title ignored");
                require(notification.contentIntent != null && context.getPackageName().equals(notification.contentIntent.getCreatorPackage()), "click opens only the AImix activity");
                require((notification.flags & Notification.FLAG_ONLY_ALERT_ONCE) != 0, "duplicate post cannot ring twice");
            }
            require(completion && question, "only completed and question titles are displayed");
            require((EPOCH + ":5").equals(state.getString("cursor", "")), "cursor advanced past retired account notifications");
            result.putBoolean("passed", true); result.putInt("checks", checks); result.putBoolean("realAiOperations", false);
            finish(Activity.RESULT_OK, result);
        } catch (Throwable failure) {
            result.putBoolean("passed", false); result.putString("check", checking); result.putString("failureType", failure.getClass().getSimpleName());
            finish(Activity.RESULT_CANCELED, result);
        }
    }
}
