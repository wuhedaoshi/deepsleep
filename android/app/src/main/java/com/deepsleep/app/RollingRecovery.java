package com.deepsleep.app;

import java.io.File;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/** One WebView producer. Never queue a whole chat or wait for fsync on the JS bridge. */
final class RollingRecovery {
    // Serialize access to rolling.tmp even across Activity recreation. Idle thread expires.
    private static final ThreadPoolExecutor IO = new ThreadPoolExecutor(0, 1, 15,
            TimeUnit.SECONDS, new LinkedBlockingQueue<>(), r -> new Thread(r, "chat-copy"));
    private final File root;
    private Job active;

    private static final class Job {
        final ChatRecovery writer;
        final String name;
        final AtomicInteger queued = new AtomicInteger();
        volatile long result; // 0 pending, -1 failed, -2 stale offset, positive committed length
        boolean finishing;

        Job(File root, String id) {
            writer = new ChatRecovery(root);
            name = ChatRecovery.key(id) + ".0.jsonl";
        }

        void submit(Runnable action) {
            IO.execute(() -> {
                synchronized (writer) {
                    if (result != 0) return;
                    try {
                        action.run();
                    } catch (RuntimeException failure) {
                        result = -1;
                    }
                    if (result < 0) writer.abort();
                }
            });
        }
    }

    RollingRecovery(File root) { this.root = root; }

    synchronized String begin(String id, long offset) {
        if (id == null || offset < 0) return "";
        cancel();
        Job job = new Job(root, id);
        active = job;
        job.submit(() -> {
            if (job.writer.begin(id, "0", offset).isEmpty()) job.result = offset > 0 ? -2 : -1;
        });
        return job.name;
    }

    /** 0 applies back pressure. An empty chunk seals the file after all preceding writes. */
    synchronized int push(String chunk) {
        Job job = active;
        if (job == null || job.finishing || chunk == null || chunk.length() > 65536) return -1;
        if (job.result < 0) return (int) job.result;
        if (chunk.isEmpty()) {
            job.finishing = true;
            job.submit(() -> {
                long size = job.writer.finish();
                job.result = size > 0 ? size : -1;
            });
        } else {
            if (job.queued.get() >= 4) return 0;
            job.queued.incrementAndGet();
            job.submit(() -> {
                if (!job.writer.append(chunk)) job.result = -1;
                job.queued.decrementAndGet();
            });
        }
        return 1;
    }

    synchronized long result() { return active == null ? -1 : active.result; }

    synchronized void cancel() {
        Job job = active;
        active = null;
        if (job == null) return;
        job.result = -1;
        IO.execute(job.writer::abort);
    }

    /** Explicit deletion fences even a rename already in progress when backups were disabled. */
    synchronized void beforeDelete(String name) {
        if (name != null && !name.endsWith(".0.jsonl")) return;
        if (active != null && (name == null || name.equals(active.name))) {
            cancel();
        }
        try {
            IO.submit(() -> {}).get();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException(e);
        } catch (java.util.concurrent.ExecutionException e) {
            throw new IllegalStateException(e);
        }
    }
}
