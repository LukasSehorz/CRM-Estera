/**
 * Fehler der Datenbank (PostgREST/Postgres) einordnen. Rein, ohne Abhängigkeiten.
 */

type DbFehler = { code?: string | null; message?: string | null } | null | undefined;

/**
 * true, wenn der Fehler sagt: Diese Spalte gibt es (noch) nicht.
 * PostgREST: PGRST204 „Could not find the 'x' column of 'contacts' in the schema cache“.
 * Postgres:  42703   „column "x" of relation "contacts" does not exist“.
 */
export function fehltSpalte(fehler: DbFehler, spalte: string): boolean {
  if (!fehler) return false;
  const code = fehler.code ?? "";
  if (code !== "PGRST204" && code !== "42703") return false;
  return (fehler.message ?? "").includes(spalte);
}

/**
 * Schreibt mit einer neuen Spalte; fehlt sie in der Datenbank (Migration noch nicht
 * ausgeführt), einmal ohne sie wiederholen und warnen. Alle anderen Fehler unverändert.
 */
export async function mitSpaltenErsatz<T extends { error: DbFehler }>(
  spalte: string,
  versuch: (ohneSpalte: boolean) => PromiseLike<T>,
  warnen: (text: string) => void = (t) => console.warn(t),
): Promise<T> {
  const erst = await versuch(false);
  if (!fehltSpalte(erst.error, spalte)) return erst;
  warnen(`[db] Spalte ${spalte} fehlt in der Datenbank (Migration noch nicht ausgeführt?), weiter ohne sie.`);
  return versuch(true);
}
