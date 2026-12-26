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

1. **Layer 1 - Local Observable Capture (`.skillpack`) & Mandatory Redaction**
   - Two capture paths: a **zero-build Manifest V3 Chrome Extension (`extension/`)** for real websites, and a Playwright/CDP CLI recorder (`npm run capture`).
   - Captures synchronized visual frames, Shadow-DOM-aware ranked selector chains (`data-testid > role+name > label > placeholder > id > text > css > xpath`), and API/XHR/Fetch traces.
   - Redacts cookies, authorization headers, API keys, JWTs, CSRF tokens, sensitive query params, sensitive JSON fields, and password inputs **locally before anything leaves the machine** (`[REDACTED:<8-hex>]`).
2. **Layer 2 - Direct Nebius Token Factory Compilation**
   - Enforces a `*.nebius.com` hostname guardrail so all inference calls `https://api.tokenfactory.nebius.com/v1` directly (no third-party router or proxy).
   - Uses `chat_template_kwargs: { enable_thinking: false }` for structured JSON extraction, cutting smoke-test completion tokens by 14x (`168 -> 12` tokens).
   - Compiles API-first (`fetch` + `Zod`) wherever an equivalent endpoint is observed, supports `{{param}}` path templates, and blocks fabricated selectors or uncaptured endpoints via `enforceEvidenceBindings()`.
   - Raw video-only inputs are honestly labeled `draft_unbound` until DOM/HAR evidence is attached.
3. **Layer 3 - Independent Read-Back Verification & Tiered Self-Healing**
   - Executes compiled skills with swapped input parameters and independent `GET` read-back assertions before stamping `verified`.
   - Runtime uses **0 VLM calls**; only UI drift escalates through Tier 0 (`$0` static fallback chain) -> Tier 1 (`Lightning` live DOM match) -> Tier 2 (`Super VL` old-vs-new screenshot visual re-grounding).

## Real Verified Benchmarks (Direct Nebius Token Factory)

### Gate 0 - Live API Smoke Test

| Model | Latency | Output Tokens (`enable_thinking: false`) | Est. Cost | Result |
| :--- | :---: | :---: | :---: | :--- |
| `nvidia/Nemotron-3_5-Lightning` | `441 ms` | `14` | `$0.000023` | `{"ok": true, "tier": "lightning"}` |
| `nvidia/Nemotron-3.5-Super-VL` (`image_url`) | `523 ms` | `18` | `$0.000106` | `{"ok": true, "dominantColor": "blue"}` |

### Gate 1 & Gate 2 - End-to-End Verification & Chaos Self-Healing

| Scenario | Capture Type | Swapped-Param Runtime | Runtime LLM Cost | Self-Healing Proof |
| :--- | :--- | :---: | :---: | :--- |
| **OpenStreetMap Search** (`openstreetmap-search`) | Real public to-C site | `938 ms` (`Kyoto hotel`, `Austin coffee`) | **`$0`** | Live public JSON read-back passed (`compile: 4.39s, $0.00247`) |
| **KittenTracker Issues** (`kittentracker-issue`) | Controlled DOM baseline | `14 ms` (2 runs) | **`$0`** | Tier 0 `$0` fallback (`data-testid` -> `role=button`) |
| **OrderDesk Refund** (`orderdesk-refund`) | High visual ambiguity | `6 ms` (2 runs) | **`$0`** | **Tier 2 `Super VL`**: all 4 static selectors broken -> visually re-grounded `button:has-text("Process Refund Now")` (`4.81s, $0.00061`, read-back verified) |

### Gate 3 - Live `Nemotron-3.5-Super-VL` Multimodal Ablation (`text_only` vs `multimodal`)

| Track | Pack / Target | `text_only` (`0` frames) | `multimodal` (with keyframes) | Multimodal Cost |
| :--- | :--- | :---: | :---: | :---: |
| **Track A: Full Compile** | `kittentracker-issue` (clean DOM control) | `6/6` | `6/6` | `$0.0043` |
| **Track A: Full Compile** | `orderdesk-refund` (icon-only ambiguity) | `4/6` (0/2 params) | **`6/6` (2/2 params)** | `$0.0048` |
| **Track B: Icon Only (no HAR)** | `orderdesk-step4-icon` | `0/4` (all `unknown`) | **`4/4` (`refund / ORD-8802 / disputed / green`)** | `$0.0007` |

## Chrome Extension (`extension/`, Manifest V3)

Load locally with zero build step (minimal permissions: `activeTab`, `scripting`, `storage`, `downloads`; no `<all_urls>` host permission):

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select `extension/`.
3. Visit any real website, click the **SkillForge-VL** toolbar icon, press **Start Recording**, perform your workflow, then click **Stop & Export `.skillpack`**.
4. Upload the downloaded `.skillpack.json` in the Workbench **Live Compile Sandbox** tab to compile directly on Nebius Token Factory.

## Local Development & Verification Commands

Requirements: Node.js 22+ and Google Chrome or Microsoft Edge.

```bash
npm install
npm run typecheck
npm test
npm run demo:capture-local    # Local redaction + .skillpack capture check (0 secret leaks)
npm run demo:e2e-local        # Gate 1 swapped-param + Gate 2 Tier-0 + MCP stdio check
npm run build:flagship        # Build KittenTracker + OrderDesk flagship bundles
npm run dev:web               # Run Cloudflare Workers workbench locally (BYOK or .dev.vars)
```

Live Nebius commands (copy `.dev.vars.example` to `.dev.vars` and set `NEBIUS_API_KEY`):

```bash
npm run smoke:nebius          # Gate 0 live API smoke test
npm run build:osm-flagship    # Real public OpenStreetMap capture + compile + live Gate 1
npm run demo:heal-tier2       # Live Tier-2 Super VL visual re-grounding proof
npm run bench:ablation        # Gate 3 Track A + Track B live ablation report
```

## Attribution & License

- OpenStreetMap search flagship data: **Map data © OpenStreetMap contributors** (respects Nominatim usage policy: custom `User-Agent`, `<= 1 req/s`).
- MIT License - see [LICENSE](LICENSE).
