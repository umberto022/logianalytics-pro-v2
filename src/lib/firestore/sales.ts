import {
  collection, doc, addDoc, getDocs, query, orderBy, where, limit,
  Timestamp, updateDoc,
} from "firebase/firestore";
import { db, auth } from "@/lib/firebase";
import { SALE_LIMITS, localInvoiceDay, type SaleFailure, type SaleOrderParams, type SaleOrderResult, type QuickSaleParams, type QuickSaleResult } from "@/lib/salesShared";
import type {
  Sale, SalesSummary, RouteStats, ProductStats, DailyStat, ClientStats, PaymentStatus,
} from "@/types";
import { format } from "date-fns";

const salesCol = (uid: string) => collection(db, "sales", uid, "records");

// ─── Registro de ventas ───────────────────────────────────────────────────────
//
// El registro lo hace el SERVIDOR (/api/ventas/registrar, Admin SDK): una sola transacción
// valida existencias, crea la venta y sus movimientos y descuenta el inventario. El navegador
// ya no escribe inventario, movimientos ni ventas nuevas (las reglas de Firestore se lo
// niegan al rol Ventas). Cada intento lleva un `operationId` estable: reintentar la MISMA
// operación devuelve la venta ya creada sin descontar otra vez. No se deduce nada por
// cliente/importe/productos, y dos pestañas generan operaciones independientes.

export { newSaleOperationId } from "@/lib/salesShared";

async function postSale<T extends SaleFailure | { ok: true }>(body: Record<string, unknown>): Promise<T | SaleFailure> {
  try {
    const user = auth.currentUser;
    if (!user) return { ok: false, code: "unauthenticated", message: "Inicia sesión para registrar ventas." };
    const token = await user.getIdToken();
    const res = await fetch("/api/ventas/registrar", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    const json = await res.json().catch(() => null);
    if (json && typeof json === "object" && "ok" in json) return json as T | SaleFailure;
    return { ok: false, message: "Respuesta inesperada del servidor. Revisa el historial antes de reintentar." };
  } catch {
    return {
      ok: false, code: "network",
      message: "No se pudo conectar con el servidor. Reintenta: si la venta ya se guardó, no se duplicará.",
    };
  }
}

export async function registerSale(uid: string, params: QuickSaleParams): Promise<QuickSaleResult> {
  return postSale<QuickSaleResult>({
    kind: "quick", workspaceId: uid, ...params, saleDate: params.saleDate.toISOString(),
  });
}

export async function registerSaleOrder(uid: string, params: SaleOrderParams): Promise<SaleOrderResult> {
  if (params.items.length === 0) return { ok: false, message: "Agrega al menos un producto" };
  if (params.items.length > SALE_LIMITS.maxLines) {
    return { ok: false, code: "invalid", message: `Una venta admite hasta ${SALE_LIMITS.maxLines} productos. Esta tiene ${params.items.length}; no se registró nada.` };
  }
  return postSale<SaleOrderResult>({
    kind: "order", workspaceId: uid, ...params, invoiceDay: localInvoiceDay(params.saleDate),
    saleDate: params.saleDate.toISOString(),
    dueDate: params.dueDate?.toISOString(),
  });
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function fmtCurrency(v: number) {
  return v.toLocaleString("es-DO", { style: "currency", currency: "DOP", minimumFractionDigits: 2 });
}

export async function getSales(uid: string, days: number): Promise<Sale[]> {
  const since = Timestamp.fromDate(
    new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  );
  const q = query(
    salesCol(uid),
    where("saleDate", ">=", since),
    orderBy("saleDate", "desc"),
    limit(1000)
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() } as Sale));
}

export async function getSalesByRange(uid: string, from: Date, to: Date): Promise<Sale[]> {
  const q = query(
    salesCol(uid),
    where("saleDate", ">=", Timestamp.fromDate(from)),
    where("saleDate", "<=", Timestamp.fromDate(to)),
    orderBy("saleDate", "desc"),
    limit(1000)
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() } as Sale));
}

export function computeSummary(sales: Sale[]): SalesSummary {
  return sales.reduce(
    (acc, s) => ({
      numSales:   acc.numSales + 1,
      totalUnits: acc.totalUnits + s.quantity,
      revenue:    acc.revenue + s.totalRevenue,
      cost:       acc.cost + s.totalCost,
      profit:     acc.profit + s.profit,
    }),
    { numSales: 0, totalUnits: 0, revenue: 0, cost: 0, profit: 0 }
  );
}

export function computeByRoute(sales: Sale[]): RouteStats[] {
  const map = new Map<string, RouteStats>();
  for (const s of sales) {
    const key = s.route?.trim() || "Sin ruta";
    const cur = map.get(key) ?? {
      route: key, numSales: 0, totalUnits: 0,
      revenue: 0, cost: 0, profit: 0, marginPct: 0,
    };
    cur.numSales++;
    cur.totalUnits += s.quantity;
    cur.revenue    += s.totalRevenue;
    cur.cost       += s.totalCost;
    cur.profit     += s.profit;
    map.set(key, cur);
  }
  return Array.from(map.values()).map((r) => ({
    ...r,
    marginPct: r.revenue > 0 ? +(r.profit / r.revenue * 100).toFixed(1) : 0,
  })).sort((a, b) => b.profit - a.profit);
}

export function computeByProduct(sales: Sale[]): ProductStats[] {
  const map = new Map<string, ProductStats>();
  for (const s of sales) {
    const key = s.sku;
    const cur = map.get(key) ?? {
      sku: s.sku, productName: s.productName, category: s.category,
      numSales: 0, totalUnits: 0, revenue: 0, cost: 0, profit: 0, marginPct: 0,
    };
    cur.numSales++;
    cur.totalUnits += s.quantity;
    cur.revenue    += s.totalRevenue;
    cur.cost       += s.totalCost;
    cur.profit     += s.profit;
    map.set(key, cur);
  }
  return Array.from(map.values()).map((p) => ({
    ...p,
    marginPct: p.revenue > 0 ? +(p.profit / p.revenue * 100).toFixed(1) : 0,
  })).sort((a, b) => b.profit - a.profit);
}

export function computeByClient(sales: Sale[]): ClientStats[] {
  const map = new Map<string, ClientStats>();
  for (const s of sales) {
    const key = s.client?.trim() || "Sin cliente";
    const cur = map.get(key) ?? {
      client: key, numSales: 0, totalUnits: 0, revenue: 0, profit: 0, marginPct: 0,
    };
    cur.numSales++;
    cur.totalUnits += s.quantity;
    cur.revenue    += s.totalRevenue;
    cur.profit     += s.profit;
    map.set(key, cur);
  }
  return Array.from(map.values()).map((c) => ({
    ...c,
    marginPct: c.revenue > 0 ? +(c.profit / c.revenue * 100).toFixed(1) : 0,
  })).sort((a, b) => b.revenue - a.revenue);
}

export async function updateSalePaymentStatus(
  uid: string,
  saleId: string,
  status: PaymentStatus
): Promise<{ ok: boolean; message: string }> {
  try {
    await updateDoc(doc(salesCol(uid), saleId), { paymentStatus: status, updatedAt: Timestamp.now() });
    return { ok: true, message: "Estado actualizado" };
  } catch (e: unknown) {
    return { ok: false, message: e instanceof Error ? e.message : "Error" };
  }
}

export function computeDailyStats(sales: Sale[]): DailyStat[] {
  const map = new Map<string, DailyStat>();
  for (const s of sales) {
    const d = format(s.saleDate.toDate(), "yyyy-MM-dd");
    const cur = map.get(d) ?? { date: d, revenue: 0, profit: 0 };
    cur.revenue += s.totalRevenue;
    cur.profit  += s.profit;
    map.set(d, cur);
  }
  return Array.from(map.values()).sort((a, b) => a.date.localeCompare(b.date));
}
