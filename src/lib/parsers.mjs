/**
 * Prototype-safe, O(n) ReDoS-safe Google Merchant Center feed parsers:
 * - RFC-4180 CSV / TSV / semicolon parser
 * - Lightweight O(n) GMC RSS (<item>) & Atom (<entry>) XML parser
 *   with g:* namespace normalization, CDATA support, and zero XXE / DTD expansion
 * - Strict bounds: <= 5 MB payload, <= 10,000 items, Object.create(null) rows,
 *   rejecting __proto__ / constructor / prototype keys
 */

import {
  BLOCKED_PROTO_KEYS,
  DomainError,
  MAX_FEED_BYTES,
  MAX_FEED_ROWS,
  decodeXmlEntities,
  safeDict,
  safeDictHas,
  safeDictSet,
} from './common.mjs';

export { MAX_FEED_BYTES, MAX_FEED_ROWS };

/**
 * Normalize a GMC CSV/TSV column header or XML element name into canonical snake_case.
 * Strips UTF-8 BOM and GMC XML namespace prefixes (g:, c:, atom:, rss:).
 */
export function normalizeFeedAttributeKey(raw) {
  let cleaned = String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase();

  // Strip XML namespace prefix like "g:image_link" -> "image_link"
  const colonIdx = cleaned.indexOf(':');
  if (colonIdx !== -1) {
    cleaned = cleaned.slice(colonIdx + 1);
  }

  // Keep raw check for prototype keys before normalization strips underscores
  if (BLOCKED_PROTO_KEYS.has(cleaned)) {
    return cleaned;
  }

  cleaned = cleaned
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');

  return cleaned;
}

function isProtoDangerousHeader(raw, normalized) {
  const rawLower = String(raw ?? '')
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase();
  const afterColon = rawLower.includes(':') ? rawLower.slice(rawLower.indexOf(':') + 1) : rawLower;
  return (
    BLOCKED_PROTO_KEYS.has(rawLower) ||
    BLOCKED_PROTO_KEYS.has(afterColon) ||
    BLOCKED_PROTO_KEYS.has(normalized)
  );
}

/**
 * Count unquoted occurrences of a candidate delimiter on a single CSV line. O(k).
 */
function countUnquotedDelimiter(line, delim) {
  let inQuotes = false;
  let count = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes && ch === delim) {
      count++;
    }
  }
  return count;
}

/**
 * Auto-detect delimiter among tab, comma, and semicolon using header + sample lines.
 */
export function detectDelimiter(text) {
  const sampleLines = [];
  let start = 0;
  for (let i = 0; i <= text.length && sampleLines.length < 6; i++) {
    if (i === text.length || text[i] === '\n' || text[i] === '\r') {
      const line = text.slice(start, i).trim();
      if (line.length > 0) sampleLines.push(line);
      if (text[i] === '\r' && text[i + 1] === '\n') i++;
      start = i + 1;
    }
  }
  if (sampleLines.length === 0) return ',';

  const candidates = ['\t', ',', ';'];
  let bestDelim = ',';
  let bestScore = -1;

  for (const delim of candidates) {
    const counts = sampleLines.map((line) => countUnquotedDelimiter(line, delim));
    const headerCount = counts[0];
    if (headerCount === 0) continue;

    let consistentLines = 0;
    for (let i = 1; i < counts.length; i++) {
      if (counts[i] === headerCount) consistentLines++;
    }
    const score = headerCount * 10 + consistentLines * 100;
    if (score > bestScore) {
      bestScore = score;
      bestDelim = delim;
    }
  }

  return bestDelim;
}

/**
 * Single-pass O(n) RFC-4180 CSV/TSV/semicolon parser with strict 5 MB & 10,000-row caps.
 */
export function parseDelimitedFeed(rawText, delimiter = 'auto') {
  if (typeof rawText !== 'string') {
    throw new DomainError('INVALID_INPUT', 'Feed input must be a UTF-8 string.');
  }
  const byteLength = Buffer.byteLength(rawText, 'utf8');
  if (byteLength === 0 || rawText.trim().length === 0) {
    throw new DomainError('EMPTY_INPUT', 'Feed input is empty.');
  }
  if (byteLength > MAX_FEED_BYTES) {
    throw new DomainError(
      'PAYLOAD_TOO_LARGE',
      `Feed size (${byteLength} bytes) exceeds the ${MAX_FEED_BYTES} byte (5 MB) safety limit.`,
      { byteLength, maxBytes: MAX_FEED_BYTES },
    );
  }

  const text = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const resolvedDelimiter = delimiter === 'auto' ? detectDelimiter(text) : delimiter;
  if (resolvedDelimiter !== ',' && resolvedDelimiter !== '\t' && resolvedDelimiter !== ';') {
    throw new DomainError('INVALID_DELIMITER', `Unsupported delimiter "${resolvedDelimiter}".`);
  }

  const matrix = [];
  let currentRow = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"') {
        if (next === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (!fieldStarted && ch === '"') {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }

    if (ch === resolvedDelimiter) {
      currentRow.push(field);
      field = '';
      fieldStarted = false;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && next === '\n') i++;
      currentRow.push(field);
      const isBlankLine = currentRow.length === 1 && currentRow[0].trim() === '';
      if (!isBlankLine) {
        matrix.push(currentRow);
        if (matrix.length > MAX_FEED_ROWS + 1) {
          throw new DomainError(
            'ROW_LIMIT_EXCEEDED',
            `Feed exceeds maximum limit of ${MAX_FEED_ROWS.toLocaleString('en-US')} product rows.`,
            { maxRows: MAX_FEED_ROWS },
          );
        }
      }
      currentRow = [];
      field = '';
      fieldStarted = false;
      continue;
    }

    field += ch;
    fieldStarted = true;
  }

  if (inQuotes) {
    throw new DomainError('MALFORMED_CSV', 'Unterminated quoted field in CSV/TSV feed.');
  }

  if (fieldStarted || currentRow.length > 0) {
    currentRow.push(field);
    const isBlankLine = currentRow.length === 1 && currentRow[0].trim() === '';
    if (!isBlankLine) {
      matrix.push(currentRow);
      if (matrix.length > MAX_FEED_ROWS + 1) {
        throw new DomainError(
          'ROW_LIMIT_EXCEEDED',
          `Feed exceeds maximum limit of ${MAX_FEED_ROWS.toLocaleString('en-US')} product rows.`,
          { maxRows: MAX_FEED_ROWS },
        );
      }
    }
  }

  if (matrix.length < 2) {
    throw new DomainError(
      'INSUFFICIENT_FEED_ROWS',
      'CSV/TSV feed must include a header row and at least 1 product row.',
    );
  }

  const rawHeaders = matrix[0].map((h) => String(h ?? '').trim());
  const columnKeys = [];
  const seenKeys = safeDict();
  let blockedKeyCount = 0;

  for (let idx = 0; idx < rawHeaders.length; idx++) {
    const raw = rawHeaders[idx];
    const norm = normalizeFeedAttributeKey(raw);
    if (!norm || isProtoDangerousHeader(raw, norm)) {
      if (isProtoDangerousHeader(raw, norm)) {
        blockedKeyCount++;
      }
      columnKeys.push(null);
      continue;
    }
    if (safeDictHas(seenKeys, norm)) {
      // Preserve first occurrence as canonical key; secondary duplicates use suffixed key
      const nextCount = seenKeys[norm] + 1;
      safeDictSet(seenKeys, norm, nextCount);
      columnKeys.push(`${norm}_${nextCount}`);
    } else {
      safeDictSet(seenKeys, norm, 1);
      columnKeys.push(norm);
    }
  }

  const items = [];
  for (let r = 1; r < matrix.length; r++) {
    const values = matrix[r];
    if (values.every((v) => v.trim() === '')) continue;

    const item = safeDict();
    for (let c = 0; c < columnKeys.length; c++) {
      const key = columnKeys[c];
      if (!key) continue;
      const val = c < values.length ? values[c].trim() : '';
      safeDictSet(item, key, val);
    }
    items.push(item);
  }

  if (items.length === 0) {
    throw new DomainError('INSUFFICIENT_FEED_ROWS', 'CSV/TSV feed contains no non-empty product rows.');
  }

  return {
    format: resolvedDelimiter === '\t' ? 'tsv' : 'csv',
    delimiter: resolvedDelimiter,
    byteLength,
    itemCount: items.length,
    blockedKeyCount,
    headers: columnKeys.filter(Boolean),
    items,
  };
}

function isXmlWhitespace(code) {
  return code === 32 || code === 9 || code === 10 || code === 13;
}

function isXmlNameChar(code) {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    (code >= 48 && code <= 57) || // 0-9
    code === 95 || // _
    code === 45 || // -
    code === 58 || // :
    code === 46 // .
  );
}

/**
 * Find closing '>' of an XML tag respecting quoted attributes. O(k).
 */
function findXmlTagClose(xml, startIdx) {
  let quote = 0;
  for (let i = startIdx; i < xml.length; i++) {
    const code = xml.charCodeAt(i);
    if (quote !== 0) {
      if (code === quote) quote = 0;
      continue;
    }
    if (code === 34 || code === 39) {
      quote = code;
      continue;
    }
    if (code === 62) {
      return i;
    }
  }
  return -1;
}

/**
 * Parse XML tag attributes into a prototype-safe dictionary (for Atom <link href="..."/>).
 */
function parseXmlAttributes(attrSlice) {
  const attrs = safeDict();
  let i = 0;
  const len = attrSlice.length;
  while (i < len) {
    while (i < len && (isXmlWhitespace(attrSlice.charCodeAt(i)) || attrSlice[i] === '/')) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && isXmlNameChar(attrSlice.charCodeAt(i))) i++;
    const name = attrSlice.slice(nameStart, i).toLowerCase();
    if (!name) {
      i++;
      continue;
    }
    while (i < len && isXmlWhitespace(attrSlice.charCodeAt(i))) i++;
    let val = '';
    if (i < len && attrSlice[i] === '=') {
      i++;
      while (i < len && isXmlWhitespace(attrSlice.charCodeAt(i))) i++;
      if (i < len && (attrSlice[i] === '"' || attrSlice[i] === "'")) {
        const quote = attrSlice[i++];
        const valStart = i;
        while (i < len && attrSlice[i] !== quote) i++;
        val = decodeXmlEntities(attrSlice.slice(valStart, i));
        if (i < len && attrSlice[i] === quote) i++;
      } else {
        const valStart = i;
        while (i < len && !isXmlWhitespace(attrSlice.charCodeAt(i)) && attrSlice[i] !== '>') i++;
        val = decodeXmlEntities(attrSlice.slice(valStart, i));
      }
    }
    if (!BLOCKED_PROTO_KEYS.has(name) && !safeDictHas(attrs, name)) {
      safeDictSet(attrs, name, val);
    }
  }
  return attrs;
}

/**
 * Lightweight O(n) Google Merchant Center RSS (<item>) & Atom (<entry>) XML parser.
 * - Rejects DOCTYPE and ENTITY declarations outright (zero XXE / billion-laughs risk)
 * - Handles g:* namespace tags, Atom <link href="..."/>, and <![CDATA[ ... ]]> cleanly
 * - Preserves nesting depth so nested <g:shipping><g:price> does not overwrite top-level <g:price>
 * - Prototype-safe (Object.create(null)) and capped at 5 MB / 10,000 items
 */
export function parseGmcXmlFeed(rawXml) {
  if (typeof rawXml !== 'string') {
    throw new DomainError('INVALID_INPUT', 'XML feed input must be a UTF-8 string.');
  }
  const byteLength = Buffer.byteLength(rawXml, 'utf8');
  if (byteLength === 0 || rawXml.trim().length === 0) {
    throw new DomainError('EMPTY_INPUT', 'XML feed input is empty.');
  }
  if (byteLength > MAX_FEED_BYTES) {
    throw new DomainError(
      'PAYLOAD_TOO_LARGE',
      `XML feed size (${byteLength} bytes) exceeds the ${MAX_FEED_BYTES} byte (5 MB) safety limit.`,
      { byteLength, maxBytes: MAX_FEED_BYTES },
    );
  }

  const xml = rawXml.charCodeAt(0) === 0xfeff ? rawXml.slice(1) : rawXml;

  // Explicitly block DTD / ENTITY declarations (zero XXE / entity expansion)
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(xml)) {
    throw new DomainError(
      'UNSAFE_XML_DTD',
      'XML DOCTYPE and ENTITY declarations are forbidden for security (zero XXE / entity expansion).',
    );
  }

  const len = xml.length;
  let i = 0;
  let detectedFlavor = null; // 'xml_rss' | 'xml_atom'
  let blockedKeyCount = 0;
  const headerSet = safeDict();
  const items = [];

  // Item parsing state
  let inItem = false;
  let itemTagName = ''; // 'item' or 'entry'
  let currentItem = null;
  let fieldStack = []; // stack of { rawTag, normKey, textParts, attrs, blocked }

  while (i < len) {
    const lt = xml.indexOf('<', i);
    if (lt === -1) {
      if (inItem && fieldStack.length > 0) {
        fieldStack[fieldStack.length - 1].textParts.push(decodeXmlEntities(xml.slice(i)));
      }
      break;
    }

    if (lt > i && inItem && fieldStack.length > 0) {
      fieldStack[fieldStack.length - 1].textParts.push(decodeXmlEntities(xml.slice(i, lt)));
    }

    // XML Comment: <!-- ... -->
    if (xml.startsWith('<!--', lt)) {
      const endComment = xml.indexOf('-->', lt + 4);
      if (endComment === -1) {
        throw new DomainError('MALFORMED_XML', 'Unterminated XML comment.');
      }
      i = endComment + 3;
      continue;
    }

    // CDATA Section: <![CDATA[ ... ]]>
    if (xml.startsWith('<![CDATA[', lt)) {
      const endCdata = xml.indexOf(']]>', lt + 9);
      if (endCdata === -1) {
        throw new DomainError('MALFORMED_XML', 'Unterminated CDATA section in XML feed.');
      }
      if (inItem && fieldStack.length > 0) {
        // CDATA content is literal (no entity decoding)
        fieldStack[fieldStack.length - 1].textParts.push(xml.slice(lt + 9, endCdata));
      }
      i = endCdata + 3;
      continue;
    }

    // Processing Instruction: <?xml ... ?>
    if (xml[lt + 1] === '?') {
      const endPi = xml.indexOf('?>', lt + 2);
      if (endPi === -1) {
        throw new DomainError('MALFORMED_XML', 'Unterminated XML processing instruction.');
      }
      i = endPi + 2;
      continue;
    }

    // Closing tag: </name>
    if (xml[lt + 1] === '/') {
      let nameStart = lt + 2;
      let nameEnd = nameStart;
      while (nameEnd < len && isXmlNameChar(xml.charCodeAt(nameEnd))) nameEnd++;
      const closeGt = xml.indexOf('>', nameEnd);
      if (nameEnd === nameStart || closeGt === -1) {
        throw new DomainError('MALFORMED_XML', 'Malformed XML closing tag.');
      }
      const rawCloseName = xml.slice(nameStart, nameEnd).toLowerCase();
      const closeLocal = rawCloseName.includes(':')
        ? rawCloseName.slice(rawCloseName.indexOf(':') + 1)
        : rawCloseName;

      if (inItem) {
        if (fieldStack.length === 0 && closeLocal === itemTagName) {
          items.push(currentItem);
          currentItem = null;
          inItem = false;
          itemTagName = '';
        } else if (fieldStack.length > 0) {
          const top = fieldStack[fieldStack.length - 1];
          if (top.rawTag !== rawCloseName && top.localName !== closeLocal) {
            throw new DomainError(
              'MALFORMED_XML',
              `Mismatched XML closing tag </${rawCloseName}> inside <${top.rawTag}>.`,
            );
          }
          fieldStack.pop();
          const value = top.textParts.join('').trim();

          if (fieldStack.length === 0) {
            // Direct child of <item> or <entry>
            if (!top.blocked && top.normKey) {
              safeDictSet(headerSet, top.normKey, true);
              // Atom <link href="..." /> or text value
              const finalValue = value || (top.normKey === 'link' ? top.attrs.href || '' : '');
              if (finalValue !== '' || !safeDictHas(currentItem, top.normKey)) {
                // Keep first non-empty top-level attribute; do not overwrite with empty duplicate
                if (!safeDictHas(currentItem, top.normKey) || currentItem[top.normKey] === '') {
                  safeDictSet(currentItem, top.normKey, finalValue);
                }
              }
            }
          } else {
            // Nested sub-element (e.g. <g:shipping><g:price>5.99 USD</g:price></g:shipping>)
            // Append formatted sub-field to parent without overwriting top-level item fields
            const parent = fieldStack[fieldStack.length - 1];
            if (!top.blocked && top.normKey && value) {
              parent.textParts.push(`${top.normKey}:${value} `);
            }
          }
        }
      }

      i = closeGt + 1;
      continue;
    }

    // Opening tag: <name ...> or <name .../>
    let nameStart = lt + 1;
    let nameEnd = nameStart;
    while (nameEnd < len && isXmlNameChar(xml.charCodeAt(nameEnd))) nameEnd++;
    if (nameEnd === nameStart) {
      throw new DomainError('MALFORMED_XML', 'Unexpected "<" character in XML feed.');
    }
    const closeGt = findXmlTagClose(xml, nameEnd);
    if (closeGt === -1) {
      throw new DomainError('MALFORMED_XML', `Unterminated XML tag <${xml.slice(nameStart, nameEnd)}>.`);
    }

    const rawTagName = xml.slice(nameStart, nameEnd).toLowerCase();
    const localName = rawTagName.includes(':') ? rawTagName.slice(rawTagName.indexOf(':') + 1) : rawTagName;
    const rawAttrSlice = xml.slice(nameEnd, closeGt);
    const trimmedAttrs = rawAttrSlice.trimEnd();
    const isSelfClosing = trimmedAttrs.endsWith('/');
    const attrs = parseXmlAttributes(isSelfClosing ? trimmedAttrs.slice(0, -1) : rawAttrSlice);

    if (!inItem) {
      if (localName === 'rss' || localName === 'channel') {
        detectedFlavor = detectedFlavor || 'xml_rss';
      } else if (localName === 'feed') {
        detectedFlavor = detectedFlavor || 'xml_atom';
      } else if ((localName === 'item' || localName === 'entry') && !isSelfClosing) {
        if (items.length >= MAX_FEED_ROWS) {
          throw new DomainError(
            'ROW_LIMIT_EXCEEDED',
            `XML feed exceeds maximum limit of ${MAX_FEED_ROWS.toLocaleString('en-US')} product items.`,
            { maxRows: MAX_FEED_ROWS },
          );
        }
        detectedFlavor = localName === 'entry' ? 'xml_atom' : 'xml_rss';
        inItem = true;
        itemTagName = localName;
        currentItem = safeDict();
        fieldStack = [];
      }
    } else {
      const normKey = normalizeFeedAttributeKey(rawTagName);
      const blocked = !normKey || isProtoDangerousHeader(rawTagName, normKey);
      if (isProtoDangerousHeader(rawTagName, normKey)) {
        blockedKeyCount++;
      }

      if (isSelfClosing) {
        if (fieldStack.length === 0 && !blocked && normKey) {
          safeDictSet(headerSet, normKey, true);
          // Atom <link rel="alternate" href="https://..."/>
          if (normKey === 'link' && attrs.href) {
            const rel = (attrs.rel || 'alternate').toLowerCase();
            if (rel === 'alternate' || !safeDictHas(currentItem, 'link')) {
              safeDictSet(currentItem, 'link', attrs.href.trim());
            }
          } else if (!safeDictHas(currentItem, normKey)) {
            safeDictSet(currentItem, normKey, '');
          }
        }
      } else {
        fieldStack.push({
          rawTag: rawTagName,
          localName,
          normKey,
          attrs,
          blocked,
          textParts: [],
        });
      }
    }

    i = closeGt + 1;
  }

  if (inItem || fieldStack.length > 0) {
    throw new DomainError('MALFORMED_XML', `Unclosed XML element in feed (expected </${itemTagName || 'item'}>).`);
  }

  if (items.length === 0) {
    throw new DomainError(
      'INSUFFICIENT_FEED_ROWS',
      'XML feed contains zero <item> (RSS) or <entry> (Atom) product elements.',
    );
  }

  return {
    format: detectedFlavor || 'xml_rss',
    delimiter: null,
    byteLength,
    itemCount: items.length,
    blockedKeyCount,
    headers: Object.keys(headerSet),
    items,
  };
}

/**
 * Auto-detect and parse CSV, TSV, or GMC RSS/Atom XML product feed.
 */
export function parseMerchantFeed(feedText, format = 'auto') {
  if (typeof feedText !== 'string') {
    throw new DomainError('INVALID_INPUT', 'feedText must be a UTF-8 string.');
  }
  const trimmed = feedText.replace(/^\uFEFF/, '').trim();
  if (!trimmed) {
    throw new DomainError('EMPTY_INPUT', 'feedText cannot be empty.');
  }

  const normalizedFmt = String(format || 'auto').toLowerCase();
  if (normalizedFmt === 'xml') {
    return parseGmcXmlFeed(feedText);
  }
  if (normalizedFmt === 'csv') {
    return parseDelimitedFeed(feedText, ',');
  }
  if (normalizedFmt === 'tsv') {
    return parseDelimitedFeed(feedText, '\t');
  }
  if (normalizedFmt !== 'auto') {
    throw new DomainError('INVALID_FORMAT', `Unsupported feed format "${format}". Expected "auto", "csv", "tsv", or "xml".`);
  }

  if (
    trimmed.startsWith('<?xml') ||
    /^<(?:rss|feed|channel|item|entry|products|catalog)\b/i.test(trimmed) ||
    trimmed.startsWith('<!')
  ) {
    return parseGmcXmlFeed(feedText);
  }

  return parseDelimitedFeed(feedText, 'auto');
}
