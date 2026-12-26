"use client";

// Cross-device sync engine (records only; photo bytes are a later Blob phase).
//
// Local-first stays the source of truth: the app reads/writes localStorage +
// IndexedDB as before. This layer, when a passphrase is connected, mirrors
// place records to Neon via /api/sync — pushing local changes and pulling
// remote ones (last-write-wins by updatedAt). The passphrase is hashed here
// (Web Crypto) and only its sha256 is stored/sent; the plaintext never persists.

import { useSyncExternalStore } from "react";
import type { Place } from "@/lib/types";
import {
  applyRemotePhoto,
  applyRemotePlaces,
  importData,
  prepareAccountCopy,
  onLocalChange,
  onPersisted,
  setPhotoBlobUrl,
  snapshotForSync,
  type RemotePlaceRow,
} from "@/lib/store";
import { idbGetAllPhotos, idbPutPhoto } from "@/lib/photoStore";
import { normalizePhrase } from "@/lib/phrase";
import { accountSecret, normalizePhone } from "@/lib/account";
import { canWriteLibrary, adoptLibraryAccount, storedAccount, writeLibrary, OWNER_KEY, LAST_OWNER_KEY } from "@/lib/libraryStorage";
import {
  acknowledgePhotoRemovals, clearPhotoRemovals, pendingPhotoRemovals, PHOTO_REMOVALS_PER_REQUEST,
  validPhotoRemoval, type PhotoRemovalState,
} from "@/lib/photoRemovals";
import { SYNC_BODY_BYTES, SYNC_ROWS_PER_PUSH } from "./limits";

const CURSOR_KEY = "wheredoigokeerthan.sync.revision"; // server change order, independent of edit time
// A recovery phrase's hash the server has not accepted yet. Until it does, the
// phrase the person wrote down opens nothing, so every sync tries again first.
const ALIAS_KEY = "wheredoigokeerthan.sync.pendingAlias";
// Set by signing up, until the server has taken it: the only thing that may
// reopen a login whose account was deleted.
const CREATE_KEY = "wheredoigokeerthan.sync.create";
const OLD_CURSOR_KEY = "wheredoigokeerthan.sync.cursor"; // date cursor of earlier versions
// Whose places are still on this device after a disconnect.
const DIRTY_KEY = "wheredoigokeerthan.sync.dirty"; // ids changed locally but not yet pushed
// One full pull after the photo-handle merge shipped. Earlier clients advanced
// CURSOR_KEY after discarding remote blobUrls, so an ordinary incremental pull
// can never see those rows again.
const PHOTO_HANDLES_V2_KEY = "wheredoigokeerthan.sync.photoHandles.v2";

// The phrase itself, in plain text, on this device only.
//
// The original design refused to keep it ("the plaintext never persists"), and
// that is what made the feature so easy to get lost in: a phrase you cannot
// look up is a phrase you cannot use to set up your second device, and the app
// gave you exactly one chance to write it down. It buys no security either —
// anyone holding this unlocked phone can already read every place in the
// library the phrase protects, so withholding it defends nothing.
//
// It stays local. It is never sent anywhere, never synced, and never logged;
// only the hash leaves the device, exactly as before.
const PHRASE_KEY = "wheredoigokeerthan.sync.phrase";

// The phone number of a signed-in account, digits only, on this device only.
// Stored so the app can say WHICH account this is; the password is chosen by
// the person and is never stored, never sent, and never recoverable.
const ACCOUNT_KEY = "wheredoigokeerthan.sync.phone";

export type SyncState = "disabled" | "idle" | "syncing" | "error" | "offline";
export interface SyncStatus {
  connected: boolean;
  state: SyncState;
  lastSyncedAt: string | null;
  error: string | null;
  pending: number; // unpushed local changes
  // Queued ids whose record is not on this device any more.
  //
  // push() sends `dirty` filtered against the records it can actually see, so
  // an id with nothing behind it produces no row, is never accepted, and is
  // never cleared — it just sits in the queue inflating `pending` forever.
  // Every one of them is a place that was added and then lost before it went
  // up, and until this counter existed that was invisible: the app knew, and
  // said nothing. Surfaced, not silently dropped — /app/recover looks for what
  // is left of them.
  lost: number;
  // Own photos on this device that are not in Blob yet. "Synced" covers the
  // records; until this is 0 a photo's only copy is still on this device.
  photosPending: number;
  accountDeleted: boolean; // stopped because the account was deleted on another device
}

// ---- status (subscribable) -------------------------------------------------
let status: SyncStatus = {
  connected: false,
  state: "disabled",
  lastSyncedAt: null,
  error: null,
  pending: 0,
  lost: 0,
  photosPending: 0,
  accountDeleted: false,
};
const statusListeners = new Set<() => void>();
function setStatus(patch: Partial<SyncStatus>) {
  status = { ...status, ...patch };
  statusListeners.forEach((l) => l());
}
function subscribeStatus(cb: () => void) {
  statusListeners.add(cb);
  return () => statusListeners.delete(cb);
}
function getStatus() {
  return status;
}
export function useSyncStatus(): SyncStatus {
  return useSyncExternalStore(subscribeStatus, getStatus, getStatus);
}

// ---- localStorage helpers --------------------------------------------------
function lsGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function lsSet(key: string, val: string): boolean {
  try {
    localStorage.setItem(key, val);
    return true;
  } catch {
    /* quota / private mode — sync degrades, local data is unaffected */
    return false;
  }
}
function lsDel(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

let owner: string | null = null;
let dirty = new Set<string>();

function loadDirty(): Set<string> {
  try {
    const raw = lsGet(DIRTY_KEY);
    return new Set<string>(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set<string>();
  }
}
// Keep local IDs pending until the place write has completed.
const newDirty = new Set<string>();
const unsavedDirty = new Set<string>();
const ownsStorage = (key: string | null) => canWriteLibrary() && owner === key && lsGet(OWNER_KEY) === key;

function refreshDirty(): Set<string> {
  return (dirty = new Set([...loadDirty(), ...unsavedDirty, ...newDirty]));
}

function saveDirty(accepted: Set<string> = new Set()) {
  if (!owner || !ownsStorage(owner)) return;
  const queue = new Set([...loadDirty(), ...unsavedDirty]);
  for (const id of accepted) queue.delete(id);
  if (lsSet(DIRTY_KEY, JSON.stringify([...queue]))) unsavedDirty.clear();
  refreshDirty();
}

// ---- hashing ---------------------------------------------------------------
async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// What shipped first: trim + NFKC, and nothing else. Case and inner spacing were
// part of the secret, so "Amber Pine" and "amber  pine" opened three different
// libraries. Kept, because every owner key already in the database was computed
// this way and PUBLIC_OWNER_HASH is one of them — see resolveOwner.
export async function hashPassphrase(passphrase: string): Promise<string> {
  return sha256Hex(passphrase.trim().normalize("NFKC"));
}

// The canonical hash for anything connected from here on: case-folded, inner
// whitespace collapsed. Someone reading six words off another phone's screen
// will capitalise the first one or double-tap a space, and that must not select
// a different library.
export async function hashPhrase(phrase: string): Promise<string> {
  return sha256Hex(normalizePhrase(phrase).normalize("NFKC"));
}

export interface PhraseProbe {
  owner: string;
  exists: boolean;
  places: number;
  updatedAt: string | null;
  legacy: boolean; // matched only under the pre-normalisation hash
  ambiguous: boolean; // BOTH hashes name real libraries
}

interface ProbeReply {
  exists: boolean;
  owner: string;
  places: number;
  updatedAt: string | null;
  ambiguous: boolean;
}

// Ask the server what a key opens, WITHOUT connecting to it. Counts only — the
// probe endpoint never returns records.
//
// `alt` sends a second candidate in the SAME request. A typed phrase has two
// possible hashes, and probing them separately cost two charges against the
// guessing budget per attempt — which meant the users the legacy fallback
// exists for could be locked out by their own recovery path.
async function probeOwner(primary: string, alt?: string): Promise<ProbeReply> {
  // In a header, like the first one: web addresses end up in logs.
  const res = await fetchT("/api/sync?probe=1", {
    headers: { Authorization: `Bearer ${primary}`, ...(alt && alt !== primary ? { "X-Alt-Key": alt } : {}) },
  });
  if (!res.ok) throw new Error(`probe failed (${res.status})`);
  return (await res.json()) as ProbeReply;
}

// The owner key for a phone-and-password account. Disjoint from the phrase
// keyspace by construction — see lib/account.ts accountSecret.
export async function hashAccount(phone: string, password: string): Promise<string> {
  return sha256Hex(accountSecret(phone, password).normalize("NFKC"));
}

// What a phone-and-password opens, without connecting to it. Same contract as
// resolveOwner: the caller shows the answer and only then commits. There is no
// legacy variant to fall back to — accounts did not exist before this.
export async function resolveAccount(phone: string, password: string): Promise<PhraseProbe> {
  const candidate = await hashAccount(phone, password);
  const found = await probeOwner(candidate);
  return { ...found, owner: found.owner || candidate, legacy: false };
}

// Which owner key a typed phrase should use.
//
// Canonical first. If that opens nothing, try the legacy hash before concluding
// the phrase is new — otherwise everyone who connected before this change would
// be told their own phrase was unrecognised the next time they typed it on a
// new device, and would cheerfully "create" a second empty library beside the
// real one. A library found under the legacy hash keeps using it; re-keying its
// rows is not worth the risk of a half-finished migration.
export async function resolveOwner(phrase: string): Promise<PhraseProbe> {
  const canonical = await hashPhrase(phrase);
  const legacy = await hashPassphrase(phrase);
  const found = await probeOwner(canonical, legacy);
  const owner = found.exists ? found.owner : canonical;
  return { ...found, owner, legacy: found.exists && owner === legacy && legacy !== canonical };
}

// ---- push / pull -----------------------------------------------------------
function stripPhotos(p: Place): Place {
  return {
    ...p,
    photos: p.photos.map((ph) => {
      if (ph.source !== "mine") return ph;
      const photo = { ...ph, dataUrl: "" };
      delete photo.blobPending;
      return photo;
    }),
  };
}

// fetch with a timeout so a stalled request can't freeze a whole sync.
function fetchT(input: string, init: RequestInit = {}, ms = 20000): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  return fetch(input, { ...init, signal: ctrl.signal }).finally(() => clearTimeout(timer));
}

class AccountDeleted extends Error {}
// The server can't delete anything right now, so trying again won't help.
export class DeleteUnavailable extends Error {}
class PayloadTooLarge extends Error {}
export class CopyDeclined extends Error {}
export class RecoveryConflict extends Error {}

type Connection = { phone?: string | null; alias?: string | null; create?: boolean; connect?: boolean };

async function postBatch(key: string, body: string): Promise<Response> {
  const res = await fetchT("/api/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body,
  });
  if (res.status === 410) throw new AccountDeleted();
  if (res.status === 409) throw new RecoveryConflict();
  if (res.status === 413) throw new PayloadTooLarge();
  if (!res.ok) throw new Error(`push failed (${res.status})`);
  return res;
}

function registration(info: Connection): string {
  return JSON.stringify({ places: [], ...info });
}

const encoder = new TextEncoder();

async function push(): Promise<void> {
  if (!owner || !ownsStorage(owner)) return;
  const sendingOwner = owner;
  const sending = refreshDirty();
  const local = snapshotForSync();
  for (const p of local) {
    if (!p.deletedAt && p.photos.some((ph) => ph.blobPending)) sending.add(p.id);
  }
  const known = new Set(local.map((p) => p.id));
  const lost = [...sending].filter((id) => !known.has(id));
  if (lost.length !== status.lost) setStatus({ lost: lost.length });
  const places = local.filter((p) => sending.has(p.id))
    .sort((a, b) => Number(!!b.deletedAt) - Number(!!a.deletedAt));

  const phone = lsGet(ACCOUNT_KEY);
  const end = phone ? `],"phone":${JSON.stringify(phone)}}` : "]}";
  const start = '{"places":[';
  const overhead = encoder.encode(start + end).length;
  let bytes = overhead;
  let batch: { place: Place; json: string }[] = [];
  let oversized = false;

  const send = async (rows: typeof batch): Promise<void> => {
    if (!rows.length || !ownsStorage(sendingOwner)) return;
    try {
      await postBatch(sendingOwner, start + rows.map((row) => row.json).join(",") + end);
    } catch (err) {
      if (!(err instanceof PayloadTooLarge)) throw err;
      if (rows.length === 1) {
        oversized = true;
        return;
      }
      const middle = Math.floor(rows.length / 2);
      await send(rows.slice(0, middle));
      await send(rows.slice(middle));
      return;
    }
    await writeLibrary(() => {
      if (!ownsStorage(sendingOwner)) return;
      const current = new Map(snapshotForSync().map((p) => [p.id, p]));
      const accepted = new Set<string>();
      for (const { place, json } of rows) {
        const latest = current.get(place.id);
        if (latest && (latest === place || JSON.stringify(toRow(latest)) === json)) accepted.add(place.id);
      }
      saveDirty(accepted);
    });
  };

  for (const place of places) {
    const json = JSON.stringify(toRow(place));
    const size = encoder.encode(json).length;
    if (overhead + size > SYNC_BODY_BYTES) {
      oversized = true;
      continue;
    }
    if (batch.length === SYNC_ROWS_PER_PUSH || bytes + 1 + size > SYNC_BODY_BYTES) {
      await send(batch);
      batch = [];
      bytes = overhead;
    }
    if (!ownsStorage(sendingOwner)) return;
    bytes += size + Number(batch.length > 0);
    batch.push({ place, json });
  }
  await send(batch);
  if (oversized && ownsStorage(sendingOwner)) {
    setStatus({ error: "A place is too large to sync." });
  }
}

function toRow(p: Place) {
  return { id: p.id, data: stripPhotos(p), updated_at: p.updatedAt ?? p.createdAt, deleted_at: p.deletedAt ?? null };
}

// How far this tab has read, as "<library>:<revision>". It belongs with the
// places THIS tab holds in memory: tabs share storage, so taking the stored one
// mid-session would skip changes that only another tab has seen. Read once at
// startup, together with the places it describes.
let position: string | null = null;
let rereads = 0;
function savePosition(key: string, revision: string): void {
  if (!ownsStorage(key) || !/^\d+$/.test(revision)) return;
  const stored = lsGet(CURSOR_KEY)?.split(":");
  if (stored?.[0] === key && /^\d+$/.test(stored[1]) && BigInt(stored[1]) >= BigInt(revision)) return;
  lsSet(CURSOR_KEY, `${key}:${revision}`);
}

// Read the account from the start next time, whatever an answer already on its
// way says.
async function readAgain(): Promise<void> {
  rereads++;
  position = null;
  await writeLibrary(() => {
    if (owner && ownsStorage(owner)) lsDel(CURSOR_KEY);
  });
}

// Restores a backup on this device. The backup replaces what was here, so what
// the account has beyond it must be read again; "changes since last time" would
// leave those places missing. Forgotten before as well, in case the tab closes
// halfway.
export async function restoreBackup(text: string): Promise<number> {
  await readAgain();
  const count = await importData(text);
  await readAgain();
  void sync();
  return count;
}

async function pull(full = false): Promise<boolean> {
  if (!owner || !ownsStorage(owner)) return false;
  const asked = rereads;
  const pullingOwner = owner;
  const cursor = !full && position?.startsWith(`${pullingOwner}:`) ? position.slice(pullingOwner.length + 1) : null;
  const res = await fetchT(cursor ? `/api/sync?revision=${encodeURIComponent(cursor)}` : "/api/sync", {
    headers: { Authorization: `Bearer ${owner}` },
  });
  if (res.status === 410) throw new AccountDeleted();
  if (!res.ok) throw new Error(`pull failed (${res.status})`);
  const body = (await res.json()) as { places?: RemotePlaceRow[]; cursor?: string; photos?: PhotoRemovalState };
  const rows = body.places ?? [];
  const stillOurs = () => ownsStorage(pullingOwner);
  if (!stillOurs()) return false;
  // Not past the cursor until the rows are written: a reload before then
  // would otherwise skip them on every later incremental pull.
  if (rows.length || body.photos) await applyRemotePlaces(rows, body.photos);
  if (stillOurs() && asked === rereads && body.cursor !== undefined) {
    position = `${pullingOwner}:${body.cursor}`;
    const revision = body.cursor;
    await writeLibrary(() => savePosition(pullingOwner, revision));
  }
  return body.photos?.cleanup === true;
}

// ---- photos (private Blob, proxied through /api/photo) --------------------

const removingPhotos = new Set<string>();
let photoRetry: ReturnType<typeof setTimeout> | undefined;

function retryPhotoRemovals(key: string) {
  clearTimeout(photoRetry);
  photoRetry = setTimeout(() => {
    if (ownsStorage(key)) void sync();
  }, 60000);
}

async function syncPhotoRemovals(key: string, cleanup: boolean): Promise<void> {
  if (removingPhotos.has(key) || !ownsStorage(key)) return;
  const removals = pendingPhotoRemovals(localStorage, key).slice(0, PHOTO_REMOVALS_PER_REQUEST);
  clearTimeout(photoRetry);
  if (!removals.length && !cleanup) return;
  removingPhotos.add(key);
  try {
    const res = await fetchT("/api/photo", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ removals }),
    });
    if (!res.ok) {
      if (ownsStorage(key)) retryPhotoRemovals(key);
      return;
    }
    const { accepted } = await res.json();
    if (Array.isArray(accepted)) {
      await writeLibrary(() => {
        if (!ownsStorage(key)) return;
        acknowledgePhotoRemovals(localStorage, key, accepted.filter(validPhotoRemoval));
        if (pendingPhotoRemovals(localStorage, key).length || cleanup) retryPhotoRemovals(key);
      });
    }
  } catch {
    if (ownsStorage(key)) retryPhotoRemovals(key);
  } finally {
    removingPhotos.delete(key);
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result as string);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

// Upload own photos not yet in Blob; on success set blobUrl (which marks the
// record dirty, so the same sync's push carries it). Also the migration path —
// photos added before sync upload on the first connected run.
async function uploadPhotos(): Promise<boolean> {
  if (!owner || !ownsStorage(owner)) return false;
  const key = owner;
  let uploaded = false;
  for (const p of snapshotForSync()) {
    if (p.deletedAt) continue;
    for (const ph of p.photos) {
      if (!ownsStorage(key)) return false;
      if (ph.source !== "mine" || ph.blobUrl || !ph.dataUrl?.startsWith("data:")) continue;
      try {
        const res = await fetchT("/api/photo", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
          body: JSON.stringify({ id: ph.id, dataUrl: ph.dataUrl }),
        }, 30000);
        if (!res.ok) continue;
        const { url } = (await res.json()) as { url?: string };
        if (url && ownsStorage(key)) {
          await setPhotoBlobUrl(p.id, ph.id, url);
          uploaded = true;
        }
      } catch {
        /* leave for the next sync */
      }
    }
  }
  return uploaded;
}

function unbackedPhotos(): number {
  let n = 0;
  for (const p of snapshotForSync()) {
    if (p.deletedAt) continue;
    for (const ph of p.photos) if (ph.source === "mine" && (!ph.blobUrl || ph.blobPending)) n++;
  }
  return n;
}

// Fetch photos that synced in with a blobUrl but have no local bytes; cache to
// IDB and hydrate for display.
async function downloadPhotos(): Promise<void> {
  if (!owner || !ownsStorage(owner)) return;
  const key = owner;
  const have = await idbGetAllPhotos().catch(() => new Map<string, string>());
  for (const p of snapshotForSync()) {
    for (const ph of p.photos) {
      if (!ownsStorage(key)) return;
      if (!ph.blobUrl || ph.dataUrl || have.has(ph.id)) continue;
      try {
        const res = await fetchT(`/api/photo?id=${encodeURIComponent(ph.id)}`, {
          // An older photo's link has a key in it, so it is not put in the address.
          headers: { Authorization: `Bearer ${key}`, "X-Photo-Url": ph.blobUrl },
        }, 30000);
        if (!res.ok) continue;
        const dataUrl = await blobToDataUrl(await res.blob());
        if (!ownsStorage(key)) return;
        await idbPutPhoto(ph.id, dataUrl, () => ownsStorage(key));
        if (ownsStorage(key)) applyRemotePhoto(ph.id, dataUrl);
      } catch {
        /* leave for the next sync */
      }
    }
  }
}

// One sync = push local changes, then pull remote. Serialised: overlapping
// triggers coalesce into a single trailing run.
let running = false;
let queued = false;
export async function sync(): Promise<void> {
  if (!owner || !ownsStorage(owner)) return;
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    setStatus({ state: "offline", pending: dirty.size });
    return;
  }
  if (running) {
    queued = true;
    return;
  }
  running = true;
  const syncing = owner;
  setStatus({ state: "syncing", error: null, photosPending: unbackedPhotos() });
  try {
    const alias = lsGet(ALIAS_KEY);
    if (alias || lsGet(CREATE_KEY)) {
      const response = await postBatch(syncing, registration({
        phone: lsGet(ACCOUNT_KEY), alias, create: Boolean(lsGet(CREATE_KEY)), connect: true,
      }));
      if (alias && !(await response.json()).recoveryConfirmed) throw new Error("Recovery phrase not confirmed");
      await writeLibrary(() => {
        if (!ownsStorage(syncing)) return;
        lsDel(ALIAS_KEY);
        lsDel(CREATE_KEY);
      });
      if (!ownsStorage(syncing)) return;
    }
    // Repair first, before a stale dirty record can push its photo array back
    // over the server's Blob handles. The marker lands only after the complete
    // snapshot was applied; a failed request retries on the next sync.
    if (lsGet(PHOTO_HANDLES_V2_KEY) !== "1") {
      await pull(true);
      await writeLibrary(() => {
        if (ownsStorage(syncing)) lsSet(PHOTO_HANDLES_V2_KEY, "1");
      });
      if (!ownsStorage(syncing)) return;
    }
    await push();
    if (!ownsStorage(syncing)) return;
    const cleanup = await pull();
    if (!ownsStorage(syncing)) return;
    void syncPhotoRemovals(syncing, cleanup);
    setStatus({ state: status.error ? "error" : "idle", lastSyncedAt: new Date().toISOString(), pending: dirty.size });
    if (await uploadPhotos()) {
      if (!ownsStorage(syncing)) return;
      await push();
      if (!ownsStorage(syncing)) return;
      await pull();
    }
    if (!ownsStorage(syncing)) return;
    setStatus({ pending: dirty.size, photosPending: unbackedPhotos() });
    await downloadPhotos();
  } catch (e) {
    if (!ownsStorage(syncing)) return;
    if (e instanceof AccountDeleted) {
      await leaveDeletedAccount(true);
    } else setStatus({ state: "error", error: e instanceof Error ? e.message : "sync failed", pending: dirty.size, photosPending: unbackedPhotos() });
  } finally {
    running = false;
    if (queued) {
      queued = false;
      void sync();
    }
  }
}

let debounce: ReturnType<typeof setTimeout> | null = null;
function scheduleSync(delay = 1500) {
  if (debounce) clearTimeout(debounce);
  debounce = setTimeout(() => {
    debounce = null;
    void sync();
  }, delay);
}

// ---- lifecycle -------------------------------------------------------------
let started = false;
export function startSync(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  if (!canWriteLibrary()) return;
  owner = lsGet(OWNER_KEY);
  position = lsGet(CURSOR_KEY);
  dirty = loadDirty();
  setStatus({
    connected: !!owner, pending: dirty.size, state: owner ? "idle" : "disabled",
    photosPending: owner ? unbackedPhotos() : 0,
  });

  onPersisted(() => {
    if (!owner || !ownsStorage(owner)) return;
    newDirty.forEach((id) => unsavedDirty.add(id));
    newDirty.clear();
    saveDirty();
  });

  onLocalChange((ids) => {
    if (!owner || !ownsStorage(owner)) return;
    ids.forEach((id) => newDirty.add(id));
    setStatus({ pending: refreshDirty().size, photosPending: unbackedPhotos() });
    scheduleSync();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") void sync();
  });
  window.addEventListener("online", () => void sync());
  window.addEventListener("storage", () => {
    if (!canWriteLibrary()) setStatus({ state: "error", error: "Account changed. Reload this tab." });
  });

  if (owner) void sync();
}

// Connecting uploads everything on this device, so places that belong to a
// different account must not go up without the person saying so.
export function okToMerge(ownerKey: string): boolean {
  if (!canWriteLibrary()) return false;
  const from = lsGet(OWNER_KEY) ?? lsGet(LAST_OWNER_KEY);
  if (!from || from === ownerKey) return true;
  const n = snapshotForSync().filter((p) => !p.deletedAt).length;
  return !n || window.confirm(
    `This device still has ${n} ${n === 1 ? "place" : "places"} from another account. Copy ${n === 1 ? "it" : "them"} into this account?`
  );
}

// Confirm the selected library before changing the local account or releasing a waiting action.
export async function connectAs(
  ownerKey: string,
  id: { phrase?: string; phone?: string; legacy?: boolean; recovery?: string; create?: boolean }
): Promise<void> {
  if (!canWriteLibrary()) throw new Error("Account changed. Reload to sign in.");
  const account = storedAccount();
  const from = lsGet(OWNER_KEY) ?? lsGet(LAST_OWNER_KEY);
  const switching = Boolean(from && from !== ownerKey);
  const approved = new Set(switching ? snapshotForSync().filter((p) => !p.deletedAt).map((p) => p.id) : []);
  if (approved.size && !okToMerge(ownerKey)) throw new CopyDeclined();
  const phone = id.phone ? normalizePhone(id.phone) : null;
  const alias = id.recovery ? await hashPhrase(id.recovery) : null;
  if (account !== storedAccount()) throw new Error("Account changed. Reload to sign in.");
  const response = await postBatch(ownerKey, registration({
    phone, alias, create: id.create === true, connect: true,
  }));
  const confirmed = await response.json() as { connected?: boolean; recoveryConfirmed?: boolean };
  if (confirmed.connected !== true || (alias && confirmed.recoveryConfirmed !== true)) {
    throw new Error("Sign-in not confirmed");
  }
  await writeLibrary(() => {
    if (account !== storedAccount()) throw new Error("Account changed. Reload to sign in.");
    if (switching && snapshotForSync().some((p) => !p.deletedAt && !approved.has(p.id)) && !okToMerge(ownerKey)) {
      throw new CopyDeclined();
    }

    prepareAccountCopy(switching, switching || id.create === true);
    if (!lsSet(OWNER_KEY, ownerKey)) throw new Error("Couldn’t save sign-in on this device");
    owner = ownerKey;
    lsDel(LAST_OWNER_KEY);
    adoptLibraryAccount();
    lsDel(CREATE_KEY);
    lsDel(ALIAS_KEY);
    if (phone) lsSet(ACCOUNT_KEY, phone);
    else lsDel(ACCOUNT_KEY);
    if (id.recovery) lsSet(PHRASE_KEY, normalizePhrase(id.recovery));
    else if (id.phrase) lsSet(PHRASE_KEY, id.legacy ? id.phrase.trim() : normalizePhrase(id.phrase));
    else if (switching) lsDel(PHRASE_KEY);
    siteOwner = null;
    if (switching) {
      newDirty.clear();
      unsavedDirty.clear();
      lsDel(DIRTY_KEY);
      lsDel(CURSOR_KEY);
    }
    for (const p of snapshotForSync()) unsavedDirty.add(p.id);
    saveDirty();
    position = null;
    lsDel(OLD_CURSOR_KEY);
    lsDel(PHOTO_HANDLES_V2_KEY);
    setStatus({ connected: true, state: "idle", pending: dirty.size, error: null, accountDeleted: false });
  });
  await sync();
}

// ---- "is this Keerthan's own device?" --------------------------------------
//
// Asked once per page load and cached, because the answer cannot change without
// a reconnect. Defaults to FALSE and only ever upgrades: it gates the controls
// that only work for the site owner, and a stranger should never see them flash.
let siteOwner: boolean | null = null;
const siteOwnerListeners = new Set<() => void>();

export function useIsSiteOwner(): boolean {
  return useSyncExternalStore(
    (cb) => {
      siteOwnerListeners.add(cb);
      void resolveSiteOwner();
      return () => siteOwnerListeners.delete(cb);
    },
    () => siteOwner === true,
    () => false // server render: never the owner, so the generic marker is what hydrates
  );
}

let siteOwnerInFlight: Promise<void> | null = null;
function resolveSiteOwner(): Promise<void> {
  if (siteOwner !== null) return Promise.resolve();
  if (siteOwnerInFlight) return siteOwnerInFlight;
  const key = ownerToken();
  if (!key) {
    // No key at all — not connected, so certainly not the owner. Left as null
    // rather than false so connecting later re-asks.
    return Promise.resolve();
  }
  siteOwnerInFlight = fetchT("/api/me", { headers: { Authorization: `Bearer ${key}` } })
    .then((r) => {
      if (r.status === 429) throw new Error("busy"); // not an answer: ask again later
      return r.ok ? r.json() : { owner: false };
    })
    .then((body: { owner?: boolean }) => {
      if (ownerToken() !== key) return;
      siteOwner = Boolean(body.owner);
      siteOwnerListeners.forEach((l) => l());
    })
    .catch(() => {
      /* leave null so a later render retries */
    })
    .finally(() => {
      siteOwnerInFlight = null;
    });
  return siteOwnerInFlight;
}

// The phrase for this device, for showing the user when they set up another one.
export function savedPhrase(): string | null {
  return canWriteLibrary() && !lsGet(ALIAS_KEY) ? lsGet(PHRASE_KEY) : null;
}

// The phone number this device is signed in as, or null when it was connected
// with a recovery phrase instead.
export function savedPhone(): string | null {
  return canWriteLibrary() ? lsGet(ACCOUNT_KEY) : null;
}

// The owner key this device is connected as, or null. Read by lib/swiggyClient
// to prove which library is calling — the Swiggy routes are Keerthan's alone.
//
// Falls back to localStorage because the module-level `owner` is only populated
// by startSync(), and a caller that runs before the boot component mounts would
// otherwise read null and be told it is not the owner.
export function ownerToken(): string | null {
  return canWriteLibrary() ? (owner ?? lsGet(OWNER_KEY)) : null;
}

// The same key as a request header, for the routes that count calls: the site
// owner's devices draw on their own daily pool there (lib/paidGate.ts).
export function ownerHeaders(): Record<string, string> {
  const key = ownerToken();
  return key ? { Authorization: `Bearer ${key}` } : {};
}

// What the SERVER holds for this device's library — counts only, no records.
//
// For the recovery screen, which is otherwise entirely local: it reads
// localStorage and IndexedDB and makes no network call at all. That is the
// right design (the records that went missing were never on the server, so
// asking it re-answers a settled question) but it left the screen silent about
// the half of the system the person is most likely to be wondering about, and
// "did this actually look anywhere?" is a fair thing to wonder when a local
// scan finishes in a few milliseconds.
//
// Reuses the probe endpoint, which returns { exists, places, updatedAt } and
// never returns records. A real owner key is not charged against the
// anti-guessing budget — only lookups that match NOTHING are — so a library's
// own device can ask this freely.
export interface ServerSummary {
  places: number;
  updatedAt: string | null;
}

export async function serverSummary(): Promise<ServerSummary | null> {
  // ownerToken(), NOT the bare `owner`. The module-level variable is populated
  // by startSync(), which runs from SyncBoot — and the root layout renders
  // {children} BEFORE <SyncBoot />, so a page's own mount effect fires first.
  // Reading `owner` there is reading null, and this reported "not syncing on
  // this device" to an owner who is plainly syncing. Caught in a browser, not
  // by types: it fails silently and looks like a truthful answer, which is the
  // worst way for a diagnostic to be wrong.
  const key = ownerToken();
  if (!key) return null; // genuinely not syncing — nothing on a server to ask about
  const res = await fetchT(`/api/sync?probe=1`, { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`server check failed (${res.status})`);
  const body = (await res.json()) as ProbeReply;
  return { places: body.places ?? 0, updatedAt: body.updatedAt ?? null };
}

// Stop syncing on this device. Local data is untouched; server data remains.
export function disconnect(): boolean | Promise<boolean> {
  return writeLibrary(() => {
    if (!canWriteLibrary()) return false;
    const key = lsGet(OWNER_KEY);
    if (key && !lsSet(LAST_OWNER_KEY, key)) return false;
    owner = null;
    dirty = new Set();
    newDirty.clear();
    unsavedDirty.clear();
    lsDel(OWNER_KEY);
    adoptLibraryAccount();
    lsDel(CURSOR_KEY);
    lsDel(OLD_CURSOR_KEY);
    lsDel(DIRTY_KEY);
    lsDel(PHOTO_HANDLES_V2_KEY);
    lsDel(PHRASE_KEY);
    lsDel(ACCOUNT_KEY);
    lsDel(ALIAS_KEY);
    lsDel(CREATE_KEY);
    siteOwner = null;
    setStatus({ connected: false, state: "disabled", pending: 0, lost: 0, photosPending: 0, error: null, lastSyncedAt: null });
    return true;
  });
}

// ---- deleting the account --------------------------------------------------

// The server copy is gone. Places and photos on this device stay, as they do on
// disconnect.
async function leaveDeletedAccount(elsewhere: boolean): Promise<void> {
  const key = ownerToken();
  if (key) {
    try {
      await writeLibrary(() => {
        if (ownsStorage(key)) clearPhotoRemovals(localStorage, key);
      });
    } catch { /* sign-out can still proceed */ }
  }
  if (await disconnect()) setStatus({ accountDeleted: elsewhere });
  else if (canWriteLibrary()) setStatus({ accountDeleted: elsewhere, state: "error", error: "Couldn’t save sign-out." });
}

// Own photos this device has no copy of: deleting the account would lose them.
async function photosOnlyOnServer(): Promise<number> {
  const have = await idbGetAllPhotos();
  return snapshotForSync()
    .filter((p) => !p.deletedAt)
    .reduce((n, p) => n + p.photos.filter((ph) => ph.blobUrl && !ph.dataUrl && !have.has(ph.id)).length, 0);
}

// Delete this account and everything the server holds for it. Fetches the
// latest places and photos first, so what stays on this device is complete;
// if some photos will not come down it deletes nothing and says how many,
// unless told to go ahead without them.
export async function deleteAccount(withoutPhotos = false): Promise<{ deleted: boolean; missing: number }> {
  const key = ownerToken();
  if (!key) throw new Error("not signed in");
  try {
    await pull();
    await downloadPhotos();
    const missing = await photosOnlyOnServer();
    if (!ownsStorage(key)) throw new Error("Account changed");
    if (missing && !withoutPhotos) return { deleted: false, missing };
    const res = await fetchT("/api/account", { method: "DELETE", headers: { Authorization: `Bearer ${key}` } }, 60000);
    // 404: the server never had this account, so there is nothing left to do.
    if (res.status === 503) throw new DeleteUnavailable();
    if (!res.ok && res.status !== 404) throw new Error(`delete failed (${res.status})`);
  } catch (e) {
    if (!(e instanceof AccountDeleted)) throw e;
  }
  if (ownerToken() === key) await leaveDeletedAccount(false);
  return { deleted: true, missing: 0 };
}
