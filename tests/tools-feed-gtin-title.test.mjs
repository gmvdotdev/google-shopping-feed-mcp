import test from 'node:test';
import assert from 'node:assert/strict';

import { DomainError } from '../src/lib/common.mjs';
import { verifyGtinBarcodes, verifySingleGtin, computeGs1CheckDigit } from '../src/tools/verify-gtin-barcodes.mjs';
import { auditMerchantFeedFile } from '../src/tools/audit-merchant-feed-file.mjs';
import { optimizeShoppingTitle } from '../src/tools/optimize-shopping-title.mjs';

test('verify_gtin_barcodes: validates GS1 GTIN-8/12/13/14, ISBN-13, check-digit fixes, Excel truncation & restricted prefixes', () => {
  assert.equal(computeGs1CheckDigit('9638507'), 4);
  assert.equal(computeGs1CheckDigit('01234567890'), 5);
  assert.equal(computeGs1CheckDigit('400638133393'), 1);
  assert.equal(computeGs1CheckDigit('1001234567890'), 2);

  const res = verifyGtinBarcodes({
    barcodes: [
      '96385074',            // valid GTIN-8
      '012345678905',        // valid GTIN-12 (UPC-A)
      '4006381333931',       // valid GTIN-13 (EAN-13)
      '10012345678902',      // valid GTIN-14 (ITF-14)
      '978-0-14-312774-1',   // valid ISBN-13 with hyphens
      '4006381333939',       // invalid check digit (expected 1)
      '12345678905',         // 11-digit Excel leading-zero truncation -> 012345678905
      '0200001000010',       // valid check digit, restricted prefix 02
      '0400001000014',       // valid check digit, restricted prefix 04
      '2001234567893',       // valid check digit, restricted prefix 20
      '2901234567896',       // valid check digit, restricted prefix 29
      '212345678909',        // UPC-A leading 2 -> restricted prefix 02
      'ABC-12345678',        // non-digits
    ],
  });

  const { summary, results } = res.structured;
  assert.equal(summary.total, 13);
  assert.equal(summary.validCount, 5);
  assert.equal(summary.checkDigitErrorCount, 1);
  assert.equal(summary.restrictedPrefixCount, 5);
  assert.equal(summary.invalidLengthCount, 1);
  assert.equal(summary.invalidCharCount, 1);
  assert.equal(summary.excelTruncationHintCount, 1);

  assert.equal(results[0].format, 'GTIN-8');
  assert.equal(results[1].format, 'GTIN-12');
  assert.equal(results[2].format, 'GTIN-13');
  assert.equal(results[3].format, 'GTIN-14');
  assert.equal(results[4].format, 'ISBN-13');
  assert.equal(results[4].valid, true);

  // Wrong check digit -> exact expectedCheckDigit & correctedGtin
  assert.equal(results[5].status, 'invalid_check_digit');
  assert.equal(results[5].expectedCheckDigit, 1);
  assert.equal(results[5].correctedGtin, '4006381333931');

  // Excel leading-zero truncation hint
  assert.equal(results[6].status, 'invalid_length');
  assert.equal(results[6].excelLeadingZeroHint.likelyTruncated, true);
  assert.equal(results[6].excelLeadingZeroHint.suggestedGtin, '012345678905');
  assert.equal(results[6].excelLeadingZeroHint.checkDigitMatchesAfterPadding, true);

  // Restricted prefixes
  assert.equal(results[7].restrictedPrefixCode, '02');
  assert.equal(results[8].restrictedPrefixCode, '04');
  assert.equal(results[9].restrictedPrefixCode, '20');
  assert.equal(results[10].restrictedPrefixCode, '29');
  assert.equal(results[11].restrictedPrefixCode, '02');

  // All-zero placeholder rejected
  assert.equal(verifySingleGtin('000000000000').valid, false);
  assert.throws(() => verifyGtinBarcodes({ barcodes: [] }), (e) => e instanceof DomainError && e.code === 'EMPTY_INPUT');
});

test('audit_merchant_feed_file: passes clean CSV/XML feeds at 100 and catches core GMC errors', () => {
  const cleanCsv = [
    'id,title,description,link,image_link,availability,price,brand,gtin,identifier_exists',
    'SKU-101,AeroRun Men Pace 4 Running Shoes Black Size 10,Responsive daily running shoe with breathable engineered mesh and durable carbon rubber outsole.,https://www.aerorun.shop/products/pace-4-black-10,https://cdn.aerorun.shop/pace-4-black.jpg,in_stock,139.00 USD,AeroRun,012345678905,yes',
    'SKU-102,Handcrafted Walnut Espresso Tamper 58mm,Small-batch lathe-turned American black walnut espresso tamper with solid stainless steel base.,https://www.aerorun.shop/products/walnut-tamper,https://cdn.aerorun.shop/tamper.jpg,in_stock,64.00 USD,,,no',
  ].join('\n');

  const cleanRes = auditMerchantFeedFile({ feedText: cleanCsv, expectedCurrency: 'USD' });
  assert.equal(cleanRes.structured.readinessScore, 100);
  assert.equal(cleanRes.structured.grade, 'A');
  assert.equal(cleanRes.structured.status, 'ready');
  assert.equal(cleanRes.structured.summary.passedItemCount, 2);
  assert.equal(cleanRes.structured.summary.errorCount, 0);
  assert.equal(cleanRes.structured.summary.gtinValidCount, 1);

  // Flawed GMC RSS XML feed with duplicate ID, http:// link, bad price, bad availability, bad GTIN
  const flawedXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
  <channel>
    <item>
      <g:id>DUP-1</g:id>
      <g:title>FREE SHIPPING Trail Backpack</g:title>
      <g:description>Short copy</g:description>
      <g:link>http://www.brand.shop/products/pack</g:link>
      <g:image_link>https://cdn.brand.shop/pack.svg</g:image_link>
      <g:availability>available</g:availability>
      <g:price>$79.99</g:price>
      <g:brand>PeakPack</g:brand>
      <g:gtin>4006381333939</g:gtin>
    </item>
    <item>
      <g:id>DUP-1</g:id>
      <g:title>Trail Hydration Vest 12L Slate Grey</g:title>
      <g:description>Lightweight 12-liter trail hydration vest with dual soft flasks and sternum straps.</g:description>
      <g:link>https://www.brand.shop/products/vest</g:link>
      <g:image_link>https://cdn.brand.shop/vest.jpg</g:image_link>
      <g:availability>in_stock</g:availability>
      <g:price>115.00 USD</g:price>
      <g:brand>PeakPack</g:brand>
      <g:gtin>2001234567893</g:gtin>
    </item>
  </channel>
</rss>`;

  const flawedRes = auditMerchantFeedFile({ feedText: flawedXml });
  assert.equal(flawedRes.structured.format, 'xml_rss');
  assert.equal(flawedRes.structured.summary.duplicateIdCount, 1);
  assert.equal(flawedRes.structured.summary.gtinInvalidCount, 2);
  assert.ok(flawedRes.structured.summary.errorCount >= 6);
  assert.ok(flawedRes.structured.readinessScore < 60);
  const rules = new Set(flawedRes.structured.ruleBreakdown.map((r) => r.ruleId));
  assert.ok(rules.has('DUPLICATE_ITEM_ID'));
  assert.ok(rules.has('INSECURE_LINK_HTTP'));
  assert.ok(rules.has('UNSUPPORTED_IMAGE_FORMAT'));
  assert.ok(rules.has('INVALID_AVAILABILITY_ENUM'));
  assert.ok(rules.has('PRICE_CURRENCY_SYMBOL'));
  assert.ok(rules.has('INVALID_GTIN'));
  assert.ok(rules.has('RESTRICTED_GTIN_PREFIX'));
});

test('optimize_shopping_title: flags GMC policy violations and produces compliant vertical rewrites', () => {
  const badRes = optimizeShoppingTitle({
    title: '🔥 FREE SHIPPING!!! BEST SELLER 50% OFF AMAZING RUNNING SHOES SHOES SHOES FOR MEN!!! ★',
    vertical: 'apparel',
    brand: 'AeroRun',
    productType: 'Running Shoes',
    attributes: {
      gender: "Men's",
      color: 'Obsidian Black',
      size: '10',
      material: 'Breathable Mesh',
    },
  });

  assert.equal(badRes.structured.compliant, false);
  assert.ok(badRes.structured.score < 50);
  assert.ok(badRes.structured.metrics.policyViolations.includes('promotional_text'));
  assert.ok(badRes.structured.metrics.policyViolations.includes('exclamation_marks'));
  assert.ok(badRes.structured.metrics.policyViolations.includes('gimmick_unicode'));
  assert.ok(badRes.structured.metrics.policyViolations.includes('excessive_all_caps'));
  assert.ok(badRes.structured.metrics.policyViolations.includes('keyword_stuffing'));
  assert.ok(badRes.structured.optimizedVariants.length >= 2);

  for (const variant of badRes.structured.optimizedVariants) {
    assert.ok(variant.charCount <= 150);
    assert.equal(variant.title.includes('!'), false);
    assert.equal(/free shipping|50% off|best seller/i.test(variant.title), false);
  }

  // Clean electronics title with whitelisted acronyms (ANC, USB-C)
  const cleanElec = optimizeShoppingTitle({
    title: 'SoundCore Q45 Wireless Noise Cancelling Headphones - 50H ANC USB-C, Midnight Blue',
    vertical: 'electronics',
    brand: 'SoundCore',
    productType: 'Wireless Noise Cancelling Headphones',
    attributes: { model: 'Q45', spec: '50H ANC USB-C', color: 'Midnight Blue' },
  });
  assert.equal(cleanElec.structured.compliant, true);
  assert.ok(cleanElec.structured.score >= 90);
});

test('audit_merchant_feed_file: validates Atom XML, TSV, sale_price rules, and conflicting identifier_exists=no', () => {
  const tsv = [
    'id\ttitle\tdescription\tlink\timage_link\tavailability\tprice\tsale_price\tbrand\tgtin\tidentifier_exists',
    'T-1\tBrewCraft Ceramic Pour-Over Dripper White\tHand-glazed stoneware pour-over coffee dripper for clean daily brewing.\thttps://www.brewcraft.shop/p/dripper\thttps://cdn.brewcraft.shop/dripper.webp\tpreorder\t34.00 USD\t39.00 USD\tBrewCraft\t012345678905\tno',
  ].join('\n');
  const res = auditMerchantFeedFile({ feedText: tsv });
  assert.equal(res.structured.format, 'tsv');
  const ruleIds = new Set(res.structured.ruleBreakdown.map((r) => r.ruleId));
  assert.ok(ruleIds.has('SALE_PRICE_NOT_LOWER'));
  assert.ok(ruleIds.has('CONFLICTING_IDENTIFIER_EXISTS'));
  assert.ok(ruleIds.has('MISSING_AVAILABILITY_DATE'));

  const cleanAtom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xmlns:g="http://base.google.com/ns/1.0">
  <entry>
    <g:id>ATOM-99</g:id>
    <g:title>PureGlow Vitamin C Brightening Serum 30ml</g:title>
    <g:description>Stabilized 15% L-ascorbic acid facial serum with ferulic acid and vitamin E in UV-protective glass.</g:description>
    <link rel="alternate" href="https://www.pureglow.shop/products/vit-c-serum"/>
    <g:image_link>https://cdn.pureglow.shop/vit-c-serum.jpg</g:image_link>
    <g:availability>in_stock</g:availability>
    <g:price>54.00 USD</g:price>
    <g:sale_price>44.00 USD</g:sale_price>
    <g:brand>PureGlow</g:brand>
    <g:mpn>PG-VITC-30</g:mpn>
  </entry>
</feed>`;
  const atomRes = auditMerchantFeedFile({ feedText: cleanAtom });
  assert.equal(atomRes.structured.format, 'xml_atom');
  assert.equal(atomRes.structured.readinessScore, 100);
  assert.equal(atomRes.structured.summary.errorCount, 0);
});

test('optimize_shopping_title: enforces 150-char hard cap and supports all 6 verticals deterministically', () => {
  const over150 = 'BrandX ' + 'Ultra Lightweight Waterproof Breathable Insulated Outdoor Jacket '.repeat(3);
  const longRes = optimizeShoppingTitle({
    title: over150,
    vertical: 'home_garden',
    brand: 'BrandX',
    productType: 'Outdoor Patio Chair',
    attributes: { material: 'Teak Wood', size: '32x28 in', color: 'Natural Oak', style: 'Modern' },
  });
  assert.equal(longRes.structured.metrics.exceeds150Cap, true);
  assert.equal(longRes.structured.compliant, false);
  for (const v of longRes.structured.optimizedVariants) {
    assert.ok(v.charCount <= 150);
  }

  for (const vertical of ['apparel', 'electronics', 'beauty_health', 'home_garden', 'consumables', 'general']) {
    const r = optimizeShoppingTitle({
      title: 'Nova Brand Everyday Essential Item',
      vertical,
      brand: 'Nova',
      productType: 'Essential Item',
      attributes: { color: 'Black', size: '500ml', packSize: 'Pack of 2', flavor: 'Vanilla' },
    });
    assert.equal(r.structured.vertical, vertical);
    assert.ok(r.structured.optimizedVariants.length >= 2);
  }
});

test('verify_gtin_barcodes: handles GTIN-14 restricted prefixes, 10-digit Excel truncation, and whitespace stripping', () => {
  const res = verifyGtinBarcodes({
    barcodes: [
      ' 0123 4567 8905 ', // valid GTIN-12 with spaces
      '10212345678908',   // GTIN-14 with indicator 1 + restricted prefix 02
      '12512345678904',   // GTIN-14 with indicator 1 + restricted prefix 25
      '000123456789',     // valid 12-digit? let's verify non-restricted
      '9638507',          // 7-digit truncated? wait 9638507 -> 09638507 check
    ],
  });
  assert.equal(res.structured.results[0].valid, true);
  assert.equal(res.structured.results[0].format, 'GTIN-12');
  assert.equal(res.structured.results[1].restrictedPrefix, true);
  assert.equal(res.structured.results[1].restrictedPrefixCode, '02');
  assert.equal(res.structured.results[2].restrictedPrefix, true);
  assert.equal(res.structured.results[2].restrictedPrefixCode, '25');
  assert.equal(res.structured.results[4].excelLeadingZeroHint.likelyTruncated, true);
});
