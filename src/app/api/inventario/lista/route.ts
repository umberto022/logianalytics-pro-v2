import { NextRequest } from "next/server";
import { noStoreJson as json } from "@/lib/noStoreJson";
import { authorizeMember, listInventoryProjected } from "@/lib/costScopedServer";

export const dynamic = "force-dynamic";

// Inventario de la empresa del que llama, SIN costo ni historial de costos (nombre, existencias,
// precio de lista…). Es la fuente de inventario de los perfiles que no ven el costo; devuelve
// siempre la misma proyección, sea cual sea el rol. La empresa sale del perfil del token.
const ROLES = ["admin", "ventas", "logistica", "compras"] as const;

export async function GET(req: NextRequest) {
  try {
    const authz = await authorizeMember(req, ROLES);
    if (!authz.ok) return authz.response;
    const items = await listInventoryProjected(authz.db, authz.workspaceId);
    return json({ ok: true, items });
  } catch (e) {
    console.error("inventario/lista GET:", e);
    return json({ ok: false, message: "No se pudo cargar el inventario." }, { status: 500 });
  }
}
