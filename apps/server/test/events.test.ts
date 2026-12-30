import { afterEach, describe, expect, it } from "vitest";
import { distanceKm, getEvents, setEventsFetch } from "../src/events.js";

afterEach(() => setEventsFetch((...a) => globalThis.fetch(...a)));

const soon = new Date(Date.now() + 2 * 3600_000).toISOString();
const later = new Date(Date.now() + 26 * 3600_000).toISOString();
const past = new Date(Date.now() - 26 * 3600_000).toISOString();
const luma = (name: string, start: string, extra: Record<string, unknown> = {}) => ({
  api_id: name,
  event: {
    api_id: name,
    name,
    url: name.toLowerCase(),
    cover_url: "https://images.example/c.png",
    start_at: start,
    end_at: start,
    location_type: "offline",
    coordinate: { latitude: 12.98, longitude: 77.6 },
    geo_address_info: { city: "Bengaluru", city_state: "Bengaluru, India", address: "Hall 1" },
    ...extra,
  },
  calendar: { name: "Dev Club" },
  guest_count: 40,
  ticket_info: { is_free: true },
});

describe("events", () => {
  it("measures distance", () => {
    expect(Math.round(distanceKm({ lat: 12.97, lon: 77.59 }, { lat: 13.07, lon: 77.59 }))).toBe(11);
  });

  it("finds tech events near the internet address, soonest first, without past ones", async () => {
    const asked: string[] = [];
    setEventsFetch((async (input: string | URL | Request) => {
      const url = String(input);
      asked.push(url);
      if (url.includes("geojs"))
        return Response.json({
          latitude: "12.97",
          longitude: "77.59",
          city: "Bengaluru",
          country: "India",
        });
      return Response.json({
        entries: [luma("Later", later), luma("Old", past), luma("Soon", soon)],
      });
    }) as typeof fetch);
    const r = await getEvents({});
    expect(r.error).toBeNull();
    expect(r.category).toBe("tech");
    expect(r.place).toMatchObject({ city: "Bengaluru", from: "ip" });
    expect(r.events.map((e) => e.name)).toEqual(["Soon", "Later"]);
    expect(r.events[0]).toMatchObject({
      url: "https://lu.ma/soon",
      host: "Dev Club",
      going: 40,
      free: true,
      venue: "Hall 1",
    });
    expect(r.events[0]?.distanceKm).toBeLessThan(3);
    expect(asked.find((u) => u.includes("lu.ma"))).toContain("slug=tech");
  });

  it("uses the device's location when given, naming it after the events around it", async () => {
    setEventsFetch((async (input: string | URL | Request) => {
      if (String(input).includes("geojs")) throw new Error("should not ask");
      expect(String(input)).not.toContain("slug=");
      return Response.json({ entries: [luma("Soon", soon)] });
    }) as typeof fetch);
    const r = await getEvents({ category: "all", near: { lat: 12.97, lon: 77.59 } });
    expect(r.place).toMatchObject({ from: "device", city: "Bengaluru, India" });
  });

  it("says so when Luma can't be reached, and ignores unknown categories", async () => {
    setEventsFetch((async (input: string | URL | Request) => {
      if (String(input).includes("geojs")) return Response.json({ latitude: "1", longitude: "2" });
      return new Response("nope", { status: 503 });
    }) as typeof fetch);
    const r = await getEvents({ category: "nope" });
    expect(r.category).toBe("tech");
    expect(r.error).toContain("HTTP 503");
  });
});
