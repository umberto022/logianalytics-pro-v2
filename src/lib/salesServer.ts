// Registro de ventas en el SERVIDOR (Admin SDK). Lo llama /api/ventas/registrar, que ya
// verificó token, rol y empresa. Una sola transacción lee y valida las existencias, crea las
// líneas de venta y sus movimientos y descuenta el inventario: o se escribe todo o nada.
//
// Idempotencia: la operación (`operationId`) fija los ids de los documentos; si la primera
// línea ya existe con la misma huella, se devuelve la venta ya creada sin tocar el inventario.
// No se deduce nada por cliente/importe/productos. Dos pestañas con operaciones distintas
// siguen siendo ventas independientes.
//
// Por qué aquí y no en reglas de Firestore: el Admin SDK no tiene el tope de accesos de reglas
// (20 por commit), así que cualquier carrito es seguro, y Ventas ya no necesita escribir
// inventario ni movimientos desde el navegador.
import { Timestamp, type Firestore, type DocumentSnapshot } from "firebase-admin/firestore";
import {
  SaleError, MISMATCH_MSG, buildInvoiceNumber, localInvoiceDay, fmtMoney, orderHash, quickHash,
  type SaleOrderParams, type SaleOrderResult, type QuickSaleParams, type QuickSaleResult,
} from "@/lib/salesShared";

const salesCol = (db: Firestore, ws: string) => db.collection("sales").doc(ws).collection("records");
const movCol = (db: Firestore, ws: string) => db.collection("inventoryMovements").doc(ws).collection("records");
const itemDoc = (db: Firestore, ws: string, id: string) => db.collection("inventory").doc(ws).collection("items").doc(id);

function toFailure(e: unknown) {
  if (e instanceof SaleError) return { ok: false as const, message: e.message, code: e.code };
  // Cualquier otro error (credenciales, rutas internas de Firestore, contención...) se queda en
  // el log del servidor; al cliente solo le llega un mensaje genérico.
  console.error("salesServer:", e);
  return { ok: false as const, message: "No se pudo registrar la venta. Reintenta: si ya se guardó, no se duplicará." };
}

export async function registerSaleOrderServer(db: Firestore, ws: string, params: SaleOrderParams): Promise<SaleOrderResult> {
  try {
    if (params.items.length === 0) return { ok: false, message: "Agrega al menos un producto" };

    const saleOrderId = params.operationId;
    const lineRef = (i: number) => salesCol(db, ws).doc(`${saleOrderId}_${i}`);
    const movRef = (i: number) => movCol(db, ws).doc(`${saleOrderId}_m${i}`);
    const invoiceNumber = buildInvoiceNumber(params.invoiceDay ?? localInvoiceDay(params.saleDate), saleOrderId);
    // El NCF solo se guarda si una persona lo escribió; el sistema no fabrica números fiscales.
    const ncf = (params.ncf ?? "").trim();
    const hash = orderHash(params, ncf);
    const saleTs = Timestamp.fromDate(params.saleDate);
    const dueTs = params.dueDate ? Timestamp.fromDate(params.dueDate) : undefined;

    return await db.runTransaction(async (tx): Promise<SaleOrderResult> => {
      // 1) ¿Esta operación ya se registró?
      const first = await tx.get(lineRef(0));
      if (first.exists) {
        const prev = first.data()!;
        if (prev.operationHash !== hash) throw new SaleError(MISMATCH_MSG, "operation_mismatch");
        return {
          ok: true, alreadyRegistered: true,
          message: "Esta venta ya estaba registrada: no se descontó inventario otra vez.",
          saleOrderId, invoiceNumber: (prev.invoiceNumber as string) ?? invoiceNumber, ncf: (prev.ncf as string) ?? ncf,
        };
      }

      // 2) Leer cada producto una vez y validar existencias sumando lo pedido por producto.
      const needed = new Map<string, number>();
      for (const it of params.items) needed.set(it.inventoryId, (needed.get(it.inventoryId) ?? 0) + it.quantity);
      const productIds = Array.from(needed.keys());
      const snaps = new Map<string, DocumentSnapshot>();
      const read = await tx.getAll(...productIds.map((id) => itemDoc(db, ws, id)));
      productIds.forEach((id, i) => snaps.set(id, read[i]));

      const problems: string[] = [];
      for (const id of productIds) {
        const snap = snaps.get(id)!;
        if (!snap.exists) throw new SaleError("Producto no encontrado en inventario", "not_found");
        const { currentStock, name } = snap.data()!;
        if (currentStock < needed.get(id)!) problems.push(`"${name}": disponible ${currentStock}, solicitado ${needed.get(id)}`);
      }
      if (problems.length > 0) {
        throw new SaleError(`Stock insuficiente para ${problems.join("; ")}. No se registró ninguna venta.`, "insufficient_stock");
      }

      // 3) Escribir ventas, movimientos y descuento (una vez por producto).
      const now = Timestamp.now();
      params.items.forEach((item, i) => {
        const { inventoryId, quantity, unitPrice } = item;
        const { sku, name, category, unitCost } = snaps.get(inventoryId)!.data()!;
        const totalRevenue = quantity * unitPrice;
        const totalCost = quantity * unitCost;
        tx.set(lineRef(i), {
          operationHash: hash,
          saleOrderId, invoiceNumber, ncf,
          inventoryId, sku,
          productName: name,
          category,
          quantity, unitPrice, unitCost,
          route: params.route, zone: params.zone,
          client: params.client,
          clientRnc: params.clientRnc ?? "",
          clientAddress: params.clientAddress ?? "",
          clientPhone: params.clientPhone ?? "",
          clientEmail: params.clientEmail ?? "",
          notes: params.notes ?? "",
          paymentStatus: params.paymentStatus,
          ...(dueTs ? { dueDate: dueTs } : {}),
          saleDate: saleTs,
          totalRevenue, totalCost, profit: totalRevenue - totalCost,
        });
        tx.set(movRef(i), {
          inventoryId, sku,
          productName: name,
          movementType: "sale",
          quantity: -quantity,
          reference: `Venta ${saleOrderId.slice(-6)}`,
          note: `${name} x${quantity} @ ${fmtMoney(unitPrice)}`,
          createdAt: now,
        });
      });
      for (const id of productIds) {
        const { currentStock } = snaps.get(id)!.data()!;
        tx.update(itemDoc(db, ws, id), { currentStock: currentStock - needed.get(id)!, updatedAt: now });
      }

      const total = params.items.reduce((sum, it) => sum + it.quantity * it.unitPrice, 0);
      return {
        ok: true,
        message: `Venta registrada · ${params.items.length} producto(s) · Total ${fmtMoney(total)}`,
        saleOrderId, invoiceNumber, ncf,
      };
    });
  } catch (e: unknown) {
    return toFailure(e);
  }
}

export async function registerSaleServer(db: Firestore, ws: string, params: QuickSaleParams): Promise<QuickSaleResult> {
  try {
    const itemRef = itemDoc(db, ws, params.inventoryId);
    const saleRef = salesCol(db, ws).doc(`${params.operationId}_0`);
    const movRef = movCol(db, ws).doc(`${params.operationId}_m0`);
    const hash = quickHash(params);

    return await db.runTransaction(async (tx): Promise<QuickSaleResult> => {
      const existing = await tx.get(saleRef);
      if (existing.exists) {
        if (existing.data()!.operationHash !== hash) throw new SaleError(MISMATCH_MSG, "operation_mismatch");
        return { ok: true, alreadyRegistered: true, message: "Esta venta ya estaba registrada: no se descontó inventario otra vez." };
      }

      const itemSnap = await tx.get(itemRef);
      if (!itemSnap.exists) throw new SaleError("Producto no encontrado", "not_found");
      const { sku, name, category, unitCost, currentStock } = itemSnap.data()!;
      if (currentStock < params.quantity) {
        throw new SaleError(`Stock insuficiente: disponible ${currentStock}, solicitado ${params.quantity}`, "insufficient_stock");
      }

      const totalRevenue = params.quantity * params.unitPrice;
      const totalCost = params.quantity * unitCost;
      const now = Timestamp.now();
      tx.set(saleRef, {
        operationHash: hash,
        inventoryId: params.inventoryId,
        sku, productName: name, category,
        quantity: params.quantity, unitPrice: params.unitPrice, unitCost,
        route: params.route, zone: params.zone, client: params.client,
        saleDate: Timestamp.fromDate(params.saleDate),
        totalRevenue, totalCost, profit: totalRevenue - totalCost,
      });
      tx.update(itemRef, { currentStock: currentStock - params.quantity, updatedAt: now });
      tx.set(movRef, {
        inventoryId: params.inventoryId, sku, productName: name,
        movementType: "sale",
        quantity: -params.quantity,
        reference: `Venta`,
        note: `${name} x${params.quantity} @ $${params.unitPrice}`,
        createdAt: now,
      });
      return { ok: true, message: "Venta registrada. Inventario actualizado automáticamente." };
    });
  } catch (e: unknown) {
    return toFailure(e);
  }
}
