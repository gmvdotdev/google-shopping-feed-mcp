import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { readOnlyAnnotations, runTool } from './lib/common.mjs';
import { auditMerchantFeedFile, SUPPORTED_FEED_FORMATS } from './tools/audit-merchant-feed-file.mjs';
import { verifyGtinBarcodes } from './tools/verify-gtin-barcodes.mjs';
import { optimizeShoppingTitle, SUPPORTED_VERTICALS } from './tools/optimize-shopping-title.mjs';
import { diagnoseGmcDisapprovals } from './tools/diagnose-gmc-disapprovals.mjs';
import { auditVariantAttributeMatrix, TARGET_COUNTRIES } from './tools/audit-variant-attribute-matrix.mjs';
import { calculateShoppingBidRoas } from './tools/calculate-shopping-bid-roas.mjs';

export function readPackageVersion() {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw);
    return typeof parsed.version === 'string' ? parsed.version : '1.0.0';
  } catch {
    return '1.0.0';
  }
}

export const SERVER_NAME = 'gmv-google-shopping-feed-mcp';
export const SERVER_VERSION = readPackageVersion();

/**
 * Create and configure the 100% offline GMV Google Shopping & Merchant Center Feed MCP server.
 * All 6 tools execute deterministically in local memory with zero network or shell calls.
 */
export function createGoogleShoppingFeedServer() {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  // 1. audit_merchant_feed_file
  server.registerTool(
    'audit_merchant_feed_file',
    {
      title: 'Audit Google Merchant Center Feed File (CSV / TSV / RSS / Atom XML)',
      description:
        'Validate CSV, TSV, or GMC RSS/Atom XML product feeds (<= 5 MB, <= 10,000 items, prototype-safe & XXE-proof) against Google Merchant Center specification: mandatory core attributes (id, title, description, link, image_link, availability, price), identifier rules (brand + gtin/mpn or identifier_exists=no), strict ISO-4217 price format ("29.99 USD"), allowed availability enum (in_stock/out_of_stock/preorder/backorder), HTTPS URLs, title/description caps, duplicate id detection, and GS1 GTIN check-digit validation.',
      inputSchema: {
        feedText: z
          .string()
          .describe('Raw UTF-8 CSV, TSV, or Google Merchant Center RSS/Atom XML product feed (max 5 MB, max 10,000 items).'),
        format: z
          .enum(SUPPORTED_FEED_FORMATS)
          .default('auto')
          .describe('Feed format override: "auto", "csv", "tsv", or "xml" (default "auto").'),
        expectedCurrency: z
          .string()
          .optional()
          .describe('Optional expected 3-letter ISO-4217 currency code (e.g. "USD", "GBP", "EUR") to verify feed currency consistency.'),
        maxSampleIssues: z
          .number()
          .int()
          .default(25)
          .describe('Maximum per-item issue samples returned in itemSamples[] (1 to 100, default 25).'),
      },
      annotations: readOnlyAnnotations('Audit Google Merchant Center Feed File'),
    },
    (args) => runTool(auditMerchantFeedFile, args),
  );

  // 2. verify_gtin_barcodes
  server.registerTool(
    'verify_gtin_barcodes',
    {
      title: 'Verify GS1 GTIN / UPC / EAN / ISBN-13 Barcodes',
      description:
        'Pure deterministic GS1 Modulo-10 check-digit verifier for batches of GTIN-8 (EAN-8), GTIN-12 (UPC-A), GTIN-13 (EAN-13), GTIN-14 (ITF-14), and ISBN-13 (<= 5,000 barcodes). Strips spaces/hyphens, rejects non-digits, computes exact expectedCheckDigit & correctedGtin on check-digit errors, detects Excel leading-zero truncation (e.g. 11-digit UPC missing leading 0), and flags GMC-restricted in-store/variable-measure prefixes (02, 04, 20-29).',
      inputSchema: {
        barcodes: z
          .array(z.string())
          .describe('Array of 1 to 5,000 GTIN-8, GTIN-12 (UPC-A), GTIN-13 (EAN-13), GTIN-14 (ITF-14), or ISBN-13 barcode strings.'),
      },
      annotations: readOnlyAnnotations('Verify GS1 GTIN / UPC / EAN / ISBN-13 Barcodes'),
    },
    (args) => runTool(verifyGtinBarcodes, args),
  );

  // 3. optimize_shopping_title
  server.registerTool(
    'optimize_shopping_title',
    {
      title: 'Grade & Optimize Google Shopping / PMax Product Title',
      description:
        'Deterministic Google Shopping & Performance Max title grader (0-100) and vertical-aware rewrite generator across apparel, electronics, beauty_health, home_garden, consumables, and general verticals. Checks the 150-char hard cap, 70-char mobile/SERP front-loading window, brand/product-type/attribute ordering, and flags GMC editorial policy violations (promotional text, ALL CAPS, exclamation marks, gimmick Unicode symbols, keyword stuffing), returning 2-3 policy-compliant variants with exact char counts.',
      inputSchema: {
        title: z
          .string()
          .describe('Current product title to grade and optimize (max 2,000 chars).'),
        vertical: z
          .enum(SUPPORTED_VERTICALS)
          .default('general')
          .describe('Product vertical formula: "apparel", "electronics", "beauty_health", "home_garden", "consumables", or "general" (default "general").'),
        brand: z
          .string()
          .optional()
          .describe('Optional product brand name to verify front-loading and include in rewrites.'),
        productType: z
          .string()
          .optional()
          .describe('Optional core product type / noun phrase (e.g. "Running Shoes", "Vitamin C Serum", "Noise Cancelling Headphones").'),
        attributes: z
          .object({
            color: z.string().optional(),
            size: z.string().optional(),
            gender: z.string().optional(),
            ageGroup: z.string().optional(),
            material: z.string().optional(),
            model: z.string().optional(),
            spec: z.string().optional(),
            capacity: z.string().optional(),
            packSize: z.string().optional(),
            flavor: z.string().optional(),
            scent: z.string().optional(),
            style: z.string().optional(),
            mpn: z.string().optional(),
          })
          .optional()
          .describe('Optional structured product attributes (color, size, gender, ageGroup, material, model, spec, capacity, packSize, flavor, scent, style, mpn) for vertical-aware title generation.'),
      },
      annotations: readOnlyAnnotations('Grade & Optimize Google Shopping / PMax Product Title'),
    },
    (args) => runTool(optimizeShoppingTitle, args),
  );

  // 4. diagnose_gmc_disapprovals
  server.registerTool(
    'diagnose_gmc_disapprovals',
    {
      title: 'Diagnose Google Merchant Center Disapprovals & Suspension Risks',
      description:
        'Deterministic GMC disapproval & account suspension root-cause mapper supporting 12 canonical codes (price_mismatch, availability_mismatch, missing_shipping, promotional_overlay_on_image, invalid_gtin, missing_apparel_attributes, landing_page_error, misrepresentation, healthcare_claims, adult_content, low_image_resolution, shipping_weight_mismatch) and fuzzy symptom/notification strings. Returns severity (item_disapproval | account_suspension_risk), root causes, feed & Schema.org JSON-LD remediation steps, and verification checklists.',
      inputSchema: {
        issues: z
          .array(z.string())
          .optional()
          .describe('Array of 1 to 50 GMC canonical disapproval codes or raw Merchant Center notification/symptom strings.'),
        issue: z
          .string()
          .optional()
          .describe('Optional single disapproval code or symptom string if not passing "issues".'),
      },
      annotations: readOnlyAnnotations('Diagnose Google Merchant Center Disapprovals & Suspension Risks'),
    },
    (args) => runTool(diagnoseGmcDisapprovals, args),
  );

  // 5. audit_variant_attribute_matrix
  server.registerTool(
    'audit_variant_attribute_matrix',
    {
      title: 'Audit Multi-Variant Product Attribute Matrix by Target Country',
      description:
        'Audits multi-variant Shopping catalogs (JSON variants[] or raw CSV/TSV/XML feedText) by target country (US, GB, DE, FR, JP, BR, or OTHER): detects orphaned variants missing item_group_id, missing country-mandatory apparel attributes (color, size, gender, age_group), invalid enums, duplicate identical titles, shared single image_link across distinct colors, duplicate variant combinations, inconsistent item_group_id grouping, and BigInt price spread anomalies.',
      inputSchema: {
        variants: z
          .array(
            z.object({
              id: z.string().optional(),
              item_group_id: z.string().optional(),
              title: z.string().optional(),
              color: z.string().optional(),
              size: z.string().optional(),
              gender: z.string().optional(),
              age_group: z.string().optional(),
              material: z.string().optional(),
              pattern: z.string().optional(),
              size_system: z.string().optional(),
              price: z.string().optional(),
              image_link: z.string().optional(),
              google_product_category: z.string().optional(),
              product_type: z.string().optional(),
            }),
          )
          .optional()
          .describe('Array of product variant objects (max 10,000 rows). Provide either "variants" or "feedText".'),
        feedText: z
          .string()
          .optional()
          .describe('Optional raw CSV, TSV, or GMC XML feed text to parse and audit as a variant matrix (max 5 MB, 10,000 items).'),
        format: z
          .enum(SUPPORTED_FEED_FORMATS)
          .default('auto')
          .describe('Feed format when providing feedText: "auto", "csv", "tsv", or "xml" (default "auto").'),
        targetCountry: z
          .enum(TARGET_COUNTRIES)
          .default('US')
          .describe('Target GMC country: "US", "GB", "DE", "FR", "JP", "BR" (strict apparel rules), or "OTHER" (default "US").'),
        isApparel: z
          .boolean()
          .optional()
          .describe('Explicitly enable or disable apparel attribute enforcement (auto-detected from catalog attributes/titles when omitted).'),
        priceSpreadWarnRatio: z
          .number()
          .default(3.0)
          .describe('Max-to-min variant price ratio threshold within a single item_group_id that triggers a price spread anomaly warning (> 1, default 3.0).'),
      },
      annotations: readOnlyAnnotations('Audit Multi-Variant Product Attribute Matrix'),
    },
    (args) => runTool(auditVariantAttributeMatrix, args),
  );

  // 6. calculate_shopping_bid_roas
  server.registerTool(
    'calculate_shopping_bid_roas',
    {
      title: 'Calculate Google Shopping / PMax tROAS & Max-CPC Bids',
      description:
        'Exact BigInt integer-cent & integer-basis-point Google Shopping / Performance Max unit-economics, tROAS, and Max-CPC calculator (zero IEEE-754 float drift). Computes order-level contribution margin in integer cents, breakeven ROAS & Max-CPC, target tROAS & Max-CPC, and a 3-tier bid table (conservative, balanced, growth) from selling price, COGS, shipping subsidy, payment fee %, return rate %, target net profit margin %, site conversion rate %, and optional AOV multiplier.',
      inputSchema: {
        sellingPrice: z
          .number()
          .describe('Product selling price per unit (must be > 0).'),
        cogs: z
          .number()
          .default(0)
          .describe('Landed product Cost of Goods Sold (COGS) per unit (>= 0, default 0).'),
        shippingSubsidy: z
          .number()
          .default(0)
          .describe('Net merchant outbound shipping subsidy per order (>= 0, default 0).'),
        paymentFeePct: z
          .number()
          .default(2.9)
          .describe('Payment processing fee percentage of gross order value (0 to < 100, default 2.9).'),
        paymentFixedFee: z
          .number()
          .default(0)
          .describe('Optional fixed per-order payment transaction fee (e.g. 0.30, >= 0, default 0).'),
        returnRatePct: z
          .number()
          .default(0)
          .describe('Expected return/refund rate percentage of gross order value (0 to < 100, default 0).'),
        targetNetProfitMarginPct: z
          .number()
          .default(15)
          .describe('Target net profit margin percentage of net revenue after ad spend (0 to < 100, default 15).'),
        conversionRatePct: z
          .number()
          .describe('Site / Shopping click-to-order conversion rate percentage (> 0 to 100, e.g. 2.5 for 2.5%).'),
        aovMultiplier: z
          .number()
          .default(1.0)
          .describe('Optional Average Order Value multiplier for multi-unit / cross-sell Shopping baskets (0.1 to 20.0, default 1.0).'),
        currency: z
          .string()
          .default('USD')
          .describe('3-letter ISO-4217 currency code for display formatting (default "USD").'),
      },
      annotations: readOnlyAnnotations('Calculate Google Shopping / PMax tROAS & Max-CPC Bids'),
    },
    (args) => runTool(calculateShoppingBidRoas, args),
  );

  return server;
}
