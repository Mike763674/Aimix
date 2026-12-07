'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..'), jdk = 'C:\\Program Files\\Android\\Android Studio\\jbr\\bin';

test('production window cache handles delayed PixelCopy, continuous draws, navigation and total pixel budget', { skip: process.platform !== 'win32' }, () => {
  const base = path.join(root, 'tests/.tmp'); fs.mkdirSync(base, { recursive: true });
  const directory = fs.mkdtempSync(path.join(base, 'android-frame-cache-'));
  const stubs = {
    'android/graphics/Bitmap.java': `package android.graphics;
      public final class Bitmap {
        public enum Config { ARGB_8888 }
        public static long liveBytes, peakBytes; private final long bytes; private boolean recycled;
        private Bitmap(int width, int height) { bytes = (long) width * height * 4; liveBytes += bytes; peakBytes = Math.max(peakBytes, liveBytes); }
        public static Bitmap createBitmap(int width, int height, Config config) { return new Bitmap(width, height); }
        public void recycle() { if (recycled) throw new AssertionError("double recycle"); recycled = true; liveBytes -= bytes; }
        public boolean isRecycled() { return recycled; }
      }`,
    'android/graphics/Rect.java': 'package android.graphics; public final class Rect { public Rect(int left,int top,int right,int bottom) {} }',
    'android/os/Handler.java': 'package android.os; public final class Handler {}',
    'android/view/Window.java': 'package android.view; public final class Window {}',
    'android/view/View.java': `package android.view; public class View {
      public static final int VISIBLE=0,GONE=8; public int width=100,height=200,visibility=GONE;
      public int getWidth(){return width;} public int getHeight(){return height;}
      public int getPaddingLeft(){return 0;} public int getPaddingRight(){return 0;} public int getPaddingTop(){return 0;} public int getPaddingBottom(){return 0;}
      public void getLocationInWindow(int[] location){location[0]=10;location[1]=20;}
      public void setVisibility(int value){visibility=value;}
    }`,
    'android/widget/ImageView.java': `package android.widget; public final class ImageView extends android.view.View {
      public android.graphics.Bitmap image;
      public void setImageDrawable(Object drawable){image=null;}
      public void setImageBitmap(android.graphics.Bitmap bitmap){image=bitmap;}
    }`,
    'android/view/PixelCopy.java': `package android.view; public final class PixelCopy {
      public static final int SUCCESS=0; public static int requests; public static boolean throwRequest;
      public interface OnPixelCopyFinishedListener { void onPixelCopyFinished(int result); }
      public static OnPixelCopyFinishedListener pending;
      public static void request(Window window,android.graphics.Rect rect,android.graphics.Bitmap bitmap,OnPixelCopyFinishedListener listener,android.os.Handler handler){
        if(throwRequest)throw new IllegalStateException("synthetic missing compatible API");
        if(pending!=null)throw new AssertionError("concurrent copy"); requests++;pending=listener;
      }
      public static void complete(int result){OnPixelCopyFinishedListener listener=pending;pending=null;listener.onPixelCopyFinished(result);}
    }`,
  };
  try {
    for (const [file, source] of Object.entries(stubs)) { const target = path.join(directory, file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, source); }
    const source = path.join(root, 'android/app/src/main/java/com/aimix/mobile');
    execFileSync(path.join(jdk, 'javac.exe'), ['-encoding', 'UTF-8', '--release', '8', '-d', directory,
      ...Object.keys(stubs).map(file => path.join(directory, file)), path.join(source, 'FrameSnapshotPolicy.java'), path.join(source, 'WindowFrameCache.java'), path.join(root, 'android/tests/WindowFrameCacheTest.java')],
      { windowsHide: true, timeout: 15000, stdio: 'pipe' });
    const output = execFileSync(path.join(jdk, 'java.exe'), ['-cp', directory, 'com.aimix.mobile.WindowFrameCacheTest'], { windowsHide: true, timeout: 10000, encoding: 'utf8' });
    assert.match(output, /Frame cache: \d+ checks passed/); process.stdout.write(output);
  } finally {
    const actual = fs.realpathSync(directory), relative = path.relative(fs.realpathSync(base), actual);
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative)); fs.rmSync(actual, { recursive: true, force: true });
  }
});
