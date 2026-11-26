#!/usr/bin/env python3
"""Formular v11 für ADVIS aus v10 ableiten (neue Einwilligung mit WhatsApp, Dankeseite mit Calendly-Knopf).

ACHTUNG: v11 (1804480824148431, nicht mehr verwendet) und v12 (1843448996683167, aktuell,
an allen 9 Anzeigen; LEAD_WHATSAPP_FORMULARE=1843448996683167) sind schon angelegt.
NICHT noch einmal mit --anlegen ausführen. Das Skript ist nur noch Vorlage für spätere
Fassungen (z. B. mit --whatsapp-hinweis); dafür Namen und Texte vorher anpassen.

Standard ist ein TROCKENLAUF: liest v10 per GET und zeigt die Daten für v11. Es wird nichts gesendet.
Anlegen nur mit  --anlegen --calendly https://calendly.com/…  (beides Pflicht).

Dankeseite: Standard ohne WhatsApp-Hinweis (v11 darf live gehen, bevor die Automatik
an ist). --whatsapp-hinweis hängt „Du bekommst gleich auch eine WhatsApp von uns.“ als
dritten Satz an – erst nutzen, wenn LEAD_WHATSAPP_AKTIV=1 ist.
Die Dauer steht nicht im Text; --dauer "30 Minuten" fügt „(30 Minuten)“ hinter „Erstgespräch“ ein.

Der Seiten-Token (META_PAGE_ACCESS_TOKEN) wird zur Laufzeit aus .env.development.local
im CRM-Repo gelesen und nie ausgegeben.
Im Repo: scripts/meta-formular-v11.py (Aufruf: python3 scripts/meta-formular-v11.py).
"""
import argparse, json, os, sys, urllib.error, urllib.parse, urllib.request

G = "https://graph.facebook.com/v27.0/"
FORM_V10 = "1846132533207074"
_NEBEN = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".env.development.local")
ENV_DATEI = _NEBEN if os.path.exists(_NEBEN) else os.path.expanduser("~/estera-crm-meta/.env.development.local")

EINWILLIGUNG = (
    "Ich bin einverstanden, dass Sebastian Meilbeck (ADVIS Finanz) mich zu meiner Anfrage per Telefon, "
    "E-Mail, SMS und WhatsApp kontaktiert, auch um einen Beratungstermin zu vereinbaren und mich einmal "
    "daran zu erinnern. Ich kann das jederzeit widerrufen, zum Beispiel mit der Antwort STOPP."
)
DANKE_TITEL = "Danke, deine Anfrage ist da."
# Die Dauer steht nicht fest im Text (die Terminart dauert derzeit 30 Minuten); optional mit --dauer.
# Sebastian ruft jeden Lead an, gebucht oder nicht.
DANKE_TEXT = (
    "Such dir jetzt direkt einen Termin für unser Erstgespräch{dauer} aus. "
    "Sebastian meldet sich in jedem Fall auch kurz telefonisch bei dir."
)
DANKE_SATZ_MIT_WA = " Du bekommst gleich auch eine WhatsApp von uns."
DANKE_KNOPF = "Jetzt Termin buchen"

FELDER = [
    "id", "name", "status", "locale", "page",
    "questions",
    "privacy_policy_url",
    "follow_up_action_url",
    "thank_you_page{title,body,button_text,button_type,website_url}",
    "context_card{id,title,style,content,button_text,cover_photo}",
    "legal_content{id,privacy_policy{url,link_text},custom_disclaimer{title,body{text,url_entities},checkboxes{key,is_required,is_checked_by_default,text}}}",
    "block_display_for_non_targeted_viewer",
    "is_optimized_for_quality",
    "question_page_custom_headline",
]


def token():
    for z in open(ENV_DATEI, encoding="utf-8"):
        z = z.strip()
        if z.startswith("META_PAGE_ACCESS_TOKEN="):
            return z.split("=", 1)[1].strip().strip('"').strip("'")
    sys.exit("META_PAGE_ACCESS_TOKEN nicht gefunden.")


def ruf(pfad, methode="GET", **p):
    p = {k: (v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)) for k, v in p.items()}
    p["access_token"] = token()
    daten = urllib.parse.urlencode(p)
    try:
        if methode == "GET":
            r = urllib.request.urlopen(G + pfad + "?" + daten, timeout=60)
        else:
            r = urllib.request.urlopen(urllib.request.Request(G + pfad, data=daten.encode(), method=methode), timeout=120)
        return json.load(r)
    except urllib.error.HTTPError as x:
        try:
            e = json.load(x).get("error", {})
        except Exception:
            e = {}
        return {
            "FEHLER": x.code,
            "meldung": e.get("message"),
            "code": e.get("code"),
            "sub": e.get("error_subcode"),
            "titel": e.get("error_user_title"),
            "hinweis": e.get("error_user_msg"),
        }


def lies_v10():
    """Erst alle Felder auf einmal; lehnt Meta ein Feld ab, jedes einzeln (nur GET)."""
    r = ruf(FORM_V10, fields=",".join(FELDER))
    if "FEHLER" not in r:
        return r, []
    daten, abgelehnt = {}, []
    for f in FELDER:
        t = ruf(FORM_V10, fields=f)
        if "FEHLER" in t:
            abgelehnt.append((f.split("{")[0], t.get("meldung")))
        else:
            daten.update(t)
    if not daten:
        sys.exit(f"GET von v10 gescheitert: {r.get('meldung')} (Code {r.get('code')})")
    return daten, abgelehnt


def frage_fuer_anlage(q):
    """Fragen so übernehmen, wie Meta sie beim Anlegen erwartet (ohne interne IDs).

    Ein „label“ erlaubt Meta nur bei eigenen Fragen (type CUSTOM); bei Standardfragen
    (FIRST_NAME, LAST_NAME, PHONE, EMAIL …) lehnt Meta es ab (Fehler 100 / 1892063).
    """
    neu = {k: v for k, v in q.items() if k != "id" and not (k == "label" and q.get("type") != "CUSTOM")}
    if "options" in neu:
        neu["options"] = [{k: v for k, v in o.items() if k != "id"} for o in neu["options"]]
    return neu


def baue_v11(v10, calendly, whatsapp_hinweis=False, dauer=None):
    hinweise = []
    name = v10.get("name", "")
    if "v10" in name:
        name_neu = name.replace("v10", "v11")
    else:
        name_neu = f"{name} v11"
        hinweise.append("Name von v10 enthält kein „v10“, „ v11“ angehängt.")

    fragen = [frage_fuer_anlage(q) for q in v10.get("questions", [])]
    einwilligung_gesetzt = False

    # Einwilligung: als eigene Frage „kontakt“ oder als Häkchen im rechtlichen Hinweis.
    for q in fragen:
        if q.get("key") == "kontakt":
            q["label"] = EINWILLIGUNG
            einwilligung_gesetzt = True

    params = {
        "name": name_neu,
        "locale": v10.get("locale", "de_DE"),
        "questions": fragen,
    }

    legal = v10.get("legal_content") or {}
    pp = legal.get("privacy_policy") or {}
    if not pp and v10.get("privacy_policy_url"):
        pp = {"url": v10["privacy_policy_url"]}
    if pp:
        params["privacy_policy"] = {k: pp[k] for k in ("url", "link_text") if pp.get(k)}

    disclaimer = legal.get("custom_disclaimer")
    if disclaimer:
        d = json.loads(json.dumps(disclaimer))
        boxen = d.get("checkboxes") or []
        if isinstance(boxen, dict):
            boxen = boxen.get("data") or []
        for b in boxen:
            b.pop("id", None)
            if b.get("key") == "kontakt":
                b["text"] = EINWILLIGUNG
                b["is_required"] = True
                einwilligung_gesetzt = True
        d["checkboxes"] = boxen
        params["custom_disclaimer"] = d

    if not einwilligung_gesetzt:
        hinweise.append("ACHTUNG: Kein Häkchen mit Schlüssel „kontakt“ in v10 gefunden. Einwilligung nicht gesetzt, v11 so NICHT anlegen.")

    tp = dict(v10.get("thank_you_page") or {})
    tp.pop("id", None)
    tp.update({
        "title": DANKE_TITEL,
        "body": DANKE_TEXT.format(dauer=f" ({dauer.strip()})" if dauer and dauer.strip() else "")
        + (DANKE_SATZ_MIT_WA if whatsapp_hinweis else ""),
        "button_type": "VIEW_WEBSITE",
        "button_text": DANKE_KNOPF,
        "website_url": calendly or "<fehlt: --calendly https://calendly.com/…>",
    })
    params["thank_you_page"] = tp

    cc = v10.get("context_card")
    if cc and cc.get("id"):
        params["context_card_id"] = cc["id"]
    # Befund an v11: Der Knopf der Dankeseite folgt NICHT thank_you_page.website_url, sondern
    # follow_up_action_url. Deshalb zeigt mit --calendly auch dieses Feld auf Calendly.
    if calendly:
        params["follow_up_action_url"] = calendly
    elif v10.get("follow_up_action_url"):
        params["follow_up_action_url"] = v10["follow_up_action_url"]
    if v10.get("question_page_custom_headline"):
        params["question_page_custom_headline"] = v10["question_page_custom_headline"]
    for f in ("block_display_for_non_targeted_viewer", "is_optimized_for_quality"):
        if f in v10:
            params[f] = v10[f]
    return params, hinweise


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--anlegen", action="store_true", help="v11 wirklich bei Meta anlegen")
    ap.add_argument("--calendly", help="Adresse für den Knopf auf der Dankeseite (https://calendly.com/…)")
    ap.add_argument("--roh", action="store_true", help="zusätzlich die gelesenen v10-Daten zeigen")
    ap.add_argument("--whatsapp-hinweis", action="store_true",
                    help="Dankeseite kündigt die WhatsApp an (erst wenn LEAD_WHATSAPP_AKTIV=1)")
    ap.add_argument("--dauer", help='optional, z. B. "30 Minuten": steht dann in Klammern hinter „Erstgespräch“')
    a = ap.parse_args()

    if a.anlegen and not (a.calendly and a.calendly.startswith("https://calendly.com/")):
        sys.exit("Abbruch: --anlegen braucht --calendly https://calendly.com/… . Nichts gesendet.")

    v10, abgelehnt = lies_v10()
    if a.roh:
        print("=== v10 (gelesen) ===")
        print(json.dumps(v10, ensure_ascii=False, indent=2))
    if abgelehnt:
        print("Felder, die Meta beim Lesen abgelehnt hat:")
        for f, m in abgelehnt:
            print(f"  - {f}: {m}")

    params, hinweise = baue_v11(v10, a.calendly, a.whatsapp_hinweis, a.dauer)
    print("=== Daten für v11 (POST /<Seiten-ID>/leadgen_forms) ===")
    print(json.dumps(params, ensure_ascii=False, indent=2))
    for h in hinweise:
        print("Hinweis:", h)

    if not a.anlegen:
        print("\nTROCKENLAUF: nichts gesendet. Anlegen mit --anlegen --calendly https://calendly.com/…")
        return
    if any(h.startswith("ACHTUNG") for h in hinweise):
        sys.exit("Abbruch: Einwilligung nicht gesetzt. Nichts gesendet.")
    seite = (v10.get("page") or {}).get("id")
    if not seite:
        sys.exit("Abbruch: Seiten-ID aus v10 nicht lesbar. Nichts gesendet.")
    r = ruf(f"{seite}/leadgen_forms", methode="POST", **params)
    print("Antwort von Meta:", json.dumps(r, ensure_ascii=False))


if __name__ == "__main__":
    main()
