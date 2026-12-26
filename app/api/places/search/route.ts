import { noteFailure, serviceFault } from "@/lib/health";
import { FIELD_MASK_SEARCH, mapGooglePlace } from "@/lib/google";
import { crossOrigin, forbidden } from "@/lib/api-guard";
import { MAX_QUERY, paidGate, validLatLng } from "@/lib/paidGate";

// Text Search (New). Turns a typed place name into real candidates with
// coordinates. Server-side: key stays secret.
export async function POST(request: Request) {
  if (crossOrigin(request)) return forbidden();
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) {
    return Response.json({ error: "no_key", results: [] }, { status: 200 });
  }

  let body: { query?: string; lat?: number; lng?: number };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "bad_request", results: [] }, { status: 400 });
  }

  const query = typeof body?.query === "string" ? body.query.trim() : "";
  if (!query) return Response.json({ results: [] });
  if (query.length > MAX_QUERY) return Response.json({ error: "bad_request", results: [] }, { status: 400 });

  const refused = await paidGate(request, "search");
  if (refused) return refused;

  try {
    const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": FIELD_MASK_SEARCH,
      },
      body: JSON.stringify({
        textQuery: query,
        maxResultCount: 8,
        ...(validLatLng(body.lat, body.lng)
          ? {
              locationBias: {
                circle: {
                  center: { latitude: body.lat, longitude: body.lng },
                  radius: 30000,
                },
              },
            }
          : {}),
      }),
    });

    if (!res.ok) {
      console.error("[places] search failed", res.status);
      if (serviceFault(res.status)) await noteFailure("google");
      if (res.status === 429) return Response.json({ error: "rate_limited" }, { status: 429 });
      return Response.json({ error: "places_error", results: [] }, { status: 200 });
    }

    const data = await res.json();
    const results = (data.places ?? []).map(mapGooglePlace).filter(Boolean);
    return Response.json({ results });
  } catch {
    await noteFailure("google");
    return Response.json({ error: "fetch_failed", results: [] }, { status: 200 });
  }
}
