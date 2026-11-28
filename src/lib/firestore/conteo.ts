import {
  collection, doc, getDocs, query, orderBy,
  limit as fsLimit, Timestamp, runTransaction,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import { isOperationId } from "@/lib/stockShared";

export interface ConteoItem {
  inventoryId: string;
  sku:         string;
  productName: string;
  systemQty:   number;
  countedQty:  number;
  diff:        number;
}

export interface ConteoRecord {
  id:            string;
  createdAt:     Timestamp;
  totalProducts: number;
  adjustedItems: number;
  items:         ConteoItem[];
}

const conteoCol = (uid: string) =>
  collection(db, "conteos", uid, "records");

export async function getLastConteo(uid: string): Promise<ConteoRecord | null> {
  const snap = await getDocs(
    query(conteoCol(uid), orderBy("createdAt", "desc"), fsLimit(1))
  );
  if (snap.empty) return null;
  const d = snap.docs[0];
  return { id: d.id, ...d.data() } as ConteoRecord;
}

export async function getRecentConteos(uid: string): Promise<ConteoRecord[]> {
  const snap = await getDocs(
    query(conteoCol(uid), orderBy("createdAt", "desc"), fsLimit(8))
  );
  return snap.docs.map((d) => ({ id: d.id, ...d.data() } as ConteoRecord));
}

export class ConteoError extends Error {}

export interface ConteoResult {
  /** Productos cuyas existencias cambió este conteo. */
  adjustedItems: number;
  /** true si este conteo (mismo `operationId`) ya estaba guardado: no se volvió a aplicar. */
  alreadyRegistered: boolean;
}

/**
 * Conteo físico en UNA transacción (ver docs/INVENTARIO_ESCRITURAS.md).
 *
 * Semántica: para cada producto cuyo valor contado difiere del que mostraba la pantalla
 * (`countedQty !== systemQty`), el conteo FIJA las existencias al valor contado y el movimiento
 * registra `contado − existencias leídas dentro de la transacción`; así existencias finales ==
 * existencias previas + movimiento aunque haya entrado una venta o un ajuste mientras se contaba.
 * Los productos que la persona dejó igual que en pantalla no se tocan. El registro del conteo
 * guarda, para los ajustados, las existencias y la diferencia reales de la transacción.
 *
 * `operationId` es el id del registro del conteo y la base de los ids de sus movimientos
 * (`<op>_c_<producto>`): reintentar el mismo conteo no lo aplica dos veces.
 * Lanza `ConteoError` (mensaje para mostrar) si un dato no es válido o un producto ya no existe;
 * en ese caso no se guarda nada.
 */
export async function submitConteo(uid: string, items: ConteoItem[], operationId: string): Promise<ConteoResult> {
  if (!isOperationId(operationId)) throw new ConteoError("Identificador de operación no válido");
  const ids = new Set<string>();
  for (const i of items) {
    if (!i.inventoryId || ids.has(i.inventoryId)) throw new ConteoError("El conteo tiene un producto repetido o sin identificador. No se guardó nada.");
    ids.add(i.inventoryId);
    if (typeof i.countedQty !== "number" || !Number.isFinite(i.countedQty) || i.countedQty < 0) {
      throw new ConteoError(`Cantidad contada no válida en "${i.productName}". No se guardó nada.`);
    }
  }

  const toAdjust = items.filter((i) => i.countedQty !== i.systemQty);
  const recordRef = doc(conteoCol(uid), operationId);
  const itemRefs = toAdjust.map((i) => doc(db, "inventory", uid, "items", i.inventoryId));

  return runTransaction(db, async (tx) => {
    if ((await tx.get(recordRef)).exists()) return { adjustedItems: 0, alreadyRegistered: true };
    const snaps = await Promise.all(itemRefs.map((r) => tx.get(r)));
    const now = Timestamp.now();
    const real = new Map<string, { systemQty: number; diff: number }>();

    toAdjust.forEach((item, idx) => {
      const snap = snaps[idx];
      if (!snap.exists()) {
        throw new ConteoError(`El producto "${item.productName}" ya no existe. Actualiza la lista y vuelve a contar. No se guardó nada.`);
      }
      const current = Number(snap.data().currentStock) || 0;
      const diff = item.countedQty - current;
      real.set(item.inventoryId, { systemQty: current, diff });
      if (diff === 0) return; // otra operación ya dejó las existencias en lo contado
      tx.update(itemRefs[idx], { currentStock: item.countedQty, updatedAt: now });
      tx.set(doc(collection(db, "inventoryMovements", uid, "records"), `${operationId}_c_${item.inventoryId}`), {
        inventoryId:  item.inventoryId,
        sku:          item.sku,
        productName:  item.productName,
        quantity:     diff,
        movementType: "adjustment",
        note:         "Ajuste por conteo físico",
        createdAt:    now,
      });
    });

    const adjustedItems = Array.from(real.values()).filter((r) => r.diff !== 0).length;
    tx.set(recordRef, {
      createdAt:     now,
      totalProducts: items.length,
      adjustedItems,
      items: items.map((i) => {
        const r = real.get(i.inventoryId);
        return r ? { ...i, systemQty: r.systemQty, diff: r.diff } : { ...i, diff: 0 };
      }),
    });
    return { adjustedItems, alreadyRegistered: false };
  }, { maxAttempts: 10 });
}
