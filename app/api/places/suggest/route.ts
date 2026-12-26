import { noteFailure, serviceFault } from "@/lib/health";
import { crossOrigin, forbidden } from "@/lib/api-guard";
import { MAX_QUERY, paidGate, SESSION_RE, validLatLng } from "@/lib/paidGate";
import type { PlaceSuggestion } from "@/lib/google";

// Autocomplete (New): the names offered while someone types. Name, address and
// kind only; the full record is fetched once, for the place they pick. This is
// what typing must use: Text Search costs far more per call and has a tenth of
// the free allowance.
export async function POST(request: Request) {
  if (crossOrigin(request)) return forbidden();
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) return Response.json({ error: "no_key", results: [] }, { status: 200 });

  let body: { query?: string; lat?: number; lng?: number; session?: string; areas?: boolean };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "bad_request", results: [] }, { status: 400 });
  }
  const query = typeof body?.query === "string" ? body.query.trim() : "";
  if (!query) return Response.json({ results: [] });
  if (query.length > MAX_QUERY || typeof body.session !== "string" || !SESSION_RE.test(body.session)) {
    return Response.json({ error: "bad_request", results: [] }, { status: 400 });
  }

  const refused = await paidGate(request, "suggest");
  if (refused) return refused;

  try {
    const res = await fetch("https://places.googleapis.com/v1/places:autocomplete", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask":
          "suggestions.placePrediction.placeId,suggestions.placePrediction.structuredFormat,suggestions.placePrediction.types",
      },
      body: JSON.stringify({
        input: query,
        sessionToken: body.session,
        // Neighbourhoods and cities only, for searching your own map by area.
        ...(body.areas === true ? { includedPrimaryTypes: ["(regions)"] } : {}),
        ...(validLatLng(body.lat, body.lng)
          ? { locationBias: { circle: { center: { latitude: body.lat, longitude: body.lng }, radius: 30000 } } }
          : {}),
      }),
    });
    if (!res.ok) {
      console.error("[places] suggest failed", res.status);
      if (serviceFault(res.status)) await noteFailure("google");
      return Response.json({ error: "places_error", results: [] }, { status: 200 });
    }
    const data = (await res.json()) as {
      suggestions?: {
        placePrediction?: {
          placeId?: string;
          types?: string[];
          structuredFormat?: { mainText?: { text?: string }; secondaryText?: { text?: string } };
        };
      }[];
    };
    const results: PlaceSuggestion[] = (data.suggestions ?? []).flatMap(({ placePrediction: p }) =>
      p?.placeId && p.structuredFormat?.mainText?.text
        ? [
            {
              placeId: p.placeId,
              name: p.structuredFormat.mainText.text,
              address: p.structuredFormat.secondaryText?.text ?? "",
              googleTypes: p.types ?? [],
            },
          ]
        : []
    );
    return Response.json({ results });
  } catch {
    await noteFailure("google");
    return Response.json({ error: "fetch_failed", results: [] }, { status: 200 });
  }
}
