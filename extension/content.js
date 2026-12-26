(() => {
  if (window.__skillforgeExtInstalled) {
    const existing = document.getElementById("skillforge-rec-pill");
    if (existing) existing.style.display = "flex";
    window.__skillforgeExtActive = true;
    return;
  }
  window.__skillforgeExtInstalled = true;
  window.__skillforgeExtActive = true;

  const SENSITIVE_NAME_RE = /(passw(or)?d|secret|token|api[_-]?key|apikey|csrf|session)/i;

  const pill = document.createElement("div");
  pill.id = "skillforge-rec-pill";
  pill.textContent = "SkillForge-VL: Recording";
  pill.style.cssText =
    "position:fixed;right:14px;bottom:14px;z-index:2147483647;display:flex;align-items:center;gap:6px;padding:6px 12px;border-radius:999px;background:#0b0f17;color:#38bdf8;border:1px solid #38bdf8;font:600 12px/1 system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,0.35);pointer-events:none;";
  document.documentElement.appendChild(pill);

  async function redactLocal(val, el) {
    const type = ((el && el.getAttribute && el.getAttribute("type")) || "").toLowerCase();
    const name = (el && el.getAttribute && (el.getAttribute("name") || el.getAttribute("id"))) || "";
    const isSensitive =
      type === "password" ||
      SENSITIVE_NAME_RE.test(name) ||
      /^Bearer\s+/i.test(val) ||
      /^eyJ[A-Za-z0-9_-]{8,}\./.test(val);
    if (!isSensitive) return { value: val, redacted: false };
    try {
      const buf = new TextEncoder().encode(val);
      const digest = await crypto.subtle.digest("SHA-256", buf);
      const hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
        .slice(0, 8);
      return { value: `[REDACTED:${hex}]`, redacted: true };
    } catch {
      return { value: "[REDACTED:00000000]", redacted: true };
    }
  }

  function getRole(el) {
    const explicit = el.getAttribute && el.getAttribute("role");
    if (explicit) return explicit.trim();
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "button") return "button";
    if (tag === "a" && el.getAttribute("href")) return "link";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "submit" || t === "button") return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      return "textbox";
    }
    return undefined;
  }

  function getLabel(el) {
    try {
      if (el.labels && el.labels.length > 0) {
        return (el.labels[0].innerText || "").trim().slice(0, 80);
      }
      if (el.id) {
        const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl) return (lbl.innerText || "").trim().slice(0, 80);
      }
    } catch {}
    return undefined;
  }

  function buildSelectors(el) {
    const list = [];
    const testId =
      el.getAttribute("data-testid") ||
      el.getAttribute("data-test") ||
      el.getAttribute("data-cy");
    if (testId) list.push({ kind: "data-testid", value: `[data-testid="${testId}"]`, score: 1.0 });

    const role = getRole(el);
    const label = getLabel(el);
    const aria = (el.getAttribute("aria-label") || "").trim();
    const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
    const placeholder = (el.getAttribute("placeholder") || "").trim();
    const name = aria || label || text || placeholder || undefined;

    if (role && name) {
      list.push({
        kind: "role",
        value: `role=${role}[name="${name.replace(/"/g, '\\"')}"]`,
        score: 0.92,
        roleName: role,
        accessibleName: name,
      });
    }
    if (label) list.push({ kind: "label", value: `label="${label}"`, score: 0.88 });
    if (placeholder) list.push({ kind: "placeholder", value: `[placeholder="${placeholder}"]`, score: 0.82 });
    if (el.id) list.push({ kind: "id", value: `#${CSS.escape(el.id)}`, score: 0.78 });
    if (text && (el.tagName === "BUTTON" || el.tagName === "A")) {
      list.push({ kind: "text", value: `text="${text}"`, score: 0.7 });
    }

    const parts = [];
    let cur = el;
    let d = 0;
    while (cur && cur.nodeType === 1 && d < 5) {
      if (cur.id) {
        parts.unshift(`#${CSS.escape(cur.id)}`);
        break;
      }
      let seg = cur.tagName.toLowerCase();
      if (cur.parentElement) {
        const sibs = Array.from(cur.parentElement.children).filter((c) => c.tagName === cur.tagName);
        if (sibs.length > 1) seg += `:nth-of-type(${sibs.indexOf(cur) + 1})`;
      }
      parts.unshift(seg);
      cur = cur.parentElement;
      d += 1;
    }
    list.push({ kind: "css", value: parts.join(" > "), score: 0.55 });
    return { list, role, accessibleName: name, textPreview: text || undefined };
  }

  function snapshotElement(el) {
    if (!el || el.nodeType !== 1) return undefined;
    const { list, role, accessibleName, textPreview } = buildSelectors(el);
    const rect = el.getBoundingClientRect();
    const attrs = {};
    for (const k of ["data-testid", "aria-label", "name", "type", "placeholder", "id", "href"]) {
      const v = el.getAttribute(k);
      if (v) attrs[k] = String(v).slice(0, 120);
    }
    return {
      tag: el.tagName.toLowerCase(),
      role,
      accessibleName,
      textPreview,
      attributes: attrs,
      boundingBox: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      inShadowDom: Boolean(el.getRootNode && el.getRootNode() instanceof ShadowRoot),
      selectors: list,
    };
  }

  async function reportInteraction(type, ev) {
    if (!window.__skillforgeExtActive) return;
    const path = ev.composedPath ? ev.composedPath() : [ev.target];
    const el = path.find((n) => n && n.nodeType === 1) || ev.target;
    if (!el || el.id === "skillforge-rec-pill") return;

    let inputValue;
    let inputRedacted = false;
    if (type === "change" && typeof el.value === "string") {
      const cleaned = await redactLocal(el.value, el);
      inputValue = cleaned.value;
      inputRedacted = cleaned.redacted;
    }

    chrome.runtime.sendMessage({
      type: "RECORD_INTERACTION",
      payload: {
        type,
        timestampIso: new Date().toISOString(),
        pageUrl: location.href,
        pageTitle: document.title,
        inputValue,
        inputRedacted,
        element: snapshotElement(el),
      },
    }).catch(() => {});
  }

  window.addEventListener("click", (ev) => reportInteraction("click", ev), true);
  window.addEventListener("change", (ev) => reportInteraction("change", ev), true);
  window.addEventListener("submit", (ev) => reportInteraction("submit", ev), true);

  window.addEventListener("message", (ev) => {
    if (!window.__skillforgeExtActive) return;
    if (ev.source !== window || !ev.data || ev.data.source !== "SKILLFORGE_VL_NET") return;
    chrome.runtime.sendMessage({
      type: "RECORD_NETWORK",
      payload: ev.data.payload,
    }).catch(() => {});
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === "STOP_CONTENT") {
      window.__skillforgeExtActive = false;
      pill.style.display = "none";
    }
  });
})();
