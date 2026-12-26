import { FIELD_MASK_BASIC, FIELD_MASK_CURRENT_HOURS, FIELD_MASK_DETAIL, mapGooglePlace, mapGooglePosition } from "@/lib/google";
import { crossOrigin, forbidden } from "@/lib/api-guard";
import { noteFailure, serviceFault } from "@/lib/health";
import { paidGate, PLACE_ID_RE, SESSION_RE } from "@/lib/paidGate";

// A pick can fall back to the basic record if full details reach their limit.
const NO_STORE = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  if (crossOrigin(request)) return forbidden();
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) return Response.json({ error: "no_key" }, { status: 200 });

  const params = new URL(request.url).searchParams;
  const placeId = params.get("placeId");
  if (!placeId || !PLACE_ID_RE.test(placeId)) return Response.json({ error: "bad_placeId" }, { status: 400 });

  const session = params.get("session");
  if (session !== null && !SESSION_RE.test(session)) return Response.json({ error: "bad_request" }, { status: 400 });
  const only = params.get("only");
  const locate = only === "location";
  const hours = only === "current-hours";
  const basic = only === "basic";

  let mask = locate ? "id,location" : hours ? FIELD_MASK_CURRENT_HOURS : basic ? FIELD_MASK_BASIC : FIELD_MASK_DETAIL;
  let refused = await paidGate(request, locate ? "locate" : basic ? "basic" : "details");
  const partial = refused?.status === 429 && !locate && !hours && !basic && session !== null;
  if (partial) {
    // No session token on this one: Google bills a session at the full rate
    // whatever it is closed with, and that is the allowance that just ran out.
    mask = FIELD_MASK_BASIC;
    refused = await paidGate(request, "basic");
  }
  if (refused) return refused;

  try {
    const res = await fetch(
      `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}${session && !partial && !hours && !basic ? `?sessionToken=${session}` : ""}`,
      {
        cache: "no-store",
        signal: AbortSignal.timeout(12000),
        headers: {
          "X-Goog-Api-Key": key,
          "X-Goog-FieldMask": mask,
        },
      }
    );

    if (!res.ok) {
      console.error("[places] details failed", res.status);
      if (serviceFault(res.status)) await noteFailure("google");
      if (res.status === 429) return Response.json({ error: "rate_limited" }, { status: 429 });
      return Response.json({ error: "places_error" }, { status: 200 });
    }

    const data = await res.json();
    if (hours) {
      const openNow = data.currentOpeningHours?.openNow;
      return Response.json({ openNow: typeof openNow === "boolean" ? openNow : null }, { headers: NO_STORE });
    }
    const result = locate ? mapGooglePosition(data) : mapGooglePlace(data);
    if (!result) return Response.json({ error: "places_error" });
    return Response.json({ result, partial }, { headers: NO_STORE });
  } catch {
    await noteFailure("google");
    return Response.json({ error: "fetch_failed" }, { status: 200 });
  }
}
