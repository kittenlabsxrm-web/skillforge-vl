(() => {
  if (window.__skillforgeExtNetHookInstalled) return;
  window.__skillforgeExtNetHookInstalled = true;

  const SENSITIVE_KEY_RE =
    /(passw(or)?d|secret|token|api[_-]?key|apikey|authorization|cookie|csrf|xsrf|session[_-]?id|private[_-]?key|client[_-]?secret)/i;
  const SENSITIVE_QUERY_RE =
    /^(token|key|api[_-]?key|apikey|secret|passw(or)?d|access[_-]?token|refresh[_-]?token|session|sid|sig|auth)$/i;

  function shortTag(raw) {
    let h = 2166136261;
    const s = String(raw || "");
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `[REDACTED:${(h >>> 0).toString(16).padStart(8, "0")}]`;
  }

  function redactUrl(rawUrl, counter) {
    try {
      const parsed = new URL(rawUrl, location.href);
      for (const [k, v] of parsed.searchParams.entries()) {
        if (SENSITIVE_QUERY_RE.test(k)) {
          parsed.searchParams.set(k, shortTag(v));
          counter.n += 1;
        }
      }
      return parsed.toString();
    } catch {
      return String(rawUrl || "");
    }
  }

  function redactObj(val, counter, depth = 0) {
    if (depth > 4 || val === null || val === undefined) return val;
    if (typeof val === "string") {
      if (/^Bearer\s+/i.test(val) || /^eyJ[A-Za-z0-9_-]{8,}\./.test(val)) {
        counter.n += 1;
        return shortTag(val);
      }
      return val.length > 200 ? val.slice(0, 200) : val;
    }
    if (typeof val !== "object") return val;
    if (Array.isArray(val)) return val.slice(0, 5).map((item) => redactObj(item, counter, depth + 1));
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (SENSITIVE_KEY_RE.test(k) && v !== null && v !== undefined && v !== "") {
        counter.n += 1;
        out[k] = shortTag(typeof v === "string" ? v : JSON.stringify(v));
      } else {
        out[k] = redactObj(v, counter, depth + 1);
      }
    }
    return out;
  }

  function inferSchema(val, depth = 0) {
    if (depth > 3) return "any";
    if (val === null) return "null";
    if (Array.isArray(val)) return val.length ? [inferSchema(val[0], depth + 1)] : [];
    if (typeof val === "object") {
      const out = {};
      for (const [k, v] of Object.entries(val)) out[k] = inferSchema(v, depth + 1);
      return out;
    }
    if (typeof val === "string" && val.startsWith("[REDACTED:")) return "redacted_string";
    return typeof val;
  }

  const origFetch = window.fetch;
  if (typeof origFetch !== "function") return;

  window.fetch = async function wrappedFetch(...args) {
    const started = Date.now();
    const input = args[0];
    const init = args[1] || {};
    const method = (init.method || (input && input.method) || "GET").toUpperCase();
    const rawUrl = typeof input === "string" ? input : input && input.url ? input.url : "";
    const counter = { n: 0 };
    const cleanUrl = redactUrl(rawUrl, counter);

    let reqBodyRedacted;
    let reqBodySchema;
    if (typeof init.body === "string" && (init.body.trim().startsWith("{") || init.body.trim().startsWith("["))) {
      try {
        reqBodyRedacted = redactObj(JSON.parse(init.body), counter);
        reqBodySchema = inferSchema(reqBodyRedacted);
      } catch {}
    }

    const res = await origFetch.apply(this, args);
    const durationMs = Date.now() - started;

    try {
      const ct = (res.headers.get("content-type") || "").toLowerCase();
      let resBodyRedacted;
      let resBodySchema;
      if (ct.includes("application/json")) {
        const clone = res.clone();
        const data = await clone.json().catch(() => undefined);
        if (data !== undefined) {
          resBodyRedacted = redactObj(data, counter);
          resBodySchema = inferSchema(resBodyRedacted);
        }
      }
      window.postMessage(
        {
          source: "SKILLFORGE_VL_NET",
          payload: {
            timestampIso: new Date().toISOString(),
            method,
            url: cleanUrl,
            status: res.status,
            durationMs,
            resourceType: "fetch",
            requestHeaders: {},
            responseHeaders: { "content-type": ct || "unknown" },
            requestBodyRedacted: reqBodyRedacted,
            requestBodySchema: reqBodySchema,
            responseBodyRedacted: resBodyRedacted,
            responseBodySchema: resBodySchema,
            redactedFieldCount: counter.n,
          },
        },
        "*"
      );
    } catch {}

    return res;
  };
})();
