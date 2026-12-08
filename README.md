# ChatGPT Project Autopilot v10.0.9 (Zero-Clutter Header — Automatic Active-Tab Binding)

Production Manifest V3 browser extension for automating multi-step workflows on `chatgpt.com` with per-tab session isolation, a compact zero-clutter header, automatic active-tab binding, hover-action step cards, live paused-reply auto-settling, a whisper-quiet Shadow DOM floating micro-pill, and always-on `64x64` vector tab completion badges.

## What's New in v10.0.9
- **Removed Top Tab Selection UI:** Eliminated the entire top tab-selection bar (dropdown switcher, connected-to subtitle row, `Follow` toggle, `Focus` button, and multi-run pill) across both Popup and Side Panel so the workspace goes straight from the compact single-row header (`Autopilot`, `⧉ Panel`, `⚙`, `⋯`) into `Queue (N)` / `Auto-Loop`.
- **Automatic Active-Tab Binding:** Autopilot automatically binds to whichever `chatgpt.com` tab is active in your window (and in Side Panel mode, seamlessly flushes drafts and follows whenever you click another `chatgpt.com` tab, while staying locked onto your current ChatGPT session when you switch to a non-ChatGPT reference tab).
- **One-Click `Open ChatGPT ↗` Footer Fallback:** If no `chatgpt.com` tab is open yet, the single primary footer button automatically becomes **`Open ChatGPT ↗`** (and carries over any pre-typed steps into the newly opened tab).

## Installation / Upgrade
1. Extract `chatgpt-project-autopilot-v10.0.9.zip` into a clean folder.
2. Open `chrome://extensions`, remove older versions of **ChatGPT Project Autopilot**, and confirm **Developer mode** is enabled.
3. Click **Load unpacked** and select the extracted folder containing `manifest.json`.
4. Refresh open `https://chatgpt.com` tabs once (`Ctrl + Shift + R` / `Cmd + Shift + R`) and open **Autopilot v10.0.9** (or press `Alt+Shift+O` for the Side Panel).
