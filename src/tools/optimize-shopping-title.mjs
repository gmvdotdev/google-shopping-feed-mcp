/**
 * Tool 3: optimize_shopping_title
 * Deterministic Google Shopping / Performance Max title grader (0-100) and
 * vertical-aware compliant rewrite generator (apparel, electronics, beauty_health,
 * home_garden, consumables, general).
 */

import { DomainError, clampScore, scoreToGrade, sortFindings } from '../lib/common.mjs';

export const SUPPORTED_VERTICALS = [
  'apparel',
  'electronics',
  'beauty_health',
  'home_garden',
  'consumables',
  'general',
];

export const HARD_TITLE_CHAR_CAP = 150;
export const MOBILE_FRONTLOAD_WINDOW = 70;

const ALLOWED_ACRONYMS = new Set([
  'USB', 'LED', 'LCD', 'OLED', 'QLED', 'HDMI', 'RGB', 'SPF', 'UVA', 'UVB', 'UV',
  'BPA', 'IPX', 'IP67', 'IP68', 'ANC', 'GPS', 'NFC', 'WIFI', 'RAM', 'SSD', 'HDD',
  'CPU', 'GPU', 'DPI', 'FPS', 'GHZ', 'MHZ', 'HDR', 'UHD', 'FHD', 'TV', 'AC', 'DC',
  'XXS', 'XS', 'XL', 'XXL', 'XXXL', '2XL', '3XL', '4XL', 'USA', 'UK', 'EU', 'JP',
  'AHA', 'BHA', 'PHA', 'CBD', 'THC', 'FDA', 'EPA', 'NSF', 'UL', 'CE', 'DIY', 'BBQ',
  'SUV', 'RV', 'ATV', 'PRO', 'MAX', 'GT', 'SE', 'XS', '4K', '5G', '8K', '3D', '2D',
  'PC', 'OS', 'IOS', 'PDF', 'MP3', 'AAC', 'FM', 'AM', 'RF', 'IR', 'AI', 'AR', 'VR',
  'OZ', 'ML', 'LB', 'KG', 'CM', 'MM', 'FT', 'IN', 'GB', 'TB', 'MB', 'MAH', 'RPM', 'PSI',
]);

const STOPWORDS = new Set([
  'a', 'an', 'and', 'as', 'at', 'by', 'for', 'from', 'in', 'into', 'of', 'on', 'or', 'the', 'to', 'with', 'without',
]);

const PROMO_PATTERNS = [
  { id: 'free_shipping', regex: /\bfree\s+(?:shipping|delivery|returns?)\b/gi, label: 'Free Shipping / Delivery' },
  { id: 'percent_off', regex: /\b\d{1,3}\s*%\s*off\b/gi, label: 'Percentage-off promo' },
  { id: 'save_money', regex: /\bsave\s+\$?\d+(?:\.\d{1,2})?%?\b/gi, label: 'Save $/% promo' },
  { id: 'best_seller', regex: /\b(?:best\s*seller|bestselling|#1\s*rated|top\s*rated|number\s*one)\b/gi, label: 'Superlative / Best Seller claim' },
  { id: 'sale_clearance', regex: /\b(?:on\s+sale|mega\s+sale|flash\s+sale|clearance|hot\s+deal|limited\s+time|buy\s+now|act\s+now|lowest\s+price|cheap(?:est)?|discount(?:ed)?|promo(?:tion)?|new\s+arrival)\b/gi, label: 'Promotional callout' },
];

// Gimmick Unicode symbols: stars, checkmarks, arrows, emojis, decorative brackets, trade marks
const GIMMICK_UNICODE_RE = /[\u2600-\u27BF\u{1F300}-\u{1FAFF}\u25A0-\u25FF\u3010\u3011\u2122\u00AE\u00A9\u2022\u25CF\u2605\u2606\u2713\u2714\u2728\u2764]/gu;

const VERTICAL_FORMULAS = Object.freeze({
  apparel: 'Brand + Gender + Product Type + Color + Size + Material',
  electronics: 'Brand + Model/MPN + Product Type + Spec/Capacity + Color',
  beauty_health: 'Brand + Product Type + Spec/Scent + Size/Capacity + Pack Size',
  home_garden: 'Brand + Product Type + Material + Size/Dimensions + Color + Style',
  consumables: 'Brand + Product Type + Flavor/Scent + Size/Weight + Pack Size',
  general: 'Brand + Product Type + Model/Spec + Color + Size/Material',
});

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsTokenInsensitive(haystack, needle) {
  const n = String(needle ?? '').trim();
  if (!n) return false;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(n)}(?:$|[^a-z0-9])`, 'i');
  return re.test(haystack);
}

function toCleanTitleCase(str) {
  const cleaned = String(str ?? '').trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  return cleaned
    .split(' ')
    .map((word, idx) => {
      const bare = word.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
      const upper = bare.toUpperCase();
      if (ALLOWED_ACRONYMS.has(upper)) {
        return word.toUpperCase();
      }
      // Preserve intentional mixed case like iPhone, eBike, AirPods, MacBook, USB-C
      if (/[a-z][A-Z]/.test(word) || /\d+[A-Za-z]/.test(word)) {
        return word;
      }
      const lower = word.toLowerCase();
      if (idx > 0 && STOPWORDS.has(lower)) {
        return lower;
      }
      if (/^[A-Z]{2,}$/.test(bare) && !ALLOWED_ACRONYMS.has(bare)) {
        return lower.charAt(0).toUpperCase() + lower.slice(1);
      }
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

/**
 * Strip policy-violating promotional claims, exclamation marks, gimmick Unicode, and shouting.
 */
function sanitizeCoreTitle(raw) {
  let text = String(raw ?? '');
  text = text.replace(GIMMICK_UNICODE_RE, ' ');
  for (const p of PROMO_PATTERNS) {
    text = text.replace(p.regex, ' ');
  }
  text = text.replace(/!+/g, ' ');
  text = text.replace(/\?{2,}/g, ' ');
  text = text.replace(/[*~]+/g, ' ');
  text = text.replace(/[|]+/g, ' - ');
  text = text.replace(/\(\s*\)|\[\s*\]/g, ' ');
  text = text.replace(/\s*[-–—,/:]+\s*$/g, '');
  text = text.replace(/^\s*[-–—,/:]+\s*/g, '');
  text = text.replace(/\s{2,}/g, ' ').trim();
  return toCleanTitleCase(text);
}

function truncateCleanly(str, maxLen) {
  const s = str.trim().replace(/\s+/g, ' ');
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  const trimmed = lastSpace > Math.floor(maxLen * 0.6) ? cut.slice(0, lastSpace) : cut;
  return trimmed.replace(/[-–—,/:(\s]+$/, '').trim();
}

function appendUniquePart(parts, candidate) {
  const val = String(candidate ?? '').trim();
  if (!val) return;
  const joined = parts.join(' ');
  if (containsTokenInsensitive(joined, val)) return;
  parts.push(val);
}

function buildVariantTitle(orderedParts, { maxLen = HARD_TITLE_CHAR_CAP, separator = ', ', leadCount = 3 } = {}) {
  const cleanParts = [];
  for (const raw of orderedParts) {
    const clean = sanitizeCoreTitle(raw);
    if (!clean) continue;
    appendUniquePart(cleanParts, clean);
  }
  if (cleanParts.length === 0) return '';

  const lead = cleanParts.slice(0, leadCount).join(' ');
  const tail = cleanParts.slice(leadCount);
  const combined = tail.length > 0 ? `${lead} - ${tail.join(separator)}` : lead;
  return truncateCleanly(combined, maxLen);
}

export function optimizeShoppingTitle(input) {
  if (!input || typeof input !== 'object') {
    throw new DomainError('INVALID_INPUT', 'Input object is required.');
  }
  if (typeof input.title !== 'string' || input.title.trim().length === 0) {
    throw new DomainError('EMPTY_INPUT', 'Field "title" is required and must be a non-empty string.');
  }
  if (input.title.length > 2000) {
    throw new DomainError('PAYLOAD_TOO_LARGE', 'Field "title" exceeds 2,000 characters.');
  }

  const vertical = input.vertical ?? 'general';
  if (!SUPPORTED_VERTICALS.includes(vertical)) {
    throw new DomainError(
      'INVALID_VERTICAL',
      `vertical must be one of: ${SUPPORTED_VERTICALS.join(', ')}.`,
    );
  }

  const title = input.title.trim();
  const brand = typeof input.brand === 'string' ? input.brand.trim() : '';
  const productType = typeof input.productType === 'string' ? input.productType.trim() : '';
  const attrs = input.attributes && typeof input.attributes === 'object' ? input.attributes : {};

  const charCount = title.length;
  const mobilePreview70 = title.slice(0, MOBILE_FRONTLOAD_WINDOW);
  const findings = [];
  const policyViolations = [];
  let score = 100;

  // 1. 150-char hard cap & 70-char front-loading window
  if (charCount > HARD_TITLE_CHAR_CAP) {
    score -= 22;
    findings.push({
      ruleId: 'TITLE_EXCEEDS_150_CHARS',
      severity: 'critical',
      message: `Title is ${charCount} chars, exceeding Google Merchant Center's 150-character hard limit by ${charCount - HARD_TITLE_CHAR_CAP} chars.`,
      fix: 'Trim title to <= 150 characters so GMC does not truncate or disapprove.',
    });
  } else if (charCount < 25) {
    score -= 14;
    findings.push({
      ruleId: 'TITLE_UNDER_OPTIMIZED_LENGTH',
      severity: 'medium',
      message: `Title is only ${charCount} chars; optimal Shopping titles use 60–120 chars of high-intent search attributes.`,
      fix: 'Add brand, product type, and key differentiators (color, size, material, model, or pack size).',
    });
  }

  // 2. Promotional text policy violations
  const matchedPromos = [];
  for (const p of PROMO_PATTERNS) {
    p.regex.lastIndex = 0;
    const m = title.match(p.regex);
    if (m) {
      matchedPromos.push(...m.map((s) => s.trim()));
    }
  }
  if (matchedPromos.length > 0) {
    score -= 25;
    policyViolations.push('promotional_text');
    findings.push({
      ruleId: 'GMC_POLICY_PROMOTIONAL_TEXT',
      severity: 'critical',
      message: `Contains GMC-prohibited promotional text: ${[...new Set(matchedPromos)].join(', ')}.`,
      fix: 'Remove all price, discount, shipping, and superlative claims from titles; configure Merchant Center Promotions instead.',
    });
  }

  // 3. Exclamation marks & gimmick punctuation
  if (title.includes('!')) {
    score -= 12;
    policyViolations.push('exclamation_marks');
    findings.push({
      ruleId: 'GMC_POLICY_EXCLAMATION_MARKS',
      severity: 'high',
      message: 'Title contains exclamation mark(s) ("!"), which violates GMC editorial capitalization/punctuation policy.',
      fix: 'Remove all exclamation marks from product titles.',
    });
  }

  // 4. Gimmick Unicode symbols & emojis
  GIMMICK_UNICODE_RE.lastIndex = 0;
  const gimmickMatches = title.match(GIMMICK_UNICODE_RE) ?? [];
  if (gimmickMatches.length > 0) {
    score -= 15;
    policyViolations.push('gimmick_unicode');
    findings.push({
      ruleId: 'GMC_POLICY_GIMMICK_SYMBOLS',
      severity: 'high',
      message: `Contains gimmick Unicode symbols/emojis (${[...new Set(gimmickMatches)].slice(0, 6).join(' ')}) prohibited in Shopping titles.`,
      fix: 'Use standard ASCII alphanumeric characters, hyphens, and commas only.',
    });
  }

  // 5. Excessive ALL CAPS check (ignoring valid acronyms & brand name)
  const words = title.split(/\s+/).filter(Boolean);
  const brandUpperSet = new Set(brand.toUpperCase().split(/\s+/).filter(Boolean));
  const shoutingWords = [];
  let alphaCount = 0;
  let upperCount = 0;
  for (let i = 0; i < title.length; i++) {
    const code = title.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      alphaCount++;
      upperCount++;
    } else if (code >= 97 && code <= 122) {
      alphaCount++;
    }
  }
  for (const w of words) {
    const bare = w.replace(/[^A-Za-z0-9]/g, '');
    if (bare.length >= 3 && /^[A-Z]+$/.test(bare) && !ALLOWED_ACRONYMS.has(bare) && !brandUpperSet.has(bare)) {
      shoutingWords.push(bare);
    }
  }
  const uppercaseRatio = alphaCount > 0 ? upperCount / alphaCount : 0;
  if (shoutingWords.length >= 2 || (alphaCount >= 12 && uppercaseRatio > 0.45)) {
    score -= 16;
    policyViolations.push('excessive_all_caps');
    findings.push({
      ruleId: 'GMC_POLICY_EXCESSIVE_CAPS',
      severity: 'high',
      message: `Excessive ALL-CAPS capitalization (${Math.round(uppercaseRatio * 100)}% uppercase; shouting words: ${shoutingWords.slice(0, 5).join(', ') || 'entire title'}).`,
      fix: 'Use clean Title Case and reserve uppercase strictly for recognized acronyms (USB, SPF, XL) or brand trademarks.',
    });
  }

  // 6. Keyword stuffing / delimiter spam
  const tokenCounts = Object.create(null);
  const stuffedTokens = [];
  for (const w of words) {
    const norm = w.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (norm.length < 3 || STOPWORDS.has(norm)) continue;
    const next = (tokenCounts[norm] ?? 0) + 1;
    tokenCounts[norm] = next;
    if (next === 3) stuffedTokens.push(norm);
  }
  const pipeOrCommaCount = (title.match(/[|,]/g) ?? []).length;
  if (stuffedTokens.length > 0 || pipeOrCommaCount >= 5) {
    score -= 12;
    policyViolations.push('keyword_stuffing');
    findings.push({
      ruleId: 'KEYWORD_STUFFING',
      severity: 'medium',
      message:
        stuffedTokens.length > 0
          ? `Repeated keyword(s) detected >= 3 times: ${stuffedTokens.join(', ')}.`
          : `Excessive list delimiters (${pipeOrCommaCount} pipes/commas) resemble keyword stuffing.`,
      fix: 'Keep titles natural and non-repetitive; list each attribute once in canonical vertical order.',
    });
  }

  // 7. Brand, productType, attribute presence & 70-char mobile front-loading
  const brandPresent = brand ? containsTokenInsensitive(title, brand) : null;
  const brandIn70 = brand ? containsTokenInsensitive(mobilePreview70, brand) : null;
  const productTypePresent = productType ? containsTokenInsensitive(title, productType) : null;
  const productTypeIn70 = productType ? containsTokenInsensitive(mobilePreview70, productType) : null;

  if (brand && !brandPresent) {
    score -= 10;
    findings.push({
      ruleId: 'MISSING_BRAND_IN_TITLE',
      severity: 'medium',
      message: `Brand "${brand}" is missing from the Shopping title.`,
      fix: `Front-load "${brand}" at the beginning of the title to capture branded and high-intent queries.`,
    });
  } else if (brand && brandPresent && !brandIn70) {
    score -= 6;
    findings.push({
      ruleId: 'BRAND_NOT_FRONTLOADED',
      severity: 'low',
      message: `Brand "${brand}" appears after the 70-char mobile/SERP truncation window.`,
      fix: `Move "${brand}" to the start of the title within the first 70 characters.`,
    });
  }

  if (productType && !productTypePresent) {
    score -= 10;
    findings.push({
      ruleId: 'MISSING_PRODUCT_TYPE_IN_TITLE',
      severity: 'medium',
      message: `Core product type "${productType}" is missing from the Shopping title.`,
      fix: `Include "${productType}" inside the first 70 characters for Shopping query matching.`,
    });
  } else if (productType && productTypePresent && !productTypeIn70) {
    score -= 8;
    findings.push({
      ruleId: 'PRODUCT_TYPE_AFTER_70_CHARS',
      severity: 'medium',
      message: `Core product type "${productType}" appears after the 70-character mobile SERP preview window.`,
      fix: `Place "${productType}" inside the first 70 characters so shoppers immediately see what the product is.`,
    });
  }

  const missingAttributes = [];
  const providedAttrKeys = ['color', 'size', 'gender', 'ageGroup', 'material', 'model', 'spec', 'capacity', 'packSize', 'flavor', 'scent', 'style', 'mpn'];
  for (const key of providedAttrKeys) {
    const val = typeof attrs[key] === 'string' ? attrs[key].trim() : '';
    if (val && !containsTokenInsensitive(title, val)) {
      missingAttributes.push(`${key}=${val}`);
    }
  }
  if (missingAttributes.length > 0) {
    score -= Math.min(12, missingAttributes.length * 4);
    findings.push({
      ruleId: 'MISSING_KEY_ATTRIBUTES_IN_TITLE',
      severity: 'low',
      message: `Provided product attributes missing from title: ${missingAttributes.join(', ')}.`,
      fix: `Include variant and specification attributes per the ${vertical} formula (${VERTICAL_FORMULAS[vertical]}).`,
    });
  }

  // 8. Generate 3 vertical-aware compliant rewrite variants
  const cleanBase = sanitizeCoreTitle(title);
  const coreProduct = productType || cleanBase;

  const verticalPartsByType = {
    apparel: [brand, attrs.gender, attrs.ageGroup, coreProduct, attrs.color, attrs.size ? `Size ${attrs.size}` : '', attrs.material, attrs.style],
    electronics: [brand, attrs.model || attrs.mpn, coreProduct, attrs.capacity || attrs.spec, attrs.color],
    beauty_health: [brand, coreProduct, attrs.spec || attrs.scent, attrs.size || attrs.capacity, attrs.packSize],
    home_garden: [brand, coreProduct, attrs.material, attrs.size || attrs.capacity, attrs.color, attrs.style],
    consumables: [brand, coreProduct, attrs.flavor || attrs.scent, attrs.size || attrs.capacity, attrs.packSize],
    general: [brand, coreProduct, attrs.model || attrs.spec, attrs.color, attrs.size || attrs.material, attrs.packSize],
  };

  const orderedParts = verticalPartsByType[vertical].filter(Boolean);
  const hasRichParts = orderedParts.length >= 2;

  const variantStandard = hasRichParts
    ? buildVariantTitle(orderedParts, { maxLen: HARD_TITLE_CHAR_CAP, leadCount: vertical === 'apparel' ? 3 : 2 })
    : truncateCleanly(cleanBase, HARD_TITLE_CHAR_CAP);

  const mobilePriorityParts = [
    brand,
    coreProduct,
    attrs.model || attrs.color || attrs.flavor || attrs.scent || attrs.spec,
    attrs.size || attrs.capacity || attrs.packSize,
    attrs.gender,
    attrs.material,
  ].filter(Boolean);
  const variantMobile = hasRichParts
    ? buildVariantTitle(mobilePriorityParts, { maxLen: HARD_TITLE_CHAR_CAP, leadCount: 2 })
    : truncateCleanly(cleanBase, MOBILE_FRONTLOAD_WINDOW);

  // Concise <= 70-char SERP variant (guaranteed zero mobile truncation)
  const conciseParts = [
    brand,
    attrs.gender,
    coreProduct,
    attrs.color || attrs.model || attrs.flavor || attrs.capacity || attrs.size,
  ].filter(Boolean);
  const variantConcise = hasRichParts
    ? buildVariantTitle(conciseParts, { maxLen: MOBILE_FRONTLOAD_WINDOW, leadCount: 3 })
    : truncateCleanly(cleanBase, MOBILE_FRONTLOAD_WINDOW);

  const rawVariants = [
    {
      strategy: `${vertical}_canonical`,
      label: `Canonical ${vertical} formula (${VERTICAL_FORMULAS[vertical]})`,
      title: variantStandard,
    },
    {
      strategy: 'mobile_frontloaded',
      label: 'Mobile 70-char front-loaded brand + product + differentiator',
      title: variantMobile,
    },
    {
      strategy: 'concise_serp_70',
      label: 'Zero-truncation mobile SERP title (<= 70 chars)',
      title: variantConcise,
    },
  ];

  // Deduplicate identical titles while guaranteeing at least 2 distinct compliant variants when possible
  const seenTitles = new Set();
  const optimizedVariants = [];
  for (const v of rawVariants) {
    if (!v.title) continue;
    const key = v.title.toLowerCase();
    if (seenTitles.has(key)) continue;
    seenTitles.add(key);
    optimizedVariants.push({
      strategy: v.strategy,
      label: v.label,
      title: v.title,
      charCount: v.title.length,
      within150Cap: v.title.length <= HARD_TITLE_CHAR_CAP,
      fits70CharMobileWindow: v.title.length <= MOBILE_FRONTLOAD_WINDOW,
      mobilePreview70: v.title.slice(0, MOBILE_FRONTLOAD_WINDOW),
    });
  }

  // Ensure at least 2 compliant variants even if inputs were minimal
  if (optimizedVariants.length < 2 && cleanBase) {
    const altTitle = truncateCleanly(
      optimizedVariants[0]?.title.length > 65
        ? optimizedVariants[0].title
        : `${brand ? `${brand} ` : ''}${cleanBase}`,
      68,
    );
    if (altTitle && !seenTitles.has(altTitle.toLowerCase())) {
      optimizedVariants.push({
        strategy: 'concise_clean',
        label: 'Compact policy-compliant variant',
        title: altTitle,
        charCount: altTitle.length,
        within150Cap: altTitle.length <= HARD_TITLE_CHAR_CAP,
        fits70CharMobileWindow: altTitle.length <= MOBILE_FRONTLOAD_WINDOW,
        mobilePreview70: altTitle.slice(0, MOBILE_FRONTLOAD_WINDOW),
      });
    }
  }

  const finalScore = clampScore(score);
  const grade = scoreToGrade(finalScore);
  const sortedFindings = sortFindings(findings);

  const structured = {
    vertical,
    verticalFormula: VERTICAL_FORMULAS[vertical],
    originalTitle: title,
    score: finalScore,
    grade,
    compliant: policyViolations.length === 0 && charCount <= HARD_TITLE_CHAR_CAP,
    metrics: {
      charCount,
      hardCap: HARD_TITLE_CHAR_CAP,
      exceeds150Cap: charCount > HARD_TITLE_CHAR_CAP,
      mobileWindow: MOBILE_FRONTLOAD_WINDOW,
      mobilePreview70,
      brandPresent,
      brandIn70,
      productTypePresent,
      productTypeIn70,
      policyViolationCount: policyViolations.length,
      policyViolations,
    },
    findings: sortedFindings,
    optimizedVariants,
  };

  const lines = [
    `Google Shopping Title Optimization (${vertical}) — Score: ${finalScore}/100 (Grade ${grade}, ${structured.compliant ? 'GMC Compliant' : 'Policy/Cap Violations Found'}):`,
    `- Length: ${charCount}/150 chars | Mobile 70-char preview: "${mobilePreview70}"`,
  ];
  if (sortedFindings.length > 0) {
    lines.push(`- Issues (${sortedFindings.length}): ${sortedFindings.map((f) => `${f.ruleId} [${f.severity}]`).join(', ')}`);
  }
  lines.push('- Optimized Compliant Variants:');
  for (const v of optimizedVariants) {
    lines.push(`  * [${v.strategy}] (${v.charCount} chars): ${v.title}`);
  }

  return { structured, summaryText: lines.join('\n') };
}
