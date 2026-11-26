/**
 * Speicher-Attrappe für die Tests: hält alles im Speicher und verhält sich bei
 * Eindeutigkeit wie die Datenbank (meta_lead_whatsapp: Lead/Art/Kanal).
 */
import type { CalendlyBuchung, CalendlySpeicher, ZuordnungsKontakt } from "@/lib/calendly";
import type { LaufSpeicher, WaKontakt, WaZeile, WhatsappSpeicher } from "@/lib/lead-whatsapp";
import { normalisiereTelefon } from "@/lib/telefon";

export type TestKontakt = WaKontakt & { email: string | null; berater_id: string | null; nachname: string };

export class Attrappe {
  kontakte: TestKontakt[] = [];
  zeilen: WaZeile[] = [];
  buchungen: CalendlyBuchung[] = [];
  sperre = new Map<string, string>();
  timeline: { contactId: string; text: string }[] = [];
  meldungen: { empfaengerId: string; titel: string; text: string | null; link: string | null }[] = [];
  private n = 0;

  uhr: () => Date;
  constructor(uhr: () => Date) {
    this.uhr = uhr;
  }

  private id() {
    return `id-${++this.n}`;
  }

  kontakt(k: Partial<TestKontakt> & { meta_lead_id: string; created_at: string }): TestKontakt {
    const voll: TestKontakt = {
      id: `k-${k.meta_lead_id}`,
      meta_formular_id: "form-v11",
      vorname: "Max",
      nachname: "Muster",
      telefon: "+4915731234567",
      email: null,
      berater_id: "berater-1",
      leadquelle: "Instagram",
      ...k,
    };
    this.kontakte.push(voll);
    return voll;
  }

  buchung(b: Partial<CalendlyBuchung> & { start_time: string }): CalendlyBuchung {
    const voll: CalendlyBuchung = {
      id: this.id(),
      invitee_uri: `inv-${this.n}`,
      event_uri: `ev-${this.n}`,
      event_type: null,
      gebucht_at: this.uhr().toISOString(),
      name: null,
      email: null,
      telefon: null,
      utm_content: null,
      status: "active",
      contact_id: null,
      zugeordnet_ueber: null,
      gemeldet: false,
      created_at: this.uhr().toISOString(),
      ...b,
    };
    this.buchungen.push(voll);
    return voll;
  }

  get wa(): WhatsappSpeicher {
    return {
      kandidaten: async (seit, formulare) =>
        this.kontakte.filter((k) => k.meta_formular_id && formulare.includes(k.meta_formular_id) && k.created_at >= seit),
      kontakte: async (ids) => this.kontakte.filter((k) => ids.includes(k.id)),
      zeilen: async (ids) => this.zeilen.filter((z) => ids.includes(z.meta_lead_id)).map((z) => ({ ...z })),
      offeneZeilen: async (seit) => this.zeilen.filter((z) => !z.erledigt && z.created_at >= seit).map((z) => ({ ...z })),
      buchungen: async (ids) =>
        this.buchungen
          .filter((b) => b.contact_id && ids.includes(b.contact_id))
          .map((b) => ({ contact_id: b.contact_id!, start_time: b.start_time, gebucht_at: b.gebucht_at, status: b.status })),
      gesperrt: async (nummern) => new Set(nummern.filter((n) => this.sperre.has(n))),
      reservieren: async (z) => {
        if (this.zeilen.some((x) => x.meta_lead_id === z.meta_lead_id && x.art === z.art && x.kanal === z.kanal)) return null;
        const id = this.id();
        this.zeilen.push({ ...z, id, created_at: this.uhr().toISOString() });
        return id;
      },
      freigeben: async (id) => {
        this.zeilen = this.zeilen.filter((x) => !(x.id === id && x.status === "reserviert"));
      },
      aendern: async (id, patch) => {
        const z = this.zeilen.find((x) => x.id === id);
        if (z) Object.assign(z, patch);
      },
      timeline: async (contactId, text) => {
        this.timeline.push({ contactId, text });
      },
      sperren: async (nummer, grund) => {
        if (!this.sperre.has(nummer)) this.sperre.set(nummer, grund);
      },
      kontakteZuNummer: async (nummer) =>
        this.kontakte.filter((k) => normalisiereTelefon(k.telefon) === nummer).map((k) => k.id),
    };
  }

  get calendly(): CalendlySpeicher {
    return {
      bekannteTermine: async (uris) => new Set(this.buchungen.filter((b) => uris.includes(b.event_uri)).map((b) => b.event_uri)),
      anlegen: async (b) => {
        if (this.buchungen.some((x) => x.invitee_uri === b.invitee_uri)) return;
        this.buchungen.push({ ...b, id: this.id(), created_at: this.uhr().toISOString() });
      },
      aktiveAb: async (ab, arten) =>
        this.buchungen.filter(
          (b) => b.status === "active" && b.start_time >= ab && (!arten || (!!b.event_type && arten.includes(b.event_type))),
        ),
      aufraeumen: async (vor) => {
        const vorher = this.buchungen.length;
        this.buchungen = this.buchungen.filter((b) => !(!b.contact_id && b.created_at < vor));
        return vorher - this.buchungen.length;
      },
      ohneKontakt: async (seit) => this.buchungen.filter((b) => !b.contact_id && b.created_at >= seit).map((b) => ({ ...b })),
      aendern: async (id, patch) => {
        const b = this.buchungen.find((x) => x.id === id);
        if (b) Object.assign(b, patch);
      },
      kontakte: async (seit): Promise<ZuordnungsKontakt[]> =>
        this.kontakte
          .filter((k) => k.created_at >= seit)
          .map((k) => ({
            id: k.id,
            meta_lead_id: k.meta_lead_id,
            email: k.email,
            telefon: k.telefon,
            created_at: k.created_at,
            berater_id: k.berater_id,
            name: `${k.vorname ?? ""} ${k.nachname}`.trim(),
          })),
      timeline: async (contactId, text) => {
        this.timeline.push({ contactId, text });
      },
      benachrichtigen: async (n) => {
        this.meldungen.push(n);
      },
    };
  }

  get lauf(): LaufSpeicher {
    return { wa: this.wa, calendly: this.calendly };
  }
}
