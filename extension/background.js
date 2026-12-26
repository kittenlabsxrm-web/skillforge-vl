const DEFAULT_STATE = {
  recording: false,
  tabId: null,
  windowId: null,
  startUrl: "",
  startedAtMs: 0,
  lastCaptureMs: 0,
  interactions: [],
  network: [],
  frames: [],
};

const BLOCKED_URL_PREFIXES = [
  "chrome://",
  "chrome-extension://",
  "edge://",
  "about:",
  "https://chromewebstore.google.com/",
  "https://chrome.google.com/webstore",
];

const MAX_INTERACTIONS = 50;
const MAX_NETWORK = 50;
const MAX_FRAMES = 6;
const MIN_CAPTURE_INTERVAL_MS = 500;

let stateLock = Promise.resolve();

function withStateLock(fn) {
  const run = stateLock.then(fn, fn);
  stateLock = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

function freshState() {
  return {
    ...DEFAULT_STATE,
    interactions: [],
    network: [],
    frames: [],
  };
}

function isBlockedUrl(url) {
  const value = String(url || "");
  return BLOCKED_URL_PREFIXES.some((prefix) => value.startsWith(prefix));
}

async function getState() {
  const res = await chrome.storage.session.get("sfState");
  return res.sfState || freshState();
}

async function setState(state) {
  while (true) {
    try {
      await chrome.storage.session.set({ sfState: state });
      return;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/quota|exceed|limit|size/i.test(msg) && Array.isArray(state.frames) && state.frames.length > 0) {
        state.frames.shift();
        continue;
      }
      throw err;
    }
  }
}

function buildHost(startUrl) {
  try {
    const cleaned = new URL(startUrl).hostname.replace(/[^a-zA-Z0-9.-]/g, "_");
    return cleaned || "workflow";
  } catch {
    return "workflow";
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (!sender || sender.id !== chrome.runtime.id) {
        sendResponse({ ok: false, error: "Unauthorized sender" });
        return;
      }

      if (!msg || typeof msg.type !== "string") {
        sendResponse({ ok: false, error: "Invalid message" });
        return;
      }

      if (msg.type === "GET_STATUS") {
        const s = await getState();
        const redactedCount =
          s.network.reduce((acc, n) => acc + (n.redactedFieldCount || 0), 0) +
          s.interactions.filter((i) => i.inputRedacted).length;
        sendResponse({
          ok: true,
          recording: s.recording,
          startUrl: s.startUrl,
          startedAtMs: s.startedAtMs || 0,
          interactions: s.interactions.length,
          network: s.network.length,
          frames: s.frames.length,
          redactedCount,
        });
        return;
      }

      if (msg.type === "START_RECORDING") {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab || !tab.id) {
          sendResponse({ ok: false, error: "No active tab found" });
          return;
        }
        const url = tab.url || "";
        if (isBlockedUrl(url)) {
          sendResponse({
            ok: false,
            error: "Cannot record on restricted browser pages. Open a normal website and try again.",
          });
          return;
        }

        const next = {
          recording: true,
          tabId: tab.id,
          windowId: tab.windowId,
          startUrl: url,
          startedAtMs: Date.now(),
          lastCaptureMs: 0,
          interactions: [],
          network: [],
          frames: [],
        };

        await withStateLock(async () => {
          const prev = await getState();
          if (prev.tabId && prev.tabId !== tab.id) {
            chrome.tabs.sendMessage(prev.tabId, { type: "STOP_CONTENT" }).catch(() => {});
          }
          await setState(next);
        });

        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ["network-hook.js"],
            world: "MAIN",
          });
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ["content.js"],
          });
        } catch (err) {
          await withStateLock(async () => {
            await setState(freshState());
          });
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }

        sendResponse({ ok: true });
        return;
      }

      if (msg.type === "RECORD_INTERACTION") {
        const result = await withStateLock(async () => {
          const s = await getState();
          if (!s.recording || !sender.tab || sender.tab.id !== s.tabId) {
            return { ok: false };
          }
          if (s.interactions.length >= MAX_INTERACTIONS) {
            return { ok: false, error: "Interaction limit reached" };
          }

          const stepIndex = s.interactions.length + 1;
          const now = Date.now();
          const elapsedMs = Math.max(0, now - s.startedAtMs);
          let frameDataUrl;

          if (
            s.frames.length < MAX_FRAMES &&
            now - (s.lastCaptureMs || 0) >= MIN_CAPTURE_INTERVAL_MS &&
            typeof s.windowId === "number"
          ) {
            try {
              const [activeTab] = await chrome.tabs.query({
                active: true,
                windowId: s.windowId,
              });
              if (activeTab && activeTab.id === s.tabId) {
                frameDataUrl = await chrome.tabs.captureVisibleTab(s.windowId, {
                  format: "jpeg",
                  quality: 62,
                });
                if (frameDataUrl) {
                  s.frames.push(frameDataUrl);
                  s.lastCaptureMs = Date.now();
                }
              }
            } catch {}
          }

          s.interactions.push({
            stepIndex,
            elapsedMs,
            ...msg.payload,
            afterFrame: frameDataUrl ? `frame-${stepIndex}.jpg` : undefined,
          });
          await setState(s);
          return { ok: true };
        });
        sendResponse(result);
        return;
      }

      if (msg.type === "RECORD_NETWORK") {
        const result = await withStateLock(async () => {
          const s = await getState();
          if (!s.recording || !sender.tab || sender.tab.id !== s.tabId) {
            return { ok: false };
          }
          if (s.network.length >= MAX_NETWORK) {
            return { ok: false, error: "Network limit reached" };
          }
          s.network.push({
            requestId: `req-${String(s.network.length + 1).padStart(4, "0")}`,
            elapsedMs: Math.max(0, Date.now() - s.startedAtMs),
            relatedStepIndex: s.interactions.length || undefined,
            ...msg.payload,
          });
          await setState(s);
          return { ok: true };
        });
        sendResponse(result);
        return;
      }

      if (msg.type === "CANCEL_RECORDING") {
        const result = await withStateLock(async () => {
          const s = await getState();
          if (s.tabId) {
            chrome.tabs.sendMessage(s.tabId, { type: "STOP_CONTENT" }).catch(() => {});
          }
          await setState(freshState());
          return { ok: true };
        });
        sendResponse(result);
        return;
      }

      if (msg.type === "STOP_AND_EXPORT") {
        const result = await withStateLock(async () => {
          const s = await getState();
          if (s.tabId) {
            chrome.tabs.sendMessage(s.tabId, { type: "STOP_CONTENT" }).catch(() => {});
          }
          const host = buildHost(s.startUrl);
          const bundle = {
            version: "1.0",
            packId: `${host}-${Date.now()}`,
            createdAtIso: new Date().toISOString(),
            startUrl: s.startUrl,
            interactions: s.interactions,
            network: s.network,
            frames: s.frames,
          };
          await setState(freshState());
          return {
            ok: true,
            filename: `${host}.skillpack.json`,
            bundle,
            interactions: bundle.interactions.length,
            network: bundle.network.length,
          };
        });
        sendResponse(result);
        return;
      }

      sendResponse({ ok: false, error: `Unknown message type: ${msg.type}` });
    } catch (err) {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
  return true;
});
