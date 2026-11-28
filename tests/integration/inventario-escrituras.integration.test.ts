// Alta y edición de producto, importación CSV, conteo físico y ajuste de insumos contra los
// emuladores de Firestore + Auth: las funciones REALES del navegador (SDK cliente, con las reglas
// reales de firestore.rules). Para las pruebas de simultaneidad con el servidor, `fetch` se redirige
// a los handlers reales de /api/inventario/ajustar y /api/ventas/registrar (Admin SDK).
// Sin mocks de Firestore. Todos los datos son ficticios.
//
// Requiere `firebase emulators:start --only firestore,auth --project demo-logianalytics-test`
// corriendo (emulador de Firestore con Java 21+). Ejecutar con `npm run test:integration`.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { signInWithEmailAndPassword } from "firebase/auth";

import { auth } from "@/lib/firebase";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import {
  addInventoryItem, updateInventoryItem, bulkAddInventory, adjustStock, IMPORT_CHUNK,
} from "@/lib/firestore/inventory";
import { submitConteo, ConteoError, type ConteoItem } from "@/lib/firestore/conteo";
import { adjustRawMaterialStock } from "@/lib/firestore/rawMaterials";
import { registerProduction } from "@/lib/firestore/production";
import { registerSale } from "@/lib/firestore/sales";
import { STOCK_MISMATCH_MSG } from "@/lib/stockShared";
import type { InventoryItem } from "@/types";
import { POST as AJUSTAR } from "@/app/api/inventario/ajustar/route";
import { POST as VENDER } from "@/app/api/ventas/registrar/route";
import {
  expectConciliado as conciliado, expectInsumoConciliado as insumoConciliado,
  movimientosDeProducto, movimientosDeInsumo,
} from "./conciliacion";

const WS = "int-esc-ws";              // empresa ficticia (uid de su admin)
const OTHER_WS = "int-esc-other";     // segunda empresa, para aislamiento
const LOGISTICA = "int-esc-logistica";
const COMPRAS = "int-esc-compras";
const VENTAS = "int-esc-ventas";
const PASSWORD = "test-password-123!";
const EMAIL = {
  [WS]: "esc-admin@integration.test",
  [OTHER_WS]: "esc-other@integration.test",
  [LOGISTICA]: "esc-logistica@integration.test",
  [COMPRAS]: "esc-compras@integration.test",
  [VENTAS]: "esc-ventas@integration.test",
} as Record<string, string>;

/** `action` de auditoría que solo escribe el servidor: estas operaciones del navegador no deben usarlos. */
const RESERVADOS = ["sale_register", "sales_policy_update", "stock_adjust", "purchase_receive", "raw_material_stock_adjust"];

const admin = () => getAdminDb();
const itemsCol = (ws: string) => admin().collection("inventory").doc(ws).collection("items");
const movsCol = (ws: string) => admin().collection("inventoryMovements").doc(ws).collection("records");
const rawCol = (ws: string) => admin().collection("users").doc(ws).collection("rawMaterials");
const rawMovsCol = (ws: string) => admin().collection("users").doc(ws).collection("rawMaterialMovements");
const prodCol = (ws: string) => admin().collection("users").doc(ws).collection("productionRecords");
const conteosCol = (ws: string) => admin().collection("conteos").doc(ws).collection("records");
const salesCol = (ws: string) => admin().collection("sales").doc(ws).collection("records");
const auditCol = (ws: string) => admin().collection("auditLog").doc(ws).collection("events");
const signIn = (uid: string) => signInWithEmailAndPassword(auth, EMAIL[uid], PASSWORD);

const seed = (stock: number, name = "Producto") => ({
  sku: "SKU", name, category: "x", color: "", supplier: "", unitCost: 40, salePrice: 100, currentStock: stock,
  minStock: 1, maxStock: 100, leadTimeDays: 7, updatedAt: new Date(),
});
type Nuevo = Omit<InventoryItem, "id" | "sku" | "updatedAt">;
const nuevo = (name: string, stock: number, extra: Partial<Nuevo> = {}): Nuevo => ({
  name, category: "tela", color: "", supplier: "", currentStock: stock, minStock: 0, maxStock: 100,
  unitCost: 40, salePrice: 100, leadTimeDays: 7, imageUrl: "", ...extra,
});

const stock = async (ws: string, id: string) => (await itemsCol(ws).doc(id).get()).data()!.currentStock as number;
const rawStock = async (ws: string, id: string) => (await rawCol(ws).doc(id).get()).data()!.currentStock as number;
const movements = (ws: string, id: string) => movimientosDeProducto(admin(), ws, id);
const rawMovements = (ws: string, id: string) => movimientosDeInsumo(admin(), ws, id);
const expectConciliado = (ws: string, id: string, inicial: number, n?: number) => conciliado(admin(), ws, id, inicial, n);
const expectInsumoConciliado = (ws: string, id: string, inicial: number, n?: number) => insumoConciliado(admin(), ws, id, inicial, n);
const events = async (ws: string) =>
  (await auditCol(ws).get()).docs.map((d) => ({ id: d.id, ...d.data() } as Record<string, unknown> & { id: string; action: string }));

/**
 * Foto de todo lo que estas operaciones pueden tocar (sin auditoría: se escribe aparte, después de
 * la transacción), para comprobar que un rechazo no cambió nada.
 */
async function estado() {
  const out: Record<string, unknown> = {};
  for (const ws of [WS, OTHER_WS]) {
    const [items, movs, raws, rawMovs, conteos] = await Promise.all([
      itemsCol(ws).get(), movsCol(ws).get(), rawCol(ws).get(), rawMovsCol(ws).get(), conteosCol(ws).get(),
    ]);
    out[ws] = {
      productos: Object.fromEntries(items.docs.map((d) => {
        const p = d.data();
        return [d.id, { name: p.name, currentStock: p.currentStock, unitCost: p.unitCost, salePrice: p.salePrice, precios: (p.priceHistory ?? []).length }];
      })),
      movimientos: Object.fromEntries(movs.docs.map((d) => [d.id, d.data().quantity])),
      insumos: Object.fromEntries(raws.docs.map((d) => [d.id, d.data().currentStock])),
      movimientosInsumos: Object.fromEntries(rawMovs.docs.map((d) => [d.id, d.data().quantity])),
      conteos: conteos.docs.map((d) => d.id).sort(),
    };
  }
  return out;
}

async function reset() {
  for (const ws of [WS, OTHER_WS]) {
    for (const col of [itemsCol(ws), movsCol(ws), rawCol(ws), rawMovsCol(ws), prodCol(ws), conteosCol(ws), salesCol(ws), auditCol(ws)]) {
      const snap = await col.get();
      for (let i = 0; i < snap.docs.length; i += 400) {
        const batch = admin().batch();
        snap.docs.slice(i, i + 400).forEach((d) => batch.delete(d.ref));
        await batch.commit();
      }
    }
  }
  await itemsCol(WS).doc("P1").set(seed(10, "Uno"));
  await itemsCol(WS).doc("P2").set(seed(5, "Dos"));
  await itemsCol(OTHER_WS).doc("P1").set(seed(7, "Ajeno"));
  await rawCol(WS).doc("R1").set({ name: "Hilo", unit: "m", unitCost: 2, currentStock: 10, minStock: 0, supplier: "", notes: "" });
  await rawCol(OTHER_WS).doc("R1").set({ name: "Hilo ajeno", unit: "m", unitCost: 2, currentStock: 7, minStock: 0, supplier: "", notes: "" });
}

// Redirige el fetch del cliente al handler real de la ruta (mismo contrato HTTP).
async function routeFetch(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(String(input), "http://localhost");
  const { cache: _cache, ...rest } = init ?? {};
  const req = new NextRequest(url, rest as ConstructorParameters<typeof NextRequest>[1]);
  if (url.pathname === "/api/inventario/ajustar") return AJUSTAR(req);
  if (url.pathname === "/api/ventas/registrar") return VENDER(req);
  throw new Error(`ruta no esperada: ${url.pathname}`);
}

/** Ajuste de stock del SERVIDOR (ya atómico): compite con las operaciones del navegador. */
const ajusteServidor = (op: string, id: string, delta: number) =>
  adjustStock(WS, id, delta, "Ajuste manual", delta > 0 ? "purchase" : "sale", op);
/** Venta del SERVIDOR (solo Admin o Ventas). */
const ventaServidor = (op: string, id: string, quantity: number) =>
  registerSale(WS, { operationId: op, inventoryId: id, quantity, unitPrice: 100, route: "R", zone: "", client: "Cliente Ficticio", saleDate: new Date("2026-11-20T12:00:00") });

const conteoItem = (inventoryId: string, productName: string, systemQty: number, countedQty: number): ConteoItem =>
  ({ inventoryId, sku: "SKU", productName, systemQty, countedQty, diff: countedQty - systemQty });

beforeAll(async () => {
  vi.stubGlobal("fetch", routeFetch);
  for (const uid of Object.keys(EMAIL)) {
    await getAdminAuth().createUser({ uid, email: EMAIL[uid], password: PASSWORD }).catch(() => {});
  }
  await admin().collection("users").doc(WS).set({ email: EMAIL[WS], role: "admin", workspaceId: WS, fullName: "Dueña Ficticia" });
  await admin().collection("users").doc(OTHER_WS).set({ email: EMAIL[OTHER_WS], role: "admin", workspaceId: OTHER_WS });
  await admin().collection("users").doc(LOGISTICA).set({ email: EMAIL[LOGISTICA], role: "logistica", workspaceId: WS, fullName: "Logística Ficticia" });
  await admin().collection("users").doc(COMPRAS).set({ email: EMAIL[COMPRAS], role: "compras", workspaceId: WS });
  await admin().collection("users").doc(VENTAS).set({ email: EMAIL[VENTAS], role: "ventas", workspaceId: WS });
});

beforeEach(async () => {
  // Los eventos de auditoría se escriben sin esperar: se deja asentar el anterior antes de limpiar.
  await new Promise((r) => setTimeout(r, 150));
  await reset();
  await signIn(LOGISTICA);
});

describe("alta de producto", () => {
  it("guarda el producto y su movimiento de stock inicial juntos; sin stock no hay movimiento", async () => {
    const r = await addInventoryItem(WS, nuevo("Camisa", 12), "op-alta-ok-0001");
    expect(r).toEqual({ ok: true, message: "'Camisa' agregado", id: "op-alta-ok-0001" });
    const [mov] = await movements(WS, r.id!);
    expect(mov).toMatchObject({
      id: "op-alta-ok-0001_m0", inventoryId: r.id, productName: "Camisa", movementType: "purchase",
      quantity: 12, reference: "", note: "Stock inicial",
    });
    expect(mov.sku).toBe((await itemsCol(WS).doc(r.id!).get()).data()!.sku);
    await expectConciliado(WS, r.id!, 0, 1);

    const sinStock = await addInventoryItem(WS, nuevo("Vacío", 0));
    expect(sinStock.ok).toBe(true);
    await expectConciliado(WS, sinStock.id!, 0, 0);

    await vi.waitFor(async () => {
      expect((await events(WS)).filter((e) => e.action === "inventory_add").length).toBe(2);
    });
  });

  it("falla: un dato no válido no deja ni producto ni movimiento", async () => {
    const antes = await estado();
    expect(await addInventoryItem(WS, nuevo("Negativo", -1), "op-alta-bad-0001")).toMatchObject({ ok: false });
    expect(await addInventoryItem(WS, nuevo("NaN", Number.NaN), "op-alta-bad-0002")).toMatchObject({ ok: false });
    // campo que Firestore rechaza al armar la escritura: antes de este cambio el producto ya se había creado
    const roto = { ...nuevo("Roto", 9), color: undefined } as unknown as Nuevo;
    expect(await addInventoryItem(WS, roto, "op-alta-bad-0003")).toMatchObject({ ok: false });
    expect(await addInventoryItem(WS, nuevo("Id malo", 3), "a/b")).toMatchObject({ ok: false });
    expect(await estado()).toEqual(antes);
  });

  it("reintento: la misma alta repetida (seguida o a la vez) crea UN producto y UN movimiento", async () => {
    const a = await addInventoryItem(WS, nuevo("Pantalón", 6), "op-alta-retry-0001");
    const b = await addInventoryItem(WS, nuevo("Pantalón", 6), "op-alta-retry-0001");
    expect(a.ok && b.ok && a.id === b.id).toBe(true);
    const c = await Promise.all([1, 2, 3].map(() => addInventoryItem(WS, nuevo("Falda", 4), "op-alta-retry-0002")));
    expect(c.every((x) => x.ok && x.id === "op-alta-retry-0002")).toBe(true);
    expect((await itemsCol(WS).get()).size).toBe(4); // P1, P2 y los dos nuevos
    await expectConciliado(WS, "op-alta-retry-0001", 0, 1);
    await expectConciliado(WS, "op-alta-retry-0002", 0, 1);
    // un reintento tardío no pisa las existencias que el producto ya movió
    expect(await ajusteServidor("op-alta-retry-aj01", "op-alta-retry-0001", -2)).toMatchObject({ ok: true });
    expect(await addInventoryItem(WS, nuevo("Pantalón", 6), "op-alta-retry-0001")).toMatchObject({ ok: true });
    expect(await stock(WS, "op-alta-retry-0001")).toBe(4);
    await expectConciliado(WS, "op-alta-retry-0001", 0, 2);
  });

  it("permisos: Compras y Ventas no dan de alta; otra empresa tampoco en esta", async () => {
    const antes = await estado();
    for (const uid of [COMPRAS, VENTAS, OTHER_WS]) {
      await signIn(uid);
      expect(await addInventoryItem(WS, nuevo("Intruso", 5), `op-alta-perm-${uid}`), uid).toMatchObject({ ok: false });
    }
    expect(await estado()).toEqual(antes);
    await signIn(WS);
    expect(await addInventoryItem(WS, nuevo("De la dueña", 5), "op-alta-perm-admin")).toMatchObject({ ok: true });
  });
});

describe("edición de producto", () => {
  it("guarda existencias y movimiento juntos; el movimiento es la diferencia aplicada", async () => {
    expect(await updateInventoryItem(WS, "P1", { currentStock: 14, salePrice: 120 })).toEqual({ ok: true, message: "Actualizado" });
    expect(await updateInventoryItem(WS, "P1", { currentStock: 9 })).toEqual({ ok: true, message: "Actualizado" });
    expect(await updateInventoryItem(WS, "P1", { name: "Uno editado" })).toEqual({ ok: true, message: "Actualizado" });
    const movs = (await movements(WS, "P1")).sort((a, b) => b.quantity - a.quantity);
    expect(movs.map((m) => [m.quantity, m.movementType, m.note, m.productName])).toEqual([
      [4, "purchase", "Ajuste manual", "Uno"], [-5, "adjustment", "Ajuste manual", "Uno"],
    ]);
    const p = (await itemsCol(WS).doc("P1").get()).data()!;
    expect(p).toMatchObject({ name: "Uno editado", currentStock: 9, salePrice: 120 });
    expect(p.priceHistory).toHaveLength(1);
    await expectConciliado(WS, "P1", 10, 2);
  });

  it("falla: producto inexistente, dato no válido o escritura rechazada a mitad no cambian nada", async () => {
    const antes = await estado();
    expect(await updateInventoryItem(WS, "NO-EXISTE", { currentStock: 3 })).toEqual({ ok: false, message: "Producto no encontrado" });
    expect(await updateInventoryItem(WS, "P1", { currentStock: -3 })).toMatchObject({ ok: false });
    expect(await updateInventoryItem(WS, "P1", { currentStock: Number.NaN })).toMatchObject({ ok: false });
    // el cambio de existencias es válido pero otro campo hace fallar la escritura del producto:
    // antes de este cambio el movimiento ya había quedado guardado
    const roto = { currentStock: 20, color: undefined } as unknown as Partial<InventoryItem>;
    expect(await updateInventoryItem(WS, "P1", roto)).toMatchObject({ ok: false });
    expect(await estado()).toEqual(antes);
    await expectConciliado(WS, "P1", 10, 0);
  });

  it("reintento: repetir la misma edición (seguida o a la vez) deja un solo movimiento", async () => {
    await updateInventoryItem(WS, "P1", { currentStock: 15 });
    await updateInventoryItem(WS, "P1", { currentStock: 15 });
    const r = await Promise.all([1, 2, 3].map(() => updateInventoryItem(WS, "P2", { currentStock: 8 })));
    expect(r.every((x) => x.ok)).toBe(true);
    expect(await stock(WS, "P1")).toBe(15);
    expect(await stock(WS, "P2")).toBe(8);
    await expectConciliado(WS, "P1", 10, 1);
    await expectConciliado(WS, "P2", 5, 1);
  });

  it("simultáneas: varias ediciones de existencias a la vez concilian", async () => {
    const objetivos = [14, 3, 22, 7, 11];
    const r = await Promise.all(objetivos.map((n) => updateInventoryItem(WS, "P1", { currentStock: n })));
    expect(r.map((x) => x.ok), JSON.stringify(r)).toEqual(objetivos.map(() => true));
    expect(objetivos).toContain(await stock(WS, "P1"));
    await expectConciliado(WS, "P1", 10);
  });

  it("simultáneas: edición + ajustes del servidor + venta a la vez concilian", async () => {
    await signIn(WS); // la venta solo la registran Admin o Ventas
    const r = await Promise.all([
      updateInventoryItem(WS, "P1", { currentStock: 30 }),
      ajusteServidor("op-ed-sim-0001", "P1", 4),
      ajusteServidor("op-ed-sim-0002", "P1", -3),
      ventaServidor("op-ed-sim-v001", "P1", 2),
      updateInventoryItem(WS, "P1", { currentStock: 25 }),
    ]);
    expect(r.map((x) => x.ok), JSON.stringify(r.filter((x) => !x.ok))).toEqual(r.map(() => true));
    await expectConciliado(WS, "P1", 10);
    expect((await movements(WS, "P1")).length).toBeGreaterThanOrEqual(4);
  });

  it("simultáneas: editar otros campos no pisa las existencias que mueven otras operaciones", async () => {
    const r = await Promise.all([
      updateInventoryItem(WS, "P1", { name: "Uno renombrado" }),
      ajusteServidor("op-ed-otros-0001", "P1", 3),
      updateInventoryItem(WS, "P1", { minStock: 2 }),
      ajusteServidor("op-ed-otros-0002", "P1", -1),
    ]);
    expect(r.every((x) => x.ok), JSON.stringify(r)).toBe(true);
    expect((await itemsCol(WS).doc("P1").get()).data()).toMatchObject({ name: "Uno renombrado", minStock: 2, currentStock: 12 });
    await expectConciliado(WS, "P1", 10, 2);
  });

  it("permisos: Compras y Ventas no editan; otra empresa no toca esta ni esta la otra", async () => {
    const antes = await estado();
    for (const uid of [COMPRAS, VENTAS, OTHER_WS]) {
      await signIn(uid);
      expect(await updateInventoryItem(WS, "P1", { currentStock: 99 }), uid).toMatchObject({ ok: false });
      expect(await updateInventoryItem(WS, "P1", { name: "Intruso" }), uid).toMatchObject({ ok: false });
    }
    await signIn(LOGISTICA);
    expect(await updateInventoryItem(OTHER_WS, "P1", { currentStock: 99 })).toMatchObject({ ok: false });
    expect(await estado()).toEqual(antes);
  });
});

describe("importación CSV", () => {
  const TOTAL = 130;
  // 1 de cada 10 sin existencias: esos no llevan movimiento
  const filas = (n = TOTAL) => Array.from({ length: n }, (_, i) => nuevo(`Importado ${i}`, i % 10 === 0 ? 0 : (i % 7) + 1));
  const importados = async (op: string) =>
    (await itemsCol(WS).get()).docs.filter((d) => d.id.startsWith(`${op}_p`));

  async function expectImportacionCompleta(op: string, rows: Nuevo[]) {
    const docs = await importados(op);
    expect(docs.length).toBe(rows.length);
    const movs = (await movsCol(WS).get()).docs.filter((d) => d.id.startsWith(`${op}_p`));
    expect(movs.length).toBe(rows.filter((r) => r.currentStock > 0).length);
    for (let i = 0; i < rows.length; i++) {
      const id = `${op}_p${i}`;
      const p = docs.find((d) => d.id === id)!.data();
      expect(p.name).toBe(rows[i].name);
      const mov = movs.find((m) => m.id === `${id}_m0`)?.data();
      if (rows[i].currentStock > 0) {
        expect(mov, id).toMatchObject({ inventoryId: id, sku: p.sku, productName: p.name, movementType: "purchase", quantity: rows[i].currentStock, reference: "" });
      } else {
        expect(mov, id).toBeUndefined();
      }
    }
  }

  it("más de 100 productos (Logística): todos entran y cada uno con existencias lleva su movimiento inicial", async () => {
    expect(TOTAL).toBeGreaterThan(2 * IMPORT_CHUNK); // tres lotes
    const rows = filas();
    const r = await bulkAddInventory(WS, rows, "op-csv-ok-0001");
    expect(r).toEqual({ imported: TOTAL, alreadyImported: 0, failed: 0, total: TOTAL, errors: [] });
    await expectImportacionCompleta("op-csv-ok-0001", rows);
    for (const i of [0, 1, 49, 50, 99, 100, 129]) await expectConciliado(WS, `op-csv-ok-0001_p${i}`, 0);
  });

  it("falla: una fila no válida en medio del archivo no importa nada", async () => {
    const antes = await estado();
    const rows = filas();
    rows[70] = nuevo("Fila mala", -4);
    const r = await bulkAddInventory(WS, rows, "op-csv-bad-0001");
    expect(r).toMatchObject({ imported: 0, alreadyImported: 0, failed: TOTAL, total: TOTAL });
    expect(r.errors).toEqual(["Fila 71 (Fila mala): el stock debe ser un número igual o mayor que 0"]);
    const sinNombre = filas(3);
    sinNombre[1] = nuevo("", 2);
    expect(await bulkAddInventory(WS, sinNombre, "op-csv-bad-0002")).toMatchObject({ imported: 0, failed: 3 });
    expect(await bulkAddInventory(WS, filas(3), "a/b")).toMatchObject({ imported: 0, failed: 3 });
    expect(await estado()).toEqual(antes);
  });

  it("falla un lote: ese lote no deja nada, los demás quedan completos y el reintento solo añade lo que faltó", async () => {
    const rows = filas();
    // Fila 61 (segundo lote): pasa la validación pero Firestore rechaza la escritura (valor anidado sin definir).
    const rotas = rows.map((r, i) => (i === 60 ? ({ ...r, catalog: { published: false, description: undefined } } as unknown as Nuevo) : r));
    const r1 = await bulkAddInventory(WS, rotas, "op-csv-lote-0001");
    expect(r1).toMatchObject({ imported: 80, alreadyImported: 0, failed: 50, total: TOTAL });
    expect(r1.errors).toHaveLength(1);
    expect(r1.errors[0]).toContain("Filas 51 a 100");
    const ids = (await importados("op-csv-lote-0001")).map((d) => Number(d.id.split("_p")[1])).sort((a, b) => a - b);
    expect(ids).toEqual([...Array.from({ length: 50 }, (_, i) => i), ...Array.from({ length: 30 }, (_, i) => 100 + i)]);
    // ningún movimiento del lote fallido; los lotes que entraron, completos
    const movIds = (await movsCol(WS).get()).docs.map((d) => d.id).filter((id) => id.startsWith("op-csv-lote-0001_p"));
    expect(movIds.some((id) => { const n = Number(id.split("_p")[1].split("_")[0]); return n >= 50 && n < 100; })).toBe(false);
    expect(movIds.length).toBe(rows.filter((x, i) => (i < 50 || i >= 100) && x.currentStock > 0).length);

    // entre el fallo y el reintento, un producto ya importado se mueve: el reintento no lo pisa
    const vendido = "op-csv-lote-0001_p1";
    const inicial = rows[1].currentStock;
    expect(await ajusteServidor("op-csv-lote-aj01", vendido, -1)).toMatchObject({ ok: true });

    const r2 = await bulkAddInventory(WS, rows, "op-csv-lote-0001");
    expect(r2).toEqual({ imported: 50, alreadyImported: 80, failed: 0, total: TOTAL, errors: [] });
    expect((await importados("op-csv-lote-0001")).length).toBe(TOTAL);
    expect(await stock(WS, vendido)).toBe(inicial - 1);
    await expectConciliado(WS, vendido, 0, 2);
    for (const i of [0, 50, 60, 99, 129]) await expectConciliado(WS, `op-csv-lote-0001_p${i}`, 0);
  });

  it("reintento: la misma importación repetida (seguida o a la vez) no duplica productos ni movimientos", async () => {
    const rows = filas();
    expect(await bulkAddInventory(WS, rows, "op-csv-retry-0001")).toMatchObject({ imported: TOTAL, failed: 0 });
    expect(await bulkAddInventory(WS, rows, "op-csv-retry-0001")).toEqual({ imported: 0, alreadyImported: TOTAL, failed: 0, total: TOTAL, errors: [] });
    await expectImportacionCompleta("op-csv-retry-0001", rows);

    const dos = await Promise.all([bulkAddInventory(WS, rows, "op-csv-retry-0002"), bulkAddInventory(WS, rows, "op-csv-retry-0002")]);
    expect(dos.every((x) => x.failed === 0), JSON.stringify(dos.map((x) => x.errors))).toBe(true);
    expect(dos[0].imported + dos[1].imported).toBe(TOTAL);
    await expectImportacionCompleta("op-csv-retry-0002", rows);
    expect((await itemsCol(WS).get()).size).toBe(2 + 2 * TOTAL);
  });

  it("permisos: Compras y Ventas no importan; otra empresa tampoco en esta", async () => {
    const antes = await estado();
    for (const uid of [COMPRAS, VENTAS, OTHER_WS]) {
      await signIn(uid);
      const r = await bulkAddInventory(WS, filas(60), `op-csv-perm-${uid}`);
      expect(r, uid).toMatchObject({ imported: 0, alreadyImported: 0, failed: 60, total: 60 });
      expect(r.errors).toHaveLength(2);
    }
    expect(await estado()).toEqual(antes);
  });
});

describe("conteo físico", () => {
  it("fija las existencias a lo contado y guarda movimiento y registro juntos", async () => {
    const r = await submitConteo(WS, [conteoItem("P1", "Uno", 10, 8), conteoItem("P2", "Dos", 5, 5)], "op-cont-ok-0001");
    expect(r).toEqual({ adjustedItems: 1, alreadyRegistered: false });
    expect(await stock(WS, "P1")).toBe(8);
    expect(await movements(WS, "P1")).toEqual([expect.objectContaining({
      id: "op-cont-ok-0001_c_P1", quantity: -2, movementType: "adjustment", note: "Ajuste por conteo físico", productName: "Uno", sku: "SKU",
    })]);
    const reg = (await conteosCol(WS).doc("op-cont-ok-0001").get()).data()!;
    expect(reg).toMatchObject({ totalProducts: 2, adjustedItems: 1 });
    expect(reg.items).toEqual([
      { inventoryId: "P1", sku: "SKU", productName: "Uno", systemQty: 10, countedQty: 8, diff: -2 },
      { inventoryId: "P2", sku: "SKU", productName: "Dos", systemQty: 5, countedQty: 5, diff: 0 },
    ]);
    await expectConciliado(WS, "P1", 10, 1);
    await expectConciliado(WS, "P2", 5, 0);
  });

  it("la diferencia se calcula contra las existencias de la transacción, no contra las que mostraba la pantalla", async () => {
    // La pantalla mostraba 10; antes de guardar entra una salida de 3 (quedan 7). Se contaron 8.
    expect(await ajusteServidor("op-cont-viejo-aj01", "P1", -3)).toMatchObject({ ok: true });
    const r = await submitConteo(WS, [conteoItem("P1", "Uno", 10, 8)], "op-cont-viejo-0001");
    expect(r).toEqual({ adjustedItems: 1, alreadyRegistered: false });
    expect(await stock(WS, "P1")).toBe(8);
    const mov = (await movements(WS, "P1")).find((m) => m.id === "op-cont-viejo-0001_c_P1")!;
    expect(mov.quantity).toBe(1); // 8 − 7, no 8 − 10
    expect((await conteosCol(WS).doc("op-cont-viejo-0001").get()).data()!.items[0]).toMatchObject({ systemQty: 7, countedQty: 8, diff: 1 });
    await expectConciliado(WS, "P1", 10, 2);

    // si otra operación ya dejó las existencias en lo contado, no hay movimiento
    expect(await ajusteServidor("op-cont-viejo-aj02", "P2", 2)).toMatchObject({ ok: true });
    expect(await submitConteo(WS, [conteoItem("P2", "Dos", 5, 7)], "op-cont-viejo-0002")).toEqual({ adjustedItems: 0, alreadyRegistered: false });
    await expectConciliado(WS, "P2", 5, 1);
  });

  it("falla: un producto que ya no existe o una cantidad no válida no guardan nada (ni los demás productos)", async () => {
    const antes = await estado();
    await expect(submitConteo(WS, [conteoItem("P1", "Uno", 10, 4), conteoItem("FANTASMA", "Fantasma", 3, 1)], "op-cont-fail-0001"))
      .rejects.toThrow(ConteoError);
    await expect(submitConteo(WS, [conteoItem("P1", "Uno", 10, 4), conteoItem("P2", "Dos", 5, -1)], "op-cont-fail-0002"))
      .rejects.toThrow(/Cantidad contada no válida en "Dos"/);
    await expect(submitConteo(WS, [conteoItem("P1", "Uno", 10, 4), conteoItem("P1", "Uno", 10, 6)], "op-cont-fail-0003"))
      .rejects.toThrow(ConteoError);
    await expect(submitConteo(WS, [conteoItem("P1", "Uno", 10, 4)], "a/b")).rejects.toThrow(ConteoError);
    expect(await estado()).toEqual(antes);
    // el mismo conteo, ya corregido, se puede guardar con el mismo id (no quedó marca alguna)
    expect(await submitConteo(WS, [conteoItem("P1", "Uno", 10, 4)], "op-cont-fail-0001")).toEqual({ adjustedItems: 1, alreadyRegistered: false });
  });

  it("reintento: el mismo conteo repetido (seguido o a la vez) se aplica UNA vez", async () => {
    const items = [conteoItem("P1", "Uno", 10, 13), conteoItem("P2", "Dos", 5, 2)];
    expect(await submitConteo(WS, items, "op-cont-retry-0001")).toEqual({ adjustedItems: 2, alreadyRegistered: false });
    // entre medias entra otra operación: el reintento no vuelve a fijar las existencias
    expect(await ajusteServidor("op-cont-retry-aj01", "P1", -1)).toMatchObject({ ok: true });
    expect(await submitConteo(WS, items, "op-cont-retry-0001")).toEqual({ adjustedItems: 0, alreadyRegistered: true });
    expect(await stock(WS, "P1")).toBe(12);
    await expectConciliado(WS, "P1", 10, 2);
    await expectConciliado(WS, "P2", 5, 1);
    expect((await conteosCol(WS).get()).size).toBe(1);

    await reset();
    const r = await Promise.all([1, 2, 3].map(() => submitConteo(WS, items, "op-cont-retry-0002")));
    expect(r.filter((x) => !x.alreadyRegistered).length).toBe(1);
    await expectConciliado(WS, "P1", 10, 1);
    await expectConciliado(WS, "P2", 5, 1);
    expect((await conteosCol(WS).get()).size).toBe(1);
  });

  it("simultáneas: conteo + ajustes del servidor + ventas a la vez sobre el mismo producto concilian", async () => {
    await signIn(WS); // la venta solo la registran Admin o Ventas
    const r = await Promise.all([
      ajusteServidor("op-cont-sim-aj01", "P1", 6),
      ventaServidor("op-cont-sim-v001", "P1", 2),
      submitConteo(WS, [conteoItem("P1", "Uno", 10, 20), conteoItem("P2", "Dos", 5, 9)], "op-cont-sim-0001"),
      ajusteServidor("op-cont-sim-aj02", "P1", -3),
      ventaServidor("op-cont-sim-v002", "P1", 1),
      updateInventoryItem(WS, "P1", { currentStock: 17 }),
    ]);
    expect(r.map((x) => !("ok" in x) || x.ok), JSON.stringify(r)).toEqual(r.map(() => true));
    await expectConciliado(WS, "P1", 10);
    await expectConciliado(WS, "P2", 5, 1);
    expect(await stock(WS, "P1")).toBeGreaterThanOrEqual(0);
    expect((await movements(WS, "P1")).length).toBeGreaterThanOrEqual(5);
  });

  it("simultáneas: dos conteos distintos a la vez concilian", async () => {
    const r = await Promise.all([
      submitConteo(WS, [conteoItem("P1", "Uno", 10, 12), conteoItem("P2", "Dos", 5, 6)], "op-cont-dos-0001"),
      submitConteo(WS, [conteoItem("P1", "Uno", 10, 15), conteoItem("P2", "Dos", 5, 1)], "op-cont-dos-0002"),
    ]);
    expect(r.every((x) => !x.alreadyRegistered)).toBe(true);
    await expectConciliado(WS, "P1", 10);
    await expectConciliado(WS, "P2", 5);
    expect([12, 15]).toContain(await stock(WS, "P1"));
    expect((await conteosCol(WS).get()).size).toBe(2);
  });

  it("permisos: Compras y Ventas no registran conteos; otra empresa tampoco en esta", async () => {
    const antes = await estado();
    for (const uid of [COMPRAS, VENTAS, OTHER_WS]) {
      await signIn(uid);
      await expect(submitConteo(WS, [conteoItem("P1", "Uno", 10, 1)], `op-cont-perm-${uid}`), uid).rejects.toThrow();
    }
    await signIn(LOGISTICA);
    await expect(submitConteo(OTHER_WS, [conteoItem("P1", "Ajeno", 7, 1)], "op-cont-perm-cruce")).rejects.toThrow();
    expect(await estado()).toEqual(antes);
  });
});

describe("ajuste de insumos", () => {
  const ajuste = (op: string | undefined, delta: number, note = "Ajuste manual", id = "R1") =>
    adjustRawMaterialStock(WS, id, delta, note, "ajuste", "", op);

  beforeEach(async () => { await signIn(WS); }); // insumos: solo Administración

  it("guarda existencias y movimiento juntos, con el delta exacto", async () => {
    expect(await ajuste("op-ins-ok-0001", 2.5, "Compra suelta")).toEqual({ ok: true, message: "Stock actualizado: 12.5 m" });
    expect(await ajuste("op-ins-ok-0002", -12.5)).toEqual({ ok: true, message: "Stock actualizado: 0 m" });
    expect(await ajuste(undefined, 4)).toEqual({ ok: true, message: "Stock actualizado: 4 m" });
    const movs = await rawMovements(WS, "R1");
    expect(movs.find((m) => m.id === "op-ins-ok-0001_m0")).toMatchObject({
      rawMaterialId: "R1", rawMaterialName: "Hilo", movementType: "ajuste", quantity: 2.5, reference: "", note: "Compra suelta",
    });
    await expectInsumoConciliado(WS, "R1", 10, 3);
    await vi.waitFor(async () => {
      const ev = (await events(WS)).filter((e) => e.entityId === "R1");
      expect(ev.length).toBe(3);
      expect(ev.every((e) => e.action === "raw_material_update")).toBe(true);
      expect(ev.map((e) => e.detail)).toContain("Ajuste de stock: +2.5 → 12.5 m. (Compra suelta)");
    });
  });

  it("falla: una salida mayor que lo disponible se rechaza (no recorta a 0); inexistente o cantidad no válida, tampoco cambian nada", async () => {
    const antes = await estado();
    const negativo = await ajuste("op-ins-neg-0001", -10.5);
    expect(negativo.ok).toBe(false);
    expect(negativo.message).toBe('Stock insuficiente de "Hilo": disponible 10 m, se intentó retirar 10.5. No se guardó nada.');
    expect(await ajuste("op-ins-neg-0002", 3, "x", "NO-EXISTE")).toEqual({ ok: false, message: "Insumo no encontrado" });
    expect(await ajuste("op-ins-neg-0003", 0)).toMatchObject({ ok: false });
    expect(await ajuste("op-ins-neg-0004", Number.NaN)).toMatchObject({ ok: false });
    expect(await ajuste("a/b", 1)).toMatchObject({ ok: false });
    expect(await estado()).toEqual(antes);
    await expectInsumoConciliado(WS, "R1", 10, 0);
  });

  it("reintento: el mismo ajuste repetido (seguido o a la vez) se aplica UNA vez; el mismo id con otros datos se rechaza", async () => {
    const a = await ajuste("op-ins-retry-0001", 3);
    const b = await ajuste("op-ins-retry-0001", 3);
    expect(a).toEqual({ ok: true, message: "Stock actualizado: 13 m" });
    expect(b).toEqual({ ok: true, message: "Stock actualizado: 13 m", alreadyRegistered: true });
    const c = await Promise.all([1, 2, 3].map(() => ajuste("op-ins-retry-0002", -2)));
    expect(c.every((x) => x.ok)).toBe(true);
    expect(c.filter((x) => !x.alreadyRegistered).length).toBe(1);
    expect(await rawStock(WS, "R1")).toBe(11);
    await expectInsumoConciliado(WS, "R1", 10, 2);

    const antes = await estado();
    expect(await ajuste("op-ins-retry-0001", 4)).toEqual({ ok: false, message: STOCK_MISMATCH_MSG });
    expect(await ajuste("op-ins-retry-0001", 3, "otra nota")).toEqual({ ok: false, message: STOCK_MISMATCH_MSG });
    expect(await estado()).toEqual(antes);
    await vi.waitFor(async () => {
      expect((await events(WS)).filter((e) => e.entityId === "R1").length).toBe(2); // un evento por ajuste aplicado
    });
  });

  it("simultáneas: ocho ajustes a la vez (entradas y salidas) concilian", async () => {
    const deltas = [3, -2, 5.5, 1, -4, 7, 2.25, -1]; // suma 11.75
    const r = await Promise.all(deltas.map((d, i) => ajuste(`op-ins-ocho-000${i}`, d)));
    expect(r.map((x) => x.ok), JSON.stringify(r.filter((x) => !x.ok))).toEqual(deltas.map(() => true));
    expect(await rawStock(WS, "R1")).toBeCloseTo(21.75, 9);
    await expectInsumoConciliado(WS, "R1", 10, 8);
  });

  it("simultáneas: salidas que compiten no dejan existencias negativas", async () => {
    // R1 tiene 10: seis salidas de 4 a la vez; solo caben dos.
    const r = await Promise.all(Array.from({ length: 6 }, (_, i) => ajuste(`op-ins-comp-000${i}`, -4)));
    expect(r.filter((x) => x.ok).length).toBe(2);
    expect(r.filter((x) => !x.ok).every((x) => x.message.startsWith("Stock insuficiente"))).toBe(true);
    expect(await rawStock(WS, "R1")).toBe(2);
    await expectInsumoConciliado(WS, "R1", 10, 2);
  });

  it("simultáneas: ajustes del insumo mientras se registra una producción que lo consume concilian", async () => {
    const r = await Promise.all([
      ajuste("op-ins-prod-0001", 5),
      registerProduction(WS, { inventoryId: "P1", quantityProduced: 4, consumed: [{ rawMaterialId: "R1", quantityUsed: 3 }], laborCost: 10, otherCosts: 0, note: "Tanda ficticia" }),
      ajuste("op-ins-prod-0002", -2),
    ]);
    expect(r.every((x) => x.ok), JSON.stringify(r)).toBe(true);
    expect(await rawStock(WS, "R1")).toBe(10);
    await expectInsumoConciliado(WS, "R1", 10, 3);
    await expectConciliado(WS, "P1", 10, 1);
  });

  it("permisos: Logística, Compras y Ventas no ajustan insumos; otra empresa no toca esta ni esta la otra", async () => {
    const antes = await estado();
    for (const uid of [LOGISTICA, COMPRAS, VENTAS, OTHER_WS]) {
      await signIn(uid);
      expect(await ajuste(`op-ins-perm-${uid}`, 5), uid).toMatchObject({ ok: false });
      expect(await ajuste(undefined, 5), uid).toMatchObject({ ok: false });
    }
    await signIn(WS);
    expect(await adjustRawMaterialStock(OTHER_WS, "R1", 5, "x", "ajuste", "", "op-ins-perm-cruce")).toMatchObject({ ok: false });
    expect(await estado()).toEqual(antes);
  });
});

describe("auditoría", () => {
  it("las operaciones del navegador usan sus `action` de siempre, nunca los reservados al servidor", async () => {
    await signIn(WS);
    const alta = await addInventoryItem(WS, nuevo("Auditado", 3), "op-aud-0001");
    await updateInventoryItem(WS, alta.id!, { currentStock: 5 });
    await adjustRawMaterialStock(WS, "R1", 1, "Ajuste manual", "ajuste", "", "op-aud-0002");
    await bulkAddInventory(WS, [nuevo("Importado", 2)], "op-aud-0003");
    await submitConteo(WS, [conteoItem("P1", "Uno", 10, 9)], "op-aud-0004");
    await vi.waitFor(async () => {
      expect((await events(WS)).map((e) => e.action).sort()).toEqual(["inventory_add", "inventory_update", "raw_material_update"]);
    });
    expect((await events(WS)).some((e) => RESERVADOS.includes(e.action))).toBe(false);
  });
});
