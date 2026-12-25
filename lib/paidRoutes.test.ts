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
    expect((await call()).status).toBe(429);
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
    expect((await call()).status).toBe(429);
    expect((await call({ owner: true })).status).toBe(429);
    expect(paidCalls()).toBe(0);
  });
});

describe("Places budget", () => {
  it.each(["search", "nearby", "details", "photo"] as const)("%s stays under 7,000 calls in a 31-day month, which touches 32 UTC days", (k) => {
    expect((PAID_LIMITS[k].publicDay + PAID_LIMITS[k].ownerDay) * 32).toBeLessThan(7000);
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
  it.each(["search", "nearby", "details", "photo"] as const)("%s does not repeat Google's error to the caller", async (kind) => {
    upstream.mockImplementation(async () => new Response("project 1234 key secret-detail", { status: 403 }));
    const text = await (await routes[kind]()).text();
    expect(text).not.toContain("secret-detail");
    expect(text).not.toContain("403");
  });
});
