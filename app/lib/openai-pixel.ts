/**
 * OpenAI Ads Measurement Pixel (ChatGPT ads), wired directly like Meta, Snap
 * and TikTok (~/lib/meta-pixel, ~/lib/snap-pixel, ~/lib/tiktok-pixel).
 *
 * Events sent from the storefront:
 *   page_viewed      every page, including client-side navigations (AdPixels)
 *   contents_viewed  product page (AdViewContent)
 *   items_added      after the cart confirms an add (AddToCartButton)
 * checkout_started and order_created happen on Shopify's checkout, where this
 * code does not run. Both are sent from the server (Conversions API):
 * ~/lib/openai-capi.server, from /checkout/initiate and the orders webhook.
 *
 * Amounts are integers in the currency's minor unit (halalas for SAR):
 * SAR 82.50 is sent as 8250. Item ids are the numeric variant id, the same id
 * every other pixel gets.
 *
 * Consent: nothing loads until cookies are accepted (`saadeddin_cookie_consent`),
 * the same gate as the other pixels.
 *
 * The SDK keeps the ad click (`?oppref=` on the landing URL) in the `__oppref`
 * cookie and a browser id in `__obref`. /checkout/initiate copies both onto the
 * cart so the order webhook can credit the sale to the ad.
 */
import {getStoredConsent} from '~/components/CookieConsentBanner';

export const OPENAI_PIXEL_ID = '9bXz3vTHSi9bcq7mCHyXZq';
const SDK_URL = 'https://bzrcdn.openai.com/sdk/oaiq.min.js';

let initialised = false;
/** What the last `init` was given, so a sign-in that arrives later re-inits once. */
let initialisedWith = '';
let userData: Record<string, string> = {};

function allowed(): boolean {
  return typeof window !== 'undefined' && getStoredConsent() === 'accepted';
}

/** OpenAI's loader: queue calls until oaiq.min.js arrives. */
function loadOaiq(): any {
  const w = window as any;
  if (!w.oaiq) {
    w.oaiq = function (...args: unknown[]) {
      (w.oaiq.q = w.oaiq.q || []).push(args);
    };
  }
  if (!document.querySelector(`script[src="${SDK_URL}"]`)) {
    const s = document.createElement('script');
    s.async = true;
    s.src = SDK_URL;
    document.head.appendChild(s);
  }
  return w.oaiq;
}

function ensureInit(): any | null {
  if (!allowed()) return null;
  const oaiq = loadOaiq();
  const signature = JSON.stringify(userData);
  if (!initialised || signature !== initialisedWith) {
    const hasUser = Object.keys(userData).length > 0;
    oaiq('init', {pixelId: OPENAI_PIXEL_ID, ...(hasUser ? {user: userData} : {})});
    initialised = true;
    initialisedWith = signature;
  }
  return oaiq;
}

async function sha256(value: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Country code + number, digits only (9665XXXXXXXX) — OpenAI's phone format. */
function phoneDigits(phone?: string | null): string {
  let d = String(phone || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 10 && d.startsWith('05')) d = `966${d.slice(1)}`;
  else if (d.length === 9 && d.startsWith('5')) d = `966${d}`;
  return d.length >= 8 && d.length <= 15 ? d : '';
}

/**
 * The signed-in customer's email, phone and id for matching, hashed in the
 * browser before they are handed to the SDK. Stand-in addresses
 * (`<phone>@saadeddin.dev`) are skipped.
 */
export async function setOpenAIUser(user?: {
  email?: string | null;
  phone?: string | null;
  id?: string | null;
}) {
  try {
    const email = String(user?.email || '').trim().toLowerCase();
    const realEmail = email.includes('@') && !email.endsWith('@saadeddin.dev') ? email : '';
    const phone = phoneDigits(user?.phone);
    const id = String(user?.id || '').split('/').pop()?.trim() || '';
    const next: Record<string, string> = {country: 'sa'};
    if (realEmail) next.email_sha256 = await sha256(realEmail);
    if (phone) next.phone_number_sha256 = await sha256(phone);
    if (id) next.external_id_sha256 = await sha256(id);
    userData = next;
    if (initialised) ensureInit();
  } catch {
    // never break the page
  }
}

/** Money as OpenAI wants it: an integer in minor units (SAR 82.50 → 8250). */
export function minorUnits(amount: unknown): number {
  const n = Number(amount);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

export type OpenAIItem = {id: string; name?: string; quantity?: number; price?: number};

/**
 * Standard event (page_viewed, contents_viewed, items_added).
 * `value` and item prices are in SAR as the site has them; they are converted
 * to minor units here.
 */
export function openaiTrack(
  event: 'page_viewed' | 'contents_viewed' | 'items_added',
  details: {value?: number; currency?: string; items?: OpenAIItem[]} = {},
) {
  try {
    const oaiq = ensureInit();
    if (!oaiq) return;
    const currency = String(details.currency || 'SAR').toUpperCase();
    const data: Record<string, unknown> = {type: 'contents'};
    if (details.value !== undefined && Number.isFinite(Number(details.value))) {
      data.amount = minorUnits(details.value);
      data.currency = currency;
    }
    const items = (details.items || []).filter((i) => i?.id);
    if (items.length) {
      data.contents = items.map((i) => ({
        id: String(i.id),
        ...(i.name ? {name: String(i.name).slice(0, 200)} : {}),
        content_type: 'product',
        quantity: Math.max(1, Math.round(Number(i.quantity) || 1)),
        ...(i.price !== undefined ? {amount: minorUnits(i.price), currency} : {}),
      }));
    }
    const eventId = `${event}.${Date.now()}.${Math.random().toString(36).slice(2, 10)}`;
    oaiq('measure', event, data, {event_id: eventId});
  } catch {
    // Tracking must never break the page.
  }
}
