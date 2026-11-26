import { NextResponse, type NextRequest } from "next/server";
import { eingangLesen, whatsappEingang } from "@/lib/lead-whatsapp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Eingehende WhatsApp von seven.io (Webhook, Ereignis „wa_mo“).
 *
 * Schutz: Geheimnis SEVEN_WEBHOOK_SECRET als ?schluessel=… (zeitkonstant
 * verglichen); ohne gesetztes Geheimnis immer 403. Ausgewertet wird nur
 * STOPP/STOP/ABMELDEN/ABBESTELLEN: Die Nummer kommt auf die Sperrliste
 * (whatsapp_sperre). Andere Texte werden nicht gespeichert.
 * Die Nachrichten nennen STOPP nicht mehr; wer es von sich aus schreibt, wird trotzdem gesperrt.
 * Nimmt JSON und normale Formulare an (eingangLesen).
 * Immer schnell antworten: seven bricht nach 5 Sekunden ab.
 */
export async function POST(req: NextRequest) {
  // JSON oder Formular (beides möglich bei seven; empfohlen ist JSON).
  const roh = await req.text().catch(() => "");
  const r = await whatsappEingang(req.nextUrl.searchParams.get("schluessel"), eingangLesen(roh));
  if (r.status === 403) return new NextResponse("Forbidden", { status: 403 });
  return NextResponse.json({ ok: true });
}
