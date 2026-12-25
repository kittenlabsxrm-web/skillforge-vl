const state = {
  bundle: null,
  activeStepIdx: 0,
  frameMode: "after",
  codeMode: "ir",
  sandboxFrames: [],
  sandboxMode: "mp4_draft",
  sandboxInteractions: [],
  sandboxNetwork: [],
  lastCompiledIr: null,
};

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function highlightRedacted(text) {
  return esc(text).replace(
    /\[REDACTED:[a-f0-9]{8}\]/g,
    (m) => `<span class="redacted-chip">${m}</span>`
  );
}

async function checkHealth() {
  const pill = document.getElementById("health-pill");
  const quotaHint = document.getElementById("quota-hint");
  try {
    const res = await fetch("/api/health");
    const data = await res.json();
    const host = new URL(data.directEndpoint).host;
    document.getElementById("endpoint-pill").textContent = `Direct: ${host}`;
    if (data.liveKeyConfigured) {
      pill.textContent = `Live Ready (${data.remainingFreeQuota}/${data.dailyFreeLimit} free today)`;
      pill.style.color = "#34d399";
    } else {
      pill.textContent = "Server key pending (BYOK ready)";
      pill.style.color = "#fbbf24";
    }
    quotaHint.textContent = `Remaining shared quota today: ${data.remainingFreeQuota}/${data.dailyFreeLimit}`;
  } catch {
    pill.textContent = "Static replay mode";
  }
}

function renderFlagship() {
  const b = state.bundle;
  if (!b) return;

  document.getElementById("flagship-title").textContent = b.title;
  document.getElementById("flagship-summary").textContent = b.summary;
  document.getElementById("secret-badge").textContent = `${b.manifest.totalRedactedFields} redacted / ${b.secretLeakCheck}`;
  document.getElementById("gate1-badge").textContent =
    `Gate 1: ${b.gate1Report.verified ? "Verified" : "Failed"} (${b.gate1Report.totalRuntimeMs} ms, $${b.gate1Report.totalRuntimeCostUsd})`;
  const healCount = b.gate2Report.healingEvents.length;
  document.getElementById("gate2-badge").textContent =
    `Gate 2: ${healCount} Tier-0 Self-Heal ($0)`;

  const bar = document.getElementById("timeline-bar");
  bar.innerHTML = "";
  b.interactions.forEach((inter, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `step-chip${idx === state.activeStepIdx ? " active" : ""}`;
    const label = inter.element?.accessibleName || inter.element?.tag || inter.type;
    btn.textContent = `#${inter.stepIndex} ${inter.type}: ${label}`;
    btn.addEventListener("click", () => {
      state.activeStepIdx = idx;
      renderFlagship();
    });
    bar.appendChild(btn);
  });

  const active = b.interactions[state.activeStepIdx];
  const frameRel =
    state.frameMode === "after"
      ? active.afterFrame || active.beforeFrame
      : active.beforeFrame || active.afterFrame;
  const imgEl = document.getElementById("frame-img");
  imgEl.src = frameRel ? `/flagships/${b.id}/${frameRel}` : "";

  const overlay = document.getElementById("frame-overlay");
  const bbox = active.element?.boundingBox;
  if (bbox && bbox.width > 0 && bbox.height > 0) {
    overlay.innerHTML = `
      <rect x="${bbox.x}" y="${bbox.y}" width="${bbox.width}" height="${bbox.height}"
            fill="rgba(56,189,248,0.18)" stroke="#38bdf8" stroke-width="4" rx="6" />
      <text x="${bbox.x}" y="${Math.max(22, bbox.y - 8)}"
            fill="#38bdf8" font-size="20" font-family="monospace" font-weight="bold">
        #${active.stepIndex} ${esc(active.type)} (${esc(active.element.tag)})
      </text>`;
  } else {
    overlay.innerHTML = "";
  }

  document.getElementById("frame-meta").textContent =
    `step=${active.stepIndex} | frame=${frameRel || "none"} | elapsed=${active.elapsedMs}ms | input=${active.inputRedacted ? "[REDACTED]" : active.inputValue ?? "-"}`;

  const shadowTag = document.getElementById("shadow-tag");
  shadowTag.textContent = active.element?.inShadowDom ? "Shadow DOM" : "Light DOM";

  const selList = document.getElementById("selector-list");
  selList.innerHTML = (active.element?.selectors ?? [])
    .map(
      (s, i) => `
      <div class="selector-item">
        <div class="selector-top">
          <span class="sel-kind">${i === 0 ? "PRIMARY · " : ""}${esc(s.kind)}</span>
          <span class="sel-score">score ${s.score.toFixed(2)}</span>
        </div>
        <div>${esc(s.value)}</div>
      </div>`
    )
    .join("");

  const netList = document.getElementById("network-list");
  const relatedNet = b.network.filter(
    (n) => n.relatedStepIndex === active.stepIndex || n.url.includes("/api/")
  );
  const totalRedacted = relatedNet.reduce((acc, n) => acc + n.redactedFieldCount, 0);
  document.getElementById("redaction-count-tag").textContent = `${totalRedacted} redacted`;

  netList.innerHTML = relatedNet
    .map((n) => {
      const pathOnly = (() => {
        try {
          return new URL(n.url).pathname;
        } catch {
          return n.url;
        }
      })();
      return `
        <div class="net-item">
          <div class="selector-top">
            <span class="sel-kind">${esc(n.method)} ${esc(pathOnly)}</span>
            <span class="sel-score">HTTP ${n.status ?? "-"}</span>
          </div>
          <div>Headers: ${highlightRedacted(JSON.stringify(n.requestHeaders))}</div>
          ${n.requestBodyRedacted ? `<div>Req: ${highlightRedacted(JSON.stringify(n.requestBodyRedacted))}</div>` : ""}
          ${n.responseBodySchema ? `<div>Schema: ${esc(JSON.stringify(n.responseBodySchema))}</div>` : ""}
        </div>`;
    })
    .join("");

  const codeBox = document.getElementById("code-box");
  codeBox.textContent =
    state.codeMode === "ir"
      ? JSON.stringify(b.apiIr, null, 2)
      : b.mcpServerSource;

  document.getElementById("gate1-body").innerHTML = b.gate1Report.runs
    .map(
      (r, i) => `
      <div class="proof-row">
        <strong>Run ${i + 1} (${r.passed ? "PASS" : "FAIL"}, ${r.runtimeMs} ms)</strong><br />
        Params: ${esc(JSON.stringify(r.params))}<br />
        Assertions: ${r.steps.flatMap((s) => s.assertions).map((a) => `${a.kind}=${a.passed ? "OK" : "FAIL"} (${esc(a.detail)})`).join(" | ")}
      </div>`
    )
    .join("");

  document.getElementById("gate2-body").innerHTML = b.gate2Report.healingEvents
    .map(
      (h) => `
      <div class="proof-row">
        <strong>Tier ${h.tier} Self-Heal ($${h.costUsd}, ${h.latencyMs} ms)</strong><br />
        Failed: ${esc(h.failedSelectors.join(", "))}<br />
        Healed -> ${esc(h.healedSelector.kind)}:${esc(h.healedSelector.value)}<br />
        ${esc(h.reason)}
      </div>`
    )
    .join("");
}

function downloadText(filename, content) {
  const blob = new Blob([content], { type: "text/typescript;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

async function extractFramesFromVideoBlob(blob, maxFrames = 6) {
  const url = URL.createObjectURL(blob);
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.src = url;
  await new Promise((resolve, reject) => {
    video.onloadedmetadata = resolve;
    video.onerror = () => reject(new Error("Could not decode video file"));
  });

  const duration = Math.max(0.5, video.duration || 1);
  const count = Math.min(maxFrames, Math.max(2, Math.ceil(duration)));
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 960 / (video.videoWidth || 960));
  canvas.width = Math.round((video.videoWidth || 960) * scale);
  canvas.height = Math.round((video.videoHeight || 540) * scale);
  const ctx = canvas.getContext("2d");

  const frames = [];
  for (let i = 0; i < count; i += 1) {
    const t = Math.min(duration - 0.05, (duration * i) / count);
    video.currentTime = t;
    await new Promise((resolve) => {
      video.onseeked = resolve;
    });
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    frames.push(canvas.toDataURL("image/jpeg", 0.78));
  }
  URL.revokeObjectURL(url);
  return frames;
}

function renderThumbs() {
  const strip = document.getElementById("thumb-strip");
  strip.innerHTML = state.sandboxFrames
    .map((src, i) => `<img src="${src}" alt="Keyframe ${i + 1}" />`)
    .join("");
}

function wireEvents() {
  document.getElementById("toggle-byok-btn").addEventListener("click", () => {
    document.getElementById("byok-drawer").classList.toggle("hidden");
  });

  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
      document.querySelectorAll(".panel-view").forEach((v) => v.classList.remove("active"));
      tab.classList.add("active");
      document.getElementById(`view-${tab.dataset.tab}`).classList.add("active");
    });
  });

  document.getElementById("btn-frame-after").addEventListener("click", () => {
    state.frameMode = "after";
    document.getElementById("btn-frame-after").classList.add("active");
    document.getElementById("btn-frame-before").classList.remove("active");
    renderFlagship();
  });

  document.getElementById("btn-frame-before").addEventListener("click", () => {
    state.frameMode = "before";
    document.getElementById("btn-frame-before").classList.add("active");
    document.getElementById("btn-frame-after").classList.remove("active");
    renderFlagship();
  });

  document.getElementById("btn-code-ir").addEventListener("click", () => {
    state.codeMode = "ir";
    document.getElementById("btn-code-ir").classList.add("active");
    document.getElementById("btn-code-mcp").classList.remove("active");
    renderFlagship();
  });

  document.getElementById("btn-code-mcp").addEventListener("click", () => {
    state.codeMode = "mcp";
    document.getElementById("btn-code-mcp").classList.add("active");
    document.getElementById("btn-code-ir").classList.remove("active");
    renderFlagship();
  });

  document.getElementById("download-flagship-mcp").addEventListener("click", () => {
    if (!state.bundle) return;
    downloadText("kittentracker-mcp-server.ts", state.bundle.mcpServerSource);
  });

  document.getElementById("btn-record-screen").addEventListener("click", async () => {
    const status = document.getElementById("sandbox-source-status");
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const recorder = new MediaRecorder(stream, { mimeType: "video/webm" });
      const chunks = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunks.push(e.data);
      };
      status.textContent = "Recording screen (auto-stops after 12s or when you stop sharing)...";
      recorder.start();

      const stopTimer = setTimeout(() => {
        if (recorder.state === "recording") recorder.stop();
        stream.getTracks().forEach((t) => t.stop());
      }, 12000);

      stream.getVideoTracks()[0].addEventListener("ended", () => {
        clearTimeout(stopTimer);
        if (recorder.state === "recording") recorder.stop();
      });

      await new Promise((resolve) => {
        recorder.onstop = resolve;
      });
      const blob = new Blob(chunks, { type: "video/webm" });
      state.sandboxFrames = await extractFramesFromVideoBlob(blob, 6);
      state.sandboxMode = "mp4_draft";
      state.sandboxInteractions = [];
      state.sandboxNetwork = [];
      renderThumbs();
      status.textContent = `Extracted ${state.sandboxFrames.length} keyframes locally (mode: mp4_draft).`;
    } catch (err) {
      status.textContent = `Screen recording cancelled or unsupported: ${err.message}`;
    }
  });

  document.getElementById("input-video-file").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const status = document.getElementById("sandbox-source-status");
    status.textContent = `Extracting keyframes from ${file.name}...`;
    state.sandboxFrames = await extractFramesFromVideoBlob(file, 6);
    state.sandboxMode = "mp4_draft";
    state.sandboxInteractions = [];
    state.sandboxNetwork = [];
    renderThumbs();
    status.textContent = `Loaded ${file.name}: ${state.sandboxFrames.length} keyframes (mode: mp4_draft).`;
  });

  document.getElementById("input-pack-file").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const parsed = JSON.parse(await file.text());
    state.sandboxMode = "skillpack";
    state.sandboxInteractions = parsed.interactions || [];
    state.sandboxNetwork = parsed.network || [];
    state.sandboxFrames = Array.isArray(parsed.frames) ? parsed.frames.slice(0, 6) : [];
    renderThumbs();
    document.getElementById("sandbox-source-status").textContent =
      `Loaded .skillpack JSON: ${state.sandboxInteractions.length} interactions, ${state.sandboxNetwork.length} network traces, ${state.sandboxFrames.length} frames.`;
  });

  document.getElementById("btn-run-compile").addEventListener("click", async () => {
    const out = document.getElementById("sandbox-output");
    const warn = document.getElementById("sandbox-warning");
    warn.classList.add("hidden");
    out.textContent = "Calling Nebius Token Factory directly...";

    const payload = {
      mode: state.sandboxMode,
      skillName: document.getElementById("sandbox-skill-name").value.trim() || "custom-workflow",
      interactions: state.sandboxInteractions,
      network: state.sandboxNetwork,
      frames: state.sandboxFrames,
      ablationMode: document.getElementById("sandbox-ablation").value,
      useLightningTriage: document.getElementById("sandbox-lightning").checked,
      openApiQuery: document.getElementById("sandbox-openapi-query").value.trim() || undefined,
      byokNebiusKey: document.getElementById("byok-input").value.trim() || undefined,
    };

    try {
      const res = await fetch("/api/compile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        out.textContent = JSON.stringify(data, null, 2);
        warn.textContent = data.message || data.error;
        warn.classList.remove("hidden");
        return;
      }

      state.lastCompiledIr = data.ir;
      document.getElementById("btn-download-sandbox-mcp").disabled = false;

      const t = data.telemetry;
      document.getElementById("sandbox-telemetry").innerHTML = `
        <div class="metric"><span>Endpoint</span><strong>${esc(new URL(t.directEndpoint).host)}</strong></div>
        <div class="metric"><span>Frames Sent (${esc(t.ablationMode)})</span><strong>${t.frameCountSent}</strong></div>
        <div class="metric"><span>Tokens (In/Out)</span><strong>${t.totalInputTokens} / ${t.totalOutputTokens}</strong></div>
        <div class="metric"><span>Latency / Est. Cost</span><strong>${t.totalLatencyMs} ms / $${t.totalEstimatedCostUsd}</strong></div>`;

      if (data.ir.verificationStatus === "draft_unbound") {
        warn.textContent =
          "Honest Draft: this output is marked draft_unbound because video-only inputs lack DOM selector chains and redacted HAR traces.";
        warn.classList.remove("hidden");
      }
      out.textContent = JSON.stringify(data.ir, null, 2);
      checkHealth();
    } catch (err) {
      out.textContent = `Request failed: ${err.message}`;
    }
  });

  document.getElementById("btn-download-sandbox-mcp").addEventListener("click", async () => {
    if (!state.lastCompiledIr) return;
    const res = await fetch("/api/download-mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ir: state.lastCompiledIr }),
    });
    if (!res.ok) return;
    const text = await res.text();
    downloadText(`${state.lastCompiledIr.skillName}-mcp-server.ts`, text);
  });
}

async function init() {
  wireEvents();
  checkHealth();
  const res = await fetch("/flagships/kittentracker-issue/bundle.json");
  state.bundle = await res.json();
  renderFlagship();
}

init().catch((err) => {
  document.getElementById("flagship-summary").textContent = `Failed to load flagship bundle: ${err.message}`;
});
