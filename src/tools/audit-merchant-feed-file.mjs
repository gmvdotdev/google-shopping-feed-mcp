/**
 * Tool 1: audit_merchant_feed_file
 * Validates CSV, TSV, or GMC RSS/Atom XML product feeds against the Google Merchant Center spec:
 * - Mandatory core attributes (id, title, description, link, image_link, availability, price)
 * - Identifier rules (brand + gtin/mpn or identifier_exists=no)
 * - Strict ISO-4217 price format ("29.99 USD") & sale_price sanity
 * - Allowed availability enum (in_stock, out_of_stock, preorder, backorder)
 * - HTTPS link & image_link validation
 * - Title (<= 150) & description (<= 5,000) length caps
 * - Duplicate id detection & GS1 GTIN check-digit / restricted-prefix validation
 */

import {
  DomainError,
  clampScore,
  dictToPlainObject,
  inspectGmcUrl,
  safeDict,
  safeDictGet,
  safeDictHas,
  safeDictInc,
  safeDictSet,
  scoreToGrade,
  sortFindings,
} from '../lib/common.mjs';
import { ISO_4217_CURRENCIES, parseGmcPrice } from '../lib/money.mjs';
import { parseMerchantFeed } from '../lib/parsers.mjs';
import { verifySingleGtin } from './verify-gtin-barcodes.mjs';

export const SUPPORTED_FEED_FORMATS = ['auto', 'csv', 'tsv', 'xml'];

const MANDATORY_CORE_ATTRS = ['id', 'title', 'description', 'link', 'image_link', 'availability', 'price'];
const ALLOWED_AVAILABILITY = new Set(['in_stock', 'out_of_stock', 'preorder', 'backorder']);
const LEGACY_SPACE_AVAILABILITY = new Map([
  ['in stock', 'in_stock'],
  ['out of stock', 'out_of_stock'],
]);

const PROMO_TITLE_RE = /\b(?:free\s+shipping|free\s+delivery|\d{1,2}%\s*off|best\s*seller|on\s+sale|buy\s+now|limited\s+time|clearance|lowest\s+price)\b/i;
const RAW_HTML_TAG_RE = /<\/?(?:script|style|iframe|div|table|tr|td)\b/i;
const UNSUPPORTED_IMG_EXT_RE = /\.(?:svg|ico|bmp)(?:$|\?)/i;

function isIdentifierExistsFalse(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === 'no' || v === 'false';
}

function isIdentifierExistsValid(raw) {
  const v = String(raw ?? '').trim().toLowerCase();
  return v === '' || v === 'yes' || v === 'no' || v === 'true' || v === 'false';
}

function addRuleIssue(ruleMap, itemIssues, { ruleId, severity, message, fix, itemId, rowIndex }) {
  itemIssues.push({ ruleId, severity, message });
  if (!safeDictHas(ruleMap, ruleId)) {
    safeDictSet(ruleMap, ruleId, {
      ruleId,
      severity,
      affectedCount: 0,
      sampleItemIds: [],
      message,
      fix,
    });
  }
  const entry = ruleMap[ruleId];
  entry.affectedCount += 1;
  if (entry.sampleItemIds.length < 5) {
    entry.sampleItemIds.push(itemId || `row_${rowIndex}`);
  }
}

export function auditMerchantFeedFile(input) {
  if (!input || typeof input !== 'object') {
    throw new DomainError('INVALID_INPUT', 'Input object is required.');
  }

  const format = input.format ?? 'auto';
  if (!SUPPORTED_FEED_FORMATS.includes(format)) {
    throw new DomainError(
      'INVALID_FORMAT',
      `format must be one of: ${SUPPORTED_FEED_FORMATS.join(', ')}.`,
    );
  }

  let expectedCurrency = null;
  if (input.expectedCurrency !== undefined && input.expectedCurrency !== null && String(input.expectedCurrency).trim() !== '') {
    const c = String(input.expectedCurrency).trim().toUpperCase();
    if (!ISO_4217_CURRENCIES.has(c)) {
      throw new DomainError('INVALID_CURRENCY', `expectedCurrency "${input.expectedCurrency}" is not a valid ISO-4217 currency code.`);
    }
    expectedCurrency = c;
  }

  const maxSampleIssues = input.maxSampleIssues ?? 25;
  if (!Number.isInteger(maxSampleIssues) || maxSampleIssues < 1 || maxSampleIssues > 100) {
    throw new DomainError('INVALID_INPUT', 'maxSampleIssues must be an integer between 1 and 100.');
  }

  const parsed = parseMerchantFeed(input.feedText, format);
  const { items, headers, byteLength, blockedKeyCount } = parsed;

  const ruleMap = safeDict();
  const seenIds = safeDict();
  const availabilityCounts = safeDict();
  const currencyCounts = safeDict();
  const itemSamples = [];

  let passedItemCount = 0;
  let itemsWithErrors = 0;
  let itemsWithWarnings = 0;
  let totalErrors = 0;
  let totalWarnings = 0;
  let duplicateIdCount = 0;
  let gtinCheckedCount = 0;
  let gtinValidCount = 0;
  let gtinInvalidCount = 0;

  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    const rowIndex = idx + 1;
    const itemIssues = [];

    const id = String(safeDictGet(item, 'id', '') ?? '').trim();
    const title = String(safeDictGet(item, 'title', '') ?? '').trim();
    const description = String(safeDictGet(item, 'description', '') ?? '').trim();
    const link = String(safeDictGet(item, 'link', '') ?? '').trim();
    const imageLink = String(safeDictGet(item, 'image_link', '') ?? '').trim();
    const availabilityRaw = String(safeDictGet(item, 'availability', '') ?? '').trim();
    const priceRaw = String(safeDictGet(item, 'price', '') ?? '').trim();
    const salePriceRaw = String(safeDictGet(item, 'sale_price', '') ?? '').trim();
    const brand = String(safeDictGet(item, 'brand', '') ?? '').trim();
    const gtin = String(safeDictGet(item, 'gtin', '') ?? '').trim();
    const mpn = String(safeDictGet(item, 'mpn', '') ?? '').trim();
    const identifierExistsRaw = String(safeDictGet(item, 'identifier_exists', '') ?? '').trim();
    const availabilityDate = String(safeDictGet(item, 'availability_date', '') ?? '').trim();

    // 1. Mandatory core attributes
    for (const attr of MANDATORY_CORE_ATTRS) {
      const val = String(safeDictGet(item, attr, '') ?? '').trim();
      if (!val) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: `MISSING_${attr.toUpperCase()}`,
          severity: 'error',
          message: `Missing mandatory core GMC attribute "${attr}".`,
          fix: `Populate a valid "${attr}" value for every product row before submitting to Google Merchant Center.`,
          itemId: id,
          rowIndex,
        });
      }
    }

    // 2. Duplicate ID & ID length cap (<= 50 chars)
    if (id) {
      if (id.length > 50) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'ID_EXCEEDS_50_CHARS',
          severity: 'error',
          message: `Product id "${id.slice(0, 30)}..." is ${id.length} chars (GMC max is 50).`,
          fix: 'Shorten product id values to <= 50 unique ASCII characters.',
          itemId: id,
          rowIndex,
        });
      }
      if (safeDictHas(seenIds, id)) {
        duplicateIdCount++;
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'DUPLICATE_ITEM_ID',
          severity: 'error',
          message: `Duplicate product id "${id}" (first seen at row ${seenIds[id]}).`,
          fix: 'Ensure every SKU/variant has a globally unique id within the feed.',
          itemId: id,
          rowIndex,
        });
      } else {
        safeDictSet(seenIds, id, rowIndex);
      }
    }

    // 3. Title caps & quality
    if (title) {
      if (title.length > 150) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'TITLE_EXCEEDS_150_CHARS',
          severity: 'error',
          message: `Title is ${title.length} chars (exceeds 150-char GMC hard cap).`,
          fix: 'Trim product titles to <= 150 characters with core attributes front-loaded in the first 70 characters.',
          itemId: id,
          rowIndex,
        });
      } else if (title.length < 15) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'TITLE_TOO_SHORT',
          severity: 'warning',
          message: `Title "${title}" is only ${title.length} chars (weak Shopping query coverage).`,
          fix: 'Expand title with brand, product type, and key attributes (color, size, material).',
          itemId: id,
          rowIndex,
        });
      }
      if (PROMO_TITLE_RE.test(title)) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'PROMOTIONAL_TEXT_IN_TITLE',
          severity: 'warning',
          message: 'Title contains promotional text (e.g. "Free Shipping", "% Off", "Best Seller"), violating GMC editorial policy.',
          fix: 'Remove promotional language from titles and use Merchant Center Promotions or sale_price instead.',
          itemId: id,
          rowIndex,
        });
      }
    }

    // 4. Description caps & quality
    if (description) {
      if (description.length > 5000) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'DESCRIPTION_EXCEEDS_5000_CHARS',
          severity: 'error',
          message: `Description is ${description.length} chars (exceeds 5,000-char GMC cap).`,
          fix: 'Truncate product descriptions cleanly to <= 5,000 plain-text characters.',
          itemId: id,
          rowIndex,
        });
      } else if (description.length < 30) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'DESCRIPTION_TOO_SHORT',
          severity: 'warning',
          message: `Description is only ${description.length} chars (thin product copy).`,
          fix: 'Provide at least 150–500 characters of factual product details, dimensions, and materials.',
          itemId: id,
          rowIndex,
        });
      }
      if (RAW_HTML_TAG_RE.test(description)) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'RAW_HTML_IN_DESCRIPTION',
          severity: 'warning',
          message: 'Description contains block/script HTML markup instead of clean plain text.',
          fix: 'Strip raw HTML tags (<script>, <div>, <table>) from feed descriptions.',
          itemId: id,
          rowIndex,
        });
      }
    }

    // 5. HTTPS link & image_link validation
    if (link) {
      const linkCheck = inspectGmcUrl(link);
      if (!linkCheck.valid) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: linkCheck.reason === 'insecure_http' ? 'INSECURE_LINK_HTTP' : 'INVALID_LINK_URL',
          severity: 'error',
          message:
            linkCheck.reason === 'insecure_http'
              ? `Product link uses insecure http:// ("${link}").`
              : `Invalid product link URL ("${link}": ${linkCheck.reason}).`,
          fix: 'Submit valid, crawlable HTTPS product landing page URLs on your verified Merchant Center domain.',
          itemId: id,
          rowIndex,
        });
      }
    }

    if (imageLink) {
      const imgCheck = inspectGmcUrl(imageLink);
      if (!imgCheck.valid) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: imgCheck.reason === 'insecure_http' ? 'INSECURE_IMAGE_LINK_HTTP' : 'INVALID_IMAGE_LINK_URL',
          severity: 'error',
          message:
            imgCheck.reason === 'insecure_http'
              ? `image_link uses insecure http:// ("${imageLink}").`
              : `Invalid image_link URL ("${imageLink}": ${imgCheck.reason}).`,
          fix: 'Provide valid HTTPS product image URLs (JPEG, PNG, WebP, or non-animated GIF).',
          itemId: id,
          rowIndex,
        });
      } else if (UNSUPPORTED_IMG_EXT_RE.test(imgCheck.pathname)) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'UNSUPPORTED_IMAGE_FORMAT',
          severity: 'error',
          message: `image_link "${imageLink}" uses an unsupported format (SVG/ICO/BMP are rejected by GMC).`,
          fix: 'Serve product images as JPEG, PNG, WebP, or TIFF at >= 800x800 px (min 100x100 non-apparel, 250x250 apparel).',
          itemId: id,
          rowIndex,
        });
      }
    }

    // 6. Availability enum validation
    if (availabilityRaw) {
      const lowerAvail = availabilityRaw.toLowerCase();
      if (ALLOWED_AVAILABILITY.has(availabilityRaw)) {
        safeDictInc(availabilityCounts, availabilityRaw, 1);
      } else if (ALLOWED_AVAILABILITY.has(lowerAvail)) {
        safeDictInc(availabilityCounts, lowerAvail, 1);
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'NON_CANONICAL_AVAILABILITY_CASE',
          severity: 'warning',
          message: `availability "${availabilityRaw}" should be lowercase "${lowerAvail}".`,
          fix: 'Normalize availability values to lowercase: in_stock, out_of_stock, preorder, or backorder.',
          itemId: id,
          rowIndex,
        });
      } else if (LEGACY_SPACE_AVAILABILITY.has(lowerAvail)) {
        const canonical = LEGACY_SPACE_AVAILABILITY.get(lowerAvail);
        safeDictInc(availabilityCounts, canonical, 1);
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'LEGACY_AVAILABILITY_SPACING',
          severity: 'warning',
          message: `availability "${availabilityRaw}" uses legacy spacing; prefer canonical "${canonical}".`,
          fix: 'Use underscore-formatted GMC availability enums: in_stock, out_of_stock, preorder, backorder.',
          itemId: id,
          rowIndex,
        });
      } else {
        safeDictInc(availabilityCounts, 'invalid', 1);
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'INVALID_AVAILABILITY_ENUM',
          severity: 'error',
          message: `Invalid availability "${availabilityRaw}". Must be one of: in_stock, out_of_stock, preorder, backorder.`,
          fix: 'Map inventory statuses strictly to in_stock, out_of_stock, preorder, or backorder.',
          itemId: id,
          rowIndex,
        });
      }

      if ((lowerAvail === 'preorder' || lowerAvail === 'backorder') && !availabilityDate) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'MISSING_AVAILABILITY_DATE',
          severity: 'warning',
          message: `Item marked "${lowerAvail}" is missing required ISO-8601 availability_date.`,
          fix: 'Add availability_date (e.g. "2026-12-20T09:00-0500") for preorder and backorder items.',
          itemId: id,
          rowIndex,
        });
      }
    }

    // 7. Strict ISO-4217 price & sale_price validation (exact BigInt cents)
    let parsedPrice = null;
    if (priceRaw) {
      parsedPrice = parseGmcPrice(priceRaw);
      if (!parsedPrice.ok) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: parsedPrice.issueCode,
          severity: 'error',
          message: parsedPrice.issueMessage,
          fix: 'Format price as "<amount> <ISO-4217>" using a period decimal and uppercase currency (e.g. "29.99 USD").',
          itemId: id,
          rowIndex,
        });
      } else {
        safeDictInc(currencyCounts, parsedPrice.currency, 1);
        if (expectedCurrency && parsedPrice.currency !== expectedCurrency) {
          addRuleIssue(ruleMap, itemIssues, {
            ruleId: 'PRICE_CURRENCY_MISMATCH',
            severity: 'error',
            message: `Price currency "${parsedPrice.currency}" does not match expected target currency "${expectedCurrency}".`,
            fix: `Submit feed prices in ${expectedCurrency} to match the target country storefront.`,
            itemId: id,
            rowIndex,
          });
        }
      }
    }

    if (salePriceRaw) {
      const parsedSale = parseGmcPrice(salePriceRaw);
      if (!parsedSale.ok) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'INVALID_SALE_PRICE_FORMAT',
          severity: 'error',
          message: `Invalid sale_price: ${parsedSale.issueMessage}`,
          fix: 'Format sale_price identically to price (e.g. "24.99 USD") and ensure it is lower than price.',
          itemId: id,
          rowIndex,
        });
      } else if (parsedPrice?.ok) {
        if (parsedSale.currency !== parsedPrice.currency) {
          addRuleIssue(ruleMap, itemIssues, {
            ruleId: 'SALE_PRICE_CURRENCY_MISMATCH',
            severity: 'error',
            message: `sale_price currency (${parsedSale.currency}) differs from price currency (${parsedPrice.currency}).`,
            fix: 'Use the exact same ISO-4217 currency code for both price and sale_price.',
            itemId: id,
            rowIndex,
          });
        } else if (parsedSale.amountCents >= parsedPrice.amountCents) {
          addRuleIssue(ruleMap, itemIssues, {
            ruleId: 'SALE_PRICE_NOT_LOWER',
            severity: 'error',
            message: `sale_price ("${salePriceRaw}") must be strictly lower than regular price ("${priceRaw}").`,
            fix: 'Remove sale_price when not discounted, or set sale_price strictly below price.',
            itemId: id,
            rowIndex,
          });
        }
      }
    }

    // 8. Unique Product Identifier rules (brand + gtin/mpn or identifier_exists=no) + GTIN check-digit
    if (!isIdentifierExistsValid(identifierExistsRaw)) {
      addRuleIssue(ruleMap, itemIssues, {
        ruleId: 'INVALID_IDENTIFIER_EXISTS',
        severity: 'error',
        message: `Invalid identifier_exists value "${identifierExistsRaw}". Allowed: yes, no, true, false.`,
        fix: 'Set identifier_exists to "no" only for custom/handmade/vintage items lacking manufacturer identifiers; otherwise omit or set "yes".',
        itemId: id,
        rowIndex,
      });
    }

    const noIdFlag = isIdentifierExistsFalse(identifierExistsRaw);
    if (noIdFlag) {
      if (gtin || mpn) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'CONFLICTING_IDENTIFIER_EXISTS',
          severity: 'warning',
          message: 'identifier_exists is set to "no", but gtin or mpn is still populated.',
          fix: 'Remove identifier_exists=no when submitting valid manufacturer GTIN/MPN, or clear gtin/mpn for custom goods.',
          itemId: id,
          rowIndex,
        });
      }
    } else {
      if (!brand) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'MISSING_BRAND',
          severity: 'error',
          message: 'Missing "brand" attribute (required unless identifier_exists=no).',
          fix: 'Populate the manufacturer brand name, or explicitly set identifier_exists=no for unbranded custom items.',
          itemId: id,
          rowIndex,
        });
      }
      if (!gtin && !mpn) {
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: 'MISSING_GTIN_AND_MPN',
          severity: 'error',
          message: 'Missing both "gtin" and "mpn" (required with brand unless identifier_exists=no).',
          fix: 'Submit valid manufacturer GTIN (UPC/EAN/ISBN-13) or MPN, or set identifier_exists=no for custom goods.',
          itemId: id,
          rowIndex,
        });
      }
    }

    if (gtin) {
      gtinCheckedCount++;
      const gtinRes = verifySingleGtin(gtin);
      if (gtinRes.valid) {
        gtinValidCount++;
      } else {
        gtinInvalidCount++;
        const hintSuffix = gtinRes.correctedGtin
          ? ` (suggested: ${gtinRes.correctedGtin})`
          : gtinRes.excelLeadingZeroHint
            ? ` (${gtinRes.excelLeadingZeroHint.note})`
            : '';
        addRuleIssue(ruleMap, itemIssues, {
          ruleId: gtinRes.restrictedPrefix ? 'RESTRICTED_GTIN_PREFIX' : 'INVALID_GTIN',
          severity: 'error',
          message: `Invalid GTIN "${gtin}": ${gtinRes.issues[0]}${hintSuffix}`,
          fix: gtinRes.restrictedPrefix
            ? 'Remove in-store/restricted prefixes (02, 04, 20-29) and supply genuine GS1-assigned GTINs or brand+mpn.'
            : 'Verify GS1 check digits and preserve leading zeros by formatting GTIN columns as Text.',
          itemId: id,
          rowIndex,
        });
      }
    }

    const rowErrors = itemIssues.filter((i) => i.severity === 'error').length;
    const rowWarnings = itemIssues.filter((i) => i.severity === 'warning').length;
    totalErrors += rowErrors;
    totalWarnings += rowWarnings;

    if (rowErrors > 0) itemsWithErrors++;
    else passedItemCount++;
    if (rowWarnings > 0) itemsWithWarnings++;

    if (itemIssues.length > 0 && itemSamples.length < maxSampleIssues) {
      itemSamples.push({
        row: rowIndex,
        id: id || null,
        title: title ? title.slice(0, 80) : null,
        errorCount: rowErrors,
        warningCount: rowWarnings,
        issues: itemIssues,
      });
    }
  }

  // Deterministic readinessScore (0-100):
  // Base starts from item error-free pass rate (70 pts) + clean severity hygiene (30 pts),
  // deducting proportionally for error density and warnings so 0 issues = 100.
  const totalItems = items.length;
  const passRatio = passedItemCount / totalItems;
  const avgErrorsPerItem = totalErrors / totalItems;
  const avgWarningsPerItem = totalWarnings / totalItems;
  const errorPenalty = Math.min(75, Math.round((1 - passRatio) * 50 + avgErrorsPerItem * 18));
  const warningPenalty = Math.min(20, Math.round(avgWarningsPerItem * 8));
  const protoPenalty = blockedKeyCount > 0 ? 5 : 0;
  const readinessScore =
    totalErrors === 0 && totalWarnings === 0 && blockedKeyCount === 0
      ? 100
      : clampScore(100 - errorPenalty - warningPenalty - protoPenalty);
  const grade = scoreToGrade(readinessScore);
  const status = totalErrors === 0 && readinessScore >= 85 ? 'ready' : readinessScore >= 60 ? 'needs_fixes' : 'blocked';

  const ruleBreakdown = sortFindings(Object.values(ruleMap));
  const topActionableFixes = ruleBreakdown.slice(0, 8).map((r) => ({
    ruleId: r.ruleId,
    severity: r.severity,
    affectedItems: r.affectedCount,
    sampleItemIds: r.sampleItemIds,
    fix: r.fix,
  }));

  const structured = {
    format: parsed.format,
    byteLength,
    blockedKeyCount,
    detectedAttributes: headers,
    readinessScore,
    grade,
    status,
    summary: {
      totalItems,
      passedItemCount,
      itemsWithErrors,
      itemsWithWarnings,
      errorCount: totalErrors,
      warningCount: totalWarnings,
      duplicateIdCount,
      gtinCheckedCount,
      gtinValidCount,
      gtinInvalidCount,
      passRatePct: Math.round(passRatio * 10000) / 100,
    },
    availabilityBreakdown: dictToPlainObject(availabilityCounts),
    currencyBreakdown: dictToPlainObject(currencyCounts),
    topActionableFixes,
    ruleBreakdown,
    itemSamples,
  };

  const lines = [
    `Google Merchant Center Feed Audit (${parsed.format.toUpperCase()}, ${totalItems} item${totalItems === 1 ? '' : 's'}) — Readiness: ${readinessScore}/100 (Grade ${grade}, ${status}):`,
    `- Passed: ${passedItemCount}/${totalItems} (${structured.summary.passRatePct}%) | Errors: ${totalErrors} (${itemsWithErrors} items) | Warnings: ${totalWarnings} (${itemsWithWarnings} items)`,
  ];
  if (gtinCheckedCount > 0) {
    lines.push(`- GTIN Validation: ${gtinValidCount}/${gtinCheckedCount} valid (${gtinInvalidCount} invalid)`);
  }
  if (topActionableFixes.length > 0) {
    lines.push('- Top Fixes:');
    for (const f of topActionableFixes.slice(0, 5)) {
      lines.push(`  * [${f.severity.toUpperCase()}] ${f.ruleId} (${f.affectedItems} item${f.affectedItems === 1 ? '' : 's'}): ${f.fix}`);
    }
  } else {
    lines.push('- Zero errors or warnings detected. Feed conforms to core GMC product data specs.');
  }

  return { structured, summaryText: lines.join('\n') };
}
