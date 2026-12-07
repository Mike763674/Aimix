package com.aimix.mobile.notificationprobe;

import android.app.Activity;
import android.app.Instrumentation;
import android.content.ComponentName;
import android.content.Intent;
import android.os.Bundle;
import android.os.SystemClock;
import android.webkit.WebView;
import java.lang.reflect.Field;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/** Observe only an explicitly installed owned-emulator WebView input regression. */
public final class InputProbe extends Instrumentation {
    private Activity activity;
    private String evaluate(String script) throws Exception {
        String[] result = { "null" }; CountDownLatch latch = new CountDownLatch(1);
        runOnMainSync(() -> {
            try {
                Field field = activity.getClass().getDeclaredField("web"); field.setAccessible(true);
                WebView view = (WebView) field.get(activity);
                if (view == null) { latch.countDown(); return; }
                view.evaluateJavascript(script, value -> { result[0] = value; latch.countDown(); });
            } catch (Exception error) { latch.countDown(); }
        });
        latch.await(3, TimeUnit.SECONDS); return result[0];
    }
    @Override public void onCreate(Bundle value) { super.onCreate(value); start(); }
    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            activity = startActivitySync(new Intent().setComponent(new ComponentName("com.aimix.mobile", "com.aimix.mobile.MainActivity")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            for (int i=0;i<30;i++) { if ("true".equals(evaluate("Boolean(document.getElementById('prompt'))"))) break; SystemClock.sleep(500); }
            String installed=evaluate("(function(){var p=document.getElementById('prompt');if(!p)return false;window.__aimixInputQa=[];var d=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'disabled');Object.defineProperty(HTMLTextAreaElement.prototype,'disabled',{configurable:d.configurable,enumerable:d.enumerable,get:d.get,set:function(v){if(this.id==='prompt')window.__aimixInputQa.push({event:'disabled',value:Boolean(v),at:Date.now(),stack:(new Error()).stack.split('\\n').slice(1,5).join(' | ')});d.set.call(this,v)}});['focus','blur','click'].forEach(function(t){p.addEventListener(t,function(){window.__aimixInputQa.push({event:t,at:Date.now()})})});return true})()");
            Bundle ready=new Bundle();ready.putBoolean("inputProbeReady","true".equals(installed));sendStatus(1,ready);
            for(int i=0;i<20;i++) {
                String sample=evaluate("(function(){var p=document.getElementById('prompt');return {activeId:document.activeElement&&document.activeElement.id,disabled:p&&p.disabled,length:p&&p.value.length,qa:p&&/^AIMIX_UPDATE14_KEEP_20261027$/.test(p.value),trace:(window.__aimixInputQa||[]).slice(-16)}})()");
                Bundle status=new Bundle();status.putString("sample",sample);sendStatus(1,status);SystemClock.sleep(1000);
            }
            result.putBoolean("passed",true);finish(Activity.RESULT_OK,result);
        } catch(Exception failure) {result.putString("failureType",failure.getClass().getSimpleName());finish(Activity.RESULT_CANCELED,result);}
    }
}
