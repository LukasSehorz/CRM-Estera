import { test } from "node:test";
import assert from "node:assert/strict";
import { gleicheNummer, normalisiereTelefon } from "@/lib/telefon";

test("deutsche Schreibweisen werden E.164", () => {
  const soll = "+4915731234567";
  for (const roh of [
    "01573 1234567",
    "01573/1234567",
    "(01573) 123-4567",
    "0049 1573 1234567",
    "+49 1573 1234567",
    "+49 (0)1573 1234567",
    "0049 (0) 1573 1234567",
    "4915731234567",
    "+49 01573 1234567",
    " +49-1573-123 45 67 ",
  ]) {
    assert.equal(normalisiereTelefon(roh), soll, roh);
  }
});

test("Österreich und Schweiz bleiben", () => {
  assert.equal(normalisiereTelefon("+43 664 1234567"), "+436641234567");
  assert.equal(normalisiereTelefon("0041 79 123 45 67"), "+41791234567");
  assert.equal(normalisiereTelefon("+41 (0)79 123 45 67"), "+41791234567");
});

test("Unbrauchbares → null", () => {
  for (const roh of [null, undefined, "", "   ", "abc", "100", "0157", "+49 123", "+1234567890123456", "491573", "15731234567", "+0157123456"]) {
    assert.equal(normalisiereTelefon(roh as string | null | undefined), null, String(roh));
  }
});

test("gleicheNummer vergleicht normalisiert", () => {
  assert.equal(gleicheNummer("0157 31234567", "+49 1573 1234567"), true);
  assert.equal(gleicheNummer("0157 31234567", "0157 31234568"), false);
  assert.equal(gleicheNummer(null, null), false);
  assert.equal(gleicheNummer("abc", "abc"), false);
});
