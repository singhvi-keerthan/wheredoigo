-- v2 cloud sync (Neon Postgres). Applied idempotently; also mirrored by
-- ensureSchema() in lib/sync/db.ts so a fresh deploy self-provisions.
--
-- One row per place, scoped to its library (see "Accounts" below). Photo *bytes* are
-- NOT stored here (they go to Vercel Blob) — `data` holds the Place record with
-- photo dataUrls stripped. Deletions are tombstones (deleted_at set) so they
-- propagate across devices instead of the place re-appearing on the next pull.

create table if not exists places (
  owner       text        not null,
  id          text        not null,
  data        jsonb       not null,
  updated_at  timestamptz not null,
  deleted_at  timestamptz,
  primary key (owner, id)
);
create index if not exists places_owner_updated_idx on places (owner, updated_at);

-- Custom tag vocabulary, one row per (owner, namespace). `vals` is a JSON
-- string[] ("values" is a reserved word).
create table if not exists tag_vocab (
  owner       text        not null,
  ns          text        not null,
  vals        jsonb       not null,
  updated_at  timestamptz not null,
  primary key (owner, ns)
);

-- Serialize change numbering per owner, including writes from older app instances.
do $migration$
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
$migration$;

-- Accounts. `owner` everywhere is a library id worked out from the device's key
-- with a server secret (lib/loginKeys.ts); rows from before that hold the key
-- itself until openLibrary moves them. `phone` is sealed with the same secret.
create table if not exists owners (
  owner       text        primary key,
  phone       text,
  created_at  timestamptz not null default now(),
  last_seen   timestamptz not null default now()
);
create index if not exists owners_phone_idx on owners (phone);
create table if not exists owner_alias (
  alias       text        primary key,
  owner       text        not null,
  created_at  timestamptz not null default now()
);
alter table owner_alias add column if not exists library text;
create table if not exists photo_usage (
  owner       text        not null,
  photo_id    text        not null,
  bytes       int         not null,
  updated_at  timestamptz not null default now(),
  primary key (owner, photo_id)
);
create table if not exists photo_removals (
  owner text not null,
  place_id text not null,
  photo_id text not null,
  primary key (owner, place_id, photo_id)
);
create table if not exists photo_deletions (
  owner text not null,
  photo_id text not null,
  ticket uuid,
  primary key (owner, photo_id)
);
create table if not exists deleted_accounts (
  id          text        primary key,
  deleted_at  timestamptz not null default now()
);
create table if not exists login_key_check (id int primary key, value text not null);
