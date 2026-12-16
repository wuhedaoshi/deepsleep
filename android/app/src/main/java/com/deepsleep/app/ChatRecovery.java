package com.deepsleep.app;

import android.util.Base64;
import java.io.File;
import java.io.IOException;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

/** Independent of WebView storage. A newline commits one JSON patch. */
final class ChatRecovery {
    private final File dir;
    private RandomAccessFile writer;
    private File target, partial;
    private long start;

    ChatRecovery(File root) { dir = new File(root, "chat-recovery"); }

    static String key(String id) {
        try {
            return Base64.encodeToString(MessageDigest.getInstance("SHA-256")
                    .digest(id.getBytes(StandardCharsets.UTF_8)),
                    Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
        } catch (NoSuchAlgorithmException e) {
            throw new AssertionError(e);
        }
    }

    private static boolean valid(String name) {
        return name != null && name.matches("[A-Za-z0-9_-]{43}\\.[0-9]{1,16}\\.jsonl");
    }

    synchronized String list() {
        StringBuilder rows = new StringBuilder();
        File[] files = dir.listFiles();
        if (files != null) for (File f : files) {
            if (valid(f.getName())) rows.append(f.getName()).append(':').append(f.length())
                    .append(':').append(f.lastModified()).append('\n');
        }
        return rows.toString();
    }

    synchronized String begin(String id, String slot, long offset) {
        abort();
        if (id == null || slot == null || !slot.matches("[0-9]{1,16}") || offset < 0) return "";
        if (!dir.isDirectory() && !dir.mkdirs()) return "";
        target = new File(dir, key(id) + "." + slot + ".jsonl");
        try {
            start = offset;
            if (start == 0) {
                partial = new File(dir, "0".equals(slot) ? "rolling.tmp" : "pending.tmp");
                writer = new RandomAccessFile(partial, "rw");
                writer.setLength(0);
            } else {
                if (target.length() != start) return "";
                writer = new RandomAccessFile(target, "rw");
                writer.seek(start);
            }
            return target.getName();
        } catch (IOException e) {
            abort();
            return "";
        }
    }

    synchronized boolean append(String chunk) {
        if (writer == null || chunk == null || chunk.length() > 131072 ||
                chunk.indexOf('\n') >= 0 || chunk.indexOf('\r') >= 0) return false;
        try {
            writer.write(chunk.getBytes(StandardCharsets.UTF_8));
            return true;
        } catch (IOException e) {
            abort();
            return false;
        }
    }

    synchronized long finish() {
        if (writer == null) return 0;
        try {
            if (writer.length() <= start) return 0;
            writer.write('\n');
            long length = writer.length();
            writer.getFD().sync();
            writer.close();
            writer = null;
            if (partial != null && !partial.renameTo(target)) return 0;
            partial = null;
            return length;
        } catch (IOException e) {
            return 0;
        } finally {
            abort();
        }
    }

    synchronized void abort() {
        if (writer != null) {
            try { writer.setLength(start); } catch (IOException ignored) {}
            try { writer.close(); } catch (IOException ignored) {}
            writer = null;
        }
        if (partial != null) partial.delete();
        partial = null;
    }

    synchronized String read(String name, long offset, int size) {
        if (!valid(name) || offset < 0 || size <= 0 || size > 262144) return "";
        try (RandomAccessFile reader = new RandomAccessFile(new File(dir, name), "r")) {
            byte[] buffer = new byte[size];
            reader.seek(offset);
            reader.readFully(buffer);
            return Base64.encodeToString(buffer, Base64.NO_WRAP);
        } catch (IOException e) {
            return "";
        }
    }

    synchronized boolean remove(String name) {
        if (!valid(name)) return false;
        File file = new File(dir, name);
        return !file.exists() || file.delete();
    }

    synchronized boolean forget(String id) {
        if (id == null) abort();
        String prefix = id == null ? "" : key(id) + ".";
        File[] files = dir.listFiles();
        boolean ok = files != null || !dir.exists();
        if (files != null) for (File f : files) {
            String name = f.getName();
            boolean temporary = id == null && ("pending.tmp".equals(name) || "rolling.tmp".equals(name));
            if ((temporary || (valid(name) && name.startsWith(prefix))) && !f.delete() && f.exists()) {
                ok = false;
            }
        }
        return ok;
    }
}
