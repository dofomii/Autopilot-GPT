const SCRIPT_VERSION = "10.0.9";

const LEGACY_DEMO_LOOP_PROMPT =
  "Proceed to the next unfinished step in our project plan and implement it completely. When every step in the entire project is 100% complete, include [PROJECT_COMPLETE] at the very end of your response.";

const LEGACY_DEMO_STEP_PROMPTS = [
  "Outline a numbered implementation plan for this project. Do not write code yet.",
  "Implement Step 1 from the plan completely with production-ready code.",
  "Implement Step 2 from the plan completely with production-ready code.",
  "Review all code generated so far for bugs, missing edge cases, and integration issues."
];

const DEFAULT_CONFIG = {
  mode: "queue", // "queue" | "loop"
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

const DEFAULT_HUD_STATE = {
  minimized: false,
  pos: null
};

const DEFAULT_GLOBAL_PREFS = {
  passiveTabIndicator: true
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

const MAX_RUN_LOG_ENTRIES = 200;

const MAX_RECOVERABLE_CHECKPOINTS = 25;
const CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000;

const sessionCache = {
  tabSessions: {}, // { [tabIdStr]: TabSession }
  tabFocusMeta: {} // { [tabIdStr]: timestampMs }
};

const localCache = {
  defaultConfig: { ...DEFAULT_CONFIG },
  defaultHudState: { ...DEFAULT_HUD_STATE },
  globalPrefs: { ...DEFAULT_GLOBAL_PREFS },
  recoverableCheckpoints: {}
};

let initPromise = null;
let sessionFlushTimer = null;
let localFlushTimer = null;
let localDefaultsFlushTimer = null;
const keepAlivePorts = new Map();
const injectionLocks = new Map();

// --- Helpers & Queue Utilities ---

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

function splitQueueOutsideCodeFences(raw) {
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

function normalizeQueueItem(rawItem, idx = 0) {
  const prompt = String(rawItem?.prompt || "").trim();
  const customTitle = String(rawItem?.title || "").trim();
  const validStatuses = ["pending", "sending", "running", "completed", "failed", "skipped"];
  const status = validStatuses.includes(rawItem?.status) ? rawItem.status : "pending";

  return {
    id: rawItem?.id ? String(rawItem.id) : makeId(),
    title: customTitle || deriveStepTitle(prompt, idx + 1),
    prompt,
    enabled: rawItem?.enabled !== false,
    status,
    attempts: Math.max(0, Number(rawItem?.attempts) || 0),
    startedAt: rawItem?.startedAt || null,
    durationMs: Math.max(0, Number(rawItem?.durationMs) || 0),
    error: rawItem?.error ? String(rawItem.error) : null
  };
}

function parseRawToQueueItems(rawText) {
  const blocks = splitQueueOutsideCodeFences(rawText);
  return blocks.map((prompt, idx) =>
    normalizeQueueItem({ prompt, title: deriveStepTitle(prompt, idx + 1) }, idx)
  );
}

function mergeQueueItemsPreservingTelemetry(existingItems, incomingItems, sessionRuntime, opts = {}) {
  const allowStatusReset = Boolean(opts.allowStatusReset);
  const prevById = new Map((existingItems || []).map((it) => [it.id, it]));
  const activeStepId = sessionRuntime?.activeStepId || null;

  return (incomingItems || [])
    .map((incoming, idx) => {
      const prev = incoming?.id ? prevById.get(incoming.id) : null;
      const merged = normalizeQueueItem(incoming, idx);
      if (!prev) return merged;

      const isCurrentActiveStep = Boolean(activeStepId && activeStepId === merged.id);
      const prevHasProgressed =
        prev.status === "sending" ||
        prev.status === "running" ||
        prev.status === "completed" ||
        prev.status === "failed" ||
        prev.status === "skipped";

      if (isCurrentActiveStep) {
        merged.status = prev.status;
        merged.attempts = prev.attempts;
        merged.startedAt = prev.startedAt;
        merged.durationMs = prev.durationMs;
        merged.error = prev.error;
      } else if (!allowStatusReset && prevHasProgressed && merged.status === "pending") {
        // Guard against stale UI snapshots overwriting completed/failed/skipped/running steps back to pending
        merged.status = prev.status;
        merged.attempts = Math.max(merged.attempts, prev.attempts || 0);
        merged.startedAt = prev.startedAt ?? merged.startedAt;
        merged.durationMs = Math.max(merged.durationMs, prev.durationMs || 0);
        merged.error = prev.error;
      } else {
        // Even when status is unchanged, never lose recorded attempts/duration telemetry
        merged.attempts = Math.max(merged.attempts, prev.attempts || 0);
        if (!merged.startedAt && prev.startedAt) merged.startedAt = prev.startedAt;
        merged.durationMs = Math.max(merged.durationMs, prev.durationMs || 0);
      }

      return merged;
    })
    .filter((it) => it.prompt.length > 0);
}

function extractBehavioralConfig(rawCfg) {
  if (!rawCfg || typeof rawCfg !== "object") return {};
  const picked = {};
  if (rawCfg.mode === "queue" || rawCfg.mode === "loop") {
    picked.mode = rawCfg.mode;
  }
  if (rawCfg.maxLoops !== undefined) {
    picked.maxLoops = Math.min(100, Math.max(1, Number(rawCfg.maxLoops) || 8));
  }
  if (rawCfg.delaySeconds !== undefined) {
    picked.delaySeconds = Math.min(300, Math.max(1, Number(rawCfg.delaySeconds) || 4));
  }
  if (rawCfg.maxWaitMinutes !== undefined) {
    const mw = Number(rawCfg.maxWaitMinutes);
    picked.maxWaitMinutes = Number.isNaN(mw) ? 90 : Math.min(720, Math.max(0, mw));
  }
  for (const boolKey of [
    "sendImmediatelyIfIdle",
    "autoContinueTruncated",
    "pauseOnModelFallback",
    "showHud"
  ]) {
    if (typeof rawCfg[boolKey] === "boolean") {
      picked[boolKey] = rawCfg[boolKey];
    }
  }
  return picked;
}

function isUnmodifiedLegacyDemoQueue(items) {
  if (!Array.isArray(items) || items.length !== LEGACY_DEMO_STEP_PROMPTS.length) {
    return false;
  }
  return items.every(
    (it, idx) =>
      String(it?.prompt || "").trim() === LEGACY_DEMO_STEP_PROMPTS[idx] &&
      (it?.status || "pending") === "pending" &&
      (Number(it?.attempts) || 0) === 0
  );
}

function isChatGptUrl(url) {
  return /^https:\/\/([a-z0-9-]+\.)?(chatgpt|chat\.openai)\.com/i.test(url || "");
}

function extractDurableConvUuid(urlOrPath) {
  try {
    const pathname = urlOrPath?.startsWith("http")
      ? new URL(urlOrPath).pathname
      : String(urlOrPath || "");
    if (/\/c\/[^/]*:/.test(pathname)) return null;
    const m = pathname.match(
      /\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$|\?)/i
    );
    return m ? m[1].toLowerCase() : null;
  } catch (_e) {
    return null;
  }
}

function cleanTabTitle(rawTitle) {
  const cleaned = String(rawTitle || "")
    .replace(/^(?:(?:[✓●!⏳✅⚠️]\s*(?:\[\d+\/\d+\]\s*)?)+)/u, "")
    .replace(/\s*[-–|·]\s*ChatGPT\s*$/i, "")
    .trim();
  if (!cleaned || /^chatgpt$/i.test(cleaned)) return "ChatGPT";
  return cleaned.length > 44 ? cleaned.slice(0, 43) + "…" : cleaned;
}

function cloneJson(obj) {
  return obj ? JSON.parse(JSON.stringify(obj)) : obj;
}

function createIdleRuntime(totalSteps = 0) {
  return {
    status: "IDLE",
    detail: "Ready on chatgpt.com",
    passiveState: "PASSIVE_IDLE",
    passiveDetail: "",
    passiveCompletedAt: 0,
    passiveElapsedMs: 0,
    activeStepId: null,
    currentIndex: 0,
    displayStep: 1,
    totalSteps,
    stepSent: false,
    stepCredited: false,
    pauseRequested: false,
    pauseRequestedMode: null,
    pauseStopGeneration: false,
    pausedFromStatus: null,
    pausedCooldownMs: 0,
    pausedStoppedGeneration: false,
    manualKickoffAwaitingUser: false,
    autoContinueCount: 0,
    preContinueAssistantLen: 0,
    continueStartedAt: 0,
    continueReturnToGracefulPause: false,
    lastContinueClickedLen: -1,
    lastFenceContinueHash: "",
    pendingContinuationPrompt: null,
    stepInitialStartTime: 0,
    rateLimitRetryCount: 0,
    rateLimitRetryAt: 0,
    lastRateLimitRenderSec: -1,
    pausedBackoffMs: 0,
    initialModelLabel: "",
    currentModelLabel: "",
    lastCapResetHint: "",
    quotaWarningNote: "",
    runStartedAt: 0,
    cooldownRemaining: 0,
    cooldownEndTime: 0,
    slotRetryAt: 0,
    boundConvUuid: null,
    stepStartTime: 0,
    waitStartTime: 0,
    lastDomChangeTime: Date.now(),
    lastElapsedRenderSec: -1,
    lastSlotRenderSec: -1,
    lastSignature: "",
    sawGenerating: false,
    sentCompact: ""
  };
}

function ensureSessionQueueItems(session) {
  if (Array.isArray(session.queueItems)) {
    session.queueItems = session.queueItems
      .map((item, idx) => normalizeQueueItem(item, idx))
      .filter((item) => item.prompt.length > 0);
    return;
  }
  if (session.config?.queueRaw) {
    session.queueItems = parseRawToQueueItems(session.config.queueRaw);
    delete session.config.queueRaw;
    return;
  }
  session.queueItems = [];
}

function createDefaultTabSession(tabId, meta = {}) {
  const convUuid = meta.convUuid || extractDurableConvUuid(meta.url || "");
  return {
    tabId: Number(tabId),
    windowId: meta.windowId ?? null,
    url: meta.url || "",
    tabTitle: cleanTabTitle(meta.title || meta.tabTitle || "ChatGPT"),
    convUuid,
    updatedAt: Date.now(),
    queueRevision: 1,
    queueItems: [],
    config: {
      ...cloneJson(localCache.defaultConfig),
      loopPrompt: "",
      stopPhrase: ""
    },
    hudState: cloneJson(localCache.defaultHudState),
    runtime: createIdleRuntime(0),
    turnAnchor: null,
    pauseSnapshot: null,
    runLog: [],
    pendingStartAfterReload: false
  };
}

// --- Storage Hydration & Coalesced Flushing ---

function scheduleLocalDefaultsFlush() {
  if (localDefaultsFlushTimer) return;
  localDefaultsFlushTimer = setTimeout(() => {
    localDefaultsFlushTimer = null;
    chrome.storage.local
      .set({
        defaultConfig: localCache.defaultConfig,
        defaultHudState: localCache.defaultHudState
      })
      .catch(() => {});
  }, 220);
}

function mirrorBehavioralDefaults(rawCfg) {
  const behavioral = extractBehavioralConfig(rawCfg);
  if (Object.keys(behavioral).length === 0) return;
  localCache.defaultConfig = {
    ...DEFAULT_CONFIG,
    ...localCache.defaultConfig,
    ...behavioral,
    loopPrompt: "",
    stopPhrase: ""
  };
  scheduleLocalDefaultsFlush();
}

async function loadInitialStores() {
  try {
    if (chrome.storage.session?.setAccessLevel) {
      await chrome.storage.session
        .setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" })
        .catch(() => {});
    }
  } catch (_e) {}

  try {
    const localData = await chrome.storage.local.get([
      "defaultConfig",
      "defaultHudState",
      "globalPrefs",
      "recoverableCheckpoints",
      "autopilotConfig",
      "autopilotHudState"
    ]);

    if (localData.globalPrefs && typeof localData.globalPrefs === "object") {
      localCache.globalPrefs = {
        ...DEFAULT_GLOBAL_PREFS,
        ...localData.globalPrefs
      };
    }

    const rawLegacyCfg = localData.defaultConfig || localData.autopilotConfig || null;
    localCache.defaultConfig = {
      ...DEFAULT_CONFIG,
      ...extractBehavioralConfig(rawLegacyCfg),
      loopPrompt: "",
      stopPhrase: ""
    };

    if (localData.defaultHudState) {
      localCache.defaultHudState = { ...DEFAULT_HUD_STATE, ...localData.defaultHudState };
    } else if (localData.autopilotHudState) {
      localCache.defaultHudState = { ...DEFAULT_HUD_STATE, ...localData.autopilotHudState };
    }

    if (localData.recoverableCheckpoints && typeof localData.recoverableCheckpoints === "object") {
      const now = Date.now();
      const pruned = {};
      for (const [uuid, cp] of Object.entries(localData.recoverableCheckpoints)) {
        if (cp && now - (cp.updatedAt || 0) < CHECKPOINT_TTL_MS) {
          pruned[uuid] = cp;
        }
      }
      localCache.recoverableCheckpoints = pruned;
    }

    await chrome.storage.local
      .set({
        defaultConfig: localCache.defaultConfig,
        defaultHudState: localCache.defaultHudState,
        globalPrefs: localCache.globalPrefs
      })
      .catch(() => {});

    // Phase 6A: Prune obsolete template & pre-filled default prompt keys from chrome.storage.local
    await chrome.storage.local
      .remove(["templates", "defaultQueueItems", "autopilotConfig", "autopilotHudState"])
      .catch(() => {});
  } catch (_e) {}

  try {
    const sessionData = await chrome.storage.session.get(["tabSessions", "tabFocusMeta"]);
    if (sessionData.tabSessions && typeof sessionData.tabSessions === "object") {
      sessionCache.tabSessions = sessionData.tabSessions;
      for (const sess of Object.values(sessionCache.tabSessions)) {
        ensureSessionQueueItems(sess);
        // Scrub untouched legacy pre-populated demo prompts on idle sessions
        const isUntouchedIdle =
          (sess.runtime?.status || "IDLE") === "IDLE" &&
          (!Array.isArray(sess.runLog) || sess.runLog.length === 0);
        if (isUntouchedIdle) {
          if (isUnmodifiedLegacyDemoQueue(sess.queueItems)) {
            sess.queueItems = [];
            if (sess.runtime) sess.runtime.totalSteps = 0;
          }
          if (sess.config?.loopPrompt === LEGACY_DEMO_LOOP_PROMPT) {
            sess.config.loopPrompt = "";
          }
          if (sess.config?.stopPhrase === "[PROJECT_COMPLETE]") {
            sess.config.stopPhrase = "";
          }
        }
        sess.queueRevision = sess.queueRevision || 1;
      }
    }
    if (sessionData.tabFocusMeta && typeof sessionData.tabFocusMeta === "object") {
      sessionCache.tabFocusMeta = sessionData.tabFocusMeta;
    }

    const openTabs = await chrome.tabs.query({});
    const openIds = new Set(openTabs.map((t) => String(t.id)));
    let prunedAny = false;
    for (const key of Object.keys(sessionCache.tabSessions)) {
      if (!openIds.has(key)) {
        delete sessionCache.tabSessions[key];
        prunedAny = true;
      }
    }
    if (prunedAny) scheduleSessionFlush();

    for (const tab of openTabs) {
      const key = String(tab.id);
      if (isChatGptUrl(tab.url) && sessionCache.tabSessions[key]) {
        updateTabBadge(tab.id, sessionCache.tabSessions[key].runtime);
      }
    }
  } catch (_e) {}
}

function ensureStateLoaded() {
  if (!initPromise) {
    initPromise = loadInitialStores();
  }
  return initPromise;
}

function scheduleSessionFlush() {
  if (sessionFlushTimer) return;
  sessionFlushTimer = setTimeout(() => {
    sessionFlushTimer = null;
    chrome.storage.session
      .set({
        tabSessions: sessionCache.tabSessions,
        tabFocusMeta: sessionCache.tabFocusMeta
      })
      .catch(() => {});
  }, 140);
}

function scheduleLocalCheckpointFlush() {
  if (localFlushTimer) return;
  localFlushTimer = setTimeout(() => {
    localFlushTimer = null;
    const entries = Object.entries(localCache.recoverableCheckpoints).sort(
      (a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0)
    );
    const trimmed = Object.fromEntries(entries.slice(0, MAX_RECOVERABLE_CHECKPOINTS));
    localCache.recoverableCheckpoints = trimmed;
    chrome.storage.local.set({ recoverableCheckpoints: trimmed }).catch(() => {});
  }, 300);
}

function recordCheckpointForSession(session) {
  const uuid = session?.runtime?.boundConvUuid || session?.convUuid;
  if (!uuid) return;

  const status = session.runtime?.status || "IDLE";
  if (status === "IDLE") {
    if (localCache.recoverableCheckpoints[uuid]) {
      delete localCache.recoverableCheckpoints[uuid];
      scheduleLocalCheckpointFlush();
    }
    return;
  }

  localCache.recoverableCheckpoints[uuid] = {
    convUuid: uuid,
    updatedAt: Date.now(),
    queueItems: cloneJson(session.queueItems),
    config: cloneJson(session.config),
    hudState: cloneJson(session.hudState),
    runtime: cloneJson(session.runtime),
    turnAnchor: cloneJson(session.turnAnchor),
    pauseSnapshot: cloneJson(session.pauseSnapshot),
    runLog: cloneJson((session.runLog || []).slice(-MAX_RUN_LOG_ENTRIES))
  };
  scheduleLocalCheckpointFlush();
}

// --- Badges & UI Broadcasts ---

function updateTabBadge(tabId, rt) {
  if (!tabId || !rt) return;
  const status = rt.status || "IDLE";

  try {
    if (
      status === "PAUSING_AFTER_TURN" ||
      rt.pauseRequested ||
      (status === "CONTINUING_REPLY" && rt.continueReturnToGracefulPause)
    ) {
      chrome.action.setBadgeText({ tabId, text: "PAUS" });
      chrome.action.setBadgeBackgroundColor({ tabId, color: "#f59e0b" });
    } else if (status === "RATE_LIMIT_BACKOFF") {
      chrome.action.setBadgeText({ tabId, text: "RATE" });
      chrome.action.setBadgeBackgroundColor({ tabId, color: "#f59e0b" });
    } else if (status === "WAITING_ACCOUNT_SLOT") {
      chrome.action.setBadgeText({ tabId, text: "WAIT" });
      chrome.action.setBadgeBackgroundColor({ tabId, color: "#f59e0b" });
    } else if (ACTIVE_STATUSES.includes(status)) {
      const total = Math.max(1, Number(rt.totalSteps) || 1);
      const disp = Math.min(
        Math.max(1, rt.displayStep || (rt.currentIndex || 0) + 1),
        total
      );
      chrome.action.setBadgeText({ tabId, text: `${disp}/${total}` });
      chrome.action.setBadgeBackgroundColor({ tabId, color: "#10a37f" });
    } else if (status === "PAUSED" || status === "ERROR") {
      chrome.action.setBadgeText({ tabId, text: "!" });
      chrome.action.setBadgeBackgroundColor({ tabId, color: "#ef4444" });
    } else if (status === "DONE") {
      chrome.action.setBadgeText({ tabId, text: "OK" });
      chrome.action.setBadgeBackgroundColor({ tabId, color: "#3b82f6" });
    } else if (
      localCache.globalPrefs.passiveTabIndicator !== false &&
      rt.passiveState === "PASSIVE_DONE"
    ) {
      chrome.action.setBadgeText({ tabId, text: "✓" });
      chrome.action.setBadgeBackgroundColor({ tabId, color: "#10a37f" });
    } else if (
      localCache.globalPrefs.passiveTabIndicator !== false &&
      rt.passiveState === "PASSIVE_WORKING"
    ) {
      chrome.action.setBadgeText({ tabId, text: "••" });
      chrome.action.setBadgeBackgroundColor({ tabId, color: "#f59e0b" });
    } else if (
      localCache.globalPrefs.passiveTabIndicator !== false &&
      rt.passiveState === "PASSIVE_ERROR"
    ) {
      chrome.action.setBadgeText({ tabId, text: "!" });
      chrome.action.setBadgeBackgroundColor({ tabId, color: "#ef4444" });
    } else {
      chrome.action.setBadgeText({ tabId, text: "" });
    }
  } catch (_e) {}
}

function clearTabBadge(tabId) {
  if (!tabId) return;
  try {
    chrome.action.setBadgeText({ tabId, text: "" });
  } catch (_e) {}
}

function broadcastToViews(payload) {
  chrome.runtime.sendMessage(payload).catch(() => {});
}

// --- Content Script Attachment Helper ---

async function ensureContentScriptReady(tabId) {
  try {
    const ping = await chrome.tabs.sendMessage(tabId, { type: "PING" });
    if (ping?.version === SCRIPT_VERSION) return true;
  } catch (_e) {}

  if (injectionLocks.has(tabId)) {
    return injectionLocks.get(tabId);
  }

  const p = (async () => {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !isChatGptUrl(tab.url)) {
      throw new Error("Target tab is not on chatgpt.com");
    }
    if (tab.discarded) {
      await chrome.tabs.reload(tabId);
      const startWait = Date.now();
      while (Date.now() - startWait < 6000) {
        await new Promise((r) => setTimeout(r, 250));
        try {
          const pingAfterReload = await chrome.tabs.sendMessage(tabId, { type: "PING" });
          if (pingAfterReload?.version === SCRIPT_VERSION) return true;
        } catch (_e) {}
      }
    }

    await chrome.scripting.executeScript({
      target: { tabId },
      files: ["content.js"]
    });
    await new Promise((r) => setTimeout(r, 150));
    return true;
  })();

  injectionLocks.set(tabId, p);
  try {
    return await p;
  } finally {
    injectionLocks.delete(tabId);
  }
}

// --- Multi-Tab Discovery ---

async function buildChatTabsSummary(currentWindowId) {
  await ensureStateLoaded();
  const allTabs = await chrome.tabs.query({});
  const chatTabs = allTabs.filter((t) => t.id && isChatGptUrl(t.url));

  let dirty = false;
  const summaries = chatTabs.map((t) => {
    const key = String(t.id);
    if (!sessionCache.tabSessions[key]) {
      sessionCache.tabSessions[key] = createDefaultTabSession(t.id, {
        windowId: t.windowId,
        url: t.url,
        title: t.title
      });
      dirty = true;
    } else {
      ensureSessionQueueItems(sessionCache.tabSessions[key]);
      sessionCache.tabSessions[key].windowId = t.windowId;
      sessionCache.tabSessions[key].url = t.url || sessionCache.tabSessions[key].url;
      if (t.title) {
        sessionCache.tabSessions[key].tabTitle = cleanTabTitle(t.title);
      }
    }

    const sess = sessionCache.tabSessions[key];
    return {
      tabId: t.id,
      windowId: t.windowId,
      inCurrentWindow: currentWindowId ? t.windowId === currentWindowId : true,
      active: Boolean(t.active),
      discarded: Boolean(t.discarded),
      url: t.url || "",
      title: sess.tabTitle || cleanTabTitle(t.title),
      status: sess.runtime?.status || "IDLE",
      passiveState: sess.runtime?.passiveState || "PASSIVE_IDLE",
      passiveDetail: sess.runtime?.passiveDetail || "",
      displayStep: sess.runtime?.displayStep || 1,
      totalSteps: sess.runtime?.totalSteps || 0,
      detail: sess.runtime?.detail || "Ready",
      updatedAt: sess.updatedAt || 0,
      lastFocusedAt: sessionCache.tabFocusMeta[key] || t.lastAccessed || 0
    };
  });

  if (dirty) scheduleSessionFlush();

  let recommended = summaries.find((s) => s.inCurrentWindow && s.active);
  if (!recommended) {
    const runningInWin = summaries
      .filter((s) => s.inCurrentWindow && ACTIVE_STATUSES.includes(s.status))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const runningAny = summaries
      .filter((s) => ACTIVE_STATUSES.includes(s.status))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    recommended = runningInWin[0] || runningAny[0] || null;
  }
  if (!recommended && summaries.length > 0) {
    recommended = [...summaries].sort((a, b) => b.lastFocusedAt - a.lastFocusedAt)[0];
  }

  return {
    tabs: summaries,
    recommendedTabId: recommended ? recommended.tabId : null
  };
}

// --- Merge Execution Telemetry Patches by Step ID (Zero Race Conditions!) ---

function applyStepPatchesToSession(session, stepPatches) {
  if (!Array.isArray(stepPatches) || stepPatches.length === 0) return false;
  ensureSessionQueueItems(session);
  const byId = new Map(session.queueItems.map((item) => [item.id, item]));
  let mutated = false;

  for (const patch of stepPatches) {
    if (!patch?.id) continue;
    const target = byId.get(patch.id);
    if (!target) continue;

    if (patch.status !== undefined) target.status = patch.status;
    if (patch.attempts !== undefined) target.attempts = patch.attempts;
    if (patch.startedAt !== undefined) target.startedAt = patch.startedAt;
    if (patch.durationMs !== undefined) target.durationMs = patch.durationMs;
    if (patch.error !== undefined) target.error = patch.error;
    mutated = true;
  }
  return mutated;
}

function appendRunLogEntries(session, logEntries) {
  if (!Array.isArray(logEntries) || logEntries.length === 0) return false;
  if (!Array.isArray(session.runLog)) session.runLog = [];
  for (const entry of logEntries) {
    if (!entry || typeof entry !== "object") continue;
    session.runLog.push({
      ts: Number(entry.ts) || Date.now(),
      iso: entry.iso || new Date().toISOString(),
      event: String(entry.event || "INFO"),
      stepNumber: entry.stepNumber ?? null,
      stepTitle: entry.stepTitle ? String(entry.stepTitle) : "",
      status: entry.status ? String(entry.status) : "",
      durationMs: Math.max(0, Number(entry.durationMs) || 0),
      model: entry.model ? String(entry.model) : "",
      detail: entry.detail ? String(entry.detail) : ""
    });
  }
  if (session.runLog.length > MAX_RUN_LOG_ENTRIES) {
    session.runLog = session.runLog.slice(-MAX_RUN_LOG_ENTRIES);
  }
  return true;
}

function syncQueueToContentScript(tabId, session) {
  if (!tabId || !session) return;
  chrome.tabs
    .sendMessage(tabId, {
      type: "SYNC_TAB_QUEUE",
      queueItems: session.queueItems,
      queueRevision: session.queueRevision || 1,
      config: session.config
    })
    .catch(() => {});
}

// --- Chrome Lifecycle Listeners ---

async function attachContentScriptsToOpenChatTabs() {
  await ensureStateLoaded();
  try {
    const tabs = await chrome.tabs.query({});
    for (const t of tabs) {
      if (t.id && !t.discarded && isChatGptUrl(t.url)) {
        ensureContentScriptReady(t.id).catch(() => {});
      }
    }
  } catch (_e) {}
}

chrome.runtime.onInstalled.addListener(() => {
  attachContentScriptsToOpenChatTabs();
});

chrome.runtime.onStartup?.addListener(() => {
  ensureStateLoaded();
});

chrome.tabs.onActivated.addListener(async (activeInfo) => {
  await ensureStateLoaded();
  sessionCache.tabFocusMeta[String(activeInfo.tabId)] = Date.now();
  scheduleSessionFlush();

  try {
    const tab = await chrome.tabs.get(activeInfo.tabId);
    broadcastToViews({
      type: "BROWSER_TAB_ACTIVATED",
      tabId: activeInfo.tabId,
      windowId: activeInfo.windowId,
      isChatGpt: isChatGptUrl(tab?.url || "")
    });
  } catch (_e) {}
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ensureStateLoaded();
  const key = String(tabId);
  const ports = keepAlivePorts.get(tabId);
  if (ports) {
    for (const p of ports) {
      try {
        p.disconnect();
      } catch (_e) {}
    }
    keepAlivePorts.delete(tabId);
  }

  if (sessionCache.tabSessions[key] || sessionCache.tabFocusMeta[key]) {
    delete sessionCache.tabSessions[key];
    delete sessionCache.tabFocusMeta[key];
    scheduleSessionFlush();
    broadcastToViews({ type: "TAB_LIST_CHANGED", removedTabId: tabId });
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await ensureStateLoaded();
  const key = String(tabId);
  const existing = sessionCache.tabSessions[key];

  if (changeInfo.url && !isChatGptUrl(changeInfo.url)) {
    clearTabBadge(tabId);
    if (existing) {
      if (ACTIVE_STATUSES.includes(existing.runtime?.status)) {
        existing.runtime.status = "PAUSED";
        existing.runtime.detail = "Paused: tab navigated away from ChatGPT.";
        existing.updatedAt = Date.now();
        recordCheckpointForSession(existing);
      }
      scheduleSessionFlush();
      broadcastToViews({ type: "TAB_LIST_CHANGED" });
      broadcastToViews({ type: "TAB_SESSION_UPDATED", tabId, session: existing });
    }
    return;
  }

  if (tab && isChatGptUrl(tab.url)) {
    if (existing) {
      let changed = false;
      if (tab.url && existing.url !== tab.url) {
        existing.url = tab.url;
        const newUuid = extractDurableConvUuid(tab.url);
        if (newUuid) existing.convUuid = newUuid;
        changed = true;
      }
      if (tab.title) {
        const cleaned = cleanTabTitle(tab.title);
        if (existing.tabTitle !== cleaned) {
          existing.tabTitle = cleaned;
          changed = true;
        }
      }
      if (changeInfo.status === "complete") {
        updateTabBadge(tabId, existing.runtime);
        changed = true;
      }
      if (changed) {
        scheduleSessionFlush();
        broadcastToViews({ type: "TAB_LIST_CHANGED" });
      }
    } else if (changeInfo.status === "complete") {
      broadcastToViews({ type: "TAB_LIST_CHANGED" });
    }
  }
});

// --- Central Message Router ---

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg?.type) return false;

  // 1. Content script boot & F5 / Memory Saver rehydration
  if (msg.type === "INIT_TAB_SESSION") {
    (async () => {
      await ensureStateLoaded();
      const tabId = sender?.tab?.id;
      if (!tabId) {
        sendResponse({ ok: false, error: "Missing sender tab ID" });
        return;
      }

      const key = String(tabId);
      const pageUuid = msg.convUuid || extractDurableConvUuid(msg.url || sender?.tab?.url || "");
      let session = sessionCache.tabSessions[key];
      let rehydrated = false;

      if (session) {
        ensureSessionQueueItems(session);
        session.windowId = sender?.tab?.windowId ?? session.windowId;
        session.url = msg.url || sender?.tab?.url || session.url;
        if (msg.title || sender?.tab?.title) {
          session.tabTitle = cleanTabTitle(msg.title || sender?.tab?.title);
        }

        const boundUuid = session.runtime?.boundConvUuid;
        const isActive = ACTIVE_STATUSES.includes(session.runtime?.status);

        if (isActive && boundUuid && pageUuid && boundUuid !== pageUuid) {
          session.runtime.status = "PAUSED";
          session.runtime.detail = "Paused: tab loaded a different conversation.";
          recordCheckpointForSession(session);
        } else if (
          isActive ||
          session.runtime?.status === "PAUSED" ||
          session.runtime?.status === "ERROR"
        ) {
          rehydrated = true;
        }

        if (pageUuid) session.convUuid = pageUuid;
        session.updatedAt = Date.now();
      } else {
        const claimedUuids = new Set(
          Object.values(sessionCache.tabSessions)
            .map((s) => s.runtime?.boundConvUuid || s.convUuid)
            .filter(Boolean)
        );
        const checkpoint =
          pageUuid && !claimedUuids.has(pageUuid)
            ? localCache.recoverableCheckpoints[pageUuid]
            : null;

        if (checkpoint && checkpoint.runtime?.status && checkpoint.runtime.status !== "IDLE") {
          const restoredItems = Array.isArray(checkpoint.queueItems)
            ? checkpoint.queueItems
                .map((it, idx) => normalizeQueueItem(it, idx))
                .filter((it) => it.prompt.length > 0)
            : checkpoint.config?.queueRaw
              ? parseRawToQueueItems(checkpoint.config.queueRaw)
              : [];

          session = {
            tabId,
            windowId: sender?.tab?.windowId ?? null,
            url: msg.url || sender?.tab?.url || "",
            tabTitle: cleanTabTitle(msg.title || sender?.tab?.title || "ChatGPT"),
            convUuid: pageUuid,
            updatedAt: Date.now(),
            queueRevision: 1,
            queueItems: restoredItems,
            config: { ...localCache.defaultConfig, ...(checkpoint.config || {}) },
            hudState: { ...localCache.defaultHudState, ...(checkpoint.hudState || {}) },
            runtime: { ...createIdleRuntime(restoredItems.length), ...(checkpoint.runtime || {}) },
            turnAnchor: checkpoint.turnAnchor || null,
            pauseSnapshot: checkpoint.pauseSnapshot || null,
            runLog: Array.isArray(checkpoint.runLog)
              ? checkpoint.runLog.slice(-MAX_RUN_LOG_ENTRIES)
              : [],
            pendingStartAfterReload: false
          };
          delete session.config.queueRaw;
          rehydrated = true;
        } else {
          session = createDefaultTabSession(tabId, {
            windowId: sender?.tab?.windowId,
            url: msg.url || sender?.tab?.url,
            title: msg.title || sender?.tab?.title,
            convUuid: pageUuid
          });
        }
        sessionCache.tabSessions[key] = session;
      }

      const shouldAutoStart = Boolean(session.pendingStartAfterReload);
      session.pendingStartAfterReload = false;

      updateTabBadge(tabId, session.runtime);
      scheduleSessionFlush();
      broadcastToViews({ type: "TAB_LIST_CHANGED" });
      broadcastToViews({ type: "TAB_SESSION_UPDATED", tabId, session });

      sendResponse({
        ok: true,
        tabId,
        rehydrated,
        shouldAutoStart,
        session,
        globalPrefs: localCache.globalPrefs
      });
    })();
    return true;
  }

  // 2. Content script runtime + ID-scoped stepPatches sync
  if (msg.type === "AUTOPILOT_TAB_SYNC") {
    (async () => {
      await ensureStateLoaded();
      const tabId = sender?.tab?.id;
      if (!tabId) {
        sendResponse({ ok: false });
        return;
      }
      const key = String(tabId);
      if (!sessionCache.tabSessions[key]) {
        sessionCache.tabSessions[key] = createDefaultTabSession(tabId, {
          windowId: sender?.tab?.windowId,
          url: sender?.tab?.url,
          title: sender?.tab?.title
        });
      }

      const session = sessionCache.tabSessions[key];
      const prevStatus = session.runtime?.status;
      const prevPassive = session.runtime?.passiveState;

      // Apply step status/duration/attempt patches strictly by item.id so concurrent UI edits never conflict!
      const patchedSteps = applyStepPatchesToSession(session, msg.stepPatches);
      const appendedLogs = appendRunLogEntries(session, msg.logEntries);

      if (msg.runtime) {
        session.runtime = { ...session.runtime, ...msg.runtime };
        if (msg.runtime.boundConvUuid) {
          session.convUuid = msg.runtime.boundConvUuid;
        }
      }
      if (msg.turnAnchor !== undefined) {
        session.turnAnchor = msg.turnAnchor;
      }
      if (msg.pauseSnapshot !== undefined) {
        session.pauseSnapshot = msg.pauseSnapshot;
      }
      if (sender?.tab?.title) {
        session.tabTitle = cleanTabTitle(sender.tab.title);
      }
      session.updatedAt = Date.now();

      updateTabBadge(tabId, session.runtime);
      scheduleSessionFlush();

      if (
        msg.checkpoint ||
        patchedSteps ||
        appendedLogs ||
        prevStatus !== session.runtime?.status ||
        prevPassive !== session.runtime?.passiveState
      ) {
        recordCheckpointForSession(session);
        broadcastToViews({ type: "TAB_LIST_CHANGED" });
      }

      broadcastToViews({
        type: "TAB_SESSION_UPDATED",
        tabId,
        session
      });

      sendResponse({ ok: true });
    })();
    return true;
  }

  // 3. Per-tab floating HUD state update
  if (msg.type === "UPDATE_TAB_HUD") {
    (async () => {
      await ensureStateLoaded();
      const tabId = sender?.tab?.id;
      if (!tabId) {
        sendResponse({ ok: false });
        return;
      }
      const key = String(tabId);
      if (!sessionCache.tabSessions[key]) {
        sessionCache.tabSessions[key] = createDefaultTabSession(tabId, {
          windowId: sender?.tab?.windowId,
          url: sender?.tab?.url,
          title: sender?.tab?.title
        });
      }
      const session = sessionCache.tabSessions[key];
      if (msg.hudState) {
        session.hudState = { ...session.hudState, ...msg.hudState };
        localCache.defaultHudState = { ...localCache.defaultHudState, ...msg.hudState };
        scheduleLocalDefaultsFlush();
      }
      if (typeof msg.showHud === "boolean") {
        session.config = { ...session.config, showHud: msg.showHud };
        mirrorBehavioralDefaults({ showHud: msg.showHud });
      }
      session.updatedAt = Date.now();
      scheduleSessionFlush();

      broadcastToViews({
        type: "TAB_SESSION_UPDATED",
        tabId,
        session
      });
      sendResponse({ ok: true });
    })();
    return true;
  }

  // 4. List all open ChatGPT tabs + behavioral defaults + globalPrefs
  if (msg.type === "LIST_CHAT_TABS") {
    (async () => {
      const summary = await buildChatTabsSummary(msg.currentWindowId);
      sendResponse({
        ok: true,
        ...summary,
        defaultConfig: localCache.defaultConfig,
        globalPrefs: localCache.globalPrefs
      });
    })();
    return true;
  }

  // 5. Get isolated session for a specific tabId
  if (msg.type === "GET_TAB_SESSION") {
    (async () => {
      await ensureStateLoaded();
      const tabId = Number(msg.tabId);
      if (!tabId) {
        sendResponse({
          ok: false,
          defaultConfig: localCache.defaultConfig,
          globalPrefs: localCache.globalPrefs
        });
        return;
      }

      const key = String(tabId);
      if (!sessionCache.tabSessions[key]) {
        try {
          const tab = await chrome.tabs.get(tabId);
          sessionCache.tabSessions[key] = createDefaultTabSession(tabId, {
            windowId: tab.windowId,
            url: tab.url,
            title: tab.title
          });
          scheduleSessionFlush();
        } catch (_e) {
          sendResponse({ ok: false, error: "Selected tab is no longer open." });
          return;
        }
      } else {
        ensureSessionQueueItems(sessionCache.tabSessions[key]);
      }

      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab && !tab.discarded && isChatGptUrl(tab.url)) {
          await ensureContentScriptReady(tabId);
        }
      } catch (_e) {}

      sendResponse({
        ok: true,
        session: sessionCache.tabSessions[key],
        globalPrefs: localCache.globalPrefs
      });
    })();
    return true;
  }

  // 6. Update per-tab config and/or stateful queueItems + zero-click behavioral default mirroring
  if (msg.type === "UPDATE_TAB_SESSION_DATA") {
    (async () => {
      await ensureStateLoaded();
      const tabId = Number(msg.tabId);

      if (msg.config) {
        mirrorBehavioralDefaults(msg.config);
      }

      if (!tabId) {
        sendResponse({
          ok: true,
          savedToDefault: true,
          defaultConfig: localCache.defaultConfig
        });
        return;
      }

      const key = String(tabId);
      if (!sessionCache.tabSessions[key]) {
        sessionCache.tabSessions[key] = createDefaultTabSession(tabId);
      }

      const session = sessionCache.tabSessions[key];
      if (msg.config) {
        session.config = { ...session.config, ...msg.config };
      }
      if (Array.isArray(msg.queueItems)) {
        session.queueItems = mergeQueueItemsPreservingTelemetry(
          session.queueItems,
          msg.queueItems,
          session.runtime,
          { allowStatusReset: Boolean(msg.allowStatusReset) }
        );

        session.queueRevision = (session.queueRevision || 1) + 1;
        const enabledCount = session.queueItems.filter((i) => i.enabled !== false).length;
        if (session.config.mode === "queue") {
          session.runtime.totalSteps = enabledCount;
        }
      }

      session.updatedAt = Date.now();
      scheduleSessionFlush();
      syncQueueToContentScript(tabId, session);

      // Broadcast to other open UI surfaces (e.g. keep Popup & Side Panel in sync!)
      broadcastToViews({
        type: "TAB_SESSION_UPDATED",
        tabId,
        session,
        sourceViewId: msg.sourceViewId || null
      });

      sendResponse({ ok: true, session });
    })();
    return true;
  }

  // Phase 5C: Global Preferences Read & Multi-Tab Instant Broadcast
  if (msg.type === "GET_GLOBAL_PREFS") {
    (async () => {
      await ensureStateLoaded();
      sendResponse({ ok: true, globalPrefs: localCache.globalPrefs });
    })();
    return true;
  }

  if (msg.type === "UPDATE_GLOBAL_PREFS") {
    (async () => {
      await ensureStateLoaded();
      const incoming = msg.globalPrefs && typeof msg.globalPrefs === "object" ? msg.globalPrefs : {};
      if (typeof incoming.passiveTabIndicator === "boolean") {
        localCache.globalPrefs.passiveTabIndicator = incoming.passiveTabIndicator;
      }

      await chrome.storage.local
        .set({ globalPrefs: localCache.globalPrefs })
        .catch(() => {});

      const enabled = localCache.globalPrefs.passiveTabIndicator !== false;

      // Immediately clear cached passive states & toolbar badges across all tracked sessions if turned OFF
      let mutatedSessions = false;
      for (const [key, sess] of Object.entries(sessionCache.tabSessions)) {
        if (!sess?.runtime) continue;
        if (!enabled && sess.runtime.passiveState && sess.runtime.passiveState !== "PASSIVE_IDLE") {
          sess.runtime.passiveState = "PASSIVE_IDLE";
          sess.runtime.passiveDetail = "";
          sess.runtime.passiveCompletedAt = 0;
          sess.runtime.passiveElapsedMs = 0;
          sess.updatedAt = Date.now();
          mutatedSessions = true;
        }
        updateTabBadge(Number(key), sess.runtime);
      }
      if (mutatedSessions) {
        scheduleSessionFlush();
      }

      // Broadcast instant update to every open ChatGPT tab so native favicons/titles restore or activate live!
      try {
        const allTabs = await chrome.tabs.query({});
        for (const t of allTabs) {
          if (!t.id || t.discarded || !isChatGptUrl(t.url)) continue;
          if (enabled) {
            await ensureContentScriptReady(t.id).catch(() => {});
          }
          chrome.tabs
            .sendMessage(t.id, {
              type: "GLOBAL_PREFS_UPDATED",
              globalPrefs: localCache.globalPrefs,
              passiveTabIndicator: enabled
            })
            .catch(() => {});
        }
      } catch (_e) {}

      broadcastToViews({
        type: "GLOBAL_PREFS_UPDATED",
        globalPrefs: localCache.globalPrefs,
        sourceViewId: msg.sourceViewId || null
      });
      broadcastToViews({ type: "TAB_LIST_CHANGED" });

      sendResponse({ ok: true, globalPrefs: localCache.globalPrefs });
    })();
    return true;
  }

  if (msg.type === "CLEAR_RUN_LOG") {
    (async () => {
      await ensureStateLoaded();
      const tabId = Number(msg.tabId);
      const key = String(tabId);
      if (tabId && sessionCache.tabSessions[key]) {
        sessionCache.tabSessions[key].runLog = [];
        sessionCache.tabSessions[key].updatedAt = Date.now();
        scheduleSessionFlush();
        broadcastToViews({
          type: "TAB_SESSION_UPDATED",
          tabId,
          session: sessionCache.tabSessions[key]
        });
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  // 9. Dispatch runtime commands (START, RESTART_QUEUE, RUN_FROM_STEP, RETRY_STEP, PAUSE, RESUME, SKIP_NEXT, STOP, RESET_HUD_POS)
  if (msg.type === "DISPATCH_TAB_COMMAND") {
    (async () => {
      const outcome = await executeTabCommandInternal(msg.tabId, msg.command, {
        config: msg.config,
        queueItems: msg.queueItems,
        stepId: msg.stepId,
        forceResetAll: msg.forceResetAll,
        stopGeneration: msg.stopGeneration
      });
      sendResponse(outcome);
    })();
    return true;
  }

  return false;
});

async function executeTabCommandInternal(rawTabId, command, opts = {}) {
  await ensureStateLoaded();
  const tabId = Number(rawTabId);
  if (!tabId) {
    return {
      ok: false,
      error: "Open https://chatgpt.com in a tab first, then click Start Autopilot."
    };
  }

  const key = String(tabId);
  if (!sessionCache.tabSessions[key]) {
    sessionCache.tabSessions[key] = createDefaultTabSession(tabId);
  }
  const session = sessionCache.tabSessions[key];
  ensureSessionQueueItems(session);

  const PURE_TRANSPORT_CMDS = new Set([
    "PAUSE",
    "PAUSE_AFTER_TURN",
    "PAUSE_NOW",
    "CANCEL_GRACEFUL_PAUSE",
    "STOP",
    "RESET_HUD_POS"
  ]);
  const isPureTransportCmd = PURE_TRANSPORT_CMDS.has(command);

  if (opts.config) {
    session.config = { ...session.config, ...opts.config };
  }
  if (Array.isArray(opts.queueItems) && !isPureTransportCmd) {
    const isFullResetCmd =
      command === "RESTART_QUEUE" || command === "RUN_FROM_STEP";
    session.queueItems = isFullResetCmd
      ? opts.queueItems
          .map((it, i) => normalizeQueueItem(it, i))
          .filter((it) => it.prompt.length > 0)
      : mergeQueueItemsPreservingTelemetry(
          session.queueItems,
          opts.queueItems,
          session.runtime,
          { allowStatusReset: false }
        );
    session.queueRevision = (session.queueRevision || 1) + 1;
  }

  let contentCommand = command;

  if (command === "RESTART_QUEUE") {
    if (session.config.mode === "queue") {
      for (const item of session.queueItems) {
        if (item.enabled !== false) {
          item.status = "pending";
          item.attempts = 0;
          item.startedAt = null;
          item.durationMs = 0;
          item.error = null;
        }
      }
      session.queueRevision = (session.queueRevision || 1) + 1;
    }
    session.pauseSnapshot = null;
    contentCommand = "START";
  } else if (command === "START" && session.config.mode === "queue") {
    const enabledItems = session.queueItems.filter((i) => i.enabled !== false);
    const hasPending = enabledItems.some((i) => i.status === "pending");

    if (!hasPending || opts.forceResetAll) {
      for (const item of session.queueItems) {
        if (item.enabled !== false) {
          item.status = "pending";
          item.attempts = 0;
          item.startedAt = null;
          item.durationMs = 0;
          item.error = null;
        }
      }
      session.queueRevision = (session.queueRevision || 1) + 1;
    }
    session.pauseSnapshot = null;
  } else if (command === "RUN_FROM_STEP" && opts.stepId) {
    session.config.mode = "queue";
    const targetIdx = session.queueItems.findIndex((i) => i.id === opts.stepId);
    if (targetIdx === -1) {
      return { ok: false, error: "Selected step was not found in queue." };
    }
    session.queueItems.forEach((item, idx) => {
      if (idx === targetIdx) {
        item.enabled = true;
        item.status = "pending";
        item.error = null;
        item.durationMs = 0;
      } else if (idx < targetIdx) {
        if (item.enabled !== false && item.status !== "completed") {
          item.status = "skipped";
          item.error = null;
        }
      } else if (item.enabled !== false) {
        item.status = "pending";
        item.error = null;
        item.durationMs = 0;
      }
    });
    session.queueRevision = (session.queueRevision || 1) + 1;
    session.pauseSnapshot = null;
    contentCommand = "START";
  } else if (command === "RETRY_STEP" && opts.stepId) {
    session.config.mode = "queue";
    const target = session.queueItems.find((i) => i.id === opts.stepId);
    if (!target) {
      return { ok: false, error: "Selected step was not found in queue." };
    }
    target.enabled = true;
    target.status = "pending";
    target.error = null;
    target.durationMs = 0;
    session.queueRevision = (session.queueRevision || 1) + 1;

    if (ACTIVE_STATUSES.includes(session.runtime?.status)) {
      syncQueueToContentScript(tabId, session);
      session.updatedAt = Date.now();
      scheduleSessionFlush();
      broadcastToViews({ type: "TAB_SESSION_UPDATED", tabId, session });
      return { ok: true, session };
    }
    contentCommand =
      session.runtime?.status === "PAUSED" || session.runtime?.status === "ERROR"
        ? "RESUME"
        : "START";
  } else if (command === "RESET_HUD_POS") {
    session.hudState = { ...DEFAULT_HUD_STATE };
    session.config = { ...session.config, showHud: true };
    scheduleSessionFlush();
  }

  try {
    await ensureContentScriptReady(tabId);
    const tabPayload = {
      type: contentCommand,
      config: session.config,
      stopGeneration: Boolean(opts.stopGeneration),
      retryStepId: command === "RETRY_STEP" ? opts.stepId || null : null
    };
    if (!isPureTransportCmd) {
      tabPayload.queueItems = session.queueItems;
      tabPayload.queueRevision = session.queueRevision;
    }
    const res = await chrome.tabs.sendMessage(tabId, tabPayload);

    applyStepPatchesToSession(session, res?.stepPatches);
    appendRunLogEntries(session, res?.logEntries);
    if (res?.runtime) {
      session.runtime = { ...session.runtime, ...res.runtime };
    }
    if (res?.turnAnchor !== undefined) {
      session.turnAnchor = res.turnAnchor;
    }
    if (res?.pauseSnapshot !== undefined) {
      session.pauseSnapshot = res.pauseSnapshot;
    }
    session.updatedAt = Date.now();
    updateTabBadge(tabId, session.runtime);
    scheduleSessionFlush();
    recordCheckpointForSession(session);
    broadcastToViews({ type: "TAB_LIST_CHANGED" });
    broadcastToViews({ type: "TAB_SESSION_UPDATED", tabId, session });

    return { ok: true, session };
  } catch (err) {
    return {
      ok: false,
      error:
        "Could not attach to selected ChatGPT tab (" +
        (err?.message || "script blocked") +
        "). Refresh that tab once and try again."
    };
  }
}

// Phase 4B: MV3 Keyboard Shortcuts Handler (Alt+Shift+P, Alt+Shift+N, Alt+Shift+O)
chrome.commands?.onCommand?.addListener((command, tab) => {
  // Call sidePanel.open synchronously on user gesture before any async awaits!
  if (command === "open-side-panel") {
    if (chrome.sidePanel?.open && tab?.windowId !== undefined) {
      chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
    }
    return;
  }

  (async () => {
    await ensureStateLoaded();
    let targetTabId = tab?.id && isChatGptUrl(tab.url) ? tab.id : null;
    if (!targetTabId) {
      const summary = await buildChatTabsSummary(tab?.windowId);
      targetTabId = summary.recommendedTabId;
    }
    if (!targetTabId) return;

    const sess = sessionCache.tabSessions[String(targetTabId)];
    const rt = sess?.runtime || { status: "IDLE" };
    const status = rt.status || "IDLE";

    if (command === "toggle-play-pause") {
      if (status === "PAUSED" || status === "ERROR") {
        await executeTabCommandInternal(targetTabId, "RESUME");
      } else if (
        status === "PAUSING_AFTER_TURN" ||
        (status === "CONTINUING_REPLY" && rt.continueReturnToGracefulPause) ||
        (rt.pauseRequested && rt.pauseRequestedMode === "after_turn")
      ) {
        await executeTabCommandInternal(targetTabId, "CANCEL_GRACEFUL_PAUSE");
      } else if (
        ["SENDING", "WAITING_START", "STREAMING", "CONTINUING_REPLY"].includes(status) &&
        !rt.manualKickoffAwaitingUser
      ) {
        await executeTabCommandInternal(targetTabId, "PAUSE_AFTER_TURN");
      } else if (ACTIVE_STATUSES.includes(status)) {
        await executeTabCommandInternal(targetTabId, "PAUSE_NOW");
      } else if (status === "DONE") {
        await executeTabCommandInternal(targetTabId, "RESTART_QUEUE");
      } else {
        const mode = sess?.config?.mode || "queue";
        const hasRunnableSteps =
          mode === "loop"
            ? Boolean(String(sess?.config?.loopPrompt || "").trim())
            : Array.isArray(sess?.queueItems) &&
              sess.queueItems.some(
                (i) => i.enabled !== false && Boolean(String(i.prompt || "").trim())
              );
        if (hasRunnableSteps) {
          await executeTabCommandInternal(targetTabId, "START");
        }
      }
      return;
    }

    if (command === "skip-or-send-now") {
      if (
        [
          "COOLDOWN",
          "WAITING_ACCOUNT_SLOT",
          "RATE_LIMIT_BACKOFF",
          "PAUSED",
          "ERROR"
        ].includes(status)
      ) {
        await executeTabCommandInternal(targetTabId, "SKIP_NEXT");
      }
    }
  })();
});

// Unthrottled 1.5s ticks for backgrounded ChatGPT tabs
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "autopilot-keepalive") return;
  const tabId = port.sender?.tab?.id;
  if (tabId) {
    if (!keepAlivePorts.has(tabId)) keepAlivePorts.set(tabId, new Set());
    keepAlivePorts.get(tabId).add(port);
  }

  const timer = setInterval(() => {
    try {
      port.postMessage({ type: "TICK" });
    } catch (_e) {
      clearInterval(timer);
    }
  }, 1500);

  port.onDisconnect.addListener(() => {
    clearInterval(timer);
    if (tabId && keepAlivePorts.has(tabId)) {
      keepAlivePorts.get(tabId).delete(port);
      if (keepAlivePorts.get(tabId).size === 0) {
        keepAlivePorts.delete(tabId);
      }
    }
  });
});
