import { test } from "node:test";
import assert from "node:assert/strict";
import { istOeffentlicherPfad } from "@/lib/oeffentliche-pfade";

test("Webhooks ohne Anmeldung erreichbar, alles andere nicht", () => {
  for (const p of ["/api/meta/sync", "/api/meta/webhook", "/api/meta/sms-status", "/api/whatsapp/eingang", "/design-preview", "/dev-login"]) {
    assert.equal(istOeffentlicherPfad(p), true, p);
  }
  for (const p of ["/api/irgendwas", "/kontakte", "/api/whatsapp", "/api/metadaten", "/dashboard", "/"]) {
    assert.equal(istOeffentlicherPfad(p), false, p);
  }
});
