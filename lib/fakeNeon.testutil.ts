// A stand-in for the Neon client that only knows the rate_limit upsert, so the
// real limiter runs in tests without a database.
export const fake = { counts: new Map<string, number>(), down: false };

export function neon() {
  return async (strings: TemplateStringsArray, ...values: unknown[]) => {
    if (fake.down) throw new Error("database unavailable");
    if (!strings.join("?").includes("insert into rate_limit")) return [];
    const bucket = String(values[0]);
    const count = (fake.counts.get(bucket) ?? 0) + 1;
    fake.counts.set(bucket, count);
    return [{ count }];
  };
}

export function resetFake() {
  fake.counts.clear();
  fake.down = false;
}
