import {
  collection, doc, getDocs, addDoc, updateDoc, deleteDoc,
  Timestamp,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import type { PurchaseOrder } from "@/types";
import { logAudit } from "./auditLog";
import { postStock } from "@/lib/stockClient";
import { STOCK_LIMITS, type ReceiveLine, type StockResult } from "@/lib/stockShared";

const ordersCol = (uid: string) =>
  collection(db, "purchaseOrders", uid, "orders");

/**
 * Máximo de líneas de una orden creada o editada desde el navegador. Es el número de líneas que
 * las reglas de Firestore pueden comprobar una por una (docs/REGLAS_RECEPCION_AUDITORIA.md); debe
 * coincidir con `lineasSinRecepcion` en firestore.rules.
 */
export const MAX_ORDER_LINES = 100;

function generateOrderNumber(): string {
  const now = new Date();
  const y   = now.getFullYear().toString().slice(-2);
  const m   = String(now.getMonth() + 1).padStart(2, "0");
  const d   = String(now.getDate()).padStart(2, "0");
  const rand = Math.floor(Math.random() * 9000) + 1000;
  return `OC-${y}${m}${d}-${rand}`;
}

export async function listPurchaseOrders(uid: string): Promise<PurchaseOrder[]> {
  const snap = await getDocs(ordersCol(uid));
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() } as PurchaseOrder))
    .sort((a, b) => b.createdAt.seconds - a.createdAt.seconds);
}

export async function createPurchaseOrder(
  uid: string,
  data: Omit<PurchaseOrder, "id" | "orderNumber" | "createdAt" | "updatedAt">
): Promise<{ ok: boolean; message: string; id?: string }> {
  try {
    const now = Timestamp.now();
    const ref = await addDoc(ordersCol(uid), {
      ...data,
      orderNumber: generateOrderNumber(),
      createdAt: now,
      updatedAt: now,
    });
    void logAudit(uid, "purchase_create", ref.id, data.supplierName, `${data.items.length} ${data.orderType === "insumo" ? "insumos" : "productos"} · Total: ${data.total}`);
    return { ok: true, message: "Orden creada", id: ref.id };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Error desconocido";
    return { ok: false, message: msg };
  }
}

export async function updatePurchaseOrder(
  uid: string,
  orderId: string,
  data: Partial<Omit<PurchaseOrder, "id" | "orderNumber" | "createdAt">>
): Promise<{ ok: boolean; message: string }> {
  try {
    await updateDoc(doc(ordersCol(uid), orderId), { ...data, updatedAt: Timestamp.now() });
    return { ok: true, message: "Orden actualizada" };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Error";
    return { ok: false, message: msg };
  }
}

// La recepción la hace el SERVIDOR (/api/compras/recibir, Admin SDK): existencias, movimientos,
// la orden y la auditoría en una sola transacción. `lines` trae lo que se recibe AHORA por línea
// (no el acumulado) y `operationId` identifica esta recepción: reintentar con el mismo id no
// vuelve a sumar inventario (ver docs/INVENTARIO_ATOMICO.md).
export async function receivePurchaseOrder(
  uid: string,
  orderId: string,
  lines: ReceiveLine[],
  operationId: string
): Promise<StockResult> {
  if (lines.length > STOCK_LIMITS.maxLines) {
    return { ok: false, code: "invalid", message: `Una recepción admite hasta ${STOCK_LIMITS.maxLines} líneas. Recibe la orden en partes; no se guardó nada.` };
  }
  return postStock("/api/compras/recibir", { workspaceId: uid, operationId, orderId, lines });
}

export async function deletePurchaseOrder(
  uid: string,
  orderId: string
): Promise<{ ok: boolean; message: string }> {
  try {
    await deleteDoc(doc(ordersCol(uid), orderId));
    return { ok: true, message: "Orden eliminada" };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Error";
    return { ok: false, message: msg };
  }
}
