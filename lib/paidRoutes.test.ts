import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fake, resetFake } from "./fakeNeon.testutil";

// The metered routes, driven whole: real gate, real limiter, a fake database
// and a fake upstream. What matters in every case is whether the upstream was
// called, because that is the call that costs money.
vi.mock("@neondatabase/serverless", () => import("./fakeNeon.testutil"));
vi.mock("next/server", () => ({ after: () => {} }));
const create = vi.fn();
vi.mock("@anthropic-ai/sdk", () => {
  class E extends Error {}
  return {
    default: class {
      static AuthenticationError = E;
      static RateLimitError = E;
      static APIError = E;
      messages = { create };
    },
  };
});

const OWNER = "a".repeat(64);
vi.stubEnv("SYNC_DATABASE_URL", "postgres://test");
vi.stubEnv("PUBLIC_OWNER_HASH", OWNER);
vi.stubEnv("GOOGLE_PLACES_API_KEY", "k");
vi.stubEnv("ANTHROPIC_API_KEY", "k");

const { PAID_LIMITS } = await import("./paidGate");
const search = await import("@/app/api/places/search/route");
const nearby = await import("@/app/api/places/nearby/route");
const details = await import("@/app/api/places/details/route");
const map = await import("@/app/api/map/route");
const suggest = await import("@/app/api/places/suggest/route");
const photo = await import("@/app/api/places/photo/route");
const decide = await import("@/app/api/decide/route");

type Opts = { ip?: string; owner?: boolean };
const headers = ({ ip = "1.1.1.1", owner }: Opts) => ({
  "x-forwarded-for": ip,
  ...(owner ? { authorization: `Bearer ${OWNER}` } : {}),
});
const post = (body: unknown, o: Opts = {}) =>
  new Request("https://app.test/x", { method: "POST", headers: headers(o), body: JSON.stringify(body) });
const get = (qs: string, o: Opts = {}) => new Request(`https://app.test/x?${qs}`, { headers: headers(o) });

const PHOTO = "name=places/abc/photos/def";
const routes = {
  search: (o?: Opts) => search.POST(post({ query: "cafe" }, o)),
  nearby: (o?: Opts) => nearby.POST(post({ lat: 12.9, lng: 77.6 }, o)),
  details: (o?: Opts) => details.GET(get("placeId=abc", o)),
  photo: (o?: Opts) => photo.GET(get(PHOTO, o)),
  suggest: (o?: Opts) => suggest.POST(post({ query: "caf", session: "s1" }, o)),
  locate: (o?: Opts) => details.GET(get("placeId=abc&session=s1&only=location", o)),
  ask: (o?: Opts) => decide.POST(post({ prompt: "coffee" }, o)),
};

const upstream = vi.fn(async () => Response.json({ places: [] }));
const paidCalls = () => upstream.mock.calls.length + create.mock.calls.length;

beforeEach(() => {
  resetFake();
  upstream.mockClear();
  upstream.mockImplementation(async () => Response.json({ places: [] }));
  create.mockReset();
  create.mockResolvedValue({ stop_reason: "end_turn", content: [{ type: "text", text: "{}" }] });
  vi.stubGlobal("fetch", upstream);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

describe.each(Object.keys(routes) as (keyof typeof routes)[])("%s", (kind) => {
  const call = routes[kind];
  const limits = PAID_LIMITS[kind];

  it("goes through under the limits", async () => {
    expect((await call()).status).toBe(200);
    expect(paidCalls()).toBe(1);
  });

  it("stops one address at its hourly limit and leaves others alone", async () => {
    fake.counts.set(`paid:${kind}:ip:1.1.1.1`, limits.perIpHour);
    const response = await call();
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("123");
    expect(paidCalls()).toBe(0);
    // A refused caller must not have spent from the shared pool either.
    expect(fake.counts.get(`paid:${kind}:public`)).toBeUndefined();
    expect((await call({ ip: "2.2.2.2" })).status).toBe(200);
  });

  it("stops the public at the daily pool without locking the owner out", async () => {
    fake.counts.set(`paid:${kind}:public`, limits.publicDay);
    expect((await call()).status).toBe(429);
    expect(paidCalls()).toBe(0);
    expect((await call({ owner: true })).status).toBe(200);
    expect(paidCalls()).toBe(1);
  });

  it("holds the owner to their own pool", async () => {
    fake.counts.set(`paid:${kind}:owner`, limits.ownerDay);
    expect((await call({ owner: true })).status).toBe(429);
    expect(paidCalls()).toBe(0);
  });

  it("refuses when the counter is unavailable", async () => {
    fake.down = true;
    expect((await call()).status).toBe(503);
    expect((await call({ owner: true })).status).toBe(503);
    expect(paidCalls()).toBe(0);
  });
});

describe("Places budget", () => {
  it.each(["details", "photo"] as const)("%s stays under 7,000 calls in a 31-day month, which touches 32 UTC days", (k) => {
    expect((PAID_LIMITS[k].publicDay + PAID_LIMITS[k].ownerDay) * 32).toBeLessThan(7000);
  });
});

describe("the cheaper kinds", () => {
  it.each([["map", 70000], ["suggest", 70000], ["locate", 70000], ["basic", 35000], ["search", 35000], ["nearby", 35000]] as const)("%s stays under its free %i a month", (k, free) => {
    expect((PAID_LIMITS[k].publicDay + PAID_LIMITS[k].ownerDay) * 32).toBeLessThan(free);
  });

  const sent = () => {
    const [url, init] = upstream.mock.calls.at(-1) as unknown as [string, RequestInit];
    return { url, mask: new Headers(init.headers).get("X-Goog-FieldMask")!, body: init.body ? JSON.parse(String(init.body)) : null };
  };

  it("typing asks for names only, under the caller's session", async () => {
    upstream.mockResolvedValueOnce(Response.json({ suggestions: [
      { placePrediction: { placeId: "x", structuredFormat: { mainText: { text: "Toit" } }, types: ["bar"] } },
      { placePrediction: { placeId: "nameless" } },
    ] }) as never);
    const res = await suggest.POST(post({ query: "toi", session: "s1" }));
    expect(await res.json()).toEqual({ results: [{ placeId: "x", name: "Toit", address: "", googleTypes: ["bar"] }] });
    expect(sent().body.sessionToken).toBe("s1");
    expect(sent().mask).not.toMatch(/rating|price|hours/i);
  });

  it("a pick closes the session with the full record", async () => {
    upstream.mockResolvedValueOnce(Response.json({ id: "abc", displayName: { text: "Cafe" }, location: { latitude: 12.9, longitude: 77.6 } }));
    const res = await details.GET(get("placeId=abc&session=s1"));
    expect((await res.json()).partial).toBe(false);
    expect(sent().url).toContain("sessionToken=s1");
    expect(sent().mask).toContain("rating");
  });

  it("a pick still works, without rating or session, once full records run out", async () => {
    upstream.mockResolvedValueOnce(Response.json({ id: "abc", displayName: { text: "Cafe" }, location: { latitude: 12.9, longitude: 77.6 } }));
    fake.counts.set("paid:details:public", PAID_LIMITS.details.publicDay);
    const res = await details.GET(get("placeId=abc&session=s1"));
    expect(res.status).toBe(200);
    expect((await res.json()).partial).toBe(true);
    expect(sent().mask).not.toMatch(/rating|price|hours|editorial/i);
    expect(sent().url).not.toContain("sessionToken");
    // A plain refresh is not worth the fallback.
    expect((await details.GET(get("placeId=abc"))).status).toBe(429);
  });

  it("is refused when both are spent", async () => {
    fake.counts.set("paid:details:public", PAID_LIMITS.details.publicDay);
    fake.counts.set("paid:basic:public", PAID_LIMITS.basic.publicDay);
    expect((await details.GET(get("placeId=abc&session=s1"))).status).toBe(429);
    expect(paidCalls()).toBe(0);
  });
});

describe("drawing the map", () => {
  it("is allowed, then refused once the free loads are spent", async () => {
    expect((await map.POST(post({}))).status).toBe(204);
    fake.counts.set("paid:map:public", PAID_LIMITS.map.publicDay);
    expect((await map.POST(post({}))).status).toBe(429);
    expect((await map.POST(post({}, { owner: true }))).status).toBe(204);
  });
});

describe("bad input never reaches the paid call or spends the pool", () => {
  it.each<[string, () => Promise<Response>]>([
    ["search: too long", () => search.POST(post({ query: "x".repeat(201) }))],
    ["nearby: off the globe", () => nearby.POST(post({ lat: 91, lng: 0 }))],
    ["nearby: strings", () => nearby.POST(post({ lat: "12", lng: "77" }))],
    ["nearby: null body", () => nearby.POST(post(null))],
    ["details: path characters", () => details.GET(get("placeId=" + encodeURIComponent("../x?y")))],
    ["photo: query smuggled into the name", () => photo.GET(get("name=" + encodeURIComponent("places/a/photos/b?maxWidthPx=4800")))],
    ["suggest: no session", () => suggest.POST(post({ query: "cafe" }))],
    ["details: session smuggling", () => details.GET(get("placeId=abc&session=" + encodeURIComponent("a&fields=*")))],
    ["ask: too long", () => decide.POST(post({ prompt: "x".repeat(501) }))],
  ])("%s", async (_, call) => {
    expect((await call()).status).toBe(400);
    expect(paidCalls()).toBe(0);
    expect(fake.counts.size).toBe(0);
  });

  it.each([null, { query: 5 }])("search answers a malformed body %j with no results", async (body) => {
    expect(await (await search.POST(post(body))).json()).toEqual({ results: [] });
    expect(paidCalls()).toBe(0);
  });

  it("nearby ignores an accuracy that is not a number", async () => {
    await nearby.POST(post({ lat: 12.9, lng: 77.6, accuracy: "9e9" }));
    const init = (upstream.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(String(init.body)).locationRestriction.circle.radius).toBe(120);
  });
});

describe("upstream errors", () => {
  it.each([
    ["exact import lookup", () => details.GET(get("placeId=abc&only=basic"))],
    ["name lookup", () => routes.search()],
  ] as const)("reports a Google 429 as a limit during %s", async (_, call) => {
    upstream.mockResolvedValueOnce(new Response("Google error details", { status: 429 }));
    const result = await call();
    expect(result.status).toBe(429);
    expect(await result.json()).toEqual({ error: "rate_limited" });
    expect(upstream).toHaveBeenCalledOnce();
  });

  it("only returns usable place and area records", async () => {
    const valid = { id: "abc", displayName: { text: "Cafe" }, location: { latitude: 12.9, longitude: 77.6 } };
    const unnamed = { ...valid, displayName: { text: " " } };
    const unidentified = { ...valid, id: "" };
    const unlocated = { ...valid, location: undefined };
    const outside = { ...valid, location: { latitude: 91, longitude: 77.6 } };
    for (const record of [unnamed, unidentified, unlocated, outside]) {
      upstream.mockResolvedValueOnce(Response.json(record));
      expect(await (await routes.details()).json()).toMatchObject({ error: "places_error" });
    }
    upstream.mockResolvedValueOnce(Response.json(unlocated));
    expect(await (await routes.locate()).json()).toMatchObject({ error: "places_error" });
    upstream.mockResolvedValueOnce(Response.json({ id: "abc", location: valid.location }));
    expect(await (await routes.locate()).json()).toMatchObject({ result: { lat: 12.9, lng: 77.6 } });
    for (const call of [routes.search, routes.nearby]) {
      upstream.mockResolvedValueOnce(Response.json({ places: [unlocated, valid, unidentified, unnamed, outside] }));
      const { results } = await (await call()).json();
      expect(results).toEqual([expect.objectContaining({ placeId: "abc", name: "Cafe" })]);
    }
  });

  it.each(["search", "nearby", "details", "photo"] as const)("%s does not repeat Google's error to the caller", async (kind) => {
    upstream.mockImplementation(async () => new Response("project 1234 key secret-detail", { status: 403 }));
    const text = await (await routes[kind]()).text();
    expect(text).not.toContain("secret-detail");
    expect(text).not.toContain("403");
  });
});

it("keeps place details closed when that counter is unavailable", async () => {
  fake.downBuckets.add("paid:details:public");
  const result = await details.GET(get("placeId=abc&session=s1"));
  expect(result.status).toBe(503);
  expect(result.headers.get("Retry-After")).toBeNull();
  expect(paidCalls()).toBe(0);
});

it("uses the 35,000-call tiers for text and nearby lookup", () => {
  for (const kind of ["search", "nearby"] as const) {
    const { publicDay, ownerDay } = PAID_LIMITS[kind];
    expect(publicDay + ownerDay).toBe(1093);
    expect((publicDay + ownerDay) * 32).toBeLessThan(35000);
  }
});

it("looks up current hours with only the holiday-aware field", async () => {
  upstream.mockResolvedValue(Response.json({ currentOpeningHours: { openNow: false } }));
  const response = await details.GET(get("placeId=abc&only=current-hours"));
  expect(response.status).toBe(200);
  const call = upstream.mock.calls[0] as unknown as [string, RequestInit];
  expect(new Headers(call[1].headers).get("X-Goog-FieldMask")).toBe("currentOpeningHours.openNow");
  expect(await response.json()).toEqual({ openNow: false });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
});

it("looks up a place's basic record without asking for its rating", async () => {
  upstream.mockResolvedValue(Response.json({ id: "abc", displayName: { text: "Cafe" }, location: { latitude: 12.9, longitude: 77.6 } }));
  const response = await details.GET(get("placeId=abc&only=basic"));
  const call = upstream.mock.calls[0] as unknown as [string, RequestInit];
  expect(new Headers(call[1].headers).get("X-Goog-FieldMask")).not.toMatch(/rating|price|hours|photos/i);
  expect((await response.json()).result.name).toBe("Cafe");
  expect(fake.counts.get("paid:basic:public")).toBe(1);
});
