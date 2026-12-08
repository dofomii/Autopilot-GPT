(() => {
  "use strict";

  const SCRIPT_VERSION = "10.0.9";

  if (typeof window.__cgptAutopilotCleanup === "function") {
    try {
      window.__cgptAutopilotCleanup();
    } catch (_e) {}
  }
  document
    .querySelectorAll('[id^="cgpt-autopilot-hud"], #cgpt-autopilot-host')
    .forEach((stale) => {
      try {
        stale.remove();
      } catch (_e) {}
    });

  const DEFAULT_CONFIG = {
    mode: "queue",
    loopPrompt: "",
    maxLoops: 8,
    stopPhrase: "",
    delaySeconds: 4,
    maxWaitMinutes: 90,
    sendImmediatelyIfIdle: true,
    autoContinueTruncated: true,
    pauseOnModelFallback: true,
    showHud: true
  };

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
  const MAX_AUTO_CONTINUES_PER_STEP = 5;
  const MAX_RATE_LIMIT_RETRIES_PER_STEP = 3;
  const RATE_LIMIT_DEFAULT_MS = 60000;
  const CONTINUE_STREAM_START_TIMEOUT_MS = 15000;
  const STOP_PHRASE_PROSE_TAIL_CHARS = 400;
  const FENCE_CONTINUE_PROMPT =
    "Continue from the exact line where you stopped without repeating any prior code or explanation. Close any open code block cleanly when finished.";
  const SLOT_RETRY_INTERVAL_MS = 5000;
  const STUCK_STOP_QUIET_MS = 10000;
  const PASSIVE_OBSERVER_THROTTLE_MS = 400;
  const PASSIVE_HYDRATION_GUARD_MS = 3000;
  const PASSIVE_MAX_IDLE_SAFETY_MS = 180 * 60 * 1000;

  let queueItems = [];
  let queueRevision = 0;
  const pendingStepPatches = new Map();
  const pendingLogEntries = [];

  let passiveWatcherEnabled = true;
  let passiveObserver = null;
  let passiveObserverTimer = null;
  let passiveLastEvalAt = 0;
  let passiveAutoClearTimer = null;

  const passiveTracker = {
    status: "PASSIVE_IDLE", // PASSIVE_IDLE | PASSIVE_WORKING | PASSIVE_DONE | PASSIVE_ERROR
    anchor: null,
    preSubmitAnchor: null,
    alertSet: new WeakSet(),
    boundPathname: window.location.pathname,
    boundConvUuid: null,
    routeHydratingUntil: Date.now() + PASSIVE_HYDRATION_GUARD_MS,
    startedAt: 0,
    lastDomChangeTime: Date.now(),
    lastSignature: "",
    lastElapsedSyncSec: -1,
    lastSubmitIntentAt: 0,
    lastManualStopAt: 0,
    sawGenerating: false,
    autopilotWasActive: false
  };

  let runtime = {
    status: "IDLE",
    detail: "Ready on chatgpt.com",
    passiveState: "PASSIVE_IDLE",
    passiveDetail: "",
    passiveCompletedAt: 0,
    passiveElapsedMs: 0,
    activeStepId: null,
    currentIndex: 0,
    displayStep: 1,
    totalSteps: 0,
    stepSent: false,
    stepCredited: false,
    pauseRequested: false,
    pauseRequestedMode: null,
    pauseStopGeneration: false,
    pausedFromStatus: null,
    pausedCooldownMs: 0,
    pausedBackoffMs: 0,
    pausedStoppedGeneration: false,
    manualKickoffAwaitingUser: false,
    autoContinueCount: 0,
    preContinueAssistantLen: 0,
    continueStartedAt: 0,
    continueReturnToGracefulPause: false,
    lastContinueClickedLen: -1,
    lastFenceContinueHash: "",
    pendingContinuationPrompt: null,
    rateLimitRetryCount: 0,
    rateLimitRetryAt: 0,
    lastRateLimitRenderSec: -1,
    initialModelLabel: "",
    currentModelLabel: "",
    lastCapResetHint: "",
    quotaWarningNote: "",
    runStartedAt: 0,
    cooldownRemaining: 0,
    cooldownEndTime: 0,
    slotRetryAt: 0,
    boundConvUuid: null,
    stepInitialStartTime: 0,
    stepStartTime: 0,
    waitStartTime: 0,
    lastDomChangeTime: Date.now(),
    lastElapsedRenderSec: -1,
    lastSlotRenderSec: -1,
    lastSignature: "",
    sawGenerating: false,
    sentCompact: ""
  };

  let turnAnchor = null;
  let pauseSnapshot = null;
  let baselineAlertSet = new WeakSet();
  let config = { ...DEFAULT_CONFIG };
  let hudState = {
    minimized: false,
    pos: null
  };

  let runToken = 0;
  let inCriticalSendWindow = false;
  let slotRetryInFlight = false;
  let tickTimer = null;
  let cooldownInterval = null;
  let keepAlivePort = null;
  let keepAliveOpenedAt = 0;
  let keepAliveReconnectTimer = null;
  let lastPortConnectAttempt = 0;
  let lastRawMainMutationAt = Date.now();
  const initialBootHydratingUntil = Date.now() + PASSIVE_HYDRATION_GUARD_MS;
  let pausedSettleObserverTimer = null;
  let destroyed = false;

  // --- Safe Extension Context Wrappers ---

  function isContextValid() {
    try {
      return Boolean(chrome?.runtime?.id);
    } catch (_e) {
      return false;
    }
  }

  function safeRuntimeSend(msg) {
    if (!isContextValid()) {
      teardownSelf();
      return Promise.resolve(null);
    }
    try {
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch (_e) {
      teardownSelf();
      return Promise.resolve(null);
    }
  }

  function formatDuration(ms) {
    const totalSec = Math.max(0, Math.floor(ms / 1000));
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
    if (mins > 0) return `${mins}m ${secs}s`;
    return `${secs}s`;
  }

  function shortTitle(str, maxLen = 24) {
    const clean = String(str || "").replace(/\s+/g, " ").trim();
    if (!clean) return "Step";
    return clean.length > maxLen ? clean.slice(0, maxLen - 1) + "…" : clean;
  }

  function fnv1aHash(str) {
    const s = String(str || "");
    if (!s) return "";
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return `${(h >>> 0).toString(16)}_${s.length}`;
  }

  // --- Stateful ID-Addressed Queue Helpers ---

  function getEnabledQueueItems() {
    return queueItems.filter(
      (item) => item && item.enabled !== false && String(item.prompt || "").trim().length > 0
    );
  }

  function getQueueItemById(id) {
    if (!id) return null;
    return queueItems.find((item) => item.id === id) || null;
  }

  function patchQueueItem(id, fields) {
    if (!id || !fields) return;
    const item = getQueueItemById(id);
    if (item) {
      Object.assign(item, fields);
    }
    const existing = pendingStepPatches.get(id) || { id };
    pendingStepPatches.set(id, { ...existing, ...fields });
  }

  function drainStepPatches() {
    if (pendingStepPatches.size === 0) return [];
    const list = Array.from(pendingStepPatches.values());
    pendingStepPatches.clear();
    return list;
  }

  function emitRunLog(event, extra = {}) {
    const activeItem =
      config.mode === "queue" && runtime.activeStepId
        ? getQueueItemById(runtime.activeStepId)
        : null;
    pendingLogEntries.push({
      ts: Date.now(),
      iso: new Date().toISOString(),
      event,
      stepNumber: extra.stepNumber ?? runtime.displayStep ?? null,
      stepTitle:
        extra.stepTitle ??
        (activeItem ? activeItem.title : config.mode === "loop" ? `Loop #${runtime.displayStep}` : ""),
      status: extra.status ?? runtime.status,
      durationMs: Math.max(0, Number(extra.durationMs) || 0),
      model: runtime.currentModelLabel || runtime.initialModelLabel || "",
      detail: extra.detail ?? runtime.detail ?? ""
    });
  }

  function drainLogEntries() {
    if (pendingLogEntries.length === 0) return [];
    return pendingLogEntries.splice(0, pendingLogEntries.length);
  }

  function recalculateQueueProgress() {
    if (config.mode !== "queue") {
      runtime.totalSteps = Math.max(1, Math.min(100, Number(config.maxLoops) || 8));
      runtime.displayStep = Math.min(
        Math.max(1, (runtime.currentIndex || 0) + 1),
        runtime.totalSteps
      );
      return;
    }

    const enabled = getEnabledQueueItems();
    runtime.totalSteps = enabled.length;
    if (enabled.length === 0) {
      runtime.currentIndex = 0;
      runtime.displayStep = 1;
      return;
    }

    if (runtime.activeStepId) {
      const activeIdx = enabled.findIndex((i) => i.id === runtime.activeStepId);
      if (activeIdx !== -1) {
        runtime.currentIndex = activeIdx;
        runtime.displayStep = activeIdx + 1;
        return;
      }
    }

    const nextPendingIdx = enabled.findIndex((i) => i.status === "pending");
    if (nextPendingIdx !== -1) {
      runtime.currentIndex = nextPendingIdx;
      runtime.displayStep = nextPendingIdx + 1;
      return;
    }

    runtime.currentIndex = Math.max(0, enabled.length - 1);
    runtime.displayStep = enabled.length;
  }

  function getNextPromptInfo() {
    if (config.mode === "queue") {
      const enabled = getEnabledQueueItems();
      runtime.totalSteps = enabled.length;
      const nextItem = enabled.find((i) => i.status === "pending");
      if (!nextItem) return null;
      const idx = enabled.findIndex((i) => i.id === nextItem.id);
      return {
        id: nextItem.id,
        title: nextItem.title || `Step ${idx + 1}`,
        prompt: String(nextItem.prompt || "").trim(),
        currentIndex: idx,
        displayStep: idx + 1
      };
    }

    runtime.totalSteps = Math.max(1, Math.min(100, Number(config.maxLoops) || 8));
    if (runtime.currentIndex >= runtime.totalSteps) return null;
    const lp = String(config.loopPrompt || "").trim();
    if (!lp) return null;
    return {
      id: null,
      title: `Iteration ${runtime.currentIndex + 1}`,
      prompt: lp,
      currentIndex: runtime.currentIndex,
      displayStep: runtime.currentIndex + 1
    };
  }

  function getActiveSlotPromptText() {
    if (runtime.pendingContinuationPrompt) {
      return String(runtime.pendingContinuationPrompt).trim();
    }
    if (config.mode === "queue" && runtime.activeStepId) {
      const item = getQueueItemById(runtime.activeStepId);
      if (item && item.enabled !== false && String(item.prompt || "").trim()) {
        return String(item.prompt).trim();
      }
      return null;
    }
    const next = getNextPromptInfo();
    return next ? next.prompt : null;
  }

  // --- Keep-Alive Port ---

  function hasUnsettledPausedInFlightTurn() {
    return Boolean(
      runtime.status === "PAUSED" &&
        runtime.stepSent &&
        !runtime.stepCredited &&
        !runtime.pausedStoppedGeneration &&
        turnAnchor !== null
    );
  }

  function needsKeepAlivePort() {
    if (ACTIVE_STATUSES.includes(runtime.status)) return true;
    if (hasUnsettledPausedInFlightTurn()) return true;
    if (passiveWatcherEnabled && passiveTracker.status === "PASSIVE_WORKING") return true;
    return false;
  }

  function openFreshKeepAlivePort() {
    if (destroyed || !isContextValid()) return;
    const now = Date.now();
    if (now - lastPortConnectAttempt < 300) return;
    lastPortConnectAttempt = now;

    if (keepAliveReconnectTimer) {
      clearTimeout(keepAliveReconnectTimer);
      keepAliveReconnectTimer = null;
    }

    const oldPort = keepAlivePort;
    keepAlivePort = null;
    if (oldPort) {
      try {
        oldPort.disconnect();
      } catch (_e) {}
    }

    try {
      const port = chrome.runtime.connect({ name: "autopilot-keepalive" });
      keepAlivePort = port;
      keepAliveOpenedAt = Date.now();

      port.onMessage.addListener((msg) => {
        if (msg?.type === "TICK") {
          if (needsKeepAlivePort() && Date.now() - keepAliveOpenedAt > 240000) {
            openFreshKeepAlivePort();
          }
          tick();
          evaluatePassiveTurnTick();
        }
      });

      port.onDisconnect.addListener(() => {
        if (keepAlivePort === port) {
          keepAlivePort = null;
        }
        if (destroyed || !isContextValid()) return;
        if (needsKeepAlivePort()) {
          Promise.resolve().then(() => {
            if (!destroyed && !keepAlivePort && needsKeepAlivePort()) {
              openFreshKeepAlivePort();
            }
          });
          keepAliveReconnectTimer = setTimeout(() => {
            keepAliveReconnectTimer = null;
            if (!destroyed && !keepAlivePort && needsKeepAlivePort()) {
              openFreshKeepAlivePort();
            }
          }, 1200);
        }
      });
    } catch (_e) {
      keepAlivePort = null;
    }
  }

  function startKeepAlivePort() {
    if (!keepAlivePort) {
      openFreshKeepAlivePort();
    }
  }

  function forceStopKeepAlivePort() {
    if (keepAliveReconnectTimer) {
      clearTimeout(keepAliveReconnectTimer);
      keepAliveReconnectTimer = null;
    }
    if (keepAlivePort) {
      const p = keepAlivePort;
      keepAlivePort = null;
      try {
        p.disconnect();
      } catch (_e) {}
    }
  }

  function stopKeepAlivePort() {
    if (needsKeepAlivePort()) return;
    forceStopKeepAlivePort();
  }

  function syncKeepAlivePortLifecycle() {
    if (needsKeepAlivePort()) {
      startKeepAlivePort();
    } else {
      forceStopKeepAlivePort();
    }
  }

  // --- Visibility & 2026 ChatGPT Composer / Long-Thinking Helpers ---

  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      Number(style.opacity) === 0
    ) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function compactText(str) {
    return String(str || "").replace(/[\s\u200B-\u200D\uFEFF]+/g, "");
  }

  function getMainRoot() {
    const mains = document.querySelectorAll("main");
    for (const m of mains) {
      if (isVisible(m)) return m;
    }
    return mains[0] || document.body;
  }

  function isExcludedContainer(el) {
    return Boolean(
      el?.closest(
        'form, [data-chatgpt-composer], #composer-background, [data-thread-composer-backdrop], [id^="cgpt-autopilot-hud"], #cgpt-autopilot-host, nav, aside'
      )
    );
  }

  function getEditor() {
    const proseSelectors = [
      'div.ProseMirror#prompt-textarea[contenteditable="true"]',
      '[data-testid="prompt-textarea"][contenteditable="true"]',
      '#prompt-textarea[contenteditable="true"]',
      'form[data-chatgpt-composer] div[contenteditable="true"]',
      '[contenteditable="true"][data-lexical-editor="true"]',
      'form[data-chatgpt-composer] [contenteditable="true"][role="textbox"]',
      'div.ProseMirror[contenteditable="true"]',
      'div[role="textbox"][aria-label*="Chat" i][contenteditable="true"]',
      'div[contenteditable="true"][role="textbox"]',
      'div[contenteditable="true"][translate="no"]'
    ];

    for (const selector of proseSelectors) {
      const candidates = document.querySelectorAll(selector);
      for (const el of candidates) {
        if (el.closest('[data-testid*="canvas" i]')) continue;
        if (isVisible(el)) return el;
      }
    }

    for (const selector of proseSelectors) {
      const candidates = document.querySelectorAll(selector);
      for (const el of candidates) {
        if (isVisible(el)) return el;
      }
    }

    const textareas = document.querySelectorAll(
      'textarea:not([class*="fallback"]):not([name*="fallback"])'
    );
    for (const ta of textareas) {
      if (isVisible(ta)) return ta;
    }
    return null;
  }

  function getComposerContainer(editor) {
    const ed = editor || getEditor();
    if (ed) {
      return (
        ed.closest(
          "form, [data-chatgpt-composer], #composer-background, [data-thread-composer-backdrop]"
        ) || ed.parentElement?.parentElement
      );
    }
    return document.querySelector(
      "form[data-chatgpt-composer], #composer-background, [data-thread-composer-backdrop], form"
    );
  }

  function getEditorCompactContent(editor) {
    const ed = editor || getEditor();
    if (!ed) return "";
    if (ed.tagName === "TEXTAREA") return compactText(ed.value || "");
    const placeholderOnly =
      ed.children.length === 1 &&
      ed.firstElementChild?.matches?.("p.is-editor-empty, p.placeholder, [data-placeholder]");
    if (placeholderOnly) {
      const raw = compactText(ed.firstElementChild.textContent || "");
      if (!raw) return "";
    }
    return compactText(ed.textContent || ed.innerText || "");
  }

  function isEditorEmpty(editor) {
    return getEditorCompactContent(editor).length === 0;
  }

  function editorMatchesPrompt(editor, promptText) {
    const actual = getEditorCompactContent(editor);
    const expected = compactText(promptText);
    if (!expected || !actual) return false;
    if (actual === expected) return true;

    const head = expected.slice(0, 32);
    const tail = expected.slice(-32);
    const tolerance = Math.max(6, Math.ceil(expected.length * 0.05));
    return (
      actual.includes(head) &&
      actual.includes(tail) &&
      Math.abs(actual.length - expected.length) <= tolerance
    );
  }

  function isNonSendComposerButton(btn) {
    if (!btn) return true;
    const testId = (btn.getAttribute("data-testid") || "").toLowerCase();
    const aria = (btn.getAttribute("aria-label") || "").toLowerCase();
    const title = (btn.getAttribute("title") || "").toLowerCase();
    const text = (btn.textContent || "").trim().toLowerCase();

    if (
      testId.includes("stop") ||
      testId.includes("speech") ||
      testId.includes("voice") ||
      testId.includes("queue") ||
      testId.includes("steer")
    ) {
      return true;
    }
    if (
      /stop|voice|speech|dictat|record|audio|queue|steer|attach|upload|plus/i.test(
        `${aria} ${title}`
      )
    ) {
      return true;
    }
    if (/^(queue|steer|stop)$/i.test(text)) {
      return true;
    }
    return false;
  }

  function isButtonInteractiveAndUndimmed(btn) {
    if (!btn || btn.disabled) return false;
    if (btn.getAttribute("aria-disabled") === "true") return false;
    if (btn.getAttribute("data-disabled") === "true") return false;
    if (!isVisible(btn)) return false;

    const style = window.getComputedStyle(btn);
    if (style.pointerEvents === "none") return false;
    const opacity = parseFloat(style.opacity || "1");
    if (!Number.isNaN(opacity) && opacity < 0.45) return false;

    return true;
  }

  function getSendButtonContainerState() {
    const scope = getComposerContainer() || document;
    const container = scope.querySelector(
      '[data-test-id="send-button-container"], [data-testid="send-button-container"]'
    );
    if (!container || !isVisible(container)) return null;
    if (container.classList.contains("stop")) return "generating";
    if (container.getAttribute("aria-disabled") === "true") return "uploading";
    if (!container.classList.contains("has-input")) return "idle";
    return "typing";
  }

  function getSendButton() {
    const containerState = getSendButtonContainerState();
    if (containerState === "uploading") return null;

    const selectors = [
      'button[data-testid="send-button"]:not([disabled])',
      '[data-test-id="send-button-container"]:not(.stop) button:not([disabled])',
      '[data-testid="send-button-container"]:not(.stop) button:not([disabled])',
      'button#composer-submit-button:not([disabled])',
      'button[aria-label="Send prompt"]:not([disabled])',
      'button[aria-label="Send message"]:not([disabled])',
      'button.composer-submit-button-color:not([disabled])',
      'form[data-chatgpt-composer] button[type="submit"]:not([disabled])',
      'form button[type="submit"]:not([disabled])'
    ];

    for (const sel of selectors) {
      const buttons = document.querySelectorAll(sel);
      for (const btn of buttons) {
        if (isNonSendComposerButton(btn)) continue;
        if (isButtonInteractiveAndUndimmed(btn)) return btn;
      }
    }
    return null;
  }

  function findActiveStopButton() {
    const stopSelectors = [
      'button[data-testid="stop-button"]',
      '[data-test-id="send-button-container"].stop button',
      '[data-testid="send-button-container"].stop button',
      'button#composer-submit-button[data-testid="stop-button"]',
      'button#composer-submit-button[aria-label*="Stop" i]',
      'button[aria-label*="Stop streaming" i]',
      'button[aria-label*="Stop generating" i]',
      'button[aria-label*="Stop response" i]',
      'button[aria-label*="Stop research" i]',
      'button[aria-label*="Stop thinking" i]'
    ];
    for (const sel of stopSelectors) {
      const btns = document.querySelectorAll(sel);
      for (const btn of btns) {
        if (isVisible(btn)) return btn;
      }
    }
    return null;
  }

  function stopActiveGenerationOnPage() {
    const stopBtn = findActiveStopButton();
    if (stopBtn) {
      triggerFullClick(stopBtn);
      return true;
    }
    return false;
  }

  function hasNonStopButtonStreamActivity() {
    const composer = getComposerContainer();
    if (composer) {
      const midRunBtns = composer.querySelectorAll(
        'button[data-testid*="queue" i], button[data-testid*="steer" i], button[aria-label*="Queue" i], button[aria-label*="Steer" i]'
      );
      for (const btn of midRunBtns) {
        if (isVisible(btn)) return true;
      }
    }

    const main = getMainRoot();
    const mainButtons = main.querySelectorAll("button");
    for (const btn of mainButtons) {
      if (isExcludedContainer(btn) || !isVisible(btn)) continue;
      const txt = (btn.textContent || "").trim();
      const aria = (btn.getAttribute("aria-label") || "").trim();
      if (
        /^(answer now|stop research|stop thinking|cancel research|skip thinking)$/i.test(txt) ||
        /^(answer now|stop research|stop thinking|cancel research|skip thinking)$/i.test(aria)
      ) {
        return true;
      }
    }

    const talvtTurns = main.querySelectorAll("[data-talvt-turn-state]");
    if (talvtTurns.length > 0) {
      const latestTalvt = talvtTurns[talvtTurns.length - 1];
      const stateVal = (latestTalvt.getAttribute("data-talvt-turn-state") || "")
        .trim()
        .toLowerCase();
      if (
        stateVal &&
        !["complete", "completed", "done", "finished", "idle", "error", "failed"].includes(stateVal)
      ) {
        return true;
      }
    }

    const streamNodes = main.querySelectorAll(
      '.result-streaming, .streaming-animation, .result-thinking, [data-testid*="streaming" i]'
    );
    for (const node of streamNodes) {
      if (!isExcludedContainer(node) && isVisible(node)) return true;
    }

    return false;
  }

  function hasRawGeneratingSignal() {
    if (findActiveStopButton()) return true;
    if (getSendButtonContainerState() === "generating") return true;
    return hasNonStopButtonStreamActivity();
  }

  // Phase 7C-2: Guards against ChatGPT's desynchronized Stop-button bug across ACTIVE, PAUSED, ERROR & PASSIVE_DONE states
  function isDesynchronizedStuckStopButton(snap) {
    const s = snap || captureTurnSnapshot();
    const stopPresent =
      Boolean(findActiveStopButton()) || getSendButtonContainerState() === "generating";
    if (!stopPresent) return false;
    if (hasNonStopButtonStreamActivity()) return false;
    if (s.isThinking) return false;

    const isAutopilotRunning = ACTIVE_STATUSES.includes(runtime.status);
    const refAnchor = isAutopilotRunning ? turnAnchor : passiveTracker.anchor;
    const turnMarkedDone =
      s.talvtComplete ||
      (!s.looksLikeOnlyThinkingStub &&
        s.hasFinishedActions &&
        (s.assistantFollowsLastUser || hasGenuineNewAssistantReply(refAnchor, s)));
    if (!turnMarkedDone) return false;

    const latestThreadActivityAt = Math.max(
      lastRawMainMutationAt || 0,
      isAutopilotRunning ? runtime.lastDomChangeTime || 0 : 0,
      passiveWatcherEnabled && passiveTracker.status === "PASSIVE_WORKING"
        ? passiveTracker.lastDomChangeTime || 0
        : 0
    );
    const quietMs = Date.now() - latestThreadActivityAt;
    return quietMs >= STUCK_STOP_QUIET_MS;
  }

  function isGenerating(snap) {
    if (!hasRawGeneratingSignal()) return false;
    if (isDesynchronizedStuckStopButton(snap)) return false;
    return true;
  }

  function findContinueGeneratingButton() {
    const main = getMainRoot();
    const candidates = main.querySelectorAll("button");
    for (const btn of candidates) {
      if (isExcludedContainer(btn) || !isButtonInteractiveAndUndimmed(btn)) continue;
      const aria = (btn.getAttribute("aria-label") || "").trim();
      const text = (btn.textContent || "").trim();
      const testId = (btn.getAttribute("data-testid") || "").toLowerCase();
      if (
        /^continue generating$/i.test(text) ||
        /^continue generating$/i.test(aria) ||
        /^continue in a codebox$/i.test(text) ||
        testId === "continue-generation-button" ||
        testId.includes("continue-generating")
      ) {
        return btn;
      }
    }
    return null;
  }
  // --- Phase 4A: Code-Fence Truncation & Code-Stripped Stop-Keyword Helpers ---

  function hasUnclosedMarkdownFence(rawText) {
    const lines = String(rawText || "").split(/\r?\n/);
    let inFence = false;
    let fenceChar = "";
    let fenceLen = 0;

    for (const line of lines) {
      if (!inFence) {
        const openMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
        if (openMatch) {
          const marker = openMatch[1];
          const info = openMatch[2] || "";
          // CommonMark: backtick fence info strings cannot contain backticks (avoids single-line ```inline```)
          if (marker[0] === "`" && info.includes("`")) continue;
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
        }
      } else {
        const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          inFence = false;
          fenceChar = "";
          fenceLen = 0;
        }
      }
    }
    return inFence;
  }

  function isCodeTextStructurallyCutOff(codeText, fullAssistantLen) {
    const src = String(codeText || "").trimEnd();
    if (!src || src.length < 120) return false;

    let openCurly = 0;
    let openParen = 0;
    let openBracket = 0;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;
    let inLineComment = false;
    let inBlockComment = false;

    for (let i = 0; i < src.length; i++) {
      const ch = src[i];
      const next = src[i + 1] || "";

      if (inLineComment) {
        if (ch === "\n") inLineComment = false;
        continue;
      }
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          i++;
        }
        continue;
      }
      if (inSingle) {
        if (ch === "\\") {
          i++;
          continue;
        }
        if (ch === "'" || ch === "\n") inSingle = false;
        continue;
      }
      if (inDouble) {
        if (ch === "\\") {
          i++;
          continue;
        }
        if (ch === '"' || ch === "\n") inDouble = false;
        continue;
      }
      if (inTemplate) {
        if (ch === "\\") {
          i++;
          continue;
        }
        if (ch === "`") inTemplate = false;
        continue;
      }

      if (ch === "/" && next === "/") {
        inLineComment = true;
        i++;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i++;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        continue;
      }
      if (ch === "`") {
        inTemplate = true;
        continue;
      }

      if (ch === "{") openCurly++;
      else if (ch === "}") openCurly--;
      else if (ch === "(") openParen++;
      else if (ch === ")") openParen--;
      else if (ch === "[") openBracket++;
      else if (ch === "]") openBracket--;
    }

    if (inBlockComment || inTemplate) return true;

    const nonEmptyLines = src
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const lastLine = nonEmptyLines.length ? nonEmptyLines[nonEmptyLines.length - 1] : "";

    if (openCurly >= 2 || openParen >= 2) return true;

    const danglingLineEnd =
      /[,=:+*\-/&|(\[{.\\]$|=>\s*$|->\s*$/.test(lastLine) &&
      !/^(?:\/\/|#|\*)/.test(lastLine);

    if ((openCurly >= 1 || openParen >= 1 || openBracket >= 1) && !/[;}\]>)]$/.test(lastLine)) {
      return true;
    }

    if (fullAssistantLen >= 2800 && danglingLineEnd) {
      return true;
    }

    return false;
  }

  function hasTruncatedRenderedTerminalCodeBlock(scopeEl, fullAssistantCompactLen) {
    // Only inspect rendered DOM code-block cutoffs on substantial responses near output limits
    if (!scopeEl || fullAssistantCompactLen < 2400) return false;

    const mdRoot = scopeEl.querySelector(".markdown") || scopeEl;
    const codeBlocks = Array.from(
      mdRoot.querySelectorAll('pre, .cm-editor, [data-testid*="code-block" i]')
    );
    if (!codeBlocks.length) return false;

    const lastCodeBlock = codeBlocks[codeBlocks.length - 1];

    // Verify no non-empty prose paragraph exists AFTER lastCodeBlock in mdRoot
    const walker = document.createTreeWalker(mdRoot, NodeFilter.SHOW_TEXT);
    let textAfterCode = "";
    let current = walker.nextNode();
    while (current) {
      if (
        !lastCodeBlock.contains(current) &&
        Boolean(lastCodeBlock.compareDocumentPosition(current) & Node.DOCUMENT_POSITION_FOLLOWING)
      ) {
        const parentEl = current.parentElement;
        if (
          parentEl &&
          !parentEl.closest('button, [role="toolbar"], svg, details, [data-testid*="thought" i]')
        ) {
          textAfterCode += current.nodeValue || "";
        }
      }
      current = walker.nextNode();
    }

    if (textAfterCode.trim().length > 0) {
      return false; // Assistant wrote closing prose after the code block -> code block was closed!
    }

    const codeContentNode =
      lastCodeBlock.querySelector("code, .cm-content") || lastCodeBlock;
    const rawCode = (codeContentNode.innerText || codeContentNode.textContent || "").trim();
    return isCodeTextStructurallyCutOff(rawCode, fullAssistantCompactLen);
  }

  function detectUnclosedCodeTruncation(snap) {
    if (!snap) return false;
    if (hasUnclosedMarkdownFence(snap.latestAssistantText)) return true;
    const scopeEl = snap.lastAssistantEl || snap.lastTurnEl;
    return hasTruncatedRenderedTerminalCodeBlock(
      scopeEl,
      snap.latestAssistantCompact?.length || 0
    );
  }

  function extractCodeStrippedProseFromElement(el, stopPhrase) {
    if (!el) return "";
    const clone = el.cloneNode(true);

    // 1. Strip all fenced/rendered code blocks, thinking drawers, and UI chrome
    clone
      .querySelectorAll(
        'pre, .cm-editor, [data-testid*="code-block" i], [class*="code-block" i], details, [data-testid*="thought" i], button, [role="toolbar"], svg, style, script'
      )
      .forEach((n) => n.remove());

    // 2. Strip inline <code> spans (preserving ONLY a standalone final-line <code>[STOP_PHRASE]</code>)
    const trimmedStop = String(stopPhrase || "").trim();
    const blockChildren = Array.from(clone.querySelectorAll("p, li, div"));
    const nonEmptyBlocks = blockChildren.filter((b) => (b.textContent || "").trim().length > 0);
    const finalBlock = nonEmptyBlocks.length ? nonEmptyBlocks[nonEmptyBlocks.length - 1] : null;

    clone.querySelectorAll("code, samp, kbd").forEach((codeEl) => {
      const codeTxt = (codeEl.textContent || "").trim();
      const parentBlock = codeEl.closest("p, li, div") || codeEl.parentElement;
      const isSoleFinalStopBadge =
        Boolean(trimmedStop) &&
        codeTxt === trimmedStop &&
        parentBlock &&
        (parentBlock === finalBlock || parentBlock === clone) &&
        (parentBlock.textContent || "").trim() === trimmedStop;

      if (!isSoleFinalStopBadge) {
        codeEl.remove();
      }
    });

    return (clone.textContent || "").trim();
  }

  function stripMarkdownCodeFencesAndInlineSpans(text, stopPhrase) {
    const lines = String(text || "").split(/\r?\n/);
    const trimmedStop = String(stopPhrase || "").trim();
    const proseLines = [];
    let inFence = false;
    let fenceChar = "";
    let fenceLen = 0;

    for (const line of lines) {
      if (!inFence) {
        const openMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
        if (openMatch) {
          const marker = openMatch[1];
          const info = openMatch[2] || "";
          if (!(marker[0] === "`" && info.includes("`"))) {
            inFence = true;
            fenceChar = marker[0];
            fenceLen = marker.length;
            continue;
          }
        }
        proseLines.push(line);
      } else {
        const closeMatch = line.match(/^\s*(`{3,}|~{3,})\s*$/);
        if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
          inFence = false;
          fenceChar = "";
          fenceLen = 0;
        }
      }
    }

    // Find index of last non-empty prose line
    let lastNonEmptyIdx = -1;
    for (let i = proseLines.length - 1; i >= 0; i--) {
      if (proseLines[i].trim().length > 0) {
        lastNonEmptyIdx = i;
        break;
      }
    }

    const cleanedLines = proseLines.map((line, idx) => {
      if (
        idx === lastNonEmptyIdx &&
        trimmedStop &&
        line.trim() === "`" + trimmedStop + "`"
      ) {
        return trimmedStop;
      }
      // Strip inline code spans (`...` or ``...``)
      return line.replace(/`+[^`\n]+`+/g, " ");
    });

    return cleanedLines.join("\n").trim();
  }

  function matchesStopPhraseInProseTail(proseSourceText, stopPhrase, sentCompact) {
    const phrase = String(stopPhrase || "").trim();
    if (!phrase) return false;

    const cleanedProse = stripMarkdownCodeFencesAndInlineSpans(proseSourceText, phrase);
    if (!cleanedProse) return false;
    if (sentCompact && compactText(cleanedProse) === sentCompact) return false;

    const tail = cleanedProse.slice(-STOP_PHRASE_PROSE_TAIL_CHARS);
    if (!tail.includes(phrase)) return false;

    // Scan every occurrence inside the 400-char tail; ignore instructional/future-tense meta-mentions
    const metaPrefixRegex =
      /(?:\b(?:will|should|must|shall|going\s+to|need\s+to|then|to|don't|do\s+not|never|only|finally)\s+(?:include|output|write|print|return|emit|append|add|send|reply\s+with|respond\s+with|display|say|type|use)|(?:stop\s+)?(?:keyword|token|phrase|marker|string|tag|signal)\s*(?:is|:|=)?)\s*["'“”‘’(\[*_]*$/i;

    let searchFrom = 0;
    while (searchFrom < tail.length) {
      const idx = tail.indexOf(phrase, searchFrom);
      if (idx === -1) break;

      const lineStart = Math.max(0, tail.lastIndexOf("\n", idx) + 1);
      const prefixOnLine = tail.slice(Math.max(lineStart, idx - 65), idx);

      if (!metaPrefixRegex.test(prefixOnLine)) {
        return true;
      }
      searchFrom = idx + phrase.length;
    }

    return false;
  }

  function shouldTriggerStopKeyword(snap) {
    const stopPhrase = String(config.stopPhrase || "").trim();
    if (!stopPhrase || !snap) return false;
    const proseSource =
      snap.latestAssistantProseText !== undefined
        ? snap.latestAssistantProseText
        : snap.latestAssistantText || "";
    return matchesStopPhraseInProseTail(proseSource, stopPhrase, runtime.sentCompact);
  }


  // --- Background-Tab-Safe Non-Destructive Prompt Insertion ---

  function triggerFullClick(el) {
    const opts = { bubbles: true, cancelable: true, view: window };
    el.dispatchEvent(new PointerEvent("pointerdown", opts));
    el.dispatchEvent(new MouseEvent("mousedown", opts));
    el.dispatchEvent(new PointerEvent("pointerup", opts));
    el.dispatchEvent(new MouseEvent("mouseup", opts));
    el.click();
  }

  function chunkString(str, maxLen = 1400) {
    const text = String(str || "");
    if (text.length <= maxLen) return [text];
    const chunks = [];
    let i = 0;
    while (i < text.length) {
      let end = Math.min(i + maxLen, text.length);
      if (end < text.length) {
        const nl = text.lastIndexOf("\n", end);
        if (nl > i + 200) end = nl + 1;
      }
      chunks.push(text.slice(i, end));
      i = end;
    }
    return chunks;
  }

  function clearEditorNonDestructively(editor) {
    if (isEditorEmpty(editor)) return;
    try {
      editor.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      if (document.hasFocus()) {
        document.execCommand("selectAll", false, null);
        document.execCommand("delete", false, null);
      }
      if (!isEditorEmpty(editor)) {
        editor.dispatchEvent(
          new InputEvent("beforeinput", {
            bubbles: true,
            cancelable: true,
            inputType: "deleteContentBackward"
          })
        );
      }
    } catch (_e) {}
  }

  function setEditorText(editor, text) {
    editor.focus();

    if (editor.tagName === "TEXTAREA") {
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLTextAreaElement.prototype,
        "value"
      )?.set;
      setter ? setter.call(editor, text) : (editor.value = text);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }

    if (document.hasFocus()) {
      try {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(editor);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand("selectAll", false, null);
        document.execCommand("insertText", false, text);
      } catch (_e) {}

      if (editorMatchesPrompt(editor, text)) {
        return;
      }
    }

    try {
      clearEditorNonDestructively(editor);
      const chunks = chunkString(text, 1400);
      chunks.forEach((chunk, idx) => {
        try {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(editor);
          if (idx > 0) {
            range.collapse(false);
          }
          sel.removeAllRanges();
          sel.addRange(range);
        } catch (_selErr) {}

        const dt = new DataTransfer();
        dt.setData("text/plain", chunk);
        editor.dispatchEvent(
          new InputEvent("beforeinput", {
            bubbles: true,
            cancelable: true,
            inputType: "insertFromPaste",
            data: chunk,
            dataTransfer: dt
          })
        );
        editor.dispatchEvent(
          new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: dt
          })
        );
      });
    } catch (_e) {}

    const showInlineBtn = document.querySelector('button[aria-label*="Show in text field" i]');
    if (showInlineBtn && isVisible(showInlineBtn)) {
      try {
        showInlineBtn.click();
      } catch (_e) {}
    }

    if (editorMatchesPrompt(editor, text)) {
      return;
    }

    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("insertText", false, text);
    } catch (_e) {}

    if (editorMatchesPrompt(editor, text)) {
      return;
    }

    editor.dispatchEvent(
      new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: text
      })
    );
    if (!editorMatchesPrompt(editor, text) && isEditorEmpty(editor)) {
      const firstP = editor.querySelector("p");
      if (firstP && !text.includes("\n")) {
        firstP.textContent = text;
      } else {
        editor.replaceChildren(
          ...String(text)
            .split(/\r?\n/)
            .map((line) => {
              const p = document.createElement("p");
              if (line) p.textContent = line;
              else p.appendChild(document.createElement("br"));
              return p;
            })
        );
      }
      editor.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          cancelable: true,
          inputType: "insertText",
          data: text
        })
      );
    }
  }

  async function waitForSendButton(timeoutMs = 1500) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const btn = getSendButton();
      if (btn) return btn;
      await new Promise((r) => setTimeout(r, 90));
    }
    return null;
  }

  // --- Serializable Turn Anchor & Multi-Variant Turn Inspector ---

  function getNodeStableId(el) {
    if (!el) return null;
    return (
      el.getAttribute("data-message-id") ||
      el.getAttribute("data-chatgpt-search-unit-key") ||
      el.getAttribute("data-turn-key") ||
      el.getAttribute("data-content-search-turn-key") ||
      el.getAttribute("data-testid") ||
      null
    );
  }

  function isUserTurnNode(el) {
    if (!el) return false;
    if (
      el.getAttribute("data-message-author-role") === "user" ||
      el.getAttribute("data-turn") === "user"
    ) {
      return true;
    }
    const unitKey = el.getAttribute("data-chatgpt-search-unit-key") || "";
    if (unitKey.endsWith(":u") || unitKey.endsWith(":user")) return true;

    const hasUserChild = Boolean(
      el.querySelector('[data-message-author-role="user"], [data-chatgpt-search-unit-key$=":u"]')
    );
    const hasAssistantChild = Boolean(
      el.querySelector(
        '[data-message-author-role="assistant"], [data-chatgpt-search-unit-key$=":a"]'
      )
    );
    if (hasUserChild && !hasAssistantChild) return true;

    const headings = Array.from(
      el.querySelectorAll('h4.sr-only, h5.sr-only, h6.sr-only, [class*="sr-only"]')
    );
    const hasYouHeading = headings.some((h) => /^you\b/i.test((h.textContent || "").trim()));
    const hasAssistantHeading = headings.some((h) =>
      /chatgpt|assistant/i.test((h.textContent || "").trim())
    );
    if (hasYouHeading && !hasAssistantHeading) return true;

    return false;
  }

  function detectPostUserThinking(main, lastUserEl, lastTurnEl) {
    const isAfterUser = (el) => {
      if (!el || isExcludedContainer(el)) return false;
      if (!lastUserEl) return true;
      if (el === lastUserEl || lastUserEl.contains(el)) return false;
      if (el.contains(lastUserEl)) return false;
      return Boolean(lastUserEl.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING);
    };

    const indicators = main.querySelectorAll(
      '[role="progressbar"], [aria-busy="true"], [data-testid*="loading" i], [data-testid*="thought-loading" i], [data-testid*="thinking" i], [class*="shimmer" i]'
    );
    for (const ind of indicators) {
      if (!isVisible(ind)) continue;
      const testId = (ind.getAttribute("data-testid") || "").toLowerCase();
      if (testId.includes("thought") && !testId.includes("loading")) {
        const txt = (ind.textContent || "").trim();
        if (/\b(thought|worked|reasoned)\s+for\b/i.test(txt)) continue;
      }
      if (isAfterUser(ind)) return true;
    }

    const scopeRoot =
      lastTurnEl && (!lastUserEl || lastTurnEl.contains(lastUserEl) || isAfterUser(lastTurnEl))
        ? lastTurnEl
        : main;

    const statusCandidates = scopeRoot.querySelectorAll(
      "button, summary, [role='status'], span, div"
    );
    for (const node of statusCandidates) {
      if (!isAfterUser(node) || !isVisible(node)) continue;
      if (node.closest("pre, code, .cm-editor")) continue;
      if (node.children.length > 3) continue;
      const raw = (node.textContent || "").replace(/\s+/g, " ").trim();
      if (!raw || raw.length > 95) continue;

      if (/\b(thought|worked|reasoned)\s+for\b/i.test(raw)) continue;
      if (/thinking failed|research failed/i.test(raw)) continue;

      if (
        /^(thinking|reasoning|researching|searching the web|reading sources|analyzing|starting research|determining steps)(\s*\.\.\.|…|\s+\d+[ms]|\s*•)?$/i.test(
          raw
        )
      ) {
        return true;
      }
    }

    return false;
  }

  function captureTurnSnapshot() {
    const main = getMainRoot();

    let users = Array.from(
      main.querySelectorAll(
        '[data-message-author-role="user"], ' +
          'article[data-turn="user"], ' +
          'section[data-turn="user"], ' +
          '[data-testid^="conversation-turn-"][data-turn="user"], ' +
          '[data-chatgpt-search-unit-key$=":u"], ' +
          '[data-chatgpt-search-unit-key$=":user"]'
      )
    ).filter((el) => !isExcludedContainer(el));

    let assistants = Array.from(
      main.querySelectorAll(
        '[data-message-author-role="assistant"], ' +
          'article[data-turn="assistant"], ' +
          'section[data-turn="assistant"], ' +
          '[data-testid^="conversation-turn-"][data-turn="assistant"], ' +
          '[data-chatgpt-search-unit-key$=":a"], ' +
          '[data-chatgpt-search-unit-key$=":assistant"]'
      )
    ).filter((el) => !isExcludedContainer(el));

    if (assistants.length === 0 && users.length === 0) {
      const headings = Array.from(
        main.querySelectorAll('h4.sr-only, h5.sr-only, h6.sr-only, [class*="sr-only"]')
      ).filter((h) => /^H[3-6]$/.test(h.tagName) && !isExcludedContainer(h));

      for (const h of headings) {
        const label = (h.textContent || "").trim();
        const speakerBlock = h.nextElementSibling || h.parentElement;
        if (!speakerBlock) continue;

        if (/chatgpt|assistant/i.test(label)) {
          if (!assistants.includes(speakerBlock)) assistants.push(speakerBlock);
        } else if (/^you\b/i.test(label)) {
          if (!users.includes(speakerBlock)) users.push(speakerBlock);
        }
      }
    }

    const rawTurns = Array.from(
      main.querySelectorAll(
        '[data-turn-key], [data-content-search-turn-key], [data-talvt-turn-state], [data-testid^="conversation-turn-"], article'
      )
    ).filter((el) => !isExcludedContainer(el));
    const turnArticles = rawTurns.filter(
      (el) => !rawTurns.some((other) => other !== el && other.contains(el))
    );

    const lastUserEl = users.length ? users[users.length - 1] : null;
    const lastAssistantEl = assistants.length ? assistants[assistants.length - 1] : null;
    const lastTurnEl = turnArticles.length ? turnArticles[turnArticles.length - 1] : lastAssistantEl;

    const userIds = users.map(getNodeStableId).filter(Boolean);
    const assistantIds = assistants.map(getNodeStableId).filter(Boolean);
    const turnKeys = turnArticles.map(getNodeStableId).filter(Boolean);

    const lastUserId = getNodeStableId(lastUserEl);
    const lastAssistantId = getNodeStableId(lastAssistantEl);
    const lastTurnKey = getNodeStableId(lastTurnEl);

    const lastUserCompact = lastUserEl ? compactText(lastUserEl.innerText || "") : "";
    const lastUserHash = fnv1aHash(lastUserCompact);

    const talvtNodes = main.querySelectorAll("[data-talvt-turn-state]");
    const latestTalvtNode = talvtNodes.length ? talvtNodes[talvtNodes.length - 1] : null;
    const talvtState = (latestTalvtNode?.getAttribute("data-talvt-turn-state") || "")
      .trim()
      .toLowerCase();
    const talvtComplete = ["complete", "completed", "done", "finished"].includes(talvtState);

    let assistantFollowsLastUser = false;
    if (lastAssistantEl && !lastUserEl) {
      assistantFollowsLastUser = true;
    } else if (lastAssistantEl && lastUserEl) {
      if (lastAssistantEl !== lastUserEl && !lastAssistantEl.contains(lastUserEl)) {
        const rel = lastUserEl.compareDocumentPosition(lastAssistantEl);
        assistantFollowsLastUser = Boolean(rel & Node.DOCUMENT_POSITION_FOLLOWING);
      }
    }

    const activeStopPhrase = String(config.stopPhrase || "").trim();
    let latestAssistantText = "";
    let latestAssistantProseText = "";
    if (lastUserEl && assistants.length) {
      const parts = [];
      const proseParts = [];
      for (const aEl of assistants) {
        if (
          aEl !== lastUserEl &&
          !aEl.contains(lastUserEl) &&
          Boolean(lastUserEl.compareDocumentPosition(aEl) & Node.DOCUMENT_POSITION_FOLLOWING)
        ) {
          const t = (aEl.innerText || "").trim();
          if (t) parts.push(t);
          const pt = extractCodeStrippedProseFromElement(aEl, activeStopPhrase);
          if (pt) proseParts.push(pt);
        }
      }
      latestAssistantText = parts.join("\n").trim();
      latestAssistantProseText = proseParts.join("\n").trim();
    } else if (lastAssistantEl) {
      latestAssistantText = (lastAssistantEl.innerText || "").trim();
      latestAssistantProseText = extractCodeStrippedProseFromElement(
        lastAssistantEl,
        activeStopPhrase
      );
    } else if (turnArticles.length >= 2 && lastTurnEl && !isUserTurnNode(lastTurnEl)) {
      latestAssistantText = (lastTurnEl.innerText || "").trim();
      latestAssistantProseText = extractCodeStrippedProseFromElement(
        lastTurnEl,
        activeStopPhrase
      );
    }

    const latestAssistantCompact = compactText(latestAssistantText);
    const lastAssistantHash = fnv1aHash(latestAssistantCompact);

    const scopeEl = assistantFollowsLastUser
      ? lastTurnEl || lastAssistantEl
      : talvtComplete && latestTalvtNode
        ? latestTalvtNode
        : null;

    const hasRichArtifact = Boolean(
      scopeEl &&
        scopeEl.querySelector(
          'img[src*="oai" i], img[alt*="Generated" i], canvas, iframe, [data-testid*="canvas" i], .cm-editor, pre code, a[download]'
        )
    );

    const isThinking = detectPostUserThinking(main, lastUserEl, lastTurnEl);

    let hasFinishedActions = talvtComplete;
    if (!hasFinishedActions && scopeEl) {
      hasFinishedActions = Boolean(
        scopeEl.querySelector(
          'button[data-testid="copy-turn-action-button"], ' +
            'button[data-testid="good-response-turn-action-button"], ' +
            'button[data-testid="bad-response-turn-action-button"], ' +
            'button[aria-label="Copy" i], ' +
            'button[aria-label="Good response" i], ' +
            'button[aria-label="Bad response" i], ' +
            'button[aria-label="Read aloud" i], ' +
            'button[aria-label*="Try again" i]'
        )
      );
    }

    const normalizedSingleLine = latestAssistantText.replace(/\s+/g, " ").trim();
    const looksLikeOnlyThinkingStub =
      !hasFinishedActions &&
      !hasRichArtifact &&
      normalizedSingleLine.length > 0 &&
      normalizedSingleLine.length < 110 &&
      /^(thinking|reasoning|researching|searching|analyzing|reading sources|determining steps)\b/i.test(
        normalizedSingleLine
      ) &&
      !/\b(thought|worked|reasoned)\s+for\b/i.test(normalizedSingleLine);

    const edCompact = getEditorCompactContent();
    const mainCompact = compactText(main.innerText || "");
    const threadLen = Math.max(0, mainCompact.length - edCompact.length);
    const tail = mainCompact.slice(-240);

    const lastTurnCompact =
      lastTurnEl && !isUserTurnNode(lastTurnEl) ? compactText(lastTurnEl.innerText || "") : "";
    const lastTurnHash = fnv1aHash(lastTurnCompact);

    const signature = [
      turnArticles.length,
      users.length,
      assistants.length,
      threadLen,
      latestAssistantCompact.length,
      talvtState,
      hasFinishedActions ? 1 : 0,
      isThinking ? 1 : 0,
      tail
    ].join("|");

    return {
      userCount: users.length,
      assistantCount: assistants.length,
      turnArticleCount: turnArticles.length,
      userIds,
      assistantIds,
      turnKeys,
      lastUserEl,
      lastAssistantEl,
      lastTurnEl,
      lastUserId,
      lastAssistantId,
      lastTurnKey,
      lastUserHash,
      lastAssistantHash,
      lastTurnHash,
      lastTurnCompact,
      talvtState,
      talvtComplete,
      assistantFollowsLastUser,
      latestAssistantText,
      latestAssistantProseText,
      latestAssistantCompact,
      looksLikeOnlyThinkingStub,
      hasRichArtifact,
      isThinking,
      hasFinishedActions,
      threadLen,
      signature
    };
  }

  function buildSerializableAnchor(snap) {
    if (!snap) return null;
    return {
      userCount: snap.userCount,
      assistantCount: snap.assistantCount,
      turnArticleCount: snap.turnArticleCount,
      lastUserId: snap.lastUserId || null,
      lastAssistantId: snap.lastAssistantId || null,
      lastTurnKey: snap.lastTurnKey || null,
      lastUserHash: snap.lastUserHash || "",
      lastAssistantHash: snap.lastAssistantHash || "",
      lastTurnHash: snap.lastTurnHash || "",
      knownUserIds: (snap.userIds || []).slice(-12),
      knownAssistantIds: (snap.assistantIds || []).slice(-12),
      knownTurnKeys: (snap.turnKeys || []).slice(-12),
      capturedAt: Date.now()
    };
  }

  function capturePauseSnapshot(snapOverride) {
    const s = snapOverride || captureTurnSnapshot();
    return {
      userCount: s.userCount,
      assistantCount: s.assistantCount,
      turnArticleCount: s.turnArticleCount,
      lastUserId: s.lastUserId || null,
      lastAssistantId: s.lastAssistantId || null,
      lastTurnKey: s.lastTurnKey || null,
      lastUserHash: s.lastUserHash || "",
      lastAssistantHash: s.lastAssistantHash || "",
      lastTurnHash: s.lastTurnHash || "",
      knownUserIds: (s.userIds || []).slice(-12),
      knownAssistantIds: (s.assistantIds || []).slice(-12),
      knownTurnKeys: (s.turnKeys || []).slice(-12),
      activeStepId: runtime.activeStepId || null,
      stepSent: Boolean(runtime.stepSent),
      stepCredited: Boolean(runtime.stepCredited),
      pausedFromStatus: runtime.pausedFromStatus || runtime.status,
      pausedStoppedGeneration: Boolean(runtime.pausedStoppedGeneration),
      capturedAt: Date.now()
    };
  }

  // Detects whether the user manually submitted side-prompts while Autopilot was paused
  function didManualUserTurnsOccurSincePause(pSnap, liveSnap) {
    if (!pSnap || !liveSnap) return false;
    if (!hasNewUserTurnAppeared(pSnap, liveSnap)) return false;

    // Guard against a sub-250ms immediate pause right after Send where our own sent step's
    // user bubble finished mounting into <main> just after pauseSnapshot was recorded
    const singleDelayedOwnBubble =
      pSnap.stepSent &&
      !hasNewUserTurnAppeared(turnAnchor, pSnap) &&
      liveSnap.userCount <= (pSnap.userCount || 0) + 1 &&
      Boolean(runtime.sentCompact) &&
      liveSnap.lastUserHash === fnv1aHash(runtime.sentCompact);

    if (singleDelayedOwnBubble) return false;
    return true;
  }

  function hasNewUserTurnAppeared(anchor, snap) {
    if (!anchor) return snap.userCount > 0;

    if (snap.lastUserId) {
      if (!anchor.lastUserId) return true;
      if (
        snap.lastUserId !== anchor.lastUserId &&
        !(anchor.knownUserIds || []).includes(snap.lastUserId)
      ) {
        return true;
      }
    }

    if (snap.userCount > anchor.userCount) return true;

    if (
      snap.lastUserHash &&
      snap.lastUserHash !== anchor.lastUserHash &&
      snap.userCount >= anchor.userCount
    ) {
      return true;
    }

    if (
      snap.lastTurnKey &&
      snap.lastTurnKey !== anchor.lastTurnKey &&
      !(anchor.knownTurnKeys || []).includes(snap.lastTurnKey) &&
      isUserTurnNode(snap.lastTurnEl)
    ) {
      return true;
    }

    return false;
  }

  function hasGenuineNewAssistantReply(anchor, snap) {
    if (snap.looksLikeOnlyThinkingStub) return false;

    if (!anchor) {
      return (
        (snap.assistantFollowsLastUser &&
          (snap.latestAssistantCompact.length > 0 || snap.hasRichArtifact)) ||
        snap.lastTurnCompact.length > 0
      );
    }

    const hasContentOrArtifact =
      snap.latestAssistantCompact.length > 0 || snap.hasRichArtifact;

    if (snap.assistantFollowsLastUser && hasContentOrArtifact) {
      if (snap.lastAssistantId) {
        if (
          !anchor.lastAssistantId ||
          (snap.lastAssistantId !== anchor.lastAssistantId &&
            !(anchor.knownAssistantIds || []).includes(snap.lastAssistantId))
        ) {
          return true;
        }
      } else {
        if (snap.assistantCount > anchor.assistantCount) return true;
        if (snap.lastUserHash && snap.lastUserHash !== anchor.lastUserHash) return true;
        if (
          snap.lastAssistantHash &&
          snap.lastAssistantHash !== anchor.lastAssistantHash &&
          snap.turnArticleCount > anchor.turnArticleCount
        ) {
          return true;
        }
      }
    }

    const isNewTurnContainer =
      (snap.lastTurnKey &&
        snap.lastTurnKey !== anchor.lastTurnKey &&
        !(anchor.knownTurnKeys || []).includes(snap.lastTurnKey)) ||
      snap.turnArticleCount >= anchor.turnArticleCount + 2;

    if (
      isNewTurnContainer &&
      (snap.talvtComplete || snap.assistantFollowsLastUser || !isUserTurnNode(snap.lastTurnEl)) &&
      snap.lastTurnCompact.length > 0 &&
      snap.lastTurnHash !== anchor.lastTurnHash &&
      snap.lastTurnCompact !== runtime.sentCompact
    ) {
      return true;
    }

    return false;
  }

  // --- Phase 4B: Model-Fallback Guard, Reset-Time Parser & Two-Tier Rate-Limit / Usage-Cap Classifier ---

  function readCurrentModelLabel() {
    const selectors = [
      '[data-testid="model-switcher-dropdown-button"]',
      'button[aria-label*="Model selector" i]',
      'button[id*="model-switcher" i]'
    ];
    for (const sel of selectors) {
      const btns = document.querySelectorAll(sel);
      for (const btn of btns) {
        if (!isVisible(btn)) continue;
        const txt = (btn.innerText || btn.textContent || "")
          .replace(/\s+/g, " ")
          .trim();
        if (txt && txt.length <= 60) return txt;
      }
    }
    return "";
  }

  function isHighTierModelLabel(label) {
    const s = String(label || "").trim();
    if (!s) return false;
    if (/\b(mini|instant|auto)\b/i.test(s) && !/\bpro\b/i.test(s)) return false;
    return /\b(pro|thinking|extra\s+high|high|astra|o1|o3|o4)\b/i.test(s);
  }

  function extractResetTimeHint(rawText) {
    const txt = String(rawText || "").replace(/\s+/g, " ").trim();
    if (!txt) return "";

    const m1 = txt.match(
      /\b(resets?\s+(?:today\s+at|tomorrow\s+at|on|after|at|in)\s+(?:[0-9]{1,2}(?::[0-9]{2})?\s*(?:AM|PM)|[A-Za-z]{3,9}\s+\d{1,2}(?:,?\s+(?:at\s+)?[0-9]{1,2}(?::[0-9]{2})?\s*(?:AM|PM))?|\d+\s*(?:hours?|hrs?|h|minutes?|mins?|m|days?|d)(?:\s+\d+\s*(?:minutes?|mins?|m))?))/i
    );
    if (m1) return m1[1].trim();

    const m2 = txt.match(
      /\b((?:try\s+again|available(?:\s+again)?)\s+(?:after|at|in)\s+(?:[0-9]{1,2}(?::[0-9]{2})?\s*(?:AM|PM)|tomorrow(?:\s+at\s+[0-9]{1,2}(?::[0-9]{2})?\s*(?:AM|PM))?|\d+\s*(?:hours?|hrs?|minutes?|mins?)))/i
    );
    if (m2) return m2[1].trim();

    const m3 = txt.match(
      /\b(until\s+(?:[0-9]{1,2}(?::[0-9]{2})?\s*(?:AM|PM)|tomorrow(?:\s+at\s+[0-9]{1,2}(?::[0-9]{2})?\s*(?:AM|PM))?|[A-Za-z]{3,9}\s+\d{1,2}))/i
    );
    if (m3) return m3[1].trim();

    return "";
  }

  function extractShortRetryMs(rawText) {
    const txt = String(rawText || "");
    const secMatch = txt.match(/\b(\d{1,3})\s*(?:seconds?|secs?)\b/i);
    if (secMatch) {
      const s = parseInt(secMatch[1], 10);
      if (!Number.isNaN(s) && s > 0) {
        return Math.min(300000, Math.max(15000, s * 1000));
      }
    }
    const minMatch = txt.match(/\b(\d{1,2})\s*(?:minutes?|mins?)\b/i);
    if (minMatch) {
      const m = parseInt(minMatch[1], 10);
      if (!Number.isNaN(m) && m > 0 && m <= 5) {
        return Math.min(300000, Math.max(30000, m * 60000));
      }
    }
    if (/\ba\s+minute\b/i.test(txt)) {
      return 65000;
    }
    return RATE_LIMIT_DEFAULT_MS;
  }

  function isPassiveQuotaApproachingNotice(rawText) {
    const txt = String(rawText || "").replace(/\s+/g, " ").trim();
    if (!txt) return false;
    if (
      /you(?:'ve| have)\s+(?:hit|reached)\b|\bout\s+of\b|\bno\s+(?:more\s+)?(?:messages|uploads|pro|thinking)\b|\b0\s+(?:messages|uploads)\s+(?:left|remaining)\b/i.test(
        txt
      )
    ) {
      return false;
    }
    return (
      /\b([1-9]\d*)\s*(?:%|messages?|uploads?|prompts?|responses?)\s+(?:left|remaining)\b/i.test(
        txt
      ) || /\bapproaching\s+your\s+(?:usage|message|weekly|thinking|pro)?\s*(?:limit|cap|allowance)\b/i.test(txt)
    );
  }

  function classifyBannerText(rawText) {
    const txt = String(rawText || "").replace(/\s+/g, " ").trim();
    if (!txt || txt.length > 550) return null;

    // 1. Passive 80% warning ("5 messages left until...") -> record note without stopping!
    if (isPassiveQuotaApproachingNotice(txt)) {
      runtime.quotaWarningNote = txt.slice(0, 120);
      return null;
    }

    // 2. Explicit Model Fallback / Downgrade Banner
    if (
      /\b(?:falling|fell|dropped|switching)\s+back\s+to\b|\bswitched\s+(?:you\s+)?to\b[\s\S]{0,70}\b(?:until|limit|cap|reset|allowance)\b|\bresponses\s+will\s+use\b[\s\S]{0,70}\b(?:until|reset|limit|cap)\b/i.test(
        txt
      )
    ) {
      const resetHint = extractResetTimeHint(txt);
      return {
        kind: "MODEL_FALLBACK",
        resetHint,
        detail: `ChatGPT switched to a fallback model${resetHint ? " (" + resetHint + ")" : ""}. Switch model or click ▶ Play to continue anyway.`
      };
    }

    // 3. Hard Usage / Token / Thinking / Pro Allowance Cap
    if (
      /you(?:'ve| have)\s+(?:hit|reached)\s+your\b|reached\s+(?:the\s+current|your)\s+(?:usage|message|token|thinking|pro|research|upload|codex|work)?\s*(?:cap|limit|allowance)|out\s+of\s+(?:pro|thinking|gpt|research|upload|codex|work)?\s*(?:messages|uploads|usage|allowance)|no\s+(?:more\s+)?(?:pro|thinking|messages|uploads)\s+(?:left|remaining)|\b0\s+(?:messages|uploads)\s+(?:left|remaining)\b|(?:usage|message|token|weekly|monthly|5-hour)\s+(?:cap|limit|allowance)\s+reached/i.test(
        txt
      )
    ) {
      const resetHint = extractResetTimeHint(txt);
      return {
        kind: "USAGE_CAP",
        resetHint,
        detail: `Usage/token cap reached${resetHint ? " (" + resetHint + ")" : ""}. Step kept pending — click ▶ Play once reset.`
      };
    }

    // 4. Transient Rate Limit (Burst / Rapid-Fire Throttling -> Auto-Backoff!)
    if (
      /too\s+many\s+requests|requests\s+too\s+(?:quickly|fast)|sending\s+messages\s+too\s+fast|\brate\s+limit(?:ed)?\b|\bslow\s+down\b|try\s+again\s+in\s+\d+\s*(?:seconds?|secs?|minutes?|mins?)|wait\s+(?:a\s+moment|\d+\s*(?:seconds?|minutes?))\s+(?:and\s+)?try\s+again/i.test(
        txt
      )
    ) {
      return {
        kind: "RATE_LIMIT",
        retryAfterMs: extractShortRetryMs(txt),
        detail: txt.slice(0, 140)
      };
    }

    // 5. General Turn / Stream / Network Error
    if (
      /something\s+went\s+wrong|network\s+error|error\s+generating|error\s+in\s+message\s+stream|unusual\s+activity/i.test(
        txt
      )
    ) {
      return {
        kind: "TURN_ERROR",
        detail:
          "ChatGPT reported a network/stream error. Regenerate or check connection, then click ▶ Play."
      };
    }

    return null;
  }

  function getBannerCandidateNodes() {
    return Array.from(
      document.querySelectorAll(
        '[role="alert"], [data-testid*="limit" i], [data-testid*="cap" i], [data-testid*="rate-limit" i], [data-testid*="quota" i], [data-testid*="toast" i]'
      )
    );
  }

  function snapshotExistingAlerts() {
    const set = new WeakSet();
    getBannerCandidateNodes().forEach((el) => set.add(el));
    return set;
  }

  function detectSilentModelPickerDowngrade() {
    const liveModel = readCurrentModelLabel();
    if (liveModel) {
      runtime.currentModelLabel = liveModel;
    }
    if (config.pauseOnModelFallback === false) return null;
    if (!runtime.initialModelLabel || !liveModel) return null;
    if (liveModel === runtime.initialModelLabel) return null;
    if (!isHighTierModelLabel(runtime.initialModelLabel)) return null;

    const lostPro =
      /\bpro\b/i.test(runtime.initialModelLabel) && !/\bpro\b/i.test(liveModel);
    const droppedToFallback =
      !isHighTierModelLabel(liveModel) &&
      /\b(mini|instant|auto|standard)\b/i.test(liveModel);

    if (lostPro || droppedToFallback) {
      return {
        kind: "MODEL_FALLBACK",
        detectedModel: liveModel,
        detail: `Paused: model changed from "${runtime.initialModelLabel}" to "${liveModel}". Switch model back or click ▶ Play to continue on "${liveModel}".`
      };
    }
    return null;
  }

  function classifyTurnOrPageIssue(
    snap,
    alertSetRef = baselineAlertSet,
    anchorRef = turnAnchor,
    opts = {}
  ) {
    const ignoreModelFallback =
      Boolean(opts.ignoreModelFallback) || config.pauseOnModelFallback === false;

    // 1. Inspect newly mounted alert/limit/cap/toast banners
    for (const node of getBannerCandidateNodes()) {
      if (alertSetRef?.has?.(node)) continue;
      if (!isVisible(node)) continue;
      const classified = classifyBannerText(node.innerText || "");
      if (classified) {
        if (classified.kind === "MODEL_FALLBACK" && ignoreModelFallback) {
          alertSetRef?.add?.(node);
          continue;
        }
        return classified;
      }
    }

    // 2. Inspect composer footer / inline banner above composer for newly rendered cap/fallback notices
    const composerArea = getComposerContainer();
    if (composerArea) {
      const notices = composerArea.querySelectorAll('[role="status"], [class*="banner" i], aside, p');
      for (const n of notices) {
        if (alertSetRef?.has?.(n) || !isVisible(n)) continue;
        if (n.closest('[contenteditable="true"], textarea')) continue;
        const raw = (n.innerText || "").trim();
        if (!raw || raw.length > 320) continue;
        const classified = classifyBannerText(raw);
        if (
          classified &&
          (classified.kind === "USAGE_CAP" ||
            classified.kind === "RATE_LIMIT" ||
            (classified.kind === "MODEL_FALLBACK" && !ignoreModelFallback))
        ) {
          return classified;
        }
      }
    }

    // 3. Check silent model-picker downgrade (only during automated Autopilot runs)
    if (!ignoreModelFallback) {
      const pickerDowngrade = detectSilentModelPickerDowngrade();
      if (pickerDowngrade) return pickerDowngrade;
    }

    // 4. Terminal [data-talvt-turn-state="error" | "failed"]
    if (snap && (snap.talvtState === "error" || snap.talvtState === "failed")) {
      return {
        kind: "TURN_ERROR",
        detail: "ChatGPT marked the latest turn as failed. Fix/regenerate, then click ▶ Play."
      };
    }

    // 5. Inline error text inside newly mounted turn container
    const isNewTurn =
      snap?.lastTurnEl &&
      (!anchorRef ||
        (snap.lastTurnKey && snap.lastTurnKey !== anchorRef.lastTurnKey) ||
        snap.turnArticleCount > anchorRef.turnArticleCount);

    if (isNewTurn) {
      const turnTxt = (snap.lastTurnEl.innerText || "").trim();
      if (turnTxt.length < 600) {
        const inlineClassified = classifyBannerText(turnTxt);
        if (inlineClassified) {
          if (inlineClassified.kind !== "MODEL_FALLBACK" || !ignoreModelFallback) {
            return inlineClassified;
          }
        }
      } else if (
        /something went wrong while generating|network error occurred|error in message stream/i.test(
          turnTxt
        )
      ) {
        return {
          kind: "TURN_ERROR",
          detail: "ChatGPT reported a stream error mid-reply. Regenerate/fix, then click ▶ Play."
        };
      }
    }

    // 6. Terminal Pro/Research "Thinking failed" / "Research failed" short status
    const isNewAssistant =
      snap?.latestAssistantText &&
      (!anchorRef ||
        (snap.lastAssistantId && snap.lastAssistantId !== anchorRef.lastAssistantId) ||
        snap.lastAssistantHash !== anchorRef.lastAssistantHash);

    if (isNewAssistant) {
      const cleanReply = snap.latestAssistantText.replace(/\s+/g, " ").trim();
      if (
        cleanReply.length > 0 &&
        cleanReply.length < 140 &&
        /^(thinking failed|research failed|failed to think)\b/i.test(cleanReply)
      ) {
        return {
          kind: "TURN_ERROR",
          detail: `ChatGPT reported "${cleanReply}". Click Try again on the turn or click ▶ Play to retry.`
        };
      }
    }

    return null;
  }

  function hasFreshTurnError(snap) {
    return Boolean(classifyTurnOrPageIssue(snap));
  }

  // --- Durable Conversation UUID Binding ---

  function extractDurableConvUuid(pathname) {
    if (/\/c\/[^/]*:/.test(pathname || "")) return null;
    const m = (pathname || "").match(
      /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$|\?)/i
    );
    return m ? m[1].toLowerCase() : null;
  }

  function bindCurrentConversation() {
    runtime.boundConvUuid = extractDurableConvUuid(window.location.pathname);
  }

  function checkConversationSwitch() {
    const currentUuid = extractDurableConvUuid(window.location.pathname);
    if (!runtime.boundConvUuid) {
      if (currentUuid) {
        runtime.boundConvUuid = currentUuid;
        syncState(true);
      }
      return false;
    }
    if (currentUuid && currentUuid !== runtime.boundConvUuid) {
      pauseWithError("Paused: switched to a different conversation.");
      return true;
    }
    return false;
  }

  // --- Verified Prompt Sender + Concurrent Account Stream Slot Backoff ---

  async function trySubmitCurrentEditor(promptText, token, verifyDurationMs = 950) {
    const liveEditor = getEditor();
    if (!liveEditor) return { submitted: false, insertedOk: false };

    if (!editorMatchesPrompt(liveEditor, promptText)) {
      setEditorText(liveEditor, promptText);
    }

    const insertedOk = editorMatchesPrompt(liveEditor, promptText);
    const sendBtn = await waitForSendButton(1300);
    if (token !== runToken || runtime.pauseRequested) {
      return { submitted: false, insertedOk, abortedBeforeClick: true };
    }

    // Enter atomic critical send verification window: Pause requests buffer in runtime.pauseRequested
    // until we deterministically verify whether the click submitted the prompt!
    inCriticalSendWindow = true;
    try {
      if (sendBtn) {
        triggerFullClick(sendBtn);
      } else {
        liveEditor.focus();
        liveEditor.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "Enter",
            code: "Enter",
            keyCode: 13,
            which: 13,
            bubbles: true,
            cancelable: true
          })
        );
        const form = liveEditor.closest("form");
        if (form && typeof form.requestSubmit === "function") {
          try {
            form.requestSubmit();
          } catch (_e) {}
        }
      }

      const verifyStart = Date.now();
      while (Date.now() - verifyStart < verifyDurationMs) {
        if (token !== runToken) return { submitted: false, insertedOk };
        const snapNow = captureTurnSnapshot();
        const nowGen = isGenerating(snapNow);
        const currentEd = getEditor();
        const promptCleared = insertedOk && currentEd && isEditorEmpty(currentEd);

        if (
          nowGen ||
          snapNow.isThinking ||
          promptCleared ||
          hasNewUserTurnAppeared(turnAnchor, snapNow) ||
          hasGenuineNewAssistantReply(turnAnchor, snapNow)
        ) {
          return { submitted: true, insertedOk, nowGen, snapNow };
        }
        await new Promise((r) => setTimeout(r, 120));
      }

      return { submitted: false, insertedOk, sendBtnFound: Boolean(sendBtn) };
    } finally {
      inCriticalSendWindow = false;
    }
  }

  function finalizeDeferredPauseAfterSend(outcome, preSendAttemptIncremented) {
    const reqMode = runtime.pauseRequestedMode || "now";
    const reqStop = Boolean(runtime.pauseStopGeneration);
    runtime.pauseRequested = false;
    runtime.pauseRequestedMode = null;
    runtime.pauseStopGeneration = false;

    if (outcome?.submitted) {
      runtime.stepSent = true;
      if (outcome.nowGen) runtime.sawGenerating = true;
      if (config.mode === "queue" && runtime.activeStepId) {
        patchQueueItem(runtime.activeStepId, { status: "running", error: null });
      }
      recalculateQueueProgress();
      runtime.waitStartTime = Date.now();
      runtime.stepStartTime = Date.now();
      runtime.slotRetryAt = 0;
      runtime.lastDomChangeTime = Date.now();
      if (outcome.snapNow) runtime.lastSignature = outcome.snapNow.signature;

      const activeItem =
        config.mode === "queue" ? getQueueItemById(runtime.activeStepId) : null;
      const stepLabel = activeItem
        ? `#${runtime.displayStep} "${shortTitle(activeItem.title)}"`
        : `Step ${runtime.displayStep}/${runtime.totalSteps}`;

      if (reqMode === "after_turn") {
        runtime.status = "PAUSING_AFTER_TURN";
        runtime.detail = `Sent ${stepLabel} — pausing cleanly after reply finishes...`;
        startKeepAlivePort();
        syncState(true);
      } else {
        const stoppedGen = reqStop ? stopActiveGenerationOnPage() : false;
        clearTimers();
        runtime.pausedFromStatus =
          outcome.nowGen || outcome.snapNow?.isThinking ? "STREAMING" : "WAITING_START";
        runtime.pausedCooldownMs = 0;
        runtime.pausedBackoffMs = 0;
        runtime.pausedStoppedGeneration = stoppedGen;
        runtime.status = "PAUSED";
        stopKeepAlivePort();
        pauseSnapshot = capturePauseSnapshot(outcome.snapNow);
        runtime.detail = stoppedGen
          ? `Stopped generation & paused after sending ${stepLabel}.`
          : `Paused immediately after sending ${stepLabel} (reply in flight).`;
        syncState(true);
      }
      return true;
    }

    // Prompt was NOT submitted before pause resolved -> revert cleanly to pending!
    runtime.stepSent = false;
    if (config.mode === "queue" && runtime.activeStepId) {
      const item = getQueueItemById(runtime.activeStepId);
      const revertedAttempts = preSendAttemptIncremented
        ? Math.max(0, (item?.attempts || 1) - 1)
        : item?.attempts || 0;
      patchQueueItem(runtime.activeStepId, {
        status: "pending",
        attempts: revertedAttempts,
        error: null
      });
      runtime.activeStepId = null;
      recalculateQueueProgress();
    }
    clearTimers();
    runtime.pausedFromStatus = "PRE_SEND";
    runtime.pausedCooldownMs = 0;
    runtime.pausedBackoffMs = 0;
    runtime.pausedStoppedGeneration = false;
    runtime.status = "PAUSED";
    stopKeepAlivePort();
    pauseSnapshot = capturePauseSnapshot();
    runtime.detail = `Paused before Step ${runtime.displayStep} was submitted.`;
    syncState(true);
    return false;
  }

  function transitionAfterSuccessfulSubmit(nowGen, snapNow) {
    const wasContinuationPrompt = Boolean(runtime.pendingContinuationPrompt);
    runtime.pendingContinuationPrompt = null;
    runtime.stepSent = true;
    runtime.pausedFromStatus = null;
    runtime.pausedCooldownMs = 0;
    runtime.pausedStoppedGeneration = false;
    pauseSnapshot = null;
    if (nowGen) runtime.sawGenerating = true;
    if (config.mode === "queue" && runtime.activeStepId) {
      patchQueueItem(runtime.activeStepId, { status: "running", error: null });
    }
    recalculateQueueProgress();

    const activeItem =
      config.mode === "queue" ? getQueueItemById(runtime.activeStepId) : null;
    const stepLabel = activeItem
      ? `#${runtime.displayStep} "${shortTitle(activeItem.title)}"`
      : `Step ${runtime.displayStep}/${runtime.totalSteps}`;

    const isStreamingNow = Boolean(nowGen || snapNow?.isThinking);
    if (isStreamingNow && runtime.continueReturnToGracefulPause) {
      runtime.status = "PAUSING_AFTER_TURN";
      runtime.continueReturnToGracefulPause = false;
    } else {
      runtime.status = isStreamingNow ? "STREAMING" : "WAITING_START";
    }

    runtime.waitStartTime = Date.now();
    runtime.stepStartTime = Date.now();
    if (!runtime.stepInitialStartTime) {
      runtime.stepInitialStartTime = runtime.stepStartTime;
    }
    runtime.slotRetryAt = 0;
    lastRawMainMutationAt = Date.now();
    runtime.lastDomChangeTime = lastRawMainMutationAt;
    runtime.lastSignature = snapNow ? snapNow.signature : runtime.lastSignature;

    if (wasContinuationPrompt) {
      runtime.detail = isStreamingNow
        ? `${stepLabel}: continuing truncated code (${runtime.autoContinueCount}/${MAX_AUTO_CONTINUES_PER_STEP})...`
        : `${stepLabel}: sent code-continuation prompt (${runtime.autoContinueCount}/${MAX_AUTO_CONTINUES_PER_STEP})...`;
      emitRunLog("AUTO_CONTINUE_PROMPT_SENT", { detail: runtime.detail });
    } else {
      runtime.detail = isStreamingNow
        ? `${stepLabel}: ChatGPT is responding...`
        : `Sent ${stepLabel}. Awaiting reply...`;
      emitRunLog("STEP_SENT", { detail: runtime.detail });
    }
    syncState(true);
  }

  async function sendPromptToChat(promptInfo, token) {
    const promptText = promptInfo.prompt;
    const waitIdleStart = Date.now();
    while (isGenerating() && Date.now() - waitIdleStart < 4000) {
      if (token !== runToken || runtime.pauseRequested) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    if (token !== runToken) return false;
    if (runtime.pauseRequested) {
      return finalizeDeferredPauseAfterSend({ submitted: false }, false);
    }

    if (isGenerating()) {
      runtime.sawGenerating = true;
      runtime.status = "STREAMING";
      runtime.lastDomChangeTime = Date.now();
      runtime.detail = "ChatGPT is still generating; waiting to send next step...";
      syncState(false);
      return false;
    }

    let editor = getEditor();
    const waitEdStart = Date.now();
    while (!editor && Date.now() - waitEdStart < 6000) {
      if (token !== runToken || runtime.pauseRequested) break;
      await new Promise((r) => setTimeout(r, 150));
      editor = getEditor();
    }

    if (token !== runToken) return false;
    if (runtime.pauseRequested) {
      return finalizeDeferredPauseAfterSend({ submitted: false }, false);
    }

    if (!editor) {
      pauseWithError("ChatGPT input box not found. Make sure you are signed in on chatgpt.com.");
      return false;
    }

    const initialSnap = captureTurnSnapshot();
    turnAnchor = buildSerializableAnchor(initialSnap);
    baselineAlertSet = snapshotExistingAlerts();
    runtime.sawGenerating = false;
    runtime.stepSent = false;
    runtime.stepCredited = false;
    runtime.manualKickoffAwaitingUser = false;
    runtime.autoContinueCount = 0;
    runtime.preContinueAssistantLen = 0;
    runtime.continueStartedAt = 0;
    runtime.continueReturnToGracefulPause = false;
    runtime.lastContinueClickedLen = -1;
    runtime.lastFenceContinueHash = "";
    runtime.pendingContinuationPrompt = null;
    runtime.stepInitialStartTime = Date.now();
    runtime.stepStartTime = runtime.stepInitialStartTime;
    runtime.lastElapsedRenderSec = -1;
    runtime.lastSlotRenderSec = -1;
    runtime.sentCompact = compactText(promptText);

    let attemptIncremented = false;
    if (config.mode === "queue" && promptInfo.id) {
      const target = getQueueItemById(promptInfo.id);
      const nextAttempts = (target?.attempts || 0) + 1;
      runtime.activeStepId = promptInfo.id;
      patchQueueItem(promptInfo.id, {
        status: "sending",
        attempts: nextAttempts,
        startedAt: Date.now(),
        error: null
      });
      attemptIncremented = true;
    }
    recalculateQueueProgress();
    syncState(false);

    let lastInsertedOk = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (token !== runToken) return false;
      if (runtime.pauseRequested) {
        return finalizeDeferredPauseAfterSend({ submitted: false }, attemptIncremented);
      }

      const outcome = await trySubmitCurrentEditor(promptText, token, 950);
      if (token !== runToken) return false;
      lastInsertedOk = outcome.insertedOk;

      if (runtime.pauseRequested) {
        return finalizeDeferredPauseAfterSend(outcome, attemptIncremented);
      }

      if (outcome.submitted) {
        transitionAfterSuccessfulSubmit(outcome.nowGen, outcome.snapNow);
        return true;
      }
    }

    const snapCheck = captureTurnSnapshot();
    const issueAfterSend = classifyTurnOrPageIssue(snapCheck);
    if (issueAfterSend) {
      handleDetectedPageIssue(issueAfterSend, snapCheck);
      return false;
    }

    const stillInBox = lastInsertedOk || editorMatchesPrompt(getEditor(), promptText);
    if (stillInBox) {
      runtime.stepSent = false;
      runtime.status = "WAITING_ACCOUNT_SLOT";
      runtime.slotRetryAt = Date.now() + SLOT_RETRY_INTERVAL_MS;
      runtime.lastSlotRenderSec = 5;
      runtime.detail = `Step ${runtime.displayStep}/${runtime.totalSteps}: waiting for ChatGPT stream slot (retry in 5s)...`;
      syncState(true);
      return true;
    }

    pauseWithError("Could not insert prompt into ChatGPT input box.", "TURN_ERROR");
    return false;
  }

  // Phase 4A: Sends a seamless continuation prompt when a long reply stops inside an unclosed code block
  async function sendAutoContinuationPrompt(snapBeforeContinue, returnToGracefulPause) {
    const myToken = ++runToken;
    turnAnchor = buildSerializableAnchor(snapBeforeContinue || captureTurnSnapshot());
    baselineAlertSet = snapshotExistingAlerts();
    runtime.sawGenerating = false;
    runtime.stepSent = false;
    runtime.stepCredited = false;
    runtime.continueReturnToGracefulPause = Boolean(returnToGracefulPause);
    runtime.pendingContinuationPrompt = FENCE_CONTINUE_PROMPT;
    runtime.sentCompact = compactText(FENCE_CONTINUE_PROMPT);
    runtime.status = "SENDING";
    runtime.detail = `Step ${runtime.displayStep}/${runtime.totalSteps}: sending continuation for unclosed code block (${runtime.autoContinueCount}/${MAX_AUTO_CONTINUES_PER_STEP})...`;
    syncState(true);

    let lastInsertedOk = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (myToken !== runToken) return false;
      if (runtime.pauseRequested) {
        return finalizeDeferredPauseAfterSend({ submitted: false }, false);
      }

      const outcome = await trySubmitCurrentEditor(FENCE_CONTINUE_PROMPT, myToken, 950);
      if (myToken !== runToken) return false;
      lastInsertedOk = outcome.insertedOk;

      if (runtime.pauseRequested) {
        return finalizeDeferredPauseAfterSend(outcome, false);
      }

      if (outcome.submitted) {
        transitionAfterSuccessfulSubmit(outcome.nowGen, outcome.snapNow);
        return true;
      }
    }

    const snapCheck = captureTurnSnapshot();
    const contIssue = classifyTurnOrPageIssue(snapCheck);
    if (contIssue) {
      runtime.pendingContinuationPrompt = null;
      handleDetectedPageIssue(contIssue, snapCheck);
      return false;
    }

    const stillInBox =
      lastInsertedOk || editorMatchesPrompt(getEditor(), FENCE_CONTINUE_PROMPT);
    if (stillInBox) {
      runtime.status = "WAITING_ACCOUNT_SLOT";
      runtime.slotRetryAt = Date.now() + SLOT_RETRY_INTERVAL_MS;
      runtime.lastSlotRenderSec = 5;
      runtime.detail = `Step ${runtime.displayStep}/${runtime.totalSteps}: waiting for stream slot to continue code block...`;
      syncState(true);
      return true;
    }

    runtime.pendingContinuationPrompt = null;
    pauseWithError("Could not submit code-continuation prompt.", "TURN_ERROR");
    return false;
  }

  async function evaluateAccountSlotTick() {
    if (runtime.status !== "WAITING_ACCOUNT_SLOT" || slotRetryInFlight) return;
    if (checkConversationSwitch()) return;
    if (checkMaxWaitExceeded()) return;

    const nowGen = isGenerating();
    const snap = captureTurnSnapshot();

    const slotIssue = classifyTurnOrPageIssue(snap);
    if (slotIssue) {
      handleDetectedPageIssue(slotIssue, snap);
      return;
    }

    if (
      nowGen ||
      snap.isThinking ||
      hasNewUserTurnAppeared(turnAnchor, snap) ||
      hasGenuineNewAssistantReply(turnAnchor, snap)
    ) {
      transitionAfterSuccessfulSubmit(nowGen, snap);
      return;
    }

    // If user muted or deleted this step in Queue Manager while waiting for slot, advance cleanly!
    const promptText = getActiveSlotPromptText();
    if (!promptText) {
      runtime.activeStepId = null;
      triggerNextStep();
      return;
    }

    const remMs = runtime.slotRetryAt - Date.now();
    const remSec = Math.max(0, Math.ceil(remMs / 1000));

    if (remSec > 0) {
      if (remSec !== runtime.lastSlotRenderSec) {
        runtime.lastSlotRenderSec = remSec;
        runtime.detail = `Step ${runtime.displayStep}/${runtime.totalSteps}: waiting for ChatGPT stream slot (retry in ${remSec}s)...`;
        syncState(false);
      }
      return;
    }

    slotRetryInFlight = true;
    const myToken = runToken;
    try {
      runtime.detail = `Step ${runtime.displayStep}/${runtime.totalSteps}: retrying send...`;
      syncState(false);

      const outcome = await trySubmitCurrentEditor(promptText, myToken, 800);
      if (myToken !== runToken) return;
      if (runtime.pauseRequested) {
        finalizeDeferredPauseAfterSend(outcome, false);
        return;
      }
      if (runtime.status !== "WAITING_ACCOUNT_SLOT") return;

      if (outcome.submitted) {
        transitionAfterSuccessfulSubmit(outcome.nowGen, outcome.snapNow);
      } else {
        runtime.slotRetryAt = Date.now() + SLOT_RETRY_INTERVAL_MS;
        runtime.lastSlotRenderSec = 5;
        runtime.detail = `Step ${runtime.displayStep}/${runtime.totalSteps}: waiting for ChatGPT stream slot (retry in 5s)...`;
        syncState(false);
      }
    } finally {
      slotRetryInFlight = false;
    }
  }

  // --- Core Automation State Machine ---

  function getMaxWaitMs() {
    const rawMin = Number(config.maxWaitMinutes);
    if (Number.isNaN(rawMin)) return 90 * 60 * 1000;
    if (rawMin <= 0) return 0;
    return Math.min(720, rawMin) * 60 * 1000;
  }

  function clearTimers() {
    if (cooldownInterval) {
      clearInterval(cooldownInterval);
      cooldownInterval = null;
    }
  }

  function pauseWithError(msg, logEvent = "STEP_FAILED", resetHint = "") {
    runToken += 1;
    runtime.pauseRequested = false;
    runtime.pauseRequestedMode = null;
    runtime.pauseStopGeneration = false;
    if (resetHint) {
      runtime.lastCapResetHint = resetHint;
    }
    clearTimers();
    let dur = 0;
    if (config.mode === "queue" && runtime.activeStepId && !runtime.stepCredited) {
      const refStart = runtime.stepInitialStartTime || runtime.stepStartTime;
      dur = refStart ? Math.max(0, Date.now() - refStart) : 0;
      patchQueueItem(runtime.activeStepId, {
        status: "failed",
        durationMs: dur,
        error: msg
      });
    }
    runtime.pausedFromStatus = runtime.status;
    runtime.pausedStoppedGeneration = false;
    runtime.status = "ERROR";
    stopKeepAlivePort();
    pauseSnapshot = capturePauseSnapshot();
    runtime.detail = msg;
    emitRunLog(logEvent, { status: "ERROR", durationMs: dur, detail: msg });
    latchAutopilotTabBadge("ERROR");
    syncState(true);
  }

  function pauseForModelFallback(issue) {
    runToken += 1;
    runtime.pauseRequested = false;
    runtime.pauseRequestedMode = null;
    runtime.pauseStopGeneration = false;
    if (issue?.resetHint) {
      runtime.lastCapResetHint = issue.resetHint;
    }
    if (config.mode === "queue" && runtime.activeStepId && !runtime.stepCredited && !runtime.stepSent) {
      patchQueueItem(runtime.activeStepId, { status: "pending", error: null });
      runtime.activeStepId = null;
      recalculateQueueProgress();
    }
    clearTimers();
    runtime.pausedFromStatus = runtime.status;
    runtime.pausedStoppedGeneration = false;
    runtime.status = "PAUSED";
    stopKeepAlivePort();
    pauseSnapshot = capturePauseSnapshot();
    runtime.detail =
      issue?.detail ||
      "Paused: ChatGPT switched to a fallback model. Switch model or click ▶ Play to continue anyway.";
    emitRunLog("MODEL_FALLBACK_PAUSED", { status: "PAUSED", detail: runtime.detail });
    syncState(true);
  }

  function enterRateLimitBackoff(issue, snap) {
    runtime.rateLimitRetryCount = (runtime.rateLimitRetryCount || 0) + 1;
    if (runtime.rateLimitRetryCount > MAX_RATE_LIMIT_RETRIES_PER_STEP) {
      pauseWithError(
        `Rate limit persisted after ${MAX_RATE_LIMIT_RETRIES_PER_STEP} automatic retries. Wait a couple of minutes, then click ▶ Play.`,
        "RATE_LIMIT_EXHAUSTED"
      );
      return;
    }

    runToken += 1;
    clearTimers();
    clearLatchedAutopilotTabBadge();
    // Snapshot current banners so the same rate-limit toast doesn't immediately re-trigger during countdown
    baselineAlertSet = snapshotExistingAlerts();

    const retryMs = Math.max(15000, Number(issue?.retryAfterMs) || RATE_LIMIT_DEFAULT_MS);
    const retrySec = Math.ceil(retryMs / 1000);

    runtime.status = "RATE_LIMIT_BACKOFF";
    runtime.rateLimitRetryAt = Date.now() + retryMs;
    runtime.lastRateLimitRenderSec = retrySec;
    runtime.detail = `Rate-limited — auto-retrying Step ${runtime.displayStep}/${Math.max(1, runtime.totalSteps)} in ${retrySec}s (attempt ${runtime.rateLimitRetryCount}/${MAX_RATE_LIMIT_RETRIES_PER_STEP})...`;
    emitRunLog("RATE_LIMIT_BACKOFF", {
      status: "RATE_LIMIT_BACKOFF",
      detail: runtime.detail
    });
    startKeepAlivePort();
    syncState(true);
  }

  function findInlineTurnRetryButton(snap) {
    const turnEl = snap?.lastTurnEl;
    if (!turnEl) return null;
    const btns = turnEl.querySelectorAll("button");
    for (const btn of btns) {
      if (!isButtonInteractiveAndUndimmed(btn)) continue;
      const aria = (btn.getAttribute("aria-label") || "").trim();
      const txt = (btn.textContent || "").trim();
      const testId = (btn.getAttribute("data-testid") || "").toLowerCase();
      if (
        testId.includes("regenerate") ||
        /^(try again|regenerate)$/i.test(txt) ||
        /^(try again|regenerate response)$/i.test(aria)
      ) {
        return btn;
      }
    }
    return null;
  }

  async function evaluateRateLimitBackoffTick() {
    if (runtime.status !== "RATE_LIMIT_BACKOFF" || slotRetryInFlight) return;
    if (checkConversationSwitch()) return;

    const snap = captureTurnSnapshot();
    const nowGen = isGenerating(snap);

    // Check if a hard Usage Cap appeared during backoff
    const freshIssue = classifyTurnOrPageIssue(snap);
    if (freshIssue && (freshIssue.kind === "USAGE_CAP" || freshIssue.kind === "MODEL_FALLBACK")) {
      handleDetectedPageIssue(freshIssue, snap);
      return;
    }

    if (nowGen || snap.isThinking) {
      transitionAfterSuccessfulSubmit(nowGen, snap);
      return;
    }

    const remMs = (runtime.rateLimitRetryAt || 0) - Date.now();
    const remSec = Math.max(0, Math.ceil(remMs / 1000));
    if (remSec > 0) {
      if (remSec !== runtime.lastRateLimitRenderSec) {
        runtime.lastRateLimitRenderSec = remSec;
        runtime.detail = `Rate-limited — auto-retrying Step ${runtime.displayStep}/${Math.max(1, runtime.totalSteps)} in ${remSec}s (attempt ${runtime.rateLimitRetryCount}/${MAX_RATE_LIMIT_RETRIES_PER_STEP})...`;
        syncState(false);
      }
      return;
    }

    // Backoff timer finished! Try inline "Try again" button if user turn had already mounted, else re-queue & send!
    slotRetryInFlight = true;
    try {
      baselineAlertSet = snapshotExistingAlerts();
      if (runtime.stepSent && !runtime.stepCredited) {
        const inlineRetryBtn = findInlineTurnRetryButton(snap);
        if (inlineRetryBtn) {
          runtime.status = "WAITING_START";
          runtime.waitStartTime = Date.now();
          runtime.stepStartTime = Date.now();
          runtime.lastDomChangeTime = Date.now();
          runtime.detail = `Step ${runtime.displayStep}/${runtime.totalSteps}: retrying turn after rate-limit backoff...`;
          triggerFullClick(inlineRetryBtn);
          syncState(true);
          return;
        }
      }

      if (config.mode === "queue" && runtime.activeStepId && !runtime.stepCredited) {
        patchQueueItem(runtime.activeStepId, { status: "pending", error: null });
        runtime.activeStepId = null;
        recalculateQueueProgress();
      }
      runtime.stepSent = false;
      turnAnchor = buildSerializableAnchor(snap);
      await triggerNextStep();
    } finally {
      slotRetryInFlight = false;
    }
  }

  function handleDetectedPageIssue(issue, snap) {
    if (!issue) return;
    if (issue.kind === "RATE_LIMIT") {
      enterRateLimitBackoff(issue, snap);
      return;
    }
    if (issue.kind === "MODEL_FALLBACK") {
      pauseForModelFallback(issue);
      return;
    }
    if (issue.kind === "USAGE_CAP") {
      pauseWithError(issue.detail, "USAGE_CAP_PAUSED", issue.resetHint || "");
      return;
    }
    pauseWithError(issue.detail || "ChatGPT reported a turn error.", "TURN_ERROR");
  }

  function finishRun(msg) {
    runToken += 1;
    runtime.pauseRequested = false;
    runtime.pauseRequestedMode = null;
    runtime.pauseStopGeneration = false;
    runtime.pausedFromStatus = null;
    runtime.pausedCooldownMs = 0;
    runtime.pausedBackoffMs = 0;
    runtime.pausedStoppedGeneration = false;
    runtime.rateLimitRetryCount = 0;
    runtime.rateLimitRetryAt = 0;
    runtime.stepSent = false;
    pauseSnapshot = null;
    clearTimers();
    runtime.activeStepId = null;
    runtime.status = "DONE";
    stopKeepAlivePort();
    recalculateQueueProgress();
    runtime.detail = msg;
    const totalDur = runtime.runStartedAt ? Math.max(0, Date.now() - runtime.runStartedAt) : 0;
    emitRunLog("RUN_COMPLETED", { status: "DONE", durationMs: totalDur, detail: msg });
    latchAutopilotTabBadge("DONE");
    syncState(true);
  }

  async function triggerNextStep() {
    if (runtime.status === "IDLE" || runtime.status === "DONE") return;

    // Check silent model-picker downgrade before dispatching the next step!
    const modelIssue = detectSilentModelPickerDowngrade();
    if (modelIssue) {
      pauseForModelFallback(modelIssue);
      return;
    }

    if (isGenerating()) {
      runtime.sawGenerating = true;
      runtime.status = "STREAMING";
      runtime.detail = "ChatGPT is still working...";
      syncState(false);
      return;
    }

    const nextInfo = getNextPromptInfo();
    if (!nextInfo) {
      finishRun(`Completed all ${Math.max(1, runtime.totalSteps)} step(s)!`);
      return;
    }

    const myToken = ++runToken;
    if (config.mode === "queue" && nextInfo.id) {
      runtime.activeStepId = nextInfo.id;
    }
    runtime.currentIndex = nextInfo.currentIndex;
    runtime.displayStep = nextInfo.displayStep;
    runtime.status = "SENDING";
    runtime.detail = `Sending #${nextInfo.displayStep} "${shortTitle(nextInfo.title)}"...`;
    syncState(true);

    await sendPromptToChat(nextInfo, myToken);
  }

  function evaluateCooldownTick() {
    if (runtime.status !== "COOLDOWN") {
      clearTimers();
      return;
    }
    if (checkConversationSwitch()) return;

    if (isGenerating()) {
      clearTimers();
      runtime.sawGenerating = true;
      runtime.status = "STREAMING";
      runtime.lastDomChangeTime = Date.now();
      runtime.detail = `Step ${runtime.displayStep}/${runtime.totalSteps}: generation resumed, waiting...`;
      syncState(false);
      return;
    }

    const upcoming = getNextPromptInfo();
    if (!upcoming) {
      clearTimers();
      finishRun(`All ${Math.max(1, runtime.totalSteps)} step(s) finished!`);
      return;
    }

    const remaining = Math.max(0, Math.ceil((runtime.cooldownEndTime - Date.now()) / 1000));
    runtime.cooldownRemaining = remaining;
    runtime.displayStep = upcoming.displayStep;
    runtime.currentIndex = upcoming.currentIndex;

    if (remaining <= 0) {
      clearTimers();
      triggerNextStep();
    } else {
      runtime.detail = `Next: #${upcoming.displayStep} "${shortTitle(upcoming.title, 20)}" in ${remaining}s...`;
      syncState(false);
    }
  }

  function startCooldownBeforeNext(snap) {
    if (shouldTriggerStopKeyword(snap)) {
      const stopPhrase = String(config.stopPhrase || "").trim();
      finishRun(`Stop keyword "${stopPhrase}" detected in closing prose. Project complete!`);
      return;
    }

    const upcoming = getNextPromptInfo();
    if (!upcoming) {
      finishRun(`All ${Math.max(1, runtime.totalSteps)} step(s) finished!`);
      return;
    }

    clearTimers();
    const delaySec = Math.max(1, Math.min(300, Number(config.delaySeconds) || 4));
    runtime.displayStep = upcoming.displayStep;
    runtime.currentIndex = upcoming.currentIndex;
    runtime.status = "COOLDOWN";
    runtime.cooldownRemaining = delaySec;
    runtime.cooldownEndTime = Date.now() + delaySec * 1000;
    runtime.detail = `Next: #${upcoming.displayStep} "${shortTitle(upcoming.title, 20)}" in ${delaySec}s...`;
    syncState(true);

    cooldownInterval = setInterval(evaluateCooldownTick, 450);
  }

  function updateLiveWorkingStatus(phaseLabel) {
    if (!runtime.stepStartTime) return;
    const elapsedMs = Date.now() - runtime.stepStartTime;
    const elapsedSec = Math.floor(elapsedMs / 1000);
    if (elapsedSec < 6 || elapsedSec - runtime.lastElapsedRenderSec < 2) return;
    runtime.lastElapsedRenderSec = elapsedSec;

    const activeItem =
      config.mode === "queue" ? getQueueItemById(runtime.activeStepId) : null;
    const prefix = activeItem
      ? `#${runtime.displayStep} "${shortTitle(activeItem.title, 18)}"`
      : `Step ${runtime.displayStep}/${runtime.totalSteps}`;

    runtime.detail = `${prefix}: ${phaseLabel} (${formatDuration(elapsedMs)})`;
    syncState(false);
  }

  function checkMaxWaitExceeded() {
    if (runtime.manualKickoffAwaitingUser) return false;
    const maxWaitMs = getMaxWaitMs();
    if (maxWaitMs <= 0) return false;
    const refTime = runtime.stepStartTime || runtime.waitStartTime;
    if (!refTime) return false;

    const elapsedMs = Date.now() - refTime;
    if (elapsedMs > maxWaitMs) {
      const mins = Math.round(maxWaitMs / 60000);
      pauseWithError(
        `Reached max wait limit (${mins} min). Increase "Max thinking / reply wait" or set 0 for ∞, then click Resume.`
      );
      return true;
    }
    return false;
  }

  function markCurrentStepCompleted() {
    const startRef = runtime.stepInitialStartTime || runtime.stepStartTime;
    const dur = startRef ? Math.max(0, Date.now() - startRef) : 0;
    let completedTitle = `Loop #${runtime.displayStep}`;

    if (config.mode === "queue") {
      if (runtime.activeStepId) {
        const activeIt = getQueueItemById(runtime.activeStepId);
        if (activeIt?.title) completedTitle = activeIt.title;
        patchQueueItem(runtime.activeStepId, {
          status: "completed",
          durationMs: dur,
          error: null
        });
        runtime.activeStepId = null;
      }
    } else {
      runtime.currentIndex += 1;
    }
    emitRunLog("STEP_COMPLETED", {
      stepNumber: runtime.displayStep,
      stepTitle: completedTitle,
      status: "completed",
      durationMs: dur,
      detail: `Completed "${completedTitle}" in ${formatDuration(dur)}`
    });
    runtime.stepCredited = true;
    runtime.stepSent = false;
    runtime.rateLimitRetryCount = 0;
    runtime.rateLimitRetryAt = 0;
    runtime.pendingContinuationPrompt = null;
    runtime.continueStartedAt = 0;
    runtime.continueReturnToGracefulPause = false;
    recalculateQueueProgress();
  }

  function completeGracefulPauseAfterTurn(snap) {
    if (turnAnchor !== null && !runtime.stepCredited) {
      markCurrentStepCompleted();
    }

    // Phase 4A: Code-stripped 400-char tail stop-keyword check
    if (shouldTriggerStopKeyword(snap)) {
      const stopPhrase = String(config.stopPhrase || "").trim();
      turnAnchor = buildSerializableAnchor(snap);
      finishRun(`Stop keyword "${stopPhrase}" detected in closing prose. Project complete!`);
      return;
    }

    const upcoming = getNextPromptInfo();
    if (!upcoming) {
      turnAnchor = buildSerializableAnchor(snap);
      finishRun(`All ${Math.max(1, runtime.totalSteps)} step(s) finished!`);
      return;
    }

    clearTimers();
    turnAnchor = buildSerializableAnchor(snap);
    runtime.pauseRequested = false;
    runtime.pauseRequestedMode = null;
    runtime.pauseStopGeneration = false;
    runtime.pausedFromStatus = "AFTER_TURN_COMPLETED";
    runtime.pausedCooldownMs = 0;
    runtime.pausedBackoffMs = 0;
    runtime.pausedStoppedGeneration = false;
    runtime.displayStep = upcoming.displayStep;
    runtime.currentIndex = upcoming.currentIndex;
    runtime.status = "PAUSED";
    stopKeepAlivePort();
    pauseSnapshot = capturePauseSnapshot(snap);
    runtime.detail = `Paused cleanly after reply. Next: #${upcoming.displayStep} "${shortTitle(upcoming.title, 20)}".`;
    latchAutopilotTabBadge("DONE");
    syncState(true);
  }

  // Phase 7D-1: Live Auto-Settle for Unaborted In-Flight Replies That Finish While PAUSED
  function evaluatePausedInFlightTurnSettle(snapOverride) {
    if (destroyed || !hasUnsettledPausedInFlightTurn()) return false;

    const now = Date.now();
    if (
      now < initialBootHydratingUntil &&
      !runtime.sawGenerating &&
      !passiveTracker.sawGenerating
    ) {
      return false;
    }

    const currentUuid = extractDurableConvUuid(window.location.pathname);
    if (runtime.boundConvUuid && currentUuid && currentUuid !== runtime.boundConvUuid) {
      return false;
    }

    const snap = snapOverride || captureTurnSnapshot();
    if (snap.signature !== runtime.lastSignature) {
      runtime.lastSignature = snap.signature;
      runtime.lastDomChangeTime = now;
    }

    // If user submitted manual side-prompts while paused, defer re-anchoring until explicit Play/Resume
    if (didManualUserTurnsOccurSincePause(pauseSnapshot, snap)) {
      return false;
    }

    const generating = isGenerating(snap);
    if (generating || snap.isThinking) {
      runtime.sawGenerating = true;
      runtime.lastDomChangeTime = now;
      return false;
    }

    // If user manually clicked ChatGPT's native Stop button on the page while paused, revert step to pending!
    if (now - passiveTracker.lastManualStopAt < 6000) {
      passiveTracker.lastManualStopAt = 0;
      if (config.mode === "queue" && runtime.activeStepId) {
        patchQueueItem(runtime.activeStepId, { status: "pending", error: null });
        runtime.activeStepId = null;
      }
      runtime.stepSent = false;
      runtime.pausedStoppedGeneration = true;
      runtime.pausedFromStatus = "PRE_SEND";
      recalculateQueueProgress();
      runtime.status = "PAUSED";
      stopKeepAlivePort();
      pauseSnapshot = capturePauseSnapshot(snap);
      runtime.detail = `Generation stopped while paused. Step ${runtime.displayStep}/${Math.max(1, runtime.totalSteps)} ready to resume.`;
      syncState(true);
      return true;
    }

    // Check fresh turn error / usage cap on the in-flight turn
    const turnIssue = classifyTurnOrPageIssue(
      snap,
      baselineAlertSet,
      turnAnchor,
      { ignoreModelFallback: true }
    );
    if (turnIssue) {
      const logEv = turnIssue.kind === "USAGE_CAP" ? "USAGE_CAP_PAUSED" : "TURN_ERROR";
      pauseWithError(
        turnIssue.detail || "ChatGPT reported an error on this reply.",
        logEv,
        turnIssue.resetHint || ""
      );
      return true;
    }

    if (!hasGenuineNewAssistantReply(turnAnchor, snap)) {
      return false;
    }

    if (!getEditor()) return false;

    const latestActivityAt = Math.max(
      runtime.lastDomChangeTime || 0,
      lastRawMainMutationAt || 0
    );
    const quietMs = now - latestActivityAt;
    const hasPostTurnControls =
      snap.hasFinishedActions || Boolean(findContinueGeneratingButton());
    const requiredQuietMs = hasPostTurnControls ? 2000 : 8000;
    const passiveAlreadySettled =
      passiveWatcherEnabled && passiveTracker.status === "PASSIVE_DONE";

    if (!passiveAlreadySettled && quietMs < requiredQuietMs) {
      return false;
    }

    // Reply verified complete while paused! Credit step, refresh turnAnchor + pauseSnapshot, and advance or finish!
    markCurrentStepCompleted();
    turnAnchor = buildSerializableAnchor(snap);

    if (shouldTriggerStopKeyword(snap)) {
      const stopPhrase = String(config.stopPhrase || "").trim();
      finishRun(`Stop keyword "${stopPhrase}" detected in closing prose. Project complete!`);
      return true;
    }

    const upcoming = getNextPromptInfo();
    if (!upcoming) {
      const hasSkipped =
        config.mode === "queue" &&
        queueItems.some((i) => i.enabled !== false && i.status === "skipped");
      finishRun(
        hasSkipped
          ? `All ${Math.max(1, runtime.totalSteps)} step(s) finished!`
          : `Completed all ${Math.max(1, runtime.totalSteps)} step(s)!`
      );
      return true;
    }

    runtime.pauseRequested = false;
    runtime.pauseRequestedMode = null;
    runtime.pauseStopGeneration = false;
    runtime.pausedFromStatus = "AFTER_TURN_COMPLETED";
    runtime.pausedCooldownMs = 0;
    runtime.pausedBackoffMs = 0;
    runtime.pausedStoppedGeneration = false;
    runtime.displayStep = upcoming.displayStep;
    runtime.currentIndex = upcoming.currentIndex;
    runtime.status = "PAUSED";
    stopKeepAlivePort();
    pauseSnapshot = capturePauseSnapshot(snap);
    const contNote = findContinueGeneratingButton() ? " (Continue available)" : "";
    runtime.detail = `Reply finished while paused${contNote}. Next: #${upcoming.displayStep} "${shortTitle(upcoming.title, 20)}".`;
    latchAutopilotTabBadge("DONE");
    syncState(true);
    return true;
  }

  function tick() {
    if (destroyed) return;

    if (!ACTIVE_STATUSES.includes(runtime.status)) {
      if (
        passiveWatcherEnabled &&
        (passiveTracker.status === "PASSIVE_WORKING" ||
          passiveTracker.autopilotWasActive ||
          window.location.pathname !== passiveTracker.boundPathname)
      ) {
        evaluatePassiveTurnTick();
      }
      if (hasUnsettledPausedInFlightTurn()) {
        evaluatePausedInFlightTurnSettle();
      }
      return;
    }

    if (runtime.status === "COOLDOWN") {
      evaluateCooldownTick();
      return;
    }

    if (runtime.status === "WAITING_ACCOUNT_SLOT") {
      evaluateAccountSlotTick();
      return;
    }

    if (runtime.status === "RATE_LIMIT_BACKOFF") {
      evaluateRateLimitBackoffTick();
      return;
    }

    if (
      runtime.status !== "WAITING_START" &&
      runtime.status !== "STREAMING" &&
      runtime.status !== "CONTINUING_REPLY" &&
      runtime.status !== "PAUSING_AFTER_TURN"
    ) {
      return;
    }

    if (checkConversationSwitch()) return;

    const snap = captureTurnSnapshot();
    if (snap.signature !== runtime.lastSignature) {
      runtime.lastSignature = snap.signature;
      lastRawMainMutationAt = Date.now();
      runtime.lastDomChangeTime = lastRawMainMutationAt;
    }

    const generating = isGenerating(snap);
    if (generating) {
      runtime.sawGenerating = true;
    }

    if (!generating && !snap.isThinking) {
      const detectedIssue = classifyTurnOrPageIssue(snap);
      if (detectedIssue) {
        handleDetectedPageIssue(detectedIssue, snap);
        return;
      }
    }

    // Phase 4A: CONTINUING_REPLY gate — waits for active streaming or character growth past preContinueAssistantLen
    // so already-mounted Copy/Thumbs buttons on the truncated half cannot prematurely end the turn!
    if (runtime.status === "CONTINUING_REPLY") {
      const currentCompactLen = snap.latestAssistantCompact.length;
      const hasGrown = currentCompactLen > (runtime.preContinueAssistantLen || 0);

      if (generating || snap.isThinking || hasGrown) {
        const targetStatus = runtime.continueReturnToGracefulPause
          ? "PAUSING_AFTER_TURN"
          : "STREAMING";
        runtime.continueReturnToGracefulPause = false;
        runtime.continueStartedAt = 0;
        runtime.status = targetStatus;
        runtime.lastDomChangeTime = Date.now();
        runtime.detail =
          targetStatus === "PAUSING_AFTER_TURN"
            ? `Step ${runtime.displayStep}/${runtime.totalSteps}: continuation streaming (${runtime.autoContinueCount}/${MAX_AUTO_CONTINUES_PER_STEP}) — pausing after reply...`
            : `Step ${runtime.displayStep}/${runtime.totalSteps}: continuation streaming (${runtime.autoContinueCount}/${MAX_AUTO_CONTINUES_PER_STEP})...`;
        syncState(true);
        return;
      }

      const waitedMs = Date.now() - (runtime.continueStartedAt || Date.now());
      if (waitedMs >= CONTINUE_STREAM_START_TIMEOUT_MS) {
        const shouldGracefulPause = Boolean(runtime.continueReturnToGracefulPause);
        runtime.continueStartedAt = 0;
        runtime.continueReturnToGracefulPause = false;

        // If native button click was ignored and an unclosed code fence still exists, fall back to continuation prompt
        if (
          config.autoContinueTruncated !== false &&
          runtime.autoContinueCount < MAX_AUTO_CONTINUES_PER_STEP &&
          snap.lastAssistantHash !== runtime.lastFenceContinueHash &&
          detectUnclosedCodeTruncation(snap)
        ) {
          runtime.autoContinueCount += 1;
          runtime.lastFenceContinueHash = snap.lastAssistantHash;
          sendAutoContinuationPrompt(snap, shouldGracefulPause);
          return;
        }

        if (shouldGracefulPause) {
          completeGracefulPauseAfterTurn(snap);
        } else {
          if (turnAnchor !== null && !runtime.stepCredited) {
            markCurrentStepCompleted();
          }
          startCooldownBeforeNext(snap);
        }
        return;
      }

      const remSec = Math.max(
        1,
        Math.ceil((CONTINUE_STREAM_START_TIMEOUT_MS - waitedMs) / 1000)
      );
      runtime.detail = `Step ${runtime.displayStep}/${runtime.totalSteps}: awaiting continuation stream (${remSec}s)...`;
      syncState(false);
      return;
    }

    if (runtime.status === "WAITING_START") {
      if (runtime.manualKickoffAwaitingUser && hasNewUserTurnAppeared(turnAnchor, snap)) {
        runtime.manualKickoffAwaitingUser = false;
        runtime.stepStartTime = Date.now();
        runtime.waitStartTime = Date.now();
      }

      if (generating || snap.isThinking || hasGenuineNewAssistantReply(turnAnchor, snap)) {
        runtime.manualKickoffAwaitingUser = false;
        if (!runtime.stepStartTime) runtime.stepStartTime = Date.now();
        if (config.mode === "queue" && runtime.activeStepId) {
          patchQueueItem(runtime.activeStepId, { status: "running", error: null });
        }
        const enterGraceful = Boolean(runtime.continueReturnToGracefulPause);
        runtime.continueReturnToGracefulPause = false;
        runtime.status = enterGraceful ? "PAUSING_AFTER_TURN" : "STREAMING";
        runtime.lastDomChangeTime = Date.now();
        runtime.detail = enterGraceful
          ? `Step ${runtime.displayStep}/${runtime.totalSteps}: continuing — pausing after reply...`
          : snap.isThinking && !hasGenuineNewAssistantReply(turnAnchor, snap)
            ? `Step ${runtime.displayStep}/${runtime.totalSteps}: ChatGPT is thinking...`
            : `Step ${runtime.displayStep}/${runtime.totalSteps}: ChatGPT is responding...`;
        syncState(false);
        return;
      }

      if (checkMaxWaitExceeded()) return;
      if (!runtime.manualKickoffAwaitingUser) {
        updateLiveWorkingStatus("thinking / preparing");
      }
      return;
    }

    if (runtime.status === "STREAMING" || runtime.status === "PAUSING_AFTER_TURN") {
      const isGracefulPausing = runtime.status === "PAUSING_AFTER_TURN";

      if (generating || snap.isThinking) {
        runtime.lastDomChangeTime = Date.now();
        if (checkMaxWaitExceeded()) return;
        const basePhase =
          snap.isThinking && snap.latestAssistantCompact.length === 0 ? "thinking" : "responding";
        updateLiveWorkingStatus(
          isGracefulPausing ? `${basePhase} — pausing after reply` : basePhase
        );
        return;
      }

      if (!hasGenuineNewAssistantReply(turnAnchor, snap)) {
        if (checkMaxWaitExceeded()) return;
        updateLiveWorkingStatus(
          isGracefulPausing ? "working — pausing after reply" : "thinking / working"
        );
        return;
      }

      if (!getEditor()) return;

      const quietMs = Date.now() - runtime.lastDomChangeTime;
      const requiredQuietMs = snap.hasFinishedActions ? 2000 : 8000;

      if (quietMs < requiredQuietMs) {
        return;
      }

      // Phase 4A: 1) Native "Continue generating" -> CONTINUING_REPLY gate; 2) Unclosed code-fence prompt fallback
      if (
        config.autoContinueTruncated !== false &&
        runtime.autoContinueCount < MAX_AUTO_CONTINUES_PER_STEP
      ) {
        const continueBtn = findContinueGeneratingButton();
        const curLen = snap.latestAssistantCompact.length;
        if (continueBtn && curLen !== runtime.lastContinueClickedLen) {
          runtime.autoContinueCount += 1;
          runtime.preContinueAssistantLen = curLen;
          runtime.lastContinueClickedLen = curLen;
          runtime.continueStartedAt = Date.now();
          runtime.continueReturnToGracefulPause = isGracefulPausing;
          runtime.status = "CONTINUING_REPLY";
          runtime.lastDomChangeTime = Date.now();
          runtime.detail = `Step ${runtime.displayStep}/${runtime.totalSteps}: auto-continuing reply (${runtime.autoContinueCount}/${MAX_AUTO_CONTINUES_PER_STEP})...`;
          triggerFullClick(continueBtn);
          syncState(true);
          return;
        }

        if (
          snap.lastAssistantHash !== runtime.lastFenceContinueHash &&
          detectUnclosedCodeTruncation(snap)
        ) {
          runtime.autoContinueCount += 1;
          runtime.lastFenceContinueHash = snap.lastAssistantHash;
          sendAutoContinuationPrompt(snap, isGracefulPausing);
          return;
        }
      }

      if (isGracefulPausing) {
        completeGracefulPauseAfterTurn(snap);
        return;
      }

      if (turnAnchor !== null && !runtime.stepCredited) {
        markCurrentStepCompleted();
      }
      startCooldownBeforeNext(snap);
    }
  }

  // --- Phase 3A Pause / Play / Cancel Engine ---

  function applyIncomingQueue(incomingItems, incomingRev) {
    if (!Array.isArray(incomingItems)) return;
    const prevById = new Map(queueItems.map((it) => [it.id, { ...it }]));
    const prevActive = runtime.activeStepId ? prevById.get(runtime.activeStepId) || null : null;
    const isRunOrPausedState =
      ACTIVE_STATUSES.includes(runtime.status) ||
      runtime.status === "PAUSED" ||
      runtime.status === "ERROR";

    queueItems = incomingItems.map((it) => {
      const copy = { ...it };
      const prev = copy.id ? prevById.get(copy.id) : null;
      const unDrainedPatch = copy.id ? pendingStepPatches.get(copy.id) : null;

      if (unDrainedPatch) {
        Object.assign(copy, unDrainedPatch);
        return copy;
      }

      if (!prev || !isRunOrPausedState) {
        return copy;
      }

      // Protect active in-flight or paused step telemetry unless an explicit RETRY_STEP reset it to "pending"
      if (prevActive && copy.id === prevActive.id) {
        const isExplicitRetryReset =
          copy.status === "pending" &&
          (prevActive.status === "failed" ||
            prevActive.status === "completed" ||
            prevActive.status === "skipped");
        if (!isExplicitRetryReset) {
          copy.status = prevActive.status;
          copy.attempts = Math.max(copy.attempts || 0, prevActive.attempts || 0);
          copy.startedAt = prevActive.startedAt ?? copy.startedAt;
          copy.durationMs = Math.max(copy.durationMs || 0, prevActive.durationMs || 0);
          copy.error = prevActive.error ?? copy.error;
        }
        return copy;
      }

      // Prevent stale UI snapshots from reverting already-settled steps back to "running" / "sending" / "pending"
      const prevIsSettled =
        prev.status === "completed" || prev.status === "failed" || prev.status === "skipped";
      if (prevIsSettled && (copy.status === "running" || copy.status === "sending")) {
        copy.status = prev.status;
        copy.attempts = Math.max(copy.attempts || 0, prev.attempts || 0);
        copy.startedAt = prev.startedAt ?? copy.startedAt;
        copy.durationMs = Math.max(copy.durationMs || 0, prev.durationMs || 0);
        copy.error = prev.error ?? copy.error;
      }

      return copy;
    });

    if (incomingRev !== undefined) queueRevision = incomingRev;
    recalculateQueueProgress();
  }

  function startAutomation(msg = {}) {
    if (msg.config) config = { ...config, ...msg.config };
    if (Array.isArray(msg.queueItems)) {
      queueItems = msg.queueItems.map((it) => ({ ...it }));
      if (msg.queueRevision !== undefined) queueRevision = msg.queueRevision;
    }

    runToken += 1;
    clearTimers();
    clearLatchedAutopilotTabBadge(false);

    if (config.mode !== "queue") {
      runtime.currentIndex = 0;
    }
    runtime.activeStepId = null;

    const firstStep = getNextPromptInfo();
    if (!firstStep) {
      pauseWithError(
        config.mode === "queue"
          ? "No pending enabled steps in this tab's queue."
          : "Enter a Recurring Progression Prompt before starting."
      );
      return;
    }

    bindCurrentConversation();
    pauseSnapshot = null;
    runtime.currentIndex = firstStep.currentIndex;
    runtime.displayStep = firstStep.displayStep;
    runtime.stepSent = false;
    runtime.stepCredited = false;
    runtime.pauseRequested = false;
    runtime.pauseRequestedMode = null;
    runtime.pauseStopGeneration = false;
    runtime.pausedFromStatus = null;
    runtime.pausedCooldownMs = 0;
    runtime.pausedBackoffMs = 0;
    runtime.pausedStoppedGeneration = false;
    runtime.rateLimitRetryCount = 0;
    runtime.rateLimitRetryAt = 0;
    runtime.lastRateLimitRenderSec = -1;
    runtime.lastCapResetHint = "";
    runtime.manualKickoffAwaitingUser = false;
    runtime.autoContinueCount = 0;
    runtime.preContinueAssistantLen = 0;
    runtime.continueStartedAt = 0;
    runtime.continueReturnToGracefulPause = false;
    runtime.lastContinueClickedLen = -1;
    runtime.lastFenceContinueHash = "";
    runtime.pendingContinuationPrompt = null;
    runtime.stepInitialStartTime = 0;
    runtime.quotaWarningNote = "";
    runtime.initialModelLabel = readCurrentModelLabel();
    runtime.currentModelLabel = runtime.initialModelLabel;
    runtime.runStartedAt = Date.now();
    runtime.slotRetryAt = 0;
    runtime.lastElapsedRenderSec = -1;
    runtime.lastSlotRenderSec = -1;

    const snap = captureTurnSnapshot();
    baselineAlertSet = snapshotExistingAlerts();
    runtime.lastSignature = snap.signature;
    runtime.lastDomChangeTime = Date.now();
    runtime.sawGenerating = false;

    emitRunLog("RUN_STARTED", {
      stepNumber: firstStep.displayStep,
      stepTitle: firstStep.title,
      status: "STARTING",
      detail: `Started ${config.mode === "queue" ? "Queue" : "Auto-Loop"} (${runtime.totalSteps} step(s))${runtime.initialModelLabel ? " on " + runtime.initialModelLabel : ""}`
    });

    startKeepAlivePort();

    if (isGenerating(snap) || snap.isThinking) {
      turnAnchor = null;
      runtime.stepCredited = true;
      runtime.sawGenerating = true;
      runtime.stepStartTime = Date.now();
      runtime.status = "STREAMING";
      runtime.detail = `Waiting for active reply to finish before #${firstStep.displayStep} "${shortTitle(firstStep.title)}"...`;
      syncState(true);
    } else if (config.sendImmediatelyIfIdle) {
      runtime.status = "SENDING";
      runtime.detail = `Starting #${firstStep.displayStep} "${shortTitle(firstStep.title)}"...`;
      syncState(true);
      triggerNextStep();
    } else {
      turnAnchor = buildSerializableAnchor(snap);
      runtime.stepCredited = true;
      runtime.manualKickoffAwaitingUser = true;
      runtime.sentCompact = "";
      runtime.stepStartTime = 0;
      runtime.waitStartTime = Date.now();
      runtime.status = "WAITING_START";
      runtime.detail = `Send your manual prompt; #${firstStep.displayStep} "${shortTitle(firstStep.title)}" runs next...`;
      syncState(true);
    }
  }

  function executeImmediatePause(opts = {}) {
    const stopGen = Boolean(opts.stopGeneration);
    if (runtime.status === "PAUSED") {
      if (stopGen && hasUnsettledPausedInFlightTurn()) {
        const stoppedNow = stopActiveGenerationOnPage();
        if (config.mode === "queue" && runtime.activeStepId) {
          patchQueueItem(runtime.activeStepId, { status: "pending", error: null });
          runtime.activeStepId = null;
        }
        runtime.stepSent = false;
        runtime.pausedStoppedGeneration = true;
        runtime.pausedFromStatus = "PRE_SEND";
        recalculateQueueProgress();
        runtime.status = "PAUSED";
        stopKeepAlivePort();
        pauseSnapshot = capturePauseSnapshot();
        runtime.detail = stoppedNow
          ? `Stopped ChatGPT generation & kept paused at Step ${runtime.displayStep}/${Math.max(1, runtime.totalSteps)}.`
          : `Marked in-flight turn stopped at Step ${runtime.displayStep}/${Math.max(1, runtime.totalSteps)}.`;
        emitRunLog("PAUSED", { status: "PAUSED", detail: runtime.detail });
        syncState(true);
      }
      return;
    }
    if (
      runtime.status === "IDLE" ||
      runtime.status === "DONE" ||
      runtime.status === "ERROR"
    ) {
      return;
    }

    // Atomic SENDING lock: if Send click is currently being verified, buffer immediate pause until resolved!
    if (
      (runtime.status === "SENDING" || runtime.status === "WAITING_ACCOUNT_SLOT") &&
      inCriticalSendWindow
    ) {
      runtime.pauseRequested = true;
      runtime.pauseRequestedMode = "now";
      runtime.pauseStopGeneration = stopGen;
      runtime.detail = "Verifying send before pausing immediately...";
      syncState(false);
      return;
    }

    runToken += 1;
    const prevStatus = runtime.status;
    runtime.pauseRequested = false;
    runtime.pauseRequestedMode = null;
    runtime.pauseStopGeneration = false;

    if (prevStatus === "COOLDOWN") {
      runtime.pausedFromStatus = "COOLDOWN";
      runtime.pausedStoppedGeneration = false;
      runtime.pausedBackoffMs = 0;
      runtime.pausedCooldownMs = Math.max(
        500,
        (runtime.cooldownEndTime || Date.now()) - Date.now()
      );
      runtime.cooldownRemaining = Math.max(1, Math.ceil(runtime.pausedCooldownMs / 1000));
      clearTimers();
      runtime.status = "PAUSED";
      stopKeepAlivePort();
      pauseSnapshot = capturePauseSnapshot();
      runtime.detail = `Paused cooldown (${runtime.cooldownRemaining}s left before Step ${runtime.displayStep}).`;
      emitRunLog("PAUSED", { status: "PAUSED", detail: runtime.detail });
      syncState(true);
      return;
    }

    if (prevStatus === "RATE_LIMIT_BACKOFF") {
      runtime.pausedFromStatus = "RATE_LIMIT_BACKOFF";
      runtime.pausedStoppedGeneration = false;
      runtime.pausedCooldownMs = 0;
      runtime.pausedBackoffMs = Math.max(
        1000,
        (runtime.rateLimitRetryAt || Date.now()) - Date.now()
      );
      const remSec = Math.max(1, Math.ceil(runtime.pausedBackoffMs / 1000));
      clearTimers();
      runtime.status = "PAUSED";
      stopKeepAlivePort();
      pauseSnapshot = capturePauseSnapshot();
      runtime.detail = `Paused rate-limit backoff (${remSec}s left before retrying Step ${runtime.displayStep}).`;
      emitRunLog("PAUSED", { status: "PAUSED", detail: runtime.detail });
      syncState(true);
      return;
    }

    if (runtime.manualKickoffAwaitingUser) {
      runtime.pausedFromStatus = "MANUAL_KICKOFF";
      runtime.pausedCooldownMs = 0;
      runtime.pausedBackoffMs = 0;
      runtime.pausedStoppedGeneration = false;
      clearTimers();
      runtime.status = "PAUSED";
      stopKeepAlivePort();
      pauseSnapshot = capturePauseSnapshot();
      runtime.detail = `Paused while awaiting your manual kick-off prompt (Step ${runtime.displayStep} queued).`;
      emitRunLog("PAUSED", { status: "PAUSED", detail: runtime.detail });
      syncState(true);
      return;
    }

    if (
      prevStatus === "WAITING_ACCOUNT_SLOT" ||
      (prevStatus === "SENDING" && !runtime.stepSent)
    ) {
      runtime.pausedFromStatus =
        prevStatus === "WAITING_ACCOUNT_SLOT" ? "WAITING_ACCOUNT_SLOT" : "PRE_SEND";
      runtime.pausedCooldownMs = 0;
      runtime.pausedBackoffMs = 0;
      runtime.pausedStoppedGeneration = false;
      runtime.stepSent = false;
      if (config.mode === "queue" && runtime.activeStepId) {
        patchQueueItem(runtime.activeStepId, { status: "pending", error: null });
        runtime.activeStepId = null;
        recalculateQueueProgress();
      }
      clearTimers();
      runtime.status = "PAUSED";
      stopKeepAlivePort();
      pauseSnapshot = capturePauseSnapshot();
      runtime.detail = `Paused before sending Step ${runtime.displayStep}/${Math.max(1, runtime.totalSteps)}.`;
      emitRunLog("PAUSED", { status: "PAUSED", detail: runtime.detail });
      syncState(true);
      return;
    }

    // Active turn in flight (STREAMING, WAITING_START, PAUSING_AFTER_TURN)
    const stoppedOnPage = stopGen ? stopActiveGenerationOnPage() : false;
    runtime.pausedFromStatus = prevStatus === "PAUSING_AFTER_TURN" ? "STREAMING" : prevStatus;
    runtime.pausedCooldownMs = 0;
    runtime.pausedBackoffMs = 0;
    runtime.pausedStoppedGeneration = stoppedOnPage;
    clearTimers();
    runtime.status = "PAUSED";
    stopKeepAlivePort();
    pauseSnapshot = capturePauseSnapshot();
    runtime.detail = stoppedOnPage
      ? `Stopped ChatGPT generation & paused at Step ${runtime.displayStep}/${Math.max(1, runtime.totalSteps)}.`
      : `Paused immediately at Step ${runtime.displayStep}/${Math.max(1, runtime.totalSteps)}.`;
    emitRunLog("PAUSED", { status: "PAUSED", detail: runtime.detail });
    syncState(true);
  }

  function requestGracefulPause() {
    if (
      runtime.status === "IDLE" ||
      runtime.status === "DONE" ||
      runtime.status === "PAUSED" ||
      runtime.status === "ERROR"
    ) {
      return;
    }

    if (
      runtime.status === "PAUSING_AFTER_TURN" ||
      (runtime.status === "CONTINUING_REPLY" && runtime.continueReturnToGracefulPause)
    ) {
      // Second pause click escalates to immediate pause!
      executeImmediatePause({ stopGeneration: false });
      return;
    }

    if (runtime.status === "CONTINUING_REPLY") {
      runtime.continueReturnToGracefulPause = true;
      runtime.detail = `Step ${runtime.displayStep}/${runtime.totalSteps}: finishing continuation, then pausing...`;
      syncState(true);
      return;
    }

    if (runtime.status === "SENDING") {
      if (inCriticalSendWindow) {
        runtime.pauseRequested = true;
        runtime.pauseRequestedMode = "after_turn";
        runtime.pauseStopGeneration = false;
        runtime.detail = "Verifying send — will pause after reply finishes...";
        syncState(false);
      } else {
        executeImmediatePause({ stopGeneration: false });
      }
      return;
    }

    // No assistant reply is in flight during COOLDOWN, WAITING_ACCOUNT_SLOT, RATE_LIMIT_BACKOFF, or manual kick-off -> pause immediately!
    if (
      runtime.status === "COOLDOWN" ||
      runtime.status === "WAITING_ACCOUNT_SLOT" ||
      runtime.status === "RATE_LIMIT_BACKOFF" ||
      runtime.manualKickoffAwaitingUser
    ) {
      executeImmediatePause({ stopGeneration: false });
      return;
    }

    // STREAMING or WAITING_START with prompt in flight -> enter PAUSING_AFTER_TURN!
    const activeItem =
      config.mode === "queue" ? getQueueItemById(runtime.activeStepId) : null;
    const stepLabel = activeItem
      ? `#${runtime.displayStep} "${shortTitle(activeItem.title, 18)}"`
      : `Step ${runtime.displayStep}/${Math.max(1, runtime.totalSteps)}`;

    runtime.status = "PAUSING_AFTER_TURN";
    runtime.lastElapsedRenderSec = -1;
    runtime.detail = `${stepLabel}: finishing reply, then pausing...`;
    startKeepAlivePort();
    syncState(true);
  }

  function cancelGracefulPause() {
    if (runtime.pauseRequested && runtime.pauseRequestedMode === "after_turn") {
      runtime.pauseRequested = false;
      runtime.pauseRequestedMode = null;
      runtime.pauseStopGeneration = false;
      runtime.detail = `Continuing Step ${runtime.displayStep}/${Math.max(1, runtime.totalSteps)}...`;
      syncState(false);
      return;
    }

    if (runtime.status === "CONTINUING_REPLY" && runtime.continueReturnToGracefulPause) {
      runtime.continueReturnToGracefulPause = false;
      runtime.detail = `Keep running: awaiting continuation stream (${runtime.autoContinueCount}/${MAX_AUTO_CONTINUES_PER_STEP})...`;
      syncState(true);
      return;
    }

    if (runtime.status !== "PAUSING_AFTER_TURN") return;

    const snap = captureTurnSnapshot();
    const gen = isGenerating(snap);
    runtime.status =
      gen || snap.isThinking || hasGenuineNewAssistantReply(turnAnchor, snap)
        ? "STREAMING"
        : "WAITING_START";
    runtime.lastElapsedRenderSec = -1;
    runtime.detail = `Keep running: Step ${runtime.displayStep}/${Math.max(1, runtime.totalSteps)} active...`;
    startKeepAlivePort();
    syncState(true);
  }

  function pauseAutomation(opts = {}) {
    if (opts?.immediate || opts?.stopGeneration) {
      executeImmediatePause(opts);
    } else {
      requestGracefulPause();
    }
  }

  function dispatchNextStepAfterResume() {
    const upcoming = getNextPromptInfo();
    if (!upcoming) {
      const hasSkipped =
        config.mode === "queue" &&
        queueItems.some((i) => i.enabled !== false && i.status === "skipped");
      finishRun(
        hasSkipped
          ? `All ${Math.max(1, runtime.totalSteps)} step(s) finished!`
          : `Completed all ${Math.max(1, runtime.totalSteps)} step(s)!`
      );
      return;
    }
    runtime.currentIndex = upcoming.currentIndex;
    runtime.displayStep = upcoming.displayStep;
    runtime.status = "SENDING";
    runtime.detail = `Advancing to #${upcoming.displayStep} "${shortTitle(upcoming.title)}"...`;
    startKeepAlivePort();
    triggerNextStep();
  }

  // Phase 3B / Phase 7B-1: 4-Branch Smart Resume with Unblocked State Transitions
  function resumeAutomation(msg = {}) {
    if (msg.config) config = { ...config, ...msg.config };
    if (Array.isArray(msg.queueItems)) {
      applyIncomingQueue(msg.queueItems, msg.queueRevision);
    }
    if (msg.retryStepId && runtime.activeStepId === msg.retryStepId) {
      runtime.activeStepId = null;
      runtime.stepSent = false;
      recalculateQueueProgress();
    }
    if (
      runtime.status === "PAUSING_AFTER_TURN" ||
      (runtime.status === "CONTINUING_REPLY" && runtime.continueReturnToGracefulPause)
    ) {
      cancelGracefulPause();
      return;
    }
    if (runtime.status !== "PAUSED" && runtime.status !== "ERROR") return;

    const prevStatus = runtime.status;
    const prevPausedFrom = runtime.pausedFromStatus;
    const savedPausedCooldownMs = Number(runtime.pausedCooldownMs) || 0;
    const savedPausedBackoffMs = Number(runtime.pausedBackoffMs) || 0;
    const wasStoppedGen = Boolean(runtime.pausedStoppedGeneration);
    const savedPauseSnap = pauseSnapshot;

    clearLatchedAutopilotTabBadge();
    bindCurrentConversation();
    baselineAlertSet = snapshotExistingAlerts();
    // Adopt the currently selected model on explicit user Play/Resume so intentional fallback continuation never re-pauses
    const liveModelOnResume = readCurrentModelLabel();
    if (liveModelOnResume) {
      runtime.initialModelLabel = liveModelOnResume;
      runtime.currentModelLabel = liveModelOnResume;
    }

    const snap = captureTurnSnapshot();
    const currentlyGenerating = isGenerating(snap);
    const manualPromptsAdded = didManualUserTurnsOccurSincePause(savedPauseSnap, snap);

    runtime.lastCapResetHint = "";
    runtime.pauseRequested = false;
    runtime.pauseRequestedMode = null;
    runtime.pauseStopGeneration = false;
    runtime.lastElapsedRenderSec = -1;
    emitRunLog("RESUMED", { status: "RESUMING", detail: `Resumed at Step ${runtime.displayStep}` });

    // --- Branch 1: Stream / Thinking Actively Running on Page ---
    if (currentlyGenerating || snap.isThinking) {
      pauseSnapshot = null;
      runtime.pausedFromStatus = null;
      runtime.pausedCooldownMs = 0;
      runtime.pausedBackoffMs = 0;
      runtime.pausedStoppedGeneration = false;

      if (
        manualPromptsAdded ||
        !runtime.stepSent ||
        runtime.stepCredited ||
        prevStatus === "ERROR" ||
        wasStoppedGen
      ) {
        // User submitted a manual prompt while paused and ChatGPT is still replying to it!
        // Ensure any uncredited queue step remains pending so it runs right after this manual stream ends.
        if (config.mode === "queue" && runtime.activeStepId && !runtime.stepCredited) {
          patchQueueItem(runtime.activeStepId, { status: "pending", error: null });
          runtime.activeStepId = null;
          recalculateQueueProgress();
        }
        runtime.stepSent = false;
        runtime.stepCredited = true; // Do not credit any queue step when this manual turn finishes
        turnAnchor = null;
        runtime.sawGenerating = true;
        runtime.stepStartTime = Date.now();
        runtime.waitStartTime = Date.now();
        runtime.status = "STREAMING";
        runtime.detail = `Waiting for active manual reply to finish before Step ${runtime.displayStep}...`;
        startKeepAlivePort();
        syncState(true);
        return;
      }

      // Our own in-flight queued step is still streaming/thinking with zero manual side-prompts
      if (config.mode === "queue" && runtime.activeStepId) {
        patchQueueItem(runtime.activeStepId, { status: "running", error: null });
      }
      runtime.sawGenerating = true;
      if (!runtime.stepStartTime) runtime.stepStartTime = Date.now();
      runtime.waitStartTime = Date.now();
      runtime.status = "STREAMING";
      runtime.detail = `Resumed: waiting for Step ${runtime.displayStep} response to finish...`;
      startKeepAlivePort();
      syncState(true);
      return;
    }

    // --- Branch 2: Manual Kick-Off Mode ---
    if (runtime.manualKickoffAwaitingUser || prevPausedFrom === "MANUAL_KICKOFF") {
      pauseSnapshot = null;
      runtime.pausedCooldownMs = 0;
      runtime.pausedBackoffMs = 0;
      runtime.pausedStoppedGeneration = false;
      if (hasNewUserTurnAppeared(turnAnchor, snap)) {
        runtime.manualKickoffAwaitingUser = false;
        runtime.pausedFromStatus = null;
        if (hasGenuineNewAssistantReply(turnAnchor, snap)) {
          turnAnchor = buildSerializableAnchor(snap);
          dispatchNextStepAfterResume();
          return;
        }
        runtime.stepStartTime = Date.now();
        runtime.waitStartTime = Date.now();
        runtime.status = "WAITING_START";
        runtime.detail = `Resumed: awaiting reply to your kick-off prompt before Step ${runtime.displayStep}...`;
        startKeepAlivePort();
        syncState(true);
        return;
      }

      runtime.manualKickoffAwaitingUser = true;
      runtime.stepStartTime = 0;
      runtime.waitStartTime = Date.now();
      runtime.status = "WAITING_START";
      runtime.detail = `Resumed: send your manual prompt to trigger Step ${runtime.displayStep}...`;
      startKeepAlivePort();
      syncState(true);
      return;
    }

    // --- Branch 3: Manual Side-Prompts Occurred While Paused (Re-Anchor Safely!) ---
    if (manualPromptsAdded) {
      const ownTurnAndManualTurnsAllReplied =
        prevStatus === "PAUSED" &&
        !wasStoppedGen &&
        runtime.stepSent &&
        !runtime.stepCredited &&
        turnAnchor !== null &&
        snap.userCount > (turnAnchor.userCount || 0) &&
        snap.assistantCount - (turnAnchor.assistantCount || 0) >=
          snap.userCount - (turnAnchor.userCount || 0);

      if (ownTurnAndManualTurnsAllReplied) {
        markCurrentStepCompleted();
      } else {
        if (config.mode === "queue" && runtime.activeStepId && !runtime.stepCredited) {
          // Never mistake a manual chat reply for completing an unsent, errored, or aborted queue step!
          patchQueueItem(runtime.activeStepId, { status: "pending", error: null });
          runtime.activeStepId = null;
        }
        runtime.stepSent = false;
        recalculateQueueProgress();
      }

      turnAnchor = buildSerializableAnchor(snap);
      pauseSnapshot = null;
      runtime.pausedFromStatus = null;
      runtime.pausedCooldownMs = 0;
      runtime.pausedBackoffMs = 0;
      runtime.pausedStoppedGeneration = false;
      runtime.stepStartTime = Date.now();
      runtime.waitStartTime = Date.now();
      dispatchNextStepAfterResume();
      return;
    }

    // --- Branch 4: Clean Resume Without Manual Side-Prompts ---

    // 4a-0. Rate-Limit Backoff Resume (restores preserved remaining backoff delay)
    if (prevPausedFrom === "RATE_LIMIT_BACKOFF" && savedPausedBackoffMs > 0) {
      turnAnchor = buildSerializableAnchor(snap);
      pauseSnapshot = null;
      const resumeBackoffMs = Math.max(1000, savedPausedBackoffMs || 5000);
      const remSec = Math.max(1, Math.ceil(resumeBackoffMs / 1000));
      runtime.pausedFromStatus = null;
      runtime.pausedCooldownMs = 0;
      runtime.pausedBackoffMs = 0;
      runtime.pausedStoppedGeneration = false;
      runtime.status = "RATE_LIMIT_BACKOFF";
      runtime.rateLimitRetryAt = Date.now() + resumeBackoffMs;
      runtime.lastRateLimitRenderSec = remSec;
      runtime.detail = `Resumed rate-limit backoff: retrying Step ${runtime.displayStep} in ${remSec}s...`;
      startKeepAlivePort();
      syncState(true);
      return;
    }

    // 4a. Cooldown Resume (restores preserved remaining delay & re-anchors in case of regeneration)
    if (prevPausedFrom === "COOLDOWN" && savedPausedCooldownMs > 0) {
      const upcoming = getNextPromptInfo();
      if (!upcoming) {
        finishRun(`All ${Math.max(1, runtime.totalSteps)} step(s) finished!`);
        return;
      }
      turnAnchor = buildSerializableAnchor(snap);
      pauseSnapshot = null;
      const resumeMs = Math.max(500, savedPausedCooldownMs || 1000);
      const remSec = Math.max(1, Math.ceil(resumeMs / 1000));
      runtime.pausedFromStatus = null;
      runtime.pausedCooldownMs = 0;
      runtime.pausedBackoffMs = 0;
      runtime.pausedStoppedGeneration = false;
      runtime.displayStep = upcoming.displayStep;
      runtime.currentIndex = upcoming.currentIndex;
      runtime.status = "COOLDOWN";
      runtime.cooldownRemaining = remSec;
      runtime.cooldownEndTime = Date.now() + resumeMs;
      runtime.detail = `Resumed cooldown: #${upcoming.displayStep} "${shortTitle(upcoming.title, 20)}" in ${remSec}s...`;
      startKeepAlivePort();
      syncState(true);
      clearTimers();
      cooldownInterval = setInterval(evaluateCooldownTick, 450);
      return;
    }

    // 4b. Graceful Pause-After-Reply Resume (previous step already credited completed)
    if (prevPausedFrom === "AFTER_TURN_COMPLETED") {
      turnAnchor = buildSerializableAnchor(snap);
      pauseSnapshot = null;
      runtime.pausedFromStatus = null;
      runtime.pausedCooldownMs = 0;
      runtime.pausedBackoffMs = 0;
      runtime.pausedStoppedGeneration = false;
      runtime.stepStartTime = Date.now();
      runtime.waitStartTime = Date.now();
      dispatchNextStepAfterResume();
      return;
    }

    pauseSnapshot = null;
    runtime.pausedFromStatus = null;
    runtime.pausedCooldownMs = 0;
    runtime.pausedBackoffMs = 0;
    runtime.pausedStoppedGeneration = false;
    runtime.stepStartTime = Date.now();
    runtime.waitStartTime = Date.now();

    // 4c. In-flight step was sent (not aborted) and is still quietly thinking before first token
    if (
      prevStatus === "PAUSED" &&
      !wasStoppedGen &&
      runtime.stepSent &&
      turnAnchor !== null &&
      !runtime.stepCredited &&
      hasNewUserTurnAppeared(turnAnchor, snap) &&
      !hasGenuineNewAssistantReply(turnAnchor, snap)
    ) {
      if (config.mode === "queue" && runtime.activeStepId) {
        patchQueueItem(runtime.activeStepId, { status: "running", error: null });
      }
      runtime.status = "WAITING_START";
      runtime.detail = `Resumed: awaiting ChatGPT reply for Step ${runtime.displayStep}...`;
      startKeepAlivePort();
      syncState(true);
      return;
    }

    // Detect if user manually regenerated a failed turn cleanly while in ERROR state
    const regeneratedCleanlyAfterError =
      prevStatus === "ERROR" &&
      Boolean(savedPauseSnap) &&
      Boolean(snap.lastAssistantHash) &&
      snap.lastAssistantHash !== (savedPauseSnap.lastAssistantHash || "") &&
      !classifyTurnOrPageIssue(snap, baselineAlertSet, turnAnchor, { ignoreModelFallback: true });

    // 4d. In-flight step finished replying naturally while paused (or was cleanly regenerated after error)
    if (
      (prevStatus === "PAUSED" || regeneratedCleanlyAfterError) &&
      !wasStoppedGen &&
      runtime.stepSent &&
      turnAnchor !== null &&
      !runtime.stepCredited &&
      hasGenuineNewAssistantReply(turnAnchor, snap)
    ) {
      markCurrentStepCompleted();
      if (shouldTriggerStopKeyword(snap)) {
        const stopPhrase = String(config.stopPhrase || "").trim();
        finishRun(`Stop keyword "${stopPhrase}" detected in closing prose. Project complete!`);
        return;
      }
      turnAnchor = buildSerializableAnchor(snap);
    } else {
      // 4e. Prompt was unsent, errored without regeneration, or aborted via Stop & Pause -> re-queue & re-anchor cleanly!
      if (config.mode === "queue" && runtime.activeStepId && !runtime.stepCredited) {
        patchQueueItem(runtime.activeStepId, { status: "pending", error: null });
        runtime.activeStepId = null;
      }
      runtime.stepSent = false;
      turnAnchor = buildSerializableAnchor(snap);
      recalculateQueueProgress();
    }

    dispatchNextStepAfterResume();
  }

  // Phase 7B-2: Unified Send-Now & Multi-Scenario Skip Engine (Between-Turn, In-Flight Completed, Pre-Send & Auto-Loop)
  function skipOrSendNextNow(msg = {}) {
    if (msg?.config) config = { ...config, ...msg.config };
    if (Array.isArray(msg?.queueItems)) {
      applyIncomingQueue(msg.queueItems, msg.queueRevision);
    }

    if (runtime.status === "IDLE" || runtime.status === "DONE") return;

    const snap = captureTurnSnapshot();
    const currentlyGenerating = isGenerating(snap);

    if (currentlyGenerating || snap.isThinking) {
      if (runtime.status === "PAUSED" || runtime.status === "ERROR") {
        runtime.detail =
          "Wait for ChatGPT's active reply to finish (or click Stop & Pause) before skipping.";
        syncState(false);
        return;
      }
      if (runtime.status === "COOLDOWN") {
        clearTimers();
        runtime.sawGenerating = true;
        runtime.status = "STREAMING";
        runtime.lastDomChangeTime = Date.now();
        runtime.detail = `Step ${runtime.displayStep}/${runtime.totalSteps}: generation resumed, waiting...`;
        syncState(false);
        return;
      }
      pauseWithError("ChatGPT is still generating. Stop or wait before skipping.");
      return;
    }

    const prevStatus = runtime.status;
    const prevPausedFrom = runtime.pausedFromStatus;
    const wasStoppedGen = Boolean(runtime.pausedStoppedGeneration);
    const savedPauseSnap = pauseSnapshot;
    const hadPendingContinuation = Boolean(runtime.pendingContinuationPrompt);
    const manualPromptsAdded = didManualUserTurnsOccurSincePause(savedPauseSnap, snap);

    const wasSendNow =
      prevStatus === "COOLDOWN" ||
      prevStatus === "WAITING_ACCOUNT_SLOT" ||
      prevStatus === "RATE_LIMIT_BACKOFF" ||
      (prevStatus === "PAUSED" &&
        (prevPausedFrom === "COOLDOWN" || prevPausedFrom === "RATE_LIMIT_BACKOFF"));

    runToken += 1;
    clearTimers();
    clearLatchedAutopilotTabBadge();
    bindCurrentConversation();
    baselineAlertSet = snapshotExistingAlerts();
    const liveModelOnSkip = readCurrentModelLabel();
    if (liveModelOnSkip) {
      runtime.initialModelLabel = liveModelOnSkip;
      runtime.currentModelLabel = liveModelOnSkip;
    }

    pauseSnapshot = null;
    runtime.lastCapResetHint = "";
    runtime.pausedFromStatus = null;
    runtime.pausedCooldownMs = 0;
    runtime.pausedBackoffMs = 0;
    runtime.pausedStoppedGeneration = false;
    runtime.pauseRequested = false;
    runtime.pauseRequestedMode = null;
    runtime.pauseStopGeneration = false;
    runtime.manualKickoffAwaitingUser = false;
    runtime.cooldownRemaining = 0;
    runtime.cooldownEndTime = 0;
    runtime.slotRetryAt = 0;
    runtime.lastElapsedRenderSec = -1;

    // --- Branch A: "Send Now" (Skip Cooldown / Account Slot Wait / Rate-Limit Backoff) ---
    if (wasSendNow) {
      if (prevStatus === "WAITING_ACCOUNT_SLOT" && hadPendingContinuation) {
        runtime.status = "WAITING_ACCOUNT_SLOT";
        runtime.slotRetryAt = 0;
        startKeepAlivePort();
        evaluateAccountSlotTick();
        return;
      }

      runtime.pendingContinuationPrompt = null;
      runtime.continueStartedAt = 0;
      runtime.continueReturnToGracefulPause = false;

      if (
        prevStatus === "WAITING_ACCOUNT_SLOT" ||
        prevStatus === "RATE_LIMIT_BACKOFF" ||
        prevPausedFrom === "RATE_LIMIT_BACKOFF"
      ) {
        if (config.mode === "queue" && runtime.activeStepId && !runtime.stepCredited) {
          patchQueueItem(runtime.activeStepId, { status: "pending", error: null });
          runtime.activeStepId = null;
        }
        runtime.stepSent = false;
        runtime.rateLimitRetryAt = 0;
        recalculateQueueProgress();
      }

      turnAnchor = buildSerializableAnchor(snap);
      runtime.stepStartTime = Date.now();
      runtime.waitStartTime = Date.now();
      dispatchNextStepAfterResume();
      return;
    }

    // --- Branch B: True "Skip" (While PAUSED or ERROR) ---
    runtime.pendingContinuationPrompt = null;
    runtime.continueStartedAt = 0;
    runtime.continueReturnToGracefulPause = false;

    // 1. Credit any unaborted in-flight step that genuinely finished replying while paused
    //    (or was cleanly regenerated after ERROR) so completed replies are never marked "skipped"!
    const ownTurnAndManualTurnsAllReplied =
      manualPromptsAdded &&
      prevStatus === "PAUSED" &&
      !wasStoppedGen &&
      runtime.stepSent &&
      !runtime.stepCredited &&
      turnAnchor !== null &&
      snap.userCount > (turnAnchor.userCount || 0) &&
      snap.assistantCount - (turnAnchor.assistantCount || 0) >=
        snap.userCount - (turnAnchor.userCount || 0);

    const regeneratedCleanlyAfterError =
      !manualPromptsAdded &&
      prevStatus === "ERROR" &&
      Boolean(savedPauseSnap) &&
      Boolean(snap.lastAssistantHash) &&
      snap.lastAssistantHash !== (savedPauseSnap.lastAssistantHash || "") &&
      !classifyTurnOrPageIssue(snap, baselineAlertSet, turnAnchor, { ignoreModelFallback: true });

    const cleanReplyCompletedWhilePaused =
      !manualPromptsAdded &&
      (prevStatus === "PAUSED" || regeneratedCleanlyAfterError) &&
      !wasStoppedGen &&
      runtime.stepSent &&
      turnAnchor !== null &&
      !runtime.stepCredited &&
      hasGenuineNewAssistantReply(turnAnchor, snap);

    if (ownTurnAndManualTurnsAllReplied || cleanReplyCompletedWhilePaused) {
      markCurrentStepCompleted();
    }

    // 2. Mark the unfinished active step OR (when paused between turns / pre-send) the next pending step as "skipped"
    if (config.mode === "queue") {
      const activeItem = runtime.activeStepId ? getQueueItemById(runtime.activeStepId) : null;
      if (activeItem && activeItem.enabled !== false && !runtime.stepCredited) {
        const skippedNum = runtime.displayStep || 1;
        patchQueueItem(activeItem.id, { status: "skipped", error: null });
        emitRunLog("STEP_SKIPPED", {
          stepNumber: skippedNum,
          stepTitle: activeItem.title || `Step ${skippedNum}`,
          status: "skipped",
          detail: `Skipped Step ${skippedNum}${activeItem.title ? ` "${shortTitle(activeItem.title, 24)}"` : ""}`
        });
        runtime.activeStepId = null;
        runtime.stepCredited = true;
      } else {
        runtime.activeStepId = null;
        const nextPending = getNextPromptInfo();
        if (nextPending && nextPending.id) {
          patchQueueItem(nextPending.id, { status: "skipped", error: null });
          emitRunLog("STEP_SKIPPED", {
            stepNumber: nextPending.displayStep,
            stepTitle: nextPending.title,
            status: "skipped",
            detail: `Skipped Step ${nextPending.displayStep} "${shortTitle(nextPending.title, 24)}"`
          });
          runtime.stepCredited = true;
        }
      }
    } else {
      // Auto-Loop mode: skip current unfinished iteration OR upcoming iteration between turns
      const maxLoops = Math.max(1, Math.min(100, Number(config.maxLoops) || 8));
      runtime.totalSteps = maxLoops;
      if ((runtime.currentIndex || 0) < maxLoops) {
        const skippedLoopNum = (runtime.currentIndex || 0) + 1;
        runtime.currentIndex = skippedLoopNum;
        runtime.stepCredited = true;
        emitRunLog("STEP_SKIPPED", {
          stepNumber: skippedLoopNum,
          stepTitle: `Loop #${skippedLoopNum}`,
          status: "skipped",
          detail: `Skipped Loop #${skippedLoopNum}`
        });
      }
    }

    runtime.stepSent = false;
    runtime.rateLimitRetryCount = 0;
    runtime.rateLimitRetryAt = 0;
    turnAnchor = buildSerializableAnchor(snap);
    runtime.stepStartTime = Date.now();
    runtime.waitStartTime = Date.now();
    recalculateQueueProgress();

    dispatchNextStepAfterResume();
  }

  function stopAutomation() {
    const wasDoneOrIdle = runtime.status === "IDLE" || runtime.status === "DONE";
    runToken += 1;
    clearTimers();
    clearLatchedAutopilotTabBadge();
    if (config.mode === "queue" && runtime.activeStepId && !runtime.stepCredited) {
      patchQueueItem(runtime.activeStepId, { status: "pending", error: null });
    }
    runtime.activeStepId = null;
    runtime.status = "IDLE";
    runtime.currentIndex = 0;
    runtime.displayStep = 1;
    runtime.stepSent = false;
    runtime.stepCredited = false;
    runtime.pauseRequested = false;
    runtime.pauseRequestedMode = null;
    runtime.pauseStopGeneration = false;
    runtime.pausedFromStatus = null;
    runtime.pausedCooldownMs = 0;
    runtime.pausedBackoffMs = 0;
    runtime.pausedStoppedGeneration = false;
    runtime.rateLimitRetryCount = 0;
    runtime.rateLimitRetryAt = 0;
    runtime.lastRateLimitRenderSec = -1;
    runtime.lastCapResetHint = "";
    runtime.quotaWarningNote = "";
    runtime.manualKickoffAwaitingUser = false;
    runtime.autoContinueCount = 0;
    runtime.preContinueAssistantLen = 0;
    runtime.continueStartedAt = 0;
    runtime.continueReturnToGracefulPause = false;
    runtime.lastContinueClickedLen = -1;
    runtime.lastFenceContinueHash = "";
    runtime.pendingContinuationPrompt = null;
    runtime.cooldownRemaining = 0;
    runtime.cooldownEndTime = 0;
    runtime.slotRetryAt = 0;
    runtime.stepInitialStartTime = 0;
    runtime.stepStartTime = 0;
    runtime.waitStartTime = 0;
    runtime.lastElapsedRenderSec = -1;
    runtime.lastSlotRenderSec = -1;
    runtime.detail = wasDoneOrIdle ? "Ready on chatgpt.com" : "Stopped";
    runtime.boundConvUuid = null;
    turnAnchor = null;
    pauseSnapshot = null;
    stopKeepAlivePort();
    if (!wasDoneOrIdle) {
      emitRunLog("STOPPED", { status: "IDLE", detail: "Autopilot stopped by user" });
    }
    recalculateQueueProgress();
    syncState(true);
  }

  // --- Automatic Session Rehydration ---

  async function rehydrateFromBackgroundSession() {
    const convUuid = extractDurableConvUuid(window.location.pathname);
    const res = await safeRuntimeSend({
      type: "INIT_TAB_SESSION",
      url: window.location.href,
      title: stripTabStatusPrefix(document.title),
      convUuid
    });

    if (!res?.ok || !res.session || destroyed) {
      mountHud();
      renderHud();
      return;
    }

    if (typeof res.globalPrefs?.passiveTabIndicator === "boolean") {
      passiveWatcherEnabled = res.globalPrefs.passiveTabIndicator;
      mountPassiveMutationObserver();
      if (!passiveWatcherEnabled) {
        restoreNativeTabTitleAndFavicon();
      }
    }

    const sess = res.session;
    if (sess.config) {
      config = { ...DEFAULT_CONFIG, ...sess.config };
    }
    if (Array.isArray(sess.queueItems)) {
      queueItems = sess.queueItems.map((it) => ({ ...it }));
      queueRevision = sess.queueRevision || 1;
    }
    if (sess.hudState) {
      hudState = { ...hudState, ...sess.hudState };
    }
    if (sess.turnAnchor) {
      turnAnchor = sess.turnAnchor;
    }
    if (sess.pauseSnapshot) {
      pauseSnapshot = sess.pauseSnapshot;
    }
    if (sess.runtime) {
      runtime = { ...runtime, ...sess.runtime };
    }

    baselineAlertSet = snapshotExistingAlerts();
    recalculateQueueProgress();
    mountHud();
    renderHud();
    refreshTabStripIndicator(true);

    if (res.shouldAutoStart) {
      startAutomation({ config, queueItems, queueRevision });
      return;
    }

    if (!res.rehydrated || !ACTIVE_STATUSES.includes(runtime.status)) {
      passiveTracker.boundPathname = window.location.pathname;
      passiveTracker.boundConvUuid = convUuid;
      passiveTracker.routeHydratingUntil = Date.now() + PASSIVE_HYDRATION_GUARD_MS;
      syncKeepAlivePortLifecycle();
      evaluatePassiveTurnTick();
      evaluatePausedInFlightTurnSettle();
      return;
    }

    startKeepAlivePort();
    runtime.lastDomChangeTime = Date.now();

    if (runtime.status === "COOLDOWN") {
      clearTimers();
      cooldownInterval = setInterval(evaluateCooldownTick, 450);
      evaluateCooldownTick();
      return;
    }

    if (runtime.status === "WAITING_ACCOUNT_SLOT") {
      runtime.slotRetryAt = Math.max(Date.now() + 1800, runtime.slotRetryAt || 0);
      return;
    }

    if (runtime.status === "RATE_LIMIT_BACKOFF") {
      runtime.rateLimitRetryAt = Math.max(Date.now() + 2500, runtime.rateLimitRetryAt || 0);
      return;
    }

    if (runtime.status === "SENDING") {
      const myToken = ++runToken;
      await new Promise((r) => setTimeout(r, 2200));
      if (destroyed || myToken !== runToken) return;

      const nowGen = isGenerating();
      const snap = captureTurnSnapshot();
      if (
        nowGen ||
        snap.isThinking ||
        hasNewUserTurnAppeared(turnAnchor, snap) ||
        hasGenuineNewAssistantReply(turnAnchor, snap)
      ) {
        transitionAfterSuccessfulSubmit(nowGen, snap);
      } else {
        if (config.mode === "queue" && runtime.activeStepId) {
          patchQueueItem(runtime.activeStepId, { status: "pending" });
          runtime.activeStepId = null;
        }
        triggerNextStep();
      }
      return;
    }

    if (runtime.status === "CONTINUING_REPLY" && !runtime.continueStartedAt) {
      runtime.continueStartedAt = Date.now();
    }

    const snap = captureTurnSnapshot();
    runtime.lastSignature = snap.signature;
    runtime.lastDomChangeTime = Date.now();
  }

  // --- Per-Tab Scoped Movable Top-Center Pill HUD ---

  let hudRefs = null;

  function persistTabHudUpdate(extra = {}) {
    safeRuntimeSend({
      type: "UPDATE_TAB_HUD",
      hudState,
      ...extra
    });
  }

  function clampHudPosition(pos) {
    if (!pos || typeof pos.left !== "number" || typeof pos.top !== "number") return null;
    const maxLeft = Math.max(16, window.innerWidth - 130);
    const maxTop = Math.max(8, window.innerHeight - 44);
    return {
      left: Math.min(Math.max(8, pos.left), maxLeft),
      top: Math.min(Math.max(6, pos.top), maxTop)
    };
  }

  function applyHudPosition() {
    if (!hudRefs?.pill) return;
    const clamped = clampHudPosition(hudState.pos);
    if (clamped) {
      hudRefs.pill.style.left = `${clamped.left}px`;
      hudRefs.pill.style.top = `${clamped.top}px`;
      hudRefs.pill.style.transform = "none";
    } else {
      hudRefs.pill.style.left = "50%";
      hudRefs.pill.style.top = "10px";
      hudRefs.pill.style.transform = "translateX(-50%)";
    }
  }

  // Phase 6D: Concise Micro-Label Formatter for Whisper-Quiet On-Page Pill
  function formatConciseHudLabel() {
    const status = runtime.status || "IDLE";
    const elapsedRef = runtime.stepInitialStartTime || runtime.stepStartTime;
    const elapsedMs = elapsedRef ? Math.max(0, Date.now() - elapsedRef) : 0;
    const hasTimer = elapsedMs >= 6000;
    const timerSuffix = hasTimer ? " " + formatDuration(elapsedMs) : "…";

    const isGracefulPausing =
      status === "PAUSING_AFTER_TURN" ||
      (status === "CONTINUING_REPLY" && runtime.continueReturnToGracefulPause) ||
      (runtime.pauseRequested && runtime.pauseRequestedMode === "after_turn");

    if (isGracefulPausing) {
      return hasTimer ? `Pausing · ${formatDuration(elapsedMs)}` : "Finishing reply…";
    }
    if (runtime.pauseRequested) {
      return "Pausing…";
    }
    if (status === "SENDING") {
      return runtime.pendingContinuationPrompt ? "Continuing…" : "Sending…";
    }
    if (status === "WAITING_ACCOUNT_SLOT") {
      const slotSec = Math.max(
        1,
        Math.ceil(((runtime.slotRetryAt || 0) - Date.now()) / 1000)
      );
      return `Slot wait ${slotSec}s`;
    }
    if (status === "RATE_LIMIT_BACKOFF") {
      const rlSec = Math.max(
        1,
        Math.ceil(((runtime.rateLimitRetryAt || 0) - Date.now()) / 1000)
      );
      return `Backoff ${rlSec}s`;
    }
    if (status === "CONTINUING_REPLY") {
      return `Continuing ${runtime.autoContinueCount || 1}/${MAX_AUTO_CONTINUES_PER_STEP}`;
    }
    if (status === "WAITING_START") {
      return runtime.manualKickoffAwaitingUser ? "Awaiting prompt" : `Thinking${timerSuffix}`;
    }
    if (status === "STREAMING") {
      const isThinkingPhase = /\bthinking\b/i.test(runtime.detail || "");
      return `${isThinkingPhase ? "Thinking" : "Replying"}${timerSuffix}`;
    }
    if (status === "COOLDOWN") {
      const cdSec = Math.max(
        1,
        Number(runtime.cooldownRemaining) ||
          Math.ceil(((runtime.cooldownEndTime || 0) - Date.now()) / 1000) ||
          1
      );
      return `Next in ${cdSec}s`;
    }
    if (status === "PAUSED") {
      if (hasUnsettledPausedInFlightTurn()) {
        return "Paused · finishing…";
      }
      if (runtime.pausedFromStatus === "AFTER_TURN_COMPLETED") {
        return `Paused · next #${runtime.displayStep}`;
      }
      if (runtime.pausedFromStatus === "COOLDOWN" && runtime.cooldownRemaining > 0) {
        return `Paused (${runtime.cooldownRemaining}s)`;
      }
      if (runtime.pausedFromStatus === "RATE_LIMIT_BACKOFF") {
        return "Paused backoff";
      }
      if (/fallback model|model changed/i.test(runtime.detail || "")) {
        return "Model changed";
      }
      return "Paused";
    }
    if (status === "ERROR") {
      if (/usage|cap|limit|allowance/i.test(runtime.detail || "")) {
        return runtime.lastCapResetHint ? `Cap · ${runtime.lastCapResetHint}` : "Usage cap";
      }
      return "Error — paused";
    }
    if (status === "DONE") {
      return "Complete";
    }
    return "Ready";
  }

  function mountHud() {
    const existing = document.getElementById("cgpt-autopilot-hud-v10_0_9");
    if (existing) {
      if (hudRefs && hudRefs.host === existing && existing.isConnected) return;
      existing.remove();
    }

    const host = document.createElement("div");
    host.id = "cgpt-autopilot-hud-v10_0_9";
    host.style.cssText =
      "position:fixed;top:0;left:0;width:0;height:0;overflow:visible;z-index:2147483646;pointer-events:none;";
    const shadow = host.attachShadow({ mode: "open" });

    shadow.innerHTML = `
      <style>
        .pill {
          position: fixed;
          top: 10px;
          left: 50%;
          transform: translateX(-50%);
          pointer-events: auto;
          font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
          background: rgba(20, 20, 20, 0.92);
          backdrop-filter: blur(10px);
          -webkit-backdrop-filter: blur(10px);
          color: #f3f4f6;
          border: 1px solid rgba(255, 255, 255, 0.12);
          border-radius: 999px;
          padding: 4px 7px 4px 9px;
          box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
          display: inline-flex;
          align-items: center;
          gap: 6px;
          font-size: 11.5px;
          line-height: 1;
          white-space: nowrap;
          user-select: none;
          max-width: min(360px, 92vw);
          transition: border-color 0.16s ease, box-shadow 0.16s ease;
        }
        .pill:hover {
          border-color: rgba(255, 255, 255, 0.22);
        }
        .pill.hidden { display: none !important; }
        .drag-handle {
          cursor: grab;
          color: #6b7280;
          font-size: 11px;
          padding: 2px 1px;
          letter-spacing: -1px;
          touch-action: none;
          transition: color 0.12s ease;
        }
        .drag-handle:hover { color: #d1d5db; }
        .drag-handle:active { cursor: grabbing; }
        .dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
          flex-shrink: 0;
          background: #6b7280;
        }
        .dot.active { background: #10a37f; box-shadow: 0 0 7px rgba(16, 163, 127, 0.85); }
        .dot.cooldown { background: #f59e0b; box-shadow: 0 0 6px rgba(245, 158, 11, 0.65); }
        .dot.paused, .dot.error { background: #ef4444; }
        .dot.done { background: #3b82f6; }
        .step-tag {
          appearance: none;
          border: none;
          font-family: inherit;
          font-weight: 700;
          font-size: 10.5px;
          color: #d1fae5;
          background: rgba(16, 163, 127, 0.22);
          padding: 3px 6px;
          border-radius: 999px;
          cursor: pointer;
          line-height: 1;
          transition: background 0.12s ease;
        }
        .step-tag:hover {
          background: rgba(16, 163, 127, 0.34);
        }
        .detail {
          overflow: hidden;
          text-overflow: ellipsis;
          max-width: 150px;
          color: #d4d4d8;
          font-weight: 500;
          padding-right: 2px;
        }
        .actions {
          display: inline-flex;
          align-items: center;
          gap: 3px;
          padding-left: 3px;
          border-left: 1px solid rgba(255, 255, 255, 0.1);
        }
        .pill.minimized .detail,
        .pill.minimized .actions {
          display: none;
        }
        .ctrl-btn {
          width: 22px;
          height: 22px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          background: rgba(255, 255, 255, 0.08);
          color: #e5e7eb;
          border: 1px solid rgba(255, 255, 255, 0.12);
          border-radius: 50%;
          padding: 0;
          font-size: 10px;
          cursor: pointer;
          line-height: 1;
          transition: background 0.12s ease, color 0.12s ease, border-color 0.12s ease;
        }
        .ctrl-btn:hover {
          background: rgba(255, 255, 255, 0.18);
          color: #ffffff;
        }
        .ctrl-btn.play-primary {
          background: #10a37f;
          border-color: #10a37f;
          color: #ffffff;
        }
        .ctrl-btn.play-primary:hover {
          background: #0e8f6f;
        }
        .ctrl-btn.stop-ctrl:hover {
          background: rgba(239, 68, 68, 0.24);
          border-color: rgba(239, 68, 68, 0.45);
          color: #fca5a5;
        }
        .ctrl-btn.done-dismiss:hover {
          background: rgba(59, 130, 246, 0.24);
          border-color: rgba(59, 130, 246, 0.45);
          color: #93c5fd;
        }
        .close-btn {
          width: 18px;
          height: 18px;
          display: inline-flex;
          align-items: center;
          justify-content: center;
          background: transparent;
          border: none;
          border-radius: 50%;
          color: #6b7280;
          font-size: 13px;
          padding: 0;
          cursor: pointer;
          line-height: 1;
          transition: color 0.12s ease, background 0.12s ease;
        }
        .close-btn:hover {
          color: #f3f4f6;
          background: rgba(255, 255, 255, 0.1);
        }
      </style>
      <div class="pill hidden" id="hudPill">
        <span class="drag-handle" id="dragHandle" title="Drag to move • Double-click to re-center">⋮⋮</span>
        <span class="dot" id="statusDot"></span>
        <button class="step-tag" id="stepTag" type="button" title="Click to collapse or expand">1/1</button>
        <span class="detail" id="statusDetail">Ready</span>
        <div class="actions" id="hudActions">
          <button class="ctrl-btn" id="togglePauseBtn" type="button" aria-label="Pause or Resume">⏸</button>
          <button class="ctrl-btn" id="nextNowBtn" type="button" aria-label="Send Now or Skip">⏭</button>
          <button class="ctrl-btn stop-ctrl" id="stopBtn" type="button" aria-label="Stop Autopilot">■</button>
          <button class="close-btn" id="hideBtn" type="button" title="Hide floating pill on this tab" aria-label="Hide floating pill">×</button>
        </div>
      </div>
    `;

    (document.documentElement || document.body).appendChild(host);

    hudRefs = {
      host,
      pill: shadow.getElementById("hudPill"),
      dragHandle: shadow.getElementById("dragHandle"),
      dot: shadow.getElementById("statusDot"),
      stepTag: shadow.getElementById("stepTag"),
      detail: shadow.getElementById("statusDetail"),
      togglePauseBtn: shadow.getElementById("togglePauseBtn"),
      nextNowBtn: shadow.getElementById("nextNowBtn"),
      stopBtn: shadow.getElementById("stopBtn"),
      hideBtn: shadow.getElementById("hideBtn")
    };

    let dragging = false;
    let dragOffsetX = 0;
    let dragOffsetY = 0;

    const finishDrag = (e) => {
      if (!dragging) return;
      dragging = false;
      if (e?.pointerId !== undefined) {
        try {
          hudRefs.dragHandle.releasePointerCapture(e.pointerId);
        } catch (_err) {}
      }
      persistTabHudUpdate();
    };

    hudRefs.dragHandle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      dragging = true;
      const rect = hudRefs.pill.getBoundingClientRect();
      dragOffsetX = e.clientX - rect.left;
      dragOffsetY = e.clientY - rect.top;
      try {
        hudRefs.dragHandle.setPointerCapture(e.pointerId);
      } catch (_err) {}
      e.preventDefault();
    });

    hudRefs.dragHandle.addEventListener("pointermove", (e) => {
      if (!dragging) return;
      hudState.pos = clampHudPosition({
        left: e.clientX - dragOffsetX,
        top: e.clientY - dragOffsetY
      });
      applyHudPosition();
    });

    hudRefs.dragHandle.addEventListener("pointerup", finishDrag);
    hudRefs.dragHandle.addEventListener("pointercancel", finishDrag);
    hudRefs.dragHandle.addEventListener("lostpointercapture", finishDrag);

    hudRefs.dragHandle.addEventListener("dblclick", () => {
      hudState.pos = null;
      persistTabHudUpdate();
      applyHudPosition();
    });

    hudRefs.stepTag.addEventListener("click", () => {
      hudState.minimized = !hudState.minimized;
      persistTabHudUpdate();
      renderHud();
    });

    hudRefs.hideBtn.addEventListener("click", () => {
      config.showHud = false;
      persistTabHudUpdate({ showHud: false });
      renderHud();
    });

    hudRefs.nextNowBtn.addEventListener("click", () => {
      skipOrSendNextNow();
    });

    hudRefs.togglePauseBtn.addEventListener("click", (e) => {
      if (runtime.status === "PAUSED" || runtime.status === "ERROR") {
        resumeAutomation();
        return;
      }

      if (e.shiftKey) {
        executeImmediatePause({ stopGeneration: Boolean(e.altKey) });
        return;
      }

      if (
        runtime.status === "PAUSING_AFTER_TURN" ||
        (runtime.status === "CONTINUING_REPLY" && runtime.continueReturnToGracefulPause) ||
        (runtime.pauseRequested && runtime.pauseRequestedMode === "after_turn")
      ) {
        cancelGracefulPause();
      } else {
        pauseAutomation();
      }
    });

    hudRefs.stopBtn.addEventListener("click", () => {
      stopAutomation();
    });

    applyHudPosition();
  }

  function renderHud() {
    if (!hudRefs || !hudRefs.host?.isConnected) mountHud();
    if (!hudRefs) return;

    if (runtime.status === "IDLE" || config.showHud === false) {
      hudRefs.pill.classList.add("hidden");
      return;
    }

    hudRefs.pill.classList.remove("hidden");
    hudRefs.pill.classList.toggle("minimized", Boolean(hudState.minimized));
    applyHudPosition();

    const total = Math.max(1, runtime.totalSteps || 1);
    const dispStep = Math.min(Math.max(1, runtime.displayStep || runtime.currentIndex + 1), total);
    hudRefs.stepTag.textContent = `${dispStep}/${total}`;
    hudRefs.stepTag.title = hudState.minimized
      ? `Step ${dispStep}/${total} — click to expand (${runtime.detail || ""})`
      : "Click to collapse micro-pill";

    const conciseText = formatConciseHudLabel();
    hudRefs.detail.textContent = conciseText;
    hudRefs.detail.title = runtime.detail || conciseText;

    const isGracefulPausing =
      runtime.status === "PAUSING_AFTER_TURN" ||
      (runtime.status === "CONTINUING_REPLY" && runtime.continueReturnToGracefulPause) ||
      (runtime.pauseRequested && runtime.pauseRequestedMode === "after_turn");
    const isStreamingOrWaitingReply =
      ["SENDING", "WAITING_START", "STREAMING", "CONTINUING_REPLY"].includes(runtime.status) &&
      !runtime.manualKickoffAwaitingUser;
    const isPausedOrError = runtime.status === "PAUSED" || runtime.status === "ERROR";

    hudRefs.dot.className = "dot";
    if (isGracefulPausing) {
      hudRefs.dot.classList.add("cooldown");
    } else if (
      ["SENDING", "WAITING_START", "STREAMING", "CONTINUING_REPLY"].includes(runtime.status)
    ) {
      hudRefs.dot.classList.add("active");
    } else if (
      runtime.status === "COOLDOWN" ||
      runtime.status === "WAITING_ACCOUNT_SLOT" ||
      runtime.status === "RATE_LIMIT_BACKOFF"
    ) {
      hudRefs.dot.classList.add("cooldown");
    } else if (isPausedOrError) {
      hudRefs.dot.classList.add("paused");
    } else if (runtime.status === "DONE") {
      hudRefs.dot.classList.add("done");
    }

    const isSendNowState =
      runtime.status === "COOLDOWN" ||
      runtime.status === "WAITING_ACCOUNT_SLOT" ||
      runtime.status === "RATE_LIMIT_BACKOFF" ||
      (runtime.status === "PAUSED" &&
        (runtime.pausedFromStatus === "COOLDOWN" ||
          runtime.pausedFromStatus === "RATE_LIMIT_BACKOFF"));
    const canAdvance = isSendNowState || isPausedOrError;

    hudRefs.nextNowBtn.style.display = canAdvance ? "inline-flex" : "none";
    hudRefs.nextNowBtn.title = isSendNowState
      ? "Send next step immediately"
      : "Skip current step and send next";

    if (runtime.status === "DONE") {
      hudRefs.togglePauseBtn.style.display = "none";
      hudRefs.stopBtn.textContent = "✓";
      hudRefs.stopBtn.className = "ctrl-btn done-dismiss";
      hudRefs.stopBtn.title = "Dismiss completed pill";
    } else {
      hudRefs.togglePauseBtn.style.display = "inline-flex";
      hudRefs.stopBtn.textContent = "■";
      hudRefs.stopBtn.className = "ctrl-btn stop-ctrl";
      hudRefs.stopBtn.title = "Stop Autopilot";

      if (isPausedOrError) {
        hudRefs.togglePauseBtn.textContent = "▶";
        hudRefs.togglePauseBtn.classList.add("play-primary");
        hudRefs.togglePauseBtn.title = "Resume queue (smart re-anchor)";
      } else if (isGracefulPausing) {
        hudRefs.togglePauseBtn.textContent = "▶";
        hudRefs.togglePauseBtn.classList.add("play-primary");
        hudRefs.togglePauseBtn.title = "Keep running (Shift+Click to pause immediately)";
      } else if (isStreamingOrWaitingReply) {
        hudRefs.togglePauseBtn.textContent = "⏸";
        hudRefs.togglePauseBtn.classList.remove("play-primary");
        hudRefs.togglePauseBtn.title =
          "Pause after reply (Shift+Click: pause now • Alt+Shift+Click: stop ChatGPT & pause)";
      } else {
        hudRefs.togglePauseBtn.textContent = "⏸";
        hudRefs.togglePauseBtn.classList.remove("play-primary");
        hudRefs.togglePauseBtn.title = "Pause Autopilot";
      }
    }
  }

  function syncState(checkpoint = false) {
    renderHud();
    refreshTabStripIndicator();
    const stepPatches = drainStepPatches();
    const logEntries = drainLogEntries();
    safeRuntimeSend({
      type: "AUTOPILOT_TAB_SYNC",
      runtime,
      turnAnchor,
      pauseSnapshot,
      stepPatches,
      logEntries,
      checkpoint: Boolean(checkpoint)
    });
  }


  // --- Phase 5A: Always-On Passive Turn Watcher (Zero-Idle-CPU MutationObserver + Background Keep-Alive) ---

  // --- Phase 5B: Professional 64x64 Vector Favicon Renderer, React <title> Guard & Smart Auto-Clear ---

  const TAB_STATUS_PREFIX_RE = /^(?:(?:[✓●!⏳✅⚠️]\s*(?:\[\d+\/\d+\]\s*)?)+)/u;
  const faviconBadgeCache = new Map(); // "WORKING" | "DONE" | "ERROR" -> PNG data URI
  const generatedBadgeUriSet = new Set();
  const originalIconAttrs = new WeakMap(); // HTMLLinkElement -> { href, type, sizes, media, hadType, hadSizes, hadMedia }
  let fallbackNativeIconSpec = null;

  let headObserver = null;
  let isApplyingHeadUpdate = false;
  let cleanBaseTitle = stripTabStatusPrefix(document.title || "ChatGPT") || "ChatGPT";
  let lastAppliedTitle = "";
  let appliedIndicatorMode = "NONE"; // "NONE" | "WORKING" | "DONE" | "ERROR"
  let appliedTitlePrefix = "";

  let autopilotBadgeLatched = "NONE"; // "NONE" | "DONE" | "ERROR"
  let autopilotLatchClearTimer = null;

  function stripTabStatusPrefix(rawTitle) {
    return String(rawTitle || "").replace(TAB_STATUS_PREFIX_RE, "").trim();
  }

  function drawRoundedSquircle(ctx, x, y, w, h, r) {
    ctx.beginPath();
    if (typeof ctx.roundRect === "function") {
      ctx.roundRect(x, y, w, h, r);
    } else {
      ctx.moveTo(x + r, y);
      ctx.lineTo(x + w - r, y);
      ctx.quadraticCurveTo(x + w, y, x + w, y + r);
      ctx.lineTo(x + w, y + h - r);
      ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
      ctx.lineTo(x + r, y + h);
      ctx.quadraticCurveTo(x, y + h, x, y + h - r);
      ctx.lineTo(x, y + r);
      ctx.quadraticCurveTo(x, y, x + r, y);
      ctx.closePath();
    }
  }

  function getFaviconBadgeDataUrl(mode) {
    if (faviconBadgeCache.has(mode)) {
      return faviconBadgeCache.get(mode);
    }

    const size = 64;
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return "";

    ctx.clearRect(0, 0, size, size);

    if (mode === "WORKING") {
      // Sleek dark-slate squircle + crisp amber status beacon (high contrast on light & dark tabs)
      const bgGrad = ctx.createLinearGradient(0, 4, 0, 60);
      bgGrad.addColorStop(0, "#1e293b");
      bgGrad.addColorStop(1, "#0f172a");
      drawRoundedSquircle(ctx, 4, 4, 56, 56, 15);
      ctx.fillStyle = bgGrad;
      ctx.fill();

      ctx.lineWidth = 2.4;
      ctx.strokeStyle = "rgba(148, 163, 184, 0.42)";
      ctx.stroke();

      // Soft outer amber halo
      ctx.beginPath();
      ctx.arc(32, 32, 18.5, 0, Math.PI * 2);
      ctx.fillStyle = "rgba(245, 158, 11, 0.25)";
      ctx.fill();

      // Crisp geometric amber core
      const dotGrad = ctx.createLinearGradient(0, 19, 0, 45);
      dotGrad.addColorStop(0, "#fbbf24");
      dotGrad.addColorStop(1, "#d97706");
      ctx.beginPath();
      ctx.arc(32, 32, 12, 0, Math.PI * 2);
      ctx.fillStyle = dotGrad;
      ctx.fill();

      ctx.lineWidth = 2;
      ctx.strokeStyle = "rgba(254, 243, 199, 0.65)";
      ctx.stroke();
    } else if (mode === "DONE") {
      // Professional emerald squircle + precision white geometric checkmark
      const bgGrad = ctx.createLinearGradient(0, 4, 0, 60);
      bgGrad.addColorStop(0, "#10a37f");
      bgGrad.addColorStop(1, "#0b7a5e");
      drawRoundedSquircle(ctx, 4, 4, 56, 56, 15);
      ctx.fillStyle = bgGrad;
      ctx.fill();

      ctx.lineWidth = 2.4;
      ctx.strokeStyle = "rgba(167, 243, 208, 0.48)";
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(18.5, 33.5);
      ctx.lineTo(27.5, 42.5);
      ctx.lineTo(45.5, 22.5);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 6.6;
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.stroke();
    } else if (mode === "ERROR") {
      // Crisp coral-red squircle + geometric white exclamation mark
      const bgGrad = ctx.createLinearGradient(0, 4, 0, 60);
      bgGrad.addColorStop(0, "#ef4444");
      bgGrad.addColorStop(1, "#dc2626");
      drawRoundedSquircle(ctx, 4, 4, 56, 56, 15);
      ctx.fillStyle = bgGrad;
      ctx.fill();

      ctx.lineWidth = 2.4;
      ctx.strokeStyle = "rgba(254, 202, 202, 0.48)";
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(32, 18);
      ctx.lineTo(32, 35);
      ctx.strokeStyle = "#ffffff";
      ctx.lineWidth = 6.6;
      ctx.lineCap = "round";
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(32, 45.5, 3.8, 0, Math.PI * 2);
      ctx.fillStyle = "#ffffff";
      ctx.fill();
    }

    const dataUri = canvas.toDataURL("image/png");
    faviconBadgeCache.set(mode, dataUri);
    generatedBadgeUriSet.add(dataUri);
    return dataUri;
  }

  function isTabFaviconLink(link) {
    if (!link || link.tagName !== "LINK") return false;
    const rel = (link.getAttribute("rel") || "").toLowerCase();
    if (!/\bicon\b/.test(rel)) return false;
    if (/apple-touch-icon|mask-icon|fluid-icon|manifest/.test(rel)) return false;
    return true;
  }

  function getHeadFaviconLinks() {
    if (!document.head) return [];
    return Array.from(document.head.querySelectorAll("link[rel]")).filter(isTabFaviconLink);
  }

  function snapshotNativeLinkIfNeeded(link) {
    if (!link || link.hasAttribute("data-cgpt-ap-synthetic-icon")) return;
    const currentHref = link.getAttribute("href") || "";
    // If Next.js replaced href with a fresh non-badge URL, update our stored native snapshot!
    if (currentHref && !generatedBadgeUriSet.has(currentHref)) {
      const snap = {
        rel: link.getAttribute("rel") || "icon",
        href: currentHref,
        type: link.getAttribute("type"),
        sizes: link.getAttribute("sizes"),
        media: link.getAttribute("media"),
        hadType: link.hasAttribute("type"),
        hadSizes: link.hasAttribute("sizes"),
        hadMedia: link.hasAttribute("media")
      };
      originalIconAttrs.set(link, snap);
      if (!fallbackNativeIconSpec || !snap.hadMedia) {
        fallbackNativeIconSpec = { ...snap };
      }
    }
  }

  function applyFaviconModeToHead(mode) {
    if (!document.head) return;

    if (mode === "NONE") {
      const links = getHeadFaviconLinks();
      const nativeLinks = links.filter((l) => !l.hasAttribute("data-cgpt-ap-synthetic-icon"));
      const syntheticLinks = links.filter((l) => l.hasAttribute("data-cgpt-ap-synthetic-icon"));

      for (const link of nativeLinks) {
        const orig = originalIconAttrs.get(link);
        if (!orig) continue;
        if (orig.href !== null && link.getAttribute("href") !== orig.href) {
          link.setAttribute("href", orig.href);
        }
        if (orig.hadType) {
          link.setAttribute("type", orig.type || "");
        } else {
          link.removeAttribute("type");
        }
        if (orig.hadSizes) {
          link.setAttribute("sizes", orig.sizes || "");
        } else {
          link.removeAttribute("sizes");
        }
        if (orig.hadMedia) {
          link.setAttribute("media", orig.media || "");
        } else {
          link.removeAttribute("media");
        }
      }

      if (nativeLinks.length > 0) {
        syntheticLinks.forEach((sl) => sl.remove());
      } else if (syntheticLinks.length > 0) {
        const primary = syntheticLinks[0];
        primary.removeAttribute("data-cgpt-ap-synthetic-icon");
        const spec = fallbackNativeIconSpec || {
          rel: "icon",
          href: "/favicon.ico",
          hadType: false,
          hadSizes: false,
          hadMedia: false
        };
        primary.setAttribute("rel", spec.rel || "icon");
        primary.setAttribute("href", spec.href || "/favicon.ico");
        if (spec.hadType && spec.type) primary.setAttribute("type", spec.type);
        else primary.removeAttribute("type");
        if (spec.hadSizes && spec.sizes) primary.setAttribute("sizes", spec.sizes);
        else primary.removeAttribute("sizes");
        if (spec.hadMedia && spec.media) primary.setAttribute("media", spec.media);
        else primary.removeAttribute("media");
        syntheticLinks.slice(1).forEach((sl) => sl.remove());
      }
      return;
    }

    const badgeUri = getFaviconBadgeDataUrl(mode);
    if (!badgeUri) return;

    let links = getHeadFaviconLinks();
    for (const link of links) {
      snapshotNativeLinkIfNeeded(link);
    }

    if (links.length === 0) {
      const synth = document.createElement("link");
      synth.setAttribute("rel", "icon");
      synth.setAttribute("data-cgpt-ap-synthetic-icon", "1");
      document.head.appendChild(synth);
      links = [synth];
    }

    for (const link of links) {
      if (link.hasAttribute("media")) {
        link.removeAttribute("media");
      }
      if (link.getAttribute("type") !== "image/png") {
        link.setAttribute("type", "image/png");
      }
      if (link.getAttribute("sizes") !== "64x64") {
        link.setAttribute("sizes", "64x64");
      }
      if (link.getAttribute("href") !== badgeUri) {
        link.setAttribute("href", badgeUri);
      }
    }
  }

  function syncDocumentTitleWithPrefix(prefix) {
    const rawCurrent = document.title || "";
    if (rawCurrent !== lastAppliedTitle) {
      const candidateClean = stripTabStatusPrefix(rawCurrent);
      if (candidateClean) {
        cleanBaseTitle = candidateClean;
      }
    }

    const base = cleanBaseTitle || "ChatGPT";
    const desiredTitle = prefix ? `${prefix}${base}` : base;

    if (document.title !== desiredTitle) {
      document.title = desiredTitle;
    }
    lastAppliedTitle = desiredTitle;
  }

  function computeDesiredTabIndicatorState() {
    if (!passiveWatcherEnabled) {
      return { mode: "NONE", titlePrefix: "" };
    }

    // 1. Autopilot actively running a multi-step queue (keeps WORKING steadily across COOLDOWN!)
    if (ACTIVE_STATUSES.includes(runtime.status)) {
      if (runtime.manualKickoffAwaitingUser && runtime.status === "WAITING_START") {
        return { mode: "NONE", titlePrefix: "" };
      }
      const total = Math.max(1, Number(runtime.totalSteps) || 1);
      const disp = Math.min(
        Math.max(1, runtime.displayStep || (runtime.currentIndex || 0) + 1),
        total
      );
      return {
        mode: "WORKING",
        titlePrefix: `● [${disp}/${total}] `
      };
    }

    // 2. Autopilot finished queue (DONE), halted cleanly after reply, or hit an error
    if (autopilotBadgeLatched === "DONE") {
      return { mode: "DONE", titlePrefix: "✓ " };
    }
    if (autopilotBadgeLatched === "ERROR") {
      return { mode: "ERROR", titlePrefix: "! " };
    }

    // 3. Always-On Passive Turn Watcher (when Autopilot is IDLE / unlatched)
    if (passiveTracker.status === "PASSIVE_WORKING") {
      return { mode: "WORKING", titlePrefix: "● " };
    }
    if (passiveTracker.status === "PASSIVE_DONE") {
      return { mode: "DONE", titlePrefix: "✓ " };
    }
    if (passiveTracker.status === "PASSIVE_ERROR") {
      return { mode: "ERROR", titlePrefix: "! " };
    }

    return { mode: "NONE", titlePrefix: "" };
  }

  function refreshTabStripIndicator(forceApply = false) {
    if (destroyed) return;
    const desired = computeDesiredTabIndicatorState();

    const stateUnchanged =
      !forceApply &&
      desired.mode === appliedIndicatorMode &&
      desired.titlePrefix === appliedTitlePrefix &&
      (desired.mode === "NONE" ? !TAB_STATUS_PREFIX_RE.test(document.title || "") : document.title === lastAppliedTitle);

    if (stateUnchanged) return;

    isApplyingHeadUpdate = true;
    try {
      applyFaviconModeToHead(desired.mode);
      syncDocumentTitleWithPrefix(desired.titlePrefix);
      appliedIndicatorMode = desired.mode;
      appliedTitlePrefix = desired.titlePrefix;
    } finally {
      isApplyingHeadUpdate = false;
    }
  }

  function restoreNativeTabTitleAndFavicon() {
    clearLatchedAutopilotTabBadge(false);
    isApplyingHeadUpdate = true;
    try {
      applyFaviconModeToHead("NONE");
      const restored = stripTabStatusPrefix(document.title || "") || cleanBaseTitle || "ChatGPT";
      if (document.title !== restored) {
        document.title = restored;
      }
      lastAppliedTitle = restored;
      appliedIndicatorMode = "NONE";
      appliedTitlePrefix = "";
    } finally {
      isApplyingHeadUpdate = false;
    }
  }

  function clearLatchedAutopilotTabBadge(shouldRefresh = true) {
    if (autopilotLatchClearTimer) {
      clearTimeout(autopilotLatchClearTimer);
      autopilotLatchClearTimer = null;
    }
    if (autopilotBadgeLatched !== "NONE") {
      autopilotBadgeLatched = "NONE";
      if (shouldRefresh) refreshTabStripIndicator();
    }
  }

  function scheduleAutopilotLatchAutoClear(delayMs) {
    if (autopilotLatchClearTimer) {
      clearTimeout(autopilotLatchClearTimer);
    }
    autopilotLatchClearTimer = setTimeout(() => {
      autopilotLatchClearTimer = null;
      clearLatchedAutopilotTabBadge(true);
    }, delayMs);
  }

  function latchAutopilotTabBadge(mode) {
    if (!passiveWatcherEnabled) return;
    if (autopilotLatchClearTimer) {
      clearTimeout(autopilotLatchClearTimer);
      autopilotLatchClearTimer = null;
    }
    autopilotBadgeLatched = mode;
    refreshTabStripIndicator(true);

    if (!document.hidden && document.hasFocus()) {
      scheduleAutopilotLatchAutoClear(mode === "ERROR" ? 6000 : 4000);
    }
  }

  function mountHeadObserver() {
    if (headObserver || destroyed || !document.head) return;

    // Snapshot native ChatGPT favicons & clean base title immediately on boot
    getHeadFaviconLinks().forEach(snapshotNativeLinkIfNeeded);
    const initialClean = stripTabStatusPrefix(document.title || "");
    if (initialClean) cleanBaseTitle = initialClean;

    headObserver = new MutationObserver((mutations) => {
      if (destroyed || isApplyingHeadUpdate) return;

      let titleChangedExternally = false;
      let iconChangedExternally = false;

      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        const target = m.target;
        if (
          target?.nodeName === "TITLE" ||
          (target === document.head &&
            Array.from(m.addedNodes || []).some((n) => n.nodeName === "TITLE"))
        ) {
          if (document.title !== lastAppliedTitle) {
            titleChangedExternally = true;
          }
        }
        if (
          (target?.nodeName === "LINK" && isTabFaviconLink(target)) ||
          (target === document.head &&
            Array.from(m.addedNodes || []).some((n) => isTabFaviconLink(n)))
        ) {
          iconChangedExternally = true;
        }
      }

      if (!titleChangedExternally && !iconChangedExternally) return;

      if (titleChangedExternally) {
        const externalClean = stripTabStatusPrefix(document.title || "");
        if (externalClean) {
          cleanBaseTitle = externalClean;
        }
      }

      if (iconChangedExternally) {
        getHeadFaviconLinks().forEach(snapshotNativeLinkIfNeeded);
      }

      if (appliedIndicatorMode !== "NONE") {
        refreshTabStripIndicator(true);
      }
    });

    headObserver.observe(document.head, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["href", "media"]
    });
  }

  function unmountHeadObserver() {
    if (headObserver) {
      try {
        headObserver.disconnect();
      } catch (_e) {}
      headObserver = null;
    }
  }

  function onPassiveVisualStateChange(_visualState) {
    refreshTabStripIndicator();
  }

  function clearPassiveAutoClearTimer() {
    if (passiveAutoClearTimer) {
      clearTimeout(passiveAutoClearTimer);
      passiveAutoClearTimer = null;
    }
  }

  function schedulePassiveAutoClear(delayMs) {
    clearPassiveAutoClearTimer();
    passiveAutoClearTimer = setTimeout(() => {
      passiveAutoClearTimer = null;
      if (
        passiveTracker.status === "PASSIVE_DONE" ||
        passiveTracker.status === "PASSIVE_ERROR"
      ) {
        acknowledgePassiveCompletion();
      }
    }, delayMs);
  }

  function setPassiveRuntimeState(nextStatus, detailText = "", elapsedMs = 0, forceSync = true) {
    const changed =
      passiveTracker.status !== nextStatus || runtime.passiveState !== nextStatus;
    passiveTracker.status = nextStatus;
    runtime.passiveState = nextStatus;
    runtime.passiveDetail = detailText;
    if (nextStatus === "PASSIVE_DONE" || nextStatus === "PASSIVE_ERROR") {
      runtime.passiveCompletedAt = Date.now();
      runtime.passiveElapsedMs = elapsedMs;
    } else if (nextStatus === "PASSIVE_IDLE") {
      runtime.passiveCompletedAt = 0;
      runtime.passiveElapsedMs = 0;
    }

    syncKeepAlivePortLifecycle();
    if (changed) {
      onPassiveVisualStateChange(nextStatus);
    }
    if (changed || forceSync) {
      syncState(false);
    }
  }

  function resetPassiveBaselineToCurrentDom(syncToBg = false) {
    clearPassiveAutoClearTimer();
    const snap = captureTurnSnapshot();
    passiveTracker.anchor = buildSerializableAnchor(snap);
    passiveTracker.preSubmitAnchor = null;
    passiveTracker.alertSet = snapshotExistingAlerts();
    passiveTracker.boundPathname = window.location.pathname;
    passiveTracker.boundConvUuid = extractDurableConvUuid(window.location.pathname);
    passiveTracker.startedAt = 0;
    passiveTracker.lastDomChangeTime = Date.now();
    passiveTracker.lastSignature = snap.signature;
    passiveTracker.lastElapsedSyncSec = -1;
    passiveTracker.lastSubmitIntentAt = 0;
    passiveTracker.sawGenerating = false;

    const wasNonIdle = runtime.passiveState !== "PASSIVE_IDLE";
    passiveTracker.status = "PASSIVE_IDLE";
    runtime.passiveState = "PASSIVE_IDLE";
    runtime.passiveDetail = "";
    runtime.passiveCompletedAt = 0;
    runtime.passiveElapsedMs = 0;

    syncKeepAlivePortLifecycle();
    if (wasNonIdle) {
      onPassiveVisualStateChange("PASSIVE_IDLE");
    }
    if (syncToBg || wasNonIdle) {
      syncState(false);
    }
  }

  function acknowledgePassiveCompletion() {
    if (
      passiveTracker.status !== "PASSIVE_DONE" &&
      passiveTracker.status !== "PASSIVE_ERROR"
    ) {
      return;
    }
    resetPassiveBaselineToCurrentDom(true);
  }

  function hasPassiveAssistantReplyCompleted(anchor, snap) {
    if (!snap || snap.looksLikeOnlyThinkingStub) return false;
    if (hasGenuineNewAssistantReply(anchor, snap)) return true;

    // Also handle "Try again" / "Regenerate" on the final turn where userCount stays constant
    // while lastAssistantHash updates after active generation
    if (
      anchor &&
      passiveTracker.sawGenerating &&
      snap.assistantFollowsLastUser &&
      (snap.latestAssistantCompact.length > 0 || snap.hasRichArtifact) &&
      snap.lastAssistantHash &&
      snap.lastAssistantHash !== anchor.lastAssistantHash
    ) {
      return true;
    }
    return false;
  }

  function checkPassiveRouteSwitch() {
    const currentPath = window.location.pathname;
    const currentUuid = extractDurableConvUuid(currentPath);

    if (currentPath === passiveTracker.boundPathname) {
      return false;
    }

    const prevUuid = passiveTracker.boundConvUuid;
    passiveTracker.boundPathname = currentPath;

    // Allow new chat ("/" or "/g/.../project" -> "/c/WEB:..." -> "/c/<uuid>") mid-turn without resetting PASSIVE_WORKING!
    if (!prevUuid && currentUuid) {
      passiveTracker.boundConvUuid = currentUuid;
      return false;
    }

    // Transient "/c/WEB:..." route right after pressing Send on a new chat
    if (!prevUuid && /\/c\/[^/]*:/.test(currentPath)) {
      return false;
    }

    // Switched from an existing conversation UUID to a DIFFERENT conversation or back to New Chat
    if ((prevUuid && currentUuid !== prevUuid) || (!prevUuid && passiveTracker.status !== "PASSIVE_WORKING")) {
      passiveTracker.boundConvUuid = currentUuid;
      passiveTracker.routeHydratingUntil = Date.now() + PASSIVE_HYDRATION_GUARD_MS;
      clearLatchedAutopilotTabBadge(false);
      resetPassiveBaselineToCurrentDom(true);
      return true;
    }

    return false;
  }

  function enterPassiveWorking(snap, generating, anchorOverride) {
    clearPassiveAutoClearTimer();
    passiveTracker.anchor =
      anchorOverride !== undefined ? anchorOverride : passiveTracker.anchor;
    passiveTracker.preSubmitAnchor = null;
    passiveTracker.alertSet = snapshotExistingAlerts();
    passiveTracker.startedAt = Date.now();
    passiveTracker.lastDomChangeTime = Date.now();
    passiveTracker.lastSignature = snap.signature;
    passiveTracker.lastElapsedSyncSec = -1;
    passiveTracker.sawGenerating = Boolean(generating || snap.isThinking);
    passiveTracker.boundPathname = window.location.pathname;
    const liveUuid = extractDurableConvUuid(window.location.pathname);
    if (liveUuid) passiveTracker.boundConvUuid = liveUuid;

    const phaseTxt =
      snap.isThinking && snap.latestAssistantCompact.length === 0
        ? "ChatGPT is thinking..."
        : "ChatGPT is replying...";
    setPassiveRuntimeState("PASSIVE_WORKING", phaseTxt, 0, true);
  }

  function evaluatePassiveTurnTick() {
    if (destroyed) return;

    if (!passiveWatcherEnabled) {
      if (passiveTracker.status !== "PASSIVE_IDLE") {
        resetPassiveBaselineToCurrentDom(true);
      }
      return;
    }

    // Yield cleanly while Autopilot's own active state machine is driving the tab
    if (ACTIVE_STATUSES.includes(runtime.status)) {
      if (!passiveTracker.autopilotWasActive) {
        passiveTracker.autopilotWasActive = true;
        clearPassiveAutoClearTimer();
        passiveTracker.status = "PASSIVE_IDLE";
        runtime.passiveState = "PASSIVE_IDLE";
        runtime.passiveDetail = "";
        runtime.passiveCompletedAt = 0;
        runtime.passiveElapsedMs = 0;
      }
      return;
    }

    // Re-anchor cleanly right after Autopilot finishes, pauses, errors, or stops
    if (passiveTracker.autopilotWasActive) {
      passiveTracker.autopilotWasActive = false;
      if (hasUnsettledPausedInFlightTurn()) {
        const snapInFlight = captureTurnSnapshot();
        const genInFlight = isGenerating(snapInFlight);
        if (genInFlight || snapInFlight.isThinking) {
          enterPassiveWorking(snapInFlight, genInFlight, turnAnchor);
          return;
        }
      }
      passiveTracker.routeHydratingUntil = Date.now() + 800;
      resetPassiveBaselineToCurrentDom(false);
      evaluatePausedInFlightTurnSettle();
      return;
    }

    if (checkPassiveRouteSwitch()) {
      return;
    }

    const snap = captureTurnSnapshot();
    const generating = isGenerating(snap);
    const now = Date.now();
    const recentSubmitIntent = now - passiveTracker.lastSubmitIntentAt < 15000;

    // --- State 1: PASSIVE_IDLE / PASSIVE_DONE / PASSIVE_ERROR (Watching for a new manual turn) ---
    if (passiveTracker.status !== "PASSIVE_WORKING") {
      if (generating || snap.isThinking) {
        // If stream was already active during initial page load before any settled anchor existed,
        // pass anchor = null so completion of this pre-existing stream still triggers PASSIVE_DONE!
        const effectiveAnchor =
          now < passiveTracker.routeHydratingUntil && !recentSubmitIntent
            ? null
            : passiveTracker.preSubmitAnchor || passiveTracker.anchor;
        enterPassiveWorking(snap, generating, effectiveAnchor);
        return;
      }

      if (recentSubmitIntent) {
        const submitBase = passiveTracker.preSubmitAnchor || passiveTracker.anchor;
        if (
          hasNewUserTurnAppeared(submitBase, snap) ||
          hasPassiveAssistantReplyCompleted(submitBase, snap)
        ) {
          enterPassiveWorking(snap, false, submitBase);
        }
        return;
      }

      // During initial load or sidebar chat switch hydration, absorb historical turns silently!
      if (now < passiveTracker.routeHydratingUntil || passiveTracker.anchor === null) {
        passiveTracker.anchor = buildSerializableAnchor(snap);
        passiveTracker.alertSet = snapshotExistingAlerts();
        return;
      }

      // Outside hydration window: detect if a single new uncompleted user turn mounted
      if (hasNewUserTurnAppeared(passiveTracker.anchor, snap) && !snap.hasFinishedActions) {
        enterPassiveWorking(snap, false, passiveTracker.anchor);
        return;
      }

      // Keep idle anchor fresh when user scrolls virtualized history while PASSIVE_IDLE
      if (passiveTracker.status === "PASSIVE_IDLE" && snap.signature !== passiveTracker.lastSignature) {
        passiveTracker.lastSignature = snap.signature;
        passiveTracker.anchor = buildSerializableAnchor(snap);
      }
      return;
    }

    // --- State 2: PASSIVE_WORKING (Actively tracking manual thinking / Deep Research / reply) ---
    if (snap.signature !== passiveTracker.lastSignature) {
      passiveTracker.lastSignature = snap.signature;
      lastRawMainMutationAt = now;
      passiveTracker.lastDomChangeTime = now;
    }

    if (generating || snap.isThinking) {
      passiveTracker.sawGenerating = true;
      lastRawMainMutationAt = now;
      passiveTracker.lastDomChangeTime = now;

      const elapsedMs = Math.max(0, now - (passiveTracker.startedAt || now));
      const elapsedSec = Math.floor(elapsedMs / 1000);
      if (elapsedSec >= 6 && elapsedSec - passiveTracker.lastElapsedSyncSec >= 3) {
        passiveTracker.lastElapsedSyncSec = elapsedSec;
        const label =
          snap.isThinking && snap.latestAssistantCompact.length === 0
            ? `ChatGPT is thinking (${formatDuration(elapsedMs)})`
            : `ChatGPT is replying (${formatDuration(elapsedMs)})`;
        runtime.passiveDetail = label;
        syncState(false);
      }
      return;
    }

    // Generation & thinking indicators are idle — check manual abort first
    if (now - passiveTracker.lastManualStopAt < 6000) {
      passiveTracker.lastManualStopAt = 0;
      resetPassiveBaselineToCurrentDom(true);
      return;
    }

    // Check fresh turn error / usage cap / "Thinking failed"
    const passiveIssue = classifyTurnOrPageIssue(
      snap,
      passiveTracker.alertSet,
      passiveTracker.anchor,
      { ignoreModelFallback: true }
    );
    if (passiveIssue) {
      const errElapsed = Math.max(0, now - (passiveTracker.startedAt || now));
      passiveTracker.anchor = buildSerializableAnchor(snap);
      passiveTracker.preSubmitAnchor = null;
      passiveTracker.lastSubmitIntentAt = 0;
      setPassiveRuntimeState(
        "PASSIVE_ERROR",
        passiveIssue.detail || "ChatGPT reported an error on this reply.",
        errElapsed,
        true
      );
      if (!document.hidden && document.hasFocus()) {
        schedulePassiveAutoClear(6000);
      }
      return;
    }

    // Wait patiently if assistant reply has not mounted yet (silent mid-reasoning window)
    if (!hasPassiveAssistantReplyCompleted(passiveTracker.anchor, snap)) {
      if (now - (passiveTracker.startedAt || now) > PASSIVE_MAX_IDLE_SAFETY_MS) {
        resetPassiveBaselineToCurrentDom(true);
      }
      return;
    }

    if (!getEditor()) return;

    const quietMs = now - (passiveTracker.lastDomChangeTime || now);
    const hasPostTurnControls =
      snap.hasFinishedActions || Boolean(findContinueGeneratingButton());
    const requiredQuietMs = hasPostTurnControls ? 2000 : 8000;

    if (quietMs < requiredQuietMs) {
      return;
    }

    // Reply verified complete!
    const totalElapsedMs = Math.max(0, now - (passiveTracker.startedAt || now));
    passiveTracker.anchor = buildSerializableAnchor(snap);
    passiveTracker.preSubmitAnchor = null;
    passiveTracker.lastSubmitIntentAt = 0;

    const truncatedNote = findContinueGeneratingButton() ? " (Continue available)" : "";
    setPassiveRuntimeState(
      "PASSIVE_DONE",
      `Reply completed in ${formatDuration(totalElapsedMs)}${truncatedNote}`,
      totalElapsedMs,
      true
    );

    // Phase 7D-1: Immediately settle any unaborted Autopilot turn that just finished while PAUSED!
    if (hasUnsettledPausedInFlightTurn()) {
      evaluatePausedInFlightTurnSettle(snap);
    }

    if (!document.hidden && document.hasFocus()) {
      schedulePassiveAutoClear(4000);
    }
  }

  function isMutationInsideAutopilotHud(mutation) {
    const t = mutation?.target;
    if (!t || t.nodeType !== Node.ELEMENT_NODE) return false;
    return Boolean(
      t.id?.startsWith("cgpt-autopilot-hud") ||
        t.closest?.('[id^="cgpt-autopilot-hud"], #cgpt-autopilot-host')
    );
  }

  function isMutationInsideMainThread(mutation) {
    const t = mutation?.target;
    const el =
      t?.nodeType === Node.ELEMENT_NODE
        ? t
        : t?.parentElement || null;
    if (!el) return false;
    if (isExcludedContainer(el)) return false;
    const mainRoot = getMainRoot();
    return Boolean(mainRoot && mainRoot.contains(el));
  }

  function schedulePassiveObserverCheck(customDelayMs) {
    if (destroyed || !passiveWatcherEnabled) return;
    if (passiveObserverTimer) return;

    const sinceLast = Date.now() - passiveLastEvalAt;
    const defaultDelay =
      sinceLast >= PASSIVE_OBSERVER_THROTTLE_MS
        ? 100
        : Math.max(80, PASSIVE_OBSERVER_THROTTLE_MS - sinceLast);
    const waitMs = customDelayMs !== undefined ? customDelayMs : defaultDelay;

    passiveObserverTimer = setTimeout(() => {
      passiveObserverTimer = null;
      passiveLastEvalAt = Date.now();
      evaluatePassiveTurnTick();
    }, waitMs);
  }

  function mountPassiveMutationObserver() {
    if (passiveObserver || destroyed) return;
    const rootNode = document.body || document.documentElement;
    if (!rootNode) return;

    passiveObserver = new MutationObserver((mutations) => {
      if (destroyed) return;

      let relevantOutsideHud = false;
      let mutatedMainThread = false;
      for (let i = 0; i < mutations.length; i++) {
        const m = mutations[i];
        if (!isMutationInsideAutopilotHud(m)) {
          relevantOutsideHud = true;
          if (!mutatedMainThread && isMutationInsideMainThread(m)) {
            mutatedMainThread = true;
          }
        }
      }

      if (mutatedMainThread) {
        lastRawMainMutationAt = Date.now();
      }
      if (relevantOutsideHud && !ACTIVE_STATUSES.includes(runtime.status)) {
        if (passiveWatcherEnabled) {
          schedulePassiveObserverCheck();
        } else if (hasUnsettledPausedInFlightTurn() && !pausedSettleObserverTimer) {
          pausedSettleObserverTimer = setTimeout(() => {
            pausedSettleObserverTimer = null;
            evaluatePausedInFlightTurnSettle();
          }, 220);
        }
      }
    });

    passiveObserver.observe(rootNode, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: [
        "data-talvt-turn-state",
        "data-testid",
        "aria-label",
        "aria-disabled",
        "class"
      ]
    });
  }

  function unmountPassiveMutationObserver() {
    if (passiveObserverTimer) {
      clearTimeout(passiveObserverTimer);
      passiveObserverTimer = null;
    }
    if (pausedSettleObserverTimer) {
      clearTimeout(pausedSettleObserverTimer);
      pausedSettleObserverTimer = null;
    }
    if (passiveObserver) {
      try {
        passiveObserver.disconnect();
      } catch (_e) {}
      passiveObserver = null;
    }
  }

  function onPassiveKeyDownCapture(e) {
    if (destroyed || !passiveWatcherEnabled) return;
    if (ACTIVE_STATUSES.includes(runtime.status)) return;

    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      !e.isComposing &&
      !e.altKey &&
      !e.ctrlKey
    ) {
      const target = e.target;
      const ed = getEditor();
      if (
        target &&
        ((ed && (target === ed || ed.contains(target))) ||
          target.closest?.('[contenteditable="true"], textarea'))
      ) {
        if (passiveTracker.status !== "PASSIVE_WORKING") {
          passiveTracker.preSubmitAnchor = buildSerializableAnchor(captureTurnSnapshot());
        }
        passiveTracker.lastSubmitIntentAt = Date.now();
        schedulePassiveObserverCheck(120);
        return;
      }
    }

    if (autopilotBadgeLatched !== "NONE") {
      clearLatchedAutopilotTabBadge(true);
    }
    if (
      passiveTracker.status === "PASSIVE_DONE" ||
      passiveTracker.status === "PASSIVE_ERROR"
    ) {
      acknowledgePassiveCompletion();
    }
  }

  function onPassivePointerDownCapture(e) {
    if (destroyed || (!passiveWatcherEnabled && !hasUnsettledPausedInFlightTurn())) return;
    const rawTarget = e.composedPath?.()[0] || e.target;
    if (
      rawTarget?.closest?.('[id^="cgpt-autopilot-hud"], #cgpt-autopilot-host')
    ) {
      return;
    }
    if (ACTIVE_STATUSES.includes(runtime.status)) return;

    const btn = rawTarget?.closest?.("button");
    if (btn) {
      const stopBtn = findActiveStopButton();
      const testId = (btn.getAttribute("data-testid") || "").toLowerCase();
      const aria = (btn.getAttribute("aria-label") || "").trim();
      const txt = (btn.textContent || "").trim();

      if (
        (stopBtn && btn === stopBtn) ||
        testId === "stop-button" ||
        /^stop\b/i.test(aria)
      ) {
        passiveTracker.lastManualStopAt = Date.now();
        schedulePassiveObserverCheck(200);
        return;
      }

      const sendBtn = getSendButton();
      const isRegenOrEditSend =
        Boolean(btn.closest("main")) &&
        (/^(try again|regenerate|send|save & submit)$/i.test(txt) ||
          /^(try again|regenerate response|send prompt|send message)$/i.test(aria) ||
          testId.includes("regenerate"));

      if ((sendBtn && btn === sendBtn) || isRegenOrEditSend) {
        if (passiveTracker.status !== "PASSIVE_WORKING") {
          passiveTracker.preSubmitAnchor = buildSerializableAnchor(captureTurnSnapshot());
        }
        passiveTracker.lastSubmitIntentAt = Date.now();
        schedulePassiveObserverCheck(120);
        return;
      }
    }

    if (autopilotBadgeLatched !== "NONE") {
      clearLatchedAutopilotTabBadge(true);
    }
    if (
      passiveTracker.status === "PASSIVE_DONE" ||
      passiveTracker.status === "PASSIVE_ERROR"
    ) {
      acknowledgePassiveCompletion();
    }
  }

  function onPassivePopState() {
    schedulePassiveObserverCheck(80);
  }

  // --- Lifecycle & Tab-Scoped Messaging ---

  function onResize() {
    if (hudState.pos) {
      hudState.pos = clampHudPosition(hudState.pos);
      applyHudPosition();
    }
  }

  function onVisibilityOrFocus() {
    tick();
    evaluatePassiveTurnTick();
    evaluatePausedInFlightTurnSettle();
    if (!document.hidden && document.hasFocus()) {
      if (
        passiveTracker.status === "PASSIVE_DONE" ||
        passiveTracker.status === "PASSIVE_ERROR"
      ) {
        schedulePassiveAutoClear(1500);
      }
      if (autopilotBadgeLatched !== "NONE") {
        scheduleAutopilotLatchAutoClear(1500);
      }
    }
  }

  function onRuntimeMessage(msg, _sender, sendResponse) {
    if (!msg?.type) return false;

    if (msg.type === "PING") {
      sendResponse({ ok: true, version: SCRIPT_VERSION });
      return true;
    }
    if (msg.type === "GET_STATE") {
      sendResponse({
        ok: true,
        version: SCRIPT_VERSION,
        runtime,
        config,
        queueItems,
        hudState,
        turnAnchor,
        pauseSnapshot,
        passiveWatcherEnabled
      });
      return true;
    }
    if (msg.type === "SYNC_TAB_QUEUE") {
      if (msg.config) {
        config = { ...config, ...msg.config };
      }
      if (Array.isArray(msg.queueItems)) {
        applyIncomingQueue(msg.queueItems, msg.queueRevision);
      }
      renderHud();
      sendResponse({ ok: true });
      return true;
    }
    if (msg.type === "START") {
      startAutomation(msg);
      sendResponse({ ok: true, runtime, turnAnchor, pauseSnapshot, stepPatches: drainStepPatches(), logEntries: drainLogEntries() });
      return true;
    }
    if (msg.type === "PAUSE") {
      pauseAutomation({ stopGeneration: Boolean(msg.stopGeneration) });
      sendResponse({ ok: true, runtime, turnAnchor, pauseSnapshot, stepPatches: drainStepPatches(), logEntries: drainLogEntries() });
      return true;
    }
    if (msg.type === "PAUSE_AFTER_TURN") {
      requestGracefulPause();
      sendResponse({ ok: true, runtime, turnAnchor, pauseSnapshot, stepPatches: drainStepPatches(), logEntries: drainLogEntries() });
      return true;
    }
    if (msg.type === "PAUSE_NOW") {
      executeImmediatePause({ stopGeneration: Boolean(msg.stopGeneration) });
      sendResponse({ ok: true, runtime, turnAnchor, pauseSnapshot, stepPatches: drainStepPatches(), logEntries: drainLogEntries() });
      return true;
    }
    if (msg.type === "CANCEL_GRACEFUL_PAUSE") {
      cancelGracefulPause();
      sendResponse({ ok: true, runtime, turnAnchor, pauseSnapshot, stepPatches: drainStepPatches(), logEntries: drainLogEntries() });
      return true;
    }
    if (msg.type === "RESUME") {
      resumeAutomation(msg);
      sendResponse({ ok: true, runtime, turnAnchor, pauseSnapshot, stepPatches: drainStepPatches(), logEntries: drainLogEntries() });
      return true;
    }
    if (msg.type === "SKIP_NEXT") {
      skipOrSendNextNow(msg);
      sendResponse({ ok: true, runtime, turnAnchor, pauseSnapshot, stepPatches: drainStepPatches(), logEntries: drainLogEntries() });
      return true;
    }
    if (msg.type === "RESET_HUD_POS") {
      hudState = { minimized: false, pos: null };
      config.showHud = true;
      renderHud();
      sendResponse({ ok: true, runtime, turnAnchor });
      return true;
    }
    if (msg.type === "GLOBAL_PREFS_UPDATED") {
      const nextEnabled =
        typeof msg.globalPrefs?.passiveTabIndicator === "boolean"
          ? msg.globalPrefs.passiveTabIndicator
          : typeof msg.passiveTabIndicator === "boolean"
            ? msg.passiveTabIndicator
            : passiveWatcherEnabled;

      passiveWatcherEnabled = nextEnabled;
      if (!passiveWatcherEnabled) {
        if (passiveObserverTimer) {
          clearTimeout(passiveObserverTimer);
          passiveObserverTimer = null;
        }
        restoreNativeTabTitleAndFavicon();
        resetPassiveBaselineToCurrentDom(true);
      } else {
        mountPassiveMutationObserver();
        passiveTracker.routeHydratingUntil = Date.now() + 800;
        refreshTabStripIndicator(true);
        schedulePassiveObserverCheck(100);
      }
      sendResponse({ ok: true, passiveWatcherEnabled });
      return true;
    }
    if (msg.type === "STOP") {
      stopAutomation();
      sendResponse({ ok: true, runtime, turnAnchor, pauseSnapshot, stepPatches: drainStepPatches(), logEntries: drainLogEntries() });
      return true;
    }
    return false;
  }

  function teardownSelf() {
    if (destroyed) return;
    destroyed = true;
    runToken += 1;
    clearTimers();
    clearPassiveAutoClearTimer();
    unmountPassiveMutationObserver();
    unmountHeadObserver();
    restoreNativeTabTitleAndFavicon();
    forceStopKeepAlivePort();
    if (tickTimer) clearInterval(tickTimer);
    window.removeEventListener("resize", onResize);
    window.removeEventListener("focus", onVisibilityOrFocus);
    window.removeEventListener("popstate", onPassivePopState);
    document.removeEventListener("visibilitychange", onVisibilityOrFocus);
    document.removeEventListener("keydown", onPassiveKeyDownCapture, true);
    document.removeEventListener("pointerdown", onPassivePointerDownCapture, true);
    try {
      chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    } catch (_e) {}
    if (hudRefs?.host) {
      try {
        hudRefs.host.remove();
      } catch (_e) {}
      hudRefs = null;
    }
  }

  window.__cgptAutopilotCleanup = teardownSelf;

  window.addEventListener("resize", onResize);
  window.addEventListener("focus", onVisibilityOrFocus);
  window.addEventListener("popstate", onPassivePopState);
  document.addEventListener("visibilitychange", onVisibilityOrFocus);
  document.addEventListener("keydown", onPassiveKeyDownCapture, true);
  document.addEventListener("pointerdown", onPassivePointerDownCapture, true);
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  mountHeadObserver();
  mountPassiveMutationObserver();
  rehydrateFromBackgroundSession();
  tickTimer = setInterval(tick, 500);
})();
