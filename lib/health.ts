import { neon } from "@neondatabase/serverless";
import { logEvent } from "@/lib/api-guard";
import { PAID_LIMITS } from "@/lib/paidGate";
import { rateLimit } from "@/lib/ratelimit";

// What /api/health reports and .github/workflows/watch.yml turns into an email.
// Failures are counted in the same table as the limits: the host keeps its logs
// for as little as an hour, so a log line alone is gone before anyone looks.

const url = process.env.SYNC_DATABASE_URL;
const HOUR = 3600;
const KEEPS_FAILING = 5; // in one hour. Fewer is a blip somebody retried past.

export type Service = "google" | "ask";

// The provider's or our setup's fault (key, quota, outage), not one bad request.
export const serviceFault = (status: number) => status >= 500 || status === 401 || status === 403 || status === 429;

// Call from a route whose provider just failed it. Never throws.
export async function noteFailure(service: Service): Promise<void> {
  logEvent("health", "provider_failed", { service });
  await rateLimit(`fail:${service}`, Number.MAX_SAFE_INTEGER, HOUR);
}

// Names only, never counts: the answer is public.
export async function problems(): Promise<string[]> {
  if (!url) return ["database"];
  try {
    const rows = (await neon(url)`
      select bucket, count from rate_limit
      where ((bucket like 'paid:%:public' or bucket like 'paid:%:owner')
             and window_start = to_timestamp(floor(extract(epoch from now()) / 86400) * 86400))
         or (bucket like 'fail:%' and window_start >= now() - interval '2 hours')`) as { bucket: string; count: number }[];
    const found = new Set<string>();
    for (const { bucket, count } of rows) {
      const [group, kind, pool] = bucket.split(":");
      if (group === "fail") {
        if (count >= KEEPS_FAILING) found.add(`${kind} keeps failing`);
        continue;
      }
      const limits = PAID_LIMITS[kind as keyof typeof PAID_LIMITS];
      if (!limits) continue;
      if (count >= (pool === "owner" ? limits.ownerDay : limits.publicDay)) found.add(`${kind} limit reached (${pool})`);
    }
    return [...found].sort();
  } catch (err) {
    // The table is made on first use; before that there is nothing to report.
    if ((err as { code?: string }).code === "42P01") return [];
    return ["database"];
  }
}
