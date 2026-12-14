/**
 * Server-side check that a delivery order's branch can reach its address.
 *
 * Until Dec 2026 delivery range was checked only in the browser, in the
 * delivery picker. SDN-1716 (Riyadh address → Dammam branch), SDN-1944 and
 * SDN-2059 (Jeddah addresses → woroud, Riyadh) got through because the address
 * had been saved with a map pin in another city, the picker measured from that
 * pin, and nothing on the server looked again. This looks again, at checkout,
 * using Shopify's own position for the saved address — worked out from the
 * address text, not from the pin — and the branch's position from its
 * Shopify location.
 *
 * Deliberately one-sided: it refuses only what is clearly wrong and lets
 * everything else through.
 *   - Refused: the address is more than OUT_OF_RANGE_FLOOR_KM from the branch
 *     and beyond the branch's radius, or the address and the branch are in two
 *     different known cities.
 *   - Allowed: anything it cannot measure (no position, unknown city, a lookup
 *     that failed). A checkout must never fail because a lookup did.
 * The floor keeps a long cross-town delivery inside one city from ever being
 * refused here; the wrong-city cases it exists for are hundreds of km out.
 */
import {baseAddressId} from '~/lib/address-coords';
import {distanceKm, effectiveRadiusKm} from '~/lib/delivery-coverage';
import {citiesDiffer} from '~/lib/saudi-cities';

/** Never refuse on distance below this, whatever the branch radius says. */
const OUT_OF_RANGE_FLOOR_KM = 60;

export type DeliveryRangeVerdict =
  | {ok: true; reason: 'in-range' | 'same-city' | 'unchecked'; detail?: string}
  | {
      ok: false;
      reason: 'out-of-range' | 'other-city';
      branchName: string;
      addressCity: string;
      km?: number;
    };

type Point = {lat: number; lng: number};

function toPoint(lat: unknown, lng: unknown): Point | null {
  const a = typeof lat === 'number' ? lat : parseFloat(String(lat ?? ''));
  const b = typeof lng === 'number' ? lng : parseFloat(String(lng ?? ''));
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  if (a === 0 && b === 0) return null;
  return {lat: a, lng: b};
}

const numericId = (gid: unknown) => baseAddressId(String(gid ?? '')).split('/').pop() || '';

/** The branch's position, city and radius, from its Shopify location. */
async function loadBranch(
  storefront: any,
  locationGid: string | undefined,
  branchCode: string | undefined,
): Promise<{name: string; city: string; point: Point | null; radiusKm: number} | null> {
  if (!locationGid && !branchCode) return null;
  const res = await storefront.query(
    `#graphql
    query DeliveryRangeBranches {
      locations(first: 250) {
        nodes {
          id
          name
          address { city latitude longitude }
          branch_id: metafield(namespace: "custom", key: "branch_id") { value }
          delivery_radius: metafield(namespace: "custom", key: "delivery_radius") { value }
        }
      }
    }`,
    {cache: storefront.CacheShort()},
  );
  const nodes: any[] = res?.locations?.nodes || [];
  const node =
    (locationGid && nodes.find((n) => n.id === locationGid)) ||
    (branchCode && nodes.find((n) => String(n.branch_id?.value || '').trim() === branchCode)) ||
    null;
  if (!node) return null;

  let radiusRaw: unknown = node.delivery_radius?.value;
  if (typeof radiusRaw === 'string' && radiusRaw.trim().startsWith('{')) {
    try {
      radiusRaw = (JSON.parse(radiusRaw) as any)?.value;
    } catch {
      // keep the raw value; effectiveRadiusKm falls back to the default
    }
  }

  return {
    name: String(node.name || ''),
    city: String(node.address?.city || ''),
    point: toPoint(node.address?.latitude, node.address?.longitude),
    radiusKm: effectiveRadiusKm(radiusRaw),
  };
}

/** Shopify's geocoded position for one of the customer's saved addresses. */
async function loadAddressPoint(
  env: any,
  customerId: string | undefined,
  addressId: string | undefined,
): Promise<{city: string; point: Point | null} | null> {
  if (!customerId || !addressId) return null;
  const {getAdminToken, getAdminDomain} = await import('~/lib/shopify-admin.server');
  const token = await getAdminToken(env);
  const domain = getAdminDomain(env);
  if (!token || !domain) return null;

  const customerGid = String(customerId).startsWith('gid://')
    ? String(customerId)
    : `gid://shopify/Customer/${customerId}`;

  const res = await fetch(`https://${domain}/admin/api/2026-01/graphql.json`, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Shopify-Access-Token': token},
    body: JSON.stringify({
      query: `query DeliveryRangeAddress($id: ID!) {
        customer(id: $id) { addressesV2(first: 50) { nodes { id city latitude longitude } } }
      }`,
      variables: {id: customerGid},
    }),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as any;
  const wanted = numericId(addressId);
  const match = (body?.data?.customer?.addressesV2?.nodes || []).find(
    (a: any) => numericId(a?.id) === wanted,
  );
  if (!match) return null;
  return {city: String(match.city || ''), point: toPoint(match.latitude, match.longitude)};
}

export async function checkDeliveryRange({
  storefront,
  env,
  locationGid,
  branchCode,
  customerId,
  addressId,
  addressCity,
}: {
  storefront: any;
  env: any;
  locationGid?: string;
  branchCode?: string;
  customerId?: string;
  addressId?: string;
  /** The city of the address checkout will use, when known without a lookup. */
  addressCity?: string;
}): Promise<DeliveryRangeVerdict> {
  try {
    const branch = await loadBranch(storefront, locationGid, branchCode);
    if (!branch) return {ok: true, reason: 'unchecked', detail: 'branch not found'};

    let address: {city: string; point: Point | null} | null = null;
    try {
      address = await loadAddressPoint(env, customerId, addressId);
    } catch (e: any) {
      console.warn('[DELIVERY RANGE] Address lookup failed:', e?.message || e);
    }
    const city = address?.city || addressCity || '';

    if (address?.point && branch.point) {
      const km = distanceKm(address.point, branch.point);
      const limit = Math.max(branch.radiusKm, OUT_OF_RANGE_FLOOR_KM);
      if (km > limit) {
        return {ok: false, reason: 'out-of-range', branchName: branch.name, addressCity: city, km};
      }
      return {ok: true, reason: 'in-range'};
    }

    if (city && branch.city && citiesDiffer(city, branch.city)) {
      return {ok: false, reason: 'other-city', branchName: branch.name, addressCity: city};
    }
    return {ok: true, reason: city ? 'same-city' : 'unchecked'};
  } catch (e: any) {
    console.warn('[DELIVERY RANGE] Check skipped:', e?.message || e);
    return {ok: true, reason: 'unchecked', detail: 'lookup failed'};
  }
}
