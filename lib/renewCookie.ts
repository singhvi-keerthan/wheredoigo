// Seals the state a Swiggy renewal carries through the browser. The callback
// acts on what this cookie says, so it has to be able to tell a cookie the
// start route wrote from one a caller typed.
//
// The key is derived from the sync database URL: a secret only the server
// holds, and one the callback already needs in order to store its result.

import { createHmac, timingSafeEqual } from "node:crypto";

export interface RenewState {
  s: string; // state
  v: string; // PKCE verifier
  c: string; // client id
  r: string; // exact redirect_uri the consent was started with
}

export const RENEW_TTL_SEC = 600;

function mac(payload: string): Buffer | null {
  const secret = process.env.SYNC_DATABASE_URL;
  if (!secret) return null;
  return createHmac("sha256", secret).update(`swiggy-renew:v1:${payload}`).digest();
}

export function sealRenew(state: RenewState, now = Date.now()): string {
  const payload = Buffer.from(JSON.stringify({ ...state, e: now + RENEW_TTL_SEC * 1000 })).toString("base64url");
  const sig = mac(payload);
  if (!sig) throw new Error("SYNC_DATABASE_URL is not configured");
  return `${payload}.${sig.toString("base64url")}`;
}

export function openRenew(value: string, now = Date.now()): RenewState | null {
  const [payload, sig, extra] = value.split(".");
  if (!payload || !sig || extra !== undefined) return null;
  const want = mac(payload);
  const got = Buffer.from(sig, "base64url");
  if (!want || got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const p = JSON.parse(Buffer.from(payload, "base64url").toString()) as Partial<RenewState> & { e?: number };
    if (typeof p.e !== "number" || p.e < now) return null;
    return p.s && p.v && p.c && p.r ? { s: p.s, v: p.v, c: p.c, r: p.r } : null;
  } catch {
    return null;
  }
}
