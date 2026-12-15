/**
 * Shared offline primitives for gmv-google-shopping-feed-mcp:
 * - DomainError & dual MCP response builders (content + structuredContent + isError)
 * - Strict payload & row bounds (<= 5 MB, <= 10,000 rows)
 * - Prototype-pollution-safe null-prototype dictionaries
 * - Deterministic scoring, grading, finding sort, XML predefined entity decoding & URL checks
 */

export const MAX_FEED_BYTES = 5 * 1024 * 1024; // 5,242,880 bytes (5 MB)
export const MAX_FEED_ROWS = 10_000;

export const BLOCKED_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const SEVERITY_RANK = Object.freeze({
  critical: 0,
  error: 1,
  high: 1,
  warning: 2,
  medium: 2,
  low: 3,
  info: 4,
});

/**
 * Structured domain error mapped cleanly to MCP `{ isError: true }` tool results.
 */
export class DomainError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Wrap a successful tool computation into dual MCP `content` + `structuredContent`.
 */
export function okToolResult({ summaryText, structured }) {
  return {
    content: [
      {
        type: 'text',
        text: summaryText,
      },
    ],
    structuredContent: structured,
  };
}

/**
 * Wrap a DomainError or validation failure into a structured MCP `{ isError: true }` result.
 */
export function errorToolResult(err) {
  const code = err instanceof DomainError ? err.code : 'INVALID_INPUT';
  const message = err instanceof Error ? err.message : String(err);
  const details = err instanceof DomainError && err.details !== undefined ? err.details : undefined;
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `Error [${code}]: ${message}`,
      },
    ],
    structuredContent: {
      error: {
        code,
        message,
        ...(details !== undefined ? { details } : {}),
      },
    },
  };
}

/**
 * Standard read-only, deterministic, offline MCP tool annotations.
 */
export function readOnlyAnnotations(title) {
  return {
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
}

/**
 * Execute a deterministic tool function and return dual MCP output or structured error.
 */
export function runTool(fn, args) {
  try {
    return okToolResult(fn(args));
  } catch (err) {
    return errorToolResult(err);
  }
}

/**
 * Check whether a property key is a dangerous JS prototype key.
 */
export function isBlockedProtoKey(key) {
  return BLOCKED_PROTO_KEYS.has(String(key));
}

/**
 * Create a prototype-less dictionary safe for arbitrary untrusted keys.
 */
export function safeDict() {
  return Object.create(null);
}

/**
 * Safely set a property on a null-prototype dictionary, rejecting prototype keys.
 */
export function safeDictSet(dict, key, value) {
  const k = String(key);
  if (BLOCKED_PROTO_KEYS.has(k)) {
    return false;
  }
  Object.defineProperty(dict, k, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  return true;
}

export function safeDictHas(dict, key) {
  if (dict === null || dict === undefined) return false;
  const k = String(key);
  if (BLOCKED_PROTO_KEYS.has(k)) return false;
  return Object.prototype.hasOwnProperty.call(dict, k);
}

export function safeDictGet(dict, key, fallback = undefined) {
  const k = String(key);
  return safeDictHas(dict, k) ? dict[k] : fallback;
}

export function safeDictInc(dict, key, delta = 1) {
  const k = String(key);
  if (BLOCKED_PROTO_KEYS.has(k)) return 0;
  const current = safeDictHas(dict, k) ? dict[k] : 0;
  const next = current + delta;
  safeDictSet(dict, k, next);
  return next;
}

/**
 * Convert a null-prototype dictionary to a plain object while skipping any blocked keys.
 */
export function dictToPlainObject(dict) {
  const out = {};
  if (!dict || typeof dict !== 'object') return out;
  for (const key of Object.keys(dict)) {
    if (BLOCKED_PROTO_KEYS.has(key)) continue;
    Object.defineProperty(out, key, {
      value: dict[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * Validate UTF-8 text input against type, emptiness, and byte caps.
 */
export function assertTextInput(value, fieldName, { required = true, maxBytes = MAX_FEED_BYTES } = {}) {
  if (value === undefined || value === null) {
    if (required) {
      throw new DomainError('EMPTY_INPUT', `Field "${fieldName}" is required and must be a non-empty string.`);
    }
    return { text: '', byteSize: 0, provided: false };
  }
  if (typeof value !== 'string') {
    throw new DomainError('INVALID_INPUT', `Field "${fieldName}" must be a UTF-8 string.`);
  }
  const byteSize = Buffer.byteLength(value, 'utf8');
  if (byteSize > maxBytes) {
    throw new DomainError(
      'PAYLOAD_TOO_LARGE',
      `Field "${fieldName}" (${byteSize} bytes) exceeds the ${maxBytes} byte safety limit.`,
      { field: fieldName, byteSize, maxBytes },
    );
  }
  if (required && value.trim().length === 0) {
    throw new DomainError('EMPTY_INPUT', `Field "${fieldName}" cannot be empty or whitespace-only.`);
  }
  return { text: value, byteSize, provided: value.trim().length > 0 };
}

export function clampScore(score) {
  if (!Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function scoreToGrade(score) {
  const s = clampScore(score);
  if (s >= 90) return 'A';
  if (s >= 80) return 'B';
  if (s >= 70) return 'C';
  if (s >= 60) return 'D';
  return 'F';
}

export function sortFindings(findings) {
  return [...findings].sort((a, b) => {
    const sevA = SEVERITY_RANK[a.severity] ?? 99;
    const sevB = SEVERITY_RANK[b.severity] ?? 99;
    if (sevA !== sevB) return sevA - sevB;
    const countA = typeof a.affectedCount === 'number' ? a.affectedCount : 0;
    const countB = typeof b.affectedCount === 'number' ? b.affectedCount : 0;
    if (countA !== countB) return countB - countA;
    const ruleCmp = String(a.ruleId || a.code || '').localeCompare(String(b.ruleId || b.code || ''));
    if (ruleCmp !== 0) return ruleCmp;
    return String(a.message || '').localeCompare(String(b.message || ''));
  });
}

/**
 * Decode ONLY the 5 predefined XML 1.0 entities and numeric character references.
 * Zero DTD / custom entity expansion (XXE-proof) and strictly linear O(n).
 */
export function decodeXmlEntities(input) {
  if (!input || !input.includes('&')) return input || '';
  return input.replace(/&(?:#x[0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/g, (entity) => {
    switch (entity) {
      case '&amp;':
        return '&';
      case '&lt;':
        return '<';
      case '&gt;':
        return '>';
      case '&quot;':
        return '"';
      case '&apos;':
        return "'";
      default: {
        if (entity.startsWith('&#x') || entity.startsWith('&#X')) {
          const cp = Number.parseInt(entity.slice(3, -1), 16);
          return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : entity;
        }
        if (entity.startsWith('&#')) {
          const cp = Number.parseInt(entity.slice(2, -1), 10);
          return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : entity;
        }
        return entity;
      }
    }
  });
}

/**
 * Offline validation of a GMC product/image URL (requires valid HTTPS URL with public-style host).
 */
export function inspectGmcUrl(raw) {
  const value = String(raw ?? '').trim();
  if (!value) {
    return { valid: false, reason: 'missing' };
  }
  if (/\s/.test(value)) {
    return { valid: false, reason: 'contains_whitespace' };
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return { valid: false, reason: 'malformed_url' };
  }
  if (parsed.protocol !== 'https:') {
    if (parsed.protocol === 'http:') {
      return { valid: false, reason: 'insecure_http', protocol: parsed.protocol, host: parsed.hostname };
    }
    return { valid: false, reason: 'unsupported_protocol', protocol: parsed.protocol };
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || !host.includes('.') || host === 'localhost' || host.endsWith('.local') || host.endsWith('.localhost')) {
    return { valid: false, reason: 'invalid_host', host };
  }
  return { valid: true, reason: 'ok', host, pathname: parsed.pathname };
}
