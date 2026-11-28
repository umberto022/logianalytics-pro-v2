// De dónde lee el navegador el inventario y las ventas según el rol (ver costVisibility.ts):
//   · quien ve el costo/la ganancia lee Firestore directamente, como siempre;
//   · quien no, pide al servidor la lista ya proyectada (/api/inventario/lista y
//     /api/ventas/lista), que nunca incluye costo, ganancia ni margen. Las reglas de Firestore
//     le niegan a ese perfil la lectura directa de esos documentos.
import { Timestamp } from "firebase/firestore";
import { auth } from "@/lib/firebase";
import { listInventory } from "@/lib/firestore/inventory";
import { getSales } from "@/lib/firestore/sales";
import { canSeeCost, canSeeProfit, INVENTORY_DATE_FIELDS, SALE_DATE_FIELDS } from "@/lib/costVisibility";
import type { Department, InventoryItem, Sale } from "@/types";

async function getProjected<T>(path: string, key: "items" | "sales", fallback: string): Promise<T[]> {
  const user = auth.currentUser;
  if (!user) throw new Error("Inicia sesión para continuar.");
  const token = await user.getIdToken();
  // `t` cambia en cada petición: una dirección que no se repite no puede servirse de una caché intermedia.
  const url = `${path}${path.includes("?") ? "&" : "?"}t=${Date.now()}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
  const body = await res.json().catch(() => null) as ({ ok?: boolean; message?: string } & Record<string, unknown>) | null;
  if (!res.ok || !body?.ok || !Array.isArray(body[key])) {
    throw new Error(typeof body?.message === "string" ? body.message : fallback);
  }
  return body[key] as T[];
}

/** Las fechas llegan en milisegundos: se reconstruyen como Timestamp, que es lo que usa la app. */
function reviveDates(row: Record<string, unknown>, dateFields: readonly string[]) {
  for (const k of dateFields) {
    if (typeof row[k] === "number") row[k] = Timestamp.fromMillis(row[k] as number);
  }
  return row;
}

/**
 * Inventario de la empresa. Para un perfil sin acceso al costo, `unitCost` vale 0 y no hay
 * `priceHistory`: el dato real no llega al navegador. Las pantallas no deben mostrar el costo
 * a ese perfil (canSeeCost); el 0 solo mantiene el tipo y evita cálculos con `undefined`.
 */
export async function listInventoryForRole(workspaceId: string, role: Department): Promise<InventoryItem[]> {
  if (canSeeCost(role)) return listInventory(workspaceId);
  const rows = await getProjected<Record<string, unknown>>("/api/inventario/lista", "items", "No se pudo cargar el inventario.");
  return rows
    .map((r) => ({ ...reviveDates(r, INVENTORY_DATE_FIELDS), unitCost: 0 }) as unknown as InventoryItem)
    .sort((a, b) => String(a.category ?? "").localeCompare(String(b.category ?? "")) || String(a.name ?? "").localeCompare(String(b.name ?? "")));
}

/**
 * Ventas de los últimos `days` días. Para un perfil sin acceso a la ganancia, `unitCost`,
 * `totalCost` y `profit` valen 0: el dato real no llega al navegador (ver nota de arriba).
 */
export async function getSalesForRole(workspaceId: string, role: Department, days: number): Promise<Sale[]> {
  if (canSeeProfit(role)) return getSales(workspaceId, days);
  const rows = await getProjected<Record<string, unknown>>(`/api/ventas/lista?dias=${days}`, "sales", "No se pudo cargar el historial de ventas.");
  return rows.map((r) => ({ ...reviveDates(r, SALE_DATE_FIELDS), unitCost: 0, totalCost: 0, profit: 0 }) as unknown as Sale);
}
