import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { calendlyAbgleich, ordneZu, telefonAusTeilnehmer } from "@/lib/calendly";
import { Attrappe } from "./attrappe";
import { Attrappenserver } from "./server";
import { umgebung } from "./umgebung";

const srv = new Attrappenserver();
let jetzt = new Date("2026-12-01T10:00:00Z");
const uhr = () => jetzt;
const min = 60_000;

before(async () => {
  await srv.starten();
});
after(async () => {
  await srv.stoppen();
});
beforeEach(() => {
  srv.zuruecksetzen();
  jetzt = new Date("2026-12-01T10:00:00Z");
  umgebung({
    CALENDLY_TOKEN: "test-token",
    CALENDLY_API_BASE: srv.basis,
    CALENDLY_USER_URI: "https://api.calendly.com/users/U1",
    META_LEAD_BERATER_ID: "chef",
  });
});

type Teilnehmer = Record<string, unknown>;
type Ort = { type?: string; location?: string | null };
function calendlyMit(termine: { uuid: string; start: string; teilnehmer: Teilnehmer[]; art?: string; ort?: Ort }[]) {
  srv.regeln.push((a) => {
    if (a.pfad === "/scheduled_events") {
      return {
        json: {
          collection: termine.map((t) => ({
            uri: `https://api.calendly.com/scheduled_events/${t.uuid}`,
            start_time: t.start,
            event_type: t.art ?? "https://api.calendly.com/event_types/BERATUNG",
            ...(t.ort ? { location: t.ort } : {}),
            created_at: jetzt.toISOString(),
            status: "active",
          })),
          pagination: { next_page_token: null },
        },
      };
    }
    const m = a.pfad.match(/^\/scheduled_events\/([^/]+)\/invitees$/);
    if (m) {
      const t = termine.find((x) => x.uuid === m[1]);
      return { json: { collection: t?.teilnehmer ?? [] } };
    }
    return undefined;
  });
}

const START = "2026-12-03T13:30:00.000Z";

test("Anfrage an Calendly: richtiger Pfad, Token, Filter", async () => {
  const db = new Attrappe(uhr);
  calendlyMit([]);
  const r = await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(r.zustand, "ok");
  const a = srv.nur("/scheduled_events")[0];
  assert.equal(a.kopf.authorization, "Bearer test-token");
  assert.equal(a.query.get("user"), "https://api.calendly.com/users/U1");
  assert.equal(a.query.get("status"), "active");
  assert.equal(a.query.get("min_start_time"), "2026-11-29T10:00:00.000Z");
  assert.equal(a.query.get("count"), "100");
});

test("Zuordnung über utm_content, mit Timeline und Meldung an den Berater", async () => {
  const db = new Attrappe(uhr);
  const k = db.kontakt({ meta_lead_id: "L1", created_at: new Date(jetzt.getTime() - 60 * min).toISOString(), email: "andere@x.de" });
  calendlyMit([{ uuid: "E1", start: START, teilnehmer: [{ uri: "inv/1", email: "max@x.de", name: "Max M", status: "active", created_at: jetzt.toISOString(), tracking: { utm_content: "L1" } }] }]);
  const r = await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(r.neu, 1);
  assert.equal(r.zugeordnet, 1);
  assert.equal(db.buchungen[0].contact_id, k.id);
  assert.equal(db.buchungen[0].zugeordnet_ueber, "lead_id");
  assert.deepEqual(db.timeline, [{ contactId: k.id, text: "Termin über Calendly gebucht: Do., 03.12.2026, 14:30 Uhr" }]);
  assert.equal(db.meldungen.length, 1);
  assert.equal(db.meldungen[0].empfaengerId, "berater-1");
  // Zweiter Lauf: Termin bekannt → keine Teilnehmer-Abfrage, keine zweite Meldung.
  srv.anfragen = [];
  await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(srv.anfragen.filter((a) => a.pfad.endsWith("/invitees")).length, 0);
  assert.equal(db.meldungen.length, 1);
  assert.equal(db.timeline.length, 1);
});

test("Zuordnung über E-Mail ohne Groß/Klein", async () => {
  const db = new Attrappe(uhr);
  const k = db.kontakt({ meta_lead_id: "L2", created_at: jetzt.toISOString(), email: "Max.Muster@Example.de" });
  calendlyMit([{ uuid: "E2", start: START, teilnehmer: [{ uri: "inv/2", email: "MAX.muster@example.DE", status: "active" }] }]);
  await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(db.buchungen[0].email, "max.muster@example.de");
  assert.equal(db.buchungen[0].contact_id, k.id);
  assert.equal(db.buchungen[0].zugeordnet_ueber, "email");
});

test("Zuordnung über Telefon, verschiedene Schreibweisen", async () => {
  const db = new Attrappe(uhr);
  const k = db.kontakt({ meta_lead_id: "L3", created_at: jetzt.toISOString(), telefon: "+4915731234567" });
  calendlyMit([
    { uuid: "E3", start: START, teilnehmer: [{ uri: "inv/3", email: "a@b.de", text_reminder_number: "0157 3123-4567" }] },
    {
      uuid: "E4",
      start: START,
      teilnehmer: [{ uri: "inv/4", email: "c@d.de", questions_and_answers: [{ question: "Wie viel?", answer: "100" }, { question: "Deine Handynummer", answer: "+49 (0)1573 1234567" }] }],
    },
  ]);
  await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(db.buchungen.length, 2);
  for (const b of db.buchungen) {
    assert.equal(b.telefon, "+4915731234567");
    assert.equal(b.contact_id, k.id);
    assert.equal(b.zugeordnet_ueber, "telefon");
  }
});

test("kein Treffer → nicht zugeordnet, nach 30 Min. genau eine Meldung", async () => {
  const db = new Attrappe(uhr);
  db.kontakt({ meta_lead_id: "L4", created_at: jetzt.toISOString(), email: "x@y.de", telefon: "+491701111111" });
  calendlyMit([{ uuid: "E5", start: START, teilnehmer: [{ uri: "inv/5", name: "Fremd", email: "fremd@z.de", text_reminder_number: "+491702222222" }] }]);
  await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(db.buchungen[0].contact_id, null);
  assert.equal(db.meldungen.length, 0, "noch keine Meldung (Lead könnte noch kommen)");
  jetzt = new Date(jetzt.getTime() + 31 * min);
  await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(db.meldungen.length, 1);
  assert.equal(db.meldungen[0].empfaengerId, "chef");
  assert.match(db.meldungen[0].titel, /ohne passenden Lead: Fremd/);
  jetzt = new Date(jetzt.getTime() + 5 * min);
  await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(db.meldungen.length, 1, "genau einmal");
});

test("mehrere Treffer → der jüngste Kontakt", () => {
  const kontakte = [
    { id: "alt", meta_lead_id: "A", email: "m@x.de", telefon: null, created_at: "2026-11-20T10:00:00Z", berater_id: null, name: "" },
    { id: "neu", meta_lead_id: "B", email: "m@x.de", telefon: null, created_at: "2026-11-28T10:00:00Z", berater_id: null, name: "" },
  ];
  assert.equal(ordneZu({ utm_content: null, email: "M@x.de", telefon: null }, kontakte)?.kontakt.id, "neu");
  // utm_content schlägt E-Mail
  assert.equal(ordneZu({ utm_content: "A", email: "m@x.de", telefon: null }, kontakte)?.kontakt.id, "alt");
  assert.equal(ordneZu({ utm_content: "Z", email: null, telefon: null }, kontakte), null);
});

test("Telefon aus dem Teilnehmer", () => {
  assert.equal(telefonAusTeilnehmer({ uri: "x", text_reminder_number: null, questions_and_answers: [{ question: "Betrag", answer: "5000" }] }), null);
  assert.equal(telefonAusTeilnehmer({ uri: "x", questions_and_answers: [{ question: "Sonstiges", answer: "0170 1234567" }] }), "+491701234567");
});

test("Calendly-Fehler → Zustand fehler, ohne Token im Text", async () => {
  const db = new Attrappe(uhr);
  srv.regeln.push(() => ({ status: 500, json: { message: "kaputt" } }));
  const r = await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(r.zustand, "fehler");
  assert.match(r.fehler ?? "", /Calendly 500: kaputt/);
  assert.doesNotMatch(r.fehler ?? "", /test-token/);
});

test("ohne Token → aus, keine Anfrage", async () => {
  umgebung({ CALENDLY_API_BASE: srv.basis });
  const db = new Attrappe(uhr);
  const r = await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(r.zustand, "aus");
  assert.equal(srv.anfragen.length, 0);
});

test("abgesagter Termin fällt aus der Liste → Buchung canceled", async () => {
  const db = new Attrappe(uhr);
  db.buchung({ start_time: START, event_uri: "https://api.calendly.com/scheduled_events/WEG", status: "active" });
  calendlyMit([]);
  const r = await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(r.abgesagt, 1);
  assert.equal(db.buchungen[0].status, "canceled");
});

test("CALENDLY_TERMINART: nur Termine dieser Art speichern, Absagen nur für diese", async () => {
  process.env.CALENDLY_TERMINART = "https://api.calendly.com/event_types/BERATUNG, https://api.calendly.com/event_types/RUECKRUF";
  const db = new Attrappe(uhr);
  // Gespeicherte Buchung einer anderen Art, Termin nicht mehr in der Liste: wird nicht angefasst.
  db.buchung({ start_time: START, event_uri: "https://api.calendly.com/scheduled_events/ALT", event_type: "https://api.calendly.com/event_types/PRIVAT" });
  calendlyMit([
    { uuid: "B1", start: START, teilnehmer: [{ uri: "inv/b1", email: "a@b.de" }] },
    { uuid: "P1", start: START, art: "https://api.calendly.com/event_types/PRIVAT", teilnehmer: [{ uri: "inv/p1", email: "privat@b.de" }] },
  ]);
  const r = await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(r.hinweis, null);
  assert.equal(r.termine, 1);
  assert.deepEqual(srv.anfragen.filter((a) => a.pfad.endsWith("/invitees")).map((a) => a.pfad), ["/scheduled_events/B1/invitees"]);
  assert.deepEqual(db.buchungen.map((b) => b.invitee_uri).sort(), ["inv-1", "inv/b1"]);
  assert.equal(db.buchungen.find((b) => b.invitee_uri === "inv/b1")?.event_type, "https://api.calendly.com/event_types/BERATUNG");
  assert.equal(r.abgesagt, 0);
  assert.equal(db.buchungen.find((b) => b.invitee_uri === "inv-1")?.status, "active");
});

test("ohne CALENDLY_TERMINART: alle Termine, mit Hinweis (kein Fehler)", async () => {
  const db = new Attrappe(uhr);
  calendlyMit([{ uuid: "P2", start: START, art: "https://api.calendly.com/event_types/PRIVAT", teilnehmer: [{ uri: "inv/p2" }] }]);
  const r = await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(r.zustand, "ok");
  assert.match(r.hinweis ?? "", /CALENDLY_TERMINART nicht gesetzt/);
  assert.equal(db.buchungen.length, 1);
});

test("Aufräumen: Buchungen ohne Kontakt nach 14 Tagen löschen, zugeordnete bleiben", async () => {
  const db = new Attrappe(uhr);
  const alt = new Date(jetzt.getTime() - 15 * 86400_000).toISOString();
  db.buchung({ start_time: START, created_at: alt });
  db.buchung({ start_time: START, created_at: alt, contact_id: "k-X" });
  db.buchung({ start_time: START, created_at: new Date(jetzt.getTime() - 13 * 86400_000).toISOString() });
  calendlyMit([]);
  const r = await calendlyAbgleich(db.calendly, jetzt);
  assert.equal(r.geloescht, 1);
  assert.equal(db.buchungen.length, 2);
  assert.ok(db.buchungen.every((b) => b.contact_id || b.created_at > alt));
});

test("Terminform „Gastgeber ruft an“: Nummer aus dem Termin, Zuordnung über Telefon", async () => {
  const db = new Attrappe(uhr);
  const k = db.kontakt({ meta_lead_id: "L9", created_at: jetzt.toISOString(), telefon: "+4915731234567", email: "lead@x.de" });
  calendlyMit([
    // outbound_call schlägt die SMS-Erinnerungsnummer
    { uuid: "O1", start: START, ort: { type: "outbound_call", location: "0157 3123 4567" }, teilnehmer: [{ uri: "inv/o1", email: "anders@y.de", text_reminder_number: "+491709999999" }] },
    // zoom: location ist keine Telefonnummer, auch wenn Ziffern drinstehen
    { uuid: "Z1", start: START, ort: { type: "zoom", location: "+4915731234567" }, teilnehmer: [{ uri: "inv/z1", email: "zoom@y.de" }] },
    { uuid: "I1", start: START, ort: { type: "inbound_call", location: "+4915731234567" }, teilnehmer: [{ uri: "inv/i1", email: "rein@y.de" }] },
  ]);
  await calendlyAbgleich(db.calendly, jetzt);
  const o = db.buchungen.find((b) => b.invitee_uri === "inv/o1")!;
  assert.equal(o.telefon, "+4915731234567");
  assert.equal(o.contact_id, k.id);
  assert.equal(o.zugeordnet_ueber, "telefon");
  for (const uri of ["inv/z1", "inv/i1"]) {
    const b = db.buchungen.find((x) => x.invitee_uri === uri)!;
    assert.equal(b.telefon, null, uri);
    assert.equal(b.contact_id, null, uri);
  }
});

test("outbound_call ohne gültige Nummer → weiter mit SMS-Erinnerung", () => {
  assert.equal(
    telefonAusTeilnehmer({ uri: "x", text_reminder_number: "0170 1234567" }, { location: { type: "outbound_call", location: "bitte anrufen" } }),
    "+491701234567",
  );
  // Gruppentermin: die eine Nummer im Termin gehört keinem bestimmten Teilnehmer.
  assert.equal(telefonAusTeilnehmer({ uri: "x" }, { location: { type: "outbound_call", location: "0170 1234567" } }, false), null);
});
