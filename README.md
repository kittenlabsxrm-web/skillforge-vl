# SkillForge-VL

**Observable Multimodal Skill Compiler** built for the Nebius AI Builder Hackathon.

- **Live Workbench & 60s Playground:** https://skillforge.kittenlabs.dev
- **Hosted Interactive Chaos Lab:** https://skillforge.kittenlabs.dev/demo/orderdesk
- **Demo Video (`2:36`, 1080p):** https://youtu.be/MZr8ZFe7r7o
- **Devpost Submission:** https://devpost.com/software/skillforge-vl
- **Privacy Policy:** https://skillforge.kittenlabs.dev/privacy.html

SkillForge-VL compiles a single human workflow demonstration (`.skillpack`: synchronized visual keyframes, DOM/accessibility selector chains, and locally redacted network traces) into a typed, verifiable, **zero-VLM-at-runtime MCP Server / TypeScript Skill**. Compilation and visual self-healing call **Nebius Token Factory** directly (`nvidia/Nemotron-3.5-Super-VL` and `nvidia/Nemotron-3_5-Lightning`).

## Architecture

```mermaid
flowchart LR
  U[Human Demo on Real Web App] --> L1[Layer 1: Local Capture + Redaction]
  L1 -->|.skillpack: frames + DOM selectors + redacted HAR| L2[Layer 2: Nebius Token Factory]
  L2 --> LT[Nemotron-3_5-Lightning: fast triage]
  L2 --> VL[Nemotron-3.5-Super-VL: 4-way visual/DOM/API alignment]
  VL --> G[enforceEvidenceBindings + HAR param reconciliation]
  G --> MCP[Layer 3: Standalone MCP Server + TS Skill]
  MCP -->|0 VLM at runtime| V[Swapped-Param Independent Read-Back]
  V -->|on UI drift| H[Tier 0 static -> Tier 1 Lightning -> Tier 2 Super VL]
```

### Why Observable Compilation?

Pure pixel-only screen recordings tell a vision model *what* a user intended, but hide stable selectors, request schemas, auth flows, and pagination cursors. SkillForge-VL separates evidence from synthesis:

1. **Layer 1: Local Observable Capture (`.skillpack`) & Mandatory Redaction**
   - Two capture paths: a **zero-build Manifest V3 Chrome Extension (`extension/`)** for real websites (Fetch + XHR interception, `Blob` export, origin-scoped messaging), and a Playwright/CDP CLI recorder (`npm run capture`).
   - Captures synchronized visual frames, Shadow-DOM-aware ranked selector chains (`data-testid > role+name > label > placeholder > id > text > css > xpath`), and API/XHR/Fetch traces.
   - Redacts cookies, authorization headers, API keys (`sk-`, `ghp_`, `nvapi-`, `AKIA`, `AIza`, `hf_`, `npm_`, `SG.`, `ATATT`), PEM private keys, JWTs, CSRF tokens, vendor query keys (e.g. `x-algolia-api-key`), URL userinfo/hash fragments, multipart/form-data fields, KV-pair secret arrays, and password/sensitive inputs **locally before anything leaves the machine** (`[REDACTED:<8-hex>]`), with server-side re-redaction on `/api/compile`.
   - Honest disclosure: screenshots capture the visible tab and are not OCR-masked.
2. **Layer 2: Direct Nebius Token Factory Compilation (Hybrid HAR + Vision)**
   - Enforces a `*.nebius.com` hostname guardrail (blocking userinfo, query strings, and fragments) so all inference calls `https://api.tokenfactory.nebius.com/v1` directly (no third-party router or proxy).
   - Uses `chat_template_kwargs: { enable_thinking: false }` for structured JSON extraction.
   - Runs **deterministic HAR parameter reconciliation** inside `enforceEvidenceBindings()` in both the CLI compiler and Cloudflare Worker `/api/compile` so non-redacted request body keys are never dropped by LLM variance (while keeping `[REDACTED:...]` placeholders out of `parameters[]` and never allowing an LLM to self-stamp `verified`).
   - Raw video-only inputs are honestly labeled `draft_unbound` until DOM/HAR evidence is attached.
3. **Layer 3: Independent Read-Back Verification, Hardened MCP Server & Tiered Self-Healing**
   - Emitted standalone MCP servers enforce origin allowlists, block cloud metadata IPs (`169.254.169.254`) and private ranges by default, set `redirect: "manual"` and `30s` timeouts, strip unsafe headers (`authorization`, `host`, `cookie`, `content-length`), and scope `SKILLFORGE_AUTH_TOKEN` strictly to the matching auth origin.
   - Runtime uses **0 VLM calls**; only UI drift escalates through Tier 0 (`$0` static fallback chain) -> Tier 1 (`Nemotron-3_5-Lightning` live DOM rescue) -> Tier 2 (`Nemotron-3.5-Super-VL` visual re-grounding comparing reference vs live screenshots). Every healing event honestly records `attemptedTiers` and `skippedTiers`.

## 60-Second Zero-Friction Judge Experience

No Chrome extension install required to test live:

1. **Live MCP Tool Playground (`$0` Runtime LLM Cost)**: Right inside Tab 1, edit parameters (e.g. `"Tokyo ramen"`, `"NVIDIA Blackwell"`, or a fresh Petstore record ID/name), inspect the exact **JSON-RPC 2.0 `tools/call`** payload, execute live via SSRF-allowlisted `POST /api/replay-live`, and click the returned external URL to verify the live read-back result (`0 VLM calls | $0.000000`).
2. **1-Click Sandbox Presets**: Click **Compile Live in Sandbox** on any flagship (or choose a preset in Tab 2) to load real captured DOM events, redacted network traces, and PNG keyframes directly into the Live Compile Sandbox and run Nebius Token Factory live.
3. **Hosted Interactive Chaos App (`/demo/orderdesk`)**: Open the live OrderDesk Ops Console right from the topbar, click unlabeled green vs red SVG icon buttons, press **Break Selectors (Chaos Mode)** to mutate `id`/`data-testid`/label live in the DOM, and reset orders anytime.

## 5-Flagship Dual-Track Lineup (to-C & to-B Read + Write)

1. **Real Public to-C Read (`openstreetmap-search`)**: Captures `Pike Place Market Seattle` on public `nominatim.openstreetmap.org`, compiles live via Nebius `Lightning + Super VL` (`5197 ms`, `$0.003178`), and verifies swapped queries (`Kyoto hotel`, `Austin coffee`) with relevance assertions (`885 ms`, `$0` runtime LLM cost).
2. **Real Public to-B Write (`swagger-petstore-write`)**: Captures `POST /pet` inside real public Swagger UI (`https://petstore3.swagger.io/`), compiles live via Nebius `Lightning + Super VL` (`4807 ms`, `$0.004800`), then executes **2 live swapped external `POST` writes** (`SkillForge-Verify-Alpha` `id=959596`, `SkillForge-Verify-Beta` `id=959597`) verified by independent external `GET /api/v3/pet/{{id}}` read-backs (`794 ms`, `$0` runtime LLM cost).
3. **Real Public to-B Read + Redaction (`hn-algolia-research-search`)**: Captures `vision language model` on public `https://hn.algolia.com/`, **automatically redacts `8` real query-key fields (`x-algolia-api-key`)**, compiles live via Nebius `Lightning + Super VL` (`6005 ms`, `$0.005958`), and verifies swapped R&D queries (`NVIDIA Nemotron`, `Model Context Protocol`) against the public REST API (`1801 ms`, `$0` runtime LLM cost).
4. **to-B Chaos & Security Lab (`orderdesk-refund`)**: Authenticated ops console (also hosted live at `/demo/orderdesk`) with unlabeled green SVG refund vs red void icons. Exercises 11-field local redaction, parameterized `POST /api/orders/{{orderId}}/refund`, live Nebius compile (`5365 ms`, `$0.005809`), Track B `0/4 -> 4/4` icon disambiguation, and the full **Tier 0 -> Tier 1 -> Tier 2** visual self-healing cascade.
5. **to-B Control (`kittentracker-issue`)**: Clean semantic `data-testid` local baseline compiled offline for deterministic CI regression testing (`15 ms` Gate 1 replay, `11` redacted fields, Tier-0 `$0` Chaos fallback).

## Verified Benchmarks (Direct Nebius Token Factory)

### Gate 0: Live API Smoke Test

| Model | Latency | Output Tokens (`enable_thinking: false`) | Est. Cost | Result |
| :--- | :---: | :---: | :---: | :--- |
| `nvidia/Nemotron-3_5-Lightning` | `441 ms` | `14` | `$0.000023` | `{"ok": true, "tier": "lightning"}` |
| `nvidia/Nemotron-3.5-Super-VL` (`image_url`) | `523 ms` | `18` | `$0.000106` | `{"ok": true, "dominantColor": "blue"}` |

### Gate 1 & Gate 2: End-to-End Verification & Tiered Self-Healing

| Scenario | Track / Type | Live Compile Telemetry | Swapped-Param Runtime | Runtime LLM Cost | Self-Healing Proof |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **OpenStreetMap Search** (`openstreetmap-search`) | Real public to-C Read (`0` redacted) | `Lightning` `1115 ms` + `Super VL` `4082 ms` (`$0.003178`) | `885 ms` (`Kyoto hotel`, `Austin coffee`) | **`$0`** | Read-only public site (Chaos DOM tested on OrderDesk) |
| **Swagger Petstore Write** (`swagger-petstore-write`) | Real public to-B Write (`0` redacted) | `Lightning` `1259 ms` + `Super VL` `3548 ms` (`$0.004800`) | `794 ms` (`id=959596`, `id=959597` external POST+GET) | **`$0`** | Public sandbox UI (Chaos DOM tested on OrderDesk) |
| **HN Algolia Search** (`hn-algolia-research-search`) | Real public to-B Read (`8` redacted) | `Lightning` `1801 ms` + `Super VL` `4204 ms` (`$0.005958`) | `1801 ms` (`NVIDIA Nemotron`, `Model Context Protocol`) | **`$0`** | Read-only public site (Chaos DOM tested on OrderDesk) |
| **OrderDesk Refund** (`orderdesk-refund`) | to-B Chaos & Security Lab (`11` redacted) | `Lightning` `1176 ms` + `Super VL` `4189 ms` (`$0.005809`) | `5 ms` (2 runs, `{{orderId}}`) | **`$0`** | **Full Cascade (`attemptedTiers: [0, 1, 2]`)**: Tier 0 failed -> Tier 1 `Lightning` failed (`763 ms`, `$0.000108`) -> Tier 2 `Super VL` picked green SVG `moved-action-v9` over red decoy (`$0.000718`, cascade `6032 ms`, `GET /api/orders` confirmed `ORD-8802` refunded `$51.25`) |
| **KittenTracker Issues** (`kittentracker-issue`) | to-B Control (`11` redacted) | Offline baseline | `15 ms` (2 runs) | **`$0`** | Tier 0 `$0` fallback (`data-testid` -> `role=button`) |

### Gate 3: Live `Nemotron-3.5-Super-VL` Multimodal Ablation (`text_only` vs `multimodal`)

#### Track A: Hybrid `.skillpack` Compilation (Deterministic HAR Reconciliation)

| Pack | `text_only` (`0` frames) | `multimodal` (with keyframes) | Takeaway |
| :--- | :---: | :---: | :--- |
| `kittentracker-issue` | **`6/6`** (`2/2` params, `2640 ms`, `$0.001777`) | **`6/6`** (`2/2` params, `7` frames, `3882 ms`, `$0.004324`) | Hybrid HAR parameter reconciliation removes LLM param-drop variance cleanly |
| `orderdesk-refund` | **`6/6`** (`2/2` params, `1737 ms`, `$0.001694`) | **`6/6`** (`2/2` params, `8` frames, `3883 ms`, `$0.004844`) | API schema stays 100% deterministic; vision budget focuses on ambiguous controls and Tier-2 self-healing |

#### Track B: Unlabeled Icon Disambiguation (No HAR, No Surrounding Rows)

- **Real capture probe (`orderdesk-step4-icon`)**: `text_only` **`0/4`** (all `unknown`, `$0.00014`) vs `multimodal` (`2` frames) **`4/4`** (`refund / ORD-8802 / disputed / green`, `886 ms`, `$0.000702`).
- **6-Case Blind Visual Stress Suite** (standard green refund, **color-swapped blue refund**, red void, **4-icon amber flag toolbar**, **reordered table columns**, and **missing-evidence refusal**):

| Mode | Exact Task Success | Field Accuracy | False Action Rate | Correct Refusal Rate |
| :--- | :---: | :---: | :---: | :---: |
| `text_only` (`0` frames) | **`0%` (`0/6`)** | **`33%` (`8/24`)** | `0%` | `100%` (`1/1`) |
| **`multimodal` (`1` frame)** | **`83%` (`5/6`)** | **`96%` (`23/24`)** | **`0%`** | **`100%` (`1/1`)** |

*On all 5 non-refusal visual tasks (including color-swap, 4-icon toolbar, and reordered columns), `multimodal` scored **`5/5` (`4/4` on every case)** while `text_only` scored `1/4` on every case (order ID from `data-order` only). On the isolated missing-evidence case (`blind-6`), both modes abstained across `action/orderId/rowStatus` and also returned `unknown` for `iconColor` (`3/4` vs expected `gray`), yielding `0%` false actions and `100%` safe refusal.*

Raw machine-readable reports are committed under `public/flagships/ablation-report.json`, `public/flagships/tier2-heal-report.json`, and each flagship `bundle.json`.

## Chrome Extension (`extension/`, Manifest V3)

Load locally with zero build step (minimal permissions: `activeTab`, `scripting`, `storage`, `downloads`; no `<all_urls>` host permission):

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `extension/`.
3. Visit any real website (or `/demo/orderdesk`), click the **SkillForge-VL** toolbar icon, press **Start Recording**, perform your workflow, then click **Stop & Export `.skillpack`**.
4. Upload the downloaded `.skillpack.json` in the Workbench **Live Compile Sandbox** tab (`?tab=sandbox`) to compile directly on Nebius Token Factory.

## Local Development & Verification Commands

Requirements: Node.js 22+ and Google Chrome or Microsoft Edge.

```bash
npm install
npm run typecheck
npm test                        # 48 unit, security, replay & Chaos demo tests
npm run demo:capture-local      # Local redaction + .skillpack capture check (0 secret leaks)
npm run demo:e2e-local          # Gate 1 swapped-param + Gate 2 Tier-0 + MCP stdio check
npm run dev:web                 # Run Cloudflare Workers workbench + /demo/orderdesk locally
```

Live Nebius commands (copy `.dev.vars.example` to `.dev.vars` and set `NEBIUS_API_KEY`):

```bash
npm run smoke:nebius            # Gate 0 live API smoke test
npm run build:osm-flagship      # Real public OpenStreetMap capture + live Nebius compile + Gate 1
npm run build:petstore-flagship # Real public Swagger Petstore POST write + external GET read-back
npm run build:openalex-flagship # Real public HN Algolia to-B capture + redaction + live compile + Gate 1
npm run demo:heal-tier2         # Live Tier 0 -> Tier 1 Lightning -> Tier 2 Super VL cascade
npm run build:flagship          # Build OrderDesk (live telemetry if key set) + KittenTracker
npm run bench:ablation          # Gate 3 Track A (hybrid 6/6) + Track B + 6-case blind suite
```

## Attribution & License

- OpenStreetMap search flagship data: **Map data © OpenStreetMap contributors** (respects Nominatim usage policy: custom `User-Agent`, `<= 1 req/s`).
- Swagger Petstore write flagship: **Public OpenAPI 3.0 Sandbox (Swagger Petstore v3)**.
- HN Algolia search flagship data: **Search powered by Hacker News Algolia API**.
- MIT License: see [LICENSE](LICENSE).
