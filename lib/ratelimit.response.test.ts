import { afterEach, expect, it, vi } from "vitest";
import { pg } from "./pgNeon.testutil";

vi.mock("@neondatabase/serverless", () => import("./pgNeon.testutil"));
vi.stubEnv("SYNC_DATABASE_URL", "postgres://test");

afterEach(() => vi.restoreAllMocks());

it("reports the time left in the counted window", async () => {
  const { rateLimit, tooMany } = await import("./ratelimit");
  const duration = 86400;
  const result = await rateLimit("test:day", 0, duration);
  const expected = Math.ceil((Date.parse(result.window!) + duration * 1000 - Date.now()) / 1000);
  const response = tooMany(result);
  expect(response.status).toBe(429);
  const seconds = Number(response.headers.get("Retry-After"));
  expect(Math.abs(seconds - expected)).toBeLessThanOrEqual(1);
});

it("reports counter unavailability and refuses the request", async () => {
  vi.spyOn(pg, "query").mockRejectedValue(new Error("counter unavailable"));
  const { rateLimit, tooMany } = await import("./ratelimit");
  const result = await rateLimit("test:counter", 1, 3600);
  expect(result.ok).toBe(false);
  const response = tooMany(result);
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBeNull();
});

it("marks an unavailable token counter separately from an empty bucket", async () => {
  vi.spyOn(pg, "query").mockRejectedValue(new Error("counter unavailable"));
  const { takeToken } = await import("./ratelimit");
  const result = await takeToken("test:tokens", { rate: 1, capacity: 10, strict: true });
  expect(result).toMatchObject({ ok: false, unavailable: true });
});
