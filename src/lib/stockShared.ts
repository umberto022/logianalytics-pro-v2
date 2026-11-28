// Piezas compartidas por el ajuste de stock y la recepción de órdenes de compra, del lado del
// navegador (src/lib/firestore/inventory.ts y purchases.ts) y del servidor (src/lib/stockServer.ts,
// rutas /api/inventario/ajustar y /api/compras/recibir). Sin dependencias de Firebase.
import { newSaleOperationId, operationHash } from "@/lib/salesShared";

export type StockErrorCode =
  | "operation_mismatch" | "insufficient_stock" | "over_receipt" | "order_closed" | "order_changed"
  | "not_found" | "invalid" | "forbidden" | "unauthenticated" | "network";

/** Quién opera. Lo arma la ruta a partir del token y del perfil, nunca del cuerpo. */
export interface StockActor {
  uid: string;
  name: string;
  role: "admin" | "logistica";
}

export class StockError extends Error {
  constructor(message: string, public code: StockErrorCode) {
    super(message);
  }
}

/**
 * Límites (los aplica la ruta; el cliente avisa antes de enviar). Una recepción escribe por línea
 * hasta 3 documentos (existencias, movimiento, auditoría) más la orden y su evento: 3 x 100 + 2.
 */
export const STOCK_LIMITS = {
  maxLines: 100,
  maxQuantity: 1_000_000,
  maxNote: 500,
  maxText: 200,
  maxUrl: 2000,
  maxBodyBytes: 128 * 1024,
} as const;

export type AdjustMovementType = "purchase" | "sale" | "adjustment";

export interface StockAdjustParams {
  /** Identidad estable del ajuste. Conservar en los reintentos del mismo ajuste. */
  operationId: string;
  inventoryId: string;
  /** Entero distinto de cero: positivo entra, negativo sale. */
  delta: number;
  note: string;
  type: AdjustMovementType;
}

export interface ReceiveLine {
  /** Posición de la línea en `order.items`. */
  index: number;
  /** Id del producto/insumo de esa línea tal como lo ve el navegador: si la orden cambió, se rechaza. */
  inventoryId: string;
  /** Cantidad que se recibe AHORA (no el acumulado). 0 = solo actualizar serie/lote/foto. */
  quantity: number;
  serialNumber?: string;
  batchCode?: string;
  receiptPhotoUrl?: string;
}

export interface ReceiveOrderParams {
  /** Identidad estable de ESTA recepción (cada recepción parcial es una operación distinta). */
  operationId: string;
  orderId: string;
  lines: ReceiveLine[];
}

export type StockFailure = { ok: false; message: string; code?: StockErrorCode };
export type StockResult = { ok: true; message: string; alreadyRegistered?: boolean } | StockFailure;

export const STOCK_MISMATCH_MSG =
  "Esta operación ya se registró con otros datos. Revisa los movimientos de inventario antes de volver a intentarlo.";

export const newStockOperationId = newSaleOperationId;

/** Un `operationId` se usa como parte de ids de documentos: mismo formato que aceptan las rutas del servidor. */
export function isOperationId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,100}$/.test(value);
}

export function adjustHash(p: StockAdjustParams): string {
  return operationHash({ i: p.inventoryId, d: p.delta, n: p.note, t: p.type });
}

export function receiveHash(p: ReceiveOrderParams): string {
  return operationHash({
    o: p.orderId,
    l: [...p.lines].sort((a, b) => a.index - b.index).map((l) => [
      l.index, l.inventoryId, l.quantity, l.serialNumber ?? "", l.batchCode ?? "", l.receiptPhotoUrl ?? "",
    ]),
  });
}

/**
 * Identificador de operación para un formulario: el mismo mientras se reintenta con los MISMOS
 * datos (así un reintento tras una falla de red no duplica) y uno nuevo si la persona cambia algo.
 */
export function operationIdFor(holder: { current: { key: string; id: string } | null }, key: string): string {
  if (!holder.current || holder.current.key !== key) holder.current = { key, id: newStockOperationId() };
  return holder.current.id;
}
