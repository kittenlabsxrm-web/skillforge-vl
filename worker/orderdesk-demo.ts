export interface DemoOrder {
  id: string;
  customer: string;
  amount: number;
  status: "settled" | "disputed" | "fraud_hold" | "refunded" | "voided";
  refundAmount?: number;
  refundReason?: string;
}

export interface HostedRefundResult {
  ok: boolean;
  status: number;
  order?: DemoOrder;
  persistedOrder?: DemoOrder;
  readbackVerified: boolean;
  error?: string;
}

const INITIAL_DEMO_ORDERS: ReadonlyArray<DemoOrder> = [
  { id: "ORD-8801", customer: "Maya Lin", amount: 89.0, status: "settled" },
  { id: "ORD-8802", customer: "Devon Patel", amount: 149.0, status: "disputed" },
  { id: "ORD-8803", customer: "Hannah Brooks", amount: 312.5, status: "fraud_hold" },
];

const DEMO_API_BASE = "/demo/orderdesk/api";

let orders: DemoOrder[] = INITIAL_DEMO_ORDERS.map((order) => ({ ...order }));

function cloneOrders(): DemoOrder[] {
  return orders.map((order) => ({ ...order }));
}

function resetOrders(): DemoOrder[] {
  orders = INITIAL_DEMO_ORDERS.map((order) => ({ ...order }));
  return cloneOrders();
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function safeReadJsonObject(request: Request): Promise<Record<string, unknown>> {
  const maxBytes = 16_384;
  try {
    const text = await request.text();
    if (!text || text.length > maxBytes) return {};
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

export function executeHostedOrderDeskRefund(params: {
  orderId: string;
  amount: number;
  reason: string;
}): HostedRefundResult {
  const orderId = params.orderId.trim();
  const target = orders.find((o) => o.id === orderId);
  if (!target) {
    return {
      ok: false,
      status: 404,
      readbackVerified: false,
      error: "Order not found",
    };
  }

  const amount =
    Number.isFinite(params.amount) && params.amount > 0
      ? Number(params.amount.toFixed(2))
      : 0;
  const reason = params.reason.trim().slice(0, 120);

  target.status = "refunded";
  target.refundAmount = amount;
  target.refundReason = reason;

  const readback = orders.find((o) => o.id === orderId);
  const readbackVerified = Boolean(
    readback &&
      readback.status === "refunded" &&
      readback.refundAmount === amount &&
      readback.refundReason === reason
  );

  return {
    ok: readbackVerified,
    status: 200,
    order: { ...target },
    persistedOrder: readback ? { ...readback } : undefined,
    readbackVerified,
  };
}

const ORDERDESK_DEMO_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>OrderDesk Ops Console</title>
    <style>
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        background: #f3f5f9;
        color: #0f172a;
      }
      header {
        display: flex;
        flex-wrap: wrap;
        gap: 12px;
        justify-content: space-between;
        align-items: center;
        padding: 16px 28px;
        background: #0f172a;
        color: #f8fafc;
      }
      .brand-group { display: flex; flex-direction: column; gap: 2px; }
      header h1 { margin: 0; font-size: 18px; letter-spacing: -0.02em; }
      header .subtitle { font-size: 12px; color: #94a3b8; }
      .header-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
      .btn-nav {
        display: inline-flex;
        align-items: center;
        padding: 8px 12px;
        border-radius: 7px;
        border: 1px solid #334155;
        background: #1e293b;
        color: #e2e8f0;
        text-decoration: none;
        font-size: 12px;
        font-weight: 600;
      }
      .btn-nav:hover { background: #334155; }
      .btn-chaos {
        padding: 8px 12px;
        border-radius: 7px;
        border: 1px solid #f59e0b;
        background: #78350f;
        color: #fef3c7;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
      }
      .btn-chaos:hover { background: #92400e; }
      .btn-reset {
        padding: 8px 12px;
        border-radius: 7px;
        border: 1px solid #475569;
        background: #0f172a;
        color: #cbd5e1;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
      }
      .btn-reset:hover { background: #1e293b; color: #ffffff; }
      main { max-width: 980px; margin: 28px auto; padding: 0 20px; }
      .chaos-banner {
        margin-bottom: 14px;
        padding: 12px 16px;
        border-radius: 10px;
        border: 1px solid #f59e0b;
        background: #fffbeb;
        color: #92400e;
        font-size: 13px;
        font-weight: 600;
      }
      .panel {
        background: #ffffff;
        border: 1px solid #e2e8f0;
        border-radius: 12px;
        padding: 20px;
        box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
      }
      .hidden { display: none !important; }
      .login-note { margin: 0 0 12px; font-size: 13px; color: #475569; }
      .login-row { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; }
      label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #475569; font-weight: 600; }
      input {
        padding: 9px 12px;
        border: 1px solid #cbd5e1;
        border-radius: 7px;
        font-size: 14px;
        min-width: 220px;
      }
      .btn-auth {
        padding: 10px 18px;
        background: #0f172a;
        color: #fff;
        border: none;
        border-radius: 7px;
        font-weight: 600;
        cursor: pointer;
      }
      table { width: 100%; border-collapse: collapse; margin-top: 12px; }
      th, td { text-align: left; padding: 12px 14px; border-bottom: 1px solid #e2e8f0; font-size: 14px; }
      th { font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: #64748b; background: #f8fafc; }
      tr.row-disputed { background: #fffbeb; }
      .refund-meta { display: block; margin-top: 3px; font-size: 11px; color: #0369a1; }
      .status-pill {
        display: inline-block;
        padding: 3px 9px;
        border-radius: 999px;
        font-size: 12px;
        font-weight: 600;
      }
      .status-settled { background: #dcfce7; color: #166534; }
      .status-disputed { background: #fef3c7; color: #92400e; }
      .status-fraud_hold { background: #fee2e2; color: #991b1b; }
      .status-refunded { background: #e0f2fe; color: #075985; }
      .status-voided { background: #f1f5f9; color: #475569; }
      .actions-cell { display: flex; gap: 8px; }
      .icon-btn {
        width: 36px;
        height: 36px;
        border-radius: 8px;
        border: 1px solid transparent;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
      }
      .icon-btn svg { pointer-events: none; width: 18px; height: 18px; }
      .icon-refund { background: #ecfdf5; border-color: #a7f3d0; color: #047857; }
      .icon-void { background: #fef2f2; border-color: #fecaca; color: #b91c1c; }
      .drawer {
        margin-top: 18px;
        padding: 18px;
        border: 1px solid #a7f3d0;
        border-radius: 10px;
        background: #f0fdf4;
      }
      .drawer h3 { margin: 0 0 10px; font-size: 15px; color: #065f46; }
      .drawer-row { display: flex; flex-wrap: wrap; gap: 12px; align-items: end; }
      .primary-confirm {
        padding: 10px 18px;
        background: #059669;
        color: #ffffff;
        border: none;
        border-radius: 7px;
        font-weight: 600;
        cursor: pointer;
      }
      .secondary-cancel {
        padding: 10px 14px;
        background: #e2e8f0;
        color: #334155;
        border: none;
        border-radius: 7px;
        font-weight: 600;
        cursor: pointer;
      }
      .selector-meta {
        margin-top: 10px;
        font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
        font-size: 11px;
        color: #475569;
      }
      #ops-toast { margin-top: 12px; min-height: 20px; font-size: 13px; font-weight: 600; color: #0369a1; }
    </style>
  </head>
  <body>
    <header>
      <div class="brand-group">
        <h1>OrderDesk Ops Console</h1>
        <span class="subtitle">Hosted Judge Sandbox: Disputes &amp; Refunds Queue</span>
      </div>
      <div class="header-actions">
        <a class="btn-nav" href="/">Back to Workbench</a>
        <button id="chaos-mode-btn" class="btn-chaos" type="button">Break Selectors (Chaos Mode)</button>
        <button id="reset-orders-btn" class="btn-reset" type="button">Reset Demo Orders</button>
      </div>
    </header>
    <main>
      <div id="chaos-banner" class="chaos-banner hidden"></div>

      <section class="panel" id="ops-login">
        <h2 style="margin:0 0 6px; font-size:17px;">Operator Sign In</h2>
        <p class="login-note">Pre-filled hosted sandbox credentials. Click Sign In to inspect the live orders table.</p>
        <div class="login-row">
          <label>
            Operator Email
            <input id="ops-email" name="email" type="email" value="ops@kittenlabs.dev" placeholder="ops@kittenlabs.dev" />
          </label>
          <label>
            Password
            <input id="ops-password" name="password" type="password" value="demo-ops-sandbox" placeholder="Password" />
          </label>
          <button id="ops-login-btn" class="btn-auth" type="button">Sign In</button>
        </div>
      </section>

      <section class="panel hidden" id="ops-console">
        <div style="display:flex; flex-wrap:wrap; gap:8px; justify-content:space-between; align-items:center;">
          <h2 style="margin:0; font-size:17px;">Active Orders</h2>
          <span style="font-size:12px; color:#64748b;">Green arrow = refund, Red trash = void (icon-only controls)</span>
        </div>

        <table>
          <thead>
            <tr>
              <th>Order ID</th>
              <th>Customer</th>
              <th>Total</th>
              <th>Status</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody id="orders-tbody"></tbody>
        </table>

        <div class="drawer hidden" id="refund-drawer">
          <h3 id="drawer-heading">Issue Partial Refund</h3>
          <div class="drawer-row">
            <label>
              Refund Amount (USD)
              <input id="refund-amount" name="amount" type="number" step="0.01" value="64.50" placeholder="64.50" />
            </label>
            <label>
              Refund Reason
              <input id="refund-reason" name="reason" type="text" value="Judge live replay" placeholder="Damaged packaging" />
            </label>
            <button id="confirm-refund-btn" data-testid="refund-confirm" class="primary-confirm" type="button">Confirm</button>
            <button id="cancel-refund-btn" class="secondary-cancel" type="button">Cancel</button>
          </div>
          <div id="selector-meta" class="selector-meta">Active selector: id="confirm-refund-btn" data-testid="refund-confirm" text="Confirm"</div>
        </div>
      </section>

      <div id="ops-toast"></div>
    </main>

    <script>
      const API_BASE = "${DEMO_API_BASE}";
      let opsToken = "";
      let activeOrderId = "ORD-8802";
      let chaosCount = 0;

      const confirmBtn = document.getElementById("confirm-refund-btn");
      const toastEl = document.getElementById("ops-toast");
      const chaosBanner = document.getElementById("chaos-banner");
      const selectorMeta = document.getElementById("selector-meta");

      function showToast(msg) {
        toastEl.textContent = msg;
      }

      function updateSelectorMeta() {
        selectorMeta.textContent =
          'Active selector: id="' + confirmBtn.id +
          '" data-testid="' + (confirmBtn.getAttribute("data-testid") || "") +
          '" text="' + (confirmBtn.textContent || "") + '"';
      }

      function renderOrders(items) {
        const tbody = document.getElementById("orders-tbody");
        tbody.innerHTML = "";

        for (const ord of items) {
          const tr = document.createElement("tr");
          if (ord.status === "disputed") tr.className = "row-disputed";

          const tdId = document.createElement("td");
          const strongId = document.createElement("strong");
          strongId.textContent = ord.id;
          tdId.appendChild(strongId);

          const tdCustomer = document.createElement("td");
          tdCustomer.textContent = ord.customer;

          const tdAmount = document.createElement("td");
          tdAmount.textContent = "$" + Number(ord.amount).toFixed(2);

          const tdStatus = document.createElement("td");
          const pill = document.createElement("span");
          pill.className = "status-pill status-" + ord.status;
          pill.textContent = ord.status;
          tdStatus.appendChild(pill);
          if (ord.status === "refunded" && typeof ord.refundAmount === "number") {
            const meta = document.createElement("span");
            meta.className = "refund-meta";
            meta.textContent =
              "$" + Number(ord.refundAmount).toFixed(2) +
              (ord.refundReason ? " (" + ord.refundReason + ")" : "");
            tdStatus.appendChild(meta);
          }

          const tdActions = document.createElement("td");
          tdActions.className = "actions-cell";

          const refundBtn = document.createElement("button");
          refundBtn.className = "icon-btn icon-refund";
          refundBtn.setAttribute("data-order", ord.id);
          refundBtn.type = "button";
          refundBtn.innerHTML =
            "<svg viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2.2'><path d='M9 14L4 9l5-5'/><path d='M20 20v-7a4 4 0 0 0-4-4H4'/></svg>";
          refundBtn.addEventListener("click", () => {
            activeOrderId = ord.id;
            document.getElementById("drawer-heading").textContent = "Issue Refund for " + activeOrderId;
            document.getElementById("refund-drawer").classList.remove("hidden");
          });

          const voidBtn = document.createElement("button");
          voidBtn.className = "icon-btn icon-void";
          voidBtn.setAttribute("data-order", ord.id);
          voidBtn.type = "button";
          voidBtn.innerHTML =
            "<svg viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2.2'><path d='M3 6h18'/><path d='M8 6V4h8v2'/><path d='M6 6l1 14h10l1-14'/></svg>";
          voidBtn.addEventListener("click", async () => {
            await fetch(API_BASE + "/orders/" + encodeURIComponent(ord.id) + "/void", {
              method: "POST",
              headers: { Authorization: "Bearer " + opsToken }
            });
            showToast("Voided " + ord.id);
            await loadOrders();
          });

          tdActions.appendChild(refundBtn);
          tdActions.appendChild(voidBtn);

          tr.appendChild(tdId);
          tr.appendChild(tdCustomer);
          tr.appendChild(tdAmount);
          tr.appendChild(tdStatus);
          tr.appendChild(tdActions);
          tbody.appendChild(tr);
        }
      }

      async function loadOrders() {
        const res = await fetch(API_BASE + "/orders", {
          headers: { Authorization: "Bearer " + opsToken }
        });
        const data = await res.json();
        renderOrders(Array.isArray(data.orders) ? data.orders : []);
      }

      document.getElementById("ops-login-btn").addEventListener("click", async () => {
        const email = document.getElementById("ops-email").value;
        const password = document.getElementById("ops-password").value;
        const res = await fetch(API_BASE + "/ops/login", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password })
        });
        const data = await res.json();
        opsToken = data.access_token || "";
        document.getElementById("ops-login").classList.add("hidden");
        document.getElementById("ops-console").classList.remove("hidden");
        showToast("Signed in as " + (data.operator || "ops@kittenlabs.dev"));
        await loadOrders();
      });

      confirmBtn.addEventListener("click", async () => {
        const amount = Number(document.getElementById("refund-amount").value || 0);
        const reason = document.getElementById("refund-reason").value || "";
        const res = await fetch(API_BASE + "/orders/" + encodeURIComponent(activeOrderId) + "/refund", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + opsToken
          },
          body: JSON.stringify({ amount, reason })
        });
        const updated = await res.json();
        if (res.ok) {
          showToast(
            "Refunded " + updated.id + " ($" + Number(updated.refundAmount || 0).toFixed(2) + ")"
          );
          document.getElementById("refund-drawer").classList.add("hidden");
          await loadOrders();
        } else {
          showToast("Refund failed: " + (updated.error || res.status));
        }
      });

      document.getElementById("cancel-refund-btn").addEventListener("click", () => {
        document.getElementById("refund-drawer").classList.add("hidden");
      });

      document.getElementById("chaos-mode-btn").addEventListener("click", () => {
        chaosCount += 1;
        const labels = ["Authorize Payout", "Release Credit", "Dispatch Refund", "Execute Adjustment"];
        const nextLabel = labels[(chaosCount - 1) % labels.length];
        const nextId = "chaos-confirm-v" + chaosCount;
        const nextTestId = "mutated-payout-" + chaosCount;

        confirmBtn.id = nextId;
        confirmBtn.setAttribute("data-testid", nextTestId);
        confirmBtn.textContent = nextLabel;

        document.getElementById("ops-console").classList.remove("hidden");
        document.getElementById("refund-drawer").classList.remove("hidden");
        updateSelectorMeta();

        const msg =
          "Chaos Mode #" + chaosCount + " active: mutated confirm button to id='" +
          nextId + "', data-testid='" + nextTestId + "', text='" + nextLabel + "'.";
        chaosBanner.textContent = msg;
        chaosBanner.classList.remove("hidden");
        showToast("Chaos Mode mutated refund confirm selectors live in the DOM.");
      });

      document.getElementById("reset-orders-btn").addEventListener("click", async () => {
        const res = await fetch(API_BASE + "/reset", { method: "POST" });
        const data = await res.json();
        if (Array.isArray(data.orders)) {
          renderOrders(data.orders);
        }
        confirmBtn.id = "confirm-refund-btn";
        confirmBtn.setAttribute("data-testid", "refund-confirm");
        confirmBtn.textContent = "Confirm";
        chaosBanner.classList.add("hidden");
        updateSelectorMeta();
        showToast("Reset demo orders to ORD-8801, ORD-8802 (disputed), ORD-8803.");
      });
    </script>
  </body>
</html>`;

export async function handleOrderDeskDemo(
  request: Request,
  url: URL
): Promise<Response | null> {
  const path = url.pathname;
  if (path !== "/demo/orderdesk" && !path.startsWith("/demo/orderdesk/")) {
    return null;
  }

  if (
    request.method === "GET" &&
    (path === "/demo/orderdesk" || path === "/demo/orderdesk/")
  ) {
    return new Response(ORDERDESK_DEMO_HTML, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  if (request.method === "POST" && path === "/demo/orderdesk/api/ops/login") {
    const body = await safeReadJsonObject(request);
    const operator =
      typeof body["email"] === "string" && body["email"].trim()
        ? body["email"].trim().slice(0, 120)
        : "ops@kittenlabs.dev";
    return jsonResponse({
      ok: true,
      access_token: "demo-hosted-ops-token",
      operator,
    });
  }

  if (request.method === "GET" && path === "/demo/orderdesk/api/orders") {
    return jsonResponse({ orders: cloneOrders() });
  }

  if (request.method === "POST" && path === "/demo/orderdesk/api/reset") {
    return jsonResponse({ ok: true, orders: resetOrders() });
  }

  const refundMatch = path.match(/^\/demo\/orderdesk\/api\/orders\/([^/]+)\/refund$/);
  if (request.method === "POST" && refundMatch) {
    let orderId = "";
    try {
      orderId = decodeURIComponent(refundMatch[1] ?? "");
    } catch {
      return jsonResponse({ error: "Invalid order ID" }, 400);
    }
    const body = await safeReadJsonObject(request);
    const amount = Number(body["amount"] ?? 0);
    const reason = typeof body["reason"] === "string" ? body["reason"] : "";
    const result = executeHostedOrderDeskRefund({ orderId, amount, reason });
    if (!result.ok || !result.order) {
      return jsonResponse({ error: result.error ?? "Order not found" }, result.status);
    }
    return jsonResponse(result.order, 200);
  }

  const voidMatch = path.match(/^\/demo\/orderdesk\/api\/orders\/([^/]+)\/void$/);
  if (request.method === "POST" && voidMatch) {
    let orderId = "";
    try {
      orderId = decodeURIComponent(voidMatch[1] ?? "");
    } catch {
      return jsonResponse({ error: "Invalid order ID" }, 400);
    }
    const ord = orders.find((o) => o.id === orderId);
    if (!ord) {
      return jsonResponse({ error: "Order not found" }, 404);
    }
    ord.status = "voided";
    return jsonResponse({ ...ord }, 200);
  }

  return jsonResponse({ error: "NOT_FOUND", message: "OrderDesk demo route not found." }, 404);
}
