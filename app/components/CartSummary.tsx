import type { CartApiQueryFragment } from 'storefrontapi.generated';
import { cartPreorderEarliestDate, formatPreorderDate, getPreorderInfo, isPreorderLine } from '~/lib/preorder';
import {couponWorthOf, promoBeatsCoupon} from '~/lib/exclusive-discounts';
import { getIsOutOfStockForFulfillment, isOutOfStockAtBranch } from '~/lib/stock';
import { useBranchAvailability } from '~/lib/useBranchAvailability';
import type { CartLayout } from '~/components/CartMain';
import { CartForm, Money, type OptimisticCart } from '@shopify/hydrogen';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useFetcher, useRouteLoaderData, Link, useLocation, Form, useRevalidator } from 'react-router';
import { useAside } from '~/components/Aside';
import { BrandLoaderTile } from '~/components/BrandLoader';
import { deliveryAddressAttributes } from '~/lib/address-types';
import { Price, SaudiRiyalSymbol } from './Price';
import { DeliveryPickupModal, checkBranchFreeDeliveryInterval } from './DeliveryPickupModal';
import { mergeCartAttributes } from '~/lib/cart-attributes';

import { isDiscountValidForLocation, parseLocationDiscountsJSON } from '~/lib/discounts';
import { localizeTimeSlot } from '~/lib/time-utils';
import { stripCoordsMarker } from '~/lib/address-coords';
import { useAdminLocations } from '~/lib/locations-meta';
import { isDigitalOnlyCart as cartIsDigitalOnly, isNonShippableLine } from '~/lib/digital-lines';
import { redeemableAmount, cartHasGiftCard } from '~/lib/redeemable';
import { usePendingCartMutations, lineTotalOf } from '~/lib/cart-pending';
import { trackSelectBranch, trackLoyaltyRedeem } from '~/lib/analytics-events';
import {
  DELIVERY_IS_TAXED,
  STANDARD_DELIVERY_FEE,
  STANDARD_FREE_DELIVERY_THRESHOLD,
  quotedDeliveryFee,
  merchandiseTotal,
} from '~/lib/delivery-defaults';
import {branchDisplayNameFor} from '~/lib/branch-name';
import {
  MIN_REDEEMABLE_POINTS,
  POINT_REDEEM_STEP,
  floorToRedeemablePoints,
} from '~/lib/loyalty-tiers';

type CartSummaryProps = {
  cart: OptimisticCart<CartApiQueryFragment | null>;
  layout: CartLayout;
  /**
   * The cart before `useOptimisticCart` touched it. Needed to price a change
   * that has not landed yet: the difference between what a line costs on
   * screen now and what Shopify last confirmed for it is exactly the amount
   * the total is out by.
   */
  confirmedCart?: CartApiQueryFragment | null;
};

export function CartSummary({ cart, layout, confirmedCart }: CartSummaryProps) {
  const summaryId = useId();
  const discountsHeadingId = useId();
  const discountCodeInputId = useId();
  const giftCardHeadingId = useId();
  const giftCardInputId = useId();
  const { close } = useAside();

  const location = useLocation();
  const isEn = location.pathname.split('/')[1]?.toLowerCase() === 'en';
  const cartRoute = isEn ? '/en/cart' : '/cart';
  const rootData = useRouteLoaderData('root') as any;

  const rawSubtotal = Number(cart?.cost?.subtotalAmount?.amount ?? 0);
  const currencyCode = cart?.cost?.subtotalAmount?.currencyCode || 'SAR';

  // Calculate value of lines tagged with _is_free that haven't been discounted by Shopify yet
  const freeItemsValue = cart?.lines?.nodes?.reduce((acc: number, line: any) => {
    const isFree = line.attributes?.some((a: any) => a.key === '_is_free' && a.value === 'true');
    if (isFree) {
      const lineCost = parseFloat(line.cost?.totalAmount?.amount || '0');
      const lineDiscount = line?.discountAllocations?.reduce((lAcc: number, alloc: any) => {
        return lAcc + parseFloat(alloc?.discountedAmount?.amount || '0');
      }, 0) || 0;
      const netLineCost = Math.max(0, lineCost - lineDiscount);
      return acc + netLineCost;
    }
    return acc;
  }, 0) || 0;

  /**
   * How far `cart.cost.subtotalAmount` is behind what is on screen.
   *
   * That figure belongs to the cart Shopify last confirmed. Every mutation
   * leaves it stale for the second or two of the round trip, in three
   * different ways: an added line is missing from it, an updated line is in
   * it at the old quantity, and a removed line is still in it.
   *
   * So rather than guessing per action, this compares like with like -- what
   * each line costs on screen now against what Shopify last confirmed for
   * that same line id -- and adds the difference. Lines that have gone are
   * subtracted. When nothing is pending every term is zero and the total is
   * Shopify's own number, untouched.
   *
   * The previous version only handled additions, and double-counted when the
   * added item was already in the cart: it left the old line cost in the
   * subtotal AND added unit price x the new quantity on top.
   */
  const pendingCart = usePendingCartMutations();

  const confirmedLineTotals = useMemo(() => {
    const map = new Map<string, number>();
    for (const line of (confirmedCart as any)?.lines?.nodes ?? []) {
      const amount = parseFloat(line?.cost?.totalAmount?.amount ?? '');
      if (line?.id && Number.isFinite(amount)) map.set(line.id, amount);
    }
    return map;
  }, [confirmedCart]);

  const optimisticDelta = useMemo(() => {
    if (!confirmedLineTotals.size && !cart?.isOptimistic && !pendingCart.busy) {
      return 0;
    }

    let delta = 0;
    const shown = new Set<string>();

    for (const line of (cart as any)?.lines?.nodes ?? []) {
      if (!line?.id) continue;
      shown.add(line.id);
      const isPending =
        !!line.isOptimistic || pendingCart.lineIds.has(line.id);
      const onScreen = lineTotalOf(line, isPending);
      delta += onScreen - (confirmedLineTotals.get(line.id) ?? 0);
    }

    // Lines Hydrogen has already taken off the screen but Shopify still bills.
    for (const [lineId, confirmed] of confirmedLineTotals) {
      if (!shown.has(lineId)) delta -= confirmed;
    }

    return delta;
  }, [cart, confirmedLineTotals, pendingCart.lineIds, pendingCart.busy]);

  const subtotal = Math.max(0, rawSubtotal + optimisticDelta - freeItemsValue);

  /**
   * Order/line discounts only — the free-shipping allocation is excluded.
   *
   * `cart.discountAllocations` also carries a SHIPPING_LINE entry when a
   * free-shipping code is on the cart. Summing that into the discount row while
   * `deliveryFee` is independently forced to 0 for free delivery subtracted the
   * fee twice: a 297 cart showed «الخصم −25», «التوصيل مجاني» and a 272 total
   * while Shopify charged 297. The fee is removed once, here, by keeping it out
   * of this sum and letting the `deliveryFee = 0` branch do the shipping side.
   *
   * Allocations with no `targetType` (older API shapes) are treated as
   * LINE_ITEM, which is what they were before this field existed.
   */
  const cartDiscountAmount = cart?.discountAllocations?.reduce((acc: number, allocation: any) => {
    if (allocation?.targetType === 'SHIPPING_LINE') return acc;
    return acc + parseFloat(allocation?.discountedAmount?.amount || '0');
  }, 0) || 0;

  const lineDiscountAmount = cart?.lines?.nodes?.reduce((acc: number, line: any) => {
    const lineDiscount = line?.discountAllocations?.reduce((lAcc: number, allocation: any) => {
      return lAcc + parseFloat(allocation?.discountedAmount?.amount || '0');
    }, 0) || 0;
    return acc + lineDiscount;
  }, 0) || 0;

  const totalDiscount = cartDiscountAmount + lineDiscountAmount;
  const subtotalBeforeDiscounts = subtotal + lineDiscountAmount;

  /**
   * A code counts only when Shopify says it `applicable`.
   *
   * Every code on this store is non-combinable (`combinesWith` all false), so
   * the moment loyalty or store credit is added beside a promo, Shopify keeps
   * one and marks the other `applicable: false` — it is on the cart but gives
   * no money. These rows used to key off the presence of the code alone and
   * read the amount from the cart ATTRIBUTE (`points × 0.01`), so the cart drew
   * a discount Shopify was not granting and the total came out lower than what
   * checkout charged. Requiring `applicable` keeps the row honest.
   */
  const codeApplies = (matches: (code: string) => boolean) =>
    !!cart?.discountCodes?.some(
      (dc: any) => dc?.applicable && typeof dc.code === 'string' && matches(dc.code),
    );

  // Split loyalty discount from other discounts
  const appliedPointsStr = cart?.attributes?.find((a: any) => a.key === 'loyalty_points')?.value;
  const loyaltyPointsRedeemed = parseInt(appliedPointsStr) || 0;
  const expectedLoyaltyDiscount = loyaltyPointsRedeemed * 0.01;
  const hasLoyaltyDiscount =
    codeApplies((c) => c.startsWith('LOYAL-') || c.startsWith('LOYALTY-')) &&
    expectedLoyaltyDiscount > 0;
  const loyaltyDiscountDisplay = hasLoyaltyDiscount ? expectedLoyaltyDiscount : 0;

  // Split store credit / wallet discount from other discounts
  const appliedCreditStr = cart?.attributes?.find((a: any) => a.key === 'store_credit_amount')?.value;
  const appliedCreditAmount = parseFloat(appliedCreditStr || '0') || 0;
  const hasStoreCreditDiscount =
    codeApplies((c) => c.startsWith('CREDIT-')) && appliedCreditAmount > 0;
  const storeCreditDiscountDisplay = hasStoreCreditDiscount ? appliedCreditAmount : 0;

  // Make sure we don't show negative other discounts due to floating point math
  const otherDiscountDisplay = Math.max(0, totalDiscount - loyaltyDiscountDisplay - storeCreditDiscountDisplay);

  const attributes = cart?.attributes || [];

  // Fallbacks to session values if cart attributes are not written or cleared
  const sessionBranchName = rootData?.selectedLocationName;
  const isSessionPlaceholder = !sessionBranchName ||
    sessionBranchName.includes('اختر') ||
    sessionBranchName.toLowerCase().includes('select');

  const attrBranch = attributes.find((a: any) => a.key.toLowerCase().trim() === 'branch')?.value;
  const isAttrPlaceholder = !attrBranch ||
    attrBranch.includes('اختر') ||
    attrBranch.toLowerCase().includes('select');

  const isBranchPlaceholder = isAttrPlaceholder && isSessionPlaceholder;

  // The SESSION is the source of truth, not the cart attribute.
  //
  // The session is what the branch picker writes first and unconditionally
  // (api.location-id.tsx), what root.tsx maintains, and what the Header shows.
  // The cart attribute is a derived copy for the order, written afterwards
  // inside a try/catch that only logs on failure -- so it can silently fall
  // behind. Preferring it here is what let the Header and this panel display
  // two different branches at once.
  //
  // The attribute is still the fallback for the case it was there to cover: a
  // cart that carries a branch while the session has none yet. When the two
  // agree -- every healthy session -- this resolves exactly as before.
  const attrBranchId = attributes.find((a: any) => a.key.toLowerCase().trim() === 'branch id')?.value;

  const branch = !isSessionPlaceholder
    ? sessionBranchName
    : (!isAttrPlaceholder ? attrBranch : undefined);

  const branchId =
    (!isSessionPlaceholder ? rootData?.selectedLocationId : undefined) ||
    attrBranchId;

  const attrFulfillmentType = attributes.find((a: any) => a.key.toLowerCase().trim() === 'fulfillment type')?.value;
  /**
   * Session first — same rule as the branch just above, and for the same
   * reason. `branch`/`branchId` resolve session-first (the session is what the
   * picker writes first and what the header shows); fulfilment type is chosen
   * in the same click as the branch, so reading it attribute-first while the
   * branch came from the session let this panel show Pickup on a cart the rest
   * of the app treated as Delivery — different fee, different slots, different
   * checkout. The attribute stays as the fallback for a cart that has one while
   * the session does not yet.
   */
  const fulfillmentType = rootData?.fulfillmentType || attrFulfillmentType;

  // Shared with the Header and CartMain — one request per page, not three.
  const adminLocations = useAdminLocations();

  // Dynamic Settings from Metafields
  const rawLocations = rootData?.locations?.locations?.nodes || rootData?.locations?.nodes || [];
  const locations = adminLocations.length > 0 ? adminLocations : rawLocations;
  /**
   * ID first, across ALL locations, before name matching is tried at all.
   *
   * This used to be one `.find(loc => isIdMatch || isNameMatch)`, so a location
   * earlier in the list that matched by a loose NAME substring («العليا»
   * contained in «الرياض - العليا 2») was returned before a later location that
   * matched the selected branch's exact ID. CartLineItem resolves the branch
   * id-first, so the two disagreed: the summary priced and stock-checked one
   * branch while each line judged another. Two passes make an exact id match
   * always win; the name pass is only a fallback for a cart that has a branch
   * name but no id yet.
   */
  const targetBranchId = String(branchId || rootData?.selectedLocationId || '').split('/').pop();
  const searchBranch = String(branch || sessionBranchName || '').toLowerCase().trim();

  const branchIdMatches = (loc: any): boolean => {
    if (!loc || !targetBranchId) return false;
    const locId = String(loc.id || '');
    const numId = locId.split('/').pop();
    const locBranchCode = String(loc.branch_id?.value || loc.branch_id || loc.branch_code?.value || loc.branch_code || '').toLowerCase().trim();
    const locAxStoreId = String(loc.ax_store_id?.value || loc.ax_store_id || '').toLowerCase().trim();
    return (
      locId === branchId ||
      locId === rootData?.selectedLocationId ||
      numId === targetBranchId ||
      (!!locBranchCode && locBranchCode === targetBranchId.toLowerCase()) ||
      (!!locAxStoreId && locAxStoreId === targetBranchId.toLowerCase())
    );
  };

  const branchNameMatches = (loc: any): boolean => {
    if (!loc || !searchBranch || isBranchPlaceholder) return false;
    const locName = String(loc.name || loc.rawName || '').toLowerCase().trim();
    const locArabicName = String(
      loc.name_in_arabic?.value || loc.name_in_arabic || loc.nameInArabic || loc.metafields?.find((m: any) => m?.key === 'name_in_arabic')?.value || ''
    ).toLowerCase().trim();
    return (
      locName === searchBranch ||
      locArabicName === searchBranch ||
      (!!locName && searchBranch.includes(locName)) ||
      (!!locArabicName && searchBranch.includes(locArabicName)) ||
      (!!locName && locName.includes(searchBranch)) ||
      (!!locArabicName && locArabicName.includes(searchBranch))
    );
  };

  const currentBranch =
    locations.find(branchIdMatches) || locations.find(branchNameMatches);

  const isPickup = fulfillmentType?.toLowerCase() === 'pickup';

  const isDigitalOnlyCart = cartIsDigitalOnly(cart);

  /**
   * Does anything in the cart actually ship? — Shopify's answer, not a guess.
   *
   * Each variant carries `requiresShipping`. When NO line requires shipping,
   * Shopify's checkout skips the delivery step entirely and charges no delivery
   * — so the cart must not show or add a delivery fee, or it reads a total
   * (e.g. 376) higher than checkout charges (343). The store's own «is this a
   * gift card» heuristic only caught vouchers, so a physical product flagged
   * non-shippable in admin slipped through and looked deliverable.
   *
   * `.some(... !== false)` treats a missing/undefined flag as shipping (safe
   * default), and a mixed cart with even one shippable line still requires
   * shipping — which matches how Shopify quotes the order as a whole.
   *
   * This is separate from `isDigitalOnlyCart`: a gift card needs neither
   * delivery NOR pickup (it is emailed), whereas a non-shippable physical item
   * can still be collected, so it keeps its branch, date and slot.
   */
  const cartRequiresShipping = (cart?.lines?.nodes || []).some(
    (line: any) => line?.merchandise?.requiresShipping !== false,
  );

  const selectedDate = attributes.find((a: any) => a.key === 'delivery_date')?.value || '';
  const timeSlot = attributes.find((a: any) => a.key.toLowerCase().trim() === 'time slot')?.value || '';
  const dynamicTimeSlots = selectedDate ? generateDynamicSlots(currentBranch, isEn, fulfillmentType, selectedDate) : [];

  /**
   * Slots are matched by their start HOUR, not their text.
   *
   * The stored slot is a formatted label — «2:00 م - 3:00 م» in Arabic,
   * "2:00 PM - 3:00 PM" in English — and the old check compared those strings
   * raw. So a slot chosen on /cart was rejected as "outside working hours" the
   * moment the same cart was viewed on /en/cart, because the Arabic label never
   * matched an English option. Reducing both sides to a start hour (parsed by
   * the same helper that reads branch hours, which understands 24h, 12h and
   * Arabic AM/PM) makes the comparison locale-independent.
   *
   * It also closes the stale-slot hole: the old check only invalidated when the
   * list was non-empty, so once today's remaining slots ran out (empty list) a
   * slot picked hours earlier still passed. Now an empty list, or a start hour
   * no longer offered, both count as invalid.
   */
  const currentSlotStartHours = new Set(dynamicTimeSlots.map(slotStartHour));
  const isTimeSlotInvalid =
    !isDigitalOnlyCart &&
    !!timeSlot &&
    (dynamicTimeSlots.length === 0 || !currentSlotStartHours.has(slotStartHour(timeSlot)));

  /**
   * A date in the past is never valid, even if it once was.
   *
   * The calendar disables past days, but a date chosen yesterday and revisited
   * today sits in the cart as a stale attribute the gate never re-checked, so
   * checkout stayed enabled with a delivery date that had already gone by.
   * Compared as ISO `YYYY-MM-DD` strings against Riyadh's today.
   */
  const todayRiyadh = new Intl.DateTimeFormat('en-CA', {timeZone: 'Asia/Riyadh'}).format(new Date());
  const isDateInPast = !!selectedDate && selectedDate < todayRiyadh;
  const minOrderMeta = currentBranch?.min_order_value || currentBranch?.metafields?.find((m: any) => m?.key === 'minimum_order_value');
  const minOrderAttr = attributes.find((a: any) => a.key.toLowerCase().trim() === 'minimum order value')?.value;
  const minOrderAttrVal = minOrderAttr ? parseFloat(minOrderAttr) : null;
  // Default to 0 SAR for minimum order (matches Shopify Admin Local Delivery SAR 0.00 setting)
  const rawMinOrderValue = (minOrderMeta?.value && parseFloat(minOrderMeta.value) >= 0)
    ? parseFloat(minOrderMeta.value)
    : (typeof minOrderAttrVal === 'number' && !isNaN(minOrderAttrVal) && minOrderAttrVal !== 50
        ? minOrderAttrVal
        : (typeof currentBranch?.minOrder === 'number' && currentBranch.minOrder !== 50
            ? currentBranch.minOrder
            : 0));
  const minOrderValue = isPickup ? 0 : rawMinOrderValue;
  const isMinOrderMet = subtotal >= minOrderValue;

  const cartHasFreeShippingCode = cart?.discountCodes?.some((d: any) => d.applicable && (d.code.toLowerCase() === 'freeshipping' || d.code.toLowerCase() === 'free_shipping')) || false;

  /**
   * What Shopify will charge — read once, here, because the free-delivery
   * decision below depends on it.
   *
   * The cart used to quote the branch's `custom.delivery_fee` metafield while
   * checkout charged the rate from the shop's shipping profile, and the two
   * disagreed -- 33.00 in the cart against 20.00 at checkout for the same
   * order. Shopify's own quote is the only number checkout will honour, so it
   * is the one shown. See quotedDeliveryFee() for how a group's options are
   * chosen between.
   */
  const shopifyDeliveryFee = quotedDeliveryFee(cart, {
    isPickup,
    freeThreshold:
      typeof rootData?.standardFreeDeliveryThreshold === 'number'
        ? rootData.standardFreeDeliveryThreshold
        : STANDARD_FREE_DELIVERY_THRESHOLD,
  });

  /**
   * Free delivery is free when SHOPIFY says so — a quote of exactly 0.
   *
   * This used to be `subtotal >= threshold`, with the threshold read from the
   * branch's `custom.free_delivery_threshold` metafield. That was a promise
   * only the storefront made: Anas Ibn Malik's metafield said 700 while the
   * standard rate Shopify actually applied went free at 320, and a branch's
   * local-delivery threshold is not exposed through any Shopify API, so there
   * was nothing truthful to compare against. The threshold-met case also used
   * to append `?discount=freeshipping` to the checkout URL, which is the
   * storefront overriding Shopify's pricing rather than reading it.
   *
   * The name is kept because several props and subcomponents take it; its
   * meaning is now "Shopify quoted zero", nothing else.
   */
  const isThresholdMet = shopifyDeliveryFee === 0;

  /**
   * The `Delivery Fee` cart attribute is not read either.
   *
   * Header writes it from the same branch metafield, so trusting it here was
   * the metafield arriving by a second route — and it is written once, when
   * the branch is picked, so it goes stale the moment Shopify quotes something
   * different. It is still WRITTEN, because the ERP and the invoice read it;
   * it is simply not a pricing input for this cart.
   */

  /**
   * `custom.delivery_fee` is NOT consulted here, and that is deliberate.
   *
   * It is a storefront-only number that Shopify has never agreed to: checkout
   * prices delivery from the branch's local delivery settings, and the two
   * disagreed every time they were both present — 33 in the cart against 20
   * charged, then against free, then against an address checkout refused
   * outright. A fallback that can contradict the charge is worse than no
   * number at all, because the shopper only discovers it one click later.
   *
   * The metafield keeps its one legitimate job: pricing the custom-cake DRAFT
   * order, which never goes through this cart and where the storefront really
   * is the pricing authority. See CustomCakeBuilder.
   *
   * So the cart has exactly one live source — Shopify's own quote, which
   * already prefers the branch's LOCAL option — and the shop's قياسي rate as
   * the placeholder until that quote exists. See `deliveryFee` below.
   */
  const rawDeliveryFee = shopifyDeliveryFee;

  /**
   * The standard rate and threshold come from Shopify via root, not constants.
   *
   * root reads the shop's Domestic قياسي rate from the Admin API and passes it
   * here, so if the client changes the fee or the free-over amount in Shopify
   * admin, this follows without a code change. The imported constants are used
   * only if root could not supply a value (Admin API unreachable) — the same
   * numbers the shop is configured with, so nothing breaks offline.
   */
  const liveStandardFee =
    typeof rootData?.standardDeliveryFee === 'number'
      ? rootData.standardDeliveryFee
      : STANDARD_DELIVERY_FEE;
  const liveFreeThreshold =
    typeof rootData?.standardFreeDeliveryThreshold === 'number'
      ? rootData.standardFreeDeliveryThreshold
      : STANDARD_FREE_DELIVERY_THRESHOLD;

  const standardFallbackFee =
    // Gift cards never count toward free delivery (merchandiseTotal).
    liveFreeThreshold != null && merchandiseTotal(cart) >= liveFreeThreshold
      ? 0
      : liveStandardFee;

  /*
    The free-delivery promo, and whether it is worth having.

    Moved down from above `rawDeliveryFee` because it now needs it: the promo
    is only worth what the delivery would have cost, and that is the number it
    has to beat. Nothing between here and its old position used either value.

    See ~/lib/exclusive-discounts for why a choice has to be made at all —
    briefly, every code on this store is non-combinable, so putting the promo
    beside the shopper's own code does not give them both, it silently
    replaces one with the other. This used to take a 53.70 coupon off a cart
    in exchange for 20 of delivery, and when that was first "fixed" by always
    keeping the coupon, it gave away 20 of delivery to protect a coupon worth
    9.90. Neither is a rule. The money is.
  */
  const branchPromo = checkBranchFreeDeliveryInterval(currentBranch, timeSlot);
  const promoWorth = rawDeliveryFee ?? standardFallbackFee;
  const couponWorth = couponWorthOf(
    totalDiscount,
    loyaltyDiscountDisplay,
    storeCreditDiscountDisplay,
  );
  const promoWins = promoBeatsCoupon(couponWorth, promoWorth);

  const isBranchPromoFreeDelivery =
    !isPickup && !isDigitalOnlyCart && branchPromo.isPromoFreeDelivery && promoWins;

  /**
   * The promo is a time-of-day rule Shopify's rates cannot express, so the
   * storefront applies it as a code. It is appended ONLY when the promo won
   * the comparison above — this was the third place that forced it regardless
   * of what the shopper already had, alongside the two in checkout.initiate,
   * and it is the one that survived the first fix.
   */
  const rawCheckoutUrl = cart?.checkoutUrl;
  const effectiveCheckoutUrl = (rawCheckoutUrl && !isPickup && isBranchPromoFreeDelivery && !cartHasFreeShippingCode)
    ? (rawCheckoutUrl.includes('?') ? `${rawCheckoutUrl}&discount=freeshipping` : `${rawCheckoutUrl}?discount=freeshipping`)
    : rawCheckoutUrl;

  /**
   * Free delivery when the shopper collects, when their cart is digital, when
   * a freeshipping code is live, when the promo won, or when Shopify itself
   * quoted zero. Only the promo term is a choice; the rest are facts.
   */
  const isFreeDelivery = isPickup || isDigitalOnlyCart || cartHasFreeShippingCode || isBranchPromoFreeDelivery || isThresholdMet;

  /**
   * Local delivery when Shopify quotes it; قياسي when it does not.
   *
   * `quotedDeliveryFee` already picks the LOCAL option ahead of everything
   * else in a group, so a branch with local delivery shows ITS fee and a
   * branch without it shows the قياسي rate Shopify returns in the same group.
   * That ordering is the whole answer whenever there is a quote at all.
   *
   * `standardFallbackFee` covers only the window before the cart has an
   * address, when Shopify has not been asked yet. It is the shop's own قياسي
   * rate read live from root — NOT the branch's `custom.delivery_fee`, which
   * is what used to make the cart say 33 while checkout charged 20. A
   * shop-level rate cannot disagree with a branch it does not describe: the
   * worst it can be is superseded, and the moment an address lands the quote
   * replaces it.
   *
   * Printing it also beats printing «0.00», which shoppers read as free
   * delivery right up until checkout charged them.
   */
  const deliveryFee = (isFreeDelivery || isPickup || isDigitalOnlyCart || !cartRequiresShipping)
    ? 0
    : (rawDeliveryFee ?? standardFallbackFee);

  const calculatedTotal = Math.max(0, subtotalBeforeDiscounts - otherDiscountDisplay - loyaltyDiscountDisplay - storeCreditDiscountDisplay + deliveryFee);

  // 15% VAT on the taxable products in the cart (net of product discounts).
  // The VAT inside the delivery fee is added below, when Shopify taxes delivery.
  const taxableProductsTotal = cart?.lines?.nodes?.reduce((acc: number, line: any) => {
    const isFreeItem = line.attributes?.some((attr: any) => attr.key === '_is_free' && attr.value === 'true') || false;
    if (isFreeItem) return acc;

    // Only count items that have "Charge tax on this product" enabled in Shopify (taxable: true)
    const isTaxable = line.merchandise?.taxable === true;
    if (!isTaxable) return acc;

    // line.cost.totalAmount is the exact net product line price in Shopify
    const lineCost = parseFloat(line.cost?.totalAmount?.amount || '0');
    return acc + lineCost;
  }, 0) || 0;

  /**
   * Take off only the ORDER-level discounts here.
   *
   * `line.cost.totalAmount` above is already net of every discount Shopify
   * allocated to the line itself — product discounts such as the automatic
   * 25% offer, or a free item. The «الخصم» row (`otherDiscountDisplay`) adds
   * those line discounts back in so the shopper sees all their savings, and
   * this used to subtract that row, taking product discounts off twice: a
   * 99.00 cake at 25% off with 19.00 delivery showed VAT 8.93 while checkout
   * said 12.16 — (74.25 + 19) × 15/115.
   *
   * What is NOT in the line totals is whatever Shopify allocates at cart level
   * (`cartDiscountAmount`, shipping excluded): order-wide coupons, and points
   * or wallet credit when their code is an order discount. If one of those is
   * allocated to lines instead, it is already inside the line totals, so this
   * is right either way.
   */
  const netTaxableAmount = Math.max(0, taxableProductsTotal - cartDiscountAmount);

  /*
    The VAT row: what Shopify's checkout will report, worked out the same way.

    Prices are VAT-inclusive, so the VAT is the 15/115 share of what the
    shopper pays on taxable things. Since «Charge tax on shipping rates» was
    switched on in Shopify, the delivery fee is one of those things: on a
    21.00 cart with 19.00 delivery, checkout reports 5.22 (2.74 + 2.48), and
    this row used to say 2.74 — the product share alone — on the same 40.00
    total. `deliveryIsTaxed` is read live from Shopify (`shop.taxShipping`, via
    root), so if the setting is ever switched off again this follows it.

    Rounded ONCE, on the whole taxable amount — products and delivery
    together. Rounding each part first is wrong by a halala whenever the two
    remainders push the same way: 193.00 (174 + 19) is 22.70 + 2.48 = 25.18
    part by part, but Shopify's checkout says 25.17, which is 193 × 15/115
    rounded once. Checked against 35 real orders and both checkout screens:
    rounding once matched all of them; rounding each part missed one.

    Why this no longer reads `cart.cost.totalTaxAmount`:

    It used to be preferred once the cart settled, as "Shopify's number". The
    Storefront API has since deprecated it — "tax and duty amounts are no
    longer available" — so it no longer carries the figure it was trusted for,
    and the row was already running on the local calculation in practice.
    Keeping it would now only add a way to be wrong: this storefront selects
    delivery options on the cart, and a server figure that ever did include
    delivery tax would have the delivery share added a second time below.

    The local figure is also the right one during a change in flight: it is
    summed from the same optimistic lines the shopper is looking at (QA-059),
    so the VAT row moves with the subtotal instead of a round trip behind it.

    Assumes a flat 15% inclusive rate on every taxable line, which holds for
    this catalogue; per-line `taxable` flags are honoured above.
  */
  const deliveryIsTaxed =
    typeof rootData?.deliveryIsTaxed === 'boolean'
      ? rootData.deliveryIsTaxed
      : DELIVERY_IS_TAXED;
  const taxedDelivery = deliveryIsTaxed && deliveryFee > 0 ? deliveryFee : 0;
  const taxableTotal = netTaxableAmount + taxedDelivery;
  const calculatedTax =
    taxableTotal > 0 ? Math.round(taxableTotal * (15 / 115) * 100) / 100 : 0;
  /** Unrounded — only ever compared with 0, to label the subtotal below. */
  const productVat = netTaxableAmount > 0 ? netTaxableAmount * (15 / 115) : 0;
  // Whether a VAT row renders at all: tax in the products OR in the delivery.
  const hasTax = calculatedTax > 0;
  /**
   * Whether the SUBTOTAL has VAT inside it — products only, never delivery.
   * Not the same as `hasTax` any more: a cart of untaxed products still has a
   * VAT row when its delivery is taxed, but its subtotal contains no VAT, and
   * labelling it «(شامل الضريبة)» would claim tax that is not in that figure.
   */
  const subtotalHasTax = productVat > 0;

  const isBranchHidden = currentBranch && (
    currentBranch.hide_from_storefront?.value === 'true' ||
    currentBranch.hide_from_storefront === true ||
    currentBranch.hide_from_storefront === 'true'
  );

  const isTimeSlotSelected = !!timeSlot && timeSlot.trim() !== '';
  const isBranchSelected = isDigitalOnlyCart || (!!branch && branch.trim() !== '' && !isBranchHidden);

  // Dynamic Branch Display Name based on current locale (English vs Arabic)
  const branchDisplayName = useMemo(() => {
    if (!isBranchSelected) {
      return isEn ? 'Select Your Branch' : 'اختر الفرع';
    }

    const allLocs = locations.length > 0 ? locations : rawLocations;
    const activeNode =
      currentBranch ||
      (allLocs.length > 0
        ? allLocs.find((loc: any) => {
            const lId = String(loc.id || '');
            const numId = lId.split('/').pop();
            const targetBranchId = String(branchId || rootData?.selectedLocationId || '').split('/').pop();
            const locBranchCode = String(loc.branch_id?.value || loc.branch_id || loc.branch_code?.value || loc.branch_code || '').toLowerCase().trim();
            const locAxStoreId = String(loc.ax_store_id?.value || loc.ax_store_id || '').toLowerCase().trim();
            const lName = String(loc.name || loc.rawName || '').toLowerCase().trim();
            const lAr = String(
              loc.name_in_arabic?.value || loc.name_in_arabic || loc.nameInArabic || '',
            )
              .toLowerCase()
              .trim();
            const s = String(branch || sessionBranchName || '')
              .toLowerCase()
              .trim();
            return (
              (targetBranchId &&
                (lId === branchId ||
                  lId === rootData?.selectedLocationId ||
                  numId === targetBranchId ||
                  (locBranchCode && locBranchCode === targetBranchId.toLowerCase()) ||
                  (locAxStoreId && locAxStoreId === targetBranchId.toLowerCase()))) ||
              (lName &&
                (lName === s || s.includes(lName) || lName.includes(s))) ||
              (lAr && (lAr === s || s.includes(lAr) || lAr.includes(s)))
            );
          })
        : null);

    if (activeNode) {
      /**
       * One rule, shared. This block used to inline its own version of the
       * lookup, which is why the stale-time-slot notice below could render
       * «فرع Al Qurayyat» while the branch pill two elements away said
       * «القريات» -- same location, two readers, one of them unaware of the
       * `name_in_arabic` metafield. See branchDisplayNameFor.
       */
      const resolved = branchDisplayNameFor(activeNode, isEn);
      if (resolved) return resolved;
    }

    const rawVal = String(branch || sessionBranchName || '').trim();
    if (!rawVal || rawVal.includes('اختر') || rawVal.toLowerCase().includes('select')) {
      return isEn ? 'Select Your Branch' : 'اختر الفرع';
    }

    return rawVal;
  }, [
    isBranchSelected,
    currentBranch,
    isEn,
    locations,
    rawLocations,
    branch,
    sessionBranchName,
    branchId,
    rootData?.selectedLocationId,
  ]);

  const hasPreOrderItems = !isDigitalOnlyCart && (cart?.lines?.nodes || []).some(isPreorderLine);
  /** Earliest date the pre-order lines allow (~/lib/preorder), or null. */
  const preorderEarliestDate = hasPreOrderItems
    ? cartPreorderEarliestDate(cart?.lines?.nodes || [])
    : null;

  const hasCashOnly = cart?.lines?.nodes?.some((line: any) =>
    line.merchandise?.product?.tags?.some((tag: string) => tag.toLowerCase().trim() === 'cash-only')
  );

  const hasCustomCorporateItems = cart?.lines?.nodes?.some((line: any) =>
    line.merchandise?.product?.tags?.some((tag: string) => {
      const t = tag.toLowerCase().trim();
      return t === 'corporate-custom' || t === 'custom-corporate' || t === 'مخصص';
    })
  );

  const prepaidOnlyItems = cart?.lines?.nodes?.filter((line: any) =>
    isPreorderLine(line) || line.merchandise?.product?.tags?.some((tag: string) => {
      const t = tag.toLowerCase().trim();
      return t === 'prepaid-only' || t === 'nocod' || t === 'preorder' || t === 'pre-order' || t === 'طلب مسبق';
    })
  ) || [];
  const hasPrepaidOnly = prepaidOnlyItems.length > 0;
  const prepaidItemNamesEn = prepaidOnlyItems.map((line: any) => line.merchandise?.product?.title || line.merchandise?.title).join(', ');
  const prepaidItemNamesAr = prepaidOnlyItems.map((line: any) => line.merchandise?.product?.title || line.merchandise?.title).join('، ');

  const isOutOfRange = !isDigitalOnlyCart && !!attributes.find((a: any) => a.key === 'error')?.value;

  /**
   * Lines the selected branch cannot supply.
   *
   * This filtered on `availableForSale` alone — Shopify's "sellable
   * anywhere" flag — so switching to a branch that does not stock an item
   * left checkout enabled and the shopper reached payment with an order the
   * branch could not fill.
   */
  const selectedBranchId = attributes.find((a: any) => a.key === 'Branch ID')?.value;
  const selectedBranchName = attributes.find((a: any) => a.key === 'Branch')?.value;

  // Only a real Shopify location id is useful to the inventory lookup; the
  // `Branch ID` attribute holds an internal branch code (BRNCH150), which
  // matches no location and made every line read as 'not stocked here'.
  const branchLocationId = currentBranch?.id;
  const cartVariantIds = (cart?.lines?.nodes || [])
    .map((l: any) => l.merchandise?.id)
    .filter(Boolean);
  const {availability: branchStock, pending: branchStockPending} = useBranchAvailability(
    cartVariantIds,
    branchLocationId,
  );

  /**
   * The last CONFIDENT stock answer per variant, per branch.
   *
   * The inventory lookup is cached with a short TTL, so it re-runs on its own
   * — and every cart change (a quantity nudge, a slot pick) re-renders while
   * it does. During that window the map holds no entry for the line, the
   * verdict is null, and the code below falls through to the
   * `storeAvailability` estimate.
   *
   * That estimate is wrong for exactly the items this page must not reject.
   * `storeAvailability` answers "can this be COLLECTED here", so it lists only
   * pickup-enabled locations; a delivery-only branch is absent from a list
   * that is otherwise populated, which `getIsOutOfStock` reads as "stocked
   * everywhere except here". Small blueberry cheesecake — untracked inventory,
   * sellable everywhere by definition — was blocked from checkout this way,
   * while its own cart line (which already holds its verdict) showed nothing
   * wrong. Two answers to one question, on one screen.
   *
   * Holding the resolved verdict removes the window. Same fix as CartLineItem,
   * and it matters more here: a badge on a line is information, but this flag
   * disables the checkout button. Guessing wrong costs the order.
   */
  const stockVerdictsRef = useRef<Map<string, boolean>>(new Map());
  const lastVerdictBranchRef = useRef<string | undefined>(branchLocationId);
  if (lastVerdictBranchRef.current !== branchLocationId) {
    // A different branch is a different question; nothing carries over.
    stockVerdictsRef.current = new Map();
    lastVerdictBranchRef.current = branchLocationId;
  }

  const outOfStockItems = cart?.lines?.nodes?.filter((line: any) => {
    if (line.isOptimistic) return false;
    // Vouchers are not held at a branch, so branch inventory says nothing
    // about them — and blocking checkout over one would be nonsense.
    if (isNonShippableLine(line)) return false;
    // Pre-orders ignore branch stock; only a closed one blocks (~/lib/preorder).
    if (isPreorderLine(line)) return getPreorderInfo(line.merchandise?.product).closed;

    const variantId = line.merchandise?.id;
    const entry = branchStock[variantId];
    const verdict = isOutOfStockAtBranch(entry);

    if (verdict !== null) {
      if (variantId) stockVerdictsRef.current.set(variantId, verdict);
      return verdict;
    }

    // Nothing new to go on: keep answering what we last actually knew.
    if (variantId && stockVerdictsRef.current.has(variantId)) {
      return stockVerdictsRef.current.get(variantId)!;
    }

    /**
     * A fresh mount has nothing held, so the hold above cannot cover it.
     *
     * On a page refresh this map is empty and the lookup has not answered
     * yet, which sent every line to the `storeAvailability` fallback below.
     * That fallback lists only pickup-enabled locations holding stock, so an
     * absent branch reads as out of stock — and here that DISABLES THE
     * CHECKOUT BUTTON and prints «غير متوفّر» for a moment on a cart that is
     * perfectly fine.
     *
     * While the lookup is genuinely in flight, nothing is claimed. The answer
     * lands a few hundred milliseconds later and is held from then on.
     */
    if (branchStockPending) return false;

    return getIsOutOfStockForFulfillment(
      branchLocationId,
      currentBranch?.name || selectedBranchName,
      line.merchandise?.storeAvailability?.nodes || [],
      line.merchandise?.availableForSale !== false,
      isPickup,
      // Untracked inventory is sellable everywhere.
      entry?.tracked,
    );
  }) || [];

  const hasOutOfStockItems = outOfStockItems.length > 0;
  const outOfStockItemNamesEn = outOfStockItems.map((line: any) => line.merchandise?.product?.title || line.merchandise?.title).join(', ');
  const outOfStockItemNamesAr = outOfStockItems.map((line: any) => line.merchandise?.product?.title || line.merchandise?.title).join('، ');

  // Validate active discount codes against location restrictions
  const locationDiscountsList = parseLocationDiscountsJSON(rootData?.locationDiscounts);
  const activeDiscountCodes = cart?.discountCodes?.filter((d: any) => d.applicable)?.map((d: any) => d.code) || [];

  const invalidActiveDiscount = activeDiscountCodes.find((code: string) => {
    const matched = locationDiscountsList.find((d: any) => d.code?.toUpperCase() === code.toUpperCase());
    if (!matched) return false;
    return !isDiscountValidForLocation(matched, branchId, rootData?.selectedCity);
  });

  const isDateTimeRequired = !isDigitalOnlyCart;
  const isBeforePreorderDate =
    !!preorderEarliestDate && !!selectedDate && selectedDate < preorderEarliestDate;
  const isDateTimeValid = !isDateTimeRequired || (!isTimeSlotInvalid && !isDateInPast && !isBeforePreorderDate && !!selectedDate && !!timeSlot && selectedDate.trim() !== '' && timeSlot.trim() !== '');

  const canCheckout = hasOutOfStockItems
    ? false
    : isDigitalOnlyCart
      ? !invalidActiveDiscount
      : isMinOrderMet && isBranchSelected && !isBranchHidden && !isOutOfRange && isDateTimeValid && !invalidActiveDiscount;

  const branchHoursStr = (() => {
    if (!currentBranch) return '';
    const getMeta = (key: string) => {
      if (currentBranch[key]?.value) return currentBranch[key].value;
      if (typeof currentBranch[key] === 'string') return currentBranch[key];
      const meta = currentBranch.metafields?.find((m: any) => m?.key === key);
      return meta?.value;
    };
    const dateObj = selectedDate ? new Date(selectedDate + 'T12:00:00') : new Date();
    const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Riyadh', weekday: 'short' }).format(dateObj).toLowerCase();
    const fromStr = getMeta(`${weekday}_working_hours_from`) || getMeta('working_hours_from') || '10:00';
    const toStr = getMeta(`${weekday}_working_hours_to`) || getMeta('working_hours_to') || '22:00';
    const fromStr2 = getMeta('working_hours_from_shift2');
    const toStr2 = getMeta('working_hours_to_shift2');
    const shift1 = `${fromStr} - ${toStr}`;
    const shift2 = fromStr2 && toStr2 ? ` & ${fromStr2} - ${toStr2}` : '';
    return (shift1 + shift2).replace(/[٠-٩]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 1632));
  })();


  const locationFetcher = useFetcher();
  const revalidator = useRevalidator();

  /**
   * Re-read the session once the branch has actually been saved — the same
   * reason as in Header, and needed here too because the branch can be changed
   * from either place. Everything that names the branch (this summary, the
   * header pill, the per-line stock checks) reads root's loader data, which
   * holds the session as it was when the page loaded.
   */
  useEffect(() => {
    if (locationFetcher.state === 'idle' && locationFetcher.data) {
      revalidator.revalidate();
    }
    // The revalidator identity is stable; re-running on it would loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locationFetcher.state, locationFetcher.data]);
  const [isLocationModalOpen, setIsLocationModalOpen] = useState(false);

  /**
   * `fullAddress` is the fifth argument, and it used to be dropped.
   *
   * DeliveryPickupModal has always called
   * `onSelectBranch(branch, type, addrName, isOutOfRange, currentAddress)`,
   * but this handler declared four parameters -- so the address the shopper
   * picked on the CART page never left the browser. The branch, the label and
   * the attributes were sent; the address was not.
   *
   * A delivery address preference PERSISTS on a Shopify cart, so sending none
   * does not clear the old one. The cart kept whichever address it was first
   * given, the pill and the «Delivery Address» attribute updated on every
   * pick, and checkout -- which deliberately refuses to overwrite the cart's
   * own address -- then protected the stale one. That is how a Riyadh address
   * ended up on an order for another district, with the storefront showing 33
   * and Shopify charging 25.
   *
   * The id alone is enough. `api.location-id` looks the address up and builds
   * the preference server-side, matching on the id before the name -- the same
   * path the cake builder already uses. Nothing about the address needs to be
   * reconstructed here.
   */
  const handleSelectBranchFromCart = (
    branchSelected: any,
    type: 'delivery' | 'pickup',
    addressName?: string,
    isOutOfRangeLoc?: boolean,
    fullAddress?: any
  ) => {
    const branchName = branchSelected?.name || 'Main';
    const bId = branchSelected?.id || '';
    const customBranchId = branchSelected?.branch_id || '';
    const axStoreId = branchSelected?.ax_store_id || '';

    const newAttributes = [
      { key: 'Branch', value: branchName },
      { key: 'Branch ID', value: customBranchId || bId },
      { key: 'Fulfillment Type', value: type === 'delivery' ? 'Delivery' : 'Pickup' },
    ];

    if (customBranchId) {
      newAttributes.push({ key: 'custom.branch_id', value: customBranchId });
      newAttributes.push({ key: 'branch_id', value: customBranchId });
    }

    if (type === 'delivery' && (addressName || fullAddress?.address1)) {
      newAttributes.push(...deliveryAddressAttributes(addressName, fullAddress));
    }

    if (isOutOfRangeLoc) {
      newAttributes.push({
        key: 'error',
        value: isEn
          ? 'Your address is outside our delivery range. You may not be able to complete checkout.'
          : 'عنوانك خارج نطاق التوصيل. قد لا تتمكن من إتمام الطلب.',
      });
    } else {
      newAttributes.push({ key: 'error', value: '' });
    }

    /**
     * Cleared, not written — same rule as Header.
     *
     * `branchSelected.deliveryFee` is `custom.delivery_fee` off the branch, and
     * stamping it here put the metafield back on the cart by a second route.
     * There is no quote yet when a branch is picked, so any number written here
     * is a guess checkout contradicts, and it is written once and never
     * corrected. An explicit empty value is needed because mergeCartAttributes
     * keeps keys it is not given a new value for; omitting it would leave the
     * previous selection's fee behind.
     */
    if (type === 'delivery') {
      newAttributes.push({ key: 'Delivery Fee', value: '' });
    }

    if (typeof branchSelected?.freeDeliveryThreshold === 'number') {
      newAttributes.push({
        key: 'Free Delivery Threshold',
        value: branchSelected.freeDeliveryThreshold.toString(),
      });
    }

    if (typeof branchSelected?.minOrder === 'number') {
      newAttributes.push({
        key: 'Minimum Order Value',
        value: branchSelected.minOrder.toString(),
      });
    }

    if (branchSelected?.timeSlots) {
      newAttributes.push({ key: 'Available Time Slots', value: branchSelected.timeSlots });
    }

    /**
     * The address itself, carried rather than looked up.
     *
     * This used to send only `addressId` and leave the server to resolve it,
     * which `api.location-id.tsx` did with a `customer(customerAccessToken:)`
     * query. The shop runs Shopify's NEW customer accounts, so that query
     * returns null for every token this storefront can mint -- the token is
     * refused for reads exactly as it is for writes. No customer meant no
     * address, and the log read «sending=NO ADDRESS»: the cart kept whichever
     * address it already had, and checkout priced the wrong branch and fee.
     *
     * `fullAddress` is the address the shopper just picked, already in hand on
     * this side. `Header.tsx` has always sent it this way and has always
     * worked; this is that path, mirrored. The id still goes too, for the
     * session bookkeeping downstream that matches on it.
     *
     * Worth extracting into one shared builder with Header's copy at some
     * point. Left duplicated deliberately for now, so fixing this page cannot
     * disturb the header path that already works.
     */
    let buyerIdentity: {deliveryAddressPreferences: Array<{deliveryAddress: Record<string, string>}>} | undefined;

    if (type === 'delivery' && fullAddress?.address1) {
      /** Omitted rather than invented: an absent field must stay absent. */
      const deliveryAddress: Record<string, string> = {
        address1: fullAddress.address1,
      };

      const country =
        fullAddress.countryCodeV2 ||
        fullAddress.countryCode ||
        (fullAddress.country?.includes('Emirates') ||
        fullAddress.country?.includes('الإمارات')
          ? 'AE'
          : fullAddress.country?.includes('Saudi') ||
              fullAddress.country?.includes('السعودية')
            ? 'SA'
            : fullAddress.country);

      const address2 = stripCoordsMarker(fullAddress.address2);
      const phone = fullAddress.phone || rootData?.loginOtpPhone;

      if (address2) deliveryAddress.address2 = address2;
      if (fullAddress.city) deliveryAddress.city = fullAddress.city;
      if (fullAddress.province) deliveryAddress.province = fullAddress.province;
      if (fullAddress.zip) deliveryAddress.zip = fullAddress.zip;
      if (country) deliveryAddress.country = country;
      if (fullAddress.firstName) deliveryAddress.firstName = fullAddress.firstName;
      if (fullAddress.lastName) deliveryAddress.lastName = fullAddress.lastName;
      if (phone) deliveryAddress.phone = String(phone);

      buyerIdentity = {deliveryAddressPreferences: [{deliveryAddress}]};
    }

    const locFormData = new FormData();
    locFormData.append('locationId', bId);
    locFormData.append('branchName', branchName);
    locFormData.append('fulfillmentType', type);
    locFormData.append('manualLocationSelection', 'true');
    locFormData.append('attributes', JSON.stringify(newAttributes));
    if (customBranchId) locFormData.append('customBranchId', customBranchId);
    if (axStoreId) locFormData.append('axStoreId', axStoreId);
    if (addressName) locFormData.append('addressName', addressName);
    if (buyerIdentity) {
      locFormData.append('buyerIdentity', JSON.stringify(buyerIdentity));
    }
    /** The id, because every address a customer saves carries their own name. */
    if (fullAddress?.id) locFormData.append('addressId', String(fullAddress.id));

    /**
     * Tell the header at once.
     *
     * It renders the branch from root's loader data, which will not change
     * until the revalidation below finishes re-running every root query — long
     * enough that the pill still names the old branch while the cart already
     * shows the new one. The header holds this as a pending value and drops it
     * the moment root agrees.
     */
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('location-selected', {
          detail: {
            /**
             * `bId`, the branch just picked — NOT `branchId`.
             *
             * This said `branchId`, which is not a variable in this function:
             * it resolved to the component-level `branchId` declared far
             * above, holding the branch the cart ALREADY had. So choosing a
             * new branch in the cart announced the old one, the header pinned
             * its pill to that, and the pill then never moved — its clearing
             * rule only fires when root's branch matches the pending one, and
             * root had moved on to the new branch while pending held the old.
             *
             * Nothing errored, because the wrong name resolved to a real
             * variable of the right shape.
             */
            branchId: bId,
            branchName,
            fulfillmentType: type,
            addressName,
          },
        }),
      );
    }

    /** Best-effort, and never in the way of the submit below it. */
    trackSelectBranch({
      branchId: bId,
      branchName,
      fulfillmentType: type,
      source: 'cart',
      deliveryFee:
        type === 'delivery' &&
        typeof branchSelected?.deliveryFee === 'number'
          ? branchSelected.deliveryFee
          : null,
    });

    locationFetcher.submit(locFormData, { method: 'POST', action: '/api/location-id' });
    setIsLocationModalOpen(false);
  };

  return (
    <div aria-labelledby={summaryId} className="flex flex-col gap-2">
      {/* Branch & Location Selector Modal */}
      {isLocationModalOpen && (
        <DeliveryPickupModal
          isOpen={isLocationModalOpen}
          onClose={() => setIsLocationModalOpen(false)}
          defaultTab={isPickup ? 'pickup' : 'delivery'}
          locationsPromise={rootData?.locations}
          customerPromise={rootData?.customer}
          locale={isEn ? 'en' : 'ar'}
          googleMapsKey={rootData?.googleMapsKey}
          onSelectBranch={handleSelectBranchFromCart}
          selectedLocationId={rootData?.selectedLocationId}
          selectedAddressName={rootData?.selectedAddressName}
        />
      )}

      {layout === 'page' && (
        <>
          <div className="bg-white rounded-2xl border border-[#BBCFCD]/80 flex flex-col pt-4">
            {/* Header */}
            <div className="mx-6 pb-2 border-2px border-[#BBCFCD]/80">
              <h3 className={`text-[20px] font-black text-[#1a1a1a] ${isEn ? 'text-left' : 'text-right'}`} style={{ fontFamily: "'EnglishDigits', 'Bahij Janna', sans-serif" }}>
                {isEn ? 'Order Summary' : 'ملخص الطلب'}
              </h3>
            </div>

            <div className="px-6 py-6 flex flex-col gap-6">
              {/* Promo Code Input */}
              <CartDiscounts
                discountCodes={cart?.discountCodes}
                cart={cart}
                discountsHeadingId={discountsHeadingId}
                discountCodeInputId={discountCodeInputId}
                isEn={isEn}
                invalidActiveDiscount={invalidActiveDiscount}
                branchName={branchDisplayName}
                isBranchPromoFreeDelivery={isBranchPromoFreeDelivery}
                isThresholdMet={isThresholdMet}
                isPickup={isPickup}
              />

              {/* Loyalty Redemption */}
              {rootData?.env?.PUBLIC_SMILE_CHANNEL_KEY ? (
                <div className="flex flex-col gap-2 mt-4 pt-4 border-t border-dashed border-[#f0ece8]">
                  <button
                    type="button"
                    onClick={() => {
                      if (typeof window !== 'undefined' && (window as any).Smile) {
                        (window as any).Smile.show();
                      } else {
                        alert(isEn
                          ? "Smile.io widget is loading or PUBLIC_SMILE_CHANNEL_KEY is not configured yet."
                          : "أداة Smile.io قيد التحميل أو لم يتم إعداد مفتاح PUBLIC_SMILE_CHANNEL_KEY بعد."
                        );
                      }
                    }}
                    className="w-full flex items-center justify-between bg-[#fcfaf8] hover:bg-[#f6f2eb] border border-[#f0ece8] rounded-xl p-4 text-[#234745] transition-colors"
                  >
                    <div className="flex items-center gap-2">
                      <span className="text-xl">🎁</span>
                      <span className="font-bold text-[14px]">
                        {isEn ? 'Smile Rewards & Points' : 'نقاط ومكافآت Smile'}
                      </span>
                    </div>
                    <span className="text-[12px] font-bold text-[#d4a06a]">
                      {isEn ? 'View rewards' : 'عرض المكافآت'} &rarr;
                    </span>
                  </button>
                </div>
              ) : isDigitalOnlyCart ? null : (
                /*
                  Not offered on a cart of gift cards: neither points nor
                  wallet credit may pay for one, so both sections could only
                  ever say no. The note beside the coupon field says why.
                */
                <>
                  <LoyaltyRedemptionUI isEn={isEn} cart={cart} />
                  <StoreCreditRedemptionUI isEn={isEn} cart={cart} />
                </>
              )}

              {/* IF DIGITAL ONLY CART: SHOW DIGITAL DELIVERY NOTICE */}
              {isDigitalOnlyCart ? (
                <div className="w-full rounded-2xl p-4 bg-[#f0f7f5] border border-[#234745]/15 text-[#234745] flex items-start gap-3">
                  <div className="w-10 h-10 rounded-full bg-[#234745] flex items-center justify-center shrink-0" aria-hidden="true">
                    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="3" y="5" width="18" height="14" rx="2" />
                      <path d="m3 7 9 6 9-6" />
                    </svg>
                  </div>
                  <div className="flex flex-col gap-1 min-w-0">
                    <span className="font-bold text-[14px] leading-snug text-[#234745]">
                      {isEn ? 'Instant digital delivery' : 'توصيل إلكتروني فوري'}
                    </span>
                    <span className="text-[12px] leading-relaxed text-[#5E6B68]">
                      {isEn
                        ? 'The card code is sent by email and SMS as soon as payment is complete — no branch or time to choose.'
                        : 'يُرسل رمز البطاقة عبر البريد الإلكتروني والرسائل النصية فور إتمام الدفع، دون الحاجة لاختيار فرع أو موعد.'}
                    </span>
                  </div>
                </div>
              ) : (
                <>
                  {/* ALWAYS-VISIBLE LOCATION & BRANCH CARD */}
                  <div
                    onClick={() => {
                      // Opens this component's own modal only. Do NOT also
                      // dispatch 'openDeliveryModal' -- the Header listens for
                      // that event and would mount a SECOND DeliveryPickupModal
                      // with its own onSelectBranch handler, so two selections
                      // could race and leave the session and the cart attribute
                      // pointing at different branches.
                      setIsLocationModalOpen(true);
                    }}
                    className={`w-full rounded-2xl p-4 transition-all cursor-pointer border shadow-sm ${
                      isBranchSelected
                        ? 'bg-[#FCFAF8] border-[#E8E2D9] hover:border-[#234745] hover:shadow-md'
                        : 'bg-[#FFF8F8] border-[#F5C2C2] hover:border-[#DF4646]'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-2">
                      <div className="flex items-center gap-2">
                        <div className="w-8 h-8 rounded-full bg-[#234745]/10 text-[#234745] flex items-center justify-center flex-shrink-0">
                          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path>
                            <circle cx="12" cy="10" r="3"></circle>
                          </svg>
                        </div>
                        <span className="font-bold text-[14px] text-[#234745]">
                          {isEn ? 'Selected Store Location' : 'فرع الاستلام أو التوصيل'}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          // See the note above: this component's modal only.
                          setIsLocationModalOpen(true);
                        }}
                        className="px-3.5 py-1 rounded-full text-[13px] font-bold bg-[#234745] text-white hover:bg-[#1a3533] transition-colors cursor-pointer border-none"
                        style={{ fontFamily: "'GE Dinar One', sans-serif" }}
                      >
                        {isEn ? 'Change' : 'تغيير'}
                      </button>
                    </div>

                    <div className="flex flex-col gap-1 pr-10 rtl:pr-10 ltr:pl-10">
                      <div className="flex items-center gap-2 text-[13px] font-medium text-[#7D7D7D]">
                        {/*
                          «توصيل», not «توصيل للمنزل»: the address can be an
                          office or a flat (address types), and «توصيل للمنزل
                          (مكتب)» contradicted itself. Where it goes is said
                          next to it, without brackets: «توصيل إلى مكتب».
                        */}
                        <span className="px-2.5 py-0.5 rounded-md bg-[#234745]/10 text-[#234745] text-[11px] font-bold shrink-0">
                          {isPickup ? (isEn ? 'Pickup' : 'استلام من الفرع') : (isEn ? 'Delivery' : 'توصيل')}
                        </span>
                        {rootData?.selectedAddressName && !isPickup && (
                          <span className="truncate max-w-[200px] text-[#4A4A4A]">
                            {isEn ? 'to ' : 'إلى '}
                            <span className="font-bold text-[#234745]">{rootData.selectedAddressName}</span>
                          </span>
                        )}
                      </div>

                      {isBranchSelected ? (
                        <div className="text-[15px] font-bold text-[#234745] leading-snug">
                          {/* For delivery this is the branch that prepares and sends the order, not the destination. */}
                          {!isPickup && (
                            <span className="font-medium text-[13px] text-[#7D7D7D]">
                              {isEn ? 'From ' : 'من فرع '}
                            </span>
                          )}
                          {branchDisplayName}
                        </div>
                      ) : (
                        <div className="text-[14px] font-bold text-[#DF4646] flex items-center gap-1.5 mt-0.5">
                          <span>⚠️</span>
                          <span>{isEn ? 'Please select a branch location' : 'يرجى اختيار الفرع المحدد لمتابعة الطلب'}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Pre-orders: notice, then the same picker starting at their earliest date */}
                  {hasPreOrderItems ? (
                    <div className="w-full rounded-2xl p-4 bg-[#f0f7f5] border border-[#9fb7ae]/30 text-[#234745] flex items-center gap-3 shadow-sm my-2">
                      <div className="w-8 h-8 rounded-full bg-[#234745]/10 flex items-center justify-center shrink-0">
                        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <circle cx="12" cy="12" r="10" />
                          <polyline points="12 6 12 16 14" />
                        </svg>
                      </div>
                      <div className="text-[13px] leading-relaxed">
                        <span className="font-bold block text-[14px] mb-0.5">
                          {isEn ? 'Pre-Order Fulfillment Notice' : 'ملاحظة طلب مسبق'}
                        </span>
                        <span>
                          {preorderEarliestDate
                            ? isEn
                              ? `This order contains pre-order items, ready from ${formatPreorderDate(preorderEarliestDate, true)}. Choose a date from then on. Online payment only.`
                              : `يحتوي هذا الطلب على منتجات طلب مسبق جاهزة ابتداءً من ${formatPreorderDate(preorderEarliestDate, false)}. اختر موعداً من هذا التاريخ فصاعداً. الدفع إلكتروني فقط.`
                            : isEn
                              ? 'This order contains pre-order items. Online payment only.'
                              : 'يحتوي هذا الطلب على منتجات طلب مسبق. الدفع إلكتروني فقط.'}
                        </span>
                      </div>
                    </div>
                  ) : null}
                  <CartCalendarPicker
                    isEn={isEn}
                    cart={cart}
                    currentBranch={currentBranch}
                    isPickup={isPickup}
                    fulfillmentType={fulfillmentType}
                  />
                </>
              )}


              {/* Order Notes */}
              <CartOrderNotes isEn={isEn} cart={cart} />

              {/* Breakdown */}
              <div className="flex flex-col gap-4">
                <div className="flex justify-between items-center text-[15px]">
                  {/**
                    * «(شامل الضريبة)» only when there is VAT inside the
                    * figure. Most of the catalogue has «Charge tax on this
                    * product» switched off in Shopify, and on a cart made
                    * entirely of those items the suffix claimed a tax the
                    * shopper is not paying and no VAT row appeared to
                    * contradict it. Keyed on `subtotalHasTax` — VAT in the
                    * PRODUCTS — not `hasTax`: once delivery is taxed, a cart
                    * of untaxed items still has a VAT row, but none of that
                    * VAT is inside this subtotal.
                    */}
                  <dt className="text-[#9FB7AE] font-medium" style={{ fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}>
                    {subtotalHasTax
                      ? (isEn ? 'Subtotal (Including VAT)' : 'المجموع الفرعي (شامل الضريبة)')
                      : (isEn ? 'Subtotal' : 'المجموع الفرعي')}
                  </dt>
                  <dd className="text-[#234745] font-bold font-en flex items-center gap-1 flex-row-reverse">
                    <SaudiRiyalSymbol className="h-4 w-auto" />
                    <span>{subtotalBeforeDiscounts.toFixed(2)}</span>
                  </dd>
                </div>

                {otherDiscountDisplay > 0 && (
                  <div className="flex justify-between items-center text-[15px]">
                    <dt className="text-green-600 font-bold" style={{ fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}>
                      {isEn ? 'Discount' : 'الخصم'}
                    </dt>
                    <dd className="text-green-600 font-black font-en flex items-center gap-1 flex-row-reverse">
                      <SaudiRiyalSymbol className="h-4 w-auto" />
                      <span>-{otherDiscountDisplay.toFixed(2)}</span>
                    </dd>
                  </div>
                )}

                {loyaltyDiscountDisplay > 0 && (
                  <div className="flex justify-between items-center text-[15px]">
                    <dt className="text-green-600 font-bold" style={{ fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}>
                      {isEn ? 'Loyalty Discount' : 'خصم نقاط الولاء'}
                    </dt>
                    <dd className="text-green-600 font-black font-en flex items-center gap-1 flex-row-reverse">
                      <SaudiRiyalSymbol className="h-4 w-auto" />
                      <span>-{loyaltyDiscountDisplay.toFixed(2)}</span>
                    </dd>
                  </div>
                )}

                {storeCreditDiscountDisplay > 0 && (
                  <div className="flex justify-between items-center text-[15px]">
                    <dt className="text-green-600 font-bold" style={{ fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}>
                      {isEn ? 'Store Credit' : 'رصيد المحفظة'}
                    </dt>
                    <dd className="text-green-600 font-black font-en flex items-center gap-1 flex-row-reverse">
                      <SaudiRiyalSymbol className="h-4 w-auto" />
                      <span>-{storeCreditDiscountDisplay.toFixed(2)}</span>
                    </dd>
                  </div>
                )}

                {!isPickup && !isDigitalOnlyCart && cartRequiresShipping && (
                  <div
                    className={`flex justify-between items-center text-[15px] transition-opacity duration-150 ${pendingCart.busy ? 'opacity-50' : ''}`}
                  >
                    <dt className="text-[#9FB7AE] font-medium" style={{ fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}>{isEn ? 'Delivery Fees' : 'رسوم التوصيل'}</dt>
                    <dd className="text-[#234745] font-bold font-en flex items-center gap-1">
                      {isFreeDelivery ? (
                        <span className="text-[#234745] font-black text-[15px]">{isEn ? 'Free' : 'مجاني'}</span>
                      ) : (
                        <div className="flex items-center gap-1 flex-row-reverse">
                          <SaudiRiyalSymbol className="h-4 w-auto" />
                          <span className="font-black">{deliveryFee.toFixed(2)}</span>
                        </div>
                      )}
                    </dd>
                  </div>
                )}

                {hasTax && (
                  <div className="flex justify-between items-center text-[15px]">
                    {/**
                      * A breakdown figure, not a charge.
                      *
                      * The VAT is already inside the subtotal: 99 subtotal + 40
                      * delivery is the 139 total, and 12.91 is the tax within
                      * the 99, not something added on top of it. In a column
                      * where every other number IS additive, that invites the
                      * shopper to add this one too.
                      *
                      * This row carried «included / مشمولة» to say so. The
                      * inclusion is stated on the Subtotal line instead now --
                      * «(Including VAT)» -- which is the better place for it:
                      * it names the figure the tax is actually inside, and
                      * leaves this row to be the plain breakdown it is.
                      */}
                    <dt className="text-[#9FB7AE] font-bold" style={{ fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}>{isEn ? 'VAT (15%)' : 'ضريبة القيمة المضافة (15٪)'}</dt>
                    <dd className="text-[#234745] font-bold font-en flex items-center gap-1 flex-row-reverse">
                      <SaudiRiyalSymbol className="h-4 w-auto" />
                      <span>{calculatedTax.toFixed(2)}</span>
                    </dd>
                  </div>
                )}
              </div>

              {/* Separator */}
              <div className="border-t border-gray-200"></div>

              {/* Total */}
              <div className="flex justify-between items-center">
                {/**
                  * Total alone. The «شامل ضريبة القيمة المضافة 15٪» subtext
                  * that sat under it is gone: the Subtotal line above now
                  * reads «(شامل الضريبة)», so saying it twice on one panel
                  * only made the shopper look for a difference between the
                  * two statements that was never there.
                  */}
                <div className="flex flex-col gap-1">
                  <dt className="text-[20px] font-black text-[#234745]" style={{ fontFamily: "'EnglishDigits', 'Bahij Janna', sans-serif" }}>
                    {isEn ? 'Total' : 'الإجمالي'}
                  </dt>
                </div>
                <dd
                  className="text-[28px] font-black text-[#234745] font-en flex items-center gap-2 flex-row-reverse"
                  aria-busy={pendingCart.busy}
                  aria-live="polite"
                >
                  <SaudiRiyalSymbol className="h-6 w-auto" />
                  <span>{calculatedTotal.toFixed(2)}</span>
                  {/*
                    The number beside this is already correct -- it follows the
                    quantity rather than waiting for Shopify. The spinner says
                    the figure is still being confirmed, which is the honest
                    state during the round trip: not "loading", not "done".
                  */}
                  {pendingCart.busy && (
                    <span
                      className="w-4 h-4 rounded-full border-2 border-[#234745]/25 border-t-[#234745] animate-spin shrink-0"
                      role="status"
                      aria-label={isEn ? 'Updating total' : 'جارٍ تحديث الإجمالي'}
                    />
                  )}
                </dd>
              </div>

              {/* Buttons */}
              <div className="flex flex-col gap-3 mt-2">
                {hasCustomCorporateItems && (
                  <div className="bg-[#FEF8EB] border border-[#C5A96A]/60 rounded-2xl p-4 flex flex-col gap-2.5 my-1 text-start animate-fade-in">
                    <div className="flex items-center gap-2.5 font-bold text-[#234745] text-[14px]">
                      <span className="text-lg">🎁</span>
                      <span>{isEn ? 'Our team will contact you within 24 hours to confirm your custom package request.' : 'سيتواصل معك فريقنا خلال 24 ساعة لتأكيد طلبك'}</span>
                    </div>
                    <Link
                      to={isEn ? '/en/pages/custom-request' : '/pages/custom-request'}
                      className="text-[#906B51] font-bold text-[13px] hover:underline flex items-center gap-1"
                    >
                      <span>{isEn ? 'Edit Request Details →' : 'تعديل تفاصيل الطلب ←'}</span>
                    </Link>
                  </div>
                )}
                {/**
                  * The out-of-hours warning lives with the time picker, not here.
                  *
                  * This block and the one under the slot dropdown were both
                  * gated on `isTimeSlotInvalid`, so an invalid slot printed the
                  * same paragraph twice on the same screen, in two different
                  * fonts, side by side.
                  *
                  * The picker's copy is the one that survives: an error belongs
                  * beside the control that caused it and that has to be used to
                  * clear it. The summary still says why the shopper cannot
                  * continue -- the checkout button's blocked reason below reads
                  * «Time slot is outside working hours» -- so nothing is lost
                  * by not repeating the full explanation here.
                  */}


                {hasPrepaidOnly && (
                  <div className="bg-orange-50 border border-orange-200 p-3 rounded-lg flex items-start gap-2 mb-1">
                    <svg className="w-5 h-5 text-orange-500 mt-0.5 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                    </svg>
                    <p className="text-orange-800 text-[13px] font-bold leading-tight" style={{ fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}>
                      {isEn
                        ? `Note: Cash on Delivery is not available because your cart contains restricted items (${prepaidItemNamesEn}). Please use a prepaid method at checkout.`
                        : `ملاحظة: الدفع عند الاستلام غير متاح لاحتواء سلتك على منتجات تتطلب الدفع المسبق (${prepaidItemNamesAr}). يرجى استخدام طريقة دفع إلكترونية.`}
                    </p>
                  </div>
                )}

                <CartCheckoutActions
                  checkoutUrl={effectiveCheckoutUrl}
                  discountCodes={cart?.discountCodes}
                  isEn={isEn}
                  disabled={!canCheckout}
                  totalAmount={calculatedTotal}
                  currencyCode={currencyCode}
                  isPickup={isPickup}
                  cart={cart}
                  branchErrorText={
                    isDigitalOnlyCart
                      ? null
                      : isBranchHidden
                        ? (isEn ? 'Selected branch is currently unavailable. Please select another branch.' : 'الفرع المختار غير متوفر حالياً. يرجى اختيار فرع آخر.')
                        : !isBranchSelected
                          ? (isEn ? 'Please select a branch' : 'يرجى اختيار الفرع')
                          : null
                  }
                  validationError={
                    /**
                     * Out of stock is the FIRST thing named, because it is the
                     * first thing `canCheckout` blocks on. The button was
                     * disabled by `hasOutOfStockItems` while the message chain
                     * never mentioned it, so a shopper with an out-of-stock line
                     * saw a dead «إتمام الطلب» with no reason and nothing to act
                     * on. The offending items are named so they know what to
                     * remove. (`outOfStockItemNames*` were already computed and
                     * simply never shown.)
                     */
                    hasOutOfStockItems ? (
                      isEn
                        ? `Out of stock: ${outOfStockItemNamesEn || 'one or more items'} — please remove to continue`
                        : `غير متوفّر: ${outOfStockItemNamesAr || 'منتج أو أكثر'} — يرجى إزالته لإتمام الطلب`
                    ) : invalidActiveDiscount ? (
                      isEn
                        ? `Discount code "${invalidActiveDiscount}" is not valid for ${branchDisplayName || 'the selected branch'}`
                        : `كود الخصم "${invalidActiveDiscount}" غير صالح لـ ${branchDisplayName || 'الفرع المختار'}`
                    ) : isDigitalOnlyCart ? null : !isMinOrderMet ? (
                      isEn ? (
                        <span className="flex items-center justify-center gap-1">Minimum order is <SaudiRiyalSymbol className="h-3 w-auto" /> {minOrderValue}</span>
                      ) : (
                        <span className="flex items-center justify-center gap-1"><span>الحد الأدنى هو {minOrderValue}</span><SaudiRiyalSymbol className="h-3.5 w-auto inline-block ms-1" /></span>
                      )
                    ) : isOutOfRange ? (
                      isEn ? 'Address is out of delivery range' : 'العنوان خارج نطاق التوصيل'
                    ) : (!selectedDate || isDateInPast) ? (
                      isPickup ? (isEn ? 'Please select pickup date' : 'يرجى اختيار تاريخ الاستلام') : (isEn ? 'Please select delivery date' : 'يرجى اختيار تاريخ التوصيل')
                    ) : !timeSlot ? (
                      isPickup ? (isEn ? 'Please select pickup window' : 'يرجى اختيار فترة الاستلام') : (isEn ? 'Please select delivery window' : 'يرجى اختيار فترة التوصيل')
                    ) : isTimeSlotInvalid ? (
                      isPickup ? (isEn ? 'Time slot is outside working hours' : 'وقت الاستلام خارج ساعات العمل') : (isEn ? 'Delivery time is outside working hours' : 'وقت التوصيل خارج ساعات العمل')
                    ) : null
                  }
                />

                <Link
                  to={isEn ? "/en/collections/all" : "/collections/all"}
                  onClick={close}
                  className="w-full h-[52px] bg-[#234745] hover:bg-[#1a3533] active:scale-[0.98] transition-all !text-white rounded-[50px] font-black text-[16px] flex items-center justify-center shadow-md cursor-pointer"
                  style={{ fontFamily: "'EnglishDigits', 'Bahij Janna', sans-serif" }}
                >
                  <span className="!text-white text-white font-bold text-[16px]">
                    {isEn ? 'Continue Shopping' : 'مواصلة التسوق'}
                  </span>
                </Link>
              </div>

              {/* Tamara Promo Box */}
              <div className="bg-[#FBF9F4] rounded-[16px] p-5 border border-[#F2E8D5] flex flex-col items-center text-center shadow-sm relative mt-4">
                <div className="px-5 py-1 rounded-[10px] mb-3 inline-block" style={{ background: 'linear-gradient(90deg, #F9C3A3 0%, #D4A5E4 50%, #9BC4E5 100%)' }}>
                  <span className="text-[#1a1a1a] font-black text-[18px] tracking-tight font-en leading-none block pt-0.5">tamara</span>
                </div>
                <h4 className="text-[15px] font-black text-[#1a1a1a] leading-tight mb-2" style={{ fontFamily: "'EnglishDigits', 'Bahij Janna', sans-serif" }}>
                  {isEn ? 'Split it into 4 interest-free payments' : 'قسّطها على 4 دفعات بدون فوائد'}
                </h4>
                <div className="w-full flex justify-end mt-1">
                  <p className="text-[11px] font-bold text-gray-500">
                    {isEn ? 'with Tamara' : 'مع تمارا'}
                  </p>
                </div>
              </div>

              {/* Footer Features */}
              <div className="flex items-center justify-between mt-6 border-t border-gray-200 pt-6 px-2 pb-6">
                <div className="flex flex-col items-center">
                  <span className="text-[13px] font-bold text-[#9FB7AE]" style={{ fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}>{isEn ? 'Guaranteed Quality' : 'جودة مضمونة'}</span>
                </div>
                <div className="flex flex-col items-center">
                  <span className="text-[13px] font-bold text-[#9FB7AE]" style={{ fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}>{isEn ? 'Fast Delivery' : 'توصيل سريع'}</span>
                </div>
                <div className="flex flex-col items-center">
                  <span className="text-[13px] font-bold text-[#9FB7AE]" style={{ fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}>{isEn ? 'Secure Payment' : 'دفع آمن ومضمون'}</span>
                </div>
              </div>
            </div>
          </div>
        </>
      )}

      {layout === 'aside' && (
        <div className="space-y-2 mb-4 px-1">
          <div className="flex justify-between items-center text-[14px]">
            {/** Tied to `subtotalHasTax` for the same reason as the page above. */}
            <dt className="text-gray-400 font-medium">
              {subtotalHasTax
                ? (isEn ? 'Subtotal (Including VAT)' : 'المجموع الفرعي (شامل الضريبة)')
                : (isEn ? 'Subtotal' : 'المجموع الفرعي')}
            </dt>
            <dd className="text-[#234745] font-bold font-en">
              {/**
                * The corrected figure, not `cart.cost.subtotalAmount`.
                *
                * That raw field belongs to the cart Shopify last confirmed, so
                * for the second or so of a round trip it still holds the old
                * quantity. The Total below it is `calculatedTotal`, which
                * follows the quantity immediately -- so lowering a quantity
                * left this drawer showing a subtotal and a total that
                * disagreed, 131 against 262, until something else nudged the
                * cart. Alarming, and it reads as a pricing fault rather than
                * the refresh one it is.
                *
                * `subtotalBeforeDiscounts` is what the cart page shows, and
                * what `calculatedTotal` is itself derived from -- so both
                * lines here now come from one number and cannot drift apart.
                */}
              <Price
                data={{amount: subtotalBeforeDiscounts.toString(), currencyCode}}
                isEn={isEn}
                size="xs"
              />
            </dd>
          </div>

          {/**
            * The discounts, which this drawer used to leave out entirely.
            *
            * `calculatedTotal` below subtracts them, but no row said so — a
            * 7.00 subtotal and a 25.00 delivery sat above a 31.30 total, which
            * does not add up on the face of it. The shopper had just applied a
            * code and was shown a summary that gave no sign it had worked; the
            * only way to see the 0.70 was to leave the drawer for the cart
            * page, which does show these rows.
            *
            * Same three rows, same order, same conditions as the page summary
            * — the two are different sizes, not different arithmetic. Keep
            * them in step: a discount that renders in one and not the other is
            * this bug again.
            */}
          {otherDiscountDisplay > 0 && (
            <div className="flex justify-between items-center text-[14px]">
              <dt className="text-green-600 font-medium">{isEn ? 'Discount' : 'الخصم'}</dt>
              <dd className="text-green-600 font-bold font-en flex items-center gap-1 flex-row-reverse">
                <SaudiRiyalSymbol className="h-3.5 w-auto" />
                <span>-{otherDiscountDisplay.toFixed(2)}</span>
              </dd>
            </div>
          )}

          {loyaltyDiscountDisplay > 0 && (
            <div className="flex justify-between items-center text-[14px]">
              <dt className="text-green-600 font-medium">{isEn ? 'Loyalty Discount' : 'خصم نقاط الولاء'}</dt>
              <dd className="text-green-600 font-bold font-en flex items-center gap-1 flex-row-reverse">
                <SaudiRiyalSymbol className="h-3.5 w-auto" />
                <span>-{loyaltyDiscountDisplay.toFixed(2)}</span>
              </dd>
            </div>
          )}

          {storeCreditDiscountDisplay > 0 && (
            <div className="flex justify-between items-center text-[14px]">
              <dt className="text-green-600 font-medium">{isEn ? 'Store Credit' : 'رصيد المحفظة'}</dt>
              <dd className="text-green-600 font-bold font-en flex items-center gap-1 flex-row-reverse">
                <SaudiRiyalSymbol className="h-3.5 w-auto" />
                <span>-{storeCreditDiscountDisplay.toFixed(2)}</span>
              </dd>
            </div>
          )}

          {!isPickup && !isDigitalOnlyCart && cartRequiresShipping && (
            <div className="flex justify-between items-center text-[14px]">
              <dt className="text-gray-400 font-medium">{isEn ? 'Delivery' : 'التوصيل'}</dt>
              <dd className="text-[#234745] font-bold font-en">
                {isFreeDelivery ? (
                  <span className="text-green-600 uppercase text-[10px]">{isEn ? 'Free' : 'مجاني'}</span>
                ) : (
                  <Price data={{ amount: deliveryFee.toString(), currencyCode }} isEn={isEn} size="xs" />
                )}
              </dd>
            </div>
          )}

          {hasTax && (
            <div className="flex justify-between items-center text-[14px]">
              {/** A breakdown figure, not a charge -- see the note on the page
                *  summary above. The inclusion is stated on Subtotal. */}
              <dt className="text-gray-400 font-medium">{isEn ? 'VAT (15%)' : 'ضريبة القيمة المضافة (15٪)'}</dt>
              <dd className="text-[#234745] font-bold font-en flex items-center gap-1 flex-row-reverse">
                <SaudiRiyalSymbol className="h-3.5 w-auto" />
                <span>{calculatedTax.toFixed(2)}</span>
              </dd>
            </div>
          )}

          <div className="pt-2 border-t border-[#f8f5f2] flex justify-between items-center">
            <dt className="text-[15px] font-black text-[#234745]">{isEn ? 'Total' : 'الإجمالي'}</dt>
            <dd className="text-[16px] font-black text-[#234745] font-en">
              <Price data={{ amount: calculatedTotal.toString(), currencyCode }} isEn={isEn} size="sm" />
            </dd>
          </div>
        </div>
      )}

      {layout === 'aside' ? (
        <ViewCartAction isEn={isEn} />
      ) : null}
    </div>
  );
}



// ─── NEW: TIME SLOT PICKER ──────────────────────────────────────────────────
function parseHourString(hourStr: string): number {
  if (!hourStr) return 9; // Default fallback

  const clean = String(hourStr).toUpperCase().trim();
  const isPm = clean.includes('PM') || clean.includes('م');
  const isAm = clean.includes('AM') || clean.includes('ص');

  /**
   * Take the HOUR from an `HH:MM` (or `HH:MM:SS`) string, never the digits run.
   *
   * The store's metafields are 24-hour with seconds — `"23:00:00"`, `"00:45:00"`
   * — but the branch dashboard writes 12-hour, `"11:00 PM"`. The old code did
   * `parseInt(clean.replace(/\D/g,''))`, i.e. `parseInt("1100")` = 1100, so the
   * `isPm && num < 12` correction never fired and "11:00 PM" was read as 11 AM;
   * a "4:00 PM" second shift started at 4 in the morning. Matching the hour
   * field explicitly handles both formats, and the seconds are simply ignored.
   */
  const m = clean.match(/(\d{1,2})\s*:\s*(\d{2})/);
  let h: number;
  if (m) {
    h = parseInt(m[1], 10);
  } else {
    const n = parseInt(clean.replace(/[^\d]/g, ''), 10);
    h = isNaN(n) ? 9 : n;
  }
  if (isNaN(h)) return 9;

  if (isPm && h < 12) h += 12;
  if (isAm && h === 12) h = 0;
  return h % 24;
}

/**
 * A CLOSING time as an hour, rounding «end of day» up.
 *
 * Branches that close at midnight store it as `23:59:00`. `parseHourString`
 * keeps only the hour, so they were read as closing at 23:00: the last
 * slot offered was 10–11 PM, and after 10 PM the shopper saw «no times left»
 * while the branch was still open. A close at :59 means the end of that hour,
 * so it becomes the next one (23:59 → 24). Every other close is read as
 * before -- 23:30 still ends the day at 23:00, so no slot runs past closing.
 */
function parseCloseHour(hourStr: string): number {
  const h = parseHourString(hourStr);
  const m = String(hourStr || '').match(/\d{1,2}\s*:\s*(\d{2})/);
  return m && parseInt(m[1], 10) >= 59 ? h + 1 : h;
}

/**
 * The start hour of a slot label, whatever locale it is written in.
 *
 * A slot is stored as its formatted label — «2:00 م - 3:00 م» or
 * "2:00 PM - 3:00 PM" — and the two never string-match across locales. Reducing
 * a label to its start hour (14 for either) gives a stable key for comparing a
 * stored slot against a freshly generated list, used by both the gate and the
 * dropdown.
 */
function slotStartHour(label: string): number {
  return parseHourString(String(label).split(/[-–]/)[0] || '');
}

function formatHour(h: number, isEn: boolean): string {
  const startNormalized = h % 24;
  const endNormalized = (h + 1) % 24;

  const startPeriod = startNormalized >= 12 ? (isEn ? 'PM' : 'م') : (isEn ? 'AM' : 'ص');
  const endPeriod = endNormalized >= 12 ? (isEn ? 'PM' : 'م') : (isEn ? 'AM' : 'ص');

  let startDisplay = startNormalized % 12;
  if (startDisplay === 0) startDisplay = 12;

  let endDisplay = endNormalized % 12;
  if (endDisplay === 0) endDisplay = 12;

  return `${startDisplay}:00 ${startPeriod} - ${endDisplay}:00 ${endPeriod}`;
}

function generateDynamicSlots(branch: any, isEn: boolean, fulfillmentType: string = 'delivery', targetDateStr?: string): string[] {
  /**
   * Case-insensitive: the cart attribute is written `'Delivery'` while this
   * compared against lowercase `'delivery'`, so `isDelivery` was ALWAYS false.
   * Every delivery order therefore used the branch's shop hours and the pickup
   * lead time instead of its delivery window — e.g. Abha delivers 13:00–22:30
   * but was offered slots from 09:00, so a customer could book a delivery two
   * hours before the branch delivers.
   */
  const isDelivery = String(fulfillmentType).toLowerCase() === 'delivery';

  // Helper to extract a metafield's value
  const getMeta = (key: string) => {
    if (!branch) return undefined;
    if (branch[key]?.value) return branch[key].value;
    if (typeof branch[key] === 'string') return branch[key];
    const meta = branch.metafields?.find((m: any) => m?.key === key);
    return meta?.value;
  };

  // Helper to parse lead time in hours from location delivery_time metafield
  const getLeadTimeHours = (): number => {
    if (!branch) return 1;
    const val = getMeta('delivery_time') || getMeta('delivery_lead_time') || getMeta('preparation_time');
    if (!val) return 1;
    const clean = String(val).toLowerCase().replace(/[٠-٩]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 1632));
    const num = parseFloat(clean.replace(/[^\d.]/g, ''));
    if (isNaN(num)) return 1;
    if (num >= 15) return Math.ceil(num / 60); // e.g., 60 mins -> 1 hour, 90 mins -> 2 hours
    return Math.max(1, Math.ceil(num));
  };

  // Determine the weekday of the TARGET date (not always today)
  // so future dates use the correct day-specific working hours
  const targetDateObj = targetDateStr ? new Date(targetDateStr + 'T12:00:00') : new Date();
  /**
   * Full weekday name, because that is how the day-specific metafields are
   * keyed — `sunday_working_hours_from`, not `sun_…`. This asked for the short
   * name, so a branch with different hours on a given day never matched and
   * silently used its generic hours. `weekday:'long'` → "Sunday" → "sunday".
   */
  const riyadhDateStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Riyadh',
    weekday: 'long'
  }).format(targetDateObj);

  // Determine Shift 1 Open/Close keys
  let fromKey = 'working_hours_from';
  let toKey = 'working_hours_to';
  let fromKey2 = 'working_hours_from_shift2';
  let toKey2 = 'working_hours_to_shift2';

  if (isDelivery) {
    // If delivery hours exist, we use them. Otherwise we fall back to working_hours.
    // `delivery_time_*` is what every branch actually stores. This asked for
    // `delivery_hours_*`, which exists on no location, so the branch delivery
    // window was never found here and the generic fallback always won.
    const hasDeliveryHrs = getMeta('delivery_time_from');
    if (hasDeliveryHrs) {
      fromKey = 'delivery_time_from';
      toKey = 'delivery_time_to';
      fromKey2 = 'delivery_hours_from_shift2';
      toKey2 = 'delivery_hours_to_shift2';
    }
  }

  // Handle day-specific keys based on the TARGET date's weekday
  let dayFromKey = fromKey;
  let dayToKey = toKey;
  const lowerDay = riyadhDateStr.toLowerCase(); // 'sun', 'mon', etc.

  if (isDelivery) {
    const hasDayDelivery = getMeta(`${lowerDay}_delivery_hours_from`);
    if (hasDayDelivery) {
      dayFromKey = `${lowerDay}_delivery_hours_from`;
      dayToKey = `${lowerDay}_delivery_hours_to`;
    } else {
      const hasDayWorking = getMeta(`${lowerDay}_working_hours_from`);
      if (hasDayWorking) {
        dayFromKey = `${lowerDay}_working_hours_from`;
        dayToKey = `${lowerDay}_working_hours_to`;
      }
    }
  } else {
    const hasDayWorking = getMeta(`${lowerDay}_working_hours_from`);
    if (hasDayWorking) {
      dayFromKey = `${lowerDay}_working_hours_from`;
      dayToKey = `${lowerDay}_working_hours_to`;
    }
  }

  const fromStr = getMeta(dayFromKey) || getMeta(fromKey) || '10:00';
  const toStr = getMeta(dayToKey) || getMeta(toKey) || '22:00';
  const fromStr2 = getMeta(fromKey2);
  const toStr2 = getMeta(toKey2);

  const startHour1 = parseHourString(fromStr);
  const endHour1 = parseCloseHour(toStr);
  const startHour2 = fromStr2 ? parseHourString(fromStr2) : null;
  const endHour2 = toStr2 ? parseCloseHour(toStr2) : null;

  // Check if targetDateStr is Riyadh "today"
  const todayStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Riyadh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date()); // e.g. "07/14/2026"

  let isToday = true;
  if (targetDateStr) {
    const parts = targetDateStr.split('-'); // "YYYY-MM-DD"
    if (parts.length === 3) {
      const formattedTarget = `${parts[1]}/${parts[2]}/${parts[0]}`;
      isToday = formattedTarget === todayStr;
    }
  }

  // Get current hour in Riyadh time & calculated lead time from location metafield
  const riyadhHourStr = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Riyadh',
    hour: 'numeric',
    hour12: false
  }).format(new Date());
  const currentRiyadhHour = parseInt(riyadhHourStr) || 0;
  const leadTimeHours = isDelivery ? getLeadTimeHours() : 1;

  const slots: string[] = [];

  const addSlotsForWindow = (start: number, endRaw: number) => {
    /**
     * A close time at or before the open time means the branch closes after
     * midnight — Abhor is 09:00–00:45. Treated literally the loop was
     * `for (h = 9; h < 0)`, which produced NO slots at all, so a branch open
     * past midnight could not be ordered from. Rolling the end past 24 lets
     * the window span midnight; `formatHour` already wraps `h % 24`, so hour 24
     * shows as 12 AM, 25 as 1 AM.
     */
    const end = endRaw <= start ? endRaw + 24 : endRaw;

    /**
     * `h < end`, not `h <= end`: a slot is labelled "h:00 – (h+1):00", so the
     * last slot must START at end-1 and finish exactly at close. The inclusive
     * bound added one slot past closing — a 22:00 close offered a "10 PM–11 PM"
     * slot.
     */
    for (let h = start; h < end; h += 1) {
      const label = formatHour(h, isEn);

      if (isToday) {
        // Hide hours already past, plus the branch's preparation lead time.
        if (h >= currentRiyadhHour + leadTimeHours) {
          if (!slots.includes(label)) slots.push(label);
        }
      } else {
        // A future date: every open hour is available.
        if (!slots.includes(label)) slots.push(label);
      }
    }
  };

  addSlotsForWindow(startHour1, endHour1);

  if (startHour2 !== null && endHour2 !== null) {
    addSlotsForWindow(startHour2, endHour2);
  }

  /**
   * No third step, deliberately.
   *
   * When the branch's hours for today had all passed, this used to re-add
   * the same window as "tomorrow" — but the labels are bare hours and the
   * cart's date attribute still said today. A branch closing at 1pm,
   * viewed at 2pm, therefore offered 10:00 AM - 1:00 PM *today*: times
   * that had already been and gone.
   *
   * An empty list is the honest answer. The caller shows "no times left
   * for this date" and the shopper picks another day, which then computes
   * that day's real hours.
   */
  return slots;
}

function CartTimeSlot({ isEn, cart, currentBranch, hasError }: { isEn: boolean, cart: any, currentBranch: any, hasError?: boolean }) {
  const cartRoute = isEn ? '/en/cart' : '/cart';
  const timeSlot = cart?.attributes?.find((a: any) => a.key === 'Time Slot')?.value || '';
  const fulfillmentType = cart?.attributes?.find((a: any) => a.key === 'Fulfillment Type')?.value || 'delivery';

  // Dynamically calculate time slots based on the fulfilling branch's active hours.
  // The date matters: without it every list was computed against today, so a
  // future date got today's remaining hours instead of that day's own.
  const selectedDateForSlots =
    cart?.attributes?.find((a: any) => a.key === 'delivery_date')?.value || '';
  const dynamicTimeSlots = generateDynamicSlots(
    currentBranch,
    isEn,
    fulfillmentType,
    selectedDateForSlots || undefined,
  );

  // Check if branch has an active promo free delivery interval
  const generalPromoInfo = checkBranchFreeDeliveryInterval(currentBranch);
  const hasPromoHours = !!(generalPromoInfo.promoStart12h && generalPromoInfo.promoEnd12h);

  return (
    <div className="flex flex-col gap-2">
      <label className="text-[13px] font-bold text-[#234745] px-1">
        {isEn ? 'Preferred Delivery Time' : 'وقت التوصيل المفضل'}
      </label>
      <CartForm route={cartRoute} action={'AttributesUpdate' as any}>
        <input type="hidden" name="attributes[0][key]" value="Time Slot" />
        <div className="relative">
          <select
            name="attributes[0][value]"
            key={timeSlot}
            defaultValue={timeSlot}
            onChange={(e) => {
              if (e.target.form) e.target.form.requestSubmit();
            }}
            className="w-full bg-[#fcfaf8] border border-[#f0ece8] rounded-xl px-4 py-3 text-[14px] text-[#234745] font-medium appearance-none focus:outline-none focus:border-[#d4a06a] focus:ring-1 focus:ring-[#d4a06a] transition-all cursor-pointer"
          >
            <option value="">{isEn ? 'Select preferred delivery time' : 'اختر وقت التوصيل المفضل'}</option>
            {dynamicTimeSlots.map((slot: string, idx: number) => {
              const slotPromo = checkBranchFreeDeliveryInterval(currentBranch, slot);
              const isFreeSlot = slotPromo.isPromoFreeDelivery;
              const displayLabel = isFreeSlot
                ? `⚡ ${localizeTimeSlot(slot, isEn)} (${isEn ? 'Free Delivery' : 'توصيل مجاني'})`
                : slot;
              return (
                <option key={idx} value={slot}>
                  {displayLabel}
                </option>
              );
            })}
          </select>
          <div className="absolute top-1/2 -translate-y-1/2 rtl:left-4 ltr:right-4 pointer-events-none text-[#d4a06a]">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="6 9 12 15 18 9"></polyline></svg>
          </div>
        </div>
      </CartForm>

      {hasPromoHours && (
        <p className="text-[11px] font-bold text-emerald-700 bg-emerald-50/70 border border-emerald-200/70 px-3 py-1.5 rounded-lg text-start flex items-center gap-1.5">
          <span>⚡</span>
          <span>
            {isEn
              ? `Choose delivery between ${generalPromoInfo.promoStart12h} - ${generalPromoInfo.promoEnd12h} for FREE delivery!`
              : `اختر التوصيل بين ${generalPromoInfo.promoStart12h} - ${generalPromoInfo.promoEnd12h} للحصول على توصيل مجاني!`}
          </span>
        </p>
      )}
    </div>
  );
}

// ─── NEW: ORDER NOTES ───────────────────────────────────────────────────────
function CartOrderNotes({ isEn, cart }: { isEn: boolean; cart: any }) {
  const cartRoute = isEn ? '/en/cart' : '/cart';
  const note = cart?.note || '';
  return (
    <div className="flex flex-col gap-2">
      <label className="text-[13px] font-bold text-[#234745] px-1">{isEn ? 'Order Notes' : 'ملاحظات الطلب'}</label>
      <CartForm route={cartRoute} action={'NoteUpdate' as any}>
        <textarea
          name="note"
          defaultValue={note}
          placeholder={isEn ? "Write a note (e.g. Happy Birthday)" : "اكتب ملاحظة (مثال: عيد ميلاد سعيد)"}
          rows={2}
          onBlur={(e) => {
            if (e.target.form) e.target.form.requestSubmit();
          }}
          className="w-full bg-[#fcfaf8] border border-[#f0ece8] rounded-xl px-4 py-3 text-[14px] text-[#234745] placeholder-gray-400 focus:outline-none focus:border-[#d4a06a] focus:ring-1 focus:ring-[#d4a06a] transition-all resize-none"
        />
      </CartForm>
    </div>
  );
}

function CartCheckoutActions({
  checkoutUrl,
  discountCodes,
  isEn,
  disabled,
  validationError,
  branchErrorText,
  totalAmount,
  currencyCode,
  isPickup,
  cart,
}: {
  checkoutUrl?: string;
  discountCodes?: any[];
  isEn: boolean;
  disabled?: boolean;
  validationError?: React.ReactNode | null;
  branchErrorText?: string | null;
  totalAmount: number;
  currencyCode: string;
  isPickup?: boolean;
  cart?: any;
}) {
  /**
   * «إتمام الطلب» is a real form POST to /checkout/initiate, which takes a
   * few seconds (address, customer, delivery quote) before redirecting to
   * Shopify checkout. The site's logo loader only covers in-app navigation,
   * so the shopper saw nothing but the browser's tab spinner and tapped
   * again — each tap re-running the whole handover on the same cart.
   *
   * Now the first tap locks the button and puts the Saadeddin loader over
   * the page until the browser leaves it. Every outcome of that route is a
   * full page load (checkout, back to the cart, or sign-in), which clears
   * it. Coming back with the Back button restores the page from cache with
   * the loader still up, so `pageshow` takes it down; a request that never
   * answers releases the button after 45 seconds.
   */
  const [submitting, setSubmitting] = useState(false);
  useEffect(() => {
    const reset = (e: PageTransitionEvent) => {
      if (e.persisted) setSubmitting(false);
    };
    window.addEventListener('pageshow', reset);
    return () => window.removeEventListener('pageshow', reset);
  }, []);
  useEffect(() => {
    if (!submitting) return;
    const t = setTimeout(() => setSubmitting(false), 45000);
    return () => clearTimeout(t);
  }, [submitting]);

  const fireBeginCheckout = () => {
    try {
      if (typeof window === 'undefined') return;
      sessionStorage.setItem('checkout_in_progress', 'true');
      sessionStorage.setItem('saadeddin_checkout_initiated', 'true');
      const consent = localStorage.getItem('saadeddin_cookie_consent');
      if (consent !== 'accepted') return;
      const w = window as any;
      w.dataLayer = w.dataLayer || [];
      const lines = cart?.lines?.nodes || [];
      const items = lines.map((line: any, i: number) => ({
        item_id: line.merchandise?.sku || line.merchandise?.id?.split('/').pop() || '',
        item_name: line.merchandise?.product?.title || '',
        item_variant: line.merchandise?.title !== 'Default Title' ? line.merchandise?.title : undefined,
        price: parseFloat(line.merchandise?.price?.amount || '0'),
        quantity: line.quantity || 1,
        index: i,
        currency: currencyCode,
      }));
      w.dataLayer.push({ ecommerce: null });
      w.dataLayer.push({
        event: 'begin_checkout',
        ecommerce: {
          currency: currencyCode,
          value: totalAmount,
          coupon: discountCodes?.[0]?.code || undefined,
          items,
        },
      });
    } catch (e) {
      // fail silently
    }
  };

  return (
    <>
      <div className="flex flex-col gap-2 w-full">
        <form
          action={isEn ? "/en/checkout/initiate" : "/checkout/initiate"}
          method="post"
          className="w-full"
          onSubmit={(e) => {
            // One handover per tap: a second tap while the first is on its way is ignored.
            if (submitting || disabled) {
              e.preventDefault();
              return;
            }
            fireBeginCheckout();
            setSubmitting(true);
          }}
        >
          <button
            type="submit"
            disabled={disabled}
            aria-disabled={submitting || undefined}
            className={`w-full h-[52px] ${disabled ? 'bg-[#e8e4e1] cursor-not-allowed text-[#888]' : 'bg-[#234745] hover:bg-[#1A3533] active:scale-[0.98] text-white'} font-bold text-[16px] rounded-[50px] flex items-center justify-center transition-all`}
            style={{ color: disabled ? '#888' : '#FFFFFF', fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}
          >
            {isEn ? 'Complete Order' : 'إتمام الطلب'}
          </button>
        </form>

        {submitting && (
          <div
            role="status"
            aria-live="polite"
            className="fixed inset-0 z-[70] flex flex-col items-center justify-center gap-4 bg-[#FEF8EB]/60 backdrop-blur-[4px]"
          >
            <BrandLoaderTile size={96} />
            <span
              className="text-[#234745] text-[15px] font-bold"
              style={{ fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}
            >
              {isEn ? 'Preparing your order…' : 'جارٍ تجهيز طلبك…'}
            </span>
          </div>
        )}

        {disabled && (
          <>
            {branchErrorText && (
              <button
                type="button"
                onClick={() => {
                  if (typeof window !== 'undefined') {
                    window.dispatchEvent(new CustomEvent('openDeliveryModal'));
                  }
                }}
                className="w-full text-red-500 text-[13px] font-bold text-center px-4 py-2.5 bg-red-50 hover:bg-red-100 active:scale-[0.98] transition-all rounded-xl border border-red-200 flex items-center justify-center gap-2 cursor-pointer shadow-sm group"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="shrink-0"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>
                <span className="group-hover:underline">{branchErrorText}</span>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="shrink-0 ltr:rotate-180 transition-transform group-hover:translate-x-[-2px]"><path d="M15 18l-6-6 6-6"/></svg>
              </button>
            )}

            {validationError && (
              <div
                role="alert"
                className="flex items-start gap-2.5 px-4 py-3 rounded-xl bg-[#FFF6F4] border border-[#F3D3CC] text-[#A63D2B] text-[13px] font-medium leading-relaxed text-start"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="shrink-0 mt-[2px]" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>
                <span>{validationError}</span>
              </div>
            )}
          </>
        )}
      </div>
    </>
  );
}




/**
 * The one way a points-redemption failure is shown.
 *
 * This message is rendered from two places — under the quick-redeem button and
 * under the custom-amount form — and they were styled separately, so restyling
 * one left the other shouting in bold centred red. Whichever of the two the
 * shopper happened to trigger decided which design they saw.
 *
 * Normal weight, start-aligned (so Arabic sits against the same edge as every
 * other line in the panel), and the muted red used by the checkout validation
 * notice: this is a "try again shortly", not a hard failure.
 */
/**
 * What is still owed on the merchandise, in SAR — the ceiling for a redemption.
 *
 * Both redemption widgets used to cap themselves at
 * `cart.cost.subtotalAmount`, which is the total BEFORE order-level discounts.
 * On a 100 SAR cart carrying a 40 SAR promo the shopper owes 60, but the
 * wallet offered 100 SAR and the points widget offered 10,000 points — and
 * since the server applies whatever it is handed without a cap of its own,
 * the shopper really did spend 100 SAR of credit to settle a 60 SAR bill. The
 * difference is not refunded; it is simply gone.
 *
 * Subtracting the allocations Shopify has actually granted gives the real
 * remaining balance. It also composes: a redemption already on the cart is
 * itself an allocation, so applying store credit first correctly lowers the
 * ceiling the points widget then offers, and neither can overshoot the other.
 *
 * SHIPPING_LINE allocations are excluded for the same reason the discount row
 * excludes them — delivery is priced separately and is not what these
 * redemptions discount. The parent's `totalDiscount` skips them too; the two
 * must agree or the cart's own arithmetic stops adding up.
 */
function amountStillPayable(cart: any): number {
  // Gift cards excluded: neither points nor wallet credit may buy one. The
  // cart action runs the same arithmetic, see lib/redeemable.ts.
  return redeemableAmount(cart);
}

function PointsRedemptionError({message}: {message?: string | null}) {
  if (!message) return null;
  return (
    <div
      role="alert"
      className="mt-2 flex items-start gap-3 rounded-2xl border border-[#F1D5CE] bg-[#FFF7F5] px-4 py-3.5"
    >
      <span
        aria-hidden
        className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#FBE3DD] text-[#B2452F]"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="12" cy="12" r="9" />
          <line x1="12" y1="7.5" x2="12" y2="12.5" />
          <circle cx="12" cy="16" r="0.6" fill="currentColor" />
        </svg>
      </span>
      <p className="text-[13px] font-light leading-relaxed text-start text-[#8A3B2B]">
        {message}
      </p>
    </div>
  );
}

// ─── NEW: LOYALTY POINTS REDEMPTION ─────────────────────────────────────────
function LoyaltyRedemptionUI({ isEn, cart }: { isEn: boolean, cart: any }) {
  const cartRoute = isEn ? '/en/cart' : '/cart';
  const rootData = useRouteLoaderData('root') as any;
  const appliedPointsStr = cart?.attributes?.find((a: any) => a.key === 'loyalty_points')?.value;
  const initialPoints = parseInt(appliedPointsStr) || 0;

  const [pointsToRedeem, setPointsToRedeem] = useState<number>(initialPoints);
  const [availablePoints, setAvailablePoints] = useState<number | null>(null);
  /** The lookup answered with a failure, as opposed to not having answered yet. */
  const [pointsUnavailable, setPointsUnavailable] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const fetcher = useFetcher<any>();

  const [customerInfo, setCustomerInfo] = useState<{ phone?: string, email?: string }>({});

  useEffect(() => {
    if (rootData?.customer) {
      Promise.resolve(rootData.customer).then((res: any) => {
        const cust = res?.customer;
        if (cust) {
          setCustomerInfo({
            phone: cust.phone,
            email: cust.email,
          });
        }
      }).catch(() => { });
    }
  }, [rootData?.customer]);

  // Sync state after fetcher finishes
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data) {
      if (fetcher.data.error) {
        setErrorMsg(fetcher.data.error);
      } else if (fetcher.data.success) {
        setErrorMsg(null);
      }
    }
  }, [fetcher.state, fetcher.data]);

  // Extract phone number or email
  let phone = rootData?.loginOtpPhone || cart?.buyerIdentity?.phone || cart?.buyerIdentity?.customer?.phone || customerInfo.phone;
  const email = cart?.buyerIdentity?.email || cart?.buyerIdentity?.customer?.email || customerInfo.email;
  const customerId = customerInfo.id || cart?.buyerIdentity?.customer?.id;
  if (!phone && email && email.includes('@saadeddin.dev')) {
    phone = email.split('@')[0];
  }

  const customerIdentifier = phone || email || customerId;

  /**
   * Set when the cart action refunded the points after a line change. The
   * balance is read again then — and whenever the applied points change
   * (redeem, remove) — or the badge keeps showing the old balance.
   */
  const loyaltyReset = cart?.attributes?.some(
    (a: any) => a?.key === '_loyalty_reset' && a?.value === '1',
  );

  useEffect(() => {
    const q = new URLSearchParams();
    if (phone) q.set('phone', phone);
    if (email) q.set('email', email);
    if (customerId) q.set('customerId', customerId);
    q.set('t', String(Date.now()));

    /**
     * Three outcomes, not two: a balance, no balance, or no answer.
     *
     * Every failure here used to end in the same place — `availablePoints`
     * left at `null` by a silent `if`, or by `.catch(() => {})`, which
     * swallowed network errors, 401s, 503s and malformed bodies alike. The
     * widget below then rendered `null` and `0` with the same sentence, so a
     * customer holding 1,560 points read «لا توجد لديك نقاط ولاء حالياً» and
     * there was nothing on the page, or in the browser console, saying
     * otherwise. That is why this keeps coming back and why it never looks
     * like the same bug twice.
     *
     * `pointsUnavailable` separates "we asked and the answer is none" from
     * "we could not find out", and the console line names which failure it
     * was, so the next occurrence identifies itself.
     */
    /*
      Only the latest lookup may write. This effect re-runs as the identity
      fills in (phone first, then the customer record), so two requests are
      normally in flight; when the earlier one failed and landed LAST it set
      `pointsUnavailable` on top of a balance the later one had already
      loaded — «1,560 نقطة متاحة» beside «تعذّر تحميل نقاط الولاء».
    */
    let stale = false;
    setPointsUnavailable(false);
    fetch(`/api/loyalty-points?${q.toString()}`)
      .then(async (res) => {
        const data = await res.json().catch(() => null);
        if (stale) return;
        if (res.ok && data?.success && typeof data?.data?.points === 'number') {
          setAvailablePoints(data.data.points);
          setPointsUnavailable(false);
          return;
        }
        console.warn(
          '[Loyalty] Points lookup did not return a balance:',
          res.status,
          data?.error || 'unrecognised response',
        );
        setAvailablePoints(null);
        setPointsUnavailable(true);
      })
      .catch((err) => {
        if (stale) return;
        console.warn('[Loyalty] Points lookup failed:', err?.message || err);
        setAvailablePoints(null);
        setPointsUnavailable(true);
      });
    return () => {
      stale = true;
    };
  }, [customerIdentifier, phone, email, customerId, loyaltyReset, initialPoints]);

  if (!customerIdentifier) {
    return (
      <section className="flex flex-col gap-3 mt-4 pt-4 border-t border-dashed border-[#f0ece8]">
        <div className="flex items-center gap-2 text-[#234745] mb-1">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>
          <span className="font-bold text-[14px]">
            {isEn ? 'Redeem Points' : 'استبدال النقاط'}
          </span>
        </div>
        <div className="bg-[#fcfaf8] border border-[#f0ece8] rounded-xl p-5 text-center flex flex-col items-center gap-3">
          <p className="text-[13px] text-gray-600 font-medium leading-relaxed max-w-[280px]">
            {isEn
              ? 'Log in to view and redeem your loyalty points.'
              : 'سجل الدخول لعرض واستبدال نقاط الولاء الخاصة بك.'}
          </p>
          <Link
            to={
              isEn
                ? '/en/account/login?redirectTo=%2Fen%2Fcart'
                : '/account/login?redirectTo=%2Fcart'
            }
            className="inline-flex items-center justify-center bg-[#234745] hover:bg-[#163529] !text-white font-bold px-6 py-2.5 rounded-full text-[13px] transition-all shadow-sm active:scale-95 mt-1"
            style={{ color: '#FFFFFF', fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}
          >
            {isEn ? 'Log In' : 'تسجيل الدخول'}
          </Link>
        </div>

      </section>
    );
  }

  const pointsToCurrencyRatio = 0.01;
  /**
   * The button used to submit the raw balance, which SDLP then refused: 1560
   * is not a multiple of 100. The step and the minimum both live in
   * loyalty-tiers.ts so every screen and both server routes agree on them —
   * see the note there for why the step exists and when it goes away.
   *
   * Capped by what is still OWED, not by the pre-discount subtotal. The cap
   * used to read `cart.cost.subtotalAmount`, so a cart already carrying a
   * promo code offered points against money the shopper no longer had to pay
   * — and they were spent. See amountStillPayable.
   */
  const redeemablePoints = floorToRedeemablePoints(
    Math.min(availablePoints ?? 0, amountStillPayable(cart) * 100),
  );
  const isApplied = initialPoints > 0;
  const appliedDiscountSAR = (initialPoints * pointsToCurrencyRatio).toFixed(2);

  return (
    <section className="flex flex-col gap-3 mt-4 pt-4 border-t border-dashed border-[#f0ece8]">
      <div className="flex items-center justify-between mb-1">
        <div className="flex items-center gap-2 text-[#234745]">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>
          <span className="font-bold text-[14px]">
            {isEn ? 'Redeem Points' : 'استبدال النقاط'}
          </span>
        </div>
        {availablePoints !== null && (
          <span className="text-[12px] font-bold text-[#234745] bg-emerald-50 px-3 py-1 rounded-[16px] border border-emerald-100 flex items-center gap-1">
            <span className="text-emerald-700 font-en font-black">
              {availablePoints.toLocaleString('en-US', {maximumFractionDigits: 1})}
            </span>
            <span className="text-emerald-600">{isEn ? 'pts available' : 'نقطة متاحة'}</span>
          </span>
        )}
      </div>

      {errorMsg && (
        <p className="text-red-500 text-[12px] font-bold mb-1">{errorMsg}</p>
      )}

      {/*
        Set by the cart action when a line change left the redeemed points
        worth more than the cart could use; it refunded them to the balance
        and cancelled the code rather than let checkout quietly use less.
      */}
      {!isApplied &&
        cart?.attributes?.some(
          (a: any) => a?.key === '_loyalty_reset' && a?.value === '1',
        ) && (
          <div
            role="status"
            className="flex items-start gap-3 rounded-2xl border border-[#EADFC8] bg-[#FDF9F0] px-4 py-3.5"
          >
            <span
              aria-hidden
              className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#F5E9CF] text-[#9A6B12]"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="9" />
                <line x1="12" y1="8" x2="12" y2="12.5" />
                <circle cx="12" cy="16" r="0.6" fill="currentColor" />
              </svg>
            </span>
            <p className="text-[13px] font-light leading-relaxed text-start text-[#6B5320]">
              {isEn
                ? 'Your cart total changed, so the points redemption was cancelled and your points were returned to your balance. Redeem them again for the new total.'
                : 'تغيّرت قيمة السلة، فأُلغي استبدال النقاط وأُعيدت نقاطك إلى رصيدك. استبدلها مجدداً على الإجمالي الجديد.'}
            </p>
          </div>
        )}

      {/* Applied Discount State */}
      {isApplied ? (
        <div className="border border-emerald-300 bg-emerald-50/50 rounded-xl p-4 flex flex-col gap-2">
          <div className="flex justify-between items-center text-[13px]">
            <span className="font-bold text-emerald-900">
              {isEn ? `Applied ${initialPoints} Points Discount` : `خصم نقاط الولاء المُطبق: ${initialPoints} نقطة`}
            </span>
            <span className="font-bold text-emerald-700 font-en">
              -{appliedDiscountSAR} SAR
            </span>
          </div>
          <CartForm
            route={cartRoute}
            action="LoyaltyUpdate"
            inputs={{ points: '0', intent: 'remove' }}
            className="w-full mt-1"
          >
            {(fetcher: any) => (
              <div className="w-full flex flex-col gap-1">
                <button
                  type="submit"
                  disabled={fetcher.state !== 'idle'}
                  className="w-full text-center py-2 bg-[#e74c3c] hover:bg-[#c0392b] text-white rounded-lg text-[12px] font-bold transition-all shadow-sm"
                >
                  {fetcher.state !== 'idle' ? (isEn ? 'Removing...' : 'جاري الإزالة...') : (isEn ? 'Remove Loyalty Discount' : 'إزالة الخصم')}
                </button>
                {/* Removing refunds the points first; if that fails the discount stays. */}
                <PointsRedemptionError message={fetcher.state === 'idle' ? fetcher.data?.error : null} />
              </div>
            )}
          </CartForm>
        </div>
      ) : (
        /* Redeem Points Widget */
        <div className="border border-[#f0ece8] bg-[#fcfaf8] rounded-xl p-4 flex flex-col gap-3">
          {pointsUnavailable || availablePoints === null ? (
            /**
             * Unknown, and said as unknown.
             *
             * This branch used to be folded in with `availablePoints === 0`
             * and claim the customer had none. It never had the standing to
             * say that: the balance had not been established, which is a
             * different fact and, for someone with points, a false one.
             */
            <p className="text-[12px] text-gray-500 text-center py-2 font-medium">
              {isEn
                ? 'Could not load your loyalty points. Please try again shortly.'
                : 'تعذّر تحميل نقاط الولاء. يرجى المحاولة مرة أخرى بعد قليل.'}
            </p>
          ) : availablePoints === 0 ? (
            <p className="text-[12px] text-gray-500 text-center py-2 font-medium">
              {isEn ? 'You currently have 0 loyalty points.' : 'لا توجد لديك نقاط ولاء حالياً.'}
            </p>
          ) : redeemablePoints < MIN_REDEEMABLE_POINTS ? (
            /**
             * Holding points but none of them redeemable right now: either
             * fewer than 100 in the balance, or a cart too small to absorb
             * 1 SAR of discount. Say which, instead of showing a button that
             * can only fail.
             */
            <p className="text-[12px] text-gray-500 text-center py-2 font-medium">
              {Math.floor(availablePoints) < MIN_REDEEMABLE_POINTS
                ? (isEn
                    ? 'You need at least 100 points to redeem.'
                    : 'تحتاج إلى 100 نقطة على الأقل للاستبدال.')
                : amountStillPayable(cart) < 1 && cartHasGiftCard(cart)
                  ? (isEn
                      ? 'Loyalty Points cannot be used to purchase Gift Cards.'
                      : 'لا يمكن استخدام نقاط الولاء لشراء بطاقات الهدايا.')
                  : (isEn
                      ? 'Your cart total is too small to redeem points yet.'
                      : 'قيمة السلة غير كافية لاستبدال النقاط حالياً.')}
            </p>
          ) : (
            <>
              <div className="flex items-center justify-between text-[12px] font-medium text-gray-700">
                <span>{isEn ? '100 Points = 1 SAR Discount' : '100 نقطة = 1 ر.س خصم'}</span>
                <span className="text-[#234745] font-bold">
                  {isEn ? `Max: ${(redeemablePoints * 0.01).toFixed(2)} SAR` : `أقصى خصم: ${(redeemablePoints * 0.01).toFixed(2)} ر.س`}
                </span>
              </div>

              {/* Quick Redeem Button for All Available Points */}
              <CartForm
                route={cartRoute}
                action="LoyaltyUpdate"
                inputs={{ points: String(redeemablePoints), intent: 'apply' }}
                className="w-full"
              >
                {(fetcher: any) => {
                  const actionError = fetcher.data?.error;
                  const discountSAR = (redeemablePoints * 0.01).toFixed(2);
                  return (
                    <div className="w-full flex flex-col gap-1">
                      <button
                        type="submit"
                        disabled={fetcher.state !== 'idle' || redeemablePoints < MIN_REDEEMABLE_POINTS}
                        /**
                          * Fired on the click rather than on the response,
                          * because the redemption's own success is a cart
                          * revalidation with no distinct moment to hook. The
                          * event is best-effort and cannot block the submit.
                          */
                        onClick={() =>
                          trackLoyaltyRedeem({
                            points: redeemablePoints,
                            value: parseFloat(discountSAR),
                            currency: 'SAR',
                          })
                        }
                        className="w-full py-2.5 bg-[#234745] hover:bg-[#142e22] text-white rounded-lg text-[13px] font-bold transition-all shadow-sm flex items-center justify-center gap-2"
                      >
                        <span>⭐</span>
                        <span>
                          {fetcher.state !== 'idle'
                            ? (isEn ? 'Redeeming...' : 'جاري الاستبدال...')
                            : (isEn
                                ? `Redeem ${redeemablePoints.toLocaleString('en-US')} Points (-${discountSAR} SAR)`
                                : `استبدال ${redeemablePoints.toLocaleString('en-US')} نقطة (خصم ${discountSAR} ر.س)`)}
                        </span>
                      </button>
                      <PointsRedemptionError message={actionError} />
                    </div>
                  );
                }}
              </CartForm>

              {/* Custom Points Input (if availablePoints >= 100) */}
              {redeemablePoints >= MIN_REDEEMABLE_POINTS && (
                <div className="pt-2 border-t border-[#f0ece8]">
                  <p className="text-[11px] text-gray-500 mb-1.5 font-medium">
                    {isEn ? 'Or enter custom amount of points to use:' : 'أو أدخل عدد نقاط مخصص لاستخدامه:'}
                  </p>
                  <CustomPointsForm
                    availablePoints={redeemablePoints}
                    isEn={isEn}
                  />
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}

function CustomPointsForm({ availablePoints, isEn }: { availablePoints: number; isEn: boolean }) {
  const cartRoute = isEn ? '/en/cart' : '/cart';
  const [val, setVal] = useState<string>('');
  const numVal = parseInt(val) || 0;
  const discountVal = (numVal * 0.01).toFixed(2);
  /**
   * `step` on a number input is a spinner hint, not a constraint — a typed
   * 150 submits happily and comes back rejected by SDLP. Checked here so the
   * button explains itself instead.
   */
  const isOnStep = POINT_REDEEM_STEP <= 1 || numVal % POINT_REDEEM_STEP === 0;
  const isValid =
    numVal >= MIN_REDEEMABLE_POINTS && numVal <= availablePoints && isOnStep;

  return (
    <div className="flex flex-col gap-1.5 w-full">
      <CartForm
        route={cartRoute}
        action="LoyaltyUpdate"
        inputs={{ points: String(numVal), intent: 'apply' }}
        className="flex gap-2 items-center w-full"
      >
        {(fetcher: any) => {
          const actionError = fetcher.data?.error;
          return (
            <div className="w-full flex flex-col gap-1.5">
              <div className="flex gap-2 items-center w-full">
                <div className="relative flex-1">
                  <input
                    type="number"
                    min={MIN_REDEEMABLE_POINTS}
                    max={availablePoints}
                    step={POINT_REDEEM_STEP}
                    value={val}
                    onChange={(e) => setVal(e.target.value)}
                    placeholder={isEn ? "Enter points (e.g. 500)" : "أدخل عدد النقاط (مثال: 500)"}
                    className="w-full px-3.5 py-2.5 text-[13px] font-bold rounded-lg border border-gray-200 focus:border-[#234745] focus:outline-none text-start bg-white"
                  />
                </div>
                <button
                  type="submit"
                  disabled={!isValid || fetcher.state !== 'idle'}
                  className="px-5 py-2.5 bg-[#234745] hover:bg-[#142e22] text-white rounded-lg text-[13px] font-bold disabled:opacity-40 transition-all shrink-0 shadow-sm"
                >
                  {fetcher.state !== 'idle' ? (isEn ? 'Applying...' : 'تطبيق...') : (isEn ? 'Apply' : 'تطبيق')}
                </button>
              </div>
              <PointsRedemptionError message={actionError} />
            </div>
          );
        }}
      </CartForm>

      {numVal > 0 && (
        <div className={`text-[11px] font-bold flex items-center gap-1 px-1 ${isValid ? 'text-emerald-700' : 'text-red-500'}`}>
          {isValid ? (
            <span>
              {/*
                No minus: the line already says "discount".

                "Equivalent discount: -6.00 SAR" states the deduction twice,
                once in the label and once in the sign — and a leading "-"
                inside Arabic text is bidi-reordered, so it does not reliably
                sit where the reader expects. The rule across this panel is
                that a deduction is signalled ONCE: by the word where there is
                one, by the sign where there is not (the quick-redeem button's
                bare "(-77.00 SAR)" keeps its minus for that reason).
              */}
              {isEn ? `Equivalent discount: ${discountVal} SAR` : `قيمة الخصم المستحقة: ${discountVal} ر.س`}
            </span>
          ) : numVal < MIN_REDEEMABLE_POINTS ? (
            <span>
              {isEn
                ? `Minimum ${MIN_REDEEMABLE_POINTS} points required`
                : `الحد الأدنى ${MIN_REDEEMABLE_POINTS} نقطة`}
            </span>
          ) : numVal > availablePoints ? (
            <span>
              {isEn
                ? `Maximum ${availablePoints.toLocaleString('en-US')} points available`
                : `لديك ${availablePoints.toLocaleString('en-US')} نقطة كحد أقصى`}
            </span>
          ) : (
            <span>
              {isEn
                ? `Points must be entered in multiples of ${POINT_REDEEM_STEP}`
                : `يجب أن يكون عدد النقاط من مضاعفات ${POINT_REDEEM_STEP}`}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

// ─── STORE CREDIT / WALLET REDEMPTION ─────────────────────────────────────────
function StoreCreditRedemptionUI({ isEn, cart }: { isEn: boolean; cart: any }) {
  const rootData = useRouteLoaderData('root') as any;
  const appliedCreditStr = cart?.attributes?.find((a: any) => a.key === 'store_credit_amount')?.value;
  const initialCredit = parseFloat(appliedCreditStr || '0') || 0;

  const [amountToUse, setAmountToUse] = useState<string>(initialCredit > 0 ? initialCredit.toString() : '');
  const [availableBalance, setAvailableBalance] = useState<number | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const fetcher = useFetcher<any>();

  const [customerInfo, setCustomerInfo] = useState<{ phone?: string; email?: string }>({});

  useEffect(() => {
    if (rootData?.customer) {
      Promise.resolve(rootData.customer).then((res: any) => {
        const cust = res?.customer;
        if (cust) {
          setCustomerInfo({
            phone: cust.phone,
            email: cust.email,
          });
        }
      }).catch(() => { });
    }
  }, [rootData?.customer]);

  useEffect(() => {
    if (fetcher.state === 'idle' && fetcher.data) {
      if (fetcher.data.error) {
        setErrorMsg(fetcher.data.error);
      } else if (fetcher.data.success || fetcher.data.cart) {
        setErrorMsg(null);
      }
    }
  }, [fetcher.state, fetcher.data]);

  let phone = rootData?.loginOtpPhone || cart?.buyerIdentity?.phone || cart?.buyerIdentity?.customer?.phone || customerInfo.phone;
  const email = cart?.buyerIdentity?.email || cart?.buyerIdentity?.customer?.email || customerInfo.email;
  if (!phone && email && email.includes('@saadeddin.dev')) {
    phone = email.split('@')[0];
  }

  useEffect(() => {
    const cleanPhone = (phone || '').replace(/\s+/g, '');
    const query = cleanPhone ? `phone=${encodeURIComponent(cleanPhone)}&` : '';
    fetch(`/api/wallet-balance?${query}t=${Date.now()}`)
      .then((res) => res.json())
      .then((data) => {
        if (data?.success && data?.balance !== undefined) {
          setAvailableBalance(data.balance);
        }
      })
      .catch(() => { });
  }, [phone, rootData?.customer]);

  if (!phone && availableBalance === null) {
    return null;
  }

  const isApplied = initialCredit > 0;
  /**
   * Capped by what is still owed, not by the pre-discount subtotal — otherwise
   * «استخدم الحد الأقصى» on a discounted cart spends wallet balance against
   * money the shopper does not owe, and the excess is not returned.
   * See amountStillPayable.
   */
  const maxApplicable = availableBalance
    ? Math.min(availableBalance, amountStillPayable(cart))
    : 0;

  const handleUseMax = () => {
    if (maxApplicable > 0) {
      setAmountToUse(maxApplicable.toFixed(2));
      setErrorMsg(null);
    }
  };

  return (
    <section className="flex flex-col gap-3 mt-4 pt-4 border-t border-dashed border-[#f0ece8]">
      <div className="flex items-center justify-between mb-1">
        <div className="flex items-center gap-2 text-[#234745]">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="2" y="4" width="20" height="16" rx="2"></rect><line x1="2" y1="10" x2="22" y2="10"></line></svg>
          <span className="font-bold text-[14px]">
            {isEn ? 'Use Store Credit (Wallet)' : 'استخدام رصيد المحفظة'}
          </span>
        </div>
        {availableBalance !== null && (
          <span className="text-[12px] font-bold text-[#234745] bg-[#EBF3F1] px-2.5 py-1 rounded-full border border-[#234745]/10">
            {isEn ? 'Balance:' : 'الرصيد:'} {availableBalance.toFixed(2)} {isEn ? 'SAR' : 'ر.س'}
          </span>
        )}
      </div>

      {/*
        Set by the cart action when a line change left the applied credit
        larger than the cart could use; it cancelled the credit rather than
        let checkout silently use less than the order said.
      */}
      {!isApplied &&
        cart?.attributes?.some(
          (a: any) => a?.key === '_wallet_credit_reset' && a?.value === '1',
        ) && (
          <div
            role="status"
            className="flex items-start gap-3 rounded-2xl border border-[#EADFC8] bg-[#FDF9F0] px-4 py-3.5"
          >
            <span
              aria-hidden
              className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#F5E9CF] text-[#9A6B12]"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="9" />
                <line x1="12" y1="8" x2="12" y2="12.5" />
                <circle cx="12" cy="16" r="0.6" fill="currentColor" />
              </svg>
            </span>
            <p className="text-[13px] font-light leading-relaxed text-[#6B5320]">
              {isEn
                ? 'Your cart total changed, so the wallet credit was removed. Apply it again for the new total.'
                : 'تغيّرت قيمة السلة، فأُلغي رصيد المحفظة المطبّق. طبّقه مجدداً على الإجمالي الجديد.'}
            </p>
          </div>
        )}

      {isApplied ? (
        <div className="bg-[#EBF3F1] border border-[#234745]/20 rounded-xl p-3.5 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-base">💳</span>
            <div>
              <span className="font-bold text-[13px] text-[#234745] block">
                {isEn ? 'Store Credit Applied' : 'تم تطبيق رصيد المحفظة'}
              </span>
              <span className="text-[11px] text-[#234745]/80 font-medium">
                -{initialCredit.toFixed(2)} {isEn ? 'SAR' : 'ر.س'}
              </span>
            </div>
          </div>
          <CartForm
            route={isEn ? '/en/cart' : '/cart'}
            action="StoreCreditUpdate"
            inputs={{ intent: 'remove' }}
          >
            {(fetcher: any) => (
              <button
                type="submit"
                disabled={fetcher.state !== 'idle'}
                className="text-[12px] font-bold text-red-600 hover:text-red-700 bg-white hover:bg-red-50 px-3 py-1.5 rounded-lg border border-red-200 transition-colors disabled:opacity-50"
              >
                {fetcher.state !== 'idle' ? (isEn ? 'Removing...' : 'جاري الإلغاء...') : (isEn ? 'Remove' : 'إلغاء')}
              </button>
            )}
          </CartForm>
        </div>
      ) : availableBalance !== null && availableBalance > 0 && maxApplicable <= 0 && cartHasGiftCard(cart) ? (
        // Balance to spend, but nothing on the cart it may pay for.
        <p className="text-[12px] text-gray-500 font-medium px-1">
          {isEn
            ? 'Wallet/store credit cannot be used to purchase Gift Cards.'
            : 'لا يمكن استخدام رصيد المحفظة لشراء بطاقات الهدايا.'}
        </p>
      ) : availableBalance !== null && availableBalance > 0 ? (
        <CartForm
          route={isEn ? '/en/cart' : '/cart'}
          action="StoreCreditUpdate"
          inputs={{
            amount: String(amountToUse),
            intent: 'apply',
          }}
          className="flex flex-col gap-2"
        >
          {(fetcher: any) => {
            const actionError = fetcher.data?.error || errorMsg;
            return (
              <div className="flex flex-col gap-2">
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <input
                      type="number"
                      name="amount"
                      step="0.01"
                      min="0.01"
                      max={maxApplicable}
                      value={amountToUse}
                      onChange={(e) => {
                        setAmountToUse(e.target.value);
                        setErrorMsg(null);
                      }}
                      placeholder={isEn ? `Max ${maxApplicable.toFixed(2)} SAR` : `بحد أقصى ${maxApplicable.toFixed(2)} ر.س`}
                      className="w-full bg-white border border-[#EADFC9] rounded-xl px-3 py-2.5 text-sm font-medium text-[#234745] focus:outline-none focus:border-[#234745] transition-colors"
                    />
                    {maxApplicable > 0 && (
                      <button
                        type="button"
                        onClick={handleUseMax}
                        className="absolute end-2 top-1/2 -translate-y-1/2 text-[11px] font-bold text-[#234745] bg-[#EBF3F1] hover:bg-[#234745] hover:text-white px-2 py-1 rounded transition-colors"
                      >
                        {isEn ? 'MAX' : 'الكل'}
                      </button>
                    )}
                  </div>
                  <button
                    type="submit"
                    /**
                     * Checked against the CEILING, not the balance.
                     *
                     * The input carries `max={maxApplicable}`, but that only
                     * styles the field — React does not enforce it and a typed
                     * value still submits. This guard read `availableBalance`,
                     * so a shopper with 500 in the wallet could type 100
                     * against a cart owing 60 and spend the difference.
                     */
                    disabled={fetcher.state !== 'idle' || !amountToUse || parseFloat(amountToUse) <= 0 || parseFloat(amountToUse) > maxApplicable}
                    className="bg-[#234745] hover:bg-[#1a3533] text-white font-bold px-4 py-2.5 rounded-xl text-xs uppercase tracking-wider transition-all disabled:opacity-50 shrink-0"
                  >
                    {fetcher.state !== 'idle' ? (isEn ? 'Applying...' : 'جاري التطبيق...') : (isEn ? 'Apply' : 'تطبيق')}
                  </button>
                </div>
                {actionError && (
                  <p className="text-[12px] text-red-600 font-medium px-1 mt-0.5">{actionError}</p>
                )}
              </div>
            );
          }}
        </CartForm>
      ) : availableBalance !== null && availableBalance <= 0 ? (
        <p className="text-[12px] text-gray-500 font-medium px-1">
          {isEn ? 'You currently have 0.00 SAR store credit.' : 'لا يوجد لديك رصيد محفظة حالياً.'}
        </p>
      ) : null}
    </section>
  );
}

function ViewCartAction({ isEn }: { isEn: boolean }) {
  const { close } = useAside();

  return (
    <div className="mt-2 px-2 mb-2">
      <Link
        to={isEn ? '/en/cart' : '/cart'}
        onClick={close}
        prefetch="intent"
        className="w-full bg-[#234745] hover:bg-[#003840] text-white font-bold py-4 px-8 rounded-[32px] flex items-center justify-between transition-all group shadow-xl"
      >
        <span className="text-[16px] text-white">{isEn ? 'View Cart' : 'عرض السلة'}</span>
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" className={`transition-transform ${isEn ? 'rotate-180 group-hover:translate-x-1' : 'group-hover:-translate-x-1'}`}>
          <line x1="21" y1="12" x2="3" y2="12"></line>
          <polyline points="10 5 3 12 10 19"></polyline>
        </svg>
      </Link>
    </div>
  );
}

function CartDiscounts({
  discountCodes,
  cart,
  discountsHeadingId,
  discountCodeInputId,
  isEn,
  invalidActiveDiscount,
  branchName,
  isBranchPromoFreeDelivery = false,
  isThresholdMet = false,
  isPickup = false,
}: {
  discountCodes?: CartApiQueryFragment['discountCodes'];
  cart?: any;
  discountsHeadingId: string;
  discountCodeInputId: string;
  isEn: boolean;
  invalidActiveDiscount?: string;
  branchName?: string;
  isBranchPromoFreeDelivery?: boolean;
  isThresholdMet?: boolean;
  isPickup?: boolean;
}) {
  const [showInput, setShowInput] = useState(false);

  /**
   * The promo badge is for TYPED promo codes only.
   *
   * Loyalty (`LOYAL-`/`LOYALTY-`) and store credit (`CREDIT-`) are system codes:
   * they have their own rows and their own remove controls, which clear the
   * matching `loyalty_points` / `store_credit_amount` attribute when they go.
   * They used to be lumped into this list, so the promo badge showed
   * «LOYAL-… · تم تطبيق الكود» and — worse — its ✕ submitted an empty code list
   * that wiped every code including loyalty, while the loyalty attribute stayed
   * behind and got re-charged at checkout.
   *
   * `allApplicableCodes` keeps the full picture (so an automatic-discount badge
   * is only shown when there is genuinely no code at all); `codes` is the
   * promo-only subset the badge and its remove button act on; `retainedCodes`
   * is what a promo removal must leave on the cart — every system code stays.
   */
  const isSystemDiscountCode = (code?: string) => {
    const u = (code || '').toUpperCase();
    return u.startsWith('LOYAL-') || u.startsWith('LOYALTY-') || u.startsWith('CREDIT-');
  };

  const allApplicableCodes: string[] =
    discountCodes?.filter((d) => d.applicable)?.map(({code}) => code) || [];

  const codes: string[] = allApplicableCodes.filter(
    (code) =>
      !isSystemDiscountCode(code) &&
      (!isPickup || code?.toLowerCase() !== 'freeshipping'),
  );

  // Everything that must survive removing the promo: system codes, plus a
  // server-managed freeshipping the user did not type.
  const retainedCodes: string[] = allApplicableCodes.filter(
    (code) => isSystemDiscountCode(code) || code?.toLowerCase() === 'freeshipping',
  );

  const hasLineAllocations = cart?.lines?.nodes?.some((line: any) => line?.discountAllocations?.length > 0);
  const hasCartAllocations = cart?.discountAllocations?.length > 0;
  const hasAllocations = hasLineAllocations || hasCartAllocations;
  const hasAutomaticDiscount = hasAllocations && allApplicableCodes.length === 0;

  const isEmployeeDiscountActive =
    codes.some(c => c.toUpperCase().includes('EMPLOYEE') || c.toUpperCase().startsWith('EMP') || c.toUpperCase() === 'EMPLOYEE25');

  /**
   * Codes that are on the cart and giving nothing.
   *
   * Every discount on this store is non-combinable — `combinesWith` is false
   * for order, product AND shipping on every one of them — so a coupon beside
   * loyalty points is not two discounts. Shopify honours whichever went on
   * last and marks the other `applicable: false`.
   *
   * Nothing said so. Every list on this panel is built from
   * `discountCodes.filter(d => d.applicable)`, so a code that stopped applying
   * stopped being drawn, and the shopper watched a discount evaporate with no
   * explanation. `invalidActiveDiscount` could not cover it either: it is
   * computed from the applicable list, so it is structurally blind to exactly
   * this case.
   *
   * That silence is why one defect arrived as three separate reports.
   */
  const blockedCodes: string[] =
    discountCodes
      ?.filter((d) => !d.applicable && !isSystemDiscountCode(d.code))
      ?.map(({code}) => code) || [];

  /** What is winning, so the message can name it rather than just apologise. */
  const activeSystemDiscount = (discountCodes || []).find(
    (d) => d.applicable && isSystemDiscountCode(d.code),
  );
  const blockedBy = activeSystemDiscount
    ? (activeSystemDiscount.code || '').toUpperCase().startsWith('CREDIT-')
      ? (isEn ? 'your store credit' : 'رصيد المتجر')
      : (isEn ? 'your points discount' : 'خصم النقاط')
    : codes[0]
      ? (isEn ? `the code ${codes[0]}` : `كود ${codes[0]}`)
      : null;

  /**
   * No discount reduces a gift card — promo codes, loyalty points and store
   * credit alike. Shopify enforces it: every discount targets the
   * Discountable collection, which holds every product except gift cards
   * (see discount-scope.server.ts). This only has to say so.
   *
   * Two cases, and the old copy was wrong for one of them:
   *
   *   gift cards only  Shopify marks the code `applicable: false`, so it
   *                    lands in `blockedCodes` above — whose message blamed
   *                    COMBINING. Nothing was being combined. The real reason
   *                    replaces it.
   *   mixed cart       the code applies, to everything but the gift card,
   *                    silently. The note tells the shopper why the discount
   *                    is smaller than they expected.
   */
  const hasGiftCardLine = (cart?.lines?.nodes || []).some((line: any) =>
    isNonShippableLine(line),
  );
  const giftCardsOnly = hasGiftCardLine && cartIsDigitalOnly(cart);
  /*
    One sentence for all three rules — coupons, points and wallet credit are
    all kept off gift cards (Discountable collection for codes,
    lib/redeemable.ts for the points and wallet ceilings).
  */
  const giftCardNote = isEn
    ? 'Coupons, loyalty points and wallet credit cannot be used to purchase Gift Cards.'
    : 'لا يمكن استخدام الكوبونات أو نقاط الولاء أو رصيد المحفظة لشراء بطاقات الهدايا.';

  return (
    <div aria-label={isEn ? "Discounts" : "الخصومات"} className="w-full relative space-y-2">
      {/*
        Say it out loud when a code has stopped applying. The acceptance was
        «either both apply, or a clear message explains they cannot be
        combined» — both cannot, because Shopify refuses to combine them, so
        this is the message.
      */}
      {blockedCodes.length > 0 && (
        <div className="flex flex-col gap-1 bg-amber-50 border border-amber-200 rounded-xl px-4 py-3 text-amber-900 shadow-sm mb-2">
          <div className="flex items-center gap-2 font-bold text-[13px]">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="shrink-0">
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            <span>
              {isEn
                ? `${blockedCodes.join(', ')} is not being applied`
                : `${blockedCodes.join('، ')} غير مطبَّق حالياً`}
            </span>
          </div>
          <p className="text-[12px] m-0 opacity-90">
            {giftCardsOnly
              ? giftCardNote
              : blockedBy
              ? isEn
                ? `It cannot be combined with ${blockedBy}. Remove one to use the other.`
                : `لا يمكن دمجه مع ${blockedBy}. أزل أحدهما لاستخدام الآخر.`
              : isEn
                ? 'It cannot be combined with the discount already on your cart.'
                : 'لا يمكن دمجه مع الخصم المطبَّق على سلتك.'}
          </p>
        </div>
      )}

      {hasGiftCardLine && !(giftCardsOnly && blockedCodes.length > 0) && (
        <p className="flex items-center gap-2.5 !mt-0 !mb-3 rounded-xl border border-[#EFE3CF] bg-[#FBF6EE] px-3 py-2.5 text-[12px] leading-relaxed text-[#7A5C33]">
          <span className="w-7 h-7 rounded-full bg-white border border-[#EFE3CF] flex items-center justify-center shrink-0" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#A67E4E" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="8" width="18" height="4" rx="1" />
              <path d="M12 8v13" />
              <path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7" />
              <path d="M7.5 8a2.5 2.5 0 0 1 0-5C9.5 3 12 8 12 8s2.5-5 4.5-5a2.5 2.5 0 0 1 0 5" />
            </svg>
          </span>
          <span>{giftCardNote}</span>
        </p>
      )}

      {/* Promo Free Delivery Active Badge */}
      {isBranchPromoFreeDelivery && (
        <div className="flex items-center justify-between bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-3 text-emerald-800 shadow-sm mb-2">
          <div className="flex items-center gap-2 text-emerald-700">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path><line x1="7" y1="7" x2="7.01" y2="7"></line></svg>
            <div>
              <span className="font-bold text-[14px] leading-tight block text-emerald-900">
                ⚡ {isEn ? 'Promo Free Delivery' : 'توصيل مجاني للفترة المحددة'}
              </span>
              <span className="text-[11px] font-medium text-emerald-700 block mt-0.5">
                {isEn ? 'Free shipping discount active for selected time slot' : 'خصم الشحن المجاني مفعّل للفترة المحددة'}
              </span>
            </div>
          </div>
        </div>
      )}
      {/* Employee Discount Active Badge & Anti-Stacking Lock */}
      {isEmployeeDiscountActive ? (
        <div className="flex items-center justify-between bg-green-50 border border-green-200 rounded-xl px-4 py-3 text-green-800 shadow-sm">
          <div className="flex items-center gap-3">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="text-green-700 shrink-0">
              <path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path>
              <line x1="7" y1="7" x2="7.01" y2="7"></line>
            </svg>
            <div>
              <span className="font-bold text-[14px] leading-tight block text-green-900">
                {isEn ? 'Employee Discount (25%)' : 'خصم الموظفين (25%)'}
              </span>
              <span className="text-[11px] font-medium text-green-700 block mt-0.5">
                {codes[0] || 'EMPLOYEE25'} • {isEn ? 'Applied to your cart' : 'تم التطبيق على سلتك'}
              </span>
            </div>
          </div>
        </div>
      ) : (
        <>
          <dl hidden={!codes.length}>
            <div>
              <dt id={discountsHeadingId} className="sr-only">Discounts</dt>
              <UpdateDiscountForm discountCodes={retainedCodes}>
                {(fetcher: any) => {
                  const isRemoving = fetcher.state !== 'idle';
                  const isInvalid = !!invalidActiveDiscount;
                  return (
                    <div className="flex flex-col gap-2">
                      <div className={`flex items-center justify-between border rounded-xl px-4 py-3 transition-opacity ${
                        isInvalid ? 'bg-red-50 border-red-300 text-red-800' : 'bg-green-50 border-green-200 text-green-700'
                      } ${isRemoving ? 'opacity-50' : 'opacity-100'}`}>
                        <div className="flex items-center gap-2">
                          {isInvalid ? (
                            <span className="text-base">⚠️</span>
                          ) : (
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path><line x1="7" y1="7" x2="7.01" y2="7"></line></svg>
                          )}
                          <div>
                            <span className="font-bold text-[14px] leading-none block">
                              {codes?.join(', ')}
                            </span>
                            <span className="text-[11px] font-medium opacity-80 block mt-0.5">
                              {isInvalid
                                ? (isEn ? `Not valid for ${branchName || 'selected branch'}` : `غير متاح لـ ${branchName || 'الفرع المختار'}`)
                                : (isEn ? 'Voucher applied' : 'تم تطبيق الكود')}
                            </span>
                          </div>
                        </div>
                        <button
                          type="submit"
                          aria-label={isEn ? "Remove discount" : "إزالة الخصم"}
                          disabled={isRemoving}
                          className={`${isInvalid ? 'text-red-600 hover:text-red-800' : 'text-green-600 hover:text-red-500'} transition-colors p-1`}
                        >
                          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
                        </button>
                      </div>
                    </div>
                  );
                }}
              </UpdateDiscountForm>
            </div>
          </dl>

          {/* Render Automatic Discounts */}
          {hasAutomaticDiscount && (
            <dl>
              <div className="flex items-center justify-between bg-green-50 border border-green-200 rounded-xl px-4 py-3 mb-2">
                <div className="flex items-center gap-2 text-green-700">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"></path><line x1="7" y1="7" x2="7.01" y2="7"></line></svg>
                  <div>
                    <span className="font-bold text-[14px] leading-none block">
                      {isEn ? 'Automatic Promotion' : 'خصم تلقائي'}
                    </span>
                    <span className="text-[11px] font-medium opacity-80 block mt-0.5">
                      {isEn ? 'Applied to your cart' : 'تم التطبيق على سلتك'}
                    </span>
                  </div>
                </div>
              </div>
            </dl>
          )}

          {/*
            No code field on a cart of gift cards: no coupon can apply to one,
            so the field could only ever reject what was typed. The note above
            says why. A code already on the cart still shows, so it can be
            removed.
          */}
          <div hidden={codes.length > 0 || giftCardsOnly}>
            <UpdateDiscountForm discountCodes={codes}>
              {(fetcher: any) => {
                const isLoading = fetcher.state !== 'idle';
                return (
                  <div className="flex flex-col gap-2 w-full">
                    <div className="flex w-full items-center justify-between border border-gray-300 rounded-xl overflow-hidden focus-within:border-[#234745] transition-colors p-1.5 h-[56px] relative bg-white">
                      <input
                        type="text"
                        name="discountCode"
                        defaultValue=""
                        placeholder={isEn ? "Discount code" : "كود الخصم"}
                        className="flex-1 bg-transparent px-4 py-2 text-[14px] text-[#234745] focus:outline-none placeholder-[#9FB7AE] font-bold w-full h-full"
                        style={{ fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}
                      />
                      <button
                        type="submit"
                        disabled={isLoading}
                        className="bg-[#234745] text-white px-6 h-full text-[14px] font-bold hover:bg-[#1A3533] transition-colors rounded-[8px] flex-shrink-0"
                        style={{ fontFamily: "'EnglishDigits', 'GE Dinar One', sans-serif" }}
                      >
                        {isLoading ? '...' : (isEn ? 'Apply' : 'تطبيق')}
                      </button>
                    </div>
                    {fetcher.data?.error && (
                      <div className="text-red-500 text-xs font-bold px-3 py-2 bg-red-50 border border-red-200 rounded-lg flex items-center gap-1.5 mt-1">
                        <span className="w-1.5 h-1.5 rounded-full bg-red-500 flex-shrink-0" />
                        <span>{fetcher.data.error}</span>
                      </div>
                    )}
                    {/*
                      Saved, not rejected. The code is on the cart and Shopify
                      will apply it once the cart qualifies, so it must not
                      wear the red of a mistyped code.
                    */}
                    {!fetcher.data?.error && fetcher.data?.notice && (
                      <div className="text-[#8a6d1f] text-xs font-bold px-3 py-2 bg-[#FEF8EB] border border-[#C5A96A]/50 rounded-lg flex items-center gap-1.5 mt-1">
                        <span className="w-1.5 h-1.5 rounded-full bg-[#C5A96A] flex-shrink-0" />
                        <span>{fetcher.data.notice}</span>
                      </div>
                    )}
                  </div>
                );
              }}
            </UpdateDiscountForm>
          </div>
        </>
      )}
    </div>
  );
}

function UpdateDiscountForm({
  discountCodes,
  children,
}: {
  discountCodes?: string[];
  children: React.ReactNode | ((fetcher: any) => React.ReactNode);
}) {
  const location = useLocation();
  const cartRoute = location.pathname.startsWith('/en') ? '/en/cart' : '/cart';
  return (
    <CartForm
      route={cartRoute}
      action={CartForm.ACTIONS.DiscountCodesUpdate}
      inputs={{
        discountCodes: discountCodes || [],
      }}
    >
      {(fetcher: any) => (
        typeof children === 'function' ? children(fetcher) : children
      )}
    </CartForm>
  );
}

function CartGiftCard({
  giftCardCodes,
  giftCardHeadingId,
  giftCardInputId,
  isEn,
}: {
  giftCardCodes?: CartApiQueryFragment['appliedGiftCards'];
  giftCardHeadingId: string;
  giftCardInputId: string;
  isEn: boolean;
}) {
  const appliedGiftCardCodes = useRef<string[]>([]);
  const giftCardCodeInput = useRef<HTMLInputElement>(null);
  const codes: string[] =
    giftCardCodes?.map(({ lastCharacters }) => lastCharacters) || [];

  function saveAppliedCode(code: string) {
    const formattedCode = code.replace(/\s/g, ''); // Remove spaces
    if (!appliedGiftCardCodes.current.includes(formattedCode)) {
      appliedGiftCardCodes.current.push(formattedCode);
    }
    giftCardCodeInput.current!.value = '';
  }

  function removeAppliedCode() {
    appliedGiftCardCodes.current = [];
  }

  return (
    <section aria-label={isEn ? "Gift card" : "بطاقة هدية"} className="flex flex-col gap-3">
      <dl hidden={!codes.length}>
        <div>
          <dt id={giftCardHeadingId} className="sr-only">Applied Gift Card</dt>
          <UpdateGiftCardForm>
            <div className="flex items-center justify-between bg-[#fcfaf8] border border-green-200 rounded-xl px-4 py-2">
              <div className="flex items-center gap-2 text-green-700">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="2" y="5" width="20" height="14" rx="2"></rect><line x1="2" y1="10" x2="22" y2="10"></line></svg>
                <code className="font-bold text-[13px]">**** {codes?.join(', **** ')}</code>
              </div>
              <button
                type="submit"
                onSubmit={() => removeAppliedCode()}
                aria-label={isEn ? "Remove gift card" : "إزالة بطاقة الهدية"}
                className="text-gray-400 hover:text-red-500 transition-colors p-1"
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
              </button>
            </div>
          </UpdateGiftCardForm>
        </div>
      </dl>

      <UpdateGiftCardForm
        giftCardCodes={appliedGiftCardCodes.current}
        saveAppliedCode={saveAppliedCode}
      >
        <div className="flex gap-2">
          <label htmlFor={giftCardInputId} className="sr-only">
            Gift card code
          </label>
          <input
            id={giftCardInputId}
            type="text"
            name="giftCardCode"
            placeholder={isEn ? "Gift card code" : "كود بطاقة الهدية"}
            ref={giftCardCodeInput}
            className="flex-1 bg-[#fcfaf8] border border-[#f0ece8] rounded-xl px-4 py-3 text-[14px] text-[#234745] placeholder-gray-400 focus:outline-none focus:border-[#d4a06a] focus:ring-1 focus:ring-[#d4a06a] transition-all"
          />
          <button
            type="submit"
            aria-label={isEn ? "Apply gift card" : "تطبيق بطاقة الهدية"}
            className="bg-[#f0ece8] text-[#234745] font-bold px-5 py-3 rounded-xl hover:bg-[#e8e4e1] transition-colors"
          >
            {isEn ? 'Apply' : 'تطبيق'}
          </button>
        </div>
      </UpdateGiftCardForm>
    </section>
  );
}

function UpdateGiftCardForm({
  giftCardCodes,
  saveAppliedCode,
  children,
}: {
  giftCardCodes?: string[];
  saveAppliedCode?: (code: string) => void;
  children: React.ReactNode;
}) {
  const location = useLocation();
  const cartRoute = location.pathname.startsWith('/en') ? '/en/cart' : '/cart';
  return (
    <CartForm
      route={cartRoute}
      action={CartForm.ACTIONS.GiftCardCodesUpdate}
      inputs={{
        giftCardCodes: giftCardCodes || [],
      }}
    >
      {(fetcher: any) => {
        const code = fetcher.formData?.get('giftCardCode');
        if (code) saveAppliedCode && saveAppliedCode(code as string);
        return children;
      }}
    </CartForm>
  );
}

const MONTHS_EN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTHS_EN_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_AR = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];

function CartCalendarPicker({
  isEn,
  cart,
  currentBranch,
  isPickup: propIsPickup,
  fulfillmentType: propFulfillmentType,
}: {
  isEn: boolean;
  cart: any;
  currentBranch: any;
  isPickup?: boolean;
  fulfillmentType?: string;
}) {
  const fetcher = useFetcher();
  const cartRoute = isEn ? '/en/cart' : '/cart';
  const selectedDate = cart?.attributes?.find((a: any) => a.key === 'delivery_date')?.value || '';
  const selectedTimeSlot = cart?.attributes?.find((a: any) => a.key === 'Time Slot')?.value || '';
  const attrFulfillmentType = cart?.attributes?.find((a: any) => a.key?.toLowerCase()?.trim() === 'fulfillment type')?.value;
  const fulfillmentType = propFulfillmentType || attrFulfillmentType || (typeof window !== 'undefined' && localStorage.getItem('saadeddin_fulfillment_type')) || 'delivery';
  const isPickup = typeof propIsPickup === 'boolean' ? propIsPickup : (fulfillmentType?.toLowerCase() === 'pickup');

  // Optimistic UI states — never overwrite while a fetch is in-flight
  const [localSelectedDate, setLocalSelectedDate] = useState(selectedDate);
  const [localTimeSlot, setLocalTimeSlot] = useState(selectedTimeSlot);

  // Only sync from cart when there's no pending fetch AND cart data actually changed
  const prevSelectedDate = useRef(selectedDate);
  const prevSelectedTimeSlot = useRef(selectedTimeSlot);
  useEffect(() => {
    // If cart data changed (e.g. after page reload or external update) and no fetch
    // is in-flight, pull the latest cart values into local state
    const dateChanged = prevSelectedDate.current !== selectedDate;
    const slotChanged = prevSelectedTimeSlot.current !== selectedTimeSlot;
    prevSelectedDate.current = selectedDate;
    prevSelectedTimeSlot.current = selectedTimeSlot;
    if (fetcher.state === 'idle' && (dateChanged || slotChanged)) {
      setLocalSelectedDate(selectedDate);
      setLocalTimeSlot(selectedTimeSlot);
    }
  }, [selectedDate, selectedTimeSlot, fetcher.state]);

  const preorderEarliest = cartPreorderEarliestDate(cart?.lines?.nodes || []);

  // 1. Calculate max prep days
  const maxPrepDays = cart?.lines?.nodes?.reduce((max: number, line: any) => {
    const tags = line.merchandise?.product?.tags || [];
    const prepTag = tags.find((t: string) => t.startsWith('prep-days-') || t.startsWith('prep-'));
    if (prepTag) {
      const days = parseInt(prepTag.replace(/\D/g, ''));
      if (!isNaN(days) && days > max) return days;
    }
    return max;
  }, 0) || 0;

  // 2. Track current displayed month
  const [displayedMonth, setDisplayedMonth] = useState(() => {
    const initial = selectedDate
      ? new Date(selectedDate + 'T12:00:00')
      : preorderEarliest
        ? new Date(preorderEarliest + 'T12:00:00')
        : new Date();
    return isNaN(initial.getTime()) ? new Date() : initial;
  });

  // 3. Helper to format date in YYYY-MM-DD
  const formatYYYYMMDD = (date: Date) => {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  };

  // 4. Generate calendar grid days
  const year = displayedMonth.getFullYear();
  const month = displayedMonth.getMonth();

  const firstDayIndex = new Date(year, month, 1).getDay();
  const totalDays = new Date(year, month + 1, 0).getDate();

  const prevMonthTotalDays = new Date(year, month, 0).getDate();

  const calendarDays: { date: Date; isCurrentMonth: boolean }[] = [];

  // Previous month fallback padding days
  for (let i = firstDayIndex - 1; i >= 0; i--) {
    calendarDays.push({
      date: new Date(year, month - 1, prevMonthTotalDays - i),
      isCurrentMonth: false,
    });
  }

  // Current month days
  for (let i = 1; i <= totalDays; i++) {
    calendarDays.push({
      date: new Date(year, month, i),
      isCurrentMonth: true,
    });
  }

  // Next month padding days to fill 42 cells grid
  const remainingCells = 42 - calendarDays.length;
  for (let i = 1; i <= remainingCells; i++) {
    calendarDays.push({
      date: new Date(year, month + 1, i),
      isCurrentMonth: false,
    });
  }

  // 5. Date validation checks
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  const maxFutureDate = new Date();
  maxFutureDate.setDate(today.getDate() + 30); // 30 days maximum booking limit

  const minAvailableDate = new Date();
  minAvailableDate.setDate(today.getDate() + maxPrepDays);
  minAvailableDate.setHours(0, 0, 0, 0);

  // Pre-orders: nothing before their earliest date, and the 30-day window
  // counts from that date instead of today (~/lib/preorder).
  if (preorderEarliest) {
    const pre = new Date(`${preorderEarliest}T00:00:00`);
    if (pre > minAvailableDate) minAvailableDate.setTime(pre.getTime());
    const preMax = new Date(pre.getTime());
    preMax.setDate(preMax.getDate() + 30);
    if (preMax > maxFutureDate) maxFutureDate.setTime(preMax.getTime());
  }

  // Check branch closed days
  const isBranchClosedOn = (date: Date) => {
    if (!currentBranch) return false;
    const openDays = currentBranch.workingDays;
    if (!openDays || !Array.isArray(openDays) || openDays.length === 0) return false;
    const weekday = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Riyadh',
      weekday: 'short'
    }).format(date);
    return !openDays.includes(weekday);
  };

  const isDateDisabled = (date: Date) => {
    // Clone to avoid mutating the calendarDays Date objects
    const d = new Date(date.getTime());
    d.setHours(0, 0, 0, 0);
    if (d < today) return true;
    if (d < minAvailableDate) return true;
    if (d > maxFutureDate) return true;
    if (isBranchClosedOn(d)) return true;
    return false;
  };

  // 6. Navigation
  const handlePrevMonth = () => {
    setDisplayedMonth(new Date(year, month - 1, 1));
  };

  const handleNextMonth = () => {
    setDisplayedMonth(new Date(year, month + 1, 1));
  };

  // 7. Time slot generation based on selected date
  const dynamicTimeSlots = localSelectedDate ? generateDynamicSlots(currentBranch, isEn, fulfillmentType, localSelectedDate) : [];

  /**
   * Same rule as the <select> below: a stored slot counts as offered when an
   * option matches it exactly OR by start hour. The old exact-string check
   * disagreed with the dropdown after a locale switch (Arabic label vs
   * English options) and flagged a slot the control was happily showing.
   *
   * Only judged once this branch's slots for the day are known — an empty
   * list means "not resolved yet", not "nothing fits".
   */
  const slotsKnown = dynamicTimeSlots.length > 0;
  const storedSlotIsOffered = (slot: string) =>
    dynamicTimeSlots.some(
      (s: string) => s === slot || slotStartHour(s) === slotStartHour(slot),
    );
  const isTimeSlotInvalid =
    !!localTimeSlot && slotsKnown && !storedSlotIsOffered(localTimeSlot);

  /**
   * A slot the current branch does not offer is cleared, not kept.
   *
   * Switching from a branch where the shopper picked 9–10 PM to one that closes
   * earlier left that slot on the cart: the dropdown showed nothing selected
   * (no option matched) while a red error insisted the "selected" time was
   * outside working hours — and checkout was blocked on a value the shopper
   * could neither see nor change. Drop it, tell them why, and let them pick
   * again. The date is kept; only the slot is invalid at the new branch.
   */
  const [droppedStaleSlot, setDroppedStaleSlot] = useState<string>('');

  /**
   * Every update this picker sends carries the date and slot the shopper is
   * LOOKING AT, on top of whatever else is on the cart.
   *
   * The merge base is `cart.attributes`, and that is the cart as the page last
   * loaded it. Picking a date and then a time in quick succession meant the
   * time request was assembled while the cart still held the previous date —
   * so it sent "25 Sep + 9:00 AM" over the "2 Oct" the shopper had just
   * chosen (a second submit on the same fetcher also cancels the first). The
   * cart saved the old date, the sync below pulled it back into the calendar,
   * and the selected day appeared to change on its own.
   *
   * Local state is the source of truth for these two keys; the cart copy is
   * never trusted for them.
   */
  const submitDateAndSlot = (date: string, slot: string) => {
    const formData = new FormData();
    formData.append('cartFormInput', JSON.stringify({
      action: 'AttributesUpdate',
      inputs: {
        attributes: mergeCartAttributes(cart?.attributes, [
          { key: 'delivery_date', value: date },
          { key: 'Time Slot', value: slot },
        ]),
      },
    }));
    fetcher.submit(formData, { method: 'POST', action: cartRoute });
  };

  useEffect(() => {
    if (!isTimeSlotInvalid || fetcher.state !== 'idle') return;
    setDroppedStaleSlot(localTimeSlot);
    setLocalTimeSlot('');
    submitDateAndSlot(localSelectedDate, '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTimeSlotInvalid, fetcher.state]);

  /**
   * A chosen day that can no longer be picked is cleared, not kept.
   *
   * A date picked yesterday stayed on the cart: the calendar showed it
   * selected but faded (a disabled day with the selected fill), the time slot
   * under it still read «5:00 م - 6:00 م», and checkout was refused for a
   * date in the past. Same for a day that stopped fitting later — the branch
   * is closed that weekday after a branch switch, or a new item needs more
   * preparation days. Drop date and slot, say why, let them pick again.
   */
  const [droppedPastDate, setDroppedPastDate] = useState<string>('');
  const selectedDateUnavailable = (() => {
    if (!localSelectedDate) return false;
    const d = new Date(localSelectedDate + 'T12:00:00');
    return !isNaN(d.getTime()) && isDateDisabled(d);
  })();
  useEffect(() => {
    if (!selectedDateUnavailable || fetcher.state !== 'idle') return;
    setDroppedPastDate(localSelectedDate);
    setLocalSelectedDate('');
    setLocalTimeSlot('');
    submitDateAndSlot('', '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDateUnavailable, fetcher.state]);

  const getBranchHoursStr = () => {
    if (!currentBranch) return '';
    const getMeta = (key: string) => {
      if (currentBranch[key]?.value) return currentBranch[key].value;
      if (typeof currentBranch[key] === 'string') return currentBranch[key];
      const meta = currentBranch.metafields?.find((m: any) => m?.key === key);
      return meta?.value;
    };

    const dateObj = localSelectedDate ? new Date(localSelectedDate + 'T12:00:00') : new Date();
    const weekday = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Riyadh',
      weekday: 'short'
    }).format(dateObj).toLowerCase();

    const dayFromKey = `${weekday}_working_hours_from`;
    const dayToKey = `${weekday}_working_hours_to`;

    const fromStr = getMeta(dayFromKey) || getMeta('working_hours_from') || '10:00';
    const toStr = getMeta(dayToKey) || getMeta('working_hours_to') || '22:00';

    const fromStr2 = getMeta('working_hours_from_shift2');
    const toStr2 = getMeta('working_hours_to_shift2');

    const forceEnglishDigits = (str: string) => {
      return str.replace(/[٠-٩]/g, (d) => String.fromCharCode(d.charCodeAt(0) - 1632));
    };
    // Metafields hold "09:00:00"; nobody needs the seconds in a working-hours line.
    const trimSeconds = (str: string) =>
      String(str || '').replace(/^(\d{1,2}:\d{2}):\d{2}$/, '$1');

    const shift1 = `${trimSeconds(fromStr)} - ${trimSeconds(toStr)}`;
    const shift2 = fromStr2 && toStr2 ? ` & ${trimSeconds(fromStr2)} - ${trimSeconds(toStr2)}` : '';
    return forceEnglishDigits(shift1 + shift2);
  };

  const branchHoursStr = getBranchHoursStr();

  /**
   * Month names from fixed lists, not toLocaleString.
   *
   * 'ar-SA' formats in the Umm al-Qura calendar, so the header over this
   * Gregorian grid read a Hijri month (e.g. «ربيع الآخر 2026» over
   * September). Fixed lists also render the same on the server and in the
   * browser, whatever locale data each has.
   */
  const monthName = (date: Date, short = false) => {
    const m = date.getMonth();
    if (isEn) return (short ? MONTHS_EN_SHORT : MONTHS_EN)[m];
    return MONTHS_AR[m];
  };
  const monthLabel = `${monthName(displayedMonth)} ${displayedMonth.getFullYear()}`;

  const weekdaysEn = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
  const weekdaysAr = ['ح', 'ن', 'ث', 'ر', 'خ', 'ج', 'س'];
  const weekdays = isEn ? weekdaysEn : weekdaysAr;

  return (
    <div className="bg-[#fcfaf8] border border-[#f0ece8] rounded-2xl p-4 flex flex-col gap-4 select-none">
      <div className="flex flex-col gap-1">
        <span className="text-[13px] font-bold text-[#234745] px-1">
          {isPickup ? (isEn ? 'Preferred Pickup Date & Time' : 'تاريخ ووقت الاستلام المفضل') : (isEn ? 'Preferred Delivery Date & Time' : 'تاريخ ووقت التوصيل المفضل')}
        </span>
        {maxPrepDays > 0 && (
          <span className="text-[11px] text-[#c98e54] font-medium px-1 flex items-center gap-1">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></svg>
            {isEn
              ? `Items require ${maxPrepDays} days prep time`
              : `الأصناف تتطلب تحضير لمدة ${maxPrepDays} أيام`}
          </span>
        )}
      </div>

      {/* Visual Calendar */}
      <div className="flex flex-col gap-3">
        {/* Header Navigation */}
        <div className="flex justify-between items-center px-1">
          <button
            type="button"
            onClick={handlePrevMonth}
            disabled={displayedMonth.getMonth() === today.getMonth() && displayedMonth.getFullYear() === today.getFullYear()}
            aria-label={isEn ? 'Previous month' : 'الشهر السابق'}
            className="p-1.5 rounded-lg border border-[#f0ece8] text-[#234745] disabled:opacity-30 disabled:cursor-not-allowed hover:bg-[#fcfaf8] transition-all"
          >
            {/* Arrows point the way the months move: mirrored in Arabic, where
                the previous month is on the right and the next on the left. */}
            <svg className="rtl:-scale-x-100" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="15 18 9 12 15 6" /></svg>
          </button>
          <span className="font-bold text-[14px] text-[#234745]">{monthLabel}</span>
          <button
            type="button"
            onClick={handleNextMonth}
            aria-label={isEn ? 'Next month' : 'الشهر التالي'}
            className="p-1.5 rounded-lg border border-[#f0ece8] text-[#234745] hover:bg-[#fcfaf8] transition-all"
          >
            <svg className="rtl:-scale-x-100" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="9 18 15 12 9 6" /></svg>
          </button>
        </div>

        {/* Weekday Labels */}
        <div className="grid grid-cols-7 text-center text-[12px] font-bold text-[#9FB7AE]">
          {weekdays.map((d, i) => (
            <span key={i} className="py-1">{d}</span>
          ))}
        </div>

        {/* Day Cells Grid */}
        <div className="grid grid-cols-7 gap-1 text-center">
          {calendarDays.map((cell, idx) => {
            const dateStr = formatYYYYMMDD(cell.date);
            const disabled = isDateDisabled(cell.date);
            const isSelected = localSelectedDate === dateStr;
            const isTodayCell = formatYYYYMMDD(today) === dateStr;

            return (
              <button
                key={idx}
                type="button"
                disabled={disabled}
                onClick={() => {
                  setLocalSelectedDate(dateStr);
                  setLocalTimeSlot(''); // Reset slot locally
                  setDroppedPastDate('');
                  // A day from the next month's row turns the page to it, so
                  // the choice is shown in its own month.
                  if (!cell.isCurrentMonth) {
                    setDisplayedMonth(
                      new Date(cell.date.getFullYear(), cell.date.getMonth(), 1),
                    );
                  }

                  /**
                   * Merged: AttributesUpdate replaces the whole list, so these
                   * two keys on their own deleted the branch, the fulfilment
                   * type, the delivery address and the fee.
                   */
                  submitDateAndSlot(dateStr, '');
                }}
                /*
                  Colour says "can I pick this", nothing else. Days of the next
                  month used to be light grey even when bookable, so at the end
                  of September only the 30th looked choosable. The month
                  change is marked on the 1st instead.
                */
                aria-label={`${cell.date.getDate()} ${monthName(cell.date)}`}
                aria-pressed={isSelected}
                className={`
                                  py-2 rounded-xl text-[13px] font-medium transition-all relative
                                  ${disabled ? 'text-[#234745] opacity-25 cursor-not-allowed bg-transparent' : 'text-[#234745] hover:bg-[#f3ece6] cursor-pointer'}
                                  ${isSelected ? '!bg-[#234745] !text-white !opacity-100 font-bold shadow-md scale-105' : ''}
                                  ${isTodayCell && !isSelected ? 'border border-[#d4a06a] text-[#d4a06a]' : ''}
                              `}
              >
                {cell.date.getDate() === 1 && !cell.isCurrentMonth && (
                  <span
                    aria-hidden="true"
                    className={`absolute -top-1.5 inset-x-0 text-[9px] leading-none font-bold ${isSelected ? 'text-[#234745]' : 'text-[#c98e54]'}`}
                  >
                    {monthName(cell.date, true)}
                  </span>
                )}
                {cell.date.getDate()}
              </button>
            );
          })}
        </div>
      </div>

      {droppedPastDate && !localSelectedDate && (
        <div className="p-3 bg-[#FFF7E0] border border-[#F3D48A] rounded-xl text-[12px] text-[#8a5a00] font-bold leading-relaxed">
          {isEn
            ? `The ${isPickup ? 'pickup' : 'delivery'} date you chose earlier is no longer available. Please choose a new date.`
            : `موعد ${isPickup ? 'الاستلام' : 'التوصيل'} الذي اخترته سابقاً لم يعد متاحاً. يرجى اختيار موعد جديد.`}
        </div>
      )}

      {/* Time Slot Picker (Only visible after selecting a date) */}
      {localSelectedDate && (
        <div className="flex flex-col gap-2 border-t border-[#f0ece8] pt-4">
          <label className="text-[13px] font-bold text-[#234745] px-1">
            {isPickup ? (isEn ? 'Preferred Pickup Time' : 'وقت الاستلام المفضل') : (isEn ? 'Preferred Delivery Time' : 'وقت التوصيل المفضل')}
          </label>
          <div className="relative">
            {/*
              The option that MATCHES the stored slot, by start hour.
              `localTimeSlot` may be an Arabic label while the options are
              English (or vice versa) after a locale switch; binding the select
              to the raw stored string then showed the placeholder even though
              the gate accepted the slot. Resolving to the same-hour option in
              the current locale keeps the control showing what is actually set.
            */}
            <select
              value={
                dynamicTimeSlots.find((s: string) => s === localTimeSlot) ||
                (localTimeSlot
                  ? dynamicTimeSlots.find(
                      (s: string) => slotStartHour(s) === slotStartHour(localTimeSlot),
                    ) || ''
                  : '')
              }
              onChange={(e) => {
                const newVal = e.target.value;
                setLocalTimeSlot(newVal); // Instant local feedback
                if (newVal) setDroppedStaleSlot(''); // a fresh choice retires the notice

                /**
                 * Sends the date the shopper sees together with the slot.
                 * Sending the slot alone once deleted the date (AttributesUpdate
                 * replaces the list); merging it from the cart then reverted
                 * the date to the previous one when the cart was still stale.
                 */
                submitDateAndSlot(localSelectedDate, newVal);
              }}
              className="w-full bg-[#fcfaf8] border border-[#f0ece8] rounded-xl px-4 py-3 text-[14px] text-[#234745] font-medium appearance-none focus:outline-none focus:border-[#d4a06a] focus:ring-1 focus:ring-[#d4a06a] transition-all cursor-pointer"
            >
              <option value="">
                {dynamicTimeSlots.length === 0
                  ? isEn
                    ? 'No times left for this date'
                    : 'لا تتوفر أوقات في هذا التاريخ'
                  : isPickup
                    ? isEn ? 'Select preferred pickup time' : 'اختر وقت الاستلام المفضل'
                    : isEn ? 'Select preferred delivery time' : 'اختر وقت التوصيل المفضل'}
              </option>
              {dynamicTimeSlots.map((slot: string, idx: number) => (
                <option key={idx} value={slot}>{localizeTimeSlot(slot, isEn)}</option>
              ))}
            </select>
            <div className="absolute top-1/2 -translate-y-1/2 rtl:left-4 ltr:right-4 pointer-events-none text-[#d4a06a]">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><polyline points="6 9 12 15 18 9"></polyline></svg>
            </div>
          </div>

          {/* Say why the list is empty rather than showing a dead dropdown. */}
          {dynamicTimeSlots.length === 0 && (
            <div className="mt-1 p-3 bg-amber-50 border border-amber-200 rounded-xl text-[12px] text-amber-900 font-bold leading-relaxed flex items-start gap-2">
              <span className="text-base leading-none">🕒</span>
              <div>
                {isEn
                  ? `This branch has no remaining ${isPickup ? 'pickup' : 'delivery'} times for this date. Please choose another day.`
                  : `لا تتوفر أوقات ${isPickup ? 'استلام' : 'توصيل'} متبقية في هذا الفرع لهذا التاريخ. يرجى اختيار يوم آخر.`}
              </div>
            </div>
          )}

          {droppedStaleSlot && !localTimeSlot && (
            <div className="mt-2 p-3 bg-[#FFF7E0] border border-[#F3D48A] rounded-xl text-[12px] text-[#8a5a00] font-bold leading-relaxed flex items-start gap-2">
              <span className="text-base leading-none">ℹ️</span>
              <div>
                {isEn ? (
                  <>
                    Your previous {isPickup ? 'pickup' : 'delivery'} time (<span className="underline">{localizeTimeSlot(droppedStaleSlot, isEn)}</span>) isn&apos;t available at <strong>{branchDisplayNameFor(currentBranch, isEn) || 'this branch'}</strong> on this day.
                    <br />
                    Hours on this day: <strong>{branchHoursStr}</strong>. Please choose a new time above.
                  </>
                ) : (
                  <>
                    وقت {isPickup ? 'الاستلام' : 'التوصيل'} السابق (<span className="underline">{localizeTimeSlot(droppedStaleSlot, isEn)}</span>) غير متاح في فرع <strong>{branchDisplayNameFor(currentBranch, isEn) || 'هذا الفرع'}</strong> في هذا اليوم.
                    <br />
                    ساعات العمل في هذا اليوم: <strong>{branchHoursStr}</strong>. يرجى اختيار وقت جديد أعلاه.
                  </>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
