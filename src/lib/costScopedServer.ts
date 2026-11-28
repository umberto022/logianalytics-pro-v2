// Lectura por servidor de inventario y ventas SIN costo, ganancia ni margen, para los perfiles
// que no pueden verlos (ver src/lib/costVisibility.ts). El navegador de esos perfiles no lee
// los documentos completos de Firestore: pide estas listas ya proyectadas.
//
// Igual que en salesAuth.ts, todo sale del servidor: el uid del Firebase ID token y el rol, la
// empresa y su estado del perfil en Firestore. Nada se toma del cuerpo ni de la URL.
import type { NextRequest } from "next/server";
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import { noStoreJson as json } from "@/lib/noStoreJson";
import {
  INVENTORY_PUBLIC_FIELDS, INVENTORY_DATE_FIELDS, SALE_PUBLIC_FIELDS, SALE_DATE_FIELDS, pickFields,
} from "@/lib/costVisibility";
import type { Department } from "@/types";

export type MemberAuth =
  | { ok: true; db: Firestore; workspaceId: string; uid: string; role: Department }
  | { ok: false; response: ReturnType<typeof json> };

const deny = (status: number, code: string, message: string): MemberAuth =>
  ({ ok: false, response: json({ ok: false, code, message }, { status }) });

/**
 * Exige sesión, que el rol del perfil esté en `roles` y que la empresa esté activa. Los errores
 * de infraestructura se propagan: cada ruta los convierte en su 500 genérico.
 */
export async function authorizeMember(req: NextRequest, roles: readonly Department[]): Promise<MemberAuth> {
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return deny(401, "unauthenticated", "Inicia sesión para continuar.");

  let uid: string;
  try {
    uid = (await getAdminAuth().verifyIdToken(token)).uid;
  } catch {
    return deny(401, "unauthenticated", "Tu sesión venció. Vuelve a iniciar sesión.");
  }

  const db = getAdminDb();
  const profileSnap = await db.collection("users").doc(uid).get();
  if (!profileSnap.exists) return deny(403, "forbidden", "Perfil no encontrado.");
  const profile = profileSnap.data()!;

  const role = profile.role as Department | undefined;
  if (!role || !roles.includes(role)) return deny(403, "forbidden", "Tu rol no tiene acceso a esta información.");

  // Sin empresa en el perfil no hay datos que devolver (las reglas tampoco dejan leer nada).
  const workspaceId = profile.workspaceId as string | undefined;
  if (!workspaceId || typeof workspaceId !== "string") return deny(403, "forbidden", "Tu perfil no tiene una empresa asignada.");

  // Empresa activa (mismo criterio que workspaceIsActive() en firestore.rules).
  const wsSnap = workspaceId === uid ? profileSnap : await db.collection("users").doc(workspaceId).get();
  if (!wsSnap.exists) return deny(403, "forbidden", "La cuenta de la empresa no está activa.");
  const status = (wsSnap.data()!.workspaceStatus as string | undefined) ?? "active";
  if (status !== "active") return deny(403, "forbidden", "La cuenta de la empresa no está activa.");

  return { ok: true, db, workspaceId, uid, role };
}

/** Timestamp de Firestore → milisegundos; cualquier otro valor en un campo de fecha se descarta. */
function datesToMillis(out: Record<string, unknown>, dateFields: readonly string[]) {
  for (const k of dateFields) {
    if (!(k in out)) continue;
    const v = out[k];
    if (v instanceof Timestamp) out[k] = v.toMillis();
    else delete out[k];
  }
  return out;
}

/** Producto de inventario sin costo ni historial de costos. Las fechas viajan en milisegundos. */
export function projectInventoryItem(id: string, data: Record<string, unknown>): Record<string, unknown> {
  return { id, ...datesToMillis(pickFields(data, INVENTORY_PUBLIC_FIELDS), INVENTORY_DATE_FIELDS) };
}

/** Venta sin costo, ganancia ni margen. Las fechas viajan en milisegundos. */
export function projectSale(id: string, data: Record<string, unknown>): Record<string, unknown> {
  return { id, ...datesToMillis(pickFields(data, SALE_PUBLIC_FIELDS), SALE_DATE_FIELDS) };
}

/** Todo el inventario de la empresa, proyectado. Mismo alcance que listInventory() del cliente. */
export async function listInventoryProjected(db: Firestore, workspaceId: string) {
  const snap = await db.collection("inventory").doc(workspaceId).collection("items").get();
  return snap.docs.map((d) => projectInventoryItem(d.id, d.data()));
}

/** Tope de días y de registros: los mismos que getSales() del cliente (180 días, 1000 ventas). */
export const SALES_LIST_LIMITS = { maxDays: 180, maxRecords: 1000 } as const;

/** Ventas de los últimos `days` días de la empresa, proyectadas. Mismo criterio que getSales(). */
export async function listSalesProjected(db: Firestore, workspaceId: string, days: number) {
  const since = Timestamp.fromMillis(Date.now() - days * 24 * 60 * 60 * 1000);
  const snap = await db.collection("sales").doc(workspaceId).collection("records")
    .where("saleDate", ">=", since)
    .orderBy("saleDate", "desc")
    .limit(SALES_LIST_LIMITS.maxRecords)
    .get();
  return snap.docs.map((d) => projectSale(d.id, d.data()));
}
