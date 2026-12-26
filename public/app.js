const state = {
  flagships: [],
  activeFlagshipId: null,
  bundle: null,
  ablationReport: null,
  tier2HealReport: null,
  activeStepIdx: 0,
  frameMode: "after",
  codeMode: "ir",
  sandboxFrames: [],
  sandboxMode: "mp4_draft",
  sandboxInteractions: [],
  sandboxNetwork: [],
  lastCompiledIr: null,
  playgroundBundleId: null,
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

function formatTelemetryBadge(ct) {
  if (!ct) return "";
  const shortModel = (m) => {
    const s = String(m || "");
    return s.includes("/") ? s.split("/").pop() : s || "model";
  };
  const fmtCost = (c) => (Number.isFinite(Number(c)) ? `$${Number(c).toFixed(4)}` : "$0");

  if (ct.lightning || ct.superVl) {
    const parts = [];
    if (ct.lightning) {
      parts.push(
        `Lightning ${ct.lightning.inputTokens ?? 0}/${ct.lightning.outputTokens ?? 0} tok ${ct.lightning.latencyMs ?? 0}ms ${fmtCost(ct.lightning.estimatedCostUsd)}`
      );
    }
    if (ct.superVl) {
      parts.push(
        `Super VL ${ct.superVl.inputTokens ?? 0}/${ct.superVl.outputTokens ?? 0} tok ${ct.superVl.latencyMs ?? 0}ms ${fmtCost(ct.superVl.estimatedCostUsd)}`
      );
    }
    return `Compile: ${parts.join(" + ")}`;
  }

  return `Compile: ${shortModel(ct.model)} ${ct.inputTokens ?? 0}/${ct.outputTokens ?? 0} tok | ${ct.latencyMs ?? 0} ms | ${fmtCost(ct.estimatedCostUsd)}`;
}

async function checkHealth() {
  const pill = document.getElementById("health-pill");
  const quotaHint = document.getElementById("quota-hint");
  try {
    const res = await fetch("/api/health");
    if (!res.ok) {
      pill.textContent = `Health check HTTP ${res.status}`;
      pill.style.color = "#fbbf24";
      return;
    }
    const data = await res.json();
    let host = "nebius";
    try {
      host = new URL(data.directEndpoint).host;
    } catch {
      host = String(data.directEndpoint || "Direct Nebius");
    }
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

function renderFlagshipSwitcher() {
  const host = document.getElementById("flagship-switcher");
  if (!host || state.flagships.length === 0) return;
  host.innerHTML = state.flagships
    .map(
      (f) => `
      <button type="button" class="flagship-card-btn${f.id === state.activeFlagshipId ? " active" : ""}" data-id="${esc(f.id)}">
        <div class="flagship-card-top">
          <strong>${esc(f.title)}</strong>
          <span class="tiny-tag${f.visualGroundingRecommended ? " tag-warn" : ""}">${esc(f.badge)}</span>
        </div>
        <span class="flagship-card-meta">ambiguity=${f.ambiguityRatio} | icon-only=${f.unlabeledIconSteps} | redacted=${f.redactedFields}</span>
      </button>`
    )
    .join("");

  host.querySelectorAll(".flagship-card-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.id;
      if (!id || id === state.activeFlagshipId) return;
      await loadFlagshipById(id);
    });
  });
}

function renderAblationPanel() {
  const report = state.ablationReport;
  const badge = document.getElementById("ablation-status-badge");
  const auditHost = document.getElementById("ambiguity-audit-body");
  const tableHost = document.getElementById("ablation-table-body");
  if (!auditHost || !tableHost) return;

  const amb = state.bundle?.ambiguity;
  if (amb) {
    auditHost.innerHTML = `
      <div class="proof-row">
        <strong>Active Pack DOM Ambiguity (${esc(state.bundle.id)})</strong><br />
        Unlabeled / icon-only controls: ${amb.unlabeledOrIconOnlyCount} / ${amb.totalInteractions}<br />
        Missing data-testid: ${amb.missingTestIdCount} | Ambiguity ratio: ${amb.ambiguityRatio}<br />
        Visual grounding recommended: <strong>${amb.visualGroundingRecommended ? "YES (Super VL required)" : "NO (clean semantic DOM control)"}</strong>
        ${amb.ambiguousStepIndices?.length ? `<br />Ambiguous step(s): #${amb.ambiguousStepIndices.join(", #")}` : ""}
      </div>`;
  } else {
    auditHost.innerHTML = `<div class="proof-row">No DOM ambiguity metrics available.</div>`;
  }

  if (!report) {
    tableHost.innerHTML = `<div class="proof-row">Run <code>npm run bench:ablation</code> to generate ablation report.</div>`;
    return;
  }

  if (report.status === "completed_live" && report.liveRuns.length > 0) {
    badge.textContent = "Live Nebius Ablation Complete";
    badge.className = "badge badge-ok";
    const rows = report.liveRuns
      .map(
        (r) => `
        <tr>
          <td>${esc(r.id)}</td>
          <td>${esc(r.mode)}</td>
          <td>${r.score.totalScore}/${r.score.maxScore}</td>
          <td>${r.frameCountSent}</td>
          <td>$${r.telemetry.estimatedCostUsd}</td>
        </tr>`
      )
      .join("");
    const visualRows = (report.visualDisambiguationRuns || [])
      .map(
        (v) => `
        <tr>
          <td>${esc(v.id)}</td>
          <td>${esc(v.mode)}</td>
          <td><strong>${v.score.totalScore}/${v.score.maxScore}</strong></td>
          <td>${v.frameCountSent}</td>
          <td>${esc(v.answer.action)} / ${esc(v.answer.orderId)} / ${esc(v.answer.iconColor)}</td>
        </tr>`
      )
      .join("");
    const blindRuns = Array.isArray(report.blindVisualSuiteRuns) ? report.blindVisualSuiteRuns : [];
    const blindSummary = report.blindSuiteSummary;
    let blindHtml = "";
    if (blindSummary && blindRuns.length > 0) {
      const fmtPct = (v) =>
        v === null || v === undefined || !Number.isFinite(Number(v))
          ? "n/a"
          : `${Math.round(Number(v) * 100)}%`;
      const metricClass = (v, invert = false) => {
        if (v === null || v === undefined || !Number.isFinite(Number(v))) return "";
        const n = Number(v);
        if (invert) return n === 0 ? "metric-good" : "metric-bad";
        return n >= 0.8 ? "metric-good" : n < 0.5 ? "metric-bad" : "";
      };
      const getModeSummary = (mode) => {
        if (Array.isArray(blindSummary)) return blindSummary.find((s) => s?.mode === mode) || null;
        if (typeof blindSummary === "object") {
          return blindSummary[mode] || (mode === "text_only" ? blindSummary.textOnly : null) || null;
        }
        return null;
      };
      const summaryRows = ["text_only", "multimodal"]
        .map((mode) => {
          const s = getModeSummary(mode) || {};
          const taskSuccess = s.taskSuccessRate ?? null;
          const fieldAcc = s.fieldAccuracyRate ?? s.fieldAccuracy ?? null;
          const falseAction = s.falseActionRate ?? null;
          const correctRefusal = s.correctRefusalRate ?? s.refusalAccuracy ?? null;
          return `
            <tr>
              <td>${esc(mode)}</td>
              <td class="${metricClass(taskSuccess)}"><strong>${fmtPct(taskSuccess)}</strong></td>
              <td class="${metricClass(fieldAcc)}">${fmtPct(fieldAcc)}</td>
              <td class="${metricClass(falseAction, true)}">${fmtPct(falseAction)}</td>
              <td class="${metricClass(correctRefusal)}">${fmtPct(correctRefusal)}</td>
            </tr>`;
        })
        .join("");
      const blindCaseRows = blindRuns
        .map((r) => {
          const ans = r.answer || {};
          const sc = r.score || {};
          return `
            <tr>
              <td>${esc(r.id || r.caseId || "-")}</td>
              <td>${esc(r.mode)}</td>
              <td><strong>${sc.totalScore ?? 0}/${sc.maxScore ?? 4}</strong></td>
              <td>${esc(ans.action ?? "-")} / ${esc(ans.orderId ?? "-")} / ${esc(ans.rowStatus ?? "-")} / ${esc(ans.iconColor ?? "-")}</td>
            </tr>`;
        })
        .join("");
      blindHtml = `
        <div style="font-size:11.5px;color:var(--muted);margin:10px 0 4px;">Track B Blind Stress Suite (6 Cases: Color-Swap, 4-Icon Toolbar, Reordered Columns &amp; Refusal)</div>
        <div class="table-scroll">
          <table class="ablation-table">
            <thead><tr><th>Mode</th><th>Task Success</th><th>Field Accuracy</th><th>False Action Rate</th><th>Correct Refusal</th></tr></thead>
            <tbody>${summaryRows}</tbody>
          </table>
        </div>
        <details class="blind-details">
          <summary>Inspect all ${blindRuns.length} blind suite runs</summary>
          <div class="table-scroll">
            <table class="ablation-table">
              <thead><tr><th>Case</th><th>Mode</th><th>Score</th><th>Answer (action / order / status / color)</th></tr></thead>
              <tbody>${blindCaseRows}</tbody>
            </table>
          </div>
        </details>`;
    }
    tableHost.innerHTML = `
      <div style="font-size:11.5px;color:var(--muted);margin-bottom:4px;">Track A: Full .skillpack Compilation (Direct Nebius Super VL)</div>
      <div class="table-scroll">
        <table class="ablation-table">
          <thead><tr><th>Pack</th><th>Mode</th><th>Score</th><th>Frames</th><th>Cost</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      ${
        visualRows
          ? `<div style="font-size:11.5px;color:var(--muted);margin:10px 0 4px;">Track B: Pre-API Unlabeled Icon Disambiguation (OrderDesk Step #4 Only, No HAR)</div>
             <div class="table-scroll">
               <table class="ablation-table">
                 <thead><tr><th>Target</th><th>Mode</th><th>Score</th><th>Frames</th><th>Answer (action / order / color)</th></tr></thead>
                 <tbody>${visualRows}</tbody>
               </table>
             </div>`
          : ""
      }
      ${blindHtml}`;
  } else {
    badge.textContent = "Awaiting live Nebius credit";
    badge.className = "badge badge-warn";
    const rows = (report.domAudit || [])
      .map(
        (d) => `
        <tr>
          <td>${esc(d.id)}</td>
          <td>${d.unlabeledOrIconOnlyCount}</td>
          <td>${d.ambiguityRatio}</td>
          <td>${d.visualGroundingRecommended ? "Super VL" : "Control"}</td>
        </tr>`
      )
      .join("");
    tableHost.innerHTML = `
      <div class="table-scroll">
        <table class="ablation-table">
          <thead><tr><th>Flagship Pack</th><th>Icon-Only</th><th>Ambiguity</th><th>Needs Vision</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      <p class="hint" style="margin:6px 0 0;">Run <code>npm run bench:ablation</code> with <code>NEBIUS_API_KEY</code> to populate live scores.</p>`;
  }
}

async function loadFlagshipById(id) {
  const entry = state.flagships.find((f) => f.id === id);
  const url = entry ? entry.bundleUrl : `/flagships/${id}/bundle.json`;
  const res = await fetch(url);
  state.bundle = await res.json();
  state.activeFlagshipId = state.bundle.id;

  const interactions = state.bundle.interactions || [];
  const ambSet = new Set(state.bundle.ambiguity?.ambiguousStepIndices ?? []);
  const netStepSet = new Set(
    (state.bundle.network || [])
      .map((n) => n.relatedStepIndex)
      .filter((v) => v !== undefined && v !== null)
  );
  const ambIdx = interactions.findIndex((s) => ambSet.has(s.stepIndex));
  const netIdx = interactions.findIndex((s) => netStepSet.has(s.stepIndex));
  state.activeStepIdx = ambIdx >= 0 ? ambIdx : netIdx >= 0 ? netIdx : 0;

  renderFlagshipSwitcher();
  renderFlagship();
  renderAblationPanel();
}

function renderFlagship() {
  const b = state.bundle;
  if (!b) return;

  document.getElementById("flagship-title").textContent = b.title;
  document.getElementById("flagship-summary").textContent = b.summary;

  const attrEl = document.getElementById("flagship-attribution");
  if (attrEl) {
    if (b.attribution) {
      attrEl.textContent = b.attribution;
      attrEl.classList.remove("hidden");
    } else {
      attrEl.textContent = "";
      attrEl.classList.add("hidden");
    }
  }

  const telemetryBadge = document.getElementById("compile-telemetry-badge");
  if (telemetryBadge) {
    if (b.compileTelemetry) {
      telemetryBadge.textContent = formatTelemetryBadge(b.compileTelemetry);
      telemetryBadge.classList.remove("hidden");
    } else {
      telemetryBadge.textContent = "";
      telemetryBadge.classList.add("hidden");
    }
  }

  document.getElementById("secret-badge").textContent = `${b.manifest.totalRedactedFields} redacted / ${b.secretLeakCheck}`;

  const gate1Verified = Boolean(b.gate1Report.verified);
  const gate1Badge = document.getElementById("gate1-badge");
  gate1Badge.textContent = `Gate 1: ${gate1Verified ? "Verified" : "Failed"} (${b.gate1Report.totalRuntimeMs} ms, $${b.gate1Report.totalRuntimeCostUsd})`;
  gate1Badge.className = `badge ${gate1Verified ? "badge-ok" : "badge-warn"}`;
  const gate1Status = document.getElementById("gate1-status");
  if (gate1Status) {
    gate1Status.textContent = gate1Verified ? "PASS" : "FAIL";
    gate1Status.className = `badge ${gate1Verified ? "badge-ok" : "badge-warn"}`;
  }

  const healEvents = b.gate2Report.healingEvents || [];
  const isReadOnlyPublic = healEvents.some(
    (h) =>
      h.stepId === "osm-policy-note" ||
      h.stepId === "openalex-policy-note" ||
      h.stepId === "hn-algolia-policy-note" ||
      h.stepId === "petstore-policy-note" ||
      (h.failedSelectors || []).some((f) => String(f).includes("not mutated"))
  );
  const gate2Badge = document.getElementById("gate2-badge");
  const gate2Status = document.getElementById("gate2-status");
  if (isReadOnlyPublic) {
    gate2Badge.textContent = "Gate 2: Read-only public site (Chaos tested on OrderDesk)";
    gate2Badge.className = "badge badge-info";
    if (gate2Status) {
      gate2Status.textContent = "INFO";
      gate2Status.className = "badge badge-info";
    }
  } else if (b.gate2Report.verified) {
    const tiers = [...new Set(healEvents.map((h) => h.tier))].sort((a, c) => a - c);
    const tierLabel = tiers.length ? `Tier-${tiers.join("/")}` : "Tier-0";
    const totalCost = healEvents.reduce((acc, h) => acc + Number(h.costUsd || 0), 0);
    const costLabel = totalCost === 0 ? "$0" : `$${totalCost.toFixed(6)}`;
    gate2Badge.textContent = `Gate 2: ${healEvents.length} ${tierLabel} Self-Heal (${costLabel})`;
    gate2Badge.className = "badge badge-ok";
    if (gate2Status) {
      gate2Status.textContent = "PASS";
      gate2Status.className = "badge badge-ok";
    }
  } else {
    gate2Badge.textContent = "Gate 2: Failed";
    gate2Badge.className = "badge badge-warn";
    if (gate2Status) {
      gate2Status.textContent = "FAIL";
      gate2Status.className = "badge badge-warn";
    }
  }

  const ambiguousSet = new Set(b.ambiguity?.ambiguousStepIndices ?? []);
  const bar = document.getElementById("timeline-bar");
  bar.innerHTML = "";
  b.interactions.forEach((inter, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    const isAmbiguous = ambiguousSet.has(inter.stepIndex);
    btn.className = `step-chip${idx === state.activeStepIdx ? " active" : ""}${isAmbiguous ? " step-chip-ambiguous" : ""}`;
    const label = inter.element?.accessibleName || inter.element?.tag || inter.type;
    btn.textContent = `#${inter.stepIndex} ${inter.type}: ${label}${isAmbiguous ? " [icon-only]" : ""}`;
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
  if (frameRel) {
    imgEl.src = `/flagships/${b.id}/${frameRel}`;
    imgEl.classList.remove("hidden");
  } else {
    imgEl.removeAttribute("src");
    imgEl.classList.add("hidden");
  }

  const overlay = document.getElementById("frame-overlay");
  const bbox = active.element?.boundingBox;
  if (bbox && bbox.width > 0 && bbox.height > 0) {
    const labelText = `#${active.stepIndex} ${active.type} (${active.element.tag})`;
    const pillWidth = Math.max(150, labelText.length * 11 + 18);
    const pillX = Math.min(1272 - pillWidth, Math.max(8, bbox.x));
    const pillY = Math.max(8, bbox.y - 34);
    const isTiny = bbox.width <= 64 || bbox.height <= 64;
    const halo = isTiny
      ? `<rect x="${Math.max(0, bbox.x - 10)}" y="${Math.max(0, bbox.y - 10)}" width="${bbox.width + 20}" height="${bbox.height + 20}"
              fill="none" stroke="#38bdf8" stroke-width="2.5" stroke-dasharray="6 4" rx="10" opacity="0.9" />`
      : "";
    overlay.innerHTML = `
      ${halo}
      <rect x="${bbox.x}" y="${bbox.y}" width="${bbox.width}" height="${bbox.height}"
            fill="rgba(56,189,248,0.22)" stroke="#38bdf8" stroke-width="4" rx="6" />
      <rect x="${pillX}" y="${pillY}" width="${pillWidth}" height="26" rx="5" fill="rgba(11,15,23,0.92)" />
      <text x="${pillX + 9}" y="${pillY + 18}"
            fill="#38bdf8" font-size="16" font-family="monospace" font-weight="bold">
        ${esc(labelText)}
      </text>`;
  } else {
    overlay.innerHTML = "";
  }

  const inputDisplay = active.inputRedacted
    ? `<span class="redacted-chip">[REDACTED]</span>`
    : esc(active.inputValue ?? "-");
  document.getElementById("frame-meta").innerHTML =
    `step=${esc(active.stepIndex)} | frame=${esc(frameRel || "none")} | elapsed=${esc(active.elapsedMs)}ms | input=${inputDisplay}`;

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
  const isPrimaryApi = (n) =>
    n.url.includes("/api/") ||
    n.url.includes("/search") ||
    n.url.includes("api.openalex.org") ||
    n.url.includes("algolia") ||
    n.url.includes("petstore3.swagger.io") ||
    String(n.responseHeaders?.["content-type"] || "").includes("json");
  const relatedNet = b.network.filter(
    (n) => n.relatedStepIndex === active.stepIndex || isPrimaryApi(n)
  );
  const totalRedacted = relatedNet.reduce((acc, n) => acc + n.redactedFieldCount, 0);
  document.getElementById("redaction-count-tag").textContent = `${totalRedacted} redacted`;

  const interestingHeaderKeys = new Set([
    "authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-ops-token",
    "x-auth-token",
    "x-csrf-token",
    "content-type",
  ]);
  if (relatedNet.length === 0) {
    netList.innerHTML = `<div class="net-item"><span class="hint">No API or JSON network calls captured for step #${esc(active.stepIndex)} yet. Try selecting another step in the timeline above.</span></div>`;
  } else {
    netList.innerHTML = relatedNet
      .map((n) => {
        const pathWithQuery = (() => {
          try {
            const parsed = new URL(n.url);
            return parsed.pathname + parsed.search;
          } catch {
            return n.url;
          }
        })();
        const isThisStep = n.relatedStepIndex === active.stepIndex;
        const stepTag = isThisStep
          ? `<span class="step-tag">This step</span>`
          : `<span class="step-tag muted">Workflow API</span>`;
        const filteredHeaders = {};
        for (const [k, v] of Object.entries(n.requestHeaders || {})) {
          if (interestingHeaderKeys.has(k.toLowerCase())) filteredHeaders[k] = v;
        }
        return `
          <div class="net-item">
            <div class="selector-top">
              <span class="sel-kind">${esc(n.method)} ${esc(pathWithQuery)}${stepTag}</span>
              <span class="sel-score">HTTP ${n.status ?? "-"}</span>
            </div>
            <div>Headers: ${highlightRedacted(JSON.stringify(filteredHeaders))}</div>
            ${n.requestBodyRedacted ? `<div>Req: ${highlightRedacted(JSON.stringify(n.requestBodyRedacted))}</div>` : ""}
            ${n.responseBodySchema ? `<div>Schema: ${esc(JSON.stringify(n.responseBodySchema))}</div>` : ""}
          </div>`;
      })
      .join("");
  }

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

  let gate2Html = healEvents
    .map(
      (h) => `
      <div class="proof-row">
        <strong>Tier ${h.tier} Self-Heal ($${h.costUsd}, ${h.latencyMs} ms)</strong><br />
        Failed: ${esc((h.failedSelectors || []).join(", "))}<br />
        Healed -&gt; ${esc(h.healedSelector?.kind)}:${esc(h.healedSelector?.value)}<br />
        ${esc(h.reason)}
      </div>`
    )
    .join("");

  const t2 = state.tier2HealReport;
  if (t2 && t2.status === "passed_live" && t2.healingEvent) {
    const he = t2.healingEvent;
    const isCrossFlagship = b.id !== "orderdesk-refund";
    const crossLabel = isCrossFlagship ? " | Live Cross-Flagship OrderDesk Proof" : "";
    const attemptedText = Array.isArray(t2.attemptedTiers) && t2.attemptedTiers.length
      ? t2.attemptedTiers.join(", ")
      : Array.isArray(he.attemptedTiers) && he.attemptedTiers.length
        ? he.attemptedTiers.join(", ")
        : null;
    const skippedText = Array.isArray(t2.skippedTiers) && t2.skippedTiers.length
      ? t2.skippedTiers.join(", ")
      : Array.isArray(he.skippedTiers) && he.skippedTiers.length
        ? he.skippedTiers.join(", ")
        : null;
    const tierHonestyLine =
      attemptedText || skippedText
        ? `<br />Tiers: attempted=[${esc(attemptedText || "none")}]${skippedText ? ` | skipped=[${esc(skippedText)}]` : ""}`
        : "";
    const tier1TelemetryLine = t2.tier1Telemetry
      ? `<br />Tier-1 Lightning (${esc(t2.tier1Telemetry.model || "Nemotron-3.5-Lightning")}): ${t2.tier1Telemetry.inputTokens ?? 0}/${t2.tier1Telemetry.outputTokens ?? 0} tok | ${t2.tier1Telemetry.latencyMs ?? 0} ms | $${t2.tier1Telemetry.estimatedCostUsd ?? 0}`
      : "";
    const readbackSummary = t2.readbackVerified
      ? `PASS (GET /api/orders -> ${esc(t2.persistedOrder?.id || "order")} status=${esc(t2.persistedOrder?.status || "verified")}, amount=${esc(t2.persistedOrder?.refundAmount ?? "-")})`
      : "FAIL";
    gate2Html += `
      <div class="proof-row" style="border-color: rgba(56, 189, 248, 0.45);">
        <strong>Live Tier-2 Visual Self-Heal: ${esc(t2.model || "nvidia/Nemotron-3.5-Super-VL")}${crossLabel}</strong><br />
        Latency: ${esc(he.latencyMs)} ms | Cost: $${esc(he.costUsd)}${tierHonestyLine}${tier1TelemetryLine}<br />
        Mutation: ${esc(t2.mutation)}<br />
        Healed -&gt; ${esc(he.healedSelector?.kind)}:${esc(he.healedSelector?.value)}<br />
        Read-back: <strong>${readbackSummary}</strong>
      </div>`;
  }

  document.getElementById("gate2-body").innerHTML = gate2Html;
  renderPlaygroundForBundle(b);
}

function getPlaygroundToolName(bundle) {
  const irTool =
    bundle?.apiIr?.skillName ||
    bundle?.apiIr?.tools?.[0]?.name ||
    bundle?.id ||
    "compiled_tool";
  return String(irTool).replace(/[^a-zA-Z0-9_-]/g, "_");
}

function collectPlaygroundParams() {
  const host = document.getElementById("playground-inputs");
  if (!host) return {};
  const params = {};
  host.querySelectorAll("[data-param]").forEach((el) => {
    const key = el.dataset.param;
    const type = el.dataset.type || "string";
    if (type === "number") {
      const n = Number(el.value);
      params[key] = Number.isFinite(n) ? n : el.value;
    } else {
      params[key] = el.value;
    }
  });
  return params;
}

function buildJsonRpcCallPayload(bundle, params) {
  return {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: getPlaygroundToolName(bundle),
      arguments: params,
    },
  };
}

function updatePlaygroundRpcPreview() {
  const rpcEl = document.getElementById("playground-rpc");
  if (!rpcEl || !state.bundle) return;
  const params = collectPlaygroundParams();
  rpcEl.textContent = JSON.stringify(buildJsonRpcCallPayload(state.bundle, params), null, 2);
}

function renderPlaygroundForBundle(bundle) {
  const inputsHost = document.getElementById("playground-inputs");
  const runBtn = document.getElementById("btn-run-playground");
  const rpcEl = document.getElementById("playground-rpc");
  const metaEl = document.getElementById("playground-result-meta");
  const resultEl = document.getElementById("playground-result");
  if (!inputsHost || !runBtn || !rpcEl || !metaEl || !resultEl || !bundle) return;

  if (state.playgroundBundleId === bundle.id) return;
  state.playgroundBundleId = bundle.id;

  metaEl.innerHTML = "";
  const id = bundle.id;

  if (id === "kittentracker-issue") {
    inputsHost.innerHTML =
      `<div class="playground-notice">Read-only baseline: KittenTracker is the local CI baseline. Select OpenStreetMap, HN Algolia, Swagger Petstore Write, or OrderDesk above to execute a live zero-VLM MCP tool call.</div>`;
    runBtn.disabled = true;
    runBtn.classList.add("hidden");
    rpcEl.textContent = JSON.stringify(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: getPlaygroundToolName(bundle),
          arguments: { note: "Local CI baseline (no live remote target)" },
        },
      },
      null,
      2
    );
    resultEl.textContent = "KittenTracker is verified in local CI and not executed live from this playground.";
    return;
  }

  runBtn.classList.remove("hidden");
  runBtn.disabled = false;
  resultEl.textContent = 'Click "Run Compiled MCP Tool ($0)" to execute the compiled tool live with zero VLM calls.';

  if (id === "openstreetmap-search") {
    inputsHost.innerHTML = `
      <label>
        <span>query</span>
        <input type="text" data-param="query" value="Tokyo ramen" />
      </label>`;
  } else if (id === "hn-algolia-research-search") {
    inputsHost.innerHTML = `
      <label>
        <span>query</span>
        <input type="text" data-param="query" value="NVIDIA Blackwell" />
      </label>`;
  } else if (id === "swagger-petstore-write") {
    const randId = 900000 + Math.floor(Math.random() * 90000);
    inputsHost.innerHTML = `
      <label>
        <span>name</span>
        <input type="text" data-param="name" value="Judge-Live-Test" />
      </label>
      <label>
        <span>status</span>
        <select data-param="status">
          <option value="available" selected>available</option>
          <option value="pending">pending</option>
          <option value="sold">sold</option>
        </select>
      </label>
      <label>
        <span>id (random 6-digit)</span>
        <input type="number" data-param="id" data-type="number" value="${randId}" min="900000" max="989999" />
      </label>`;
  } else if (id === "orderdesk-refund") {
    inputsHost.innerHTML = `
      <label>
        <span>orderId</span>
        <input type="text" data-param="orderId" value="ORD-8802" />
      </label>
      <label>
        <span>amount</span>
        <input type="number" data-param="amount" data-type="number" step="0.01" value="64.50" />
      </label>
      <label>
        <span>reason</span>
        <input type="text" data-param="reason" value="Judge live replay" />
      </label>`;
  } else {
    inputsHost.innerHTML = `
      <label>
        <span>query</span>
        <input type="text" data-param="query" value="SkillForge" />
      </label>`;
  }

  inputsHost.querySelectorAll("[data-param]").forEach((el) => {
    el.addEventListener("input", updatePlaygroundRpcPreview);
    el.addEventListener("change", updatePlaygroundRpcPreview);
  });
  updatePlaygroundRpcPreview();
}

function switchTab(tabName) {
  document.querySelectorAll(".tab").forEach((t) => {
    t.classList.toggle("active", t.dataset.tab === tabName);
  });
  document.querySelectorAll(".panel-view").forEach((v) => {
    v.classList.toggle("active", v.id === `view-${tabName}`);
  });
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(reader.error || new Error("FileReader failed"));
    reader.readAsDataURL(blob);
  });
}

async function loadFlagshipIntoSandbox(flagshipId) {
  if (!flagshipId) return;
  const status = document.getElementById("sandbox-source-status");
  const warn = document.getElementById("sandbox-warning");
  if (warn) warn.classList.add("hidden");
  if (status) status.textContent = `Loading ${flagshipId} .skillpack into sandbox...`;

  try {
    let b = state.bundle?.id === flagshipId ? state.bundle : null;
    if (!b) {
      const res = await fetch(`/flagships/${flagshipId}/bundle.json`);
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${flagshipId} bundle`);
      b = await res.json();
    }

    const interactions = b.interactions || [];
    const seenPaths = new Set();
    const framePaths = [];
    for (const inter of interactions) {
      for (const rel of [inter?.afterFrame, inter?.beforeFrame]) {
        if (!rel || seenPaths.has(rel)) continue;
        seenPaths.add(rel);
        framePaths.push(rel);
        if (framePaths.length >= 4) break;
      }
      if (framePaths.length >= 4) break;
    }

    const frames = [];
    for (const rel of framePaths) {
      try {
        const fRes = await fetch(`/flagships/${flagshipId}/${rel}`);
        if (!fRes.ok) continue;
        const blob = await fRes.blob();
        const dataUrl = await blobToDataUrl(blob);
        if (dataUrl.startsWith("data:image/")) frames.push(dataUrl);
      } catch {
        // Skip frame gracefully if unavailable
      }
    }

    state.sandboxMode = "skillpack";
    state.sandboxInteractions = interactions;
    state.sandboxNetwork = b.network || [];
    state.sandboxFrames = frames;
    document.getElementById("sandbox-skill-name").value = `${flagshipId}-live`;
    renderThumbs();
    if (status) {
      status.textContent =
        `Loaded ${flagshipId} .skillpack: ${state.sandboxInteractions.length} interactions, ${state.sandboxNetwork.length} network traces, ${state.sandboxFrames.length} keyframes ready for live compile.`;
    }
    switchTab("sandbox");
  } catch (err) {
    if (status) status.textContent = `Failed to load preset ${flagshipId}: ${err.message}`;
    if (warn) {
      warn.textContent = `Failed to load .skillpack preset (${flagshipId}): ${err.message}`;
      warn.classList.remove("hidden");
    }
    switchTab("sandbox");
  }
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

  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 3;
  const count = Math.min(maxFrames, Math.max(2, Math.ceil(duration)));
  const canvas = document.createElement("canvas");
  const scale = Math.min(1, 960 / (video.videoWidth || 960));
  canvas.width = Math.round((video.videoWidth || 960) * scale);
  canvas.height = Math.round((video.videoHeight || 540) * scale);
  const ctx = canvas.getContext("2d");

  const frames = [];
  for (let i = 0; i < count; i += 1) {
    const t = Math.min(Math.max(0, duration - 0.05), (duration * i) / count);
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, 1500);
      video.onseeked = done;
      video.currentTime = t;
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

  document.getElementById("byok-input").addEventListener("input", (e) => {
    const hasKey = e.target.value.trim().length > 0;
    document.getElementById("toggle-byok-btn").textContent = hasKey
      ? "BYOK Key (Active)"
      : "BYOK Key";
  });

  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      switchTab(tab.dataset.tab);
    });
  });

  const openSandboxBtn = document.getElementById("open-in-sandbox-btn");
  if (openSandboxBtn) {
    openSandboxBtn.addEventListener("click", () => {
      if (state.activeFlagshipId) loadFlagshipIntoSandbox(state.activeFlagshipId);
    });
  }

  document.querySelectorAll(".preset-pack-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const preset = btn.dataset.preset;
      if (preset) loadFlagshipIntoSandbox(preset);
    });
  });

  const runPlaygroundBtn = document.getElementById("btn-run-playground");
  if (runPlaygroundBtn) {
    runPlaygroundBtn.addEventListener("click", async () => {
      if (!state.activeFlagshipId || state.activeFlagshipId === "kittentracker-issue") return;
      const rpcEl = document.getElementById("playground-rpc");
      const metaEl = document.getElementById("playground-result-meta");
      const resultEl = document.getElementById("playground-result");
      const params = collectPlaygroundParams();
      if (rpcEl) {
        rpcEl.textContent = JSON.stringify(buildJsonRpcCallPayload(state.bundle, params), null, 2);
      }

      runPlaygroundBtn.disabled = true;
      metaEl.innerHTML = `<span class="telemetry-pill">Executing live...</span>`;
      resultEl.textContent = "Executing compiled MCP tool live (0 VLM calls)...";

      try {
        const res = await fetch("/api/replay-live", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            flagshipId: state.activeFlagshipId,
            params,
          }),
        });
        const rawText = await res.text();
        let data;
        try {
          data = JSON.parse(rawText);
        } catch {
          data = { error: "Non-JSON response", raw: rawText };
        }

        if (!res.ok) {
          metaEl.innerHTML = `<span class="badge badge-warn">HTTP ${res.status}</span><span class="telemetry-pill">0 VLM calls | $0.000000</span>`;
          resultEl.textContent = JSON.stringify(data, null, 2);
          return;
        }

        const latency = data.latencyMs ?? data.runtimeMs ?? 0;
        const costNum = Number(data.costUsd ?? data.estimatedCostUsd ?? 0);
        const costLabel = Number.isFinite(costNum) ? `$${costNum.toFixed(6)}` : "$0.000000";
        const vlmCalls = Number(data.vlmCalls ?? 0);
        const verified = Boolean(data.readbackVerified);
        const verifyUrl = typeof data.verifyUrl === "string" && data.verifyUrl.length > 0 ? data.verifyUrl : null;
        const safeVerifyUrl =
          verifyUrl && (verifyUrl.startsWith("https://") || verifyUrl.startsWith("http://") || verifyUrl.startsWith("/"))
            ? verifyUrl
            : null;

        metaEl.innerHTML = [
          `<span class="badge ${verified ? "badge-ok" : "badge-warn"}">${verified ? "Read-Back Verified" : "Read-Back Unverified"}</span>`,
          `<span class="telemetry-pill">${esc(latency)} ms</span>`,
          `<span class="telemetry-pill">${esc(vlmCalls)} VLM calls | ${esc(costLabel)}</span>`,
          safeVerifyUrl
            ? `<a class="verify-link" href="${esc(safeVerifyUrl)}" target="_blank" rel="noreferrer">Open Read-Back URL -&gt;</a>`
            : "",
        ].join("");

        const previewObj = data.preview ?? data.result ?? data;
        resultEl.textContent = JSON.stringify(previewObj, null, 2);
      } catch (err) {
        metaEl.innerHTML = `<span class="badge badge-warn">Network Error</span>`;
        resultEl.textContent = `Request failed: ${err.message}`;
      } finally {
        if (state.activeFlagshipId !== "kittentracker-issue") {
          runPlaygroundBtn.disabled = false;
        }
      }
    });
  }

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
    downloadText(`${state.bundle.id}-mcp-server.ts`, state.bundle.mcpServerSource);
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
    const warn = document.getElementById("sandbox-warning");
    warn.classList.add("hidden");
    status.textContent = `Extracting keyframes from ${file.name}...`;
    try {
      state.sandboxFrames = await extractFramesFromVideoBlob(file, 6);
      state.sandboxMode = "mp4_draft";
      state.sandboxInteractions = [];
      state.sandboxNetwork = [];
      renderThumbs();
      status.textContent = `Loaded ${file.name}: ${state.sandboxFrames.length} keyframes (mode: mp4_draft).`;
    } catch (err) {
      status.textContent = `Failed to load video ${file.name}: ${err.message}`;
      warn.textContent = `Video decode error: ${err.message}`;
      warn.classList.remove("hidden");
    }
  });

  document.getElementById("input-pack-file").addEventListener("change", async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const status = document.getElementById("sandbox-source-status");
    const warn = document.getElementById("sandbox-warning");
    warn.classList.add("hidden");
    try {
      const parsed = JSON.parse(await file.text());
      state.sandboxMode = "skillpack";
      state.sandboxInteractions = parsed.interactions || [];
      state.sandboxNetwork = parsed.network || [];
      state.sandboxFrames = Array.isArray(parsed.frames) ? parsed.frames.slice(0, 6) : [];
      renderThumbs();
      status.textContent =
        `Loaded .skillpack JSON: ${state.sandboxInteractions.length} interactions, ${state.sandboxNetwork.length} network traces, ${state.sandboxFrames.length} frames.`;
    } catch (err) {
      status.textContent = `Failed to parse .skillpack JSON (${file.name}): ${err.message}`;
      warn.textContent = `Invalid .skillpack JSON file: ${err.message}`;
      warn.classList.remove("hidden");
    }
  });

  document.getElementById("btn-run-compile").addEventListener("click", async () => {
    const compileBtn = document.getElementById("btn-run-compile");
    const out = document.getElementById("sandbox-output");
    const warn = document.getElementById("sandbox-warning");
    warn.classList.add("hidden");
    out.textContent = "Calling Nebius Token Factory directly...";
    compileBtn.disabled = true;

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
      let endpointHost = "Direct Nebius";
      try {
        endpointHost = new URL(t.directEndpoint).host;
      } catch {
        endpointHost = String(t.directEndpoint || "Direct Nebius");
      }
      document.getElementById("sandbox-telemetry").innerHTML = `
        <div class="metric"><span>Endpoint</span><strong>${esc(endpointHost)}</strong></div>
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
    } finally {
      compileBtn.disabled = false;
    }
  });

  document.getElementById("btn-download-sandbox-mcp").addEventListener("click", async () => {
    if (!state.lastCompiledIr) return;
    const warn = document.getElementById("sandbox-warning");
    try {
      const res = await fetch("/api/download-mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ir: state.lastCompiledIr }),
      });
      if (!res.ok) {
        warn.textContent = `Failed to download MCP server (HTTP ${res.status}).`;
        warn.classList.remove("hidden");
        return;
      }
      const text = await res.text();
      downloadText(`${state.lastCompiledIr.skillName}-mcp-server.ts`, text);
    } catch (err) {
      warn.textContent = `Failed to download MCP server: ${err.message}`;
      warn.classList.remove("hidden");
    }
  });
}

async function init() {
  wireEvents();

  const params = new URLSearchParams(window.location.search);
  if (params.get("tab") === "sandbox") {
    switchTab("sandbox");
  }

  checkHealth();
  try {
    const idxRes = await fetch("/flagships/index.json");
    const idxData = await idxRes.json();
    state.flagships = idxData.flagships || [];
  } catch {
    state.flagships = [];
  }
  try {
    const abRes = await fetch("/flagships/ablation-report.json");
    if (abRes.ok) state.ablationReport = await abRes.json();
  } catch {
    state.ablationReport = null;
  }
  try {
    const t2Res = await fetch("/flagships/tier2-heal-report.json");
    if (t2Res.ok) state.tier2HealReport = await t2Res.json();
  } catch {
    state.tier2HealReport = null;
  }
  const initialId = state.flagships[0]?.id || "kittentracker-issue";
  await loadFlagshipById(initialId);
}

init().catch((err) => {
  document.getElementById("flagship-summary").textContent = `Failed to load flagship bundle: ${err.message}`;
});
