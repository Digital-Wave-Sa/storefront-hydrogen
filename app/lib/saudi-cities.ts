/**
 * Which Saudi city a piece of text names, as one key per city.
 *
 * Used to tell whether two places are in the same city when they are written
 * differently — «جدة» on a branch, "Jeddah" typed by a customer, "Jiddah" from
 * the map. It only answers for the cities it knows: anything else returns '',
 * and callers treat '' as "can't tell", never as "different". That keeps an
 * unlisted town from ever blocking an order; it just isn't checked by city.
 *
 * Added after SDN-1716, SDN-1944 and SDN-2059 (Dec 2026): delivery addresses
 * typed in one city were saved with a map pin in another, and the order went
 * to a branch hundreds of km away.
 */

const CITIES: Record<string, string[]> = {
  riyadh: ['riyadh', 'riyad', 'الرياض'],
  jeddah: ['jeddah', 'jiddah', 'jidda', 'jedda', 'جدة', 'جده'],
  makkah: ['makkah', 'mecca', 'makka', 'مكة', 'مكه'],
  // Not bare «المدينة»: it also starts «المدينة الصناعية» (industrial city).
  madinah: ['madinah', 'medina', 'madina', 'المدينة المنورة', 'المدينه المنوره', 'المدينة المنوره'],
  dammam: ['dammam', 'الدمام', 'دمام'],
  khobar: ['khobar', 'khubar', 'الخبر'],
  dhahran: ['dhahran', 'الظهران'],
  qatif: ['qatif', 'القطيف'],
  jubail: ['jubail', 'الجبيل'],
  ahsa: ['ahsa', 'hasa', 'hofuf', 'hufuf', 'mubarraz', 'الاحساء', 'الحسا', 'الهفوف', 'المبرز'],
  taif: ['taif', 'الطائف', 'الطايف'],
  yanbu: ['yanbu', 'ينبع'],
  buraydah: ['buraydah', 'buraidah', 'buraida', 'بريدة', 'بريده'],
  unayzah: ['unayzah', 'onaizah', 'unaizah', 'عنيزة', 'عنيزه'],
  hail: ['hail', "ha'il", 'حائل'],
  tabuk: ['tabuk', 'تبوك'],
  abha: ['abha', 'ابها'],
  khamis: ['khamis', 'mushait', 'خميس مشيط', 'خميس'],
  jazan: ['jazan', 'jizan', 'gizan', 'جازان', 'جيزان'],
  najran: ['najran', 'نجران'],
  baha: ['al baha', 'albaha', 'الباحة', 'الباحه'],
  qurayyat: ['qurayyat', 'qurayat', 'القريات'],
  jouf: ['jouf', 'sakaka', 'skaka', 'الجوف', 'سكاكا'],
  arar: ['arar', 'عرعر'],
  hafar: ['hafar', 'حفر الباطن'],
  kharj: ['kharj', 'الخرج'],
  majmaah: ['majmaah', 'majmaa', 'المجمعة', 'المجمعه'],
  bisha: ['bisha', 'بيشة', 'بيشه'],
  rabigh: ['rabigh', 'رابغ'],
};

/** Lower case, Arabic letter variants folded, punctuation dropped. */
export function normalizePlace(text: unknown): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[ً-ٰٟـ]/g, '') // harakat, tatweel
    .replace(/[أإآ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/[^\p{L}\p{N}' ]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const NORMALIZED: Array<[string, string]> = Object.entries(CITIES).flatMap(([key, names]) =>
  names.map((name) => [key, normalizePlace(name)] as [string, string]),
);

/** The city key for a city name (or a line containing one), or '' when unknown. */
export function cityKey(text: unknown): string {
  const t = normalizePlace(text);
  if (!t) return '';
  // Longest alias first, so «خميس مشيط» wins over a shorter overlap.
  let best = '';
  let bestLen = 0;
  for (const [key, alias] of NORMALIZED) {
    if (alias.length > bestLen && t.includes(alias)) {
      best = key;
      bestLen = alias.length;
    }
  }
  return best;
}

/**
 * Rough centre of each city, for one purpose only: telling neighbouring cities
 * apart from distant ones. Dammam, Khobar and Dhahran are one metro and the
 * nearest branch to a Dhahran address is often in Khobar -- six real delivery
 * orders (SDN-1601, 1608, 1731, 1742, 1789, 1912) were exactly that, 1-5 km
 * from their branch. Names alone would have called those "different cities".
 */
const CENTRES: Record<string, [number, number]> = {
  riyadh: [24.7136, 46.6753],
  jeddah: [21.5433, 39.1728],
  makkah: [21.3891, 39.8579],
  madinah: [24.5247, 39.5692],
  dammam: [26.4207, 50.0888],
  khobar: [26.2172, 50.1971],
  dhahran: [26.2361, 50.0393],
  qatif: [26.5196, 50.0115],
  jubail: [27.0046, 49.646],
  ahsa: [25.383, 49.5866],
  taif: [21.2703, 40.4158],
  yanbu: [24.0895, 38.0618],
  buraydah: [26.326, 43.975],
  unayzah: [26.0843, 43.9935],
  hail: [27.5114, 41.7208],
  tabuk: [28.3835, 36.5662],
  abha: [18.2164, 42.5053],
  khamis: [18.3, 42.7333],
  jazan: [16.8892, 42.5511],
  najran: [17.4924, 44.1277],
  baha: [20.0129, 41.4677],
  qurayyat: [31.3318, 37.3428],
  jouf: [29.9697, 40.2064],
  arar: [30.9753, 41.0381],
  hafar: [28.4328, 45.9708],
  kharj: [24.1556, 47.3346],
  majmaah: [25.9038, 45.3456],
  bisha: [19.9833, 42.6],
  rabigh: [22.7986, 39.0349],
};

/** Cities whose centres are closer than this count as one place. */
const SAME_AREA_KM = 60;

function centreDistanceKm(a: string, b: string): number | null {
  const ca = CENTRES[a];
  const cb = CENTRES[b];
  if (!ca || !cb) return null;
  const toRad = (x: number) => (x * Math.PI) / 180;
  const dLat = toRad(cb[0] - ca[0]);
  const dLng = toRad(cb[1] - ca[1]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(ca[0])) * Math.cos(toRad(cb[0])) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

/**
 * True only when both texts name a known city, the cities differ, AND they
 * are far apart (centres more than SAME_AREA_KM). Unknown on either side, or
 * neighbouring cities (Dammam / Khobar / Dhahran, Abha / Khamis Mushait,
 * Buraydah / Unayzah), are never a mismatch.
 */
export function citiesDiffer(a: unknown, b: unknown): boolean {
  const ka = cityKey(a);
  const kb = cityKey(b);
  if (!ka || !kb || ka === kb) return false;
  const km = centreDistanceKm(ka, kb);
  return km !== null && km > SAME_AREA_KM;
}
