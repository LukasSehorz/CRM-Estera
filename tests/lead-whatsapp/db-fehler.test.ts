import { test } from "node:test";
import assert from "node:assert/strict";
import { fehltSpalte, mitSpaltenErsatz } from "@/lib/db-fehler";

test("fehlende Spalte erkennen (PostgREST und Postgres)", () => {
  assert.equal(fehltSpalte({ code: "PGRST204", message: "Could not find the 'meta_formular_id' column of 'contacts' in the schema cache" }, "meta_formular_id"), true);
  assert.equal(fehltSpalte({ code: "42703", message: 'column "meta_formular_id" of relation "contacts" does not exist' }, "meta_formular_id"), true);
  assert.equal(fehltSpalte({ code: "PGRST204", message: "Could not find the 'andere' column" }, "meta_formular_id"), false);
  assert.equal(fehltSpalte({ code: "23505", message: "meta_formular_id" }, "meta_formular_id"), false);
  assert.equal(fehltSpalte(null, "meta_formular_id"), false);
});

test("Lead-Import ohne Migration: einmal ohne die Spalte wiederholen, warnen", async () => {
  const aufrufe: boolean[] = [];
  const warnungen: string[] = [];
  const r = await mitSpaltenErsatz(
    "meta_formular_id",
    async (ohne) => {
      aufrufe.push(ohne);
      return ohne
        ? { data: { id: "k1" }, error: null }
        : { data: null, error: { code: "PGRST204", message: "Could not find the 'meta_formular_id' column of 'contacts' in the schema cache" } };
    },
    (t) => warnungen.push(t),
  );
  assert.deepEqual(aufrufe, [false, true]);
  assert.deepEqual(r.data, { id: "k1" });
  assert.equal(warnungen.length, 1);
});

test("andere Fehler und Erfolg: kein zweiter Versuch", async () => {
  for (const antwort of [{ data: null, error: { code: "23505", message: "duplicate" } }, { data: { id: "k" }, error: null }]) {
    const aufrufe: boolean[] = [];
    const r = await mitSpaltenErsatz("meta_formular_id", async (ohne) => {
      aufrufe.push(ohne);
      return antwort;
    }, () => {});
    assert.deepEqual(aufrufe, [false]);
    assert.equal(r, antwort);
  }
});
