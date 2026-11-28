// Comprobación de conciliación compartida por las pruebas de inventario: las existencias finales
// deben ser las iniciales más la suma de las cantidades de los movimientos. Lee con el Admin SDK.
import { expect } from "vitest";
import type { Firestore } from "firebase-admin/firestore";

export type Movimiento = Record<string, unknown> & { id: string; quantity: number };

export async function movimientosDeProducto(db: Firestore, ws: string, id: string): Promise<Movimiento[]> {
  const snap = await db.collection("inventoryMovements").doc(ws).collection("records").where("inventoryId", "==", id).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() } as Movimiento));
}

export async function movimientosDeInsumo(db: Firestore, ws: string, id: string): Promise<Movimiento[]> {
  const snap = await db.collection("users").doc(ws).collection("rawMaterialMovements").where("rawMaterialId", "==", id).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() } as Movimiento));
}

/** Producto: existencias finales == existencias iniciales + Σ cantidades de sus movimientos. */
export async function expectConciliado(db: Firestore, ws: string, id: string, stockInicial: number, movimientosEsperados?: number) {
  const movs = await movimientosDeProducto(db, ws, id);
  const suma = movs.reduce((s, m) => s + m.quantity, 0);
  const item = await db.collection("inventory").doc(ws).collection("items").doc(id).get();
  expect(item.data()!.currentStock, `conciliación de ${id}`).toBe(stockInicial + suma);
  if (movimientosEsperados !== undefined) expect(movs.length, `movimientos de ${id}`).toBe(movimientosEsperados);
}

/** Insumo: igual, con sus propios movimientos (admite decimales: compara con tolerancia mínima). */
export async function expectInsumoConciliado(db: Firestore, ws: string, id: string, stockInicial: number, movimientosEsperados?: number) {
  const movs = await movimientosDeInsumo(db, ws, id);
  const suma = movs.reduce((s, m) => s + m.quantity, 0);
  const raw = await db.collection("users").doc(ws).collection("rawMaterials").doc(id).get();
  expect(raw.data()!.currentStock, `conciliación del insumo ${id}`).toBeCloseTo(stockInicial + suma, 9);
  if (movimientosEsperados !== undefined) expect(movs.length, `movimientos del insumo ${id}`).toBe(movimientosEsperados);
}
