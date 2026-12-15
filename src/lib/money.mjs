/**
 * Exact BigInt integer-cent and integer-basis-point arithmetic engine.
 * Eliminates IEEE-754 float drift across all monetary, GMC price parsing,
 * margin, tROAS, and Max-CPC bid calculations.
 */

import { DomainError } from './common.mjs';

export const BPS_SCALE = 10_000n; // 100.00% = 10,000 bps (1% = 100 bps, 0.01% = 1 bps)
export const RATE_SCALE = 1_000_000n; // 100.0000% = 1,000,000 (1% = 10,000, 0.0001% = 1)
export const PCT_UNIT_SCALE = 10_000n;

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

/**
 * ISO-4217 3-letter currency codes recognized in Google Merchant Center feeds.
 */
export const ISO_4217_CURRENCIES = new Set([
  'AED', 'AFN', 'ALL', 'AMD', 'ANG', 'AOA', 'ARS', 'AUD', 'AWG', 'AZN',
  'BAM', 'BBD', 'BDT', 'BGN', 'BHD', 'BIF', 'BMD', 'BND', 'BOB', 'BRL',
  'BSD', 'BTN', 'BWP', 'BYN', 'BZD', 'CAD', 'CDF', 'CHF', 'CLP', 'CNY',
  'COP', 'CRC', 'CUP', 'CVE', 'CZK', 'DJF', 'DKK', 'DOP', 'DZD', 'EGP',
  'ERN', 'ETB', 'EUR', 'FJD', 'FKP', 'GBP', 'GEL', 'GHS', 'GIP', 'GMD',
  'GNF', 'GTQ', 'GYD', 'HKD', 'HNL', 'HRK', 'HTG', 'HUF', 'IDR', 'ILS',
  'INR', 'IQD', 'IRR', 'ISK', 'JMD', 'JOD', 'JPY', 'KES', 'KGS', 'KHR',
  'KMF', 'KRW', 'KWD', 'KYD', 'KZT', 'LAK', 'LBP', 'LKR', 'LRD', 'LSL',
  'LYD', 'MAD', 'MDL', 'MGA', 'MKD', 'MMK', 'MNT', 'MOP', 'MRU', 'MUR',
  'MVR', 'MWK', 'MXN', 'MYR', 'MZN', 'NAD', 'NGN', 'NIO', 'NOK', 'NPR',
  'NZD', 'OMR', 'PAB', 'PEN', 'PGK', 'PHP', 'PKR', 'PLN', 'PYG', 'QAR',
  'RON', 'RSD', 'RUB', 'RWF', 'SAR', 'SBD', 'SCR', 'SDG', 'SEK', 'SGD',
  'SHP', 'SLE', 'SOS', 'SRD', 'SSP', 'STN', 'SYP', 'SZL', 'THB', 'TJS',
  'TMT', 'TND', 'TOP', 'TRY', 'TTD', 'TWD', 'TZS', 'UAH', 'UGX', 'USD',
  'UYU', 'UZS', 'VES', 'VND', 'VUV', 'WST', 'XAF', 'XCD', 'XOF', 'XPF',
  'YER', 'ZAR', 'ZMW', 'ZWL',
]);

/**
 * Expand scientific notation (e.g. "1e-2", "2.5e+3") to a plain decimal string.
 */
function expandScientificString(str) {
  const match = str.match(/^([+-]?)(\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
  if (!match) return str;
  const [, sign, intPart, fracPart = '', expStr] = match;
  const exp = Number.parseInt(expStr, 10);
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 30) {
    throw new DomainError('NUMBER_OUT_OF_RANGE', `Numeric exponent out of supported range: "${str}"`);
  }
  const digits = intPart + fracPart;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `${sign}0.${'0'.repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${sign}${digits}${'0'.repeat(decimalPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

/**
 * Parse a finite number or decimal string into an exact BigInt scaled by 10^scaleDigits,
 * rounding half away from zero at the boundary digit (zero float multiplication).
 */
export function parseDecimalToScaled(value, scaleDigits, fieldName = 'value') {
  if (typeof value === 'bigint') {
    return value * (10n ** BigInt(scaleDigits));
  }

  let raw;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new DomainError('INVALID_NUMBER', `${fieldName} must be a finite number.`);
    }
    raw = Object.is(value, -0) ? '0' : String(value);
  } else if (typeof value === 'string') {
    raw = value.trim();
  } else {
    throw new DomainError('INVALID_NUMBER', `${fieldName} must be a finite number or numeric string.`);
  }

  if (!raw) {
    throw new DomainError('INVALID_NUMBER', `${fieldName} cannot be empty.`);
  }

  if (/[eE]/.test(raw)) {
    raw = expandScientificString(raw);
  }

  const match = raw.match(/^([+-]?)(\d*)(?:\.(\d*))?$/);
  if (!match || (!match[2] && !match[3])) {
    throw new DomainError('INVALID_NUMBER', `${fieldName} is not a valid decimal number: "${raw}".`);
  }

  const negative = match[1] === '-';
  const intPart = match[2] || '0';
  const fracPart = match[3] || '';

  const paddedFrac = fracPart.padEnd(scaleDigits, '0');
  const keptFrac = scaleDigits > 0 ? paddedFrac.slice(0, scaleDigits) : '';
  const extraFrac = fracPart.slice(scaleDigits);

  let scaled = BigInt(intPart + keptFrac);

  // Exact half-away-from-zero rounding on remaining fractional digits
  if (extraFrac.length > 0) {
    const firstExtra = extraFrac.charCodeAt(0) - 48;
    if (firstExtra >= 5) {
      scaled += 1n;
    }
  }

  return negative && scaled !== 0n ? -scaled : scaled;
}

/**
 * Parse a monetary number or formatted currency string into exact BigInt integer cents.
 */
export function parseMoneyToCents(value, fieldName = 'amount') {
  if (typeof value === 'number') {
    return parseDecimalToScaled(value, 2, fieldName);
  }
  if (typeof value === 'bigint') {
    return value;
  }
  if (typeof value !== 'string') {
    throw new DomainError('INVALID_MONEY', `${fieldName} must be a numeric monetary amount.`);
  }

  let s = value.trim();
  if (!s) {
    throw new DomainError('INVALID_MONEY', `${fieldName} cannot be empty.`);
  }

  let negative = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    negative = true;
    s = s.slice(1, -1).trim();
  }

  s = s.replace(/^(?:USD|EUR|GBP|CAD|AUD|NZD|JPY|CHF|SEK|NOK|DKK|SGD|HKD|MXN|BRL)\s*/i, '');
  s = s.replace(/\s*(?:USD|EUR|GBP|CAD|AUD|NZD|JPY|CHF|SEK|NOK|DKK|SGD|HKD|MXN|BRL)$/i, '');
  s = s.replace(/^([+-]?)\s*[$€£¥₹₩]\s*/, '$1');
  s = s.replace(/\s*[$€£¥₹₩]$/, '');
  s = s.replace(/\s+/g, '');

  if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(s)) {
    s = s.replace(/,/g, '');
  } else if (/^[+-]?\d+,\d{1,2}$/.test(s) && !s.includes('.')) {
    s = s.replace(',', '.');
  } else if (s.includes(',')) {
    throw new DomainError('INVALID_MONEY', `${fieldName} has malformed currency formatting: "${value}".`);
  }

  if (negative) {
    if (s.startsWith('-')) {
      throw new DomainError('INVALID_MONEY', `${fieldName} has conflicting negative signs: "${value}".`);
    }
    s = `-${s.replace(/^\+/, '')}`;
  }

  return parseDecimalToScaled(s, 2, fieldName);
}

/**
 * Parse a non-negative monetary amount into BigInt cents (rejects NaN, Infinity, and negatives).
 */
export function parseNonNegativeCents(value, fieldName = 'amount') {
  const cents = parseMoneyToCents(value, fieldName);
  if (cents < 0n) {
    throw new DomainError('NEGATIVE_AMOUNT', `${fieldName} cannot be negative.`);
  }
  return cents;
}

/**
 * Parse a strictly positive monetary amount into BigInt cents (rejects NaN, Infinity, <= 0).
 */
export function parsePositiveCents(value, fieldName = 'amount') {
  const cents = parseMoneyToCents(value, fieldName);
  if (cents <= 0n) {
    throw new DomainError('INVALID_AMOUNT', `${fieldName} must be strictly greater than 0.`);
  }
  return cents;
}

/**
 * Parse a percentage (e.g. 2.9 for 2.9%) into exact integer basis points (BigInt: 100% = 10,000n).
 */
export function parsePctToBps(pctValue, fieldName = 'percentage') {
  if (typeof pctValue === 'string') {
    const cleaned = pctValue.trim().replace(/%$/, '').trim();
    return parseDecimalToScaled(cleaned, 2, fieldName);
  }
  return parseDecimalToScaled(pctValue, 2, fieldName);
}

/**
 * Parse a percentage (e.g. 2.9 for 2.9%) into BigInt scaled by 10,000 per 1%
 * (100% = 1,000,000n = RATE_SCALE, supporting 0.0001% precision).
 */
export function parsePctToScaled(pctValue, fieldName = 'percentage') {
  if (typeof pctValue === 'string') {
    const cleaned = pctValue.trim().replace(/%$/, '').trim();
    return parseDecimalToScaled(cleaned, 4, fieldName);
  }
  return parseDecimalToScaled(pctValue, 4, fieldName);
}

/**
 * Validate a percentage into RATE_SCALE BigInt within [minPct, maxPct) or [minPct, maxPct].
 */
export function requirePctScaledInRange(
  value,
  minPct,
  maxPct,
  fieldName,
  { inclusiveMin = true, inclusiveMax = false } = {},
) {
  const scaled = parsePctToScaled(value, fieldName);
  const minScaled = parsePctToScaled(minPct, fieldName);
  const maxScaled = parsePctToScaled(maxPct, fieldName);
  const tooLow = inclusiveMin ? scaled < minScaled : scaled <= minScaled;
  const tooHigh = inclusiveMax ? scaled > maxScaled : scaled >= maxScaled;
  if (tooLow || tooHigh) {
    const loStr = inclusiveMin ? `>= ${minPct}%` : `> ${minPct}%`;
    const hiStr = inclusiveMax ? `<= ${maxPct}%` : `< ${maxPct}%`;
    throw new DomainError('INVALID_PERCENTAGE', `${fieldName} must be ${loStr} and ${hiStr}.`);
  }
  return scaled;
}

/**
 * Exact BigInt division with half-away-from-zero rounding (denominator > 0n).
 */
export function divRoundHalfUp(numerator, denominator) {
  if (denominator <= 0n) {
    throw new DomainError('DIVISION_BY_ZERO', 'Denominator must be strictly positive.');
  }
  if (numerator === 0n) return 0n;
  if (numerator > 0n) {
    return (numerator * 2n + denominator) / (denominator * 2n);
  }
  return -(((-numerator) * 2n + denominator) / (denominator * 2n));
}

/**
 * Exact BigInt ceiling division for non-negative numerator and positive denominator.
 */
export function divCeilPositive(numerator, denominator) {
  if (denominator <= 0n) {
    throw new DomainError('DIVISION_BY_ZERO', 'Denominator must be strictly positive.');
  }
  if (numerator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

/**
 * Apply integer basis points (100% = 10,000n) to integer cents.
 */
export function applyBpsToCents(cents, bps) {
  return divRoundHalfUp(cents * bps, BPS_SCALE);
}

/**
 * Apply a RATE_SCALE percentage (100% = 1,000,000n) to integer cents.
 */
export function applyPctToCents(cents, pctScaled) {
  return divRoundHalfUp(cents * pctScaled, RATE_SCALE);
}

/**
 * Convert a BigInt to a safe JavaScript Number, failing fast on overflow.
 */
export function bigIntToSafeNumber(bi, fieldName = 'value') {
  if (bi > MAX_SAFE_BIGINT || bi < MIN_SAFE_BIGINT) {
    throw new DomainError('INTEGER_OVERFLOW', `${fieldName} exceeds safe integer bounds.`);
  }
  return Number(bi);
}

/**
 * Format a scaled BigInt integer as an exact fixed-decimal string (e.g. 565n, 2 -> "5.65").
 */
export function formatScaledBigInt(scaled, decimals = 2) {
  const neg = scaled < 0n;
  const abs = neg ? -scaled : scaled;
  if (decimals === 0) {
    return `${neg ? '-' : ''}${abs.toString()}`;
  }
  const factor = 10n ** BigInt(decimals);
  const whole = abs / factor;
  const frac = (abs % factor).toString().padStart(decimals, '0');
  return `${neg ? '-' : ''}${whole.toString()}.${frac}`;
}

/**
 * Convert integer cents (BigInt) to an exact 2-decimal JS number for JSON display.
 */
export function centsToUsd(cents) {
  return Number(formatScaledBigInt(cents, 2));
}

/**
 * Format integer cents (BigInt) as a human-readable currency string (e.g. "$1,234.56").
 */
export function formatCurrency(cents, currency = 'USD') {
  const neg = cents < 0n;
  const abs = neg ? -cents : cents;
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = (abs % 100n).toString().padStart(2, '0');
  const code = String(currency || 'USD').toUpperCase();
  const symbol = code === 'USD' ? '$' : code === 'EUR' ? '€' : code === 'GBP' ? '£' : `${code} `;
  return `${neg ? '-' : ''}${symbol}${whole}.${frac}`;
}

/**
 * Compute ratio (numerator / denominator) rounded to `decimals` places using exact BigInt math.
 */
export function ratioNumber(numerator, denominator, decimals = 2) {
  if (denominator === 0n) return null;
  const sign = (numerator < 0n) !== (denominator < 0n) ? -1n : 1n;
  const absNum = numerator < 0n ? -numerator : numerator;
  const absDen = denominator < 0n ? -denominator : denominator;
  const scale = 10n ** BigInt(decimals);
  const scaled = divRoundHalfUp(absNum * scale, absDen) * sign;
  return Number(formatScaledBigInt(scaled, decimals));
}

/**
 * Compute percentage ((numerator / denominator) * 100) rounded to `decimals` places using exact BigInt math.
 */
export function pctNumber(numerator, denominator, decimals = 2) {
  if (denominator === 0n) return null;
  return ratioNumber(numerator * 100n, denominator, decimals);
}

/**
 * Validate and parse a Google Merchant Center `price` or `sale_price` attribute
 * against the strict ISO-4217 specification (e.g. "29.99 USD", "1500 JPY").
 */
export function parseGmcPrice(raw) {
  const value = String(raw ?? '').trim();
  if (!value) {
    return {
      ok: false,
      amountCents: null,
      currency: null,
      issueCode: 'MISSING_PRICE',
      issueMessage: 'Missing mandatory price attribute.',
    };
  }

  // Flag currency symbols (GMC strictly forbids $, €, £ in the price field)
  if (/[$€£¥₹₩]/.test(value)) {
    return {
      ok: false,
      amountCents: null,
      currency: null,
      issueCode: 'PRICE_CURRENCY_SYMBOL',
      issueMessage: `Price "${value}" contains a currency symbol; GMC requires numeric amount + space + ISO-4217 code (e.g. "29.99 USD").`,
    };
  }

  // Flag comma decimal/thousands separators
  if (value.includes(',')) {
    return {
      ok: false,
      amountCents: null,
      currency: null,
      issueCode: 'PRICE_COMMA_SEPARATOR',
      issueMessage: `Price "${value}" contains a comma; GMC requires a period decimal point without thousands separators (e.g. "1299.99 USD").`,
    };
  }

  const strictMatch = value.match(/^([+-]?\d+(?:\.\d+)?)\s+([A-Za-z]{3})$/);
  if (!strictMatch) {
    return {
      ok: false,
      amountCents: null,
      currency: null,
      issueCode: 'INVALID_PRICE_FORMAT',
      issueMessage: `Price "${value}" does not match GMC format "<amount> <ISO-4217>" (e.g. "29.99 USD").`,
    };
  }

  const [, amountStr, rawCurrency] = strictMatch;
  if (rawCurrency !== rawCurrency.toUpperCase()) {
    return {
      ok: false,
      amountCents: null,
      currency: rawCurrency.toUpperCase(),
      issueCode: 'PRICE_LOWERCASE_CURRENCY',
      issueMessage: `Currency code "${rawCurrency}" must be uppercase ISO-4217 (e.g. "${amountStr} ${rawCurrency.toUpperCase()}").`,
    };
  }

  if (!ISO_4217_CURRENCIES.has(rawCurrency)) {
    return {
      ok: false,
      amountCents: null,
      currency: rawCurrency,
      issueCode: 'UNKNOWN_ISO_4217_CURRENCY',
      issueMessage: `Currency code "${rawCurrency}" is not a recognized ISO-4217 code.`,
    };
  }

  if (amountStr.startsWith('-')) {
    return {
      ok: false,
      amountCents: null,
      currency: rawCurrency,
      issueCode: 'NEGATIVE_PRICE',
      issueMessage: `Price "${value}" cannot be negative.`,
    };
  }

  // GMC allows up to 2 decimal places for standard currencies
  const dotIdx = amountStr.indexOf('.');
  if (dotIdx !== -1 && amountStr.length - dotIdx - 1 > 2) {
    return {
      ok: false,
      amountCents: null,
      currency: rawCurrency,
      issueCode: 'PRICE_TOO_MANY_DECIMALS',
      issueMessage: `Price "${value}" has more than 2 decimal places; round to 2 decimal places.`,
    };
  }

  let amountCents;
  try {
    amountCents = parseDecimalToScaled(amountStr, 2, 'price');
  } catch {
    return {
      ok: false,
      amountCents: null,
      currency: rawCurrency,
      issueCode: 'INVALID_PRICE_AMOUNT',
      issueMessage: `Price "${value}" has an invalid numeric amount.`,
    };
  }

  if (amountCents <= 0n) {
    return {
      ok: false,
      amountCents,
      currency: rawCurrency,
      issueCode: 'NON_POSITIVE_PRICE',
      issueMessage: `Price "${value}" must be strictly greater than 0.`,
    };
  }

  return {
    ok: true,
    amountCents,
    currency: rawCurrency,
    normalized: `${formatScaledBigInt(amountCents, 2)} ${rawCurrency}`,
    issueCode: null,
    issueMessage: null,
  };
}
