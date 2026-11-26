/** Umgebungsvariablen für einen Test setzen; alle hier genannten Schlüssel werden vorher gelöscht. */
const SCHLUESSEL = [
  "LEAD_WHATSAPP_AKTIV", "LEAD_WHATSAPP_FORMULARE", "LEAD_WHATSAPP_FROM", "LEAD_WHATSAPP_VORLAGE_LINK",
  "LEAD_WHATSAPP_VORLAGE_DANKE", "LEAD_WHATSAPP_SPRACHE", "LEAD_WHATSAPP_TERMIN_URL", "LEAD_WHATSAPP_WARTEN_MIN",
  "LEAD_WHATSAPP_MAX_ALTER_STD", "LEAD_WHATSAPP_VON", "LEAD_WHATSAPP_BIS", "LEAD_WHATSAPP_SMS_ERSATZ",
  "SEVEN_API_KEY", "SEVEN_API_BASE", "SEVEN_WEBHOOK_SECRET", "META_LEAD_SMS_FROM", "META_LEAD_BERATER_ID",
  "CALENDLY_TOKEN", "CALENDLY_API_BASE", "CALENDLY_USER_URI", "CALENDLY_TERMINART",
];

export function umgebung(werte: Record<string, string>) {
  for (const k of SCHLUESSEL) delete process.env[k];
  Object.assign(process.env, werte);
}
