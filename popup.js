// =============================================================================
// popup.js  (commented version)
// Script for the extension's popup window. It wires up the UI controls for
// three jobs (posts/reels, highlights, stories), injects the needed scripts
// into the active Instagram tab, sends START/STOP commands to content.js, and
// updates the status text from progress messages sent back.
// =============================================================================

// ===========================================================================
// SECTION 1: DOM REFERENCES
// Grab every control/status element once at load time.
// ===========================================================================

// --- Posts / Reels job controls ---
const startBtn = document.getElementById("startBtn");
const stopBtn = document.getElementById("stopBtn");
const delayInput = document.getElementById("delay");
const maxPostsInput = document.getElementById("maxPosts");
const modeCheckboxes = Array.from(document.querySelectorAll(".mode-checkbox"));
const statusEl = document.getElementById("status");

// --- Highlights job controls ---
const hlStartBtn = document.getElementById("hlStartBtn");
const hlStopBtn = document.getElementById("hlStopBtn");
const hlDelayInput = document.getElementById("hlDelay");
const hlMaxInput = document.getElementById("hlMax");
const hlStatusEl = document.getElementById("hlStatus");

// --- Stories job controls ---
const stStartBtn = document.getElementById("stStartBtn");
const stStopBtn  = document.getElementById("stStopBtn");
const stDelayInput = document.getElementById("stDelay");
const stMaxInput   = document.getElementById("stMax");
const stStatusEl   = document.getElementById("stStatus");


// ===========================================================================
// SECTION 2: MODE CHECKBOXES (POSTS / REELS / ALL)
// The checkboxes behave like radio buttons: only one can be selected, and
// at least one always stays selected.
// ===========================================================================

// Keep the Posts / Reels / All checkboxes mutually exclusive
modeCheckboxes.forEach((cb) => {
  cb.addEventListener("change", () => {
    if (cb.checked) {
      modeCheckboxes.forEach((other) => {
        if (other !== cb) other.checked = false;
      });
    } else if (!modeCheckboxes.some((other) => other.checked)) {
      // Ensure at least one option stays selected
      cb.checked = true;
    }
  });
});

// Returns the selected mode value ("posts" | "reels" | "all"), defaulting to "all"
function getSelectedMode() {
  const checked = modeCheckboxes.find((cb) => cb.checked);
  return checked ? checked.value : "all";
}

// ===========================================================================
// SECTION 3: UI STATE HELPERS & RESTORING RUN STATE
// Enable/disable buttons and set status text. On popup open, check storage
// to see whether a posts/reels run is still going.
// ===========================================================================

// Posts/Reels job: toggles Start/Stop buttons and updates the status text
function updateUI(running, text) {
  startBtn.disabled = running;
  stopBtn.disabled = !running;
  if (text) statusEl.textContent = text;
}

// On popup open, restore the "running" state saved by content.js
chrome.storage.local.get({ igArchiverRunState: null }, ({ igArchiverRunState }) => {
  if (igArchiverRunState?.running) {
    updateUI(true, `Running... Queued ${igArchiverRunState.count || 0} items.`);
  }
});


// Stories job: same idea as updateUI, for the stories controls
function updateStUI(running, text) {
  stStartBtn.disabled = running;
  stStopBtn.disabled  = !running;
  if (text) stStatusEl.textContent = text;
}


// ===========================================================================
// SECTION 4: STORIES JOB (START / STOP)
// Start: validate the tab, read settings, inject scripts, send START_STORIES.
// Stop: send STOP to the tab and reset the UI.
// ===========================================================================

stStartBtn.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url?.includes("instagram.com/")) {
    stStatusEl.textContent = "Open an Instagram profile or /stories/<user>/ page first.";
    return;
  }
  // Delay is entered in seconds (minimum 1); max of 0 means "no limit"
  const delayMs = Math.max(1, Number(stDelayInput.value) || 3) * 1000;
  const rawMax = Number(stMaxInput.value);
  const maxItems = Number.isFinite(rawMax) && rawMax >= 0 ? Math.floor(rawMax) : 0;

  // Inject the same 3 scripts used by highlights
  // (reel_sniffer.js runs in the page's MAIN world to capture video URLs;
  //  the others run in the extension's isolated world)
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", files: ["reel_sniffer.js"] });
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ["instareels_dowloader.js", "stories.js", "content.js"],
  });
  chrome.tabs.sendMessage(tab.id, { action: "START_STORIES", delayMs, maxItems });
  updateStUI(true, "Fetching stories...");
});

stStopBtn.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) chrome.tabs.sendMessage(tab.id, { action: "STOP" });
  updateStUI(false, "Stopped.");
});


// ===========================================================================
// SECTION 5: POSTS / REELS JOB (START / STOP)
// Start: validate the tab, read settings, inject scripts, send START.
// Stop: send STOP, clear the stored run state, reset the UI.
// ===========================================================================

startBtn.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url?.includes("instagram.com/")) {
    statusEl.textContent = "Please open an Instagram profile page first.";
    return;
  }

  // Delay in seconds (minimum 2)
  const delayMs = Math.max(2, Number(delayInput.value) || 3) * 1000;
  // 0 means no limit ("all" posts). Any positive integer caps the number of main posts processed.
  const rawMax = Number(maxPostsInput.value);
  const maxPosts = Number.isFinite(rawMax) && rawMax >= 0 ? Math.floor(rawMax) : 3;
  const mode = getSelectedMode();

  // Inject the page-context sniffer first, then the content-script files
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    world: "MAIN",
    files: ["reel_sniffer.js"]
  });

  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ["instareels_dowloader.js", "highlights.js", "content.js"]
  });

  chrome.tabs.sendMessage(tab.id, { action: "START", delayMs, maxPosts, mode });
  const label = mode === "all" ? "posts & reels" : mode;
  updateUI(true, maxPosts === 0 ? `Archiving all ${label}...` : `Archiving up to ${maxPosts} ${label}...`);
});

stopBtn.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) {
    chrome.tabs.sendMessage(tab.id, { action: "STOP" });
  }
  chrome.storage.local.set({ igArchiverRunState: { running: false, updatedAt: Date.now() } }).catch(() => {});
  updateUI(false, "Stopped.");
});

// ===========================================================================
// SECTION 6: HIGHLIGHTS JOB (START / STOP)
// Same pattern as the other jobs, using the START_HIGHLIGHTS action.
// ===========================================================================

// Highlights job: toggles Start/Stop buttons and updates the status text
function updateHlUI(running, text) {
  hlStartBtn.disabled = running;
  hlStopBtn.disabled = !running;
  if (text) hlStatusEl.textContent = text;
}

hlStartBtn.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url?.includes("instagram.com/")) {
    hlStatusEl.textContent = "Please open an Instagram profile or highlight first.";
    return;
  }

  const delayMs = Math.max(1, Number(hlDelayInput.value) || 3) * 1000;
  const rawMax = Number(hlMaxInput.value);
  const maxItems = Number.isFinite(rawMax) && rawMax >= 0 ? Math.floor(rawMax) : 0;

  // reel_sniffer.js hosts the page-context API bridge used by highlights.js
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", files: ["reel_sniffer.js"] });
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ["instareels_dowloader.js", "highlights.js", "content.js"]
  });

  chrome.tabs.sendMessage(tab.id, { action: "START_HIGHLIGHTS", delayMs, maxItems });
  updateHlUI(true, "Fetching highlights...");
});

hlStopBtn.addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) chrome.tabs.sendMessage(tab.id, { action: "STOP" });
  updateHlUI(false, "Stopped.");
});

// ===========================================================================
// SECTION 7: INCOMING MESSAGES (PROGRESS / DONE / COOLDOWN)
// content.js reports back here. The "job" field routes each message to the
// right status line: "stories", "highlights", or (no job) posts/reels.
// ===========================================================================

chrome.runtime.onMessage.addListener((msg) => {
  // --- Stories job messages ---
  if (msg.job === "stories") {
      // NOTE: COOLDOWN and RUN_STARTED updates below write to the posts/reels
      // status line (statusEl/updateUI), not the stories one
      if (msg.type === "COOLDOWN") {
    stopBtn.disabled = false;
    statusEl.textContent = `Saved ${msg.count} items — cooling down ~${msg.minutes} min (click Stop to cancel).`;
    return;
  }
  if (msg.type === "RUN_STARTED") {
    updateUI(true, `Archiving... (${msg.count || 0} items)`);
    return;
  }

    if (msg.type === "PROGRESS") stStatusEl.textContent = `Queued ${msg.postsProcessed} story items...`;
    else if (msg.type === "DONE") updateStUI(false, `Done! ${msg.postsProcessed} story items for @${msg.username}.`);
  return;
  }
  // --- Highlights job messages ---
  if (msg.job === "highlights") {
    if (msg.type === "PROGRESS") {
      hlStatusEl.textContent = `Queued ${msg.postsProcessed} highlight items...`;
    } else if (msg.type === "DONE") {
      updateHlUI(false, `Done! ${msg.postsProcessed} highlight items for @${msg.username}.`);
    }
    return;
  }
  // --- Posts/Reels job messages (no "job" field) ---
  if (msg.type === "PROGRESS") {
    statusEl.textContent = `Queued ${msg.count} items (posts: ${msg.postsProcessed}) for @${msg.username}...`;
  } else if (msg.type === "DONE") {
    updateUI(false, `Done! Queued ${msg.count} items across ${msg.postsProcessed} posts for @${msg.username}.`);
  }
// });
