package com.deepsleep.app;

import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.PixelCopy;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.view.ViewTreeObserver;
import android.view.Window;
import android.webkit.ValueCallback;
import android.webkit.WebView;

import java.util.ArrayList;
import java.util.List;

/**
 * 白屏一次性诊断快照。
 *
 * 设计原则（见 docs/blank-screen-snapshot.md）：
 * 1. **普通应用无法证明「真的显示在屏幕上」**，只能证明「绘制发生了 / 帧提交了」。
 *    所以快照的任务是把故障区间缩到一类，并**明确写出证据不足**，而不是假装有结论。
 * 2. 采集过程**绝不改变状态**：不 resume、不 invalidate、不切 layer —— 先留原状再探测。
 * 3. 所有 View/WebView 调用在主线程；位图统计与写盘走调用方给的落盘接口。
 */
final class DiagnosticSnapshot {

    interface Sink {
        /** 写一段多行快照到日志文件 */
        void write(String block);
    }

    private static final int MAX_DEPTH = 6;

    private final Activity activity;
    private final WebView web;
    private final Sink sink;
    private final Handler handler = new Handler(Looper.getMainLooper());
    /** 缩略位图的像素统计放在后台执行。 */
    private static final java.util.concurrent.ExecutorService STATS =
            java.util.concurrent.Executors.newSingleThreadExecutor();
    /** 同一时刻只允许一个抓屏在飞，避免连续采样叠加内存峰值 */
    private final java.util.concurrent.atomic.AtomicBoolean capturing =
            new java.util.concurrent.atomic.AtomicBoolean(false);

    // 绘制计数：只累加，不做任何绘制决策
    private int drawCount = 0;
    private int preDrawCount = 0;
    private long lastDrawAt = 0;
    private boolean listenersAttached = false;
    /** 保存真实实例：removeOnDrawListener(null) 是无效调用 */
    private final ViewTreeObserver.OnDrawListener drawListener = new ViewTreeObserver.OnDrawListener() {
        @Override
        public void onDraw() {
            drawCount += 1;
            lastDrawAt = System.currentTimeMillis();
        }
    };
    private final ViewTreeObserver.OnPreDrawListener preDrawListener = new ViewTreeObserver.OnPreDrawListener() {
        @Override
        public boolean onPreDraw() {
            preDrawCount += 1;
            return true;
        }
    };
    /** 销毁后异步回调一律丢弃 */
    private volatile boolean disposedFlag = false;

    // WebView 回调状态
    private long pageFinishedAt = 0;
    private long commitVisibleAt = 0;
    private String rendererGone = "";

    DiagnosticSnapshot(Activity activity, WebView web, Sink sink) {
        this.activity = activity;
        this.web = web;
        this.sink = sink;
    }

    void attachListeners() {
        if (listenersAttached || web == null) {
            return;
        }
        try {
            web.getViewTreeObserver().addOnDrawListener(drawListener);
            web.getViewTreeObserver().addOnPreDrawListener(preDrawListener);
            listenersAttached = true;
        } catch (Throwable error) {
            sink.write("[snap] 监听器挂载失败: " + error.getClass().getSimpleName());
        }
    }

    /** 取消所有待执行的快照任务并摘掉监听；Activity 销毁前必须调用 */
    void dispose() {
        handler.removeCallbacksAndMessages(null);
        disposedFlag = true;
        if (listenersAttached && web != null) {
            try {
                web.getViewTreeObserver().removeOnDrawListener(drawListener);
                web.getViewTreeObserver().removeOnPreDrawListener(preDrawListener);
            } catch (Throwable ignored) {
                // 监听器随视图销毁即可，这里只尽力而为
            }
            listenersAttached = false;
        }
    }

    void notePageFinished() {
        pageFinishedAt = System.currentTimeMillis();
    }

    /** 供 WebViewClient.onPageCommitVisible 调用 */
    void noteCommitVisible() {
        commitVisibleAt = System.currentTimeMillis();
    }

    /** 供 onRenderProcessGone 调用 */
    void noteRendererGone(boolean didCrash) {
        rendererGone = didCrash ? "crashed" : "killed";
    }

    /** 当前是否处于「页面已提交可见」状态 */
    boolean pageCommitted() {
        return commitVisibleAt > 0;
    }

    long pageFinishedAt() {
        return pageFinishedAt;
    }

    /**
     * 采一次快照。
     *
     * @param reason 触发原因（page-finished / resume / pause / auto-blank …）
     */
    void capture(final String reason) {
        if (web == null) {
            return;
        }
        StringBuilder out = new StringBuilder();
        out.append("[snap] ===== 快照（").append(reason).append("） =====\n");

        // ① 视图可见性链
        out.append("[snap] ① 视图链: ");
        List<String> chain = new ArrayList<>();
        View current = web;
        int depth = 0;
        while (current != null && depth < MAX_DEPTH) {
            String item = current.getClass().getSimpleName()
                    + " shown=" + current.isShown()
                    + " vis=" + visibilityName(current.getVisibility())
                    + " alpha=" + current.getAlpha()
                    + " layer=" + layerName(current.getLayerType())
                    + " attached=" + current.isAttachedToWindow()
                    + " size=" + current.getWidth() + "x" + current.getHeight();
            chain.add(item);
            ViewParent parent = current.getParent();
            current = parent instanceof View ? (View) parent : null;
            depth += 1;
        }
        out.append(chain.isEmpty() ? "（无）" : join(chain, " → ")).append('\n');

        // ② 窗口与层级
        View decor = activity.getWindow().getDecorView();
        out.append("[snap] ② 窗口: windowVis=").append(activity.getWindow().getDecorView().getWindowVisibility())
                .append(" hasFocus=").append(activity.hasWindowFocus())
                .append(" hwAccel=").append(activity.getWindow().getDecorView().isHardwareAccelerated())
                .append(" decor=").append(decor.getWidth()).append('x').append(decor.getHeight())
                .append(" flags=").append(Integer.toHexString(activity.getWindow().getAttributes().flags))
                .append(" winAlpha=").append(activity.getWindow().getAttributes().alpha)
                .append('\n');

        out.append("[snap] ③ 兄弟视图: ");
        List<String> siblings = new ArrayList<>();
        collectChildren(decor, 0, siblings, 0);
        out.append(siblings.isEmpty() ? "（无）" : join(siblings, " | ")).append('\n');

        // ④ 绘制与回调状态
        out.append("[snap] ④ 绘制: drawCount=").append(drawCount)
                .append(" preDrawCount=").append(preDrawCount)
                .append(" lastDrawAgoMs=").append(lastDrawAt == 0 ? -1 : System.currentTimeMillis() - lastDrawAt)
                .append(" pageFinishedAgoMs=").append(pageFinishedAt == 0 ? -1 : System.currentTimeMillis() - pageFinishedAt)
                .append(" commitVisibleAgoMs=").append(commitVisibleAt == 0 ? -1 : System.currentTimeMillis() - commitVisibleAt)
                .append(" renderer=").append(rendererGone.isEmpty() ? "ok" : rendererGone)
                .append('\n');

        sink.write(out.toString());

        // ⑤ 像素与页面状态（异步，各自独立写一条）
        measureViewDraw(reason);
        measureScreen(reason);
        measurePage(reason);
    }

    private static String visibilityName(int value) {
        switch (value) {
            case View.VISIBLE:
                return "VISIBLE";
            case View.INVISIBLE:
                return "INVISIBLE";
            case View.GONE:
                return "GONE";
            default:
                return String.valueOf(value);
        }
    }

    private static String layerName(int value) {
        switch (value) {
            case View.LAYER_TYPE_NONE:
                return "NONE";
            case View.LAYER_TYPE_SOFTWARE:
                return "SOFTWARE";
            case View.LAYER_TYPE_HARDWARE:
                return "HARDWARE";
            default:
                return String.valueOf(value);
        }
    }

    private static void collectChildren(View view, int depth, List<String> out, int limit) {
        if (depth > MAX_DEPTH || view == null || out.size() >= 12) {
            return;
        }
        if (view instanceof ViewGroup) {
            ViewGroup group = (ViewGroup) view;
            for (int i = 0; i < group.getChildCount() && out.size() < 12; i += 1) {
                View child = group.getChildAt(i);
                out.add(child.getClass().getSimpleName()
                        + "#" + i
                        + " " + child.getWidth() + "x" + child.getHeight()
                        + " vis=" + visibilityName(child.getVisibility())
                        + " shown=" + child.isShown());
                collectChildren(child, depth + 1, out, limit);
            }
        }
    }

    /** WebView 软件绘制的非白千分比。读数本身不能证明画面是否正常。 */
    private void measureViewDraw(final String reason) {
        int width = web.getWidth();
        int height = web.getHeight();
        if (width <= 0 || height <= 0) {
            sink.write("[snap] ⑤ 自绘: 尺寸为 0，跳过");
            return;
        }
        final Bitmap bitmap;
        try {
            float scale = Math.min(1f, 240f / Math.max(width, height));
            int w = Math.max(1, Math.round(width * scale));
            int h = Math.max(1, Math.round(height * scale));
            bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
            Canvas canvas = new Canvas(bitmap);
            canvas.scale(scale, scale);
            web.draw(canvas);
        } catch (Throwable error) {
            sink.write("[snap] ⑤ 自绘: 失败 " + error.getClass().getSimpleName());
            return;
        }
        STATS.execute(new Runnable() {
            @Override
            public void run() {
                try {
                    sink.write("[snap] ⑤ 自绘: 非白 " + nonWhitePermille(bitmap) + "‰");
                } finally {
                    bitmap.recycle();
                }
            }
        });
    }

    // PixelCopy 直接缩放至目标尺寸。无需先在主线程分配一整屏的 ARGB 位图。
    static Bitmap sampleBitmap(int width, int height, int maxEdge) {
        float scale = Math.min(1f, maxEdge / (float) Math.max(1, Math.max(width, height)));
        return Bitmap.createBitmap(Math.max(1, Math.round(width * scale)),
                Math.max(1, Math.round(height * scale)), Bitmap.Config.ARGB_8888);
    }

    /** 采样窗口像素。限流，统计走后台。 */
    private void measureScreen(final String reason) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            sink.write("[snap] ⑥ 屏幕: PixelCopy 需要 Android 8+");
            return;
        }
        measureWindowPixels(reason);
    }

    @android.annotation.TargetApi(Build.VERSION_CODES.O)
    private void measureWindowPixels(final String reason) {
        if (!web.isAttachedToWindow() || web.getWidth() <= 0 || web.getHeight() <= 0) {
            sink.write("[snap] ⑥ 屏幕: 窗口未就绪，无法采样");
            return;
        }
        if (!capturing.compareAndSet(false, true)) {
            sink.write("[snap] ⑥ 屏幕: 上一次抓屏未结束，跳过（避免内存峰值）");
            return;
        }
        int[] location = new int[2];
        web.getLocationInWindow(location);
        int width = Math.max(1, web.getWidth());
        int height = Math.max(1, web.getHeight());
        final Bitmap shot;
        try {
            shot = sampleBitmap(width, height, 192);
        } catch (Throwable error) {
            capturing.set(false);
            sink.write("[snap] ⑥ 屏幕: 分配失败 " + error.getClass().getSimpleName());
            return;
        }
        try {
            PixelCopy.request(activity.getWindow(),
                    new android.graphics.Rect(location[0], location[1],
                            location[0] + width, location[1] + height), shot,
                    new PixelCopy.OnPixelCopyFinishedListener() {
                        @Override
                        public void onPixelCopyFinished(final int copyResult) {
                            STATS.execute(new Runnable() {
                                @Override
                                public void run() {
                                    try {
                                        if (copyResult != PixelCopy.SUCCESS) {
                                            sink.write("[snap] ⑥ 屏幕: 抓取失败 code=" + copyResult
                                                    + "（不能据此判白）");
                                            return;
                                        }
                                        sink.write("[snap] ⑥ 窗口: 非白 " + nonWhitePermille(shot) + "‰");
                                    } finally {
                                        shot.recycle();
                                        capturing.set(false);
                                    }
                                }
                            });
                        }
                    }, handler);
        } catch (Exception error) {
            shot.recycle();
            capturing.set(false);
            sink.write("[snap] ⑥ 屏幕: 异常 " + error.getClass().getSimpleName());
        }
    }

    /** 页面自身状态：只取结构性信息，不取任何文本内容 */
    private void measurePage(final String reason) {
        final String script = "(function(){try{"
                + "var root=document.getElementById('root');"
                + "var cs=root?getComputedStyle(root):null;"
                + "return JSON.stringify({"
                + "vs:document.visibilityState,"
                + "scrollY:Math.round(window.scrollY||0),"
                + "vw:window.innerWidth,vh:window.innerHeight,"
                + "dvh:(window.CSS&&CSS.supports)?CSS.supports('height','100dvh'):null,"
                + "rootChildren:root?root.childElementCount:-1,"
                + "rootDisplay:cs?cs.display:null,"
                + "rootVisibility:cs?cs.visibility:null,"
                + "rootOpacity:cs?cs.opacity:null,"
                + "rootRect:root?(function(r){return Math.round(r.width)+'x'+Math.round(r.height)})(root.getBoundingClientRect()):null,"
                // #root 自己有 height:100%，塌陷的是外壳 .frame，所以必须单独量它
                + "frameRect:(function(){var all=document.querySelectorAll('[class]');var f=null;for(var i=0;i<all.length;i++){if((all[i].className+'').indexOf('frame')>=0){f=all[i];break;}}"
                + "if(!f)return null;var r=f.getBoundingClientRect();var cs=getComputedStyle(f);"
                + "return {w:Math.round(r.width),h:Math.round(r.height),cssH:cs.height,overflow:cs.overflow};})(),"
                // 地标：找第一个「有文字、面积够大、在视口内」的元素，返回它的矩形。
                // 全屏墨量在欢迎页上区分不出「画了」与「没画」，必须量 DOM 指定位置的像素。
                + "landmark:(function(){"
                + "var all=document.querySelectorAll('h1,h2,h3,p,span,div,button');"
                + "for(var i=0;i<all.length;i++){var el=all[i];"
                + "var t=(el.textContent||'').trim();if(t.length<2||t.length>60)continue;"
                + "var r=el.getBoundingClientRect();"
                + "if(r.width<40||r.height<10)continue;"
                + "if(r.top<0||r.bottom>window.innerHeight||r.left<0||r.right>window.innerWidth)continue;"
                // 收起的侧栏仍在 DOM 中。只采样当前可见且未被弹窗或遮罩覆盖的元素。
                + "if(el.closest('[inert],[aria-hidden=true]'))continue;"
                + "var c=getComputedStyle(el);if(c.visibility!=='visible'||c.display==='none')continue;"
                + "var hit=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);"
                + "if(!hit||!el.contains(hit))continue;"
                + "return {x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height),tag:el.tagName.toLowerCase()};}"
                + "return null;})()"
                + "})}catch(e){return '" + "{\"err\":\"probe\"}" + "'}})()";
        web.evaluateJavascript(script, new ValueCallback<String>() {
            @Override
            public void onReceiveValue(String value) {
                if (disposedFlag) {
                    return;
                }
                String json = unwrapJsString(value);
                sink.write("[snap] ⑦ 页面: " + json);
                measureLandmark(json);
            }
        });
    }

    /** evaluateJavascript 回的是「带引号的 JSON 字符串」，要先解包再当对象解析 */
    private static String unwrapJsString(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        if (trimmed.isEmpty() || "null".equals(trimmed)) {
            return null;
        }
        if (trimmed.startsWith("\"") && trimmed.endsWith("\"") && trimmed.length() > 1) {
            try {
                Object decoded = new org.json.JSONTokener(trimmed).nextValue();
                return String.valueOf(decoded);
            } catch (Exception error) {
                return trimmed;
            }
        }
        return trimmed;
    }

    /**
     * 按 DOM 的文字区域采样，记录亮度的最小值、平均值和标准差。
     * 不同主题的背景不同，需结合视图状态和页面布局判断。
     */
    private void measureLandmark(String pageJson) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || pageJson == null) {
            return;
        }
        measureLandmarkPixels(pageJson);
    }

    @android.annotation.TargetApi(Build.VERSION_CODES.O)
    private void measureLandmarkPixels(String pageJson) {
        String tag = "?";
        try {
            org.json.JSONObject root = new org.json.JSONObject(pageJson);
            org.json.JSONObject landmark = root.optJSONObject("landmark");
            if (landmark == null) {
                sink.write("[snap] ⑧ 地标: 页面上没有可用的文字元素");
                return;
            }
            // DOM 坐标是 CSS 像素，按 web 的缩放换算到视图像素
            float scaleX = web.getWidth() / (float) Math.max(1, root.optDouble("vw", web.getWidth()));
            float scaleY = web.getHeight() / (float) Math.max(1, root.optDouble("vh", web.getHeight()));
            int[] location = new int[2];
            web.getLocationInWindow(location);
            int left = Math.round((float) landmark.optDouble("x") * scaleX);
            int top = Math.round((float) landmark.optDouble("y") * scaleY);
            int w = Math.min(web.getWidth() - left, Math.round((float) landmark.optDouble("w") * scaleX));
            int h = Math.min(web.getHeight() - top, Math.round((float) landmark.optDouble("h") * scaleY));
            if (!web.isAttachedToWindow() || left < 0 || top < 0 || w < 4 || h < 4) {
                sink.write("[snap] ⑧ 地标: 区域已不可见");
                return;
            }
            int x = location[0] + left;
            int y = location[1] + top;
            tag = landmark.optString("tag", "?");
            final String label = tag;
            final int boxW = w;
            final int boxH = h;
            final Bitmap shot;
            try {
                shot = sampleBitmap(w, h, 384);
            } catch (Throwable error) {
                sink.write("[snap] ⑧ 地标(" + tag + "): 分配失败 " + error.getClass().getSimpleName());
                return;
            }
            try {
                PixelCopy.request(activity.getWindow(),
                    new android.graphics.Rect(x, y, x + w, y + h), shot,
                    new PixelCopy.OnPixelCopyFinishedListener() {
                        @Override
                        public void onPixelCopyFinished(final int copyResult) {
                            STATS.execute(new Runnable() {
                                @Override
                                public void run() {
                                    try {
                                        if (copyResult != PixelCopy.SUCCESS) {
                                            sink.write("[snap] ⑧ 地标(" + label + "): 抓取失败 code="
                                                    + copyResult);
                                            return;
                                        }
                                        long sum = 0;
                                        long sumSq = 0;
                                        int count = 0;
                                        int min = 255;
                                        for (int py = 0; py < shot.getHeight(); py += 2) {
                                            for (int px = 0; px < shot.getWidth(); px += 2) {
                                                int color = shot.getPixel(px, py);
                                                int lum = (Color.red(color) + Color.green(color)
                                                        + Color.blue(color)) / 3;
                                                sum += lum;
                                                sumSq += (long) lum * lum;
                                                count += 1;
                                                if (lum < min) {
                                                    min = lum;
                                                }
                                            }
                                        }
                                        if (count == 0) {
                                            sink.write("[snap] ⑧ 地标(" + label + "): 采样为空");
                                            return;
                                        }
                                        double mean = sum / (double) count;
                                        double variance = Math.max(0, sumSq / (double) count - mean * mean);
                                        int std = (int) Math.round(Math.sqrt(variance));
                                        sink.write("[snap] ⑧ 地标(" + label + " " + boxW + "x" + boxH + ")"
                                                + ": minLum=" + min + " mean=" + Math.round(mean)
                                                + " std=" + std);
                                    } finally {
                                        shot.recycle();
                                    }
                                }
                            });
                        }
                    }, handler);
            } catch (RuntimeException error) {
                shot.recycle();
                sink.write("[snap] ⑧ 地标(" + tag + "): 采样失败 " + error.getClass().getSimpleName());
            }
        } catch (Exception error) {
            sink.write("[snap] ⑧ 地标(" + tag + "): 解析失败 " + error.getClass().getSimpleName());
        }
    }

    private static int nonWhitePermille(Bitmap bitmap) {
        int nonWhite = 0;
        int sampled = 0;
        for (int y = 0; y < bitmap.getHeight(); y += 2) {
            for (int x = 0; x < bitmap.getWidth(); x += 2) {
                int color = bitmap.getPixel(x, y);
                int level = (Color.red(color) + Color.green(color) + Color.blue(color)) / 3;
                sampled += 1;
                if (level < 240) {
                    nonWhite += 1;
                }
            }
        }
        return sampled == 0 ? 0 : nonWhite * 1000 / sampled;
    }

    /** String.join 是 API 26；minSdk 21 的低版本诊断采集也要能跑。 */
    private static String join(List<String> parts, String separator) {
        StringBuilder builder = new StringBuilder();
        for (int i = 0; i < parts.size(); i += 1) {
            if (i > 0) {
                builder.append(separator);
            }
            builder.append(parts.get(i));
        }
        return builder.toString();
    }

}
