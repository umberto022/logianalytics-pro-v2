// Llamada del navegador a las rutas de inventario del servidor (/api/inventario/ajustar y
// /api/compras/recibir). El navegador ya no escribe existencias ni movimientos por pasos sueltos.
import { auth } from "@/lib/firebase";
import type { StockResult } from "@/lib/stockShared";

export async function postStock(path: string, body: Record<string, unknown>): Promise<StockResult> {
  try {
    const user = auth.currentUser;
    if (!user) return { ok: false, code: "unauthenticated", message: "Inicia sesión para continuar." };
    const token = await user.getIdToken();
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    if (json && typeof json === "object" && "ok" in json) return json as StockResult;
    return { ok: false, message: "Respuesta inesperada del servidor. Revisa los movimientos antes de reintentar." };
  } catch {
    return {
      ok: false, code: "network",
      message: "No se pudo conectar con el servidor. Reintenta: si ya se guardó, no se duplicará.",
    };
  }
}
