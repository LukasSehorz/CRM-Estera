// Lädt die Lib-Dateien direkt unter Node (Typen werden von Node selbst entfernt).
// Löst „@/…“ auf src/ auf und ergänzt bei eigenen Dateien die Endung „.ts“,
// wie es der Next-Bundler tut. Nur für die Tests (npm run test:whatsapp).
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const WURZEL = new URL("../../", import.meta.url);
const SRC = new URL("src/", WURZEL);

function eigeneDatei(parent) {
  return !!parent && parent.startsWith(WURZEL.href) && !parent.includes("/node_modules/");
}

registerHooks({
  resolve(spec, ctx, next) {
    let basis = null;
    if (spec.startsWith("@/")) basis = new URL(spec.slice(2), SRC);
    else if ((spec.startsWith("./") || spec.startsWith("../")) && eigeneDatei(ctx.parentURL) && !/\.[cm]?[jt]s$/.test(spec)) {
      basis = new URL(spec, ctx.parentURL);
    }
    if (basis) {
      for (const endung of [".ts", "/index.ts"]) {
        const u = new URL(basis.href + endung);
        if (existsSync(fileURLToPath(u))) return next(u.href, ctx);
      }
    }
    return next(spec, ctx);
  },
});
