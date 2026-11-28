import { NextRequest } from "next/server";
import { noStoreJson as json } from "@/lib/noStoreJson";
import { authorizeMember, listSalesProjected, SALES_LIST_LIMITS } from "@/lib/costScopedServer";

export const dynamic = "force-dynamic";

// Ventas recientes de la empresa del que llama, SIN costo, ganancia ni margen. Es la fuente del
// historial de ventas de los perfiles que no ven la ganancia; devuelve siempre la misma
// proyección, sea cual sea el rol. La empresa sale del perfil del token; de la URL solo se toma
// el periodo (`dias`, entero de 1 a 180).
const ROLES = ["admin", "ventas"] as const;

export async function GET(req: NextRequest) {
  try {
    const authz = await authorizeMember(req, ROLES);
    if (!authz.ok) return authz.response;

    const raw = req.nextUrl.searchParams.get("dias") ?? "";
    const days = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isInteger(days) || days < 1 || days > SALES_LIST_LIMITS.maxDays) {
      return json({ ok: false, code: "invalid", message: `Indica un periodo de 1 a ${SALES_LIST_LIMITS.maxDays} días.` }, { status: 400 });
    }

    const sales = await listSalesProjected(authz.db, authz.workspaceId, days);
    return json({ ok: true, sales });
  } catch (e) {
    console.error("ventas/lista GET:", e);
    return json({ ok: false, message: "No se pudo cargar el historial de ventas." }, { status: 500 });
  }
}
