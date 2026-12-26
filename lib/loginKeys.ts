// What the database is allowed to know about a login. SERVER ONLY.
//
// A device signs in with a bearer: sha256 of its phone-and-password or of its
// recovery phrase. Stored as is, that value would be both a working login and a
// fast way to test passwords, so the database never needs to hold it:
//
//   library id      k1_ + HMAC(secret, bearer)   what every row is filed under
//   recovery entry  a1_ + HMAC(secret, bearer)   what a recovery phrase looks up
//   sealed values   AES-256-GCM under the same secret, for the two things the
//                   server has to read back: the bearer a recovery phrase
//                   opens, and the phone number given at sign-up
//
// The secret is ACCOUNT_KEY_SECRET, in the server's environment and nowhere
// else. It must never change: every library id is computed from it. It is not
// derived from SYNC_DATABASE_URL because that one gets rotated.
//
// ACCOUNT_KEY_UPGRADE=1 is a separate switch so the change can go out in two
// steps. With the secret alone, this version READS both forms and still writes
// the old one, which any earlier version understands. Turn the switch on once
// no earlier version is serving; see lib/sync/db.ts openLibrary.

import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const LIBRARY_ID = /^k1_[0-9a-f]{64}$/;

function secret(): string | null {
  const value = process.env.ACCOUNT_KEY_SECRET?.trim();
  if (!value) return null;
  if (value.length < 32) throw new Error("ACCOUNT_KEY_SECRET is too short");
  return value;
}

export function loginKeysConfigured(): boolean {
  return secret() !== null;
}

export function upgradeOn(): boolean {
  if (process.env.ACCOUNT_KEY_UPGRADE !== "1") return false;
  if (!secret()) throw new Error("ACCOUNT_KEY_UPGRADE needs ACCOUNT_KEY_SECRET");
  return true;
}

function mac(purpose: string, value: string): Buffer {
  const key = secret();
  if (!key) throw new Error("ACCOUNT_KEY_SECRET is not configured");
  return createHmac("sha256", key).update(`${purpose}:v1:${value}`).digest();
}

export const libraryId = (bearer: string) => `k1_${mac("library", bearer).toString("hex")}`;
export const aliasId = (bearer: string) => `a1_${mac("alias", bearer).toString("hex")}`;

// Written to the database the first time the upgrade runs, so a server started
// with a missing or different secret can tell, and stop, instead of finding
// every library empty.
export const secretCheck = () => mac("check", "").toString("hex");

// `context` ties a sealed value to the row it was written for, so one row's
// cannot be moved to another.
export function seal(value: string, context: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", mac("seal", ""), iv).setAAD(Buffer.from(context));
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `s1.${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url")}`;
}

export function unseal(sealed: string, context: string): string {
  const raw = Buffer.from(sealed.slice(3), "base64url");
  const decipher = createDecipheriv("aes-256-gcm", mac("seal", ""), raw.subarray(0, 12), { authTagLength: 16 })
    .setAAD(Buffer.from(context))
    .setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

// ---- photo addresses -------------------------------------------------------
// Photos uploaded before the upgrade sit at <bearer>/<photo id>, and that
// address is saved inside the place record. The record keeps the address with
// the bearer taken out; whoever presents the bearer gets it put back. A bearer
// belonging to some OTHER library (places copied between accounts) opens
// nothing here, so it is dropped rather than kept.

type WithPhotos = { photos?: unknown };

function mapPhotoUrls(data: unknown, change: (url: string) => string): unknown {
  const photos = (data as WithPhotos | null)?.photos;
  if (!Array.isArray(photos)) return data;
  return {
    ...(data as object),
    photos: photos.map((ph) => (typeof ph?.blobUrl === "string" ? { ...ph, blobUrl: change(ph.blobUrl) } : ph)),
  };
}

export const hidePhotoOwner = (data: unknown, bearer: string) =>
  mapPhotoUrls(data, (url) => url.replaceAll(`/${bearer}/`, "/-/").replace(/\/[0-9a-f]{64}(?=\/)/g, "/x"));

export const showPhotoOwner = (data: unknown, bearer: string) =>
  mapPhotoUrls(data, (url) => url.replaceAll("/-/", `/${bearer}/`));

// Is this stored photo in the library `bearer` opens? Both addresses count.
export function ownsPhotoPath(pathname: string, bearer: string): boolean {
  return pathname.startsWith(`/${bearer}/`) || (loginKeysConfigured() && pathname.startsWith(`/${libraryId(bearer)}/`));
}

// ---- a device that has already signed in -----------------------------------
// Set after a successful sync and valid only for the bearer it was issued to.
// It opens nothing by itself. It lets a signed-in device keep syncing while the
// guessing budget for its address is spent (lib/keyGuess.ts).

const DEVICE_COOKIE = "wdig_device";
const deviceToken = (bearer: string) => mac("device", bearer).toString("base64url");

export function isKnownDevice(request: Request, bearer: string): boolean {
  if (!loginKeysConfigured()) return false;
  const sent = new RegExp(`(?:^|;\\s*)${DEVICE_COOKIE}=([\\w-]+)`).exec(request.headers.get("cookie") ?? "")?.[1];
  const want = Buffer.from(deviceToken(bearer));
  const got = Buffer.from(sent ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}

const cookie = (value: string, maxAge: number) =>
  `${DEVICE_COOKIE}=${value}; Path=/api; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;

export function rememberDevice(request: Request, bearer: string): Record<string, string> {
  if (!loginKeysConfigured() || isKnownDevice(request, bearer)) return {};
  return { "Set-Cookie": cookie(deviceToken(bearer), 400 * 86400) };
}

export const forgetDevice = (): Record<string, string> => ({ "Set-Cookie": cookie("", 0) });
