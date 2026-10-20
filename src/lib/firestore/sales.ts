import {
  collection, doc, addDoc, getDocs, query, orderBy, where, limit,
  Timestamp, updateDoc, runTransaction,
  type DocumentSnapshot, type DocumentData,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import type {
  Sale, SalesSummary, RouteStats, ProductStats, DailyStat, ClientStats, PaymentStatus,
} from "@/types";
import { format } from "date-fns";

const salesCol = (uid: string) => collection(db, "sales", uid, "records");
const invItemDoc = (uid: string, itemId: string) =>
  doc(db, "inventory", uid, "items", itemId);
const movCol = (uid: string) =>
  collection(db, "inventoryMovements", uid, "records");

// ─── Registro de ventas: transaccional e idempotente ─────────────────────────
//
// Cada intento de venta lleva un `operationId` estable (lo crea la pantalla una
// vez y lo conserva en los reintentos). Los documentos de la venta usan ids
// DETERMINISTAS derivados de él, así que dentro de la transacción basta leer el
// primero para saber si esa operación ya se registró: si existe, se devuelve la
// venta ya creada y NO se toca el inventario. No se deduce nada por
// cliente/importe/productos: dos ventas legítimas idénticas tienen operationId
// distinto y se registran las dos.
//
// Límite: esto NO impide que dos pestañas generen dos operaciones
// independientes (cada una tiene su propio operationId).

export class SaleError extends Error {
  constructor(message: string, public code: "operation_mismatch" | "insufficient_stock" | "not_found" | "too_many_products" | "duplicate_product") {
    super(message);
  }
}

/**
 * Máximo de productos DISTINTOS por venta para el rol Ventas. Un commit de Firestore admite 20
 * accesos de reglas (y 10 por operación). Por producto se escriben 3 documentos (producto,
 * movimiento, línea de venta) y cada escritura hace ~4 accesos (2 perfiles del roleIn + 2
 * cruces), aprox. 10 por producto si el conteo se suma por operación sin deduplicar entre
 * operaciones => 20 / 10 = 2 productos. Si Firestore deduplica por documento en el commit
 * serían 3n + 2 <= 20 => 6. El emulador NO aplica el límite (60 productos pasaron), así que no
 * confirma ninguno de los dos: se fija el valor garantizado por el modelo pesimista y se sube
 * solo tras probarlo en un proyecto de Firebase de prueba (ver ESTADO.md). Admin no depende de
 * esto (sus reglas no hacen esos cruces). Una venta NUNCA se divide en operaciones parciales.
 */
export const VENTAS_MAX_PRODUCTS_PER_SALE = 2;

export function newSaleOperationId(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Huella corta del contenido de una operación: detecta reusar un operationId con datos distintos (no es una regla de duplicados). */
function operationHash(payload: unknown): string {
  const str = JSON.stringify(payload);
  let h = 5381;
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  return `${(h >>> 0).toString(36)}-${str.length.toString(36)}`;
}

const MISMATCH_MSG =
  "Esta operación ya se registró con otros datos. Revisa el historial de ventas antes de volver a intentarlo.";

type SaleFailure = { ok: false; message: string; code?: SaleError["code"] };

function toFailure(e: unknown): SaleFailure {
  if (e instanceof SaleError) return { ok: false, message: e.message, code: e.code };
  return { ok: false, message: e instanceof Error ? e.message : "Error desconocido" };
}

export async function registerSale(
  uid: string,
  params: {
    operationId: string;
    inventoryId: string;
    quantity: number;
    unitPrice: number;
    route: string;
    zone: string;
    client: string;
    saleDate: Date;
  }
): Promise<{ ok: true; message: string; alreadyRegistered?: boolean } | SaleFailure> {
  try {
    const itemRef = invItemDoc(uid, params.inventoryId);
    // Ids deterministas: las reglas de Firestore vinculan el descuento de stock con el
    // movimiento `<op>_m_<producto>` y con la venta `<op>_0` creados en el mismo commit.
    const saleRef = doc(salesCol(uid), `${params.operationId}_${params.inventoryId}`);
    const movRef  = doc(movCol(uid), `${params.operationId}_m_${params.inventoryId}`);
    const hash = operationHash({
      i: params.inventoryId, q: params.quantity, p: params.unitPrice,
      r: params.route, z: params.zone, c: params.client, d: params.saleDate.getTime(),
    });

    return await runTransaction(db, async (tx) => {
      const existing = await tx.get(saleRef);
      if (existing.exists()) {
        if (existing.data().operationHash !== hash) throw new SaleError(MISMATCH_MSG, "operation_mismatch");
        return { ok: true as const, alreadyRegistered: true, message: "Esta venta ya estaba registrada: no se descontó inventario otra vez." };
      }

      const itemSnap = await tx.get(itemRef);
      if (!itemSnap.exists()) throw new SaleError("Producto no encontrado", "not_found");
      const { sku, name, category, unitCost, currentStock } = itemSnap.data();
      if (currentStock < params.quantity)
        throw new SaleError(`Stock insuficiente: disponible ${currentStock}, solicitado ${params.quantity}`, "insufficient_stock");

      const totalRevenue = params.quantity * params.unitPrice;
      const totalCost    = params.quantity * unitCost;
      const now          = Timestamp.now();

      tx.set(saleRef, {
        operationHash: hash,
        inventoryId:  params.inventoryId,
        sku,
        productName:  name,
        category,
        quantity:     params.quantity,
        unitPrice:    params.unitPrice,
        unitCost,
        route:        params.route,
        zone:         params.zone,
        client:       params.client,
        saleDate:     Timestamp.fromDate(params.saleDate),
        totalRevenue,
        totalCost,
        profit:       totalRevenue - totalCost,
      });
      tx.update(itemRef, { currentStock: currentStock - params.quantity, updatedAt: now, lastMovementId: movRef.id });
      tx.set(movRef, {
        inventoryId:  params.inventoryId,
        sku,
        productName:  name,
        movementType: "sale",
        stockBefore:  currentStock,
        quantity:     -params.quantity,
        reference:    `Venta`,
        note:         `${name} x${params.quantity} @ $${params.unitPrice}`,
        createdAt:    now,
      });
      return { ok: true as const, message: "Venta registrada. Inventario actualizado automáticamente." };
    });
  } catch (e: unknown) {
    return toFailure(e);
  }
}

// ─── Multi-item sale order ────────────────────────────────────────────────────

export async function registerSaleOrder(
  uid: string,
  params: {
    /** Identidad estable de la operación (= saleOrderId). Conservar en los reintentos de la misma venta. */
    operationId: string;
    /** Tope de productos distintos (rol Ventas: VENTAS_MAX_PRODUCTS_PER_SALE). Se valida ANTES de escribir. */
    maxDistinctProducts?: number;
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
    paymentStatus: PaymentStatus;
    dueDate?: Date;
  }
): Promise<
  | { ok: true; message: string; saleOrderId: string; invoiceNumber: string; ncf: string; alreadyRegistered?: boolean }
  | SaleFailure
> {
  try {
    if (params.items.length === 0) return { ok: false, message: "Agrega al menos un producto" };
    const distinct = new Set(params.items.map((it) => it.inventoryId));
    if (distinct.size !== params.items.length) {
      return { ok: false, code: "duplicate_product", message: "Un producto aparece más de una vez en la venta. Junta las cantidades en una sola línea." };
    }
    if (params.maxDistinctProducts !== undefined && distinct.size > params.maxDistinctProducts) {
      return {
        ok: false, code: "too_many_products",
        message: `Tu rol permite hasta ${params.maxDistinctProducts} productos distintos por venta (esta tiene ${distinct.size}). No se registró nada; quita productos o pide a un administrador que registre esta venta.`,
      };
    }

    const saleOrderId = params.operationId;
    // Línea de venta con id `<op>_<producto>`: las reglas la cruzan con el movimiento y el descuento de ese producto.
    const lineSaleRef = (i: number) => doc(salesCol(uid), `${saleOrderId}_${params.items[i].inventoryId}`);
    // Un movimiento por producto (no por línea): las reglas exigen que su cantidad sea
    // exactamente el descuento de ese producto en esta venta.
    const productMovRef = (productId: string) => doc(movCol(uid), `${saleOrderId}_m_${productId}`);

    const saleTs    = Timestamp.fromDate(params.saleDate);
    const dueDateTs = params.dueDate ? Timestamp.fromDate(params.dueDate) : undefined;

    // Build invoice number: FAC-YYMMDD-XXXX
    const d   = params.saleDate;
    const yy  = String(d.getFullYear()).slice(2);
    const mm  = String(d.getMonth() + 1).padStart(2, "0");
    const dd  = String(d.getDate()).padStart(2, "0");
    const invoiceNumber = `FAC-${yy}${mm}${dd}-${saleOrderId.slice(-4).toUpperCase()}`;

    // El NCF solo se guarda si una persona lo escribió (campo opcional). El
    // sistema ya no fabrica números "B01/B02": no están autorizados por la DGII.
    const ncf = (params.ncf ?? "").trim();

    const hash = operationHash({
      it: params.items.map((x) => [x.inventoryId, x.quantity, x.unitPrice]),
      r: params.route, z: params.zone, c: params.client,
      rnc: params.clientRnc ?? "", a: params.clientAddress ?? "", ph: params.clientPhone ?? "", em: params.clientEmail ?? "",
      n: params.notes ?? "", ncf, d: params.saleDate.getTime(), ps: params.paymentStatus, due: params.dueDate?.getTime() ?? null,
    });

    return await runTransaction(db, async (tx) => {
      // 1) ¿Esta operación ya se registró? (lectura del primer documento de la venta)
      const first = await tx.get(lineSaleRef(0));
      if (first.exists()) {
        const prev = first.data();
        if (prev.operationHash !== hash) throw new SaleError(MISMATCH_MSG, "operation_mismatch");
        return {
          ok: true as const, alreadyRegistered: true,
          message: "Esta venta ya estaba registrada: no se descontó inventario otra vez.",
          saleOrderId, invoiceNumber: (prev.invoiceNumber as string) ?? invoiceNumber, ncf: (prev.ncf as string) ?? ncf,
        };
      }

      // 2) Leer cada producto UNA vez (todas las lecturas antes de escribir) y validar existencias
      //    sumando lo pedido por producto, por si el mismo aparece en más de una línea.
      const needed = new Map<string, number>();
      for (const it of params.items) needed.set(it.inventoryId, (needed.get(it.inventoryId) ?? 0) + it.quantity);
      const productIds = Array.from(needed.keys());
      const snaps = new Map<string, DocumentSnapshot<DocumentData>>();
      await Promise.all(productIds.map(async (id) => { snaps.set(id, await tx.get(invItemDoc(uid, id))); }));

      const problems: string[] = [];
      for (const id of productIds) {
        const snap = snaps.get(id)!;
        if (!snap.exists()) throw new SaleError("Producto no encontrado en inventario", "not_found");
        const { currentStock, name } = snap.data()!;
        if (currentStock < needed.get(id)!) problems.push(`"${name}": disponible ${currentStock}, solicitado ${needed.get(id)}`);
      }
      if (problems.length > 0) {
        throw new SaleError(`Stock insuficiente para ${problems.join("; ")}. No se registró ninguna venta.`, "insufficient_stock");
      }

      // 3) Escribir: ventas, descuento de inventario (una vez por producto) y movimientos
      const now = Timestamp.now();
      params.items.forEach((item, i) => {
        const { inventoryId, quantity, unitPrice } = item;
        const { sku, name, category, unitCost } = snaps.get(inventoryId)!.data()!;
        const totalRevenue = quantity * unitPrice;
        const totalCost    = quantity * unitCost;

        tx.set(lineSaleRef(i), {
          operationHash: hash,
          saleOrderId, invoiceNumber, ncf,
          inventoryId, sku,
          productName: name,
          category,
          quantity, unitPrice, unitCost,
          route: params.route, zone: params.zone,
          client:        params.client,
          clientRnc:     params.clientRnc     ?? "",
          clientAddress: params.clientAddress ?? "",
          clientPhone:   params.clientPhone   ?? "",
          clientEmail:   params.clientEmail   ?? "",
          notes:         params.notes         ?? "",
          paymentStatus: params.paymentStatus,
          ...(dueDateTs ? { dueDate: dueDateTs } : {}),
          saleDate: saleTs,
          totalRevenue, totalCost, profit: totalRevenue - totalCost,
        });
      });
      for (const id of productIds) {
        const { sku, name, currentStock } = snaps.get(id)!.data()!;
        const qty = needed.get(id)!;
        const lines = params.items.filter((it) => it.inventoryId === id);
        const movRef = productMovRef(id);
        tx.update(invItemDoc(uid, id), { currentStock: currentStock - qty, updatedAt: now, lastMovementId: movRef.id });
        tx.set(movRef, {
          inventoryId: id, sku,
          productName: name,
          movementType: "sale",
          stockBefore: currentStock,
          quantity: -qty,
          reference: `Venta ${saleOrderId.slice(-6)}`,
          note: lines.length === 1
            ? `${name} x${qty} @ ${fmtCurrency(lines[0].unitPrice)}`
            : `${name} x${qty} (${lines.length} líneas)`,
          createdAt: now,
        });
      }

      const total = params.items.reduce((sum, it) => sum + it.quantity * it.unitPrice, 0);
      return {
        ok: true as const,
        message: `Venta registrada · ${params.items.length} producto(s) · Total ${fmtCurrency(total)}`,
        saleOrderId, invoiceNumber, ncf,
      };
    });
  } catch (e: unknown) {
    return toFailure(e);
  }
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
