-- ===========================================================================
-- TSO Betaalverzoeken — databaseschema
-- Draai dit in de Supabase SQL Editor (of via `apply_migration` met de MCP).
-- ===========================================================================

-- --- Instellingen (één rij) ------------------------------------------------
create table if not exists public.instellingen (
  id           smallint primary key default 1,
  tso_dagprijs numeric(6,2) not null default 1.75,
  schooljaar   text not null default '2025-2026',
  updated_at   timestamptz not null default now(),
  -- Encryptie-metadata (nullable = nog niet ingesteld). Nooit de sleutel/passphrase.
  enc_salt     text,
  enc_check    text,
  enc_check_iv text,
  -- Sjabloon voor de betaalverzoek-tekst (Overzicht → envelop). Plaatshouders: {jaar}, {maand}, {groep}, {dagen}, {bedrag}.
  betaalverzoek_tekst text,
  constraint instellingen_enkele_rij check (id = 1)
);

-- Zorg dat de standaardrij bestaat.
insert into public.instellingen (id) values (1)
  on conflict (id) do nothing;

-- --- Schooljaren -----------------------------------------------------------
-- Elk schooljaar heeft eigen groepen en een eigen dagprijs, zodat een
-- prijswijziging in een nieuw jaar de historie niet verandert.
create table if not exists public.schooljaren (
  id           uuid primary key default gen_random_uuid(),
  naam         text not null unique,
  tso_dagprijs numeric(6,2) not null default 1.75,
  created_at   timestamptz not null default now()
);

-- --- Groepen (per schooljaar) ---------------------------------------------
create table if not exists public.groepen (
  id           uuid primary key default gen_random_uuid(),
  naam         text not null,
  volgorde     integer not null default 0,
  schooljaar_id uuid not null references public.schooljaren(id) on delete cascade,
  created_at   timestamptz not null default now(),
  unique (schooljaar_id, naam)
);

-- --- TSO-dagen per groep per maand ----------------------------------------
-- maand = 1..10 (Aug/sept, Okt, Nov, Dec, Jan, Feb, Mrt, Apr, Mei, Jun)
create table if not exists public.tso_dagen (
  id         uuid primary key default gen_random_uuid(),
  groep_id   uuid not null references public.groepen(id) on delete cascade,
  maand      smallint not null check (maand between 1 and 10),
  dagen      integer not null default 0 check (dagen >= 0),
  updated_at timestamptz not null default now(),
  unique (groep_id, maand)
);

-- --- Leerlingen (naam versleuteld) ----------------------------------------
create table if not exists public.leerlingen (
  id         uuid primary key default gen_random_uuid(),
  groep_id   uuid not null references public.groepen(id) on delete cascade,
  enc_naam   text not null,   -- ciphertext (base64) van {voornaam, achternaam}
  iv         text not null,   -- unieke IV per leerling (base64)
  leergeld        boolean not null default false, -- vergoed door Stichting Leergeld
  leergeld_bedrag numeric(8,2),                    -- handmatig in te vullen bedrag
  betaler         text not null default 'leergeld' -- wie betaalt (alleen als leergeld = true)
                  check (betaler in ('leergeld', 'bewindvoerder')),
  instroom_maand  smallint check (instroom_maand between 1 and 10), -- meedoen vanaf
  uitstroom_maand smallint check (uitstroom_maand between 1 and 10), -- niet meer op school vanaf
  uitgesloten_maanden smallint[] not null default '{}',            -- maanden die niet meetellen
  regelingen      jsonb not null default '{}'::jsonb,              -- maand -> {ct,iv} (client-side versleutelde opmerking)
  created_at timestamptz not null default now()
);
create index if not exists leerlingen_groep_idx on public.leerlingen(groep_id);

-- --- Betalingen (per leerling per maand) ----------------------------------
create table if not exists public.betalingen (
  id          uuid primary key default gen_random_uuid(),
  leerling_id uuid not null references public.leerlingen(id) on delete cascade,
  maand       smallint not null check (maand between 1 and 10),
  bedrag      numeric(8,2) not null,
  updated_at  timestamptz not null default now(),
  unique (leerling_id, maand)
);
create index if not exists betalingen_leerling_idx on public.betalingen(leerling_id);

-- --- Overgemaakt (handmatig; meerdere betalingen per schooljaar/maand) -----
create table if not exists public.overgemaakt (
  id            uuid primary key default gen_random_uuid(),
  schooljaar_id uuid not null references public.schooljaren(id) on delete cascade,
  maand         smallint not null check (maand between 1 and 10),
  bedrag        numeric(10,2) not null default 0,
  opmerking     text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists overgemaakt_schooljaar_maand_idx
  on public.overgemaakt(schooljaar_id, maand);

-- --- Vrije dagen (vakantierooster; geen TSO) ------------------------------
-- Vakanties, studiedagen en vrije middagen. Bepaalt de eerste TSO-dag van een
-- maand voor de instroomregel bij de EDEX-import. Geen persoonsgegevens.
create table if not exists public.vrije_dagen (
  id           uuid primary key default gen_random_uuid(),
  van          date not null,
  tot          date not null,
  omschrijving text not null default '',
  created_at   timestamptz not null default now(),
  constraint vrije_dagen_volgorde check (tot >= van)
);
create index if not exists vrije_dagen_van_idx on public.vrije_dagen(van);

-- --- Notities (logboek per leerling; actie versleuteld) -------------------
create table if not exists public.notities (
  id          uuid primary key default gen_random_uuid(),
  leerling_id uuid not null references public.leerlingen(id) on delete cascade,
  datum       date not null,
  enc_actie   text not null,
  iv          text not null,
  created_at  timestamptz not null default now()
);
create index if not exists notities_leerling_idx on public.notities(leerling_id);

-- ===========================================================================
-- Row Level Security
-- Er is geen registratie: alleen door jou in Supabase aangemaakte accounts
-- kunnen inloggen. Anoniem verkeer krijgt niets. Heeft de gebruiker een
-- geverifieerde 2FA-factor, dan eist de database bovendien een sessie op
-- aal2-niveau (wachtwoord + code) — ook bij directe API-toegang.
-- ===========================================================================

-- 2FA-afdwinging (in een niet via de REST-API geëxposeerd schema).
create schema if not exists intern;
grant usage on schema intern to authenticated;

create or replace function intern.mfa_ok()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select array[coalesce(auth.jwt()->>'aal', 'aal1')] <@ (
    select case
      when count(id) > 0 then array['aal2']
      else array['aal1', 'aal2']
    end
    from auth.mfa_factors
    where user_id = auth.uid() and status = 'verified'
  );
$$;
revoke execute on function intern.mfa_ok() from public;
grant execute on function intern.mfa_ok() to authenticated;

alter table public.instellingen enable row level security;
alter table public.schooljaren  enable row level security;
alter table public.groepen      enable row level security;
alter table public.tso_dagen    enable row level security;
alter table public.leerlingen   enable row level security;
alter table public.betalingen   enable row level security;
alter table public.overgemaakt  enable row level security;
alter table public.notities     enable row level security;
alter table public.vrije_dagen  enable row level security;

do $$
begin
  -- instellingen
  if not exists (select 1 from pg_policies where tablename = 'instellingen' and policyname = 'ingelogd_alles') then
    create policy ingelogd_alles on public.instellingen
      for all to authenticated using ((select intern.mfa_ok())) with check ((select intern.mfa_ok()));
  end if;
  -- groepen
  if not exists (select 1 from pg_policies where tablename = 'groepen' and policyname = 'ingelogd_alles') then
    create policy ingelogd_alles on public.groepen
      for all to authenticated using ((select intern.mfa_ok())) with check ((select intern.mfa_ok()));
  end if;
  -- tso_dagen
  if not exists (select 1 from pg_policies where tablename = 'tso_dagen' and policyname = 'ingelogd_alles') then
    create policy ingelogd_alles on public.tso_dagen
      for all to authenticated using ((select intern.mfa_ok())) with check ((select intern.mfa_ok()));
  end if;
  -- leerlingen
  if not exists (select 1 from pg_policies where tablename = 'leerlingen' and policyname = 'ingelogd_alles') then
    create policy ingelogd_alles on public.leerlingen
      for all to authenticated using ((select intern.mfa_ok())) with check ((select intern.mfa_ok()));
  end if;
  -- schooljaren
  if not exists (select 1 from pg_policies where tablename = 'schooljaren' and policyname = 'ingelogd_alles') then
    create policy ingelogd_alles on public.schooljaren
      for all to authenticated using ((select intern.mfa_ok())) with check ((select intern.mfa_ok()));
  end if;
  -- betalingen
  if not exists (select 1 from pg_policies where tablename = 'betalingen' and policyname = 'ingelogd_alles') then
    create policy ingelogd_alles on public.betalingen
      for all to authenticated using ((select intern.mfa_ok())) with check ((select intern.mfa_ok()));
  end if;
  -- overgemaakt
  if not exists (select 1 from pg_policies where tablename = 'overgemaakt' and policyname = 'ingelogd_alles') then
    create policy ingelogd_alles on public.overgemaakt
      for all to authenticated using ((select intern.mfa_ok())) with check ((select intern.mfa_ok()));
  end if;
  -- notities
  if not exists (select 1 from pg_policies where tablename = 'notities' and policyname = 'ingelogd_alles') then
    create policy ingelogd_alles on public.notities
      for all to authenticated using ((select intern.mfa_ok())) with check ((select intern.mfa_ok()));
  end if;
  -- vrije_dagen
  if not exists (select 1 from pg_policies where tablename = 'vrije_dagen' and policyname = 'ingelogd_alles') then
    create policy ingelogd_alles on public.vrije_dagen
      for all to authenticated using ((select intern.mfa_ok())) with check ((select intern.mfa_ok()));
  end if;
end $$;

-- ===========================================================================
-- Aggregatie-functie: schoolbreed betaald per maand (vermijdt de 1000-rijen
-- limiet van de REST-API door server-side op te tellen).
-- ===========================================================================
create or replace function public.betalingen_per_maand(p_schooljaar_id uuid)
returns table(maand smallint, totaal numeric)
language sql
stable
set search_path = ''
as $$
  select b.maand, sum(b.bedrag)::numeric as totaal
  from public.betalingen b
  join public.leerlingen l on l.id = b.leerling_id
  join public.groepen g on g.id = l.groep_id
  where g.schooljaar_id = p_schooljaar_id
  group by b.maand;
$$;

-- Openstaand: uitsluitend betaalregels van EUR 0,00 -- die maand is uitgevraagd
-- en er is niets binnengekomen, dus dat is de schuld. Het bedrag is wat het had
-- moeten zijn: tso-dagen x dagprijs.
-- Bewust NIET meegeteld: lege cellen (geen betaalregel; die worden later alsnog
-- gevuld) en deelbetalingen (bedrag > 0 maar lager dan verschuldigd).
-- Buiten beschouwing: leergeld-leerlingen, maanden voor de instroom, uitgesloten
-- maanden en maanden met een regeling (gelijk aan het Deelnemers-TSO-rapport).
create or replace function public.openstaand(p_schooljaar_id uuid)
returns table(leerling_id uuid, groep text, volgorde int, posten jsonb, totaal numeric)
language sql
stable
set search_path = ''
as $$
  select
    b.leerling_id,
    g.naam as groep,
    g.volgorde,
    jsonb_agg(
      jsonb_build_object('maand', b.maand, 'bedrag', td.dagen * sj.tso_dagprijs)
      order by b.maand
    ) as posten,
    sum(td.dagen * sj.tso_dagprijs)::numeric as totaal
  from public.betalingen b
  join public.leerlingen l on l.id = b.leerling_id
  join public.groepen g on g.id = l.groep_id
  join public.schooljaren sj on sj.id = g.schooljaar_id
  join public.tso_dagen td
    on td.groep_id = g.id and td.maand = b.maand and td.dagen > 0
  where b.bedrag = 0
    and g.schooljaar_id = p_schooljaar_id
    and l.leergeld = false
    and (l.instroom_maand is null or b.maand >= l.instroom_maand)
    and (l.uitstroom_maand is null or b.maand < l.uitstroom_maand)
    and not (b.maand = any(coalesce(l.uitgesloten_maanden, '{}'::smallint[])))
    and not (coalesce(l.regelingen, '{}'::jsonb) ? b.maand::text)
  group by b.leerling_id, g.naam, g.volgorde;
$$;

-- Leerlingen met notities (aantal + laatste datum) per schooljaar.
create or replace function public.leerlingen_met_notities(p_schooljaar_id uuid)
returns table(leerling_id uuid, groep text, groep_id uuid, volgorde int, aantal bigint, laatste date)
language sql
stable
set search_path = ''
as $$
  select n.leerling_id, g.naam as groep, g.id as groep_id, g.volgorde,
         count(*)::bigint as aantal, max(n.datum) as laatste
  from public.notities n
  join public.leerlingen l on l.id = n.leerling_id
  join public.groepen g on g.id = l.groep_id
  where g.schooljaar_id = p_schooljaar_id
  group by n.leerling_id, g.naam, g.id, g.volgorde;
$$;

-- Totaaloverzicht: kerncijfers voor het Totaaloverzicht-rapport. Gebruikt
-- dezelfde openstaand-definitie als de Openstaand-sectie op het Overzicht.
create or replace function public.totaaloverzicht(p_schooljaar_id uuid)
returns table(
  binnengekomen numeric,
  aantal_uitgevraagd bigint,
  aantal_betaald bigint,
  aantal_leergeld bigint,
  aantal_leerlingen bigint,
  openstaand numeric
)
language sql
stable
set search_path = ''
as $$
  with ll as (
    select l.id, (l.leergeld and l.betaler = 'leergeld') as leergeld
    from public.leerlingen l
    join public.groepen g on g.id = l.groep_id
    where g.schooljaar_id = p_schooljaar_id
  ),
  bet as (
    select b.bedrag
    from public.betalingen b
    join ll on ll.id = b.leerling_id
  )
  select
    coalesce((select sum(bedrag) from bet), 0)::numeric,
    (select count(*) from bet)::bigint,
    (select count(*) from bet where bedrag > 0)::bigint,
    (select count(*) from ll where leergeld)::bigint,
    (select count(*) from ll)::bigint,
    coalesce((select sum(o.totaal) from public.openstaand(p_schooljaar_id) o), 0)::numeric;
$$;
