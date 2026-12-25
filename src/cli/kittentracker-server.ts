import http from "node:http";
import type { AddressInfo } from "node:net";

export const DEMO_SECRET_PASSWORD = "super-secret-password-999";
export const DEMO_SECRET_COOKIE_VALUE = "sess_ultra_sensitive_cookie_777";
export const DEMO_SECRET_JWT =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzQya2l0dGVuIiwicm9sZSI6ImFkbWluIn0.sIgNaTuReSeCrEtVaLuE999";
export const DEMO_SECRET_API_KEY = "sk-live-secret-token-abcdef123456";

export interface DemoIssue {
  id: string;
  title: string;
  priority: string;
}

export function startKittenTrackerServer(): Promise<{
  server: http.Server;
  baseUrl: string;
  getIssues: () => DemoIssue[];
}> {
  const issues: DemoIssue[] = [{ id: "ISS-1", title: "Seeded sample issue", priority: "low" }];

  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>KittenTracker Demo App</title>
    <style>
      body { font-family: system-ui, sans-serif; max-width: 720px; margin: 40px auto; padding: 0 20px; color: #1f2937; }
      section { border: 1px solid #d1d5db; border-radius: 10px; padding: 16px; margin-bottom: 16px; }
      input, select, button { font-size: 14px; padding: 8px 12px; margin: 6px 6px 6px 0; }
      button { background: #111827; color: #fff; border: none; border-radius: 6px; cursor: pointer; }
      .hidden { display: none; }
      #status { font-weight: 600; color: #059669; margin-top: 8px; }
    </style>
  </head>
  <body>
    <h1>KittenTracker</h1>
    <section id="login-card">
      <h2>Sign In</h2>
      <label for="email-input">Email</label>
      <input id="email-input" name="email" type="email" data-testid="login-email" placeholder="you@example.com" />
      <label for="password-input">Password</label>
      <input id="password-input" name="password" type="password" data-testid="login-password" placeholder="Password" />
      <button id="login-btn" data-testid="login-submit" type="button">Sign In</button>
    </section>

    <section id="issue-card" class="hidden">
      <h2>Create Issue</h2>
      <label for="title-input">Title</label>
      <input id="title-input" name="title" type="text" data-testid="issue-title" placeholder="Describe the issue" />
      <label for="priority-select">Priority</label>
      <select id="priority-select" name="priority" data-testid="issue-priority">
        <option value="low">Low</option>
        <option value="high">High</option>
      </select>
      <button id="create-btn" data-testid="issue-submit" type="button">Create Issue</button>
      <div id="status"></div>
      <ul id="issue-list"></ul>
    </section>

    <script>
      let authToken = "";
      document.getElementById("login-btn").addEventListener("click", async () => {
        const email = document.getElementById("email-input").value;
        const password = document.getElementById("password-input").value;
        const res = await fetch("/api/login", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Api-Key": "${DEMO_SECRET_API_KEY}" },
          body: JSON.stringify({ email, password })
        });
        const data = await res.json();
        authToken = data.access_token;
        document.getElementById("login-card").classList.add("hidden");
        document.getElementById("issue-card").classList.remove("hidden");
        await refreshIssues();
      });

      async function refreshIssues() {
        const res = await fetch("/api/issues", {
          headers: { Authorization: "Bearer " + authToken }
        });
        const data = await res.json();
        const ul = document.getElementById("issue-list");
        ul.innerHTML = "";
        for (const item of data.items) {
          const li = document.createElement("li");
          li.textContent = item.id + ": " + item.title + " (" + item.priority + ")";
          ul.appendChild(li);
        }
      }

      document.getElementById("create-btn").addEventListener("click", async () => {
        const title = document.getElementById("title-input").value;
        const priority = document.getElementById("priority-select").value;
        const res = await fetch("/api/issues", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + authToken
          },
          body: JSON.stringify({ title, priority })
        });
        const created = await res.json();
        document.getElementById("status").textContent = "Created " + created.id;
        await refreshIssues();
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

    if (req.method === "POST" && url === "/api/login") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Set-Cookie": `session_secret=${DEMO_SECRET_COOKIE_VALUE}; HttpOnly; Path=/`,
        });
        res.end(
          JSON.stringify({
            ok: true,
            access_token: DEMO_SECRET_JWT,
            user: { email: JSON.parse(body || "{}").email ?? "demo@example.com" },
          })
        );
      });
      return;
    }

    if (req.method === "GET" && url === "/api/issues") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ items: issues }));
      return;
    }

    if (req.method === "POST" && url === "/api/issues") {
      let body = "";
      req.on("data", (chunk) => {
        body += chunk;
      });
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}") as { title?: string; priority?: string };
        const created: DemoIssue = {
          id: `ISS-${issues.length + 1}`,
          title: parsed.title ?? "Untitled",
          priority: parsed.priority ?? "low",
        };
        issues.push(created);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify(created));
      });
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
        getIssues: () => [...issues],
      });
    });
  });
}
