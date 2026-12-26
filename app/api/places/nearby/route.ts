import { FIELD_MASK_SEARCH, mapGooglePlace } from "@/lib/google";
import { crossOrigin, forbidden } from "@/lib/api-guard";
import { noteFailure, serviceFault } from "@/lib/health";
import { paidGate, validLatLng } from "@/lib/paidGate";

// Nearby Search (New), distance-ranked in a circle sized to the GPS fix's own
// reported accuracy. Powers the "pin where I am" picker: reverse-match the
// GPS fix to the real places around it so what gets saved is a place, never
// raw coordinates (V1-SCOPE §3). A fixed tight radius against a rough fix
// (WiFi/cell-based — common on the first fix, or indoors) reliably misses the
// real place and surfaces an unrelated neighbourhood instead, so the radius
// tracks `accuracy` (clamped 120m–3km) rather than assuming GPS-grade precision.
export async function POST(request: Request) {
  if (crossOrigin(request)) return forbidden();
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) return Response.json({ error: "no_key", results: [] }, { status: 200 });

  let body: { lat?: number; lng?: number; accuracy?: number };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "bad_request", results: [] }, { status: 400 });
  }
  if (!validLatLng(body?.lat, body?.lng)) {
    return Response.json({ error: "bad_request", results: [] }, { status: 400 });
  }
  const accuracy = typeof body.accuracy === "number" ? body.accuracy : 120;
  const radius = Math.min(3000, Math.max(120, accuracy));

  const refused = await paidGate(request, "nearby");
  if (refused) return refused;

  try {
    const res = await fetch("https://places.googleapis.com/v1/places:searchNearby", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": FIELD_MASK_SEARCH,
      },
      body: JSON.stringify({
        maxResultCount: radius > 500 ? 14 : 8,
        rankPreference: "DISTANCE",
        locationRestriction: {
          circle: { center: { latitude: body.lat, longitude: body.lng }, radius },
        },
      }),
    });

    if (!res.ok) {
      console.error("[places] nearby failed", res.status);
      if (serviceFault(res.status)) await noteFailure("google");
      return Response.json({ error: "places_error", results: [] }, { status: 200 });
    }

    const data = await res.json();
    return Response.json({ results: (data.places ?? []).map(mapGooglePlace).filter(Boolean) });
  } catch {
    await noteFailure("google");
    return Response.json({ error: "fetch_failed", results: [] }, { status: 200 });
  }
}
