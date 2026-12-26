import { decodeMapValue, mapLinkPlaceId, parseMapPosition } from "@/lib/capture";
import { crossOrigin, forbidden } from "@/lib/api-guard";
import { expandMapsLink, isMapsUrl } from "@/lib/mapsLink";
import { clientIp, rateLimit, tooMany } from "@/lib/ratelimit";

// Expand a shared Google Maps link — including the short maps.app.goo.gl form
// every phone actually shares — by following its redirects server-side, then
// pull whatever the final URL carries: the place name from /maps/place/<name>/
// and coordinates (!3d…!4d… is the place's own point; @lat,lng is just the
// viewport, kept as a fallback), and the place id when the URL names one.
// The client can then use the usual place lookup.
const PER_IP_HOUR = 60;

export async function POST(request: Request) {
  if (crossOrigin(request)) return forbidden();

  let url = "";
  try {
    url = String((await request.json())?.url ?? "").trim();
  } catch {
    return Response.json({ error: "bad_request" }, { status: 400 });
  }

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return Response.json({ error: "bad_url" }, { status: 400 });
  }
  if (!isMapsUrl(parsed)) {
    return Response.json({ error: "bad_url" }, { status: 400 });
  }

  const limited = await rateLimit(`resolve:${clientIp(request)}`, PER_IP_HOUR, 3600);
  if (!limited.ok) return tooMany(limited);

  try {
    const directId = mapLinkPlaceId(parsed);
    const expanded = await expandMapsLink(parsed).catch((err) => {
      if (directId) return parsed.href;
      throw err;
    });
    const link = new URL(expanded);
    const placeId = mapLinkPlaceId(link) ?? directId;

    const nameMatch = link.pathname.match(/\/maps\/place\/(?!@)([^/]+)/);
    const name = nameMatch ? decodeMapValue(nameMatch[1].replace(/\+/g, " ")).trim() : null;

    const coords = parseMapPosition(link);

    if (!name && !coords && !placeId) {
      return Response.json({ name: null, lat: null, lng: null, error: "unresolved" });
    }
    return Response.json({
      name,
      ...(placeId ? { placeId } : {}),
      lat: coords?.lat ?? null,
      approximate: coords?.approximate ?? false,
      lng: coords?.lng ?? null,
    });
  } catch {
    return Response.json({ name: null, lat: null, lng: null, error: "fetch_failed" });
  }
}
