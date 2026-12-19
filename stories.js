// =============================================================================
// stories.js  (commented version)
// Active stories archiver module for IG-Archiver (loaded as a content script
// and exposed globally as window.IgStoriesArchiver).
//
// Strategy: use the page-context API bridge / REST /api/v1/ endpoints first,
// and fall back to a Relay GraphQL query using live session tokens captured
// by background.js.
//
// Output: ig-archive/<username>/stories/<idx>_<YYYY-MM-DD>_<pk>.jpg|mp4
//         ig-archive/<username>/stories/_stories_meta.json
// =============================================================================

/**
 * stories.js â€” Active stories archiver for IG-Archiver.
 * Uses PolarisInstapi bridge / REST /api/v1/, with GraphQL fallback using
 * live session headers/tokens captured by background.js.
 * Output: ig-archive/<username>/stories/<idx>_<YYYY-MM-DD>_<pk>.jpg|mp4
 *         ig-archive/<username>/stories/_stories_meta.json
 */
// IIFE wrapper: keeps all helpers private and receives the global object
// (globalThis or window) so the public API can be attached at the bottom.
(function (global) {
  "use strict";

  // ===========================================================================
  // SECTION 1: CONSTANTS
  // Instagram web-client identifiers and the GraphQL query used as a fallback.
  // ===========================================================================

  const IG_APP_ID = "936619743392459";                  // Instagram web app ID sent in request headers
  const IG_ASBD_ID = "129477";                          // "x-asbd-id" header value
  const STORIES_DOC_ID = "29184890191114309";           // GraphQL doc_id for the stories reel query
  const STORIES_FRIENDLY_NAME = "PolarisStoriesV3ReelPageStandaloneQuery";

  // ===========================================================================
  // SECTION 2: USERNAME FROM URL
  // Reads the username from /<user>/ or /stories/<user>/ URLs, ignoring the
  // reserved "stories" and "highlights" path segments.
  // ===========================================================================

  function getUserIdFromProfile() {
    const u = (location.pathname.match(/^\/(?:stories\/)?([^/]+)/) || [])[1];
    return { username: u && u !== "stories" && u !== "highlights" ? u : null };
  }

  // ===========================================================================
  // SECTION 3: REQUEST LAYER (BRIDGE + DIRECT FETCH)
  // Two ways to call Instagram's REST API:
  //   1. bridgeGet: asks reel_sniffer.js (running in the page's MAIN world) to
  //      make the request, so it carries the page's own context.
  //   2. directGet: a normal fetch from the content script using captured auth.
  // igGet tries the bridge first and falls back to the direct fetch.
  // ===========================================================================

  let reqSeq = 0; // counter to make each bridge request ID unique

  // Sends a request to the page-context script via window.postMessage and
  // waits for the matching response (matched by id), with a timeout.
  function bridgeGet(path, query, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const id = `igarc_s_${Date.now()}_${++reqSeq}`;
      const timer = setTimeout(() => {
        window.removeEventListener("message", onMsg);
        reject(new Error("bridge timeout"));
      }, timeoutMs);
      function onMsg(ev) {
        const m = ev.data;
        if (ev.source !== window || !m || m.type !== "IG_ARCHIVER_API_RES" || m.id !== id) return;
        clearTimeout(timer);
        window.removeEventListener("message", onMsg);
        m.ok ? resolve(m.data) : reject(new Error(m.error || "bridge error"));
      }
      window.addEventListener("message", onMsg);
      window.postMessage({ type: "IG_ARCHIVER_API_REQ", id, path, query }, "*");
    });
  }

  // Gets request headers and tokens (fb_dtsg, lsd, av) captured by background.js.
  // If unavailable, builds minimal default headers from sessionStorage.
  async function getAuth() {
    try {
      const res = await chrome.runtime.sendMessage({ type: "GET_IG_AUTH" });
      if (res && res.ok) return res;
    } catch (_) {}
    let claim = "0";
    try {
      claim = sessionStorage.getItem("www-claim-v2") || sessionStorage.getItem("__ig_www_claim") || "0";
    } catch (_) {}
    return {
      headers: {
        "x-ig-app-id": IG_APP_ID,
        "x-ig-www-claim": claim,
        "x-asbd-id": IG_ASBD_ID,
        "x-requested-with": "XMLHttpRequest"
      },
      fb_dtsg: "",
      lsd: "",
      av: "0"
    };
  }

  // Direct GET request to instagram.com using the logged-in session cookies.
  // Query values are URL-encoded (but ":" is kept readable). Throws readable
  // errors on rate limiting (HTTP 429) or other failures.
  async function directGet(path, query) {
    const auth = await getAuth();
    const qs = Object.keys(query || {})
      .map((k) => `${k}=${encodeURIComponent(query[k]).replace(/%3A/gi, ":")}`)
      .join("&");
    const res = await fetch(`https://www.instagram.com${path}${qs ? "?" + qs : ""}`, {
      credentials: "include",
      headers: {
        ...auth.headers,
        accept: "application/json"
      }
    });
    if (res.status === 429) throw new Error("HTTP 429 rate limit");
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
    return res.json();
  }

  // Main GET helper: bridge first, direct fetch as fallback
  async function igGet(path, query) {
    try {
      return await bridgeGet(path, query);
    } catch (e) {
      console.warn("[IG-Archiver] stories bridge failed, direct fetch:", e.message);
      return directGet(path, query);
    }
  }

  // ===========================================================================
  // SECTION 4: GRAPHQL FALLBACK
  // Used when the REST endpoint returns no stories. POSTs a Relay-style
  // GraphQL query with the captured session tokens.
  // ===========================================================================

  // Fetches a user's active stories reel via GraphQL.
  // Returns the matching reel object, or null if nothing came back.
  async function fetchStoriesGraphQL(userId) {
    const auth = await getAuth();
    const headers = {
      ...auth.headers,
      "content-type": "application/x-www-form-urlencoded",
      "x-fb-friendly-name": STORIES_FRIENDLY_NAME,
      "x-root-field-name": "xdt_api__v1__feed__reels_media",
      "x-ig-max-touch-points": "0"
    };
    const body = new URLSearchParams({
      av: auth.av || "0",
      __d: "www",
      __user: "0",
      __a: "1",
      fb_dtsg: auth.fb_dtsg || "",
      lsd: auth.lsd || "",
      __spin_b: "trunk",
      fb_api_caller_class: "RelayModern",
      fb_api_req_friendly_name: STORIES_FRIENDLY_NAME,
      server_timestamps: "true",
      variables: JSON.stringify({
        reel_ids_arr: [String(userId)],
        __relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider: true
      }),
      doc_id: STORIES_DOC_ID
    });

    const res = await fetch("https://www.instagram.com/graphql/query", {
      method: "POST",
      credentials: "include",
      headers,
      body: body.toString()
    });
    if (!res.ok) throw new Error(`GraphQL HTTP ${res.status}`);
    const json = await res.json();
    const list = json?.data?.xdt_api__v1__feed__reels_media?.reels_media;
    if (Array.isArray(list) && list.length) {
      // Prefer the reel that matches the requested user; otherwise take the first
      return list.find((r) => String(r?.id) === String(userId) || String(r?.user?.pk) === String(userId)) || list[0];
    }
    return json?.reel || null;
  }

  // ===========================================================================
  // SECTION 5: MEDIA SELECTION
  // Chooses the highest-resolution video or image from a story item.
  // ===========================================================================

  // From a list of media candidates, returns the one with the largest pixel area
  function bestByArea(list) {
    if (!Array.isArray(list) || !list.length) return null;
    return list
      .filter((c) => c && typeof c.url === "string")
      .sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0))[0];
  }

  // Prefers video if present, otherwise the best image. Returns { url, ext } or null.
  function pickMedia(item) {
    const v = bestByArea(item.video_versions);
    if (v) return { url: v.url, ext: "mp4" };
    const i = bestByArea(item.image_versions2 && item.image_versions2.candidates);
    if (i) return { url: i.url, ext: "jpg" };
    return null;
  }

  // ===========================================================================
  // SECTION 6: USER ID RESOLUTION
  // Stories are requested by numeric user ID, so the username must be
  // converted first: API lookup, then scraping the profile page HTML.
  // ===========================================================================

  async function resolveUserId(username) {
    // Attempt 1: profile info API
    try {
      const data = await igGet("/api/v1/users/web_profile_info/", { username });
      const id = data?.data?.user?.id || data?.data?.user?.pk;
      if (id) return id;
    } catch (_) {}

    // Attempt 2: load the profile page HTML and extract the ID with regexes
    const res = await fetch(`https://www.instagram.com/${encodeURIComponent(username)}/`, {
      method: "GET",
      credentials: "include"
    });
    const html = await res.text();
    const m =
      html.match(/<meta\s+property="instapp:owner_user_id"\s+content="(\d+)"/i) ||
      html.match(/"profilePage_(\d+)"/) ||
      html.match(/"profile_id":\s*"(\d+)"/);
    return m ? m[1] : null;
  }

  // ===========================================================================
  // SECTION 7: MAIN ARCHIVING FUNCTION
  // Flow:
  //   1. Resolve username and user ID
  //   2. Fetch the stories reel (REST first, GraphQL as fallback)
  //   3. Queue a download for each story item (named 001_<date>_<pk>)
  //   4. Write a _stories_meta.json summary
  // Returns the number of items queued.
  // ===========================================================================

  async function archiveStories(ctx) {
    // Pull helpers and settings from the context provided by content.js
    const { delayMs, maxItems, isRunning, dbg, randomSleep, queueDownload, onProgress } = ctx;

    // --- Step 1: username and user ID ---
    let username = ctx.username;
    if (!username) {
      username = getUserIdFromProfile().username;
    }
    if (!username) {
      await dbg("STORIES_NO_USERNAME", { url: location.href }, true);
      return 0;
    }

    let userId;
    try {
      userId = await resolveUserId(username);
      if (!userId) throw new Error("userId not resolved");
    } catch (e) {
      await dbg("STORIES_USERID_ERROR", { error: String(e) }, true);
      return 0;
    }

    // --- Step 2: fetch the stories reel (REST, then GraphQL) ---
    let reel = null;
    try {
      const tray = await igGet(`/api/v1/feed/user/${userId}/story/`, {});
      reel = (tray?.reels && tray.reels[userId]) || (tray?.reels_media && tray.reels_media[0]) || null;
    } catch (e) {
      await dbg("STORIES_REST_FALLBACK_TO_GQL", { error: String(e) });
    }

    if (!reel || !Array.isArray(reel.items) || !reel.items.length) {
      try {
        reel = await fetchStoriesGraphQL(userId);
      } catch (e) {
        await dbg("STORIES_GQL_ERROR", { error: String(e) }, true);
        return 0;
      }
    }

    // No active stories found
    if (!reel || !Array.isArray(reel.items) || !reel.items.length) {
      await dbg("STORIES_EMPTY", { userId, username });
      return 0;
    }

    await dbg("STORIES_START", { userId, username, items: reel.items.length });

    const section = "stories";
    const metaItems = []; // collected for the meta JSON
    let count = 0;

    // --- Step 3: loop over each story item and queue its download ---
    for (let i = 0; i < reel.items.length; i++) {
      if (!isRunning()) break;                             // user pressed STOP
      if (maxItems > 0 && count >= maxItems) break;        // item limit reached

      const item = reel.items[i];
      const media = pickMedia(item);
      if (!media) continue;

      // File name: 3-digit index + date taken + item ID
      const date = item.taken_at
        ? new Date(item.taken_at * 1000).toISOString().slice(0, 10)
        : "nodate";
      const stem = `${String(i + 1).padStart(3, "0")}_${date}_${item.pk || item.id || i}`;

      queueDownload(
        media.url,
        username,
        media.ext,
        `story:${username}`,
        null,
        stem,
        userId,
        section
      );
      count++;
      metaItems.push({
        index: i + 1,
        pk: item.pk || null,
        takenAt: item.taken_at ? new Date(item.taken_at * 1000).toISOString() : null,
        type: media.ext === "mp4" ? "video" : "image"
      });
      if (typeof onProgress === "function") onProgress(count);
      await randomSleep(delayMs, 0.25, 0.5, 400, "story_between_items"); // short pause between items
    }

    // --- Step 4: write the metadata summary file ---
    const meta = {
      username,
      userId,
      itemCount: reel.items.length,
      archivedAt: new Date().toISOString(),
      items: metaItems
    };
    const dataUrl = `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(meta, null, 2))}`;
    try {
      chrome.runtime.sendMessage({
        type: "DOWNLOAD",
        url: dataUrl,
        filename: `ig-archive/${username}/${section}/_stories_meta.json`,
        section
      });
    } catch (err) {
      await dbg("STORIES_META_ERROR", { error: String(err) }, true);
    }

    await dbg("STORIES_DONE", { saved: metaItems.length });
    return count;
  }

  // ===========================================================================
  // SECTION 8: PUBLIC API
  // Exposes the module on the global object so content.js can call it
  // (window.IgStoriesArchiver.archiveStories).
  // ===========================================================================

  global.IgStoriesArchiver = { archiveStories };
})(typeof globalThis !== "undefined" ? globalThis : window);
