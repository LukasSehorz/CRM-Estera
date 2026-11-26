/**
 * Calendly-Buchungen → Meta-Leads im CRM.
 *
 * calendlyAbgleich() läuft bei jedem Meta-Abgleich (alle 5 Min., über
 * leadWhatsappLauf). Er holt die aktiven Termine ab „jetzt − 48 h“, speichert
 * neue Teilnehmer in calendly_buchungen und ordnet sie einem Meta-Lead zu:
 *  1. utm_content == meta_lead_id (Terminlink aus der WhatsApp, sicher)
 *  2. gleiche E-Mail (ohne Groß/Klein)
 *  3. gleiche Telefonnummer (normalisiert)
 * Bei mehreren Treffern gewinnt der jüngste Kontakt; nur Kontakte der letzten 30 Tage.
 *
 * Zugeordnet: Timeline-Eintrag am Kontakt + In-App-Benachrichtigung an dessen Berater.
 * Nicht zugeordnet (nach BUCHUNG_OHNE_LEAD_MELDEN_MIN): einmal eine In-App-Meldung an
 * META_LEAD_BERATER_ID. Die Wartezeit gibt dem Meta-Abgleich Zeit, den Lead
 * anzulegen, falls die Buchung schneller da ist als der Lead.
 *
 * Konfiguration (Netlify-Umgebungsvariablen):
 *  CALENDLY_TOKEN      Personal Access Token; ohne Token läuft hier nichts
 *  CALENDLY_API_BASE   optional, nur für Tests gegen eine Attrappe
 *  CALENDLY_USER_URI   optional, spart den Aufruf /users/me
 *  CALENDLY_TERMINART  empfohlen: Event-Type-URI(s) mit Komma. Dann werden nur Termine
 *                      dieser Art(en) gespeichert (Datensparsamkeit: keine privaten oder
 *                      fachfremden Termine). Leer → alle Termine des Kontos, mit Hinweis.
 *
 * Aufräumen: Buchungen ohne passenden Kontakt werden nach BUCHUNG_OHNE_KONTAKT_LOESCHEN_TAGE gelöscht.
 *
 * Calendly Free erlaubt 50 Anfragen pro Minute: Teilnehmer werden nur für
 * Termine geholt, die noch nicht gespeichert sind, Seiten und Termine je Lauf
 * sind gedeckelt. Grenze: Bei Gruppenterminen kommen spätere Teilnehmer eines
 * schon gespeicherten Termins nicht mehr an (bei 1:1-Terminen kein Thema).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalisiereTelefon } from "./telefon";
import { terminKurz } from "./berlin-zeit";

/** Höchstens so viele Seiten Termine (je 100) pro Lauf. */
const MAX_SEITEN = 3;
/** Höchstens für so viele neue Termine die Teilnehmer holen (je eine Anfrage). */
const MAX_NEUE_TERMINE = 20;
/** Buchungen ohne passenden Lead erst nach dieser Zeit melden. */
export const BUCHUNG_OHNE_LEAD_MELDEN_MIN = 30;
/** Buchungen ohne Kontakt nach so vielen Tagen löschen. */
export const BUCHUNG_OHNE_KONTAKT_LOESCHEN_TAGE = 14;
/** Nur Kontakte so vieler Tage kommen für die Zuordnung infrage. */
const ZUORDNUNG_TAGE = 30;

export type CalendlyBuchung = {
  id: string;
  invitee_uri: string;
  event_uri: string;
  /** Terminart (Event-Type-URI) bei Calendly. */
  event_type: string | null;
  start_time: string;
  gebucht_at: string | null;
  name: string | null;
  email: string | null;
  telefon: string | null;
  utm_content: string | null;
  status: string;
  contact_id: string | null;
  zugeordnet_ueber: "lead_id" | "email" | "telefon" | null;
  gemeldet: boolean;
  created_at: string;
};

export type NeueBuchung = Omit<CalendlyBuchung, "id" | "created_at">;

export type ZuordnungsKontakt = {
  id: string;
  meta_lead_id: string;
  email: string | null;
  telefon: string | null;
  created_at: string;
  berater_id: string | null;
  name: string;
};

/** Schmale Schnittstelle zur Datenbank, damit sich der Ablauf ohne Supabase testen lässt. */
export type CalendlySpeicher = {
  /** Welche dieser Termine haben schon mindestens einen gespeicherten Teilnehmer? */
  bekannteTermine(eventUris: string[]): Promise<Set<string>>;
  /** Neuer Teilnehmer; schon vorhanden (invitee_uri) → nichts tun. */
  anlegen(b: NeueBuchung): Promise<void>;
  /** Gespeicherte aktive Buchungen mit Terminbeginn ab `abIso` (für Absagen); mit `terminarten` nur diese. */
  aktiveAb(abIso: string, terminarten: string[] | null): Promise<{ id: string; event_uri: string }[]>;
  /** Buchungen ohne Kontakt löschen, die vor `vorIso` gespeichert wurden. Gibt die Anzahl zurück. */
  aufraeumen(vorIso: string): Promise<number>;
  /** Buchungen ohne Kontakt, gespeichert seit `seitIso`. */
  ohneKontakt(seitIso: string): Promise<CalendlyBuchung[]>;
  aendern(id: string, patch: Partial<CalendlyBuchung>): Promise<void>;
  /** Kontakte mit meta_lead_id, angelegt seit `seitIso`. */
  kontakte(seitIso: string): Promise<ZuordnungsKontakt[]>;
  timeline(contactId: string, text: string): Promise<void>;
  benachrichtigen(n: { empfaengerId: string; titel: string; text: string | null; link: string | null }): Promise<void>;
};

export type CalendlyZustand = "ok" | "fehler" | "aus";

export type CalendlyErgebnis = {
  zustand: CalendlyZustand;
  termine: number;
  neu: number;
  zugeordnet: number;
  ohneLeadGemeldet: number;
  abgesagt: number;
  geloescht: number;
  /** Hinweis ohne Fehler-Zustand (z. B. CALENDLY_TERMINART nicht gesetzt). */
  hinweis: string | null;
  fehler: string | null;
};

export function terminarten(env: Record<string, string | undefined> = process.env): string[] | null {
  const liste = (env.CALENDLY_TERMINART ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  return liste.length ? liste : null;
}

// ---------------------------------------------------------------------
// Calendly-API
// ---------------------------------------------------------------------

function apiBase(): string {
  return (process.env.CALENDLY_API_BASE || "https://api.calendly.com").replace(/\/$/, "");
}

export class CalendlyFehler extends Error {}

async function calendly<T>(pfadOderUrl: string, params: Record<string, string> = {}): Promise<T> {
  const token = process.env.CALENDLY_TOKEN;
  if (!token) throw new CalendlyFehler("CALENDLY_TOKEN fehlt.");
  // Calendly liefert URIs mit voller Adresse; für Tests auf die Attrappe umbiegen.
  const pfad = pfadOderUrl.replace(/^https:\/\/api\.calendly\.com/, "");
  const url = new URL(apiBase() + pfad);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      cache: "no-store",
    });
  } catch (e) {
    throw new CalendlyFehler(`Calendly nicht erreichbar: ${(e as Error).message}`);
  }
  const json = (await res.json().catch(() => null)) as (T & { message?: string; title?: string }) | null;
  if (!res.ok || !json) {
    // Token nie in Meldungen übernehmen, nur Calendlys Text.
    throw new CalendlyFehler(`Calendly ${res.status}: ${json?.message ?? json?.title ?? "unbekannter Fehler"}`);
  }
  return json;
}

type Termin = {
  uri: string;
  start_time: string;
  created_at?: string;
  status?: string;
  event_type?: string;
  /** Terminform; bei „outbound_call“ (Gastgeber ruft an) steht hier die Nummer des Teilnehmers. */
  location?: { type?: string; location?: string | null } | null;
};
type Teilnehmer = {
  uri: string;
  email?: string | null;
  name?: string | null;
  status?: string;
  created_at?: string;
  text_reminder_number?: string | null;
  questions_and_answers?: { question?: string; answer?: string }[] | null;
  tracking?: { utm_content?: string | null } | null;
};

let userUriCache: string | null = null;
async function userUri(): Promise<string> {
  if (process.env.CALENDLY_USER_URI) return process.env.CALENDLY_USER_URI;
  if (userUriCache) return userUriCache;
  const me = await calendly<{ resource?: { uri?: string } }>("/users/me");
  if (!me.resource?.uri) throw new CalendlyFehler("Calendly: /users/me ohne uri.");
  userUriCache = me.resource.uri;
  return userUriCache;
}

/**
 * Telefon des Teilnehmers, in dieser Reihenfolge:
 *  1. Terminform „Gastgeber ruft an“ (location.type outbound_call): die Nummer steht im Termin
 *     (nur für 1:1-Termine sinnvoll; andere Formen wie zoom/physical/inbound_call zählen nicht);
 *  2. SMS-Erinnerungsnummer; 3. die erste Antwort, die eine Nummer ist.
 */
export function telefonAusTeilnehmer(
  t: Teilnehmer,
  termin?: Pick<Termin, "location"> | null,
  einzeltermin = true,
): string | null {
  if (einzeltermin && termin?.location?.type === "outbound_call") {
    const ausTermin = normalisiereTelefon(termin.location.location);
    if (ausTermin) return ausTermin;
  }
  const direkt = normalisiereTelefon(t.text_reminder_number);
  if (direkt) return direkt;
  const antworten = t.questions_and_answers ?? [];
  // Fragen, die nach Telefon klingen, zuerst; sonst jede Antwort der Reihe nach.
  const sortiert = [
    ...antworten.filter((a) => /telefon|handy|mobil|nummer|phone|whatsapp/i.test(a.question ?? "")),
    ...antworten,
  ];
  for (const a of sortiert) {
    const n = normalisiereTelefon(a.answer);
    if (n) return n;
  }
  return null;
}

// ---------------------------------------------------------------------
// Zuordnung (rein, gut testbar)
// ---------------------------------------------------------------------

export function ordneZu(
  b: Pick<CalendlyBuchung, "utm_content" | "email" | "telefon">,
  kontakte: ZuordnungsKontakt[],
): { kontakt: ZuordnungsKontakt; ueber: "lead_id" | "email" | "telefon" } | null {
  const juengster = (liste: ZuordnungsKontakt[]) =>
    liste.length ? [...liste].sort((a, c) => c.created_at.localeCompare(a.created_at))[0] : null;

  const utm = b.utm_content?.trim();
  if (utm) {
    const k = juengster(kontakte.filter((x) => x.meta_lead_id === utm));
    if (k) return { kontakt: k, ueber: "lead_id" };
  }
  const mail = b.email?.trim().toLowerCase();
  if (mail) {
    const k = juengster(kontakte.filter((x) => x.email?.trim().toLowerCase() === mail));
    if (k) return { kontakt: k, ueber: "email" };
  }
  const tel = normalisiereTelefon(b.telefon);
  if (tel) {
    const k = juengster(kontakte.filter((x) => normalisiereTelefon(x.telefon) === tel));
    if (k) return { kontakt: k, ueber: "telefon" };
  }
  return null;
}

// ---------------------------------------------------------------------
// Abgleich
// ---------------------------------------------------------------------

export async function calendlyAbgleich(speicher: CalendlySpeicher, jetzt = new Date()): Promise<CalendlyErgebnis> {
  const erg: CalendlyErgebnis = {
    zustand: "ok",
    termine: 0,
    neu: 0,
    zugeordnet: 0,
    ohneLeadGemeldet: 0,
    abgesagt: 0,
    geloescht: 0,
    hinweis: null,
    fehler: null,
  };
  if (!process.env.CALENDLY_TOKEN) {
    erg.zustand = "aus";
    return erg;
  }
  const arten = terminarten();
  if (!arten) {
    erg.hinweis = "CALENDLY_TERMINART nicht gesetzt: Teilnehmer aller Termine des Kontos werden gespeichert.";
  }

  // 1. Neue Teilnehmer holen. Fehler hier machen den Zustand „fehler“, die
  //    Zuordnung des schon Gespeicherten läuft trotzdem.
  try {
    const user = await userUri();
    const minStart = new Date(jetzt.getTime() - 48 * 3600_000).toISOString();
    /** Alle aktiven Termine (für die Absage-Erkennung), davon gefiltert die passende Terminart. */
    const alle: Termin[] = [];
    let token: string | undefined;
    let vollstaendig = false;
    for (let seite = 0; seite < MAX_SEITEN; seite++) {
      const r = await calendly<{ collection?: Termin[]; pagination?: { next_page_token?: string | null } }>(
        "/scheduled_events",
        {
          user,
          status: "active",
          min_start_time: minStart,
          sort: "start_time:asc",
          count: "100",
          ...(token ? { page_token: token } : {}),
        },
      );
      alle.push(...(r.collection ?? []).filter((t) => t.uri && t.start_time));
      token = r.pagination?.next_page_token ?? undefined;
      if (!token) {
        vollstaendig = true;
        break;
      }
    }
    const termine = arten ? alle.filter((t) => !!t.event_type && arten.includes(t.event_type)) : alle;
    erg.termine = termine.length;

    const bekannt = await speicher.bekannteTermine(termine.map((t) => t.uri));
    // Frisch gebuchte zuerst: die sind für die WhatsApp gerade wichtig.
    const neu = termine
      .filter((t) => !bekannt.has(t.uri))
      .sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""))
      .slice(0, MAX_NEUE_TERMINE);

    for (const t of neu) {
      const uuid = t.uri.split("/").pop() ?? "";
      const r = await calendly<{ collection?: Teilnehmer[] }>(
        `/scheduled_events/${encodeURIComponent(uuid)}/invitees`,
        { count: "100" },
      );
      const teilnehmer = (r.collection ?? []).filter((i) => !!i.uri);
      // Die Nummer im Termin gehört nur bei genau einem Teilnehmer eindeutig zu ihm.
      const einzeltermin = teilnehmer.length === 1;
      for (const i of teilnehmer) {
        await speicher.anlegen({
          invitee_uri: i.uri,
          event_uri: t.uri,
          event_type: t.event_type ?? null,
          start_time: new Date(t.start_time).toISOString(),
          gebucht_at: i.created_at ? new Date(i.created_at).toISOString() : null,
          name: i.name?.trim() || null,
          email: i.email?.trim().toLowerCase() || null,
          telefon: telefonAusTeilnehmer(i, t, einzeltermin),
          utm_content: i.tracking?.utm_content?.trim() || null,
          status: i.status === "canceled" ? "canceled" : "active",
          contact_id: null,
          zugeordnet_ueber: null,
          gemeldet: false,
        });
        erg.neu++;
      }
    }
    if (neu.length < termine.filter((t) => !bekannt.has(t.uri)).length) {
      // Deckel erreicht: Rest kommt im nächsten Lauf. Bis dahin ist nicht alles bekannt.
      erg.zustand = "fehler";
      erg.fehler = `Mehr als ${MAX_NEUE_TERMINE} neue Termine, Rest im nächsten Lauf.`;
    }

    // Abgesagte Termine fallen aus der Liste „active“. Nur bei vollständiger Liste auswerten,
    // nur gespeicherte Buchungen der eingestellten Terminart(en) betrachten.
    if (vollstaendig) {
      const aktiv = new Set(alle.map((t) => t.uri));
      for (const b of await speicher.aktiveAb(minStart, arten)) {
        if (!aktiv.has(b.event_uri)) {
          await speicher.aendern(b.id, { status: "canceled" });
          erg.abgesagt++;
        }
      }
    }
  } catch (e) {
    erg.zustand = "fehler";
    erg.fehler = (e as Error).message.slice(0, 300);
    console.error("[calendly] Abgleich fehlgeschlagen:", erg.fehler);
  }

  // 2. Aufräumen: Buchungen ohne Kontakt nach 14 Tagen löschen (ein Löschaufruf je Lauf).
  try {
    erg.geloescht = await speicher.aufraeumen(
      new Date(jetzt.getTime() - BUCHUNG_OHNE_KONTAKT_LOESCHEN_TAGE * 86400_000).toISOString(),
    );
  } catch (e) {
    console.error("[calendly] Aufräumen fehlgeschlagen:", (e as Error).message);
  }

  // 3. Zuordnung der noch offenen Buchungen (auch aus früheren Läufen).
  try {
    const offen = await speicher.ohneKontakt(new Date(jetzt.getTime() - 7 * 86400_000).toISOString());
    if (offen.length) {
      const kontakte = await speicher.kontakte(new Date(jetzt.getTime() - ZUORDNUNG_TAGE * 86400_000).toISOString());
      for (const b of offen) {
        const termin = terminKurz(new Date(b.start_time));
        const treffer = ordneZu(b, kontakte);
        if (treffer) {
          await speicher.aendern(b.id, { contact_id: treffer.kontakt.id, zugeordnet_ueber: treffer.ueber, gemeldet: true });
          erg.zugeordnet++;
          await speicher.timeline(
            treffer.kontakt.id,
            `Termin über Calendly gebucht: ${termin}${b.status === "canceled" ? " (inzwischen abgesagt)" : ""}`,
          );
          if (treffer.kontakt.berater_id) {
            await speicher.benachrichtigen({
              empfaengerId: treffer.kontakt.berater_id,
              titel: `Termin gebucht: ${treffer.kontakt.name}`,
              text: termin,
              link: `/kontakte/${treffer.kontakt.id}`,
            });
          }
          continue;
        }
        const alterMin = (jetzt.getTime() - new Date(b.created_at).getTime()) / 60_000;
        const berater = process.env.META_LEAD_BERATER_ID;
        if (!b.gemeldet && alterMin >= BUCHUNG_OHNE_LEAD_MELDEN_MIN && berater) {
          await speicher.aendern(b.id, { gemeldet: true });
          await speicher.benachrichtigen({
            empfaengerId: berater,
            titel: `Calendly-Buchung ohne passenden Lead: ${b.name ?? b.email ?? "ohne Namen"}`,
            text: [termin, b.email, b.telefon].filter(Boolean).join(" · "),
            link: null,
          });
          erg.ohneLeadGemeldet++;
        }
      }
    }
  } catch (e) {
    console.error("[calendly] Zuordnung fehlgeschlagen:", (e as Error).message);
  }
  return erg;
}

// ---------------------------------------------------------------------
// Supabase-Speicher
// ---------------------------------------------------------------------

export function calendlySupabaseSpeicher(admin: SupabaseClient): CalendlySpeicher {
  // Neue Tabellen stehen (noch) nicht in den generierten Typen: untypisiert ansprechen.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = admin as SupabaseClient<any>;
  const t = () => db.from("calendly_buchungen");
  return {
    async bekannteTermine(uris) {
      if (uris.length === 0) return new Set();
      const { data, error } = await t().select("event_uri").in("event_uri", uris);
      if (error) throw new Error(`Calendly-Buchungen nicht lesbar: ${error.message}`);
      return new Set((data ?? []).map((r: { event_uri: string }) => r.event_uri));
    },
    async anlegen(b) {
      const { error } = await t().upsert(b, { onConflict: "invitee_uri", ignoreDuplicates: true });
      if (error) throw new Error(`Calendly-Buchung speichern fehlgeschlagen: ${error.message}`);
    },
    async aktiveAb(abIso, arten) {
      let q = t().select("id,event_uri").eq("status", "active").gte("start_time", abIso);
      if (arten) q = q.in("event_type", arten);
      const { data, error } = await q;
      if (error) throw new Error(`Calendly-Buchungen nicht lesbar: ${error.message}`);
      return (data ?? []) as { id: string; event_uri: string }[];
    },
    async aufraeumen(vorIso) {
      const { data, error } = await t().delete().is("contact_id", null).lt("created_at", vorIso).select("id");
      if (error) throw new Error(`Calendly-Buchungen aufräumen fehlgeschlagen: ${error.message}`);
      return (data ?? []).length;
    },
    async ohneKontakt(seitIso) {
      const { data, error } = await t().select("*").is("contact_id", null).gte("created_at", seitIso).order("created_at");
      if (error) throw new Error(`Calendly-Buchungen nicht lesbar: ${error.message}`);
      return (data ?? []) as CalendlyBuchung[];
    },
    async aendern(id, patch) {
      const { error } = await t().update(patch).eq("id", id);
      if (error) console.error("[calendly] Buchung ändern fehlgeschlagen:", error.message);
    },
    async kontakte(seitIso) {
      const { data, error } = await db
        .from("contacts")
        .select("id,meta_lead_id,email,telefon,created_at,berater_id,vorname,nachname")
        .not("meta_lead_id", "is", null)
        .gte("created_at", seitIso)
        .limit(2000);
      if (error) throw new Error(`Kontakte nicht lesbar: ${error.message}`);
      return (data ?? []).map(
        (k: {
          id: string;
          meta_lead_id: string;
          email: string | null;
          telefon: string | null;
          created_at: string;
          berater_id: string | null;
          vorname: string | null;
          nachname: string | null;
        }) => ({
          id: k.id,
          meta_lead_id: k.meta_lead_id,
          email: k.email,
          telefon: k.telefon,
          created_at: k.created_at,
          berater_id: k.berater_id,
          name: `${k.vorname ?? ""} ${k.nachname ?? ""}`.trim(),
        }),
      );
    },
    async timeline(contactId, text) {
      const { error } = await db.from("contact_activities").insert({ contact_id: contactId, typ: "system", text, created_by: null });
      if (error) console.error("[calendly] Timeline-Eintrag fehlgeschlagen:", error.message);
    },
    async benachrichtigen(n) {
      const { error } = await db.from("notifications").insert({
        empfaenger_id: n.empfaengerId,
        erzeugt_von: null,
        typ: "info",
        titel: n.titel,
        text: n.text,
        link: n.link,
      });
      if (error) console.error("[calendly] Benachrichtigung fehlgeschlagen:", error.message);
    },
  };
}
