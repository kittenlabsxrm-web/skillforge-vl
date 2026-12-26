(() => {
  if (window.__skillforgeExtNetHookInstalled) {
    window.__skillforgeExtNetActive = true;
    return;
  }
  window.__skillforgeExtNetHookInstalled = true;
  window.__skillforgeExtNetActive = true;

  const MAX_BODY_BYTES = 512000;
  const MAX_REDACT_DEPTH = 16;
  const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

  const SENSITIVE_KEY_RE =
    /(passw(or)?d|secret|token|api[_-]?key|apikey|authorization|cookie|csrf|xsrf|session[_-]?id|private[_-]?key|client[_-]?secret|credit[_-]?card|cvv|ssn|bank[_-]?account|iban|otp|pin|credential)/i;
  const SENSITIVE_QUERY_RE =
    /^(token|key|api[_-]?key|apikey|secret|passw(or)?d|access[_-]?token|refresh[_-]?token|id[_-]?token|session|sid|sig|signature|auth|credential|client[_-]?secret|oauth[_-]?token|csrf[_-]?token|jwt|code)$/i;
  const AUTH_HEADER_VALUE_RE = /\b(?:Bearer|Basic|Token|ApiKey)\s+\S+/i;
  const TOKEN_VALUE_RE =
    /eyJ[A-Za-z0-9_-]{8,}\.|\b(?:sk-|ghp_|nvapi-|AKIA|AIza|tvly-|xox[baprs]-)[A-Za-z0-9_-]+/;

  function targetOrigin() {
    return location.origin && location.origin !== "null" ? location.origin : "*";
  }

  window.addEventListener("message", (ev) => {
    if (ev.source !== window || !ev.data) return;
    if (ev.data.source === "SKILLFORGE_VL_NET_STOP") {
      window.__skillforgeExtNetActive = false;
    } else if (ev.data.source === "SKILLFORGE_VL_NET_START") {
      window.__skillforgeExtNetActive = true;
    }
  });

  function shortTag(raw) {
    let h = 2166136261;
    const s = String(raw || "");
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `[REDACTED:${(h >>> 0).toString(16).padStart(8, "0")}]`;
  }

  function isSensitiveString(val) {
    return AUTH_HEADER_VALUE_RE.test(val) || TOKEN_VALUE_RE.test(val);
  }

  function redactUrl(rawUrl, counter) {
    try {
      const parsed = new URL(rawUrl, location.href);
      if (parsed.username) {
        parsed.username = shortTag(parsed.username);
        counter.n += 1;
      }
      if (parsed.password) {
        parsed.password = shortTag(parsed.password);
        counter.n += 1;
      }
      if (parsed.hash) {
        parsed.hash = shortTag(parsed.hash.slice(1));
        counter.n += 1;
      }
      for (const [k, v] of parsed.searchParams.entries()) {
        if (SENSITIVE_QUERY_RE.test(k) || isSensitiveString(v)) {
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
    if (val === null || val === undefined) return val;
    if (depth > MAX_REDACT_DEPTH) return "[TRUNCATED]";
    if (typeof val === "string") {
      if (isSensitiveString(val)) {
        counter.n += 1;
        return shortTag(val);
      }
      return val.length > 200 ? val.slice(0, 200) : val;
    }
    if (typeof val !== "object") return val;
    if (Array.isArray(val)) return val.slice(0, 5).map((item) => redactObj(item, counter, depth + 1));
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (UNSAFE_KEYS.has(k)) continue;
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
      for (const [k, v] of Object.entries(val)) {
        if (UNSAFE_KEYS.has(k)) continue;
        out[k] = inferSchema(v, depth + 1);
      }
      return out;
    }
    if (typeof val === "string" && val.startsWith("[REDACTED:")) return "redacted_string";
    return typeof val;
  }

  function isWithinContentLength(clHeader) {
    if (clHeader === null || clHeader === undefined || clHeader === "") return true;
    const n = Number(clHeader);
    return !Number.isFinite(n) || n <= MAX_BODY_BYTES;
  }

  function parseJsonBody(rawBody, counter) {
    if (typeof rawBody !== "string" || rawBody.length > MAX_BODY_BYTES) return {};
    const trimmed = rawBody.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return {};
    try {
      const bodyRedacted = redactObj(JSON.parse(trimmed), counter);
      return {
        bodyRedacted,
        bodySchema: inferSchema(bodyRedacted),
      };
    } catch {
      return {};
    }
  }

  function emitNetwork(payload) {
    if (!window.__skillforgeExtNetActive) return;
    window.postMessage(
      {
        source: "SKILLFORGE_VL_NET",
        payload,
      },
      targetOrigin()
    );
  }

  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = async function wrappedFetch(...args) {
      if (!window.__skillforgeExtNetActive) {
        return origFetch.apply(this, args);
      }
      const started = Date.now();
      const input = args[0];
      const init = args[1] || {};
      const method = (init.method || (input && input.method) || "GET").toUpperCase();
      const rawUrl = typeof input === "string" ? input : input && input.url ? input.url : "";
      const counter = { n: 0 };
      const cleanUrl = redactUrl(rawUrl, counter);
      const reqParsed = parseJsonBody(init.body, counter);

      const res = await origFetch.apply(this, args);
      const durationMs = Date.now() - started;

      try {
        const ct = (res.headers.get("content-type") || "").toLowerCase();
        const clHeader = res.headers.get("content-length");
        let resBodyRedacted;
        let resBodySchema;
        if (/json/i.test(ct) && isWithinContentLength(clHeader)) {
          const clone = res.clone();
          const data = await clone.json().catch(() => undefined);
          if (data !== undefined) {
            resBodyRedacted = redactObj(data, counter);
            resBodySchema = inferSchema(resBodyRedacted);
          }
        }
        emitNetwork({
          timestampIso: new Date().toISOString(),
          method,
          url: cleanUrl,
          status: res.status,
          durationMs,
          resourceType: "fetch",
          requestHeaders: {},
          responseHeaders: { "content-type": ct || "unknown" },
          requestBodyRedacted: reqParsed.bodyRedacted,
          requestBodySchema: reqParsed.bodySchema,
          responseBodyRedacted: resBodyRedacted,
          responseBodySchema: resBodySchema,
          redactedFieldCount: counter.n,
        });
      } catch {}

      return res;
    };
  }

  if (typeof XMLHttpRequest === "function" && XMLHttpRequest.prototype) {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    const xhrMeta = new WeakMap();

    if (typeof origOpen === "function" && typeof origSend === "function") {
      XMLHttpRequest.prototype.open = function wrappedOpen(method, url, ...rest) {
        xhrMeta.set(this, {
          method: String(method || "GET").toUpperCase(),
          url: String(url || ""),
        });
        return origOpen.call(this, method, url, ...rest);
      };

      XMLHttpRequest.prototype.send = function wrappedSend(body) {
        if (!window.__skillforgeExtNetActive) {
          return origSend.call(this, body);
        }
        const meta = xhrMeta.get(this);
        if (meta) {
          const started = Date.now();
          const counter = { n: 0 };
          const cleanUrl = redactUrl(meta.url, counter);
          const reqParsed = parseJsonBody(body, counter);

          this.addEventListener(
            "loadend",
            () => {
              if (!window.__skillforgeExtNetActive) return;
              try {
                const ct = (this.getResponseHeader("content-type") || "").toLowerCase();
                const clHeader = this.getResponseHeader("content-length");
                let resBodyRedacted;
                let resBodySchema;
                if (/json/i.test(ct) && isWithinContentLength(clHeader)) {
                  let data;
                  if (this.responseType === "json" && this.response !== null && this.response !== undefined) {
                    data = this.response;
                  } else if (
                    (this.responseType === "" || this.responseType === "text") &&
                    typeof this.responseText === "string" &&
                    this.responseText.length <= MAX_BODY_BYTES
                  ) {
                    data = JSON.parse(this.responseText);
                  }
                  if (data !== undefined) {
                    resBodyRedacted = redactObj(data, counter);
                    resBodySchema = inferSchema(resBodyRedacted);
                  }
                }
                emitNetwork({
                  timestampIso: new Date().toISOString(),
                  method: meta.method,
                  url: cleanUrl,
                  status: this.status,
                  durationMs: Date.now() - started,
                  resourceType: "xhr",
                  requestHeaders: {},
                  responseHeaders: { "content-type": ct || "unknown" },
                  requestBodyRedacted: reqParsed.bodyRedacted,
                  requestBodySchema: reqParsed.bodySchema,
                  responseBodyRedacted: resBodyRedacted,
                  responseBodySchema: resBodySchema,
                  redactedFieldCount: counter.n,
                });
              } catch {}
            },
            { once: true }
          );
        }
        return origSend.call(this, body);
      };
    }
  }
})();
