/**
 * Pfade ohne Anmeldepflicht (Middleware, src/lib/supabase/middleware.ts).
 * Rein und ohne Next-Importe, damit es sich direkt unter Node testen lässt.
 */
export function istOeffentlicherPfad(path: string): boolean {
  return (
    // Design-Preview: statische Token-/Farbschau mit Dummy-Daten, ohne Login
    // erreichbar (keine echten Daten — Sicherheit liegt in der RLS).
    path === "/design-preview" ||
    // Meta-Lead-Empfang: wird von Meta bzw. dem Netlify-Zeitplan aufgerufen,
    // nie von einem angemeldeten Nutzer. Eigener Schutz in den Routen
    // (Signatur mit App-Secret bzw. Bearer-Geheimnis).
    path.startsWith("/api/meta/") ||
    // WhatsApp-Eingang (seven-Webhook): geschützt durch SEVEN_WEBHOOK_SECRET
    // in der Route selbst (ohne Geheimnis immer 403).
    path.startsWith("/api/whatsapp/") ||
    // Nur lokal wirksam, die Route selbst antwortet sonst mit 404.
    path === "/dev-login"
  );
}
