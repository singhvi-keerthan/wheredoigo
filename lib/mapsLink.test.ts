import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fake, resetFake } from "./fakeNeon.testutil";

vi.mock("@neondatabase/serverless", () => import("./fakeNeon.testutil"));
vi.stubEnv("SYNC_DATABASE_URL", "postgres://test");
const { POST } = await import("@/app/api/places/resolve/route");

const PLACE = "https://www.google.com/maps/place/Third+Wave/@12.9,77.6,17z/data=!3d12.91!4d77.61";
let hops: Record<string, string>;
const fetched = vi.fn(async (url: string, init?: RequestInit) => {
  // Behaves like the platform: told to follow, it would go anywhere.
  if (init?.redirect !== "manual") throw new Error("must read redirects by hand");
  const to = hops[url];
  return to ? new Response(null, { status: 302, headers: { location: to } }) : new Response("ok");
});
const resolve = (url: string) =>
  POST(new Request("https://app.test/x", { method: "POST", headers: { "x-forwarded-for": "1.1.1.1" }, body: JSON.stringify({ url }) }));

beforeEach(() => {
  resetFake();
  hops = {};
  fetched.mockClear();
  vi.stubGlobal("fetch", fetched);
});
afterEach(() => vi.unstubAllGlobals());

describe("resolving a shared Maps link", () => {
  it("returns the selected place from both long and shortened Maps links", async () => {
    const exact = "https://www.google.com/maps/search/?api=1&query=Coffee&query_place_id=ChIJ_fixture";
    hops = { "https://maps.app.goo.gl/exact": exact };
    for (const url of [exact, "https://maps.app.goo.gl/exact"]) {
      expect(await (await resolve(url)).json()).toMatchObject({ placeId: "ChIJ_fixture" });
    }
  });

  it("reads a Maps path name as one value", async () => {
    const url = "https://www.google.com/maps/place/Tea%2FCoffee+%26+Cake/@12.9,77.6,17z";
    expect(await (await resolve(url)).json()).toMatchObject({ name: "Tea/Coffee & Cake", lat: 12.9, lng: 77.6 });
  });

  it("follows Google's own redirects to the place", async () => {
    hops = { "https://maps.app.goo.gl/abc": PLACE };
    expect(await (await resolve("https://maps.app.goo.gl/abc")).json()).toEqual({ name: "Third Wave", lat: 12.91, lng: 77.61, approximate: false });
  });

  it.each(["http://169.254.169.254/latest", "https://evil.test/maps/place/x", "http://localhost:3000/", "https://www.google.com:8443/maps"])(
    "never requests %s",
    async (target) => {
      hops = { "https://goo.gl/x": target };
      expect((await (await resolve("https://goo.gl/x")).json()).error).toBe("fetch_failed");
      expect(fetched.mock.calls.map((c) => c[0])).toEqual(["https://goo.gl/x"]);
    }
  );

  it("reads the place out of a consent page without fetching it, and only for Maps", async () => {
    const consent = (to: string) => `https://consent.google.com/m?continue=${encodeURIComponent(to)}`;
    hops = { "https://goo.gl/x": consent(PLACE), "https://goo.gl/y": consent("https://evil.test/maps/place/Fake/") };
    expect((await (await resolve("https://goo.gl/x")).json()).name).toBe("Third Wave");
    expect((await (await resolve("https://goo.gl/y")).json()).error).toBe("fetch_failed");
    expect(fetched).toHaveBeenCalledTimes(2);
  });

  it("gives up on a redirect loop", async () => {
    hops = { "https://goo.gl/x": "https://goo.gl/x" };
    expect((await (await resolve("https://goo.gl/x")).json()).error).toBe("fetch_failed");
    expect(fetched.mock.calls.length).toBeLessThanOrEqual(6);
  });

  it("carries a timeout", async () => {
    // A server that never answers, and a clock that runs out at once.
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
    vi.stubGlobal("fetch", (_: string, init: RequestInit) => (init.signal?.aborted ? Promise.reject(new Error("aborted")) : new Promise(() => {})));
    expect((await (await resolve("https://goo.gl/x")).json()).error).toBe("fetch_failed");
    expect(timeout.mock.calls[0]![0]).toBeLessThanOrEqual(10_000);
    timeout.mockRestore();
  });

  it("limits one address", async () => {
    fake.counts.set("resolve:1.1.1.1", 60);
    expect((await resolve("https://goo.gl/x")).status).toBe(429);
    expect(fetched).not.toHaveBeenCalled();
  });
});
