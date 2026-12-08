const VIEW_ID =
  typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : "view-" + Date.now() + "-" + Math.random().toString(36).slice(2);

const IS_SIDEPANEL = document.documentElement.dataset.surface === "sidepanel";

const ACTIVE_STATUSES = [
  "SENDING",
  "WAITING_ACCOUNT_SLOT",
  "RATE_LIMIT_BACKOFF",
  "WAITING_START",
  "STREAMING",
  "CONTINUING_REPLY",
  "PAUSING_AFTER_TURN",
  "COOLDOWN"
];

const els = {
  workspaceView: document.getElementById("workspaceView"),
  openSidePanelBtn: document.getElementById("openSidePanelBtn"),
  openSettingsBtn: document.getElementById("openSettingsBtn"),
  openOverflowBtn: document.getElementById("openOverflowBtn"),
  overflowMenu: document.getElementById("overflowMenu"),
  clearAllStepsBtn: document.getElementById("clearAllStepsBtn"),
  statusBadge: document.getElementById("statusBadge"),
  toastBanner: document.getElementById("toastBanner"),
  tabQueue: document.getElementById("tabQueue"),
  queueTabCount: document.getElementById("queueTabCount"),
  tabLoop: document.getElementById("tabLoop"),
  toggleBulkViewBtn: document.getElementById("toggleBulkViewBtn"),
  panelQueue: document.getElementById("panelQueue"),
  panelLoop: document.getElementById("panelLoop"),
  cardsViewWrap: document.getElementById("cardsViewWrap"),
  queueCardsList: document.getElementById("queueCardsList"),
  addStepComposer: document.getElementById("addStepComposer"),
  newStepTitleInput: document.getElementById("newStepTitleInput"),
  newStepPromptInput: document.getElementById("newStepPromptInput"),
  addComposerHint: document.getElementById("addComposerHint"),
  cancelAddStepBtn: document.getElementById("cancelAddStepBtn"),
  confirmAddStepBtn: document.getElementById("confirmAddStepBtn"),
  queueToolsFooter: document.getElementById("queueToolsFooter"),
  showAddStepBtn: document.getElementById("showAddStepBtn"),
  resetStatusesBtn: document.getElementById("resetStatusesBtn"),
  clearDoneBtn: document.getElementById("clearDoneBtn"),
  importBtn: document.getElementById("importBtn"),
  exportTxtBtn: document.getElementById("exportTxtBtn"),
  exportJsonBtn: document.getElementById("exportJsonBtn"),
  exportLogMdBtn: document.getElementById("exportLogMdBtn"),
  exportLogJsonBtn: document.getElementById("exportLogJsonBtn"),
  importFileInput: document.getElementById("importFileInput"),
  bulkViewWrap: document.getElementById("bulkViewWrap"),
  bulkQueueInput: document.getElementById("bulkQueueInput"),
  bulkStepCountLabel: document.getElementById("bulkStepCountLabel"),
  applyBulkBtn: document.getElementById("applyBulkBtn"),
  loopInput: document.getElementById("loopInput"),
  maxLoopsInput: document.getElementById("maxLoopsInput"),
  stopPhraseInput: document.getElementById("stopPhraseInput"),
  unifiedStatusStrip: document.getElementById("unifiedStatusStrip"),
  stripStatusDot: document.getElementById("stripStatusDot"),
  stripPrimaryText: document.getElementById("stripPrimaryText"),
  stripModelBadge: document.getElementById("stripModelBadge"),
  stripPercentText: document.getElementById("stripPercentText"),
  stripProgressTrack: document.getElementById("stripProgressTrack"),
  stripProgressFill: document.getElementById("stripProgressFill"),
  stripMetaRow: document.getElementById("stripMetaRow"),
  stripMetaText: document.getElementById("stripMetaText"),
  stopGenPauseBtn: document.getElementById("stopGenPauseBtn"),
  quickReportMdBtn: document.getElementById("quickReportMdBtn"),
  primaryActionBtn: document.getElementById("primaryActionBtn"),
  pauseNowBtn: document.getElementById("pauseNowBtn"),
  skipNextBtn: document.getElementById("skipNextBtn"),
  restartBtn: document.getElementById("restartBtn"),
  stopBtn: document.getElementById("stopBtn"),
  settingsView: document.getElementById("settingsView"),
  closeSettingsBtn: document.getElementById("closeSettingsBtn"),
  settingsFeedback: document.getElementById("settingsFeedback"),
  settingsSummaryMeta: document.getElementById("settingsSummaryMeta"),
  delayInput: document.getElementById("delayInput"),
  maxWaitInput: document.getElementById("maxWaitInput"),
  settingsStopPhraseInput: document.getElementById("settingsStopPhraseInput"),
  sendImmediateCheck: document.getElementById("sendImmediateCheck"),
  autoContinueCheck: document.getElementById("autoContinueCheck"),
  pauseModelFallbackCheck: document.getElementById("pauseModelFallbackCheck"),
  passiveTabIndicatorCheck: document.getElementById("passiveTabIndicatorCheck"),
  showHudCheck: document.getElementById("showHudCheck"),
  resetHudBtn: document.getElementById("resetHudBtn"),
  shortcutsSummaryText: document.getElementById("shortcutsSummaryText"),
  customizeShortcutsBtn: document.getElementById("customizeShortcutsBtn"),
  cardActionMenu: document.getElementById("cardActionMenu"),
  cardMenuRunHereBtn: document.getElementById("cardMenuRunHereBtn"),
  cardMenuRetryBtn: document.getElementById("cardMenuRetryBtn"),
  cardMenuMuteBtn: document.getElementById("cardMenuMuteBtn"),
  cardMenuMuteLabel: document.getElementById("cardMenuMuteLabel"),
  cardMenuUpBtn: document.getElementById("cardMenuUpBtn"),
  cardMenuDownBtn: document.getElementById("cardMenuDownBtn"),
  cardMenuDupBtn: document.getElementById("cardMenuDupBtn"),
  cardMenuDelBtn: document.getElementById("cardMenuDelBtn")
};

let currentWindowId = null;
let selectedTabId = null;
let knownTabs = [];
let queueItems = [];
let runLog = [];
let currentSessionMeta = { tabTitle: "ChatGPT", url: "" };
let globalPrefs = { passiveTabIndicator: true };
let currentMode = "queue";
let queueEditorView = "cards"; // "cards" | "bulk"
let isAddComposerManuallyOpen = false;
let editingStepId = null;
let editingDraft = { title: "", prompt: "" };
let draggedStepId = null;
let didDragOccur = false;
let lastRuntime = { status: "IDLE", activeStepId: null };

let isSettingsOpen = false;
let isOverflowOpen = false;
let activeCardMenuStepId = null;
let activeCardMenuTriggerBtn = null;

let clearAllConfirmArmed = false;
let clearAllConfirmTimer = null;
let toastTimer = null;
let settingsFeedbackTimer = null;
let restartConfirmArmed = false;
let restartConfirmTimer = null;
let pendingSaveTimer = null;
let pendingSaveTabId = null;

// --- Utility Functions ---

function bindEvent(el, eventName, handler, options) {
  if (!el || typeof el.addEventListener !== "function") return;
  if (options !== undefined) {
    el.addEventListener(eventName, handler, options);
  } else {
    el.addEventListener(eventName, handler);
  }
}

function makeId() {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return "step-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 9);
}

function deriveStepTitle(prompt, fallbackNum = 1) {
  const firstLine = String(prompt || "")
    .split(/\r?\n/)
    .map((l) => l.replace(/^[#>*\-\d.)\s]+/, "").trim())
    .find(Boolean);
  if (!firstLine) return `Step ${fallbackNum}`;
  return firstLine.length > 46 ? firstLine.slice(0, 45) + "…" : firstLine;
}

function formatDurationShort(ms) {
  const sec = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (sec <= 0) return "";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function showBanner(msg, isError = false) {
  if (!els.toastBanner) return;
  els.toastBanner.textContent = msg;
  els.toastBanner.classList.toggle("error", Boolean(isError));
  els.toastBanner.classList.remove("hidden");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastTimer = null;
    els.toastBanner.classList.add("hidden");
  }, isError ? 4600 : 3200);
}

function hideToastBanner() {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (els.toastBanner) {
    els.toastBanner.classList.add("hidden");
  }
}

function showSettingsFeedback(msg) {
  if (!els.settingsFeedback) return;
  els.settingsFeedback.textContent = msg;
  els.settingsFeedback.classList.remove("hidden");
  if (settingsFeedbackTimer) clearTimeout(settingsFeedbackTimer);
  settingsFeedbackTimer = setTimeout(() => {
    settingsFeedbackTimer = null;
    els.settingsFeedback.classList.add("hidden");
  }, 2600);
}

function clampInt(val, min, max, fallback) {
  const n = parseInt(val, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function parseQueueStepsFenceAware(raw) {
  const lines = String(raw || "").split(/\r?\n/);
  const steps = [];
  let buffer = [];
  let inFence = false;
  let fenceMarker = "";

  for (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const markerChar = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceMarker = markerChar;
      } else if (markerChar === fenceMarker) {
        inFence = false;
        fenceMarker = "";
      }
      buffer.push(line);
      continue;
    }

    if (!inFence && /^\s*-{3,}\s*$/.test(line)) {
      const candidate = buffer.join("\n").trim();
      if (candidate) steps.push(candidate);
      buffer = [];
    } else {
      buffer.push(line);
    }
  }

  const tail = buffer.join("\n").trim();
  if (tail) steps.push(tail);

  if (inFence && steps.length <= 1 && /^\s*-{3,}\s*$/m.test(String(raw || ""))) {
    return String(raw || "")
      .split(/^\s*-{3,}\s*$/m)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  return steps;
}

function serializeItemsToBulkText(items) {
  return (items || [])
    .map((it) => String(it.prompt || "").trim())
    .filter(Boolean)
    .join("\n---\n");
}

function reconcileBulkPromptsToItems(rawText, existingItems) {
  const prompts = parseQueueStepsFenceAware(rawText);
  const unused = [...(existingItems || [])];

  return prompts.map((prompt, idx) => {
    const exactMatchIdx = unused.findIndex(
      (it) => String(it.prompt || "").trim() === prompt
    );
    if (exactMatchIdx !== -1) {
      const matched = unused.splice(exactMatchIdx, 1)[0];
      return { ...matched, prompt };
    }
    const posCandidate = existingItems?.[idx];
    if (
      posCandidate &&
      unused.includes(posCandidate) &&
      posCandidate.id !== lastRuntime?.activeStepId
    ) {
      unused.splice(unused.indexOf(posCandidate), 1);
      const keepCustomTitle =
        posCandidate.title &&
        posCandidate.title !== deriveStepTitle(posCandidate.prompt, idx + 1);
      return {
        ...posCandidate,
        title: keepCustomTitle ? posCandidate.title : deriveStepTitle(prompt, idx + 1),
        prompt
      };
    }

    return {
      id: makeId(),
      title: deriveStepTitle(prompt, idx + 1),
      prompt,
      enabled: true,
      status: "pending",
      attempts: 0,
      startedAt: null,
      durationMs: 0,
      error: null
    };
  });
}

function isUserTypingInEditor() {
  const active = document.activeElement;
  if (!active) return false;
  return active.tagName === "TEXTAREA" || (active.tagName === "INPUT" && active.type === "text");
}

function hasPendingComposerDraft() {
  return (
    queueEditorView === "cards" &&
    Boolean(els.addStepComposer && !els.addStepComposer.classList.contains("hidden")) &&
    Boolean(els.newStepPromptInput && els.newStepPromptInput.value.trim().length > 0)
  );
}

function getEffectiveEnabledStepCount() {
  if (queueEditorView === "bulk") {
    return parseQueueStepsFenceAware(els.bulkQueueInput.value).length;
  }
  const committedEnabled = queueItems.filter((i) => {
    if (i.enabled === false) return false;
    if (editingStepId === i.id) {
      const draftTrimmed = String(editingDraft.prompt || "").trim();
      return draftTrimmed.length > 0 || String(i.prompt || "").trim().length > 0;
    }
    return String(i.prompt || "").trim().length > 0;
  }).length;
  return committedEnabled + (hasPendingComposerDraft() ? 1 : 0);
}

function commitLocalUiDrafts(opts = {}) {
  const includeBulk = opts.includeBulk !== false;
  const shouldRender = opts.render !== false;
  let mutated = false;

  // 1. Auto-save open inline card edit if non-empty (or safely close empty inline edit)
  if (editingStepId !== null) {
    const editIdx = queueItems.findIndex((i) => i.id === editingStepId);
    if (editIdx !== -1) {
      const cleanPrompt = String(editingDraft.prompt || "").trim();
      if (cleanPrompt.length > 0) {
        const targetItem = queueItems[editIdx];
        const nextTitle =
          String(editingDraft.title || "").trim() || deriveStepTitle(cleanPrompt, editIdx + 1);
        if (targetItem.prompt !== cleanPrompt || targetItem.title !== nextTitle) {
          targetItem.prompt = cleanPrompt;
          targetItem.title = nextTitle;
          mutated = true;
        }
      }
    }
    editingStepId = null;
    mutated = true;
  }

  // 2. Auto-commit non-empty Add-Step Composer draft (#newStepPromptInput)
  if (
    els.addStepComposer &&
    !els.addStepComposer.classList.contains("hidden") &&
    els.newStepPromptInput
  ) {
    const draftPrompt = els.newStepPromptInput.value.trim();
    if (draftPrompt.length > 0) {
      const customTitle = els.newStepTitleInput ? els.newStepTitleInput.value.trim() : "";
      queueItems.push({
        id: makeId(),
        title: customTitle || deriveStepTitle(draftPrompt, queueItems.length + 1),
        prompt: draftPrompt,
        enabled: true,
        status: "pending",
        attempts: 0,
        startedAt: null,
        durationMs: 0,
        error: null
      });
      if (els.newStepTitleInput) els.newStepTitleInput.value = "";
      els.newStepPromptInput.value = "";
      isAddComposerManuallyOpen = false;
      mutated = true;
    }
  }

  // 3. Reconcile Bulk `---` text editor when in Bulk view
  if (includeBulk && queueEditorView === "bulk" && els.bulkQueueInput) {
    const prevSerialized = serializeItemsToBulkText(queueItems);
    const reconciled = reconcileBulkPromptsToItems(els.bulkQueueInput.value, queueItems);
    const nextSerialized = serializeItemsToBulkText(reconciled);
    if (reconciled.length !== queueItems.length || prevSerialized !== nextSerialized) {
      mutated = true;
    }
    queueItems = reconciled;
  }

  if (mutated && shouldRender) {
    renderQueueCards();
    renderRuntime(lastRuntime);
  }
  return mutated;
}

async function commitPendingUiDrafts(targetTabId = selectedTabId, forcePersist = false) {
  const mutated = commitLocalUiDrafts({ includeBulk: true, render: true });
  if (mutated || forcePersist) {
    await persistSessionDataImmediate(targetTabId, true);
  }
  return mutated;
}

// --- Popover Menus (`⋯` Header Overflow & Per-Card `⋯` Action Menu) ---

function disarmClearAllConfirm() {
  clearAllConfirmArmed = false;
  if (clearAllConfirmTimer) {
    clearTimeout(clearAllConfirmTimer);
    clearAllConfirmTimer = null;
  }
  if (els.clearAllStepsBtn) {
    els.clearAllStepsBtn.classList.remove("confirm-warn-item");
    els.clearAllStepsBtn.innerHTML = "<span>Clear All Steps</span>";
  }
}

function syncOverflowMenuItemsState() {
  const effectiveCount = getEffectiveEnabledStepCount() + queueItems.filter((i) => i.enabled === false).length;
  const hasAny = effectiveCount > 0;
  const hasResettable = queueItems.some((i) => i.status && i.status !== "pending");
  const hasDoneOrSkipped = queueItems.some(
    (i) => i.status === "completed" || i.status === "skipped"
  );

  if (els.exportTxtBtn) els.exportTxtBtn.disabled = !hasAny;
  if (els.exportJsonBtn) els.exportJsonBtn.disabled = !hasAny;
  if (els.resetStatusesBtn) els.resetStatusesBtn.disabled = !hasResettable;
  if (els.clearDoneBtn) els.clearDoneBtn.disabled = !hasDoneOrSkipped;
  if (els.clearAllStepsBtn) els.clearAllStepsBtn.disabled = !hasAny;
}

function closeCardActionMenu(restoreFocus = false) {
  if (!activeCardMenuStepId && els.cardActionMenu.classList.contains("hidden")) {
    return;
  }
  const prevBtn = activeCardMenuTriggerBtn;
  if (prevBtn) {
    prevBtn.setAttribute("aria-expanded", "false");
    prevBtn.closest(".step-card")?.classList.remove("menu-open");
  }
  activeCardMenuStepId = null;
  activeCardMenuTriggerBtn = null;
  els.cardActionMenu.classList.add("hidden");
  if (restoreFocus && prevBtn && prevBtn.isConnected) {
    prevBtn.focus();
  }
}

function openCardActionMenu(stepId, triggerBtn, focusFirstItem = false) {
  const idx = queueItems.findIndex((i) => i.id === stepId);
  const item = idx !== -1 ? queueItems[idx] : null;
  if (!item || !triggerBtn) return;

  if (activeCardMenuStepId === stepId && !els.cardActionMenu.classList.contains("hidden")) {
    closeCardActionMenu(focusFirstItem);
    return;
  }

  closeOverflowMenu(false);
  closeCardActionMenu(false);

  const isActivelyInFlight =
    ACTIVE_STATUSES.includes(lastRuntime.status) &&
    lastRuntime.status !== "COOLDOWN" &&
    lastRuntime.activeStepId === item.id;

  activeCardMenuStepId = stepId;
  activeCardMenuTriggerBtn = triggerBtn;
  triggerBtn.setAttribute("aria-expanded", "true");
  triggerBtn.closest(".step-card")?.classList.add("menu-open");

  els.cardMenuRunHereBtn.disabled = !selectedTabId;
  els.cardMenuRetryBtn.disabled = !selectedTabId || isActivelyInFlight;
  els.cardMenuMuteBtn.disabled = isActivelyInFlight;
  els.cardMenuMuteLabel.textContent =
    item.enabled !== false ? "Mute / Skip step" : "Enable step";
  els.cardMenuUpBtn.disabled = idx === 0;
  els.cardMenuDownBtn.disabled = idx === queueItems.length - 1;
  els.cardMenuDelBtn.disabled = isActivelyInFlight;

  els.cardActionMenu.classList.remove("hidden");

  // Anchor cleanly inside viewport — flip above trigger button if near bottom edge!
  const btnRect = triggerBtn.getBoundingClientRect();
  const menuRect = els.cardActionMenu.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  let left = Math.min(vw - menuRect.width - 10, Math.max(10, btnRect.right - menuRect.width));
  let top = btnRect.bottom + 5;
  if (top + menuRect.height > vh - 10 && btnRect.top - menuRect.height - 5 >= 8) {
    top = btnRect.top - menuRect.height - 5;
  }
  els.cardActionMenu.style.left = `${Math.round(left)}px`;
  els.cardActionMenu.style.top = `${Math.round(top)}px`;

  if (focusFirstItem) {
    const firstEnabled = els.cardActionMenu.querySelector(".menu-item:not(:disabled)");
    if (firstEnabled) firstEnabled.focus();
  }
}

function closeOverflowMenu(restoreFocus = false) {
  if (!isOverflowOpen) return;
  isOverflowOpen = false;
  disarmClearAllConfirm();
  els.overflowMenu.classList.add("hidden");
  els.openOverflowBtn.classList.remove("active");
  els.openOverflowBtn.setAttribute("aria-expanded", "false");
  if (restoreFocus) {
    els.openOverflowBtn.focus();
  }
}

function openOverflowMenu(focusFirstItem = false) {
  if (isSettingsOpen) return;
  closeCardActionMenu(false);
  syncOverflowMenuItemsState();
  disarmClearAllConfirm();
  isOverflowOpen = true;
  els.overflowMenu.classList.remove("hidden");
  els.openOverflowBtn.classList.add("active");
  els.openOverflowBtn.setAttribute("aria-expanded", "true");
  if (focusFirstItem) {
    const firstEnabled = els.overflowMenu.querySelector(".menu-item:not(:disabled)");
    if (firstEnabled) {
      firstEnabled.focus();
    }
  }
}

function toggleOverflowMenu(focusFirstItem = false) {
  if (isOverflowOpen) {
    closeOverflowMenu(false);
  } else {
    openOverflowMenu(focusFirstItem);
  }
}

function openSettingsView() {
  closeOverflowMenu(false);
  closeCardActionMenu(false);
  isSettingsOpen = true;
  els.workspaceView.classList.add("hidden");
  els.settingsView.classList.remove("hidden");
  els.openSettingsBtn.classList.add("active");
  els.closeSettingsBtn.focus();
}

function closeSettingsView(restoreFocus = false) {
  if (!isSettingsOpen) return;
  isSettingsOpen = false;
  els.settingsView.classList.add("hidden");
  els.workspaceView.classList.remove("hidden");
  els.openSettingsBtn.classList.remove("active");
  if (settingsFeedbackTimer) {
    clearTimeout(settingsFeedbackTimer);
    settingsFeedbackTimer = null;
  }
  els.settingsFeedback.classList.add("hidden");
  if (restoreFocus) {
    els.openSettingsBtn.focus();
  }
}

// --- Settings & Persistence ---

function updateSettingsSummaryText() {
  const d = clampInt(els.delayInput.value, 1, 300, 4);
  const w = clampInt(els.maxWaitInput.value, 0, 720, 90);
  const badgeOn = globalPrefs.passiveTabIndicator !== false;
  els.settingsSummaryMeta.textContent = `Delay ${d}s · Wait ${w === 0 ? "∞" : w + "m"} · Badge ${badgeOn ? "ON" : "OFF"}`;
}

function applyGlobalPrefsToUI(gp) {
  if (!gp || typeof gp !== "object") return;
  globalPrefs = { ...globalPrefs, ...gp };
  if (els.passiveTabIndicatorCheck) {
    els.passiveTabIndicatorCheck.checked = globalPrefs.passiveTabIndicator !== false;
  }
  updateSettingsSummaryText();
}

function gatherConfig() {
  return {
    mode: currentMode,
    loopPrompt: els.loopInput.value,
    maxLoops: clampInt(els.maxLoopsInput.value, 1, 100, 8),
    stopPhrase: els.stopPhraseInput.value.trim(),
    delaySeconds: clampInt(els.delayInput.value, 1, 300, 4),
    maxWaitMinutes: clampInt(els.maxWaitInput.value, 0, 720, 90),
    sendImmediatelyIfIdle: els.sendImmediateCheck.checked,
    autoContinueTruncated: els.autoContinueCheck.checked,
    pauseOnModelFallback: els.pauseModelFallbackCheck.checked,
    showHud: els.showHudCheck.checked
  };
}

async function persistSessionDataImmediate(
  targetTabId = selectedTabId,
  includeQueue = true,
  extraFlags = {}
) {
  if (pendingSaveTimer) {
    clearTimeout(pendingSaveTimer);
    pendingSaveTimer = null;
    pendingSaveTabId = null;
  }
  updateSettingsSummaryText();
  const cfg = gatherConfig();
  const payload = {
    type: "UPDATE_TAB_SESSION_DATA",
    tabId: targetTabId,
    config: cfg,
    sourceViewId: VIEW_ID,
    ...extraFlags
  };
  if (includeQueue) {
    payload.queueItems = queueItems;
  }
  await chrome.runtime.sendMessage(payload).catch(() => {});
  return cfg;
}

function persistConfigDebounced() {
  updateSettingsSummaryText();
  if (pendingSaveTimer) clearTimeout(pendingSaveTimer);
  const boundTabId = selectedTabId;
  pendingSaveTabId = boundTabId;
  pendingSaveTimer = setTimeout(() => {
    pendingSaveTimer = null;
    pendingSaveTabId = null;
    chrome.runtime
      .sendMessage({
        type: "UPDATE_TAB_SESSION_DATA",
        tabId: boundTabId,
        config: gatherConfig(),
        sourceViewId: VIEW_ID
      })
      .catch(() => {});
  }, 160);
}

async function flushPendingSaves() {
  const hadPendingTimer = Boolean(pendingSaveTimer);
  const targetTab = hadPendingTimer ? pendingSaveTabId : selectedTabId;
  const draftCommitted = commitLocalUiDrafts({ includeBulk: true, render: false });

  if (pendingSaveTimer) {
    clearTimeout(pendingSaveTimer);
    pendingSaveTimer = null;
    pendingSaveTabId = null;
  }

  if (hadPendingTimer || draftCommitted) {
    await chrome.runtime
      .sendMessage({
        type: "UPDATE_TAB_SESSION_DATA",
        tabId: targetTab,
        config: gatherConfig(),
        queueItems,
        sourceViewId: VIEW_ID
      })
      .catch(() => {});
  }
}

// --- Rendering Functions (Mode, Add-Composer State, Hover-Only Cards & Unified Status Strip) ---

function updateQueueTabCounter() {
  const count = getEffectiveEnabledStepCount();
  if (els.queueTabCount) {
    els.queueTabCount.textContent = String(count);
  }
}

function syncBulkToggleButtonUI() {
  if (!els.toggleBulkViewBtn) return;
  els.toggleBulkViewBtn.classList.toggle("hidden", currentMode !== "queue");
  const isBulk = queueEditorView === "bulk";
  els.toggleBulkViewBtn.classList.toggle("active", isBulk);
  els.toggleBulkViewBtn.textContent = isBulk ? "← Cards View" : "Bulk Edit ---";
}

function syncAddStepComposerState() {
  const isEmpty = queueItems.length === 0;
  const shouldShowComposer = isEmpty || isAddComposerManuallyOpen;

  els.queueCardsList.classList.toggle("hidden", isEmpty);
  els.addStepComposer.classList.toggle("hidden", !shouldShowComposer);
  els.cancelAddStepBtn.classList.toggle("hidden", isEmpty);
  els.queueToolsFooter.classList.toggle("hidden", isEmpty || shouldShowComposer);

  if (els.addComposerHint) {
    els.addComposerHint.textContent = isEmpty
      ? "Click Start directly, or Add Step to queue more"
      : "Appends live without interrupting active steps";
  }
}

function setModeUI(mode) {
  closeCardActionMenu(false);
  currentMode = mode === "loop" ? "loop" : "queue";
  els.tabQueue.classList.toggle("active", currentMode === "queue");
  els.tabLoop.classList.toggle("active", currentMode === "loop");
  els.panelQueue.classList.toggle("hidden", currentMode !== "queue");
  els.panelLoop.classList.toggle("hidden", currentMode !== "loop");
  syncBulkToggleButtonUI();
  renderRuntime(lastRuntime);
}

function setQueueViewUI(view) {
  closeCardActionMenu(false);
  if (view === "bulk" && queueEditorView !== "bulk") {
    if (commitLocalUiDrafts({ includeBulk: false, render: false })) {
      persistSessionDataImmediate(selectedTabId, true);
    }
    els.bulkQueueInput.value = serializeItemsToBulkText(queueItems);
    updateBulkCountLabel();
  } else if (view === "cards" && queueEditorView === "bulk") {
    queueItems = reconcileBulkPromptsToItems(els.bulkQueueInput.value, queueItems);
    persistSessionDataImmediate(selectedTabId, true);
  }

  queueEditorView = view === "bulk" ? "bulk" : "cards";
  els.cardsViewWrap.classList.toggle("hidden", queueEditorView !== "cards");
  els.bulkViewWrap.classList.toggle("hidden", queueEditorView !== "bulk");
  syncBulkToggleButtonUI();
  renderQueueCards();
  renderRuntime(lastRuntime);
}

function updateBulkCountLabel() {
  const count = parseQueueStepsFenceAware(els.bulkQueueInput.value).length;
  els.bulkStepCountLabel.textContent = `${count} step${count === 1 ? "" : "s"}`;
  updateQueueTabCounter();
}

function computeStepBadgeInfo(item, enabledNum, isActivelyInFlight) {
  if (item.enabled === false) {
    return {
      text: "–",
      cls: "muted",
      title: "Step muted — click to enable or drag to reorder"
    };
  }
  const st = item.status || "pending";
  if (isActivelyInFlight || st === "sending" || st === "running") {
    return {
      text: "●",
      cls: "running",
      title: `Step ${enabledNum} running — drag to reorder`
    };
  }
  if (st === "completed") {
    return {
      text: "✓",
      cls: "completed",
      title: `Step ${enabledNum} completed — click to mute or drag to reorder`
    };
  }
  if (st === "failed") {
    return {
      text: "!",
      cls: "failed",
      title: `Step ${enabledNum} failed — click to mute or drag to reorder`
    };
  }
  if (st === "skipped") {
    return {
      text: "⏭",
      cls: "skipped",
      title: `Step ${enabledNum} skipped — click to mute or drag to reorder`
    };
  }
  return {
    text: String(enabledNum || "•"),
    cls: "",
    title: `Step ${enabledNum} — click to mute/skip or drag to reorder`
  };
}

function renderQueueCards() {
  closeCardActionMenu(false);
  updateQueueTabCounter();
  syncAddStepComposerState();

  els.queueCardsList.innerHTML = "";
  if (queueItems.length === 0) {
    renderUnifiedStatusStrip(lastRuntime);
    return;
  }

  let runningEnabledCounter = 0;

  queueItems.forEach((item, idx) => {
    const enabledOrder = item.enabled !== false ? ++runningEnabledCounter : 0;
    const isActivelyInFlight =
      ACTIVE_STATUSES.includes(lastRuntime.status) &&
      lastRuntime.status !== "COOLDOWN" &&
      lastRuntime.activeStepId === item.id;
    const isEditing = editingStepId === item.id;

    const card = document.createElement("div");
    card.className = "step-card";
    card.setAttribute("role", "listitem");
    card.dataset.stepId = item.id;

    if (isActivelyInFlight || item.status === "running" || item.status === "sending") {
      card.classList.add("is-running");
    } else if (item.status === "completed") {
      card.classList.add("is-completed");
    } else if (item.status === "failed") {
      card.classList.add("is-failed");
    }
    if (item.enabled === false) {
      card.classList.add("is-muted");
    }

    const topRow = document.createElement("div");
    topRow.className = "card-top-row";

    // Left Status Circle (Draggable to reorder + Clickable to mute/enable!)
    const badgeInfo = computeStepBadgeInfo(item, enabledOrder, isActivelyInFlight);
    const stepBadge = document.createElement("button");
    stepBadge.type = "button";
    stepBadge.className = `step-badge ${badgeInfo.cls}`.trim();
    stepBadge.textContent = badgeInfo.text;
    stepBadge.title = badgeInfo.title;
    stepBadge.setAttribute("aria-label", badgeInfo.title);

    stepBadge.addEventListener("mousedown", () => {
      didDragOccur = false;
      if (!isEditing) card.draggable = true;
    });
    stepBadge.addEventListener("mouseup", () => {
      card.draggable = false;
    });
    stepBadge.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (didDragOccur || isActivelyInFlight) return;
      item.enabled = item.enabled === false;
      renderQueueCards();
      renderRuntime(lastRuntime);
      await persistSessionDataImmediate(selectedTabId, true);
    });

    const titleBtn = document.createElement("button");
    titleBtn.type = "button";
    titleBtn.className = "card-title-btn";
    titleBtn.textContent = item.title || deriveStepTitle(item.prompt, idx + 1);
    titleBtn.title = "Click to edit step";
    titleBtn.addEventListener("click", () => toggleEditCard(item));

    topRow.append(stepBadge, titleBtn);

    const durLabel = formatDurationShort(item.durationMs);
    if (durLabel) {
      const durSpan = document.createElement("span");
      durSpan.className = "card-duration";
      durSpan.textContent = durLabel;
      topRow.appendChild(durSpan);
    }

    // Hover-Only `✎` & `⋯` Actions
    const hoverActions = document.createElement("div");
    hoverActions.className = "card-hover-actions";

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "card-hover-btn";
    editBtn.textContent = "✎";
    editBtn.title = "Edit step";
    editBtn.setAttribute("aria-label", "Edit step");
    editBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleEditCard(item);
    });

    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "card-hover-btn";
    moreBtn.textContent = "⋯";
    moreBtn.title = "More step actions";
    moreBtn.setAttribute("aria-label", "More step actions");
    moreBtn.setAttribute("aria-haspopup", "menu");
    moreBtn.setAttribute("aria-expanded", "false");
    moreBtn.setAttribute("aria-controls", "cardActionMenu");
    moreBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      openCardActionMenu(item.id, moreBtn, e.detail === 0);
    });
    moreBtn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        openCardActionMenu(item.id, moreBtn, true);
      }
    });

    hoverActions.append(editBtn, moreBtn);
    topRow.appendChild(hoverActions);
    card.appendChild(topRow);

    if (isEditing) {
      const editorBox = document.createElement("div");
      editorBox.className = "card-inline-editor";

      const titleIn = document.createElement("input");
      titleIn.type = "text";
      titleIn.maxLength = 80;
      titleIn.value = editingDraft.title;
      titleIn.placeholder = "Optional step title (auto-named from prompt if blank)";
      titleIn.addEventListener("input", () => {
        editingDraft.title = titleIn.value;
      });

      const promptIn = document.createElement("textarea");
      promptIn.rows = 4;
      promptIn.spellcheck = false;
      promptIn.value = editingDraft.prompt;
      promptIn.placeholder = "Write the prompt for this step... (Ctrl+Enter to save)";
      promptIn.addEventListener("input", () => {
        editingDraft.prompt = promptIn.value;
        updateQueueTabCounter();
        if ((lastRuntime.status || "IDLE") === "IDLE") {
          renderRuntime(lastRuntime);
        }
      });

      const edActions = document.createElement("div");
      edActions.className = "card-editor-actions";

      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button";
      cancelBtn.className = "mini-btn";
      cancelBtn.textContent = "Cancel";
      cancelBtn.addEventListener("click", () => {
        editingStepId = null;
        renderQueueCards();
      });

      const saveBtn = document.createElement("button");
      saveBtn.type = "button";
      saveBtn.className = "mini-btn accent";
      saveBtn.textContent = "Save";
      saveBtn.addEventListener("click", async () => {
        const cleanPrompt = editingDraft.prompt.trim();
        if (!cleanPrompt) {
          showBanner("Step prompt cannot be empty.", true);
          return;
        }
        item.prompt = cleanPrompt;
        item.title = editingDraft.title.trim() || deriveStepTitle(cleanPrompt, idx + 1);
        editingStepId = null;
        renderQueueCards();
        renderRuntime(lastRuntime);
        await persistSessionDataImmediate(selectedTabId, true);
      });

      promptIn.addEventListener("keydown", (ev) => {
        if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
          ev.preventDefault();
          saveBtn.click();
        }
      });

      edActions.append(cancelBtn, saveBtn);
      editorBox.append(titleIn, promptIn, edActions);
      card.appendChild(editorBox);
    } else {
      const preview = document.createElement("div");
      preview.className = "card-preview";
      preview.textContent = item.prompt;
      preview.title = "Click to edit step prompt";
      preview.addEventListener("click", () => toggleEditCard(item));
      card.appendChild(preview);

      if (item.status === "failed" && item.error) {
        const errDiv = document.createElement("div");
        errDiv.className = "card-error-line";
        errDiv.textContent = item.error;
        card.appendChild(errDiv);
      }
    }

    // Drag & Drop handlers
    card.addEventListener("dragstart", (e) => {
      didDragOccur = true;
      closeCardActionMenu(false);
      draggedStepId = item.id;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", item.id);
    });

    card.addEventListener("dragover", (e) => {
      if (!draggedStepId || draggedStepId === item.id) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      const rect = card.getBoundingClientRect();
      const isTopHalf = e.clientY < rect.top + rect.height / 2;
      card.classList.toggle("drag-over-top", isTopHalf);
      card.classList.toggle("drag-over-bottom", !isTopHalf);
    });

    card.addEventListener("dragleave", () => {
      card.classList.remove("drag-over-top", "drag-over-bottom");
    });

    card.addEventListener("drop", async (e) => {
      e.preventDefault();
      const dropBefore = card.classList.contains("drag-over-top");
      card.classList.remove("drag-over-top", "drag-over-bottom");
      card.draggable = false;

      if (!draggedStepId || draggedStepId === item.id) return;
      const fromIdx = queueItems.findIndex((i) => i.id === draggedStepId);
      let toIdx = queueItems.findIndex((i) => i.id === item.id);
      if (fromIdx === -1 || toIdx === -1) return;

      const [moved] = queueItems.splice(fromIdx, 1);
      toIdx = queueItems.findIndex((i) => i.id === item.id);
      const insertAt = dropBefore ? toIdx : toIdx + 1;
      queueItems.splice(insertAt, 0, moved);
      draggedStepId = null;

      renderQueueCards();
      await persistSessionDataImmediate(selectedTabId, true);
    });

    card.addEventListener("dragend", () => {
      draggedStepId = null;
      card.draggable = false;
      setTimeout(() => {
        didDragOccur = false;
      }, 60);
      els.queueCardsList
        .querySelectorAll(".step-card")
        .forEach((el) => el.classList.remove("drag-over-top", "drag-over-bottom"));
    });

    els.queueCardsList.appendChild(card);
  });

  renderUnifiedStatusStrip(lastRuntime);
}

// In-place telemetry update when user is actively typing inside an editor!
function refreshCardTelemetryWithoutRerender() {
  updateQueueTabCounter();

  let enabledOrder = 0;
  for (const item of queueItems) {
    const order = item.enabled !== false ? ++enabledOrder : 0;
    const card = els.queueCardsList.querySelector(`.step-card[data-step-id="${item.id}"]`);
    if (!card) continue;

    const isActivelyInFlight =
      ACTIVE_STATUSES.includes(lastRuntime.status) &&
      lastRuntime.status !== "COOLDOWN" &&
      lastRuntime.activeStepId === item.id;

    card.classList.toggle(
      "is-running",
      isActivelyInFlight || item.status === "running" || item.status === "sending"
    );
    card.classList.toggle("is-completed", item.status === "completed");
    card.classList.toggle("is-failed", item.status === "failed");
    card.classList.toggle("is-muted", item.enabled === false);

    const badge = card.querySelector(".step-badge");
    if (badge) {
      const info = computeStepBadgeInfo(item, order, isActivelyInFlight);
      badge.className = `step-badge ${info.cls}`.trim();
      badge.textContent = info.text;
      badge.title = info.title;
    }
  }

  renderUnifiedStatusStrip(lastRuntime);
}

// --- Step Card Operations ---

function toggleEditCard(item) {
  closeCardActionMenu(false);
  if (editingStepId === item.id) {
    editingStepId = null;
  } else {
    editingStepId = item.id;
    editingDraft = {
      title: item.title || "",
      prompt: item.prompt || ""
    };
  }
  renderQueueCards();
}

async function moveQueueStep(fromIdx, toIdx) {
  if (toIdx < 0 || toIdx >= queueItems.length) return;
  const [moved] = queueItems.splice(fromIdx, 1);
  queueItems.splice(toIdx, 0, moved);
  renderQueueCards();
  await persistSessionDataImmediate(selectedTabId, true);
}

async function duplicateStep(idx) {
  const orig = queueItems[idx];
  if (!orig) return;
  const copy = {
    id: makeId(),
    title: `${orig.title} (Copy)`,
    prompt: orig.prompt,
    enabled: orig.enabled !== false,
    status: "pending",
    attempts: 0,
    startedAt: null,
    durationMs: 0,
    error: null
  };
  queueItems.splice(idx + 1, 0, copy);
  renderQueueCards();
  renderRuntime(lastRuntime);
  await persistSessionDataImmediate(selectedTabId, true);
}

async function deleteStep(idx) {
  const removed = queueItems[idx];
  if (!removed) return;
  if (editingStepId === removed.id) editingStepId = null;
  queueItems.splice(idx, 1);
  renderQueueCards();
  renderRuntime(lastRuntime);
  await persistSessionDataImmediate(selectedTabId, true);
}

async function runFromStep(stepId) {
  commitLocalUiDrafts({ includeBulk: true, render: true });
  setModeUI("queue");
  await persistSessionDataImmediate(selectedTabId, true);
  await dispatchCommandToTab("RUN_FROM_STEP", { stepId });
}

async function retrySingleStep(stepId) {
  commitLocalUiDrafts({ includeBulk: true, render: true });
  setModeUI("queue");
  await persistSessionDataImmediate(selectedTabId, true);
  await dispatchCommandToTab("RETRY_STEP", { stepId });
}

// --- Phase 6C Unified Status Strip & Contextual Footer ---

function computeTelemetryMetrics(rt) {
  const doneCount = queueItems.filter((i) => i.status === "completed").length;
  const failCount = queueItems.filter((i) => i.status === "failed").length;
  const skipCount = queueItems.filter((i) => i.status === "skipped").length;
  const stepSumMs = queueItems.reduce((acc, it) => acc + (Number(it.durationMs) || 0), 0);

  let activeElapsedMs = 0;
  if (
    ["WAITING_START", "STREAMING", "CONTINUING_REPLY", "PAUSING_AFTER_TURN"].includes(
      rt?.status
    ) &&
    (rt.stepInitialStartTime || rt.stepStartTime)
  ) {
    activeElapsedMs = Math.max(
      0,
      Date.now() - (rt.stepInitialStartTime || rt.stepStartTime)
    );
  }
  const totalMs = stepSumMs + activeElapsedMs;

  const metaParts = [];
  if (doneCount > 0) metaParts.push(`✓ ${doneCount} done`);
  if (failCount > 0) metaParts.push(`! ${failCount} failed`);
  if (skipCount > 0) metaParts.push(`⏭ ${skipCount} skipped`);
  if (totalMs >= 1000) metaParts.push(`⏱ ${formatDurationShort(totalMs)}`);

  return { doneCount, failCount, skipCount, totalMs, metaParts };
}

function renderUnifiedStatusStrip(rt) {
  if (!rt || !els.unifiedStatusStrip) return;

  const status = rt.status || "IDLE";
  const isRunning = ACTIVE_STATUSES.includes(status);
  const isPaused = status === "PAUSED";
  const isError = status === "ERROR";
  const isDone = status === "DONE";
  const isGracefulPausing =
    status === "PAUSING_AFTER_TURN" ||
    Boolean(status === "CONTINUING_REPLY" && rt.continueReturnToGracefulPause) ||
    Boolean(rt.pauseRequested && rt.pauseRequestedMode === "after_turn");
  const isStreamingTurn =
    ["SENDING", "WAITING_START", "STREAMING", "CONTINUING_REPLY"].includes(status) &&
    !rt.manualKickoffAwaitingUser;
  const isWaitingSlotOrBackoff =
    status === "WAITING_ACCOUNT_SLOT" ||
    status === "RATE_LIMIT_BACKOFF" ||
    status === "COOLDOWN";

  const showPassiveInUi =
    globalPrefs.passiveTabIndicator !== false &&
    status === "IDLE" &&
    Boolean(rt.passiveState && rt.passiveState !== "PASSIVE_IDLE");

  const metrics = computeTelemetryMetrics(rt);

  // Hide unified strip completely when IDLE on a clean slate with no passive turn active!
  if (status === "IDLE" && !showPassiveInUi && metrics.doneCount === 0 && metrics.failCount === 0) {
    els.unifiedStatusStrip.classList.add("hidden");
    return;
  }

  els.unifiedStatusStrip.classList.remove(
    "hidden",
    "is-running",
    "is-waiting",
    "is-paused",
    "is-error",
    "is-done"
  );
  els.stripStatusDot.className = "strip-dot";

  if (isError || (showPassiveInUi && rt.passiveState === "PASSIVE_ERROR")) {
    els.unifiedStatusStrip.classList.add("is-error");
    els.stripStatusDot.classList.add("error");
  } else if (isPaused) {
    els.unifiedStatusStrip.classList.add("is-paused");
    els.stripStatusDot.classList.add("paused");
  } else if (isGracefulPausing || isWaitingSlotOrBackoff || (showPassiveInUi && rt.passiveState === "PASSIVE_WORKING")) {
    els.unifiedStatusStrip.classList.add("is-waiting");
    els.stripStatusDot.classList.add("waiting");
  } else if (isRunning || (showPassiveInUi && rt.passiveState === "PASSIVE_DONE")) {
    els.unifiedStatusStrip.classList.add("is-running");
    els.stripStatusDot.classList.add("running");
  } else if (isDone) {
    els.unifiedStatusStrip.classList.add("is-done");
    els.stripStatusDot.classList.add("done");
  }

  // Primary status text
  const warnSuffix =
    rt.quotaWarningNote && status !== "ERROR" ? ` · ${rt.quotaWarningNote}` : "";
  let primaryText = rt.detail || "Ready";
  if (showPassiveInUi && rt.passiveDetail) {
    primaryText = rt.passiveDetail;
  } else if (status === "IDLE") {
    primaryText = "Ready — previous step history preserved";
  }
  els.stripPrimaryText.textContent = primaryText + warnSuffix;
  els.stripPrimaryText.title = primaryText + warnSuffix;

  // Model pill
  const modelLbl = (rt.currentModelLabel || rt.initialModelLabel || "").trim();
  if (modelLbl && (isRunning || isPaused || isError || isDone)) {
    els.stripModelBadge.textContent = modelLbl;
    els.stripModelBadge.classList.remove("hidden");
  } else {
    els.stripModelBadge.classList.add("hidden");
  }

  // Progress bar & percentage
  const total = Math.max(1, Number(rt.totalSteps) || getEffectiveEnabledStepCount() || 1);
  const completedBase =
    currentMode === "queue"
      ? metrics.doneCount
      : Math.max(0, Number(rt.currentIndex) || 0);

  const isPausedInFlightFinishing =
    isPaused && Boolean(rt.stepSent && !rt.stepCredited && !rt.pausedStoppedGeneration);

  const showProgress =
    isRunning ||
    isDone ||
    ((isPaused || isError) && (completedBase > 0 || isPausedInFlightFinishing));
  els.stripProgressTrack.classList.toggle("hidden", !showProgress);
  els.stripPercentText.classList.toggle("hidden", !showProgress);

  if (showProgress) {
    let pct = 0;
    if (isDone) {
      pct = 100;
    } else {
      const inFlightCredit =
        isStreamingTurn || isGracefulPausing || isPausedInFlightFinishing ? 0.35 : 0;
      pct = Math.min(98, Math.max(4, Math.round(((completedBase + inFlightCredit) / total) * 100)));
    }
    els.stripPercentText.textContent = `${pct}%`;
    els.stripProgressFill.style.width = `${pct}%`;
    els.stripProgressFill.className = "strip-progress-fill";
    if (isDone) {
      els.stripProgressFill.classList.add("done");
    } else if (isPaused || isError || isGracefulPausing || isWaitingSlotOrBackoff) {
      els.stripProgressFill.classList.add("waiting");
    } else if (isStreamingTurn) {
      els.stripProgressFill.classList.add("streaming");
    }
  }

  // Meta & Inline Actions Row
  const metaChunks = [...metrics.metaParts];
  if (isPaused) {
    if (isPausedInFlightFinishing) {
      metaChunks.push("Finishing active reply in tab…");
    } else if (rt.pausedFromStatus === "COOLDOWN") {
      metaChunks.push("Cooldown paused");
    } else {
      metaChunks.push("Safe to chat manually in tab");
    }
  } else if (isGracefulPausing) {
    metaChunks.push("Pausing after reply finishes");
  }

  const showStopGenInline = isStreamingTurn || isGracefulPausing || isPausedInFlightFinishing;
  const showQuickReport = isDone;

  els.stopGenPauseBtn.classList.toggle("hidden", !showStopGenInline);
  els.quickReportMdBtn.classList.toggle("hidden", !showQuickReport);

  const hasMetaRow = metaChunks.length > 0 || showStopGenInline || showQuickReport;
  els.stripMetaRow.classList.toggle("hidden", !hasMetaRow);
  els.stripMetaText.textContent = metaChunks.join(" · ");
}

function disarmRestartConfirm() {
  restartConfirmArmed = false;
  if (restartConfirmTimer) {
    clearTimeout(restartConfirmTimer);
    restartConfirmTimer = null;
  }
  if (els.restartBtn) {
    els.restartBtn.classList.remove("confirm-warn");
    els.restartBtn.textContent = "↺";
  }
}

function renderRuntime(rt) {
  if (!rt) return;
  const statusChanged = rt.status !== lastRuntime.status;
  lastRuntime = { ...lastRuntime, ...rt };
  if (statusChanged) {
    disarmRestartConfirm();
  }

  const status = rt.status || "IDLE";
  const isRunning = ACTIVE_STATUSES.includes(status);
  const isPaused = status === "PAUSED" || status === "ERROR";
  const isDone = status === "DONE";
  const isGracefulPausing =
    status === "PAUSING_AFTER_TURN" ||
    Boolean(status === "CONTINUING_REPLY" && rt.continueReturnToGracefulPause) ||
    Boolean(rt.pauseRequested && rt.pauseRequestedMode === "after_turn");
  const isStreamingTurn =
    ["SENDING", "WAITING_START", "STREAMING", "CONTINUING_REPLY"].includes(status) &&
    !rt.manualKickoffAwaitingUser;

  const showPassiveInUi =
    globalPrefs.passiveTabIndicator !== false &&
    status === "IDLE" &&
    Boolean(rt.passiveState && rt.passiveState !== "PASSIVE_IDLE");

  // Header Badge: Hidden cleanly when IDLE with no passive turn!
  if (status === "IDLE" && !showPassiveInUi) {
    els.statusBadge.classList.add("hidden");
  } else {
    els.statusBadge.classList.remove("hidden");
    const total = Math.max(1, rt.totalSteps || 1);
    const disp = Math.min(Math.max(1, rt.displayStep || (rt.currentIndex || 0) + 1), total);
    const stepInfo = rt.totalSteps > 0 && status !== "IDLE" ? ` ${disp}/${total}` : "";

    let badgeLabel = status;
    if (isGracefulPausing) badgeLabel = "PAUSING";
    else if (status === "CONTINUING_REPLY") badgeLabel = "CONTINUING";
    else if (status === "RATE_LIMIT_BACKOFF") badgeLabel = "BACKOFF";
    else if (status === "WAITING_ACCOUNT_SLOT") badgeLabel = "SLOT WAIT";
    else if (showPassiveInUi) {
      if (rt.passiveState === "PASSIVE_WORKING") badgeLabel = "REPLYING ••";
      else if (rt.passiveState === "PASSIVE_DONE") badgeLabel = "REPLIED ✓";
      else if (rt.passiveState === "PASSIVE_ERROR") badgeLabel = "ERROR !";
    }

    els.statusBadge.textContent = `${badgeLabel}${stepInfo}`;
    els.statusBadge.className = "badge";
    if (
      isGracefulPausing ||
      status === "WAITING_ACCOUNT_SLOT" ||
      status === "RATE_LIMIT_BACKOFF" ||
      (showPassiveInUi && rt.passiveState === "PASSIVE_WORKING")
    ) {
      els.statusBadge.classList.add("waiting-slot");
    } else if (isRunning || (showPassiveInUi && rt.passiveState === "PASSIVE_DONE")) {
      els.statusBadge.classList.add("running");
    } else if (isPaused || (showPassiveInUi && rt.passiveState === "PASSIVE_ERROR")) {
      els.statusBadge.classList.add("paused");
    } else if (isDone) {
      els.statusBadge.classList.add("done");
    }
  }

  // Contextual Footer Action Bar
  els.primaryActionBtn.className = "btn primary";
  els.primaryActionBtn.disabled = false;

  if (isPaused) {
    const enabledQueue = queueItems.filter((i) => i.enabled !== false);
    const nextEnabledIdx = enabledQueue.findIndex(
      (i) => i.status === "pending" || i.status === "failed" || i.status === "running"
    );
    const fallbackStep = hasPendingComposerDraft()
      ? enabledQueue.length + 1
      : Math.max(1, rt.displayStep || 1);
    const resumeStepNum =
      currentMode === "queue"
        ? nextEnabledIdx !== -1
          ? nextEnabledIdx + 1
          : fallbackStep
        : Math.max(1, rt.displayStep || 1);

    els.primaryActionBtn.textContent =
      currentMode === "queue" ? `▶ Resume (Step ${resumeStepNum})` : "▶ Resume";
    els.primaryActionBtn.title =
      "Smart Resume: re-anchors to latest chat turn and continues";
  } else if (isGracefulPausing) {
    els.primaryActionBtn.textContent = "▶ Keep Running";
    els.primaryActionBtn.title = "Cancel pending pause and continue running automatically";
  } else if (isStreamingTurn) {
    els.primaryActionBtn.className = "btn pause-graceful";
    els.primaryActionBtn.textContent = "⏸ Pause After Reply";
    els.primaryActionBtn.title =
      "Let the current ChatGPT reply finish cleanly, then pause before next step";
  } else if (isRunning) {
    els.primaryActionBtn.className = "btn pause-graceful";
    els.primaryActionBtn.textContent = "⏸ Pause";
    els.primaryActionBtn.title = "Pause Autopilot";
  } else if (isDone) {
    els.primaryActionBtn.textContent =
      currentMode === "queue" ? "↺ Run Queue Again" : "↺ Run Auto-Loop Again";
    els.primaryActionBtn.title = "Reset steps to pending and run again";
  } else {
    // IDLE -> Single clean full-width primary button!
    if (!selectedTabId) {
      els.primaryActionBtn.disabled = false;
      els.primaryActionBtn.textContent = "Open ChatGPT ↗";
      els.primaryActionBtn.title = "Open https://chatgpt.com in a new tab";
    } else if (currentMode === "queue") {
      const enabledStepsCount = getEffectiveEnabledStepCount();
      if (enabledStepsCount === 0) {
        els.primaryActionBtn.disabled = true;
        els.primaryActionBtn.textContent = "Add a step to start";
      } else {
        els.primaryActionBtn.textContent = `▶ Start Queue (${enabledStepsCount} step${enabledStepsCount === 1 ? "" : "s"})`;
      }
    } else {
      const hasLoopPrompt = Boolean(els.loopInput.value.trim());
      const maxL = clampInt(els.maxLoopsInput.value, 1, 100, 8);
      if (!hasLoopPrompt) {
        els.primaryActionBtn.disabled = true;
        els.primaryActionBtn.textContent = "Enter a recurring prompt to start";
      } else {
        els.primaryActionBtn.textContent = `▶ Start Auto-Loop (max ${maxL})`;
      }
    }
  }

  // Secondary Contextual Buttons (Hidden completely when IDLE!)
  const showPauseNow = isStreamingTurn || isGracefulPausing;
  els.pauseNowBtn.classList.toggle("hidden", !showPauseNow);

  const isSendNowState =
    status === "COOLDOWN" ||
    status === "WAITING_ACCOUNT_SLOT" ||
    status === "RATE_LIMIT_BACKOFF" ||
    (status === "PAUSED" &&
      (rt.pausedFromStatus === "COOLDOWN" || rt.pausedFromStatus === "RATE_LIMIT_BACKOFF"));
  const showSkipOrSendNow = isSendNowState || isPaused;
  els.skipNextBtn.classList.toggle("hidden", !showSkipOrSendNow);
  els.skipNextBtn.disabled = !showSkipOrSendNow;
  els.skipNextBtn.textContent = isSendNowState ? "⏭ Send Now" : "⏭ Skip";
  els.skipNextBtn.title = isSendNowState
    ? "Skip cooldown/wait and send immediately"
    : "Skip current step and send next step";

  const showRestart = isPaused;
  els.restartBtn.classList.toggle("hidden", !showRestart);
  if (!restartConfirmArmed) {
    els.restartBtn.textContent = "↺";
  }

  const showStop = status !== "IDLE";
  els.stopBtn.classList.toggle("hidden", !showStop);
  els.stopBtn.disabled = !showStop;
  if (isDone) {
    els.stopBtn.className = "btn secondary compact-btn";
    els.stopBtn.textContent = "✕ Dismiss";
    els.stopBtn.title = "Clear completed banner and return to Idle";
  } else {
    els.stopBtn.className = "btn danger icon-action-btn";
    els.stopBtn.textContent = "■";
    els.stopBtn.title = "Stop Autopilot";
  }

  renderUnifiedStatusStrip(rt);
}

// --- Session & Tab Switcher Hydration ---

function applySessionToUI(session, hydrateConfigAndQueue = true) {
  if (!session) return;

  currentSessionMeta = {
    tabTitle: session.tabTitle || currentSessionMeta.tabTitle || "ChatGPT",
    url: session.url || currentSessionMeta.url || ""
  };
  if (Array.isArray(session.runLog)) {
    runLog = session.runLog;
  }

  if (!hydrateConfigAndQueue) {
    if (session.runtime) renderRuntime(session.runtime);
    return;
  }

  const cfg = session.config || {};
  currentMode = cfg.mode === "loop" ? "loop" : "queue";
  els.tabQueue.classList.toggle("active", currentMode === "queue");
  els.tabLoop.classList.toggle("active", currentMode === "loop");
  els.panelQueue.classList.toggle("hidden", currentMode !== "queue");
  els.panelLoop.classList.toggle("hidden", currentMode !== "loop");
  syncBulkToggleButtonUI();

  els.loopInput.value = cfg.loopPrompt ?? "";
  els.maxLoopsInput.value = cfg.maxLoops ?? 8;
  const hydratedStop = cfg.stopPhrase ?? "";
  els.stopPhraseInput.value = hydratedStop;
  if (els.settingsStopPhraseInput) {
    els.settingsStopPhraseInput.value = hydratedStop;
  }
  els.delayInput.value = cfg.delaySeconds ?? 4;
  els.maxWaitInput.value = cfg.maxWaitMinutes ?? 90;
  els.sendImmediateCheck.checked = cfg.sendImmediatelyIfIdle !== false;
  els.autoContinueCheck.checked = cfg.autoContinueTruncated !== false;
  els.pauseModelFallbackCheck.checked = cfg.pauseOnModelFallback !== false;
  els.showHudCheck.checked = cfg.showHud !== false;
  updateSettingsSummaryText();

  if (Array.isArray(session.queueItems)) {
    queueItems = session.queueItems.map((it) => ({ ...it }));
    if (queueEditorView === "bulk" && !isUserTypingInEditor()) {
      els.bulkQueueInput.value = serializeItemsToBulkText(queueItems);
      updateBulkCountLabel();
    }
    if (editingStepId !== null || isUserTypingInEditor()) {
      refreshCardTelemetryWithoutRerender();
    } else {
      renderQueueCards();
    }
  }

  if (session.runtime) {
    renderRuntime(session.runtime);
  }
}

function resolveAutomaticTargetTabId(tabs, recommendedTabId) {
  const list = tabs || [];
  // 1. Always bind to the currently focused ChatGPT tab in this window when present
  const activeChatInWindow = list.find((t) => t.inCurrentWindow && t.active);
  if (activeChatInWindow) {
    return activeChatInWindow.tabId;
  }
  // 2. If user is viewing a non-ChatGPT tab (e.g. Docs/GitHub with Side Panel open), keep the bound ChatGPT tab
  if (selectedTabId && list.some((t) => t.tabId === selectedTabId)) {
    return selectedTabId;
  }
  // 3. Fall back to coordinator's recommended tab or first open ChatGPT tab
  return recommendedTabId || (list[0]?.tabId ?? null);
}

async function selectAndHydrateTab(tabId, carryPreparedWork = false) {
  const preparedItemsSnapshot = carryPreparedWork ? queueItems.map((it) => ({ ...it })) : [];
  const preparedLoopPrompt = carryPreparedWork ? els.loopInput.value : "";

  disarmRestartConfirm();
  closeCardActionMenu(false);
  hideToastBanner();
  editingStepId = null;
  isAddComposerManuallyOpen = false;
  if (els.newStepTitleInput) els.newStepTitleInput.value = "";
  if (els.newStepPromptInput) els.newStepPromptInput.value = "";
  selectedTabId = tabId ? Number(tabId) : null;
  if (!selectedTabId) {
    renderQueueCards();
    renderRuntime({ status: "IDLE", detail: "Open https://chatgpt.com to run Autopilot." });
    return;
  }

  const res = await chrome.runtime
    .sendMessage({
      type: "GET_TAB_SESSION",
      tabId: selectedTabId
    })
    .catch(() => null);

  if (res?.globalPrefs) {
    applyGlobalPrefsToUI(res.globalPrefs);
  }
  if (res?.ok && res.session) {
    const sessIsEmptyIdle =
      (res.session.runtime?.status || "IDLE") === "IDLE" &&
      (!Array.isArray(res.session.queueItems) || res.session.queueItems.length === 0) &&
      !String(res.session.config?.loopPrompt || "").trim();

    if (
      carryPreparedWork &&
      sessIsEmptyIdle &&
      (preparedItemsSnapshot.length > 0 || preparedLoopPrompt.trim().length > 0)
    ) {
      queueItems = preparedItemsSnapshot;
      if (preparedLoopPrompt.trim().length > 0) {
        els.loopInput.value = preparedLoopPrompt;
      }
      await persistSessionDataImmediate(selectedTabId, true);
      renderQueueCards();
      renderRuntime(res.session.runtime || { status: "IDLE" });
      return;
    }

    applySessionToUI(res.session, true);
  }
}

async function refreshTabList() {
  const res = await chrome.runtime
    .sendMessage({
      type: "LIST_CHAT_TABS",
      currentWindowId
    })
    .catch(() => null);

  if (!res?.ok) return;
  if (res.globalPrefs) {
    applyGlobalPrefsToUI(res.globalPrefs);
  }

  knownTabs = res.tabs || [];
  const prevTabId = selectedTabId;
  const nextTabId = resolveAutomaticTargetTabId(knownTabs, res.recommendedTabId);
  const selectionChanged = nextTabId !== prevTabId;

  if (selectionChanged && prevTabId !== null) {
    await flushPendingSaves();
  }

  const carryFromNoTab =
    prevTabId === null &&
    nextTabId !== null &&
    (getEffectiveEnabledStepCount() > 0 || Boolean(els.loopInput.value.trim()));
  if (carryFromNoTab) {
    commitLocalUiDrafts({ includeBulk: true, render: false });
  }

  selectedTabId = nextTabId;

  if (selectedTabId === null) {
    if (selectionChanged) {
      applySessionToUI(
        {
          config: res.defaultConfig,
          queueItems: [],
          runtime: {
            status: "IDLE",
            detail: "No open chatgpt.com tab."
          }
        },
        true
      );
    }
  } else if (selectionChanged) {
    await selectAndHydrateTab(selectedTabId, carryFromNoTab);
  }
}

const PURE_TRANSPORT_COMMANDS = new Set([
  "PAUSE",
  "PAUSE_AFTER_TURN",
  "PAUSE_NOW",
  "CANCEL_GRACEFUL_PAUSE",
  "STOP",
  "RESET_HUD_POS"
]);

async function dispatchCommandToTab(command, extra = {}) {
  if (!selectedTabId) {
    showBanner("Open https://chatgpt.com in a tab first.", true);
    return null;
  }

  const { includeQueue: explicitIncludeQueue, ...restExtra } = extra;
  const isPureTransport = PURE_TRANSPORT_COMMANDS.has(command);
  const shouldIncludeQueue =
    typeof explicitIncludeQueue === "boolean" ? explicitIncludeQueue : !isPureTransport;

  if (shouldIncludeQueue && queueEditorView === "bulk") {
    queueItems = reconcileBulkPromptsToItems(els.bulkQueueInput.value, queueItems);
  }

  const msgPayload = {
    type: "DISPATCH_TAB_COMMAND",
    tabId: selectedTabId,
    command,
    config: gatherConfig(),
    ...restExtra
  };
  if (shouldIncludeQueue) {
    msgPayload.queueItems = queueItems;
  }

  const res = await chrome.runtime
    .sendMessage(msgPayload)
    .catch((err) => ({ ok: false, error: err?.message || String(err) }));

  if (!res?.ok) {
    showBanner(res?.error || "Failed to communicate with selected tab.", true);
    return null;
  }
  if (res.session) {
    applySessionToUI(res.session, true);
  }
  return res;
}

// --- Event Listeners ---

// Synchronous Chrome Side Panel user-gesture handler (ZERO await before sidePanel.open!)
bindEvent(els.openSidePanelBtn, "click", () => {
  if (chrome.sidePanel?.open && currentWindowId !== null) {
    chrome.sidePanel
      .open({ windowId: currentWindowId })
      .then(async () => {
        await flushPendingSaves();
        window.close();
      })
      .catch((err) => {
        showBanner("Could not open Side Panel: " + (err?.message || String(err)), true);
      });
  } else {
    showBanner("Open Chrome's top-right Side Panel icon and choose Project Autopilot.", false);
  }
});

// Slide-Over Settings View & Popover Menu Navigation
bindEvent(els.openSettingsBtn, "click", () => {
  if (isSettingsOpen) {
    closeSettingsView(false);
  } else {
    openSettingsView();
  }
});

bindEvent(els.closeSettingsBtn, "click", () => {
  closeSettingsView(true);
});

bindEvent(els.openOverflowBtn, "click", (e) => {
  e.stopPropagation();
  toggleOverflowMenu(e.detail === 0);
});

bindEvent(els.openOverflowBtn, "keydown", (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    openOverflowMenu(true);
  }
});

bindEvent(els.queueCardsList, "scroll",
  () => {
    if (activeCardMenuStepId) closeCardActionMenu(false);
  },
  { passive: true }
);

document.addEventListener("pointerdown", (e) => {
  const target = e.target;
  if (
    isOverflowOpen &&
    target &&
    !els.overflowMenu.contains(target) &&
    !els.openOverflowBtn.contains(target)
  ) {
    closeOverflowMenu(false);
  }
  if (
    activeCardMenuStepId &&
    target &&
    !els.cardActionMenu.contains(target) &&
    (!activeCardMenuTriggerBtn || !activeCardMenuTriggerBtn.contains(target))
  ) {
    closeCardActionMenu(false);
  }
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (activeCardMenuStepId) {
      e.preventDefault();
      closeCardActionMenu(true);
      return;
    }
    if (isOverflowOpen) {
      e.preventDefault();
      closeOverflowMenu(true);
      return;
    }
    if (isSettingsOpen) {
      e.preventDefault();
      closeSettingsView(true);
      return;
    }
    if (
      isAddComposerManuallyOpen &&
      queueItems.length > 0 &&
      els.addStepComposer.contains(document.activeElement)
    ) {
      e.preventDefault();
      isAddComposerManuallyOpen = false;
      syncAddStepComposerState();
      updateQueueTabCounter();
      renderRuntime(lastRuntime);
      els.showAddStepBtn.focus();
    }
    return;
  }

  if (e.key === "Tab") {
    if (activeCardMenuStepId) closeCardActionMenu(false);
    if (isOverflowOpen) closeOverflowMenu(false);
    return;
  }

  const activeMenuEl = activeCardMenuStepId
    ? els.cardActionMenu
    : isOverflowOpen
      ? els.overflowMenu
      : null;

  if (
    activeMenuEl &&
    (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End")
  ) {
    const items = Array.from(activeMenuEl.querySelectorAll(".menu-item:not(:disabled)"));
    if (!items.length) return;
    e.preventDefault();
    if (e.key === "Home") {
      items[0].focus();
      return;
    }
    if (e.key === "End") {
      items[items.length - 1].focus();
      return;
    }
    const curIdx = items.indexOf(document.activeElement);
    const nextIdx =
      e.key === "ArrowDown"
        ? (curIdx + 1) % items.length
        : (curIdx - 1 + items.length) % items.length;
    items[nextIdx].focus();
  }
});

// Per-Card `⋯` Popover Menu Action Handlers
bindEvent(els.cardMenuRunHereBtn, "click", async () => {
  const stepId = activeCardMenuStepId;
  closeCardActionMenu(false);
  if (stepId) await runFromStep(stepId);
});

bindEvent(els.cardMenuRetryBtn, "click", async () => {
  const stepId = activeCardMenuStepId;
  closeCardActionMenu(false);
  if (stepId) await retrySingleStep(stepId);
});

bindEvent(els.cardMenuMuteBtn, "click", async () => {
  const stepId = activeCardMenuStepId;
  closeCardActionMenu(false);
  const item = queueItems.find((i) => i.id === stepId);
  if (!item) return;
  item.enabled = item.enabled === false;
  renderQueueCards();
  renderRuntime(lastRuntime);
  await persistSessionDataImmediate(selectedTabId, true);
});

bindEvent(els.cardMenuUpBtn, "click", async () => {
  const stepId = activeCardMenuStepId;
  closeCardActionMenu(false);
  const idx = queueItems.findIndex((i) => i.id === stepId);
  if (idx > 0) await moveQueueStep(idx, idx - 1);
});

bindEvent(els.cardMenuDownBtn, "click", async () => {
  const stepId = activeCardMenuStepId;
  closeCardActionMenu(false);
  const idx = queueItems.findIndex((i) => i.id === stepId);
  if (idx !== -1 && idx < queueItems.length - 1) await moveQueueStep(idx, idx + 1);
});

bindEvent(els.cardMenuDupBtn, "click", async () => {
  const stepId = activeCardMenuStepId;
  closeCardActionMenu(false);
  const idx = queueItems.findIndex((i) => i.id === stepId);
  if (idx !== -1) await duplicateStep(idx);
});

bindEvent(els.cardMenuDelBtn, "click", async () => {
  const stepId = activeCardMenuStepId;
  closeCardActionMenu(false);
  const idx = queueItems.findIndex((i) => i.id === stepId);
  if (idx !== -1) await deleteStep(idx);
});

// Mode & Bulk Editor Listeners
bindEvent(els.tabQueue, "click", () => {
  setModeUI("queue");
  persistSessionDataImmediate(selectedTabId, false);
});

bindEvent(els.tabLoop, "click", () => {
  setModeUI("loop");
  persistSessionDataImmediate(selectedTabId, false);
});

bindEvent(els.toggleBulkViewBtn, "click", () => {
  setQueueViewUI(queueEditorView === "bulk" ? "cards" : "bulk");
});

bindEvent(els.bulkQueueInput, "input", () => {
  updateBulkCountLabel();
  if ((lastRuntime.status || "IDLE") === "IDLE") {
    renderRuntime(lastRuntime);
  }
});

bindEvent(els.applyBulkBtn, "click", async () => {
  queueItems = reconcileBulkPromptsToItems(els.bulkQueueInput.value, queueItems);
  await persistSessionDataImmediate(selectedTabId, true);
  setQueueViewUI("cards");
  showBanner(`Synced ${queueItems.length} step(s) to queue.`);
});

// Auto-Open Empty / Live Add-Step Composer
bindEvent(els.showAddStepBtn, "click", () => {
  isAddComposerManuallyOpen = true;
  syncAddStepComposerState();
  els.newStepPromptInput.focus();
});

bindEvent(els.cancelAddStepBtn, "click", () => {
  isAddComposerManuallyOpen = false;
  els.newStepTitleInput.value = "";
  els.newStepPromptInput.value = "";
  syncAddStepComposerState();
  updateQueueTabCounter();
  renderRuntime(lastRuntime);
});

bindEvent(els.confirmAddStepBtn, "click", async () => {
  const prompt = els.newStepPromptInput.value.trim();
  if (!prompt) {
    showBanner("Write a prompt for this step first.", true);
    els.newStepPromptInput.focus();
    return;
  }
  commitLocalUiDrafts({ includeBulk: false, render: true });
  els.queueCardsList.scrollTop = els.queueCardsList.scrollHeight;
  await persistSessionDataImmediate(selectedTabId, true);
});

bindEvent(els.newStepPromptInput, "input", () => {
  updateQueueTabCounter();
  const st = lastRuntime.status || "IDLE";
  if (st === "IDLE" || st === "PAUSED" || st === "ERROR") {
    renderRuntime(lastRuntime);
  }
});

bindEvent(els.newStepPromptInput, "keydown", (ev) => {
  if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") {
    ev.preventDefault();
    els.confirmAddStepBtn.click();
  }
});

// Overflow Menu Batch Queue Actions
bindEvent(els.resetStatusesBtn, "click", async () => {
  closeOverflowMenu(false);
  let resetCount = 0;
  for (const item of queueItems) {
    const isActivelyInFlight =
      ACTIVE_STATUSES.includes(lastRuntime.status) &&
      lastRuntime.status !== "COOLDOWN" &&
      lastRuntime.activeStepId === item.id;
    if (!isActivelyInFlight && item.status !== "pending") {
      item.status = "pending";
      item.attempts = 0;
      item.durationMs = 0;
      item.error = null;
      resetCount++;
    }
  }
  renderQueueCards();
  renderRuntime(lastRuntime);
  await persistSessionDataImmediate(selectedTabId, true, { allowStatusReset: true });
  showBanner(`Reset ${resetCount} step(s) back to pending.`);
});

bindEvent(els.clearDoneBtn, "click", async () => {
  closeOverflowMenu(false);
  const before = queueItems.length;
  queueItems = queueItems.filter(
    (item) => item.status !== "completed" && item.status !== "skipped"
  );
  const removed = before - queueItems.length;
  if (queueEditorView === "bulk") {
    els.bulkQueueInput.value = serializeItemsToBulkText(queueItems);
    updateBulkCountLabel();
  }
  renderQueueCards();
  renderRuntime(lastRuntime);
  await persistSessionDataImmediate(selectedTabId, true);
  showBanner(`Cleared ${removed} completed/skipped step(s).`);
});

bindEvent(els.clearAllStepsBtn, "click", async (e) => {
  e.stopPropagation();
  commitLocalUiDrafts({ includeBulk: true, render: true });
  const removableCount = queueItems.filter((item) => {
    const isActivelyInFlight =
      ACTIVE_STATUSES.includes(lastRuntime.status) &&
      lastRuntime.status !== "COOLDOWN" &&
      lastRuntime.activeStepId === item.id;
    return !isActivelyInFlight;
  }).length;

  if (removableCount === 0) {
    closeOverflowMenu(false);
    showBanner("No removable steps to clear right now.");
    return;
  }

  if (!clearAllConfirmArmed) {
    clearAllConfirmArmed = true;
    els.clearAllStepsBtn.classList.add("confirm-warn-item");
    els.clearAllStepsBtn.innerHTML = `<span>Confirm Clear All (${removableCount})?</span>`;
    if (clearAllConfirmTimer) clearTimeout(clearAllConfirmTimer);
    clearAllConfirmTimer = setTimeout(() => {
      disarmClearAllConfirm();
    }, 3500);
    return;
  }

  queueItems = queueItems.filter((item) => {
    const isActivelyInFlight =
      ACTIVE_STATUSES.includes(lastRuntime.status) &&
      lastRuntime.status !== "COOLDOWN" &&
      lastRuntime.activeStepId === item.id;
    return isActivelyInFlight;
  });
  editingStepId = null;
  isAddComposerManuallyOpen = false;
  if (queueEditorView === "bulk") {
    els.bulkQueueInput.value = serializeItemsToBulkText(queueItems);
    updateBulkCountLabel();
  }
  closeOverflowMenu(false);
  renderQueueCards();
  renderRuntime(lastRuntime);
  await persistSessionDataImmediate(selectedTabId, true);
  showBanner(`Cleared ${removableCount} step(s) from queue.`);
});

// Import / Export (.txt, .md, .json)
bindEvent(els.importBtn, "click", () => {
  closeOverflowMenu(false);
  els.importFileInput.value = "";
  els.importFileInput.click();
});

bindEvent(els.importFileInput, "change", async () => {
  const file = els.importFileInput.files?.[0];
  if (!file) return;
  try {
    const raw = await file.text();
    let importedItems = [];

    if (file.name.toLowerCase().endsWith(".json")) {
      const parsed = JSON.parse(raw);
      const arr = Array.isArray(parsed) ? parsed : parsed?.items || parsed?.queueItems || [];
      importedItems = arr
        .map((it, idx) => ({
          id: makeId(),
          title: String(it?.title || "").trim() || deriveStepTitle(it?.prompt, idx + 1),
          prompt: String(it?.prompt || "").trim(),
          enabled: it?.enabled !== false,
          status: "pending",
          attempts: 0,
          startedAt: null,
          durationMs: 0,
          error: null
        }))
        .filter((it) => it.prompt.length > 0);
    } else {
      const blocks = parseQueueStepsFenceAware(raw);
      importedItems = blocks.map((prompt, idx) => ({
        id: makeId(),
        title: deriveStepTitle(prompt, idx + 1),
        prompt,
        enabled: true,
        status: "pending",
        attempts: 0,
        startedAt: null,
        durationMs: 0,
        error: null
      }));
    }

    if (importedItems.length === 0) {
      showBanner("No valid prompts found in selected file.", true);
      return;
    }

    queueItems = importedItems;
    editingStepId = null;
    isAddComposerManuallyOpen = false;
    if (queueEditorView === "bulk") {
      els.bulkQueueInput.value = serializeItemsToBulkText(queueItems);
      updateBulkCountLabel();
    }
    renderQueueCards();
    renderRuntime(lastRuntime);
    await persistSessionDataImmediate(selectedTabId, true);
    showBanner(`Imported ${queueItems.length} step(s) from "${file.name}".`);
  } catch (_err) {
    showBanner("Failed to parse file. Ensure valid .txt, .md, or .json format.", true);
  }
});

function triggerDownload(filename, content, mime = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

bindEvent(els.exportTxtBtn, "click", async () => {
  closeOverflowMenu(false);
  if (commitLocalUiDrafts({ includeBulk: true, render: true })) {
    await persistSessionDataImmediate(selectedTabId, true);
  }
  const items = queueItems;
  const txt = serializeItemsToBulkText(items);
  if (!txt) {
    showBanner("Queue is empty — nothing to export.", true);
    return;
  }
  triggerDownload("chatgpt-project-queue.txt", txt + "\n");
});

bindEvent(els.exportJsonBtn, "click", async () => {
  closeOverflowMenu(false);
  if (commitLocalUiDrafts({ includeBulk: true, render: true })) {
    await persistSessionDataImmediate(selectedTabId, true);
  }
  const items = queueItems;
  if (!items.length) {
    showBanner("Queue is empty — nothing to export.", true);
    return;
  }
  const cleanExport = {
    exportedAt: new Date().toISOString(),
    version: "10.0.9",
    items: items.map((it) => ({
      title: it.title,
      prompt: it.prompt,
      enabled: it.enabled !== false
    }))
  };
  triggerDownload(
    "chatgpt-project-queue.json",
    JSON.stringify(cleanExport, null, 2) + "\n",
    "application/json;charset=utf-8"
  );
});

// Two-way synchronized Stop Keyword between Auto-Loop and Settings View
bindEvent(els.stopPhraseInput, "input", () => {
  if (els.settingsStopPhraseInput) {
    els.settingsStopPhraseInput.value = els.stopPhraseInput.value;
  }
  persistConfigDebounced();
});
bindEvent(els.stopPhraseInput, "change", () => {
  if (els.settingsStopPhraseInput) {
    els.settingsStopPhraseInput.value = els.stopPhraseInput.value;
  }
  persistSessionDataImmediate(selectedTabId, false);
});

bindEvent(els.settingsStopPhraseInput, "input", () => {
  els.stopPhraseInput.value = els.settingsStopPhraseInput.value;
  persistConfigDebounced();
});
bindEvent(els.settingsStopPhraseInput, "change", () => {
  els.stopPhraseInput.value = els.settingsStopPhraseInput.value;
  persistSessionDataImmediate(selectedTabId, false);
});

// Loop & Numeric Timing Settings Inputs
[
  els.loopInput,
  els.maxLoopsInput,
  els.delayInput,
  els.maxWaitInput
].forEach((input) => {
  if (!input) return;
  bindEvent(input, "input", () => {
    if ((lastRuntime.status || "IDLE") === "IDLE") {
      renderRuntime(lastRuntime);
    }
    persistConfigDebounced();
  });
  bindEvent(input, "change", () => {
    els.maxLoopsInput.value = clampInt(els.maxLoopsInput.value, 1, 100, 8);
    els.delayInput.value = clampInt(els.delayInput.value, 1, 300, 4);
    els.maxWaitInput.value = clampInt(els.maxWaitInput.value, 0, 720, 90);
    if ((lastRuntime.status || "IDLE") === "IDLE") {
      renderRuntime(lastRuntime);
    }
    persistSessionDataImmediate(selectedTabId, false);
  });
});

[
  els.sendImmediateCheck,
  els.autoContinueCheck,
  els.pauseModelFallbackCheck,
  els.showHudCheck
].forEach((ctrl) => {
  bindEvent(ctrl, "change", () => {
    persistSessionDataImmediate(selectedTabId, false);
  });
});

// Exportable Run Reports (.md & .json) + Keyboard Shortcuts Inspector
function buildRunSummaryPayload() {
  const items =
    queueEditorView === "bulk"
      ? reconcileBulkPromptsToItems(els.bulkQueueInput.value, queueItems)
      : queueItems;
  const completedCount = items.filter((i) => i.status === "completed").length;
  const failedCount = items.filter((i) => i.status === "failed").length;
  const skippedCount = items.filter((i) => i.status === "skipped").length;
  const pendingCount = items.filter((i) => i.enabled !== false && i.status === "pending").length;
  const totalStepDurationMs = items.reduce((acc, it) => acc + (Number(it.durationMs) || 0), 0);

  return {
    exportedAt: new Date().toISOString(),
    extensionVersion: "10.0.9",
    tabTitle: currentSessionMeta.tabTitle || "ChatGPT",
    conversationUrl: currentSessionMeta.url || "",
    mode: currentMode,
    activeModel: lastRuntime.currentModelLabel || lastRuntime.initialModelLabel || "Default",
    runtimeStatus: lastRuntime.status || "IDLE",
    summary: {
      totalSteps: items.length,
      completedCount,
      failedCount,
      skippedCount,
      pendingCount,
      totalStepDurationMs,
      totalStepDurationFormatted: formatDurationShort(totalStepDurationMs) || "0s"
    },
    steps: items.map((it, idx) => ({
      index: idx + 1,
      id: it.id,
      title: it.title,
      enabled: it.enabled !== false,
      status: it.status || "pending",
      attempts: it.attempts || 0,
      durationMs: it.durationMs || 0,
      durationFormatted: formatDurationShort(it.durationMs) || "0s",
      error: it.error || null
    })),
    events: runLog || []
  };
}

function handleExportMarkdownReport() {
  closeOverflowMenu(false);
  const data = buildRunSummaryPayload();
  const lines = [
    `# ChatGPT Project Autopilot — Execution Report`,
    ``,
    `- **Conversation:** ${data.tabTitle}`,
    data.conversationUrl ? `- **URL:** ${data.conversationUrl}` : null,
    `- **Exported At:** ${data.exportedAt}`,
    `- **Status:** ${data.runtimeStatus} | **Model:** ${data.activeModel}`,
    `- **Summary:** ${data.summary.completedCount} completed, ${data.summary.failedCount} failed, ${data.summary.skippedCount} skipped, ${data.summary.pendingCount} pending (${data.summary.totalStepDurationFormatted} total)`,
    ``,
    `## Queue Steps`,
    ``,
    `| # | Step Title | Status | Attempts | Duration | Notes |`,
    `| :- | :--- | :--- | :-: | :-: | :--- |`
  ].filter((l) => l !== null);

  for (const s of data.steps) {
    const safeTitle = String(s.title || "").replace(/\|/g, "\\|");
    const safeErr = s.error ? String(s.error).replace(/\|/g, "\\|") : "";
    const stLabel = s.enabled ? s.status.toUpperCase() : "MUTED";
    lines.push(
      `| ${s.index} | ${safeTitle} | ${stLabel} | ${s.attempts} | ${s.durationFormatted} | ${safeErr} |`
    );
  }

  lines.push(``, `## Chronological Event Log (${data.events.length})`, ``);
  if (data.events.length === 0) {
    lines.push(`_No execution events recorded in this tab session yet._`);
  } else {
    for (const ev of data.events) {
      const timeStr = (ev.iso || "").replace("T", " ").replace(/\.\d+Z$/, " UTC");
      const stepTag = ev.stepNumber ? ` [Step ${ev.stepNumber}]` : "";
      const modelTag = ev.model ? ` (${ev.model})` : "";
      lines.push(`- \`${timeStr}\` **${ev.event}**${stepTag}${modelTag} — ${ev.detail || ""}`);
    }
  }

  triggerDownload(
    "chatgpt-autopilot-run-report.md",
    lines.join("\n") + "\n",
    "text/markdown;charset=utf-8"
  );
  showBanner("Exported Markdown execution report (.md).");
}

bindEvent(els.exportLogJsonBtn, "click", () => {
  closeOverflowMenu(false);
  const payload = buildRunSummaryPayload();
  triggerDownload(
    "chatgpt-autopilot-run-log.json",
    JSON.stringify(payload, null, 2) + "\n",
    "application/json;charset=utf-8"
  );
  showBanner("Exported structured execution report (.json).");
});

bindEvent(els.exportLogMdBtn, "click", handleExportMarkdownReport);
bindEvent(els.quickReportMdBtn, "click", handleExportMarkdownReport);

bindEvent(els.customizeShortcutsBtn, "click", () => {
  chrome.tabs.create({ url: "chrome://extensions/shortcuts" }).catch(() => {});
});

async function refreshKeyboardShortcutsLabel() {
  if (!chrome.commands?.getAll) return;
  try {
    const cmds = await chrome.commands.getAll();
    const playCmd = cmds.find((c) => c.name === "toggle-play-pause");
    const nextCmd = cmds.find((c) => c.name === "skip-or-send-now");
    const panelCmd = cmds.find((c) => c.name === "open-side-panel");
    const parts = [];
    if (playCmd?.shortcut) parts.push(`${playCmd.shortcut} Play/Pause`);
    if (nextCmd?.shortcut) parts.push(`${nextCmd.shortcut} Next`);
    if (panelCmd?.shortcut) parts.push(`${panelCmd.shortcut} Panel`);
    els.shortcutsSummaryText.textContent =
      parts.length > 0
        ? `Keys: ${parts.join(" · ")}`
        : "No shortcuts bound — click Shortcuts ↗ to assign";
  } catch (_e) {}
}

bindEvent(els.passiveTabIndicatorCheck, "change", async () => {
  const enabled = els.passiveTabIndicatorCheck.checked;
  globalPrefs.passiveTabIndicator = enabled;
  updateSettingsSummaryText();
  renderRuntime(lastRuntime);

  const res = await chrome.runtime
    .sendMessage({
      type: "UPDATE_GLOBAL_PREFS",
      globalPrefs: { passiveTabIndicator: enabled },
      sourceViewId: VIEW_ID
    })
    .catch(() => null);

  if (res?.ok) {
    const feedbackMsg = enabled
      ? "Passive tab icon & title badge enabled across all ChatGPT tabs."
      : "Passive tab icon & title badge turned off — native tab icons restored.";
    if (isSettingsOpen) showSettingsFeedback(feedbackMsg);
    else showBanner(feedbackMsg);
  }
});

bindEvent(els.resetHudBtn, "click", async () => {
  els.showHudCheck.checked = true;
  await persistSessionDataImmediate(selectedTabId, false);
  const res = await dispatchCommandToTab("RESET_HUD_POS");
  if (res?.ok && isSettingsOpen) {
    showSettingsFeedback("Re-centered the floating micro-pill on this ChatGPT tab.");
  }
});

// Contextual Footer Transport Controls
async function validateQueueBeforeStart() {
  await commitPendingUiDrafts(selectedTabId, true);
  const cfg = gatherConfig();
  const enabledSteps = queueItems.filter((i) => i.enabled !== false && i.prompt.trim());

  if (cfg.mode === "queue" && enabledSteps.length === 0) {
    showBanner("Add or enable at least one step in Queue before starting.", true);
    return false;
  }
  if (cfg.mode === "loop" && !cfg.loopPrompt.trim()) {
    showBanner("Enter a Recurring Prompt before starting Auto-Loop.", true);
    return false;
  }
  return true;
}

bindEvent(els.primaryActionBtn, "click", async () => {
  disarmRestartConfirm();
  if (!selectedTabId) {
    commitLocalUiDrafts({ includeBulk: true, render: true });
    const hasPreparedWork =
      queueItems.length > 0 || Boolean(els.loopInput.value.trim());
    const createdTab = await chrome.tabs
      .create({ url: "https://chatgpt.com/" })
      .catch(() => null);
    if (createdTab?.id && hasPreparedWork) {
      await persistSessionDataImmediate(createdTab.id, true);
    }
    if (!IS_SIDEPANEL) {
      window.close();
      return;
    }
    if (createdTab?.id) {
      selectedTabId = createdTab.id;
      await selectAndHydrateTab(selectedTabId, false);
    }
    return;
  }
  const status = lastRuntime.status || "IDLE";
  const isPaused = status === "PAUSED" || status === "ERROR";
  const isGracefulPausing =
    status === "PAUSING_AFTER_TURN" ||
    Boolean(status === "CONTINUING_REPLY" && lastRuntime.continueReturnToGracefulPause) ||
    Boolean(lastRuntime.pauseRequested && lastRuntime.pauseRequestedMode === "after_turn");
  const isRunning = ACTIVE_STATUSES.includes(status);

  if (isPaused) {
    const hadDraftEdits = await commitPendingUiDrafts(selectedTabId, false);
    await dispatchCommandToTab("RESUME", { includeQueue: hadDraftEdits });
    return;
  }

  if (isGracefulPausing) {
    await dispatchCommandToTab("CANCEL_GRACEFUL_PAUSE");
    return;
  }

  if (isRunning) {
    const isStreamingTurn =
      ["SENDING", "WAITING_START", "STREAMING", "CONTINUING_REPLY"].includes(status) &&
      !lastRuntime.manualKickoffAwaitingUser;
    await dispatchCommandToTab(isStreamingTurn ? "PAUSE_AFTER_TURN" : "PAUSE_NOW");
    return;
  }

  // IDLE or DONE -> Start / Run Again
  if (!(await validateQueueBeforeStart())) return;
  els.primaryActionBtn.disabled = true;
  els.primaryActionBtn.textContent = "Starting…";
  await dispatchCommandToTab(status === "DONE" ? "RESTART_QUEUE" : "START");
  renderRuntime(lastRuntime);
});

bindEvent(els.pauseNowBtn, "click", async () => {
  disarmRestartConfirm();
  await dispatchCommandToTab("PAUSE_NOW");
});

bindEvent(els.stopGenPauseBtn, "click", async () => {
  disarmRestartConfirm();
  await dispatchCommandToTab("PAUSE_NOW", { stopGeneration: true });
});

bindEvent(els.skipNextBtn, "click", async () => {
  disarmRestartConfirm();
  const hadDraftEdits = await commitPendingUiDrafts(selectedTabId, false);
  await dispatchCommandToTab("SKIP_NEXT", { includeQueue: hadDraftEdits });
});

bindEvent(els.restartBtn, "click", async () => {
  if (!(await validateQueueBeforeStart())) return;

  const hasCompletedSteps = queueItems.some((i) => i.status === "completed");
  const isRunning = ACTIVE_STATUSES.includes(lastRuntime.status);

  if ((hasCompletedSteps || isRunning) && !restartConfirmArmed) {
    restartConfirmArmed = true;
    els.restartBtn.classList.add("confirm-warn");
    els.restartBtn.textContent = "Confirm ↺?";
    showBanner("Click 'Confirm ↺?' within 3.5s to reset completed steps and restart from Step 1.");
    if (restartConfirmTimer) clearTimeout(restartConfirmTimer);
    restartConfirmTimer = setTimeout(() => {
      disarmRestartConfirm();
    }, 3500);
    return;
  }

  disarmRestartConfirm();
  els.restartBtn.disabled = true;
  await dispatchCommandToTab("RESTART_QUEUE");
  els.restartBtn.disabled = false;
});

bindEvent(els.stopBtn, "click", async () => {
  disarmRestartConfirm();
  await dispatchCommandToTab("STOP");
});

// --- Pure Event-Driven Live Sync ---

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg?.type) return;

  if (msg.type === "TAB_SESSION_UPDATED") {
    const idx = knownTabs.findIndex((t) => t.tabId === msg.tabId);
    if (idx !== -1 && msg.session?.runtime) {
      knownTabs[idx] = {
        ...knownTabs[idx],
        title: msg.session.tabTitle || knownTabs[idx].title,
        status: msg.session.runtime.status,
        passiveState: msg.session.runtime.passiveState || "PASSIVE_IDLE",
        passiveDetail: msg.session.runtime.passiveDetail || "",
        displayStep: msg.session.runtime.displayStep,
        totalSteps: msg.session.runtime.totalSteps,
        detail: msg.session.runtime.detail
      };
    }

    if (msg.tabId === selectedTabId && msg.session) {
      if (msg.sourceViewId && msg.sourceViewId === VIEW_ID) {
        if (Array.isArray(msg.session.runLog)) runLog = msg.session.runLog;
        if (msg.session.runtime) renderRuntime(msg.session.runtime);
        return;
      }

      if (Array.isArray(msg.session.runLog)) {
        runLog = msg.session.runLog;
      }
      if (msg.session.config) {
        els.showHudCheck.checked = msg.session.config.showHud !== false;
        els.pauseModelFallbackCheck.checked = msg.session.config.pauseOnModelFallback !== false;
        if (!isUserTypingInEditor() && typeof msg.session.config.stopPhrase === "string") {
          els.stopPhraseInput.value = msg.session.config.stopPhrase;
          els.settingsStopPhraseInput.value = msg.session.config.stopPhrase;
        }
      }
      if (Array.isArray(msg.session.queueItems)) {
        queueItems = msg.session.queueItems.map((it) => ({ ...it }));
        if (queueEditorView === "bulk" && !isUserTypingInEditor()) {
          els.bulkQueueInput.value = serializeItemsToBulkText(queueItems);
          updateBulkCountLabel();
        }
        if (editingStepId !== null || isUserTypingInEditor()) {
          refreshCardTelemetryWithoutRerender();
        } else {
          renderQueueCards();
        }
      }
      if (msg.session.runtime) {
        renderRuntime(msg.session.runtime);
      }
    }
    return;
  }

  if (msg.type === "GLOBAL_PREFS_UPDATED" && msg.globalPrefs) {
    applyGlobalPrefsToUI(msg.globalPrefs);
    if (msg.sourceViewId !== VIEW_ID) {
      renderRuntime(lastRuntime);
    }
    return;
  }

  if (msg.type === "BROWSER_TAB_ACTIVATED") {
    if (
      msg.isChatGpt &&
      (currentWindowId === null || msg.windowId === currentWindowId) &&
      msg.tabId !== selectedTabId
    ) {
      flushPendingSaves().then(async () => {
        selectedTabId = msg.tabId;
        await selectAndHydrateTab(selectedTabId);
      });
    } else if (!msg.isChatGpt && selectedTabId === null) {
      refreshTabList();
    }
    return;
  }

  if (msg.type === "TAB_LIST_CHANGED") {
    refreshTabList();
  }
});

// --- Boot Surface ---

(async () => {
  refreshKeyboardShortcutsLabel();

  try {
    const win = await chrome.windows.getCurrent();
    currentWindowId = win?.id ?? null;
  } catch (_e) {}

  let listRes = await chrome.runtime
    .sendMessage({
      type: "LIST_CHAT_TABS",
      currentWindowId
    })
    .catch(() => null);

  if (!listRes?.ok) {
    await new Promise((r) => setTimeout(r, 150));
    listRes = await chrome.runtime
      .sendMessage({
        type: "LIST_CHAT_TABS",
        currentWindowId
      })
      .catch(() => null);
  }

  if (!listRes?.ok) {
    showBanner("Extension background worker initializing. Re-open in a moment.", true);
    return;
  }

  if (listRes.globalPrefs) {
    applyGlobalPrefsToUI(listRes.globalPrefs);
  }
  knownTabs = listRes.tabs || [];
  selectedTabId = resolveAutomaticTargetTabId(knownTabs, listRes.recommendedTabId);

  if (selectedTabId) {
    await selectAndHydrateTab(selectedTabId);
  } else {
    applySessionToUI(
      {
        config: listRes.defaultConfig,
        queueItems: [],
        runtime: {
          status: "IDLE",
          detail: "No open chatgpt.com tab."
        }
      },
      true
    );
  }
})();
