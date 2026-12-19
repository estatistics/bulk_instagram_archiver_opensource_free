// =============================================================================
// reel_sniffer.js  (commented version)
// Runs in the page's own JavaScript context (world: "MAIN"), injected by the
// popup before the other scripts. It contains three independent modules, each
// wrapped in its own IIFE:
//   1. Reel/video sniffer  - hooks fetch/XHR to capture real MP4 URLs
//   2. API bridge          - lets content scripts call Instagram's API from
//                            inside the page (with the page's own auth)
//   3. Debug network logger - records story/highlight related requests for
//                            troubleshooting (secrets masked)
// Communication with the content scripts uses window.postMessage.
// =============================================================================

// =============================================================================
// MODULE 1: REEL / VIDEO SNIFFER
// =============================================================================

/**
 * reel_sniffer.js (world: "MAIN")
 * Intercepts Instagram fetch/XHR responses in the page context to map
 * post/reel shortcodes to their real CDN MP4 URLs (bypassing blob: MSE URLs).
 */
(function () {
  "use strict";
  // Guard: only install the hooks once per page
  if (window.__igArchiverReelSnifferLoaded) return;
  window.__igArchiverReelSnifferLoaded = true;

  const seenUrls = new Set(); // de-duplication keys for already-reported videos

  // ---------------------------------------------------------------------------
  // 1.1 Emitting results
  // Cleans a video URL and posts it to the content script (content.js listens
  // for "IG_ARCHIVER_REEL_MP4"). Skips blob:/data: URLs and duplicates.
  // ---------------------------------------------------------------------------
  function emitVideo(shortcode, rawUrl, source) {
    if (!rawUrl || typeof rawUrl !== "string") return;
    const url = rawUrl
      .replace(/\\u0026/g, "&")
      .replace(/&amp;/g, "&")
      .replace(/\\\//g, "/")
      .trim();

    if (!url || url.startsWith("blob:") || url.startsWith("data:")) return;

    // Dedupe on shortcode + URL without its query string
    const dedupeKey = `${shortcode || ""}|${url.split("?")[0]}`;
    if (seenUrls.has(dedupeKey)) return;
    seenUrls.add(dedupeKey);

    window.postMessage(
      {
        type: "IG_ARCHIVER_REEL_MP4",
        shortcode: shortcode || null,
        url,
        source: source || "sniffer"
      },
      "*"
    );
  }

  // ---------------------------------------------------------------------------
  // 1.2 Choosing the best quality
  // From a list of video versions, returns the URL with the largest resolution.
  // ---------------------------------------------------------------------------
  function pickBestVideoVersion(versions) {
    if (!Array.isArray(versions) || !versions.length) return null;
    const sorted = versions
      .filter((v) => v && typeof v.url === "string")
      .slice()
      .sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0));
    return sorted[0]?.url || versions[0]?.url || null;
  }

  // ---------------------------------------------------------------------------
  // 1.3 Recursive JSON scanning
  // Walks a parsed API response looking for "video_url" / "video_versions".
  // Tracks the nearest "code"/"shortcode" so each video is tied to its post.
  // Depth is capped at 14 to avoid runaway recursion.
  // ---------------------------------------------------------------------------
  function scanObject(obj, inheritedCode = null, depth = 0) {
    if (!obj || typeof obj !== "object" || depth > 14) return;

    if (Array.isArray(obj)) {
      for (let i = 0; i < obj.length; i++) {
        scanObject(obj[i], inheritedCode, depth + 1);
      }
      return;
    }

    const code = obj.code || obj.shortcode || inheritedCode || null;

    if (typeof obj.video_url === "string") {
      emitVideo(code, obj.video_url, "video_url");
    }
    if (Array.isArray(obj.video_versions)) {
      const best = pickBestVideoVersion(obj.video_versions);
      if (best) emitVideo(code, best, "video_versions");
    }
    if (obj.node && typeof obj.node === "object") {
      scanObject(obj.node, code, depth + 1);
    }

    // Recurse into every other property
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === "video_url" || k === "video_versions" || k === "node") continue;
      const val = obj[k];
      if (val && typeof val === "object") {
        scanObject(val, code, depth + 1);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 1.4 Parsing response text
  // Quick pre-check for video keywords, then tries to parse as JSON (removing
  // Instagram's "for (;;);" prefix). If parsing fails, falls back to a regex
  // that pulls out "video_url" values directly.
  // ---------------------------------------------------------------------------
  function tryParseAndScan(text) {
    if (!text || typeof text !== "string") return;
    if (text.indexOf("video_versions") === -1 && text.indexOf("video_url") === -1) return;
    try {
      const cleaned = text.replace(/^for\s*\(;;\);/, "");
      const json = JSON.parse(cleaned);
      scanObject(json, null, 0);
    } catch (_) {
      // Fallback regex extraction if the response isn't pure JSON
      const re = /"video_url"\s*:\s*"([^"]+)"/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        emitVideo(null, m[1], "regex_video_url");
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 1.5 Hooking window.fetch
  // Wraps fetch so every JSON/text response is cloned and scanned, while the
  // original response is returned to the page untouched.
  // ---------------------------------------------------------------------------
  // Hook window.fetch
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = async function (...args) {
      const response = await origFetch.apply(this, args);
      try {
        const ct = response.headers?.get("content-type") || "";
        if (ct.includes("json") || ct.includes("text")) {
          response.clone().text().then(tryParseAndScan).catch(() => {});
        }
      } catch (_) {}
      return response;
    };
  }

  // ---------------------------------------------------------------------------
  // 1.6 Hooking XMLHttpRequest
  // Same idea for XHR: remember the URL on open(), and scan the response on
  // the "load" event.
  // ---------------------------------------------------------------------------
  // Hook XMLHttpRequest
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (...args) {
    this.__igArchiverUrl = args[1] || "";
    return origOpen.apply(this, args);
  };
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener("load", function () {
      try {
        if (!this.responseType || this.responseType === "text") {
          tryParseAndScan(this.responseText);
        } else if (this.responseType === "json" && this.response) {
          scanObject(this.response, null, 0);
        }
      } catch (_) {}
    });
    return origSend.apply(this, args);
  };
})();

// =============================================================================
// MODULE 2: API BRIDGE
// =============================================================================

/**
 * API bridge (world: "MAIN").
 * Lets the isolated content script ask the page to call Instagram's own API
 * through PolarisInstapi (same as the working add-on), so auth headers are right.
 * Request : window.postMessage({type:"IG_ARCHIVER_API_REQ", id, path, query})
 * Response: window.postMessage({type:"IG_ARCHIVER_API_RES", id, ok, data|error})
 */
(function () {
  "use strict";
  // Guard: only register the message listener once
  if (window.__igArchiverApiBridgeLoaded) return;
  window.__igArchiverApiBridgeLoaded = true;

  // ---------------------------------------------------------------------------
  // 2.1 Primary method: Instagram's internal PolarisInstapi module
  // Uses the page's own module loader so Instagram attaches correct headers.
  // ---------------------------------------------------------------------------
  async function viaPolaris(path, query) {
    if (typeof window.require !== "function") throw new Error("window.require unavailable");
    const api = window.require("PolarisInstapi");
    if (!api || typeof api.apiGet !== "function") throw new Error("PolarisInstapi.apiGet unavailable");
    const res = await api.apiGet(path, { query });
    return res && res.data !== undefined ? res.data : res;
  }

  // ---------------------------------------------------------------------------
  // 2.2 Fallback method: plain fetch from the page context
  // Builds the query string manually (keeping ":" unescaped) and sends the
  // request with cookies and the web app ID header.
  // ---------------------------------------------------------------------------
  async function viaFetch(path, query) {
    const qs = Object.keys(query || {})
      .map((k) => `${k}=${String(query[k]).replace(/%3A/gi, ":")}`)
      .join("&");
    const res = await fetch(`${path}${qs ? "?" + qs : ""}`, {
      credentials: "include",
      headers: { "x-ig-app-id": "936619743392459" }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  // ---------------------------------------------------------------------------
  // 2.3 Message handler
  // Listens for IG_ARCHIVER_API_REQ from the content script, tries Polaris
  // first and fetch second, then replies with IG_ARCHIVER_API_RES carrying the
  // same id so the caller can match the response (see bridgeGet in highlights.js).
  // ---------------------------------------------------------------------------
  window.addEventListener("message", async (ev) => {
    if (ev.source !== window) return;
    const msg = ev.data;
    if (!msg || msg.type !== "IG_ARCHIVER_API_REQ") return;

    let data, err;
    try {
      data = await viaPolaris(msg.path, msg.query);
    } catch (e1) {
      try {
        data = await viaFetch(msg.path, msg.query);
      } catch (e2) {
        err = `Polaris: ${e1 && e1.message}; fetch: ${e2 && e2.message}`;
      }
    }
    window.postMessage(
      err
        ? { type: "IG_ARCHIVER_API_RES", id: msg.id, ok: false, error: err }
        : { type: "IG_ARCHIVER_API_RES", id: msg.id, ok: true, data },
      "*"
    );
  });
})();

// =============================================================================
// MODULE 3: DEBUG NETWORK LOGGER
// =============================================================================

/**
 * DEBUG network logger (world: "MAIN").
 * Records Instagram requests that look story/highlight related, including headers,
 * body and response status, so a working request (e.g. from another add-on) can be
 * compared with ours. Secrets (csrf/cookie/claim/authorization) are masked.
 *
 * Read the log in the page console:   copy(JSON.stringify(__igArchiverNetLog, null, 1))
 */
(function () {
  "use strict";
  // Guard: only install the logger once
  if (window.__igArchiverNetLogLoaded) return;
  window.__igArchiverNetLogLoaded = true;

  // ---------------------------------------------------------------------------
  // 3.1 Setup
  // LOG is exposed on window so it can be copied from the console.
  // INTERESTING matches story/highlight related URLs or bodies;
  // SECRET matches header/field names whose values must be masked.
  // ---------------------------------------------------------------------------
  const LOG = (window.__igArchiverNetLog = []);
  const INTERESTING = /reels_media|reels_tray|highlight|\/stories\/|story|reel_ids|PolarisStories/i;
  const SECRET = /csrf|cookie|authorization|claim|token|lsd|fb_dtsg/i;

  // ---------------------------------------------------------------------------
  // 3.2 Masking & formatting helpers
  // mask: hides a secret value (keeps first 3 chars + length).
  // headersToObj: converts Headers / array / object into a plain object with
  //               secret headers masked.
  // bodyToStr: shortens request bodies to 600 chars and masks fb_dtsg/lsd/jazoest.
  // ---------------------------------------------------------------------------
  function mask(v) {
    v = String(v);
    return v.length <= 6 ? "***" : v.slice(0, 3) + "â€¦(" + v.length + ")";
  }

  function headersToObj(h) {
    const out = {};
    try {
      if (!h) return out;
      if (typeof Headers !== "undefined" && h instanceof Headers) {
        h.forEach((v, k) => (out[k] = SECRET.test(k) ? mask(v) : v));
      } else if (Array.isArray(h)) {
        h.forEach(([k, v]) => (out[k] = SECRET.test(k) ? mask(v) : v));
      } else {
        Object.keys(h).forEach((k) => (out[k] = SECRET.test(k) ? mask(h[k]) : h[k]));
      }
    } catch (_) {}
    return out;
  }

  function bodyToStr(b) {
    try {
      if (!b) return "";
      if (typeof b === "string") return b.slice(0, 600).replace(/(fb_dtsg|lsd|jazoest)=[^&]*/g, "$1=***");
      if (typeof URLSearchParams !== "undefined" && b instanceof URLSearchParams) return b.toString().slice(0, 600);
      return Object.prototype.toString.call(b);
    } catch (_) {
      return "";
    }
  }

  // ---------------------------------------------------------------------------
  // 3.3 Recording entries
  // Keeps the newest 60 entries and prints a one-line summary to the console.
  // ---------------------------------------------------------------------------
  function record(entry) {
    LOG.push(entry);
    if (LOG.length > 60) LOG.shift();
    console.log(`[IG-NET] ${entry.via} ${entry.method} ${String(entry.url).slice(0, 160)} -> ${entry.status}`);
  }

  // ---------------------------------------------------------------------------
  // 3.4 fetch hook
  // Wraps fetch (on top of the sniffer's wrapper). For "interesting" requests it
  // logs method, URL, masked headers, body, status, timing and a 1500-char
  // response snippet; network errors are logged and re-thrown.
  // ---------------------------------------------------------------------------
  const prevFetch = window.fetch;
  if (typeof prevFetch === "function") {
    window.fetch = async function (input, init) {
      let url = "", method = "GET", headers = {}, body = "";
      try {
        url = typeof input === "string" ? input : (input && input.url) || String(input);
        method = (init && init.method) || (input && input.method) || "GET";
        headers = headersToObj((init && init.headers) || (input && input.headers));
        body = bodyToStr(init && init.body);
      } catch (_) {}
      const watch = INTERESTING.test(url) || INTERESTING.test(body);
      const t0 = Date.now();
      try {
        const res = await prevFetch.apply(this, arguments);
        if (watch) {
          let snippet = "";
          try { snippet = (await res.clone().text()).slice(0, 1500); } catch (_) {}
          record({ via: "fetch", method, url, headers, body, status: res.status, ms: Date.now() - t0, snippet });
        }
        return res;
      } catch (err) {
        if (watch) record({ via: "fetch", method, url, headers, body, status: "NETWORK_ERROR: " + err, ms: Date.now() - t0 });
        throw err;
      }
    };
  }

  // ---------------------------------------------------------------------------
  // 3.5 XMLHttpRequest hook
  // Captures method/URL on open(), headers on setRequestHeader(), and logs the
  // completed request on "loadend" for interesting requests.
  // ---------------------------------------------------------------------------
  const xOpen = XMLHttpRequest.prototype.open;
  const xSend = XMLHttpRequest.prototype.send;
  const xSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__igNet = { method, url: String(url || ""), headers: {} };
    return xOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
    try { if (this.__igNet) this.__igNet.headers[k] = SECRET.test(k) ? mask(v) : v; } catch (_) {}
    return xSetHeader.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    const info = this.__igNet;
    if (info) {
      const b = bodyToStr(body);
      const t0 = Date.now();
      if (INTERESTING.test(info.url) || INTERESTING.test(b)) {
        this.addEventListener("loadend", () => {
          let snippet = "";
          try { snippet = String(this.responseText || "").slice(0, 1500); } catch (_) {}
          record({ via: "xhr", method: info.method, url: info.url, headers: info.headers, body: b, status: this.status, ms: Date.now() - t0, snippet });
        });
      }
    }
    return xSend.apply(this, arguments);
  };

  // Startup message explaining how to export the log from the browser console
  console.log("[IG-NET] debug network logger active. After your test run: copy(JSON.stringify(__igArchiverNetLog, null, 1))");
})();
