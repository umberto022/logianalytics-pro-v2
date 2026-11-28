import {
  collection, doc, getDocs, addDoc, updateDoc, deleteDoc,
  query, where, orderBy, limit, arrayUnion,
  Timestamp, getDoc, runTransaction,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import type { RawMaterial, RawMaterialMovement, RawMaterialPriceHistoryEntry } from "@/types";
import { logAudit } from "./auditLog";
import { isOperationId, STOCK_MISMATCH_MSG } from "@/lib/stockShared";

const col = (workspaceId: string) => collection(db, "users", workspaceId, "rawMaterials");
const movementsCol = (workspaceId: string) => collection(db, "users", workspaceId, "rawMaterialMovements");

export async function listRawMaterials(workspaceId: string): Promise<RawMaterial[]> {
  try {
    const snap = await getDocs(query(col(workspaceId), orderBy("name", "asc")));
    return snap.docs.map((d) => ({ id: d.id, ...d.data() } as RawMaterial));
  } catch {
    return [];
  }
}

export async function addRawMaterial(
  workspaceId: string,
  data: Omit<RawMaterial, "id" | "updatedAt">
): Promise<{ ok: boolean; message: string; id?: string }> {
  try {
    const now = Timestamp.now();
    const ref = await addDoc(col(workspaceId), { ...data, updatedAt: now });
    if (data.currentStock > 0) {
      await addDoc(movementsCol(workspaceId), {
        rawMaterialId: ref.id,
        rawMaterialName: data.name,
        movementType: "ajuste",
        quantity: data.currentStock,
        reference: "",
        note: "Stock inicial",
        createdAt: now,
      });
    }
    void logAudit(workspaceId, "raw_material_add", ref.id, data.name, `Stock inicial: ${data.currentStock} ${data.unit}`);
    return { ok: true, message: `Insumo "${data.name}" agregado`, id: ref.id };
  } catch (e: unknown) {
    return { ok: false, message: e instanceof Error ? e.message : "Error desconocido" };
  }
}

export async function updateRawMaterial(
  workspaceId: string,
  id: string,
  data: Partial<Omit<RawMaterial, "id" | "updatedAt">>
): Promise<{ ok: boolean; message: string }> {
  try {
    const ref = doc(col(workspaceId), id);
    const snap = await getDoc(ref);
    if (!snap.exists()) return { ok: false, message: "Insumo no encontrado" };
    const prev = snap.data() as RawMaterial;
    const now = Timestamp.now();

    if (data.currentStock !== undefined && data.currentStock !== prev.currentStock) {
      const diff = data.currentStock - prev.currentStock;
      await addDoc(movementsCol(workspaceId), {
        rawMaterialId: id,
        rawMaterialName: prev.name,
        movementType: "ajuste",
        quantity: diff,
        reference: "",
        note: "Ajuste manual",
        createdAt: now,
      });
    }

    const costChanged = data.unitCost !== undefined && data.unitCost !== prev.unitCost;
    const priceEntry: RawMaterialPriceHistoryEntry | null = costChanged
      ? { date: now, unitCost: data.unitCost as number }
      : null;

    await updateDoc(ref, {
      ...data,
      updatedAt: now,
      ...(priceEntry ? { priceHistory: arrayUnion(priceEntry) } : {}),
    });
    void logAudit(workspaceId, "raw_material_update", id, prev.name, costChanged ? "Costo actualizado" : "Datos actualizados");
    return { ok: true, message: "Insumo actualizado" };
  } catch (e: unknown) {
    return { ok: false, message: e instanceof Error ? e.message : "Error desconocido" };
  }
}

export async function deleteRawMaterial(
  workspaceId: string,
  id: string
): Promise<{ ok: boolean; message: string }> {
  try {
    const snap = await getDoc(doc(col(workspaceId), id));
    const name = snap.exists() ? (snap.data() as RawMaterial).name : id;
    await deleteDoc(doc(col(workspaceId), id));
    void logAudit(workspaceId, "raw_material_delete", id, name, "Insumo eliminado");
    return { ok: true, message: "Insumo eliminado" };
  } catch (e: unknown) {
    return { ok: false, message: e instanceof Error ? e.message : "Error" };
  }
}

/**
 * Ajuste manual de un insumo en UNA transacción: existencias y movimiento juntos o ninguno
 * (ver docs/INVENTARIO_ESCRITURAS.md). Las existencias se leen dentro de la transacción y el
 * movimiento guarda exactamente el delta aplicado; una salida mayor que lo disponible se rechaza
 * (antes se recortaba a 0 y el movimiento guardaba el delta completo).
 * `operationId` (opcional) fija el id del movimiento (`<op>_m0`): reintentar el mismo ajuste no
 * lo aplica dos veces, y reusar el id con otros datos se rechaza.
 */
export async function adjustRawMaterialStock(
  workspaceId: string,
  id: string,
  delta: number,
  note: string,
  movementType: RawMaterialMovement["movementType"] = "ajuste",
  reference = "",
  operationId?: string
): Promise<{ ok: boolean; message: string; alreadyRegistered?: boolean }> {
  try {
    if (operationId !== undefined && !isOperationId(operationId)) return { ok: false, message: "Identificador de operación no válido" };
    if (typeof delta !== "number" || !Number.isFinite(delta) || delta === 0) {
      return { ok: false, message: "Ingresa una cantidad distinta de 0" };
    }
    const ref = doc(col(workspaceId), id);
    const movRef = operationId ? doc(movementsCol(workspaceId), `${operationId}_m0`) : doc(movementsCol(workspaceId));
    const now = Timestamp.now();

    const r = await runTransaction(db, async (tx) => {
      const movSnap = operationId ? await tx.get(movRef) : null;
      const snap = await tx.get(ref);
      if (movSnap?.exists()) {
        const m = movSnap.data();
        if (m.rawMaterialId !== id || m.quantity !== delta || m.note !== note || m.movementType !== movementType) {
          throw new Error(STOCK_MISMATCH_MSG);
        }
        const actual = snap.exists() ? (snap.data() as RawMaterial) : null;
        return { already: true, name: String(m.rawMaterialName ?? ""), unit: actual?.unit ?? "", newStock: actual?.currentStock ?? 0 };
      }
      if (!snap.exists()) return null;
      const prev = snap.data() as RawMaterial;
      const current = Number(prev.currentStock) || 0;
      const newStock = current + delta;
      if (newStock < 0) {
        throw new Error(
          `Stock insuficiente de "${prev.name}": disponible ${current} ${prev.unit}, se intentó retirar ${-delta}. No se guardó nada.`
        );
      }
      tx.update(ref, { currentStock: newStock, updatedAt: now });
      tx.set(movRef, {
        rawMaterialId: id,
        rawMaterialName: prev.name,
        movementType,
        quantity: delta,
        reference,
        note,
        createdAt: now,
      });
      return { already: false, name: prev.name, unit: prev.unit, newStock };
    }, { maxAttempts: 10 });

    if (!r) return { ok: false, message: "Insumo no encontrado" };
    if (r.already) return { ok: true, message: `Stock actualizado: ${r.newStock} ${r.unit}`, alreadyRegistered: true };
    // `raw_material_stock_adjust` queda reservado al servidor (recepción de órdenes): el ajuste
    // manual desde el navegador se audita como `raw_material_update`.
    void logAudit(
      workspaceId, "raw_material_update", id, r.name,
      `Ajuste de stock: ${delta > 0 ? "+" : ""}${delta} → ${r.newStock} ${r.unit}. ${note ? `(${note})` : ""}`
    );
    return { ok: true, message: `Stock actualizado: ${r.newStock} ${r.unit}` };
  } catch (e: unknown) {
    return { ok: false, message: e instanceof Error ? e.message : "Error desconocido" };
  }
}

export async function listRawMaterialMovements(workspaceId: string, days = 90): Promise<RawMaterialMovement[]> {
  try {
    const since = Timestamp.fromDate(new Date(Date.now() - days * 24 * 60 * 60 * 1000));
    const q = query(
      movementsCol(workspaceId),
      where("createdAt", ">=", since),
      orderBy("createdAt", "desc"),
      limit(500)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() } as RawMaterialMovement));
  } catch {
    return [];
  }
}
