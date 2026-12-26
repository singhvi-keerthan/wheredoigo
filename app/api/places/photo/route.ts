import { crossOrigin, forbidden } from "@/lib/api-guard";
import { noteFailure, serviceFault } from "@/lib/health";
import { paidGate, PHOTO_NAME_RE } from "@/lib/paidGate";

// Place Photo media for the open place, kept in browser memory.
export async function GET(request: Request) {
  if (crossOrigin(request)) return forbidden();
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) return Response.json({ error: "no_key" }, { status: 200 });

  const name = new URL(request.url).searchParams.get("name");
  if (!name || !PHOTO_NAME_RE.test(name)) {
    return Response.json({ error: "bad_name" }, { status: 400 });
  }

  const refused = await paidGate(request, "photo");
  if (refused) return refused;

  try {
    const res = await fetch(
      `https://places.googleapis.com/v1/${name}/media?maxWidthPx=800`,
      { cache: "no-store", signal: AbortSignal.timeout(12000), headers: { "X-Goog-Api-Key": key } }
    );
    if (!res.ok) {
      console.error("[places] photo failed", res.status);
      if (serviceFault(res.status)) await noteFailure("google");
      return Response.json({ error: "photo_error" }, { status: 200 });
    }
    const type = res.headers.get("content-type") ?? "image/jpeg";
    const buf = Buffer.from(await res.arrayBuffer());
    return Response.json({ dataUrl: `data:${type};base64,${buf.toString("base64")}` }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    await noteFailure("google");
    return Response.json({ error: "fetch_failed" }, { status: 200 });
  }
}
