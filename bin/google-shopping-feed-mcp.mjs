#!/usr/bin/env node

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createGoogleShoppingFeedServer, SERVER_NAME, SERVER_VERSION } from '../src/server.mjs';

function printHelp() {
  process.stdout.write(`${SERVER_NAME} v${SERVER_VERSION} — Offline, zero-network Google Shopping & Merchant Center Feed MCP server (stdio)

Usage:
  gmv-google-shopping-feed-mcp            Start MCP server over stdio (reads stdin, writes stdout)
  gmv-google-shopping-feed-mcp --version  Print version and exit
  gmv-google-shopping-feed-mcp --help     Show this help message and exit

Tools (6 local, read-only, deterministic, exact BigInt cents, zero network calls):
  - audit_merchant_feed_file       Audit CSV, TSV, or GMC RSS/Atom XML product feeds against GMC specs
  - verify_gtin_barcodes           GS1 check-digit verifier for GTIN-8/12/13/14 & ISBN-13 + restricted prefixes
  - optimize_shopping_title        Google Shopping / PMax title grader (0-100) & vertical-aware compliant rewrites
  - diagnose_gmc_disapprovals      GMC disapproval & suspension root-cause mapper + Schema.org JSON-LD fixes
  - audit_variant_attribute_matrix Multi-variant catalog audit by target country (US/GB/DE/FR/JP/BR/OTHER)
  - calculate_shopping_bid_roas    Exact BigInt integer-cent tROAS, Max-CPC & 3-tier Shopping bid calculator

Documentation & verified traces: https://gmv.dev/tools/gmv-google-shopping-feed-mcp
Related free web tool:           https://gmv.dev/free-tools/shopping-feed-qa
Repository:                      https://github.com/gmvdotdev/google-shopping-feed-mcp
`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
    printHelp();
    return;
  }
  if (args.length === 1 && (args[0] === '-v' || args[0] === '--version')) {
    process.stdout.write(`${SERVER_NAME} v${SERVER_VERSION}\n`);
    return;
  }
  if (args.length > 0) {
    process.stderr.write(`Unknown argument(s): ${args.join(' ')}\nRun "${SERVER_NAME} --help" for usage.\n`);
    process.exit(2);
  }

  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') {
      process.exit(0);
    }
  });

  const server = createGoogleShoppingFeedServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = async () => {
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(`[${SERVER_NAME}] Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
