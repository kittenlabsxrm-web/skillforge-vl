async function refreshStatus() {
  const s = await chrome.runtime.sendMessage({ type: "GET_STATUS" });
  if (!s) return;
  document.getElementById("stat-steps").textContent = String(s.interactions);
  document.getElementById("stat-net").textContent = String(s.network);
  document.getElementById("stat-frames").textContent = String(s.frames);
  document.getElementById("stat-redacted").textContent = String(s.redactedCount);
  document.getElementById("btn-start").disabled = s.recording;
  document.getElementById("btn-stop").disabled = !s.recording;
  document.getElementById("status").textContent = s.recording
    ? "Recording active tab. Click Stop when done."
    : "Ready. Secrets are redacted locally before export.";
}

document.getElementById("btn-start").addEventListener("click", async () => {
  const res = await chrome.runtime.sendMessage({ type: "START_RECORDING" });
  if (res && !res.ok) {
    document.getElementById("status").textContent = res.error || "Could not start recording.";
    return;
  }
  await refreshStatus();
});

document.getElementById("btn-stop").addEventListener("click", async () => {
  const res = await chrome.runtime.sendMessage({ type: "STOP_AND_EXPORT" });
  await refreshStatus();
  if (res && res.ok) {
    document.getElementById("status").textContent =
      `Exported ${res.interactions} steps and ${res.network} redacted API calls.`;
  }
});

refreshStatus();
setInterval(refreshStatus, 1000);
