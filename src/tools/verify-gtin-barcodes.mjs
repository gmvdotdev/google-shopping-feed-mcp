/**
 * Tool 2: verify_gtin_barcodes
 * Pure deterministic GS1 Modulo-10 check-digit verifier for batches of
 * GTIN-8 (EAN-8), GTIN-12 (UPC-A), GTIN-13 (EAN-13), GTIN-14 (ITF-14), and ISBN-13.
 * Detects invalid lengths, wrong check digits (+ exact expectedCheckDigit & correctedGtin),
 * Excel leading-zero truncation hints, and GMC-restricted prefixes (02, 04, 20-29).
 */

import { DomainError } from '../lib/common.mjs';

export const MAX_GTIN_BATCH = 5_000;

const VALID_LENGTHS = new Set([8, 12, 13, 14]);

/**
 * Compute official GS1 Modulo-10 check digit for a numeric payload string
 * (all digits EXCEPT the trailing check digit).
 * Weights alternate 3, 1, 3, 1... moving right-to-left from the rightmost payload digit.
 */
export function computeGs1CheckDigit(payloadDigits) {
  let sum = 0;
  let weight = 3;
  for (let i = payloadDigits.length - 1; i >= 0; i--) {
    const d = payloadDigits.charCodeAt(i) - 48;
    sum += d * weight;
    weight = weight === 3 ? 1 : 3;
  }
  return (10 - (sum % 10)) % 10;
}

/**
 * Determine canonical GS1 barcode format label from a valid-length digit string.
 */
function classifyGtinFormat(digits) {
  if (digits.length === 8) return 'GTIN-8';
  if (digits.length === 12) return 'GTIN-12';
  if (digits.length === 13) {
    if (digits.startsWith('978') || digits.startsWith('979')) {
      return 'ISBN-13';
    }
    return 'GTIN-13';
  }
  if (digits.length === 14) return 'GTIN-14';
  return 'INVALID';
}

/**
 * Inspect GS1 restricted/in-store/variable-measure prefixes rejected by Google Merchant Center:
 * - 02, 04, 20-29 in EAN-13 space (including UPC-A leading 2 -> 02, leading 4 -> 04,
 *   GTIN-14 packaging-indicator + EAN-13 prefix, and GTIN-8 restricted 02 / 20-29).
 */
function detectRestrictedPrefix(digits) {
  let prefix2 = '';
  if (digits.length === 13) {
    prefix2 = digits.slice(0, 2);
  } else if (digits.length === 12) {
    // UPC-A converts to EAN-13 by prepending '0': leading '2' -> '02', leading '4' -> '04'
    prefix2 = `0${digits[0]}`;
  } else if (digits.length === 14) {
    // GTIN-14 is 1 indicator digit + 13-digit EAN-13 core
    prefix2 = digits.slice(1, 3);
  } else if (digits.length === 8) {
    prefix2 = digits.slice(0, 2);
  } else {
    return null;
  }

  const num = Number.parseInt(prefix2, 10);
  if (prefix2 === '02') {
    return {
      code: '02',
      reason: 'GS1 prefix 02 (UPC-A leading 2 / EAN-13 02x) is reserved for in-store variable-measure items and rejected by Google Merchant Center.',
    };
  }
  if (prefix2 === '04') {
    return {
      code: '04',
      reason: 'GS1 prefix 04 (UPC-A leading 4 / EAN-13 04x) is reserved for retailer in-store restricted circulation and rejected by Google Merchant Center.',
    };
  }
  if (num >= 20 && num <= 29) {
    return {
      code: prefix2,
      reason: `GS1 prefix ${prefix2} (range 20–29) is reserved for restricted in-store / variable-measure barcodes and rejected by Google Merchant Center.`,
    };
  }
  return null;
}

/**
 * Detect likely spreadsheet (Excel/CSV) leading-zero truncation on short digit strings.
 */
function detectExcelLeadingZeroHint(digits) {
  const candidates = [];
  if (digits.length === 11) {
    candidates.push({ targetLen: 12, format: 'GTIN-12', zeros: 1 });
  } else if (digits.length === 10) {
    candidates.push({ targetLen: 12, format: 'GTIN-12', zeros: 2 });
  } else if (digits.length === 7) {
    candidates.push({ targetLen: 8, format: 'GTIN-8', zeros: 1 });
  } else if (digits.length === 6) {
    candidates.push({ targetLen: 8, format: 'GTIN-8', zeros: 2 });
  }

  for (const cand of candidates) {
    const padded = '0'.repeat(cand.zeros) + digits;
    const expected = computeGs1CheckDigit(padded.slice(0, -1));
    const actual = padded.charCodeAt(padded.length - 1) - 48;
    const checkValid = actual === expected;
    if (checkValid || cand.zeros === 1) {
      const restricted = detectRestrictedPrefix(padded);
      return {
        likelyTruncated: true,
        missingLeadingZeros: cand.zeros,
        suggestedGtin: checkValid ? padded : `${padded.slice(0, -1)}${expected}`,
        suggestedFormat: cand.format,
        checkDigitMatchesAfterPadding: checkValid,
        restrictedAfterPadding: Boolean(restricted),
        note: checkValid
          ? `Likely Excel leading-zero truncation (${digits.length} digits): prepending ${cand.zeros} leading zero(s) yields valid ${cand.format} "${padded}". Format the GTIN column as Text before exporting.`
          : `${digits.length}-digit code may be a ${cand.format} truncated by ${cand.zeros} leading zero(s) (padded check digit would be ${expected}).`,
      };
    }
  }
  return null;
}

/**
 * Verify a single GTIN / UPC / EAN / ISBN-13 barcode deterministically.
 */
export function verifySingleGtin(rawInput) {
  const input = String(rawInput ?? '');
  const trimmed = input.trim();

  if (!trimmed) {
    return {
      input,
      normalized: '',
      valid: false,
      checkDigitValid: false,
      format: 'INVALID',
      status: 'empty',
      actualCheckDigit: null,
      expectedCheckDigit: null,
      correctedGtin: null,
      restrictedPrefix: false,
      restrictedPrefixCode: null,
      excelLeadingZeroHint: null,
      issues: ['GTIN value is empty.'],
    };
  }

  // Strip hyphens and internal whitespace cleanly
  const normalized = trimmed.replace(/[-\s]+/g, '');

  if (!/^\d+$/.test(normalized)) {
    return {
      input,
      normalized,
      valid: false,
      checkDigitValid: false,
      format: 'INVALID',
      status: 'invalid_characters',
      actualCheckDigit: null,
      expectedCheckDigit: null,
      correctedGtin: null,
      restrictedPrefix: false,
      restrictedPrefixCode: null,
      excelLeadingZeroHint: null,
      issues: [`Contains non-numeric characters after stripping spaces/hyphens: "${normalized}".`],
    };
  }

  if (!VALID_LENGTHS.has(normalized.length)) {
    const excelHint = detectExcelLeadingZeroHint(normalized);
    const issues = [
      `Invalid GTIN length (${normalized.length} digits). Google Merchant Center accepts 8, 12, 13, or 14 digits.`,
    ];
    if (excelHint) {
      issues.push(excelHint.note);
    }
    return {
      input,
      normalized,
      valid: false,
      checkDigitValid: false,
      format: 'INVALID',
      status: 'invalid_length',
      actualCheckDigit: null,
      expectedCheckDigit: null,
      correctedGtin: excelHint?.checkDigitMatchesAfterPadding ? excelHint.suggestedGtin : null,
      restrictedPrefix: false,
      restrictedPrefixCode: null,
      excelLeadingZeroHint: excelHint,
      issues,
    };
  }

  const format = classifyGtinFormat(normalized);
  const payload = normalized.slice(0, -1);
  const actualCheckDigit = normalized.charCodeAt(normalized.length - 1) - 48;
  const expectedCheckDigit = computeGs1CheckDigit(payload);
  const checkDigitValid = actualCheckDigit === expectedCheckDigit;
  const correctedGtin = checkDigitValid ? normalized : `${payload}${expectedCheckDigit}`;
  const restricted = detectRestrictedPrefix(normalized);

  const issues = [];
  if (!checkDigitValid) {
    issues.push(
      `Invalid GS1 check digit: got ${actualCheckDigit}, expected ${expectedCheckDigit} (corrected ${format}: ${correctedGtin}).`,
    );
  }
  if (restricted) {
    issues.push(restricted.reason);
  }
  if (/^0+$/.test(normalized)) {
    issues.push('All-zero placeholder barcode is not a valid GS1 GTIN.');
  }

  const isPlaceholderAllZero = /^0+$/.test(normalized);
  const valid = checkDigitValid && !restricted && !isPlaceholderAllZero;
  let status = 'valid';
  if (isPlaceholderAllZero) {
    status = 'invalid_placeholder';
  } else if (!checkDigitValid) {
    status = 'invalid_check_digit';
  } else if (restricted) {
    status = 'restricted_prefix';
  }

  return {
    input,
    normalized,
    valid,
    checkDigitValid,
    format,
    status,
    actualCheckDigit,
    expectedCheckDigit,
    correctedGtin: checkDigitValid ? null : correctedGtin,
    restrictedPrefix: Boolean(restricted),
    restrictedPrefixCode: restricted ? restricted.code : null,
    excelLeadingZeroHint: null,
    issues,
  };
}

/**
 * Tool handler for `verify_gtin_barcodes`.
 */
export function verifyGtinBarcodes(input) {
  if (!input || typeof input !== 'object') {
    throw new DomainError('INVALID_INPUT', 'Input object is required.');
  }
  if (!Array.isArray(input.barcodes)) {
    throw new DomainError('INVALID_INPUT', 'Field "barcodes" must be a non-empty array of GTIN/UPC/EAN/ISBN-13 strings.');
  }
  if (input.barcodes.length === 0) {
    throw new DomainError('EMPTY_INPUT', 'Field "barcodes" must contain at least 1 barcode to verify.');
  }
  if (input.barcodes.length > MAX_GTIN_BATCH) {
    throw new DomainError(
      'BATCH_LIMIT_EXCEEDED',
      `Batch size (${input.barcodes.length}) exceeds the maximum limit of ${MAX_GTIN_BATCH} barcodes.`,
      { count: input.barcodes.length, maxBatch: MAX_GTIN_BATCH },
    );
  }

  const results = [];
  let validCount = 0;
  let checkDigitErrorCount = 0;
  let restrictedPrefixCount = 0;
  let invalidLengthCount = 0;
  let invalidCharCount = 0;
  let excelTruncationHintCount = 0;

  for (let i = 0; i < input.barcodes.length; i++) {
    const raw = input.barcodes[i];
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      throw new DomainError(
        'INVALID_INPUT',
        `barcodes[${i}] must be a string (or numeric barcode).`,
      );
    }
    const res = verifySingleGtin(typeof raw === 'number' ? String(raw) : raw);
    results.push(res);

    if (res.valid) validCount++;
    if (!res.checkDigitValid && res.format !== 'INVALID') checkDigitErrorCount++;
    if (res.restrictedPrefix) restrictedPrefixCount++;
    if (res.status === 'invalid_length') invalidLengthCount++;
    if (res.status === 'invalid_characters') invalidCharCount++;
    if (res.excelLeadingZeroHint) excelTruncationHintCount++;
  }

  const total = results.length;
  const invalidCount = total - validCount;
  const passRatePct = Math.round((validCount / total) * 10000) / 100;

  const structured = {
    summary: {
      total,
      validCount,
      invalidCount,
      passRatePct,
      checkDigitErrorCount,
      restrictedPrefixCount,
      invalidLengthCount,
      invalidCharCount,
      excelTruncationHintCount,
    },
    results,
  };

  const lines = [
    `GS1 GTIN Barcode Verification (${validCount}/${total} valid — ${passRatePct}%):`,
    `- Check-digit errors: ${checkDigitErrorCount} | Restricted GMC prefixes (02/04/20-29): ${restrictedPrefixCount} | Invalid lengths: ${invalidLengthCount} | Excel truncation hints: ${excelTruncationHintCount}`,
  ];
  const sampleBad = results.filter((r) => !r.valid).slice(0, 5);
  for (const item of sampleBad) {
    lines.push(`- [${item.status}] "${item.input}" -> ${item.issues[0]}`);
  }

  return { structured, summaryText: lines.join('\n') };
}
