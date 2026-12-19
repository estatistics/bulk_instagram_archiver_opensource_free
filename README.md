# bulk_instagram_archiver_opensource_free
Slow bulk instagram archiver opensource, forever free, as addon to browsers. It clicks every post/reels/tagged, multipost, stories, highlights, and save it. Still experimental. Use it with caution and watch debug information in web console. Try to save 2-3 posts first before using it.

# Personal IG Archiver

A Manifest V3 browser extension for archiving media and metadata from an open Instagram session into a local `ig-archive/` folder structure.

## Features
- **Posts / Reels / Tagged archiving:** Scrolls profiles, reels, and tagged tabs, extracts media and post metadata (`.json`), and supports `posts`, `reels`, or `all` modes.
- **Highlights & Stories archiving:** Dedicated flows (`highlights.js` and `stories.js`) with API/GraphQL fallbacks and metadata JSON output.
- **Pacing & safety controls:** Configurable step delays, optional post/item caps, stop-after-empty-scrolls handling, and cooldown support for feed/reel/tagged runs.
- **Configurable popup UI:** Separate styling in `popup.css` with a two-column layout for Highlights and Stories.

## Project Structure
- `manifest.json` — Manifest V3 configuration, permissions, and service worker setup.
- `background.js` — Header/token capture, `declarativeNetRequest` rules, and `chrome.downloads` handling.
- `popup.html`, `popup.css`, `popup.js` — Extension popup UI, layout controls, and run triggers.
- `content.js` — Page-level archiving loop, media extraction, and stop/progress messaging.
- `reel_sniffer.js` — Page-context (`MAIN` world) network sniffer and API bridge.
- `highlights.js` — Highlights downloader and metadata exporter.
- `stories.js` — Active stories downloader and metadata exporter.
- `instareels_dowloader.js` — URL normalization and download helpers.

## Installation (Unpacked)
1. Clone or download this repository into a **permanent folder outside** your browser's profile/extensions cache (for example, `~/Projects/ig-archiver`).
2. Open `chrome://extensions` (or your Chromium-based browser's extensions page).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the project folder.

## Usage
1. Sign in to Instagram in a normal browser tab and open the target profile, highlight, story, or feed view.
2. Open the **Personal IG Archiver** popup, adjust delay/limit options, and click the corresponding start button.
3. Use **Stop** to cancel an active run.

## Notes & Disclaimer
- **Folder placement:** Do not store unpacked extension source files inside Chrome's internal `Extensions` directory, as browser maintenance can remove unregistered folders.
- **Terms & rate limits:** Use responsibly for personal backups; automated scraping or rapid requests can trigger rate limits or account restrictions.
- **License:** Add your preferred license (for example, MIT) before publishing.
