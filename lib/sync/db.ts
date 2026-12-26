// Server-only Neon access for cross-device sync.
//
// Points at the dedicated `imhungry` database via SYNC_DATABASE_URL —
// deliberately NOT the shared DATABASE_URL (that's the Nexie DB the Vercel
// integration injected), so this app can never read or write Nexie data.
//
// Records only. Photo *bytes* live in Vercel Blob (a later phase); the `data`
// jsonb holds the Place record with photo dataUrls stripped.

import { randomUUID } from "node:crypto";
import { neon } from "@neondatabase/serverless";
import {
  aliasId,
  hidePhotoOwner,
  LIBRARY_ID,
  libraryId,
  loginKeysConfigured,
  seal,
  secretCheck,
  showPhotoOwner,
  unseal,
  upgradeOn,
} from "../loginKeys";
import { withoutGoogleContent } from "../placeContent";
import { preserveStoredPhotoHandles, takePublishChoices } from "../photoMerge";
import { PHOTO_REMOVALS_PER_REQUEST, type PhotoRemoval } from "../photoRemovals";

const url = process.env.SYNC_DATABASE_URL;

// Sync is optional. With no URL (e.g. a preview deploy without the var), the app
// still runs fully local-first and the sync routes report themselves disabled.
export const syncConfigured = Boolean(url);
const sql = url ? neon(url) : null;

function db() {
  if (!sql) throw new Error("SYNC_DATABASE_URL is not configured");
  return sql;
}

// A device signs in with a bearer, computed on the CLIENT (see
// app/api/sync/route.ts) — the password or phrase itself never reaches the
// server. The `owner` column holds a library id worked out from that bearer
// with a server secret, so what is stored here cannot be used to sign in
// (lib/loginKeys.ts). Rows written before that hold the bearer itself until
// they are moved; openLibrary is the one place that knows which is which.
export interface Library {
  id: string; // what the owner column holds
  bearer: string; // what the device presented
  exists: boolean;
  deleted: boolean; // its owner deleted it, and nobody has signed up again since
}

// Mirrors lib/sync/schema.sql so a fresh deploy self-provisions on first call.
let schemaReady = false;
export async function ensureSchema(): Promise<void> {
  if (schemaReady) return;
  const s = db();
  await s`create table if not exists places (
    owner text not null, id text not null, data jsonb not null,
    updated_at timestamptz not null, deleted_at timestamptz,
    primary key (owner, id))`;
  await s`create index if not exists places_owner_updated_idx on places (owner, updated_at)`;
  await s`create table if not exists tag_vocab (
    owner text not null, ns text not null, vals jsonb not null,
    updated_at timestamptz not null, primary key (owner, ns))`;
  // Which owner keys are REAL, independent of whether they hold any places.
  //
  // Existence used to be inferred from the place count, and that was wrong in
  // both directions: a just-created library and a library whose places were all
  // deleted both reported "nothing opens with this", which told the truthful
  // owner their own key was wrong AND charged them the anti-guessing budget on
  // every sync. `phone` is null unless the person signed up with one.
  await s`create table if not exists owners (
    owner text primary key,
    phone text,
    created_at timestamptz not null default now(),
    last_seen timestamptz not null default now())`;
  await s`create index if not exists owners_phone_idx on owners (phone)`;
  // A second key to the SAME library.
  //
  // An account's owner key is sha256 of phone-and-password, so a recovery
  // phrase cannot derive the same key — it would name a different library. This
  // maps the phrase's hash onto the owner it rescues, which is what makes it
  // actual recovery rather than a second empty map. Without it "there is no
  // password reset" is the whole story, and the first person to forget theirs
  // loses everything they saved.
  //
  // Only the HASH of the phrase is stored, so this table cannot be read back
  // into a phrase any more than the owner column can be read back into a
  // password.
  await s`create table if not exists owner_alias (
    alias text primary key,
    owner text not null,
    created_at timestamptz not null default now())`;
  // Which library a recovery entry belongs to, for deleting the library: the
  // sealed owner column cannot be searched.
  await s`alter table owner_alias add column if not exists library text`;
  await s`create table if not exists photo_usage (
    owner text not null, photo_id text not null, bytes int not null,
    updated_at timestamptz not null default now(), primary key (owner, photo_id))`;
  await s`create table if not exists photo_removals (
    owner text not null, place_id text not null, photo_id text not null,
    primary key (owner, place_id, photo_id))`;
  await s`create table if not exists photo_deletions (
    owner text not null, photo_id text not null, ticket uuid,
    primary key (owner, photo_id))`;
  // Ids of deleted libraries, so another device that is still signed in cannot
  // bring one back by syncing.
  await s`create table if not exists deleted_accounts (
    id text primary key, deleted_at timestamptz not null default now())`;
  await s`create table if not exists login_key_check (id int primary key, value text not null)`;
  await s`do $migration$
begin
  perform pg_advisory_xact_lock(165412, 1);
  if not exists (select 1 from pg_trigger where tgrelid = 'places'::regclass and tgname = 'place_change_revision') then
    alter table places add column if not exists revision bigint not null default 0;
    create table if not exists place_change_counters (owner text primary key, revision bigint not null);
    create or replace function stamp_place_revision() returns trigger language plpgsql as $stamp$
    begin
      insert into place_change_counters as c values (new.owner, 1)
      on conflict (owner) do update set revision = c.revision + 1
      returning revision into new.revision;
      return new;
    end;
    $stamp$;
    create trigger place_change_revision before insert or update on places
      for each row execute function stamp_place_revision();
    create index if not exists places_owner_revision_idx on places(owner, revision);
  end if;
end;
$migration$`;
  if (!(await upgradeStarted()) && upgradeOn()) {
    await s`insert into login_key_check (id, value) values (1, ${secretCheck()}) on conflict do nothing`;
    await upgradeStarted();
  }
  if (upgradeOn()) await moveOldLibraries();
  schemaReady = true;
}

// Has any library been moved to its new id? Throws if one has and this server
// does not hold the secret it was done with: carrying on would show everyone an
// empty map and then file their places under a second one.
let started = false;
async function upgradeStarted(): Promise<boolean> {
  if (started) return true;
  const s = db();
  const [made] = await s`select to_regclass('login_key_check') is not null as ok`;
  if (!made?.ok) return false;
  const [row] = await s`select value from login_key_check where id = 1`;
  if (!row) return false;
  if (!loginKeysConfigured() || row.value !== secretCheck()) {
    throw new Error("ACCOUNT_KEY_SECRET is missing or is not the one this database was upgraded with");
  }
  return (started = true);
}

// The library a bearer opens. With the upgrade on, one still filed under its
// bearer is moved first, so nobody signs in again and nothing is left behind by
// an earlier version that was still serving.
export async function openLibrary(bearer: string): Promise<Library> {
  const s = db();
  if (!loginKeysConfigured()) {
    const [r] = await s`select exists(select 1 from owners where owner = ${bearer})
      or exists(select 1 from places where owner = ${bearer}) as old`;
    return { id: bearer, bearer, exists: Boolean(r?.old), deleted: false };
  }
  const id = libraryId(bearer);
  // Places too, not only the owners row: libraries that predate that table have
  // none, and tombstones count so an emptied library is still somebody's.
  const [r] = await s`select
    exists(select 1 from deleted_accounts where id = ${id}) as deleted,
    exists(select 1 from owners where owner = ${id}) or exists(select 1 from places where owner = ${id}) as current,
    exists(select 1 from owners where owner = ${bearer}) or exists(select 1 from places where owner = ${bearer}) as old`;
  if (r?.deleted) return { id, bearer, exists: false, deleted: true };
  const exists = Boolean(r?.current || r?.old);
  if (!upgradeOn()) return { id: r?.current ? id : bearer, bearer, exists, deleted: false };
  if (r?.old) await moveLibrary(bearer);
  return { id, bearer, exists, deleted: false };
}

// Goes first in every write. Fails the whole transaction (by dividing by zero)
// if the library was deleted, or was moved to its new id after this request
// looked it up: the device tries again and lands in the right place. The lock
// makes writes take turns with a move or a deletion, so neither can miss a row
// that was already on its way.
export function writeFence(id: string) {
  if (!loginKeysConfigured()) return [];
  const s = db();
  const key = LIBRARY_ID.test(id) ? id : libraryId(id);
  return [
    s`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`,
    s`select 1 / (case when exists(select 1 from deleted_accounts where id = ${key})
      or (${key} <> ${id} and (exists(select 1 from owners where owner = ${key}) or exists(select 1 from places where owner = ${key})))
      then 0 else 1 end) as ok`,
  ];
}

const lockLibrary = (id: string) => db()`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`;

function photoWriteFence({ id, bearer }: Library) {
  return [lockLibrary(loginKeysConfigured() ? libraryId(bearer) : id), ...writeFence(id)];
}

const photoOwners = ({ id, bearer }: Library) => [...new Set([id, bearer])];
const photoNamespaces = (library: Library) => [...photoOwners(library), "-"];

// Refile everything held under a bearer under its library id. Running it again
// is harmless: each table moves in one statement, so a row an earlier version
// writes at the same moment is either moved or left whole for the next call. Where both ids hold
// the same place, the newer edit wins, as in any sync.
async function moveLibrary(bearer: string): Promise<void> {
  const s = db();
  const id = libraryId(bearer);
  const [own] = await s`select phone from owners where owner = ${bearer}`;
  const phone = (own?.phone as string | null | undefined) ?? null;
  const aliases = (await s`select alias from owner_alias where owner = ${bearer}`) as { alias: string }[];
  await s.transaction([
    lockLibrary(id),
    ...writeFence(id),
    // The change counter first: devices remember a position in it, and starting
    // again from zero would hide every new edit from them.
    s`with old as (delete from place_change_counters where owner = ${bearer} returning revision)
      insert into place_change_counters as c (owner, revision) select ${id}, revision from old
      on conflict (owner) do update set revision = greatest(c.revision, excluded.revision)`,
    s`with old as (delete from places where owner = ${bearer} returning *)
      insert into places (owner, id, data, updated_at, deleted_at)
      select ${id}, id,
        case when jsonb_typeof(data->'photos') = 'array' then jsonb_set(data, '{photos}',
          regexp_replace(replace((data->'photos')::text, ${`/${bearer}/`}, '/-/'), '/[0-9a-f]{64}/', '/x/', 'g')::jsonb)
        else data end,
        updated_at, deleted_at from old
      on conflict (owner, id) do update set
        data = excluded.data, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
      where excluded.updated_at > places.updated_at`,
    s`with old as (delete from tag_vocab where owner = ${bearer} returning *)
      insert into tag_vocab (owner, ns, vals, updated_at) select ${id}, ns, vals, updated_at from old
      on conflict (owner, ns) do update set vals = excluded.vals, updated_at = excluded.updated_at
      where excluded.updated_at > tag_vocab.updated_at`,
    s`with old as (delete from photo_usage where owner = ${bearer} returning *)
      insert into photo_usage (owner, photo_id, bytes, updated_at) select ${id}, photo_id, bytes, updated_at from old
      on conflict (owner, photo_id) do update set bytes = excluded.bytes, updated_at = excluded.updated_at`,
    s`with old as (delete from photo_removals where owner = ${bearer} returning place_id, photo_id)
      insert into photo_removals (owner, place_id, photo_id) select ${id}, place_id, photo_id from old
      on conflict do nothing`,
    s`with old as (delete from photo_deletions where owner = ${bearer} returning photo_id, ticket)
      insert into photo_deletions as d (owner, photo_id, ticket) select ${id}, photo_id, ticket from old
      on conflict (owner, photo_id) do update set ticket = coalesce(excluded.ticket, d.ticket)`,
    ...aliases.map(
      ({ alias }) => s`insert into owner_alias (alias, owner, library)
        values (${aliasId(alias)}, ${seal(bearer, aliasId(alias))}, ${id}) on conflict (alias) do nothing`
    ),
    s`delete from owner_alias where owner = ${bearer} and alias = any(${aliases.map((a) => a.alias)})`,
    // Only if the phone is still the one sealed below; otherwise the row waits
    // for the next call.
    s`with old as (delete from owners where owner = ${bearer} and phone is not distinct from ${phone}::text returning *)
      insert into owners (owner, phone, created_at, last_seen)
      select ${id}, ${phone ? seal(phone, id) : null}::text, created_at, last_seen from old
      on conflict (owner) do update set
        phone = coalesce(owners.phone, excluded.phone),
        created_at = least(owners.created_at, excluded.created_at),
        last_seen = greatest(owners.last_seen, excluded.last_seen)`,
  ]);
}

// Move libraries whose owners have not come back, a batch each time a server
// starts, and say how many are left. A failure is only logged: whoever does
// come back is moved by openLibrary.
async function moveOldLibraries(): Promise<void> {
  const s = db();
  try {
    const old = (await s`select owner, count(*) over ()::int as total from (select distinct owner from (
        select owner from owners union all select owner from places union all select owner from tag_vocab
        union all select owner from photo_usage union all select owner from owner_alias
        union all select owner from place_change_counters
      ) as held where owner ~ '^[0-9a-f]{64}$') as each limit 50`) as { owner: string; total: number }[];
    let left = old[0]?.total ?? 0;
    for (const { owner } of old) {
      try {
        const [gone] = await s`select 1 as x from deleted_accounts where id = ${libraryId(owner)}`;
        await (gone ? dropStrays(owner) : moveLibrary(owner));
        left--;
      } catch (err) {
        console.error("[sync] moving an older library failed", String(err).slice(0, 200));
      }
    }
    if (old.length) console.log(JSON.stringify({ route: "sync", event: "older_libraries_moved", moved: old.length, left }));
  } catch (err) {
    console.error("[sync] moving older libraries failed", String(err).slice(0, 200));
  }
}

// What an earlier version wrote for a library after it was deleted. Only the old
// id, and only while it is still deleted: the same login may have signed up anew.
async function dropStrays(bearer: string): Promise<void> {
  const s = db();
  const id = libraryId(bearer);
  await s.transaction([
    lockLibrary(id),
    s`delete from places where owner = ${bearer} and exists(select 1 from deleted_accounts where id = ${id})`,
    s`delete from place_change_counters where owner = ${bearer} and exists(select 1 from deleted_accounts where id = ${id})`,
    s`delete from tag_vocab where owner = ${bearer} and exists(select 1 from deleted_accounts where id = ${id})`,
    s`delete from photo_usage where owner = ${bearer} and exists(select 1 from deleted_accounts where id = ${id})`,
    s`delete from photo_removals where owner = ${bearer} and exists(select 1 from deleted_accounts where id = ${id})`,
    s`delete from photo_deletions where owner = ${bearer} and exists(select 1 from deleted_accounts where id = ${id})`,
    s`delete from owner_alias where owner = ${bearer} and exists(select 1 from deleted_accounts where id = ${id})`,
    s`delete from owners where owner = ${bearer} and exists(select 1 from deleted_accounts where id = ${id})`,
  ]);
}

// Remove everything the database holds for a library, under either id, and
// remember that it was deleted.
export async function eraseLibrary(bearer: string): Promise<void> {
  const s = db();
  const id = libraryId(bearer);
  const both = [id, bearer];
  await s.transaction([
    lockLibrary(id),
    s`insert into deleted_accounts (id) values (${id}) on conflict (id) do update set deleted_at = now()`,
    s`delete from places where owner = any(${both})`,
    s`delete from place_change_counters where owner = any(${both})`,
    s`delete from tag_vocab where owner = any(${both})`,
    s`delete from photo_usage where owner = any(${both})`,
    s`delete from photo_removals where owner = any(${both})`,
    s`delete from photo_deletions where owner = any(${both})`,
    s`delete from owner_alias where library = ${id} or owner = ${bearer}`,
    s`delete from owners where owner = any(${both})`,
  ]);
}

// Someone signing up again with a login they had deleted starts a new library.
// Its change counter starts above anything the old one can have reached: a
// device that was offline remembers its place in the old count, and would skip
// every change numbered below it.
export async function allowAgain(bearer: string): Promise<void> {
  await db()`with back as (delete from deleted_accounts where id = ${libraryId(bearer)} returning id)
    insert into place_change_counters (owner, revision)
    select id, floor(extract(epoch from clock_timestamp()) * 1000)::bigint from back
    on conflict (owner) do nothing`;
}

// Point a recovery phrase's hash at an existing library. Idempotent, and it
// will not silently re-point an alias that already names a different library —
// that would hand someone else's map to whoever registered the collision.
export async function registerAlias(alias: string, { id, bearer }: Library): Promise<void> {
  const s = db();
  const key = LIBRARY_ID.test(id) ? aliasId(alias) : alias;
  await s.transaction([
    ...writeFence(id),
    s`insert into owner_alias (alias, owner, library)
      values (${key}, ${key === alias ? bearer : seal(bearer, key)}, ${key === alias ? null : id})
      on conflict (alias) do nothing`,
  ]);
}

// The bearer a recovery phrase opens, or null if it opens nothing.
export async function resolveAlias(alias: string): Promise<string | null> {
  const s = db();
  const key = loginKeysConfigured() ? aliasId(alias) : alias;
  const rows = (await s`select alias, owner from owner_alias where alias = any(${[key, alias]})`) as {
    alias: string;
    owner: string;
  }[];
  const hit = rows.find((r) => r.alias === key) ?? rows[0];
  if (!hit) return null;
  return hit.alias === alias ? hit.owner : unseal(hit.owner, key);
}

// Record that this library belongs to somebody, and stamp the visit. Called on
// every authenticated push, so a library registers itself the first time a
// device connects — before it has a single place in it.
//
// `phone` is written only when the sign-up supplied one, never derived, and
// never returned to any browser. It is sealed: Keerthan asked to be able to see
// who is using the app, so the server can still open it, and the database alone
// cannot.
export async function registerOwner({ id }: Library, phone: string | null): Promise<void> {
  const s = db();
  const stored = phone && LIBRARY_ID.test(id) ? seal(phone, id) : phone;
  await s.transaction([
    ...writeFence(id),
    s`insert into owners (owner, phone) values (${id}, ${stored})
      on conflict (owner) do update set
        last_seen = now(),
        phone = coalesce(excluded.phone, owners.phone)`,
  ]);
}

export interface PlaceRow {
  revision?: string;
  id: string;
  data: unknown; // Place record, photo dataUrls stripped
  updated_at: string; // ISO
  deleted_at: string | null; // ISO tombstone, or null
}

export interface TagRow {
  ns: string;
  vals: string[];
  updated_at: string; // ISO
}

// Everything for this owner changed since `since` (ISO), tombstones included so
// deletes propagate. `since` null → full snapshot (a device's first pull).
// Timestamps are returned in the client's exact ISO format (…THH:MM:SS.mmmZ) so
// last-write-wins comparisons on the client are apples-to-apples — Postgres's
// default text form ("… 00:00:00+00") would break string/date compares.
const ISO = 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"';

export async function pullPlaces(
  { id: owner, bearer }: Library,
  since: string | null,
  revision: string | null = null
): Promise<PlaceRow[]> {
  const s = db();
  const rows = revision !== null
    ? await s`select id, data, revision::text as revision,
                to_char(updated_at at time zone 'UTC', ${ISO}) as updated_at,
                to_char(deleted_at at time zone 'UTC', ${ISO}) as deleted_at
              from places where owner = ${owner} and revision > ${revision}::bigint order by places.revision`
    : since
    ? await s`select id, data,
                to_char(updated_at at time zone 'UTC', ${ISO}) as updated_at,
                case when deleted_at is null then null
                     else to_char(deleted_at at time zone 'UTC', ${ISO}) end as deleted_at
              from places where owner = ${owner} and updated_at > ${since} order by updated_at`
    : await s`select id, data, revision::text as revision,
                to_char(updated_at at time zone 'UTC', ${ISO}) as updated_at,
                case when deleted_at is null then null
                     else to_char(deleted_at at time zone 'UTC', ${ISO}) end as deleted_at
              from places where owner = ${owner} order by updated_at`;
  return withPhotoOwner(rows as PlaceRow[], bearer);
}

const withPhotoOwner = (rows: PlaceRow[], bearer: string) =>
  rows.map((row) => ({ ...row, data: withoutGoogleContent(showPhotoOwner(row.data, bearer)) }));

// Upsert by edit time. If another write changes the source of the merged
// photo handles, retry those rows against the new revision.
export async function pushPlaces(library: Library, rows: PlaceRow[]): Promise<void> {
  if (!rows.length) return;
  const { id: owner, bearer } = library;
  const s = db();
  let remaining = rows;
  let previous = new Map<string, string>();
  for (let attempt = 0; remaining.length && attempt < 4; attempt++) {
    const ids = remaining.map((r) => r.id);
    const stored = (await s`select id, data, revision::text as revision,
        to_char(updated_at at time zone 'UTC', ${ISO}) as updated_at from places
      where owner = ${owner} and id = any(${ids})`) as { id: string; data: unknown; revision: string; updated_at: string }[];
    const byId = new Map(stored.map((r) => [r.id, r]));
    // A row skipped without a revision change has already been superseded.
    const candidates = remaining.filter((r) => !previous.has(r.id) || previous.get(r.id) !== byId.get(r.id)?.revision);
    if (!candidates.length) return;
    previous = new Map(candidates.map((r) => [r.id, byId.get(r.id)?.revision ?? ""]));
    const fence = photoWriteFence(library);
    const results = await s.transaction([
      ...fence,
      ...candidates.map((r) => {
        const existing = byId.get(r.id);
        // Too old to replace the place, but a photo hidden or shown on that
        // device since still counts.
        if (existing && Date.parse(r.updated_at) <= Date.parse(existing.updated_at)) {
          const chosen = takePublishChoices(existing.data, r.data);
          if (chosen !== existing.data) {
            return s`update places set data = ${JSON.stringify(chosen)}::jsonb, updated_at = updated_at + interval '1 millisecond'
              where owner = ${owner} and id = ${r.id} and revision = ${existing.revision}::bigint returning id`;
          }
        }
        const clean = withoutGoogleContent(r.data);
        const data = preserveStoredPhotoHandles(
          LIBRARY_ID.test(owner) ? hidePhotoOwner(clean, bearer) : clean,
          withoutGoogleContent(existing?.data)
        );
        return s`with incoming(data) as (values (${JSON.stringify(data)}::jsonb)),
          cleaned as (
            select case when jsonb_typeof(data->'photos') = 'array' then
              jsonb_set(data, '{photos}', (
                select coalesce(jsonb_agg(photo order by ord), '[]'::jsonb)
                from jsonb_array_elements(data->'photos') with ordinality as photos(photo, ord)
                where not exists (
                  select 1 from photo_removals
                  where owner = any(${photoOwners(library)}) and place_id = ${r.id}
                    and photo_id = photo->>'id' and photo->>'source' = 'mine'
                ) and not exists (
                  select 1 from photo_deletions
                  where owner = any(${photoOwners(library)}) and (
                    (photo_id = photo->>'id' and photo->>'source' = 'mine') or
                    (photo_id = substring(photo->>'blobUrl' from '/([^/?#]+)(?:[?#].*)?$')
                     and substring(photo->>'blobUrl' from '/([^/]+)/[^/?#]+(?:[?#].*)?$') = any(${photoNamespaces(library)}))
                  )
                )
              ))
            else data end as data from incoming
          )
          insert into places (owner, id, data, updated_at, deleted_at)
          select ${owner}, ${r.id}, cleaned.data, ${r.updated_at}::timestamptz
            + case when cleaned.data = incoming.data then interval '0' else interval '1 millisecond' end,
            ${r.deleted_at}::timestamptz
          from cleaned cross join incoming
          on conflict (owner, id) do update set
            data = excluded.data, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
          where ${r.updated_at}::timestamptz > places.updated_at and places.revision = ${existing?.revision ?? null}::bigint
          returning id`;
      }),
    ]);
    remaining = candidates.filter((_row, i) => !results[fence.length + i]?.length);
  }
  if (remaining.length) throw new Error("Place writes need to be retried");
}

// An explicit removal edits the stored place even when another device has a
// newer copy. Record writers and retirement checks take the same library lock.
export async function acceptPhotoRemovals(library: Library, removals: PhotoRemoval[]): Promise<PhotoRemoval[]> {
  if (!removals.length) return [];
  const s = db();
  const owners = photoOwners(library);
  const fence = photoWriteFence(library);
  const results = await s.transaction([
    ...fence,
    ...removals.flatMap(({ placeId, photoId }) => [
      s`with accepted as (
          insert into photo_removals (owner, place_id, photo_id)
          select ${library.id}, ${placeId}, ${photoId}
          where exists (select 1 from places where owner = any(${owners}) and id = ${placeId})
          on conflict do nothing
          returning photo_id
        ), updated as (
          update places as p set
            data = jsonb_set(data, '{photos}', (
              select coalesce(jsonb_agg(photo order by ord), '[]'::jsonb)
              from jsonb_array_elements(p.data->'photos') with ordinality as photos(photo, ord)
              where (photo->>'source' = 'mine' and photo->>'id' = ${photoId}) is not true
            )),
            updated_at = updated_at + interval '1 millisecond'
          where owner = any(${owners}) and id = ${placeId}
            and exists(select 1 from accepted)
            and (data->'photos') @> jsonb_build_array(jsonb_build_object('source', 'mine', 'id', ${photoId}::text))
          returning id
        )
        insert into photo_deletions (owner, photo_id, ticket)
        select ${library.id}, ${photoId}, ${randomUUID()}::uuid
        from accepted
        where not exists (
          select 1 from places as p
          cross join lateral jsonb_array_elements(case when jsonb_typeof(p.data->'photos') = 'array'
            then p.data->'photos' else '[]'::jsonb end) as photos(photo)
          where p.owner = any(${owners}) and p.deleted_at is null
            and (
              p.id = ${placeId} and photo->>'source' = 'mine' and photo->>'id' = ${photoId}
            ) is not true
            and (
              photo->>'id' = ${photoId} or
              (substring(photo->>'blobUrl' from '/([^/?#]+)(?:[?#].*)?$') = ${photoId}
               and substring(photo->>'blobUrl' from '/([^/]+)/[^/?#]+(?:[?#].*)?$') = any(${photoNamespaces(library)}))
            )
        )
        on conflict do nothing`,
      s`select 1 from photo_removals where owner = any(${owners}) and place_id = ${placeId} and photo_id = ${photoId}`,
    ]),
  ]);
  return removals.filter((_removal, i) => results[fence.length + i * 2 + 1].length);
}

export async function photoRemovalState(library: Library) {
  if (!library.exists) return { removed: [], retired: [], cleanup: false };
  const s = db();
  const owners = photoOwners(library);
  const [removed, files] = await Promise.all([
    s`select place_id as "placeId", photo_id as "photoId" from photo_removals where owner = any(${owners})`,
    s`select photo_id, ticket is not null as pending from photo_deletions where owner = any(${owners})`,
  ]) as [PhotoRemoval[], { photo_id: string; pending: boolean }[]];
  return {
    removed,
    retired: files.map((file) => file.photo_id),
    cleanup: files.some((file) => file.pending),
    ...(library.id !== library.bearer ? { namespace: library.id } : {}),
  };
}

export async function pendingPhotoDeletes(library: Library) {
  return await db()`select photo_id, ticket from photo_deletions where owner = any(${photoOwners(library)})
    and ticket is not null order by photo_id limit ${PHOTO_REMOVALS_PER_REQUEST}` as { photo_id: string; ticket: string }[];
}

export async function finishPhotoDeletes(library: Library, files: Awaited<ReturnType<typeof pendingPhotoDeletes>>) {
  const s = db();
  await s.transaction([
    ...photoWriteFence(library),
    ...files.map(({ photo_id, ticket }) => s`with finished as (
      update photo_deletions set ticket = null
      where owner = any(${photoOwners(library)}) and photo_id = ${photo_id} and ticket = ${ticket}::uuid
      returning photo_id
    )
    delete from photo_usage where owner = any(${photoOwners(library)}) and photo_id = ${photo_id}
      and exists(select 1 from finished)`),
  ]);
}

export async function photoRetired(library: Library, photoId: string) {
  const [row] = await db()`select 1 from photo_deletions
    where owner = any(${photoOwners(library)}) and photo_id = ${photoId}`;
  return Boolean(row);
}

// Re-queue a cleanup if an upload finished after retirement had started.
export async function accountForUploadedPhoto(library: Library, photoId: string, bytes: number): Promise<boolean> {
  const s = db();
  const fence = photoWriteFence(library);
  const results = await s.transaction([
    ...fence,
    s`with retired as (
      update photo_deletions set ticket = ${randomUUID()}::uuid
      where owner = any(${photoOwners(library)}) and photo_id = ${photoId} returning photo_id
    )
    insert into photo_usage (owner, photo_id, bytes, updated_at)
    select ${library.id}, ${photoId}, ${bytes}, now() where not exists(select 1 from retired)
    on conflict (owner, photo_id) do update set bytes = excluded.bytes, updated_at = now()
    returning photo_id`,
  ]);
  return Boolean(results[fence.length].length);
}

export async function pullTags(owner: string, since: string | null): Promise<TagRow[]> {
  const s = db();
  const rows = since
    ? await s`select ns, vals, to_char(updated_at at time zone 'UTC', ${ISO}) as updated_at
              from tag_vocab where owner = ${owner} and updated_at > ${since} order by updated_at`
    : await s`select ns, vals, to_char(updated_at at time zone 'UTC', ${ISO}) as updated_at
              from tag_vocab where owner = ${owner}`;
  return rows as TagRow[];
}

export async function pushTags(owner: string, rows: TagRow[]): Promise<void> {
  if (!rows.length) return;
  const s = db();
  await s.transaction([
    ...writeFence(owner),
    ...rows.map(
      (r) =>
        s`insert into tag_vocab (owner, ns, vals, updated_at)
          values (${owner}, ${r.ns}, ${JSON.stringify(r.vals)}::jsonb, ${r.updated_at})
          on conflict (owner, ns) do update set
            vals = excluded.vals, updated_at = excluded.updated_at
          where excluded.updated_at > tag_vocab.updated_at`
    ),
  ]);
}

// How many live places this owner has. Used by the connect probe (does this
// phrase open anything?) and by the quota check, neither of which wants the
// records themselves.
export async function countLive(owner: string): Promise<number> {
  const s = db();
  const rows = (await s`select count(*)::int as n from places
                        where owner = ${owner} and deleted_at is null`) as { n: number }[];
  return rows[0]?.n ?? 0;
}

// When this library was last written to, or null if it has never been.
export async function latestUpdate(owner: string): Promise<string | null> {
  const s = db();
  const rows = (await s`select to_char(max(updated_at) at time zone 'UTC', ${ISO}) as updated_at
                        from places where owner = ${owner} and deleted_at is null`) as {
    updated_at: string | null;
  }[];
  return rows[0]?.updated_at ?? null;
}

// Which of `ids` this owner already stores — live rows and tombstones both,
// because re-pushing a previously deleted place reuses its id rather than
// consuming a new slot. Lets the quota count only genuinely NEW places, so a
// library sitting at the ceiling can still be edited and pruned.
export async function existingIds(owner: string, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const s = db();
  const rows = (await s`select id from places
                        where owner = ${owner} and id = any(${ids})`) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

async function publicLibraryId(bearer: string): Promise<string | null> {
  const id = (await upgradeStarted()) ? libraryId(bearer) : bearer;
  if (id !== bearer) {
    const [gone] = await db()`select 1 as x from deleted_accounts where id = ${id}`;
    if (gone) return null;
  }
  return id;
}

// Keep the owner choice in the same statement as the read during migration.
export async function pullLive(bearer: string, fields: readonly string[]): Promise<Pick<PlaceRow, "data" | "updated_at">[]> {
  const id = await publicLibraryId(bearer);
  if (!id) return [];
  return await db()`select
      (select coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
       from jsonb_each(case when jsonb_typeof(data) = 'object' then data else '{}'::jsonb end)
       where key = any(${fields}::text[]))
      || jsonb_build_object('photos', (
        select coalesce(jsonb_agg(
          (select jsonb_object_agg(key, value) from jsonb_each(photo)
           where key in ('id', 'source', 'createdAt'))
          order by ord
        ), '[]'::jsonb)
        from jsonb_array_elements(coalesce(nullif(data->'photos', 'null'::jsonb), '[]'::jsonb))
          with ordinality as photos(photo, ord)
        where photo->>'source' = 'mine'
          and (nullif(photo->>'blobUrl', '') is not null or nullif(photo->>'dataUrl', '') is not null)
          and case when photo->>'scope' = 'visit' or nullif(photo->>'visitId', '') is not null
            then photo->'publicOnMap' = 'true'::jsonb else coalesce(photo->>'scope', 'place') = 'place' end
      )) as data,
      to_char(updated_at at time zone 'UTC', ${ISO}) as updated_at
    from places
    where owner = case when exists(select 1 from places where owner = ${id}) then ${id} else ${bearer} end
      and deleted_at is null
    order by updated_at desc` as Pick<PlaceRow, "data" | "updated_at">[];
}

export async function readLivePhoto(bearer: string, placeId: string, photoId: string): Promise<unknown> {
  const id = await publicLibraryId(bearer);
  if (!id) return null;
  const [row] = await db()`select jsonb_build_object('photos', jsonb_build_array(photo)) as data
    from places
    cross join lateral jsonb_array_elements(coalesce(nullif(data->'photos', 'null'::jsonb), '[]'::jsonb))
      with ordinality as photos(photo, ord)
    where owner = case when exists(select 1 from places where owner = ${id}) then ${id} else ${bearer} end
      and id = ${placeId} and deleted_at is null and photo->'id' = to_jsonb(${photoId}::text)
      and photo->>'source' = 'mine'
      and case when photo->>'scope' = 'visit' or nullif(photo->>'visitId', '') is not null
        then photo->'publicOnMap' = 'true'::jsonb else coalesce(photo->>'scope', 'place') = 'place' end
    order by ord limit 1`;
  return row ? showPhotoOwner(row.data, bearer) : null;
}
