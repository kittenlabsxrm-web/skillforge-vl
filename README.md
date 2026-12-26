# SkillForge-VL

**Observable Multimodal Skill Compiler** built for the Nebius AI Builder Hackathon.

SkillForge-VL compiles a single human workflow demonstration (`.skillpack`: synchronized visual keyframes, DOM/accessibility selector chains, and locally redacted network traces) into a typed, verifiable, **zero-VLM-at-runtime MCP Server / TypeScript Skill**. Compilation and visual self-healing call **Nebius Token Factory** directly (`nvidia/Nemotron-3.5-Super-VL` and `nvidia/Nemotron-3_5-Lightning`).

## Architecture

```mermaid
flowchart LR
  U[Human Demo on Real Web App] --> L1[Layer 1: Local Capture + Redaction]
  L1 -->|.skillpack: frames + DOM selectors + redacted HAR| L2[Layer 2: Nebius Token Factory]
  L2 --> LT[Nemotron-3_5-Lightning: fast triage]
  L2 --> VL[Nemotron-3.5-Super-VL: 4-way visual/DOM/API alignment]
  VL --> G[enforceEvidenceBindings anti-hallucination gate]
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
2. **Layer 2: Direct Nebius Token Factory Compilation**
   - Enforces a `*.nebius.com` hostname guardrail (blocking userinfo, query strings, and fragments) so all inference calls `https://api.tokenfactory.nebius.com/v1` directly (no third-party router or proxy).
   - Uses `chat_template_kwargs: { enable_thinking: false }` for structured JSON extraction.
   - Compiles API-first (`fetch` + `Zod`) wherever an equivalent endpoint is observed, supports `{{param}}` path templates, and runs `enforceEvidenceBindings()` in **both** the CLI compiler and Cloudflare Worker `/api/compile` (never allowing an LLM to self-stamp `verified`).
   - Raw video-only inputs are honestly labeled `draft_unbound` until DOM/HAR evidence is attached.
3. **Layer 3: Independent Read-Back Verification, Hardened MCP Server & Tiered Self-Healing**
   - Emitted standalone MCP servers enforce origin allowlists, block cloud metadata IPs (`169.254.169.254`) and private ranges by default, set `redirect: "manual"` and `30s` timeouts, strip unsafe headers (`authorization`, `host`, `cookie`, `content-length`), and scope `SKILLFORGE_AUTH_TOKEN` strictly to the matching auth origin.
   - Runtime uses **0 VLM calls**; only UI drift escalates through Tier 0 (`$0` static fallback chain) -> Tier 1 (`Nemotron-3_5-Lightning` live DOM rescue) -> Tier 2 (`Nemotron-3.5-Super-VL` visual re-grounding comparing reference vs live screenshots). Every healing event honestly records `attemptedTiers` and `skippedTiers`.

## 4-Flagship Dual-Track Lineup (to-C & to-B)

SkillForge-VL validates both **consumer public web (to-C)** and **enterprise/R&D workflows (to-B)**:

1. **Real Public to-C (`openstreetmap-search`)**: Captures `Pike Place Market Seattle` on public `nominatim.openstreetmap.org`, compiles live via Nebius `Lightning + Super VL` (`5197 ms`, `$0.003178`), executes the Nebius-compiled URL template (`q`, `polygon_geojson`, `format`), and verifies swapped queries (`Kyoto hotel`, `Austin coffee`) with relevance assertions (`885 ms`, `$0` runtime LLM cost).
2. **Real Public to-B (`hn-algolia-research-search`)**: Captures `vision language model` on public `https://hn.algolia.com/` (Hacker News tech intelligence search), **automatically redacts `8` real query-key fields (`x-algolia-api-key`)**, compiles live via Nebius `Lightning + Super VL` (`6005 ms`, `$0.005958`), and verifies swapped B2B R&D queries (`NVIDIA Nemotron`, `Model Context Protocol`) against the public REST API (`1801 ms`, `$0` runtime LLM cost). Note: OpenAlex `/works` currently displays `"OpenAlex - please use the API"` with no UI search box in headless browsers, so `capture-openalex.ts` targets `hn.algolia.com` directly.
3. **to-B Chaos & Security Lab (`orderdesk-refund`)**: Controlled authenticated ops console with unlabeled green SVG refund vs red void icon buttons. Exercises 11-field local redaction, parameterized `POST /api/orders/{{orderId}}/refund`, live Nebius `Lightning + Super VL` compile (`5365 ms`, `$0.005809`), Track B `0/4 -> 4/4` icon disambiguation, and the full **Tier 0 -> Tier 1 -> Tier 2** visual self-healing cascade (kept local because destructive mutation tests cannot ethically run on third-party production sites).
4. **to-B Control (`kittentracker-issue`)**: Clean semantic `data-testid` local baseline compiled offline for deterministic CI regression testing (`15 ms` Gate 1 replay, `11` redacted fields, Tier-0 `$0` Chaos fallback).

## Verified Benchmarks (Direct Nebius Token Factory)

### Gate 0: Live API Smoke Test

| Model | Latency | Output Tokens (`enable_thinking: false`) | Est. Cost | Result |
| :--- | :---: | :---: | :---: | :--- |
| `nvidia/Nemotron-3_5-Lightning` | `441 ms` | `14` | `$0.000023` | `{"ok": true, "tier": "lightning"}` |
| `nvidia/Nemotron-3.5-Super-VL` (`image_url`) | `523 ms` | `18` | `$0.000106` | `{"ok": true, "dominantColor": "blue"}` |

### Gate 1 & Gate 2: End-to-End Verification & Tiered Self-Healing

| Scenario | Track / Type | Live Compile Telemetry | Swapped-Param Runtime | Runtime LLM Cost | Self-Healing Proof |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **OpenStreetMap Search** (`openstreetmap-search`) | Real public to-C (`0` redacted) | `Lightning` `1115 ms` + `Super VL` `4082 ms` (`$0.003178`) | `885 ms` (`Kyoto hotel`, `Austin coffee`) | **`$0`** | Read-only public site (Chaos DOM tested on OrderDesk) |
| **HN Algolia Search** (`hn-algolia-research-search`) | Real public to-B (`8` redacted) | `Lightning` `1801 ms` + `Super VL` `4204 ms` (`$0.005958`) | `1801 ms` (`NVIDIA Nemotron`, `Model Context Protocol`) | **`$0`** | Read-only public site (Chaos DOM tested on OrderDesk) |
| **OrderDesk Refund** (`orderdesk-refund`) | to-B Chaos & Security Lab (`11` redacted) | `Lightning` `1176 ms` + `Super VL` `4189 ms` (`$0.005809`) | `5 ms` (2 runs, `{{orderId}}`) | **`$0`** | **Full Cascade (`attemptedTiers: [0, 1, 2]`)**: Tier 0 failed -> Tier 1 `Lightning` failed (`763 ms`, `$0.000108`) -> Tier 2 `Super VL` picked green SVG `moved-action-v9` over red decoy (`$0.000718`, cascade `6032 ms`, `GET /api/orders` confirmed `ORD-8802` refunded `$51.25`) |
| **KittenTracker Issues** (`kittentracker-issue`) | to-B Control (`11` redacted) | Offline baseline | `15 ms` (2 runs) | **`$0`** | Tier 0 `$0` fallback (`data-testid` -> `role=button`) |

### Gate 3: Live `Nemotron-3.5-Super-VL` Multimodal Ablation (`text_only` vs `multimodal`)

#### Track A: Full `.skillpack` Compilation (`n=1` pilot; HAR already present)

| Pack | `text_only` (`0` frames) | `multimodal` (with keyframes) | Takeaway |
| :--- | :---: | :---: | :--- |
| `kittentracker-issue` | `6/6` (`2/2` params, `$0.002366`) | `5/6` (`1/2` params, `7` frames, `$0.004324`) | When clean HAR + `data-testid` already exist, text/HAR is cheaper and more deterministic |
| `orderdesk-refund` | `6/6` (`2/2` params, `$0.002221`) | `4/6` (`0/2` params, `8` frames, `$0.004838`) | Confirms SkillForge-VL's design: use HAR for API schema extraction and reserve `Super VL` for visual disambiguation and Tier-2 self-healing |

#### Track B: Unlabeled Icon Disambiguation (No HAR, No Surrounding Rows)

- **Real capture probe (`orderdesk-step4-icon`)**: `text_only` **`0/4`** (all `unknown`, `$0.00014`) vs `multimodal` (`2` frames) **`4/4`** (`refund / ORD-8802 / disputed / green`, `$0.000702`).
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
3. Visit any real website, click the **SkillForge-VL** toolbar icon, press **Start Recording**, perform your workflow, then click **Stop & Export `.skillpack`**.
4. Upload the downloaded `.skillpack.json` in the Workbench **Live Compile Sandbox** tab (`?tab=sandbox`) to compile directly on Nebius Token Factory.

## Local Development & Verification Commands

Requirements: Node.js 22+ and Google Chrome or Microsoft Edge.

```bash
npm install
npm run typecheck
npm test                        # 43 unit & security tests
npm run demo:capture-local      # Local redaction + .skillpack capture check (0 secret leaks)
npm run demo:e2e-local          # Gate 1 swapped-param + Gate 2 Tier-0 + MCP stdio check
npm run dev:web                 # Run Cloudflare Workers workbench locally (BYOK or .dev.vars)
```

Live Nebius commands (copy `.dev.vars.example` to `.dev.vars` and set `NEBIUS_API_KEY`):

```bash
npm run smoke:nebius            # Gate 0 live API smoke test
npm run build:osm-flagship      # Real public OpenStreetMap capture + live Nebius compile + Gate 1
npm run build:openalex-flagship # Real public HN Algolia to-B capture + redaction + live compile + Gate 1
npm run demo:heal-tier2         # Live Tier 0 -> Tier 1 Lightning -> Tier 2 Super VL cascade
npm run build:flagship          # Build OrderDesk (live telemetry if key set) + KittenTracker
npm run bench:ablation          # Gate 3 Track A + Track B + 6-case blind visual stress suite
```

## Attribution & License

- OpenStreetMap search flagship data: **Map data © OpenStreetMap contributors** (respects Nominatim usage policy: custom `User-Agent`, `<= 1 req/s`).
- HN Algolia search flagship data: **Search powered by Hacker News Algolia API**.
- MIT License: see [LICENSE](LICENSE).
