/**
 * OpenAI Ads Conversions API (server events for ChatGPT ads).
 *
 *   checkout_started  /checkout/initiate, right before the redirect to Shopify
 *                     checkout. id `ic_<cart token>` (= checkout token).
 *   order_created     the orders/create webhook (api.webhooks.meta-purchase),
 *                     next to Meta's Purchase. id `order_<order id>`.
 *
 * The browser pixel (~/lib/openai-pixel) sends page, product and add-to-cart
 * events; checkout and orders happen on Shopify's checkout, so they come from
 * here.
 *
 * Ad click: the pixel keeps `?oppref=` in the `__oppref` cookie and a browser
 * id in `__obref`. /checkout/initiate copies them onto the cart as
 * `_oai_oppref` / `_oai_obref` (see openaiCartAttributes); they reach the order
 * as note_attributes, and order_created sends them back so the sale is credited
 * to the ad.
 *
 * Setup (Oxygen env):
 *  - `OPENAI_CAPI_KEY` — Conversions API key (Ads Manager → Conversions →
 *    Conversion keys). Without it nothing is sent.
 *  - `OPENAI_PIXEL_ID` — optional, defaults to 9bXz3vTHSi9bcq7mCHyXZq.
 *  - `OPENAI_CAPI_VALIDATE_ONLY=true` — optional: OpenAI checks the events
 *    but does not save them. For testing; remove afterwards.
 *
 * Amounts are integers in minor units (halalas): SAR 82.50 → 8250.
 * Never throws; requests give up after 3 seconds.
 */

const DEFAULT_PIXEL_ID = '9bXz3vTHSi9bcq7mCHyXZq';
const ENDPOINT = 'https://bzr.openai.com/v1/events';
const SITE = 'https://saadeddin.com';

export const OPPREF_ATTRIBUTE = '_oai_oppref';
export const OBREF_ATTRIBUTE = '_oai_obref';

async function sha256(value: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function minorUnits(amount: unknown): number {
  const n = Number(amount);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/** Country code + number, digits only (9665XXXXXXXX). */
function phoneDigits(phone?: string | null): string {
  let d = String(phone || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10 && d.startsWith('05')) d = `966${d.slice(1)}`;
  else if (d.length === 9 && d.startsWith('5')) d = `966${d}`;
  return d.length >= 8 && d.length <= 15 ? d : '';
}

/** Names: lowercase, no whitespace or ASCII punctuation (OpenAI's rule). */
function normaliseName(name?: string | null): string {
  return String(name || '')
    .toLowerCase()
    .replace(/[\s!-/:-@[-`{-~]/g, '');
}

const numericId = (gid?: string | number | null) => String(gid ?? '').split('/').pop() || '';

function cookie(request: Request, name: string): string {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) {
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return rest.join('=');
      }
    }
  }
  return '';
}

function clientIp(request: Request): string {
  const h = request.headers;
  return (
    h.get('oxygen-buyer-ip') ||
    h.get('cf-connecting-ip') ||
    (h.get('x-forwarded-for') || '').split(',')[0] ||
    ''
  ).trim();
}

type Identity = {
  email?: string | null;
  phone?: string | null;
  customerId?: string | number | null;
  firstName?: string | null;
  lastName?: string | null;
  city?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  obref?: string | null;
};

async function buildUser(who: Identity): Promise<Record<string, unknown>> {
  const user: Record<string, unknown> = {countries: ['sa']};
  const email = String(who.email || '').trim().toLowerCase();
  // Phone sign-in leaves a stand-in address: no use for matching.
  if (email.includes('@') && !/@saadeddin\.(dev|placeholder)$/.test(email)) {
    user.emails_sha256 = [await sha256(email)];
  }
  const phone = phoneDigits(who.phone);
  if (phone) user.phone_numbers_sha256 = [await sha256(phone)];
  const id = numericId(who.customerId).trim();
  if (id) user.external_ids_sha256 = [await sha256(id)];
  const first = normaliseName(who.firstName);
  const last = normaliseName(who.lastName);
  if (first) user.first_names_sha256 = [await sha256(first)];
  if (last) user.last_names_sha256 = [await sha256(last)];
  const city = String(who.city || '').trim().toLowerCase().slice(0, 128);
  if (city) user.cities = [city];
  if (who.ip) user.ip_address = String(who.ip);
  if (who.userAgent) user.user_agent = String(who.userAgent);
  if (who.obref) user.obref = String(who.obref);
  return user;
}

async function send(env: any, events: any[], label: string): Promise<{sent: boolean; reason?: string}> {
  try {
    const key = String(env?.OPENAI_CAPI_KEY || '').trim();
    if (!key) return {sent: false, reason: 'no key'};
    const pixelId = String(env?.OPENAI_PIXEL_ID || DEFAULT_PIXEL_ID).trim();
    const validateOnly = String(env?.OPENAI_CAPI_VALIDATE_ONLY || '').trim() === 'true';
    const res = await fetch(`${ENDPOINT}?pid=${encodeURIComponent(pixelId)}`, {
      method: 'POST',
      headers: {Authorization: `Bearer ${key}`, 'Content-Type': 'application/json'},
      body: JSON.stringify({validate_only: validateOnly, events}),
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error(`[OpenAI ${label}] refused (${res.status}): ${text.slice(0, 300)}`);
      return {sent: false, reason: `http ${res.status}`};
    }
    console.log(`[OpenAI ${label}] sent${validateOnly ? ' (validate only)' : ''}.`);
    return {sent: true};
  } catch (error: any) {
    console.error(`[OpenAI ${label}] failed:`, error?.message || error);
    return {sent: false, reason: 'error'};
  }
}

/**
 * Cart attributes carrying the ad click to the order (`_oai_oppref`,
 * `_oai_obref`). A value already on the cart is kept when the cookie is gone.
 */
export function openaiCartAttributes(
  request: Request,
  existing: Array<{key: string; value?: string | null}> = [],
): Array<{key: string; value: string}> {
  const out: Array<{key: string; value: string}> = [];
  for (const [attr, name] of [
    [OPPREF_ATTRIBUTE, '__oppref'],
    [OBREF_ATTRIBUTE, '__obref'],
  ] as const) {
    const value = cookie(request, name).trim() || String(existing.find((a) => a.key === attr)?.value || '');
    if (value) out.push({key: attr, value: value.slice(0, 500)});
  }
  return out;
}

/** checkout_started, from /checkout/initiate. */
export async function sendOpenAICheckoutStarted({
  request,
  env,
  cart,
  email,
  phone,
  name,
  customerId,
}: {
  request: Request;
  env: any;
  cart: any;
  email?: string | null;
  phone?: string | null;
  name?: string | null;
  customerId?: string | null;
}): Promise<void> {
  try {
    if (!String(env?.OPENAI_CAPI_KEY || '').trim()) return;
    const token = String(cart?.id || '').match(/Cart\/([^?/]+)/)?.[1] || '';
    if (!token) return;

    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    const origin = new URL(request.url).origin;
    const referer = request.headers.get('Referer') || '';
    let sourceUrl = `${origin}/cart`;
    try {
      if (referer && new URL(referer).origin === origin) sourceUrl = referer;
    } catch {
      // keep the cart URL
    }

    const total = cart?.cost?.totalAmount || cart?.cost?.subtotalAmount || {};
    const currency = String(total.currencyCode || 'SAR').toUpperCase();
    const lines = (cart?.lines?.nodes || []).filter((l: any) => l?.merchandise?.id);
    const oppref = cookie(request, '__oppref').trim();

    const event = {
      id: `ic_${token}`,
      type: 'checkout_started',
      timestamp_ms: Date.now(),
      action_source: 'web',
      source_url: sourceUrl,
      ...(oppref ? {oppref} : {}),
      user: await buildUser({
        email,
        phone,
        customerId,
        firstName: parts[0],
        lastName: parts.length > 1 ? parts[parts.length - 1] : '',
        ip: clientIp(request),
        userAgent: request.headers.get('User-Agent'),
        obref: cookie(request, '__obref'),
      }),
      data: {
        type: 'contents',
        amount: minorUnits(total.amount),
        currency,
        contents: lines.map((l: any) => ({
          id: numericId(l.merchandise.id),
          ...(l.merchandise?.product?.title ? {name: String(l.merchandise.product.title).slice(0, 200)} : {}),
          content_type: 'product',
          quantity: Math.max(1, Number(l.quantity) || 1),
          amount: minorUnits(l.merchandise?.price?.amount),
          currency,
        })),
      },
    };
    await send(env, [event], 'checkout_started');
  } catch (error: any) {
    console.error('[OpenAI checkout_started] failed:', error?.message || error);
  }
}

/** order_created, from the orders/create webhook (Shopify order JSON). */
export async function sendOpenAIOrderCreated(env: any, order: any): Promise<{sent: boolean; reason?: string}> {
  try {
    if (!String(env?.OPENAI_CAPI_KEY || '').trim()) return {sent: false, reason: 'no key'};
    if (!order?.id) return {sent: false, reason: 'no order id'};
    if (!order?.checkout_token) return {sent: false, reason: 'not a website checkout'};

    const createdAt = Date.parse(order?.created_at || '');
    const timestamp = Number.isFinite(createdAt) ? createdAt : Date.now();
    // OpenAI accepts events from the last 7 days only.
    if (Date.now() - timestamp > 7 * 24 * 3600 * 1000) return {sent: false, reason: 'too old'};

    const attrs: any[] = order?.note_attributes || [];
    const attr = (name: string) =>
      String(attrs.find((a: any) => a?.name === name)?.value || '').trim();
    const oppref = attr(OPPREF_ATTRIBUTE);

    let sourceUrl = `${SITE}/`;
    try {
      if (order?.landing_site) sourceUrl = new URL(order.landing_site, SITE).toString();
    } catch {
      // keep the home page
    }

    const address = order?.shipping_address || order?.billing_address || {};
    const currency = String(order?.currency || order?.presentment_currency || 'SAR').toUpperCase();
    const lines = (order?.line_items || []).filter((l: any) => l?.variant_id);

    const event = {
      id: `order_${order.id}`,
      type: 'order_created',
      timestamp_ms: Math.min(timestamp, Date.now()),
      action_source: 'web',
      source_url: sourceUrl,
      ...(oppref ? {oppref} : {}),
      user: await buildUser({
        email: order?.email || order?.contact_email || order?.customer?.email,
        phone:
          order?.phone ||
          order?.customer?.phone ||
          order?.shipping_address?.phone ||
          order?.billing_address?.phone,
        customerId: order?.customer?.id,
        firstName: address.first_name || order?.customer?.first_name,
        lastName: address.last_name || order?.customer?.last_name,
        city: address.city,
        ip: order?.browser_ip || order?.client_details?.browser_ip,
        userAgent: order?.client_details?.user_agent,
        obref: attr(OBREF_ATTRIBUTE),
      }),
      data: {
        type: 'contents',
        amount: minorUnits(order?.total_price),
        currency,
        contents: lines.map((l: any) => ({
          id: String(l.variant_id),
          ...(l.title ? {name: String(l.title).slice(0, 200)} : {}),
          content_type: 'product',
          quantity: Math.max(1, Number(l.quantity) || 1),
          amount: minorUnits(l.price),
          currency,
        })),
      },
    };
    return await send(env, [event], `order_created ${order.name || order.id}`);
  } catch (error: any) {
    console.error('[OpenAI order_created] failed:', error?.message || error);
    return {sent: false, reason: 'error'};
  }
}
