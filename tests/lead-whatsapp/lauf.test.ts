import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { SMS_DANKE, SMS_LINK, TEXT_DANKE, TEXT_LINK, anrede, leadWhatsappLauf, smsText, type LaufSpeicher } from "@/lib/lead-whatsapp";
import { Attrappe } from "./attrappe";
import { Attrappenserver, type Anfrage, type Antwort } from "./server";
import { umgebung } from "./umgebung";

const srv = new Attrappenserver();
const min = 60_000;
/** Dienstag, 01.12.2026, 11:00 Berlin (Winterzeit). */
const START = new Date("2026-12-01T10:00:00Z");
let jetzt = START;
const uhr = () => jetzt;
const TERMIN = "2026-12-03T13:30:00.000Z"; // Do., 14:30 Berlin

let waAntwort: (a: Anfrage) => Antwort = () => ({ json: { success: "100", messages: [{ id: "wa-1", success: true }] } });
let journalAntwort: (a: Anfrage) => Antwort = () => ({ json: [] });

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
  waAntwort = () => ({ json: { success: "100", messages: [{ id: `wa-${++n}`, success: true }] } });
  journalAntwort = () => ({ json: [] });
  srv.regeln.push((a) => (a.pfad === "/api/waba/messages" ? waAntwort(a) : undefined));
  srv.regeln.push((a) => (a.pfad === "/api/journal/outbound" ? journalAntwort(a) : undefined));
  srv.regeln.push((a) => (a.pfad === "/api/sms" ? { json: { success: "100", messages: [{ id: "sms-1", success: true }] } } : undefined));
  umgebung({
    LEAD_WHATSAPP_AKTIV: "1",
    LEAD_WHATSAPP_FORMULARE: "form-v11",
    LEAD_WHATSAPP_FROM: "+49 170 0000000",
    LEAD_WHATSAPP_TERMIN_URL: "https://calendly.com/advis/termin",
    SEVEN_API_KEY: "test-schluessel",
    SEVEN_API_BASE: srv.basis,
  });
});

function neuerLead(db: Attrappe, alterMin = 6, extra: Parameters<Attrappe["kontakt"]>[0] | object = {}) {
  return db.kontakt({ meta_lead_id: "L1", created_at: new Date(jetzt.getTime() - alterMin * min).toISOString(), ...extra });
}

test("Weg B: Request an seven genau wie dokumentiert, danach nichts doppelt", async () => {
  const db = new Attrappe(uhr);
  const k = neuerLead(db);
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.gesendetLink, 1);
  const wa = srv.nur("/api/waba/messages");
  assert.equal(wa.length, 1);
  assert.equal(wa[0].methode, "POST");
  assert.equal(wa[0].kopf["x-api-key"], "test-schluessel");
  assert.deepEqual(wa[0].body, {
    from: "491700000000",
    to: "4915731234567",
    type: "template",
    template: "advis_termin_link",
    language: "de",
    foreign_id: "L1",
    components: {
      body: [{ type: "text", text: "Max" }],
      buttons: [{ type: "button", sub_type: "url", index: 0, parameters: [{ type: "text", text: "L1" }] }],
    },
  });
  const z = db.zeilen[0];
  assert.deepEqual([z.art, z.kanal, z.status, z.msg_id, z.erledigt], ["termin_link", "whatsapp", "gesendet", "wa-1", false]);
  assert.deepEqual(db.timeline, [{ contactId: k.id, text: "Automatische WhatsApp gesendet: Terminlink" }]);

  jetzt = new Date(jetzt.getTime() + 5 * min);
  const r2 = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r2.gesendetLink, 0);
  assert.equal(srv.nur("/api/waba/messages").length, 1, "zweiter Lauf sendet nichts");
});

test("Weg A: gebucht → Dank mit Tag und Uhrzeit, ohne Knopf; Platzhalter-Vorname → „du“", async () => {
  const db = new Attrappe(uhr);
  const k = neuerLead(db, 6, { vorname: "Meta-Lead" });
  db.buchung({ start_time: TERMIN, contact_id: k.id });
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.gesendetDanke, 1);
  assert.equal(r.gesendetLink, 0);
  const body = srv.nur("/api/waba/messages")[0].body as Record<string, unknown>;
  assert.equal(body.template, "advis_termin_danke");
  assert.deepEqual(body.components, {
    body: [
      { type: "text", text: "du" },
      { type: "text", text: "Donnerstag, 3. Dezember" },
      { type: "text", text: "14:30" },
    ],
  });
});

test("Vorname mit Umbrüchen und Leerzeichen wird bereinigt und gekürzt", async () => {
  const db = new Attrappe(uhr);
  neuerLead(db, 6, { vorname: "Anna\n\tMaria     " + "x".repeat(60) });
  await leadWhatsappLauf(db.lauf, jetzt);
  const body = srv.nur("/api/waba/messages")[0].body as { components: { body: { text: string }[] } };
  const t = body.components.body[0].text;
  assert.ok(t.length <= 40, t);
  assert.doesNotMatch(t, /[\n\t]| {2,}/);
  assert.ok(t.startsWith("Anna Maria x"));
});

test("HTTP 400 → genau eine SMS mit Terminlink", async () => {
  const db = new Attrappe(uhr);
  neuerLead(db);
  waAntwort = () => ({ status: 400, json: { error_message: "Vorlage nicht freigegeben" } });
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.smsErsatz, 1);
  const sms = srv.nur("/api/sms");
  assert.equal(sms.length, 1);
  const b = sms[0].body as { to: string; text: string };
  assert.equal(b.to, "+4915731234567");
  assert.match(b.text, /^Hey Max, hier ist Sebastian von ADVIS Finanz\./);
  assert.match(b.text, /über unsere Anzeige auf Instagram eingetragen hast\./);
  assert.match(b.text, /für unser Erstgespräch aus:\nhttps:\/\/calendly\.com\/advis\/termin\?utm_content=L1\n\n/);
  assert.doesNotMatch(b.text, /STOPP/);
  const wa = db.zeilen.find((z) => z.kanal === "whatsapp")!;
  assert.equal(wa.status, "fehlgeschlagen");
  assert.equal(wa.erledigt, true);
  assert.match(wa.grund ?? "", /HTTP 400.*Vorlage nicht freigegeben/);
  assert.doesNotMatch(wa.grund ?? "", /test-schluessel/);
  const s = db.zeilen.find((z) => z.kanal === "sms")!;
  assert.deepEqual([s.status, s.art], ["gesendet", "termin_link"]);
  // Nächster Lauf: keine zweite SMS, keine zweite WhatsApp.
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/sms").length, 1);
  assert.equal(srv.nur("/api/waba/messages").length, 1);
});

test("Code 902 (Rechte) → Lead nicht verbraucht, Lauf stoppt, nächster Lauf sendet", async () => {
  const db = new Attrappe(uhr);
  neuerLead(db);
  db.kontakt({ meta_lead_id: "L2", created_at: new Date(jetzt.getTime() - 7 * min).toISOString(), telefon: "+4915799999999" });
  db.kontakt({ meta_lead_id: "L3", created_at: new Date(jetzt.getTime() - 8 * min).toISOString(), telefon: "+4915788888888" });
  waAntwort = () => ({ json: { success: "902" } });
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/waba/messages").length, 1, "genau eine Anfrage trotz drei Kandidaten");
  assert.equal(srv.nur("/api/sms").length, 0, "kein SMS-Ersatz");
  assert.equal(db.zeilen.length, 0, "keine Zeile bleibt zurück");
  assert.equal(r.fehler.length, 1);
  assert.match(r.fehler[0], /Code 902/);
  // Schlüssel repariert: nächster Lauf schreibt alle drei an.
  waAntwort = () => ({ json: { success: "100", messages: [{ id: `wa-${srv.nur("/api/waba/messages").length}`, success: true }] } });
  jetzt = new Date(jetzt.getTime() + 5 * min);
  const r2 = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r2.gesendetLink, 3);
  assert.equal(r2.fehler.length, 0);
});

test("HTTP 401 zählt auch als Schlüsselfehler", async () => {
  const db = new Attrappe(uhr);
  neuerLead(db);
  waAntwort = () => ({ status: 401, json: { error_message: "unauthorized" } });
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(db.zeilen.length, 0);
  assert.equal(srv.nur("/api/sms").length, 0);
});

test("SMS-Texte: ohne STOPP, Weg B mit 70 Zeichen Link höchstens 3 SMS-Teile", () => {
  const basis = "https://calendly.com/advis-finanz/beratung-15-min-x"; // + ?utm_content=<ID>
  const id = "1".repeat(70 - basis.length - "?utm_content=".length);
  const link = `${basis}?utm_content=${id}`;
  assert.equal(link.length, 70);
  const name = anrede("Maximiliane-Sophie-Charlotte von Hohenberg-X");
  assert.equal(name.length, 40);
  const b = smsText("termin_link", [name], basis, id, "Instagram")!;
  assert.ok(b.includes(`\n${link}\n`));
  assert.ok(b.length <= 459, `${b.length} Zeichen`);
  assert.doesNotMatch(b, /STOPP/);
  const a = smsText("termin_danke", [name, "Donnerstag, 3. Dezember", "14:30"], null, id, "Facebook")!;
  // In SMS wird der Vorname auf 20 Zeichen gekürzt.
  assert.equal(
    a,
    `Hey ${name.slice(0, 20).trim()}, hier ist Sebastian von ADVIS Finanz.\n\n` +
      "Danke, dass du dich über unsere Anzeige auf Facebook eingetragen und gleich einen Termin gebucht hast: Donnerstag, 3. Dezember um 14:30 Uhr.\n\n" +
      "Ich melde mich vorher noch kurz telefonisch bei dir.\n\nViele Grüße\nSebastian",
  );
  assert.doesNotMatch(a, /STOPP/);
});

test("Speicher wirft bei jedem Aufruf (Tabellen fehlen) → Lauf wirft nicht", async () => {
  process.env.CALENDLY_TOKEN = "t";
  process.env.CALENDLY_API_BASE = srv.basis;
  process.env.CALENDLY_USER_URI = "https://api.calendly.com/users/U1";
  srv.regeln.unshift((a) => (a.pfad === "/scheduled_events" ? { json: { collection: [{ uri: "https://api.calendly.com/scheduled_events/E1", start_time: TERMIN }], pagination: {} } } : undefined));
  const kaputt = <T extends object>(): T =>
    new Proxy({} as T, {
      get: () => async () => {
        throw new Error('relation "public.meta_lead_whatsapp" does not exist');
      },
    });
  const sp: LaufSpeicher = { wa: kaputt(), calendly: kaputt() };
  const r = await leadWhatsappLauf(sp, jetzt);
  assert.ok(r.fehler.length >= 1);
  assert.equal(r.calendly?.zustand, "fehler");
  assert.equal(srv.nur("/api/waba/messages").length, 0);
});

test("Weg B ohne LEAD_WHATSAPP_TERMIN_URL → kein SMS-Ersatz", async () => {
  delete process.env.LEAD_WHATSAPP_TERMIN_URL;
  const db = new Attrappe(uhr);
  neuerLead(db);
  waAntwort = () => ({ status: 400, json: { error_message: "nein" } });
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/sms").length, 0);
  assert.match(db.zeilen[0].grund ?? "", /TERMIN_URL fehlt/);
});

test("Zustellprüfung fehlgeschlagen → SMS-Ersatz genau einmal", async () => {
  const db = new Attrappe(uhr);
  neuerLead(db);
  await leadWhatsappLauf(db.lauf, jetzt);
  journalAntwort = (a) => ({ json: [{ id: a.query.get("id"), dlr: "failed" }] });
  jetzt = new Date(jetzt.getTime() + 5 * min);
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  const j = srv.nur("/api/journal/outbound");
  assert.equal(j.length, 1);
  assert.equal(j[0].query.get("id"), "wa-1");
  assert.equal(j[0].kopf["x-api-key"], "test-schluessel");
  assert.equal(r.smsErsatz, 1);
  assert.equal(srv.nur("/api/sms").length, 1);
  const wa = db.zeilen.find((z) => z.kanal === "whatsapp")!;
  assert.deepEqual([wa.status, wa.anbieter_status, wa.erledigt], ["fehlgeschlagen", "FAILED", true]);
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/sms").length, 1, "keine zweite SMS");
  assert.equal(srv.nur("/api/journal/outbound").length, 1, "keine weitere Prüfung");
});

test("Zustellprüfung: zugestellt, Unbekanntes bleibt offen, Objekt-Antwort geht auch", async () => {
  const db = new Attrappe(uhr);
  neuerLead(db);
  await leadWhatsappLauf(db.lauf, jetzt);
  journalAntwort = () => ({ json: { id: "wa-1", dlr: "irgendwas_neues" } });
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.deepEqual([db.zeilen[0].status, db.zeilen[0].anbieter_status, db.zeilen[0].erledigt], ["gesendet", "IRGENDWAS_NEUES", false]);
  journalAntwort = () => ({ json: "kein json-objekt" });
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(db.zeilen[0].status, "gesendet");
  journalAntwort = () => ({ json: [{ id: "wa-1", dlr: "Delivered" }] });
  jetzt = new Date(jetzt.getTime() + 5 * min);
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.zugestellt, 1);
  assert.deepEqual([db.zeilen[0].status, db.zeilen[0].erledigt], ["zugestellt", true]);
  assert.equal(srv.nur("/api/sms").length, 0);
});

test("zwei gleichzeitige Läufe senden nur einmal", async () => {
  const db = new Attrappe(uhr);
  neuerLead(db);
  const [a, b] = await Promise.all([leadWhatsappLauf(db.lauf, jetzt), leadWhatsappLauf(db.lauf, jetzt)]);
  assert.equal(a.gesendetLink + b.gesendetLink, 1);
  assert.equal(srv.nur("/api/waba/messages").length, 1);
  assert.equal(db.zeilen.length, 1);
});

test("nach link + spätere Buchung → danke genau einmal", async () => {
  const db = new Attrappe(uhr);
  const k = neuerLead(db);
  await leadWhatsappLauf(db.lauf, jetzt);
  jetzt = new Date(jetzt.getTime() + 26 * 3600_000); // am nächsten Tag
  db.buchung({ start_time: TERMIN, contact_id: k.id });
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.gesendetDanke, 1);
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  const wa = srv.nur("/api/waba/messages");
  assert.deepEqual(wa.map((a) => (a.body as { template: string }).template), ["advis_termin_link", "advis_termin_danke"]);
});

test("Formular nicht in der Liste → keine Nachricht, auch nicht mit Buchung", async () => {
  const db = new Attrappe(uhr);
  const k = neuerLead(db, 6, { meta_formular_id: "form-v10" });
  db.buchung({ start_time: TERMIN, contact_id: k.id });
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.anfragen.length, 0);
  assert.equal(db.zeilen.length, 0);
});

test("nicht aktiv → keine Anfrage an seven", async () => {
  process.env.LEAD_WHATSAPP_AKTIV = "0";
  const db = new Attrappe(uhr);
  neuerLead(db);
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.aktiv, false);
  assert.equal(srv.anfragen.length, 0);
});

test("gesperrte Nummer → nichts gesendet, Zeilen „uebersprungen“, danach Ruhe", async () => {
  const db = new Attrappe(uhr);
  neuerLead(db);
  db.sperre.set("+4915731234567", "STOPP");
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.uebersprungen, 2);
  assert.equal(srv.anfragen.length, 0);
  assert.deepEqual(db.zeilen.map((z) => [z.art, z.status]), [["termin_link", "uebersprungen"], ["termin_danke", "uebersprungen"]]);
  jetzt = new Date(jetzt.getTime() + 5 * min);
  const r2 = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r2.geprueft, 0);
});

test("Lead zu alt beim Einschalten → nichts", async () => {
  const db = new Attrappe(uhr);
  neuerLead(db, 30 * 60);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.anfragen.length, 0);
  assert.equal(db.zeilen.length, 0);
});

test("Calendly fehlerhaft → warten bis 15 Min., dann Terminlink", async () => {
  process.env.CALENDLY_TOKEN = "t";
  process.env.CALENDLY_API_BASE = srv.basis;
  process.env.CALENDLY_USER_URI = "https://api.calendly.com/users/U1";
  srv.regeln.unshift((a) => (a.pfad === "/scheduled_events" ? { status: 503, json: { message: "weg" } } : undefined));
  const db = new Attrappe(uhr);
  neuerLead(db, 7);
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.calendly?.zustand, "fehler");
  assert.equal(srv.nur("/api/waba/messages").length, 0);
  jetzt = new Date(jetzt.getTime() + 8 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/waba/messages").length, 1);
});

test("Lead um 23 Uhr → Weg B erst um 7 Uhr", async () => {
  const db = new Attrappe(uhr);
  jetzt = new Date("2026-12-01T22:06:00Z"); // 23:06 Berlin
  neuerLead(db, 6);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/waba/messages").length, 0);
  jetzt = new Date("2026-12-02T06:00:00Z"); // 07:00 Berlin
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/waba/messages").length, 1);
});

test("ohne Absender oder Schlüssel → Fehlermeldung, kein Versand", async () => {
  delete process.env.LEAD_WHATSAPP_FROM;
  const db = new Attrappe(uhr);
  neuerLead(db);
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.anfragen.length, 0);
  assert.match(r.fehler[0], /LEAD_WHATSAPP_FROM/);
});

test("SMS-Ersatz für Weg B wartet nachts bis 7 Uhr", async () => {
  const db = new Attrappe(uhr);
  jetzt = new Date("2026-12-01T20:58:00Z"); // 21:58 Berlin
  neuerLead(db, 6);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/waba/messages").length, 1);
  journalAntwort = () => ({ json: [{ id: "wa-1", dlr: "NOTDELIVERED" }] });
  jetzt = new Date("2026-12-01T21:03:00Z"); // 22:03 Berlin
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/sms").length, 0, "nachts keine SMS");
  assert.equal(db.zeilen[0].erledigt, false, "Ersatz steht noch aus");
  jetzt = new Date("2026-12-02T06:00:00Z"); // 07:00 Berlin
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/sms").length, 1);
  assert.equal(db.zeilen[0].erledigt, true);
});

test("SMS-Ersatz prüft die Formular-Schranke erneut", async () => {
  const db = new Attrappe(uhr);
  neuerLead(db);
  await leadWhatsappLauf(db.lauf, jetzt);
  // Formular wird aus der Liste genommen, danach meldet seven „nicht zugestellt“.
  process.env.LEAD_WHATSAPP_FORMULARE = "form-anderes";
  journalAntwort = () => ({ json: [{ id: "wa-1", dlr: "failed" }] });
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/sms").length, 0);
  assert.match(db.zeilen[0].grund ?? "", /Formular nicht freigegeben/);
});

test("hängende Reservierung wird geschlossen, aber nicht neu gesendet", async () => {
  const db = new Attrappe(uhr);
  neuerLead(db);
  // Ein abgebrochener Lauf hat reserviert, aber kein Ergebnis gespeichert.
  db.zeilen.push({
    id: "r1", contact_id: "k-L1", meta_lead_id: "L1", art: "termin_link", kanal: "whatsapp", empfaenger: "+4915731234567",
    vorlage: "advis_termin_link", parameter: ["Max"], msg_id: null, status: "reserviert", grund: null, anbieter_status: null,
    erledigt: false, created_at: new Date(jetzt.getTime() - 11 * min).toISOString(),
  });
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.anfragen.length, 0);
  assert.deepEqual([db.zeilen[0].status, db.zeilen[0].erledigt], ["fehlgeschlagen", true]);
});

test("zu alter Lead mit ungültiger Nummer → keine Übersprung-Zeilen", async () => {
  const db = new Attrappe(uhr);
  neuerLead(db, 30 * 60, { telefon: "123" });
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.uebersprungen, 0);
  assert.equal(db.zeilen.length, 0);
});

test("kein Text sagt „rufe dich“ (Sebastian ruft jeden Lead an, nicht zum Termin)", () => {
  for (const [name, text] of Object.entries({ TEXT_LINK, TEXT_DANKE, SMS_LINK, SMS_DANKE })) {
    assert.doesNotMatch(text, /rufe dich/i, name);
  }
});

test("Vorlagen: kein Text beginnt oder endet mit einem Platzhalter, keiner nennt STOPP", () => {
  for (const [name, text] of Object.entries({ TEXT_LINK, TEXT_DANKE, SMS_LINK, SMS_DANKE })) {
    assert.doesNotMatch(text, /STOPP/i, name);
    assert.doesNotMatch(text.trim(), /^\{\{\d+\}\}/, `${name} beginnt mit Platzhalter`);
    assert.doesNotMatch(text.trim(), /\{\{\d+\}\}[.!?]?$/, `${name} endet mit Platzhalter`);
  }
  assert.ok(TEXT_LINK.endsWith("Schon gebucht? Dann ist alles erledigt."));
  assert.ok(TEXT_DANKE.endsWith("wie das Gespräch abläuft."));
});
