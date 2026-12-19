// Load the shared downloader helper. It provides URL-normalization functions
// used later to prepare Instagram image and video URLs for downloading.

importScripts("instareels_dowloader.js");

// -----------------------------------------------------------------------------
// Instagram request constants and captured-header names
// -----------------------------------------------------------------------------
// These values identify the Instagram web client/API request format expected by
// some Instagram endpoints. They are defaults: the extension may capture newer
// values from real browser requests and store them locally.
const IG_APP_ID = "936619743392459";
const IG_ASBD_ID = "129477";
const HEADERS_KEY = "instaHeaders";
const TRACKED_HEADERS = new Set([
  "x-ig-www-claim",
  "x-ig-app-id",
  "x-asbd-id",
  "x-fb-lsd"
]);

// -----------------------------------------------------------------------------
// Configure Chrome's Declarative Net Request (DNR) rules
// -----------------------------------------------------------------------------
// This rule modifies requests made by this extension to Instagram, setting the
// Origin and Referer headers to Instagram's own site. Some endpoints reject
// requests when these headers are missing or inconsistent.
// The function first checks API availability and catches setup errors so that
// an unsupported browser/API does not crash the background script.
function setupDeclarativeNetRequest() {
  if (!chrome.declarativeNetRequest) return;
  try {
    chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [1001],
      addRules: [
        {
          id: 1001,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [
              { header: "Origin", operation: "set", value: "https://www.instagram.com" },
              { header: "Referer", operation: "set", value: "https://www.instagram.com/" }
            ]
          },
          condition: {
            urlFilter: "||instagram.com",
            initiatorDomains: [chrome.runtime.id]
          }
        }
      ]
    });
  } catch (err) {
    console.warn("[IG-Archiver][background] DNR setup error:", err);
  }
}

// -----------------------------------------------------------------------------
// Capture useful headers from Instagram requests
// -----------------------------------------------------------------------------
// Chrome calls this function before an Instagram XMLHttpRequest is sent.
// We keep only a small allow-list of headers that may be needed to reproduce
// authenticated requests later. The values are merged into chrome.storage.local
// so previously captured values are not discarded when a request omits one.
// The x-fb-lsd value is also stored separately because other code may read it
// directly. `details` is supplied by the webRequest API.
function captureRequestHeaders(details) {
  if (!Array.isArray(details?.requestHeaders) || !details.requestHeaders.length) return;
  const updates = {};
  let lsd = null;

  for (const h of details.requestHeaders) {
    const name = (h?.name || "").toLowerCase();
    if (!h?.value) continue;
    if (TRACKED_HEADERS.has(name)) {
      updates[name] = h.value;
    }
    if (name === "x-fb-lsd") {
      lsd = h.value;
    }
  }

  if (Object.keys(updates).length) {
    chrome.storage.local.get({ [HEADERS_KEY]: {} }, (res) => {
      const merged = { ...(res[HEADERS_KEY] || {}), ...updates };
      chrome.storage.local.set({ [HEADERS_KEY]: merged });
    });
  }
  if (lsd) {
    chrome.storage.local.set({ lsd });
  }
}

// -----------------------------------------------------------------------------
// Capture security tokens from Instagram request bodies
// -----------------------------------------------------------------------------
// Instagram requests may send fb_dtsg and lsd as form fields. Chrome can expose
// the body as parsed formData or as raw bytes; this function supports both.
// When raw bytes are available, TextDecoder converts them to text and regular
// expressions extract the URL-encoded fields. Extracted values are saved
// locally for later authenticated requests. Parsing failures are ignored because
// not every request has a readable or relevant body.
function captureRequestBodyTokens(details) {
  const body = details?.requestBody;
  if (!body) return;
  let fbDtsg = null;
  let lsd = null;

  if (body.formData) {
    fbDtsg = body.formData.fb_dtsg?.[0] || null;
    lsd = body.formData.lsd?.[0] || null;
  } else if (body.raw?.[0]?.bytes) {
    try {
      const text = new TextDecoder("utf-8").decode(new Uint8Array(body.raw[0].bytes));
      const dtsgMatch = text.match(/(?:^|&)fb_dtsg=([^&]+)/);
      const lsdMatch = text.match(/(?:^|&)lsd=([^&]+)/);
      if (dtsgMatch) fbDtsg = decodeURIComponent(dtsgMatch[1]);
      if (lsdMatch) lsd = decodeURIComponent(lsdMatch[1]);
    } catch (_) {}
  }

  const toSave = {};
  if (fbDtsg) toSave.fb_dtsg = fbDtsg;
  if (lsd) toSave.lsd = lsd;
  if (Object.keys(toSave).length) {
    chrome.storage.local.set(toSave);
  }
}

// -----------------------------------------------------------------------------
// Read a named Instagram cookie
// -----------------------------------------------------------------------------
// First try to retrieve the cookie for the exact Instagram origin. If that
// lookup does not return a value, search cookies for the broader instagram.com
// domain. The callback-based Chrome API is wrapped in a Promise so callers can
// use `await`. Returns null when the Cookies API or cookie value is unavailable.
async function getCookieValue(name) {
  if (!chrome.cookies) return null;
  return new Promise((resolve) => {
    chrome.cookies.get({ url: "https://www.instagram.com", name }, (cookie) => {
      if (cookie?.value) return resolve(cookie.value);
      chrome.cookies.getAll({ domain: "instagram.com", name }, (cookies) => {
        resolve(cookies?.[0]?.value || null);
      });
    });
  });
}

// -----------------------------------------------------------------------------
// Obtain fb_dtsg and lsd security tokens
// -----------------------------------------------------------------------------
// Prefer tokens already captured and stored locally. If fb_dtsg is not stored,
// fetch the Instagram homepage using the browser's cookies, then try several
// known HTML/embedded-data patterns to locate the tokens. The alternatives
// accommodate different page response formats. Any tokens found are saved.
// If the request fails, return whatever was already stored rather than throwing.
async function getTokens() {
  const stored = await chrome.storage.local.get({ fb_dtsg: "", lsd: "" });
  if (stored.fb_dtsg) return stored;

  try {
    const res = await fetch("https://www.instagram.com/", { credentials: "include" });
    const html = await res.text();
    const dtsgMatch =
      html.match(/"DTSGInitialData"[^}]*"token":"([^"]+)"/) ||
      html.match(/"token":"(NAf[^"]+)"/) ||
      html.match(/name="fb_dtsg"\s+value="([^"]+)"/) ||
      html.match(/"dtsg":\{"token":"([^"]+)"/);
    const lsdMatch =
      html.match(/"LSD"[^}]*"token":"([^"]+)"/) ||
      html.match(/name="lsd"\s+value="([^"]+)"/);

    const fb_dtsg = dtsgMatch?.[1] || stored.fb_dtsg || "";
    const lsd = lsdMatch?.[1] || stored.lsd || "";
    const toSave = {};
    if (fb_dtsg) toSave.fb_dtsg = fb_dtsg;
    if (lsd) toSave.lsd = lsd;
    if (Object.keys(toSave).length) await chrome.storage.local.set(toSave);
    return { fb_dtsg, lsd };
  } catch (_) {
    return stored;
  }
}

// -----------------------------------------------------------------------------
// Assemble the authentication context returned to other extension scripts
// -----------------------------------------------------------------------------
// Fetch stored request headers, the csrftoken and ds_user_id cookies, and the
// fb_dtsg/lsd tokens concurrently. Start with captured headers, then fill in
// required defaults only when a captured value is absent. The returned object
// contains:
//   headers  - request headers useful for Instagram API calls
//   fb_dtsg  - Facebook/Instagram request token, or an empty string
//   lsd      - LSD security token, or an empty string
//   av       - account/user ID from ds_user_id, or "0" if unavailable
async function getAuthContext() {
  const [stored, csrftoken, dsUserId, tokens] = await Promise.all([
    chrome.storage.local.get({ [HEADERS_KEY]: {} }),
    getCookieValue("csrftoken"),
    getCookieValue("ds_user_id"),
    getTokens()
  ]);

  const headers = {
    ...(stored[HEADERS_KEY] || {})
  };
  if (!headers["x-ig-app-id"]) headers["x-ig-app-id"] = IG_APP_ID;
  if (!headers["x-asbd-id"]) headers["x-asbd-id"] = IG_ASBD_ID;
  if (csrftoken) headers["x-csrftoken"] = csrftoken;
  if (tokens.lsd && !headers["x-fb-lsd"]) headers["x-fb-lsd"] = tokens.lsd;

  return {
    headers,
    fb_dtsg: tokens.fb_dtsg || "",
    lsd: tokens.lsd || "",
    av: dsUserId || "0"
  };
}

// -----------------------------------------------------------------------------
// Make a suggested download path safe for the local filesystem
// -----------------------------------------------------------------------------
// Preserve folder separators, but replace characters that are invalid or
// problematic in Windows filenames. Empty folder names become "unknown" and
// an empty final filename becomes "media.jpg". This sanitizes the path; it does
// not guarantee that every operating system will interpret all names identically.
function sanitizeFilename(rawPath) {
  return String(rawPath || "file")
    .split("/")
    .map((segment, idx, arr) => {
      const cleaned = segment.replace(/[<>:"|?*\x00-\x1F]/g, "_").trim();
      if (idx === arr.length - 1) {
        return cleaned || "media.jpg";
      }
      return cleaned || "unknown";
    })
    .join("/");
}

// -----------------------------------------------------------------------------
// Decide whether a download message represents a video
// -----------------------------------------------------------------------------
// Use several clues because the supplied filename or mediaType may be missing:
// an explicit mediaType, an .mp4 URL/filename, or an Instagram/Facebook CDN
// hostname pattern associated with video media. Returns true if any clue matches.
function isVideoDownload(msg) {
  const url = String(msg.url || "");
  return (
    msg.mediaType === "video" ||
    /\.mp4(?:[?#]|$)/i.test(url) ||
    /\.mp4$/i.test(String(msg.filename || "")) ||
    /video\.[^/]+fbcdn\.net/i.test(url)
  );
}

// -----------------------------------------------------------------------------
// Initialize request handling
// -----------------------------------------------------------------------------
// Install the header-modification rule, then register listeners that observe
// Instagram XMLHttpRequests. The first listener captures outgoing headers;
// the second captures tokens from request bodies. These listeners do not block
// the requests—they only inspect them and store selected values.
setupDeclarativeNetRequest();

if (chrome.webRequest) {
  chrome.webRequest.onBeforeSendHeaders.addListener(
    captureRequestHeaders,
    { urls: ["*://*.instagram.com/*"], types: ["xmlhttprequest"] },
    ["requestHeaders", "extraHeaders"]
  );
  chrome.webRequest.onBeforeRequest.addListener(
    captureRequestBodyTokens,
    { urls: ["*://*.instagram.com/*"], types: ["xmlhttprequest"] },
    ["requestBody"]
  );
}

// -----------------------------------------------------------------------------
// Messages from the extension's other scripts (popup/content scripts, etc.)
// -----------------------------------------------------------------------------
// This is the background script's message interface. It handles two message
// types:
//   GET_IG_AUTH - return the current authentication context.
//   DOWNLOAD    - normalize and start a media download.
// `sendResponse` is asynchronous for GET_IG_AUTH, so that branch returns true
// to keep the message channel open until the Promise settles.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  // Return the assembled credentials/tokens to the requesting extension script.
  if (msg?.type === "GET_IG_AUTH") {
    getAuthContext()
      .then((ctx) => sendResponse({ ok: true, ...ctx }))
      .catch((err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  // Start a download only when the message has the expected type and a URL.
  if (msg?.type === "DOWNLOAD" && msg.url) {
    // Clean the requested path and determine which URL-normalization routine
    // should be used (video and image URLs can require different handling).
    const safeName = sanitizeFilename(msg.filename);
    const isVideo = isVideoDownload(msg);

    // Use the helper library when it loaded successfully; otherwise fall back
    // to the URL supplied by the caller.
    const normalizedUrl =
      typeof InstaReelsDownloader !== "undefined"
        ? isVideo
          ? InstaReelsDownloader.normalizeVideoDownloadUrl(msg.url)
          : InstaReelsDownloader.normalizeDownloadUrl(msg.url)
        : msg.url;

    // Ask Chrome's Downloads API to save the file. `uniquify` avoids overwriting
    // an existing file by choosing a distinct filename; `saveAs: false` skips
    // the Save As dialog and uses Chrome's configured download location.
    chrome.downloads.download(
      {
        url: normalizedUrl,
        filename: safeName,
        conflictAction: "uniquify",
        saveAs: false
      },
      // Chrome reports either a download ID or an error through lastError.
      // Log the result for troubleshooting; the actual file transfer is handled
      // by Chrome after this call is accepted.
      (downloadId) => {
        if (chrome.runtime.lastError) {
          console.error("[IG-Archiver][background] DOWNLOAD_ERROR:", {
            error: chrome.runtime.lastError.message,
            filename: safeName,
            isVideo
          });
        } else {
          console.log("[IG-Archiver][background] DOWNLOAD_STARTED:", {
            downloadId,
            filename: safeName,
            isVideo
          });
        }
      }
    );
  }
});
