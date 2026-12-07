package com.aimix.mobile;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.webkit.CookieManager;
import android.widget.Toast;

/** User-visible opt-in and system settings. No cookie is copied to preferences. */
final class ReplyNotifications {
    static final String CHANNEL_CONNECTION = "aimix_reply_connection";
    static final String CHANNEL_REPLIES = "aimix_replies";
    static final String ACTION_OPEN = "com.aimix.mobile.OPEN_REPLY";
    static final String ACTION_STOP = "com.aimix.mobile.STOP_REPLIES";
    static final int REQUEST_PERMISSION = 140;
    private final Activity activity;
    private boolean dialogOpen;

    ReplyNotifications(Activity activity) { this.activity = activity; channels(activity); }
    static SharedPreferences settings(Context context) { return context.getSharedPreferences("aimix_reply_notifications", Context.MODE_PRIVATE); }
    static boolean enabled(Context context) { return settings(context).getBoolean("enabled", false); }
    static boolean permitted(Context context) {
        if (Build.VERSION.SDK_INT >= 33 && context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null || !manager.areNotificationsEnabled()) return false;
        NotificationChannel channel = manager.getNotificationChannel(CHANNEL_REPLIES);
        return channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE;
    }
    static String cookie() {
        try { return UpdatePolicy.deviceCookie(CookieManager.getInstance().getCookie(UpdatePolicy.ORIGIN)); }
        catch (RuntimeException unavailable) { return null; }
    }
    static void channels(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        NotificationChannel connection = new NotificationChannel(CHANNEL_CONNECTION, "任务通知连接", NotificationManager.IMPORTANCE_LOW);
        connection.setDescription("接收任务完成和待回答提醒；常驻连接提示保持静默");
        connection.setSound(null, null); connection.enableVibration(false); connection.setShowBadge(false);
        manager.createNotificationChannel(connection);
        NotificationChannel replies = new NotificationChannel(CHANNEL_REPLIES, "任务完成与待回答", NotificationManager.IMPORTANCE_DEFAULT);
        replies.setDescription("Codex、XX 专线、专线 02 任务完成或需要回答时提醒，不显示对话正文");
        manager.createNotificationChannel(replies);
    }
    static void start(Context context) {
        if (!enabled(context) || !permitted(context)) return;
        try { context.startForegroundService(new Intent(context, ReplyNotificationService.class)); }
        catch (RuntimeException unavailable) { settings(context).edit().putString("status", "系统暂停了通知连接，打开 App 后恢复").apply(); }
    }
    static void stop(Context context, boolean disable) {
        if (disable) settings(context).edit().putBoolean("enabled", false).putString("status", "任务通知已关闭").apply();
        context.stopService(new Intent(context, ReplyNotificationService.class));
    }
    void onPageReady() {
        if (activity.isFinishing() || activity.isDestroyed() || cookie() == null) return;
        if (enabled(activity)) { start(activity); return; }
        if (!settings(activity).getBoolean("introduced", false) && !dialogOpen) showIntroduction();
    }
    private void showIntroduction() {
        dialogOpen = true;
        settings(activity).edit().putBoolean("introduced", true).apply();
        AlertDialog dialog = new AlertDialog.Builder(activity).setTitle("开启任务通知")
                .setMessage("Codex、XX 专线、专线 02 任务完成或需要你回答时提醒，中途进度不打扰。只保持一条轻量连接，不轮询对话，也不持续唤醒手机。\n\n开启后会保留一条静默连接提示；系统休眠或限制后台时提醒可能延迟。")
                .setNegativeButton("暂不开启", null).setPositiveButton("开启", (ignored, which) -> enable()).create();
        dialog.setOnDismissListener(ignored -> dialogOpen = false); dialog.show();
    }
    private void enable() {
        if (cookie() == null) { Toast.makeText(activity, "请先完成此 App 的配对", Toast.LENGTH_LONG).show(); return; }
        settings(activity).edit().putBoolean("enabled", true).apply();
        if (Build.VERSION.SDK_INT >= 33 && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            activity.requestPermissions(new String[] { Manifest.permission.POST_NOTIFICATIONS }, REQUEST_PERMISSION); return;
        }
        if (!permitted(activity)) { notificationSettings(); return; }
        start(activity);
    }
    void permissionResult() {
        if (permitted(activity)) start(activity);
        else { settings(activity).edit().putBoolean("enabled", false).putString("status", "尚未允许系统通知").apply(); Toast.makeText(activity, "通知未开启，可稍后在“任务通知”中打开", Toast.LENGTH_LONG).show(); }
    }
    void showSettings() {
        boolean active = enabled(activity);
        String status = !permitted(activity) ? "系统通知尚未允许" : settings(activity).getString("status", "尚未连接");
        String[] choices = { active ? "关闭任务通知" : "开启任务通知", "系统通知设置", "后台与省电说明" };
        new AlertDialog.Builder(activity).setTitle("任务通知 · " + status).setItems(choices, (dialog, which) -> {
            if (which == 0) { if (active) stop(activity, true); else enable(); }
            else if (which == 1) notificationSettings();
            else backgroundHelp();
        }).setNegativeButton("返回", null).show();
    }
    private void notificationSettings() {
        try { activity.startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.getPackageName())); }
        catch (RuntimeException unavailable) { appSettings(); }
    }
    private void backgroundHelp() {
        new AlertDialog.Builder(activity).setTitle("后台与省电")
                .setMessage("通知使用一条连接，断网时等待网络恢复，失败后逐渐延长重连间隔；不会轮询完整对话或持续持有唤醒锁。\n\n系统深度休眠、系统后台限制可能延迟通知。若锁屏后收不到，可在系统设置允许 AImix 后台运行。强制停止 App 后须重新打开；电脑也需保持在线。")
                .setNegativeButton("返回", null).setPositiveButton("打开电池设置", (ignored, which) -> {
                    try { activity.startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)); }
                    catch (RuntimeException unavailable) { appSettings(); }
                }).show();
    }
    private void appSettings() {
        try { activity.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + activity.getPackageName()))); }
        catch (RuntimeException ignored) { Toast.makeText(activity, "请在系统设置中打开 AImix 的应用信息", Toast.LENGTH_LONG).show(); }
    }
}
