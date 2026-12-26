import { ownsPhotoPath } from "@/lib/loginKeys";
import { publicOwner, rawPublicPhoto } from "@/lib/public";

// Recheck publication on each image request.
const CACHE = "no-store";

const TOKEN = process.env.BLOB_READ_WRITE_TOKEN;

function notFound() {
  return Response.json({ error: "not_found" }, { status: 404, headers: { "Cache-Control": CACHE } });
}

export async function GET(
  _request: Request,
  ctx: { params: Promise<{ place: string; photo: string }> }
) {
  if (!publicOwner) return notFound();

  const { place: placeId, photo: photoId } = await ctx.params;
  if (!placeId || !photoId) return notFound();

  const photo = await rawPublicPhoto(placeId, photoId);
  if (!photo) return notFound();

  // Own photo: bytes are in private Blob. The path check is belt-and-braces —
  // the URL came out of this owner's own record — but it means a corrupted or
  // hand-edited record still cannot make this route fetch someone else's blob.
  if (photo.blobUrl) {
    if (!TOKEN) return notFound();
    let path: string;
    try {
      path = new URL(photo.blobUrl).pathname;
    } catch {
      return notFound();
    }
    if (!ownsPhotoPath(path, publicOwner)) return notFound();
    try {
      // Same read the app's own /api/photo does — a private blob is readable
      // with the store token on the Authorization header.
      const res = await fetch(photo.blobUrl, { cache: "no-store", headers: { Authorization: `Bearer ${TOKEN}` } });
      if (!res.ok) return notFound();
      return new Response(res.body, {
        headers: {
          "Content-Type": res.headers.get("content-type") ?? "image/jpeg",
          "Cache-Control": CACHE,
        },
      });
    } catch {
      return notFound();
    }
  }

  // An own photo can still be inline while it is waiting for upload.
  const m = /^data:([^;,]+);base64,(.+)$/.exec(photo.dataUrl ?? "");
  if (!m) return notFound();
  return new Response(Buffer.from(m[2], "base64"), {
    headers: { "Content-Type": m[1], "Cache-Control": CACHE },
  });
}
