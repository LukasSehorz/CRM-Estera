/**
 * Telefonnummern vergleichbar machen (E.164: „+4915731234567“).
 *
 * Gebraucht für die Lead-WhatsApp (Empfänger), die Zuordnung von
 * Calendly-Buchungen zu Leads und die STOPP-Sperrliste. Rein und ohne
 * Abhängigkeiten, damit es sich direkt unter Node testen lässt.
 */

/** E.164 erlaubt höchstens 15 Ziffern; unter 8 ist es keine echte Nummer. */
const MIN_ZIFFERN = 8;
const MAX_ZIFFERN = 15;

/**
 * Wandelt eine Nummer in beliebiger Schreibweise in E.164 mit „+“ um.
 * Ohne Ländervorwahl gilt `standardLand` (Deutschland). Unklares → null.
 *
 *  „01573 1234567“      → „+4915731234567“
 *  „0049 1573 1234567“  → „+4915731234567“
 *  „+49 (0)1573 …“      → die „(0)“ fällt weg
 *  „4915731234567“      → „+4915731234567“ (nur wenn lang genug, sonst null)
 *  „+43 664 …“, „+41 …“ → bleiben, wie sie sind
 */
export function normalisiereTelefon(
  roh: string | null | undefined,
  standardLand = "49",
): string | null {
  if (roh == null) return null;
  // „(0)“ zwischen Ländervorwahl und Nummer ist nur Schreibhilfe.
  const s = String(roh).trim().replace(/\(\s*0\s*\)/g, "");
  if (!s) return null;
  const mitPlus = s.startsWith("+");
  const ziffern = s.replace(/\D/g, "");
  if (!ziffern) return null;

  let e164: string;
  if (mitPlus) e164 = ziffern;
  else if (ziffern.startsWith("00")) e164 = ziffern.slice(2);
  else if (ziffern.startsWith("0")) e164 = standardLand + ziffern.slice(1);
  // „49157…“ ohne Plus: nur, wenn danach noch eine vollständige Nummer folgt.
  else if (ziffern.startsWith(standardLand) && ziffern.length >= standardLand.length + 9) e164 = ziffern;
  else return null;

  // Häufiger Tippfehler „+49 0157…“: die Null der Inlandsvorwahl gehört nicht dazu.
  if (e164.startsWith(`${standardLand}0`)) e164 = standardLand + e164.slice(standardLand.length + 1);
  if (e164.startsWith("0")) return null;
  if (e164.length < MIN_ZIFFERN || e164.length > MAX_ZIFFERN) return null;
  return `+${e164}`;
}

/** true, wenn beide Angaben dieselbe (gültige) Nummer bezeichnen. */
export function gleicheNummer(
  a: string | null | undefined,
  b: string | null | undefined,
  standardLand = "49",
): boolean {
  const na = normalisiereTelefon(a, standardLand);
  return na !== null && na === normalisiereTelefon(b, standardLand);
}
