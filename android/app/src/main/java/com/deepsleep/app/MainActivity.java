package com.deepsleep.app;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ConsoleMessage;
import android.webkit.WebChromeClient;
import android.util.Log;
import android.webkit.ValueCallback;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.os.Message;
import android.webkit.JavascriptInterface;
import android.os.StrictMode;
import android.database.Cursor;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.provider.MediaStore;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileWriter;
import android.util.Base64;
import android.app.Activity;
import android.app.UiModeManager;
import android.content.Intent;
import android.content.res.Configuration;
import android.net.Uri;

import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.Collections;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;

/**
 * 用本地 HTTP 服务把 assets 里的前端喂给 WebView。
 *
 * 为什么不用 file://：WebView 的 file:// 源算 "null"，请求 api.deepseek.com 会被 CORS 拦，
 * 而且 localStorage/IndexedDB 在 file:// 下行为不一致。起一个 127.0.0.1 的回环服务，
 * 前端就有一个正常的 http 源，行为跟浏览器里一致。
 */
public class MainActivity extends Activity {
    private static final String TAG = "deepsleep";
    // 端口只在 app/build.gradle.kts 的 flavor 里定义一处：稳定线 8731、试验线 8732。
    // 端口就是 WebView 的 origin，换端口等于换存储命名空间（见 flavor 上的注释）。
    private static final int PORT = BuildConfig.PORT;
    private static final int REQ_FILE_CHOOSER = 1001;
    private static final int REQ_CAMERA = 1002;
    private static final int REQ_SAVE_ARCHIVE = 1003;
    /** 系统相册（Photo Picker，API 33+） */
    private static final int REQ_PICK_IMAGES = 1004;
    /** 相册多选的请求上限；实际会与系统上限取小 */
    private static final int PICK_IMAGES_MAX = 50;

    /**
     * 日志前缀用的 ISO 时间。
     *
     * 必须用 API 21 可用的实现：`Date.toInstant()` 与 `java.time` 都是 API 26+，
     * 在 21–25 的设备上会抛 NoSuchMethodError / NoClassDefFoundError（编译期看不出来）。
     */
    private static String javaDate() {
        java.text.SimpleDateFormat format =
                new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US);
        format.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
        return format.format(new java.util.Date());
    }

    /**
     * 从 Activity 结果里取回选中的 URI。
     *
     * 故意不用 `FileChooserParams.parseResult`：它只保证认得 `createIntent()` 的产物，
     * 对我们自己发的 OPEN_DOCUMENT / Photo Picker 结果槽位没有承诺。
     * 实测 Redmi（Android 16）上出现过 `code=-1` 但 `parseResult` 返回 null——
     * 页面上就是「选完图什么都没发生」。这里按槽位逐个取：
     * ClipData（多选）→ data（单选），并且只收 `content://`。
     */
    private Uri[] extractUris(int resultCode, Intent data, boolean hadCallback) {
        boolean hasData = data != null;
        int clipCount = 0;
        Uri single = hasData ? data.getData() : null;
        java.util.LinkedHashSet<Uri> uris = new java.util.LinkedHashSet<>();
        if (hasData) {
            android.content.ClipData clip = data.getClipData();
            if (clip != null) {
                clipCount = clip.getItemCount();
                for (int i = 0; i < clipCount; i += 1) {
                    addContentUri(uris, clip.getItemAt(i).getUri());
                }
            }
            addContentUri(uris, single);
        }
        appendLogLine(javaDate() + " INFO [chooser] result"
                + " code=" + resultCode
                + " hasData=" + hasData
                + " clip=" + clipCount
                + " single=" + (single != null)
                + " delivered=" + uris.size()
                + " callback=" + hadCallback);
        if (resultCode != RESULT_OK || uris.isEmpty()) {
            if (resultCode == RESULT_OK) {
                // 明确告诉 JS：系统回了成功但没给文件，用户需要重选
                appendLogLine(javaDate() + " WARN [chooser] ok without uri, ask user to reselect");
            }
            return null;
        }
        return uris.toArray(new Uri[0]);
    }

    private static void addContentUri(java.util.Set<Uri> uris, Uri uri) {
        if (uri != null && "content".equals(uri.getScheme())) {
            uris.add(uri);
        }
    }
    private File cameraOutput;
    private PermissionRequest pendingAudioRequest;
    private static final int REQ_RECORD_AUDIO = 2001;
    private ValueCallback<Uri[]> filePathCallback;
    private WebView web;
    private android.widget.ProgressBar launchProgress;
    private final Runnable hideLaunchProgress = this::finishLaunchProgress;
    private final Runnable showLaunchProgress = () -> {
        if (isFinishing() || isDestroyed() || web == null || launchProgress != null) return;
        int size = Math.round(30 * getResources().getDisplayMetrics().density);
        launchProgress = new android.widget.ProgressBar(this);
        launchProgress.setIndeterminateTintList(android.content.res.ColorStateList.valueOf(Color.rgb(82, 131, 246)));
        addContentView(launchProgress, new android.widget.FrameLayout.LayoutParams(
                size, size, android.view.Gravity.CENTER));
        web.postDelayed(hideLaunchProgress, 8000);
    };

    private void finishLaunchProgress() {
        if (web != null) {
            web.removeCallbacks(showLaunchProgress);
            web.removeCallbacks(hideLaunchProgress);
        }
        if (launchProgress == null) return;
        ViewGroup parent = (ViewGroup) launchProgress.getParent();
        if (parent != null) parent.removeView(launchProgress);
        launchProgress = null;
    }
    private boolean waitingForForegroundFocus;
    private long foregroundFrameRequest;
    private Runnable pendingBack;
    /** 强引用 JS 桥对象：只被行内表达式引用的话，GC 之后桥就失效了（见 addJavascriptInterface 处的注释）。 */
    private Object nativeBridge;
    private PrivateBackups privateBackups;
    private ChatRecovery recovery;
    private RollingRecovery rolling;
    /** 白屏诊断与自动恢复 */
    private BlankScreenGuard blankGuard;
    /** 渲染进程重建次数：只在本进程内累计，页面正常加载后归零（不能持久化，否则装一次就永久用完） */
    private static int rendererRebuilds = 0;
    /** 一次性诊断快照（白屏定案用） */
    private DiagnosticSnapshot snapshot;

    /** 诊断快照专用：以 [snap] 前缀落盘，便于导出后整段抓取 */
    void logSnapshot(String line) {
        appendLogLine(javaDate() + " " + line);
    }

    /** 原生侧自己的日志（本地服务、生命周期等），与守卫的 [blank] 区分开 */
    void logNative(String line) {
        appendLogLine(javaDate() + " INFO [native] " + line);
    }

    /**
     * 供 BlankScreenGuard 等辅助类写日志。
     *
     * 之前这里只打 Log.i、不进日志文件，结果白屏守卫的判断在导出日志里完全看不到，
     * 排查等于盲飞——所以必须同时落盘。
     */
    void logFromGuard(String line) {
        android.util.Log.i(TAG, line);
        appendLogLine(javaDate() + " INFO [blank] " + line);
    }

    // ---- 运行日志：前端把已脱敏的行交过来，这里顺序写到外部私有目录（用户能翻到） ----
    private static final String LOG_FILE = "deepsleep.log";
    /** 单文件上限；超了滚成 .1，只留一份历史，别把用户空间吃掉 */
    private static final long LOG_MAX_BYTES = 2L * 1024 * 1024;
    private final Object logLock = new Object();

    private File logDir() {
        File base = getExternalFilesDir("logs");
        if (base == null) {
            // 外部存储不可用时退回内部目录：用户翻不到，但日志不丢
            base = new File(getFilesDir(), "logs");
        }
        if (!base.exists() && !base.mkdirs()) {
            return null;
        }
        return base;
    }

    /** 读取日志文件尾部（最多 maxChars 个字符）；文件不存在返回空串 */
    private String readLogTailInternal(int maxChars) {
        File dir = logDir();
        if (dir == null) {
            return "";
        }
        File file = new File(dir, LOG_FILE);
        int limit = maxChars <= 0 ? 4000 : Math.min(maxChars, 256 * 1024);
        String tail = readLogPart(file, limit);
        int remaining = limit - (int) Math.min(limit, file.length());
        if (remaining > 0) {
            return readLogPart(new File(dir, LOG_FILE + ".1"), remaining) + tail;
        }
        return tail;
    }

    private String readLogPart(File file, int limit) {
        if (!file.isFile()) return "";
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(file, "r")) {
            long length = raf.length();
            int take = (int) Math.min(length, limit);
            byte[] buffer = new byte[take];
            long start = length - take;
            raf.seek(start == 0 ? 0 : start - 1);
            boolean partial = start > 0 && raf.read() != '\n';
            raf.readFully(buffer);
            // 从中间切会劈开多字节字符，导致首行乱码：退到第一个换行之后
            int offset = 0;
            if (partial) {
                while (offset < take && buffer[offset++] != '\n') {
                    // Skip the incomplete first record, including its newline.
                }
            }
            return new String(buffer, offset, take - offset,
                    java.nio.charset.StandardCharsets.UTF_8);
        } catch (IOException error) {
            Log.w(TAG, "readLogTail failed: " + error.getClass().getSimpleName());
            return "";
        }
    }

    /** 追加一行；任何 IO 异常都吞掉——日志本身不该影响主流程 */
    private void appendLogLine(String line) {
        File dir = logDir();
        if (dir == null || line == null) {
            return;
        }
        synchronized (logLock) {
            File file = new File(dir, LOG_FILE);
            try {
                if (file.length() > LOG_MAX_BYTES) {
                    File rotated = new File(dir, LOG_FILE + ".1");
                    if (rotated.exists()) {
                        //noinspection ResultOfMethodCallIgnored
                        rotated.delete();
                    }
                    //noinspection ResultOfMethodCallIgnored
                    file.renameTo(rotated);
                }
                FileWriter writer = new FileWriter(file, true);
                try {
                    writer.write(line);
                    writer.write('\n');
                } finally {
                    writer.close();
                }
            } catch (Exception error) {
                Log.w(TAG, "appendLog failed: " + error.getClass().getSimpleName());
            }
        }
    }

    // ---- 归档保存：前端把导出的 ZIP 分块交过来，这里通过 SAF 打开的输出流顺序写盘 ----
    // 为什么需要它：WebView 里 `URL.createObjectURL(blob)` + `a.click()` 什么都不会发生
    // （没有 DownloadListener），导出的包必须由原生侧落盘，另一个 App / 官方网页版才拿得到。
    private static final int ARCHIVE_IDLE = 0;
    /** SAF 界面已拉起，等用户选位置。 */
    private static final int ARCHIVE_PICKING = 1;
    /** 输出流已打开，可以收块。 */
    private static final int ARCHIVE_OPEN = 2;
    private static final int ARCHIVE_FAILED = 3;
    /** 队列最多压 8 块（每块 ≤ 512 KiB 原文，约 4 MiB）：满了让 JS 退一步重试，不阻塞 JS 线程。 */
    private static final int ARCHIVE_QUEUE_CHUNKS = 8;
    /** finish/abort 等写线程收尾的上限；队列很浅，正常几十毫秒就结束。 */
    private static final long ARCHIVE_STOP_MS = 20000L;

    private final Object archiveLock = new Object();
    private final BlockingQueue<String> archiveQueue = new ArrayBlockingQueue<>(ARCHIVE_QUEUE_CHUNKS);
    private volatile int archiveState = ARCHIVE_IDLE;
    /** 失败原因，直接回给 JS 拼错误信息；空串表示还没有失败。 */
    private volatile String archiveError = "";
    /** 置位后写线程把队列里剩下的写完就收尾退出。 */
    private volatile boolean archiveStopping;
    /** 写线程已 flush + close，finish 才能给出落点。 */
    private volatile boolean archiveFlushed;
    private String archiveName = "";
    private Uri archiveUri;
    private OutputStream archiveOut;
    private Thread archiveWriter;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        appendLogLine(javaDate() + " INFO [native] onCreate");
        startServer();
        web = new WebView(this);
        String preference = getSharedPreferences("appearance", MODE_PRIVATE).getString("theme", "system");
        applyWebBackground("dark".equals(preference) ||
                ("system".equals(preference) && systemDark()));
        // 不额外加硬件层：LAYER_TYPE_HARDWARE 只是多套一层离屏缓冲，不是「让它画出来」的开关，
        // 反而可能是白屏的诱因之一。BlankScreenGuard 目前只采样写日志，不做自动恢复。
        // 保持默认绘制路径；不根据历史结论强制软件层（会让正常机器的滚动变慢）
        web.setLayerType(View.LAYER_TYPE_NONE, null);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(true);
        s.setTextZoom(100);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        web.setWebViewClient(new WebViewClient() {
            /**
             * 渲染进程被系统回收（导入大归档时最容易触发）后，这个 WebView 已经废了：
             * 不处理的话用户看到的是一张白页，而数据其实已经写进 IndexedDB。
             * 返回 true 表示自己接管：销毁旧实例并重建 Activity。
             */
            @Override
            public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
                    return false;
                }
                boolean crashed = detail.didCrash();
                appendLogLine(javaDate() + " ERROR [native] renderer 被杀 didCrash=" + crashed);
                if (snapshot != null) {
                    snapshot.noteRendererGone(crashed);
                }
                // 把这个已经失效的 WebView 从视图树摘掉再销毁，然后重建 Activity：
                // onCreate 会重新建 WebView 并连本地服务，IndexedDB 里的数据不受影响。
                if (view != null) {
                    ViewGroup parent = (ViewGroup) view.getParent();
                    if (parent != null) {
                        parent.removeView(view);
                    }
                    view.destroy();
                }
                // 渲染进程反复死的时候不能无限重建：一个进程内最多重建 2 次
                int rebuilds = rendererRebuilds;
                if (rebuilds >= 2) {
                    logNative("renderer 连续被杀 " + rebuilds + " 次，停止重建");
                    return false;
                }
                rendererRebuilds = rebuilds + 1;
                recreate();
                return true;
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return handleUrl(view, String.valueOf(request.getUrl()));
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return handleUrl(view, url);
            }

            @Override
            public void onPageCommitVisible(WebView view, String url) {
                appendLogLine(javaDate()
                        + " INFO [native] onPageCommitVisible");
                if (snapshot != null) {
                    snapshot.noteCommitVisible();
                }
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                finishLaunchProgress();
                // 与 JS 的 [boot] 打点对照：能判断白屏是「页面没加载出来」还是「加载了但脚本挂了」
                appendLogLine(javaDate()
                        + " INFO [native] onPageFinished");
                rendererRebuilds = 0;
                if (snapshot != null) {
                    snapshot.notePageFinished();
                }
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request,
                                        WebResourceError error) {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
                    return;
                }
                if (request.isForMainFrame()) finishLaunchProgress();
                appendLogLine(javaDate()
                        + " ERROR [native] onReceivedError " + error.getErrorCode()
                        + " mainFrame=" + request.isForMainFrame());
                if (request.isForMainFrame() && snapshot != null && hasWindowFocus()) {
                    snapshot.capture("load-error");
                }
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            /**
             * 把 JS 的 console 输出转进 logcat。APK 里没有 chrome://inspect，
             * 「导出失败：xxx」这种报错如果只在 WebView 控制台里，`adb logcat` 一无所获。
             */
            @Override
            public boolean onConsoleMessage(ConsoleMessage message) {
                Log.i("deepsleep", message.messageLevel() + " line=" + message.lineNumber());
                return true;
            }
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        boolean mic = false;
                        for (String r : request.getResources()) {
                            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(r)) mic = true;
                        }
                        if (!mic) {
                            request.deny();
                            return;
                        }
                        // 页面已经请求麦克风，但 Android 运行时权限可能还没批；
                        // 先补一次系统授权，拿到结果后再把 WebView 的请求批准掉。
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M
                                && checkSelfPermission(Manifest.permission.RECORD_AUDIO)
                                != PackageManager.PERMISSION_GRANTED) {
                            pendingAudioRequest = request;
                            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_RECORD_AUDIO);
                            return;
                        }
                        request.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                    }
                });
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture,
                                         Message resultMsg) {
                // 页面里的 target=_blank / window.open 默认没有容器，会把用户丢到浏览器里，
                // 回来时又没有返回栈。这里直接在当前 WebView 打开，返回键可以退回对话。
                WebView.HitTestResult result = view.getHitTestResult();
                String data = result == null ? null : result.getExtra();
                if (data != null && (data.startsWith("http://") || data.startsWith("https://"))) {
                    Intent intent = new Intent(MainActivity.this, BrowserActivity.class);
                    intent.putExtra("url", data);
                    startActivity(intent);
                    return true;
                }
                // blob: / data: 这类地址只在本进程的渲染器里有效，交给新窗口也打不开——之前
                // 返回 false 会让 WebView 建出一个空白窗口（黑屏），返回键再把页面历史弹掉，
                // 用户就回到「新对话」了。这里不提供窗口（不调用 sendToTarget），静默丢弃。
                Log.i(TAG, "onCreateWindow dropped");
                return true;
            }

            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                // 没有这个回调，页面里的 <input type=file> 点了不会有任何反应。
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                }
                filePathCallback = callback;
                try {
                    // 用 ACTION_OPEN_DOCUMENT 而不是 params.createIntent()（后者是 GET_CONTENT），
                    // 前者会打开系统文件管理器的分类界面（图片/视频/音频/文档…），并支持多选。
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    // accept 可能有两种形态：真正的 MIME（相册传 image/*）和扩展名列表
                    // （文件传 .pdf,.docx,…）。两者都要能映射成 MIME，否则
                    // `setType("*/*")` 会让相册退化成「全部文件」，用户能点进 HEIC/AVIF
                    // 这类本机解不了的格式——表现就是「选完图什么都没发生」。
                    String[] accept = params.getAcceptTypes();
                    java.util.LinkedHashSet<String> mimes = new java.util.LinkedHashSet<>();
                    if (accept != null) {
                        for (String candidate : accept) {
                            if (candidate == null || candidate.isEmpty()) {
                                continue;
                            }
                            if (candidate.contains("/")) {
                                mimes.add(candidate);
                                continue;
                            }
                            String ext = candidate.startsWith(".") ? candidate.substring(1) : candidate;
                            String mapped = android.webkit.MimeTypeMap.getSingleton()
                                    .getMimeTypeFromExtension(ext.toLowerCase(java.util.Locale.ROOT));
                            if (mapped != null) {
                                mimes.add(mapped);
                            }
                        }
                    }
                    // 相册请求（accept 全是 image/*）走系统 Photo Picker：HyperOS 上
                    // ACTION_OPEN_DOCUMENT 选完可能回 RESULT_OK 但 data 里没有 URI
                    // （实测 [chooser] result code=-1 uris=null），Photo Picker 的回传契约更稳。
                    boolean imageOnly = true;
                    for (String mime : mimes) {
                        if (!mime.startsWith("image/")) {
                            imageOnly = false;
                            break;
                        }
                    }
                    boolean multiple = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
                    if (imageOnly && !mimes.isEmpty()
                            && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                            && !params.isCaptureEnabled()) {
                        try {
                            Intent picker = new Intent(MediaStore.ACTION_PICK_IMAGES);
                            picker.setType("image/*");
                            if (multiple) {
                                int limit = MediaStore.getPickImagesMaxLimit();
                                picker.putExtra(MediaStore.EXTRA_PICK_IMAGES_MAX,
                                        Math.min(PICK_IMAGES_MAX, limit));
                            }
                            appendLogLine(javaDate() + " INFO [chooser] ask picker"
                                    + " multiple=" + multiple + " accept=" + java.util.Arrays.toString(accept));
                            startActivityForResult(picker, REQ_PICK_IMAGES);
                            return true;
                        } catch (Exception pickerError) {
                            // 没有 Photo Picker（旧系统/定制 ROM）→ 落到下面的 OPEN_DOCUMENT
                            appendLogLine(javaDate() + " WARN [chooser] picker unavailable: " + pickerError.getClass().getSimpleName());
                        }
                    }
                    if (mimes.isEmpty()) {
                        intent.setType("*/*");
                    } else if (mimes.size() == 1) {
                        intent.setType(mimes.iterator().next());
                    } else {
                        // 多个具体类型：EXTRA_MIME_TYPES 配合 */* 才是正确的多类型过滤
                        intent.setType("*/*");
                        intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
                    }
                    if (multiple) {
                        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    }
                    appendLogLine(javaDate() + " INFO [chooser] ask"
                            + " accept=" + java.util.Arrays.toString(accept)
                            + " mimes=" + mimes
                            + " mode=" + params.getMode());
                    startActivityForResult(intent, REQ_FILE_CHOOSER);
                    return true;
                } catch (Exception e) {
                    appendLogLine(javaDate() + " ERROR [chooser] launch failed: " + e.getClass().getSimpleName());
                    filePathCallback = null;
                    return false;
                }
            }
        });
        // 必须用字段强引用这个对象：`addJavascriptInterface` 传一个行内匿名对象时，
        // GC 之后 JS 侧的调用会报 “Java bridge method can't be invoked on a non-injected object”
        // ——导入 364 MB 归档之后内存压力一大就复现，导出正好撞上。
        if (privateBackups == null) privateBackups = new PrivateBackups(getNoBackupFilesDir());
        if (recovery == null) recovery = new ChatRecovery(getNoBackupFilesDir());
        if (rolling == null) rolling = new RollingRecovery(getNoBackupFilesDir());
        class NativeBridge {
            @JavascriptInterface public String listRecovery() { return recovery.list(); }
            @JavascriptInterface public String beginRecovery(String id, String slot, long offset) {
                return "0".equals(slot) ? "" : recovery.begin(id, slot, offset);
            }
            @JavascriptInterface public boolean appendRecovery(String chunk) { return recovery.append(chunk); }
            @JavascriptInterface public long finishRecovery() { return recovery.finish(); }
            @JavascriptInterface public void abortRecovery() { recovery.abort(); }
            @JavascriptInterface public String readRecovery(String name, long offset, int size) {
                return recovery.read(name, offset, size);
            }
            @JavascriptInterface public String rollingName(String id) { return id == null ? "" : ChatRecovery.key(id) + ".0.jsonl"; }
            @JavascriptInterface public String beginRolling(String id, long offset) { return rolling.begin(id, offset); }
            @JavascriptInterface public int pushRolling(String chunk) { return rolling.push(chunk); }
            @JavascriptInterface public long rollingResult() { return rolling.result(); }
            @JavascriptInterface public void cancelRolling() { rolling.cancel(); }
            @JavascriptInterface public boolean removeRecovery(String name) {
                if (name == null) return false;
                rolling.beforeDelete(name);
                return recovery.remove(name);
            }
            @JavascriptInterface public void forgetRecovery(String id) {
                if (id == null) return;
                rolling.beforeDelete(ChatRecovery.key(id) + ".0.jsonl");
                if (!recovery.forget(id)) logNative("会话副本未能全部删除");
            }
            @JavascriptInterface public void clearRecovery() {
                rolling.beforeDelete(null);
                if (!recovery.forget(null)) logNative("恢复目录未能完全清理");
            }
            @JavascriptInterface public long storageFreeBytes() { return getNoBackupFilesDir().getUsableSpace(); }
            @JavascriptInterface public boolean isSystemDark() { return systemDark(); }
            @JavascriptInterface public void setThemePreference(String theme) {
                if ("dark".equals(theme) || "light".equals(theme) || "system".equals(theme)) {
                    getSharedPreferences("appearance", MODE_PRIVATE).edit().putString("theme", theme).apply();
                    runOnUiThread(() -> syncLaunchTheme(theme));
                }
            }
            @JavascriptInterface public void setWebThemeDark(boolean dark) {
                runOnUiThread(() -> applyWebBackground(dark));
            }
            @JavascriptInterface public String listPrivateBackups() { return privateBackups.list(); }
            @JavascriptInterface public boolean beginPrivateBackup() { return privateBackups.begin(); }
            @JavascriptInterface public boolean appendPrivateBackup(String value) { return privateBackups.append(value); }
            @JavascriptInterface public boolean finishPrivateBackup() { return privateBackups.finish(); }
            @JavascriptInterface public void abortPrivateBackup() { privateBackups.abort(); }
            @JavascriptInterface public String readPrivateBackup(String name, long offset, int length) {
                return privateBackups.read(name, offset, length);
            }

            @JavascriptInterface
            public String readStorageWatermark() {
                return getSharedPreferences("storage-health", MODE_PRIVATE).getString("watermark", "");
            }

            @JavascriptInterface
            public void writeStorageWatermark(int count, int version, String action) {
                if (count < 0 || version < 1 || action == null || !action.matches("save|delete|clear|import")) {
                    return;
                }
                String value = "{\"count\":" + count + ",\"dbVersion\":" + version
                        + ",\"port\":" + PORT + ",\"lastSavedAt\":" + System.currentTimeMillis()
                        + ",\"action\":\"" + action + "\"}";
                getSharedPreferences("storage-health", MODE_PRIVATE).edit().putString("watermark", value).apply();
            }

            @JavascriptInterface
            public String getOpenCodeNonce() {
                return OpenCodeTransport.NONCE;
            }

            @JavascriptInterface
            public boolean hasNativePicker() {
                return true;
            }

            /**
             * 运行环境快照，供 JS 在启动时写进日志。
             *
             * 「同一张图、同一版本，一台设备正常、另一台失败」这类故障只能靠它判：
             * WebView 版本决定有没有 createImageBitmap / Blob.arrayBuffer，
             * SDK 级别决定能否用 ImageDecoder。
             */
            @JavascriptInterface
            public String getEnvironment() {
                org.json.JSONObject json = new org.json.JSONObject();
                try {
                    json.put("sdkInt", android.os.Build.VERSION.SDK_INT);
                    json.put("release", android.os.Build.VERSION.RELEASE);
                    json.put("model", android.os.Build.MODEL);
                    json.put("brand", android.os.Build.BRAND);
                    if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O) {
                        android.content.pm.PackageInfo webViewInfo =
                                android.webkit.WebView.getCurrentWebViewPackage();
                        if (webViewInfo != null) {
                            json.put("webviewPackage", webViewInfo.packageName);
                            json.put("webviewVersion", webViewInfo.versionName);
                        }
                    }
                    android.content.pm.PackageInfo self =
                            getPackageManager().getPackageInfo(getPackageName(), 0);
                    // getLongVersionCode() 是 API 28+；老设备上调它会抛 NoSuchMethodError
                    // （那是 Error 不是 Exception，catch (Exception) 接不住），必须按 SDK 分支
                    if (android.os.Build.VERSION.SDK_INT >= 28) {
                        json.put("versionCode", self.getLongVersionCode());
                    } else {
                        json.put("versionCode", (long) self.versionCode);
                    }
                    json.put("versionName", self.versionName);
                    json.put("rendererRebuilds", rendererRebuilds);
                } catch (Exception ignored) {
                    // 拿不到就不写：日志缺字段不影响主流程
                }
                return json.toString();
            }

            @JavascriptInterface
            public void takePhoto() {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        openCamera();
                    }
                });
            }

            /**
             * 导出的 ZIP 分块落地。
             *
             * 这些方法在 WebView 的 JavaBridge 线程上同步返回：除了拉起 SAF 界面必须回主线程，
             * 其余只碰内存里的队列，真正的写盘在 archiveWriter 上，不占主线程。
             */
            @JavascriptInterface
            public boolean beginArchiveSave(String name) {
                boolean accepted = startArchiveSave(name);
                // 桥上的每一步都留痕：APK 里没有 chrome://inspect，导出出问题只能看 logcat。
                Log.i(TAG, "beginArchiveSave accepted=" + accepted + " state=" + archiveState);
                return accepted;
            }

            @JavascriptInterface
            public boolean isArchiveSaveReady() {
                return archiveState == ARCHIVE_OPEN;
            }

            /** 失败原因；空串表示还没失败（用户正在选位置时也是空串）。 */
            @JavascriptInterface
            public String getArchiveSaveError() {
                return archiveError;
            }

            @JavascriptInterface
            public boolean writeArchiveChunk(String base64) {
                boolean accepted = enqueueArchiveChunk(base64);
                if (!accepted) {
                    Log.w(TAG, "writeArchiveChunk rejected state=" + archiveState);
                }
                return accepted;
            }

            @JavascriptInterface
            public String finishArchiveSave() {
                String path = completeArchiveSave();
                Log.i(TAG, "finishArchiveSave saved=" + (path != null && !path.isEmpty()));
                return path;
            }

            @JavascriptInterface
            public void abortArchiveSave() {
                if (archiveState != ARCHIVE_IDLE) {
                    settleArchiveSave("aborted");
                }
            }

            /**
             * 前端运行日志落盘：写到 Android/data/<包名>/files/logs/deepsleep.log。
             *
             * 为什么 logcat 不够：群里反馈问题的人不会 adb，能让他们用文件管理器翻到
             * 这个目录把文件发过来才是最现实的路径；logcat 只保留最近几分钟。
             * 只接收前端已经脱敏过的行（不含对话正文与 Key）。
             */
            @JavascriptInterface
            public void appendLog(String line) {
                appendLogLine(line);
            }

            /**
             * 原生日志的最后 N 行（默认 4000 字符）。导出的日志要同时包含
             * 前端事件与原生 onCreate/onPageFinished，否则只有一半证据。
             */

            /**
             * 写系统剪贴板。
             *
             * WebView 里 `navigator.clipboard.writeText` 经常直接抛 NotAllowedError
             * （缺 clipboard-write 授权、调用链也不一定是用户手势），用户会看到「复制失败」。
             * 走原生最稳。
             */
            @JavascriptInterface
            public boolean copyToClipboard(String text) {
                if (text == null) {
                    return false;
                }
                try {
                    // 先确认拿得到剪贴板服务，拿不到就别谎报成功
                    android.content.ClipboardManager probe =
                            (android.content.ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                    if (probe == null) {
                        return false;
                    }
                    final String value = text;
                    runOnUiThread(new Runnable() {
                        @Override
                        public void run() {
                            android.content.ClipboardManager manager =
                                    (android.content.ClipboardManager)
                                            getSystemService(CLIPBOARD_SERVICE);
                            if (manager != null) {
                                manager.setPrimaryClip(
                                        android.content.ClipData.newPlainText("deepsleep", value));
                            }
                        }
                    });
                    return true;
                } catch (Throwable error) {
                    Log.w(TAG, "copyToClipboard failed: " + error.getClass().getSimpleName());
                    return false;
                }
            }

            /** 原生日志的最后 N 个字符：导出的日志要同时含前端事件与原生生命周期 */
            @JavascriptInterface
            public String readLogTail(int maxChars) {
                synchronized (logLock) {
                    return readLogTailInternal(maxChars);
                }
            }

            /** 日志文件绝对路径，界面上展示给用户，方便自己去找 */
            @JavascriptInterface
            public String getLogPath() {
                File dir = logDir();
                return dir == null ? "" : new File(dir, LOG_FILE).getAbsolutePath();
            }
        }
        NativeBridge bridge = new NativeBridge();
        nativeBridge = bridge;
        web.addJavascriptInterface(bridge, "__deepsleepNative");
        // 守卫只做观测：不切绘制路径、不 recreate。上一版会自动恢复，
        // 在浅色主题（本来就是白底）上被误判成白屏，导致 recreate 无限循环。
        blankGuard = new BlankScreenGuard(this, web, new BlankScreenGuard.Host() {
            @Override
            public void log(String line) {
                logFromGuard(line);
            }
        });
        setContentView(web);
        // 快速启动没有中间画面。慢设备在 WebView 完成首次加载前也能看到进度。
        web.postDelayed(showLaunchProgress, 450);
        blankGuard.attachDrawListener();
        snapshot = new DiagnosticSnapshot(this, web, new DiagnosticSnapshot.Sink() {
            @Override
            public void write(String block) {
                for (String line : block.split("\n")) {
                    if (!line.isEmpty()) {
                        logSnapshot(line);
                    }
                }
            }
        });
        snapshot.attachListeners();
        // 不在启动时申请麦克风：只有页面真的发起 audio capture 请求时，
        // onPermissionRequest 里再补 RECORD_AUDIO 的系统授权（见 REQ_RECORD_AUDIO 流程）。
        web.loadUrl("http://127.0.0.1:" + PORT + "/index.html");
        appendLogLine(javaDate() + " INFO [native] loadUrl " + PORT);
    }

    /**
     * 唤起系统相机并把原图写进应用缓存。
     *
     * WebView 的 <input capture> 在多数国产 ROM 上不会拉起相机，所以相机走原生 Intent；
     * Android 7 之后 FileUriExposure 会拦下 file:// 的 EXTRA_OUTPUT，这里只为这一次
     * 调用临时放开（应用私有缓存目录，不接受外部输入）。
     */
    /** 本地资源站内跳转；外部链接也留在当前 WebView，保证返回键能退回对话。 */
    private boolean handleUrl(WebView view, String url) {
        if (url == null) {
            return false;
        }
        if (url.startsWith("http://127.0.0.1:" + PORT)) {
            return false;
        }
        if (url.startsWith("http://") || url.startsWith("https://")) {
            // 单独开一个浏览 Activity：对话页保持原状，返回时不会重新加载 SPA。
            Intent intent = new Intent(this, BrowserActivity.class);
            intent.putExtra("url", url);
            startActivity(intent);
            return true;
        }
        return false;
    }

    private void openCamera() {
        try {
            cameraOutput = new File(getCacheDir(), "photo_" + System.currentTimeMillis() + ".jpg");
            StrictMode.VmPolicy.Builder builder = new StrictMode.VmPolicy.Builder();
            StrictMode.setVmPolicy(builder.build());
            Intent intent = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
            intent.putExtra(MediaStore.EXTRA_OUTPUT, Uri.fromFile(cameraOutput));
            startActivityForResult(intent, REQ_CAMERA);
        } catch (Exception error) {
            cameraOutput = null;
        }
    }

    private void deliverPhoto(File file) {
        try {
            byte[] bytes = new byte[(int) file.length()];
            FileInputStream input = new FileInputStream(file);
            input.read(bytes);
            input.close();
            String base64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
            final String script = "window.__deepsleepPhoto && window.__deepsleepPhoto('" + base64 + "','"
                    + file.getName() + "')";
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    web.evaluateJavascript(script, null);
                }
            });
        } catch (Exception ignored) {
        } finally {
            if (file.exists()) file.delete();
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_RECORD_AUDIO) {
            return;
        }
        PermissionRequest pending = pendingAudioRequest;
        pendingAudioRequest = null;
        if (pending == null) {
            return;
        }
        boolean granted = grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED;
        if (granted) {
            pending.grant(new String[]{PermissionRequest.RESOURCE_AUDIO_CAPTURE});
        } else {
            pending.deny();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_SAVE_ARCHIVE) {
            openArchiveTarget(resultCode, data);
            return;
        }
        if (requestCode == REQ_CAMERA) {
            if (resultCode == RESULT_OK && cameraOutput != null && cameraOutput.length() > 0) {
                deliverPhoto(cameraOutput);
            }
            cameraOutput = null;
            return;
        }
        if (requestCode == REQ_FILE_CHOOSER || requestCode == REQ_PICK_IMAGES) {
            // 先把回调从字段里取出并清空：解析或日志任何一步抛错，都必须仍然回调一次，
            // 否则 WebView 侧的 <input type=file> 会一直挂在 pending（点了永远没反应）。
            ValueCallback<Uri[]> pending = filePathCallback;
            filePathCallback = null;
            Uri[] uris = null;
            try {
                // 不用 `FileChooserParams.parseResult`：它配套的是 `createIntent()`，
                // 我们自己发的 OPEN_DOCUMENT / Photo Picker 的结果槽位它不一定认
                // （实测 HyperOS 上 RESULT_OK 但返回 null → 页面收不到文件）。
                uris = extractUris(resultCode, data, pending != null);
            } catch (Exception parseError) {
                appendLogLine(javaDate() + " ERROR [chooser] parse failed: " + parseError.getClass().getSimpleName());
                uris = null;
            }
            if (uris != null) {
                // 把读取权限持久化：导入几百 MB 的归档要跑好几分钟，中途 Activity 重建后
                // content:// 的临时授权就没了，用户得重新选一次文件才能续传。
                // Photo Picker / 云盘等不支持持久授权，失败不影响本次使用。
                for (Uri uri : uris) {
                    try {
                        getContentResolver().takePersistableUriPermission(
                                uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    } catch (SecurityException | IllegalArgumentException ignored) {
                        // 该 Uri 不支持持久授权，忽略。
                    }
                }
            } else if (resultCode == RESULT_OK) {
                // 系统说「成功」却没给文件：明确提示重选，别让用户以为是 App 卡了
                android.widget.Toast.makeText(this, "未收到文件，请重选", android.widget.Toast.LENGTH_SHORT).show();
            }
            if (pending != null) {
                pending.onReceiveValue(uris);
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private boolean systemDark() {
        return (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
    }

    /** Android 12+ draws its own splash before the Activity can set window colors. */
    private void syncLaunchTheme(String preference) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || isFinishing() || isDestroyed()) return;
        android.content.SharedPreferences appearance = getSharedPreferences("appearance", MODE_PRIVATE);
        if (preference.equals(appearance.getString("launchTheme", "system"))) return;
        int mode = "dark".equals(preference) ? UiModeManager.MODE_NIGHT_YES :
                "light".equals(preference) ? UiModeManager.MODE_NIGHT_NO : UiModeManager.MODE_NIGHT_AUTO;
        try {
            getSystemService(UiModeManager.class).setApplicationNightMode(mode);
            appearance.edit().putString("launchTheme", preference).apply();
        } catch (RuntimeException e) {
            logNative("无法同步启动主题 " + e.getClass().getSimpleName());
        }
    }

    private void applyWebBackground(boolean dark) {
        if (isDestroyed()) return;
        int color = dark ? Color.rgb(21, 21, 23) : Color.WHITE;
        getWindow().setBackgroundDrawable(new ColorDrawable(color));
        getWindow().setStatusBarColor(Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? color : Color.BLACK);
        getWindow().setNavigationBarColor(Build.VERSION.SDK_INT >= Build.VERSION_CODES.O ? color : Color.BLACK);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            View decor = getWindow().getDecorView();
            int flags = decor.getSystemUiVisibility();
            int lightBars = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                lightBars |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            }
            decor.setSystemUiVisibility(dark ? flags & ~lightBars : flags | lightBars);
        }
        if (web != null) {
            web.setBackgroundColor(color);
        }
    }

    @Override
    protected void onPause() {
        cancelPendingBack();
        appendLogLine(javaDate() + " INFO [native] onPause"
                + " hasFocus=" + hasWindowFocus() + " webViewShown=" + (web != null && web.isShown()));
        waitingForForegroundFocus = false;
        foregroundFrameRequest++;
        // Leave WebView timers running so a reply can continue while the app is in the background.
        super.onPause();
    }

    @Override
    protected void onStop() {
        appendLogLine(javaDate() + " INFO [native] onStop");
        super.onStop();
    }

    @Override
    protected void onResume() {
        super.onResume();
        appendLogLine(javaDate() + " INFO [native] onResume");
        if (web != null) {
            web.resumeTimers();
            waitingForForegroundFocus = true;
            requestForegroundFrame();
        }
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            requestForegroundFrame();
        }
    }

    private void requestForegroundFrame() {
        final WebView current = web;
        if (!waitingForForegroundFocus || current == null || !hasWindowFocus() || !current.isShown()) {
            return;
        }
        waitingForForegroundFocus = false;
        current.postInvalidateOnAnimation();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || snapshot == null || !snapshot.pageCommitted()) {
            return;
        }
        observeForegroundFrame(current);
    }

    @android.annotation.TargetApi(Build.VERSION_CODES.M)
    private void observeForegroundFrame(final WebView current) {
        final long frameId = ++foregroundFrameRequest;
        final long start = android.os.SystemClock.elapsedRealtime();
        current.postVisualStateCallback(frameId, new WebView.VisualStateCallback() {
            @Override
            public void onComplete(long id) {
                if (web == current && foregroundFrameRequest == id) {
                    foregroundFrameRequest++;
                    current.postInvalidateOnAnimation();
                    logNative("foreground frame ready in " + (android.os.SystemClock.elapsedRealtime() - start) + "ms");
                }
            }
        });
        current.postDelayed(() -> {
            if (web == current && foregroundFrameRequest == frameId && hasWindowFocus() && current.isShown()) {
                current.postInvalidateOnAnimation();
                logNative("foreground frame callback timed out");
                if (blankGuard != null) {
                    blankGuard.probe("resume-frame-timeout");
                }
            }
        }, 1800L);
    }

    @Override
    public void onConfigurationChanged(Configuration newConfig) {
        appendLogLine(javaDate()
                + " INFO [native] onConfigurationChanged ori=" + newConfig.orientation
                + " uiMode=" + newConfig.uiMode + " w=" + newConfig.screenWidthDp
                + " h=" + newConfig.screenHeightDp + " density=" + newConfig.densityDpi);
        super.onConfigurationChanged(newConfig);
        if (web != null && "system".equals(getSharedPreferences("appearance", MODE_PRIVATE)
                .getString("theme", "system"))) {
            applyWebBackground(systemDark());
            web.evaluateJavascript("window.dispatchEvent(new Event('deepsleep-theme-change'))", null);
        }
    }

    @Override
    protected void onDestroy() {
        cancelPendingBack();
        finishLaunchProgress();
        // 记录销毁原因：recreate 循环的现场全靠这行区分
        appendLogLine(javaDate()
                + " INFO [native] onDestroy isFinishing=" + isFinishing());
        Uri partial = null;
        synchronized (archiveLock) {
            if (archiveState != ARCHIVE_IDLE) {
                // 流是绑在这个 Activity 上的：重建之后没人会把剩下的块补进来，
                // 继续写只会留下一个坏 ZIP，所以直接置失败态。
                archiveState = ARCHIVE_FAILED;
                if (archiveError.isEmpty()) {
                    archiveError = "activity destroyed";
                }
                archiveQueue.clear();
                partial = archiveUri;
                archiveUri = null;
            }
        }
        // 主线程不等写线程（也不替它关流）：置位叫它自己收尾，这里只删半成品文件。
        archiveStopping = true;
        archiveWriter = null;
        deleteArchiveDocument(partial);
        // 先取消守卫的延迟采样：否则回调会落在已销毁的 WebView 上（泄漏 + busy 卡死）
        if (snapshot != null) {
            snapshot.dispose();
            snapshot = null;
        }
        if (blankGuard != null) {
            blankGuard.dispose();
            blankGuard = null;
        }
        // WebView 必须显式销毁：否则它的渲染线程与 Context 会跟着泄漏，
        // 多次重建后容易表现为「页面在、画面空」。
        if (web != null) {
            ViewGroup parent = (ViewGroup) web.getParent();
            if (parent != null) {
                parent.removeView(web);
            }
            web.destroy();
            web = null;
        }
        if (privateBackups != null) privateBackups.abort();
        if (recovery != null) recovery.abort();
        if (rolling != null) rolling.cancel();
        super.onDestroy();
    }

    // ---- 归档保存的实现 ----------------------------------------------------------

    /** 拉起 SAF 建文档；同一时刻只允许一个保存任务。 */
    private boolean startArchiveSave(String name) {
        if (archiveState == ARCHIVE_FAILED) {
            // 上一次失败可能留下半成品文档（页面被刷掉时没人来得及 abort），先清掉再开新的。
            settleArchiveSave("previous save did not finish");
        }
        synchronized (archiveLock) {
            // FAILED 与 IDLE 都表示「没有在跑的保存」：失败原因留给 JS 读，下一次 begin 会清掉。
            if (archiveState == ARCHIVE_PICKING || archiveState == ARCHIVE_OPEN) {
                return false;
            }
            Thread previous = archiveWriter;
            if (previous != null && previous.isAlive()) {
                // 上一次还没收尾：两条线程抢同一个队列会把数据写串。
                return false;
            }
            archiveState = ARCHIVE_PICKING;
            archiveError = "";
            archiveName = archiveFileName(name);
            archiveFlushed = false;
            archiveStopping = false;
            archiveOut = null;
            archiveUri = null;
            archiveQueue.clear();
        }
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                openArchiveChooser();
            }
        });
        return true;
    }

    /** 保存对话框的 MIME：日志是纯文本，归档才是 zip */
    private static String mimeFor(String name) {
        String lower = name == null ? "" : name.toLowerCase(java.util.Locale.ROOT);
        if (lower.endsWith(".txt") || lower.endsWith(".log")) {
            return "text/plain";
        }
        if (lower.endsWith(".zip")) {
            return "application/zip";
        }
        return "application/octet-stream";
    }

    private void openArchiveChooser() {
        try {
            Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
            intent.addCategory(Intent.CATEGORY_OPENABLE);
            intent.setType(mimeFor(archiveName));
            intent.putExtra(Intent.EXTRA_TITLE, archiveName);
            startActivityForResult(intent, REQ_SAVE_ARCHIVE);
        } catch (Exception error) {
            // 没有文件管理器、或被 ROM 拦掉：JS 靠 getArchiveSaveError 拿到原因再 abort。
            settleArchiveSave("cannot open the file chooser: " + describe(error));
        }
    }

    /** SAF 回调：输出流必须在这里打开（写权限绑在这次 result 上），之后交给写线程。 */
    private void openArchiveTarget(int resultCode, Intent data) {
        Log.i(TAG, "openArchiveTarget resultCode=" + resultCode + " hasData=" + (data != null));
        Uri target = data == null ? null : data.getData();
        if (resultCode != RESULT_OK || target == null) {
            settleArchiveSave("cancelled");
            return;
        }
        if (archiveState != ARCHIVE_PICKING) {
            // 选位置期间 Activity 重建或被 abort 了，这次结果作废；刚建的空文档删掉。
            archiveUri = target;
            settleArchiveSave("cancelled before the stream opened");
            return;
        }
        try {
            OutputStream out = getContentResolver().openOutputStream(target, "w");
            if (out == null) {
                throw new IOException("openOutputStream returned null");
            }
            archiveUri = target;
            archiveOut = out;
            archiveState = ARCHIVE_OPEN;
            startArchiveWriter();
        } catch (Exception error) {
            archiveUri = target;
            settleArchiveSave("cannot open the target file: " + describe(error));
        }
    }

    /** 只入队不落盘：JavaBridge 线程上不碰磁盘；队列满就返回 false 让 JS 退一步重试。 */
    private boolean enqueueArchiveChunk(String base64) {
        if (base64 == null || base64.isEmpty()) {
            return archiveState == ARCHIVE_OPEN;
        }
        if (archiveState != ARCHIVE_OPEN) {
            return false;
        }
        return archiveQueue.offer(base64);
    }

    /** flush + close 之后返回落点；任何一步没成返回空串（原因在 archiveError 里）。 */
    private String completeArchiveSave() {
        if (archiveState == ARCHIVE_PICKING) {
            settleArchiveSave("finish called before the file location was chosen");
            return "";
        }
        if (archiveState != ARCHIVE_OPEN) {
            return "";
        }
        stopArchiveWriter();
        if (!archiveFlushed || archiveState != ARCHIVE_OPEN) {
            return "";
        }
        Uri saved = archiveUri;
        synchronized (archiveLock) {
            archiveState = ARCHIVE_IDLE;
            archiveError = "";
            archiveUri = null;
            archiveOut = null;
        }
        return archivePathOf(saved);
    }

    /** 置失败态并记原因；已经失败过就保留第一次的原因（第一次最接近现场）。 */
    private void markArchiveFailed(String reason) {
        synchronized (archiveLock) {
            if (archiveState == ARCHIVE_IDLE) {
                return;
            }
            archiveState = ARCHIVE_FAILED;
            if (archiveError.isEmpty()) {
                archiveError = reason == null || reason.isEmpty() ? "save failed" : reason;
            }
        }
    }

    /** 收尾：清队列、等写线程退出、关流、删半成品——失败时不在 Downloads 里留坏文件。 */
    private void settleArchiveSave(String reason) {
        Log.w(TAG, "settleArchiveSave state=" + archiveState);
        if (archiveState == ARCHIVE_IDLE && archiveUri == null && archiveOut == null) {
            return;
        }
        markArchiveFailed(reason);
        archiveQueue.clear();
        stopArchiveWriter();
        discardArchiveOutput();
    }

    /** 叫写线程把剩余块写完再退出（队列已清空时立刻退出），并等它真的结束。 */
    private void stopArchiveWriter() {
        archiveStopping = true;
        Thread writer = archiveWriter;
        archiveWriter = null;
        if (writer == null) {
            return;
        }
        try {
            writer.join(ARCHIVE_STOP_MS);
        } catch (InterruptedException stopped) {
            Thread.currentThread().interrupt();
        }
    }

    private void startArchiveWriter() {
        final OutputStream out = archiveOut;
        Thread thread = new Thread(new Runnable() {
            @Override
            public void run() {
                try {
                    // 队列空就等一会儿；archiveStopping 置位后把剩下的块写完再收尾。
                    while (!archiveStopping || !archiveQueue.isEmpty()) {
                        String chunk = archiveQueue.poll(100, TimeUnit.MILLISECONDS);
                        if (chunk == null) {
                            continue;
                        }
                        out.write(Base64.decode(chunk, Base64.DEFAULT));
                    }
                    out.flush();
                    out.close();
                    archiveFlushed = true;
                } catch (InterruptedException stopped) {
                    Thread.currentThread().interrupt();
                    closeArchiveStream(out);
                    markArchiveFailed("writer interrupted");
                } catch (IOException | IllegalArgumentException failure) {
                    // 磁盘满 / provider 收回授权 / base64 坏了：流已不可信，收尾留给调用方。
                    closeArchiveStream(out);
                    markArchiveFailed(describe(failure));
                }
            }
        });
        thread.setDaemon(true);
        thread.setName("archive-writer");
        archiveWriter = thread;
        thread.start();
    }

    private void discardArchiveOutput() {
        OutputStream out = archiveOut;
        archiveOut = null;
        if (out != null) {
            closeArchiveStream(out);
        }
        Uri uri = archiveUri;
        archiveUri = null;
        deleteArchiveDocument(uri);
    }

    private void deleteArchiveDocument(Uri uri) {
        if (uri == null) {
            return;
        }
        try {
            // 半截 ZIP 没有用处：删掉比留一个坏文件好；provider 不支持删除就算了。
            DocumentsContract.deleteDocument(getContentResolver(), uri);
        } catch (Exception ignored) {
        }
    }

    private static void closeArchiveStream(OutputStream out) {
        try {
            out.close();
        } catch (IOException ignored) {
            // 写线程已经关过，或者 provider 出错后不再接受 close
        }
    }

    private static String describe(Exception failure) {
        String name = failure.getClass().getSimpleName();
        String message = failure.getMessage();
        return message == null || message.isEmpty() ? name : name + ": " + message;
    }

    /** SAF 的 EXTRA_TITLE 只是个建议名：抹掉路径分隔符，并保证带上 .zip。 */
    private static String archiveFileName(String name) {
        String clean = name == null ? "" : name.replaceAll("[\\\\/:*?\"<>|]", "_").trim();
        if (clean.isEmpty()) {
            clean = "deepsleep-history.zip";
        }
        // 只有没扩展名时才补 .zip：日志导出传的是 .txt，之前被强改成 .txt.zip，
        // 内容仍是纯文本，用户双击打不开（报「压缩包损坏」）。
        int dot = clean.lastIndexOf('.');
        return dot > 0 && dot < clean.length() - 1 ? clean : clean + ".zip";
    }

    /**
     * 给 JS 一个能看的落点。
     *
     * `primary:` 形态的 documentId 就是真实路径；但 Downloads provider 给的是**数字行号**
     * （实测选了「下载」之后拿到 `document/3`），直接回显会变成「已保存到 3」，对用户没有意义。
     * 所以数字 id 时再去问 provider 要显示名与相对目录（API 29+），拼出 /storage/emulated/0/…
     * 拼不出来就退回 uri，至少比一个裸数字强。
     */
    private String archivePathOf(Uri uri) {
        if (uri == null) {
            return "";
        }
        try {
            String id = DocumentsContract.getDocumentId(uri);
            if (id != null && id.startsWith("primary:")) {
                return "/storage/emulated/0/" + id.substring("primary:".length());
            }
            String name = queryColumn(uri, OpenableColumns.DISPLAY_NAME);
            String relative = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                    ? queryColumn(uri, MediaStore.MediaColumns.RELATIVE_PATH)
                    : null;
            if (name != null && !name.isEmpty()) {
                if (relative != null && !relative.isEmpty()) {
                    return "/storage/emulated/0/" + relative + name;
                }
                if (isDownloadsAuthority(uri)) {
                    return "/storage/emulated/0/Download/" + name;
                }
                return name;
            }
        } catch (Exception ignored) {
            // 不是 DocumentsProvider 的 uri：没有 documentId 可读。
        }
        return uri.toString();
    }

    private static boolean isDownloadsAuthority(Uri uri) {
        String authority = uri.getAuthority();
        return authority != null && authority.startsWith("com.android.providers.downloads");
    }

    /** 读一列字符串；provider 不认这一列时返回 null。 */
    private String queryColumn(Uri uri, String column) {
        Cursor cursor = null;
        try {
            cursor = getContentResolver().query(uri, new String[]{column}, null, null, null);
            if (cursor != null && cursor.moveToFirst()) {
                int index = cursor.getColumnIndex(column);
                if (index >= 0 && !cursor.isNull(index)) {
                    return cursor.getString(index);
                }
            }
        } catch (Exception ignored) {
            // 该 provider 不支持这一列。
        } finally {
            if (cursor != null) {
                cursor.close();
            }
        }
        return null;
    }

    private void cancelPendingBack() {
        if (pendingBack != null && web != null) {
            web.removeCallbacks(pendingBack);
        }
        pendingBack = null;
    }

    @Override
    public void onBackPressed() {
        final WebView current = web;
        if (current == null) {
            super.onBackPressed();
            return;
        }
        if (pendingBack != null) return;
        // 图片预览已经通过 pushState 建立了返回记录。
        if (current.canGoBack()) {
            current.goBack();
            return;
        }
        // 无浮层时退到后台，避免低版本 Android 直接销毁仍有未保存内容的页面。
        // 页面未响应时仍可离开，且切到后台后旧回调不会影响下一次打开。
        final Runnable leave = () -> {
            pendingBack = null;
            if (web == current && hasWindowFocus() && !isFinishing() && !isDestroyed()) {
                moveTaskToBack(true);
            }
        };
        pendingBack = leave;
        current.postDelayed(leave, 1500L);
        try {
            current.evaluateJavascript(
                    "document.dispatchEvent(new Event('deepsleep-back',{bubbles:true,cancelable:true}))",
                    result -> {
                        if (pendingBack != leave) return;
                        cancelPendingBack();
                        if (!"false".equals(result)) leave.run();
                    });
        } catch (RuntimeException ignored) {
            cancelPendingBack();
            leave.run();
        }
    }

    /** 本地 HTTP 服务是进程级的：Activity 重建（旋转/配置变化/recreate）不应再起一份 */
    private static volatile boolean serverStarted = false;

    /** 请求头硬上限，与旧实现保持一致（8 KiB）。 */
    private static final int MAX_REQUEST_HEAD_BYTES = 8192;
    private static final int REQUEST_SO_TIMEOUT_MS = 20_000;
    /** 有界线程池：最多 8 条工作线程、32 个排队任务，超了直接关连接，不无限堆线程。 */
    private static final int HTTP_CORE_THREADS = 6;
    private static final int HTTP_MAX_THREADS = 8;
    private static final int HTTP_QUEUE_CAPACITY = 32;
    /**
     * 带内容哈希的 JS/CSS 产物（rspack：static/(js|css)/.../name.<8位hex>.(js|css)）。
     * 只有这种文件名才能长缓存；index.html / manifest / 图标的名字不随内容变，必须 no-cache。
     */
    private static final Pattern HASHED_JS_CSS =
            Pattern.compile("^static/(?:js|css)/(?:.+/)?[^/]+\\.[0-9a-fA-F]{8}\\.(?:js|css)$");
    private static final Map<String, String> MIME_TYPES;
    private static final byte[] CHUNK_END = "\r\n".getBytes(StandardCharsets.US_ASCII);
    private static final byte[] LAST_CHUNK = "0\r\n\r\n".getBytes(StandardCharsets.US_ASCII);

    static {
        Map<String, String> types = new HashMap<>();
        types.put("html", "text/html; charset=utf-8");
        types.put("js", "application/javascript; charset=utf-8");
        types.put("mjs", "application/javascript; charset=utf-8");
        types.put("css", "text/css; charset=utf-8");
        types.put("json", "application/json; charset=utf-8");
        types.put("webmanifest", "application/manifest+json; charset=utf-8");
        types.put("svg", "image/svg+xml");
        types.put("png", "image/png");
        types.put("jpg", "image/jpeg");
        types.put("jpeg", "image/jpeg");
        types.put("webp", "image/webp");
        types.put("ico", "image/x-icon");
        types.put("woff", "font/woff");
        types.put("woff2", "font/woff2");
        types.put("ttf", "font/ttf");
        types.put("map", "application/json");
        MIME_TYPES = Collections.unmodifiableMap(types);
    }

    /** 守护线程 + 有界队列；线程池是进程级的，随进程退出，不用等 Activity 生命周期。 */
    private static final ThreadPoolExecutor HTTP_POOL = new ThreadPoolExecutor(
            HTTP_CORE_THREADS, HTTP_MAX_THREADS, 30L, TimeUnit.SECONDS,
            new ArrayBlockingQueue<Runnable>(HTTP_QUEUE_CAPACITY),
            new java.util.concurrent.ThreadFactory() {
                private final AtomicInteger nextId = new AtomicInteger(1);

                @Override
                public Thread newThread(Runnable job) {
                    Thread thread = new Thread(job, "deepsleep-http-" + nextId.getAndIncrement());
                    thread.setDaemon(true);
                    return thread;
                }
            });

    private static void closeQuietly(Socket socket) {
        if (socket == null) {
            return;
        }
        try {
            socket.close();
        } catch (IOException ignored) {
        }
    }

    private void startServer() {
        synchronized (MainActivity.class) {
            if (serverStarted) {
                logNative("本地服务已在运行，跳过重复启动");
                return;
            }
            serverStarted = true;
        }
        Thread t = new Thread(new Runnable() {
            @Override
            public void run() {
                try (ServerSocket server = new ServerSocket(PORT, 16, InetAddress.getByName("127.0.0.1"))) {
                    while (!Thread.currentThread().isInterrupted()) {
                        final Socket socket = server.accept();
                        try {
                            HTTP_POOL.execute(new Runnable() {
                                @Override
                                public void run() {
                                    try {
                                        handle(socket);
                                    } catch (RuntimeException unexpected) {
                                        // 畸形请求不能把工作线程的未捕获异常抛成进程崩溃。
                                        Log.w(TAG, "http handler failed: " + unexpected.getClass().getSimpleName());
                                        closeQuietly(socket);
                                    }
                                }
                            });
                        } catch (RejectedExecutionException overloaded) {
                            // 队列也满了：关掉这条连接，让 WebView 自己重试或报加载失败。
                            closeQuietly(socket);
                        }
                    }
                } catch (IOException error) {
                    // 端口被占（上一次进程没退干净）时不再静默：留一行给诊断，
                    // 并且复位标志——否则这次失败会让以后每次重建都跳过启动，等于没有服务
                    synchronized (MainActivity.class) {
                        serverStarted = false;
                    }
                    logNative("本地服务启动失败：" + error.getClass().getSimpleName());
                }
            }
        });
        t.setDaemon(true);
        t.start();
    }

    private static String mime(String path) {
        int dot = path.lastIndexOf('.');
        String ext = dot < 0 ? "" : path.substring(dot + 1).toLowerCase(java.util.Locale.ROOT);
        String type = MIME_TYPES.get(ext);
        return type != null ? type : "application/octet-stream";
    }

    private static String cacheControl(String path) {
        return HASHED_JS_CSS.matcher(path).matches()
                ? "public, max-age=31536000, immutable"
                : "no-cache";
    }

    private static void respondError(OutputStream out, String status, String body) throws IOException {
        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
        String header = "HTTP/1.1 " + status + "\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: "
                + bytes.length + "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
        out.write(header.getBytes(StandardCharsets.US_ASCII));
        out.write(bytes);
        out.flush();
    }

    /**
     * 只允许 assets/web 下的相对路径。
     * 调用方已经做过一次 URL 解码：解码后仍含 ".."、反斜杠、NUL 或以 "/" 开头的一律拒绝。
     * 双重编码的 %252e%252e 只解开一层，剩下的字面量只会在 assets 里查不到（404），不会穿越。
     */
    private static boolean isSafeAssetPath(String path) {
        if (path == null || path.isEmpty() || path.charAt(0) == '/') {
            return false;
        }
        return path.indexOf("..") < 0
                && path.indexOf('\\') < 0
                && path.indexOf('\0') < 0;
    }

    private void handle(Socket socket) {
        try (Socket s = socket) {
            s.setSoTimeout(REQUEST_SO_TIMEOUT_MS);
            // 缓冲流一次预读，逐个字节取头部不再是一次系统调用；
            // 预读多出来的请求体会留在同一个流里，OpenCodeTransport 从它继续读，不会丢字节。
            BufferedInputStream in = new BufferedInputStream(s.getInputStream(), MAX_REQUEST_HEAD_BYTES);
            OutputStream out = s.getOutputStream();
            byte[] headBytes = new byte[MAX_REQUEST_HEAD_BYTES];
            int headLength = 0;
            boolean headComplete = false;
            while (headLength < MAX_REQUEST_HEAD_BYTES) {
                int next = in.read();
                if (next < 0) {
                    break;
                }
                headBytes[headLength++] = (byte) next;
                if (headLength >= 4
                        && headBytes[headLength - 4] == '\r' && headBytes[headLength - 3] == '\n'
                        && headBytes[headLength - 2] == '\r' && headBytes[headLength - 1] == '\n') {
                    headComplete = true;
                    break;
                }
            }
            if (!headComplete) {
                // 头不完整（对端提前断开）或超过 8 KiB：不再解析，直接拒绝。
                respondError(out, "400 Bad Request", "400");
                return;
            }
            String head = new String(headBytes, 0, headLength, StandardCharsets.UTF_8);
            int lineEnd = head.indexOf("\r\n");
            String first = lineEnd < 0 ? head : head.substring(0, lineEnd);
            String[] parts = first.split(" ");
            String rawPath = parts.length > 1 ? parts[1] : "/";
            int q = rawPath.indexOf('?');
            if (q >= 0) rawPath = rawPath.substring(0, q);
            if (rawPath.equals("/") || rawPath.isEmpty()) rawPath = "/index.html";
            if (rawPath.startsWith("/")) rawPath = rawPath.substring(1);

            // 路由优先级与旧实现一致：OpenCode 四个固定路径先用未解码的原始路径匹配。
            if (rawPath.equals(OpenCodeTransport.PATH) || rawPath.equals(OpenCodeTransport.MODELS_PATH)
                    || rawPath.equals(OpenCodeTransport.RESPONSES_PATH) || rawPath.equals(OpenCodeTransport.MESSAGES_PATH)) {
                OpenCodeTransport.serve(head, in, out, PORT);
                return;
            }
            // 只解码一次：正常的百分号编码文件名会还原，'+' 保持原样（Uri.decode 不把它当空格）。
            String path;
            try {
                path = Uri.decode(rawPath);
            } catch (IllegalArgumentException malformed) {
                respondError(out, "400 Bad Request", "400");
                return;
            }
            if (!isSafeAssetPath(path)) {
                respondError(out, "400 Bad Request", "400");
                return;
            }
            InputStream asset;
            try {
                asset = getAssets().open("web/" + path);
            } catch (IOException missing) {
                respondError(out, "404 Not Found", "404");
                return;
            }
            try (InputStream body = asset) {
                // asset 拿不到可靠的 Content-Length：用 HTTP/1.1 chunked 边读边写，不再整文件读进内存。
                String header = "HTTP/1.1 200 OK\r\nContent-Type: " + mime(path)
                        + "\r\nTransfer-Encoding: chunked\r\nCache-Control: " + cacheControl(path)
                        + "\r\nConnection: close\r\n\r\n";
                out.write(header.getBytes(StandardCharsets.US_ASCII));
                byte[] buffer = new byte[8192];
                int read;
                while ((read = body.read(buffer)) != -1) {
                    if (read == 0) {
                        continue;
                    }
                    out.write(Integer.toHexString(read).getBytes(StandardCharsets.US_ASCII));
                    out.write(CHUNK_END);
                    out.write(buffer, 0, read);
                    out.write(CHUNK_END);
                }
                out.write(LAST_CHUNK);
                out.flush();
            }
        } catch (IOException ignored) {
        }
    }
}
