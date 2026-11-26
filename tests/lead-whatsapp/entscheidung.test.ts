import { test } from "node:test";
import assert from "node:assert/strict";
import { entscheide, waConfig, type EntscheidEingabe } from "@/lib/lead-whatsapp";
import { imFenster, naechstesFenster } from "@/lib/berlin-zeit";

const cfg = waConfig({ LEAD_WHATSAPP_AKTIV: "1", LEAD_WHATSAPP_FORMULARE: "form-v11, form-x" });
const min = 60_000;

/** Mittwoch, 15.07.2026, 12:00 Berlin (Sommerzeit, UTC+2). */
const MITTAG = new Date("2026-07-15T10:00:00Z");

function e(teil: Partial<EntscheidEingabe> & { alterMin?: number; jetzt?: Date }): EntscheidEingabe {
  const jetzt = teil.jetzt ?? MITTAG;
  const alter = teil.alterMin ?? 7;
  return {
    lead: { created_at: new Date(jetzt.getTime() - alter * min).toISOString(), meta_formular_id: "form-v11", telefon: "+4915731234567" },
    buchung: null,
    calendlyZustand: "ok",
    schonGesendet: [],
    gesperrt: false,
    jetzt,
    config: cfg,
    ...teil,
  };
}
const zukunft = (jetzt: Date) => ({ start_time: new Date(jetzt.getTime() + 2 * 86400_000).toISOString(), gebucht_at: jetzt.toISOString(), status: "active" });

test("zu jung → warten", () => {
  assert.equal(entscheide(e({ alterMin: 4 })).aktion, "warten");
});

test("5–10 Min. ohne Buchung → link", () => {
  assert.equal(entscheide(e({ alterMin: 5 })).aktion, "link");
  assert.equal(entscheide(e({ alterMin: 9.9 })).aktion, "link");
});

test("mit Buchung → danke, auch nachts", () => {
  assert.equal(entscheide(e({ buchung: zukunft(MITTAG) })).aktion, "danke");
  const nacht = new Date("2026-07-15T01:00:00Z"); // 03:00 Berlin
  assert.equal(entscheide(e({ jetzt: nacht, buchung: zukunft(nacht) })).aktion, "danke");
});

test("abgesagte oder vergangene Buchung zählt nicht", () => {
  assert.equal(entscheide(e({ buchung: { ...zukunft(MITTAG), status: "canceled" } })).aktion, "link");
  const vorbei = { start_time: new Date(MITTAG.getTime() - min).toISOString(), gebucht_at: null, status: "active" };
  assert.equal(entscheide(e({ buchung: vorbei })).aktion, "link");
});

test("nachts ohne Buchung → warten, morgens → link", () => {
  // Lead um 23:00 Berlin (21:00Z), Prüfung 23:07 → warten
  const lead = "2026-07-15T21:00:00Z";
  const nachts = new Date("2026-07-15T21:07:00Z");
  const d1 = entscheide({ ...e({ jetzt: nachts }), lead: { created_at: lead, meta_formular_id: "form-v11", telefon: "+4915731234567" } });
  assert.deepEqual([d1.aktion, d1.grund], ["warten", "Nachtruhe"]);
  // 07:02 Berlin (05:02Z), 8 Std. später → link (MAX_ALTER zählt ab 7 Uhr)
  const morgens = new Date("2026-07-16T05:02:00Z");
  const d2 = entscheide({ ...e({ jetzt: morgens }), lead: { created_at: lead, meta_formular_id: "form-v11", telefon: "+4915731234567" } });
  assert.equal(d2.aktion, "link");
  // Auch mit MAX_ALTER 2 Std. geht der Nacht-Lead morgens raus.
  const kurz = waConfig({ LEAD_WHATSAPP_AKTIV: "1", LEAD_WHATSAPP_FORMULARE: "form-v11", LEAD_WHATSAPP_MAX_ALTER_STD: "2" });
  const d3 = entscheide({ ...e({ jetzt: morgens }), config: kurz, lead: { created_at: lead, meta_formular_id: "form-v11", telefon: "+4915731234567" } });
  assert.equal(d3.aktion, "link");
});

test("Formular nicht in der Liste → nichts (auch mit Buchung)", () => {
  const d = entscheide({ ...e({ buchung: zukunft(MITTAG) }), lead: { created_at: new Date(MITTAG.getTime() - 7 * min).toISOString(), meta_formular_id: "form-v10", telefon: "+4915731234567" } });
  assert.equal(d.aktion, "nichts");
  const ohne = entscheide({ ...e({}), lead: { created_at: new Date(MITTAG.getTime() - 7 * min).toISOString(), meta_formular_id: null, telefon: "+4915731234567" } });
  assert.equal(ohne.aktion, "nichts");
  const leer = entscheide({ ...e({}), config: waConfig({ LEAD_WHATSAPP_AKTIV: "1" }) });
  assert.equal(leer.aktion, "nichts");
});

test("nicht aktiv → nichts", () => {
  for (const wert of [undefined, "0", "true", "ja", " 1"]) {
    const d = entscheide({ ...e({ buchung: zukunft(MITTAG) }), config: waConfig({ LEAD_WHATSAPP_AKTIV: wert, LEAD_WHATSAPP_FORMULARE: "form-v11" }) });
    assert.equal(d.aktion, "nichts", String(wert));
  }
});

test("gesperrte oder ungültige Nummer → nichts, mit Übersprung-Zeilen", () => {
  const g = entscheide(e({ gesperrt: true }));
  assert.equal(g.aktion, "nichts");
  assert.deepEqual(g.ueberspringen, ["termin_link", "termin_danke"]);
  const u = entscheide({ ...e({}), lead: { created_at: new Date(MITTAG.getTime() - 7 * min).toISOString(), meta_formular_id: "form-v11", telefon: "123" } });
  assert.equal(u.aktion, "nichts");
  assert.deepEqual(u.ueberspringen, ["termin_link", "termin_danke"]);
});

test("zu alt beim Einschalten → nichts (auch mit Buchung)", () => {
  // Lead von gestern 16 Uhr, Einschalten heute 12 Uhr: 20 Std. fällig → nichts.
  assert.equal(entscheide(e({ alterMin: 20 * 60 })).aktion, "nichts");
  // Mit Buchung zählt die Zeit ab Eintrag: 13 Std. → nichts.
  assert.equal(entscheide(e({ alterMin: 13 * 60, buchung: zukunft(MITTAG) })).aktion, "nichts");
  // Ohne Buchung zählt ab dem ersten Versandfenster: Lead gestern 23 Uhr (13 Std.),
  // fällig seit 7 Uhr, also erst 5 Std. → link.
  assert.equal(entscheide(e({ alterMin: 13 * 60 })).aktion, "link");
  // Nacht-Lead, der beim Einschalten schon zwei Tage alt ist:
  const d = entscheide({ ...e({}), lead: { created_at: "2026-07-13T21:00:00Z", meta_formular_id: "form-v11", telefon: "+4915731234567" } });
  assert.equal(d.aktion, "nichts");
});

test("Calendly-Fehler → warten bis 15 Min., dann link", () => {
  assert.deepEqual(entscheide(e({ alterMin: 7, calendlyZustand: "fehler" })).aktion, "warten");
  assert.deepEqual(entscheide(e({ alterMin: 14.9, calendlyZustand: "fehler" })).aktion, "warten");
  assert.deepEqual(entscheide(e({ alterMin: 15, calendlyZustand: "fehler" })).aktion, "link");
  // Kein Token: sofort link.
  assert.deepEqual(entscheide(e({ alterMin: 5, calendlyZustand: "aus" })).aktion, "link");
});

test("nach link + spätere Buchung → danke genau einmal", () => {
  const schon = [{ art: "termin_link" as const, status: "gesendet" as const }];
  const spaeter = new Date(MITTAG.getTime() + 3 * 86400_000);
  const lead = { created_at: new Date(MITTAG.getTime() - 7 * min).toISOString(), meta_formular_id: "form-v11", telefon: "+4915731234567" };
  // Drei Tage später: keine Altersgrenze mehr, weil schon angeschrieben.
  assert.equal(entscheide({ ...e({ jetzt: spaeter }), lead, schonGesendet: schon, buchung: zukunft(spaeter) }).aktion, "danke");
  // Ohne Buchung: nichts mehr.
  assert.equal(entscheide({ ...e({ jetzt: spaeter }), lead, schonGesendet: schon }).aktion, "nichts");
  // Danke schon da: nichts.
  const beide = [...schon, { art: "termin_danke" as const, status: "gesendet" as const }];
  assert.equal(entscheide({ ...e({ jetzt: spaeter }), lead, schonGesendet: beide, buchung: zukunft(spaeter) }).aktion, "nichts");
  // Buchung mehr als 14 Tage nach dem Lead: kein Danke.
  const viel = new Date(MITTAG.getTime() + 20 * 86400_000);
  assert.equal(entscheide({ ...e({ jetzt: viel }), lead, schonGesendet: schon, buchung: zukunft(viel) }).aktion, "nichts");
});

test("Sommer-/Winterzeit: 21:59 im Fenster, 22:00 nicht", () => {
  // Juli: UTC+2
  assert.equal(imFenster(new Date("2026-07-15T19:59:00Z"), 7, 22), true);
  assert.equal(imFenster(new Date("2026-07-15T20:00:00Z"), 7, 22), false);
  // Dezember: UTC+1
  assert.equal(imFenster(new Date("2026-12-15T20:59:00Z"), 7, 22), true);
  assert.equal(imFenster(new Date("2026-12-15T21:00:00Z"), 7, 22), false);
  // Und über entscheide():
  const lead = (j: Date) => ({ created_at: new Date(j.getTime() - 7 * min).toISOString(), meta_formular_id: "form-v11", telefon: "+4915731234567" });
  for (const [iso, soll] of [
    ["2026-07-15T19:59:00Z", "link"],
    ["2026-07-15T20:00:00Z", "warten"],
    ["2026-12-15T20:59:00Z", "link"],
    ["2026-12-15T21:00:00Z", "warten"],
    ["2026-12-15T05:59:00Z", "warten"],
    ["2026-12-15T06:00:00Z", "link"],
  ] as const) {
    const j = new Date(iso);
    assert.equal(entscheide({ ...e({ jetzt: j }), lead: lead(j) }).aktion, soll, iso);
  }
});

test("nächstes Fenster: 23 Uhr → 7 Uhr am Folgetag, auch über Monatsende und Zeitumstellung", () => {
  assert.equal(naechstesFenster(new Date("2026-07-31T21:00:00Z"), 7, 22).toISOString(), "2026-08-01T05:00:00.000Z");
  assert.equal(naechstesFenster(new Date("2026-12-31T22:30:00Z"), 7, 22).toISOString(), "2027-01-01T06:00:00.000Z");
  // Nacht der Umstellung auf Winterzeit (25.10.2026): 23 Uhr Sommerzeit → 7 Uhr Winterzeit.
  assert.equal(naechstesFenster(new Date("2026-10-24T21:00:00Z"), 7, 22).toISOString(), "2026-10-25T06:00:00.000Z");
  // Früh am Morgen → gleicher Tag 7 Uhr
  assert.equal(naechstesFenster(new Date("2026-12-15T03:00:00Z"), 7, 22).toISOString(), "2026-12-15T06:00:00.000Z");
});

test("Reihenfolge: zu alter Lead mit ungültiger oder gesperrter Nummer → keine Übersprung-Zeilen", () => {
  const alt = { created_at: "2026-07-13T08:00:00Z", meta_formular_id: "form-v11", telefon: "123" };
  const d = entscheide({ ...e({}), lead: alt });
  assert.equal(d.aktion, "nichts");
  assert.equal(d.grund, "Lead zu alt");
  assert.equal(d.ueberspringen, undefined);
  const g = entscheide({ ...e({}), lead: { ...alt, telefon: "+4915731234567" }, gesperrt: true });
  assert.equal(g.ueberspringen, undefined);
});
