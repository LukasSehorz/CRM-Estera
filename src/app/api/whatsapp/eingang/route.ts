import { NextResponse, type NextRequest } from "next/server";
import { whatsappEingang } from "@/lib/lead-whatsapp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Eingehende WhatsApp von seven.io (Webhook, Ereignis „wa_mo“).
 *
 * Schutz: Geheimnis SEVEN_WEBHOOK_SECRET als ?schluessel=… (zeitkonstant
 * verglichen); ohne gesetztes Geheimnis immer 403. Ausgewertet wird nur
 * STOPP/STOP/ABMELDEN/ABBESTELLEN: Die Nummer kommt auf die Sperrliste
 * (whatsapp_sperre). Andere Texte werden nicht gespeichert.
 * Immer schnell antworten: seven bricht nach 5 Sekunden ab.
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const r = await whatsappEingang(req.nextUrl.searchParams.get("schluessel"), body);
  if (r.status === 403) return new NextResponse("Forbidden", { status: 403 });
  return NextResponse.json({ ok: true });
}
