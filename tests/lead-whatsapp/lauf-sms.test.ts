import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { GSM7, SMS_DANKE, SMS_LINK, anrede, anredeSms, leadWhatsappLauf, smsText, waConfig } from "@/lib/lead-whatsapp";
import { tagLang, uhrzeit } from "@/lib/berlin-zeit";
import { Attrappe } from "./attrappe";
import { Attrappenserver, type Anfrage, type Antwort } from "./server";
import { umgebung } from "./umgebung";

const srv = new Attrappenserver();
const min = 60_000;
/** Dienstag, 01.12.2026, 11:00 Berlin. */
const START = new Date("2026-12-01T10:00:00Z");
let jetzt = START;
const uhr = () => jetzt;
const TERMIN = "2026-12-03T13:30:00.000Z"; // Do., 14:30 Berlin
const URL_ECHT = "https://calendly.com/sebastian-meilbeck/vermoegensverwaltung-erstgespraech";

let smsAntwort: (a: Anfrage) => Antwort;
let statusAntwort: (a: Anfrage) => Antwort;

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
  smsAntwort = () => ({ json: { success: "100", messages: [{ id: `sms-${++n}`, success: true }] } });
  statusAntwort = () => ({ json: [] });
  srv.regeln.push((a) => (a.pfad === "/api/sms" ? smsAntwort(a) : undefined));
  srv.regeln.push((a) => (a.pfad === "/api/status" ? statusAntwort(a) : undefined));
  srv.regeln.push((a) => (a.pfad === "/api/waba/messages" ? { json: { success: "100", messages: [{ id: "wa-x", success: true }] } } : undefined));
  // Bewusst ohne LEAD_WHATSAPP_FROM: in der Betriebsart sms nicht nötig.
  umgebung({
    LEAD_WHATSAPP_AKTIV: "1",
    LEAD_WHATSAPP_KANAL: "sms",
    LEAD_WHATSAPP_FORMULARE: "form-v11",
    LEAD_WHATSAPP_TERMIN_URL: URL_ECHT,
    SEVEN_API_KEY: "test-schluessel",
    SEVEN_API_BASE: srv.basis,
  });
});

function lead(db: Attrappe, id = "1234567890123456", alterMin = 6, extra: object = {}) {
  return db.kontakt({ meta_lead_id: id, created_at: new Date(jetzt.getTime() - alterMin * min).toISOString(), ...extra });
}
const smsBodies = () => srv.nur("/api/sms").map((a) => a.body as { to: string; text: string; from: string });

test("Betriebsart sms: Termin-SMS mit Link an den Lead, keine WhatsApp", async () => {
  const db = new Attrappe(uhr);
  const k = lead(db);
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.kanal, "sms");
  assert.equal(r.smsLink, 1);
  assert.equal(r.gesendetLink, 0);
  assert.equal(srv.nur("/api/waba/messages").length, 0);
  const [b] = smsBodies();
  assert.equal(b.to, "+4915731234567");
  assert.equal(b.from, "ADVIS");
  assert.equal(
    b.text,
    "Hey Max, hier ist Sebastian von ADVIS Finanz.\n\n" +
      "Danke, dass du dich über unsere Anzeige auf Instagram eingetragen hast.\n\n" +
      `Such dir hier gern einen Termin für unser Erstgespräch aus:\n${URL_ECHT}?utm_content=1234567890123456\n\n` +
      "Ich melde mich auch noch kurz telefonisch bei dir.\n\nViele Grüße\nSebastian",
  );
  const z = db.zeilen[0];
  assert.deepEqual([z.kanal, z.art, z.status, z.msg_id, z.erledigt], ["sms", "termin_link", "gesendet", "sms-1", false]);
  assert.deepEqual(db.timeline, [{ contactId: k.id, text: "Automatische SMS gesendet: Terminlink" }]);
  // Zweiter Lauf: nichts doppelt.
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/sms").length, 1);
});

test("Betriebsart sms: Dank-SMS mit Tag und Uhrzeit", async () => {
  const db = new Attrappe(uhr);
  const k = lead(db);
  db.buchung({ start_time: TERMIN, contact_id: k.id });
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.smsDanke, 1);
  assert.equal(
    smsBodies()[0].text,
    "Hey Max, hier ist Sebastian von ADVIS Finanz.\n\n" +
      "Danke, dass du dich über unsere Anzeige auf Instagram eingetragen und gleich einen Termin gebucht hast: Donnerstag, 3. Dezember um 14:30 Uhr.\n\n" +
      "Ich melde mich vorher noch kurz telefonisch bei dir.\n\nViele Grüße\nSebastian",
  );
  assert.equal(db.timeline[0].text, "Automatische SMS gesendet: Terminbestätigung");
  assert.equal(srv.nur("/api/waba/messages").length, 0);
});

test("Länge: echter Link (103 Zeichen), längster Vorname, Instagram → höchstens 3 SMS-Teile, nur GSM-7", () => {
  const id = "1234567890123456";
  const link = `${URL_ECHT}?utm_content=${id}`;
  assert.equal(link.length, 103);
  const vorname = "Maximiliane Charlotte Sophieee";
  assert.equal(vorname.length, 30);
  assert.equal(anredeSms(vorname).length, 20, "Vorname in SMS auf 20 Zeichen gekürzt");
  const t = smsText("termin_link", [vorname], URL_ECHT, id, "Instagram")!;
  console.log(`[Länge] SMS_LINK längster Fall: ${t.length} Zeichen`);
  assert.ok(t.length <= 459, `${t.length} Zeichen`);
  assert.deepEqual(nurGsm(t), []);
  assert.ok(t.startsWith(`Hey ${anredeSms(vorname)}, `));
  assert.ok(t.includes(`:\n${link}\n\n`));
  // Dank-SMS mit dem längsten Tag, den tagLang() im Jahr erzeugt.
  let tag = "";
  for (let x = Date.UTC(2027, 0, 1, 11); x < Date.UTC(2028, 0, 1); x += 86400_000) {
    const s = tagLang(new Date(x));
    if (s.length > tag.length) tag = s;
  }
  const d = smsText("termin_danke", [vorname, tag, "14:30"], null, id, "Instagram")!;
  console.log(`[Länge] SMS_DANKE längster Fall: ${d.length} Zeichen (Tag „${tag}“)`);
  assert.ok(d.length <= 459, `${d.length} Zeichen`);
  assert.deepEqual(nurGsm(d), []);
});

test("Leadquelle: nur Instagram oder Facebook, sonst ohne Ortsangabe", () => {
  for (const q of [null, undefined, "", "TikTok", "instagram", "Webseite"]) {
    const t = smsText("termin_link", ["Max"], URL_ECHT, "1", q)!;
    assert.match(t, /Danke, dass du dich über unsere Anzeige eingetragen hast\./, String(q));
    assert.doesNotMatch(t, /auf \{\{quelle\}\}|\{\{quelle\}\}| auf  |  /, String(q));
    const d = smsText("termin_danke", ["Max", "Donnerstag, 3. Dezember", "14:30"], null, "1", q)!;
    assert.match(d, /über unsere Anzeige eingetragen und gleich einen Termin gebucht hast: Donnerstag/, String(q));
    assert.doesNotMatch(d, /\{\{quelle\}\}|  /, String(q));
  }
  assert.match(smsText("termin_link", ["Max"], URL_ECHT, "1", "Facebook")!, /Anzeige auf Facebook eingetragen/);
});

test("Lauf liest die Leadquelle: Facebook-Lead bekommt „auf Facebook“, ohne Quelle ohne Ortsangabe", async () => {
  const db = new Attrappe(uhr);
  lead(db, "1111111111111111", 6, { leadquelle: "Facebook" });
  lead(db, "2222222222222222", 7, { leadquelle: null, telefon: "+4915799999999" });
  await leadWhatsappLauf(db.lauf, jetzt);
  const texte = smsBodies().map((b) => b.text);
  assert.equal(texte.length, 2);
  assert.ok(texte.some((t) => t.includes("Anzeige auf Facebook eingetragen")));
  assert.ok(texte.some((t) => t.includes("über unsere Anzeige eingetragen hast.")));
});

test("ohne LEAD_WHATSAPP_TERMIN_URL: Termin-SMS nicht gesendet, Lead nicht verbraucht, Dank geht", async () => {
  delete process.env.LEAD_WHATSAPP_TERMIN_URL;
  const db = new Attrappe(uhr);
  lead(db, "1111111111111111");
  lead(db, "2222222222222222", 7, { telefon: "+4915799999999" });
  const mitTermin = lead(db, "3333333333333333", 8, { telefon: "+4915788888888" });
  db.buchung({ start_time: TERMIN, contact_id: mitTermin.id });
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.smsLink, 0);
  assert.equal(r.smsDanke, 1);
  assert.equal(r.fehler.filter((f) => /TERMIN_URL/.test(f)).length, 1, "Fehler genau einmal je Lauf");
  assert.deepEqual(db.zeilen.map((z) => [z.meta_lead_id, z.art]), [["3333333333333333", "termin_danke"]]);
  // URL nachgetragen: Termin-SMS gehen raus.
  process.env.LEAD_WHATSAPP_TERMIN_URL = URL_ECHT;
  jetzt = new Date(jetzt.getTime() + 5 * min);
  const r2 = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r2.smsLink, 2);
});

test("Nachtruhe: Termin-SMS erst um 7 Uhr", async () => {
  const db = new Attrappe(uhr);
  jetzt = new Date("2026-12-01T22:06:00Z"); // 23:06 Berlin
  lead(db);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/sms").length, 0);
  jetzt = new Date("2026-12-02T06:00:00Z"); // 07:00 Berlin
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/sms").length, 1);
});

test("Zustellprüfung: zugestellt", async () => {
  const db = new Attrappe(uhr);
  lead(db);
  await leadWhatsappLauf(db.lauf, jetzt);
  statusAntwort = (a) => ({ json: [{ id: a.query.get("msg_id"), status: "DELIVERED" }] });
  jetzt = new Date(jetzt.getTime() + 5 * min);
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/status")[0].query.get("msg_id"), "sms-1");
  assert.equal(r.zugestellt, 1);
  assert.deepEqual([db.zeilen[0].status, db.zeilen[0].anbieter_status, db.zeilen[0].erledigt], ["zugestellt", "DELIVERED", true]);
});

test("Zustellprüfung: fehlgeschlagen wird nur vermerkt, nichts nachgesendet", async () => {
  const db = new Attrappe(uhr);
  lead(db);
  await leadWhatsappLauf(db.lauf, jetzt);
  statusAntwort = () => ({ json: [{ id: "sms-1", status: "NOTDELIVERED" }] });
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.deepEqual([db.zeilen[0].status, db.zeilen[0].anbieter_status, db.zeilen[0].erledigt], ["fehlgeschlagen", "NOTDELIVERED", true]);
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/sms").length, 1, "keine zweite SMS");
  assert.equal(srv.nur("/api/waba/messages").length, 0);
});

test("Zustellprüfung: nach 6 Stunden ohne Ergebnis erledigt", async () => {
  const db = new Attrappe(uhr);
  lead(db);
  await leadWhatsappLauf(db.lauf, jetzt);
  jetzt = new Date(jetzt.getTime() + 6 * 3600_000 + min);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.deepEqual([db.zeilen[0].status, db.zeilen[0].erledigt], ["gesendet", true]);
});

test("seven lehnt die SMS ab: fehlgeschlagen, kein zweiter Versuch", async () => {
  const db = new Attrappe(uhr);
  lead(db);
  smsAntwort = () => ({ json: { success: "201", messages: [{ success: false, error_text: "Ungültiger Empfänger" }] } });
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.smsLink, 0);
  assert.deepEqual([db.zeilen[0].status, db.zeilen[0].erledigt], ["fehlgeschlagen", true]);
  assert.match(db.zeilen[0].grund ?? "", /Ungültiger Empfänger/);
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/sms").length, 1);
});

test("Schlüsselfehler (902): Reservierung freigegeben, Lauf stoppt, nächster Lauf sendet", async () => {
  const db = new Attrappe(uhr);
  lead(db, "1111111111111111");
  lead(db, "2222222222222222", 7, { telefon: "+4915799999999" });
  smsAntwort = () => ({ json: { success: "902" } });
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/sms").length, 1);
  assert.equal(db.zeilen.length, 0);
  assert.equal(r.fehler.length, 1);
  smsAntwort = () => ({ json: { success: "100", messages: [{ id: `ok-${srv.nur("/api/sms").length}`, success: true }] } });
  jetzt = new Date(jetzt.getTime() + 5 * min);
  const r2 = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r2.smsLink, 2);
});

test("Wechsel sms → whatsapp: dieselbe Art nicht noch einmal, Dank per WhatsApp schon", async () => {
  const db = new Attrappe(uhr);
  const k = lead(db);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/sms").length, 1);
  process.env.LEAD_WHATSAPP_KANAL = "whatsapp";
  process.env.LEAD_WHATSAPP_FROM = "+49 170 0000000";
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.nur("/api/waba/messages").length, 0, "kein zweiter Terminlink per WhatsApp");
  db.buchung({ start_time: TERMIN, contact_id: k.id });
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await leadWhatsappLauf(db.lauf, jetzt);
  const wa = srv.nur("/api/waba/messages");
  assert.equal(wa.length, 1);
  assert.equal((wa[0].body as { template: string }).template, "advis_termin_danke");
});

test("Formular nicht freigegeben oder nicht aktiv → auch per SMS nichts", async () => {
  const db = new Attrappe(uhr);
  lead(db, "1111111111111111", 6, { meta_formular_id: "form-v10" });
  await leadWhatsappLauf(db.lauf, jetzt);
  process.env.LEAD_WHATSAPP_AKTIV = "0";
  lead(db, "2222222222222222", 6, { telefon: "+4915799999999" });
  await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(srv.anfragen.length, 0);
});

test("ohne SEVEN_API_KEY: bestehende Fehlermeldung, kein Versand", async () => {
  delete process.env.SEVEN_API_KEY;
  const db = new Attrappe(uhr);
  lead(db);
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.match(r.fehler[0], /SEVEN_API_KEY/);
  assert.equal(srv.anfragen.length, 0);
});

test("LEAD_WHATSAPP_KANAL: unbekannter Wert → whatsapp mit Hinweis", async () => {
  assert.equal(waConfig({ LEAD_WHATSAPP_KANAL: "SMS" }).kanal, "sms");
  assert.equal(waConfig({}).kanal, "whatsapp");
  const c = waConfig({ LEAD_WHATSAPP_KANAL: "telegram" });
  assert.equal(c.kanal, "whatsapp");
  assert.match(c.kanalWarnung ?? "", /telegram/);
  process.env.LEAD_WHATSAPP_KANAL = "telegram";
  process.env.LEAD_WHATSAPP_FROM = "+49 170 0000000";
  const db = new Attrappe(uhr);
  lead(db);
  const r = await leadWhatsappLauf(db.lauf, jetzt);
  assert.equal(r.kanal, "whatsapp");
  assert.equal(r.hinweise.length, 1);
  assert.equal(srv.nur("/api/waba/messages").length, 1);
});

const nurGsm = (t: string) => [...t].filter((z) => !GSM7.has(z));

test("Vorname in SMS nur mit GSM-7-Zeichen", () => {
  for (const [roh, soll] of [
    // ü gehört zu GSM-7 und bleibt, nur Ş wird zu S.
    ["Şükrü", "Sükrü"],
    ["Şğıçł", "Sgicl"], // ç (klein) ist nicht in GSM-7, nur Ç
    ["Łukasz", "Lukasz"],
    ["José", "José"],
    ["Zoë", "Zoe"],
    ["Anna 😊", "Anna"],
    ["😊", "du"],
    ["Jürgen", "Jürgen"],
    ["Ðorđe", "Dorde"],
    ["Yıldız", "Yildiz"],
    ["Søren Åberg", "Søren Åberg"],
    ["Meta-Lead", "du"],
    ["", "du"],
  ]) {
    assert.equal(anredeSms(roh), soll, roh);
    assert.deepEqual(nurGsm(anredeSms(roh)), [], roh);
  }
  // WhatsApp-Anrede bleibt unverändert.
  assert.equal(anrede("Şükrü 😊"), "Şükrü 😊");
});

test("feste SMS-Texte, Tage und Uhrzeiten liegen ganz in GSM-7", () => {
  // Platzhalter ({{1}}, {{link}}) werden ersetzt und zählen nicht.
  const ohnePlatzhalter = (t: string) => t.replace(/\{\{\w+\}\}/g, "");
  assert.deepEqual(nurGsm(ohnePlatzhalter(SMS_LINK)), []);
  assert.deepEqual(nurGsm(ohnePlatzhalter(SMS_DANKE)), []);
  // Jeder Tag eines Jahres (alle Wochentage und Monate, auch „März“) und jede Viertelstunde.
  for (let t = Date.UTC(2027, 0, 1, 11); t < Date.UTC(2028, 0, 1); t += 86400_000) {
    assert.deepEqual(nurGsm(tagLang(new Date(t))), [], tagLang(new Date(t)));
  }
  assert.equal(tagLang(new Date("2027-03-04T12:00:00Z")), "Donnerstag, 4. März");
  for (let t = Date.UTC(2027, 0, 1); t < Date.UTC(2027, 0, 2); t += 15 * 60_000) {
    assert.deepEqual(nurGsm(uhrzeit(new Date(t))), []);
  }
});

test("fertige Termin-SMS für „Şükrü“ nur GSM-7 und höchstens 3 SMS-Teile", () => {
  const t = smsText("termin_link", ["Şükrü"], URL_ECHT, "1234567890123456", "Instagram")!;
  assert.ok(t.startsWith("Hey Sükrü, "));
  assert.deepEqual(nurGsm(t), []);
  assert.ok(t.length <= 459);
  const d = smsText("termin_danke", ["Şükrü 😊", "Donnerstag, 3. Dezember", "14:30"], null, "1")!;
  assert.deepEqual(nurGsm(d), []);
});
