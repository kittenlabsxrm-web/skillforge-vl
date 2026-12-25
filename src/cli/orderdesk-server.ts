import http from "node:http";
import type { AddressInfo } from "node:net";

export const ORDERDESK_SECRET_PASSWORD = "ops-vault-password-882";
export const ORDERDESK_SECRET_COOKIE = "ops_sess_sensitive_9941";
export const ORDERDESK_SECRET_JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJvcHNfbWFuYWdlcl8yIiwicm9sZSI6Im9wc19hZG1pbiJ9.oPsSiGnAtUrEsEcReT442";
export const ORDERDESK_SECRET_API_KEY = "sk-ops-internal-key-xyz987654";

export interface DemoOrder {
  id: string;
  customer: string;
  amount: number;
  status: "settled" | "disputed" | "fraud_hold" | "refunded" | "voided";
  refundAmount?: number;
  refundReason?: string;
}

export function startOrderDeskServer(): Promise<{
  server: http.Server;
  baseUrl: string;
  getOrders: () => DemoOrder[];
}> {
  const orders: DemoOrder[] = [
    { id: "ORD-8801", customer: "Maya Lin", amount: 89.0, status: "settled" },
    { id: "ORD-8802", customer: "Devon Patel", amount: 149.0, status: "disputed" },
    { id: "ORD-8803", customer: "Hannah Brooks", amount: 312.5, status: "fraud_hold" },
  ];

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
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
        justify-content: space-between;
        align-items: center;
        padding: 16px 28px;
        background: #0f172a;
        color: #f8fafc;
      }
      header h1 { margin: 0; font-size: 18px; letter-spacing: -0.02em; }
      header span { font-size: 12px; color: #94a3b8; }
      main { max-width: 980px; margin: 28px auto; padding: 0 20px; }
      .panel {
        background: #ffffff;
        border: 1px solid #e2e8f0;
        border-radius: 12px;
        padding: 20px;
        box-shadow: 0 2px 10px rgba(15, 23, 42, 0.04);
      }
      .hidden { display: none !important; }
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
      #ops-toast { margin-top: 12px; font-size: 13px; font-weight: 600; color: #0369a1; }
    </style>
  </head>
  <body>
    <header>
      <h1>OrderDesk Ops Console</h1>
      <span>Disputes &amp; Refunds Queue</span>
    </header>
    <main>
      <section class="panel" id="ops-login">
        <h2>Operator Sign In</h2>
        <div class="login-row">
          <label>
            Operator Email
            <input id="ops-email" name="email" type="email" value="" placeholder="ops@kittenlabs.dev" />
          </label>
          <label>
            Password
            <input id="ops-password" name="password" type="password" value="" placeholder="Password" />
          </label>
          <button id="ops-login-btn" class="btn-auth" type="button">Sign In</button>
        </div>
      </section>

      <section class="panel hidden" id="ops-console">
        <div style="display:flex; justify-content:space-between; align-items:center;">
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
              <input id="refund-amount" name="amount" type="number" step="0.01" placeholder="42.50" />
            </label>
            <label>
              Refund Reason
              <input id="refund-reason" name="reason" type="text" placeholder="Damaged packaging" />
            </label>
            <button id="confirm-refund-btn" data-testid="refund-confirm" class="primary-confirm" type="button">Confirm</button>
            <button id="cancel-refund-btn" class="secondary-cancel" type="button">Cancel</button>
          </div>
        </div>

        <div id="ops-toast"></div>
      </section>
    </main>

    <script>
      let opsToken = "";
      let activeOrderId = "";

      function renderOrders(items) {
        const tbody = document.getElementById("orders-tbody");
        tbody.innerHTML = "";
        for (const ord of items) {
          const tr = document.createElement("tr");
          if (ord.status === "disputed") tr.className = "row-disputed";
          tr.innerHTML =
            "<td><strong>" + ord.id + "</strong></td>" +
            "<td>" + ord.customer + "</td>" +
            "<td>$" + Number(ord.amount).toFixed(2) + "</td>" +
            "<td><span class='status-pill status-" + ord.status + "'>" + ord.status + "</span></td>" +
            "<td class='actions-cell'>" +
              "<button class='icon-btn icon-refund' data-order='" + ord.id + "' type='button'>" +
                "<svg viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2.2'><path d='M9 14L4 9l5-5'/><path d='M20 20v-7a4 4 0 0 0-4-4H4'/></svg>" +
              "</button>" +
              "<button class='icon-btn icon-void' data-order='" + ord.id + "' type='button'>" +
                "<svg viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2.2'><path d='M3 6h18'/><path d='M8 6V4h8v2'/><path d='M6 6l1 14h10l1-14'/></svg>" +
              "</button>" +
            "</td>";
          tbody.appendChild(tr);
        }

        tbody.querySelectorAll(".icon-refund").forEach((btn) => {
          btn.addEventListener("click", () => {
            activeOrderId = btn.getAttribute("data-order") || "";
            document.getElementById("drawer-heading").textContent = "Issue Refund for " + activeOrderId;
            document.getElementById("refund-drawer").classList.remove("hidden");
          });
        });

        tbody.querySelectorAll(".icon-void").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const id = btn.getAttribute("data-order") || "";
            await fetch("/api/orders/" + id + "/void", {
              method: "POST",
              headers: { Authorization: "Bearer " + opsToken }
            });
            document.getElementById("ops-toast").textContent = "Voided " + id;
            await loadOrders();
          });
        });
      }

      async function loadOrders() {
        const res = await fetch("/api/orders", {
          headers: { Authorization: "Bearer " + opsToken }
        });
        const data = await res.json();
        renderOrders(data.orders);
      }

      document.getElementById("ops-login-btn").addEventListener("click", async () => {
        const email = document.getElementById("ops-email").value;
        const password = document.getElementById("ops-password").value;
        const res = await fetch("/api/ops/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Ops-Token": "${ORDERDESK_SECRET_API_KEY}"
          },
          body: JSON.stringify({ email, password })
        });
        const data = await res.json();
        opsToken = data.access_token;
        document.getElementById("ops-login").classList.add("hidden");
        document.getElementById("ops-console").classList.remove("hidden");
        await loadOrders();
      });

      document.getElementById("confirm-refund-btn").addEventListener("click", async () => {
        const amount = Number(document.getElementById("refund-amount").value || 0);
        const reason = document.getElementById("refund-reason").value || "";
        const res = await fetch("/api/orders/" + activeOrderId + "/refund", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + opsToken
          },
          body: JSON.stringify({ amount, reason })
        });
        const updated = await res.json();
        document.getElementById("ops-toast").textContent =
          "Refunded " + updated.id + " ($" + Number(updated.refundAmount).toFixed(2) + ")";
        document.getElementById("refund-drawer").classList.add("hidden");
        await loadOrders();
      });

      document.getElementById("cancel-refund-btn").addEventListener("click", () => {
        document.getElementById("refund-drawer").classList.add("hidden");
      });
    </script>
  </body>
</html>`;

  const server = http.createServer((req, res) => {
    const url = req.url ?? "/";

    if (req.method === "GET" && url === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (req.method === "POST" && url === "/api/ops/login") {
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": `ops_session=${ORDERDESK_SECRET_COOKIE}; HttpOnly; Path=/`,
        });
        res.end(
          JSON.stringify({
            ok: true,
            access_token: ORDERDESK_SECRET_JWT,
            operator: JSON.parse(body || "{}").email ?? "ops@kittenlabs.dev",
          })
        );
      });
      return;
    }

    if (req.method === "GET" && url === "/api/orders") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ orders }));
      return;
    }

    const refundMatch = url.match(/^\/api\/orders\/([^/]+)\/refund$/);
    if (req.method === "POST" && refundMatch) {
      const id = refundMatch[1];
      let body = "";
      req.on("data", (c) => {
        body += c;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as { amount?: number; reason?: string };
        const ord = orders.find((o) => o.id === id);
        if (!ord) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Order not found" }));
          return;
        }
        ord.status = "refunded";
        ord.refundAmount = Number(parsed.amount ?? 0);
        ord.refundReason = parsed.reason ?? "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(ord));
      });
      return;
    }

    const voidMatch = url.match(/^\/api\/orders\/([^/]+)\/void$/);
    if (req.method === "POST" && voidMatch) {
      const id = voidMatch[1];
      const ord = orders.find((o) => o.id === id);
      if (!ord) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Order not found" }));
        return;
      }
      ord.status = "voided";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(ord));
      return;
    }

    res.writeHead(404);
    res.end("Not Found");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        getOrders: () => orders.map((o) => ({ ...o })),
      });
    });
  });
}
