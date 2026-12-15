-- Pulse Signals sync (Supabase project "pulse-sync", eu-central-1).
-- Shares practice results between a user's PC and phone. Apps call sync_push / sync_pull / sync_wipe
-- with a secret 24-character sync code; only its SHA-256 is stored. Tables are not readable directly.

create table public.sync_spaces (space text primary key, created timestamptz not null default now());
create table public.sync_practice (
  id bigint generated always as identity primary key,
  space text not null references public.sync_spaces(space) on delete cascade,
  dk text not null, rec jsonb not null, device text,
  created timestamptz not null default now(),
  unique (space, dk));
create index sync_practice_space_id on public.sync_practice (space, id);
create table public.sync_devices (
  space text not null references public.sync_spaces(space) on delete cascade,
  device text not null, info jsonb, seen timestamptz not null default now(),
  primary key (space, device));
alter table public.sync_spaces enable row level security;
alter table public.sync_practice enable row level security;
alter table public.sync_devices enable row level security;
revoke all on public.sync_spaces, public.sync_practice, public.sync_devices from anon, authenticated;

create or replace function public.sync_space_of(code text) returns text language plpgsql immutable set search_path = '' as $$
begin
  if code is null or code !~ '^[A-Z2-7]{24,64}$' then raise exception 'Invalid sync code'; end if;
  return pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(code, 'UTF8')), 'hex');
end $$;

-- sync_push(p_code, p_device, p_info, p_recs): saves device status and up to 1000 practice records;
--   one record per (pair, expiry, strategy, time slot); at most 5 sync spaces and 60,000 records per space.
-- sync_pull(p_code, p_after, p_lim): records after an id, plus device status.
-- sync_wipe(p_code): deletes everything for that code.
-- Full bodies: see the Supabase migrations "pulse_sync" and "pulse_sync_params".
