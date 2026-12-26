// A stand-in for the Neon client that only knows the rate_limit count and its
// refund, so the real limiter runs in tests without a database.
export const fake = { counts: new Map<string, number>(), down: false, downBuckets: new Set<string>() };

export function neon() {
  return async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (fake.down) throw new Error("database unavailable");
    const text = strings.join("?");
    if (text.includes("update rate_limit")) {
      const bucket = String(values[0]);
      fake.counts.set(bucket, Math.max(0, (fake.counts.get(bucket) ?? 0) - 1));
    }
    if (!text.includes("insert into rate_limit")) return [];
    const bucket = String(values[0]);
    if (fake.downBuckets.has(bucket)) throw new Error("counter unavailable");
    const count = (fake.counts.get(bucket) ?? 0) + 1;
    fake.counts.set(bucket, count);
    return [{ count, window: "now", wait: 123 }];
  };
}

export function resetFake() {
  fake.counts.clear();
  fake.down = false;
  fake.downBuckets.clear();
}
