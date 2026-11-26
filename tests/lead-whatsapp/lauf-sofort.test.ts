import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { entscheide, leadWhatsappLauf, leadWhatsappSofort, sofortAnstossSinnvoll, waConfig } from "@/lib/lead-whatsapp";
import { Attrappe } from "./attrappe";
import { Attrappenserver } from "./server";
import { umgebung } from "./umgebung";

const srv = new Attrappenserver();
const sek = 1000;
const min = 60_000;
/** Dienstag, 01.12.2026, 11:00 Berlin. */
const START = new Date("2026-12-01T10:00:00Z");
let jetzt = START;
const uhr = () => jetzt;
const TERMIN = "2026-12-03T13:30:00.000Z";

before(async () => {
  await srv.starten();
});
after(async () => {
  await srv.stoppen();
});
beforeEach(() => {
  srv.zuruecksetzen();
  jetzt = START;
  let n = 0;
  srv.regeln.push((a) => (a.pfad === "/api/waba/messages" ? { json: { success: "100", messages: [{ id: `wa-${++n}`, success: true }] } } : undefined));
  srv.regeln.push((a) => (a.pfad === "/api/journal/outbound" ? { json: [] } : undefined));
  srv.regeln.push((a) => (a.pfad === "/scheduled_events" ? { json: { collection: [], pagination: {} } } : undefined));
  umgebung({
    LEAD_WHATSAPP_AKTIV: "1",
    LEAD_WHATSAPP_FORMULARE: "form-v11",
    LEAD_WHATSAPP_FROM: "+49 170 0000000",
    LEAD_WHATSAPP_WARTEN_MIN: "0",
    SEVEN_API_KEY: "test-schluessel",
    SEVEN_API_BASE: srv.basis,
    CALENDLY_TOKEN: "t",
    CALENDLY_API_BASE: srv.basis,
    CALENDLY_USER_URI: "https://api.calendly.com/users/U1",
  });
});

const lead = (db: Attrappe, id: string, alterSek = 13, extra: object = {}) =>
  db.kontakt({ meta_lead_id: id, created_at: new Date(jetzt.getTime() - alterSek * sek).toISOString(), ...extra });

test("LEAD_WHATSAPP_WARTEN_MIN=0 ergibt wirklich 0, Unsinn fällt auf 5 zurück", () => {
  assert.equal(waConfig({ LEAD_WHATSAPP_WARTEN_MIN: "0" }).wartenMin, 0);
  assert.equal(waConfig({ LEAD_WHATSAPP_WARTEN_MIN: " 0 " }).wartenMin, 0);
  assert.equal(waConfig({ LEAD_WHATSAPP_WARTEN_MIN: "2.5" }).wartenMin, 2.5);
  for (const v of [undefined, "", "  ", "abc", "-1"]) {
    assert.equal(waConfig({ LEAD_WHATSAPP_WARTEN_MIN: v }).wartenMin, 5, String(v));
  }
});

test("entscheide mit Wartezeit 0: sofort, alle Schranken bleiben", () => {
  const c = waConfig({ LEAD_WHATSAPP_AKTIV: "1", LEAD_WHATSAPP_FORMULARE: "form-v11", LEAD_WHATSAPP_WARTEN_MIN: "0" });
  const basis = {
    lead: { created_at: new Date(START.getTime() - 13 * sek).toISOString(), meta_formular_id: "form-v11", telefon: "+4915731234567" },
    buchung: null,
    calendlyZustand: "ok" as const,
    schonGesendet: [],
    gesperrt: false,
    jetzt: START,
    config: c,
  };
  assert.equal(entscheide(basis).aktion, "link");
  assert.equal(entscheide({ ...basis, gesperrt: true }).aktion, "nichts");
  assert.equal(entscheide({ ...basis, lead: { ...basis.lead, meta_formular_id: "form-v10" } }).aktion, "nichts");
  assert.equal(entscheide({ ...basis, config: { ...c, aktiv: false } }).aktion, "nichts");
  const nacht = new Date("2026-12-01T22:30:00Z"); // 23:30 Berlin
  assert.equal(entscheide({ ...basis, jetzt: nacht, lead: { ...basis.lead, created_at: new Date(nacht.getTime() - 13 * sek).toISOString() } }).aktion, "warten");
  // Altersgrenze: seit 20 Std. fällig → nichts.
  assert.equal(entscheide({ ...basis, lead: { ...basis.lead, created_at: new Date(START.getTime() - 20 * 3600_000).toISOString() } }).aktion, "nichts");
});

test("sofortAnstossSinnvoll: nur mit Wartezeit 0 oder schon altem Lead", () => {
  const frisch = new Date(START.getTime() - 13 * sek).toISOString();
  const env = { LEAD_WHATSAPP_AKTIV: "1", LEAD_WHATSAPP_FORMULARE: "form-v11" };
  assert.equal(sofortAnstossSinnvoll(frisch, START, waConfig({ ...env, LEAD_WHATSAPP_WARTEN_MIN: "0" })), true);
  assert.equal(sofortAnstossSinnvoll(frisch, START, waConfig(env)), false, "Standard 5 Min.: kein Anstoß");
  assert.equal(sofortAnstossSinnvoll(new Date(START.getTime() - 6 * min).toISOString(), START, waConfig(env)), true);
  assert.equal(sofortAnstossSinnvoll(undefined, START, waConfig(env)), false);
  assert.equal(sofortAnstossSinnvoll(frisch, START, waConfig({ LEAD_WHATSAPP_WARTEN_MIN: "0", LEAD_WHATSAPP_FORMULARE: "form-v11" })), false, "aus");
  assert.equal(sofortAnstossSinnvoll(frisch, START, waConfig({ LEAD_WHATSAPP_AKTIV: "1", LEAD_WHATSAPP_WARTEN_MIN: "0" })), false, "keine Formulare");
});

test("Sofort-Anstoß: nur dieser Lead, sofort, ohne Calendly-Abfrage", async () => {
  const db = new Attrappe(uhr);
  lead(db, "NEU");
  lead(db, "ANDERER", 30, { telefon: "+4915799999999" });
  const r = await leadWhatsappSofort("NEU", db.lauf, jetzt);
  assert.equal(r.gesendetLink, 1);
  assert.equal(r.calendly, null);
  const wa = srv.nur("/api/waba/messages");
  assert.equal(wa.length, 1);
  assert.equal((wa[0].body as { foreign_id: string }).foreign_id, "NEU");
  assert.equal(srv.nur("/scheduled_events").length, 0, "Calendly nicht abgefragt");
  assert.deepEqual(db.zeilen.map((z) => z.meta_lead_id), ["NEU"]);
});

test("Webhook-Anstoß und 5-Minuten-Abgleich gleichzeitig: genau ein Versand", async () => {
  const db = new Attrappe(uhr);
  lead(db, "NEU");
  const [a, b] = await Promise.all([leadWhatsappSofort("NEU", db.lauf, jetzt), leadWhatsappLauf(db.lauf, jetzt)]);
  assert.equal(a.gesendetLink + b.gesendetLink, 1);
  assert.equal(srv.nur("/api/waba/messages").length, 1);
  assert.equal(db.zeilen.length, 1);
  assert.deepEqual([...a.fehler, ...b.fehler], [], "der Verlierer steigt ohne Fehler aus");
  // Und umgekehrt in der anderen Reihenfolge:
  lead(db, "NEU2", 13, { telefon: "+4915788888888" });
  const [c, d] = await Promise.all([leadWhatsappLauf(db.lauf, jetzt), leadWhatsappSofort("NEU2", db.lauf, jetzt)]);
  assert.equal(c.gesendetLink + d.gesendetLink, 1);
  assert.equal(srv.nur("/api/waba/messages").length, 2);
});

test("Wartezeit 0 und Calendly: erst Link, nach späterer Buchung einmal Dank", async () => {
  const db = new Attrappe(uhr);
  const k = lead(db, "NEU");
  await leadWhatsappSofort("NEU", db.lauf, jetzt);
  db.buchung({ start_time: TERMIN, contact_id: k.id });
  // Die Buchung steht schon zugeordnet in der Datenbank; die Calendly-Attrappe kennt sie nicht
  // (sonst würde der Abgleich sie als abgesagt werten). Deshalb hier ohne Calendly-Abfrage.
  delete process.env.CALENDLY_TOKEN;
  jetzt = new Date(jetzt.getTime() + 5 * min);
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.gesendetDanke, 1);
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  const vorlagen = srv.nur("/api/waba/messages").map((a) => (a.body as { template: string }).template);
  assert.deepEqual(vorlagen, ["advis_termin_link", "advis_termin_danke"]);
});

test("Sofort-Anstoß bei Nachtruhe: nichts gesendet, der Abgleich übernimmt morgens", async () => {
  const db = new Attrappe(uhr);
  jetzt = new Date("2026-12-01T22:30:00Z");
  lead(db, "NEU");
  const r = await leadWhatsappSofort("NEU", db.lauf, jetzt);
  assert.equal(r.gesendetLink, 0);
  assert.equal(db.zeilen.length, 0);
  jetzt = new Date("2026-12-02T06:00:00Z");
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/waba/messages").length, 1);
});
