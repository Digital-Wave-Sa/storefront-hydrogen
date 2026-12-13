import React, { useState, useEffect, useRef, useMemo } from 'react';
import {AddressTypeIcon} from '~/components/AddressTypeIcon';
import {addressTypeFor, addressTypeLabel} from '~/lib/address-types';
import {useAddressTypes} from '~/lib/use-address-types';
import {BrandLoaderBlock} from '~/components/BrandLoader';
import { createPortal } from 'react-dom';
import { Await, useFetcher, useRouteLoaderData, Link, useLocation } from 'react-router';
import { Suspense } from 'react';
import { Price } from './Price';
import { Button } from './layout/Button';
import { useI18n } from '~/lib/i18n';
import { StarRating } from './StarRating';
import { addressCoords, sameAddressId } from '~/lib/address-coords';
import { geocodeAddressText } from '~/lib/geocode-address';
import { AddressForm, LocationPicker } from './AddressForm';
import { effectiveRadiusKm } from '~/lib/delivery-coverage';
import { citiesDiffer } from '~/lib/saudi-cities';
import { PointMap } from './PointMap';

// ─── TYPES ──────────────────────────────────────────────────────────────────
export type Tab = 'delivery' | 'pickup';

export interface Branch {
    id: string;
    name: string;
    /** The branch's own English name, before the Arabic display name. */
    rawName?: string;
    /** The `name_in_arabic` metafield, when the branch has one. */
    nameInArabic?: string;
    address: string;
    city: string;
    lat: number;
    lng: number;
    phone: string;
    status: 'open' | 'closed';
    openUntil: string;
    pickupStatus?: 'open' | 'closed';
    pickupOpenUntil?: string;
    deliveryStatus?: 'open' | 'closed';
    deliveryOpenUntil?: string;
    deliveryAvailable: boolean;
    deliveryRadius?: number;
    minOrder: number;
    deliveryFee: number;
    baseDeliveryFee?: number;
    perKmRate: number;
    timeSlots?: string;
    freeDeliveryThreshold: number;
    hoursFrom?: string;
    hoursTo?: string;
    hoursFromShift2?: string;
    hoursToShift2?: string;
    fridayHoursFrom?: string;
    fridayHoursTo?: string;
    saturdayHoursFrom?: string;
    saturdayHoursTo?: string;
    sundayHoursFrom?: string;
    sundayHoursTo?: string;
    mondayHoursFrom?: string;
    mondayHoursTo?: string;
    tuesdayHoursFrom?: string;
    tuesdayHoursTo?: string;
    wednesdayHoursFrom?: string;
    wednesdayHoursTo?: string;
    thursdayHoursFrom?: string;
    thursdayHoursTo?: string;
    workingDays?: string[];
    distance?: string;
    google_maps?: string;
    distanceKm?: number;
    rating?: number;
    ratingCount?: number;
    hideFromStorefront?: boolean;
    branch_id?: string;
    ax_store_id?: string;
    badge?: string;
    promoFreeDeliveryFrom?: string;
    promoFreeDeliveryTo?: string;
}

interface DeliveryPickupModalProps {
    isOpen: boolean;
    onClose: () => void;
    defaultTab?: Tab;
    locationsPromise?: Promise<any>;
    customerPromise?: Promise<any>;
    locale?: string;
    googleMapsKey?: string;
    onSelectBranch?: (branch: any, type: Tab, addressName?: string, isOutOfRange?: boolean, fullAddress?: any) => void;
    selectedLocationId?: string;
    selectedAddressName?: string;
}

// ─── FALLBACK DATA ────────────────────────────────────────────────────────
export const FALLBACK_BRANCHES: Branch[] = [
    {
        id: 'fallback-1',
        name: 'فرع العليا',
        address: 'RQFA8123 · 8123 · حي 3245 · 30 ، الرياض 14253',
        city: 'الرياض',
        lat: 24.7136,
        lng: 46.6753,
        phone: '',
        status: 'closed',
        openUntil: '03:00 م',
        deliveryAvailable: true,
        minOrder: 40,
        deliveryFee: 0,
        perKmRate: 0,
        freeDeliveryThreshold: 0,
        badge: 'طلب مسبق',
        rating: 4.8,
        ratingCount: 342,
    },
    {
        id: 'fallback-2',
        name: 'فرع الحمراء',
        address: 'Al-Hamra 4C · Al-Hamra، جدة 23323',
        city: 'جدة',
        lat: 21.5169,
        lng: 39.2192,
        phone: '',
        status: 'closed',
        openUntil: '03:00 م',
        deliveryAvailable: true,
        minOrder: 40,
        deliveryFee: 0,
        perKmRate: 0,
        freeDeliveryThreshold: 0,
        badge: 'طلب مسبق',
        rating: 4.5,
        ratingCount: 128,
    },
    {
        id: 'fallback-3',
        name: 'خميس مشيط',
        address: '7P98+1RG3 خميس مشيط، المملكة العربية السعودية',
        city: 'خميس مشيط',
        lat: 18.3006,
        lng: 42.7450,
        phone: '',
        status: 'open',
        openUntil: '01:45 ص',
        deliveryAvailable: true,
        minOrder: 40,
        deliveryFee: 0,
        perKmRate: 0,
        freeDeliveryThreshold: 0,
        badge: 'طلب مسبق',
        rating: 4.9,
        ratingCount: 512,
    },
    {
        id: 'fallback-4',
        name: 'سكاكا',
        address: '36G1 7444 طريق الملك فهد، سكاكا 72341464.91 كم',
        city: 'سكاكا',
        lat: 31.3267,
        lng: 37.3440,
        phone: '',
        status: 'closed',
        openUntil: '02:00 م',
        deliveryAvailable: true,
        minOrder: 40,
        deliveryFee: 0,
        perKmRate: 0,
        freeDeliveryThreshold: 0,
        badge: 'طلب مسبق',
        rating: 4.2,
        ratingCount: 89,
    },
    {
        id: 'fallback-5',
        name: 'الريات',
        address: '88YV+QW3 القريات، المملكة العربية السعودية 152.32 كم',
        city: 'القريات',
        lat: 31.3267,
        lng: 37.3440,
        phone: '',
        status: 'closed',
        openUntil: '02:00 م',
        deliveryAvailable: true,
        minOrder: 40,
        deliveryFee: 0,
        perKmRate: 0,
        freeDeliveryThreshold: 0,
        badge: 'طلب مسبق',
        rating: 4.6,
        ratingCount: 204,
    }
];

// ─── HELPERS ──────────────────────────────────────────────────────────────

export function formatTime12h(timeStr?: string, isEn: boolean = false): string {
    if (!timeStr) return '';
    const cleaned = String(timeStr).trim();
    const match = cleaned.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm|ص|م)?$/i);
    if (!match) return timeStr;

    let hours = parseInt(match[1], 10);
    const minutes = match[2];
    const rawPeriod = match[4]?.toLowerCase();

    let period = '';
    if (rawPeriod) {
        const isPm = rawPeriod === 'pm' || rawPeriod === 'م';
        period = isPm ? (isEn ? 'PM' : 'م') : (isEn ? 'AM' : 'ص');
        if (isPm && hours !== 12 && hours < 12) hours += 12;
        if (!isPm && hours === 12) hours = 0;
    } else {
        period = hours >= 12 ? (isEn ? 'PM' : 'م') : (isEn ? 'AM' : 'ص');
    }

    if (hours === 0) {
        hours = 12;
    } else if (hours > 12) {
        hours -= 12;
    }

    const formattedMinutes = minutes === '00' ? '' : `:${minutes}`;
    return `${hours}${formattedMinutes} ${period}`;
}

export function getDistance(coords1: { lat: number; lng: number } | number, coords2: { lat: number; lng: number } | number, lat2?: number, lng2?: number) {
    if (typeof coords1 === 'number' && typeof coords2 === 'number' && lat2 !== undefined && lng2 !== undefined) {
        // Handle legacy lat1, lon1, lat2, lon2 signature
        const lat1 = coords1;
        const lon1 = coords2;
        const toRad = (x: number) => (x * Math.PI) / 180;
        const R = 6371;
        const dLat = toRad(lat2 - lat1);
        const dLon = toRad(lng2 - lon1);
        const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
                  Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
                  Math.sin(dLon / 2) * Math.sin(dLon / 2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        return R * c;
    }
    
    // Handle coords1, coords2 objects
    const c1 = coords1 as { lat: number; lng: number };
    const c2 = coords2 as { lat: number; lng: number };
    const toRad = (x: number) => (x * Math.PI) / 180;
    const R = 6371; // Earth radius in km
    const dLat = toRad(c2.lat - c1.lat);
    const dLng = toRad(c2.lng - c1.lng);
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(toRad(c1.lat)) * Math.cos(toRad(c2.lat)) *
              Math.sin(dLng / 2) * Math.sin(dLng / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    return R * c;
}

export function parseLocationToBranch(node: any, isEn: boolean = false): Branch {
    const addr = node.address || {};
    const googleMapMeta = node.metafields?.find((m: any) => m?.key === 'google_maps')?.value || '';
    

    const computeStatus = (fromKey: string, toKey: string, fromKey2?: string, toKey2?: string) => {
        let st: 'open' | 'closed' = 'closed';
        let ou = '11:00 م';
        
        let riyadhDay = 'Sun';
        try {
            riyadhDay = new Intl.DateTimeFormat('en-US', {
                timeZone: 'Asia/Riyadh',
                weekday: 'short'
            }).format(new Date());
        } catch(e) {}

        let targetFromKey = fromKey;
        let targetToKey = toKey;
        if (riyadhDay === 'Sun') {
            targetFromKey = 'sunday_working_hours_from';
            targetToKey = 'sunday_working_hours_to';
        } else if (riyadhDay === 'Mon') {
            targetFromKey = 'monday_working_hours_from';
            targetToKey = 'monday_working_hours_to';
        } else if (riyadhDay === 'Tue') {
            targetFromKey = 'tuesday_working_hours_from';
            targetToKey = 'tuesday_working_hours_to';
        } else if (riyadhDay === 'Wed') {
            targetFromKey = 'wednesday_working_hours_from';
            targetToKey = 'wednesday_working_hours_to';
        } else if (riyadhDay === 'Thu') {
            targetFromKey = 'thursday_working_hours_from';
            targetToKey = 'thursday_working_hours_to';
        } else if (riyadhDay === 'Fri') {
            targetFromKey = 'friday_working_hours_from';
            targetToKey = 'friday_working_hours_to';
        } else if (riyadhDay === 'Sat') {
            targetFromKey = 'saturday_working_hours_from';
            targetToKey = 'saturday_working_hours_to';
        }

        let hFrom = (node as any)[targetFromKey]?.value || node.metafields?.find((m: any) => m?.key === targetFromKey)?.value;
        let hTo = (node as any)[targetToKey]?.value || node.metafields?.find((m: any) => m?.key === targetToKey)?.value;
        
        if (!hFrom || !hTo) {
            hFrom = (node as any)[fromKey]?.value || node.metafields?.find((m: any) => m?.key === fromKey)?.value;
            hTo = (node as any)[toKey]?.value || node.metafields?.find((m: any) => m?.key === toKey)?.value;
        }
        
        const hFrom2 = fromKey2 ? ((node as any)[fromKey2]?.value || node.metafields?.find((m: any) => m?.key === fromKey2)?.value) : undefined;
        const hTo2 = toKey2 ? ((node as any)[toKey2]?.value || node.metafields?.find((m: any) => m?.key === toKey2)?.value) : undefined;

        if (hFrom && hTo) {
            ou = hTo2 || hTo;
            try {
                // Force Riyadh Time (UTC+3) using a more reliable method
                const now = new Date();
                const riyadhTime = new Intl.DateTimeFormat('en-US', {
                    timeZone: 'Asia/Riyadh',
                    hour: 'numeric',
                    minute: 'numeric',
                    hour12: false
                }).formatToParts(now);
                
                const h = parseInt(riyadhTime.find(p => p.type === 'hour')?.value || '0', 10);
                const m = parseInt(riyadhTime.find(p => p.type === 'minute')?.value || '0', 10);
                const currentMins = h * 60 + m;
                
                const parseTime = (timeStr: string) => {
                    const arMap: {[key: string]: string} = { '٠': '0', '١': '1', '٢': '2', '٣': '3', '٤': '4', '٥': '5', '٦': '6', '٧': '7', '٨': '8', '٩': '9' };
                    let normalized = String(timeStr).trim().toLowerCase().replace(/[٠-٩]/g, d => arMap[d]);
                    
                    const match = normalized.match(/(\d{1,2}):(\d{2})/);
                    if (!match) return -1;
                    
                    let hr = parseInt(match[1], 10);
                    let min = parseInt(match[2], 10);
                    
                    const isPm = normalized.includes('pm') || normalized.includes('م');
                    const isAm = normalized.includes('am') || normalized.includes('ص');
                    
                    if (isPm && hr !== 12) hr += 12;
                    if (isAm && hr === 12) hr = 0;
                    
                    return hr * 60 + min;
                };

                const checkShift = (fromTime: string, toTime: string) => {
                    const fMins = parseTime(fromTime);
                    const tMins = parseTime(toTime);
                    if (fMins === -1 || tMins === -1) return false;
                    
                    if (tMins < fMins) {
                        return currentMins >= fMins || currentMins < tMins;
                    }
                    return currentMins >= fMins && currentMins < tMins;
                };

                const riyadhDay = new Intl.DateTimeFormat('en-US', {
                    timeZone: 'Asia/Riyadh',
                    weekday: 'short'
                }).format(now);

                const workingDaysStr = node.metafields?.find((m: any) => m?.key === 'working_days')?.value || (node as any).working_days?.value || '';
                let isWorkingDay = true;
                if (workingDaysStr) {
                    try {
                        const parsedDays = JSON.parse(workingDaysStr);
                        if (Array.isArray(parsedDays) && parsedDays.length > 0) {
                            isWorkingDay = parsedDays.includes(riyadhDay);
                        }
                    } catch (e) {}
                }

                if (!isWorkingDay) {
                    st = 'closed';
                } else {
                    const openInShift1 = checkShift(hFrom, hTo);
                    const openInShift2 = hFrom2 && hTo2 ? checkShift(hFrom2, hTo2) : false;

                    if (openInShift1 || openInShift2) {
                        st = 'open';
                    }
                }
            } catch (e) {
                console.error('[DPM] Error computing status:', e);
            }
        }
        return { status: st, openUntil: ou };
    };

    const delivery = computeStatus('working_hours_from', 'working_hours_to', 'working_hours_from_shift2', 'working_hours_to_shift2'); 
    const pickup = computeStatus('working_hours_from', 'working_hours_to', 'working_hours_from_shift2', 'working_hours_to_shift2');

    const getMeta = (k: string, fb: any) => {
        let v = (node as any)[k]?.value;
        if (v === undefined) {
            v = node.metafields?.find((m: any) => m?.key === k)?.value;
        }
        if (!v) return fb;
        if (typeof fb === 'number') {
            if (typeof v === 'string' && v.trim().startsWith('{')) {
                try {
                    const parsed = JSON.parse(v) as any;
                    if (parsed.value !== undefined) return parseFloat(parsed.value);
                } catch (e) {}
            }
            const num = parseFloat(v);
            return isNaN(num) ? fb : num;
        }
        return v;
    };

    const nameInArabic = getMeta('name_in_arabic', (node as any).name_in_arabic?.value || (node as any).name_in_arabic || '');
    const displayName = (!isEn && nameInArabic && String(nameInArabic).trim()) ? String(nameInArabic).trim() : (node.name || 'فرع');

    return {
        id: node.id,
        name: displayName,
        rawName: node.name || 'فرع',
        nameInArabic: nameInArabic || '',
        address: [addr.address1, addr.address2].filter(Boolean).join(' - ') || '',
        city: getMeta('city', addr.city || ''),
        lat: getMeta('latitude', addr.latitude || 0),
        lng: getMeta('longitude', addr.longitude || 0),
        phone: getMeta('mobile_number', ''),
        status: 'open',
        openUntil: '11:59 م',
        pickupStatus: pickup.status,
        pickupOpenUntil: pickup.openUntil,
        deliveryOpenUntil: delivery.openUntil,
        deliveryAvailable: true,
        // Unset on every branch today; the shared default keeps this modal and
        // the map pickers' «خارج نطاق التوصيل» in agreement.
        deliveryRadius: effectiveRadiusKm(getMeta('delivery_radius', 0)),
        minOrder: getMeta('minimum_order_value', 0),
        deliveryFee: getMeta('delivery_fee', 0),
        baseDeliveryFee: getMeta('delivery_fee', 0),
        perKmRate: getMeta('per_km_rate', 0),
        timeSlots: getMeta('time_slots', ''),
        freeDeliveryThreshold: getMeta('free_delivery_threshold', 0),
        hoursFrom: (node as any).working_hours_from?.value || node.metafields?.find((m: any) => m?.key === 'working_hours_from')?.value,
        hoursTo: (node as any).working_hours_to?.value || node.metafields?.find((m: any) => m?.key === 'working_hours_to')?.value,
        hoursFromShift2: (node as any).working_hours_from_shift2?.value || node.metafields?.find((m: any) => m?.key === 'working_hours_from_shift2')?.value,
        hoursToShift2: (node as any).working_hours_to_shift2?.value || node.metafields?.find((m: any) => m?.key === 'working_hours_to_shift2')?.value,
        fridayHoursFrom: (node as any).friday_working_hours_from?.value || node.metafields?.find((m: any) => m?.key === 'friday_working_hours_from')?.value,
        fridayHoursTo: (node as any).friday_working_hours_to?.value || node.metafields?.find((m: any) => m?.key === 'friday_working_hours_to')?.value,
        saturdayHoursFrom: (node as any).saturday_working_hours_from?.value || node.metafields?.find((m: any) => m?.key === 'saturday_working_hours_from')?.value,
        saturdayHoursTo: (node as any).saturday_working_hours_to?.value || node.metafields?.find((m: any) => m?.key === 'saturday_working_hours_to')?.value,
        sundayHoursFrom: (node as any).sunday_working_hours_from?.value || node.metafields?.find((m: any) => m?.key === 'sunday_working_hours_from')?.value,
        sundayHoursTo: (node as any).sunday_working_hours_to?.value || node.metafields?.find((m: any) => m?.key === 'sunday_working_hours_to')?.value,
        mondayHoursFrom: (node as any).monday_working_hours_from?.value || node.metafields?.find((m: any) => m?.key === 'monday_working_hours_from')?.value,
        mondayHoursTo: (node as any).monday_working_hours_to?.value || node.metafields?.find((m: any) => m?.key === 'monday_working_hours_to')?.value,
        tuesdayHoursFrom: (node as any).tuesday_working_hours_from?.value || node.metafields?.find((m: any) => m?.key === 'tuesday_working_hours_from')?.value,
        tuesdayHoursTo: (node as any).tuesday_working_hours_to?.value || node.metafields?.find((m: any) => m?.key === 'tuesday_working_hours_to')?.value,
        wednesdayHoursFrom: (node as any).wednesday_working_hours_from?.value || node.metafields?.find((m: any) => m?.key === 'wednesday_working_hours_from')?.value,
        wednesdayHoursTo: (node as any).wednesday_working_hours_to?.value || node.metafields?.find((m: any) => m?.key === 'wednesday_working_hours_to')?.value,
        thursdayHoursFrom: (node as any).thursday_working_hours_from?.value || node.metafields?.find((m: any) => m?.key === 'thursday_working_hours_from')?.value,
        thursdayHoursTo: (node as any).thursday_working_hours_to?.value || node.metafields?.find((m: any) => m?.key === 'thursday_working_hours_to')?.value,
        workingDays: (() => {
            const val = (node as any).working_days?.value || node.metafields?.find((m: any) => m?.key === 'working_days')?.value;
            if (val) {
                try { return JSON.parse(val) as string[]; } catch (e) {}
            }
            return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
        })(),
        badge: getMeta('badge', ''),
        google_maps: getMeta('google_maps', googleMapMeta),
        rating: getMeta('rating', 0),
        ratingCount: getMeta('rating_count', 0),
        hideFromStorefront: getMeta('hide_from_storefront', 'false') === 'true' || getMeta('hide_from_storefront', false) === true,
        branch_id: getMeta('branch_id', ''),
        ax_store_id: getMeta('ax_store_id', ''),
    };
}

export { checkBranchFreeDeliveryInterval } from '~/lib/promo-delivery';

// ─── MAIN COMPONENT ───────────────────────────────────────────────────────

export function DeliveryPickupModal({
    isOpen,
    onClose,
    defaultTab = 'delivery',
    locationsPromise,
    customerPromise,
    locale = 'ar',
    googleMapsKey: propGoogleMapsKey,
    onSelectBranch,
    selectedLocationId,
    selectedAddressName,
}: DeliveryPickupModalProps) {
    const googleMapsKey = propGoogleMapsKey || (typeof window !== 'undefined' ? (window as any).ENV?.PUBLIC_GOOGLE_MAPS_KEY : undefined);

    const isEn = locale === 'en';
    const [activeTab, setActiveTab] = useState<Tab>(defaultTab);
    const [selectedBranch, setSelectedBranch] = useState<string>('');
    const [branchSearch, setBranchSearch] = useState('');
    const [branchSort, setBranchSort] = useState<'distance' | 'rating'>('distance');
    const [userCoords, setUserCoords] = useState<{ lat: number; lng: number } | null>(null);
    const [geoError, setGeoError] = useState<boolean>(false);
    const [isAnimating, setIsAnimating] = useState(false);
    const [adminMetafields, setAdminMetafields] = useState<any[]>([]);
    const location = useLocation();
    const rootData = useRouteLoaderData('root') as any;

    // Memoize the combined promise to prevent Await from re-suspending on every state change (like typing in search or switching tabs)
    const combinedPromise = useMemo(() => Promise.all([locationsPromise, customerPromise]), [locationsPromise, customerPromise]);

    /**
     * Close on navigation — and only on navigation.
     *
     * An effect keyed on the pathname also runs once on mount, and a caller
     * that mounts this component only while it is open (CartSummary does,
     * so that two of these can never race over the same branch selection)
     * mounts it with `isOpen` already true. That mount run called onClose
     * immediately: the modal opened and unmounted in the same commit, so the
     * button in the cart looked dead.
     *
     * Comparing against the path the modal opened on distinguishes the two —
     * a real navigation changes it, mounting does not. Callers that keep the
     * modal permanently mounted, like Header, are unaffected either way.
     */
    const openedAtPathRef = useRef(location.pathname);
    useEffect(() => {
        if (openedAtPathRef.current === location.pathname) return;
        openedAtPathRef.current = location.pathname;
        if (isOpen) {
            onClose();
        }
    }, [location.pathname]);

    useEffect(() => {
        if (isOpen) {
            setActiveTab(defaultTab || 'delivery');
            setIsAnimating(true);
            fetch('/api/locations-meta')
                .then(res => res.json())
                .then((data: any) => { if (data?.locations) setAdminMetafields(data.locations); })
                .catch(err => console.error('Admin metafields fetch error:', err));
            
            // Sync selected branch ID from session
            if (selectedLocationId) {
                setSelectedBranch(selectedLocationId);
            }

            if (navigator.geolocation) {
                navigator.geolocation.getCurrentPosition(
                    (pos) => {
                        setUserCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude });
                        setGeoError(false);
                    },
                    (err) => {
                        setGeoError(true);
                    }
                );
            } else {
                setGeoError(true);
            }
        }
    }, [isOpen]);

    if (!isOpen) return null;

    const mergeWithAdminMeta = (nodes: any[]) => {
        if (!adminMetafields.length) {
            return nodes;
        }

        return nodes.map(n => {
            // Match by ID or name
            const al = adminMetafields.find((a: any) => 
                (a.id && n.id && a.id.includes(n.id.split('/').pop())) || 
                a.name === n.name
            );
            if (al) {
                return { ...n, ...al };
            }
            return n;
        });
    };

    /**
     * Rendered into <body>, not into whatever called it.
     *
     * `z-index` only ranks an element inside its own stacking context, so the
     * overlay's 2147483647 was worth nothing against the header once this
     * modal was mounted from deep inside the cart's layout: the page behind it
     * blurred correctly while the header painted straight over the top of the
     * dialog and clipped its tabs. Opened from Header the same markup happened
     * to land in a context that outranked it, which is why it only ever looked
     * right there.
     *
     * A portal also makes the modal immune to a transformed or filtered
     * ancestor, which would turn `position: fixed` into something anchored to
     * that ancestor rather than to the viewport.
     */
    const overlay = (
        <div className="dpm-overlay" onClick={onClose} dir={isEn ? 'ltr' : 'rtl'}>
            <div
                className={`dpm-container ${isAnimating ? 'dpm-enter' : ''}`}
                onClick={(e) => e.stopPropagation()}
                onAnimationEnd={() => setIsAnimating(false)}
            >
                {/* Close button */}
                <button className="dpm-close" onClick={onClose} aria-label={isEn ? "Close" : "إغلاق"}>
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                </button>

                {/*
                  This used to render two empty divs -- `dpm-loading` has no
                  CSS anywhere -- so the modal opened blank until the branches
                  arrived.
                */}
                <Suspense
                    fallback={
                        <BrandLoaderBlock
                            label={isEn ? 'Loading branches' : 'جاري تحميل الفروع'}
                            className="min-h-[320px] py-12"
                        />
                    }
                >
                    <Await resolve={combinedPromise}>
                        {([locationsData, customerData]: [any, any]) => {
                            const nodes = locationsData?.locations?.nodes || [];
                            
                            // Use Storefront API nodes as the base
                            let enrichedNodes = mergeWithAdminMeta(nodes);
                            
                            // If merging didn't produce results (or backend failed), use Storefront nodes directly
                            if (enrichedNodes.length === 0 && nodes.length > 0) {
                                enrichedNodes = nodes;
                            }
                            
                            // Last fallback: use Admin API nodes if Storefront was empty
                            if (enrichedNodes.length === 0 && adminMetafields.length > 0) {
                                enrichedNodes = adminMetafields;
                            }

                             const rawBranches: Branch[] = enrichedNodes.length > 0
                                 ? enrichedNodes.map((n: any) => parseLocationToBranch(n, isEn))
                                 : FALLBACK_BRANCHES;

                            // Calculate distances (perKmRate disabled, always use base fee)
                            const processedBranches = rawBranches.map(b => {
                                if (userCoords && b.lat && b.lng) {
                                    const dist = getDistance(userCoords, { lat: b.lat, lng: b.lng });
                                    let dynamicFee = b.deliveryFee;
                                    return {
                                        ...b,
                                        distanceKm: dist,
                                        deliveryFee: dynamicFee,
                                        distance: dist > 1 ? `${dist.toFixed(1)} km` : `${(dist * 1000).toFixed(0)} m`
                                    };
                                }
                                return b;
                            });

                            if (branchSort === 'distance' && userCoords) {
                                processedBranches.sort((a, b) => (a.distanceKm || 9999) - (b.distanceKm || 9999));
                            } else if (branchSort === 'rating') {
                                processedBranches.sort((a, b) => (b.rating || 0) - (a.rating || 0));
                            }

                            /**
                             * Hidden branches are removed, not demoted.
                             *
                             * This used to sort them to the bottom, which left
                             * them on screen -- and this list feeds more than
                             * the visible rows: the map pin, the «nearest
                             * branch» calculation and the selection fallbacks
                             * all read it. So a location flagged
                             * `hide_from_storefront` could still be pinned on
                             * the map or chosen as the closest branch, even
                             * while its row was greyed out.
                             *
                             * Dropping it here is the one place that takes it
                             * out of all of them at once.
                             */
                            const visibleBranches = processedBranches.filter(
                                (b) => !b.hideFromStorefront,
                            );

                            return (
                                <ModalContent
                                    activeTab={activeTab}
                                    setActiveTab={setActiveTab}
                                    branches={visibleBranches}
                                    customer={customerData}
                                    selectedBranch={selectedBranch}
                                    setSelectedBranch={setSelectedBranch}
                                    branchSearch={branchSearch}
                                    setBranchSearch={setBranchSearch}
                                    onClose={onClose}
                                    locale={locale}
                                    onSelectBranch={onSelectBranch}
                                    googleMapsKey={googleMapsKey}
                                    branchSort={branchSort}
                                    setBranchSort={setBranchSort}
                                    userCoords={userCoords}
                                    geoError={geoError}
                                    selectedAddressName={selectedAddressName}
                                />
                            );
                        }}
                    </Await>
                </Suspense>
            </div>
        </div>
    );

    // No document during SSR; this only ever opens from a click anyway.
    return typeof document === 'undefined'
        ? overlay
        : createPortal(overlay, document.body);
}

// ─── SUB-COMPONENTS ───────────────────────────────────────────────────────

function normalizeCity(city: string): string {
    const c = (city || '').toLowerCase().trim();
    if (c.includes('riyadh') || c.includes('رياض') || c.includes('12251') || c.includes('13315') || c.includes('14253')) return 'riyadh';
    if (c.includes('abha') || c.includes('أبها') || c.includes('ابها')) return 'abha';
    if (c.includes('jeddah') || c.includes('جدة') || c.includes('جده')) return 'jeddah';
    if (c.includes('khamis') || c.includes('خميس') || c.includes('مشيط')) return 'khamis mushait';
    if (c.includes('dammam') || c.includes('دمام')) return 'dammam';
    if (c.includes('khobar') || c.includes('خبر')) return 'khobar';
    return c;
}

export function detectCityFromAddress(addr: any): string {
    if (!addr) return '';
    const combinedText = [
        addr.city,
        addr.address1,
        addr.address2,
        addr.province,
        addr.company,
        addr.zip,
        addr.firstName,
        addr.lastName
    ].filter(Boolean).join(' ').toLowerCase();

    // Riyadh & neighborhoods & postal codes
    if (
        combinedText.includes('riyadh') || combinedText.includes('رياض') ||
        combinedText.includes('sahafa') || combinedText.includes('صحافة') ||
        combinedText.includes('olaya') || combinedText.includes('عليا') ||
        combinedText.includes('malaz') || combinedText.includes('ملز') ||
        combinedText.includes('yasmin') || combinedText.includes('ياسمين') ||
        combinedText.includes('narjis') || combinedText.includes('نرجس') ||
        combinedText.includes('hittin') || combinedText.includes('حطين') ||
        combinedText.includes('nakheel') || combinedText.includes('نخيل') ||
        combinedText.includes('aqiq') || combinedText.includes('عقيق') ||
        combinedText.includes('rawdah') || combinedText.includes('روضة') ||
        combinedText.includes('diriyah') || combinedText.includes('درعية') ||
        combinedText.includes('sulaimaniyah') || combinedText.includes('سليمانية') ||
        combinedText.includes('12251') || combinedText.includes('13315') || combinedText.includes('14253') || combinedText.includes('11564')
    ) {
        return 'riyadh';
    }

    // Jeddah & neighborhoods
    if (
        combinedText.includes('jeddah') || combinedText.includes('جدة') || combinedText.includes('جده') ||
        combinedText.includes('hamra') || combinedText.includes('حمراء') ||
        combinedText.includes('salamah') || combinedText.includes('سلامة') ||
        combinedText.includes('shati') || combinedText.includes('شاطئ') ||
        combinedText.includes('23323')
    ) {
        return 'jeddah';
    }

    // Abha / Asir
    if (combinedText.includes('abha') || combinedText.includes('أبها') || combinedText.includes('ابها') || combinedText.includes('عسير')) {
        return 'abha';
    }

    // Khamis Mushait
    if (combinedText.includes('khamis') || combinedText.includes('خميس') || combinedText.includes('مشيط')) {
        return 'khamis mushait';
    }

    // Dammam
    if (combinedText.includes('dammam') || combinedText.includes('دمام')) {
        return 'dammam';
    }

    // Khobar
    if (combinedText.includes('khobar') || combinedText.includes('خبر')) {
        return 'khobar';
    }

    return normalizeCity(addr.city);
}

/**
 * Find the branch whose own city or name appears in the address.
 *
 * `detectCityFromAddress` above knows six cities. The chain that used it ended
 * in a hardcoded Riyadh fallback, so an address anywhere the dictionary had not
 * heard of -- السديرية, in القريات, where there IS a branch -- was assigned to
 * Riyadh. Silently, and with a Riyadh delivery fee.
 *
 * A dictionary cannot keep up: there are over a hundred branches across some
 * forty cities, and every one of them is one customer address away from the
 * same bug. So this asks the branch list instead. القريات matches the القريات
 * branch because that branch says so itself, and a branch opened next year
 * works with no code change.
 *
 * Both languages are checked, because the address is written in Arabic and the
 * branch may be named in either.
 *
 * The longest match wins: «الرياض» and «حي الرياض الجديد» should not be decided
 * by list order, and a longer token is the more specific place name. Tokens
 * under four characters are skipped -- short ones match inside unrelated words
 * and would assign a branch on a coincidence.
 */
export function findBranchForAddress(branches: any[], addr: any): any | null {
    if (!addr || !Array.isArray(branches) || branches.length === 0) return null;

    const text = [addr.city, addr.address1, addr.address2, addr.province, addr.company, addr.zip]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

    if (!text.trim()) return null;

    let best: any = null;
    let bestLength = 0;

    for (const branch of branches as any[]) {
        if (!branch || branch.hideFromStorefront) continue;

        const tokens = [branch.city, branch.rawName, branch.nameInArabic, branch.name]
            .filter(Boolean)
            .map((t: any) => String(t).toLowerCase().trim());

        for (const token of tokens) {
            if (token.length < 4) continue;
            if (text.includes(token) && token.length > bestLength) {
                best = branch;
                bestLength = token.length;
            }
        }
    }

    return best;
}

function ModalContent({
    activeTab,
    setActiveTab,
    branches: rawBranchesProp,
    customer,
    selectedBranch,
    setSelectedBranch,
    branchSearch,
    setBranchSearch,
    onClose,
    locale,
    onSelectBranch,
    googleMapsKey,
    branchSort,
    setBranchSort,
    userCoords,
    geoError,
    selectedAddressName,
}: any) {
    const isEn = locale === 'en';
    const rootData = useRouteLoaderData('root') as any;
    const [zoom, setZoom] = useState(14);

    const branches = rawBranchesProp.map((b: any) => ({
        ...b,
        status: (activeTab === 'pickup' && b.pickupStatus) ? b.pickupStatus : (b.deliveryStatus || b.status),
        openUntil: (activeTab === 'pickup' && b.pickupOpenUntil) ? b.pickupOpenUntil : (b.deliveryOpenUntil || b.openUntil),
    }));

    /**
     * «إضافة عنوان جديد» opens the form here instead of navigating.
     *
     * It used to be a <Link> to /account/addresses that closed this modal. A
     * shopper partway through the cake builder lost the page they were on and
     * had to find their way back -- the builder keeps a localStorage copy of
     * the design only because of that detour. The form now takes over this
     * panel and hands the new address straight back.
     *
     * This state belongs to ModalContent, not to DeliveryPickupModal: the list
     * and the panel that renders the form are both here. It also means a closed
     * modal forgets a half-filled form for free, because the parent drops this
     * component entirely when `isOpen` goes false.
     */
    const [isAddingAddress, setIsAddingAddress] = useState(false);
    /**
     * Addresses created during this modal's life.
     *
     * `customerPromise` resolved once, before the new address existed, and
     * nothing here re-runs that loader, so a freshly saved address would not
     * appear in the list it was saved from. Held locally and merged below.
     */
    const [newAddresses, setNewAddresses] = useState<any[]>([]);
    /** Where the shopper's pin currently sits, while the form is open. */
    const [addrDraft, setAddrDraft] = useState<{address: string; city: string; lat: number; lng: number} | null>(null);
    /**
     * The picker goes in whichever pane is actually visible.
     *
     * `.dpm-map-area` is `display: none` below 768px, so on a phone the left
     * pane cannot host it -- the picker renders above the fields instead. CSS
     * alone cannot move a React subtree, and mounting it twice would run two
     * Google maps and two geocoders against the same draft.
     */
    const [hasMapPane, setHasMapPane] = useState(true);
    useEffect(() => {
        if (typeof window === 'undefined' || !window.matchMedia) return;
        const mq = window.matchMedia('(min-width: 769px)');
        const sync = () => setHasMapPane(mq.matches);
        sync();
        mq.addEventListener('change', sync);
        return () => mq.removeEventListener('change', sync);
    }, []);

    /** One picker, wherever it lands. */
    const locationPicker = googleMapsKey ? (
        <LocationPicker
            googleMapsKey={googleMapsKey}
            isEn={isEn}
            initialCoords={userCoords}
            onChange={setAddrDraft}
            stacked={!hasMapPane}
        />
    ) : null;

    const customerObj = customer?.customer || customer || {};
    /**
     * A guest has no customer record, so nothing to save an address to: the
     * save came back «Unauthorized». Guests get a sign-in link instead of the
     * form, and return here afterwards (the redirectTo contract).
     */
    const isSignedIn = !!(customerObj?.id || customerObj?.data?.customer?.id);
    /** شقة / منزل / مكتب per saved address; see ~/lib/address-types. */
    const addressTypes = useAddressTypes(isSignedIn);
    const here = useLocation();
    const signInHref = `${isEn ? '/en' : ''}/account/login?redirectTo=${encodeURIComponent(here.pathname + here.search)}`;
    const loadedAddresses = customerObj?.addresses?.nodes || customerObj?.data?.customer?.addresses?.nodes || [];

    /**
     * The shopper's default address, as Shopify holds it.
     *
     * Read from the same object the list comes from, with the root loader as a
     * second source for the paths that hand this modal a bare customer.
     */
    const defaultAddressId =
        customerObj?.defaultAddress?.id ||
        customerObj?.data?.customer?.defaultAddress?.id ||
        rootData?.customer?.defaultAddress?.id ||
        null;
    /**
     * A new address goes FIRST, where the shopper is looking.
     *
     * It used to be appended after the saved ones, so with four or five
     * addresses it landed below the fold: selected, on the map, but not in
     * sight — and only a reload (which lists newest first) showed it.
     */
    const addresses = useMemo(
        () => [
            // Anything saved in this modal that the loader has not seen yet.
            ...newAddresses
                .filter(
                    (fresh: any) =>
                        !loadedAddresses.some((known: any) => sameAddressId(known?.id, fresh?.id)),
                )
                .reverse(),
            /**
             * Once the loader has the new address, its copy replaces ours --
             * but a copy read right after saving can lack coordinates (Shopify
             * has not geocoded it yet), while ours carries the map pin the
             * save returned. Keep the pin, or the branch is matched by city
             * name instead of distance.
             */
            ...loadedAddresses.map((known: any) => {
                if (addressCoords(known)) return known;
                const fresh = newAddresses.find((a: any) => sameAddressId(a?.id, known?.id));
                const pin = fresh ? addressCoords(fresh) : null;
                return pin ? {...known, latitude: pin.lat, longitude: pin.lng} : known;
            }),
        ],
        [loadedAddresses, newAddresses],
    );

    /** Save done: show it, select it, and go back to the list. */
    /**
     * Opening or closing the form starts it at the top.
     *
     * The list and the form share one scrolling panel, and «إضافة عنوان» sits
     * at the bottom of the list -- so on a phone the form opened at the
     * scroll position of that button: fields and Save in view, the map and
     * the heading above it scrolled out of sight, as if the form had no map.
     */
    const panelBodyRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (panelBodyRef.current) panelBodyRef.current.scrollTop = 0;
    }, [isAddingAddress]);

    /** Closing the form drops the pin with it. */
    const closeAddressForm = React.useCallback(() => {
        setIsAddingAddress(false);
        setAddrDraft(null);
    }, []);

    const [justAddedId, setJustAddedId] = useState<string | null>(null);

    const handleAddressCreated = React.useCallback((addr: any) => {
        if (!addr?.id) return;
        setNewAddresses((prev) =>
            prev.some((a) => sameAddressId(a?.id, addr.id)) ? prev : [...prev, addr],
        );
        setSelectedBranch(addr.id);
        setJustAddedId(addr.id);
        setIsAddingAddress(false);
        setAddrDraft(null);
    }, [setSelectedBranch]);

    /** Bring the new row into view once the list is back on screen. */
    useEffect(() => {
        if (!justAddedId || isAddingAddress) return;
        const frame = requestAnimationFrame(() => {
            const rows = document.querySelectorAll<HTMLElement>('[data-address-id]');
            for (const row of rows) {
                if (sameAddressId(row.dataset.addressId, justAddedId)) {
                    row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
                    break;
                }
            }
            setJustAddedId(null);
        });
        return () => cancelAnimationFrame(frame);
    }, [justAddedId, isAddingAddress]);
    
    /**
     * Address ids are compared with `sameAddressId`, never `===`.
     *
     * A MailingAddress id carries a per-query `customer_access_token` in its
     * query string, so the SAME address read twice comes back under two
     * different id strings. `baseAddressId` strips that; `sameAddressId`
     * compares what is left.
     *
     * Only the session lookup below used it. Everything else on the delivery
     * side -- this validity gate, `currentAddress`, the row highlight, and the
     * confirm handler -- compared raw ids, and that is the delivery bug people
     * kept hitting:
     *
     *   1. Shopper opens the modal and taps a different address. `selectedBranch`
     *      holds that address's id, with the token it was read under.
     *   2. Anything revalidates root -- a cart line change, the delivery quote,
     *      the location fetcher -- so `rootData.customer` is a NEW promise.
     *      `combinedPromise` changes, `Await` re-resolves, and every address
     *      comes back with a NEW token, so a new id string.
     *   3. `isValidAddress` is now false for an address the shopper is looking
     *      at and has selected. The chain falls through to the session's
     *      `selectedAddressId` -- which is the address they were trying to move
     *      AWAY from -- and the selection silently snaps back to it.
     *
     * So the modal undid the choice, using the previous choice, a beat after it
     * was made. Intermittent, because it needs a revalidation to land between
     * picking and confirming -- which is most of the time on the cart page, and
     * more so on a phone. The branch side is unaffected: location gids carry no
     * token.
     */
    let effectiveSelectedBranch = selectedBranch;
    if (activeTab === 'delivery') {
        let isValidAddress = addresses.some((a: any) => sameAddressId(a.id, selectedBranch));
        
        /**
         * Which saved address is the selected one.
         *
         * The id settles it. This used to match the session's
         * `selectedAddressName` -- the customer's own full name -- against
         * each address's `address1` or `firstName` by substring, so with two
         * addresses saved under the same name `find` returned whichever came
         * first. The modal highlighted one address while the header pill named
         * another, and confirming sent the wrong one.
         *
         * The name match survives as a fallback for sessions that predate the
         * id being stored.
         */
        const sessionAddressId = rootData?.selectedAddressId;

        if (!isValidAddress && sessionAddressId) {
            /**
             * Compared without the query string: a MailingAddress id carries a
             * per-query `customer_access_token`, so the same address read twice
             * has two different ids and exact equality never matches.
             */
            const byId = addresses.find((a: any) => sameAddressId(a.id, sessionAddressId));
            if (byId) {
                effectiveSelectedBranch = byId.id;
                isValidAddress = true;
            }
        }

        if (!isValidAddress && selectedAddressName) {
            const matchedAddress = addresses.find((a: any) => 
                selectedAddressName.includes(a.address1) || 
                selectedAddressName.includes(a.firstName)
            );
            if (matchedAddress) {
                effectiveSelectedBranch = matchedAddress.id;
                isValidAddress = true;
            }
        }
        
        /**
         * Nothing above matched, so nothing this shopper has done tells us
         * which address to open on. Their DEFAULT is the answer; it was not
         * consulted at all, and this fell straight to `addresses[0]` — the
         * first address Shopify happened to return, which is creation order.
         * So an old address the shopper had long since stopped using was
         * pre-selected over the one they had actually marked as default, and
         * confirming without noticing sent the order there.
         *
         * Index zero survives only for a shopper with no default set.
         */
        if (!isValidAddress) {
            const byDefault = defaultAddressId
                ? addresses.find((a: any) => sameAddressId(a.id, defaultAddressId))
                : undefined;
            effectiveSelectedBranch = byDefault?.id || addresses[0]?.id || '';
        }
    } else {
        const isValidBranch = branches.some((b: any) => b.id === selectedBranch && !b.hideFromStorefront);
        if (!isValidBranch) {
            // First check if user coords exist (GPS enabled), it will be branches[0] which is already sorted by nearest
            // If no GPS, try to find Al Olaya branch as the fallback default
            let fallbackBranch = branches[0];
            if (!userCoords || geoError) {
                const olayaBranch = branches.find((b: any) => 
                    !b.hideFromStorefront && 
                    (b.name.includes('العليا') || b.name.toLowerCase().includes('olaya'))
                );
                if (olayaBranch) {
                    fallbackBranch = olayaBranch;
                }
            }
            
            const firstActiveBranch = fallbackBranch?.hideFromStorefront ? branches.find((b: any) => !b.hideFromStorefront) : fallbackBranch;
            effectiveSelectedBranch = firstActiveBranch?.id || branches[0]?.id || '';
        }
    }

    const currentAddress = activeTab === 'delivery' ? addresses.find((a: any) => sameAddressId(a.id, effectiveSelectedBranch)) : null;
    const currentBranch = branches.find((b: any) => b.id === effectiveSelectedBranch) || branches[0];
    const isUserAddressSelected = activeTab === 'delivery' && !!currentAddress;

    const [hasAutoSelected, setHasAutoSelected] = useState(false);

    /**
     * Coordinates for saved addresses that have none (typed at Shopify
     * checkout, not pinned on our map, and not yet geocoded by Shopify), keyed
     * by address id. Without them the branch fell back to the city -- «الرياض»
     * -> العليا -- which sent SDN-1574 (منفوحة) 10.8 km away instead of to
     * Al Aziziyah at 4.5 km. Looked up as soon as such an address is selected,
     * so the coverage note and the map are right before the shopper confirms.
     */
    const [lookedUp, setLookedUp] = useState<Record<string, { lat: number; lng: number } | null>>({});
    const [confirming, setConfirming] = useState(false);
    const [confirmError, setConfirmError] = useState<string | null>(null);
    const lookupKey = currentAddress ? String(currentAddress.id) : '';
    const needsLookup = isUserAddressSelected && !!currentAddress && !addressCoords(currentAddress);

    useEffect(() => {
        setConfirmError(null);
        if (!needsLookup || !googleMapsKey || lookupKey in lookedUp) return;
        let cancelled = false;
        geocodeAddressText(currentAddress, googleMapsKey, isEn).then((coords) => {
            if (!cancelled) setLookedUp((prev) => ({ ...prev, [lookupKey]: coords }));
        });
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [lookupKey, needsLookup, googleMapsKey]);

    // Auto-select nearest branch when coords are detected
    useEffect(() => {
        if (userCoords && !hasAutoSelected && activeTab === 'pickup' && branches.length > 0) {
            // Only auto-select if there isn't already a valid saved branch
            const isValidSavedBranch = branches.some((b: any) => b.id === selectedBranch);
            if (!isValidSavedBranch) {
                setSelectedBranch(branches[0].id);
            }
            setHasAutoSelected(true);
        }
    }, [userCoords, hasAutoSelected, activeTab, branches, selectedBranch, setSelectedBranch]);

    /*
      Open on the shopper's default address when they have not chosen one yet.

      This has to agree with the fallback chain above, or the two fight: that
      one resolves the default and this one would put index zero straight back.
    */
    useEffect(() => {
        if (!selectedBranch && activeTab === 'delivery' && addresses.length > 0) {
            const byDefault = defaultAddressId
                ? addresses.find((a: any) => sameAddressId(a.id, defaultAddressId))
                : undefined;
            setSelectedBranch(byDefault?.id || addresses[0].id);
        }
    }, [selectedBranch, activeTab, addresses, defaultAddressId, setSelectedBranch]);



    /**
     * Hidden means hidden, not greyed out.
     *
     * `hide_from_storefront` was honoured everywhere except here: the branch
     * was still rendered, at 40% opacity, disabled, sorted to the bottom and
     * labelled «غير متوفر». That is a reasonable thing to do for a branch that
     * is temporarily out of service, but it is not what the flag is for -- it
     * is set on locations a shopper should never be shown at all, like
     * Shopify's default «Shop location», which is a fulfilment record rather
     * than a real branch anyone can visit.
     *
     * Excluded from the list entirely now. Everything else that reads the flag
     * already assumed this: root resets a stored branch that turns out to be
     * hidden, and the selection logic above picks the first non-hidden branch
     * as a fallback -- so nothing here can strand a shopper on one.
     */
    const filteredBranches = branches.filter((b: any) =>
        !b.hideFromStorefront &&
        (b.name.toLowerCase().includes(branchSearch.toLowerCase()) ||
         b.city.toLowerCase().includes(branchSearch.toLowerCase()))
    );

    /**
     * What the map shows: the selected address, else the selected branch.
     * Coordinates when Shopify resolved them; otherwise the address text for
     * Google to find. `PointMap` pans between them instead of reloading.
     */
    const addressPin =
        isUserAddressSelected && currentAddress
            ? addressCoords(currentAddress) || lookedUp[lookupKey] || null
            : null;
    const mapPoint =
        isUserAddressSelected && currentAddress
            ? addressPin
            : currentBranch?.lat && currentBranch?.lng
                ? { lat: Number(currentBranch.lat), lng: Number(currentBranch.lng) }
                : null;
    const mapQuery =
        isUserAddressSelected && currentAddress && !addressPin
            ? `${currentAddress.address1}, ${currentAddress.city}, Saudi Arabia`
            : undefined;
    const mapZoom = isUserAddressSelected ? 16 : zoom;

    return (
        <>
            <div className="dpm-map-area">
                {isAddingAddress && hasMapPane ? (
                    /**
                     * The pane already showed a map; while the form is open it
                     * shows the one the shopper is steering, instead of the
                     * address they are replacing.
                     */
                    locationPicker
                ) : (
                <>
                {googleMapsKey ? (
                    <PointMap
                        googleMapsKey={googleMapsKey}
                        isEn={isEn}
                        point={mapPoint}
                        query={mapQuery}
                        zoom={mapZoom}
                    />
                ) : null}

                {(currentBranch || currentAddress) && (
                    <div className="dpm-map-floating-card animate-slide-up">
                        <div className="dpm-map-floating-icon">
                            {isUserAddressSelected ? (
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 9l9-7 9 7v11a2 2 0 01-2 2H5a2 2 0 01-2-2z" /><polyline points="9 22 9 12 15 12 15 22" /></svg>
                            ) : (
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z" /><circle cx="12" cy="10" r="3" /></svg>
                            )}
                        </div>
                        <div className="flex-1 min-w-0">
                            <h4 className="text-lg font-bold text-[#234745] mb-1 truncate">
                                {isUserAddressSelected
                                    ? (() => {
                                        const t = addressTypeFor(addressTypes, currentAddress.id);
                                        return t
                                            ? addressTypeLabel(t, isEn)
                                            : currentAddress.firstName + ' ' + currentAddress.lastName;
                                    })()
                                    : currentBranch.name}
                            </h4>
                            <p className="text-sm text-gray-500 leading-tight line-clamp-2">
                                {isUserAddressSelected ? currentAddress.address1 : currentBranch.address}
                            </p>
                            <div className="flex items-center gap-3 mt-2">
                                <span className={`dpm-status-tag ${isUserAddressSelected ? 'status-open' : (currentBranch.status === 'open' ? 'status-open' : 'status-closed')}`}>
                                    {isUserAddressSelected ? (isEn ? 'Deliver Here' : 'توصيل لهنا') : (currentBranch.status === 'open' ? (isEn ? 'Open' : 'مفتوح') : (isEn ? 'Closed' : 'مغلق'))}
                                </span>
                                {!isUserAddressSelected && currentBranch.distance && <span className="text-xs font-bold text-gray-400">{currentBranch.distance}</span>}
                            </div>
                        </div>
                    </div>
                )}
                </>
                )}
            </div>

            <div className="dpm-side-panel">
                <div className="dpm-header-tabs">
                    {/*
                      Switching tabs changes the VIEW, not the selection.

                      Both buttons used to reset the selection to the first row
                      of the tab being opened -- `setSelectedBranch(addresses[0]?.id || '')`
                      here and `branches[0]?.id` on the pickup button. So a
                      shopper collected on التخصصي who tapped «توصيل» to look at
                      delivery and tapped «استلام» straight back came back
                      selected on العليا, silently, and confirming then moved
                      their branch to one they never chose. On mobile that round
                      trip is the normal way to look at both options, because
                      the map -- the other place the selection is visible -- is
                      `display: none` below 768px, so nothing on screen showed
                      the branch changing underneath them.

                      The reset was also redundant. `effectiveSelectedBranch`
                      above already confines the selection to the active tab's
                      domain on every render, non-destructively: an id that is
                      not an address falls back to the session address, then
                      the shopper's default, under delivery, and an id that is not a
                      branch falls back to the nearest branch or العليا under
                      pickup. That value -- not `selectedBranch` -- is what
                      renders the highlight, what enables the confirm button and
                      what the confirm handler reads, so leaving `selectedBranch`
                      alone here changes nothing except that returning to a tab
                      returns you to what you had picked on it.
                    */}
                    <div className="dpm-tabs-toggle">
                        <button
                            className={`dpm-tab-btn ${activeTab === 'delivery' ? 'active' : ''}`}
                            onClick={() => { closeAddressForm(); setActiveTab('delivery'); }}
                        >
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M1 3h15v13H1zM16 8h4l3 3v5h-7V8z" /><circle cx="5.5" cy="18.5" r="2.5" /><circle cx="18.5" cy="18.5" r="2.5" /></svg>
                            {isEn ? 'Delivery' : 'توصيل'}
                        </button>
                        <button
                            className={`dpm-tab-btn ${activeTab === 'pickup' ? 'active' : ''}`}
                            onClick={() => { closeAddressForm(); setActiveTab('pickup'); }}
                        >
                            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M3 9l9-7 9 7v11a2 2 0 01-2 2H5a2 2 0 01-2-2z" /><polyline points="9 22 9 12 15 12 15 22" /></svg>
                            {isEn ? 'Pickup' : 'استلام'}
                        </button>
                    </div>
                </div>



                {activeTab === 'pickup' && !isAddingAddress && (
                    <div className="dpm-search-box animate-fade-in">
                        {geoError && (
                            <div className="text-[11px] text-[#E17A43] bg-[#E17A43]/10 px-3 py-2.5 rounded-[12px] font-bold mb-3 flex flex-col gap-1.5 text-right">
                                <div className="flex items-center gap-2">
                                    <svg className="w-4 h-4 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2"><path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>
                                    <span>{isEn ? 'Location access was not allowed.' : 'لم يتم السماح بتحديد الموقع.'}</span>
                                </div>
                                <span className="text-gray-600 font-normal">
                                    {isEn ? 'Please select your branch below or choose Global Stock above.' : 'يرجى اختيار الفرع يدوياً أدناه أو اختيار المخزون العالمي أعلاه.'}
                                </span>
                            </div>
                        )}
                        <div className="dpm-search-input-wrapper">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#bbb" strokeWidth="2.5"><circle cx="11" cy="11" r="8" /><line x1="21" y1="21" x2="16.65" y2="16.65" /></svg>
                            <input
                                type="text"
                                placeholder={isEn ? "Search for branch..." : "ابحث عن فرع..."}
                                value={branchSearch}
                                onChange={(e) => setBranchSearch(e.target.value)}
                                className="dpm-search-field"
                            />
                        </div>
                        <div className="flex items-center gap-2 mt-3">
                            <button 
                                onClick={() => setBranchSort('distance')}
                                className={`px-3 py-1.5 rounded-full text-[10px] font-bold transition-all ${branchSort === 'distance' ? 'bg-[#234745] text-white' : 'bg-gray-100 text-gray-400'}`}
                            >
                                {isEn ? 'Nearby' : 'الأقرب'}
                            </button>
                            <button 
                                onClick={() => setBranchSort('rating')}
                                className={`px-3 py-1.5 rounded-full text-[10px] font-bold transition-all ${branchSort === 'rating' ? 'bg-[#234745] text-white' : 'bg-gray-100 text-gray-400'}`}
                            >
                                {isEn ? 'Top Rated' : 'الأعلى تقييماً'}
                            </button>
                        </div>
                    </div>
                )}

                <div className="dpm-panel-body" ref={panelBodyRef}>
                    {isAddingAddress ? (
                        /*
                         * The panel already pads 16px each side on phones; a second
                         * 16px here left the map and fields in a narrow column.
                         */
                        <div className="px-0 py-3 md:p-4 animate-fade-in">
                            <button
                                type="button"
                                onClick={closeAddressForm}
                                className="flex items-center gap-2 text-[13px] font-bold text-[#234745] mb-3 md:mb-4 hover:underline"
                            >
                                <span aria-hidden="true">{isEn ? '\u2190' : '\u2192'}</span>
                                {isEn ? 'Back to addresses' : 'العودة إلى العناوين'}
                            </button>
                            <h3 className="text-[16px] font-bold text-[#234745] mb-3 md:mb-4">
                                {isEn ? 'Add New Address' : 'إضافة عنوان جديد'}
                            </h3>
                            {googleMapsKey ? (
                                <>
                                    {!hasMapPane && (
                                        <div className="w-full mb-4">
                                            {locationPicker}
                                        </div>
                                    )}
                                    <AddressForm
                                        type="create"
                                        googleMapsKey={googleMapsKey}
                                        isEn={isEn}
                                        showHeading={false}
                                        mode="embedded"
                                        location={addrDraft}
                                        recipient={customerObj?.data?.customer || customerObj}
                                        onSuccess={handleAddressCreated}
                                        onClose={closeAddressForm}
                                    />
                                </>
                            ) : (
                                /**
                                 * No maps key, no map validation -- and the form
                                 * refuses to save a new address without it. The
                                 * old link out is the honest fallback here.
                                 */
                                <Link
                                    to={isEn ? '/en/account/addresses' : '/account/addresses'}
                                    onClick={onClose}
                                    className="inline-block px-6 py-3 bg-[#234745] !text-white rounded-xl font-bold text-sm"
                                    style={{ color: '#ffffff' }}
                                >
                                    {isEn ? 'Add New Address' : 'إضافة عنوان جديد'}
                                </Link>
                            )}
                        </div>
                    ) : activeTab === 'delivery' ? (
                        <div className="p-4 animate-fade-in">
                            <h3 className="text-xs font-bold text-gray-400 mb-4 uppercase tracking-widest">{isEn ? 'Your Addresses' : 'عناوينك المسجلة'}</h3>
                            {addresses.length > 0 ? (
                                addresses.map((addr: any) => (
                                    <button
                                        key={addr.id}
                                        data-address-id={addr.id}
                                        className={`w-full p-5 mb-3 text-start border-2 rounded-2xl transition-all ${sameAddressId(effectiveSelectedBranch, addr.id) ? 'border-[#234745] bg-[#fcfaf5]' : 'border-gray-50 hover:border-gray-200 bg-white'}`}
                                        onClick={() => setSelectedBranch(addr.id)}
                                    >
                                        <div className="flex justify-between items-center mb-1">
                                            {(() => {
                                                const t = addressTypeFor(addressTypes, addr.id);
                                                return t ? (
                                                    <p className="font-bold text-[#234745] inline-flex items-center gap-1.5">
                                                        <AddressTypeIcon type={t} size={17} />
                                                        {addressTypeLabel(t, isEn)}
                                                        <span className="font-normal text-[13px] text-gray-400">· {addr.firstName} {addr.lastName}</span>
                                                    </p>
                                                ) : (
                                                    <p className="font-bold text-[#234745]">{addr.firstName} {addr.lastName}</p>
                                                );
                                            })()}
                                            {sameAddressId(effectiveSelectedBranch, addr.id) && <div className="w-2 h-2 rounded-full bg-[#234745]" />}
                                        </div>
                                        <p className="text-sm text-gray-500 truncate">{addr.address1}</p>
                                        <p className="text-xs text-gray-400 mt-1">{addr.city}</p>
                                    </button>
                                ))
                            ) : (
                                <div className="text-center py-10">
                                    <div className="w-16 h-16 bg-gray-50 rounded-full flex items-center justify-center mx-auto mb-4">
                                        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#ccc" strokeWidth="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z" /><circle cx="12" cy="10" r="3" /></svg>
                                    </div>
                                    {isSignedIn ? (
                                        <>
                                            <p className="text-sm text-gray-400 mb-3">{isEn ? 'No addresses found' : 'لم يتم العثور على عناوين'}</p>
                                            <button
                                                type="button"
                                                onClick={() => setIsAddingAddress(true)}
                                                className="inline-block px-6 py-3 bg-[#234745] !text-white rounded-xl font-bold text-sm mt-3 transition-colors hover:bg-[#1a3533]"
                                                style={{ color: '#ffffff' }}
                                            >
                                                {isEn ? 'Add New Address' : 'إضافة عنوان جديد'}
                                            </button>
                                        </>
                                    ) : (
                                        <>
                                            <p className="text-sm text-gray-400 mb-3">{isEn ? 'Sign in to add a delivery address' : 'سجّل الدخول لإضافة عنوان التوصيل'}</p>
                                            <Link
                                                to={signInHref}
                                                onClick={onClose}
                                                className="inline-block px-6 py-3 bg-[#234745] !text-white rounded-xl font-bold text-sm mt-3 transition-colors hover:bg-[#1a3533]"
                                                style={{ color: '#ffffff' }}
                                            >
                                                {isEn ? 'Sign in' : 'تسجيل الدخول'}
                                            </Link>
                                        </>
                                    )}
                                </div>
                            )}
                            {addresses.length > 0 && (
                                <div className="mt-4 px-1">
                                    <button
                                        type="button"
                                        onClick={() => setIsAddingAddress(true)}
                                        className="w-full py-4 flex items-center justify-center gap-2 border-2 border-dashed border-gray-200 rounded-2xl font-bold text-sm transition-all"
                                        style={{ color: '#234745' }}
                                    >
                                        <span className="text-xl">+</span>
                                        {isEn ? 'Add Another Address' : 'إضافة عنوان آخر'}
                                    </button>
                                </div>
                            )}
                        </div>
                    ) : (
                        <div className="animate-fade-in">
                            {filteredBranches.map((branch: any) => (
                                <button
                                    key={branch.id}
                                    disabled={branch.hideFromStorefront}
                                    className={`dpm-branch-item ${effectiveSelectedBranch === branch.id ? 'selected' : ''} ${branch.hideFromStorefront ? 'opacity-40 cursor-not-allowed pointer-events-none bg-gray-50 border-gray-100 shadow-none' : ''}`}
                                    onClick={() => setSelectedBranch(branch.id)}
                                >
                                    <div className="dpm-branch-header">
                                        <h4 className="dpm-branch-name">{branch.name}</h4>
                                        {branch.hideFromStorefront ? (
                                            <span className="dpm-status-tag status-closed">
                                                {isEn ? 'Unavailable' : 'غير متوفر'}
                                            </span>
                                        ) : (
                                            <span className={`dpm-status-tag ${branch.status === 'open' ? 'status-open' : 'status-closed'}`}>
                                                {branch.status === 'open' ? (isEn ? 'Open' : 'مفتوح') : (isEn ? 'Closed' : 'مغلق')}
                                            </span>
                                        )}
                                    </div>
                                    <div className="dpm-branch-meta">
                                        <div className="dpm-meta-row">
                                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0118 0z" /><circle cx="12" cy="10" r="3" /></svg>
                                            <span className="truncate">{branch.address}</span>
                                        </div>
                                        <div className="dpm-meta-row">
                                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></svg>
                                             <span dir={isEn ? "ltr" : "rtl"}>
                                                 {(() => {
                                                     const day = new Intl.DateTimeFormat('en-US', {
                                                         timeZone: 'Asia/Riyadh',
                                                         weekday: 'short'
                                                     }).format(new Date());

                                                     let from = branch.hoursFrom;
                                                     let to = branch.hoursTo;
                                                     if (day === 'Sun' && branch.sundayHoursFrom && branch.sundayHoursTo) {
                                                         from = branch.sundayHoursFrom;
                                                         to = branch.sundayHoursTo;
                                                     } else if (day === 'Mon' && branch.mondayHoursFrom && branch.mondayHoursTo) {
                                                         from = branch.mondayHoursFrom;
                                                         to = branch.mondayHoursTo;
                                                     } else if (day === 'Tue' && branch.tuesdayHoursFrom && branch.tuesdayHoursTo) {
                                                         from = branch.tuesdayHoursFrom;
                                                         to = branch.tuesdayHoursTo;
                                                     } else if (day === 'Wed' && branch.wednesdayHoursFrom && branch.wednesdayHoursTo) {
                                                         from = branch.wednesdayHoursFrom;
                                                         to = branch.wednesdayHoursTo;
                                                     } else if (day === 'Thu' && branch.thursdayHoursFrom && branch.thursdayHoursTo) {
                                                         from = branch.thursdayHoursFrom;
                                                         to = branch.thursdayHoursTo;
                                                     } else if (day === 'Fri' && branch.fridayHoursFrom && branch.fridayHoursTo) {
                                                         from = branch.fridayHoursFrom;
                                                         to = branch.fridayHoursTo;
                                                     } else if (day === 'Sat' && branch.saturdayHoursFrom && branch.saturdayHoursTo) {
                                                         from = branch.saturdayHoursFrom;
                                                         to = branch.saturdayHoursTo;
                                                     }

                                                     const s1 = from && to ? `${formatTime12h(from, isEn)} - ${formatTime12h(to, isEn)}` : '';
                                                     const s2 = branch.hoursFromShift2 && branch.hoursToShift2 ? `${formatTime12h(branch.hoursFromShift2, isEn)} - ${formatTime12h(branch.hoursToShift2, isEn)}` : '';
                                                     return s1 && s2 ? `${s1} & ${s2}` : s1 || (isEn ? `Until ${formatTime12h(branch.openUntil, isEn)}` : `حتى ${formatTime12h(branch.openUntil, isEn)}`);
                                                 })()}
                                             </span>
                                            {branch.distance && (
                                                <>
                                                    <span className="mx-1">•</span>
                                                    <span className="font-bold text-[#234745]">{branch.distance}</span>
                                                </>
                                            )}
                                            {(() => {
                                                const branchReviews = (rootData?.reviews?.nodes || []).map((node: any) => {
                                                    const f: any = {};
                                                    node.fields?.forEach((field: any) => f[field.key] = field.value);
                                                    return f;
                                                }).filter((r: any) => {
                                                    const rLoc = r.location_id || '';
                                                    const bId = branch.id || '';
                                                    return rLoc && bId && (rLoc === bId || rLoc.split('/').pop() === bId.split('/').pop());
                                                });

                                                const calcRating = branchReviews.length > 0
                                                    ? branchReviews.reduce((acc: number, r: any) => acc + (parseFloat(r.branch_rating || r.rating || 0)), 0) / branchReviews.length
                                                    : 0;

                                                const displayRating = Number(branch.rating) > 0 ? Number(branch.rating) : calcRating;
                                                const displayCount = Number(branch.ratingCount) > 0 ? Number(branch.ratingCount) : branchReviews.length;

                                                if (displayRating <= 0) return null;

                                                return (
                                                    <>
                                                        <span className="mx-1">•</span>
                                                        <span className="flex items-center gap-1 font-bold text-[#F3C22F]">
                                                            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" /></svg>
                                                            {displayRating.toFixed(1)} {displayCount > 0 && <span className="text-gray-400 font-normal text-[10px]">({displayCount})</span>}
                                                        </span>
                                                    </>
                                                );
                                            })()}
                                        </div>
                                    </div>
                                    {/* Pickup-specific info badges */}
                                    <div className="dpm-branch-delivery-info">
                                        {branch.minOrder > 0 && (
                                            <span className="dpm-info-badge dpm-info-badge--min">
                                                {isEn ? `Min Order: ${branch.minOrder} SAR` : `الحد الأدنى للطلب: ${branch.minOrder} ر.س`}
                                            </span>
                                        )}
                                    </div>
                                </button>
                            ))}
                        </div>
                    )}
                </div>

                {!isAddingAddress && (
                <div className="dpm-footer-action">
                    {confirmError && (
                        <div
                            role="alert"
                            className="mb-3 flex items-start gap-2 rounded-xl border border-red-100 bg-red-50 px-3 py-2.5 text-start"
                        >
                            <span className="!text-[13px] !leading-5 !text-red-700 flex-1">{confirmError}</span>
                            <button
                                type="button"
                                onClick={() => { setConfirmError(null); setIsAddingAddress(true); }}
                                className="shrink-0 whitespace-nowrap rounded-lg bg-white px-3 py-1.5 !text-[12px] font-bold !text-[#234745] border border-[#234745]/15"
                            >
                                {isEn ? 'Add address' : 'إضافة عنوان'}
                            </button>
                        </div>
                    )}
                    <button 
                        className="dpm-confirm-btn"
                        disabled={!effectiveSelectedBranch || confirming}
                        onClick={async () => {
                                if (isUserAddressSelected) {
                                    const currentAddress = addresses.find((a: any) => sameAddressId(a.id, effectiveSelectedBranch));
                                    
                                    // Shopify's own geocoding of the address (or our
                                    // saved pin), then our own lookup of its text.
                                    let coords = addressCoords(currentAddress) || lookedUp[String(currentAddress?.id)] || null;
                                    if (!coords && googleMapsKey && currentAddress) {
                                        setConfirming(true);
                                        coords = await geocodeAddressText(currentAddress, googleMapsKey, isEn);
                                        setConfirming(false);
                                        setLookedUp((prev) => ({ ...prev, [String(currentAddress.id)]: coords }));
                                    }
                                    /*
                                     * Still nothing: stop here rather than guess a
                                     * branch from the city name. The shopper adds the
                                     * address again with the map, or picks another.
                                     */
                                    if (!coords && googleMapsKey) {
                                        setConfirmError(
                                            isEn
                                                ? "We couldn't find this address on the map. Add it again and set its location on the map, or choose another address."
                                                : 'لم نتمكن من تحديد موقع هذا العنوان على الخريطة. أضفه من جديد مع تحديد موقعه على الخريطة، أو اختر عنواناً آخر.',
                                        );
                                        return;
                                    }

                                    // Map address to nearest branch for stock and fees (ignoring disabled/hidden stores)
                                    let nearestBranch = branches.find((b: any) => !b.hideFromStorefront) || branches[0];
                                    let isOutOfRange = false;
                                    if (coords) {
                                        let minDistance = Infinity;
                                        for (const b of branches) {
                                            if (b.lat && b.lng && !b.hideFromStorefront) {
                                                const dist = getDistance(coords, { lat: b.lat, lng: b.lng });
                                                if (dist < minDistance) {
                                                    minDistance = dist;
                                                    nearestBranch = b;
                                                }
                                            }
                                        }
                                        if (minDistance > nearestBranch.deliveryRadius) {
                                            isOutOfRange = true;
                                        }
                                        
                                        // Dynamic fee: disabled perKmRate as requested - always use base delivery fee
                                         nearestBranch = { ...nearestBranch, deliveryFee: nearestBranch.baseDeliveryFee || nearestBranch.deliveryFee };

                                    } else {
                                         // Fallback to intelligent city & neighborhood detection
                                         const targetCity = detectCityFromAddress(currentAddress);
                                         nearestBranch = (targetCity
                                             ? branches.find((b: any) => !b.hideFromStorefront && detectCityFromAddress(b) === targetCity) ||
                                               branches.find((b: any) => !b.hideFromStorefront && normalizeCity(b.city) === targetCity)
                                             : null
                                         )
                                           /**
                                            * Ask the branches before defaulting to Riyadh.
                                            *
                                            * The six-city dictionary above cannot answer for
                                            * القريات, الجوف, حائل or the thirty other cities with
                                            * branches -- and the Riyadh line below is not a
                                            * sensible guess for any of them, it is simply the
                                            * last thing in the chain.
                                            */
                                           || findBranchForAddress(branches, currentAddress)
                                           || branches.find((b: any) => !b.hideFromStorefront && (normalizeCity(b.city) === 'riyadh' || b.name?.includes('الرياض') || b.name?.includes('العليا')))
                                           || branches.find((b: any) => !b.hideFromStorefront)
                                           || branches[0];

                                         /*
                                           Development only. `import.meta.env.DEV`
                                           is replaced at build time, so this whole
                                           branch is stripped from a production
                                           bundle rather than merely skipped.

                                           It has to be gated rather than kept,
                                           because the line prints the shopper's own
                                           city and street to the browser console —
                                           which is worth rather more than the usual
                                           stray debug message.
                                         */
                                         if (import.meta.env.DEV) {
                                           console.log(
                                               '[BRANCH MATCH] address:',
                                               [currentAddress?.city, currentAddress?.address1].filter(Boolean).join(' / '),
                                               '→ branch:',
                                               nearestBranch?.name,
                                               `(${targetCity ? `city=${targetCity}` : 'no city detected'}, no coordinates on this address)`,
                                           );
                                         }
                                         
                                         // Reset to base fee if no exact coordinates
                                         nearestBranch = { ...nearestBranch, deliveryFee: nearestBranch.baseDeliveryFee || nearestBranch.deliveryFee };
                                     }

                                    /**
                                     * A branch in another city is never in range.
                                     *
                                     * Both routes above can land on one: the distance
                                     * route measures from the address's pin, which can
                                     * sit in another city from the address text (SDN-1716,
                                     * SDN-1944, SDN-2059), and the city route ends in a
                                     * Riyadh branch when nothing matched. Either way the
                                     * address used to go through as deliverable. Only two
                                     * known, different cities count; an unknown city is
                                     * left to the distance check.
                                     */
                                    if (!isOutOfRange && currentAddress && citiesDiffer(currentAddress.city, nearestBranch?.city)) {
                                        isOutOfRange = true;
                                    }

                                    /**
                                     * Name the place, not the person.
                                     *
                                     * This preferred `firstName lastName`, so the header pill read
                                     * «توصيل: معتصم عودة» -- telling the shopper they are delivering
                                     * to themselves rather than where. Every address a customer saves
                                     * carries their own name, which is the same reason checkout used
                                     * to match the wrong one.
                                     *
                                     * The district or city is what identifies an address at a glance,
                                     * and it fits the pill, which truncates at 90px on mobile. The
                                     * street line is the fallback, the name only after that.
                                     */
                                    let addrName = isEn ? 'Home' : 'المنزل';
                                    let savedType: ReturnType<typeof addressTypeFor> = null;
                                    if (currentAddress) {
                                        const fullName = `${currentAddress.firstName || ''} ${currentAddress.lastName || ''}`.trim();
                                        /*
                                         * The type the customer gave it comes first —
                                         * «توصيل: شقة» — then the district or city.
                                         */
                                        savedType = addressTypeFor(addressTypes, currentAddress.id);
                                        addrName =
                                            (savedType && addressTypeLabel(savedType, isEn)) ||
                                            (currentAddress.city && String(currentAddress.city).trim()) ||
                                            (currentAddress.address1 && String(currentAddress.address1).trim()) ||
                                            fullName ||
                                            addrName;
                                    }
                                    // Set Branch to the fulfilling store, but pass addrName as the delivery destination
                                    // The type rides along for the order's «Address Type» attribute.
                                    onSelectBranch(
                                        nearestBranch,
                                        'delivery',
                                        addrName,
                                        isOutOfRange,
                                        currentAddress && savedType ? { ...currentAddress, addressType: savedType } : currentAddress,
                                    );
                                } else if (currentBranch) {
                                    onSelectBranch(currentBranch, activeTab);
                                }
                                onClose();
                        }}
                    >
                        {confirming
                            ? (isEn ? 'Locating address…' : 'جارٍ تحديد موقع العنوان…')
                            : (isEn ? 'Confirm Selection' : 'تأكيد الاختيار')}
                    </button>
                </div>
                )}
            </div>
        </>
    );
}
