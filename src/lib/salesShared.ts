// Piezas compartidas por el registro de ventas del cliente (src/lib/firestore/sales.ts)
// y del servidor (src/lib/salesServer.ts, ruta /api/ventas/registrar). Sin dependencias
// de Firebase: se importa desde ambos lados.
import type { PaymentStatus } from "@/types";

export type SaleErrorCode =
  | "operation_mismatch" | "insufficient_stock" | "price_not_allowed" | "not_found" | "invalid" | "forbidden" | "unauthenticated" | "network";

/** Quién registra la venta. Lo arma la ruta a partir del token y del perfil, nunca del cuerpo. */
export interface SaleActor {
  uid: string;
  name: string;
  role: "admin" | "ventas";
}

/** Por qué se rechazó el precio de un producto. Solo precio de lista y descuento: nunca el costo. */
export interface PriceIssue {
  inventoryId: string;
  productName: string;
  problem: "zero_price" | "below_min" | "above_list" | "no_list_price" | "reason_required";
  listPrice: number | null;
  /** Rango que puede cobrar Ventas: de `minPrice` a `maxPrice` (el precio de lista), ambos inclusive. */
  minPrice: number | null;
  maxPrice: number | null;
  maxDiscountPct: number;
}

export class SaleError extends Error {
  constructor(message: string, public code: SaleErrorCode, public priceIssues?: PriceIssue[]) {
    super(message);
  }
}

/**
 * Límites de una venta (los aplica la ruta; el cliente avisa antes de enviar). Se derivan de la
 * transacción: por línea se escriben 2 documentos (venta + movimiento) y por producto distinto
 * 1 más (descuento), es decir hasta 3 x 100 = 300 escrituras, bajo el tope de 500 de un commit;
 * y se leen hasta 100 productos dentro de la transacción. El cuerpo JSON de una venta máxima
 * pesa ~12 KB, así que 64 KB deja margen sin admitir peticiones arbitrarias. Cantidad entera
 * como en `saleSchema` (schemas.ts).
 */
export const SALE_LIMITS = {
  maxLines: 100,
  maxQuantity: 1_000_000,
  maxUnitPrice: 1_000_000_000,
  maxBodyBytes: 64 * 1024,
} as const;

export interface SaleOrderParams {
  /** Identidad estable de la operación (= saleOrderId). Conservar en los reintentos de la misma venta. */
  operationId: string;
  items: Array<{ inventoryId: string; quantity: number; unitPrice: number }>;
  route: string;
  zone: string;
  client: string;
  clientRnc?: string;
  clientAddress?: string;
  clientPhone?: string;
  clientEmail?: string;
  notes?: string;
  ncf?: string;
  saleDate: Date;
  /** AAMMDD de la fecha LOCAL del navegador (como siempre se armó el número de factura); si falta, se usa la del servidor. */
  invoiceDay?: string;
  paymentStatus: PaymentStatus;
  dueDate?: Date;
  /** Motivo del precio cero (solo Administración). */
  priceReason?: string;
}

export interface QuickSaleParams {
  operationId: string;
  inventoryId: string;
  quantity: number;
  unitPrice: number;
  route: string;
  zone: string;
  client: string;
  saleDate: Date;
  /** Motivo del precio cero (solo Administración). */
  priceReason?: string;
}

export type SaleFailure = { ok: false; message: string; code?: SaleErrorCode; priceIssues?: PriceIssue[] };
export type SaleOrderResult =
  | { ok: true; message: string; saleOrderId: string; invoiceNumber: string; ncf: string; alreadyRegistered?: boolean }
  | SaleFailure;
export type QuickSaleResult = { ok: true; message: string; alreadyRegistered?: boolean } | SaleFailure;

export const MISMATCH_MSG =
  "Esta operación ya se registró con otros datos. Revisa el historial de ventas antes de volver a intentarlo.";

export function newSaleOperationId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Huella corta del contenido de una operación: detecta reusar un operationId con datos distintos (no es una regla de duplicados). */
export function operationHash(payload: unknown): string {
  const str = JSON.stringify(payload);
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return `${(h >>> 0).toString(36)}-${str.length.toString(36)}`;
}

/** AAMMDD según la zona horaria de quien lo calcula. */
export function localInvoiceDay(d: Date): string {
  const yy = String(d.getFullYear()).slice(2);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yy}${mm}${dd}`;
}

/** FAC-AAMMDD-XXXX (número interno guardado; se muestra como VTA-…, ver commercialDocs). */
export function buildInvoiceNumber(day: string, operationId: string): string {
  return `FAC-${day}-${operationId.slice(-4).toUpperCase()}`;
}

export function fmtMoney(v: number) {
  return v.toLocaleString("es-DO", { style: "currency", currency: "DOP", minimumFractionDigits: 2 });
}

export function orderHash(p: SaleOrderParams, ncf: string): string {
  return operationHash({
    it: p.items.map((x) => [x.inventoryId, x.quantity, x.unitPrice]),
    r: p.route, z: p.zone, c: p.client,
    rnc: p.clientRnc ?? "", a: p.clientAddress ?? "", ph: p.clientPhone ?? "", em: p.clientEmail ?? "",
    n: p.notes ?? "", ncf, d: p.saleDate.getTime(), ps: p.paymentStatus, due: p.dueDate?.getTime() ?? null,
    // Solo entra en la huella si viene: una venta sin motivo conserva la huella de siempre.
    ...(p.priceReason?.trim() ? { pr: p.priceReason.trim() } : {}),
  });
}

export function quickHash(p: QuickSaleParams): string {
  return operationHash({
    i: p.inventoryId, q: p.quantity, p: p.unitPrice, r: p.route, z: p.zone, c: p.client, d: p.saleDate.getTime(),
    ...(p.priceReason?.trim() ? { pr: p.priceReason.trim() } : {}),
  });
}
