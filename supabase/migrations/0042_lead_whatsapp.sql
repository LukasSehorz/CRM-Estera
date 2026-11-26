-- =====================================================================
-- 0042 — Automatische WhatsApp an neue Meta-Leads (Wunsch Lukas 26.11.2026).
-- Ablauf und Einrichtung: docs/lead-whatsapp.md, Code: src/lib/lead-whatsapp.ts
-- und src/lib/calendly.ts.
--
-- 5 bis 10 Minuten nach dem Eintrag im Sofortformular bekommt der Lead
-- genau eine WhatsApp: mit Terminlink (noch nicht gebucht) oder mit Dank
-- und Termin (schon über Calendly gebucht). Bucht er später, kommt einmal
-- der Dank hinterher.
--
-- Nur der Server (Service-Role) liest und schreibt: RLS an, keine Policy.
-- Idempotent: mehrfaches Ausführen ändert nichts.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Formular-ID am Kontakt: nur Formulare, deren Einwilligung WhatsApp
-- nennt, dürfen Nachrichten auslösen (LEAD_WHATSAPP_FORMULARE).
-- ---------------------------------------------------------------------
alter table public.contacts
  add column if not exists meta_formular_id text;

comment on column public.contacts.meta_formular_id is
  'Meta: ID des Sofortformulars. Entscheidet, ob die Einwilligung des Leads WhatsApp abdeckt.';

-- ---------------------------------------------------------------------
-- Calendly-Buchungen: je Teilnehmer (Invitee) eine Zeile.
-- ---------------------------------------------------------------------
create table if not exists public.calendly_buchungen (
  id                uuid primary key default gen_random_uuid(),
  invitee_uri       text not null unique,
  event_uri         text not null,
  event_type        text,
  start_time        timestamptz not null,
  gebucht_at        timestamptz,
  name              text,
  email             text,
  telefon           text,
  utm_content       text,
  status            text not null default 'active',
  contact_id        uuid references public.contacts(id) on delete set null,
  zugeordnet_ueber  text check (zugeordnet_ueber in ('lead_id', 'email', 'telefon')),
  gemeldet          boolean not null default false,
  created_at        timestamptz not null default now()
);

create index if not exists calendly_buchungen_event_idx
  on public.calendly_buchungen (event_uri);
create index if not exists calendly_buchungen_contact_idx
  on public.calendly_buchungen (contact_id);
create index if not exists calendly_buchungen_offen_idx
  on public.calendly_buchungen (created_at)
  where contact_id is null;

alter table public.calendly_buchungen enable row level security;

comment on table public.calendly_buchungen is
  'Termine aus Calendly (je Teilnehmer eine Zeile), zugeordnet zu Meta-Leads. Ohne Kontakt nach 14 Tagen gelöscht.';
comment on column public.calendly_buchungen.invitee_uri is 'Calendly-Adresse des Teilnehmers, eindeutig.';
comment on column public.calendly_buchungen.event_type is
  'Terminart bei Calendly (Event-Type-URI). Mit CALENDLY_TERMINART werden nur diese gespeichert.';
comment on column public.calendly_buchungen.gebucht_at is 'Zeitpunkt der Buchung (Calendly created_at des Teilnehmers).';
comment on column public.calendly_buchungen.email is 'E-Mail des Teilnehmers, klein geschrieben.';
comment on column public.calendly_buchungen.telefon is 'Telefon des Teilnehmers, normalisiert (E.164).';
comment on column public.calendly_buchungen.utm_content is
  'utm_content aus dem Buchungslink. Beim Terminlink aus der WhatsApp ist das die Meta-Lead-ID.';
comment on column public.calendly_buchungen.status is 'active oder canceled (Stand Calendly).';
comment on column public.calendly_buchungen.zugeordnet_ueber is
  'Wie die Buchung dem Kontakt zugeordnet wurde: lead_id (sicher), email oder telefon.';
comment on column public.calendly_buchungen.gemeldet is
  'true: Der Berater wurde über die Buchung informiert (zugeordnet oder ohne passenden Lead).';

-- ---------------------------------------------------------------------
-- Nachrichten an den Lead: je Nachricht eine Zeile.
-- ---------------------------------------------------------------------
create table if not exists public.meta_lead_whatsapp (
  id               uuid primary key default gen_random_uuid(),
  contact_id       uuid references public.contacts(id) on delete cascade,
  meta_lead_id     text not null,
  art              text not null check (art in ('termin_link', 'termin_danke')),
  kanal            text not null check (kanal in ('whatsapp', 'sms')),
  empfaenger       text,
  vorlage          text,
  parameter        jsonb,
  msg_id           text,
  status           text not null default 'reserviert'
                   check (status in ('reserviert', 'gesendet', 'zugestellt', 'fehlgeschlagen', 'uebersprungen')),
  grund            text,
  anbieter_status  text,
  erledigt         boolean not null default false,
  created_at       timestamptz not null default now(),
  geprueft_at      timestamptz
);

-- Doppel-Schutz, auch gegen zwei gleichzeitige Läufe: Die Zeile wird VOR
-- dem Senden eingefügt („reserviert“). Wer den Konflikt bekommt, sendet nicht.
do $$ begin
  alter table public.meta_lead_whatsapp
    add constraint meta_lead_whatsapp_einmal unique (meta_lead_id, art, kanal);
exception when duplicate_object or duplicate_table then null; end $$;

create index if not exists meta_lead_whatsapp_offen_idx
  on public.meta_lead_whatsapp (created_at)
  where erledigt = false;

alter table public.meta_lead_whatsapp enable row level security;

comment on table public.meta_lead_whatsapp is
  'Automatische Nachrichten an Meta-Leads (WhatsApp über seven.io, SMS als Ersatz). Je Lead, Art und Kanal höchstens eine Zeile.';
comment on column public.meta_lead_whatsapp.art is
  'termin_link = Nachricht mit Knopf zu Calendly; termin_danke = Dank mit Tag und Uhrzeit des gebuchten Termins.';
comment on column public.meta_lead_whatsapp.kanal is 'whatsapp = Vorlage über seven.io; sms = Ersatz, wenn die WhatsApp scheitert.';
comment on column public.meta_lead_whatsapp.vorlage is 'Name der WhatsApp-Vorlage (bei SMS leer).';
comment on column public.meta_lead_whatsapp.parameter is 'Werte für die Platzhalter der Vorlage (Vorname, Tag, Uhrzeit), für den SMS-Ersatz.';
comment on column public.meta_lead_whatsapp.msg_id is 'ID der Nachricht bei seven.io, für die Zustellprüfung.';
comment on column public.meta_lead_whatsapp.status is
  'reserviert = Versand läuft (Doppel-Schutz); gesendet; zugestellt; fehlgeschlagen; uebersprungen (keine gültige Nummer, STOPP).';
comment on column public.meta_lead_whatsapp.grund is 'Warum übersprungen oder fehlgeschlagen (Fehlertext von seven.io, ohne Schlüssel).';
comment on column public.meta_lead_whatsapp.anbieter_status is 'Letzter Zustellstatus von seven.io (Feld dlr im Journal).';
comment on column public.meta_lead_whatsapp.erledigt is
  'true: nichts mehr zu tun. false: Zustellung wird noch geprüft oder der SMS-Ersatz steht noch aus.';

-- ---------------------------------------------------------------------
-- Sperrliste: Wer STOPP schreibt, bekommt keine automatischen Nachrichten mehr.
-- ---------------------------------------------------------------------
create table if not exists public.whatsapp_sperre (
  telefon     text primary key,
  grund       text,
  created_at  timestamptz not null default now()
);

alter table public.whatsapp_sperre enable row level security;

comment on table public.whatsapp_sperre is
  'Nummern (E.164), an die keine automatische WhatsApp oder SMS mehr geht (z. B. nach STOPP).';
