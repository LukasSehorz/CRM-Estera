import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { eingangLesen, whatsappEingang } from "@/lib/lead-whatsapp";
import { Attrappe } from "./attrappe";
import { umgebung } from "./umgebung";

const uhr = () => new Date("2026-12-01T10:00:00Z");
beforeEach(() => umgebung({ SEVEN_WEBHOOK_SECRET: "geheim-123" }));

const wa = (text: string, sender = "4915731234567") => ({ webhook_event: "wa_mo", data: { sender, text, message_type: "WA" } });

test("STOPP sperrt die Nummer und schreibt in die Timeline", async () => {
  const db = new Attrappe(uhr);
  const k = db.kontakt({ meta_lead_id: "L1", created_at: uhr().toISOString(), telefon: "0157 31234567" });
  const r = await whatsappEingang("geheim-123", wa("  Stopp! "), db.wa);
  assert.deepEqual(r, { status: 200, gesperrt: true });
  assert.equal(db.sperre.has("+4915731234567"), true);
  assert.equal(db.timeline.length, 1);
  assert.equal(db.timeline[0].contactId, k.id);
  for (const w of ["STOP", "abmelden.", "Abbestellen"]) {
    assert.equal((await whatsappEingang("geheim-123", wa(w, "436641234567"), db.wa)).gesperrt, true, w);
  }
  assert.equal(db.sperre.has("+436641234567"), true);
});

test("falsches oder fehlendes Geheimnis → 403", async () => {
  const db = new Attrappe(uhr);
  assert.equal((await whatsappEingang("falsch", wa("STOPP"), db.wa)).status, 403);
  assert.equal((await whatsappEingang(null, wa("STOPP"), db.wa)).status, 403);
  umgebung({});
  assert.equal((await whatsappEingang("", wa("STOPP"), db.wa)).status, 403);
  assert.equal((await whatsappEingang("geheim-123", wa("STOPP"), db.wa)).status, 403);
  assert.equal(db.sperre.size, 0);
});

test("normaler Text oder anderes Ereignis sperrt nicht", async () => {
  const db = new Attrappe(uhr);
  for (const t of ["Hallo, passt Donnerstag?", "stopp bitte nicht", "Bitte STOPP"]) {
    const r = await whatsappEingang("geheim-123", wa(t), db.wa);
    assert.deepEqual(r, { status: 200, gesperrt: false }, t);
  }
  assert.equal((await whatsappEingang("geheim-123", { webhook_event: "dlr", data: { text: "STOPP" } }, db.wa)).gesperrt, false);
  assert.equal((await whatsappEingang("geheim-123", "kein objekt", db.wa)).gesperrt, false);
  assert.equal(db.sperre.size, 0);
  assert.equal(db.timeline.length, 0);
});

test("Webhook als Formular statt JSON", async () => {
  const db = new Attrappe(uhr);
  const form1 = new URLSearchParams({ webhook_event: "wa_mo", "data[sender]": "4915731234567", "data[text]": "STOPP" }).toString();
  assert.equal((await whatsappEingang("geheim-123", eingangLesen(form1), db.wa)).gesperrt, true);
  const form2 = new URLSearchParams({ webhook_event: "wa_mo", sender: "436641234567", text: "stop" }).toString();
  assert.equal((await whatsappEingang("geheim-123", eingangLesen(form2), db.wa)).gesperrt, true);
  const form3 = new URLSearchParams({ webhook_event: "wa_mo", data: JSON.stringify({ sender: "41791234567", text: "Abmelden" }) }).toString();
  assert.equal((await whatsappEingang("geheim-123", eingangLesen(form3), db.wa)).gesperrt, true);
  assert.deepEqual([...db.sperre.keys()].sort(), ["+41791234567", "+436641234567", "+4915731234567"]);
  const normal = new URLSearchParams({ webhook_event: "wa_mo", "data[sender]": "4915700000000", "data[text]": "Hallo" }).toString();
  assert.equal((await whatsappEingang("geheim-123", eingangLesen(normal), db.wa)).gesperrt, false);
});

test("eingangLesen: JSON zuerst, leer → null", () => {
  assert.deepEqual(eingangLesen(JSON.stringify(wa("STOPP"))), wa("STOPP"));
  assert.equal(eingangLesen(""), null);
  assert.deepEqual(eingangLesen("webhook_event=wa_mo&data%5Bsender%5D=49157&data%5Btext%5D=Hi"), {
    webhook_event: "wa_mo",
    data: { sender: "49157", text: "Hi" },
  });
});
