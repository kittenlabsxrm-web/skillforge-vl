const DEFAULT_STATE = {
  recording: false,
  tabId: null,
  startUrl: "",
  startedAtMs: 0,
  interactions: [],
  network: [],
  frames: [],
};

async function getState() {
  const res = await chrome.storage.session.get("sfState");
  return res.sfState || { ...DEFAULT_STATE };
}

async function setState(state) {
  await chrome.storage.session.set({ sfState: state });
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    if (msg.type === "GET_STATUS") {
      const s = await getState();
      const redactedCount =
        s.network.reduce((acc, n) => acc + (n.redactedFieldCount || 0), 0) +
        s.interactions.filter((i) => i.inputRedacted).length;
      sendResponse({
        recording: s.recording,
        startUrl: s.startUrl,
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
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["network-hook.js"],
        world: "MAIN",
      });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["content.js"],
      });

      const next = {
        recording: true,
        tabId: tab.id,
        startUrl: tab.url || "",
        startedAtMs: Date.now(),
        interactions: [],
        network: [],
        frames: [],
      };
      await setState(next);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "RECORD_INTERACTION") {
      const s = await getState();
      if (!s.recording) {
        sendResponse({ ok: false });
        return;
      }
      const stepIndex = s.interactions.length + 1;
      const elapsedMs = Math.max(0, Date.now() - s.startedAtMs);
      let frameDataUrl;
      if (s.frames.length < 6) {
        try {
          frameDataUrl = await chrome.tabs.captureVisibleTab(undefined, {
            format: "jpeg",
            quality: 75,
          });
          s.frames.push(frameDataUrl);
        } catch {}
      }
      s.interactions.push({
        stepIndex,
        elapsedMs,
        ...msg.payload,
        afterFrame: frameDataUrl ? `frame-${stepIndex}.jpg` : undefined,
      });
      await setState(s);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "RECORD_NETWORK") {
      const s = await getState();
      if (!s.recording) {
        sendResponse({ ok: false });
        return;
      }
      s.network.push({
        requestId: `req-${String(s.network.length + 1).padStart(4, "0")}`,
        elapsedMs: Math.max(0, Date.now() - s.startedAtMs),
        relatedStepIndex: s.interactions.length || undefined,
        ...msg.payload,
      });
      await setState(s);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "STOP_AND_EXPORT") {
      const s = await getState();
      if (s.tabId) {
        chrome.tabs.sendMessage(s.tabId, { type: "STOP_CONTENT" }).catch(() => {});
      }
      const host = (() => {
        try {
          return new URL(s.startUrl).hostname.replace(/[^a-zA-Z0-9.-]/g, "_");
        } catch {
          return "workflow";
        }
      })();
      const bundle = {
        version: "1.0",
        packId: `${host}-${Date.now()}`,
        createdAtIso: new Date().toISOString(),
        startUrl: s.startUrl,
        interactions: s.interactions,
        network: s.network,
        frames: s.frames,
      };
      const jsonText = JSON.stringify(bundle, null, 2);
      const dataUrl = `data:application/json;charset=utf-8,${encodeURIComponent(jsonText)}`;
      await chrome.downloads.download({
        url: dataUrl,
        filename: `${host}.skillpack.json`,
        saveAs: true,
      });
      await setState({ ...DEFAULT_STATE });
      sendResponse({ ok: true, interactions: bundle.interactions.length, network: bundle.network.length });
      return;
    }
  })();
  return true;
});
