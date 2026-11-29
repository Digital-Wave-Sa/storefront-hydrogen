/**
 * InitiateCheckout sent to Meta from the server (Conversions API).
 *
 * Called by /checkout/initiate right before the shopper is sent to Shopify
 * checkout. The browser can't be relied on for this event: the «Meta Pixel»
 * custom pixel in Shopify checkout runs in a sandbox, and ad blockers, iPhone
 * tracking protection and in-app browsers drop part of what it sends.
 *
 * `event_id` is `ic_<cart token>`. The cart token is the checkout token
 * (/checkouts/cn/<token>), so if the custom pixel also sends InitiateCheckout
 * with eventID `'ic_' + checkout.token`, Meta keeps one of the two.
 *
 * Same setup as the Purchase webhook (api.webhooks.meta-purchase):
 *  - `META_CAPI_TOKEN` — without it nothing is sent.
 *  - `META_PIXEL_ID` — optional, defaults to 2952775171742690.
 *  - `META_TEST_EVENT_CODE` — optional, sends to Events Manager → Test events.
 *
 * Never throws and never holds up checkout: the caller hands the promise to
 * `waitUntil`, and the request to Meta gives up after 3 seconds.
 */

const DEFAULT_PIXEL_ID = '2952775171742690';
const GRAPH_VERSION = 'v21.0';

async function sha256(value: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Country code + number, digits only (9665XXXXXXXX) — Meta's hashing format. */
function metaPhone(phone?: string | null): string {
  let d = String(phone || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10 && d.startsWith('05')) d = `966${d.slice(1)}`;
  else if (d.length === 9 && d.startsWith('5')) d = `966${d}`;
  return d.length >= 8 ? d : '';
}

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

/** gid://shopify/Cart/<token>?key=… → <token> */
function cartToken(cartId?: string | null): string {
  const match = String(cartId || '').match(/Cart\/([^?/]+)/);
  return match ? match[1] : '';
}

const numericId = (gid?: string | null) => String(gid || '').split('/').pop() || '';

/** The page the shopper pressed «checkout» on (the cart), on this site. */
function sourceUrl(request: Request): string {
  const origin = new URL(request.url).origin;
  const referer = request.headers.get('Referer') || '';
  try {
    if (referer && new URL(referer).origin === origin) return referer;
  } catch {
    // fall through
  }
  return `${origin}/cart`;
}

export async function sendMetaInitiateCheckout({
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
    const token = String(env?.META_CAPI_TOKEN || '').trim();
    if (!token) return;

    const ua = request.headers.get('User-Agent') || '';
    const checkoutToken = cartToken(cart?.id);
    // Meta rejects website events without a user agent; no token, no dedup.
    if (!ua || !checkoutToken) return;

    const user_data: Record<string, unknown> = {client_user_agent: ua};
    const ip = clientIp(request);
    if (ip) user_data.client_ip_address = ip;

    const mail = String(email || '').trim().toLowerCase();
    // Phone sign-in leaves a stand-in address: no use for matching.
    if (mail.includes('@') && !/@saadeddin\.(dev|placeholder)$/.test(mail)) {
      user_data.em = [await sha256(mail)];
    }
    const ph = metaPhone(phone);
    if (ph) user_data.ph = [await sha256(ph)];
    const customer = numericId(customerId);
    if (customer) user_data.external_id = [await sha256(customer)];

    const parts = String(name || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (parts[0]) user_data.fn = [await sha256(parts[0])];
    if (parts.length > 1) user_data.ln = [await sha256(parts[parts.length - 1])];

    const fbp = cookie(request, '_fbp');
    const fbc = cookie(request, '_fbc');
    if (fbp) user_data.fbp = fbp;
    if (fbc) user_data.fbc = fbc;

    const lines = (cart?.lines?.nodes || []).filter((line: any) => line?.merchandise?.id);
    const total = cart?.cost?.totalAmount || cart?.cost?.subtotalAmount || {};

    const event = {
      event_name: 'InitiateCheckout',
      event_time: Math.floor(Date.now() / 1000),
      event_id: `ic_${checkoutToken}`,
      action_source: 'website',
      event_source_url: sourceUrl(request),
      user_data,
      custom_data: {
        currency: String(total.currencyCode || 'SAR'),
        value: Number(total.amount || 0),
        content_type: 'product',
        content_ids: lines.map((line: any) => numericId(line.merchandise.id)),
        contents: lines.map((line: any) => ({
          id: numericId(line.merchandise.id),
          quantity: Number(line.quantity || 1),
          item_price: Number(line.merchandise?.price?.amount || 0),
        })),
        num_items: lines.reduce((sum: number, line: any) => sum + Number(line.quantity || 1), 0),
      },
    };

    const pixelId = String(env?.META_PIXEL_ID || DEFAULT_PIXEL_ID);
    const testCode = String(env?.META_TEST_EVENT_CODE || '').trim();
    const res = await fetch(
      `https://graph.facebook.com/${GRAPH_VERSION}/${pixelId}/events?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({data: [event], ...(testCode ? {test_event_code: testCode} : {})}),
        signal: AbortSignal.timeout(3000),
      },
    );
    const json = (await res.json().catch(() => null)) as any;
    if (!res.ok || json?.error) {
      console.error(
        `[Meta InitiateCheckout] Meta refused (${res.status}): ${json?.error?.message || ''}`,
      );
      return;
    }
    console.log(
      `[Meta InitiateCheckout] sent${testCode ? ' (test)' : ''}: ${json?.events_received ?? '?'} received.`,
    );
  } catch (error: any) {
    console.error('[Meta InitiateCheckout] failed:', error?.message || error);
  }
}
