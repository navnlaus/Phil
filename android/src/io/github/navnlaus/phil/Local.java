package io.github.navnlaus.phil;

import android.content.Context;
import android.os.Build;
import android.os.Environment;
import android.os.storage.StorageManager;
import android.os.storage.StorageVolume;
import android.webkit.MimeTypeMap;
import java.io.File;
import java.text.Collator;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

// The phone's own files, for the light phil (Serve: /phone/...): folders listed
// as phil's server lists them (name, path, kind, size, mtime; folders first),
// and a folder's summary for its tile (folders.js's: how many files and
// folders, their size, and its first four pictures, or its first subfolders'
// when it has too few), from the thumbnails made here (Thumbs). And a text
// file read and saved for the editor (editor.js), as textedit does on the PC
// (engine/files.js: its encoding and BOM kept; not saved over a newer one).
final class Local {
    private Local() {}

    // As engine/media.js has them, and audio (whose cover art is its thumbnail here).
    private static final Set<String> IMAGE = set("jpg jpeg jpe jfif png gif webp avif heic heif jxl tif tiff bmp svg ico jp2");
    private static final Set<String> VIDEO = set("mp4 m4v mkv webm mov avi wmv flv mpg mpeg m2ts mts ts 3gp ogv vob");
    private static final Set<String> AUDIO = set("mp3 m4a aac flac ogg oga opus wav wma alac aif aiff");
    private static final int PREVIEWS = 4;
    private static final Collator ORDER = Collator.getInstance();
    private static final Map<String, Object[]> summaries = new ConcurrentHashMap<>(); // folder -> {its mtime, summary}
    private static final Map<String, Object[]> songs = new ConcurrentHashMap<>(); // song -> {its mtime, what its tile shows}

    static {
        ORDER.setStrength(Collator.SECONDARY);
    }

    private static Set<String> set(String words) {
        return new HashSet<>(Arrays.asList(words.split(" ")));
    }

    static String extension(String name) {
        int dot = name.lastIndexOf('.');
        return dot > 0 ? name.substring(dot + 1).toLowerCase(Locale.ROOT) : "";
    }

    static String kind(File f) {
        return kind(f, f.isDirectory());
    }

    private static String kind(File f, boolean dir) {
        if (dir) return "dir";
        String ext = extension(f.getName());
        if (IMAGE.contains(ext)) return "image";
        if (VIDEO.contains(ext)) return "video";
        if (AUDIO.contains(ext)) return "audio";
        if (ext.equals("pdf")) return "pdf";
        return "file";
    }

    static String mime(File f) {
        String m = MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension(f.getName()));
        return m != null ? m : "application/octet-stream";
    }

    // The phone's storage (its own, and any SD card), and the usual folders in it.
    static JSONObject places(Context context) throws JSONException {
        JSONArray out = new JSONArray();
        File root = Environment.getExternalStorageDirectory();
        out.put(place("Phone", root, "phone"));
        String[][] usual = {{"Camera", "DCIM/Camera", "camera"}, {"Pictures", "Pictures", "image"}, {"Download", "Download", "download"},
            {"Documents", "Documents", "file-text"}, {"Music", "Music", "music"}, {"Movies", "Movies", "film"}};
        for (String[] u : usual) {
            File f = new File(root, u[1]);
            if (f.isDirectory()) out.put(place(u[0], f, u[2]));
        }
        if (Build.VERSION.SDK_INT >= 30) {
            for (StorageVolume v : context.getSystemService(StorageManager.class).getStorageVolumes()) {
                File dir = v.getDirectory();
                if (v.isPrimary() || dir == null || !dir.isDirectory()) continue;
                out.put(place(v.getDescription(context), dir, "drive"));
            }
        }
        return new JSONObject().put("home", root.getPath()).put("places", out);
    }

    private static JSONObject place(String name, File path, String icon) throws JSONException {
        return new JSONObject().put("name", name).put("path", path.getPath()).put("icon", icon);
    }

    static JSONObject list(File dir, boolean hidden) throws Exception {
        File[] files = dir.listFiles();
        if (files == null) throw new java.io.IOException(dir.isDirectory() ? "phil can't read it (all files access?)" : "No such folder");
        List<File> shown = new ArrayList<>();
        for (File f : files) if (hidden || !f.getName().startsWith(".")) shown.add(f);
        sort(shown);
        JSONArray entries = new JSONArray();
        for (File f : shown) {
            boolean isDir = f.isDirectory(); // (asked once each: shared storage answers slowly)
            long mtime = f.lastModified();
            String kind = kind(f, isDir);
            JSONObject e = new JSONObject().put("name", f.getName()).put("path", f.getPath()).put("kind", kind)
                .put("size", isDir ? 0 : f.length()).put("mtime", mtime);
            if (isDir) {
                Object[] known = summaries.get(f.getPath());
                if (known != null && (long) known[0] == mtime) e.put("summary", known[1]);
            } else if (Thumbs.hasThumb(kind)) {
                e.put("thumb", "/phone/thumb?path=" + android.net.Uri.encode(f.getPath()) + "&v=" + mtime);
            }
            entries.put(e);
        }
        String parent = dir.getParent();
        return new JSONObject().put("path", dir.getPath()).put("parent", parent == null ? JSONObject.NULL : parent).put("entries", entries);
    }

    // Folders first, then by name (numbers as numbers would be nice; the collator is close enough).
    // (Whether each is a folder, and its name's key, found once: asked at each comparison, a
    // folder of 20,000 photos was half a million questions to the storage before it showed.)
    private static void sort(List<File> files) {
        Map<File, Object[]> keys = new java.util.IdentityHashMap<>();
        for (File f : files) keys.put(f, new Object[] {f.isDirectory(), ORDER.getCollationKey(f.getName())});
        files.sort((a, b) -> {
            Object[] x = keys.get(a), y = keys.get(b);
            if ((boolean) x[0] != (boolean) y[0]) return (boolean) x[0] ? -1 : 1;
            return ((java.text.CollationKey) x[1]).compareTo((java.text.CollationKey) y[1]);
        });
    }

    // A song's title, artist, album and length (s), from its tags, for its tile (as phil's audio.js has them).
    static JSONObject audio(File f) throws JSONException {
        Object[] known = songs.get(f.getPath());
        if (known != null && (long) known[0] == f.lastModified()) return (JSONObject) known[1];
        JSONObject out = new JSONObject();
        android.media.MediaMetadataRetriever r = new android.media.MediaMetadataRetriever();
        try {
            r.setDataSource(f.getPath());
            String title = r.extractMetadata(android.media.MediaMetadataRetriever.METADATA_KEY_TITLE);
            String artist = r.extractMetadata(android.media.MediaMetadataRetriever.METADATA_KEY_ARTIST);
            if (artist == null) artist = r.extractMetadata(android.media.MediaMetadataRetriever.METADATA_KEY_ALBUMARTIST);
            String album = r.extractMetadata(android.media.MediaMetadataRetriever.METADATA_KEY_ALBUM);
            String ms = r.extractMetadata(android.media.MediaMetadataRetriever.METADATA_KEY_DURATION);
            if (title != null && !title.isEmpty()) out.put("title", title);
            if (artist != null && !artist.isEmpty()) out.put("artist", artist);
            if (album != null && !album.isEmpty()) out.put("album", album);
            if (ms != null) out.put("duration", Long.parseLong(ms) / 1000.0);
        } catch (Exception ignored) { /* none: its name */
        } finally {
            try {
                r.release();
            } catch (Exception ignored) { /* gone */ }
        }
        songs.put(f.getPath(), new Object[] {f.lastModified(), out});
        return out;
    }

    // The phone's songs, as Android's media index has them (it reads their tags):
    // [{kind: "phone", path, title, artist, album, albumArtist, track, disc, year, duration (s), mtime}].
    static JSONArray music(Context context) throws JSONException {
        JSONArray out = new JSONArray();
        String[] cols = {"_data", "title", "artist", "album", "album_artist", "track", "year", "duration", "date_modified"};
        try (android.database.Cursor c = context.getContentResolver().query(android.provider.MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                cols, "is_music != 0", null, null)) {
            if (c == null) return out;
            while (c.moveToNext()) {
                String path = c.getString(0);
                if (path == null || !new File(path).isFile()) continue;
                int track = c.isNull(5) ? 0 : c.getInt(5); // (disc × 1000 + track)
                JSONObject s = new JSONObject().put("kind", "phone").put("path", path)
                    .put("title", text(c.getString(1))).put("artist", unknownless(c.getString(2))).put("album", unknownless(c.getString(3)))
                    .put("albumArtist", text(c.getString(4)))
                    .put("track", track > 0 ? track % 1000 : JSONObject.NULL).put("disc", track >= 1000 ? track / 1000 : JSONObject.NULL)
                    .put("year", c.isNull(6) || c.getInt(6) == 0 ? JSONObject.NULL : c.getInt(6))
                    .put("duration", c.isNull(7) ? JSONObject.NULL : c.getLong(7) / 1000.0)
                    .put("mtime", c.isNull(8) ? 0 : c.getLong(8) * 1000);
                out.put(s);
            }
        }
        return out;
    }

    private static Object text(String s) {
        return s == null || s.isEmpty() ? JSONObject.NULL : s;
    }

    // ("<unknown>": what Android says for a tag that isn't there)
    private static Object unknownless(String s) {
        return s == null || s.isEmpty() || s.equals("<unknown>") ? JSONObject.NULL : s;
    }

    // A folder's summary (made, its thumbnails too: Thumbs).
    static JSONObject summary(Thumbs thumbs, File dir) throws Exception {
        Object[] known = summaries.get(dir.getPath());
        if (known != null && (long) known[0] == dir.lastModified()) return (JSONObject) known[1];
        File[] files = dir.listFiles();
        if (files == null) files = new File[0];
        List<File> list = new ArrayList<>();
        for (File f : files) if (!f.getName().startsWith(".")) list.add(f);
        sort(list);
        int nFiles = 0, nDirs = 0;
        long size = 0;
        for (File f : files) {
            if (f.isDirectory()) nDirs++;
            else {
                nFiles++;
                size += f.length();
            }
        }
        JSONArray previews = new JSONArray();
        int tried = 0;
        for (File f : list) {
            if (previews.length() >= PREVIEWS || tried >= 12) break;
            if (f.isDirectory() || !Thumbs.hasThumb(kind(f))) continue;
            tried++;
            if (thumbs.local(f) != null) previews.put(new JSONObject().put("url", "/phone/thumb?path=" + android.net.Uri.encode(f.getPath()) + "&v=" + f.lastModified()));
        }
        // Too few of its own (a folder of folders): its first subfolders' first pictures.
        for (File sub : list) {
            if (previews.length() >= PREVIEWS) break;
            if (!sub.isDirectory()) continue;
            File first = firstPicture(sub);
            if (first != null && thumbs.local(first) != null) {
                previews.put(new JSONObject().put("url", "/phone/thumb?path=" + android.net.Uri.encode(first.getPath()) + "&v=" + first.lastModified()));
            }
        }
        JSONObject s = new JSONObject().put("files", nFiles).put("dirs", nDirs).put("size", size).put("previews", previews).put("complete", true);
        summaries.put(dir.getPath(), new Object[] {dir.lastModified(), s});
        return s;
    }

    private static File firstPicture(File dir) {
        File[] files = dir.listFiles();
        if (files == null) return null;
        List<File> list = new ArrayList<>(Arrays.asList(files));
        sort(list);
        int tried = 0;
        for (File f : list) {
            if (f.isDirectory() || f.getName().startsWith(".") || !Thumbs.hasThumb(kind(f))) continue;
            if (++tried > 4) break;
            return f;
        }
        return null;
    }

    // ---------------------------------------------------------------- text, for the editor

    private static final long MAX_TEXT = 16L * 1024 * 1024;

    // {path, text, mtime, encoding, bom}: UTF-8 (with or without a BOM) or UTF-16 with one; 415 when it isn't text.
    static JSONObject readText(File f) throws Exception {
        if (!f.exists()) throw new Net.Answer(404, "No such file");
        if (!f.isFile()) throw new Net.Answer(400, f.getName() + " isn't a file");
        if (f.length() > MAX_TEXT) throw new Net.Answer(413, f.getName() + " is too large to edit here (over 16 MB)");
        byte[] b = java.nio.file.Files.readAllBytes(f.toPath());
        String encoding = "utf-8";
        int skip = 0;
        if (b.length >= 3 && (b[0] & 0xff) == 0xef && (b[1] & 0xff) == 0xbb && (b[2] & 0xff) == 0xbf) skip = 3;
        else if (b.length >= 2 && (b[0] & 0xff) == 0xff && (b[1] & 0xff) == 0xfe) {
            encoding = "utf-16le";
            skip = 2;
        } else if (b.length >= 2 && (b[0] & 0xff) == 0xfe && (b[1] & 0xff) == 0xff) {
            encoding = "utf-16be";
            skip = 2;
        }
        String text;
        try {
            text = charset(encoding).newDecoder().onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
                .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT).decode(java.nio.ByteBuffer.wrap(b, skip, b.length - skip)).toString();
        } catch (java.nio.charset.CharacterCodingException e) {
            text = null;
        }
        // Saving it back would ruin it.
        if (text == null || text.indexOf('\0') >= 0) throw new Net.Answer(415, f.getName() + " isn't a text file (or isn't UTF-8 or UTF-16), so it can't be edited here");
        return new JSONObject().put("path", f.getPath()).put("text", text).put("mtime", f.lastModified()).put("encoding", encoding).put("bom", skip > 0);
    }

    // {path, text, mtime (when it was read; null: a new file), encoding, bom, force}: saved, through a
    // file beside it renamed over it (never half-written). 409 when it changed (or appeared, or went) since, unless force.
    static JSONObject writeText(JSONObject b) throws Exception {
        String path = b.optString("path");
        if (!path.startsWith("/")) throw new Net.Answer(400, "path, please");
        if (!b.has("text")) throw new Net.Answer(400, "text, please");
        File f = new File(path);
        if (f.exists() && !f.isFile()) throw new Net.Answer(400, path + " isn't a file");
        long mtime = b.isNull("mtime") ? -1 : b.optLong("mtime", -1);
        if (!b.optBoolean("force")) {
            if (f.exists() && mtime < 0) throw new Net.Answer(409, f.getName() + " already exists.");
            if (f.exists() && f.lastModified() != mtime) throw new Net.Answer(409, f.getName() + " changed on the phone since it was opened.");
            if (!f.exists() && mtime >= 0) throw new Net.Answer(409, f.getName() + " was deleted since it was opened.");
        }
        String encoding = b.optString("encoding", "utf-8");
        if (!Arrays.asList("utf-8", "utf-16le", "utf-16be").contains(encoding)) throw new Net.Answer(400, "encoding: utf-8, utf-16le or utf-16be");
        byte[] body = b.getString("text").getBytes(charset(encoding));
        byte[] bom = !b.optBoolean("bom") ? new byte[0] : encoding.equals("utf-8") ? new byte[] {(byte) 0xef, (byte) 0xbb, (byte) 0xbf}
            : encoding.equals("utf-16le") ? new byte[] {(byte) 0xff, (byte) 0xfe} : new byte[] {(byte) 0xfe, (byte) 0xff};
        File real = f.exists() ? f.getCanonicalFile() : f; // (through a link: the file it points to)
        File tmp = new File(real.getParentFile(), "." + real.getName() + "." + Long.toHexString(System.nanoTime()) + ".tmp");
        try (java.io.FileOutputStream out = new java.io.FileOutputStream(tmp)) {
            out.write(bom);
            out.write(body);
            out.getFD().sync();
        } catch (java.io.IOException e) {
            tmp.delete();
            throw new Net.Answer(403, "Couldn't save " + f.getName() + ": " + e.getMessage());
        }
        if (!tmp.renameTo(real)) {
            tmp.delete();
            throw new Net.Answer(403, "Couldn't save " + f.getName());
        }
        return new JSONObject().put("path", path).put("mtime", f.lastModified());
    }

    private static java.nio.charset.Charset charset(String encoding) {
        return encoding.equals("utf-16le") ? java.nio.charset.StandardCharsets.UTF_16LE
            : encoding.equals("utf-16be") ? java.nio.charset.StandardCharsets.UTF_16BE : java.nio.charset.StandardCharsets.UTF_8;
    }
}
