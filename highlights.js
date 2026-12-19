// =============================================================================
// highlights.js  (commented version)
// Highlights archiver module for IG-Archiver (loaded as a content script and
// exposed globally as window.IgHighlightsArchiver).
//
// Strategy: try Instagram's REST /api/v1/ endpoints first (via a bridge to the
// page context, then a direct fetch), and fall back to Relay GraphQL queries
// using live session tokens captured by background.js.
//
// Output: ig-archive/<username>/highlights/<highlight title>/001_<date>_<pk>.jpg|mp4
//         ig-archive/<username>/highlights/<highlight title>/_highlight_meta.json
// =============================================================================

/**
 * highlights.js
 * Highlights archiver for IG-Archiver.
 * Tries PolarisInstapi / REST /api/v1/ first, and falls back to Instagram's
 * Relay GraphQL queries using live session tokens captured by background.js.
 *
 * Output: ig-archive/<username>/highlights/<highlight title>/001_<date>_<pk>.jpg|mp4
 *         ig-archive/<username>/highlights/<highlight title>/_highlight_meta.json
 */
// IIFE wrapper: keeps all helpers private and receives the global object
// (globalThis or window) so the public API can be attached at the bottom.
(function (global) {
  "use strict";

  // ===========================================================================
  // SECTION 1: CONSTANTS
  // Instagram web-client identifiers, GraphQL document IDs, and regexes used
  // to clean folder names.
  // ===========================================================================

  const IG_APP_ID = "936619743392459";                 // Instagram web app ID sent in request headers
  const IG_ASBD_ID = "129477";                         // "x-asbd-id" header value
  const HL_PAGE_DOC_ID = "28325328583775973";          // GraphQL doc_id for a single highlight reel query
  const HL_PAGE_FRIENDLY_NAME = "PolarisStoriesV3HighlightsPageQuery";
  const HL_TRAY_DOC_ID = "9532867876840543";           // GraphQL doc_id for the highlights tray (list)
  const INVALID_PATH_CHARS = /[<>:"/\\|?*\x00-\x1F\u007F]/g; // characters not allowed in file/folder names
  const ZERO_WIDTH_CHARS = /[\u200B-\u200D\uFEFF]/g;         // invisible Unicode characters to strip

  // ===========================================================================
  // SECTION 2: FOLDER NAME & URL HELPERS
  // Turns a highlight's title into a safe folder name and reads the highlight
  // ID from the current page URL.
  // ===========================================================================

  // Cleans a highlight title: strips invisible chars, normalizes Unicode,
  // replaces illegal characters, collapses whitespace, caps at 80 characters.
  // Falls back to "highlight_<id>" if nothing usable remains.
  function sanitizeHighlightFolderName(rawTitle, fallbackId = "highlight") {
    const cleaned = String(rawTitle || "")
      .replace(ZERO_WIDTH_CHARS, "")
      .normalize("NFC")
      .replace(INVALID_PATH_CHARS, "_")
      .replace(/\s+/g, " ")
      .replace(/^\.+|\.+$/g, "")
      .trim();

    const fallback = `highlight_${String(fallbackId || "item").replace(INVALID_PATH_CHARS, "_")}`;
    if (!cleaned) return fallback;

    const chars = Array.from(cleaned); // Array.from handles emoji/multi-code-unit characters correctly
    return (chars.length > 80 ? chars.slice(0, 80).join("").trim() : cleaned) || fallback;
  }

  // Extracts the numeric highlight ID from /stories/highlights/<id>/ URLs
  function getHighlightIdFromUrl() {
    const m = (location.pathname || "").match(/\/stories\/highlights\/(\d+)/i);
    return m ? m[1] : null;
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
      const id = `igarc_${Date.now()}_${++reqSeq}`;
      const timer = setTimeout(() => {
        window.removeEventListener("message", onMsg);
        reject(new Error("bridge timeout (reel_sniffer.js not loaded in page? refresh the tab)"));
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
  // Throws a readable error on rate limiting (HTTP 429) or other failures.
  async function directGet(path, query) {
    const auth = await getAuth();
    const qs = Object.keys(query || {}).map((k) => `${k}=${query[k]}`).join("&");
    const res = await fetch(`https://www.instagram.com${path}${qs ? "?" + qs : ""}`, {
      credentials: "include",
      headers: { ...auth.headers, accept: "application/json" }
    });
    if (res.status === 429) throw new Error("Instagram rate limit (HTTP 429). Wait a while and retry.");
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
    return res.json();
  }

  // Main GET helper: bridge first, direct fetch as fallback.
  // If both fail, the combined error messages are thrown.
  async function igGet(path, query) {
    try {
      return await bridgeGet(path, query);
    } catch (bridgeErr) {
      console.warn("[IG-Archiver] bridge failed, trying direct fetch:", bridgeErr && bridgeErr.message);
      try {
        return await directGet(path, query);
      } catch (directErr) {
        throw new Error(`${bridgeErr && bridgeErr.message} | ${directErr && directErr.message}`);
      }
    }
  }

  // ===========================================================================
  // SECTION 4: GRAPHQL FALLBACKS
  // Used when the REST endpoints return nothing. They POST Relay-style
  // GraphQL queries with the captured session tokens.
  // ===========================================================================

  // Fetches the contents (items) of one highlight reel via GraphQL.
  // Returns the matching reel node, or null if nothing came back.
  async function fetchHighlightReelGraphQL(reelId) {
    const auth = await getAuth();
    const normalizedId = String(reelId).startsWith("highlight:") ? String(reelId) : `highlight:${reelId}`;
    const headers = {
      ...auth.headers,
      "content-type": "application/x-www-form-urlencoded",
      "x-fb-friendly-name": HL_PAGE_FRIENDLY_NAME,
      "x-root-field-name": "xdt_api__v1__feed__reels_media__connection",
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
      fb_api_req_friendly_name: HL_PAGE_FRIENDLY_NAME,
      server_timestamps: "true",
      variables: JSON.stringify({
        initial_reel_id: normalizedId,
        reel_ids: [normalizedId],
        first: 3,
        last: 2,
        __relay_internal__pv__PolarisCommunityNoteStoriesLabelEnabledrelayprovider: true
      }),
      doc_id: HL_PAGE_DOC_ID
    });

    const res = await fetch("https://www.instagram.com/graphql/query", {
      method: "POST",
      credentials: "include",
      headers,
      body: body.toString()
    });
    if (!res.ok) throw new Error(`Highlight GraphQL HTTP ${res.status}`);
    const json = await res.json();
    const edges = json?.data?.xdt_api__v1__feed__reels_media__connection?.edges;
    if (!Array.isArray(edges) || !edges.length) return null;
    const match = edges.find((e) => String(e?.node?.id || "") === normalizedId) || edges[0];
    return match?.node || null;
  }

  // Fetches the list of highlight IDs/titles for a user (the highlights tray)
  // via GraphQL. Tries several known response shapes since Instagram's
  // schema varies.
  async function fetchHighlightIdsGraphQL(userId) {
    const auth = await getAuth();
    const headers = {
      ...auth.headers,
      "content-type": "application/x-www-form-urlencoded"
    };
    const body = new URLSearchParams({
      doc_id: HL_TRAY_DOC_ID,
      variables: JSON.stringify({
        user_id: String(userId),
        first: 100,
        after: null,
        before: null,
        last: null,
        max_highlights_to_fetch_on_pagination: null
      }),
      server_timestamps: "true"
    });
    if (auth.fb_dtsg) body.set("fb_dtsg", auth.fb_dtsg);
    if (auth.lsd) body.set("lsd", auth.lsd);
    if (auth.av && auth.av !== "0") body.set("av", auth.av);

    const res = await fetch("https://www.instagram.com/api/graphql", {
      method: "POST",
      credentials: "include",
      headers,
      body: body.toString()
    });
    if (!res.ok) throw new Error(`Tray GraphQL HTTP ${res.status}`);
    const json = await res.json();
    const edges =
      json?.data?.highlights?.edges ||
      json?.data?.user?.edge_highlight_reels?.edges ||
      json?.data?.user?.lox_highlights_connection?.edges ||
      json?.data?.xdt_api__v1__feed__reels_media__connection?.edges ||
      [];
    // Normalize each entry to { id: "highlight:<id>", title }
    return edges
      .map((e) => {
        const raw = String(e?.node?.id || e?.node?.pk || "");
        if (!raw) return null;
        return {
          id: raw.startsWith("highlight:") ? raw : `highlight:${raw}`,
          title: e?.node?.title || ""
        };
      })
      .filter(Boolean);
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
      .sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0))[0] || null;
  }

  // Prefers video if present, otherwise the best image. Returns { url, ext } or null.
  function pickMedia(item) {
    const video = bestByArea(item.video_versions);
    if (video) return { url: video.url, ext: "mp4" };
    const img = bestByArea(item.image_versions2 && item.image_versions2.candidates);
    if (img) return { url: img.url, ext: "jpg" };
    return null;
  }

  // ===========================================================================
  // SECTION 6: FETCHING A SINGLE HIGHLIGHT REEL
  // REST first; if that returns no items, fall back to GraphQL.
  // ===========================================================================

  async function fetchReel(reelId) {
    try {
      const data = await igGet("/api/v1/feed/reels_media/", { reel_ids: reelId });
      const reel =
        (data.reels && data.reels[reelId]) ||
        (Array.isArray(data.reels_media) && data.reels_media[0]) ||
        null;
      if (reel && Array.isArray(reel.items) && reel.items.length) return reel;
    } catch (_) {}

    const gqlReel = await fetchHighlightReelGraphQL(reelId);
    if (!gqlReel) throw new Error(`No reel data returned for ${reelId}`);
    return gqlReel;
  }

  // ===========================================================================
  // SECTION 7: SAVING A HIGHLIGHT REEL
  // Creates a folder named after the highlight, queues a download for each
  // item (named 001_<date>_<pk>), and writes a _highlight_meta.json summary.
  // ===========================================================================

  async function saveReel(ctx, reelId, reel, state) {
    // Pull helpers and settings from the context provided by content.js
    const { delayMs, maxItems, isRunning, dbg, randomSleep, queueDownload, onProgress } = ctx;

    const numericId = String(reelId).replace(/\D/g, "");
    const username = sanitizeHighlightFolderName(
      (reel.user && reel.user.username) || ctx.username,
      "instagram_profile"
    );
    const rawTitle = reel.title || "";

    // Folder name from the title; add an ID suffix if another highlight already used it
    let folder = sanitizeHighlightFolderName(rawTitle, numericId);
    if (state.usedFolders.has(folder)) folder = `${folder}_${numericId.slice(-6)}`;
    state.usedFolders.add(folder);

    const section = `highlights/${folder}`;
    const items = Array.isArray(reel.items) ? reel.items : [];

    await dbg("HIGHLIGHT_START", { reelId, username, rawTitle, folder, section, items: items.length });

    const metaItems = []; // collected for the meta JSON

    // --- Loop over each story item in the highlight ---
    for (let i = 0; i < items.length; i++) {
      if (!isRunning()) break;                                   // user pressed STOP
      if (maxItems > 0 && state.count >= maxItems) break;        // item limit reached

      const item = items[i];
      const media = pickMedia(item);
      if (!media) {
        await dbg("HIGHLIGHT_ITEM_NO_MEDIA", { reelId, index: i, pk: item.pk });
        continue;
      }

      // File name: 3-digit index + date taken + item ID
      const date = item.taken_at ? new Date(item.taken_at * 1000).toISOString().slice(0, 10) : "nodate";
      const stem = `${String(i + 1).padStart(3, "0")}_${date}_${item.pk || item.id || i}`;

      const queued = queueDownload(
        media.url,
        username,
        media.ext,
        `highlight:${folder}`,
        null,
        stem,
        numericId,
        section
      );

      state.count++;
      metaItems.push({
        index: i + 1,
        pk: item.pk || null,
        takenAt: item.taken_at ? new Date(item.taken_at * 1000).toISOString() : null,
        type: media.ext === "mp4" ? "video" : "image",
        file: queued || null
      });

      if (typeof onProgress === "function") onProgress(state.count);
      await randomSleep(delayMs, 0.25, 0.5, 400, "highlight_between_items"); // short pause between items
    }

    // --- Write the metadata summary file for this highlight ---
    const meta = {
      highlightId: numericId,
      title: rawTitle || null,
      folder,
      username,
      itemCount: items.length,
      archivedAt: new Date().toISOString(),
      items: metaItems
    };
    const dataUrl = `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(meta, null, 2))}`;
    try {
      chrome.runtime.sendMessage({
        type: "DOWNLOAD",
        url: dataUrl,
        filename: `ig-archive/${username}/${section}/_highlight_meta.json`,
        section
      });
    } catch (err) {
      await dbg("HIGHLIGHT_META_ERROR", { error: String(err) }, true);
    }

    await dbg("HIGHLIGHT_DONE", { folder, saved: metaItems.length });
  }

  // ===========================================================================
  // SECTION 8: ARCHIVE MODES
  //   - archiveActiveHighlights: the highlight currently open in the browser
  //   - archiveAllHighlights:    every highlight on a profile
  //   - archiveHighlightsAuto:   picks one of the above based on the URL
  // Each returns the number of items saved.
  // ===========================================================================

  // Archives only the highlight whose ID is in the current page URL
  async function archiveActiveHighlights(ctx) {
    const id = getHighlightIdFromUrl();
    if (!id) {
      await ctx.dbg("HIGHLIGHT_ID_NOT_IN_URL", { url: location.href }, true);
      return 0;
    }

    const state = { count: 0, usedFolders: new Set() };
    try {
      const reelId = `highlight:${id}`;
      const reel = await fetchReel(reelId);
      await saveReel(ctx, reelId, reel, state);
    } catch (err) {
      await ctx.dbg("HIGHLIGHT_API_ERROR", { error: String(err) }, true);
    }
    return state.count;
  }

  // Archives all highlights of a profile:
  //   1. Resolve the user ID (API, then HTML scraping as fallback)
  //   2. Get the highlights tray (REST, then GraphQL as fallback)
  //   3. Fetch and save each highlight, pausing between them
  async function archiveAllHighlights(ctx) {
    const state = { count: 0, usedFolders: new Set() };
    try {
      // Step 1: resolve the numeric user ID
      let userId = null;
      try {
        const profile = await igGet("/api/v1/users/web_profile_info/", { username: ctx.username });
        userId = profile?.data?.user?.id || null;
      } catch (_) {}
      if (!userId) {
        // Fallback: load the profile page HTML and extract the ID with regexes
        const res = await fetch(`https://www.instagram.com/${encodeURIComponent(ctx.username)}/`, {
          method: "GET",
          credentials: "include"
        });
        const html = await res.text();
        const m =
          html.match(/<meta\s+property="instapp:owner_user_id"\s+content="(\d+)"/i) ||
          html.match(/"profilePage_(\d+)"/) ||
          html.match(/"profile_id":\s*"(\d+)"/);
        userId = m ? m[1] : null;
      }
      if (!userId) throw new Error("Could not resolve user id");

      // Step 2: get the list of highlights
      let list = [];
      try {
        const tray = await igGet(`/api/v1/highlights/${userId}/highlights_tray/`);
        if (Array.isArray(tray?.tray) && tray.tray.length) list = tray.tray;
      } catch (_) {}

      if (!list.length) {
        list = await fetchHighlightIdsGraphQL(userId);
      }

      await ctx.dbg("HIGHLIGHT_TRAY", { count: list.length });

      // Step 3: fetch and save each highlight
      for (const entry of list) {
        if (!ctx.isRunning()) break;
        if (ctx.maxItems > 0 && state.count >= ctx.maxItems) break;
        const reelId = entry.id;
        try {
          const reel = await fetchReel(reelId);
          if (!reel.title && entry.title) reel.title = entry.title; // use the tray title if the reel lacks one
          await saveReel(ctx, reelId, reel, state);
        } catch (err) {
          await ctx.dbg("HIGHLIGHT_REEL_ERROR", { reelId, error: String(err) }, true);
        }
        await ctx.randomSleep(ctx.delayMs, 0.8, 1.4, 1500, "between_highlights"); // longer pause between highlights
      }
    } catch (err) {
      await ctx.dbg("HIGHLIGHT_ALL_ERROR", { error: String(err) }, true);
    }
    return state.count;
  }

  // If a specific highlight is open, archive just that one; otherwise archive all
  async function archiveHighlightsAuto(ctx) {
    if (getHighlightIdFromUrl()) return archiveActiveHighlights(ctx);
    return archiveAllHighlights(ctx);
  }

  // ===========================================================================
  // SECTION 9: PUBLIC API
  // Exposes the module on the global object so content.js can call it
  // (window.IgHighlightsArchiver).
  // ===========================================================================

  global.IgHighlightsArchiver = {
    sanitizeHighlightFolderName,
    archiveActiveHighlights,
    archiveAllHighlights,
    archiveHighlightsAuto
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
