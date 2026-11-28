// Política de precios de venta de una empresa, del lado del servidor (Admin SDK).
//
// Documento `salesPolicy/{workspaceId}`: { maxDiscountPct, updatedAt, updatedBy }. El navegador
// no lo lee ni lo escribe (no hay regla de Firestore que lo permita): se consulta y se cambia
// por /api/ventas/politica, y /api/ventas/registrar lo lee dentro de la transacción de la venta.
import type { DocumentSnapshot, Firestore } from "firebase-admin/firestore";
import { DEFAULT_MAX_DISCOUNT_PCT, normalizeMaxDiscountPct } from "@/lib/salePricing";

export const policyDoc = (db: Firestore, ws: string) => db.collection("salesPolicy").doc(ws);
export const auditCol = (db: Firestore, ws: string) => db.collection("auditLog").doc(ws).collection("events");

/** Descuento máximo de Ventas. Sin política guardada: 0 %. */
export function maxDiscountFromSnap(snap: DocumentSnapshot): { maxDiscountPct: number; configured: boolean } {
  if (!snap.exists) return { maxDiscountPct: DEFAULT_MAX_DISCOUNT_PCT, configured: false };
  return { maxDiscountPct: normalizeMaxDiscountPct(snap.data()!.maxDiscountPct), configured: true };
}
