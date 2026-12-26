import { problems } from "@/lib/health";
import { clientIp, rateLimit, tooMany } from "@/lib/ratelimit";

// Read every hour by .github/workflows/watch.yml.
export async function GET(request: Request) {
  const limited = await rateLimit(`health:${clientIp(request)}`, 60, 3600);
  if (!limited.ok) return tooMany(limited);
  const found = await problems();
  return Response.json({ ok: found.length === 0, problems: found }, { headers: { "Cache-Control": "no-store" } });
}
