/**
 * Meta-Leads (Facebook/Instagram Sofortformulare) → Kontakte im CRM.
 *
 * Zwei Wege führen hierher, beide landen in importLead():
 *  1. Webhook (/api/meta/webhook): Meta meldet sofort „neuer Lead <id>".
 *  2. Abgleich (/api/meta/sync, alle 5 Min. per Netlify-Zeitplan): holt
 *     alle Leads der letzten Stunden direkt von der Seite. Fängt alles ab,
 *     was der Webhook verpasst (Ausfall, App noch im Entwicklungsmodus …).
 * Doppelte Anlage ist ausgeschlossen: contacts.meta_lead_id ist UNIQUE.
 *
 * Konfiguration (Netlify-Umgebungsvariablen, nie im Code):
 *  META_PAGE_ID            ID der Facebook-Seite, unter der die Anzeigen laufen
 *  META_PAGE_ACCESS_TOKEN  dauerhafter Seiten-Token mit leads_retrieval
 *  META_APP_SECRET         prüft die Signatur der Webhook-Aufrufe
 *  META_VERIFY_TOKEN       frei gewählt, bestätigt den Webhook bei Meta
 *  META_SYNC_SECRET        frei gewählt, schützt /api/meta/sync
 *  META_LEAD_BERATER_ID    Profil-ID, der neue Leads zugewiesen werden
 *  META_LEAD_INTERESSE     optional: "vv", "immobilien" oder "vv,immobilien"
 *  META_LEAD_MAIL_TO       optional: Empfänger der Mail (sonst Login-Mail des Beraters)
 *  RESEND_API_KEY          optional: ohne Schlüssel nur In-App-Benachrichtigung
 *  META_LEAD_MAIL_FROM     optional: Absender (Standard crm@estera.immobilien)
 *  SEVEN_API_KEY           optional: SMS über seven.io; ohne Schlüssel keine SMS
 *                          (Rechte „sms“ und „status“, siehe src/lib/lead-sms.ts)
 *  META_LEAD_SMS_TO        optional: Handynummer(n) für die SMS, mit Komma getrennt
 *  META_LEAD_SMS_FROM      optional: Absendername der SMS (max. 11 Zeichen, Standard ADVIS)
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database";
import { createAdminClient } from "@/lib/supabase/admin";
import { sendeLeadSms, smsNachfassen, supabaseSpeicher } from "@/lib/lead-sms";
import { mitSpaltenErsatz } from "@/lib/db-fehler";

type Admin = SupabaseClient<Database>;
type Bereich = Database["public"]["Enums"]["bereich_enum"];

// META_GRAPH_BASE nur für lokale Tests gegen eine Attrappe.
const GRAPH = `${process.env.META_GRAPH_BASE || "https://graph.facebook.com"}/${process.env.META_GRAPH_VERSION || "v27.0"}`;

// ---------------------------------------------------------------------
// Graph-API
// ---------------------------------------------------------------------

export class MetaApiError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

async function graph<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  const token = process.env.META_PAGE_ACCESS_TOKEN;
  if (!token) throw new MetaApiError("META_PAGE_ACCESS_TOKEN fehlt.", 0);
  const qs = new URLSearchParams({ ...params, access_token: token });
  const res = await fetch(`${GRAPH}/${path}?${qs}`, { cache: "no-store" });
  const json = (await res.json().catch(() => ({}))) as {
    error?: { message?: string; code?: number };
  } & T;
  if (!res.ok || json.error) {
    // Token nie in Fehlermeldungen/Logs übernehmen — nur Metas Text.
    throw new MetaApiError(
      `Meta ${res.status}: ${json.error?.message ?? "unbekannter Fehler"}`,
      res.status,
    );
  }
  return json;
}

export type MetaLead = {
  id: string;
  created_time: string;
  field_data?: { name: string; values: string[] }[];
  ad_id?: string;
  ad_name?: string;
  adset_name?: string;
  campaign_name?: string;
  form_id?: string;
  platform?: string;
  is_organic?: boolean;
};

const LEAD_FIELDS_VOLL =
  "id,created_time,field_data,ad_id,ad_name,adset_name,campaign_name,form_id,platform,is_organic";
// Ohne Kampagnen-/Anzeigennamen: die brauchen Leserechte am Werbekonto.
// Fehlen die, liefert Meta lieber die Lead-Daten ohne Namen als gar nichts.
const LEAD_FIELDS_BASIS = "id,created_time,field_data,ad_id,form_id,platform,is_organic";

let ohneWerbekonto = false;

async function graphLeadFields<T>(path: string, params: Record<string, string>): Promise<T> {
  if (!ohneWerbekonto) {
    try {
      return await graph<T>(path, { ...params, fields: LEAD_FIELDS_VOLL });
    } catch (e) {
      if (!(e instanceof MetaApiError) || e.status === 0) throw e;
      ohneWerbekonto = true;
      console.warn("[meta-leads] Kampagnennamen nicht lesbar, weiter ohne:", e.message);
    }
  }
  return graph<T>(path, { ...params, fields: LEAD_FIELDS_BASIS });
}

export function fetchLead(leadId: string): Promise<MetaLead> {
  return graphLeadFields<MetaLead>(encodeURIComponent(leadId), {});
}

/**
 * Formular-Infos je Formular-ID (einmal je Lauf): Name plus Fragen-Wortlaut
 * und Auswahl-Antworten. Meta liefert in den Leads nur die internen Kürzel
 * (Feld „wie_viel_…“, Antwort „b“) — übersetzt wird hier.
 */
export type FormularInfo = {
  name: string | null;
  fragen: Map<string, { label: string; optionen: Map<string, string> }>;
};
type MetaFrage = { key?: string; label?: string; options?: { key?: string; value?: string }[] };

const formulare = new Map<string, FormularInfo>();
async function formularInfo(formId: string | undefined): Promise<FormularInfo> {
  const leer: FormularInfo = { name: null, fragen: new Map() };
  if (!formId) return leer;
  if (formulare.has(formId)) return formulare.get(formId)!;
  try {
    const f = await graph<{ name?: string; questions?: MetaFrage[] }>(
      encodeURIComponent(formId),
      { fields: "name,questions" },
    );
    const fragen: FormularInfo["fragen"] = new Map();
    for (const q of f.questions ?? []) {
      if (!q.key) continue;
      fragen.set(q.key, {
        label: q.label ?? "",
        optionen: new Map(
          (q.options ?? [])
            .filter((o) => o.key && o.value)
            .map((o) => [o.key!, o.value!]),
        ),
      });
    }
    formulare.set(formId, { name: f.name ?? null, fragen });
  } catch {
    formulare.set(formId, leer);
  }
  return formulare.get(formId)!;
}

// ---------------------------------------------------------------------
// Formularfelder → Kontakt
// ---------------------------------------------------------------------

/** Metas Standard-Feldnamen; alles andere sind eigene Fragen des Formulars. */
const STANDARD = new Set([
  "full_name", "first_name", "last_name", "email", "phone_number", "phone",
]);

export type Geparst = {
  vorname: string;
  nachname: string;
  email: string | null;
  telefon: string | null;
  /** feld = Metas Feldname der Frage (z. B. „betrag“), dient der SMS als Kurzwort. */
  antworten: { frage: string; antwort: string; feld?: string }[];
};

export function parseFieldData(
  fields: MetaLead["field_data"],
  form?: FormularInfo,
): Geparst {
  const get = (n: string) =>
    fields?.find((f) => f.name === n)?.values?.filter(Boolean).join(", ").trim() || "";

  let vorname = get("first_name");
  let nachname = get("last_name");
  const voll = get("full_name");
  if (!vorname && !nachname && voll) {
    const teile = voll.split(/\s+/);
    nachname = teile.length > 1 ? teile.pop()! : "";
    vorname = teile.join(" ");
  }
  // Pflichtfelder in der DB: lieber klar markieren als leer lassen.
  if (!vorname) vorname = "Meta-Lead";
  if (!nachname) nachname = "(ohne Nachname)";

  const email = get("email").toLowerCase() || null;
  const telefon = (get("phone_number") || get("phone")).replace(/[^\d+]/g, "") || null;

  const antworten = (fields ?? [])
    .filter((f) => !STANDARD.has(f.name))
    .map((f) => {
      const info = form?.fragen.get(f.name);
      const t = f.name.replace(/_/g, " ").replace(/\?$/, "").trim();
      const frage = info?.label?.trim() || t.charAt(0).toUpperCase() + t.slice(1) + "?";
      const antwort = (f.values ?? [])
        .map((v) => info?.optionen.get(v) ?? v.replace(/_/g, " "))
        .join(", ")
        .trim();
      return { frage, antwort, feld: f.name };
    })
    .filter((a) => a.antwort);

  return { vorname, nachname, email, telefon, antworten };
}

/** Meta-Leads laufen in die VV-Pipeline (Lukas, 06.11.); per Env änderbar. */
function interesseAusEnv(): Bereich[] {
  const liste = (process.env.META_LEAD_INTERESSE ?? "vv")
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is Bereich => s === "vv" || s === "immobilien");
  return liste.length ? liste : ["vv"];
}

// ---------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------

export type ImportErgebnis =
  | { status: "angelegt"; contactId: string }
  | { status: "schon_da" };

export async function importLead(
  lead: MetaLead,
  admin: Admin = createAdminClient(),
): Promise<ImportErgebnis> {
  const beraterId = process.env.META_LEAD_BERATER_ID;
  if (!beraterId) throw new Error("META_LEAD_BERATER_ID fehlt.");

  // Schneller Vorab-Check spart Graph-Aufrufe beim Abgleich.
  const { data: vorhanden } = await admin
    .from("contacts")
    .select("id")
    .eq("meta_lead_id", lead.id)
    .maybeSingle();
  if (vorhanden) return { status: "schon_da" };

  const form = await formularInfo(lead.form_id);
  const p = parseFieldData(lead.field_data, form);
  const formular = form.name;

  const kontakt: Database["public"]["Tables"]["contacts"]["Insert"] = {
    vorname: p.vorname,
    nachname: p.nachname,
    email: p.email,
    telefon: p.telefon,
    berater_id: beraterId,
    status: "Neu",
    leadquelle: lead.platform === "ig" ? "Instagram" : "Facebook",
    interesse: interesseAusEnv(),
    meta_lead_id: lead.id,
    meta_kampagne: lead.campaign_name ?? null,
    meta_anzeige: lead.ad_name ?? null,
    meta_formular: formular,
    // Entscheidet über die Lead-WhatsApp (nur freigegebene Formulare, lead-whatsapp.ts).
    meta_formular_id: lead.form_id ?? null,
    created_at: lead.created_time ? new Date(lead.created_time).toISOString() : undefined,
  };
  // Läuft der Code schon, bevor Migration 0042 in der Datenbank ist, fehlt die Spalte
  // meta_formular_id: dann einmal ohne sie anlegen, damit kein Lead verloren geht.
  const { data: neu, error } = await mitSpaltenErsatz("meta_formular_id", (ohne) => {
    const zeile = { ...kontakt };
    if (ohne) delete zeile.meta_formular_id;
    return admin
      .from("contacts")
      .upsert(zeile, { onConflict: "meta_lead_id", ignoreDuplicates: true })
      .select("id")
      .maybeSingle();
  });

  if (error) throw new Error(`Kontakt anlegen fehlgeschlagen: ${error.message}`);
  // ignoreDuplicates: parallel schon angelegt (Webhook + Abgleich zugleich).
  if (!neu) return { status: "schon_da" };

  // Timeline: Herkunft + alle eigenen Fragen des Formulars.
  const zeilen = [
    `Neuer Lead aus Meta-Anzeige (${lead.platform === "ig" ? "Instagram" : "Facebook"}${lead.is_organic ? ", organisch" : ""}).`,
    lead.campaign_name ? `Kampagne: ${lead.campaign_name}` : null,
    lead.adset_name ? `Anzeigengruppe: ${lead.adset_name}` : null,
    lead.ad_name ? `Anzeige: ${lead.ad_name}` : null,
    formular ? `Formular: ${formular}` : null,
    ...(p.antworten.length
      ? ["", "Antworten im Formular:", ...p.antworten.map((a) => `• ${a.frage} ${a.antwort}`)]
      : []),
  ].filter((z): z is string => z !== null);

  // Deal in der ersten Phase („Neuer Lead“) des ersten Bereichs, damit der
  // Lead in der Pipeline steht (Umschalter „Leads Meta-Ads“). Schlägt das
  // fehl, bleibt der Kontakt trotzdem — der Deal lässt sich von Hand anlegen.
  const bereich = interesseAusEnv()[0];
  const { data: ersteStufe } = await admin
    .from("pipeline_stages")
    .select("id")
    .eq("bereich", bereich)
    .order("position")
    .limit(1)
    .maybeSingle();
  if (ersteStufe) {
    const { error: dErr } = await admin.from("deals").insert({
      dealname: `${p.vorname} ${p.nachname}`.trim(),
      berater_id: beraterId,
      contact_id: neu.id,
      bereich,
      stage_id: ersteStufe.id,
    });
    if (dErr) console.error("[meta-leads] Deal anlegen fehlgeschlagen:", dErr.message);
  }

  await admin.from("contact_activities").insert({
    contact_id: neu.id,
    typ: "system",
    text: zeilen.join("\n"),
    created_by: null,
  });

  // Benachrichtigung darf den Import nie scheitern lassen: der Kontakt
  // steht zu diesem Zeitpunkt schon im CRM.
  try {
    await benachrichtigen(admin, beraterId, neu.id, p, lead, formular);
  } catch (e) {
    console.error("[meta-leads] Benachrichtigung fehlgeschlagen:", (e as Error).message);
  }

  return { status: "angelegt", contactId: neu.id };
}

// ---------------------------------------------------------------------
// Benachrichtigung (In-App immer, Mail wenn Resend eingerichtet)
// ---------------------------------------------------------------------

function siteUrl(): string {
  const u = process.env.URL || process.env.NEXT_PUBLIC_SITE_URL || "https://estera-crm.netlify.app";
  return u.replace(/\/$/, "");
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );
}

async function benachrichtigen(
  admin: Admin,
  beraterId: string,
  contactId: string,
  p: Geparst,
  lead: MetaLead,
  formular: string | null,
) {
  const name = `${p.vorname} ${p.nachname}`;
  const link = `/kontakte/${contactId}`;

  const { error: nErr } = await admin.from("notifications").insert({
    empfaenger_id: beraterId,
    erzeugt_von: null,
    typ: "info",
    titel: `Neuer Meta-Lead: ${name}`,
    text: [p.telefon, lead.campaign_name ?? formular].filter(Boolean).join(" · ") || null,
    link,
  });
  if (nErr) console.error("[meta-leads] In-App-Benachrichtigung fehlgeschlagen:", nErr.message);

  // SMS und Mail laufen unabhängig: fällt eines aus, geht das andere trotzdem raus.
  // Die SMS wird mit ihrer ID bei seven.io gemerkt; der Abgleich prüft die Zustellung
  // und sendet bei Fehlschlag neu (src/lib/lead-sms.ts).
  try {
    await sendeLeadSms(supabaseSpeicher(admin), smsText(p), { contactId, metaLeadId: lead.id });
  } catch (e) {
    console.error("[meta-leads] SMS fehlgeschlagen:", (e as Error).message);
  }

  const resendKey = process.env.RESEND_API_KEY;
  if (!resendKey) return;

  let to = process.env.META_LEAD_MAIL_TO || "";
  if (!to) {
    const { data } = await admin.auth.admin.getUserById(beraterId);
    to = data.user?.email ?? "";
  }
  if (!to) return;

  const url = `${siteUrl()}${link}`;
  const zeile = (k: string, v: string | null | undefined) =>
    v ? `<tr><td style="padding:4px 12px 4px 0;color:#666">${k}</td><td style="padding:4px 0"><b>${esc(v)}</b></td></tr>` : "";
  const html = `
<div style="font-family:Arial,sans-serif;font-size:15px;color:#111">
  <p>Neuer Lead aus der Meta-Anzeige. Am besten gleich anrufen.</p>
  <table>
    ${zeile("Name", name)}
    ${zeile("Telefon", p.telefon)}
    ${zeile("E-Mail", p.email)}
    ${zeile("Kampagne", lead.campaign_name)}
    ${zeile("Formular", formular)}
  </table>
  <p><a href="${url}" style="display:inline-block;background:#111;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">Im CRM öffnen</a></p>
  ${p.telefon ? `<p><a href="tel:${esc(p.telefon)}">${esc(p.telefon)} anrufen</a></p>` : ""}
</div>`;

  try {
    const res = await fetch(`${process.env.RESEND_API_BASE || "https://api.resend.com"}/emails`, {
      method: "POST",
      headers: { Authorization: `Bearer ${resendKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: process.env.META_LEAD_MAIL_FROM || "Estera CRM <crm@estera.immobilien>",
        to: [to],
        subject: `Neuer Lead: ${name}${p.telefon ? ` · ${p.telefon}` : ""}`,
        html,
      }),
    });
    if (!res.ok) {
      console.error("[meta-leads] Mail fehlgeschlagen:", res.status, await res.text().catch(() => ""));
    }
  } catch (e) {
    console.error("[meta-leads] Mail fehlgeschlagen:", (e as Error).message);
  }
}

/**
 * Höchstens zwei SMS lang (2 × 153 Zeichen), damit die Kosten je Lead begrenzt bleiben.
 * 4 Zeichen bleiben frei für den Zusatz „ (2)“ einer Wiederholung.
 */
const SMS_MAX = 302;

/**
 * SMS-Text: Name, Telefon, dann die Antworten aus dem Formular, nur einfache Zeichen.
 * Passt nicht alles in zwei SMS, fallen Antworten von hinten weg; Name und Telefon bleiben.
 */
export function smsText(p: Geparst): string {
  const einfach = (t: string) =>
    t
      .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue")
      .replace(/Ä/g, "Ae").replace(/Ö/g, "Oe").replace(/Ü/g, "Ue").replace(/ß/g, "ss")
      .replace(/€/g, "EUR").replace(/[–—]/g, "-")
      // Übrige Akzente abstreifen (é → e, Ç → C), Rest wie Emojis entfernen.
      .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^\x20-\x7E]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  const tel = p.telefon ? `, Tel ${p.telefon}` : "";
  const ende = " Bitte gleich anrufen.";
  const platz = 160 - "Neuer Lead: ".length - tel.length - 1 - ende.length;
  const name = einfach(`${p.vorname} ${p.nachname}`.trim()).slice(0, Math.max(10, platz));
  let text = `Neuer Lead: ${name}${tel}.`;

  for (const a of p.antworten) {
    const antwort = einfach(a.antwort).replace(/[.!?]+$/, "");
    if (!antwort) continue;
    // Kurze Feldnamen wie „betrag“ taugen als Kurzwort, lange Meta-Namen nicht.
    const feld = a.feld && /^[a-z][a-z_]{1,13}$/.test(a.feld) ? a.feld.replace(/_/g, " ") : "";
    const stueck = feld
      ? ` ${feld.charAt(0).toUpperCase()}${feld.slice(1)}: ${antwort}.`
      : ` ${antwort}.`;
    if (text.length + stueck.length + ende.length > SMS_MAX) break;
    text += stueck;
  }
  return (text + ende).slice(0, SMS_MAX);
}

// ---------------------------------------------------------------------
// Abgleich: alle Formulare der Seite, Leads der letzten Stunden
// ---------------------------------------------------------------------

export async function syncRecent(stunden = 48) {
  const pageId = process.env.META_PAGE_ID;
  if (!pageId) throw new Error("META_PAGE_ID fehlt.");
  const admin = createAdminClient();
  const seit = Math.floor(Date.now() / 1000) - stunden * 3600;

  const ergebnis = { formulare: 0, gesehen: 0, angelegt: 0, fehler: [] as string[] };

  type Seite<T> = { data: T[]; paging?: { cursors?: { after?: string }; next?: string } };
  const formIds: { id: string; name?: string }[] = [];
  let formAfter: string | undefined;
  do {
    const page: Seite<{ id: string; name?: string }> = await graph(
      `${encodeURIComponent(pageId)}/leadgen_forms`,
      { fields: "id,name", limit: "100", ...(formAfter ? { after: formAfter } : {}) },
    );
    formIds.push(...page.data);
    formAfter = page.paging?.next ? page.paging.cursors?.after : undefined;
  } while (formAfter);
  ergebnis.formulare = formIds.length;

  const filter = JSON.stringify([
    { field: "time_created", operator: "GREATER_THAN", value: seit },
  ]);

  for (const f of formIds) {
    let after: string | undefined;
    do {
      const page: Seite<MetaLead> =
        await graphLeadFields(`${encodeURIComponent(f.id)}/leads`, {
          filtering: filter,
          limit: "100",
          ...(after ? { after } : {}),
        });
      for (const lead of page.data) {
        ergebnis.gesehen++;
        try {
          const r = await importLead({ ...lead, form_id: lead.form_id ?? f.id }, admin);
          if (r.status === "angelegt") ergebnis.angelegt++;
        } catch (e) {
          ergebnis.fehler.push(`${lead.id}: ${(e as Error).message}`);
        }
      }
      after = page.paging?.next ? page.paging.cursors?.after : undefined;
    } while (after);
  }
  return ergebnis;
}

/** Zustellung der Lead-SMS prüfen und bei Fehlschlag neu senden (siehe lead-sms.ts). */
export async function leadSmsNachfassen() {
  return smsNachfassen(supabaseSpeicher(createAdminClient()));
}
