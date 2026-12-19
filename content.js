// =============================================================================
// content.js  (commented version)
// Chrome extension content script that archives media (images, videos, reels,
// stories, highlights) and metadata from Instagram pages. It simulates human-like
// browsing (random waits, cooldown pauses) and sends download requests to the
// extension's background script via chrome.runtime messages.
// =============================================================================

// Guard: make sure the script only initializes once per page, even if the
// extension injects it multiple times.
if (!window.__igArchiverLoaded) {
  window.__igArchiverLoaded = true;

  // ===========================================================================
  // SECTION 1: GLOBAL STATE
  // Tracks whether a run is active, which run is current, and what has already
  // been seen/processed so nothing is downloaded twice.
  // ===========================================================================

  let running = false;               // true while an archive job is active
  let runGeneration = 0;             // incremented on each start/stop; lets old async loops detect they are stale
  const seenMediaKeys = new Set();   // de-duplication keys for media URLs already queued
  const processedPostKeys = new Set(); // posts/reels already opened and archived
  let queuedCount = 0;               // total number of media downloads queued
  let postsProcessed = 0;            // number of posts (or stories/slides) handled

  // ===========================================================================
  // SECTION 2: COOLDOWN SYSTEM
  // After a random number of downloads (40-60), the script pauses for 5-10
  // minutes to look less like a bot and avoid rate limits.
  // ===========================================================================

    let nextCooldownTarget = 0;          // queuedCount value at which the next cooldown triggers
  let pendingCooldownPromise = null;     // promise for a cooldown currently scheduled/running

  // Picks the next download count at which a cooldown should start
  function pickNextCooldownTarget(currentCount = 0) {
    // Random step between 40 and 60 inclusive
    const step = 40 + Math.floor(Math.random() * 21);
    return currentCount + step;
  }

  // Cooldowns only apply to the main grid sections (posts, reels, tagged)
  function isCooldownSection(section) {
    return section === "posts" || section === "reels" || section === "tagged";
  }

  // Updates running flag, notifies the popup/background, and persists run state
  // to chrome.storage so the UI can restore it later.
  function setRunState(isRunning, extra = {}) {
    running = isRunning;
    chrome.runtime.sendMessage({
      type: isRunning ? "RUN_STARTED" : "DONE",
      count: queuedCount,
      postsProcessed,
      ...extra
    }).catch(() => {});
    chrome.storage.local.set({
      igArchiverRunState: {
        running: isRunning,
        count: queuedCount,
        postsProcessed,
        username: extra.username || null,
        updatedAt: Date.now()
      }
    }).catch(() => {});
  }

  // Interruptible sleep so STOP cancels a 5–10 min pause immediately
  // Sleeps in 1-second steps and checks the running/generation flags each step.
  // Returns false if the run was cancelled, true if the full wait completed.
  async function sleepAbortable(totalMs, gen) {
    const step = 1000;
    let remaining = totalMs;
    while (remaining > 0) {
      if (!running || gen !== runGeneration) return false;
      await sleep(Math.min(step, remaining));
      remaining -= step;
    }
    return running && gen === runGeneration;
  }

  // Performs the actual cooldown pause (5-10 minutes), notifies the UI, then
  // schedules the next cooldown target.
  async function runCooldownPause(section, gen) {
    if (!isCooldownSection(section) || !running || gen !== runGeneration) return;
    const minutes = 5 + Math.random() * 5; // 5.0 to 10.0 min
    const waitMs = Math.round(minutes * 60 * 1000);
    await dbg("COOLDOWN_START", {
      queuedCount,
      section,
      minutes: Number(minutes.toFixed(2)),
      waitMs
    });
    chrome.runtime.sendMessage({
      type: "COOLDOWN",
      count: queuedCount,
      postsProcessed,
      minutes: Number(minutes.toFixed(1))
    }).catch(() => {});
    await sleepAbortable(waitMs, gen);
    if (running && gen === runGeneration) {
      nextCooldownTarget = pickNextCooldownTarget(queuedCount);
      await dbg("COOLDOWN_END", { queuedCount, nextCooldownTarget });
    }
  }

  // Called at safe points in the main loop: if a cooldown was triggered,
  // wait for it to finish before continuing.
  async function awaitPendingCooldownIfAny(gen) {
    if (!pendingCooldownPromise) return;
    const p = pendingCooldownPromise;
    pendingCooldownPromise = null;
    await p;
    if (!running || gen !== runGeneration) return;
  }



  // ===========================================================================
  // SECTION 3: USER CONFIGURATION
  // Values set from the popup when a run is started.
  // ===========================================================================

  // 0 = archive ALL posts on the profile; > 0 = stop after archiving this many main posts.
  let maxPostsConfig = 3;
  // "posts" | "reels" | "all"
  let modeConfig = "all";

  // ===========================================================================
  // SECTION 4: LOGGING HELPERS
  // dbg() logs to the console and also persists entries in chrome.storage
  // (debugLogs) so they can be inspected later from the extension.
  // ===========================================================================

  async function dbg(step, data = null, isError = false) {
    const ts = new Date().toISOString();
    const prefix = `[IG-Archiver][${ts}] ${step}`;
    if (isError) {
      if (data !== null) console.error(prefix + ":", data);
      else console.error(prefix);
    } else {
      if (data !== null) console.log(prefix + ":", data);
      else console.log(prefix);
    }

    try {
      const stored = await chrome.storage.local.get({ debugLogs: [] });
      const logs = stored.debugLogs;
      logs.push({
        ts,
        level: isError ? "error" : "info",
        step,
        data: data !== null ? safeSerialize(data) : undefined
      });
      await chrome.storage.local.set({ debugLogs: logs });
    } catch (err) {
      console.error("[IG-Archiver] Failed to persist debug log:", err);
    }
  }

  // Converts any value to something JSON-safe for storage (falls back to string)
  function safeSerialize(val) {
    try {
      return JSON.parse(JSON.stringify(val));
    } catch {
      return String(val);
    }
  }

  // ===========================================================================
  // SECTION 5: TIMING / RANDOM DELAY HELPERS
  // Randomized waits make the browsing pattern less uniform.
  // ===========================================================================

  // Returns baseMs scaled by a random factor, never below minFloorMs
  function randomWaitMs(baseMs, multiplierMin = 0.75, multiplierMax = 1.45, minFloorMs = 1200) {
    const safeBase = Math.max(1000, Number(baseMs) || 3000);
    const factor = multiplierMin + Math.random() * (multiplierMax - multiplierMin);
    return Math.max(minFloorMs, Math.round(safeBase * factor));
  }

  // Basic promise-based sleep
  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  // Sleeps for a randomized duration; optionally logs the reason
  async function randomSleep(baseMs, multiplierMin = 0.75, multiplierMax = 1.45, minFloorMs = 1200, reason = "") {
    const ms = randomWaitMs(baseMs, multiplierMin, multiplierMax, minFloorMs);
    if (reason) {
      await dbg("RANDOM_WAIT", { reason, baseMs, waitedMs: ms });
    }
    await sleep(ms);
    return ms;
  }

  // ===========================================================================
  // SECTION 6: FILENAME / PATH SANITIZATION
  // Makes sure names derived from page content are safe for the filesystem.
  // ===========================================================================

  // Replaces illegal filename characters and trims leading/trailing dots
  function sanitizeSegment(str, fallback = "item") {
    const cleaned = String(str || "")
      .replace(/[<>:"/\\|?*\x00-\x1F\u007F]/g, "_")
      .replace(/^\.+|\.+$/g, "")
      .trim();
    return cleaned || fallback;
  }

  // Sanitizes every segment of a "a/b/c" style folder path
  function sanitizeFolderPath(folder, fallback = "posts") {
    const segments = String(folder || "")
      .split("/")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => sanitizeSegment(s, fallback));
    return segments.length ? segments.join("/") : fallback;
  }

  // ===========================================================================
  // SECTION 7: PAGE CONTEXT DETECTION
  // Works out which part of Instagram we're on (posts, reels, tagged, stories,
  // highlights) and whose profile it is, based on the URL and DOM.
  // ===========================================================================

  // Maps Instagram URLs to subfolder names under ig-archive/<username>/
  function getPageSection() {
    const pathname = location.pathname || "/";
    if (/^\/stories\/highlights\/[^/]+/i.test(pathname)) {
      return "highlights";
    }
    if (/^\/stories\/[^/]+/i.test(pathname)) {
      return "stories";
    }
    const parts = pathname.split("/").filter(Boolean);
    const second = (parts[1] || "").toLowerCase();
    if (second === "reels") return "reels";
    if (second === "tagged") return "tagged";
    return "posts";
  }

  // Determines the profile username from the URL (or from the page header
  // when viewing a highlight, since the URL only contains an ID)
  function getUsername() {
    const pathname = location.pathname || "/";
    const parts = pathname.split("/").filter(Boolean);

    if (/^\/stories\/highlights\/[^/]+/i.test(pathname)) {
      const headerLink = document.querySelector('header a[href^="/"]');
      const headerText = (headerLink?.textContent || "").trim().replace(/^@/, "");
      if (headerText) return sanitizeSegment(headerText, "highlights_profile");
      const hrefMatch = headerLink?.getAttribute("href")?.match(/^\/([^/?#]+)/);
      if (hrefMatch && hrefMatch[1] !== "stories") return sanitizeSegment(hrefMatch[1], "highlights_profile");
      return "highlights";
    }

    if (/^\/stories\/[^/]+/i.test(pathname) && parts[1] !== "highlights") {
      return sanitizeSegment(parts[1] || "stories_profile", "stories_profile");
    }

    return sanitizeSegment(parts[0] || "instagram_profile", "instagram_profile");
  }

  // ===========================================================================
  // SECTION 8: URL HELPERS
  // Filtering out UI assets, cleaning/normalizing media URLs, and building
  // de-duplication keys.
  // ===========================================================================

  // True for Instagram static UI assets and tiny avatar thumbnails (not content)
  function isUiAssetUrl(url) {
    return (
      !url ||
      url.includes("static.cdninstagram.com/rsrc.php") ||
      url.includes("/rsrc.php/") ||
      url.includes("/s150x150/") ||
      url.includes("/s160x160/")
    );
  }

  // Unescapes and normalizes a media URL. Rejects blob:/data: URLs and UI
  // assets. Uses the optional InstaReelsDownloader helper if loaded; otherwise
  // strips byte-range params from video URLs so the full file is downloaded.
  function cleanIgUrl(rawUrl, isVideo = false) {
    if (!rawUrl || typeof rawUrl !== "string") return null;
    let unescaped = rawUrl
      .replace(/\\u0026/g, "&")
      .replace(/&amp;/g, "&")
      .replace(/\\\//g, "/")
      .trim();
    if (unescaped.startsWith("blob:") || unescaped.startsWith("data:")) return null;
    if (isUiAssetUrl(unescaped)) return null;

    if (typeof InstaReelsDownloader !== "undefined") {
      unescaped = isVideo
        ? InstaReelsDownloader.normalizeVideoDownloadUrl(unescaped)
        : InstaReelsDownloader.normalizeDownloadUrl(unescaped);
    } else if (isVideo) {
      try {
        const u = new URL(unescaped);
        ["bytestart", "byteend", "range"].forEach((k) => u.searchParams.delete(k));
        unescaped = u.toString();
      } catch {}
    }

    return unescaped;
  }

  // De-duplication key: origin + path only (ignores query-string differences)
  function getMediaKey(url) {
    try {
      const u = new URL(url);
      return `${u.origin}${u.pathname}`;
    } catch {
      return url.split("?")[0];
    }
  }

  // ===========================================================================
  // SECTION 9: POST INFO PARSING & MODE FILTERING
  // Extracts type/shortcode from a link (post, reel, story, highlight) and
  // decides whether it matches the selected mode (posts / reels / all).
  // ===========================================================================

  // Parses an href into { type, shortcode, key, fullUrl }
  function parsePostInfo(href) {
    try {
      const u = new URL(href, location.origin);
      const match = u.pathname.match(/\/(p|reel)\/([^/]+)/i);
      if (match) {
        return {
          type: match[1].toLowerCase(),
          shortcode: match[2],
          key: `${match[1].toLowerCase()}:${match[2]}`,
          fullUrl: u.href
        };
      }
      const storyMatch = u.pathname.match(/\/stories\/(highlights|[^/]+)(?:\/([^/]+))?/i);
      if (storyMatch) {
        const isHighlight = storyMatch[1].toLowerCase() === "highlights";
        const id = storyMatch[2] || storyMatch[1];
        return {
          type: isHighlight ? "highlight" : "story",
          shortcode: id,
          key: `${isHighlight ? "highlight" : "story"}:${id}`,
          fullUrl: u.href
        };
      }
    } catch {}
    return {
      type: "p",
      shortcode: "post",
      key: href,
      fullUrl: href
    };
  }

  // Checks a post against the current mode setting
  function matchesMode(postInfo, section) {
    if (modeConfig === "posts") return postInfo.type === "p";
    if (modeConfig === "reels") {
      // Prevent Reels mode from leaking into /tagged/ or main feed posts
      return section === "reels" && postInfo.type === "reel";
    }
    return true; // "all"
  }

  // ===========================================================================
  // SECTION 10: FILENAME BUILDING & DOWNLOAD QUEUEING
  // Builds the target path (ig-archive/<user>/<section>/<name>.<ext>) and
  // sends the download request to the background script. Also triggers the
  // cooldown when the next target count is reached.
  // ===========================================================================

  // Creates the relative save path for a media file
  function buildUrlFilename(url, username, fallbackExt = "jpg", customBasename = null, shortcode = null, section = null) {
    let rawBasename = customBasename || "";
    if (!rawBasename) {
      try {
        const u = new URL(url);
        const segments = u.pathname.split("/").filter(Boolean);
        rawBasename = segments[segments.length - 1] || "";
      } catch {
        const noQuery = url.split("?")[0];
        const segments = noQuery.split("/").filter(Boolean);
        rawBasename = segments[segments.length - 1] || "";
      }
      rawBasename = decodeURIComponent(rawBasename);
    }

    rawBasename = sanitizeSegment(rawBasename, `media_${Date.now()}.${fallbackExt}`);

    const extMatch = rawBasename.match(/\.(jpg|jpeg|png|webp|mp4|mov)$/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : fallbackExt;
    let stem = extMatch ? rawBasename.slice(0, -extMatch[0].length) : rawBasename;

    // Append the post shortcode so files from different posts never collide
    if (shortcode && !customBasename) {
      stem = stem.replace(/_n$/i, "");
      const safeCode = sanitizeSegment(shortcode, "post");
      stem = `${stem}_${safeCode}`;
    }

    const folder = sanitizeFolderPath(section || getPageSection(), "posts");
    return `ig-archive/${username}/${folder}/${stem}.${ext}`;
  }

  // Cleans the URL, skips duplicates, and asks the background script to
  // download it. Returns the target filename, or null if skipped.
  function queueDownload(
    rawUrl,
    username,
    fallbackExt = "jpg",
    source = "post",
    postMediaUrls = null,
    customBasename = null,
    shortcode = null,
    section = null
  ) {
    const isVideo = fallbackExt === "mp4" || /\.mp4(?:[?#]|$)/i.test(String(rawUrl || ""));
    const url = cleanIgUrl(rawUrl, isVideo);
    if (!url) return null;

    // Record the URL in the per-post list (used for the JSON metadata file)
    if (Array.isArray(postMediaUrls) && !postMediaUrls.includes(url)) {
      postMediaUrls.push(url);
    }

    // Skip media that was already queued in this run
    const key = getMediaKey(url);
    if (seenMediaKeys.has(key)) {
      dbg("SKIP_DUPLICATE_MEDIA", { source, key: key.slice(-60) });
      return null;
    }

    seenMediaKeys.add(key);
    queuedCount++;
    const resolvedSection = section || getPageSection();
    const filename = buildUrlFilename(url, username, fallbackExt, customBasename, shortcode, resolvedSection);

    dbg("QUEUE_DOWNLOAD", { count: queuedCount, source, section: resolvedSection, filename, isVideo, url });

    // Hand the download off to the background service worker
    try {
      chrome.runtime.sendMessage({
        type: "DOWNLOAD",
        url,
        filename,
        section: resolvedSection,
        mediaType: isVideo ? "video" : "image"
      });
    } catch (err) {
      dbg("SEND_DOWNLOAD_MSG_ERROR", { filename, error: String(err) }, true);
    }

    // Start a cooldown pause once the download target is reached
    if (
      isCooldownSection(resolvedSection) &&
      nextCooldownTarget > 0 &&
      queuedCount >= nextCooldownTarget &&
      !pendingCooldownPromise
    ) {
      pendingCooldownPromise = runCooldownPause(resolvedSection, runGeneration);
    }

    return filename;

    return filename; // NOTE: duplicate, unreachable line (harmless, can be removed)
  }

  // ===========================================================================
  // SECTION 11: IMAGE & VIDEO URL EXTRACTION
  // Picks the highest-resolution image and finds video URLs (including those
  // sniffed from network traffic by a separate MAIN-world script).
  // ===========================================================================

  // Chooses the widest candidate from an <img> srcset, or falls back to src
  function pickBestImageUrl(img) {
    if (img.srcset) {
      const candidates = img.srcset
        .split(",")
        .map((entry) => entry.trim().split(/\s+/))
        .map(([url, descriptor]) => ({
          url,
          width: descriptor && descriptor.endsWith("w") ? parseInt(descriptor, 10) : 0
        }))
        .filter((item) => item.url);

      if (candidates.length > 0) {
        candidates.sort((a, b) => b.width - a.width);
        return candidates[0].url;
      }
    }
    return img.currentSrc || img.src;
  }

  // Cache of intercepted CDN MP4 URLs from reel_sniffer.js (MAIN world)
  const sniffedReelsByCode = new Map();
  let lastSniffedReelUrl = null;

  // Listens for MP4 URLs posted by the sniffer script and caches them by
  // shortcode (videos are often blob: URLs in the DOM, so real URLs must be
  // captured from network requests instead).
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.type !== "IG_ARCHIVER_REEL_MP4" || !data.url) return;

    const cleanUrl = cleanIgUrl(data.url, true);
    if (!cleanUrl) return;

    lastSniffedReelUrl = cleanUrl;
    if (data.shortcode) {
      if (!sniffedReelsByCode.has(data.shortcode)) {
        sniffedReelsByCode.set(data.shortcode, new Set());
      }
      sniffedReelsByCode.get(data.shortcode).add(cleanUrl);
    }
    dbg("SNIFFED_REEL_MP4", { shortcode: data.shortcode, source: data.source, url: cleanUrl });
  });

  // Returns sniffed video URLs for a shortcode (or the most recent one as fallback)
  function resolveSniffedVideoUrls(shortcode) {
    const urls = [];
    if (shortcode && sniffedReelsByCode.has(shortcode)) {
      urls.push(...sniffedReelsByCode.get(shortcode));
    }
    if (!urls.length && lastSniffedReelUrl) {
      urls.push(lastSniffedReelUrl);
    }
    return urls;
  }

  // Collects non-blob video URLs from <video> and <source> elements
  function extractVideoUrls(container) {
    const urls = [];
    const videos = Array.from(container.querySelectorAll("video"));
    videos.forEach((vid) => {
      if (vid.currentSrc && !vid.currentSrc.startsWith("blob:")) urls.push(vid.currentSrc);
      if (vid.src && !vid.src.startsWith("blob:")) urls.push(vid.src);
      vid.querySelectorAll("source").forEach((s) => {
        if (s.src && !s.src.startsWith("blob:")) urls.push(s.src);
      });
    });
    return urls;
  }

  // ===========================================================================
  // SECTION 12: PROFILE PHOTO ARCHIVING
  // Finds the profile avatar in the header and queues it for download.
  // ===========================================================================

  async function archiveProfilePhoto(username) {
    const header = document.querySelector("header") || document.querySelector("main") || document.body;
    const imgs = Array.from(header.querySelectorAll("img"));

    // Prefer an image whose alt text mentions "profile picture" or the username;
    // otherwise pick a roughly square image of avatar size near the top.
    const avatarImg =
      imgs.find((img) => {
        const alt = (img.alt || "").toLowerCase();
        return alt.includes("profile picture") || alt.includes(username.toLowerCase());
      }) ||
      imgs.find((img) => {
        const rect = img.getBoundingClientRect();
        const w = img.naturalWidth || rect.width || 0;
        const h = img.naturalHeight || rect.height || 0;
        return w >= 70 && h >= 70 && Math.abs(w - h) <= 15 && rect.top < 450;
      });

    if (!avatarImg) {
      await dbg("PROFILE_PHOTO_NOT_FOUND", { username });
      return;
    }

    const bestUrl = pickBestImageUrl(avatarImg);
    const safeUser = sanitizeSegment(username, "instagram_profile");
    queueDownload(bestUrl, username, "jpg", "profile_photo", null, `profile_photo_${safeUser}`, null, "posts");
  }

  // ===========================================================================
  // SECTION 13: POST METADATA JSON
  // Saves a .json file next to the media with the post URL, caption, place,
  // song, date, comments and the list of media URLs.
  // ===========================================================================

  async function savePostMetadataJson(postInfo, username, metadata, section = null) {
    const folder = sanitizeFolderPath(section || getPageSection(), "posts");
    const baseName = sanitizeSegment(`${postInfo.type}_${postInfo.shortcode}`, `post_${Date.now()}`);
    const jsonFilename = `ig-archive/${username}/${folder}/${baseName}.json`;
    const payload = {
      postUrl: postInfo.fullUrl,
      shortcode: postInfo.shortcode,
      type: postInfo.type,
      section: folder,
      username,
      archivedAt: new Date().toISOString(),
      ...metadata
    };

    // Encode as a data: URL so the background script can download it like any file
    const jsonText = JSON.stringify(payload, null, 2);
    const dataUrl = `data:application/json;charset=utf-8,${encodeURIComponent(jsonText)}`;

    await dbg("SAVE_POST_JSON", {
      filename: jsonFilename,
      mediaCount: metadata.mediaUrls.length,
      commentsCount: metadata.comments.length
    });

    try {
      chrome.runtime.sendMessage({
        type: "DOWNLOAD",
        url: dataUrl,
        filename: jsonFilename,
        section: folder
      });
    } catch (err) {
      await dbg("SAVE_POST_JSON_ERROR", { jsonFilename, error: String(err) }, true);
    }
  }

  // ===========================================================================
  // SECTION 14: POST CONTAINER & MEDIA COLLECTION
  // Locates the open post (modal dialog or post page) and gathers all images
  // and videos inside it.
  // ===========================================================================

  // Returns the element that contains the currently open post
  function getPostContainer() {
    const dialog = document.querySelector('[role="dialog"]');
    if (dialog) {
      return dialog.querySelector("article") || dialog;
    }
    return document.querySelector("main article") || document.querySelector("main") || document.body;
  }

  // Queues all images (except in reels mode) and videos found in a container.
  // Falls back to sniffed video URLs when the DOM only exposes blob: videos.
  function collectMediaInContainer(container, username, sourceLabel, postMediaUrls, postInfo = null, section = null) {
    const shortcode = postInfo?.shortcode || null;
    const resolvedSection = section || getPageSection();

    // Images (skipped in reels mode)
    if (modeConfig !== "reels") {
      const imgs = Array.from(container.querySelectorAll("img"));
      imgs.forEach((img, idx) => {
        const w = img.naturalWidth || img.width || 0;
        if (w > 0 && w < 180) {
          // Ignore tiny images (avatars, icons, emoji)
          dbg("SKIP_SMALL_IMG", { idx, width: w, alt: img.alt || "" });
          return;
        }
        const bestUrl = pickBestImageUrl(img);
        queueDownload(bestUrl, username, "jpg", sourceLabel, postMediaUrls, null, shortcode, resolvedSection);
      });
    }

    // Videos
    const videoUrls = extractVideoUrls(container);
    if (videoUrls.length > 0) {
      videoUrls.forEach((src) => {
        queueDownload(src, username, "mp4", sourceLabel, postMediaUrls, null, shortcode, resolvedSection);
      });
    } else if (
      container.querySelector("video") ||
      postInfo?.type === "reel" ||
      resolvedSection === "stories" ||
      resolvedSection.startsWith("highlights")
    ) {
      const sniffedUrls = resolveSniffedVideoUrls(shortcode);
      sniffedUrls.forEach((src) => {
        queueDownload(src, username, "mp4", `${sourceLabel}:sniffed`, postMediaUrls, null, shortcode, resolvedSection);
      });
    }
  }

  // ===========================================================================
  // SECTION 15: POST METADATA EXTRACTION (DOM SCRAPING)
  // Reads date, location, song, caption and up to 10 comments from the
  // open post.
  // ===========================================================================

  function extractPostMetadata(container, username) {
    // Post date from the <time> element
    const timeEl = container.querySelector("time");
    const date = timeEl
      ? timeEl.getAttribute("datetime") || (timeEl.textContent || "").trim() || null
      : null;

    // Location tag
    const locLink = container.querySelector('a[href*="/explore/locations/"]');
    const place = locLink ? (locLink.textContent || "").trim() || null : null;

    // Audio/song info (mainly for reels)
    const audioLink = container.querySelector('a[href*="/audio/"], a[href*="/reels/audio/"]');
    let song = audioLink ? (audioLink.textContent || "").trim() || null : null;
    if (!song) {
      const audioCandidate = Array.from(container.querySelectorAll("a, span")).find((el) => {
        const href = el.getAttribute?.("href") || "";
        const aria = (el.getAttribute?.("aria-label") || "").toLowerCase();
        return href.includes("audio") || aria.includes("original audio") || aria.includes("audio track");
      });
      if (audioCandidate) {
        song = (audioCandidate.textContent || "").trim() || null;
      }
    }

    // Caption/description: prefer <h1>, otherwise guess from text next to the owner's link
    let description = null;
    const h1 = container.querySelector("h1");
    if (h1 && (h1.textContent || "").trim()) {
      description = h1.textContent.trim();
    } else {
      const spans = Array.from(container.querySelectorAll("span, div")).filter((el) => {
        if (el.children.length > 0) return false;
        const txt = (el.textContent || "").trim();
        if (txt.length < 3) return false;
        if (el.closest("button") || el.closest("nav") || el.closest("time")) return false;
        return true;
      });

      const ownerSpan = spans.find((el) => {
        const prevLinks = Array.from(el.parentElement?.parentElement?.querySelectorAll("a") || []);
        return prevLinks.some((a) => (a.getAttribute("href") || "").includes(`/${username}/`));
      });
      if (ownerSpan) {
        description = ownerSpan.textContent.trim();
      }
    }

    // Comments (first 10 only): author, text, date
    const comments = [];
    const listItems = Array.from(container.querySelectorAll("ul li, [role='list'] [role='listitem']"));
    for (const li of listItems) {
      if (comments.length >= 10) break;
      if (li.querySelector("time") === null && li.querySelectorAll("span").length < 2) continue;

      const userLink = li.querySelector('a[href^="/"]');
      const author = userLink ? (userLink.textContent || "").trim() || null : null;
      const commentTime =
        li.querySelector("time")?.getAttribute("datetime") ||
        (li.querySelector("time")?.textContent || "").trim() ||
        null;

      const textParts = Array.from(li.querySelectorAll("span"))
        .filter((s) => s.children.length === 0)
        .map((s) => (s.textContent || "").trim())
        .filter(Boolean);

      // Remove author name, timestamps and UI words (Like, Reply, "2w", ...)
      const filteredText = textParts.filter(
        (t) =>
          t !== author &&
          t !== commentTime &&
          !/^(like|reply|see translation|\d+\s*(w|d|h|m|s))$/i.test(t)
      );

      const text = filteredText.join(" ").trim();
      if (text) {
        comments.push({
          author,
          text,
          date: commentTime
        });
      }
    }

    return {
      description,
      place,
      song,
      date,
      comments: comments.slice(0, 10)
    };
  }

  // ===========================================================================
  // SECTION 16: CAROUSEL NAVIGATION & DIALOG CLOSING
  // Helpers for stepping through multi-image posts and returning to the
  // profile grid after a post has been archived.
  // ===========================================================================

  // Finds an enabled "Next" button inside a post's carousel
  function findCarouselNextButton(container) {
    const buttons = Array.from(container.querySelectorAll("button"));
    for (const btn of buttons) {
      const label = (btn.getAttribute("aria-label") || "").trim().toLowerCase();
      if (
        label === "next" ||
        label.includes("next photo") ||
        label.includes("next slide") ||
        label.includes("go forward")
      ) {
        if (!btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
          return btn;
        }
      }
    }
    return null;
  }

  // Closes the post modal (via Close button or Escape). If the browser ended up
  // on a standalone /p/ or /reel/ page, navigates back to the profile.
  async function closeOpenPostIfNeeded(profileUrl, delayMs) {
    const dialogs = Array.from(document.querySelectorAll('[role="dialog"]'));
    const activeDialog = dialogs[dialogs.length - 1];

    if (activeDialog) {
      const dialogText = (activeDialog.textContent || "").toLowerCase();
      // Don't try to close share dialogs the same way
      const isShareDialog = dialogText.includes("send to") || dialogText.includes("share");

      if (!isShareDialog) {
        const closeBtn = Array.from(activeDialog.querySelectorAll("button")).find((btn) => {
          const label = (btn.getAttribute("aria-label") || "").trim().toLowerCase();
          return label === "close";
        });

        if (closeBtn) {
          closeBtn.click();
          await randomSleep(1000, 0.7, 1.4, 600, "close_dialog_btn");
          return;
        }
      }

      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", keyCode: 27, bubbles: true }));
      await randomSleep(1000, 0.7, 1.4, 600, "close_dialog_esc");
    }

    if (
      profileUrl &&
      location.href !== profileUrl &&
      (location.pathname.includes("/p/") || location.pathname.includes("/reel/"))
    ) {
      history.back();
      await randomSleep(delayMs, 0.7, 1.3, 900, "navigate_back_to_profile");
    }
  }

  // ===========================================================================
  // SECTION 17: POST ARCHIVING (OPEN, CAPTURE, SAVE, CLOSE)
  // Core per-post workflow: open the post, capture every carousel slide,
  // save metadata JSON, close the post, then wait.
  // ===========================================================================

  // True once the user-defined post limit has been reached
  function hasReachedPostLimit() {
    return maxPostsConfig > 0 && postsProcessed >= maxPostsConfig;
  }

  async function interactAndArchivePost(linkEl, username, delayMs, profileUrl, section, gen) {
    if (!running || gen !== runGeneration || hasReachedPostLimit()) return;

    const href = linkEl.getAttribute("href");
    if (!href) return;

    // Skip posts that don't match the mode or were already handled
    const postInfo = parsePostInfo(href);
    if (!matchesMode(postInfo, section)) return;
    if (processedPostKeys.has(postInfo.key)) return;
    processedPostKeys.add(postInfo.key);

    postsProcessed++;
    const postMediaUrls = [];

    await dbg("OPEN_POST_START", {
      postNumber: postsProcessed,
      maxPosts: maxPostsConfig,
      mode: modeConfig,
      section,
      postKey: postInfo.key
    });

    try {
      // Scroll to the thumbnail and click it to open the post
      linkEl.scrollIntoView({ behavior: "smooth", block: "center" });
      await randomSleep(1000, 0.6, 1.4, 500, "scroll_to_post_link");
      linkEl.click();
      await randomSleep(delayMs, 0.85, 1.5, 1500, "wait_post_open");

      const container = getPostContainer();
      const postSlideKeys = new Set(); // media keys seen across slides (to detect when nothing new appears)
      let slideStep = 1;

      // Captures media for the current slide; returns true if new media was found
      function recordSlideMedia() {
        const beforeSize = postSlideKeys.size;
        collectMediaInContainer(
          container,
          username,
          `post:${postInfo.key}:slide-${slideStep}`,
          postMediaUrls,
          postInfo,
          section
        );

        container.querySelectorAll("img").forEach((img) => {
          const w = img.naturalWidth || img.width || 0;
          if (w > 0 && w < 180) return;
          const bestUrl = cleanIgUrl(pickBestImageUrl(img), false);
          if (bestUrl) postSlideKeys.add(getMediaKey(bestUrl));
        });

        extractVideoUrls(container).forEach((vUrl) => {
          const cleanV = cleanIgUrl(vUrl, true);
          if (cleanV) postSlideKeys.add(getMediaKey(cleanV));
        });

        return postSlideKeys.size > beforeSize;
      }

      // Capture the first slide
      recordSlideMedia();

      // Step through the carousel (max 20 slides, stop after 2 slides with nothing new)
      const maxSlidesPerPost = 20;
      let stagnantClicks = 0;

      while (running && gen === runGeneration && slideStep < maxSlidesPerPost) {
        const nextBtn = findCarouselNextButton(container);
        if (!nextBtn) {
          await dbg("CAROUSEL_END_OR_SINGLE_POST", { postKey: postInfo.key, slidesCaptured: slideStep });
          break;
        }

        slideStep++;
        await dbg("CLICK_CAROUSEL_NEXT", { postKey: postInfo.key, slideStep });
        nextBtn.click();
        await randomSleep(delayMs, 0.75, 1.45, 1200, `carousel_slide_${slideStep}`);

        const addedNew = recordSlideMedia();
        if (!addedNew) {
          stagnantClicks++;
          if (stagnantClicks >= 2) {
            await dbg("CAROUSEL_NO_NEW_MEDIA_STOP", { postKey: postInfo.key, slideStep });
            break;
          }
        } else {
          stagnantClicks = 0;
        }
      }

      // Save the post's metadata alongside its media
      const meta = extractPostMetadata(container, username);
      await savePostMetadataJson(
        postInfo,
        username,
        {
          ...meta,
          mediaUrls: postMediaUrls
        },
        section
      );

      // Close the post, pause, and honor any pending cooldown
      await closeOpenPostIfNeeded(profileUrl, delayMs);
      await randomSleep(delayMs, 0.6, 1.2, 1000, "between_posts");
      await awaitPendingCooldownIfAny(gen);
    } catch (err) {
      await dbg("INTERACT_POST_ERROR", { postKey: postInfo.key, error: String(err) }, true);
      await closeOpenPostIfNeeded(profileUrl, delayMs);
    }
  }

  // Finds all post/reel links currently visible in the grid and archives each
  // one that matches the mode and hasn't been processed yet.
  async function processVisiblePosts(username, delayMs, profileUrl, section, gen) {
    const links = Array.from(document.querySelectorAll('main a[href*="/p/"], main a[href*="/reel/"]'));
    await dbg("SCAN_POST_LINKS", {
      found: links.length,
      mode: modeConfig,
      section,
      postsProcessed,
      maxPosts: maxPostsConfig
    });

    for (const linkEl of links) {
      if (!running || gen !== runGeneration || hasReachedPostLimit()) break;
      const href = linkEl.getAttribute("href");
      if (!href) continue;
      const postInfo = parsePostInfo(href);
      if (!matchesMode(postInfo, section)) continue;
      if (processedPostKeys.has(postInfo.key)) continue;

      await interactAndArchivePost(linkEl, username, delayMs, profileUrl, section, gen);

      // Report progress to the popup
      chrome.runtime.sendMessage({
        type: "PROGRESS",
        count: queuedCount,
        postsProcessed,
        username
      });
    }
  }

  // ===========================================================================
  // SECTION 18: STORIES (BUILT-IN SIMPLE LOOP)
  // Captures the story currently on screen, then clicks "Next" until finished.
  // ===========================================================================

  // Saves the media and a small metadata JSON for the active story
  async function captureActiveStory(username, section) {
    const container = document.querySelector('[role="dialog"]') || document.querySelector("main") || document.body;
    const storyIdMatch = location.pathname.match(/\/stories\/([^/?#]+)/i);
    const storyId = storyIdMatch ? storyIdMatch[1] : `story_${Date.now()}`;
    const postInfo = {
      type: "story",
      shortcode: storyId,
      key: `story:${storyId}`,
      fullUrl: location.href
    };
    const postMediaUrls = [];

    postsProcessed++;
    collectMediaInContainer(container, username, `story:${storyId}`, postMediaUrls, postInfo, section);
    await savePostMetadataJson(
      postInfo,
      username,
      {
        description: null,
        place: null,
        song: null,
        date: new Date().toISOString(),
        comments: [],
        mediaUrls: postMediaUrls
      },
      section
    );
    chrome.runtime.sendMessage({
      type: "PROGRESS",
      count: queuedCount,
      postsProcessed,
      username
    });
  }

  // Loops through stories until there is no "Next" button, the limit is hit,
  // or 3 consecutive steps produce no new downloads.
  async function runStoryLoop(username, section, delayMs, gen) {
    let stagnantSteps = 0;
    while (running && gen === runGeneration && !hasReachedPostLimit()) {
      const beforeCount = queuedCount;
      await captureActiveStory(username, section);

      const nextBtn = Array.from(document.querySelectorAll("button")).find((btn) => {
        const label = (btn.getAttribute("aria-label") || "").trim().toLowerCase();
        return label === "next" || label.includes("next story") || label.includes("go forward");
      });

      if (!nextBtn || nextBtn.disabled) break;
      nextBtn.click();
      await randomSleep(delayMs, 0.75, 1.35, 1200, `next_${section}`);

      if (queuedCount === beforeCount) {
        stagnantSteps++;
        if (stagnantSteps >= 3) break;
      } else {
        stagnantSteps = 0;
      }
    }
  }

  // ===========================================================================
  // SECTION 19: MAIN RUN LOOP (POSTS / REELS / TAGGED / STORIES / HIGHLIGHTS)
  // Entry point for a normal archive run. Resets state, picks the right
  // strategy for the current page section, and reports completion.
  // ===========================================================================

  async function runLoop(delayMs) {
    // Start a new run generation and reset all counters/state
    const gen = ++runGeneration;
    running = true;
    postsProcessed = 0;
    queuedCount = 0;
    seenMediaKeys.clear();
    processedPostKeys.clear();
    nextCooldownTarget = pickNextCooldownTarget(0);
    pendingCooldownPromise = null;
    let noNewMediaScrolls = 0;

    const section = getPageSection();
    const username = getUsername();
    const profileUrl = location.href;
    setRunState(true, { username, section });
    let unchangedScrolls = 0;
    let lastHeight = 0;

    await dbg("RUN_START", {
      gen,
      username,
      section,
      delayMs,
      maxPosts: maxPostsConfig,
      mode: modeConfig,
      url: profileUrl
    });

    try {
      // --- Highlights: delegate to the separate IgHighlightsArchiver module ---
      if (section === "highlights") {
        if (window.IgHighlightsArchiver && typeof window.IgHighlightsArchiver.archiveActiveHighlights === "function") {
          await window.IgHighlightsArchiver.archiveActiveHighlights({
            username,
            delayMs,
            maxItems: maxPostsConfig,
            isRunning: () => running && gen === runGeneration,
            dbg,
            randomSleep,
            queueDownload,
            cleanIgUrl,
            resolveSniffedVideoUrls,
            onProgress: (slidesProcessed) => {
              postsProcessed = slidesProcessed;
              chrome.runtime.sendMessage({
                type: "PROGRESS",
                count: queuedCount,
                postsProcessed,
                username
              });
            }
          });
        } else {
          // Module missing: fall back to the generic story loop
          await dbg("HIGHLIGHTS_MODULE_MISSING", null, true);
          await runStoryLoop(username, section, delayMs, gen);
        }
        return;
      }

      // --- Stories: use the built-in story loop ---
      if (section === "stories") {
        await runStoryLoop(username, section, delayMs, gen);
        return;
      }

      // --- Reels mode only makes sense on the /reels/ tab ---
      if (modeConfig === "reels" && section !== "reels") {
        await dbg("MODE_SECTION_MISMATCH", {
          mode: modeConfig,
          section,
          message: "Reels mode only runs on the /reels/ tab; skipping non-reel section."
        });
        return;
      }

      // --- Archive the profile picture first (main posts tab only) ---
      if (modeConfig !== "reels" && section === "posts") {
        await archiveProfilePhoto(username);
        await randomSleep(delayMs, 0.6, 1.2, 900, "after_profile_photo");
      }


      // --- Main grid loop: archive visible posts, scroll for more, repeat ---
      while (running && gen === runGeneration && !hasReachedPostLimit()) {
        await awaitPendingCooldownIfAny(gen);
        if (!running || gen !== runGeneration || hasReachedPostLimit()) break;

        const mediaBeforeScroll = queuedCount;
        await processVisiblePosts(username, delayMs, profileUrl, section, gen);

        if (!running || gen !== runGeneration || hasReachedPostLimit()) break;

        // Scroll down ~85% of the viewport to load more posts
        const prevScrollY = window.scrollY;
        window.scrollBy(0, window.innerHeight * 0.85);
        await dbg("SCROLLED", { fromY: prevScrollY, toY: window.scrollY });

        await randomSleep(delayMs, 0.8, 1.6, 1500, "scroll_load_wait");

        // Stop after 10 scrolls in a row with no new media and no page growth
        const newHeight = document.documentElement.scrollHeight;
        const gainedMedia = queuedCount > mediaBeforeScroll;
        if (!gainedMedia && newHeight === lastHeight) {
          noNewMediaScrolls++;
          await dbg("NO_NEW_MEDIA_SCROLL", { height: newHeight, noNewMediaScrolls, max: 10 });
          if (noNewMediaScrolls >= 10) {
            await dbg("STOP_AFTER_10_EMPTY_SCROLLS", { height: newHeight, queuedCount });
            break;
          }
        } else {
          if (gainedMedia) noNewMediaScrolls = 0;
          lastHeight = newHeight;
        }
      }
    } catch (err) {
      await dbg("RUN_LOOP_ERROR", { error: String(err) }, true);
    } finally {
      // Only finalize if this run is still the current one (not superseded/stopped)
      if (gen === runGeneration) {
        running = false;
        pendingCooldownPromise = null;
        await dbg("RUN_DONE", { username, section, mode: modeConfig, postsProcessed, totalQueued: queuedCount });
        chrome.storage.local.set({
          igArchiverRunState: {
            running: false,
            count: queuedCount,
            postsProcessed,
            username,
            updatedAt: Date.now()
          }
        }).catch(() => {});
        chrome.runtime.sendMessage({
          type: "DONE",
          count: queuedCount,
          postsProcessed,
          username
        }).catch(() => {});
      }
    }
  }

  // ===========================================================================
  // SECTION 20: STANDALONE HIGHLIGHTS JOB
  // Triggered by its own popup button. Independent of posts/reels mode and
  // uses the IgHighlightsArchiver module's auto mode.
  // ===========================================================================

  // Standalone highlights job (own button/settings in the popup). Independent of posts/reels mode.
  async function runHighlightsJob(delayMs, maxItems) {
    const gen = ++runGeneration;
    running = true;
    postsProcessed = 0;
    queuedCount = 0;
    seenMediaKeys.clear();

    // Work out the username: from the URL on a profile, or a generic folder on a highlight page
    const parts = (location.pathname || "/").split("/").filter(Boolean);
    const onHighlight = /^\/stories\/highlights\/\d+/i.test(location.pathname || "");
    const username = onHighlight ? "highlights" : sanitizeSegment(parts[0] || "instagram_profile", "instagram_profile");

    await dbg("HIGHLIGHTS_JOB_START", { gen, username, delayMs, maxItems, url: location.href });
    try {
      const api = window.IgHighlightsArchiver;
      if (!api || typeof api.archiveHighlightsAuto !== "function") {
        await dbg("HIGHLIGHTS_MODULE_MISSING", null, true);
        return;
      }
      await api.archiveHighlightsAuto({
        username,
        delayMs,
        maxItems,
        isRunning: () => running && gen === runGeneration,
        dbg,
        randomSleep,
        queueDownload,
        cleanIgUrl,
        resolveSniffedVideoUrls,
        onProgress: (n) => {
          postsProcessed = n;
          chrome.runtime.sendMessage({ type: "PROGRESS", job: "highlights", count: queuedCount, postsProcessed: n, username });
        }
      });
    } catch (err) {
      await dbg("HIGHLIGHTS_JOB_ERROR", { error: String(err) }, true);
    } finally {
      if (gen === runGeneration) {
        running = false;
        await dbg("HIGHLIGHTS_JOB_DONE", { username, totalQueued: queuedCount });
        chrome.runtime.sendMessage({ type: "DONE", job: "highlights", count: queuedCount, postsProcessed, username });
      }
    }
  }

  // ===========================================================================
  // SECTION 21: MESSAGE LISTENER (POPUP -> CONTENT SCRIPT COMMANDS)
  // Handles START_STORIES, START_HIGHLIGHTS, START and STOP actions sent from
  // the extension popup/background.
  // ===========================================================================

  chrome.runtime.onMessage.addListener((msg) => {
 // ---- START_STORIES: run the separate IgStoriesArchiver module ----
 if (msg.action === "START_STORIES") {
  // Extract username from URL (handles /stories/<user>/... and /<user>/...)
  const pathMatch = location.pathname.match(/^\/stories\/([^/]+)|^\/([^/]+)\//);
  let username = null;
  if (pathMatch) {
    const raw = pathMatch[1] || pathMatch[2];
    // Ignore reserved Instagram route names
    const blocked = ["explore", "stories", "reels", "direct", "highlights", "accounts"];
    if (raw && !blocked.includes(raw.toLowerCase())) {
      username = raw;
    }
  }

  // Context object passed to the stories module (its own minimal helpers)
  const ctx = {
    delayMs: msg.delayMs,
    maxItems: msg.maxItems,
    username: username,
    isRunning: () => running,
    dbg: async (code, data, fatal) => console.log("[STORIES]", code, data),
    // Simplified random sleep: jittered delay capped at "cap" ms
    randomSleep: async (ms, a, b, cap, tag) => {
      const jitter = ms * (a + Math.random() * (b - a));
      await new Promise(r => setTimeout(r, Math.min(jitter, cap)));
    },
    // Sends the download request straight to the background script
    queueDownload: (url, user, ext, collection, shortcode, stem, userId, section) => {
      chrome.runtime.sendMessage({
        type: "DOWNLOAD",
        url: url,
        filename: `ig-archive/${user}/${section}/${stem}.${ext}`,
        section: section,
      });
      return `${section}/${stem}.${ext}`;
    },
    onProgress: (n) => chrome.runtime.sendMessage({
      job: "stories",
      type: "PROGRESS",
      postsProcessed: n,
      username: username
    }),
  };

  // Run the stories archiver and report completion (or failure) to the popup
  running = true;
  IgStoriesArchiver.archiveStories(ctx).then((n) => {
    running = false;
    chrome.runtime.sendMessage({
      job: "stories",
      type: "DONE",
      postsProcessed: n,
      username: username
    });
  }).catch((err) => {
    running = false;
    console.error("[STORIES] Fatal error:", err);
    chrome.runtime.sendMessage({
      job: "stories",
      type: "DONE",
      postsProcessed: 0,
      username: username
    });
  });
}
    // ---- START_HIGHLIGHTS: begin the standalone highlights job ----
    if (msg.action === "START_HIGHLIGHTS") {
      running = false; // cancel any in-flight run first
      const m = Number(msg.maxItems);
      runHighlightsJob(msg.delayMs || 3000, Number.isFinite(m) && m >= 0 ? Math.floor(m) : 0);
      return;
    }
    // ---- START: begin a posts/reels/all archive run ----
    if (msg.action === "START") {
      // Cancel any stale/in-flight run before starting a fresh one
      running = false;
      const parsedMax = Number(msg.maxPosts);
      maxPostsConfig = Number.isFinite(parsedMax) && parsedMax >= 0 ? Math.floor(parsedMax) : 3;
      modeConfig = ["posts", "reels", "all"].includes(msg.mode) ? msg.mode : "all";
      runLoop(msg.delayMs || 3000);
      // ---- STOP: cancel the current run and persist the stopped state ----
      } else if (msg.action === "STOP") {
        running = false;
        runGeneration++; // invalidates any running async loops
        pendingCooldownPromise = null;
        chrome.storage.local.set({
          igArchiverRunState: { running: false, count: queuedCount, postsProcessed, updatedAt: Date.now() }
        }).catch(() => {});
        dbg("STOP_REQUESTED");
    }
  });
}
