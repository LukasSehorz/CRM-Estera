/**
 * Lokale Attrappe für seven.io und Calendly (HTTP auf 127.0.0.1, zufälliger Port).
 * Zeichnet jede Anfrage auf; die Antwort legt der Test je Pfad fest.
 */
import { createServer, type Server } from "node:http";

export type Anfrage = { methode: string; pfad: string; query: URLSearchParams; kopf: Record<string, string | string[] | undefined>; body: unknown };
export type Antwort = { status?: number; json: unknown };
export type Regel = (a: Anfrage) => Antwort | undefined;

export class Attrappenserver {
  anfragen: Anfrage[] = [];
  regeln: Regel[] = [];
  private server: Server | null = null;
  basis = "";

  async starten(): Promise<string> {
    this.server = createServer((req, res) => {
      let roh = "";
      req.on("data", (c) => (roh += c));
      req.on("end", () => {
        const url = new URL(req.url ?? "/", "http://x");
        let body: unknown = null;
        try {
          body = roh ? JSON.parse(roh) : null;
        } catch {
          body = roh;
        }
        const a: Anfrage = { methode: req.method ?? "GET", pfad: url.pathname, query: url.searchParams, kopf: req.headers, body };
        this.anfragen.push(a);
        let antwort: Antwort | undefined;
        for (const r of this.regeln) {
          antwort = r(a);
          if (antwort) break;
        }
        const a2 = antwort ?? { status: 404, json: { message: "nicht gefunden" } };
        res.writeHead(a2.status ?? 200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(a2.json));
      });
    });
    await new Promise<void>((ok) => this.server!.listen(0, "127.0.0.1", ok));
    const adr = this.server.address();
    this.basis = `http://127.0.0.1:${typeof adr === "object" && adr ? adr.port : 0}`;
    return this.basis;
  }

  zuruecksetzen() {
    this.anfragen = [];
    this.regeln = [];
  }

  nur(pfad: string) {
    return this.anfragen.filter((a) => a.pfad === pfad);
  }

  async stoppen() {
    await new Promise<void>((ok) => this.server?.close(() => ok()));
  }
}
