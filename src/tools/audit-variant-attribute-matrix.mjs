/**
 * Tool 5: audit_variant_attribute_matrix
 * Audits multi-variant product catalogs (JSON variant array OR CSV/TSV/XML feed) by target country
 * (US, GB, DE, FR, JP, BR, OTHER). Detects orphaned variants, missing country-mandatory apparel
 * attributes (color, size, gender, age_group), duplicate identical titles, shared single image across
 * distinct colors, duplicate variant combinations, inconsistent item_group_id grouping, and price
 * spread anomalies (exact BigInt cents math).
 */

import {
  DomainError,
  MAX_FEED_ROWS,
  clampScore,
  safeDict,
  safeDictGet,
  safeDictHas,
  safeDictSet,
  scoreToGrade,
  sortFindings,
} from '../lib/common.mjs';
import { bigIntToSafeNumber, centsToUsd, parseGmcPrice, parseMoneyToCents, ratioNumber } from '../lib/money.mjs';
import { parseMerchantFeed } from '../lib/parsers.mjs';

export const TARGET_COUNTRIES = ['US', 'GB', 'DE', 'FR', 'JP', 'BR', 'OTHER'];
const STRICT_APPAREL_COUNTRIES = new Set(['US', 'GB', 'DE', 'FR', 'JP', 'BR']);

const VALID_GENDERS = new Set(['male', 'female', 'unisex']);
const VALID_AGE_GROUPS = new Set(['newborn', 'infant', 'toddler', 'kids', 'adult']);
const VALID_SIZE_SYSTEMS = new Set(['US', 'UK', 'EU', 'DE', 'FR', 'JP', 'CN', 'IT', 'BR', 'MEX', 'AU']);
const COUNTRY_EXPECTED_SIZE_SYSTEM = Object.freeze({
  US: 'US',
  GB: 'UK',
  DE: 'DE',
  FR: 'FR',
  JP: 'JP',
  BR: 'BR',
});

const APPAREL_HINT_RE = /\b(?:apparel|clothing|shirt|t-shirt|tee|hoodie|jacket|coat|dress|pants|jeans|shorts|skirt|sweater|leggings|socks|shoes|sneakers|boots|sandals|hat|cap|beanie|swimwear|lingerie|activewear|footwear)\b/i;

function readVariantField(row, keys) {
  for (const k of keys) {
    if (safeDictHas(row, k) && row[k] !== undefined && row[k] !== null) {
      const v = String(row[k]).trim();
      if (v !== '') return v;
    }
    if (Object.prototype.hasOwnProperty.call(row, k) && row[k] !== undefined && row[k] !== null) {
      const v = String(row[k]).trim();
      if (v !== '') return v;
    }
  }
  return '';
}

function normalizeVariantRecord(raw, idx) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DomainError('INVALID_INPUT', `variants[${idx}] must be an object.`);
  }
  const obj = safeDict();
  safeDictSet(obj, 'id', readVariantField(raw, ['id', 'sku']));
  safeDictSet(obj, 'item_group_id', readVariantField(raw, ['item_group_id', 'itemGroupId', 'group_id']));
  safeDictSet(obj, 'title', readVariantField(raw, ['title']));
  safeDictSet(obj, 'color', readVariantField(raw, ['color', 'colour']));
  safeDictSet(obj, 'size', readVariantField(raw, ['size']));
  safeDictSet(obj, 'gender', readVariantField(raw, ['gender']));
  safeDictSet(obj, 'age_group', readVariantField(raw, ['age_group', 'ageGroup']));
  safeDictSet(obj, 'material', readVariantField(raw, ['material']));
  safeDictSet(obj, 'pattern', readVariantField(raw, ['pattern']));
  safeDictSet(obj, 'size_system', readVariantField(raw, ['size_system', 'sizeSystem']));
  safeDictSet(obj, 'price', readVariantField(raw, ['price']));
  safeDictSet(obj, 'image_link', readVariantField(raw, ['image_link', 'imageLink']));
  safeDictSet(obj, 'category', readVariantField(raw, ['google_product_category', 'product_type', 'category']));
  return obj;
}

function parseVariantPriceCents(rawPrice) {
  if (!rawPrice) return { ok: false, cents: null, currency: null };
  const gmc = parseGmcPrice(rawPrice);
  if (gmc.ok) {
    return { ok: true, cents: gmc.amountCents, currency: gmc.currency };
  }
  try {
    const cents = parseMoneyToCents(rawPrice, 'price');
    if (cents > 0n) return { ok: true, cents, currency: 'UNKNOWN' };
  } catch {
    // ignore malformed price here
  }
  return { ok: false, cents: null, currency: null };
}

/**
 * Derive a base title stem by stripping trailing color/size suffixes to spot ungrouped siblings.
 */
function titleBaseStem(title, color, size) {
  let s = title.toLowerCase();
  for (const attr of [color, size]) {
    const a = String(attr ?? '').trim().toLowerCase();
    if (a && a.length >= 2) {
      s = s.replace(new RegExp(`(?:^|[\\s,\\-/|()])${a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[\\s,\\-/|()])`, 'gi'), ' ');
    }
  }
  return s.replace(/[^a-z0-9]+/g, ' ').trim();
}

export function auditVariantAttributeMatrix(input) {
  if (!input || typeof input !== 'object') {
    throw new DomainError('INVALID_INPUT', 'Input object is required.');
  }

  const targetCountry = String(input.targetCountry ?? 'US').trim().toUpperCase();
  if (!TARGET_COUNTRIES.includes(targetCountry)) {
    throw new DomainError(
      'INVALID_COUNTRY',
      `targetCountry must be one of: ${TARGET_COUNTRIES.join(', ')}.`,
    );
  }
  const strictApparelCountry = STRICT_APPAREL_COUNTRIES.has(targetCountry);

  const priceSpreadWarnRatio = input.priceSpreadWarnRatio ?? 3.0;
  if (typeof priceSpreadWarnRatio !== 'number' || !Number.isFinite(priceSpreadWarnRatio) || priceSpreadWarnRatio <= 1) {
    throw new DomainError('INVALID_INPUT', 'priceSpreadWarnRatio must be a finite number strictly greater than 1.');
  }
  const spreadThresholdScaled = BigInt(Math.round(priceSpreadWarnRatio * 100));

  let records = [];
  if (Array.isArray(input.variants) && input.variants.length > 0) {
    if (input.variants.length > MAX_FEED_ROWS) {
      throw new DomainError('ROW_LIMIT_EXCEEDED', `variants array exceeds maximum limit of ${MAX_FEED_ROWS} rows.`);
    }
    records = input.variants.map((v, i) => normalizeVariantRecord(v, i));
  } else if (typeof input.feedText === 'string' && input.feedText.trim().length > 0) {
    const parsed = parseMerchantFeed(input.feedText, input.format ?? 'auto');
    records = parsed.items.map((v, i) => normalizeVariantRecord(v, i));
  } else {
    throw new DomainError(
      'EMPTY_INPUT',
      'Provide either a non-empty "variants" array or a non-empty "feedText" (CSV/TSV/XML) catalog.',
    );
  }

  // Determine apparel enforcement mode
  const explicitApparel = typeof input.isApparel === 'boolean' ? input.isApparel : null;
  const autoDetectedApparel = records.some(
    (r) =>
      r.gender ||
      r.age_group ||
      r.size ||
      r.size_system ||
      APPAREL_HINT_RE.test(`${r.title} ${r.category}`),
  );
  const apparelMode = explicitApparel !== null ? explicitApparel : autoDetectedApparel;

  const findings = [];
  const groupsMap = safeDict();
  const seenIds = safeDict();
  const ungroupedItems = [];
  const stemCounts = safeDict();

  let duplicateIdCount = 0;
  let missingApparelAttrItemCount = 0;
  let invalidEnumCount = 0;

  for (let idx = 0; idx < records.length; idx++) {
    const item = records[idx];
    const itemLabel = item.id || `row_${idx + 1}`;

    if (!item.id) {
      findings.push({
        ruleId: 'MISSING_VARIANT_ID',
        severity: 'error',
        itemGroupId: item.item_group_id || null,
        affectedIds: [itemLabel],
        affectedCount: 1,
        message: `Row ${idx + 1} is missing a unique "id" attribute.`,
        fix: 'Assign a unique SKU id to every product variant.',
      });
    } else if (safeDictHas(seenIds, item.id)) {
      duplicateIdCount++;
      findings.push({
        ruleId: 'DUPLICATE_VARIANT_ID',
        severity: 'error',
        itemGroupId: item.item_group_id || null,
        affectedIds: [item.id],
        affectedCount: 2,
        message: `Duplicate variant id "${item.id}" appears multiple times in the catalog.`,
        fix: 'Ensure every variant row has a unique id.',
      });
    } else {
      safeDictSet(seenIds, item.id, idx + 1);
    }

    // Track title stem across catalog to detect ungrouped sibling variants
    if (item.title) {
      const stem = titleBaseStem(item.title, item.color, item.size);
      if (stem) {
        if (!safeDictHas(stemCounts, stem)) safeDictSet(stemCounts, stem, []);
        stemCounts[stem].push(item);
      }
    }

    // Country-mandatory apparel checks
    if (apparelMode) {
      const missingAttrs = [];
      if (!item.color) missingAttrs.push('color');
      if (!item.size) missingAttrs.push('size');
      if (!item.gender) missingAttrs.push('gender');
      if (!item.age_group) missingAttrs.push('age_group');

      if (missingAttrs.length > 0) {
        missingApparelAttrItemCount++;
        findings.push({
          ruleId: strictApparelCountry ? 'MISSING_MANDATORY_APPAREL_ATTRIBUTES' : 'MISSING_RECOMMENDED_APPAREL_ATTRIBUTES',
          severity: strictApparelCountry ? 'error' : 'warning',
          itemGroupId: item.item_group_id || null,
          affectedIds: [itemLabel],
          affectedCount: 1,
          message: `Variant "${itemLabel}" is missing ${strictApparelCountry ? `mandatory (${targetCountry})` : 'recommended'} apparel attribute(s): ${missingAttrs.join(', ')}.`,
          fix: `Populate ${missingAttrs.join(', ')} for apparel listings targeting ${targetCountry}.`,
        });
      }

      if (item.gender && !VALID_GENDERS.has(item.gender.toLowerCase())) {
        invalidEnumCount++;
        findings.push({
          ruleId: 'INVALID_GENDER_ENUM',
          severity: 'error',
          itemGroupId: item.item_group_id || null,
          affectedIds: [itemLabel],
          affectedCount: 1,
          message: `Variant "${itemLabel}" has invalid gender "${item.gender}". Allowed: male, female, unisex.`,
          fix: 'Map gender strictly to male, female, or unisex.',
        });
      }

      if (item.age_group && !VALID_AGE_GROUPS.has(item.age_group.toLowerCase())) {
        invalidEnumCount++;
        findings.push({
          ruleId: 'INVALID_AGE_GROUP_ENUM',
          severity: 'error',
          itemGroupId: item.item_group_id || null,
          affectedIds: [itemLabel],
          affectedCount: 1,
          message: `Variant "${itemLabel}" has invalid age_group "${item.age_group}". Allowed: newborn, infant, toddler, kids, adult.`,
          fix: 'Map age_group strictly to newborn, infant, toddler, kids, or adult.',
        });
      }

      if (item.size_system) {
        const sysUpper = item.size_system.toUpperCase();
        if (!VALID_SIZE_SYSTEMS.has(sysUpper)) {
          invalidEnumCount++;
          findings.push({
            ruleId: 'INVALID_SIZE_SYSTEM',
            severity: 'error',
            itemGroupId: item.item_group_id || null,
            affectedIds: [itemLabel],
            affectedCount: 1,
            message: `Variant "${itemLabel}" has invalid size_system "${item.size_system}".`,
            fix: 'Use a valid GMC size_system code: US, UK, EU, DE, FR, JP, CN, IT, BR, MEX, or AU.',
          });
        } else if (
          COUNTRY_EXPECTED_SIZE_SYSTEM[targetCountry] &&
          sysUpper !== COUNTRY_EXPECTED_SIZE_SYSTEM[targetCountry]
        ) {
          findings.push({
            ruleId: 'SIZE_SYSTEM_COUNTRY_MISMATCH',
            severity: 'warning',
            itemGroupId: item.item_group_id || null,
            affectedIds: [itemLabel],
            affectedCount: 1,
            message: `Variant "${itemLabel}" uses size_system "${sysUpper}" while targeting ${targetCountry} (expected "${COUNTRY_EXPECTED_SIZE_SYSTEM[targetCountry]}").`,
            fix: `Align size_system with ${targetCountry} (${COUNTRY_EXPECTED_SIZE_SYSTEM[targetCountry]}) or ensure shoppers understand sizing conversion.`,
          });
        }
      }
    }

    if (item.item_group_id) {
      if (item.item_group_id.length > 50) {
        findings.push({
          ruleId: 'ITEM_GROUP_ID_EXCEEDS_50_CHARS',
          severity: 'error',
          itemGroupId: item.item_group_id,
          affectedIds: [itemLabel],
          affectedCount: 1,
          message: `item_group_id "${item.item_group_id.slice(0, 30)}..." exceeds GMC 50-char limit.`,
          fix: 'Shorten item_group_id to <= 50 characters consistently across all sibling variants.',
        });
      }
      if (!safeDictHas(groupsMap, item.item_group_id)) {
        safeDictSet(groupsMap, item.item_group_id, []);
      }
      groupsMap[item.item_group_id].push(item);
    } else {
      ungroupedItems.push(item);
    }
  }

  // Detect orphaned variants (missing item_group_id when variant attributes or sibling stems exist)
  let orphanedVariantCount = 0;
  for (const item of ungroupedItems) {
    const stem = item.title ? titleBaseStem(item.title, item.color, item.size) : '';
    const stemSiblings = stem && safeDictHas(stemCounts, stem) ? stemCounts[stem] : [];
    const hasVariantAttrs = Boolean(item.color || item.size || item.material || item.pattern);
    const hasGroupedSibling = stemSiblings.some((s) => Boolean(s.item_group_id));

    if (hasGroupedSibling || stemSiblings.length > 1 || (apparelMode && hasVariantAttrs)) {
      orphanedVariantCount++;
      findings.push({
        ruleId: 'ORPHANED_VARIANT_MISSING_GROUP_ID',
        severity: strictApparelCountry && apparelMode ? 'error' : 'warning',
        itemGroupId: null,
        affectedIds: [item.id || item.title || 'unknown'],
        affectedCount: 1,
        message: hasGroupedSibling
          ? `Variant "${item.id}" is missing item_group_id even though sibling product(s) share the same title stem ("${stem}").`
          : `Variant "${item.id}" has variant attributes (${[item.color, item.size].filter(Boolean).join('/') || 'apparel'}) without an item_group_id.`,
        fix: 'Assign a shared parent item_group_id to link all color/size variants into a unified Shopping listing.',
      });
    }
  }

  // Per-group matrix audit
  const groupSummaries = [];
  let duplicateTitleGroupCount = 0;
  let sharedColorImageGroupCount = 0;
  let duplicateComboGroupCount = 0;
  let inconsistentGroupCount = 0;
  let priceSpreadAnomalyCount = 0;
  let singletonGroupCount = 0;

  for (const groupId of Object.keys(groupsMap)) {
    const groupItems = groupsMap[groupId];
    const groupFindingsBefore = findings.length;

    const distinctColors = new Set();
    const distinctSizes = new Set();
    const distinctImages = new Set();
    const distinctGenders = new Set();
    const distinctAgeGroups = new Set();
    const distinctCurrencies = new Set();

    const titleMap = safeDict();
    const imageToColors = safeDict();
    const comboMap = safeDict();

    let minPriceCents = null;
    let maxPriceCents = null;

    for (const item of groupItems) {
      const id = item.id || '(no-id)';
      const colorKey = item.color.toLowerCase();
      const sizeKey = item.size.toLowerCase();
      const titleKey = item.title.toLowerCase();
      const imageKey = item.image_link;

      if (colorKey) distinctColors.add(colorKey);
      if (sizeKey) distinctSizes.add(sizeKey);
      if (imageKey) distinctImages.add(imageKey);
      if (item.gender) distinctGenders.add(item.gender.toLowerCase());
      if (item.age_group) distinctAgeGroups.add(item.age_group.toLowerCase());

      if (titleKey) {
        if (!safeDictHas(titleMap, titleKey)) safeDictSet(titleMap, titleKey, []);
        titleMap[titleKey].push(id);
      }

      if (imageKey && colorKey) {
        if (!safeDictHas(imageToColors, imageKey)) safeDictSet(imageToColors, imageKey, new Set());
        imageToColors[imageKey].add(colorKey);
      }

      const comboKey = `${colorKey}|${sizeKey}|${item.material.toLowerCase()}|${item.pattern.toLowerCase()}`;
      if (colorKey || sizeKey || item.material || item.pattern) {
        if (!safeDictHas(comboMap, comboKey)) safeDictSet(comboMap, comboKey, []);
        comboMap[comboKey].push(id);
      }

      const parsedPrice = parseVariantPriceCents(item.price);
      if (parsedPrice.ok) {
        if (parsedPrice.currency !== 'UNKNOWN') distinctCurrencies.add(parsedPrice.currency);
        if (minPriceCents === null || parsedPrice.cents < minPriceCents) minPriceCents = parsedPrice.cents;
        if (maxPriceCents === null || parsedPrice.cents > maxPriceCents) maxPriceCents = parsedPrice.cents;
      }
    }

    // Singleton group warning
    if (groupItems.length === 1) {
      singletonGroupCount++;
      findings.push({
        ruleId: 'SINGLETON_ITEM_GROUP',
        severity: 'info',
        itemGroupId: groupId,
        affectedIds: [groupItems[0].id || '(no-id)'],
        affectedCount: 1,
        message: `item_group_id "${groupId}" contains only 1 variant (verify sibling variants were not accidentally filtered out).`,
        fix: 'Confirm whether sibling SKUs are missing from the export; single non-variant items do not require item_group_id.',
      });
    }

    // Duplicate identical titles across multiple variants in the same group
    const dupTitleIds = [];
    for (const tk of Object.keys(titleMap)) {
      if (titleMap[tk].length > 1) {
        dupTitleIds.push(...titleMap[tk]);
      }
    }
    if (dupTitleIds.length > 0) {
      duplicateTitleGroupCount++;
      findings.push({
        ruleId: 'DUPLICATE_VARIANT_TITLES',
        severity: 'warning',
        itemGroupId: groupId,
        affectedIds: dupTitleIds.slice(0, 10),
        affectedCount: dupTitleIds.length,
        message: `Group "${groupId}" has ${dupTitleIds.length} variants sharing an identical product title without variant differentiators.`,
        fix: 'Append distinct color/size/material attributes to each variant title to improve Shopping CTR and relevance.',
      });
    }

    // Shared single image across distinct colors
    let hasSharedColorImage = false;
    for (const imgUrl of Object.keys(imageToColors)) {
      const colors = [...imageToColors[imgUrl]];
      if (colors.length > 1) {
        hasSharedColorImage = true;
        findings.push({
          ruleId: 'SHARED_IMAGE_ACROSS_COLORS',
          severity: 'error',
          itemGroupId: groupId,
          affectedIds: groupItems.filter((it) => it.image_link === imgUrl).map((it) => it.id || '(no-id)').slice(0, 10),
          affectedCount: colors.length,
          message: `Group "${groupId}" reuses the same image_link across ${colors.length} distinct colors (${colors.join(', ')}).`,
          fix: 'Supply a unique color-matched image_link for every color variant so shoppers see the exact color they click.',
        });
      }
    }
    if (hasSharedColorImage) sharedColorImageGroupCount++;

    // Duplicate identical variant attribute combinations inside same group
    const dupComboIds = [];
    for (const ck of Object.keys(comboMap)) {
      if (comboMap[ck].length > 1) {
        dupComboIds.push(...comboMap[ck]);
      }
    }
    if (dupComboIds.length > 0) {
      duplicateComboGroupCount++;
      findings.push({
        ruleId: 'DUPLICATE_VARIANT_COMBINATION',
        severity: 'error',
        itemGroupId: groupId,
        affectedIds: dupComboIds.slice(0, 10),
        affectedCount: dupComboIds.length,
        message: `Group "${groupId}" has multiple SKUs (${dupComboIds.slice(0, 5).join(', ')}) with identical color/size/material/pattern values.`,
        fix: 'Ensure every SKU within an item_group_id differs by at least one variant attribute (color, size, material, or pattern).',
      });
    }

    // Inconsistent grouping: mixed gender or age_group inside same item_group_id
    let groupInconsistent = false;
    if (distinctGenders.size > 1) {
      groupInconsistent = true;
      findings.push({
        ruleId: 'INCONSISTENT_GROUP_GENDER',
        severity: 'error',
        itemGroupId: groupId,
        affectedIds: groupItems.map((it) => it.id || '(no-id)').slice(0, 10),
        affectedCount: groupItems.length,
        message: `Group "${groupId}" mixes conflicting genders (${[...distinctGenders].join(', ')}) under a single item_group_id.`,
        fix: 'Split men’s, women’s, and unisex lines into distinct item_group_id values unless genuinely unisex.',
      });
    }
    if (distinctAgeGroups.size > 1) {
      groupInconsistent = true;
      findings.push({
        ruleId: 'INCONSISTENT_GROUP_AGE_GROUP',
        severity: 'error',
        itemGroupId: groupId,
        affectedIds: groupItems.map((it) => it.id || '(no-id)').slice(0, 10),
        affectedCount: groupItems.length,
        message: `Group "${groupId}" mixes conflicting age_groups (${[...distinctAgeGroups].join(', ')}) under one item_group_id.`,
        fix: 'Assign separate item_group_id values for adult vs kids/toddler/infant products.',
      });
    }
    if (distinctCurrencies.size > 1) {
      groupInconsistent = true;
      findings.push({
        ruleId: 'INCONSISTENT_GROUP_CURRENCY',
        severity: 'error',
        itemGroupId: groupId,
        affectedIds: groupItems.map((it) => it.id || '(no-id)').slice(0, 10),
        affectedCount: groupItems.length,
        message: `Group "${groupId}" mixes multiple currencies (${[...distinctCurrencies].join(', ')}).`,
        fix: 'Use one consistent ISO-4217 currency across all variants targeting the same country.',
      });
    }
    if (groupInconsistent) inconsistentGroupCount++;

    // Exact BigInt variant price spread anomaly check
    let priceSpreadRatio = null;
    if (minPriceCents !== null && maxPriceCents !== null && minPriceCents > 0n) {
      priceSpreadRatio = ratioNumber(maxPriceCents, minPriceCents, 2);
      if (maxPriceCents * 100n >= minPriceCents * spreadThresholdScaled) {
        priceSpreadAnomalyCount++;
        findings.push({
          ruleId: 'VARIANT_PRICE_SPREAD_ANOMALY',
          severity: 'warning',
          itemGroupId: groupId,
          affectedIds: groupItems.map((it) => it.id || '(no-id)').slice(0, 10),
          affectedCount: groupItems.length,
          message: `Group "${groupId}" has an extreme ${priceSpreadRatio}x price spread (${centsToUsd(minPriceCents)} to ${centsToUsd(maxPriceCents)}, threshold ${priceSpreadWarnRatio}x).`,
          fix: 'Verify accessories, replacement parts, or multi-packs are not misgrouped under the same item_group_id as the main product.',
        });
      }
    }

    groupSummaries.push({
      itemGroupId: groupId,
      variantCount: groupItems.length,
      distinctColors: [...distinctColors].sort(),
      distinctSizes: [...distinctSizes].sort(),
      distinctImageCount: distinctImages.size,
      minPriceCents: minPriceCents !== null ? bigIntToSafeNumber(minPriceCents) : null,
      maxPriceCents: maxPriceCents !== null ? bigIntToSafeNumber(maxPriceCents) : null,
      priceSpreadRatio,
      issueCount: findings.length - groupFindingsBefore,
    });
  }

  const sortedFindings = sortFindings(findings);
  const errorCount = sortedFindings.filter((f) => f.severity === 'error').length;
  const warningCount = sortedFindings.filter((f) => f.severity === 'warning').length;
  const infoCount = sortedFindings.filter((f) => f.severity === 'info').length;

  const score =
    errorCount === 0 && warningCount === 0
      ? 100
      : clampScore(100 - Math.min(75, errorCount * 14) - Math.min(20, warningCount * 6));
  const grade = scoreToGrade(score);

  const structured = {
    targetCountry,
    strictApparelCountry,
    apparelMode,
    score,
    grade,
    summary: {
      totalItems: records.length,
      groupCount: groupSummaries.length,
      orphanedVariantCount,
      singletonGroupCount,
      duplicateIdCount,
      missingApparelAttrItemCount,
      invalidEnumCount,
      duplicateTitleGroupCount,
      sharedColorImageGroupCount,
      duplicateComboGroupCount,
      inconsistentGroupCount,
      priceSpreadAnomalyCount,
      errorCount,
      warningCount,
      infoCount,
    },
    groups: groupSummaries,
    findings: sortedFindings,
  };

  const lines = [
    `Variant Attribute Matrix Audit (${targetCountry}${strictApparelCountry ? ' — Strict Apparel Country' : ''}, ${records.length} SKUs across ${groupSummaries.length} group${groupSummaries.length === 1 ? '' : 's'}) — Score: ${score}/100 (Grade ${grade}):`,
    `- Errors: ${errorCount} | Warnings: ${warningCount} | Orphaned variants: ${orphanedVariantCount} | Shared color images: ${sharedColorImageGroupCount} | Price spread anomalies: ${priceSpreadAnomalyCount}`,
  ];
  for (const f of sortedFindings.slice(0, 5)) {
    lines.push(`- [${f.severity.toUpperCase()}] ${f.ruleId}: ${f.message}`);
  }

  return { structured, summaryText: lines.join('\n') };
}
