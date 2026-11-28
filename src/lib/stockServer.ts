// Ajuste de stock y recepción de órdenes de compra en el SERVIDOR (Admin SDK). Los llaman
// /api/inventario/ajustar y /api/compras/recibir, que ya verificaron token, rol y empresa.
//
// Cada operación es UNA transacción que lee dentro de ella las existencias (y la orden) y escribe
// existencias, movimientos, la orden y la auditoría: o se guarda todo o no se guarda nada. Dos
// operaciones simultáneas sobre el mismo producto o la misma orden se ordenan entre sí (la
// transacción se reintenta con los datos frescos), así que ninguna pisa a la otra.
//
// Idempotencia (mismo patrón que src/lib/salesServer.ts): el `operationId` del navegador fija los
// ids de los documentos (`<op>_m<i>` para movimientos) y, en la recepción, deja una marca en la
// propia orden (`receiptOperations.<op>`). Repetir la MISMA operación devuelve el resultado ya
// guardado sin volver a sumar; el mismo id con datos distintos se rechaza.
import { Timestamp, type Firestore, type DocumentReference, type DocumentSnapshot, type Transaction } from "firebase-admin/firestore";
import {
  StockError, STOCK_MISMATCH_MSG, adjustHash, receiveHash,
  type ReceiveLine, type ReceiveOrderParams, type StockActor, type StockAdjustParams, type StockResult,
} from "@/lib/stockShared";

const itemDoc = (db: Firestore, ws: string, id: string) => db.collection("inventory").doc(ws).collection("items").doc(id);
const movCol = (db: Firestore, ws: string) => db.collection("inventoryMovements").doc(ws).collection("records");
const orderDoc = (db: Firestore, ws: string, id: string) => db.collection("purchaseOrders").doc(ws).collection("orders").doc(id);
const rawCol = (db: Firestore, ws: string) => db.collection("users").doc(ws).collection("rawMaterials");
const rawMovCol = (db: Firestore, ws: string) => db.collection("users").doc(ws).collection("rawMaterialMovements");
const auditCol = (db: Firestore, ws: string) => db.collection("auditLog").doc(ws).collection("events");

// Varias operaciones a la vez sobre el mismo documento se reintentan entre sí; el valor por
// defecto (5 intentos) se queda corto cuando coinciden muchas.
const TX_OPTIONS = { maxAttempts: 12 } as const;
const OUTER_ATTEMPTS = 4;

/** Errores pasajeros de contención o de red: la transacción no se confirmó y se puede repetir entera. */
function isTransient(e: unknown): boolean {
  if (e instanceof StockError) return false;
  const code = (e as { code?: unknown } | null)?.code;
  const message = e instanceof Error ? e.message : "";
  // 4 DEADLINE_EXCEEDED, 10 ABORTED, 14 UNAVAILABLE; y la transacción que el servidor cerró
  // mientras esperaba a otra (llega como "Transaction is invalid or closed").
  return code === 4 || code === 10 || code === 14 || /transaction is invalid or closed/i.test(message);
}

/**
 * Ejecuta la transacción y, si se agotan sus reintentos por contención, la repite entera con una
 * espera corta. Es seguro porque cada operación es idempotente: si un intento anterior llegó a
 * confirmarse, el siguiente encuentra la marca y devuelve el resultado ya guardado.
 */
async function runTx<T>(db: Firestore, fn: (tx: Transaction) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.runTransaction(fn, TX_OPTIONS);
    } catch (e) {
      if (attempt >= OUTER_ATTEMPTS || !isTransient(e)) throw e;
      await new Promise((r) => setTimeout(r, 150 * attempt + Math.floor(Math.random() * 200)));
    }
  }
}
const EPS = 1e-9;

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const signed = (n: number) => `${n > 0 ? "+" : ""}${n}`;

function toFailure(e: unknown): StockResult {
  if (e instanceof StockError) return { ok: false, message: e.message, code: e.code };
  // Cualquier otro error (credenciales, contención, rutas internas...) se queda en el log del
  // servidor; al cliente solo le llega un mensaje genérico.
  console.error("stockServer:", e);
  return { ok: false, message: "No se pudo guardar la operación. Reintenta: si ya se guardó, no se duplicará." };
}

const actorFields = (actor: StockActor) => ({ actorUid: actor.uid, actorName: actor.name, actorRole: actor.role });

// ─── Ajuste de stock ──────────────────────────────────────────────────────────

export async function adjustStockServer(
  db: Firestore, ws: string, params: StockAdjustParams, actor: StockActor,
): Promise<StockResult> {
  try {
    const { operationId, inventoryId, delta, note, type } = params;
    if (!Number.isInteger(delta) || delta === 0) throw new StockError("La cantidad del ajuste debe ser un número entero distinto de cero.", "invalid");
    if ((type === "purchase" && delta < 0) || (type === "sale" && delta > 0)) {
      throw new StockError("La cantidad no corresponde con el tipo de movimiento.", "invalid");
    }

    const itemRef = itemDoc(db, ws, inventoryId);
    const movRef = movCol(db, ws).doc(`${operationId}_m0`);
    const hash = adjustHash(params);

    return await runTx(db, async (tx): Promise<StockResult> => {
      const existing = await tx.get(movRef);
      if (existing.exists) {
        if (existing.data()!.operationHash !== hash) throw new StockError(STOCK_MISMATCH_MSG, "operation_mismatch");
        return { ok: true, alreadyRegistered: true, message: "Este ajuste ya estaba registrado: no se aplicó otra vez." };
      }

      const snap = await tx.get(itemRef);
      if (!snap.exists) throw new StockError("Producto no encontrado", "not_found");
      const prev = snap.data()!;
      const current = num(prev.currentStock);
      const newStock = current + delta;
      // Las existencias nunca quedan negativas. Antes la salida se recortaba a 0 pero el movimiento
      // guardaba la cantidad completa (y dejaba de conciliar); ahora la operación se rechaza entera.
      if (newStock < 0) {
        throw new StockError(
          `Stock insuficiente de "${prev.name}": disponible ${current}, se intentó retirar ${-delta}. No se guardó nada.`,
          "insufficient_stock",
        );
      }

      const now = Timestamp.now();
      tx.update(itemRef, { currentStock: newStock, updatedAt: now });
      tx.set(movRef, {
        operationHash: hash,
        inventoryId,
        sku: prev.sku ?? "",
        productName: prev.name ?? "",
        movementType: type,
        quantity: delta,
        reference: "",
        note,
        serialNumber: "",
        batchCode: "",
        receiptPhotoUrl: "",
        createdAt: now,
      });
      tx.set(auditCol(db, ws).doc(`ajuste_${operationId}`), {
        action: "stock_adjust",
        entityId: inventoryId,
        entityName: prev.name ?? "",
        detail: `${type}: ${signed(delta)} → ${newStock} uds. ${note ? `(${note})` : ""}`,
        ...actorFields(actor),
        createdAt: now,
      });
      return { ok: true, message: `Stock actualizado: ${newStock} unidades` };
    });
  } catch (e: unknown) {
    return toFailure(e);
  }
}

// ─── Recepción de orden de compra ─────────────────────────────────────────────

type OrderItem = Record<string, unknown> & {
  inventoryId: string; productName: string; qtyOrdered: number; qtyReceived: number;
};

const CLOSED_MSG: Record<string, string> = {
  recibida: "Esta orden ya fue recibida por completo. No se guardó nada.",
  cancelada: "Esta orden está cancelada y no se puede recibir.",
};

export async function receivePurchaseOrderServer(
  db: Firestore, ws: string, params: ReceiveOrderParams, actor: StockActor,
): Promise<StockResult> {
  try {
    const { operationId, orderId } = params;
    const lines = [...params.lines].sort((a, b) => a.index - b.index);
    if (lines.length === 0) throw new StockError("Ingresa al menos una unidad a recibir", "invalid");
    if (lines.some((l, i) => i > 0 && lines[i - 1].index === l.index)) {
      throw new StockError("La recepción repite una línea de la orden.", "invalid");
    }
    const hash = receiveHash(params);
    const orderRef = orderDoc(db, ws, orderId);

    return await runTx(db, async (tx): Promise<StockResult> => {
      // 1) La orden, leída dentro de la transacción: de aquí salen lo pendiente y el estado.
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists) throw new StockError("Orden no encontrada", "not_found");
      const order = orderSnap.data()!;
      const isInsumo = order.orderType === "insumo";
      const operations = (order.receiptOperations ?? {}) as Record<string, { hash?: string; status?: string }>;

      // 2) ¿Esta recepción ya se registró?
      const done = operations[operationId];
      if (done) {
        if (done.hash !== hash) throw new StockError(STOCK_MISMATCH_MSG, "operation_mismatch");
        return { ok: true, alreadyRegistered: true, message: "Esta recepción ya estaba registrada: no se sumó inventario otra vez." };
      }

      // Los insumos (materia prima) son solo de Administración, como en las reglas de Firestore.
      if (isInsumo && actor.role !== "admin") {
        throw new StockError("Solo Administración puede recibir órdenes de insumos.", "forbidden");
      }
      if (order.status !== "pendiente" && order.status !== "parcial") {
        throw new StockError(CLOSED_MSG[order.status as string] ?? "Esta orden no admite recepciones.", "order_closed");
      }

      // 3) Validar cada línea contra lo pendiente AHORA (no contra lo que veía el navegador).
      const items = ((order.items ?? []) as OrderItem[]).map((it) => ({ ...it }));
      let total = 0;
      for (const line of lines) {
        const it = items[line.index];
        if (!it || it.inventoryId !== line.inventoryId) {
          throw new StockError("La orden cambió desde que la abriste. Ciérrala, vuelve a abrirla e inténtalo de nuevo.", "order_changed");
        }
        if (!(line.quantity >= 0) || (!isInsumo && !Number.isInteger(line.quantity))) {
          throw new StockError(`Cantidad no válida para "${it.productName}".`, "invalid");
        }
        const pending = Math.max(0, num(it.qtyOrdered) - num(it.qtyReceived));
        if (line.quantity > pending + EPS) {
          throw new StockError(
            `No se puede recibir más de lo pendiente: "${it.productName}" tiene pendiente ${pending} y se intentó recibir ${line.quantity}. No se guardó nada.`,
            "over_receipt",
          );
        }
        total += line.quantity;
      }
      if (!(total > 0)) throw new StockError("Ingresa al menos una unidad a recibir", "invalid");

      // 4) Leer una vez cada producto/insumo que recibe unidades.
      const receiving = lines.filter((l) => l.quantity > 0);
      const isNew = (l: ReceiveLine) => isInsumo && items[l.index].isNewRawMaterial === true;
      const targetRef = (id: string): DocumentReference => (isInsumo ? rawCol(db, ws).doc(id) : itemDoc(db, ws, id));
      const ids = Array.from(new Set(receiving.filter((l) => !isNew(l)).map((l) => l.inventoryId)));
      const snaps = new Map<string, DocumentSnapshot>();
      if (ids.length > 0) {
        const read = await tx.getAll(...ids.map(targetRef));
        ids.forEach((id, i) => snaps.set(id, read[i]));
      }
      for (const line of receiving) {
        if (isNew(line)) continue;
        if (!snaps.get(line.inventoryId)!.exists) {
          throw new StockError(
            `${isInsumo ? "Insumo" : "Producto"} no encontrado: "${items[line.index].productName}". No se guardó nada.`,
            "not_found",
          );
        }
      }

      // 5) Escrituras: un movimiento y un evento por línea, existencias una vez por producto.
      const now = Timestamp.now();
      const orderNumber = String(order.orderNumber ?? "");
      const running = new Map<string, number>();
      for (const id of ids) running.set(id, num(snaps.get(id)!.data()!.currentStock));
      const audit = (suffix: string) => auditCol(db, ws).doc(`recepcion_${operationId}${suffix}`);

      for (const line of lines) {
        const it = items[line.index];
        const qty = line.quantity;
        it.qtyReceived = num(it.qtyReceived) + qty;
        it.serialNumber = line.serialNumber ?? "";
        it.batchCode = line.batchCode ?? "";
        it.receiptPhotoUrl = line.receiptPhotoUrl ?? "";
        if (qty <= 0) continue;

        if (!isInsumo) {
          const data = snaps.get(line.inventoryId)!.data()!;
          const newStock = running.get(line.inventoryId)! + qty;
          running.set(line.inventoryId, newStock);
          const note = `Recepción OC ${orderNumber}`;
          tx.set(movCol(db, ws).doc(`${operationId}_m${line.index}`), {
            operationHash: hash,
            inventoryId: line.inventoryId,
            sku: data.sku ?? "",
            productName: data.name ?? "",
            movementType: "purchase",
            quantity: qty,
            reference: orderNumber,
            note,
            serialNumber: line.serialNumber ?? "",
            batchCode: line.batchCode ?? "",
            receiptPhotoUrl: line.receiptPhotoUrl ?? "",
            createdAt: now,
          });
          tx.set(audit(`_l${line.index}`), {
            action: "stock_adjust", entityId: line.inventoryId, entityName: data.name ?? "",
            detail: `purchase: ${signed(qty)} → ${newStock} uds. (${note})`,
            ...actorFields(actor), createdAt: now,
          });
          continue;
        }

        // Insumos: reabastece la materia prima, no el inventario de producto terminado.
        const note = `Recepción OC ${orderNumber}${line.batchCode ? ` · Lote ${line.batchCode}` : ""}`;
        let rawId = line.inventoryId;
        let rawName: string;
        let unit: string;
        let newStock: number;
        if (isNew(line)) {
          // Insumo agregado libremente al armar la orden: se crea ahora, con id fijo por operación.
          rawId = `${operationId}_rm${line.index}`;
          rawName = String(it.productName ?? "");
          unit = String(it.unit || "unidad");
          newStock = qty;
          tx.set(rawCol(db, ws).doc(rawId), {
            name: rawName, unit, unitCost: num(it.unitCost), currentStock: qty, minStock: 0,
            supplier: order.supplierName ?? "",
            notes: `Creado automáticamente al recibir OC ${orderNumber}`,
            updatedAt: now,
          });
          tx.set(audit(`_n${line.index}`), {
            action: "raw_material_add", entityId: rawId, entityName: rawName,
            detail: `Stock inicial: 0 ${unit}`, ...actorFields(actor), createdAt: now,
          });
          it.inventoryId = rawId;
          it.isNewRawMaterial = false;
        } else {
          const data = snaps.get(rawId)!.data()!;
          rawName = String(data.name ?? "");
          unit = String(data.unit ?? "");
          newStock = running.get(rawId)! + qty;
          running.set(rawId, newStock);
        }
        tx.set(rawMovCol(db, ws).doc(`${operationId}_m${line.index}`), {
          operationHash: hash,
          rawMaterialId: rawId, rawMaterialName: rawName,
          movementType: "compra", quantity: qty, reference: orderNumber, note, createdAt: now,
        });
        tx.set(audit(`_l${line.index}`), {
          action: "raw_material_stock_adjust", entityId: rawId, entityName: rawName,
          detail: `${signed(qty)} → ${newStock} ${unit}. (${note})`,
          ...actorFields(actor), createdAt: now,
        });
      }
      for (const id of ids) tx.update(targetRef(id), { currentStock: running.get(id)!, updatedAt: now });

      const allFull = items.every((i) => num(i.qtyReceived) >= num(i.qtyOrdered) - EPS);
      const status = allFull ? "recibida" : "parcial";
      tx.update(orderRef, {
        status,
        items,
        receivedDate: now,
        updatedAt: now,
        receiptOperations: { ...operations, [operationId]: { hash, status, at: now, by: actor.uid } },
      });
      tx.set(audit(""), {
        action: "purchase_receive", entityId: orderId, entityName: order.supplierName ?? "",
        detail: `Estado: ${status} · ${items.length} ${isInsumo ? "insumos" : "productos"} recibidos`,
        ...actorFields(actor), createdAt: now,
      });
      return { ok: true, message: `Orden marcada como ${status}` };
    });
  } catch (e: unknown) {
    return toFailure(e);
  }
}
