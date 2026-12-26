const DEFAULT_STATUS_TEXT =
  "Ready. Text inputs & API tokens are redacted locally (screenshots capture visible tab).";

const statSteps = document.getElementById("stat-steps");
const statNet = document.getElementById("stat-net");
const statFrames = document.getElementById("stat-frames");
const statRedacted = document.getElementById("stat-redacted");
const btnStart = document.getElementById("btn-start");
const btnStop = document.getElementById("btn-stop");
const btnCancel = document.getElementById("btn-cancel");
const recIndicator = document.getElementById("rec-indicator");
const recTimer = document.getElementById("rec-timer");
const statusEl = document.getElementById("status");

let busy = false;
let stickyStatus = null;

function setStatus(text, kind) {
  statusEl.textContent = text;
  statusEl.className = kind ? `status ${kind}` : "status";
}

function formatElapsed(startedAtMs) {
  if (!startedAtMs) return "00:00";
  const totalSec = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
  const mm = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const ss = String(totalSec % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function revokeWhenDone(downloadId, blobUrl) {
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    if (chrome.downloads && chrome.downloads.onChanged) {
      chrome.downloads.onChanged.removeListener(onChanged);
    }
    URL.revokeObjectURL(blobUrl);
  };
  const onChanged = (delta) => {
    if (delta.id !== downloadId) return;
    if (
      delta.state &&
      (delta.state.current === "complete" || delta.state.current === "interrupted")
    ) {
      cleanup();
    }
  };
  if (chrome.downloads && chrome.downloads.onChanged) {
    chrome.downloads.onChanged.addListener(onChanged);
  }
  setTimeout(cleanup, 60000);
}

async function refreshStatus() {
  let s;
  try {
    s = await chrome.runtime.sendMessage({ type: "GET_STATUS" });
  } catch (err) {
    setStatus(err instanceof Error ? err.message : "Extension background unavailable.", "error");
    return;
  }
  if (!s) return;

  statSteps.textContent = String(s.interactions);
  statNet.textContent = String(s.network);
  statFrames.textContent = `${s.frames}/6`;
  statRedacted.textContent = String(s.redactedCount);

  if (!busy) {
    btnStart.disabled = s.recording;
    btnStop.disabled = !s.recording;
    btnCancel.disabled = !s.recording;
  }
  btnCancel.hidden = !s.recording;
  recIndicator.hidden = !s.recording;
  if (s.recording) {
    recTimer.textContent = formatElapsed(s.startedAtMs);
  }

  if (busy) return;
  if (s.recording) {
    stickyStatus = null;
    setStatus("Recording active tab. Click Stop when done.", "recording");
  } else if (stickyStatus) {
    setStatus(stickyStatus.text, stickyStatus.kind);
  } else {
    setStatus(DEFAULT_STATUS_TEXT, "");
  }
}

btnStart.addEventListener("click", async () => {
  busy = true;
  stickyStatus = null;
  btnStart.disabled = true;
  btnStop.disabled = true;
  btnCancel.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: "START_RECORDING" });
    if (res && !res.ok) {
      stickyStatus = { text: res.error || "Could not start recording.", kind: "error" };
      setStatus(stickyStatus.text, "error");
      return;
    }
  } catch (err) {
    stickyStatus = {
      text: err instanceof Error ? err.message : "Could not start recording.",
      kind: "error",
    };
    setStatus(stickyStatus.text, "error");
    return;
  } finally {
    busy = false;
    await refreshStatus();
  }
});

btnStop.addEventListener("click", async () => {
  busy = true;
  btnStart.disabled = true;
  btnStop.disabled = true;
  btnCancel.disabled = true;
  setStatus("Exporting .skillpack...", "recording");
  try {
    const res = await chrome.runtime.sendMessage({ type: "STOP_AND_EXPORT" });
    if (!res || !res.ok) {
      stickyStatus = {
        text: (res && res.error) || "Could not export recording.",
        kind: "error",
      };
      setStatus(stickyStatus.text, "error");
      return;
    }

    const blob = new Blob([JSON.stringify(res.bundle, null, 2)], {
      type: "application/json",
    });
    const blobUrl = URL.createObjectURL(blob);
    const downloadId = await chrome.downloads.download({
      url: blobUrl,
      filename: res.filename || "workflow.skillpack.json",
      saveAs: true,
    });
    revokeWhenDone(downloadId, blobUrl);

    stickyStatus = {
      text: "Exported! Upload in Tab 2: Live Compile Sandbox.",
      kind: "",
    };
    setStatus(stickyStatus.text, "");
  } catch (err) {
    stickyStatus = {
      text: err instanceof Error ? err.message : "Could not export recording.",
      kind: "error",
    };
    setStatus(stickyStatus.text, "error");
  } finally {
    busy = false;
    await refreshStatus();
  }
});

btnCancel.addEventListener("click", async () => {
  busy = true;
  btnStart.disabled = true;
  btnStop.disabled = true;
  btnCancel.disabled = true;
  try {
    await chrome.runtime.sendMessage({ type: "CANCEL_RECORDING" });
    stickyStatus = null;
    setStatus(DEFAULT_STATUS_TEXT, "");
  } catch (err) {
    stickyStatus = {
      text: err instanceof Error ? err.message : "Could not cancel recording.",
      kind: "error",
    };
    setStatus(stickyStatus.text, "error");
  } finally {
    busy = false;
    await refreshStatus();
  }
});

refreshStatus();
setInterval(refreshStatus, 1000);
