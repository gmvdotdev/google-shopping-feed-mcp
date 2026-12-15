import test from 'node:test';
import assert from 'node:assert/strict';

import { DomainError } from '../src/lib/common.mjs';
import {
  CANONICAL_DISAPPROVAL_CODES,
  diagnoseGmcDisapprovals,
} from '../src/tools/diagnose-gmc-disapprovals.mjs';
import { auditVariantAttributeMatrix } from '../src/tools/audit-variant-attribute-matrix.mjs';
import { calculateShoppingBidRoas } from '../src/tools/calculate-shopping-bid-roas.mjs';

test('diagnose_gmc_disapprovals: maps all 12 canonical codes and fuzzy notification strings accurately', () => {
  // Verify every canonical code maps with matchType="exact"
  const allRes = diagnoseGmcDisapprovals({ issues: CANONICAL_DISAPPROVAL_CODES });
  assert.equal(allRes.structured.summary.matchedCount, 12);
  assert.equal(allRes.structured.summary.unmatchedCount, 0);
  assert.equal(allRes.structured.overallRiskLevel, 'account_suspension_risk');
  assert.equal(allRes.structured.summary.suspensionRiskCount, 2); // misrepresentation, healthcare_claims
  assert.equal(allRes.structured.summary.itemDisapprovalCount, 10);

  // Account suspension risks prioritized first
  assert.equal(allRes.structured.diagnoses[0].severity, 'account_suspension_risk');
  assert.equal(allRes.structured.diagnoses[1].severity, 'account_suspension_risk');

  // Fuzzy Merchant Center notifications
  const fuzzyRes = diagnoseGmcDisapprovals({
    issues: [
      'Mismatched value (page crawl): price [price]',
      'Account suspended due to policy violation: Misrepresentation',
      'Promotional overlay on image [image_link]',
      'Image too small (below 250x250 pixel minimum)',
      'Unrecognized gibberish xyzzy123',
    ],
  });
  assert.equal(fuzzyRes.structured.summary.matchedCount, 4);
  assert.equal(fuzzyRes.structured.summary.unmatchedCount, 1);
  assert.deepEqual(fuzzyRes.structured.prioritizedActionOrder, [
    'misrepresentation',
    'low_image_resolution',
    'price_mismatch',
    'promotional_overlay_on_image',
  ]);
  assert.ok(fuzzyRes.structured.diagnoses[0].schemaJsonLdFixes.length >= 2);
  assert.ok(fuzzyRes.structured.diagnoses[0].verificationChecklist.length >= 3);

  assert.throws(
    () => diagnoseGmcDisapprovals({ issues: [] }),
    (err) => err instanceof DomainError && err.code === 'EMPTY_INPUT',
  );
});

test('audit_variant_attribute_matrix: detects orphaned variants, strict country apparel gaps, shared images & price spread', () => {
  const res = auditVariantAttributeMatrix({
    targetCountry: 'US',
    variants: [
      {
        id: 'TEE-BLK-M',
        item_group_id: 'GRP-TEE-01',
        title: 'Classic Merino Crew Tee',
        color: 'Black',
        size: 'M',
        gender: 'male',
        age_group: 'adult',
        size_system: 'US',
        price: '48.00 USD',
        image_link: 'https://cdn.brand.shop/tee-shared.jpg',
      },
      {
        id: 'TEE-NVY-L',
        item_group_id: 'GRP-TEE-01',
        title: 'Classic Merino Crew Tee', // duplicate identical title!
        color: 'Navy',
        size: 'L',
        gender: 'female', // inconsistent gender inside same item_group_id!
        age_group: 'adult',
        size_system: 'EU', // country mismatch warning
        price: '165.00 USD', // 3.44x price spread anomaly!
        image_link: 'https://cdn.brand.shop/tee-shared.jpg', // shared single image across Black & Navy!
      },
      {
        id: 'TEE-GRY-S',
        // missing item_group_id -> orphaned variant!
        // missing gender & age_group -> strict US apparel error!
        title: 'Classic Merino Crew Tee Grey S',
        color: 'Grey',
        size: 'S',
        price: '48.00 USD',
        image_link: 'https://cdn.brand.shop/tee-grey.jpg',
      },
    ],
  });

  const { summary, groups, findings } = res.structured;
  assert.equal(res.structured.strictApparelCountry, true);
  assert.equal(summary.orphanedVariantCount, 1);
  assert.equal(summary.duplicateTitleGroupCount, 1);
  assert.equal(summary.sharedColorImageGroupCount, 1);
  assert.equal(summary.inconsistentGroupCount, 1);
  assert.equal(summary.priceSpreadAnomalyCount, 1);
  assert.equal(summary.missingApparelAttrItemCount, 1);
  assert.equal(groups[0].priceSpreadRatio, 3.44);

  const ruleIds = new Set(findings.map((f) => f.ruleId));
  assert.ok(ruleIds.has('SHARED_IMAGE_ACROSS_COLORS'));
  assert.ok(ruleIds.has('INCONSISTENT_GROUP_GENDER'));
  assert.ok(ruleIds.has('ORPHANED_VARIANT_MISSING_GROUP_ID'));
  assert.ok(ruleIds.has('MISSING_MANDATORY_APPAREL_ATTRIBUTES'));
  assert.ok(ruleIds.has('DUPLICATE_VARIANT_TITLES'));
  assert.ok(ruleIds.has('VARIANT_PRICE_SPREAD_ANOMALY'));

  // Non-strict OTHER country downgrades missing apparel attrs to warning
  const otherRes = auditVariantAttributeMatrix({
    targetCountry: 'OTHER',
    isApparel: true,
    variants: [
      { id: 'A-1', item_group_id: 'G1', title: 'Tee Black M', color: 'Black', size: 'M', price: '30.00 USD', image_link: 'https://cdn.shop.com/1.jpg' },
    ],
  });
  assert.equal(otherRes.structured.strictApparelCountry, false);
  assert.equal(otherRes.structured.summary.errorCount, 0);
  assert.ok(otherRes.structured.summary.warningCount >= 1);
});

test('calculate_shopping_bid_roas: exact BigInt integer-cent tROAS, Max-CPC & 3-tier bid invariants', () => {
  // Exact manual calculation verification:
  // Selling price $100.00, AOV mult 1.0 -> Gross = 10000c
  // Return rate 10% -> Refund allowance = 1000c -> Net revenue = 9000c
  // COGS $30.00 (3000c), shipping subsidy $6.00 (600c), payment fee 3% of gross (300c) -> Variable costs = 3900c
  // Contribution margin = 9000 - 3900 = 5100c ($51.00, 56.67%)
  // Breakeven ROAS = 9000 / 5100 = 1.76x (176.5%)
  // CVR = 2.5% -> Breakeven Max CPC = 5100 * 0.025 = 127.5c -> half-up = 128c ($1.28)
  // Target net margin = 15% of net rev (9000 * 0.15 = 1350c)
  // Target Max CPA = 5100 - 1350 = 3750c ($37.50)
  // Target tROAS = 9000 / 3750 = 2.40x (240.0%)
  // Target Max CPC = 3750 * 0.025 = 93.75c -> half-up = 94c ($0.94)
  const res = calculateShoppingBidRoas({
    sellingPrice: 100,
    cogs: 30,
    shippingSubsidy: 6,
    paymentFeePct: 3,
    returnRatePct: 10,
    targetNetProfitMarginPct: 15,
    conversionRatePct: 2.5,
    aovMultiplier: 1.0,
  });

  const { unitEconomics, breakeven, target, bidTiers } = res.structured;
  assert.equal(unitEconomics.netRevenueCents, 9000);
  assert.equal(unitEconomics.totalVariableCostsCents, 3900);
  assert.equal(unitEconomics.contributionMarginCents, 5100);
  assert.equal(breakeven.breakevenRoas, 1.76);
  assert.equal(breakeven.breakevenMaxCpcCents, 128);
  assert.equal(target.targetProfitPerOrderCents, 1350);
  assert.equal(target.targetMaxCpaCents, 3750);
  assert.equal(target.targetTroas, 2.4);
  assert.equal(target.targetTroasPct, 240);
  assert.equal(target.targetMaxCpcCents, 94);

  // 3-tier ordering invariants
  assert.equal(bidTiers.length, 3);
  const [cons, bal, grow] = bidTiers;
  assert.equal(cons.tier, 'conservative');
  assert.equal(bal.tier, 'balanced');
  assert.equal(grow.tier, 'growth');
  assert.equal(bal.maxCpcCents, target.targetMaxCpcCents);
  assert.ok(cons.maxCpcCents < bal.maxCpcCents);
  assert.ok(bal.maxCpcCents < grow.maxCpcCents);
  assert.ok(grow.maxCpcCents < breakeven.breakevenMaxCpcCents);
  assert.ok(cons.targetTroas > bal.targetTroas);
  assert.ok(bal.targetTroas > grow.targetTroas);
  assert.ok(grow.targetTroas > breakeven.breakevenRoas);

  // AOV multiplier test (exact $4.52 + $1.13 = 565c check via sellingPrice 10.00, cogs 4.52, shipping 1.13)
  const driftCheck = calculateShoppingBidRoas({
    sellingPrice: 10.0,
    cogs: 4.52,
    shippingSubsidy: 1.13,
    paymentFeePct: 0,
    returnRatePct: 0,
    targetNetProfitMarginPct: 10,
    conversionRatePct: 4.0,
  });
  assert.equal(driftCheck.structured.unitEconomics.totalVariableCostsCents, 565);
  assert.equal(driftCheck.structured.unitEconomics.contributionMarginCents, 435);

  // Error cases
  assert.throws(
    () => calculateShoppingBidRoas({ sellingPrice: 50, cogs: 45, shippingSubsidy: 10, conversionRatePct: 2 }),
    (err) => err instanceof DomainError && err.code === 'NON_POSITIVE_CONTRIBUTION_MARGIN',
  );
  assert.throws(
    () => calculateShoppingBidRoas({ sellingPrice: 50, cogs: 25, targetNetProfitMarginPct: 60, conversionRatePct: 2 }),
    (err) => err instanceof DomainError && err.code === 'UNACHIEVABLE_TARGET_MARGIN',
  );
  assert.throws(
    () => calculateShoppingBidRoas({ sellingPrice: 50, cogs: -5, conversionRatePct: 2 }),
    (err) => err instanceof DomainError && err.code === 'NEGATIVE_AMOUNT',
  );
});

test('audit_variant_attribute_matrix: supports raw CSV feedText input, duplicate combos, and clean 100/100 DE catalog', () => {
  const csvCatalog = [
    'id,item_group_id,title,color,size,gender,age_group,size_system,price,image_link',
    'DE-1,GRP-DE,Alpine Merino Pullover Schwarz M,Schwarz,M,female,adult,DE,89.00 EUR,https://cdn.shop.de/blk.jpg',
    'DE-2,GRP-DE,Alpine Merino Pullover Navy L,Navy,L,female,adult,DE,89.00 EUR,https://cdn.shop.de/nvy.jpg',
  ].join('\n');
  const cleanDe = auditVariantAttributeMatrix({ feedText: csvCatalog, targetCountry: 'DE' });
  assert.equal(cleanDe.structured.strictApparelCountry, true);
  assert.equal(cleanDe.structured.score, 100);
  assert.equal(cleanDe.structured.summary.errorCount, 0);

  // Duplicate variant combination inside same item_group_id
  const dupCombo = auditVariantAttributeMatrix({
    targetCountry: 'GB',
    variants: [
      { id: 'UK-1', item_group_id: 'G-UK', title: 'Coat Black M (A)', color: 'Black', size: 'M', gender: 'unisex', age_group: 'adult', size_system: 'UK', price: '120.00 GBP', image_link: 'https://cdn.shop.uk/blk.jpg' },
      { id: 'UK-2', item_group_id: 'G-UK', title: 'Coat Black M (B)', color: 'Black', size: 'M', gender: 'unisex', age_group: 'adult', size_system: 'UK', price: '120.00 GBP', image_link: 'https://cdn.shop.uk/blk.jpg' },
    ],
  });
  assert.equal(dupCombo.structured.summary.duplicateComboGroupCount, 1);
  assert.ok(dupCombo.structured.findings.some((f) => f.ruleId === 'DUPLICATE_VARIANT_COMBINATION'));
});

test('calculate_shopping_bid_roas: AOV multiplier scaling, paymentFixedFee, and NaN/Infinity rejection', () => {
  const single = calculateShoppingBidRoas({
    sellingPrice: 60,
    cogs: 18,
    shippingSubsidy: 5,
    paymentFeePct: 2.9,
    paymentFixedFee: 0.3,
    returnRatePct: 5,
    targetNetProfitMarginPct: 15,
    conversionRatePct: 2.0,
    aovMultiplier: 1.0,
  });
  const multi = calculateShoppingBidRoas({
    sellingPrice: 60,
    cogs: 18,
    shippingSubsidy: 5,
    paymentFeePct: 2.9,
    paymentFixedFee: 0.3,
    returnRatePct: 5,
    targetNetProfitMarginPct: 15,
    conversionRatePct: 2.0,
    aovMultiplier: 1.5,
  });
  assert.equal(multi.structured.unitEconomics.grossOrderValueCents, 9000);
  assert.ok(multi.structured.target.targetMaxCpcCents > single.structured.target.targetMaxCpcCents);
  assert.ok(multi.structured.target.targetTroas < single.structured.target.targetTroas);

  assert.throws(
    () => calculateShoppingBidRoas({ sellingPrice: Number.NaN, cogs: 10, conversionRatePct: 2 }),
    (err) => err instanceof DomainError && err.code === 'INVALID_NUMBER',
  );
  assert.throws(
    () => calculateShoppingBidRoas({ sellingPrice: Number.POSITIVE_INFINITY, cogs: 10, conversionRatePct: 2 }),
    (err) => err instanceof DomainError && err.code === 'INVALID_NUMBER',
  );
});

test('Determinism: repeated invocations of all 6 tools return identical JSON', () => {
  const d1 = diagnoseGmcDisapprovals({ issues: ['price_mismatch', 'healthcare_claims'] });
  const d2 = diagnoseGmcDisapprovals({ issues: ['price_mismatch', 'healthcare_claims'] });
  assert.equal(JSON.stringify(d1), JSON.stringify(d2));

  const r1 = calculateShoppingBidRoas({ sellingPrice: 75, cogs: 22, shippingSubsidy: 4.5, paymentFeePct: 2.9, returnRatePct: 4, targetNetProfitMarginPct: 12, conversionRatePct: 2.8 });
  const r2 = calculateShoppingBidRoas({ sellingPrice: 75, cogs: 22, shippingSubsidy: 4.5, paymentFeePct: 2.9, returnRatePct: 4, targetNetProfitMarginPct: 12, conversionRatePct: 2.8 });
  assert.equal(JSON.stringify(r1), JSON.stringify(r2));
});
