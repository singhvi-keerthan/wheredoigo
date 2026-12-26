import { beforeEach, expect, it, vi } from "vitest";
import { pg } from "./pgNeon.testutil";

vi.mock("@neondatabase/serverless", () => import("./pgNeon.testutil"));
vi.stubEnv("SYNC_DATABASE_URL", "postgres://test");
const { noteFailure, problems, serviceFault } = await import("./health");
const { PAID_LIMITS } = await import("./paidGate");

const DAY = "to_timestamp(floor(extract(epoch from now()) / 86400) * 86400)";
const put = (bucket: string, count: number, at = DAY) =>
  pg.query(`insert into rate_limit (bucket, window_start, count) values ('${bucket}', ${at}, ${count})
            on conflict (bucket, window_start) do update set count = excluded.count`);

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  await noteFailure("ask"); // makes the table, as the first real request would
  await pg.query("delete from rate_limit");
});

it("is quiet under the limits and after a blip", async () => {
  await put("paid:details:public", PAID_LIMITS.details.publicDay - 1);
  for (let i = 0; i < 4; i++) await noteFailure("google");
  expect(await problems()).toEqual([]);
});

it("names a spent pool, and only today's", async () => {
  await put("paid:details:public", PAID_LIMITS.details.publicDay);
  await put("paid:map:owner", PAID_LIMITS.map.ownerDay);
  await put("paid:photo:public", 9999, `${DAY} - interval '1 day'`);
  await put("paid:ask:ip:1.1.1.1", 9999);
  expect(await problems()).toEqual(["details limit reached (public)", "map limit reached (owner)"]);
});

it("names a provider that keeps failing", async () => {
  for (let i = 0; i < 5; i++) await noteFailure("google");
  expect(await problems()).toEqual(["google keeps failing"]);
});

it("does not blame the provider for one bad request", () => {
  expect([400, 404].some(serviceFault)).toBe(false);
  expect([401, 403, 429, 500, 503].every(serviceFault)).toBe(true);
});
