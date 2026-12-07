'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), jdk = 'C:\\Program Files\\Android\\Android Studio\\jbr\\bin';

test('production FrameWebView binds native draw/commit delivery to its window epoch and tolerates missing compatibility APIs', { skip: process.platform !== 'win32' }, () => {
  const base = path.join(root, 'tests/.tmp'); fs.mkdirSync(base, { recursive: true }); const directory = fs.mkdtempSync(path.join(base, 'android-frame-driver-'));
  const stubs = {
    'android/content/Context.java': 'package android.content; public final class Context {}',
    'android/graphics/Canvas.java': 'package android.graphics; public final class Canvas { private final boolean hardware; public Canvas(boolean hardware){this.hardware=hardware;} public boolean isHardwareAccelerated(){return hardware;} }',
    'android/os/Build.java': 'package android.os; public final class Build { public static final class VERSION { public static int SDK_INT=29; } }',
    'android/view/View.java': `package android.view; public class View {
      public static final int VISIBLE=0; public int viewportWidth=1000,viewportHeight=2000; public boolean laidOut=true;
      public boolean isLaidOut(){return laidOut;} public int getWidth(){return viewportWidth;} public int getHeight(){return viewportHeight;}
      public int getPaddingLeft(){return 0;} public int getPaddingRight(){return 0;} public int getPaddingTop(){return 0;} public int getPaddingBottom(){return 0;}
    }`,
    'android/view/ViewTreeObserver.java': `package android.view; import java.util.ArrayList; public final class ViewTreeObserver {
      public boolean failRegister,failUnregister; private final ArrayList<Runnable> callbacks=new ArrayList<>();
      public boolean isAlive(){return true;}
      public void registerFrameCommitCallback(Runnable callback){if(failRegister)throw new NoSuchMethodError("synthetic compatibility API");callbacks.add(callback);}
      public boolean unregisterFrameCommitCallback(Runnable callback){if(failUnregister)throw new NoSuchMethodError("synthetic cleanup API");return callbacks.remove(callback);}
      public void commit(){ArrayList<Runnable> work=new ArrayList<>(callbacks);callbacks.clear();for(Runnable callback:work)callback.run();}
    }`,
    'android/webkit/WebView.java': `package android.webkit;
      import android.content.Context; import android.graphics.Canvas; import android.view.View; import android.view.ViewTreeObserver; import java.util.ArrayList;
      public class WebView extends View {
        public final View parent=new View(); public View getParent(){return parent;}
        private final ViewTreeObserver tree=new ViewTreeObserver(); private final ArrayList<Runnable> posts=new ArrayList<>();
        private boolean attached=true,focus=true; private int visibility=0,width=1000,height=2000;
        public WebView(Context context){} public boolean isAttachedToWindow(){return attached;} public int getWindowVisibility(){return visibility;}
        public boolean hasWindowFocus(){return focus;} public int getWidth(){return width;} public int getHeight(){return height;} public boolean isShown(){return visibility==0;}
        public boolean isHardwareAccelerated(){return true;} public ViewTreeObserver getViewTreeObserver(){return tree;}
        public void invalidate(){} public void postInvalidateOnAnimation(){} public void post(Runnable callback){posts.add(callback);} public void removeCallbacks(Runnable callback){posts.remove(callback);}
        public void getLocationInWindow(int[] location){location[0]=0;location[1]=100;}
        public void flushPosts(){for(int i=0;i<100&&!posts.isEmpty();i++){ArrayList<Runnable> work=new ArrayList<>(posts);posts.clear();for(Runnable callback:work)callback.run();}if(!posts.isEmpty())throw new AssertionError("unbounded posted work");}
        protected void onDraw(Canvas canvas){} protected void onSizeChanged(int w,int h,int oldw,int oldh){width=w;height=h;}
        protected void onLayout(boolean changed,int left,int top,int right,int bottom){} protected void onWindowVisibilityChanged(int value){visibility=value;}
        public void onWindowFocusChanged(boolean value){focus=value;} protected void onAttachedToWindow(){attached=true;} protected void onDetachedFromWindow(){attached=false;}
        public void onPause(){} public void destroy(){attached=false;}
      }`,
  };
  try {
    for (const [file, source] of Object.entries(stubs)) { const target = path.join(directory, file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, source); }
    const source = path.join(root, 'android/app/src/main/java/com/aimix/mobile');
    execFileSync(path.join(jdk, 'javac.exe'), ['-encoding', 'UTF-8', '--release', '8', '-d', directory,
      ...Object.keys(stubs).map(file => path.join(directory, file)), path.join(source, 'FrameProof.java'), path.join(source, 'WebViewPresentation.java'), path.join(source, 'FrameWebView.java'), path.join(root, 'android/tests/FrameWebViewTest.java')],
      { windowsHide: true, timeout: 15000, stdio: 'pipe' });
    const output = execFileSync(path.join(jdk, 'java.exe'), ['-cp', directory, 'com.aimix.mobile.FrameWebViewTest'], { windowsHide: true, timeout: 10000, encoding: 'utf8' });
    assert.match(output, /Frame driver: \d+ checks passed/); process.stdout.write(output);
  } finally {
    const actual = fs.realpathSync(directory), relative = path.relative(fs.realpathSync(base), actual);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); fs.rmSync(actual, { recursive: true, force: true });
  }
});
