import type { SelectorCandidate, SelectorKind } from "../schema/skillpack.js";

export const SELECTOR_SCORE_TABLE: Record<SelectorKind, number> = {
  "data-testid": 1.0,
  role: 0.92,
  label: 0.88,
  placeholder: 0.82,
  id: 0.78,
  text: 0.7,
  css: 0.55,
  xpath: 0.4,
};

export function rankSelectors(candidates: SelectorCandidate[]): SelectorCandidate[] {
  const seen = new Set<string>();
  const unique: SelectorCandidate[] = [];
  for (const c of candidates) {
    const key = `${c.kind}::${c.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({
      ...c,
      score: c.score ?? SELECTOR_SCORE_TABLE[c.kind],
    });
  }
  return unique.sort((a, b) => b.score - a.score);
}

/**
 * Self-contained browser init script injected into every page context.
 * Supports Shadow DOM via event.composedPath() and emits ranked selector chains
 * to window.__skillforgeReport.
 */
export const BROWSER_CAPTURE_SCRIPT = `(() => {
  if (window.__skillforgeCaptureInstalled) return;
  window.__skillforgeCaptureInstalled = true;

  const SCORES = {
    "data-testid": 1.0,
    "role": 0.92,
    "label": 0.88,
    "placeholder": 0.82,
    "id": 0.78,
    "text": 0.7,
    "css": 0.55,
    "xpath": 0.4
  };

  function getImplicitRole(el) {
    const explicit = el.getAttribute && el.getAttribute("role");
    if (explicit) return explicit.trim();
    const tag = (el.tagName || "").toLowerCase();
    if (tag === "button") return "button";
    if (tag === "a" && el.getAttribute("href")) return "link";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "submit" || t === "button" || t === "reset") return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      return "textbox";
    }
    return undefined;
  }

  function getLabelText(el) {
    try {
      if (el.labels && el.labels.length > 0) {
        return (el.labels[0].innerText || el.labels[0].textContent || "").trim().slice(0, 80);
      }
      const id = el.getAttribute && el.getAttribute("id");
      if (id) {
        const lbl = document.querySelector('label[for="' + CSS.escape(id) + '"]');
        if (lbl) return (lbl.innerText || lbl.textContent || "").trim().slice(0, 80);
      }
    } catch {}
    return undefined;
  }

  function getAccessibleName(el) {
    const aria = el.getAttribute && el.getAttribute("aria-label");
    if (aria && aria.trim()) return aria.trim().slice(0, 80);
    const label = getLabelText(el);
    if (label) return label;
    const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
    if (text) return text.slice(0, 80);
    const placeholder = el.getAttribute && el.getAttribute("placeholder");
    if (placeholder && placeholder.trim()) return placeholder.trim().slice(0, 80);
    return undefined;
  }

  function buildCssPath(el) {
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 5) {
      const tag = cur.tagName.toLowerCase();
      if (cur.id) {
        parts.unshift("#" + CSS.escape(cur.id));
        break;
      }
      let seg = tag;
      const parent = cur.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (siblings.length > 1) {
          seg += ":nth-of-type(" + (siblings.indexOf(cur) + 1) + ")";
        }
      }
      parts.unshift(seg);
      cur = parent;
      depth += 1;
    }
    return parts.join(" > ");
  }

  function buildXpath(el) {
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 5) {
      const tag = cur.tagName.toLowerCase();
      let idx = 1;
      let sib = cur.previousElementSibling;
      while (sib) {
        if (sib.tagName === cur.tagName) idx += 1;
        sib = sib.previousElementSibling;
      }
      parts.unshift(tag + "[" + idx + "]");
      cur = cur.parentElement;
      depth += 1;
    }
    return "//" + parts.join("/");
  }

  function extractSnapshot(rawTarget) {
    if (!rawTarget || rawTarget.nodeType !== 1) return undefined;
    const tag = rawTarget.tagName.toLowerCase();
    const role = getImplicitRole(rawTarget);
    const labelText = getLabelText(rawTarget);
    const accessibleName = getAccessibleName(rawTarget);
    const attrs = {};
    const keep = ["data-testid", "data-test", "data-cy", "aria-label", "name", "type", "placeholder", "id", "href"];
    for (const k of keep) {
      const v = rawTarget.getAttribute && rawTarget.getAttribute(k);
      if (v !== null && v !== undefined && String(v).trim() !== "") {
        attrs[k] = String(v).trim().slice(0, 160);
      }
    }

    const selectors = [];
    const testId = attrs["data-testid"] || attrs["data-test"] || attrs["data-cy"];
    if (testId) {
      const attrName = attrs["data-testid"] ? "data-testid" : attrs["data-test"] ? "data-test" : "data-cy";
      selectors.push({
        kind: "data-testid",
        value: "[" + attrName + '="' + testId.replace(/"/g, '\\\\"') + '"]',
        score: SCORES["data-testid"]
      });
    }
    if (role && accessibleName) {
      selectors.push({
        kind: "role",
        value: "role=" + role + '[name="' + accessibleName.replace(/"/g, '\\\\"') + '"]',
        score: SCORES["role"],
        roleName: role,
        accessibleName
      });
    }
    if (labelText) {
      selectors.push({
        kind: "label",
        value: 'label="' + labelText.replace(/"/g, '\\\\"') + '"',
        score: SCORES["label"]
      });
    }
    if (attrs["placeholder"]) {
      selectors.push({
        kind: "placeholder",
        value: '[placeholder="' + attrs["placeholder"].replace(/"/g, '\\\\"') + '"]',
        score: SCORES["placeholder"]
      });
    }
    if (attrs["id"]) {
      selectors.push({
        kind: "id",
        value: "#" + CSS.escape(attrs["id"]),
        score: SCORES["id"]
      });
    }
    const textPreview = (rawTarget.innerText || rawTarget.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80);
    if (textPreview && (tag === "button" || tag === "a")) {
      selectors.push({
        kind: "text",
        value: 'text="' + textPreview.replace(/"/g, '\\\\"') + '"',
        score: SCORES["text"]
      });
    }
    selectors.push({ kind: "css", value: buildCssPath(rawTarget), score: SCORES["css"] });
    selectors.push({ kind: "xpath", value: buildXpath(rawTarget), score: SCORES["xpath"] });
    selectors.sort((a, b) => b.score - a.score);

    const rect = rawTarget.getBoundingClientRect();
    const inShadowDom = Boolean(rawTarget.getRootNode && rawTarget.getRootNode() instanceof ShadowRoot);

    return {
      tag,
      role,
      accessibleName,
      textPreview: textPreview || undefined,
      attributes: attrs,
      boundingBox: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height)
      },
      inShadowDom,
      selectors
    };
  }

  function pickTarget(ev) {
    const path = ev.composedPath ? ev.composedPath() : [ev.target];
    for (const node of path) {
      if (node && node.nodeType === 1) {
        return node;
      }
    }
    return ev.target;
  }

  function emit(type, ev, inputValue) {
    try {
      if (typeof window.__skillforgeReport !== "function") return;
      const el = pickTarget(ev);
      const element = extractSnapshot(el);
      window.__skillforgeReport({
        type,
        pageUrl: location.href,
        pageTitle: document.title,
        inputValue,
        element
      });
    } catch {}
  }

  window.addEventListener("click", (ev) => {
    emit("click", ev, undefined);
  }, true);

  window.addEventListener("change", (ev) => {
    const el = pickTarget(ev);
    const val = el && typeof el.value === "string" ? el.value : undefined;
    emit("change", ev, val);
  }, true);

  window.addEventListener("submit", (ev) => {
    emit("submit", ev, undefined);
  }, true);
})();`;
