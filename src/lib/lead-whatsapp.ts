/**
 * Automatische WhatsApp an neue Meta-Leads (über seven.io, Vorlagen von Meta).
 *
 * Ablauf (Doku: docs/lead-whatsapp.md):
 *  - Der Lead trägt sich im Sofortformular ein. Auf der Dankeseite kann er
 *    direkt einen Termin in Calendly buchen.
 *  - 5 bis 10 Minuten danach (Abgleich alle 5 Min., Lead mindestens
 *    LEAD_WHATSAPP_WARTEN_MIN alt) bekommt er genau eine WhatsApp:
 *      Weg A „termin_danke“: schon gebucht → Dank mit Tag und Uhrzeit.
 *      Weg B „termin_link“:  nicht gebucht → Knopf zu Calendly.
 *  - Bucht er später (z. B. über den Knopf aus Weg B), kommt einmal Weg A.
 *  - Jede der zwei Nachrichten höchstens einmal je Lead (Tabelle
 *    meta_lead_whatsapp, eindeutig je Lead/Art/Kanal; die Zeile wird VOR dem
 *    Senden angelegt, so senden auch zwei gleichzeitige Läufe nie doppelt).
 *  - Scheitert die WhatsApp, geht einmal eine SMS raus (SMS_LINK/SMS_DANKE).
 *    Ausnahme Schlüssel-/Rechtefehler: Reservierung freigeben, Lauf stoppen, keine SMS.
 *  - Die Nachrichten nennen STOPP nicht (Wunsch des Auftraggebers; der Widerrufsweg steht
 *    in der Einwilligung des Formulars). Wer trotzdem von sich aus STOPP schreibt, landet
 *    weiter in whatsapp_sperre (/api/whatsapp/eingang) und bekommt nichts mehr.
 *
 * RECHTLICHE SCHRANKE: Nachrichten gehen NUR an Leads aus Formularen in
 * LEAD_WHATSAPP_FORMULARE (deren Einwilligung WhatsApp nennt). Das prüft
 * entscheide() für jeden Versand und ersatzSms() noch einmal für jede SMS.
 *
 * Nichts hier darf den Lead-Abgleich stören: Fehler werden geloggt und im
 * Ergebnis gemeldet, nie geworfen.
 *
 * Konfiguration (Netlify-Umgebungsvariablen):
 *  LEAD_WHATSAPP_AKTIV          nur bei genau "1" wird gesendet (Standard: aus)
 *  LEAD_WHATSAPP_FORMULARE      Meta-Formular-IDs mit Komma; leer → niemand
 *  LEAD_WHATSAPP_FROM           Absendernummer (international)
 *  SEVEN_API_KEY / SEVEN_API_BASE  wie bei der Lead-SMS (Recht „waba“ nötig)
 *  LEAD_WHATSAPP_VORLAGE_LINK   Vorlagenname Weg B (Standard advis_termin_link)
 *  LEAD_WHATSAPP_VORLAGE_DANKE  Vorlagenname Weg A (Standard advis_termin_danke)
 *  LEAD_WHATSAPP_SPRACHE        Sprache der Vorlagen (Standard de)
 *  LEAD_WHATSAPP_TERMIN_URL     Calendly-Adresse ohne Parameter (nur SMS-Ersatz)
 *  LEAD_WHATSAPP_WARTEN_MIN     Mindestalter des Leads (Standard 5)
 *  LEAD_WHATSAPP_MAX_ALTER_STD  Höchstalter für die erste Nachricht (Standard 12)
 *  LEAD_WHATSAPP_VON / _BIS     Versandfenster Weg B in Berliner Stunden (7 bis 22)
 *  LEAD_WHATSAPP_SMS_ERSATZ     "1" (Standard) = SMS, wenn die WhatsApp scheitert
 *  LEAD_WHATSAPP_KANAL          "whatsapp" (Standard) oder "sms": Betriebsart SMS für den Start
 *                               ohne WhatsApp Business (gleiche Entscheidung, SMS statt WhatsApp,
 *                               /api/waba/messages wird nie aufgerufen)
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalisiereTelefon } from "./telefon";
import { imFenster, naechstesFenster, tagLang, uhrzeit } from "./berlin-zeit";
import { calendlyAbgleich, calendlySupabaseSpeicher, type CalendlyErgebnis, type CalendlySpeicher, type CalendlyZustand } from "./calendly";
import { ENDGUELTIG_GESCHEITERT, sevenSenden, sevenStatus } from "./lead-sms";

export type Art = "termin_link" | "termin_danke";
export type Kanal = "whatsapp" | "sms";
export type WaStatus = "reserviert" | "gesendet" | "zugestellt" | "fehlgeschlagen" | "uebersprungen";

/** Höchstens so viele Sendungen (WhatsApp + SMS) je Lauf. */
const MAX_SENDUNGEN = 50;
/** Zustellung nur für Nachrichten der letzten Stunden prüfen. */
const PRUEFEN_STUNDEN = 6;
/** Höchstens so viele Statusabfragen je Lauf. */
const MAX_PRUEFUNGEN = 30;
/** So lange wartet ein SMS-Ersatz für Weg B höchstens auf das Versandfenster. */
const ERSATZ_STUNDEN = 24;
/** Ist Calendly in diesem Lauf nicht abfragbar, warten wir bis zu diesem Alter auf eine Buchung. */
export const CALENDLY_UNKLAR_WARTEN_MIN = 15;
/** Weg A nur, wenn innerhalb dieser Frist nach dem Lead gebucht wurde. */
const BUCHUNG_NACH_LEAD_TAGE = 14;
/** Eine Reservierung ohne Ergebnis gilt nach dieser Zeit als abgebrochen. */
const RESERVIERUNG_HAENGT_MIN = 10;

// ---------------------------------------------------------------------
// Texte (EINE Stelle für Vorlage, SMS-Ersatz und Doku)
// ---------------------------------------------------------------------

/** Weg B, Vorlage LEAD_WHATSAPP_VORLAGE_LINK. {{1}} = Vorname. */
export const TEXT_LINK =
  "Hey {{1}}, hier ist Sebastian von ADVIS Finanz. Danke für deine Anfrage zum Vermögensaufbau über unsere Anzeige. Such dir hier gern einen Tag und eine Uhrzeit für unser Erstgespräch aus. Ich melde mich in jedem Fall auch noch kurz telefonisch bei dir. Schon gebucht? Dann ist alles erledigt.";
/** Knopf der Vorlage Weg B; Adresse in der Vorlage: <Calendly-Link>?utm_content={{1}}. */
export const KNOPF_LINK = "Termin aussuchen";
/** Weg A, Vorlage LEAD_WHATSAPP_VORLAGE_DANKE. {{1}} = Vorname, {{2}} = Tag, {{3}} = Uhrzeit. */
export const TEXT_DANKE =
  "Hey {{1}}, hier ist Sebastian von ADVIS Finanz. Danke für deine Anfrage und für deine Terminbuchung: {{2}} um {{3}} Uhr. Ich melde mich vorher trotzdem noch kurz telefonisch bei dir, damit wir abstimmen können, wie das Gespräch abläuft.";

/**
 * SMS-Texte (Betriebsart sms und SMS-Ersatz). Die SMS kommt mit Absenderkennung „ADVIS“,
 * darauf kann niemand antworten; STOPP steht (wie in den WhatsApp-Texten) nicht drin.
 * Absätze mit echten Zeilenumbrüchen (\n gehört zum normalen SMS-Zeichensatz GSM-7, ebenso
 * ä/ö/ü/ß). {{quelle}} = „Instagram“ oder „Facebook“ aus contacts.leadquelle; sonst fällt
 * „ auf {{quelle}}“ ganz weg. Länge im ungünstigsten Fall: 3 SMS-Teile (höchstens 459 Zeichen).
 */
export const SMS_LINK =
  "Hey {{1}}, hier ist Sebastian von ADVIS Finanz.\n\n" +
  "Danke, dass du dich über unsere Anzeige auf {{quelle}} eingetragen hast.\n\n" +
  "Such dir hier gern einen Termin für unser Erstgespräch aus:\n{{link}}\n\n" +
  "Ich melde mich auch noch kurz telefonisch bei dir.\n\n" +
  "Viele Grüße\nSebastian";
export const SMS_DANKE =
  "Hey {{1}}, hier ist Sebastian von ADVIS Finanz.\n\n" +
  "Danke, dass du dich über unsere Anzeige auf {{quelle}} eingetragen und gleich einen Termin gebucht hast: {{2}} um {{3}} Uhr.\n\n" +
  "Ich melde mich vorher noch kurz telefonisch bei dir.\n\n" +
  "Viele Grüße\nSebastian";

/** Setzt die Werbeplattform ein; nur genau „Instagram“ oder „Facebook“, sonst ohne Ortsangabe. */
export function mitQuelle(text: string, leadquelle: string | null | undefined): string {
  return leadquelle === "Instagram" || leadquelle === "Facebook"
    ? text.replace("{{quelle}}", leadquelle)
    : text.replace(" auf {{quelle}}", "");
}

export function fuelle(text: string, werte: string[]): string {
  return text.replace(/\{\{(\d)\}\}/g, (_, n: string) => werte[Number(n) - 1] ?? "");
}

/** Werte für Platzhalter: keine Umbrüche/Tabs, keine Leerzeichen-Folgen (Meta lehnt sonst ab), gekürzt. */
export function paramText(s: string, max: number): string {
  return s.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim().slice(0, max).trim();
}

/** Vorname für die Anrede; Platzhalter „Meta-Lead“ (parseFieldData) oder leer → „du“. */
export function anrede(vorname: string | null | undefined): string {
  const v = paramText(vorname ?? "", 40);
  return !v || v === "Meta-Lead" ? "du" : v;
}

export const SMS_VORNAME_MAX = 20;

/**
 * Normaler SMS-Zeichensatz (GSM-7, Grundtabelle ohne Steuerzeichen). Ein einziges Zeichen
 * außerhalb stellt die ganze SMS auf Unicode um: dann 67 statt 153 Zeichen je Teil.
 * Die Erweiterungstabelle (€ [ ] { } ~ ^ \ |) zählt doppelt und ist hier bewusst nicht dabei.
 */
export const GSM7 = new Set(
  // Zeilenumbruch (LF, CR) gehört zur GSM-7-Grundtabelle (für die Absätze der SMS-Texte).
  "\n\r" +
  "@£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà",
);

/** Buchstaben ohne Unicode-Zerlegung, die sich trotzdem sinnvoll zurückführen lassen. */
const OHNE_ZERLEGUNG: Record<string, string> = { ł: "l", Ł: "L", đ: "d", Đ: "D", ð: "d", Ð: "D", ı: "i" };

/** Nur GSM-7: Erlaubtes bleibt, Akzente auf den Grundbuchstaben, der Rest (Emoji, andere Schriften) fällt weg. */
export function nurGsm7(text: string): string {
  let aus = "";
  for (const z of text) {
    if (GSM7.has(z)) aus += z;
    else if (OHNE_ZERLEGUNG[z]) aus += OHNE_ZERLEGUNG[z];
    else {
      const grund = z.normalize("NFD").replace(/\p{M}+/gu, "");
      for (const g of grund) if (GSM7.has(g)) aus += g;
    }
  }
  return aus;
}

/**
 * Anrede für SMS: wie anrede(), aber nur GSM-7-Zeichen und höchstens SMS_VORNAME_MAX Zeichen.
 * Bleibt kein Buchstabe übrig (z. B. nur Emoji): „du“. Die WhatsApp-Anrede bleibt unverändert.
 */
export function anredeSms(vorname: string | null | undefined): string {
  const v = paramText(nurGsm7(anrede(vorname)), SMS_VORNAME_MAX);
  return /\p{L}/u.test(v) ? v : "du";
}

/** Terminlink für den SMS-Ersatz (in der WhatsApp steckt die Adresse in der Vorlage). */
export function terminLink(basis: string, metaLeadId: string): string {
  return `${basis}${basis.includes("?") ? "&" : "?"}utm_content=${encodeURIComponent(metaLeadId)}`;
}

export function smsText(
  art: Art,
  parameter: string[],
  terminUrl: string | null,
  metaLeadId: string,
  leadquelle?: string | null,
): string | null {
  // Vorname in SMS höchstens SMS_VORNAME_MAX Zeichen und nur GSM-7 (anredeSms).
  const werte = [anredeSms(parameter[0]), ...parameter.slice(1)];
  if (art === "termin_danke") return mitQuelle(fuelle(SMS_DANKE, werte), leadquelle);
  if (!terminUrl) return null;
  return mitQuelle(fuelle(SMS_LINK, werte), leadquelle).replace("{{link}}", terminLink(terminUrl, metaLeadId));
}

// ---------------------------------------------------------------------
// Konfiguration
// ---------------------------------------------------------------------

export type WaConfig = {
  aktiv: boolean;
  formulare: Set<string>;
  from: string;
  vorlageLink: string;
  vorlageDanke: string;
  sprache: string;
  terminUrl: string | null;
  wartenMin: number;
  maxAlterStd: number;
  von: number;
  bis: number;
  smsErsatz: boolean;
  /** Betriebsart: WhatsApp (mit SMS-Ersatz) oder nur SMS. */
  kanal: Kanal;
  /** Unbekannter Wert in LEAD_WHATSAPP_KANAL: Hinweistext, sonst null. */
  kanalWarnung: string | null;
};

function zahl(v: string | undefined, standard: number): number {
  const n = v == null || v.trim() === "" ? NaN : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : standard;
}

export function waConfig(env: Record<string, string | undefined> = process.env): WaConfig {
  return {
    aktiv: env.LEAD_WHATSAPP_AKTIV === "1",
    formulare: new Set(
      (env.LEAD_WHATSAPP_FORMULARE ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
    from: (env.LEAD_WHATSAPP_FROM ?? "").replace(/[^\d]/g, ""),
    vorlageLink: env.LEAD_WHATSAPP_VORLAGE_LINK || "advis_termin_link",
    vorlageDanke: env.LEAD_WHATSAPP_VORLAGE_DANKE || "advis_termin_danke",
    sprache: env.LEAD_WHATSAPP_SPRACHE || "de",
    terminUrl: env.LEAD_WHATSAPP_TERMIN_URL?.trim() || null,
    wartenMin: zahl(env.LEAD_WHATSAPP_WARTEN_MIN, 5),
    maxAlterStd: zahl(env.LEAD_WHATSAPP_MAX_ALTER_STD, 12),
    von: zahl(env.LEAD_WHATSAPP_VON, 7),
    bis: zahl(env.LEAD_WHATSAPP_BIS, 22),
    smsErsatz: (env.LEAD_WHATSAPP_SMS_ERSATZ ?? "1") === "1",
    ...kanalAus(env.LEAD_WHATSAPP_KANAL),
  };
}

function kanalAus(roh: string | undefined): { kanal: Kanal; kanalWarnung: string | null } {
  const v = (roh ?? "").trim().toLowerCase();
  if (v === "sms") return { kanal: "sms", kanalWarnung: null };
  if (v === "" || v === "whatsapp") return { kanal: "whatsapp", kanalWarnung: null };
  return { kanal: "whatsapp", kanalWarnung: `LEAD_WHATSAPP_KANAL="${roh}" unbekannt, es gilt whatsapp.` };
}

// ---------------------------------------------------------------------
// Entscheidung (rein, ohne Datenbank und Netz)
// ---------------------------------------------------------------------

export type Entscheidung = {
  aktion: "warten" | "link" | "danke" | "nichts";
  grund: string;
  /** Nur bei „nichts“: für diese Arten eine Zeile „uebersprungen“ schreiben. */
  ueberspringen?: Art[];
};

export type EntscheidEingabe = {
  lead: { created_at: string; meta_formular_id: string | null; telefon: string | null };
  /** Die passende Buchung des Leads (oder null). */
  buchung: { start_time: string; gebucht_at: string | null; status: string } | null;
  calendlyZustand: CalendlyZustand;
  /** Alle schon vorhandenen Zeilen des Leads (jeder Kanal, jeder Status). */
  schonGesendet: { art: Art; status: WaStatus }[];
  gesperrt: boolean;
  jetzt: Date;
  config: WaConfig;
};

/** Zählt die Buchung für Weg A? Aktiv, Termin in der Zukunft, binnen 14 Tagen nach dem Lead gebucht. */
export function buchungGilt(
  b: EntscheidEingabe["buchung"],
  leadCreatedAt: string,
  jetzt: Date,
): boolean {
  if (!b || b.status !== "active") return false;
  if (new Date(b.start_time).getTime() <= jetzt.getTime()) return false;
  const gebucht = new Date(b.gebucht_at ?? b.start_time).getTime();
  return gebucht - new Date(leadCreatedAt).getTime() <= BUCHUNG_NACH_LEAD_TAGE * 86400_000;
}

export function entscheide(e: EntscheidEingabe): Entscheidung {
  const { lead, config: c, jetzt } = e;
  if (!c.aktiv) return { aktion: "nichts", grund: "nicht aktiv" };
  // Rechtliche Schranke: nur Formulare, deren Einwilligung WhatsApp nennt.
  if (!lead.meta_formular_id || !c.formulare.has(lead.meta_formular_id)) {
    return { aktion: "nichts", grund: "Formular nicht freigegeben" };
  }
  const erstellt = new Date(lead.created_at).getTime();
  const alterMin = (jetzt.getTime() - erstellt) / 60_000;
  if (alterMin < c.wartenMin) return { aktion: "warten", grund: "Lead noch zu jung" };

  const vorhanden = new Set(e.schonGesendet.map((z) => z.art));
  const offen = (["termin_link", "termin_danke"] as Art[]).filter((a) => !vorhanden.has(a));
  if (offen.length === 0) return { aktion: "nichts", grund: "alles erledigt" };

  const buchungOk = buchungGilt(e.buchung, lead.created_at, jetzt);
  const begonnen = e.schonGesendet.some((z) => z.status !== "uebersprungen");

  // Schutz vor Massenversand beim Einschalten: Gezählt wird ab dem ersten
  // Zeitpunkt, an dem der Lead eine Nachricht hätte bekommen KÖNNEN. Für Weg B
  // ist das der Beginn des nächsten Versandfensters (Lead um 23 Uhr → 7 Uhr),
  // für Weg A sofort nach der Wartezeit. Wer schon länger als MAX_ALTER hätte
  // bedient werden können und noch nichts bekommen hat, bekommt nichts mehr.
  // So geht die Nachricht an den Nacht-Lead um 7 Uhr raus, ein Lead von
  // vorgestern beim Einschalten aber nicht.
  if (!begonnen) {
    const abWarten = new Date(erstellt + c.wartenMin * 60_000);
    const faelligAb = buchungOk ? abWarten : naechstesFenster(abWarten, c.von, c.bis);
    if (jetzt.getTime() - faelligAb.getTime() > c.maxAlterStd * 3600_000) {
      return { aktion: "nichts", grund: "Lead zu alt" };
    }
  }

  if (!normalisiereTelefon(lead.telefon)) {
    return { aktion: "nichts", grund: "keine gültige Telefonnummer", ueberspringen: offen };
  }
  if (e.gesperrt) return { aktion: "nichts", grund: "Nummer gesperrt (STOPP)", ueberspringen: offen };

  if (buchungOk) {
    return vorhanden.has("termin_danke")
      ? { aktion: "nichts", grund: "Dank schon gesendet" }
      : { aktion: "danke", grund: "Termin gebucht" };
  }
  if (vorhanden.size > 0) return { aktion: "nichts", grund: "schon angeschrieben, keine (neue) Buchung" };

  if (e.calendlyZustand === "fehler" && alterMin < CALENDLY_UNKLAR_WARTEN_MIN) {
    return { aktion: "warten", grund: "Calendly unklar" };
  }
  if (!imFenster(jetzt, c.von, c.bis)) return { aktion: "warten", grund: "Nachtruhe" };
  return { aktion: "link", grund: "kein Termin gebucht" };
}

// ---------------------------------------------------------------------
// seven.io
// ---------------------------------------------------------------------

function sevenBase(): string {
  return process.env.SEVEN_API_BASE || "https://gateway.seven.io";
}

/** Request-Body für POST /api/waba/messages. */
export function waPayload(
  c: WaConfig,
  art: Art,
  empfaenger: string,
  metaLeadId: string,
  parameter: string[],
): Record<string, unknown> {
  const body = parameter.map((text) => ({ type: "text", text }));
  return {
    from: c.from,
    to: empfaenger.replace(/^\+/, ""),
    type: "template",
    template: art === "termin_link" ? c.vorlageLink : c.vorlageDanke,
    language: c.sprache,
    foreign_id: metaLeadId.slice(0, 64),
    components:
      art === "termin_link"
        ? {
            body,
            buttons: [
              {
                type: "button",
                sub_type: "url",
                index: 0,
                parameters: [{ type: "text", text: encodeURIComponent(metaLeadId) }],
              },
            ],
          }
        : { body },
  };
}

type WaSendeErgebnis =
  | { ok: true; msgId: string | null }
  | { ok: false; fehler: string; rechte: boolean };

async function sevenWhatsapp(payload: Record<string, unknown>): Promise<WaSendeErgebnis> {
  const key = process.env.SEVEN_API_KEY;
  if (!key) return { ok: false, fehler: "SEVEN_API_KEY fehlt", rechte: true };
  try {
    const res = await fetch(`${sevenBase()}/api/waba/messages`, {
      method: "POST",
      headers: { "X-Api-Key": key, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
    });
    const json = (await res.json().catch(() => ({}))) as {
      success?: string | number;
      error_message?: string;
      messages?: { id?: string | number | null; success?: boolean; error?: string | null; error_text?: string | null }[];
    };
    const m = json.messages?.[0];
    const code = json.success != null ? String(json.success) : "?";
    if (res.ok && code === "100" && m?.success !== false) {
      return { ok: true, msgId: m?.id != null ? String(m.id) : null };
    }
    // 900/902: Schlüssel ungültig bzw. ohne Recht „waba“ → Einrichtungsfehler, kein SMS-Ersatz.
    const rechte = code === "900" || code === "902" || res.status === 401 || res.status === 403;
    const text = json.error_message ?? m?.error ?? m?.error_text ?? null;
    return { ok: false, fehler: `HTTP ${res.status}, Code ${code}${text ? `, ${text}` : ""}`.slice(0, 300), rechte };
  } catch (e) {
    return { ok: false, fehler: (e as Error).message.slice(0, 300), rechte: false };
  }
}

/**
 * AM ECHTEN VERSAND PRÜFEN: Welche Werte seven.io im Journal (Feld „dlr“) für
 * WhatsApp liefert, ist nicht dokumentiert. Darum tolerant: DELIVERED/READ →
 * zugestellt; NOTDELIVERED/FAILED/REJECTED/EXPIRED/UNDELIVERED → fehlgeschlagen;
 * alles andere (auch Unlesbares) → offen lassen, nichts ändern.
 */
export function dlrAuswerten(
  json: unknown,
  msgId: string,
): { ergebnis: "zugestellt" | "fehlgeschlagen" | null; roh: string | null } {
  let liste: unknown[] = [];
  if (Array.isArray(json)) liste = json;
  else if (json && typeof json === "object") {
    const o = json as Record<string, unknown>;
    if (Array.isArray(o.data)) liste = o.data;
    else if ("dlr" in o) liste = [o];
  }
  const eintraege = liste.filter((x): x is Record<string, unknown> => !!x && typeof x === "object");
  const passend =
    eintraege.find((x) => x.id != null && String(x.id) === msgId) ?? (eintraege.length === 1 ? eintraege[0] : undefined);
  const dlr = passend?.dlr;
  if (typeof dlr !== "string" || !dlr.trim()) return { ergebnis: null, roh: null };
  const s = dlr.trim().toUpperCase();
  if (s === "DELIVERED" || s === "READ") return { ergebnis: "zugestellt", roh: s };
  if (["NOTDELIVERED", "FAILED", "REJECTED", "EXPIRED", "UNDELIVERED"].includes(s)) {
    return { ergebnis: "fehlgeschlagen", roh: s };
  }
  return { ergebnis: null, roh: s };
}

async function sevenJournal(msgId: string): Promise<unknown | null> {
  const key = process.env.SEVEN_API_KEY;
  if (!key) return null;
  try {
    const res = await fetch(`${sevenBase()}/api/journal/outbound?id=${encodeURIComponent(msgId)}`, {
      headers: { "X-Api-Key": key, Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) {
      console.error("[lead-whatsapp] Journal nicht abfragbar:", res.status);
      return null;
    }
    return await res.json().catch(() => null);
  } catch (e) {
    console.error("[lead-whatsapp] Journal nicht abfragbar:", (e as Error).message);
    return null;
  }
}

// ---------------------------------------------------------------------
// Speicher
// ---------------------------------------------------------------------

export type WaKontakt = {
  id: string;
  meta_lead_id: string;
  meta_formular_id: string | null;
  vorname: string | null;
  telefon: string | null;
  created_at: string;
  /** „Instagram“ oder „Facebook“ (Meta-Import), für den SMS-Text. */
  leadquelle?: string | null;
};

export type WaZeile = {
  id: string;
  contact_id: string | null;
  meta_lead_id: string;
  art: Art;
  kanal: Kanal;
  empfaenger: string | null;
  vorlage: string | null;
  parameter: string[] | null;
  msg_id: string | null;
  status: WaStatus;
  grund: string | null;
  anbieter_status: string | null;
  erledigt: boolean;
  created_at: string;
};

export type WaBuchung = { contact_id: string; start_time: string; gebucht_at: string | null; status: string };

/** Schmale Schnittstelle zur Datenbank, damit sich der Ablauf ohne Supabase testen lässt. */
export type WhatsappSpeicher = {
  /** Kontakte mit meta_lead_id, aus diesen Formularen, angelegt seit `seitIso`. */
  kandidaten(seitIso: string, formularIds: string[]): Promise<WaKontakt[]>;
  kontakte(ids: string[]): Promise<WaKontakt[]>;
  zeilen(metaLeadIds: string[]): Promise<WaZeile[]>;
  /** Zeilen mit erledigt = false, angelegt seit `seitIso`. */
  offeneZeilen(seitIso: string): Promise<WaZeile[]>;
  buchungen(contactIds: string[]): Promise<WaBuchung[]>;
  gesperrt(nummern: string[]): Promise<Set<string>>;
  /** Legt die Zeile an. Gibt es (Lead, Art, Kanal) schon: null, dann NICHT senden. Andere Fehler: werfen. */
  reservieren(z: Omit<WaZeile, "id" | "created_at">): Promise<string | null>;
  /** Reservierung wieder entfernen (nur bei Schlüssel-/Rechtefehlern: der Lead soll nicht verbraucht sein). */
  freigeben(id: string): Promise<void>;
  aendern(id: string, patch: Partial<WaZeile>): Promise<void>;
  timeline(contactId: string, text: string): Promise<void>;
  sperren(nummer: string, grund: string): Promise<void>;
  /** Kontakt-IDs, deren Telefon zu dieser Nummer passt. */
  kontakteZuNummer(nummer: string): Promise<string[]>;
};

export type LaufSpeicher = { wa: WhatsappSpeicher; calendly: CalendlySpeicher };

// ---------------------------------------------------------------------
// Lauf
// ---------------------------------------------------------------------

export type WaLaufErgebnis = {
  aktiv: boolean;
  /** Betriebsart dieses Laufs. */
  kanal: Kanal;
  calendly: CalendlyErgebnis | null;
  geprueft: number;
  gesendetLink: number;
  gesendetDanke: number;
  smsErsatz: number;
  /** Betriebsart sms: gesendete Termin-SMS bzw. Dank-SMS. */
  smsLink: number;
  smsDanke: number;
  uebersprungen: number;
  zugestellt: number;
  fehler: string[];
  /** Hinweise ohne Fehler (z. B. unbekannter Wert in LEAD_WHATSAPP_KANAL). */
  hinweise: string[];
};

const ARTNAME: Record<Art, string> = { termin_link: "Terminlink", termin_danke: "Terminbestätigung" };

function anhaengen(alt: string | null, neu: string): string {
  return (alt ? `${alt}; ${neu}` : neu).slice(0, 500);
}

type Kontext = {
  sp: WhatsappSpeicher;
  c: WaConfig;
  jetzt: Date;
  erg: WaLaufErgebnis;
  sendungen: number;
  /** Schlüssel-/Rechtefehler in diesem Lauf: keine weiteren WhatsApp versuchen. */
  waGestoppt: boolean;
  /** Betriebsart sms: Fehlen der Termin-URL nur einmal je Lauf melden. */
  terminUrlGemeldet: boolean;
};

/** SMS-Ersatz für eine gescheiterte WhatsApp (Zeile kanal whatsapp, status fehlgeschlagen). */
async function ersatzSms(k: Kontext, z: WaZeile, kontakt: WaKontakt | undefined, gesperrt: boolean) {
  const fertig = (zusatz: string) => k.sp.aendern(z.id, { erledigt: true, grund: anhaengen(z.grund, zusatz) });
  if (!k.c.smsErsatz) return fertig("kein SMS-Ersatz (abgeschaltet)");
  // Rechtliche Schranke gilt auch hier, unabhängig davon, wie die Zeile entstand.
  if (!kontakt || !kontakt.meta_formular_id || !k.c.formulare.has(kontakt.meta_formular_id)) {
    return fertig("kein SMS-Ersatz (Formular nicht freigegeben)");
  }
  const nummer = normalisiereTelefon(z.empfaenger ?? kontakt.telefon);
  if (!nummer) return fertig("kein SMS-Ersatz (keine gültige Nummer)");
  if (gesperrt) return fertig("kein SMS-Ersatz (Nummer gesperrt)");
  const text = smsText(z.art, z.parameter ?? [anrede(kontakt.vorname)], k.c.terminUrl, z.meta_lead_id, kontakt.leadquelle);
  if (!text) return fertig("kein SMS-Ersatz (LEAD_WHATSAPP_TERMIN_URL fehlt)");
  // Weg B nur im Versandfenster; sonst bleibt die Zeile offen bis morgens.
  if (z.art === "termin_link" && !imFenster(k.jetzt, k.c.von, k.c.bis)) return;
  if (k.sendungen >= MAX_SENDUNGEN) return;

  const id = await k.sp.reservieren({
    contact_id: z.contact_id,
    meta_lead_id: z.meta_lead_id,
    art: z.art,
    kanal: "sms",
    empfaenger: nummer,
    vorlage: null,
    parameter: z.parameter,
    msg_id: null,
    status: "reserviert",
    grund: null,
    anbieter_status: null,
    erledigt: false,
  });
  if (!id) return fertig("SMS-Ersatz schon vorhanden");
  k.sendungen++;
  const r = await sevenSenden(nummer, text);
  await k.sp.aendern(id, {
    status: r.fehler ? "fehlgeschlagen" : "gesendet",
    msg_id: r.msgId,
    grund: r.fehler ? r.fehler.slice(0, 300) : null,
    erledigt: true,
  });
  if (r.fehler) {
    console.error("[lead-whatsapp] SMS-Ersatz fehlgeschlagen:", r.fehler, `Lead ${z.meta_lead_id}`);
    k.erg.fehler.push(`${z.meta_lead_id}: SMS-Ersatz ${r.fehler}`);
    return fertig("SMS-Ersatz fehlgeschlagen");
  }
  k.erg.smsErsatz++;
  if (z.contact_id) {
    await k.sp.timeline(z.contact_id, `WhatsApp nicht zugestellt, automatische SMS gesendet: ${ARTNAME[z.art]}`);
  }
  return fertig("SMS-Ersatz gesendet");
}

async function senden(
  k: Kontext,
  kontakt: WaKontakt,
  art: Art,
  nummer: string,
  buchung: WaBuchung | null,
) {
  const parameter =
    art === "termin_danke" && buchung
      ? [anrede(kontakt.vorname), tagLang(new Date(buchung.start_time)), uhrzeit(new Date(buchung.start_time))]
      : [anrede(kontakt.vorname)];
  const vorlage = art === "termin_link" ? k.c.vorlageLink : k.c.vorlageDanke;
  const id = await k.sp.reservieren({
    contact_id: kontakt.id,
    meta_lead_id: kontakt.meta_lead_id,
    art,
    kanal: "whatsapp",
    empfaenger: nummer,
    vorlage,
    parameter,
    msg_id: null,
    status: "reserviert",
    grund: null,
    anbieter_status: null,
    erledigt: false,
  });
  // Ein paralleler Lauf hat diese Nachricht schon übernommen.
  if (!id) return;
  k.sendungen++;
  const r = await sevenWhatsapp(waPayload(k.c, art, nummer, kontakt.meta_lead_id, parameter));
  if (r.ok) {
    // Ohne ID lässt sich die Zustellung nicht prüfen: dann gleich als erledigt führen.
    await k.sp.aendern(id, { status: "gesendet", msg_id: r.msgId, erledigt: !r.msgId });
    if (art === "termin_link") k.erg.gesendetLink++;
    else k.erg.gesendetDanke++;
    await k.sp.timeline(kontakt.id, `Automatische WhatsApp gesendet: ${ARTNAME[art]}`);
    return;
  }
  if (r.rechte) {
    // Einrichtung kaputt (Schlüssel/Recht „waba“): Der Lead ist nicht schuld. Reservierung
    // entfernen, damit der nächste Lauf es erneut versucht (die Altersgrenze begrenzt das),
    // und in diesem Lauf niemanden mehr anschreiben. Keine SMS: die löst das Problem nicht.
    await k.sp.freigeben(id);
    k.waGestoppt = true;
    console.error("[lead-whatsapp] seven lehnt den Schlüssel ab, WhatsApp für diesen Lauf gestoppt:", r.fehler);
    k.erg.fehler.push(`WhatsApp gestoppt (Schlüssel/Rechte bei seven): ${r.fehler}`);
    return;
  }
  console.error("[lead-whatsapp] WhatsApp abgelehnt:", r.fehler, `Lead ${kontakt.meta_lead_id}`);
  k.erg.fehler.push(`${kontakt.meta_lead_id}: WhatsApp ${r.fehler}`);
  const zeile: WaZeile = {
    id,
    contact_id: kontakt.id,
    meta_lead_id: kontakt.meta_lead_id,
    art,
    kanal: "whatsapp",
    empfaenger: nummer,
    vorlage,
    parameter,
    msg_id: null,
    status: "fehlgeschlagen",
    grund: r.fehler,
    anbieter_status: null,
    erledigt: false,
    created_at: k.jetzt.toISOString(),
  };
  await k.sp.aendern(id, { status: "fehlgeschlagen", grund: r.fehler, erledigt: false });
  await ersatzSms(k, zeile, kontakt, false);
}

/**
 * Betriebsart sms: dieselbe Nachricht direkt als SMS (kein WhatsApp-Versuch). Erst reservieren
 * (kanal sms), dann senden. Sofortige Ablehnung: fehlgeschlagen, kein zweiter Versuch.
 * Schlüssel-/Rechtefehler: Reservierung freigeben, Lauf stoppen (wie bei WhatsApp).
 */
async function sendenSms(
  k: Kontext,
  kontakt: WaKontakt,
  art: Art,
  nummer: string,
  buchung: WaBuchung | null,
) {
  const parameter =
    art === "termin_danke" && buchung
      ? [anredeSms(kontakt.vorname), tagLang(new Date(buchung.start_time)), uhrzeit(new Date(buchung.start_time))]
      : [anredeSms(kontakt.vorname)];
  const text = smsText(art, parameter, k.c.terminUrl, kontakt.meta_lead_id, kontakt.leadquelle);
  if (!text) {
    // Ohne Termin-URL keine Termin-SMS. Keine Reservierung: der Lead bleibt für später offen.
    if (!k.terminUrlGemeldet) {
      k.terminUrlGemeldet = true;
      k.erg.fehler.push("LEAD_WHATSAPP_TERMIN_URL fehlt: Termin-SMS nicht gesendet (Dank-SMS gehen weiter).");
    }
    return;
  }
  const id = await k.sp.reservieren({
    contact_id: kontakt.id,
    meta_lead_id: kontakt.meta_lead_id,
    art,
    kanal: "sms",
    empfaenger: nummer,
    vorlage: null,
    parameter,
    msg_id: null,
    status: "reserviert",
    grund: null,
    anbieter_status: null,
    erledigt: false,
  });
  if (!id) return;
  k.sendungen++;
  const r = await sevenSenden(nummer, text);
  if (r.fehler && r.rechte) {
    await k.sp.freigeben(id);
    k.waGestoppt = true;
    console.error("[lead-whatsapp] seven lehnt den Schlüssel ab, SMS für diesen Lauf gestoppt:", r.fehler);
    k.erg.fehler.push(`SMS gestoppt (Schlüssel/Rechte bei seven): ${r.fehler}`);
    return;
  }
  if (r.fehler) {
    console.error("[lead-whatsapp] SMS abgelehnt:", r.fehler, `Lead ${kontakt.meta_lead_id}`);
    k.erg.fehler.push(`${kontakt.meta_lead_id}: SMS ${r.fehler}`);
    await k.sp.aendern(id, { status: "fehlgeschlagen", grund: r.fehler.slice(0, 300), erledigt: true });
    return;
  }
  // Ohne ID lässt sich die Zustellung nicht prüfen: dann gleich als erledigt führen.
  await k.sp.aendern(id, { status: "gesendet", msg_id: r.msgId, erledigt: !r.msgId });
  if (art === "termin_link") k.erg.smsLink++;
  else k.erg.smsDanke++;
  await k.sp.timeline(kontakt.id, `Automatische SMS gesendet: ${ARTNAME[art]}`);
}

/** Zustellung prüfen, hängende Reservierungen schließen, ausstehenden SMS-Ersatz senden. */
async function nachfassen(k: Kontext) {
  const offen = await k.sp.offeneZeilen(new Date(k.jetzt.getTime() - 2 * ERSATZ_STUNDEN * 3600_000).toISOString());
  if (offen.length === 0) return;
  const kontakte = new Map(
    (await k.sp.kontakte([...new Set(offen.map((z) => z.contact_id).filter((x): x is string => !!x))])).map((x) => [x.id, x]),
  );
  const nummern = offen.map((z) => normalisiereTelefon(z.empfaenger)).filter((x): x is string => !!x);
  const gesperrt = await k.sp.gesperrt([...new Set(nummern)]);
  let pruefungen = 0;

  // Betriebsart sms: offene SMS mit ID (gesendet, erledigt = false). SMS-Ersatz-Zeilen sind
  // immer gleich erledigt und tauchen hier nicht auf.
  const smsOffen = offen.filter(
    (z) => z.kanal === "sms" && z.status === "gesendet" && z.msg_id &&
      k.jetzt.getTime() - new Date(z.created_at).getTime() <= PRUEFEN_STUNDEN * 3600_000,
  );
  const smsStatus = smsOffen.length ? await sevenStatus(smsOffen.map((z) => z.msg_id!)) : new Map<string, string>();

  for (const z of offen) {
    const alterMin = (k.jetzt.getTime() - new Date(z.created_at).getTime()) / 60_000;
    if (z.kanal === "sms" && z.status === "gesendet") {
      if (!z.msg_id || alterMin > PRUEFEN_STUNDEN * 60) {
        await k.sp.aendern(z.id, { erledigt: true });
        continue;
      }
      // null = Status nicht abfragbar (Recht „status“ fehlt?): nichts ändern.
      const st = smsStatus?.get(z.msg_id);
      if (st === "DELIVERED") {
        await k.sp.aendern(z.id, { status: "zugestellt", anbieter_status: st, erledigt: true });
        k.erg.zugestellt++;
      } else if (st && ENDGUELTIG_GESCHEITERT.has(st)) {
        // Nur vermerken, nichts nachsenden (keine Doppel-SMS an Leads).
        await k.sp.aendern(z.id, { status: "fehlgeschlagen", anbieter_status: st, grund: anhaengen(z.grund, `nicht zugestellt (${st})`), erledigt: true });
      } else if (st && st !== z.anbieter_status) {
        await k.sp.aendern(z.id, { anbieter_status: st });
      }
      continue;
    }
    if (z.kanal !== "whatsapp") {
      // SMS-Zeilen werden nicht nachverfolgt; offen nur, wenn der Lauf mittendrin abbrach.
      if (alterMin >= RESERVIERUNG_HAENGT_MIN) {
        await k.sp.aendern(z.id, {
          erledigt: true,
          ...(z.status === "reserviert" ? { status: "fehlgeschlagen" as const, grund: "Versand abgebrochen, Ergebnis unklar" } : {}),
        });
      }
      continue;
    }
    if (z.status === "reserviert") {
      // Lauf brach zwischen Reservieren und Ergebnis ab. Nicht neu senden: vielleicht ging sie raus.
      if (alterMin >= RESERVIERUNG_HAENGT_MIN) {
        await k.sp.aendern(z.id, { status: "fehlgeschlagen", grund: "Versand abgebrochen, Ergebnis unklar (nicht erneut gesendet)", erledigt: true });
      }
      continue;
    }
    if (z.status === "fehlgeschlagen") {
      if (alterMin > ERSATZ_STUNDEN * 60) {
        await k.sp.aendern(z.id, { erledigt: true, grund: anhaengen(z.grund, "SMS-Ersatz verfallen") });
        continue;
      }
      const nummer = normalisiereTelefon(z.empfaenger);
      await ersatzSms(k, z, z.contact_id ? kontakte.get(z.contact_id) : undefined, !!nummer && gesperrt.has(nummer));
      continue;
    }
    if (z.status === "gesendet") {
      if (!z.msg_id || alterMin > PRUEFEN_STUNDEN * 60) {
        await k.sp.aendern(z.id, { erledigt: true });
        continue;
      }
      if (pruefungen >= MAX_PRUEFUNGEN) continue;
      pruefungen++;
      const json = await sevenJournal(z.msg_id);
      if (json == null) continue;
      const { ergebnis, roh } = dlrAuswerten(json, z.msg_id);
      if (ergebnis === "zugestellt") {
        await k.sp.aendern(z.id, { status: "zugestellt", anbieter_status: roh, erledigt: true });
        k.erg.zugestellt++;
      } else if (ergebnis === "fehlgeschlagen") {
        const neu: WaZeile = { ...z, status: "fehlgeschlagen", anbieter_status: roh, grund: anhaengen(z.grund, `nicht zugestellt (${roh})`) };
        await k.sp.aendern(z.id, { status: "fehlgeschlagen", anbieter_status: roh, grund: neu.grund });
        const nummer = normalisiereTelefon(z.empfaenger);
        await ersatzSms(k, neu, z.contact_id ? kontakte.get(z.contact_id) : undefined, !!nummer && gesperrt.has(nummer));
      } else if (roh && roh !== z.anbieter_status) {
        await k.sp.aendern(z.id, { anbieter_status: roh });
      }
      continue;
    }
    // zugestellt / uebersprungen mit erledigt = false: aufräumen.
    await k.sp.aendern(z.id, { erledigt: true });
  }
}

/**
 * Lohnt ein Sofort-Anstoß direkt nach dem Webhook-Import? Nur wenn die Automatik an ist und der
 * Lead die Wartezeit schon erreicht hat (bei LEAD_WHATSAPP_WARTEN_MIN=0 immer). Sonst bliebe der
 * Anstoß ohnehin bei „warten“ hängen; dann übernimmt der 5-Minuten-Abgleich wie bisher.
 */
export function sofortAnstossSinnvoll(
  leadCreatedAt: string | undefined,
  jetzt = new Date(),
  c: WaConfig = waConfig(),
): boolean {
  if (!c.aktiv || c.formulare.size === 0) return false;
  if (c.wartenMin === 0) return true;
  const t = leadCreatedAt ? new Date(leadCreatedAt).getTime() : NaN;
  return Number.isFinite(t) && (jetzt.getTime() - t) / 60_000 >= c.wartenMin;
}

/**
 * Gezielter Durchgang für genau einen frisch importierten Lead (aus dem Meta-Webhook).
 * Gleiche Entscheidung und Schranken wie der Abgleich; Calendly wird dabei NICHT abgefragt
 * (ein Lead kann Sekunden nach dem Eintrag noch nicht gebucht haben, gespeicherte Buchungen
 * zählen trotzdem), Zustellprüfung und Aufräumen bleiben beim 5-Minuten-Abgleich. Laufen
 * Anstoß und Abgleich gleichzeitig, verhindert die Reservierung (Lead/Art/Kanal eindeutig)
 * einen Doppelversand: der zweite bekommt den Konflikt und sendet nicht.
 */
export function leadWhatsappSofort(metaLeadId: string, speicher?: LaufSpeicher, jetzt = new Date()) {
  return leadWhatsappLauf(speicher, jetzt, { metaLeadId });
}

/**
 * Ein Durchgang (aus /api/meta/sync, alle 5 Min.). Ohne Speicher: Supabase (Service-Role).
 * Mit `nur` nur für diesen einen Lead (siehe leadWhatsappSofort).
 */
export async function leadWhatsappLauf(
  speicher?: LaufSpeicher,
  jetzt = new Date(),
  nur?: { metaLeadId: string },
): Promise<WaLaufErgebnis> {
  const c = waConfig();
  const erg: WaLaufErgebnis = {
    aktiv: c.aktiv,
    kanal: c.kanal,
    calendly: null,
    geprueft: 0,
    gesendetLink: 0,
    gesendetDanke: 0,
    smsErsatz: 0,
    smsLink: 0,
    smsDanke: 0,
    uebersprungen: 0,
    zugestellt: 0,
    fehler: [],
    hinweise: c.kanalWarnung ? [c.kanalWarnung] : [],
  };
  let sp: LaufSpeicher;
  try {
    sp = speicher ?? (await supabaseLaufSpeicher());
  } catch (e) {
    erg.fehler.push((e as Error).message);
    return erg;
  }

  // Calendly läuft auch ohne WhatsApp: Buchungen landen beim Berater. Nicht im Sofort-Anstoß.
  try {
    if (!nur) erg.calendly = await calendlyAbgleich(sp.calendly, jetzt);
  } catch (e) {
    erg.calendly = {
      zustand: "fehler",
      termine: 0,
      neu: 0,
      zugeordnet: 0,
      ohneLeadGemeldet: 0,
      abgesagt: 0,
      geloescht: 0,
      hinweis: null,
      fehler: (e as Error).message,
    };
  }

  if (!c.aktiv || c.formulare.size === 0) return erg;
  // Betriebsart sms braucht nur den Schlüssel (kein Absender, kein Recht „waba“).
  if (!process.env.SEVEN_API_KEY || (c.kanal === "whatsapp" && !c.from)) {
    erg.fehler.push("LEAD_WHATSAPP_AKTIV=1, aber SEVEN_API_KEY oder LEAD_WHATSAPP_FROM fehlt.");
    return erg;
  }

  const k: Kontext = { sp: sp.wa, c, jetzt, erg, sendungen: 0, waGestoppt: false, terminUrlGemeldet: false };
  const sende = c.kanal === "sms" ? sendenSms : senden;
  try {
    if (!nur) await nachfassen(k);
  } catch (e) {
    erg.fehler.push(`Nachfassen: ${(e as Error).message}`);
  }

  try {
    const seit = new Date(jetzt.getTime() - (c.maxAlterStd * 3600_000 + BUCHUNG_NACH_LEAD_TAGE * 86400_000)).toISOString();
    const kandidaten = (await sp.wa.kandidaten(seit, [...c.formulare])).filter(
      (x) => !nur || x.meta_lead_id === nur.metaLeadId,
    );
    if (kandidaten.length === 0) return erg;
    const zeilen = await sp.wa.zeilen(kandidaten.map((x) => x.meta_lead_id));
    const proLead = new Map<string, WaZeile[]>();
    for (const z of zeilen) proLead.set(z.meta_lead_id, [...(proLead.get(z.meta_lead_id) ?? []), z]);
    const buchungen = await sp.wa.buchungen(kandidaten.map((x) => x.id));
    const nummern = kandidaten.map((x) => normalisiereTelefon(x.telefon)).filter((x): x is string => !!x);
    const gesperrt = await sp.wa.gesperrt([...new Set(nummern)]);
    // Sofort-Anstoß: Calendly nicht abgefragt; mit Token „ok“ (nur gespeicherte Buchungen), sonst „aus“.
    const zustand: CalendlyZustand = nur
      ? process.env.CALENDLY_TOKEN
        ? "ok"
        : "aus"
      : (erg.calendly?.zustand ?? "fehler");

    for (const kontakt of [...kandidaten].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
      if (k.sendungen >= MAX_SENDUNGEN || k.waGestoppt) break;
      const vorhanden = proLead.get(kontakt.meta_lead_id) ?? [];
      if (vorhanden.some((z) => z.art === "termin_link") && vorhanden.some((z) => z.art === "termin_danke")) continue;
      erg.geprueft++;
      // Die jüngste gültige Buchung des Leads.
      const buchung =
        buchungen
          .filter((b) => b.contact_id === kontakt.id && buchungGilt(b, kontakt.created_at, jetzt))
          .sort((a, b) => (b.gebucht_at ?? "").localeCompare(a.gebucht_at ?? ""))[0] ?? null;
      const nummer = normalisiereTelefon(kontakt.telefon);
      const d = entscheide({
        lead: kontakt,
        buchung,
        calendlyZustand: zustand,
        schonGesendet: vorhanden.map((z) => ({ art: z.art, status: z.status })),
        gesperrt: !!nummer && gesperrt.has(nummer),
        jetzt,
        config: c,
      });
      try {
        if (d.aktion === "link" && nummer) await sende(k, kontakt, "termin_link", nummer, null);
        else if (d.aktion === "danke" && nummer) await sende(k, kontakt, "termin_danke", nummer, buchung);
        else if (d.ueberspringen?.length) {
          for (const art of d.ueberspringen) {
            const id = await sp.wa.reservieren({
              contact_id: kontakt.id,
              meta_lead_id: kontakt.meta_lead_id,
              art,
              kanal: c.kanal,
              empfaenger: nummer,
              vorlage: null,
              parameter: null,
              msg_id: null,
              status: "uebersprungen",
              grund: d.grund,
              anbieter_status: null,
              erledigt: true,
            });
            if (id) erg.uebersprungen++;
          }
        }
      } catch (e) {
        erg.fehler.push(`${kontakt.meta_lead_id}: ${(e as Error).message}`);
      }
    }
  } catch (e) {
    erg.fehler.push((e as Error).message);
  }
  return erg;
}

// ---------------------------------------------------------------------
// Eingang: STOPP per WhatsApp (seven-Webhook „wa_mo“)
// Die Texte weisen nicht mehr auf STOPP hin; die Sperre gilt trotzdem weiter für jeden,
// der von sich aus STOPP (oder STOP, ABMELDEN, ABBESTELLEN) schreibt.
// ---------------------------------------------------------------------

const STOPP_WOERTER = new Set(["STOPP", "STOP", "ABMELDEN", "ABBESTELLEN"]);

export function istStopp(text: unknown): boolean {
  if (typeof text !== "string") return false;
  const t = text.trim().replace(/[\s.!?,;:]+$/u, "").toUpperCase();
  return STOPP_WOERTER.has(t);
}

/** Zeitkonstanter Vergleich (über Hashes, damit auch die Länge nichts verrät). */
export function geheimnisPasst(ist: string | null | undefined, soll: string | undefined): boolean {
  if (!soll || !ist) return false;
  const a = createHash("sha256").update(ist).digest();
  const b = createHash("sha256").update(soll).digest();
  return timingSafeEqual(a, b);
}

/**
 * Rohen Webhook-Inhalt lesen: zuerst JSON; sonst ein normales Formular
 * (application/x-www-form-urlencoded). Für das Formular ist seven nicht
 * dokumentiert, darum tolerant: webhook_event, data[sender] oder sender,
 * data[text] oder text, oder ein Feld data mit JSON darin.
 */
export function eingangLesen(roh: string): unknown {
  const text = roh.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // kein JSON: als Formular weiter
  }
  const f = new URLSearchParams(text);
  let data: Record<string, unknown> = {};
  const dataFeld = f.get("data");
  if (dataFeld) {
    try {
      const d = JSON.parse(dataFeld);
      if (d && typeof d === "object") data = d as Record<string, unknown>;
    } catch {
      // kein JSON im Feld data
    }
  }
  const sender = f.get("data[sender]") ?? f.get("sender") ?? data.sender;
  const nachricht = f.get("data[text]") ?? f.get("text") ?? data.text;
  return { webhook_event: f.get("webhook_event"), data: { sender, text: nachricht } };
}

export async function whatsappEingang(
  schluessel: string | null,
  body: unknown,
  speicher?: WhatsappSpeicher,
): Promise<{ status: 200 | 403; gesperrt: boolean }> {
  if (!geheimnisPasst(schluessel, process.env.SEVEN_WEBHOOK_SECRET)) return { status: 403, gesperrt: false };
  const b = (body && typeof body === "object" ? body : {}) as { webhook_event?: unknown; data?: { sender?: unknown; text?: unknown } };
  if (b.webhook_event !== "wa_mo" || !istStopp(b.data?.text)) return { status: 200, gesperrt: false };
  const roh = typeof b.data?.sender === "string" || typeof b.data?.sender === "number" ? String(b.data.sender) : "";
  // seven liefert die Nummer ohne „+“.
  const nummer = normalisiereTelefon(roh.startsWith("+") || roh.startsWith("0") ? roh : `+${roh}`);
  if (!nummer) return { status: 200, gesperrt: false };
  try {
    const sp = speicher ?? (await supabaseLaufSpeicher()).wa;
    await sp.sperren(nummer, "STOPP per WhatsApp");
    for (const id of await sp.kontakteZuNummer(nummer)) {
      await sp.timeline(id, "Hat per WhatsApp STOPP geschrieben: keine automatischen Nachrichten mehr.");
    }
  } catch (e) {
    console.error("[lead-whatsapp] STOPP speichern fehlgeschlagen:", (e as Error).message);
    return { status: 200, gesperrt: false };
  }
  return { status: 200, gesperrt: true };
}

// ---------------------------------------------------------------------
// Supabase-Speicher
// ---------------------------------------------------------------------

async function supabaseLaufSpeicher(): Promise<LaufSpeicher> {
  // Dynamisch, damit die Tests (eigene Speicher) ohne Datenbank-Zugang laufen.
  const { createAdminClient } = await import("./supabase/admin");
  const admin = createAdminClient() as unknown as SupabaseClient;
  return { wa: whatsappSupabaseSpeicher(admin), calendly: calendlySupabaseSpeicher(admin) };
}

export function whatsappSupabaseSpeicher(admin: SupabaseClient): WhatsappSpeicher {
  // Neue Tabellen stehen (noch) nicht in den generierten Typen: untypisiert ansprechen.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = admin as SupabaseClient<any>;
  const t = () => db.from("meta_lead_whatsapp");
  const KONTAKT = "id,meta_lead_id,meta_formular_id,vorname,telefon,created_at,leadquelle";
  return {
    async kandidaten(seitIso, formularIds) {
      if (formularIds.length === 0) return [];
      const { data, error } = await db
        .from("contacts")
        .select(KONTAKT)
        .not("meta_lead_id", "is", null)
        .in("meta_formular_id", formularIds)
        .gte("created_at", seitIso)
        .order("created_at")
        .limit(1000);
      if (error) throw new Error(`Kontakte nicht lesbar: ${error.message}`);
      return (data ?? []) as WaKontakt[];
    },
    async kontakte(ids) {
      if (ids.length === 0) return [];
      const { data, error } = await db.from("contacts").select(KONTAKT).in("id", ids);
      if (error) throw new Error(`Kontakte nicht lesbar: ${error.message}`);
      return (data ?? []) as WaKontakt[];
    },
    async zeilen(ids) {
      if (ids.length === 0) return [];
      const { data, error } = await t().select("*").in("meta_lead_id", ids);
      if (error) throw new Error(`WhatsApp-Zeilen nicht lesbar: ${error.message}`);
      return (data ?? []) as WaZeile[];
    },
    async offeneZeilen(seitIso) {
      const { data, error } = await t().select("*").eq("erledigt", false).gte("created_at", seitIso).order("created_at");
      if (error) throw new Error(`WhatsApp-Zeilen nicht lesbar: ${error.message}`);
      return (data ?? []) as WaZeile[];
    },
    async buchungen(contactIds) {
      if (contactIds.length === 0) return [];
      const { data, error } = await db
        .from("calendly_buchungen")
        .select("contact_id,start_time,gebucht_at,status")
        .in("contact_id", contactIds);
      if (error) throw new Error(`Calendly-Buchungen nicht lesbar: ${error.message}`);
      return (data ?? []) as WaBuchung[];
    },
    async gesperrt(nummern) {
      if (nummern.length === 0) return new Set();
      const { data, error } = await db.from("whatsapp_sperre").select("telefon").in("telefon", nummern);
      // Sperrliste nicht lesbar: lieber niemandem schreiben als einem Gesperrten.
      if (error) throw new Error(`Sperrliste nicht lesbar: ${error.message}`);
      return new Set((data ?? []).map((r: { telefon: string }) => r.telefon));
    },
    async reservieren(z) {
      const { data, error } = await t().insert(z).select("id").single();
      if (error) {
        if (error.code === "23505") return null; // gibt es schon (eindeutig je Lead/Art/Kanal)
        throw new Error(`Reservierung fehlgeschlagen: ${error.message}`);
      }
      return (data as { id: string }).id;
    },
    async freigeben(id) {
      // Nur eine noch reservierte Zeile; Gesendetes bleibt immer stehen.
      const { error } = await t().delete().eq("id", id).eq("status", "reserviert");
      if (error) console.error("[lead-whatsapp] Reservierung freigeben fehlgeschlagen:", error.message);
    },
    async aendern(id, patch) {
      const { error } = await t().update({ ...patch, geprueft_at: new Date().toISOString() }).eq("id", id);
      if (error) console.error("[lead-whatsapp] Zeile ändern fehlgeschlagen:", error.message);
    },
    async timeline(contactId, text) {
      const { error } = await db.from("contact_activities").insert({ contact_id: contactId, typ: "system", text, created_by: null });
      if (error) console.error("[lead-whatsapp] Timeline-Eintrag fehlgeschlagen:", error.message);
    },
    async sperren(nummer, grund) {
      const { error } = await db.from("whatsapp_sperre").upsert({ telefon: nummer, grund }, { onConflict: "telefon", ignoreDuplicates: true });
      if (error) throw new Error(`Sperre speichern fehlgeschlagen: ${error.message}`);
    },
    async kontakteZuNummer(nummer) {
      // Im CRM stehen Nummern so, wie Meta sie liefert („+49…“) oder von Hand („0157…“).
      const ohnePlus = nummer.slice(1);
      const varianten = [nummer, ohnePlus, `00${ohnePlus}`];
      if (ohnePlus.startsWith("49")) varianten.push(`0${ohnePlus.slice(2)}`);
      const { data, error } = await db.from("contacts").select("id").in("telefon", varianten).limit(10);
      if (error) throw new Error(`Kontakte nicht lesbar: ${error.message}`);
      return (data ?? []).map((r: { id: string }) => r.id);
    },
  };
}
