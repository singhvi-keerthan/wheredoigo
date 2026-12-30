"use client";

import { useSyncExternalStore } from "react";
import { TAG_OPTIONS, removedAfter, withoutRemoved, type Photo, type Place, type Tag, type TagNamespace, type Visit } from "./types";
import { SEED_PLACES } from "./seed";
import { idbAvailable, idbDeletePhoto, idbGetAllPhotos, idbPutPhoto } from "./photoStore";
import { canPublishVisitPhoto, mayContainGoogleContent, withoutGoogleContent } from "./placeContent";
import { mergeTags, tagsFromGoogleTypes } from "./googleTags";
import { dropBlobBackedBytes, mergePhotoHandles } from "./photoMerge";
import { canWriteLibrary, OWNER_KEY, storedAccount, writeLibrary } from "./libraryStorage";
import { pendingPhotoRemovals, queuePhotoRemoval, validPhotoRemoval, type PhotoRemovalState } from "./photoRemovals";
import { joinNotes, type MapsImportPlace } from "./googleMapsImport";
import "./migrate"; // one-time imhungry.* → wheredoigokeerthan.* key copy — must eval before any read

// ---------------------------------------------------------------------------
// Local-first store. Place records live in localStorage; photo bytes live in
// IndexedDB (lib/photoStore.ts) so photos can't blow the ~5MB localStorage
// quota. This module keeps a fully-hydrated in-memory mirror (photos carry
// their dataUrls) and notifies React via useSyncExternalStore. v2 swaps the
// persistence layer for Neon (Postgres) without changing the call sites.
// ---------------------------------------------------------------------------

const KEY = "wheredoigokeerthan.places.v1";

let cache: Place[] | null = null;
const listeners = new Set<() => void>();
// Sync engine (lib/sync/client.ts) subscribes here to learn which records
// changed locally so it can push them. applyRemotePlaces() deliberately does
// NOT notify these — pulled records must not be pushed straight back.
const localChangeListeners = new Set<(ids: string[]) => void>();
const persistedListeners = new Set<() => void>(); // see onPersisted()
// Stable reference for the server/initial snapshot (must not be re-created per call).
const EMPTY: Place[] = [];

// Photo ids confirmed written to IndexedDB — only these are stripped from the
// localStorage copy, so a photo is never dropped from LS before IDB has it.
const idbStored = new Set<string>();
let initStarted = false;
// Bumped by every snapshot handed to persistLS. Each write path awaits photo
// stores first, so writes can finish out of order; only the newest snapshot is
// allowed to land, or an older one (a photo since removed, a pre-pull library)
// would overwrite it in localStorage.
let persistGen = 0;
// Set when the stored library could not be read AND could not be copied aside:
// the unreadable original is then the only copy, so nothing may overwrite it.
let holdCorrupt = false;
// Callers that must not move on until their records are on disk (the sync
// cursor). Resolved by the first successful write of a generation >= theirs —
// a superseded snapshot's records are in the newer one — rejected when the
// store refuses or fails to write, so the cursor stays put and the pull repeats.
let writtenGen = 0;
const writeWaiters: { gen: number; resolve: () => void; reject: (e: Error) => void }[] = [];
function settleWaiters(ok: boolean, why?: string) {
  for (let i = writeWaiters.length - 1; i >= 0; i--) {
    const w = writeWaiters[i];
    if (ok && w.gen > writtenGen) continue;
    writeWaiters.splice(i, 1);
    if (ok) w.resolve();
    else w.reject(new Error(why ?? "places not saved"));
  }
}
function whenWritten(gen: number): Promise<void> {
  if (gen <= writtenGen) return Promise.resolve();
  return new Promise((resolve, reject) => writeWaiters.push({ gen, resolve, reject }));
}

// Surfaced in the UI (AppShell banner) — a silent persist failure is data loss.
let persistError: string | null = null;

function setPersistError(msg: string | null) {
  if (persistError === msg) return;
  persistError = msg;
  listeners.forEach((l) => l());
}

function notify() {
  listeners.forEach((l) => l());
}

// Untouched seed places (identical to the shipped fixtures) are dropped — real
// data only. A seed the user edited (visited, rated, tagged…) no longer
// stringify-matches its fixture and is kept.
function stripUntouchedSeeds(places: Place[]): { places: Place[]; dropped: boolean } {
  const fixtures = new Map(SEED_PLACES.map((s) => [s.id, JSON.stringify(s)]));
  const kept = places.filter(
    (p) => !p.id.startsWith("seed-") || fixtures.get(p.id) !== JSON.stringify(p)
  );
  return { places: kept, dropped: kept.length !== places.length };
}

function storedPlaces(): Place[] {
  try {
    const raw = window.localStorage.getItem(KEY);
    return raw ? stripUntouchedSeeds(JSON.parse(raw) as Place[]).places : [];
  } catch {
    return [];
  }
}

const placeTime = (p: Place) => p.updatedAt ?? p.createdAt ?? "";
let photoRemovalState: {
  account: string; places: Map<string, Set<string>>; retired: Set<string>; namespace?: string;
} | null = null;

function filterRemovedPhotos(places: Place[]): Place[] {
  if (typeof window === "undefined") return places;
  const state = photoRemovalState?.account === storedAccount() ? photoRemovalState : null;
  let owner: string | null = null;
  let pending: ReturnType<typeof pendingPhotoRemovals> = [];
  try {
    owner = window.localStorage.getItem(OWNER_KEY);
    if (owner) pending = pendingPhotoRemovals(window.localStorage, owner);
  } catch { /* local storage is not available */ }
  if (!state && !pending.length) return places;
  let changed = false;
  const cleaned = places.map((p) => {
    if (!p.photos?.length) return p;
    const removed = state?.places.get(p.id);
    const photos = p.photos.filter((ph) => {
      if (ph.source === "mine" && (removed?.has(ph.id) || state?.retired.has(ph.id) ||
          pending.some((r) => r.placeId === p.id && r.photoId === ph.id))) return false;
      const address = state?.retired.size ? ph.blobUrl?.match(/\/([^/]+)\/([^/?#]+)(?:[?#].*)?$/) : null;
      return !address || !(address[1] === owner || address[1] === state?.namespace) || !state?.retired.has(address[2]);
    });
    changed ||= photos.length !== p.photos.length;
    return photos.length === p.photos.length ? p : { ...p, photos };
  });
  return changed ? cleaned : places;
}

function editTime(p: Place): string {
  return new Date(Math.max(Date.now(), (Date.parse(placeTime(p)) || 0) + 1)).toISOString();
}

// For recording where a photo is stored, which nobody typed: just after the copy
// it was made from, so an edit made meanwhile on another device still wins.
function justAfter(time: string): string {
  return new Date((Date.parse(time) || 0) + 1).toISOString();
}

function mergeStored(places: Place[], stored = storedPlaces()): Place[] {
  const byId = new Map(stored.map((p) => [p.id, p]));
  let changed = false;
  const merged = places.map((p) => {
    const other = byId.get(p.id);
    byId.delete(p.id);
    if (!other) return p;
    const newest = placeTime(other) > placeTime(p) ? other : p;
    const photos = mergePhotoHandles(newest.photos ?? [], (newest === other ? p : other).photos ?? []);
    const same = newest === p && photos === p.photos;
    changed ||= !same;
    return same ? p : { ...newest, photos };
  });
  return filterRemovedPhotos(changed || byId.size ? [...merged, ...byId.values()] : places);
}

function currentPlaces(): Place[] {
  const places = read();
  return canWriteLibrary() ? mergeStored(places) : places;
}

function read(): Place[] {
  if (cache) return cache;
  if (typeof window === "undefined") return EMPTY;

  const writable = canWriteLibrary();
  let dropped = false;
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Place[];
        ({ places: cache, dropped } = stripUntouchedSeeds(parsed));
      } catch {
        // Corrupt store: preserve the raw string before showing anything else —
        // never let a parse failure silently eat the library.
        try {
          if (mayContainGoogleContent(raw)) {
            holdCorrupt = true;
            setPersistError("Saved data couldn’t be read. The original is still on this device. Open /app/recover.");
          } else {
            if (!writable) throw new Error("Account changed");
            window.localStorage.setItem(`${KEY}.corrupt.${Date.now()}`, raw);
            setPersistError("Saved data couldn’t be read — a backup copy was kept. Export it before adding places.");
          }
        } catch {
          // No room for the copy. Then the original is the only copy there is,
          // and it is left exactly where it is: persistLS will not write over
          // it, and the message stops claiming a backup that does not exist.
          holdCorrupt = true;
          setPersistError(
            "Saved data couldn’t be read, and there’s no room to keep a copy — so it’s being left untouched. Changes made now aren’t saved on this device (sync still sends them up). Open /app/recover."
          );
        }
        cache = [];
      }
    } else {
      cache = [];
    }
  } catch {
    cache = [];
  }

  if (writable) {
    const cleaned = filterRemovedPhotos(cache);
    dropped ||= cleaned !== cache;
    cache = cleaned;
  }
  scheduleInit(dropped);
  return cache;
}

// One-time repair for places captured before the `type` vocabulary covered
// anything but food — the reason a saved fort or lake shows a generic pin and
// appears under no Browse group. Re-derives from the `googleTypes` ALREADY on
// the record, so it costs no API call.
//
// Deliberately a repair and not a migration. Every condition below narrows it:
//   · only records that have googleTypes to derive from
//   · only records carrying no `type` tag at all — a typed place is never read
//     past this line, so nothing you set by hand can be overwritten
//   · only `type` tags are added (cuisine/staple stay where they were)
//   · only records that actually gain a tag are rewritten, so only those get a
//     fresh updatedAt and only those are dirtied for sync
// Mass-stamping updatedAt across the library would beat newer remote records in
// the last-write-wins merge in applyRemotePlaces() — that is the failure this
// shape exists to avoid.
export function rederiveTypeTags(places: Place[]): { places: Place[]; changedIds: string[] } {
  const changedIds: string[] = [];
  const ts = new Date().toISOString();
  const next = places.map((p) => {
    if (!p.googleTypes?.length) return p;
    if (p.tags.some((t) => t.namespace === "type")) return p;
    const derived = withoutRemoved(tagsFromGoogleTypes(p.googleTypes), p.removedTags).filter((t) => t.namespace === "type");
    if (!derived.length) return p;
    const merged = mergeTags(p.tags, derived);
    if (merged.length === p.tags.length) return p;
    changedIds.push(p.id);
    return { ...p, tags: merged, updatedAt: ts };
  });
  // Same array reference back when nothing changed — no commit, no dirty records.
  return changedIds.length ? { places: next, changedIds } : { places, changedIds };
}

// Async boot: hydrate photo dataUrls from IndexedDB, migrate any photos still
// embedded in localStorage into IDB, then persist the slimmed record set.
// Deferred out of read() so the sync render path never mutates storage.
function scheduleInit(persistNeeded: boolean) {
  if (initStarted) return;
  initStarted = true;
  const account = storedAccount();
  const stillCurrent = () => canWriteLibrary() && account === storedAccount();
  setTimeout(async () => {
    if (!stillCurrent()) return;
    let changed = persistNeeded;

    // Repair untyped places before anything else reads the cache. commit()
    // diffs by reference, so exactly the rewritten records are announced to the
    // sync engine as dirty.
    const repaired = rederiveTypeTags(cache ?? []);
    if (repaired.changedIds.length) commit(repaired.places);

    if (idbAvailable()) {
      try {
        const stored = await idbGetAllPhotos();
        if (!stillCurrent()) return;
        stored.forEach((_v, k) => idbStored.add(k));

        const current = cache ?? [];
        // An inline copy may have been restored while IndexedDB was offline.
        // Only matching bytes are safe to drop from the localStorage snapshot.
        for (const p of current) {
          for (const ph of p.photos) {
            if (!stillCurrent()) return;
            if (ph.source !== "google" && ph.dataUrl && stored.get(ph.id) !== ph.dataUrl) idbStored.delete(ph.id);
          }
        }
        let hydratedAny = false;
        const hydrated = current.map((p) => {
          if (!p.photos.length) return p;
          const photos = p.photos.map((ph) => {
            if (ph.source !== "google" && !ph.dataUrl && stored.has(ph.id)) {
              hydratedAny = true;
              return { ...ph, dataUrl: stored.get(ph.id)! };
            }
            return ph;
          });
          return photos === p.photos ? p : { ...p, photos };
        });

        // Migrate embedded photos (pre-IDB stores) into IDB. Only after a put
        // succeeds is the photo eligible for stripping from localStorage.
        for (const p of hydrated) {
          for (const ph of p.photos) {
            if (ph.source !== "google" && ph.dataUrl && !idbStored.has(ph.id)) {
              try {
                await idbPutPhoto(ph.id, ph.dataUrl, stillCurrent);
                idbStored.add(ph.id);
                changed = true;
              } catch {
                /* stays embedded in LS — no data loss */
              }
            }
          }
        }

        if (hydratedAny) {
          // Onto the cache as it is NOW: edits made while the photo store was
          // being read must not be replaced by the snapshot taken before it.
          cache = (cache ?? []).map((p) =>
            p.photos.some((ph) => ph.source !== "google" && !ph.dataUrl && stored.has(ph.id))
              ? { ...p, photos: p.photos.map((ph) => (ph.source !== "google" && !ph.dataUrl && stored.has(ph.id) ? { ...ph, dataUrl: stored.get(ph.id)! } : ph)) }
              : p
          );
          visibleMemo = null;
          notify();
        }
      } catch {
        /* IDB unavailable (private mode…) — records stay embedded in LS */
      }
    }
    if (changed) await writeLibrary(() => {
      if (stillCurrent()) persistLS(cache ?? [], ++persistGen);
    });
  }, 0);
}

// Keep the inline copy until the photo store or a confirmed link can back it up.
function persistLS(places: Place[], gen: number, replace = false) {
  // A newer snapshot was handed over while this one waited on the photo store.
  if (gen !== persistGen) return;
  if (!canWriteLibrary()) {
    settleWaiters(false, "Account changed");
    return;
  }
  if (holdCorrupt) {
    settleWaiters(false, "stored library unreadable");
    return;
  }
  const stored = storedPlaces();
  const next = replace ? places : mergeStored(places, stored);
  const published = () => {
    discardDroppedGooglePhotos(stored, next);
    if (cache !== next) {
      cache = next;
      visibleMemo = null;
      notify();
    }
    writtenGen = gen;
    settleWaiters(true);
    persistedListeners.forEach((l) => l());
  };
  const serialise = (compact: boolean) =>
    JSON.stringify(
      next.map((p) =>
        p.photos.length
          ? {
              ...p,
              photos: p.photos.map((ph) =>
                ph.source !== "google" && (idbStored.has(ph.id) || (compact && ph.blobUrl && !ph.blobPending))
                  ? { ...ph, dataUrl: "" } : ph
              ),
            }
          : p
      )
    );

  // Only a quota failure gets the drop-the-photos retry. Anything else — a
  // malformed record blowing up in serialise(), say — is not a space problem,
  // and telling someone to free space for it sends them to fix the wrong thing
  // while their records genuinely are not saved. Safari reports quota as
  // QuotaExceededError; older WebKit uses the legacy code 22 under a different
  // name, which is why both are checked.
  const isQuota = (e: unknown) =>
    e instanceof DOMException && (e.name === "QuotaExceededError" || e.code === 22);

  try {
    window.localStorage.setItem(KEY, serialise(false));
    setPersistError(null);
    published();
    return;
  } catch (e) {
    if (!isQuota(e)) {
      setPersistError(
        "Couldn’t save — something in your library wouldn’t write. Export a backup now, before adding anything else."
      );
      settleWaiters(false);
      return;
    }
    /* try again with only the bytes still needed on this device */
  }

  // One more chance at a home for the bytes about to be stripped. Best effort
  // and deliberately not awaited: the records are the thing being rescued here
  // and they must not wait on the photo store to answer.
  // Once they land, the write runs again: if every photo now has a home the
  // full write fits and the warning clears instead of outliving the risk it
  // names. Only when at least one landed, so a photo the store keeps refusing
  // cannot loop this.
  if (idbAvailable()) {
    const offers: Promise<boolean>[] = [];
    const account = storedAccount();
    const current = () => canWriteLibrary() && account === storedAccount();
    for (const p of next) {
      for (const ph of p.photos) {
        if (ph.source === "google" || !ph.dataUrl || idbStored.has(ph.id)) continue;
        offers.push(
          idbPutPhoto(ph.id, ph.dataUrl, current).then(
            () => (idbStored.add(ph.id), true),
            () => false
          )
        );
      }
    }
    if (offers.length) {
      void Promise.all(offers).then((landed) => writeLibrary(() => {
        if (landed.some(Boolean) && gen === persistGen && current()) persistLS(cache ?? next, ++persistGen, replace);
      }));
    }
  }

  try {
    window.localStorage.setItem(KEY, serialise(true));
    published();
    // The compact copy may omit a cached external image.
    // Careful with this wording: the retry above re-offers the bytes to
    // IndexedDB but cannot wait for the answer, so "your photos are safe" is a
    // promise this line is not in a position to make. It says what is certainly
    // true — the records are saved — and names the risk instead of soothing it.
    setPersistError(
      "Storage filled up. Your places are saved, but the photos you just added might not be. Sync or export a backup before closing the app."
    );
  } catch {
    setPersistError(
      "Couldn’t save — device storage is full and nothing new is being kept. Export a backup now, before adding anything else."
    );
    settleWaiters(false);
  }
}

function commit(next: Place[], replace = false, previous = cache ?? []) {
  if (!canWriteLibrary()) return;
  const account = storedAccount();
  const current = () => canWriteLibrary() && account === storedAccount();
  const prev = previous;
  const prevById = new Map(prev.map((p) => [p.id, p]));
  const changedIds = next.filter((p) => prevById.get(p.id) !== p).map((p) => p.id);
  next = next.map((p) => prevById.get(p.id) !== p ? withoutGoogleContent(p) : p);
  cache = next;
  notify();

  // Announce locally-changed records (adds, edits, soft-deletes — all still
  // present in `next`) so the sync engine can push them.
  if (changedIds.length) localChangeListeners.forEach((l) => l(changedIds));

  const gen = ++persistGen;
  void (async () => {
    const photoStore = idbAvailable();
    if (photoStore) await stashPhotoBytes(next, current);
    await writeLibrary(() => {
      if (!current() || gen !== persistGen) return;
      persistLS(next, gen, replace);
      if (!photoStore || writtenGen !== gen) return;
      const nextIds = new Set((cache ?? next).flatMap((p) => p.photos.map((ph) => ph.id)));
      for (const p of prev) {
        for (const ph of p.photos) {
          if (ph.source !== "google" && !nextIds.has(ph.id) && idbStored.has(ph.id)) {
            idbStored.delete(ph.id);
            idbDeletePhoto(ph.id, current).catch(() => {});
          }
        }
      }
    });
  })();
}

function discardDroppedGooglePhotos(before: Place[], after: Place[]) {
  if (!idbAvailable()) return;
  const kept = new Set(after.flatMap((p) => p.photos.map((ph) => ph.id)));
  const account = storedAccount();
  const current = () => canWriteLibrary() && account === storedAccount();
  for (const place of before) {
    for (const ph of place.photos) {
      if (ph.source !== "google" || kept.has(ph.id)) continue;
      idbStored.delete(ph.id);
      void idbDeletePhoto(ph.id, current).catch(() => {});
    }
  }
}

// Every photo carrying bytes that the photo store has not confirmed goes there
// first, so persistLS can leave its bytes out of the localStorage copy. One
// path for local edits and pulled records alike: a pulled row's bytes skipping
// this is how 5.7M chars of photos reached a ~5MB localStorage.
async function stashPhotoBytes(places: Place[], current: () => boolean): Promise<void> {
  for (const p of places) {
    for (const ph of p.photos) {
      if (!current()) return;
      if (ph.source === "google" || !ph.dataUrl || idbStored.has(ph.id)) continue;
      try {
        await idbPutPhoto(ph.id, ph.dataUrl, current);
        idbStored.add(ph.id);
      } catch {
        /* stays embedded in LS */
      }
    }
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const uid = () =>
  typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2);

// Tombstones (soft-deleted places) stay in `cache` so deletions sync, but are
// hidden from every UI read. Memoised by the source array's identity so
// useSyncExternalStore sees a stable snapshot between commits (returns the same
// ref when there are no tombstones, so no needless re-renders).
let visibleMemo: { src: Place[]; out: Place[] } | null = null;
function readVisible(): Place[] {
  const full = read();
  if (visibleMemo && visibleMemo.src === full) return visibleMemo.out;
  const out = full.filter((p) => !p.deletedAt).map(withoutGoogleContent);
  visibleMemo = { src: full, out };
  return out;
}

// ---- React hooks ----------------------------------------------------------

export function usePlaces(): Place[] {
  return useSyncExternalStore(
    subscribe,
    () => readVisible(),
    () => EMPTY // server snapshot: stable empty ref (client hydrates after mount)
  );
}

export function usePlace(id: string | null): Place | null {
  const places = usePlaces();
  return id ? places.find((p) => p.id === id) ?? null : null;
}

// Non-hook read of one place from the in-memory mirror — for async helpers
// (e.g. enrichment) that need the current record outside React render.
export function getPlace(id: string): Place | null {
  return readVisible().find((p) => p.id === id) ?? null;
}

// Non-null when the last persist failed (storage full / unreadable store).
export function usePersistError(): string | null {
  return useSyncExternalStore(
    subscribe,
    () => persistError,
    () => null
  );
}

// ---- Mutations ------------------------------------------------------------

export function addPlace(
  input: Omit<Place, "id" | "createdAt" | "visits" | "photos" | "favorite" | "neverAgain"> &
    Partial<Pick<Place, "favorite" | "neverAgain" | "visits" | "photos">>
): Place {
  const ts = new Date().toISOString();
  const place: Place = withoutGoogleContent({
    favorite: false,
    neverAgain: false,
    visits: [],
    photos: [],
    ...input,
    id: uid(),
    createdAt: ts,
    updatedAt: ts,
  });
  commit([place, ...read()]);
  return place;
}

export function updatePlace(id: string, patch: Partial<Place>) {
  // Every edit routes through here (visits, photos, tags, flags, enrichment),
  // so stamping updatedAt once here covers the whole mutation surface.
  const places = currentPlaces();
  commit(places.map((p) => p.id === id ? { ...p, ...patch, updatedAt: editTime(p) } : p), false, places);
}

// Soft delete: the record stays as a tombstone (deletedAt set) so the deletion
// syncs to other devices instead of the place re-appearing on the next pull.
// readVisible() hides tombstones from the UI.
export function removePlace(id: string) {
  const ts = new Date().toISOString();
  updatePlace(id, { deletedAt: ts });
}

export function toggleFavorite(id: string) {
  const p = currentPlaces().find((x) => x.id === id);
  if (p) updatePlace(id, { favorite: !p.favorite });
}

export function toggleNeverAgain(id: string) {
  const p = currentPlaces().find((x) => x.id === id);
  if (p) updatePlace(id, { neverAgain: !p.neverAgain });
}

export function setTags(id: string, tags: Tag[]) {
  const p = currentPlaces().find((x) => x.id === id);
  if (p) updatePlace(id, { tags, removedTags: removedAfter(p.removedTags, p.tags, tags) });
}

interface VisitDraft {
  visit: Omit<Visit, "id" | "createdAt">;
  photos: { id: string; dataUrl: string }[];
  addedTags: Tag[];
  removedTags: Tag[];
  ratings: Place["ratings"];
  spend?: number;
  verdict: "favorite" | "skip" | null;
}

// Keep the draft separate until all bytes and the complete visit can be saved.
// Reread the record after photo I/O so unrelated edits made in the meantime survive.
export async function saveVisit(placeId: string, draft: VisitDraft, signal: AbortSignal): Promise<void> {
  const account = storedAccount();
  const currentAccount = () => canWriteLibrary() && account === storedAccount();
  const checkAccount = () => {
    if (!currentAccount()) throw new Error("Account changed. Reload to keep editing.");
  };
  checkAccount();
  if (holdCorrupt) throw new Error("Restore the unreadable library before saving a visit.");
  const now = new Date().toISOString();
  const visit = { ...draft.visit, id: uid(), createdAt: now };
  const photos: Photo[] = draft.photos.map((ph) => ({
    ...ph, source: "mine", scope: "visit", visitId: visit.id, createdAt: now,
  }));
  const staged: string[] = [];
  try {
    if (idbAvailable()) {
      for (const ph of photos) {
        checkAccount();
        signal.throwIfAborted();
        if (idbStored.has(ph.id)) continue;
        try {
          await idbPutPhoto(ph.id, ph.dataUrl, currentAccount);
          idbStored.add(ph.id);
          staged.push(ph.id);
        } catch { /* preserve the full image inline if photo storage is unavailable */ }
      }
    }
    // Photos still held inline from a time without photo storage move out first,
    // or they can leave no room for this visit.
    if (idbAvailable()) {
      await stashPhotoBytes(currentPlaces(), currentAccount);
    }
    await writeLibrary(() => {
      checkAccount();
      signal.throwIfAborted();
      // Shrink what is stored before writing anything new, tags included.
      const stored = storedPlaces();
      if (stored.some((p) => p.photos.some((ph) => ph.dataUrl && idbStored.has(ph.id)))) {
        window.localStorage.setItem(KEY, slimmed(stored));
      }
      const places = currentPlaces();
      const current = places.find((p) => p.id === placeId && !p.deletedAt);
      if (!current) throw new Error("This place was removed before the visit could be saved.");
      const tags = current.tags.filter((t) => !draft.removedTags.some((r) => r.namespace === t.namespace && r.value === t.value));
      const nextTags = mergeTags(tags, draft.addedTags);
      const updated: Place = {
        ...current, status: "visited", updatedAt: editTime(current),
        visits: [visit, ...current.visits], photos: [...current.photos, ...photos],
        tags: nextTags, removedTags: removedAfter(current.removedTags, current.tags, nextTags), myRating: visit.rating ?? current.myRating,
      };
      if (draft.ratings && Object.keys(draft.ratings).length) updated.ratings = { ...current.ratings, ...draft.ratings };
      if (draft.spend !== undefined) updated.myBudgetPerPerson = draft.spend;
      if (draft.verdict) {
        updated.favorite = draft.verdict === "favorite";
        updated.neverAgain = draft.verdict === "skip";
      }
      const vocab = { ...storedTags() };
      let vocabChanged = false;
      for (const { namespace, value } of draft.addedTags) {
        if (!TAG_OPTIONS[namespace].includes(value) && !vocab[namespace].includes(value)) {
          vocab[namespace] = [...vocab[namespace], value];
          vocabChanged = true;
        }
      }
      persistAndPublish(places.map((p) => p.id === placeId ? updated : p), [placeId], vocabChanged ? vocab : null);
    });
  } catch (err) {
    // The draft owns these fresh IDs until a place references them. A late
    // IDB write after Cancel must not leave an invisible photo on the device.
    if (!currentAccount()) throw err;
    const referenced = new Set(currentPlaces().flatMap((p) => p.photos.map((ph) => ph.id)));
    await Promise.all(staged.filter((id) => !referenced.has(id)).map(async (id) => {
      idbStored.delete(id);
      await idbDeletePhoto(id, currentAccount).catch(() => {});
    }));
    throw err;
  }
}

// Been there, nothing else known: no visit is invented to say so.
export function markBeen(id: string) {
  if (getPlace(id)?.status === "watchlist") updatePlace(id, { status: "visited" });
}

export function addPhoto(id: string, photo: Omit<Photo, "id" | "createdAt">) {
  if (photo.source === "google") return;
  const p = currentPlaces().find((x) => x.id === id);
  if (!p || p.deletedAt) return;
  const ph: Photo = { ...photo, id: uid(), createdAt: new Date().toISOString() };
  updatePlace(id, { photos: [...p.photos, ph] });
}

export function setVisitPhotoPublic(placeId: string, photoId: string, checked: boolean) {
  const place = currentPlaces().find((p) => p.id === placeId && !p.deletedAt);
  const photo = place?.photos.find((ph) => ph.id === photoId);
  if (!place || !photo || !canPublishVisitPhoto(photo) || (photo.publicOnMap === true) === checked) return;
  // Always later than the choice it replaces, even if another device's clock ran ahead.
  const last = Date.parse(photo.publicOnMapAt ?? "") || 0;
  const publicOnMapAt = new Date(Math.max(Date.now(), last + 1)).toISOString();
  updatePlace(placeId, { photos: place.photos.map((ph) => ph === photo ? { ...ph, publicOnMap: checked, publicOnMapAt } : ph) });
}

export async function removePhoto(placeId: string, photoId: string) {
  const account = storedAccount();
  try {
    await writeLibrary(() => {
      if (!canWriteLibrary() || storedAccount() !== account) return;
      const places = currentPlaces();
      const p = places.find((x) => x.id === placeId && !x.deletedAt);
      const photo = p?.photos.find((ph) => ph.id === photoId);
      if (!p || !photo) return;
      const storage = window.localStorage;
      const owner = storage.getItem(OWNER_KEY);
      if (owner && photo.source === "mine" && validPhotoRemoval({ placeId, photoId })) {
        queuePhotoRemoval(storage, owner, { placeId, photoId });
      }
      const updated = { ...p, updatedAt: editTime(p), photos: p.photos.filter((ph) => ph.id !== photoId) };
      commit(places.map((row) => row === p ? updated : row), false, places);
    });
  } catch {
    setPersistError("Couldn’t save — something in your library wouldn’t write. Export a backup now, before adding anything else.");
  }
}

// ---- Sync integration -----------------------------------------------------
// Bridge between the local store and lib/sync/client.ts.

// Register a listener for locally-originated record changes; returns an
// unsubscribe. The engine uses this to queue pushes.
export function onLocalChange(cb: (ids: string[]) => void): () => void {
  localChangeListeners.add(cb);
  return () => localChangeListeners.delete(cb);
}

// Fired after each successful write of the place snapshot — the moment the
// store has just made room (photo bytes stripped), so small writes that failed
// for space (the sync queue) can try again.
export function onPersisted(cb: () => void): () => void {
  persistedListeners.add(cb);
  return () => persistedListeners.delete(cb);
}

export interface RemotePlaceRow {
  id: string;
  data: Place;
  updated_at: string; // ISO, server-canonicalised
  deleted_at: string | null;
}

// Merge server records into the local store, last-write-wins by updatedAt.
// Local photo *bytes* are preserved (server records carry photo metadata only
// in this phase, so overwriting would drop them). Persists locally but does NOT
// emit a local change, so merged records aren't pushed back to the server.
export function applyRemotePlaces(rows: RemotePlaceRow[], removals?: PhotoRemovalState): Promise<void> {
  if (!canWriteLibrary()) return Promise.reject(new Error("Account changed"));
  if (!rows.length && !removals) return Promise.resolve();
  const account = storedAccount();
  if (removals && (removals.removed.length || removals.retired.length)) {
    if (photoRemovalState?.account !== account) {
      photoRemovalState = { account, places: new Map(), retired: new Set() };
    }
    photoRemovalState.namespace = removals.namespace;
    for (const { placeId, photoId } of removals.removed) {
      if (!photoRemovalState.places.has(placeId)) photoRemovalState.places.set(placeId, new Set());
      photoRemovalState.places.get(placeId)!.add(photoId);
    }
    for (const id of removals.retired) photoRemovalState.retired.add(id);
  }
  const current = () => canWriteLibrary() && account === storedAccount();
  const localPlaces = currentPlaces();
  const byId = new Map(localPlaces.map((p) => [p.id, p]));
  let changed = localPlaces !== cache;
  function mergePulledPhotos(photos: Photo[], supplemental: Photo[], pulled: Photo[]): Photo[] {
    const confirmed = new Map(pulled.filter((ph) => ph.blobUrl).map((ph) => [ph.id, ph.blobUrl]));
    const merged = mergePhotoHandles(photos, supplemental);
    if (!merged.some((ph) => ph.blobPending && confirmed.get(ph.id) === ph.blobUrl)) return merged;
    return merged.map((ph) => ph.blobPending && confirmed.get(ph.id) === ph.blobUrl
      ? { ...ph, blobPending: undefined } : ph);
  }
  for (const incomingRow of rows) {
    const remoteRow = { ...incomingRow, data: withoutGoogleContent(incomingRow.data) };
    // Bytes a pulled row carries for a photo already in Blob are never taken:
    // they are not in IndexedDB on this device, so persistLS would embed them —
    // 5.7M chars from 8 photos, past the ~5MB localStorage ceiling, which is
    // the "Storage filled up" banner. downloadPhotos() fetches them into IDB.
    const remotePhotos = dropBlobBackedBytes(remoteRow.data.photos ?? []);
    const row =
      remotePhotos === remoteRow.data.photos ? remoteRow : { ...remoteRow, data: { ...remoteRow.data, photos: remotePhotos } };
    const local = byId.get(row.id);
    const localTs = local ? local.updatedAt ?? local.createdAt ?? "" : "";
    if (local && localTs >= row.updated_at) {
      // The local PLACE wins, but the remote record may know the Blob handle
      // produced by another device. This metadata is monotonic for a photo id,
      // so enrich matching local photos without reviving remote-only photos or
      // emitting a local edit.
      const photos = mergePulledPhotos(local.photos, row.data.photos ?? [], row.data.photos ?? []);
      if (photos !== local.photos) {
        byId.set(row.id, withoutGoogleContent({ ...local, photos }));
        changed = true;
      }
      continue;
    }
    const incoming = row.data.photos ?? [];
    const photos = mergePulledPhotos(incoming, local?.photos ?? [], incoming);
    const unresolved = photos.some((ph) => ph.blobPending);
    byId.set(row.id, {
      ...row.data,
      id: row.id,
      updatedAt: unresolved ? justAfter(row.updated_at) : row.updated_at,
      deletedAt: row.deleted_at ?? undefined,
      // The remote list is authoritative when the remote place is newer, but
      // bytes already present on this device are still the cheapest source.
      photos,
    });
    changed = true;
  }
  // Nothing new — but "already in the cache" is not "on disk": a retry after
  // a failed write finds these rows applied in memory only, and resolving here
  // would let pull move its cursor past records that were never saved. So the
  // shortcut holds only when the newest snapshot has actually been written.
  const merged = Array.from(byId.values());
  const cleaned = filterRemovedPhotos(merged);
  changed ||= cleaned !== merged;
  if (!changed && writtenGen >= persistGen) return Promise.resolve();
  if (changed) {
    cache = cleaned;
    visibleMemo = null;
    notify();
  }
  // Not dirtied — pulled records are not pushed back — but their bytes take
  // the same road into the photo store as a local edit's.
  const snapshot = read();
  const gen = ++persistGen;
  // Registered BEFORE the write starts: without IndexedDB the write below runs
  // synchronously, and a waiter added after a failed one would never settle.
  const written = whenWritten(gen);
  void (async () => {
    if (idbAvailable()) await stashPhotoBytes(snapshot, current);
    await writeLibrary(() => {
      if (current()) persistLS(snapshot, gen);
      else if (gen === persistGen) settleWaiters(false, "Account changed");
    });
  })();
  // The caller (pull) moves its cursor only once these records are on disk.
  return written;
}

// Full snapshot including tombstones — what the engine pushes. Non-hook read.
export function snapshotForSync(): Place[] {
  return currentPlaces().map(withoutGoogleContent);
}

// Record a photo's Blob URL after upload — a real change, so it syncs like any
// edit (the URL is the cross-device handle for the bytes).
export async function setPhotoBlobUrl(placeId: string, photoId: string, blobUrl: string): Promise<void> {
  const account = storedAccount();
  await writeLibrary(() => {
    if (account !== storedAccount() || !canWriteLibrary()) return;
    const places = currentPlaces();
    const p = places.find((row) => row.id === placeId && !row.deletedAt);
    if (!p?.photos.some((ph) => ph.id === photoId && !ph.blobUrl)) return;
    const updated = {
      ...p,
      updatedAt: justAfter(placeTime(p)),
      photos: p.photos.map((ph) => ph.id === photoId ? { ...ph, blobUrl, blobPending: true } : ph),
    };
    persistAndPublish(places.map((row) => row === p ? updated : row), [placeId], null);
  });
}

// Account changes keep live local places, with photo links belonging to the new account only.
export function prepareAccountCopy(dropDeleted: boolean, clearLinks: boolean): void {
  if (!dropDeleted && !clearLinks) return;
  const current = currentPlaces();
  photoRemovalState = null;
  const live = dropDeleted ? current.filter((p) => !p.deletedAt) : current;
  const next = clearLinks ? live.map((p) => {
    if (!p.photos.some((ph) => ph.blobUrl)) return p;
    return withoutGoogleContent({ ...p, photos: p.photos.map((ph) => ({ ...ph, blobUrl: undefined, blobPending: undefined })) });
  }) : live;
  if (next.length !== current.length || next.some((p, i) => p !== current[i])) {
    window.localStorage.setItem(KEY, slimmed(next));
    cache = next;
    visibleMemo = null;
    writtenGen = ++persistGen;
    settleWaiters(true);
    notify();
  }
}

// Hydrate a photo's bytes (downloaded from Blob on another device) into the
// in-memory cache for display. Not persisted or dirtied — the bytes live in IDB
// (written by the caller) and re-hydrate from there on next boot.
export function applyRemotePhoto(photoId: string, dataUrl: string): void {
  if (!canWriteLibrary()) return;
  // Register the id FIRST, and before the `found` check.
  //
  // The caller (downloadPhotos in lib/sync/client.ts) has already written these
  // bytes to IndexedDB — it is the only idbPutPhoto call outside this file, and
  // it could not reach `idbStored`, which is module-private here. So a photo
  // pulled from Blob was safely in the photo store and still looked unconfirmed
  // to persistLS, which therefore kept its FULL base64 in the localStorage copy
  // for the rest of the session. Every downloaded photo silently added
  // 200–500KB to a snapshot with a ~5MB ceiling, for no benefit: the bytes were
  // already stored. It corrected itself on the next boot, when scheduleInit
  // reads every key out of IndexedDB — which is exactly why it never showed up
  // as a reproducible bug, only as a device that ran out of room mid-session.
  //
  // Before the `found` check because the bytes are in IndexedDB either way; a
  // photo whose place is missing is precisely the case that must not leave the
  // set stale.
  idbStored.add(photoId);

  let found = false;
  const next = read().map((p) => {
    if (!p.photos.some((ph) => ph.id === photoId && !ph.dataUrl)) return p;
    found = true;
    return { ...p, photos: p.photos.map((ph) => (ph.id === photoId ? { ...ph, dataUrl } : ph)) };
  });
  if (!found) return;
  cache = next;
  visibleMemo = null;
  notify();
}

// ---- Custom tags vocabulary ----------------------------------------------
// User-added tag values per namespace, merged with the fixed TAG_OPTIONS in the
// UI. Persisting them here makes a tag you invent on one place available on all.

type TagVocab = Record<TagNamespace, string[]>;
const TAG_KEY = "wheredoigokeerthan.tags.v1";
const EMPTY_VOCAB: TagVocab = { type: [], cuisine: [], staple: [], occasion: [], vibe: [], practical: [] };

let tagCache: TagVocab | null = null;
const tagListeners = new Set<() => void>();

function storedTags(): TagVocab {
  try {
    const raw = window.localStorage.getItem(TAG_KEY);
    return raw ? { ...EMPTY_VOCAB, ...(JSON.parse(raw) as Partial<TagVocab>) } : EMPTY_VOCAB;
  } catch {
    return EMPTY_VOCAB;
  }
}

function readTags(): TagVocab {
  canWriteLibrary();
  return tagCache ??= storedTags();
}

function commitTags(next: TagVocab) {
  if (!canWriteLibrary()) return;
  tagCache = next;
  try {
    window.localStorage.setItem(TAG_KEY, JSON.stringify(next));
  } catch (e) {
    console.warn("wheredoigokeerthan: could not persist tags.", e);
  }
  tagListeners.forEach((l) => l());
}

function subscribeTags(listener: () => void) {
  tagListeners.add(listener);
  return () => tagListeners.delete(listener);
}

export function useCustomTags(): TagVocab {
  return useSyncExternalStore(subscribeTags, readTags, () => EMPTY_VOCAB);
}

// Add a custom value to a namespace (normalised, de-duped). Returns the stored value.
export function normalizeTag(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, "-");
}

export function addCustomTag(ns: TagNamespace, raw: string): string {
  const value = normalizeTag(raw);
  if (!value) return value;
  if (!canWriteLibrary()) return value;
  const account = storedAccount();
  void writeLibrary(() => {
    if (account !== storedAccount() || !canWriteLibrary()) return;
    const vocab = storedTags();
    if (!vocab[ns].includes(value)) commitTags({ ...vocab, [ns]: [...vocab[ns], value] });
  });
  return value;
}

// ---- Backup (export / import) ---------------------------------------------
// The v1 insurance policy: everything (records + photo dataUrls + custom tags)
// in one JSON file. Also the migration path to the v2 cloud store.

export interface BackupFile {
  app: "wheredoigokeerthan";
  version: 1;
  exportedAt: string;
  places: Place[];
  tags: TagVocab;
}

export function exportData(): BackupFile {
  return {
    app: "wheredoigokeerthan",
    version: 1,
    exportedAt: new Date().toISOString(),
    places: readVisible(), // hydrated, tombstones excluded — photo dataUrls embedded in the file
    tags: readTags(),
  };
}

export const photosNotHere = (places: Place[]) =>
  places.reduce((n, p) => n + p.photos.filter((ph) => ph.source === "mine" && !ph.dataUrl).length, 0);

// Trigger the browser download of a backup file. Shared by the Backup menu
// and the quiet export shortcut tucked into the map's attribution disclosure.
// Returns the place count, and how many of the person's own photos have no
// picture on this device and so are not in the file.
export function downloadBackup(): { places: number; missing: number } {
  const data = exportData();
  const blob = new Blob([JSON.stringify(data)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `wheredoigokeerthan-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  return { places: data.places.length, missing: photosNotHere(data.places) };
}

// A photo deleted while signed in stays deleted under its own id, on every
// device. One coming back from a backup is therefore added as a new photo, to
// whichever copy of the place is newer, so it doesn’t undo later edits.
function bringBackPhotos(places: Place[]): Place[] {
  if (!storedAccount().startsWith("signed-in:")) return places;
  const here = new Set(currentPlaces().flatMap((p) => p.photos.map((ph) => ph.id)));
  const byId = new Map(currentPlaces().map((p) => [p.id, p]));
  return places.map((p) => {
    const back = (ph: Photo) => ph.source === "mine" && !!ph.dataUrl && !here.has(ph.id);
    if (!p.photos?.some(back)) return p;
    const photos = p.photos.map((ph) => {
      if (!back(ph)) return ph;
      const restored = { ...ph, id: uid(), blobUrl: undefined, blobPending: undefined };
      delete restored.publicOnMap;
      delete restored.publicOnMapAt;
      return restored;
    });
    const now = byId.get(p.id);
    const updatedAt = editTime(now ?? p);
    if (!now || now.deletedAt || placeTime(now) <= placeTime(p)) return { ...p, updatedAt, photos };
    const returned = photos.filter((ph) => !here.has(ph.id) && ph.source === "mine" && !!ph.dataUrl);
    const visits = p.visits.filter((v) => !now.visits.some((n) => n.id === v.id) && returned.some((ph) => ph.visitId === v.id));
    return { ...now, updatedAt, visits: [...now.visits, ...visits], photos: [...now.photos, ...returned] };
  });
}

// Replaces the library on this device. Throws with a readable message on bad
// input, or if the result could not be saved.
export async function importData(text: string): Promise<number> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("That file isn’t valid JSON.");
  }
  const b = parsed as Partial<BackupFile>;
  if (!Array.isArray(b.places)) throw new Error("No places found in that file.");
  for (const p of b.places) {
    if (typeof p?.id !== "string" || typeof p?.name !== "string" || typeof p?.lat !== "number" || typeof p?.lng !== "number") {
      throw new Error("That file doesn’t look like a wheredoigokeerthan backup.");
    }
  }
  // Importing replaces the library by definition — the explicit way out of a
  // held, unreadable store (see holdCorrupt).
  if (!canWriteLibrary()) throw new Error("Account changed");
  holdCorrupt = false;
  // Asked for first: without IndexedDB the write runs, and can fail, at once.
  const written = whenWritten(persistGen + 1).catch(() => {
    throw new Error("This device couldn’t save the backup, probably because it’s out of space.");
  });
  commit(bringBackPhotos(b.places as Place[]), true);
  await written;
  if (b.tags && typeof b.tags === "object") {
    commitTags({ ...EMPTY_VOCAB, ...(b.tags as Partial<TagVocab>) });
  }
  return b.places.length;
}

// Save a complete local snapshot before announcing it to React or the sync queue.
// A failed write leaves the prior library and tag vocabulary active.
const slimmed = (places: Place[]) =>
  JSON.stringify(places.map((p) => ({ ...p, photos: p.photos.map((ph) =>
    ph.source !== "google" && idbStored.has(ph.id) ? { ...ph, dataUrl: "" } : ph) })));

export async function addMapsImport(selected: MapsImportPlace[]): Promise<number> {
  const account = storedAccount();
  return writeLibrary(() => {
    if (!canWriteLibrary() || account !== storedAccount()) throw new Error("Account changed");
    const places = currentPlaces();
    if (holdCorrupt) throw new Error("Restore your library before importing places.");
    const visible = places.filter((p) => !p.deletedAt);
    const added: Place[] = [];
    const now = new Date().toISOString();
    for (const row of selected) {
      const same = findDuplicate(row, visible);
      if (same) {
        // The same place in two lists: one pin, with the notes from both.
        const mine = added.find((p) => p.id === same.id);
        if (mine) mine.notes = joinNotes(mine.notes, row.notes);
        continue;
      }
      const place: Place = {
        ...row, id: uid(), status: "watchlist", favorite: false, neverAgain: false,
        myRating: null, myBudgetPerPerson: null,
        tags: [], photos: [], visits: [], source: row.googlePlaceId ? "search" : "manual",
        createdAt: now, updatedAt: now,
      };
      visible.push(place);
      added.push(place);
    }
    if (added.length) persistAndPublish([...added, ...places], added.map((p) => p.id), null);
    return added.length;
  });
}

function persistAndPublish(next: Place[], changedIds: string[], vocab: TagVocab | null) {
  const changed = new Set(changedIds);
  next = next.map((p) => changed.has(p.id) ? withoutGoogleContent(p) : p);
  const before = storedPlaces();
  const storage = window.localStorage;
  const oldTags = storage.getItem(TAG_KEY);
  if (vocab) storage.setItem(TAG_KEY, JSON.stringify(vocab));
  try {
    storage.setItem(KEY, slimmed(next));
  } catch (err) {
    if (vocab && oldTags === null) storage.removeItem(TAG_KEY);
    else if (vocab && oldTags !== null) storage.setItem(TAG_KEY, oldTags);
    throw err;
  }
  discardDroppedGooglePhotos(before, next);
  holdCorrupt = false;
  writtenGen = ++persistGen;
  settleWaiters(true);
  cache = next;
  if (vocab) { tagCache = vocab; tagListeners.forEach((fn) => fn()); }
  setPersistError(null);
  notify();
  localChangeListeners.forEach((fn) => fn(changedIds));
  for (const fn of persistedListeners) fn();
}

// Put recovered records back, MERGING rather than replacing.
//
// Deliberately not importData(). That one replaces the whole library, which is
// right for restoring a backup file and catastrophic here: recovery runs on a
// device that still holds a working map, and the found records are a handful
// that fell out of it. Replacing would trade a small loss for a total one.
//
// A record already present wins if it is newer, so re-running this can't undo
// an edit made since. Everything actually written goes through commit(), so the
// sync engine sees it as a local change and pushes it — which is the whole
// point: these are records that never reached the server.
export function restorePlaces(found: Place[]): number {
  if (!found.length || !canWriteLibrary()) return 0;
  // The records being put back are salvaged from the very store the hold was
  // protecting; restoring them is the recovery the hold was waiting for.
  holdCorrupt = false;
  const byId = new Map(read().map((p) => [p.id, p]));
  const ts = (p: Place) => p.updatedAt ?? p.createdAt ?? "";
  const now = new Date().toISOString();
  let restored = 0;

  // These records come out of a store that FAILED to parse, salvaged one object
  // at a time and accepted on four fields (id/name/lat/lng). Everything else may
  // be missing, and commit() iterates `p.photos` while persistLS reads
  // `p.photos.length` — both unguarded. A record with no photos array therefore
  // throws inside commit's async block, so persistLS never runs: the merge lives
  // only in memory, the screen has already said "N put back", the ids are in the
  // dirty queue, and after a reload they are queued ids with no record behind
  // them. The recovery tool would manufacture the exact state it exists to
  // diagnose. Normalised here, at the one door these records come through.
  const whole = (p: Place): Place => ({
    ...p,
    photos: Array.isArray(p.photos) ? p.photos : [],
    visits: Array.isArray(p.visits) ? p.visits : [],
    tags: Array.isArray(p.tags) ? p.tags : [],
  });

  for (const raw of found) {
    const p = whole(raw);
    const existing = byId.get(p.id);
    if (existing && ts(existing) >= ts(p)) continue;
    // A fresh updatedAt, because the server has never seen this record and the
    // original stamp may predate rows already up there. Without it the push
    // would land behind the server-side last-write-wins guard and be dropped in
    // silence — the same silence that lost it the first time.
    //
    // deletedAt is carried through rather than blanked. Blanking it made this
    // function a resurrection primitive: hand it a tombstone and it returns a
    // live place and pushes it everywhere. The caller already filters tombstones
    // out (scanForLostData), so this changes nothing today and means the damage
    // is not one bad call away tomorrow.
    byId.set(p.id, { ...p, updatedAt: now });
    restored++;
  }

  if (restored) commit(Array.from(byId.values()));
  return restored;
}

// ---- Duplicate guard ------------------------------------------------------

// Returns an existing place if the candidate looks like a dupe: same Google
// place id, or a close-by name match (name similarity alone is NOT enough —
// chains have many outlets, so a fuzzy hit also requires ~120m proximity, and
// a place with a DIFFERENT Google id is never a fuzzy match).
export function findDuplicate(
  candidate: {
    googlePlaceId?: string | null;
    name: string;
    lat: number;
    lng: number;
  },
  list: Place[] = readVisible()
): Place | null {
  if (candidate.googlePlaceId) {
    const byId = list.find((p) => p.googlePlaceId === candidate.googlePlaceId);
    if (byId) return byId;
  }
  // Letters of any script: an all-Kannada name must not reduce to nothing,
  // which would match every place nearby.
  const norm = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]/gu, "");
  const cn = norm(candidate.name);
  if (!cn) return null;
  return (
    list.find((p) => {
      if (candidate.googlePlaceId && p.googlePlaceId && p.googlePlaceId !== candidate.googlePlaceId) {
        return false; // distinct Google places (e.g. two outlets of a chain)
      }
      const near =
        Math.abs(p.lat - candidate.lat) < 0.0011 &&
        Math.abs(p.lng - candidate.lng) < 0.0011; // ~120m
      if (!near) return false;
      return norm(p.name) === cn || norm(p.name).includes(cn.slice(0, 5));
    }) ?? null
  );
}
