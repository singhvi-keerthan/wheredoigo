import { beforeEach, describe, expect, it, vi } from "vitest";
import { openRenew, RENEW_TTL_SEC, sealRenew } from "./renewCookie";

const save = vi.fn();
const exchange = vi.fn(async () => Response.json({ access_token: "t", client_id: "client" }));
vi.mock("@/lib/swiggyToken", () => ({ saveSwiggyCredentials: (c: unknown) => save(c), bustSwiggyTokenCache: () => {} }));
vi.mock("@/lib/swiggyMcp", () => ({ probeBearer: async () => {} }));
vi.mock("@/lib/swiggy-gate", () => ({ swiggyGate: async () => null }));
vi.mock("@/scripts/swiggy-oauth", () => ({ discover: async () => ({ token: "https://auth.test/token", registration: "https://auth.test/register", authorization: "https://auth.test/authorize" }), expiryOf: () => null }));
vi.stubEnv("SYNC_DATABASE_URL", "postgres://test");
const { GET } = await import("@/app/api/swiggy/renew/callback/route");
const { POST: start } = await import("@/app/api/swiggy/renew/route");

const state = { s: "state", v: "verifier", c: "client", r: "https://app.test/cb" };
const callback = (cookie: string) =>
  GET(new Request("https://app.test/cb?code=c&state=state", { headers: { cookie: `swiggy_renew=${cookie}` } }));

beforeEach(() => {
  save.mockClear();
  exchange.mockClear();
  vi.stubGlobal("fetch", exchange);
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("the renewal cookie", () => {
  it("completes a renewal this server started", async () => {
    const began = await start(new Request("https://app.test/x", { method: "POST", headers: { host: "app.test" } }));
    const cookie = began.headers.get("set-cookie")!.split(";")[0]!;
    const sent = new URL((await began.json()).consentUrl).searchParams.get("state");
    const done = await GET(new Request(`https://app.test/cb?code=c&state=${sent}`, { headers: { cookie } }));
    expect(done.status).toBe(200);
    expect(save).toHaveBeenCalledOnce();
  });

  it("refuses a cookie the server did not write", async () => {
    const typed = Buffer.from(JSON.stringify({ ...state, e: Date.now() + 60_000 })).toString("base64url");
    const [, sig] = sealRenew({ ...state, v: "other" }).split(".");
    for (const c of [typed, `${typed}.`, `${typed}.${sig}`, `${typed}.${"A".repeat(43)}`]) {
      expect((await callback(c)).status).toBe(403);
    }
    expect(exchange).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("expires on the server's clock", () => {
    const sealed = sealRenew(state, 0);
    expect(openRenew(sealed, RENEW_TTL_SEC * 1000)).toEqual(state);
    expect(openRenew(sealed, RENEW_TTL_SEC * 1000 + 1)).toBeNull();
  });
});
