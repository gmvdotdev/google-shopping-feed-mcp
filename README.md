# GMV Google Shopping & Merchant Center Feed MCP Server (Offline)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/gmvdotdev/google-shopping-feed-mcp/blob/main/LICENSE)
[![Network: Zero / Offline](https://img.shields.io/badge/Network-100%25_Offline-10B981.svg)](#offline--security-guarantees)
[![Node.js >= 20](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![MCP: stdio](https://img.shields.io/badge/MCP-Stdio_Local_Server-111827.svg)](#quick-start)

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-gmvdotdev-google-shopping-feed-mcp-dc2994c9/badge.svg)](https://www.tensorblock.co/mcp/servers/github-gmvdotdev-google-shopping-feed-mcp-dc2994c9)

A **100% local, offline, zero-network** MIT-licensed [Model Context Protocol (MCP)](https://modelcontextprotocol.io/) server (`@gmvdotdev/google-shopping-feed-mcp`) implementing **6 deterministic Google Shopping & Google Merchant Center (GMC) feed QA, GS1 barcode, title optimization, disapproval diagnostics, variant matrix, and BigInt integer-cent tROAS/Max-CPC tools** — built with the official `@modelcontextprotocol/sdk` and `zod` over `StdioServerTransport`.

- **Deterministic GMC validation & exact integer-cent math:** Zero LLM guesswork, zero IEEE-754 float drift (`BigInt` cents & basis points), zero XXE entity expansion, and $O(n)$ ReDoS-safe CSV/TSV/RSS/Atom XML parsers.
- **100% offline & zero API keys:** Zero `fetch()`, zero `http`/`https`/`net`/`tls`/`dgram`/`child_process` imports anywhere in `src/` or `bin/` — verified with `docker run --rm -i --network=none`.
- **Dual output contract:** Every tool declares complete MCP annotations (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false`) and returns both concise human-readable `content` text and machine-readable `structuredContent` JSON (plus structured `{ isError: true }` on domain/input errors).

[Verified Listing & Tool Traces (`gmv.dev/tools/gmv-google-shopping-feed-mcp`)](https://gmv.dev/tools/gmv-google-shopping-feed-mcp) · [Free Browser Shopping Feed QA (`gmv.dev/free-tools/shopping-feed-qa`)](https://gmv.dev/free-tools/shopping-feed-qa) · [All GMV MCPs (`gmv.dev/mcps`)](https://gmv.dev/mcps) · [Hosted Catalog MCP (`gmv.dev/mcp`)](https://gmv.dev/mcp)

---

## Tools (6 Local, Offline, Read-Only)

| Tool | Purpose | Key Inputs | Key Outputs |
| --- | --- | --- | --- |
| **`audit_merchant_feed_file`** | Validates CSV, TSV, or GMC RSS/Atom XML product feeds (`<= 5 MB`, `<= 10,000` items) against Google Merchant Center specs: mandatory core attributes (`id`, `title`, `description`, `link`, `image_link`, `availability`, `price`), identifier rules (`brand` + `gtin`/`mpn` or `identifier_exists=no`), strict ISO-4217 price format (`"29.99 USD"`), allowed `availability` enums (`in_stock`/`out_of_stock`/`preorder`/`backorder`), HTTPS URLs, title/description caps, duplicate `id`s, and GS1 GTIN check-digit validation. | `feedText`, `format` (`"auto"` \| `"csv"` \| `"tsv"` \| `"xml"`), `expectedCurrency`, `maxSampleIssues` | `readinessScore` (0–100), `grade`, `status`, `summary` (pass/error/warning & GTIN counts), `topActionableFixes[]`, `ruleBreakdown[]` |
| **`verify_gtin_barcodes`** | Pure deterministic GS1 Modulo-10 check-digit verifier for batches (`<= 5,000`) of `GTIN-8` (EAN-8), `GTIN-12` (UPC-A), `GTIN-13` (EAN-13), `GTIN-14` (ITF-14), and `ISBN-13`. Computes exact `expectedCheckDigit` & `correctedGtin`, detects Excel leading-zero truncation (e.g., 11-digit UPC missing leading `0`), and flags GMC-rejected restricted/in-store prefixes (`02`, `04`, `20`–`29`). | `barcodes[]` | `summary` (valid/invalid/check-digit/restricted/truncation counts), per-code `results[]` with `correctedGtin` & `excelLeadingZeroHint` |
| **`optimize_shopping_title`** | Deterministic Google Shopping & Performance Max title grader (`0–100`) and vertical-aware rewrite generator (`apparel`, `electronics`, `beauty_health`, `home_garden`, `consumables`, `general`). Checks the 150-char hard cap, 70-char mobile SERP window, attribute order, and flags GMC editorial policy violations (promotional text, ALL CAPS, `!`, gimmick Unicode, keyword stuffing). | `title`, `vertical`, `brand`, `productType`, `attributes` | `score` (0–100), `grade`, `compliant`, `metrics`, `findings[]`, 2–3 compliant `optimizedVariants[]` with char counts |
| **`diagnose_gmc_disapprovals`** | Deterministic GMC disapproval & account suspension root-cause mapper supporting 12 canonical codes (`price_mismatch`, `availability_mismatch`, `missing_shipping`, `promotional_overlay_on_image`, `invalid_gtin`, `missing_apparel_attributes`, `landing_page_error`, `misrepresentation`, `healthcare_claims`, `adult_content`, `low_image_resolution`, `shipping_weight_mismatch`) and fuzzy notification strings. | `issues[]` or `issue` | `overallRiskLevel`, `prioritizedActionOrder[]`, `diagnoses[]` with `severity`, `rootCauses[]`, `feedFixes[]`, `schemaJsonLdFixes[]`, `verificationChecklist[]` |
| **`audit_variant_attribute_matrix`** | Audits multi-variant product catalogs (`variants[]` or raw `feedText`) by target country (`US`, `GB`, `DE`, `FR`, `JP`, `BR`, or `OTHER`). Detects orphaned variants, missing country-mandatory apparel attributes (`color`, `size`, `gender`, `age_group`), duplicate identical titles, shared single image across distinct colors, inconsistent `item_group_id` grouping, and BigInt price spread anomalies. | `variants[]` or `feedText`, `targetCountry`, `isApparel`, `priceSpreadWarnRatio` | `score` (0–100), `grade`, `strictApparelCountry`, `summary`, per-group `groups[]`, `findings[]` |
| **`calculate_shopping_bid_roas`** | Exact `BigInt` integer-cent & integer-basis-point Google Shopping / PMax unit-economics, `tROAS`, and `Max-CPC` calculator from selling price, COGS, shipping subsidy, payment fee %, return rate %, target net profit margin %, conversion rate %, and optional AOV multiplier. | `sellingPrice`, `cogs`, `shippingSubsidy`, `paymentFeePct`, `returnRatePct`, `targetNetProfitMarginPct`, `conversionRatePct`, `aovMultiplier`, `currency` | `unitEconomics` (integer cents + bps), `breakeven`, `target`, and 3-tier `bidTiers[]` (`conservative`, `balanced`, `growth`) |

---

## Quick Start

### Run locally from source (Node.js >= 20)

```bash
git clone https://github.com/gmvdotdev/google-shopping-feed-mcp.git
cd google-shopping-feed-mcp
npm ci --omit=dev --ignore-scripts

# Verify CLI & version
node bin/google-shopping-feed-mcp.mjs --version
node bin/google-shopping-feed-mcp.mjs --help
```

### Run offline in Docker (`--network=none`)

```bash
docker build -t gmv-google-shopping-feed-mcp .

printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"smoke","version":"1.0.0"}}}\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n' \
  | docker run --rm -i --network=none gmv-google-shopping-feed-mcp
```

---

## Client Configuration (7 Clients)

Replace `/path/to/google-shopping-feed-mcp` with your local checkout path.

### 1. Claude Code

```bash
claude mcp add --transport stdio --scope user google-shopping-feed -- node /path/to/google-shopping-feed-mcp/bin/google-shopping-feed-mcp.mjs
```

### 2. Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "google-shopping-feed": {
      "command": "node",
      "args": ["/path/to/google-shopping-feed-mcp/bin/google-shopping-feed-mcp.mjs"]
    }
  }
}
```

### 3. Codex CLI (`~/.codex/config.toml`)

```bash
codex mcp add google-shopping-feed -- node /path/to/google-shopping-feed-mcp/bin/google-shopping-feed-mcp.mjs
```

Or add directly to `~/.codex/config.toml`:

```toml
[mcp_servers.google-shopping-feed]
command = "node"
args = ["/path/to/google-shopping-feed-mcp/bin/google-shopping-feed-mcp.mjs"]
```

### 4. Claude Desktop (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "google-shopping-feed": {
      "command": "node",
      "args": ["/path/to/google-shopping-feed-mcp/bin/google-shopping-feed-mcp.mjs"]
    }
  }
}
```

### 5. Windsurf (`~/.codeium/windsurf/mcp_config.json`)

```json
{
  "mcpServers": {
    "google-shopping-feed": {
      "command": "node",
      "args": ["/path/to/google-shopping-feed-mcp/bin/google-shopping-feed-mcp.mjs"]
    }
  }
}
```

### 6. VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "google-shopping-feed": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/google-shopping-feed-mcp/bin/google-shopping-feed-mcp.mjs"]
    }
  }
}
```

### 7. Docker (`stdio` with `--network=none`)

```json
{
  "mcpServers": {
    "google-shopping-feed": {
      "command": "docker",
      "args": ["run", "--rm", "-i", "--network=none", "ghcr.io/gmvdotdev/google-shopping-feed-mcp:1.0.0"]
    }
  }
}
```

---

## Offline & Security Guarantees

- **Zero network & zero shell surface:** Source files under `src/` and `bin/` never import `http`, `https`, `http2`, `net`, `tls`, `dgram`, `undici`, `axios`, `got`, `node-fetch`, or `child_process`, and never invoke `fetch()`.
- **Prototype-pollution safe:** All parsed feed items, variant groupings, and attribute frequency maps use `Object.create(null)` + `Object.defineProperty` and strictly reject `__proto__`, `constructor`, and `prototype` keys.
- **XXE-proof XML & ReDoS-safe parsers:** GMC RSS/Atom XML parsing explicitly rejects `<!DOCTYPE` and `<!ENTITY` declarations, decodes only the 5 predefined XML entities, runs in linear $O(n)$ time, and enforces `<= 5 MB` payload and `<= 10,000` item bounds.
- **Exact `BigInt` financial math:** All price, margin, tROAS, and Max-CPC computations execute in integer cents and basis points with zero floating-point drift.
- **Hardened non-root container:** `Dockerfile` uses `node:22-alpine`, `npm ci --omit=dev --ignore-scripts`, and runs as unprivileged `USER node`.

---

## Development & Testing

```bash
npm install --ignore-scripts
npm run check
npm test
```

Runs Node's native test runner (`node --test`) across exact BigInt & parser security tests, GS1 GTIN / GMC feed / title / disapproval / variant / tROAS domain tests, and a full spawned stdio MCP JSON-RPC integration suite (`tests/*.test.mjs`).

---

## Related Open-Source Resources from GMV

- **[gmv.dev/tools/gmv-google-shopping-feed-mcp](https://gmv.dev/tools/gmv-google-shopping-feed-mcp)** — Verified tool explorer, live sample outputs, and 7-client setup configurator
- **[gmv.dev/free-tools/shopping-feed-qa](https://gmv.dev/free-tools/shopping-feed-qa)** — Free browser-based Google Shopping Feed QA checker
- **[gmv.dev/mcps](https://gmv.dev/mcps)** — Curated directory of verified e-commerce MCP servers
- **[gmv.dev/mcp](https://gmv.dev/mcp)** — Free hosted remote directory MCP (`https://mcp.gmv.dev`, `dev.gmv/gmv-mcp`)

---

## License

[MIT](LICENSE) © 2026 GMV (gmv.dev)
