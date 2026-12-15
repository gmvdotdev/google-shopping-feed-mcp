/**
 * Tool 6: calculate_shopping_bid_roas
 * Exact BigInt integer-cent & integer-basis-point Google Shopping / PMax unit-economics,
 * tROAS, and Max-CPC bid calculator with 3-tier bid table (conservative, balanced, growth).
 */

import { DomainError } from '../lib/common.mjs';
import {
  BPS_SCALE,
  ISO_4217_CURRENCIES,
  RATE_SCALE,
  applyPctToCents,
  bigIntToSafeNumber,
  centsToUsd,
  divRoundHalfUp,
  formatCurrency,
  parseDecimalToScaled,
  parseNonNegativeCents,
  parsePositiveCents,
  pctNumber,
  ratioNumber,
  requirePctScaledInRange,
} from '../lib/money.mjs';

function buildBidTier({
  tier,
  label,
  rationale,
  netRevenueCents,
  grossOrderValueCents,
  contributionMarginCents,
  targetProfitCents,
  conversionRateScaled,
}) {
  const maxCpaCents = contributionMarginCents - targetProfitCents;
  const maxCpcCents = divRoundHalfUp(maxCpaCents * conversionRateScaled, RATE_SCALE);
  const targetNetMarginPct = pctNumber(targetProfitCents, netRevenueCents, 2);
  const targetTroas = ratioNumber(netRevenueCents, maxCpaCents, 2);
  const targetTroasPct = pctNumber(netRevenueCents, maxCpaCents, 1);
  const targetTroasOnGrossValue = ratioNumber(grossOrderValueCents, maxCpaCents, 2);

  return {
    tier,
    label,
    targetNetMarginPct,
    targetProfitPerOrderCents: bigIntToSafeNumber(targetProfitCents),
    targetProfitPerOrder: centsToUsd(targetProfitCents),
    maxCpaCents: bigIntToSafeNumber(maxCpaCents),
    maxCpa: centsToUsd(maxCpaCents),
    targetTroas,
    targetTroasPct,
    targetTroasOnGrossValue,
    maxCpcCents: bigIntToSafeNumber(maxCpcCents),
    maxCpc: centsToUsd(maxCpcCents),
    rationale,
  };
}

export function calculateShoppingBidRoas(input) {
  if (!input || typeof input !== 'object') {
    throw new DomainError('INVALID_INPUT', 'Input object is required.');
  }

  const currency = String(input.currency ?? 'USD').trim().toUpperCase();
  if (!ISO_4217_CURRENCIES.has(currency)) {
    throw new DomainError('INVALID_CURRENCY', `Unsupported ISO-4217 currency code "${input.currency}".`);
  }

  // Exact BigInt cent inputs (rejects NaN, Infinity, negative values)
  const sellingPriceCents = parsePositiveCents(input.sellingPrice, 'sellingPrice');
  const cogsCents = parseNonNegativeCents(input.cogs ?? 0, 'cogs');
  const shippingSubsidyCents = parseNonNegativeCents(input.shippingSubsidy ?? 0, 'shippingSubsidy');
  const paymentFixedFeeCents = parseNonNegativeCents(input.paymentFixedFee ?? 0, 'paymentFixedFee');

  // Exact BigInt rate inputs (RATE_SCALE: 100% = 1,000,000n; 1 bps = 100n)
  const paymentFeeScaled = requirePctScaledInRange(input.paymentFeePct ?? 2.9, 0, 100, 'paymentFeePct', {
    inclusiveMin: true,
    inclusiveMax: false,
  });
  const returnRateScaled = requirePctScaledInRange(input.returnRatePct ?? 0, 0, 100, 'returnRatePct', {
    inclusiveMin: true,
    inclusiveMax: false,
  });
  const targetNetMarginScaled = requirePctScaledInRange(
    input.targetNetProfitMarginPct ?? 15,
    0,
    100,
    'targetNetProfitMarginPct',
    { inclusiveMin: true, inclusiveMax: false },
  );
  const conversionRateScaled = requirePctScaledInRange(input.conversionRatePct, 0, 100, 'conversionRatePct', {
    inclusiveMin: false,
    inclusiveMax: true,
  });

  // Optional AOV multiplier (exact BigInt milli-scale: 1.000 = 1000n)
  const aovMultMilli = parseDecimalToScaled(input.aovMultiplier ?? 1, 3, 'aovMultiplier');
  if (aovMultMilli < 100n || aovMultMilli > 20_000n) {
    throw new DomainError('INVALID_AOV_MULTIPLIER', 'aovMultiplier must be between 0.1 and 20.0.');
  }

  // 1. Order-level exact integer-cent unit economics
  const grossOrderValueCents = divRoundHalfUp(sellingPriceCents * aovMultMilli, 1000n);
  const orderCogsCents = divRoundHalfUp(cogsCents * aovMultMilli, 1000n);
  const refundAllowanceCents = applyPctToCents(grossOrderValueCents, returnRateScaled);
  const netRevenueCents = grossOrderValueCents - refundAllowanceCents;
  const paymentFeeCents = applyPctToCents(grossOrderValueCents, paymentFeeScaled) + paymentFixedFeeCents;
  const totalVariableCostsCents = orderCogsCents + shippingSubsidyCents + paymentFeeCents;
  const contributionMarginCents = netRevenueCents - totalVariableCostsCents;

  if (contributionMarginCents <= 0n) {
    throw new DomainError(
      'NON_POSITIVE_CONTRIBUTION_MARGIN',
      `Pre-ad contribution margin is ${formatCurrency(contributionMarginCents, currency)} (net revenue ${formatCurrency(netRevenueCents, currency)} minus variable costs ${formatCurrency(totalVariableCostsCents, currency)}). Profitable Shopping bidding requires positive contribution margin.`,
      {
        netRevenueCents: bigIntToSafeNumber(netRevenueCents),
        totalVariableCostsCents: bigIntToSafeNumber(totalVariableCostsCents),
        contributionMarginCents: bigIntToSafeNumber(contributionMarginCents),
      },
    );
  }

  const contributionMarginPct = pctNumber(contributionMarginCents, netRevenueCents, 2);
  const contributionMarginBps = bigIntToSafeNumber(divRoundHalfUp(contributionMarginCents * BPS_SCALE, netRevenueCents));

  // 2. Breakeven ROAS & Max-CPC (exact BigInt)
  const breakevenMaxCpaCents = contributionMarginCents;
  const breakevenRoas = ratioNumber(netRevenueCents, breakevenMaxCpaCents, 2);
  const breakevenRoasPct = pctNumber(netRevenueCents, breakevenMaxCpaCents, 1);
  const breakevenRoasOnGrossValue = ratioNumber(grossOrderValueCents, breakevenMaxCpaCents, 2);
  const breakevenMaxCpcCents = divRoundHalfUp(breakevenMaxCpaCents * conversionRateScaled, RATE_SCALE);

  // 3. Target tROAS & Max-CPC
  const targetProfitPerOrderCents = applyPctToCents(netRevenueCents, targetNetMarginScaled);
  const targetMaxCpaCents = contributionMarginCents - targetProfitPerOrderCents;
  if (targetMaxCpaCents <= 0n) {
    throw new DomainError(
      'UNACHIEVABLE_TARGET_MARGIN',
      `Target net profit margin (${pctNumber(targetProfitPerOrderCents, netRevenueCents, 2)}%) meets or exceeds pre-ad contribution margin (${contributionMarginPct}%), leaving zero ad budget.`,
      {
        contributionMarginCents: bigIntToSafeNumber(contributionMarginCents),
        targetProfitPerOrderCents: bigIntToSafeNumber(targetProfitPerOrderCents),
        contributionMarginPct,
      },
    );
  }

  const targetTroas = ratioNumber(netRevenueCents, targetMaxCpaCents, 2);
  const targetTroasPct = pctNumber(netRevenueCents, targetMaxCpaCents, 1);
  const targetTroasOnGrossValue = ratioNumber(grossOrderValueCents, targetMaxCpaCents, 2);
  const targetMaxCpcCents = divRoundHalfUp(targetMaxCpaCents * conversionRateScaled, RATE_SCALE);

  // 4. 3-Tier Bid Table (conservative, balanced, growth)
  // Conservative: add +500 bps (+5% of net revenue) safety buffer, capped cleanly at 85% of CM
  // so conservative always stays strictly achievable (and >= balanced target profit).
  const maxConservativeProfitCents = divRoundHalfUp(contributionMarginCents * 85n, 100n);
  const plus5PctBufferCents = targetProfitPerOrderCents + applyPctToCents(netRevenueCents, 50_000n);
  const conservativeProfitCents =
    plus5PctBufferCents <= maxConservativeProfitCents
      ? plus5PctBufferCents
      : maxConservativeProfitCents > targetProfitPerOrderCents
        ? maxConservativeProfitCents
        : targetProfitPerOrderCents;

  // Growth: capture higher impression share by reducing required net margin to 50% of target
  // (while remaining strictly profitable above breakeven).
  const growthProfitCents = divRoundHalfUp(targetProfitPerOrderCents, 2n);

  const bidTiers = [
    buildBidTier({
      tier: 'conservative',
      label: 'Conservative (Profit Protection)',
      rationale: 'Higher tROAS floor and tighter Max-CPC with extra margin buffer for volatile auctions or high-return SKUs.',
      netRevenueCents,
      grossOrderValueCents,
      contributionMarginCents,
      targetProfitCents: conservativeProfitCents,
      conversionRateScaled,
    }),
    buildBidTier({
      tier: 'balanced',
      label: 'Balanced (Target Net Margin)',
      rationale: 'Matches your exact target net profit margin after COGS, shipping subsidy, payment fees, and returns.',
      netRevenueCents,
      grossOrderValueCents,
      contributionMarginCents,
      targetProfitCents: targetProfitPerOrderCents,
      conversionRateScaled,
    }),
    buildBidTier({
      tier: 'growth',
      label: 'Growth (Volume & Impression Share)',
      rationale: 'Reinvests half of target net margin into higher CPC bids to expand Shopping/PMax impression share while staying profitable.',
      netRevenueCents,
      grossOrderValueCents,
      contributionMarginCents,
      targetProfitCents: growthProfitCents,
      conversionRateScaled,
    }),
  ];

  const structured = {
    currency,
    inputs: {
      sellingPriceCents: bigIntToSafeNumber(sellingPriceCents),
      cogsCents: bigIntToSafeNumber(cogsCents),
      shippingSubsidyCents: bigIntToSafeNumber(shippingSubsidyCents),
      paymentFeePct: ratioNumber(paymentFeeScaled, 10_000n, 4),
      paymentFixedFeeCents: bigIntToSafeNumber(paymentFixedFeeCents),
      returnRatePct: ratioNumber(returnRateScaled, 10_000n, 4),
      targetNetProfitMarginPct: ratioNumber(targetNetMarginScaled, 10_000n, 4),
      conversionRatePct: ratioNumber(conversionRateScaled, 10_000n, 4),
      aovMultiplier: ratioNumber(aovMultMilli, 1000n, 3),
    },
    unitEconomics: {
      grossOrderValueCents: bigIntToSafeNumber(grossOrderValueCents),
      grossOrderValue: centsToUsd(grossOrderValueCents),
      refundAllowanceCents: bigIntToSafeNumber(refundAllowanceCents),
      refundAllowance: centsToUsd(refundAllowanceCents),
      netRevenueCents: bigIntToSafeNumber(netRevenueCents),
      netRevenue: centsToUsd(netRevenueCents),
      orderCogsCents: bigIntToSafeNumber(orderCogsCents),
      shippingSubsidyCents: bigIntToSafeNumber(shippingSubsidyCents),
      paymentFeeCents: bigIntToSafeNumber(paymentFeeCents),
      totalVariableCostsCents: bigIntToSafeNumber(totalVariableCostsCents),
      totalVariableCosts: centsToUsd(totalVariableCostsCents),
      contributionMarginCents: bigIntToSafeNumber(contributionMarginCents),
      contributionMargin: centsToUsd(contributionMarginCents),
      contributionMarginPct,
      contributionMarginBps,
    },
    breakeven: {
      breakevenRoas,
      breakevenRoasPct,
      breakevenRoasOnGrossValue,
      breakevenMaxCpaCents: bigIntToSafeNumber(breakevenMaxCpaCents),
      breakevenMaxCpa: centsToUsd(breakevenMaxCpaCents),
      breakevenMaxCpcCents: bigIntToSafeNumber(breakevenMaxCpcCents),
      breakevenMaxCpc: centsToUsd(breakevenMaxCpcCents),
    },
    target: {
      targetProfitPerOrderCents: bigIntToSafeNumber(targetProfitPerOrderCents),
      targetProfitPerOrder: centsToUsd(targetProfitPerOrderCents),
      targetTroas,
      targetTroasPct,
      targetTroasOnGrossValue,
      targetMaxCpaCents: bigIntToSafeNumber(targetMaxCpaCents),
      targetMaxCpa: centsToUsd(targetMaxCpaCents),
      targetMaxCpcCents: bigIntToSafeNumber(targetMaxCpcCents),
      targetMaxCpc: centsToUsd(targetMaxCpcCents),
    },
    bidTiers,
  };

  const lines = [
    `Google Shopping / PMax Bid & tROAS Model (${formatCurrency(sellingPriceCents, currency)} SKU, AOV x${structured.inputs.aovMultiplier}, CVR ${structured.inputs.conversionRatePct}%):`,
    `- Net Revenue: ${formatCurrency(netRevenueCents, currency)} | Variable Costs: ${formatCurrency(totalVariableCostsCents, currency)} | Contribution Margin: ${formatCurrency(contributionMarginCents, currency)} (${contributionMarginPct}%)`,
    `- Breakeven: ${breakevenRoas}x ROAS (${breakevenRoasPct}%) | Max CPA: ${formatCurrency(breakevenMaxCpaCents, currency)} | Max CPC: ${formatCurrency(breakevenMaxCpcCents, currency)}`,
    `- Target (${structured.inputs.targetNetProfitMarginPct}% Net Margin): ${targetTroas}x tROAS (${targetTroasPct}%) | Max CPA: ${formatCurrency(targetMaxCpaCents, currency)} | Max CPC: ${formatCurrency(targetMaxCpcCents, currency)}`,
    '- 3-Tier Bid Table:',
    ...bidTiers.map(
      (t) =>
        `  * ${t.tier}: tROAS ${t.targetTroas}x (${t.targetTroasPct}%) | Max CPC ${formatCurrency(BigInt(t.maxCpcCents), currency)} | Net Margin ${t.targetNetMarginPct}%`,
    ),
  ];

  return { structured, summaryText: lines.join('\n') };
}
