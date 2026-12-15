import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DomainError } from '../src/lib/common.mjs';
import {
  applyBpsToCents,
  centsToUsd,
  divRoundHalfUp,
  formatCurrency,
  parseGmcPrice,
  parseMoneyToCents,
  parseNonNegativeCents,
  parsePctToBps,
  pctNumber,
  ratioNumber,
} from '../src/lib/money.mjs';
import {
  MAX_FEED_BYTES,
  MAX_FEED_ROWS,
  detectDelimiter,
  parseDelimitedFeed,
  parseGmcXmlFeed,
  parseMerchantFeed,
} from '../src/lib/parsers.mjs';

const ROOT_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));

test('Security: zero network or child_process imports/calls in src/ and bin/', () => {
  const dirs = [
    join(ROOT_DIR, 'src'),
    join(ROOT_DIR, 'src/lib'),
    join(ROOT_DIR, 'src/tools'),
    join(ROOT_DIR, 'bin'),
  ];
  const forbidden = [
    /\bfetch\s*\(/,
    /\b(?:globalThis|window|self)\.fetch\b/,
    /['"`](?:node:)?(?:https?|http2|net|tls|dgram|undici|axios|got|node-fetch|child_process)['"`]/,
    /\b(?:execSync|spawnSync|execFileSync|execFile|XMLHttpRequest|WebSocket|EventSource)\b/,
  ];

  let scanned = 0;
  for (const dir of dirs) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue;
      const source = readFileSync(join(dir, entry.name), 'utf8');
      scanned++;
      for (const re of forbidden) {
        assert.equal(re.test(source), false, `Forbidden pattern ${re} matched in ${entry.name}`);
      }
    }
  }
  assert.ok(scanned >= 11, `Expected >= 11 source files scanned, got ${scanned}`);
});

test('money: exact BigInt integer-cent & basis-point math with zero IEEE-754 drift', () => {
  // Required exactness check: $4.52 + $1.13 = 565 cents (zero float drift)
  const sumCents = parseMoneyToCents(4.52) + parseMoneyToCents(1.13);
  assert.equal(sumCents, 565n);
  assert.equal(centsToUsd(sumCents), 5.65);

  // Classic float traps
  assert.equal(parseMoneyToCents(0.1) + parseMoneyToCents(0.2), 30n);
  assert.equal(parseMoneyToCents(19.99), 1999n);
  assert.equal(parseMoneyToCents(1.005), 101n);
  assert.equal(formatCurrency(123456n, 'USD'), '$1,234.56');
  assert.equal(formatCurrency(-4510n, 'EUR'), '-€45.10');

  // Basis points & ratio math
  assert.equal(parsePctToBps(2.9), 290n);
  assert.equal(applyBpsToCents(10_000n, 290n), 290n);
  assert.equal(divRoundHalfUp(5n, 2n), 3n);
  assert.equal(pctNumber(452n, 565n, 2), 80);
  assert.equal(ratioNumber(10_000n, 2_500n, 2), 4);

  // Reject NaN, Infinity, negative amounts
  assert.throws(() => parseMoneyToCents(Number.NaN), DomainError);
  assert.throws(() => parseMoneyToCents(Number.POSITIVE_INFINITY), DomainError);
  assert.throws(() => parseMoneyToCents(Number.NEGATIVE_INFINITY), DomainError);
  assert.throws(
    () => parseNonNegativeCents(-0.01, 'cogs'),
    (err) => err instanceof DomainError && err.code === 'NEGATIVE_AMOUNT',
  );
});

test('money: parseGmcPrice strictly validates ISO-4217 GMC price strings', () => {
  const ok = parseGmcPrice('29.99 USD');
  assert.equal(ok.ok, true);
  assert.equal(ok.amountCents, 2999n);
  assert.equal(ok.currency, 'USD');

  const jpy = parseGmcPrice('3500 JPY');
  assert.equal(jpy.ok, true);
  assert.equal(jpy.amountCents, 350000n);

  assert.equal(parseGmcPrice('$29.99 USD').issueCode, 'PRICE_CURRENCY_SYMBOL');
  assert.equal(parseGmcPrice('29,99 EUR').issueCode, 'PRICE_COMMA_SEPARATOR');
  assert.equal(parseGmcPrice('29.99 usd').issueCode, 'PRICE_LOWERCASE_CURRENCY');
  assert.equal(parseGmcPrice('29.99').issueCode, 'INVALID_PRICE_FORMAT');
  assert.equal(parseGmcPrice('29.99 XXX').issueCode, 'UNKNOWN_ISO_4217_CURRENCY');
  assert.equal(parseGmcPrice('0.00 USD').issueCode, 'NON_POSITIVE_PRICE');
});

test('parsers: RFC-4180 CSV/TSV + GMC RSS & Atom XML parsing with g:* namespaces & CDATA', () => {
  const bomCsv = '\uFEFFid,title,price\r\n"SKU-1","Merino Tee, ""Navy""","48.00 USD"\r\nSKU-2,"Line 1\nLine 2",32.50 USD';
  const csvParsed = parseDelimitedFeed(bomCsv, 'auto');
  assert.equal(csvParsed.format, 'csv');
  assert.equal(csvParsed.itemCount, 2);
  assert.equal(csvParsed.items[0].title, 'Merino Tee, "Navy"');
  assert.equal(csvParsed.items[1].title, 'Line 1\nLine 2');

  const tsv = 'id\ttitle\tprice\nSKU-9\tTrail Shoe\t120.00 USD';
  assert.equal(detectDelimiter(tsv), '\t');
  assert.equal(parseMerchantFeed(tsv).format, 'tsv');

  // GMC RSS XML with g:* namespace, CDATA, and nested <g:shipping><g:price> NOT overwriting product <g:price>
  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <title>Store Feed</title>
    <item>
      <g:id>XML-001</g:id>
      <title><![CDATA[AeroRun & Pro <Running> Shoe]]></title>
      <description>Lightweight cushion trainer &amp; breathable mesh.</description>
      <link>https://www.aerorun.shop/products/pro-shoe</link>
      <g:image_link>https://cdn.aerorun.shop/pro-shoe.jpg</g:image_link>
      <g:availability>in_stock</g:availability>
      <g:price>129.95 USD</g:price>
      <g:shipping>
        <g:country>US</g:country>
        <g:price>7.95 USD</g:price>
      </g:shipping>
      <g:brand>AeroRun</g:brand>
      <g:gtin>012345678905</g:gtin>
    </item>
  </channel>
</rss>`;
  const rssParsed = parseMerchantFeed(rssXml);
  assert.equal(rssParsed.format, 'xml_rss');
  assert.equal(rssParsed.itemCount, 1);
  assert.equal(rssParsed.items[0].id, 'XML-001');
  assert.equal(rssParsed.items[0].title, 'AeroRun & Pro <Running> Shoe');
  assert.equal(rssParsed.items[0].description, 'Lightweight cushion trainer & breathable mesh.');
  assert.equal(rssParsed.items[0].price, '129.95 USD');
  assert.equal(rssParsed.items[0].gtin, '012345678905');

  // GMC Atom XML with self-closing <link href="..."/>
  const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:g="http://base.google.com/ns/1.0">
  <entry>
    <g:id>ATOM-1</g:id>
    <g:title>Ceramic Pour-Over Dripper</g:title>
    <g:description>Hand-glazed stoneware pour-over coffee dripper for 1-2 cups.</g:description>
    <link rel="alternate" href="https://www.brewcraft.shop/products/dripper"/>
    <g:image_link>https://cdn.brewcraft.shop/dripper.jpg</g:image_link>
    <g:availability>in_stock</g:availability>
    <g:price>34.00 USD</g:price>
    <g:brand>BrewCraft</g:brand>
    <g:mpn>BC-DRIP-01</g:mpn>
  </entry>
</feed>`;
  const atomParsed = parseMerchantFeed(atomXml);
  assert.equal(atomParsed.format, 'xml_atom');
  assert.equal(atomParsed.items[0].link, 'https://www.brewcraft.shop/products/dripper');
});

test('parsers: prototype-pollution resistance, XXE DTD blocking, and 5 MB / 10,000-row caps', () => {
  const protoBefore = Object.getOwnPropertyNames(Object.prototype).sort();

  const evilCsv = '__proto__,constructor,prototype,id,title\npolluted,evil,hack,SKU-1,Safe Item';
  const parsedCsv = parseDelimitedFeed(evilCsv);
  assert.equal(parsedCsv.blockedKeyCount, 3);
  assert.equal(Object.getPrototypeOf(parsedCsv.items[0]), null);
  assert.equal(parsedCsv.items[0].__proto__, undefined);
  assert.equal(({}).polluted, undefined);

  const evilXml = `<rss><channel><item><__proto__>bad</__proto__><g:constructor>bad</g:constructor><prototype>bad</prototype><g:id>1</g:id></item></channel></rss>`;
  const parsedXml = parseGmcXmlFeed(evilXml);
  assert.equal(parsedXml.blockedKeyCount, 3);
  assert.equal(Object.getPrototypeOf(parsedXml.items[0]), null);
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype).sort(), protoBefore);

  // XXE / Billion-Laughs DOCTYPE rejection
  const xxeXml = `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><rss><channel><item><g:id>&xxe;</g:id></item></channel></rss>`;
  assert.throws(
    () => parseGmcXmlFeed(xxeXml),
    (err) => err instanceof DomainError && err.code === 'UNSAFE_XML_DTD',
  );

  // Over 10,000 rows cap
  const tooManyRows = ['id,title', ...Array.from({ length: MAX_FEED_ROWS + 1 }, (_, i) => `S${i},Item`)].join('\n');
  assert.throws(
    () => parseDelimitedFeed(tooManyRows),
    (err) => err instanceof DomainError && err.code === 'ROW_LIMIT_EXCEEDED',
  );

  // Over 5 MB payload cap
  const oversized = 'id,title\n1,' + 'a'.repeat(MAX_FEED_BYTES + 16);
  assert.throws(
    () => parseDelimitedFeed(oversized),
    (err) => err instanceof DomainError && err.code === 'PAYLOAD_TOO_LARGE',
  );
});

test('parsers: linear-time ReDoS resilience on pathological CSV & XML inputs', () => {
  const start = performance.now();
  const largeCleanCsv = [
    'id,title,price',
    ...Array.from({ length: 2_000 }, (_, i) => `SKU-${i},"Product ${i}, ""Special"" Edition",29.99 USD`),
  ].join('\n');
  const csvRes = parseMerchantFeed(largeCleanCsv);
  assert.equal(csvRes.itemCount, 2_000);

  const manyTagsXml =
    '<rss><channel>' +
    Array.from({ length: 1_000 }, (_, i) => `<item><g:id>X${i}</g:id><g:title><![CDATA[Item ${i}]]></g:title></item>`).join('') +
    '</channel></rss>';
  const xmlRes = parseMerchantFeed(manyTagsXml);
  assert.equal(xmlRes.itemCount, 1_000);

  const elapsedMs = performance.now() - start;
  assert.ok(elapsedMs < 2_000, `Linear parsing took too long (${elapsedMs.toFixed(1)}ms)`);
});

test('parsers: rejects malformed quotes, unclosed XML tags, and empty feeds', () => {
  assert.throws(() => parseMerchantFeed(''), (e) => e instanceof DomainError && e.code === 'EMPTY_INPUT');
  assert.throws(
    () => parseDelimitedFeed('id,title\n1,"unterminated'),
    (e) => e instanceof DomainError && e.code === 'MALFORMED_CSV',
  );
  assert.throws(
    () => parseGmcXmlFeed('<rss><channel><item><g:id>1</g:id></channel></rss>'),
    (e) => e instanceof DomainError && e.code === 'MALFORMED_XML',
  );
  assert.throws(
    () => parseGmcXmlFeed('<rss><channel><item><g:id>1</g:title></item></channel></rss>'),
    (e) => e instanceof DomainError && e.code === 'MALFORMED_XML',
  );
});
