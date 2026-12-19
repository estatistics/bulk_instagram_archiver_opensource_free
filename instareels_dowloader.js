// =============================================================================
// instareels_dowloader.js  (commented version)
// Standalone media-saving helper for IG-Archiver. Provides filename building,
// URL cleaning, and download logic for MP4 videos and images. Exposed globally
// as InstaReelsDownloader (and via module.exports when used in Node/bundlers).
// =============================================================================

/**
 * instareels_dowloader.js
 * Clean, standalone MP4/media saving logic extracted from background_2.js
 * (telemetry, auth stubs, icon animations, rate popups, and bundled zlib removed).
 *
 * Supports download modes: "posts", "reels", "all".
 */

// IIFE wrapper: keeps helpers private and receives the global object
// (globalThis or window) so the public API can be attached at the bottom.
(function (global) {
    "use strict";

    // ===========================================================================
    // SECTION 1: FILENAME & URL NORMALIZATION
    // Helpers that make names filesystem-safe and clean up escaped/encoded URLs.
    // ===========================================================================

    // Makes a string safe for use in a filename: removes accents, replaces
    // anything other than letters/digits/underscore/dot/dash with "_",
    // trims leading/trailing underscores and collapses repeated ones.
    function sanitizeFilenamePart(value, fallback = "media") {
        const text = String(value || fallback)
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/[^\w.-]+/g, "_")
            .replace(/^_+|_+$/g, "")
            .replace(/_{2,}/g, "_");
        return text || String(fallback);
    }

    // Unescapes URLs copied from JSON/HTML (\u0026, &amp;, \/) back to normal form
    function normalizeDownloadUrl(url) {
        return String(url || "")
            .replace(/\\u0026/g, "&")
            .replace(/&amp;/g, "&")
            .replace(/\\\//g, "/")
            .trim();
    }

    // Same as above, but also removes byte-range parameters (bytestart, byteend,
    // range) from video URLs so the full file is fetched, not just a fragment.
    function normalizeVideoDownloadUrl(url) {
        const cleaned = normalizeDownloadUrl(url);
        if (!cleaned) return "";
        try {
            const parsed = new URL(cleaned);
            ["bytestart", "byteend", "range"].forEach((key) => {
                parsed.searchParams.delete(key);
            });
            return parsed.toString();
        } catch (_) {
            // If the URL can't be parsed, strip the parameters with a regex instead
            return cleaned
                .replace(/([?&])(?:bytestart|byteend|range)=[^&]+/gi, "$1")
                .replace(/[?&]+$/, "");
        }
    }

    // ===========================================================================
    // SECTION 2: MEDIA TYPE & EXTENSION DETECTION
    // Decides whether an item is a video and which file extension to use.
    // ===========================================================================

    // True if the item is marked as video or its URL looks like a video file
    function isVideoItem(item) {
        const url = String(item?.url || item?.downloadv1 || "");
        return (
            item?.mediaType === "video" ||
            item?.type === "video" ||
            item?.is_video === true ||
            /\.(?:mp4|m4v)(?:[?#]|$)/i.test(url) ||
            /video\.[^/]+fbcdn\.net/i.test(url)
        );
    }

    // Works out the file extension from the URL (falls back to the given default)
    function extFromUrl(url, fallback = "jpg") {
        if (fallback === "mp4") return "mp4";
        const raw = String(url || "");
        if (/\.(?:mp4|m4v)(?:[?#]|$)/i.test(raw) || /video\.[^/]+fbcdn\.net/i.test(raw)) {
            return "mp4";
        }
        try {
            const clean = raw.split("?")[0].split("#")[0];
            const ext = clean.split(".").pop();
            if (/^(?:jpg|jpeg|png|webp|gif)$/i.test(ext)) return ext.toLowerCase();
            if (/^(?:mp4|m4v)$/i.test(ext)) return "mp4";
        } catch (_) {}
        return fallback;
    }

    // Builds the output filename. Uses item.filename if provided; otherwise
    // composes: <platform>_<channel>_<post>_<order>_<type>.<ext>
    function buildMediaFilename(item, ext) {
        if (item.filename) {
            return sanitizeFilenamePart(item.filename).replace(/\.[a-z0-9]{2,5}$/i, "") + "." + ext;
        }
        const platform = sanitizeFilenamePart(item.platform || "ig");
        const channel = sanitizeFilenamePart(item.channel || item.username || item.user || "unknown");
        const post = sanitizeFilenamePart(item.postId || item.shortcode || item.code || item.id || "item");
        const order = item.order != null ? String(item.order).padStart(3, "0") : "001";
        const type = sanitizeFilenamePart(item.mediaType || (ext === "mp4" ? "video" : "image"));
        return [platform, channel, post, order, type].join("_") + "." + ext;
    }

    // ===========================================================================
    // SECTION 3: ENVIRONMENT DETECTION
    // Used to pick a download strategy for Windows + Instagram URLs.
    // ===========================================================================

    // True when running on Windows (checks userAgentData, platform and UA string)
    function isWindowsRuntime() {
        try {
            const uaPlatform = navigator.userAgentData && navigator.userAgentData.platform;
            return /win/i.test([uaPlatform, navigator.platform, navigator.userAgent].join(" "));
        } catch (_) {
            return false;
        }
    }

    // True if the media URL (or the page it came from) belongs to Instagram
    function isInstagramUrl(url, pageUrl = "") {
        return (
            /(?:^|\/\/)(?:[^/]+\.)?(?:instagram\.com|cdninstagram\.com)\//i.test(String(url || "")) ||
            /instagram\.com/i.test(String(pageUrl || ""))
        );
    }

    // ===========================================================================
    // SECTION 4: LOW-LEVEL DOWNLOAD FUNCTIONS
    // Two ways to get a file onto disk:
    //   - downloadDirect: hand the URL to chrome.downloads (or an <a download>)
    //   - downloadViaFetch: fetch the file first, convert to a data: URL, then
    //     hand that to downloadDirect
    // ===========================================================================

    // Converts a Blob to a base64 data: URL
    function blobToDataUrl(blob) {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error || new Error("Cannot read download data"));
            reader.readAsDataURL(blob);
        });
    }

    // Starts a download via the Chrome downloads API. Outside an extension
    // (no chrome.downloads), falls back to a temporary <a download> link click.
    // Always resolves with { ok, downloadId?, error? } and never rejects.
    function downloadDirect(url, filename) {
        return new Promise((resolve) => {
            if (typeof chrome !== "undefined" && chrome.downloads && chrome.downloads.download) {
                chrome.downloads.download(
                    { url, filename, saveAs: false },
                    (downloadId) => {
                        const err = chrome.runtime && chrome.runtime.lastError;
                        resolve({ ok: !err && !!downloadId, downloadId, error: err && err.message });
                    }
                );
            } else {
                // Browser fallback when running outside an extension background worker
                const a = document.createElement("a");
                a.href = url;
                a.download = filename;
                document.body.appendChild(a);
                a.click();
                a.remove();
                resolve({ ok: true });
            }
        });
    }

    // Fetches the file with session cookies, converts it to a data: URL, then
    // saves it. blob: URLs are rejected because they only exist in the page.
    async function downloadViaFetch(url, filename) {
        if (/^blob:/i.test(url)) {
            throw new Error("Cannot download a page blob URL from the extension background");
        }
        const response = await fetch(url, {
            method: "GET",
            credentials: "include",
            cache: "no-store",
            referrerPolicy: "no-referrer"
        });
        if (!response.ok) {
            throw new Error("HTTP " + response.status);
        }
        const blob = await response.blob();
        const dataUrl = await blobToDataUrl(blob);
        return downloadDirect(dataUrl, filename);
    }

    // ===========================================================================
    // SECTION 5: SAVING A SINGLE MEDIA ITEM
    // Normalizes the URL, picks the extension and filename, then chooses the
    // download strategy (Windows + Instagram images try fetch first).
    // ===========================================================================

    /**
     * Save a single media item (MP4 or image) using the cleaned logic from background_2.js.
     */
    async function saveMediaItem(item) {
        const rawUrl = item.url || item.downloadv1 || "";
        const isVideo = isVideoItem(item);
        const url = isVideo ? normalizeVideoDownloadUrl(rawUrl) : normalizeDownloadUrl(rawUrl);
        if (!url) {
            return { ok: false, error: "Empty media URL" };
        }

        const ext = isVideo ? "mp4" : extFromUrl(url, "jpg");
        const filename = buildMediaFilename(item, ext);
        const useWindowsIgPath = isWindowsRuntime() && isInstagramUrl(url, item.pageUrl || item.url);

        // Windows + Instagram video: download directly
        if (useWindowsIgPath && isVideo) {
            return downloadDirect(url, filename);
        }

        // Windows + Instagram image: try fetch-then-save first, fall back to direct on failure
        if (useWindowsIgPath) {
            try {
                const fetched = await downloadViaFetch(url, filename);
                if (fetched.ok) return fetched;
            } catch (e) {
                console.warn("[InstaReelsDownloader] Windows IG fetch failed, falling back:", e && e.message);
            }
        }

        // Default path for all other cases
        return downloadDirect(url, filename);
    }

    // ===========================================================================
    // SECTION 6: BATCH DOWNLOADING & MODE FILTERING
    // Filters a list of items by mode and downloads them one after another,
    // reporting progress through an optional callback.
    // ===========================================================================

    /**
     * Filter a list of items by mode: "posts" | "reels" | "all".
     * - "reels": video / reel items only
     * - "posts": non-reel items (images or feed posts)
     * - "all":   everything
     */
    function filterByMode(items, mode = "all") {
        if (!Array.isArray(items)) return [];
        const normalized = String(mode || "all").toLowerCase();
        if (normalized === "reels") {
            return items.filter((item) => item.kind === "reel" || isVideoItem(item));
        }
        if (normalized === "posts") {
            return items.filter((item) => item.kind === "post" || (!item.kind && !isVideoItem(item)));
        }
        return items;
    }

    /**
     * Batch-download media items filtered by mode ("posts" | "reels" | "all").
     */
    async function downloadByMode(items, mode = "all", onProgress = null) {
        const targets = filterByMode(items, mode);
        const results = [];
        for (let i = 0; i < targets.length; i++) {
            // Sequential downloads; order defaults to the item's position (1-based)
            const res = await saveMediaItem({ ...targets[i], order: targets[i].order ?? i + 1 });
            results.push(res);
            if (typeof onProgress === "function") {
                onProgress({ current: i + 1, total: targets.length, result: res });
            }
        }
        return { mode, total: targets.length, results };
    }

    // ===========================================================================
    // SECTION 7: PUBLIC API / EXPORTS
    // Bundles the functions into one object, exports it for CommonJS
    // environments, and attaches it to the global object (used by content.js).
    // ===========================================================================

    const InstaReelsDownloader = {
        sanitizeFilenamePart,
        normalizeDownloadUrl,
        normalizeVideoDownloadUrl,
        isVideoItem,
        extFromUrl,
        buildMediaFilename,
        saveMediaItem,
        filterByMode,
        downloadByMode
    };

    if (typeof module !== "undefined" && module.exports) {
        module.exports = InstaReelsDownloader;
    }
    global.InstaReelsDownloader = InstaReelsDownloader;
})(typeof globalThis !== "undefined" ? globalThis : window);
