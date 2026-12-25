# SkillForge-VL

**Observable Multimodal Skill Compiler** built for the Nebius AI Builder Hackathon.

SkillForge-VL compiles a single human workflow demonstration (`.skillpack`: synchronized visual keyframes, DOM/accessibility selector chains, and locally redacted network traces) plus official API documentation into a typed, verifiable MCP Server / TypeScript Skill. Runtime inference calls **Nebius Token Factory** directly (featuring `NVIDIA Nemotron 3.5 Super VL` and `Nemotron 3.5 Lightning`).

## Why Observable Compilation?

Pure pixel-only screen recordings tell a vision model *what* a user intended, but hide stable selectors, request schemas, auth flows, pagination cursors, and idempotency rules. SkillForge-VL separates evidence from synthesis:

1. **Layer 1 - Local Observable Capture (`.skillpack`) & Mandatory Redaction**
   - Captures synchronized before/after PNG frames (`1280x720`), Shadow-DOM-aware ranked selector chains (`data-testid > role+name > label > placeholder > id > text > css > xpath`), and API/XHR/Fetch network traces.
   - Redacts cookies, authorization headers, API keys, JWTs, CSRF tokens, sensitive query params, sensitive JSON fields, and password inputs **locally on the user's machine** using deterministic short SHA-256 placeholders (`[REDACTED:<8-hex>]`) so correlation stays intact while raw secrets never touch disk or leave the machine.
2. **Layer 2 - Nebius Token Factory Compilation (Direct API)**
   - Uses `Nemotron 3.5 Lightning` for fast noise filtering and step normalization.
   - Uses `NVIDIA Nemotron 3.5 Super VL` directly via `https://api.tokenfactory.nebius.com/v1` to align visual frames, real DOM selector chains, redacted network schemas, and API specs into a strict **Typed Workflow IR**.
   - Steps missing real bindings or independent read-back assertions cannot be stamped `Verified`.
3. **Layer 3 - Deterministic Verification & Tiered Self-Healing (Zero VLM at Runtime)**
   - Executes compiled skills with swapped input parameters and independent read-back assertions.
   - Escalates only on drift: deterministic fallback selector chain -> `Lightning` hint matching -> low-frequency `Super VL` visual re-grounding.

## `.skillpack` Layout

```text
my-workflow.skillpack/
  manifest.json         # Pack metadata, capture counts, redaction summary
  interactions.jsonl    # Ranked DOM/A11y selector chains + frame references
  network.jsonl         # Redacted API/XHR/Fetch/Document traces + compact schemas
  frames/
    step-001-before.png
    step-001-after.png
```

## Quickstart

Requirements: Node.js 22+ and a local Google Chrome or Microsoft Edge installation.

```bash
npm install
npm run typecheck
npm test
```

### Run the Self-Contained Local Capture Verification

Spins up a local test app (`KittenTracker`), drives a real login + create-issue workflow in headless Chrome, writes `.skillpacks/demo-kittentracker`, validates the pack with Zod, and scans every JSON/JSONL file to verify zero plaintext secrets leaked:

```bash
npm run demo:capture-local
```

### Record Your Own Workflow (Interactive)

```bash
npm run capture -- --url https://example.com --out .skillpacks/my-flow
```

Perform your workflow in the opened browser window, then press `Enter` in the terminal to save the redacted `.skillpack`.

### Build Flagship Replay Assets & Run the Local Web Workbench

Generate the real headless-Chrome flagship `.skillpack` timeline, Gate 1 swapped-parameter proof, and Gate 2 Chaos DOM self-healing proof into `public/flagships/kittentracker-issue/`:

```bash
npm run build:flagship
```

Run the Cloudflare Workers workbench locally (copy `.dev.vars.example` to `.dev.vars` to enable live server-side Nebius compilation, or supply a BYOK key directly in the browser UI):

```bash
npm run dev:web
```

### Run Local Gate 1 + Gate 2 + MCP Stdio Verification

```bash
npm run demo:e2e-local
```

### Gate 0: Direct Nebius Token Factory Smoke Test

Set `NEBIUS_API_KEY` in your environment and run:

```bash
npm run smoke:nebius
```

The client enforces a `*.nebius.com` hostname check so traffic always calls Nebius Token Factory directly without third-party routers or proxies.

## License

MIT - see [LICENSE](LICENSE).
