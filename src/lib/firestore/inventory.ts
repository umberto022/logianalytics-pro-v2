import {
  collection, doc, getDocs, deleteDoc,
  query, where, orderBy, limit, arrayUnion,
  Timestamp, runTransaction, getDoc,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import type { InventoryItem, InventoryMovement, PriceHistoryEntry } from "@/types";
import { generateSku } from "@/lib/utils";
import { logAudit } from "./auditLog";
import { postStock } from "@/lib/stockClient";
import { isOperationId, type AdjustMovementType, type StockResult } from "@/lib/stockShared";

const itemsCol = (uid: string) =>
  collection(db, "inventory", uid, "items");

const movementsCol = (uid: string) =>
  collection(db, "inventoryMovements", uid, "records");

// Alta, edición e importación escriben existencias y movimiento en UNA transacción del SDK cliente
// (ver docs/INVENTARIO_ESCRITURAS.md). Más intentos que los 5 por defecto: estas transacciones
// compiten con ventas, ajustes y recepciones del servidor sobre el mismo producto.
const TX_OPTIONS = { maxAttempts: 10 } as const;

/** Productos por lote en la importación CSV: por producto, 1 lectura y hasta 2 escrituras en la transacción. */
export const IMPORT_CHUNK = 50;

const OPERATION_ID_MSG = "Identificador de operación no válido";

function stockValido(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n >= 0;
}

export async function listInventory(uid: string): Promise<InventoryItem[]> {
  const snap = await getDocs(itemsCol(uid));
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() } as InventoryItem))
    .sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name));
}

/**
 * Alta de producto: el producto y su movimiento de stock inicial se guardan juntos (o ninguno).
 * `operationId` (opcional) identifica el alta: el producto se crea con ese id y un reintento con
 * el mismo id no crea un segundo producto ni un segundo movimiento.
 */
export async function addInventoryItem(
  uid: string,
  data: Omit<InventoryItem, "id" | "sku" | "updatedAt">,
  operationId?: string
): Promise<{ ok: boolean; message: string; id?: string }> {
  try {
    if (operationId !== undefined && !isOperationId(operationId)) return { ok: false, message: OPERATION_ID_MSG };
    if (!stockValido(data.currentStock)) return { ok: false, message: "El stock inicial debe ser un número igual o mayor que 0" };

    const ref = operationId ? doc(itemsCol(uid), operationId) : doc(itemsCol(uid));
    const sku = generateSku(data.category, data.name);
    const now = Timestamp.now();

    const created = await runTransaction(db, async (tx) => {
      if ((await tx.get(ref)).exists()) return false; // reintento de un alta que ya se guardó
      tx.set(ref, { ...data, sku, updatedAt: now });
      if (data.currentStock > 0) {
        tx.set(doc(movementsCol(uid), `${ref.id}_m0`), {
          inventoryId: ref.id,
          sku,
          productName: data.name,
          movementType: "purchase",
          quantity: data.currentStock,
          reference: "",
          note: "Stock inicial",
          createdAt: now,
        });
      }
      return true;
    }, TX_OPTIONS);

    if (created) void logAudit(uid, "inventory_add", ref.id, data.name, `Stock inicial: ${data.currentStock}`);
    return { ok: true, message: `'${data.name}' agregado`, id: ref.id };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Error desconocido";
    return { ok: false, message: msg };
  }
}

/**
 * Edición de producto en una transacción. Si `data.currentStock` viene, FIJA las existencias a
 * ese valor y el movimiento registra exactamente `valor − existencias leídas en la transacción`
 * (no las que el formulario tenía al abrirse). Sin diferencia no hay movimiento, así que repetir
 * la misma edición no duplica nada.
 */
export async function updateInventoryItem(
  uid: string,
  itemId: string,
  data: Partial<Omit<InventoryItem, "id" | "sku">>
): Promise<{ ok: boolean; message: string }> {
  try {
    if (data.currentStock !== undefined && !stockValido(data.currentStock)) {
      return { ok: false, message: "Las existencias deben ser un número igual o mayor que 0" };
    }
    const ref = doc(itemsCol(uid), itemId);
    const now = Timestamp.now();

    const result = await runTransaction(db, async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists()) return null;
      const prev = snap.data() as InventoryItem;

      if (data.currentStock !== undefined && data.currentStock !== prev.currentStock) {
        const diff = data.currentStock - prev.currentStock;
        tx.set(doc(movementsCol(uid)), {
          inventoryId: itemId,
          sku: prev.sku,
          productName: prev.name,
          movementType: diff > 0 ? "purchase" : "adjustment",
          quantity: diff,
          reference: "",
          note: "Ajuste manual",
          createdAt: now,
        });
      }

      const priceChanged =
        (data.unitCost !== undefined && data.unitCost !== prev.unitCost) ||
        (data.salePrice !== undefined && data.salePrice !== prev.salePrice);

      const priceEntry: PriceHistoryEntry | null = priceChanged
        ? { date: now, unitCost: data.unitCost ?? prev.unitCost, salePrice: data.salePrice ?? prev.salePrice }
        : null;

      tx.update(ref, {
        ...data,
        updatedAt: now,
        ...(priceEntry ? { priceHistory: arrayUnion(priceEntry) } : {}),
      });
      return { name: prev.name, priceChanged };
    }, TX_OPTIONS);

    if (!result) return { ok: false, message: "Producto no encontrado" };
    void logAudit(uid, "inventory_update", itemId, result.name, result.priceChanged ? "Precios actualizados" : "Datos actualizados");
    return { ok: true, message: "Actualizado" };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Error desconocido";
    return { ok: false, message: msg };
  }
}

export async function deleteInventoryItem(
  uid: string,
  itemId: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const snap = await getDoc(doc(itemsCol(uid), itemId));
    const name = snap.exists() ? (snap.data() as InventoryItem).name : itemId;
    await deleteDoc(doc(itemsCol(uid), itemId));
    void logAudit(uid, "inventory_delete", itemId, name, "Producto eliminado");
    return { ok: true, message: "Eliminado" };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Error";
    return { ok: false, message: msg };
  }
}

export interface BulkImportResult {
  /** Productos creados en ESTA llamada. */
  imported: number;
  /** Productos que ya existían de un intento anterior de la misma importación (no se tocan). */
  alreadyImported: number;
  /** Productos que no entraron (lotes que fallaron). */
  failed: number;
  /** Filas recibidas. */
  total: number;
  errors: string[];
}

/**
 * Importación CSV por lotes de IMPORT_CHUNK productos. Cada lote es una transacción: sus productos
 * entran todos, cada uno con su movimiento "Stock inicial" si trae existencias, o no entra ninguno.
 * Si alguna fila no es válida no se importa nada. Los ids salen de `operationId`
 * (`<op>_p<fila>` y `<op>_p<fila>_m0`): reintentar la MISMA importación (mismas filas, mismo id)
 * completa los lotes que faltaron sin duplicar ni pisar los productos que ya entraron.
 */
export async function bulkAddInventory(
  uid: string,
  rows: Omit<InventoryItem, "id" | "sku" | "updatedAt">[],
  operationId: string
): Promise<BulkImportResult> {
  const out: BulkImportResult = { imported: 0, alreadyImported: 0, failed: 0, total: rows.length, errors: [] };
  if (!isOperationId(operationId)) return { ...out, failed: rows.length, errors: [OPERATION_ID_MSG] };

  rows.forEach((row, i) => {
    const fila = `Fila ${i + 1}`;
    if (!row || typeof row.name !== "string" || !row.name.trim()) out.errors.push(`${fila}: falta el nombre del producto`);
    else if (typeof row.category !== "string" || !row.category.trim()) out.errors.push(`${fila} (${row.name}): falta la categoría`);
    else if (!stockValido(row.currentStock)) out.errors.push(`${fila} (${row.name}): el stock debe ser un número igual o mayor que 0`);
    else if (Object.values(row).some((v) => v === undefined || (typeof v === "number" && !Number.isFinite(v)))) {
      out.errors.push(`${fila} (${row.name}): tiene un valor vacío o no numérico`);
    }
  });
  if (out.errors.length) return { ...out, failed: rows.length };

  for (let start = 0; start < rows.length; start += IMPORT_CHUNK) {
    const chunk = rows.slice(start, start + IMPORT_CHUNK);
    const refs = chunk.map((_, j) => doc(itemsCol(uid), `${operationId}_p${start + j}`));
    try {
      const created = await runTransaction(db, async (tx) => {
        const snaps = await Promise.all(refs.map((r) => tx.get(r)));
        const now = Timestamp.now();
        let n = 0;
        chunk.forEach((row, j) => {
          if (snaps[j].exists()) return; // ya entró en un intento anterior: no se pisa (puede haberse vendido)
          const sku = generateSku(row.category, row.name);
          tx.set(refs[j], { ...row, sku, updatedAt: now });
          if (row.currentStock > 0) {
            tx.set(doc(movementsCol(uid), `${refs[j].id}_m0`), {
              inventoryId: refs[j].id,
              sku,
              productName: row.name,
              movementType: "purchase",
              quantity: row.currentStock,
              reference: "",
              note: "Stock inicial (importación CSV)",
              createdAt: now,
            });
          }
          n++;
        });
        return n;
      }, TX_OPTIONS);
      out.imported += created;
      out.alreadyImported += chunk.length - created;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : "Error de lote";
      out.failed += chunk.length;
      out.errors.push(`Filas ${start + 1} a ${start + chunk.length}: ${msg}`);
    }
  }
  return out;
}

export async function listMovements(
  uid: string,
  days: number
): Promise<InventoryMovement[]> {
  const since = Timestamp.fromDate(
    new Date(Date.now() - days * 24 * 60 * 60 * 1000)
  );
  const q = query(
    movementsCol(uid),
    where("createdAt", ">=", since),
    orderBy("createdAt", "desc"),
    limit(500)
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() } as InventoryMovement));
}

export async function listMovementsByRange(
  uid: string,
  from: Date,
  to: Date
): Promise<InventoryMovement[]> {
  const q = query(
    movementsCol(uid),
    where("createdAt", ">=", Timestamp.fromDate(from)),
    where("createdAt", "<=", Timestamp.fromDate(to)),
    orderBy("createdAt", "desc"),
    limit(500)
  );
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() } as InventoryMovement));
}

// El ajuste lo hace el SERVIDOR (/api/inventario/ajustar, Admin SDK): existencias, movimiento y
// auditoría en una sola transacción. `operationId` identifica el ajuste: reintentar con el mismo
// id no lo aplica dos veces (ver docs/INVENTARIO_ATOMICO.md).
export async function adjustStock(
  uid: string,
  itemId: string,
  delta: number,
  note: string,
  type: AdjustMovementType,
  operationId: string
): Promise<StockResult> {
  return postStock("/api/inventario/ajustar", { workspaceId: uid, operationId, inventoryId: itemId, delta, note, type });
}
