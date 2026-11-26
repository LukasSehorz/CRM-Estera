# Automatische WhatsApp an neue Meta-Leads

Ein Lead trägt sich im Meta-Sofortformular ein. Auf der Dankeseite kann er über
einen Knopf direkt einen Termin in Calendly buchen. 5 bis 10 Minuten nach dem
Eintrag bekommt er automatisch eine WhatsApp:

- **Weg A „termin_danke“**: schon gebucht → Dank mit Tag und Uhrzeit, ohne Link.
  Darf rund um die Uhr raus.
- **Weg B „termin_link“**: nicht gebucht → Nachricht mit Knopf zu Calendly.
  Nur zwischen 7 und 22 Uhr (Berlin); wer um 23 Uhr kommt, bekommt sie um 7 Uhr.
- Bucht er später (z. B. über den Knopf aus Weg B), kommt einmal Weg A hinterher.
- Jede der zwei Nachrichten höchstens einmal je Lead.
- Scheitert die WhatsApp, geht einmal eine kurze SMS raus (eigener Text, siehe unten).
- Wer **STOPP** (oder STOP, ABMELDEN, ABBESTELLEN) per WhatsApp schreibt, bekommt
  nichts mehr.
- Die Nachrichten nennen STOPP nicht mehr (Wunsch des Auftraggebers). Der Widerrufsweg
  steht in der Einwilligung des Formulars; eine STOPP-Antwort wird weiter verarbeitet.

**Rechtliche Schranke:** Nachrichten gehen nur an Leads aus Formularen, deren
ID in `LEAD_WHATSAPP_FORMULARE` steht (die Einwilligung dort nennt WhatsApp).
Das gilt für beide Wege und für den SMS-Ersatz. Leere Liste = niemand.

## Ablauf im Code

- `/api/meta/sync` (alle 5 Min.) ruft nach Lead-Abgleich und SMS-Nachfassen
  `leadWhatsappLauf()` auf (`src/lib/lead-whatsapp.ts`), in eigenem try/catch.
  Das Ergebnis steht in der JSON-Antwort unter `whatsapp`.
- Der Lauf holt zuerst neue Calendly-Buchungen (`src/lib/calendly.ts`) und ordnet
  sie Leads zu: `utm_content` = Lead-ID (sicher), sonst gleiche E-Mail, sonst
  gleiche Telefonnummer; nur Kontakte der letzten 30 Tage, bei mehreren der jüngste.
  Zugeordnet: Timeline-Eintrag und In-App-Meldung an den Berater. Ohne passenden
  Lead (nach 30 Min.): einmal eine In-App-Meldung an `META_LEAD_BERATER_ID`.
  Das läuft auch, wenn die WhatsApp aus ist.
- Danach Zustellprüfung, ausstehender SMS-Ersatz, dann neue Nachrichten.
- Die Entscheidung je Lead trifft `entscheide()` (reine Funktion, getestet).
- Doppel-Schutz: Die Zeile in `meta_lead_whatsapp` wird **vor** dem Senden
  angelegt (Status `reserviert`), eindeutig je Lead/Art/Kanal. Zwei gleichzeitige
  Läufe senden so nie doppelt. Bricht ein Lauf zwischen Reservieren und Ergebnis
  ab, wird die Zeile nach 10 Min. als „Ergebnis unklar“ geschlossen und **nicht**
  neu gesendet.
- Schutz beim Einschalten: Wer schon länger als `LEAD_WHATSAPP_MAX_ALTER_STD`
  hätte bedient werden können (gerechnet ab dem ersten möglichen Versandzeitpunkt,
  bei Weg B also ab 7 Uhr) und noch nichts bekommen hat, bekommt nichts mehr.
- Ist Calendly in einem Lauf nicht abfragbar, wartet Weg B bis zum Lead-Alter
  15 Min. auf eine Buchung, dann geht der Link raus („Schon gebucht? Dann ist alles
  erledigt.“). Ohne Calendly-Token geht Weg B sofort.
- Eingang STOPP: `/api/whatsapp/eingang?schluessel=…` (seven-Webhook `wa_mo`).
  Der Pfad `/api/whatsapp/` ist von der Anmeldepflicht der Middleware ausgenommen
  (`src/lib/oeffentliche-pfade.ts`); geschützt ist er durch `SEVEN_WEBHOOK_SECRET` in der Route.

## Start ohne WhatsApp Business: Betriebsart SMS

Solange der Kunde kein WhatsApp Business hat, laufen dieselben zwei Wege per **SMS**
(`LEAD_WHATSAPP_KANAL=sms`). Die Einwilligung im Formular v11 deckt SMS ab.

- Die Entscheidung ist genau dieselbe (`entscheide`): nur mit `LEAD_WHATSAPP_AKTIV=1` und
  Formular in `LEAD_WHATSAPP_FORMULARE`, 5 bis 10 Minuten nach dem Lead, Altersgrenze,
  Nachtruhe (Termin-SMS nur 7 bis 22 Uhr), Sperrliste, je Lead und Art höchstens einmal.
- Statt einer WhatsApp geht direkt eine SMS raus (Zeile `kanal = 'sms'`, erst reserviert,
  dann gesendet). `/api/waba/messages` wird nie aufgerufen; `LEAD_WHATSAPP_FROM` und das
  Recht „waba“ sind nicht nötig, nur `SEVEN_API_KEY` (Rechte „sms“, für die Zustellprüfung
  „status“).
- Texte: `SMS_LINK` (Terminlink) und `SMS_DANKE` (Dank), siehe „SMS-Texte“. Der Vorname wird
  in jeder SMS auf 20 Zeichen gekürzt und auf den SMS-Zeichensatz (GSM-7) gebracht.
- Fehlt `LEAD_WHATSAPP_TERMIN_URL`, geht keine Termin-SMS raus und es wird nichts reserviert
  (der Lead bleibt offen); der Fehler steht einmal je Lauf im Ergebnis. Dank-SMS gehen weiter.
- Lehnt seven eine SMS sofort ab: Zeile `fehlgeschlagen`, kein zweiter Versuch. Schlüssel-/
  Rechtefehler (900/902, HTTP 401/403): Reservierung wird freigegeben, der Lauf stoppt.
- Zustellprüfung über `/api/status?msg_id=…` (wie bei der Berater-SMS): DELIVERED →
  zugestellt; NOTDELIVERED/REJECTED/FAILED/EXPIRED → fehlgeschlagen (nur vermerkt, nichts
  nachgesendet); nach 6 Stunden ohne Ergebnis erledigt.
- Timeline am Kontakt: „Automatische SMS gesendet: Terminlink“ bzw. „… Terminbestätigung“.
  Ergebnis: `kanal`, `smsLink`, `smsDanke`.
- Späterer Wechsel auf `whatsapp`: Wer eine Art schon per SMS bekommen hat, bekommt dieselbe
  Art nicht noch einmal per WhatsApp (der Dank nach einer späteren Buchung kommt dann per
  WhatsApp).

Variablen für den Start:

```
LEAD_WHATSAPP_AKTIV=1
LEAD_WHATSAPP_KANAL=sms
LEAD_WHATSAPP_FORMULARE=1843448996683167
LEAD_WHATSAPP_TERMIN_URL=https://calendly.com/sebastian-meilbeck/vermoegensverwaltung-erstgespraech
# optional, für die Dank-SMS:
CALENDLY_TOKEN=…
CALENDLY_TERMINART=<Event-Type-URI von „Vermögensverwaltung Erstgespräch“>
```

Ohne `CALENDLY_TOKEN` bekommt jeder Lead die Termin-SMS; eine Dank-SMS gibt es dann nicht,
weil das CRM von Buchungen nichts weiß. Migration 0042 vorher ausführen (siehe Einrichtung).

**Kosten:** Seit den gegliederten Texten mit Herkunftsangabe (26.11.2026) ist die Termin-SMS mit
dem echten Link rund 345 bis 375 Zeichen lang und kostet damit **3 SMS-Teile** (vorher 2; im
ungünstigsten Fall 375 Zeichen, getestet, Grenze 459). Die Dank-SMS hat rund 240 bis 285 Zeichen,
also 2 Teile.
**Antworten:** Die SMS kommt mit Absenderkennung „ADVIS“; darauf kann niemand antworten.
Eine STOPP-Antwort per SMS gibt es damit nicht; der Widerruf steht in der Einwilligung.

## Sofort-Versand (LEAD_WHATSAPP_WARTEN_MIN=0)

`LEAD_WHATSAPP_WARTEN_MIN=0` bedeutet: Sobald der Meta-Webhook den Lead angelegt hat (rund 13 Sekunden nach dem Eintrag), stößt er die Nachricht direkt für diesen Lead an (über `after()`, die Antwort an Meta wird dadurch nicht langsamer); alle Schranken (Schalter, Formular-Liste, Sperrliste, Altersgrenze, Nachtruhe für den Terminlink, Reservierung) gelten unverändert, und läuft gleichzeitig der 5-Minuten-Abgleich, geht trotzdem nur eine Nachricht raus. Folge: Calendly wird dabei nicht abgefragt, jeder bekommt zuerst den Terminlink, und wer danach über die Dankeseite bucht, bekommt mit gesetztem Calendly-Schlüssel beim nächsten Abgleich zusätzlich einmal die Dank-Nachricht, schnelle Bucher also zwei Nachrichten. Ein Wert von 2 bis 3 Minuten ist der Mittelweg: Der Lead hört schnell von uns, und wer gleich auf der Dankeseite bucht, bekommt meist nur den Dank (dann über den Abgleich, also spätestens 5 Minuten danach).

## Umgebungsvariablen (Netlify)

| Name | Inhalt |
|---|---|
| LEAD_WHATSAPP_AKTIV | nur bei genau `1` wird gesendet (Standard: aus) |
| LEAD_WHATSAPP_FORMULARE | Meta-Formular-IDs mit Komma, deren Einwilligung WhatsApp nennt. Leer → niemand |
| LEAD_WHATSAPP_FROM | Absendernummer der WhatsApp, international (z. B. `+49 170 …`) |
| SEVEN_API_KEY | besteht schon (Lead-SMS); braucht zusätzlich das Recht `waba` |
| SEVEN_API_BASE | besteht schon, nur für Tests |
| SEVEN_WEBHOOK_SECRET | frei gewählt, schützt `/api/whatsapp/eingang` (ohne → immer 403) |
| LEAD_WHATSAPP_VORLAGE_LINK | Vorlagenname Weg B (Standard `advis_termin_link`) |
| LEAD_WHATSAPP_VORLAGE_DANKE | Vorlagenname Weg A (Standard `advis_termin_danke`) |
| LEAD_WHATSAPP_SPRACHE | Sprache der Vorlagen (Standard `de`) |
| LEAD_WHATSAPP_TERMIN_URL | Calendly-Adresse ohne Parameter, nur für den SMS-Ersatz von Weg B (z. B. `https://calendly.com/sebastian-meilbeck/vermoegensverwaltung-erstgespraech`) |
| LEAD_WHATSAPP_WARTEN_MIN | Mindestalter des Leads in Minuten (Standard 5; `0` = sofort nach dem Webhook, siehe unten) |
| LEAD_WHATSAPP_MAX_ALTER_STD | Höchstalter für die erste Nachricht (Standard 12) |
| LEAD_WHATSAPP_VON / LEAD_WHATSAPP_BIS | Versandfenster Weg B, volle Stunden Berlin (Standard 7 / 22) |
| LEAD_WHATSAPP_KANAL | `whatsapp` (Standard) oder `sms` (Betriebsart SMS, siehe unten). Unbekannter Wert → `whatsapp`, mit Hinweis im Ergebnis |
| LEAD_WHATSAPP_SMS_ERSATZ | `1` (Standard) = SMS, wenn die WhatsApp scheitert; sonst aus |
| CALENDLY_TOKEN | Calendly Personal Access Token; ohne → kein Calendly-Abgleich |
| CALENDLY_USER_URI | optional, spart den Aufruf `/users/me` |
| CALENDLY_TERMINART | **empfohlen:** Event-Type-URI(s) mit Komma. Nur Termine dieser Art werden gespeichert (keine privaten oder fachfremden Termine). Leer → alle Termine des Kontos, mit Hinweis im Ergebnis |
| CALENDLY_API_BASE | optional, nur für Tests |

## Tabellen (Migration 0042)

- `contacts.meta_formular_id` – Formular-ID von Meta, wird ab jetzt beim Import gesetzt.
  Ältere Leads haben sie nicht und bekommen deshalb nie eine Nachricht.
- `calendly_buchungen` – je Calendly-Teilnehmer eine Zeile, mit Terminart und Zuordnung
  zum Kontakt. Buchungen ohne passenden Kontakt werden nach 14 Tagen gelöscht.
- `meta_lead_whatsapp` – je Nachricht eine Zeile (Status reserviert, gesendet,
  zugestellt, fehlgeschlagen, uebersprungen; Grund, Zustellstatus von seven).
- `whatsapp_sperre` – Nummern nach STOPP.

Alle mit RLS an und ohne Policy (nur der Server liest und schreibt).

## Die zwei Vorlagen (bei Meta über seven anlegen)

**Weg B – `advis_termin_link`** (erwartete Kategorie: Marketing), Text:

> Hey {{1}}, hier ist Sebastian von ADVIS Finanz. Danke für deine Anfrage zum
> Vermögensaufbau über unsere Anzeige. Such dir hier gern einen Tag und eine
> Uhrzeit für unser Erstgespräch aus. Ich melde mich in jedem Fall auch noch kurz
> telefonisch bei dir. Schon gebucht? Dann ist alles erledigt.

Knopf: Typ „Website besuchen“, Beschriftung „Termin aussuchen“, dynamische Adresse
`<Calendly-Link>?utm_content={{1}}`. Das CRM setzt als `{{1}}` die Meta-Lead-ID,
`{{1}}` im Text ist der Vorname.

**Weg A – `advis_termin_danke`** (erwartete Kategorie: Utility), Text:

> Hey {{1}}, hier ist Sebastian von ADVIS Finanz. Danke für deine Anfrage und für
> deine Terminbuchung: {{2}} um {{3}} Uhr. Ich melde mich vorher trotzdem noch kurz
> telefonisch bei dir, damit wir abstimmen können, wie das Gespräch abläuft.

Beide Vorlagen enden auf normalem Text, nicht auf einem Platzhalter (Meta-Regel; im Test
festgehalten). Sie nennen STOPP nicht mehr (Wunsch des Auftraggebers): Der Widerrufsweg
steht in der Einwilligung des Formulars, und eine STOPP-Antwort wird weiter verarbeitet
(Sperrliste `whatsapp_sperre`).

Beispielwerte: {{1}} „Max“, {{2}} „Donnerstag, 3. Dezember“, {{3}} „14:30“.
Der Wortlaut steht im Code an einer Stelle (`TEXT_LINK`, `TEXT_DANKE` in
`src/lib/lead-whatsapp.ts`) und muss mit der Vorlage übereinstimmen.

## SMS-Texte (Betriebsart sms und SMS-Ersatz)

Die SMS kommt mit Absenderkennung „ADVIS“; darauf kann niemand antworten. STOPP steht
wie in den WhatsApp-Texten nicht drin (`SMS_LINK`, `SMS_DANKE`). Absätze sind echte
Zeilenumbrüche, der Link steht auf eigener Zeile. Die WhatsApp-Vorlagen bleiben unverändert.

Weg B (Terminlink):

```
Hey {{1}}, hier ist Sebastian von ADVIS Finanz.

Danke, dass du dich über unsere Anzeige auf {{quelle}} eingetragen hast.

Such dir hier gern einen Termin für unser Erstgespräch aus:
<Calendly-Link>?utm_content=<Lead-ID>

Ich melde mich auch noch kurz telefonisch bei dir.

Viele Grüße
Sebastian
```

Weg A (Dank):

```
Hey {{1}}, hier ist Sebastian von ADVIS Finanz.

Danke, dass du dich über unsere Anzeige auf {{quelle}} eingetragen und gleich einen Termin gebucht hast: {{2}} um {{3}} Uhr.

Ich melde mich vorher noch kurz telefonisch bei dir.

Viele Grüße
Sebastian
```

`{{quelle}}` ist die Leadquelle des Kontakts (`contacts.leadquelle`, beim Meta-Import
„Instagram“ oder „Facebook“). Steht dort etwas anderes oder nichts, fällt „ auf {{quelle}}“
weg („… über unsere Anzeige eingetragen hast.“).

Hintergrund: Sebastian ruft jeden Lead zusätzlich kurz an, ob gebucht oder nicht. Die
Buchung zeigt nur echtes Interesse; deshalb sagt kein Text „ich rufe dich zum Termin an“.

## Fehler beim Schlüssel

Lehnt seven den Schlüssel ab (Code 900/902, HTTP 401/403), entfernt das CRM die eben
angelegte Reservierung wieder, meldet den Fehler einmal im Ergebnis und versucht in diesem
Lauf keine weitere WhatsApp. Der Lead ist damit nicht „verbraucht“: Der nächste Lauf versucht
es erneut (die Altersgrenze begrenzt das). Es gibt in diesem Fall keinen SMS-Ersatz.

## Einrichtung (in dieser Reihenfolge)

**Wichtig: Migration 0042 VOR dem Bereitstellen des Codes ausführen.** Der Lead-Import
schreibt `contacts.meta_formular_id`. Fehlt die Spalte, legt er den Lead zur Sicherheit
ohne sie an und warnt im Log (`[db] Spalte meta_formular_id fehlt …`); solche Leads haben
dann keine Formular-ID und bekommen nie eine WhatsApp. Fehlen die neuen Tabellen, meldet
der WhatsApp-Lauf nur Fehler im Ergebnis, der Lead-Abgleich läuft weiter.

1. **Migration 0042** ausführen (`scripts/run-migration.mjs`), danach den Code bereitstellen.
   Ergebnis unter `whatsapp` in der Antwort von `/api/meta/sync` bzw. im Netlify-Log
   `[lead-whatsapp]` ansehen. Solange `LEAD_WHATSAPP_AKTIV` nicht `1` ist, wird nichts gesendet.
2. **Formular v12** ist aktuell (Formular-ID `1843448996683167`, an allen 9 Anzeigen):
   `LEAD_WHATSAPP_FORMULARE=1843448996683167`. v11 (`1804480824148431`, 26.11.2026) wird nicht
   mehr verwendet. Befund an v11: Der Knopf der Dankeseite folgte nicht
   `thank_you_page.website_url`, sondern dem Feld `follow_up_action_url` (Webseite). Bei v12
   zeigen deshalb beide Felder auf Calendly; das Skript setzt mit `--calendly` jetzt beide.
   Interne Testformulare: `2090800328229614` (Stand v11) und `2189464152455590` (Stand v12);
   sie dürfen für Tests zusätzlich in `LEAD_WHATSAPP_FORMULARE` stehen (mit Komma getrennt).
   Das Skript ist nur noch Vorlage für spätere Fassungen; v11/v12 nicht doppelt anlegen.
   So entstanden v11/v12: **Formular** mit neuer Einwilligung (Telefon, E-Mail, SMS, WhatsApp) und
   Dankeseite mit Knopf „Jetzt Termin buchen“ zu Calendly anlegen. Skript:
   `python3 scripts/meta-formular-v11.py` (Trockenlauf zeigt nur die Daten; anlegen nur mit
   `--anlegen --calendly https://calendly.com/…`). Die Dankeseite sagt standardmäßig
   keinen WhatsApp-Hinweis, damit v11 schon vor der Automatik live gehen kann; erst mit
   `--whatsapp-hinweis` kündigt sie die WhatsApp an. Die Dauer steht nicht
   fest im Text (die Terminart dauert derzeit 30 Minuten); `--dauer "30 Minuten"` fügt sie
   hinter „Erstgespräch“ ein. Standardtext: „Such dir jetzt direkt einen Termin für unser
   Erstgespräch aus. Sebastian meldet sich in jedem Fall auch kurz telefonisch bei dir.“
   `--whatsapp-hinweis` hängt „Du bekommst gleich auch eine WhatsApp von uns.“ an. Die neue
   Formular-ID in `LEAD_WHATSAPP_FORMULARE` eintragen und das Formular in den Anzeigen tauschen.
3. **seven.io:** WhatsApp-Nummer verbinden, `LEAD_WHATSAPP_FROM` setzen. Am
   API-Schlüssel das Recht `waba` anhaken. Webhook für das Ereignis `wa_mo` auf
   `https://<crm>/api/whatsapp/eingang?schluessel=<SEVEN_WEBHOOK_SECRET>` anlegen,
   **Methode „JSON“ wählen** (ein normales Formular nimmt der Eingang zur Not auch an).
4. **Vorlagen:** die zwei Vorlagen oben mit exaktem Wortlaut einreichen, Freigabe
   durch Meta abwarten.
5. **Calendly:** Personal Access Token erzeugen → `CALENDLY_TOKEN`. Die bestehende Terminart
   „Vermögensverwaltung Erstgespräch“ (30 Minuten, Zoom) bleibt, wie sie ist. Sie fragt heute
   **keine Handynummer** ab (Pflicht ist nur „Anrede“, dazu „Name des vermittelnden
   Ansprechpartners“). **Empfehlung:** in dieser Terminart eine Pflichtfrage „Handynummer“
   ergänzen. Sonst erkennt das CRM Buchungen über die Dankeseite nur an der E-Mail; Buchungen
   über den WhatsApp-Knopf sind über die Lead-ID (`utm_content`) sicher zugeordnet. Das CRM liest
   die Nummer in dieser Reihenfolge: Terminform „Gastgeber ruft an“ (`location.type`
   `outbound_call`, die Nummer steht im Termin; nur bei 1:1-Terminen), sonst die
   SMS-Erinnerungsnummer, sonst die erste Antwort, die eine Telefonnummer ist. Andere
   Terminformen (Zoom, Adresse, „Teilnehmer ruft an“) zählen nicht als Telefon.
   `LEAD_WHATSAPP_TERMIN_URL` = Calendly-Link.
   **Empfohlen:** `CALENDLY_TERMINART` auf die URI der Terminart „Vermögensverwaltung
   Erstgespräch“ setzen. Die URI
   steht in jedem Termin im Feld `event_type` oder kommt aus
   `GET https://api.calendly.com/event_types?user=<User-URI>` (Feld `uri`, z. B.
   `https://api.calendly.com/event_types/AAAA…`); die User-URI liefert `GET /users/me`.
6. **Zuletzt** `LEAD_WHATSAPP_AKTIV=1` setzen (und v11 ggf. mit `--whatsapp-hinweis` neu
   anlegen, wenn die Dankeseite die WhatsApp ankündigen soll).

## Tests

```
npm run test:whatsapp
```

Läuft offline mit `node --test` gegen lokale Attrappen (Speicher im Arbeitsspeicher,
HTTP-Attrappe für seven.io und Calendly auf 127.0.0.1). Keine Datenbank, keine
echten Aufrufe. Dateien: `tests/lead-whatsapp/`.

## Noch nicht am echten System geprüft

- **Zustellstatus von seven für WhatsApp:** Welche Werte das Journal
  (`GET /api/journal/outbound?id=…`, Feld `dlr`) liefert, ist nicht dokumentiert.
  Das CRM wertet tolerant aus (DELIVERED/READ → zugestellt; NOTDELIVERED, FAILED,
  REJECTED, EXPIRED, UNDELIVERED → fehlgeschlagen; alles andere bleibt offen).
  Beim ersten echten Versand prüfen (`dlrAuswerten` in `lead-whatsapp.ts`).
- Ob seven bei `to`/`from` die Nummer ohne „+“ erwartet (so gesendet) und welche
  Zeichen `foreign_id` erlaubt.
- **Vorlagen-Freigabe** durch Meta und die tatsächliche Kategorie (Marketing/Utility).
- Ob der dynamische Vorlagen-Knopf die Lead-ID als Adress-Schluss annimmt.
- **Calendly-Tarif:** ob der Personal Access Token auf dem gebuchten Tarif die
  API nutzen darf und ob `tracking.utm_content` beim Buchen über den Knopf ankommt.
- **Formular-Webhook von seven:** Welche Feldnamen seven beim Formular-Versand nutzt, ist
  nicht dokumentiert; der Eingang liest `webhook_event`, `data[sender]`/`sender`,
  `data[text]`/`text` und ein Feld `data` mit JSON. Deshalb beim Webhook JSON wählen.
- **SMS-Länge:** Die Termin-SMS hat jetzt 3 SMS-Teile (vorher 2), im ungünstigsten Fall
  375 Zeichen mit dem echten Link (getestet, Grenze 459), die Dank-SMS bis rund 285 Zeichen.
  Wie seven Zeilenumbrüche zählt und ob jedes Handy die Absätze so anzeigt, ist am echten
  Versand zu prüfen. Die Umlaute im Text gehören zum normalen SMS-Zeichensatz; ein
  Vorname mit anderen Sonderzeichen kann die SMS auf Unicode umstellen (mehr Teile).
