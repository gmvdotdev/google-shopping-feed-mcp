/**
 * Tool 4: diagnose_gmc_disapprovals
 * Deterministic Google Merchant Center disapproval & account suspension root-cause mapper.
 * Supports all 12 canonical codes AND fuzzy GMC notification / symptom strings, returning
 * severity (item_disapproval | account_suspension_risk), root causes, feed + Schema.org
 * JSON-LD fix steps, and verification checklists.
 */

import { DomainError } from '../lib/common.mjs';

export const CANONICAL_DISAPPROVAL_CODES = [
  'price_mismatch',
  'availability_mismatch',
  'missing_shipping',
  'promotional_overlay_on_image',
  'invalid_gtin',
  'missing_apparel_attributes',
  'landing_page_error',
  'misrepresentation',
  'healthcare_claims',
  'adult_content',
  'low_image_resolution',
  'shipping_weight_mismatch',
];

const KNOWLEDGE_BASE = Object.freeze({
  price_mismatch: {
    canonicalCode: 'price_mismatch',
    title: 'Mismatched Value (Page Crawl): Price',
    severity: 'item_disapproval',
    gmcAttribute: 'price',
    aliases: [
      'mismatched_value_price',
      'mismatched price',
      'price_crawl_mismatch',
      'automatic_item_updates_price',
    ],
    keywords: ['price', 'mismatch', 'mismatched', 'crawl', 'checkout', 'currency', 'tax', 'vat', 'sale_price'],
    requiredAny: ['price', 'pricing', 'cost'],
    rootCauses: [
      'Feed price differs from the visible PDP price or checkout price crawled by Googlebot (often caused by delayed feed syncs after flash sales or rounding).',
      'Geo-IP currency switching or automatic IP-based pricing redirects Googlebot (crawling from US IPs) to a different currency than submitted in the feed.',
      'Structured data (`Offer.price` / `Offer.priceCurrency`) renders a parent/default variant price instead of the exact SKU variant linked via `?variant=...`.',
      'VAT/GST inclusion mismatch: US/CA feeds exclude tax while EU/UK/AU/JP feeds must include VAT/GST.',
    ],
    feedFixes: [
      'Sync price and sale_price updates via Content API / Merchant API or schedule supplemental feed refreshes before launching promotions.',
      'Ensure every variant link appends its deterministic variant query parameter (e.g. `?variant=12345`) that pre-selects the matching price server-side.',
      'Disable IP-based automatic currency redirection on landing URLs; honor explicit URL/locale paths instead.',
      'Format feed prices strictly as "<amount> <ISO-4217>" (e.g. "59.00 USD") matching tax-inclusive/exclusive conventions of the target country.',
    ],
    schemaJsonLdFixes: [
      'Output a single server-rendered `schema.org/Product` with an `Offer` whose `price` (numeric string without symbols), `priceCurrency` (ISO-4217), and `sku`/`url` match the exact pre-selected variant.',
      'When using `AggregateOffer` or multi-variant `ProductGroup`, attach individual `hasVariant` / `Offer` entries with unique `url` and `price` per SKU.',
      'Avoid client-side JS-only price swaps that leave stale SSR HTML or JSON-LD values during Google StoreBot crawls.',
    ],
    verificationChecklist: [
      'Fetch the exact feed `link` URL from a neutral US/target-country IP and confirm visible price === feed `price` (or active `sale_price`).',
      'Validate PDP markup in Google Rich Results Test to verify `Offer.price` and `Offer.priceCurrency` match the feed to the exact cent.',
      'Check Merchant Center Diagnostics > Automatic item updates to confirm mismatch rate drops to 0% after re-crawl (24–72h).',
    ],
    reReviewTimeframe: '24–72 hours after feed upload and Google StoreBot re-crawl',
  },

  availability_mismatch: {
    canonicalCode: 'availability_mismatch',
    title: 'Mismatched Value (Page Crawl): Availability',
    severity: 'item_disapproval',
    gmcAttribute: 'availability',
    aliases: [
      'mismatched_value_availability',
      'mismatched availability',
      'stock_mismatch',
      'out_of_stock_mismatch',
    ],
    keywords: ['availability', 'stock', 'in_stock', 'out_of_stock', 'sold out', 'inventory', 'preorder', 'backorder', 'mismatch'],
    requiredAny: ['availability', 'stock', 'inventory', 'sold out', 'backorder', 'preorder'],
    rootCauses: [
      'Feed reports `in_stock` while the PDP button is disabled ("Sold Out") or out of stock for the linked variant.',
      'Feed sync cadence (e.g. once daily) lags behind fast-moving inventory sell-outs during ads/drops.',
      'Variant landing URL loads the default sold-out size/color instead of the exact in-stock variant specified in the feed.',
      'JSON-LD `Offer.availability` emits `https://schema.org/OutOfStock` (or vice versa) contradicting visible Add-to-Cart state.',
    ],
    feedFixes: [
      'Switch inventory updates to Content API / Merchant API webhooks or hourly supplemental inventory feeds.',
      'Use canonical GMC enums strictly: `in_stock`, `out_of_stock`, `preorder`, or `backorder` (with ISO-8601 `availability_date` for preorder/backorder).',
      'Verify every variant URL pre-selects the exact SKU so Googlebot crawls the matching variant stock status.',
    ],
    schemaJsonLdFixes: [
      'Ensure server-rendered `Offer.availability` outputs the exact schema.org enum (`https://schema.org/InStock`, `https://schema.org/OutOfStock`, `https://schema.org/PreOrder`, or `https://schema.org/BackOrder`) matching the active variant.',
      'Keep visible Add-to-Cart CTA state and JSON-LD `Offer.availability` strictly synchronized on initial HTML render.',
    ],
    verificationChecklist: [
      'Inspect SSR HTML (without executing third-party inventory widgets) to confirm Add-to-Cart is enabled for `in_stock` items.',
      'Verify JSON-LD `Offer.availability` matches the feed `availability` attribute.',
      'Enable Automatic Item Updates for availability in GMC as a secondary safety net while fixing feed latency.',
    ],
    reReviewTimeframe: '24–48 hours after inventory feed sync and page re-crawl',
  },

  missing_shipping: {
    canonicalCode: 'missing_shipping',
    title: 'Missing Value: Shipping Information',
    severity: 'item_disapproval',
    gmcAttribute: 'shipping',
    aliases: [
      'missing_shipping_info',
      'missing_shipping_rate',
      'shipping_not_configured',
      'insufficient_shipping_info',
    ],
    keywords: ['shipping', 'delivery', 'rate', 'missing', 'freight', 'postage', 'carrier', 'country'],
    requiredAny: ['shipping', 'delivery', 'postage'],
    rootCauses: [
      'Account-level shipping services are not configured for one or more target countries in Merchant Center.',
      'Products have a `shipping_label` assigned in the feed that has no matching rule in GMC Shipping Settings.',
      'Carrier-calculated shipping is enabled without `shipping_weight` / `shipping_length` / `shipping_width` / `shipping_height` on items.',
    ],
    feedFixes: [
      'Configure account-level shipping tables in GMC (Shipping & returns) covering every target country and currency, OR supply item-level `shipping` (`country:region:service:price`).',
      'Audit `shipping_label` values so every label maps to an active GMC shipping rate rule.',
      'Include `min_handling_time`, `max_handling_time`, `min_transit_time`, and `max_transit_time` for accurate delivery badges.',
    ],
    schemaJsonLdFixes: [
      'Add `Offer.shippingDetails` (`OfferShippingDetails` with `shippingRate`, `shippingDestination`, and `deliveryTime`) to PDP Product JSON-LD.',
      'Ensure shipping policy page transparently publishes flat rates, free-shipping thresholds, handling time, and transit windows matching GMC.',
    ],
    verificationChecklist: [
      'Test a sample checkout in each target country and confirm GMC shipping cost >= actual checkout shipping cost (overestimating slightly is allowed; underestimating causes disapproval).',
      'Confirm every `shipping_label` in the feed maps to a live GMC shipping service.',
    ],
    reReviewTimeframe: '1–24 hours after updating GMC Shipping settings or re-uploading feed',
  },

  promotional_overlay_on_image: {
    canonicalCode: 'promotional_overlay_on_image',
    title: 'Promotional Overlay on Image [image_link]',
    severity: 'item_disapproval',
    gmcAttribute: 'image_link',
    aliases: [
      'image_overlay',
      'watermark_on_image',
      'text_on_image',
      'promotional_text_on_image',
    ],
    keywords: ['overlay', 'watermark', 'logo', 'badge', 'promo', 'promotional', 'image', 'text', 'border', 'sticker'],
    requiredAny: ['overlay', 'watermark', 'badge', 'border', 'sticker', 'image_link'],
    rootCauses: [
      'Primary `image_link` includes promotional badges ("FREE SHIPPING", "20% OFF", "NEW", "BEST SELLER"), store watermarks, logos, or borders.',
      'Shopify/marketplace feed pulls marketing hero images with overlaid callouts instead of clean studio product photography.',
    ],
    feedFixes: [
      'Replace `image_link` with a clean product-only photo on a solid white or neutral background with zero overlaid text, logos, badges, or borders.',
      'Move lifestyle or annotated feature callout graphics to `lifestyle_image_link` or `additional_image_link` (keeping promotional text off those too).',
      'Use a clean CDN URL (change filename/query version when replacing an image so Google re-crawls the updated asset immediately).',
    ],
    schemaJsonLdFixes: [
      'Update `Product.image` in PDP JSON-LD to reference the same clean, un-watermarked HTTPS image URLs used in `image_link`.',
    ],
    verificationChecklist: [
      'Inspect flagged `image_link` URLs to confirm zero logos, watermarks, price badges, or borders.',
      'Ensure updated image URLs return HTTP 200 and are not blocked by `robots.txt` for `Googlebot-Image`.',
      'Enable GMC Automatic Image Improvements only as a stopgap; fix source images permanently.',
    ],
    reReviewTimeframe: '3–5 days (image re-crawl takes longer unless image URL changes)',
  },

  invalid_gtin: {
    canonicalCode: 'invalid_gtin',
    title: 'Invalid or Restricted Value [gtin]',
    severity: 'item_disapproval',
    gmcAttribute: 'gtin',
    aliases: [
      'incorrect_gtin',
      'gtin_invalid',
      'invalid_barcode',
      'invalid_upc',
      'invalid_ean',
      'restricted_gtin',
      'ambiguous_gtin',
    ],
    keywords: ['gtin', 'upc', 'ean', 'isbn', 'barcode', 'check digit', 'gs1', 'identifier', 'prefix', 'mpn'],
    requiredAny: ['gtin', 'upc', 'ean', 'isbn', 'barcode', 'gs1'],
    rootCauses: [
      'Check digit fails GS1 Modulo-10 validation (typo, corrupted digit, or fabricated barcode).',
      'Spreadsheet export stripped leading zeros from 12-digit UPC-A codes (creating invalid 11-digit codes) or converted barcodes to scientific notation (`1.23E+11`).',
      'Submitted an internal/in-store/variable-measure restricted prefix (`02`, `04`, `20`–`29`) or non-GS1 reseller code.',
      'Submitted `identifier_exists=no` while also populating a `gtin` or selling a known branded product that actually has a manufacturer GTIN.',
    ],
    feedFixes: [
      'Run all barcodes through `verify_gtin_barcodes` to detect check-digit errors, Excel leading-zero truncation, and restricted prefixes (`02`, `04`, `20`-`29`).',
      'Format GTIN columns strictly as plain text strings (8, 12, 13, or 14 digits) with zero hyphens or scientific notation.',
      'For custom/handmade/private-label items genuinely lacking GS1 GTINs, leave `gtin` blank, supply `brand` + `mpn`, or set `identifier_exists=no` (never invent fake GTINs).',
    ],
    schemaJsonLdFixes: [
      'Populate the verified GS1 barcode in PDP `Product` JSON-LD using `gtin12`, `gtin13`, `gtin14`, `gtin8`, or `gtin` matching the feed exactly (omit if none exists).',
    ],
    verificationChecklist: [
      'Verify 100% of submitted GTINs pass GS1 Modulo-10 check-digit verification and belong to the product brand.',
      'Confirm no restricted prefixes (`02`, `04`, `20`–`29`) or all-zero placeholders exist in the feed.',
    ],
    reReviewTimeframe: '24–72 hours after re-submitting corrected feed',
  },

  missing_apparel_attributes: {
    canonicalCode: 'missing_apparel_attributes',
    title: 'Missing Required Apparel & Variant Attributes [color/size/gender/age_group]',
    severity: 'item_disapproval',
    gmcAttribute: 'color, size, gender, age_group, item_group_id',
    aliases: [
      'missing_color',
      'missing_size',
      'missing_gender',
      'missing_age_group',
      'missing_item_group_id',
      'apparel_attributes_missing',
    ],
    keywords: ['apparel', 'clothing', 'shoes', 'color', 'colour', 'size', 'gender', 'age_group', 'item_group_id', 'variant', 'missing'],
    requiredAny: ['apparel', 'clothing', 'color', 'size', 'gender', 'age_group', 'item_group_id'],
    rootCauses: [
      'Apparel & Accessories items targeting US, GB, DE, FR, JP, or BR omit mandatory `color`, `size`, `gender`, `age_group`, or `item_group_id`.',
      'Non-canonical values submitted for `gender` (must be `male`, `female`, `unisex`) or `age_group` (`newborn`, `infant`, `toddler`, `kids`, `adult`).',
      'Variant SKUs are exported without a shared `item_group_id` or reuse the exact same title and image across distinct colors.',
    ],
    feedFixes: [
      'Populate `item_group_id` (shared parent SKU/handle), `color`, `size`, `gender`, `age_group`, and `size_system` on every apparel variant targeting US/GB/DE/FR/JP/BR.',
      'Normalize `gender` strictly to `male | female | unisex` and `age_group` to `newborn | infant | toddler | kids | adult`.',
      'Audit variant completeness and image/color alignment using `audit_variant_attribute_matrix`.',
    ],
    schemaJsonLdFixes: [
      'Implement `schema.org/ProductGroup` with `productGroupID` (= `item_group_id`), `variesBy` (`color`, `size`), and `hasVariant` `Product` nodes containing exact `color`, `size`, and color-matched `image`.',
    ],
    verificationChecklist: [
      'Verify 100% of apparel items targeting US/GB/DE/FR/JP/BR have valid `color`, `size`, `gender`, `age_group`, and `item_group_id`.',
      'Confirm distinct color variants link to color-accurate product images.',
    ],
    reReviewTimeframe: '24–48 hours after feed upload',
  },

  landing_page_error: {
    canonicalCode: 'landing_page_error',
    title: 'Landing Page Not Working / Crawl Error [link]',
    severity: 'item_disapproval',
    gmcAttribute: 'link',
    aliases: [
      'desktop_landing_page_not_working',
      'mobile_landing_page_not_working',
      '404_error',
      'page_not_found',
      'crawl_error',
      'robots_blocked',
    ],
    keywords: ['landing', 'page', '404', '500', '503', 'timeout', 'crawl', 'crawling', 'robots', 'broken', 'redirect', 'unreachable', 'link'],
    requiredAny: ['landing', '404', '500', '503', 'robots', 'crawl', 'unreachable', 'broken link'],
    rootCauses: [
      'Product URL returns HTTP 404/410/5xx, redirects to homepage/generic collection, or uses insecure `http://` / staging domain.',
      '`robots.txt` or WAF/bot-protection rules block `Googlebot`, `Storebot-Google`, or `Googlebot-Image` (HTTP 403/429 or JS challenge).',
      'Geo-blocking or password/login gates prevent Google crawlers (often crawling from US/EU datacenters) from rendering the PDP.',
    ],
    feedFixes: [
      'Remove discontinued/archived SKUs from the feed or ensure `link` points to a live HTTPS 200 canonical product URL.',
      'Allow `Googlebot`, `Storebot-Google`, and `Googlebot-Image` in `robots.txt` and CDN/WAF firewall rules without CAPTCHA/JS challenges.',
      'Ensure mobile and desktop viewports both return HTTP 200 without interstitial popups blocking core product details.',
    ],
    schemaJsonLdFixes: [
      'Ensure `Offer.url` and `<link rel="canonical">` point to the live HTTPS PDP URL matching the feed `link` (excluding transient tracking parameters).',
    ],
    verificationChecklist: [
      'Test flagged URLs with Google URL Inspection / Rich Results Test (both smartphone and desktop user agents) and verify HTTP 200.',
      'Check `robots.txt` to ensure `/products/` and CDN image paths are not disallowed.',
    ],
    reReviewTimeframe: '24–72 hours after server/robots fix and re-crawl',
  },

  misrepresentation: {
    canonicalCode: 'misrepresentation',
    title: 'Account Suspension Risk: Misrepresentation Policy Violation',
    severity: 'account_suspension_risk',
    gmcAttribute: 'account_level',
    aliases: [
      'account_suspended_misrepresentation',
      'policy_violation_misrepresentation',
      'untrustworthy_promotions',
      'missing_business_identity',
    ],
    keywords: ['misrepresentation', 'suspension', 'suspended', 'trust', 'identity', 'fake', 'policy', 'checkout', 'return policy', 'contact', 'scam'],
    requiredAny: ['misrepresentation', 'suspended', 'suspension'],
    rootCauses: [
      'Missing, incomplete, or inconsistent business identity across storefront footer, Contact Us page, and GMC Business Information (legal business name, verifiable physical address, working email & phone).',
      'Missing or vague Shipping Policy or Return & Refund Policy (unclear return window, who pays return shipping, refund turnaround, or hidden checkout fees/taxes).',
      'Unverifiable scarcity/countdown timers, fake reviews, stock-photo dropshipping templates, or unverifiable "70% OFF" perpetual compare-at pricing.',
      'Domain/WHOIS mismatch, broken footer links, placeholder copy ("Lorem ipsum", "example@email.com"), or SSL/checkout security issues.',
    ],
    feedFixes: [
      'Audit all product titles, descriptions, and compare-at prices (`price` vs `sale_price`) so discounts reflect genuine prior selling prices.',
      'Align GMC Business Information, Shipping settings, and Return Policy settings 100% identically with published storefront footer policy pages.',
      'Remove all unverified items or products with stock/copied supplier descriptions before requesting account review.',
    ],
    schemaJsonLdFixes: [
      'Publish accurate `Organization` JSON-LD on homepage/contact page (`name`, `url`, `logo`, `email`, `telephone`, `address` matching GMC Business Info).',
      'Add `MerchantReturnPolicy` (`applicableCountry`, `returnPolicyCategory`, `merchantReturnDays`, `returnMethod`, `returnFees`) linked from `Organization` and `Offer`.',
      'Ensure `AggregateRating` / `Review` JSON-LD reflects only authentic, first-party verified buyer reviews.',
    ],
    verificationChecklist: [
      'Confirm Contact page lists real business name, physical address, domain-matched support email, and monitored phone number (at least 2 active contact methods).',
      'Confirm Shipping Policy clearly states handling time, transit time, rates, and international duties (if applicable) — matching checkout to the penny.',
      'Confirm Return & Refund Policy states return window, condition requirements, return shipping fee responsibility, restocking fees, and refund timeline.',
      'Complete a full test checkout flow verifying zero surprise fees, working SSL, and transparent payment methods before clicking Request Review (cooldowns escalate after rejections).',
    ],
    reReviewTimeframe: '5–7 business days after manual review request (do NOT submit until all gaps are fixed)',
  },

  healthcare_claims: {
    canonicalCode: 'healthcare_claims',
    title: 'Healthcare & Medicines Policy / Unapproved Medical Claims',
    severity: 'account_suspension_risk',
    gmcAttribute: 'title, description, landing_page',
    aliases: [
      'unapproved_supplements',
      'medical_claims',
      'healthcare_and_medicines',
      'prescription_drugs',
      'unapproved_pharmaceuticals',
    ],
    keywords: ['healthcare', 'medical', 'medicine', 'supplement', 'fda', 'cure', 'treat', 'disease', 'prescription', 'pharmaceutical', 'cbd', 'drug', 'clinical', 'claims'],
    requiredAny: ['healthcare', 'medical', 'medicine', 'pharmaceutical', 'supplement', 'disease', 'cure', 'fda', 'cbd'],
    rootCauses: [
      'Product title, feed description, or PDP makes unapproved disease-treatment, cure, or medical efficacy claims (e.g. "cures anxiety", "treats eczema", "FDA approved" for OTC supplements).',
      'Product contains restricted ingredients on Google’s Unapproved Pharmaceuticals & Supplements list (e.g., CBD/hemp ingestibles, prescription-only actives, uncertified weight-loss/anabolic compounds).',
      'Legitimate OTC medication or medical device lacks required Google Healthcare certification for the target country.',
    ],
    feedFixes: [
      'Remove all disease-treatment, prevention, cure, and unsubstantiated clinical claims from `title`, `description`, and PDP copy; use compliant structure/function language.',
      'Exclude restricted/prohibited SKUs (e.g. CBD, prescription items) via `excluded_destination` (`Shopping_ads`, `Free_listings`) or remove from the GMC feed.',
      'Apply for Google Healthcare & Medicines certification if selling regulated OTC medicines or certified medical devices.',
    ],
    schemaJsonLdFixes: [
      'Ensure `Product.description` in JSON-LD mirrors the sanitized, claim-compliant product copy (Google crawls JSON-LD text during policy scans).',
    ],
    verificationChecklist: [
      'Scan feed titles, descriptions, PDP body copy, image text, AND customer reviews on the PDP for prohibited disease/cure claims.',
      'Confirm active ingredients are not on Google’s Unapproved Pharmaceuticals & Supplements list.',
    ],
    reReviewTimeframe: '3–7 business days after copy remediation and policy review request',
  },

  adult_content: {
    canonicalCode: 'adult_content',
    title: 'Adult-Oriented Content Flag [adult]',
    severity: 'item_disapproval',
    gmcAttribute: 'adult',
    aliases: [
      'adult_oriented_content',
      'sexually_explicit',
      'missing_adult_attribute',
      'nudity_flag',
    ],
    keywords: ['adult', 'explicit', 'nudity', 'lingerie', 'nsfw', 'sexual', 'mature', 'underwear'],
    requiredAny: ['adult', 'explicit', 'nudity', 'lingerie', 'nsfw', 'sexual'],
    rootCauses: [
      'Adult-oriented items (intimate apparel, adult wellness, explicit artwork) are missing `adult=yes` in the feed, triggering disapproval.',
      'False-positive automated image classifier triggered by swimwear, lingerie, skincare body photos, or anatomical terms in titles/descriptions.',
    ],
    feedFixes: [
      'For genuinely adult-oriented items permitted under Google policies, explicitly set `adult=yes` in the feed.',
      'For false positives (e.g. swimwear, activewear, skincare), replace overly revealing primary images with flat-lay or cropped studio product shots and remove ambiguous copy.',
      'Exclude sexually explicit items prohibited by Shopping Ads policies from the feed.',
    ],
    schemaJsonLdFixes: [
      'Ensure `Product.image` and `Product.description` in JSON-LD use the updated non-ambiguous studio images and clean copy.',
    ],
    verificationChecklist: [
      'Confirm `adult=yes` is set only on genuinely adult-oriented catalog items (never globally unless the entire store is adult-oriented).',
      'Request item-level manual review in GMC Diagnostics for confirmed false positives.',
    ],
    reReviewTimeframe: '2–5 business days after image/attribute update or manual review',
  },

  low_image_resolution: {
    canonicalCode: 'low_image_resolution',
    title: 'Image Too Small / Low Resolution [image_link]',
    severity: 'item_disapproval',
    gmcAttribute: 'image_link',
    aliases: [
      'image_too_small',
      'small_image',
      'low_res_image',
      'thumbnail_image',
    ],
    keywords: ['image', 'resolution', 'small', 'pixel', 'thumbnail', 'blurry', '100x100', '250x250', 'upscaled', 'low'],
    requiredAny: ['resolution', 'small', 'thumbnail', 'pixel', '100x100', '250x250', 'low_image'],
    rootCauses: [
      'Feed exports a resized thumbnail URL (e.g. Shopify `_100x100.jpg` or WooCommerce `-150x150.jpg`) instead of the full-resolution master asset.',
      'Image dimensions fall below GMC minimums: `100x100 px` for non-apparel or `250x250 px` for apparel (or exceeds 64 megapixels / 16 MB).',
    ],
    feedFixes: [
      'Point `image_link` to full-resolution master images (recommended `>= 800x800 px`, `1000x1000+ px` for zoom/PMax, strictly `< 16 MB`).',
      'Remove CDN resize parameters or legacy thumbnail suffixes (`_small`, `_compact`, `_150x150`) from feed image templates.',
    ],
    schemaJsonLdFixes: [
      'Ensure `Product.image` in JSON-LD references high-resolution (`>= 1200 px` wide recommended for Google Discover/Shopping) HTTPS URLs.',
    ],
    verificationChecklist: [
      'Verify every apparel image is `>= 250x250 px` (ideal `>= 800x800 px`) and non-apparel image is `>= 100x100 px`.',
      'Confirm file size is `<= 16 MB` and format is JPEG, PNG, WebP, or non-animated GIF.',
    ],
    reReviewTimeframe: '24–72 hours after updating image URLs and re-crawling',
  },

  shipping_weight_mismatch: {
    canonicalCode: 'shipping_weight_mismatch',
    title: 'Shipping Weight Missing, Out-of-Range, or Carrier Mismatch [shipping_weight]',
    severity: 'item_disapproval',
    gmcAttribute: 'shipping_weight',
    aliases: [
      'missing_shipping_weight',
      'invalid_shipping_weight',
      'weight_exceeds_carrier_limit',
      'carrier_weight_error',
    ],
    keywords: ['weight', 'shipping_weight', 'carrier', 'lb', 'kg', 'oz', 'heavy', 'oversize', 'freight', 'dimensional'],
    requiredAny: ['weight', 'shipping_weight', 'lb', 'kg', 'oversize'],
    rootCauses: [
      'Carrier-calculated shipping is configured in GMC, but items are missing `shipping_weight` or submit unsupported units (allowed: `lb`, `oz`, `g`, `kg`).',
      'Weight exceeds GMC carrier limits (e.g. `> 150 lb` / `> 70 kg` for standard UPS/FedEx or `> 70 lb` for USPS) or conflicts with store checkout carrier quotes.',
      'Unit conversion bug exports grams as kilograms or ounces as pounds (`500 lb` instead of `500 g`), causing huge shipping rate inflation or disapproval.',
    ],
    feedFixes: [
      'Format `shipping_weight` strictly as `<number> <unit>` using `lb`, `oz`, `g`, or `kg` (e.g. `"1.5 lb"` or `"450 g"`).',
      'Audit extreme outliers (> 150 lb or 0 lb) to catch g/kg or oz/lb conversion bugs in your e-commerce feed app.',
      'For freight/oversized items exceeding parcel carrier limits, assign a dedicated `shipping_label` (e.g. `freight`) mapped to a flat-rate/table shipping rule in GMC.',
    ],
    schemaJsonLdFixes: [
      'Optional best practice: include accurate `Product.weight` (`QuantitativeValue` with `value` and `unitCode` such as `"LBR"` or `"GRM"`) and matching `OfferShippingDetails`.',
    ],
    verificationChecklist: [
      'Spot-check heaviest and lightest SKUs in feed to verify unit consistency (lb vs oz, kg vs g).',
      'Compare GMC calculated shipping rate vs storefront checkout rate on test ZIP codes.',
    ],
    reReviewTimeframe: '1–24 hours after feed update',
  },
});

function normalizeQuery(str) {
  return String(str ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\[\]()]/g, ' ')
    .replace(/[^a-z0-9_]+/g, ' ')
    .trim();
}

function matchIssueToRule(rawQuery) {
  const normSpace = normalizeQuery(rawQuery);
  const normSnake = normSpace.replace(/\s+/g, '_');

  // 1. Exact canonical match
  if (Object.prototype.hasOwnProperty.call(KNOWLEDGE_BASE, normSnake)) {
    return { rule: KNOWLEDGE_BASE[normSnake], matchType: 'exact', confidence: 1.0 };
  }

  // 2. Alias match
  for (const code of CANONICAL_DISAPPROVAL_CODES) {
    const rule = KNOWLEDGE_BASE[code];
    for (const alias of rule.aliases) {
      const aliasNorm = normalizeQuery(alias);
      if (normSpace === aliasNorm || normSnake === alias || normSpace.includes(aliasNorm)) {
        return { rule, matchType: 'alias', confidence: 0.95 };
      }
    }
  }

  // 3. Deterministic weighted fuzzy keyword match
  let bestRule = null;
  let bestScore = 0;

  for (const code of CANONICAL_DISAPPROVAL_CODES) {
    const rule = KNOWLEDGE_BASE[code];
    const hasAnchor = rule.requiredAny.some((kw) => normSpace.includes(normalizeQuery(kw)));
    if (!hasAnchor) continue;

    let score = 0;
    for (const kw of rule.keywords) {
      const k = normalizeQuery(kw);
      if (k && normSpace.includes(k)) {
        score += k.includes(' ') ? 3 : 2;
      }
    }
    if (normSpace.includes(code.replace(/_/g, ' '))) {
      score += 5;
    }
    if (score > bestScore) {
      bestScore = score;
      bestRule = rule;
    }
  }

  if (bestRule && bestScore >= 2) {
    return {
      rule: bestRule,
      matchType: 'fuzzy',
      confidence: Math.min(0.9, Math.round((0.55 + bestScore * 0.05) * 100) / 100),
    };
  }

  return null;
}

export function diagnoseGmcDisapprovals(input) {
  if (!input || typeof input !== 'object') {
    throw new DomainError('INVALID_INPUT', 'Input object is required.');
  }

  let rawIssues = [];
  if (Array.isArray(input.issues)) {
    rawIssues = input.issues;
  } else if (typeof input.issue === 'string' && input.issue.trim()) {
    rawIssues = [input.issue];
  } else {
    throw new DomainError(
      'EMPTY_INPUT',
      'Provide a non-empty "issues" array (or single "issue" string) of GMC disapproval codes or symptom messages.',
    );
  }

  if (rawIssues.length === 0) {
    throw new DomainError('EMPTY_INPUT', 'Field "issues" must contain at least 1 disapproval code or symptom string.');
  }
  if (rawIssues.length > 50) {
    throw new DomainError('BATCH_LIMIT_EXCEEDED', 'Field "issues" accepts at most 50 entries per call.');
  }

  const seenCodes = new Set();
  const diagnoses = [];
  const unmatchedInputs = [];

  for (let i = 0; i < rawIssues.length; i++) {
    const raw = rawIssues[i];
    if (typeof raw !== 'string' || raw.trim().length === 0) {
      throw new DomainError('INVALID_INPUT', `issues[${i}] must be a non-empty string.`);
    }
    const matched = matchIssueToRule(raw);
    if (!matched) {
      unmatchedInputs.push(raw.trim());
      continue;
    }
    if (seenCodes.has(matched.rule.canonicalCode)) {
      continue;
    }
    seenCodes.add(matched.rule.canonicalCode);

    diagnoses.push({
      canonicalCode: matched.rule.canonicalCode,
      matchedInput: raw.trim(),
      matchType: matched.matchType,
      confidence: matched.confidence,
      title: matched.rule.title,
      severity: matched.rule.severity,
      gmcAttribute: matched.rule.gmcAttribute,
      rootCauses: matched.rule.rootCauses,
      feedFixes: matched.rule.feedFixes,
      schemaJsonLdFixes: matched.rule.schemaJsonLdFixes,
      verificationChecklist: matched.rule.verificationChecklist,
      reReviewTimeframe: matched.rule.reReviewTimeframe,
    });
  }

  // Sort account_suspension_risk before item_disapproval deterministically
  diagnoses.sort((a, b) => {
    const rankA = a.severity === 'account_suspension_risk' ? 0 : 1;
    const rankB = b.severity === 'account_suspension_risk' ? 0 : 1;
    if (rankA !== rankB) return rankA - rankB;
    return a.canonicalCode.localeCompare(b.canonicalCode);
  });

  const suspensionRiskCount = diagnoses.filter((d) => d.severity === 'account_suspension_risk').length;
  const itemDisapprovalCount = diagnoses.filter((d) => d.severity === 'item_disapproval').length;
  const overallRiskLevel =
    suspensionRiskCount > 0
      ? 'account_suspension_risk'
      : itemDisapprovalCount > 0
        ? 'item_disapproval'
        : 'unmatched';

  const structured = {
    overallRiskLevel,
    summary: {
      inputCount: rawIssues.length,
      matchedCount: diagnoses.length,
      unmatchedCount: unmatchedInputs.length,
      suspensionRiskCount,
      itemDisapprovalCount,
    },
    supportedCanonicalCodes: CANONICAL_DISAPPROVAL_CODES,
    prioritizedActionOrder: diagnoses.map((d) => d.canonicalCode),
    diagnoses,
    unmatchedInputs,
  };

  const lines = [
    `GMC Disapproval Diagnosis (${diagnoses.length}/${rawIssues.length} matched — Overall Risk: ${overallRiskLevel}):`,
    `- Account Suspension Risks: ${suspensionRiskCount} | Item Disapprovals: ${itemDisapprovalCount} | Unmatched: ${unmatchedInputs.length}`,
  ];
  for (const d of diagnoses) {
    lines.push(`- [${d.severity}] ${d.canonicalCode} (${d.matchType}): ${d.title} — Primary fix: ${d.feedFixes[0]}`);
  }
  if (unmatchedInputs.length > 0) {
    lines.push(`- Unmatched inputs: ${unmatchedInputs.join('; ')}`);
  }

  return { structured, summaryText: lines.join('\n') };
}
