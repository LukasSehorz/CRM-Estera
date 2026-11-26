/**
 * Uhrzeiten in deutscher Ortszeit (Europe/Berlin), Sommer- und Winterzeit
 * über Intl, ohne Bibliothek. Für die Lead-WhatsApp (Nachtruhe, Termintexte)
 * und die Calendly-Einträge in der Timeline.
 */

export const ZONE = "Europe/Berlin";

type Teile = { jahr: number; monat: number; tag: number; stunde: number; minute: number };

const teileFormat = new Intl.DateTimeFormat("en-CA", {
  timeZone: ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

export function berlinTeile(d: Date): Teile {
  const p = Object.fromEntries(teileFormat.formatToParts(d).map((x) => [x.type, x.value]));
  return {
    jahr: Number(p.year),
    monat: Number(p.month),
    tag: Number(p.day),
    stunde: Number(p.hour) % 24,
    minute: Number(p.minute),
  };
}

/** Abstand Berlin zu UTC in Millisekunden zu diesem Zeitpunkt (+1 h oder +2 h). */
function versatzMs(d: Date): number {
  const t = berlinTeile(d);
  const alsUtc = Date.UTC(t.jahr, t.monat - 1, t.tag, t.stunde, t.minute);
  return alsUtc - Math.floor(d.getTime() / 60_000) * 60_000;
}

/** Berliner Wanduhrzeit → echter Zeitpunkt. */
export function ausBerlin(jahr: number, monat: number, tag: number, stunde: number, minute = 0): Date {
  const roh = Date.UTC(jahr, monat - 1, tag, stunde, minute);
  let t = roh - versatzMs(new Date(roh));
  // Zweiter Schritt, falls der Wechsel Sommer/Winter dazwischen liegt.
  t = roh - versatzMs(new Date(t));
  return new Date(t);
}

/** true, wenn die Berliner Uhrzeit in [von, bis) liegt (volle Stunden). */
export function imFenster(d: Date, von: number, bis: number): boolean {
  const s = berlinTeile(d).stunde;
  return s >= von && s < bis;
}

/** Frühester Zeitpunkt ab `d`, der im Fenster [von, bis) liegt. */
export function naechstesFenster(d: Date, von: number, bis: number): Date {
  if (imFenster(d, von, bis)) return d;
  const t = berlinTeile(d);
  if (t.stunde < von) return ausBerlin(t.jahr, t.monat, t.tag, von);
  // Nach „bis“: am nächsten Kalendertag um „von“ (Date.UTC rechnet Monatsenden um).
  const morgen = new Date(Date.UTC(t.jahr, t.monat - 1, t.tag + 1));
  return ausBerlin(morgen.getUTCFullYear(), morgen.getUTCMonth() + 1, morgen.getUTCDate(), von);
}

/** „Donnerstag, 3. Dezember“ */
export function tagLang(d: Date): string {
  return new Intl.DateTimeFormat("de-DE", { timeZone: ZONE, weekday: "long", day: "numeric", month: "long" }).format(d);
}

/** „14:30“ */
export function uhrzeit(d: Date): string {
  return new Intl.DateTimeFormat("de-DE", { timeZone: ZONE, hour: "2-digit", minute: "2-digit" }).format(d);
}

/** „Do., 03.12.2026, 14:30 Uhr“ */
export function terminKurz(d: Date): string {
  const tag = new Intl.DateTimeFormat("de-DE", {
    timeZone: ZONE,
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  }).format(d);
  return `${tag}, ${uhrzeit(d)} Uhr`;
}
