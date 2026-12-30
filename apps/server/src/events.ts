/**
 * The News page's Events tab: upcoming events near the user, from Luma's public listings
 * (lu.ma/discover, the ones its own site shows; no account or key). Where the user is comes from
 * the device's location when they allow it, else from this computer's internet address.
 */
import type { EventItem, EventPlace, EventsResult } from "@rigcode/contracts";

const UA = "Rig (https://github.com/github-bishwajeet/rigcode)";
const TTL = 15 * 60_000;
const PLACE_TTL = 6 * 3600_000;

/** Luma's categories, in the order the filter shows them. */
export const EVENT_CATEGORIES = [
  { id: "tech", name: "Tech" },
  { id: "ai", name: "AI" },
  { id: "crypto", name: "Crypto" },
  { id: "climate", name: "Climate" },
  { id: "arts", name: "Arts & Culture" },
  { id: "food", name: "Food & Drink" },
  { id: "fitness", name: "Fitness" },
  { id: "wellness", name: "Wellness" },
  { id: "running", name: "Running" },
  { id: "books", name: "Books" },
  { id: "games", name: "Games" },
  { id: "family", name: "Family" },
] as const;

let fetcher: typeof fetch = (...a) => globalThis.fetch(...a);
/** Tests swap the network out. */
export function setEventsFetch(f: typeof fetch) {
  fetcher = f;
  ipPlace = null;
  cache.clear();
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetcher(url, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

// ---------- Where ----------

let ipPlace: { at: number; place: EventPlace } | null = null;

/** Roughly where this computer is, from its internet address (geojs.io, free and keyless). */
async function placeFromIp(): Promise<EventPlace> {
  if (ipPlace && Date.now() - ipPlace.at < PLACE_TTL) return ipPlace.place;
  const r = await getJson<{
    latitude?: string;
    longitude?: string;
    city?: string;
    region?: string;
    country?: string;
  }>("https://get.geojs.io/v1/ip/geo.json");
  const lat = Number(r.latitude);
  const lon = Number(r.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon))
    throw new Error("Couldn't tell where you are");
  const place: EventPlace = {
    lat,
    lon,
    city: r.city || null,
    region: r.region || null,
    country: r.country || null,
    from: "ip",
  };
  ipPlace = { at: Date.now(), place };
  return place;
}

/** Kilometres between two points. Exported for tests. */
export function distanceKm(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
}

// ---------- What ----------

type LumaEntry = {
  api_id: string;
  event: {
    api_id: string;
    name: string;
    url: string;
    cover_url?: string | null;
    start_at: string;
    end_at?: string | null;
    timezone?: string | null;
    location_type?: string;
    coordinate?: { latitude: number; longitude: number } | null;
    geo_address_info?: { city?: string; address?: string; city_state?: string } | null;
  };
  calendar?: { name?: string | null } | null;
  hosts?: { name?: string | null }[];
  guest_count?: number | null;
  ticket_info?: { is_free?: boolean; is_sold_out?: boolean } | null;
};

/** Luma's answer as Rig's events. Exported for tests. */
export function parseLuma(entries: LumaEntry[], near: EventPlace): EventItem[] {
  const out: EventItem[] = [];
  for (const x of entries) {
    const e = x.event;
    const start = Date.parse(e.start_at);
    if (!e?.name || !e.url || !Number.isFinite(start)) continue;
    const end = e.end_at ? Date.parse(e.end_at) : Number.NaN;
    const where = e.geo_address_info ?? {};
    const at = e.coordinate ? { lat: e.coordinate.latitude, lon: e.coordinate.longitude } : null;
    const host = x.calendar?.name?.trim() || x.hosts?.find((h) => h.name)?.name?.trim() || null;
    out.push({
      id: `luma:${e.api_id}`,
      name: e.name.trim(),
      url: `https://lu.ma/${encodeURIComponent(e.url)}`,
      image: /^https:\/\//.test(e.cover_url ?? "") ? (e.cover_url as string) : null,
      start,
      end: Number.isFinite(end) ? end : null,
      timezone: e.timezone ?? null,
      online: e.location_type === "online",
      venue: where.address?.trim() || null,
      city: where.city_state?.trim() || where.city?.trim() || null,
      distanceKm: at ? Math.round(distanceKm(near, at) * 10) / 10 : null,
      host,
      going: typeof x.guest_count === "number" ? x.guest_count : null,
      free: x.ticket_info?.is_free ?? null,
      soldOut: x.ticket_info?.is_sold_out === true,
    });
  }
  return out.sort((a, b) => a.start - b.start);
}

const cache = new Map<string, { at: number; events: EventItem[] }>();

async function luma(category: string, near: EventPlace, refresh: boolean): Promise<EventItem[]> {
  // About a kilometre: nearby asks share one answer.
  const key = `${category}:${near.lat.toFixed(2)},${near.lon.toFixed(2)}`;
  const hit = cache.get(key);
  if (!refresh && hit && Date.now() - hit.at < TTL) return hit.events;
  const params = new URLSearchParams({
    pagination_limit: "50",
    latitude: String(near.lat),
    longitude: String(near.lon),
  });
  if (category !== "all") params.set("slug", category);
  const r = await getJson<{ entries?: LumaEntry[] }>(
    `https://api.lu.ma/discover/get-paginated-events?${params}`,
  );
  const now = Date.now();
  // Still on, or yet to start.
  const events = parseLuma(r.entries ?? [], near).filter((e) => (e.end ?? e.start) > now);
  cache.set(key, { at: Date.now(), events });
  if (cache.size > 100) cache.delete(cache.keys().next().value as string);
  return events;
}

/** Upcoming events near the user, in one category (or all). */
export async function getEvents(opts: {
  category?: string;
  near?: { lat: number; lon: number; city?: string | null } | null;
  refresh?: boolean;
}): Promise<EventsResult> {
  const category =
    opts.category === "all" || EVENT_CATEGORIES.some((c) => c.id === opts.category)
      ? (opts.category as string)
      : "tech";
  const base = { at: Date.now(), category, categories: [...EVENT_CATEGORIES] };
  let place: EventPlace;
  try {
    place = opts.near
      ? {
          lat: opts.near.lat,
          lon: opts.near.lon,
          city: opts.near.city ?? null,
          region: null,
          country: null,
          from: "device",
        }
      : await placeFromIp();
  } catch (e) {
    return { ...base, place: null, events: [], error: (e as Error).message };
  }
  try {
    const events = await luma(category, place, Boolean(opts.refresh));
    // The device gives a point, not a name: the city most of the nearby events are in.
    if (!place.city) {
      const counts = new Map<string, number>();
      for (const e of events)
        if (e.city && (e.distanceKm ?? 99) < 30) counts.set(e.city, (counts.get(e.city) ?? 0) + 1);
      place = { ...place, city: [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null };
    }
    return { ...base, place, events, error: null };
  } catch (e) {
    return { ...base, place, events: [], error: `Couldn't load events: ${(e as Error).message}` };
  }
}
