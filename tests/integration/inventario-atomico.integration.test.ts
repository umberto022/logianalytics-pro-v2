// Ajuste de stock y recepción de órdenes de compra contra los emuladores de Firestore + Auth:
// las funciones REALES del cliente (adjustStock / receivePurchaseOrder) llaman a las rutas REALES
// /api/inventario/ajustar y /api/compras/recibir (Admin SDK) —aquí `fetch` se redirige al handler
// de cada ruta—. Sin mocks de Firestore. Todos los datos son ficticios.
//
// Requiere `firebase emulators:start --only firestore,auth --project demo-logianalytics-test`
// corriendo (emulador de Firestore con Java 21+). Ejecutar con `npm run test:integration`.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { signInWithEmailAndPassword } from "firebase/auth";

import { auth } from "@/lib/firebase";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import { adjustStock } from "@/lib/firestore/inventory";
import { receivePurchaseOrder } from "@/lib/firestore/purchases";
import type { ReceiveLine } from "@/lib/stockShared";
import { POST as AJUSTAR } from "@/app/api/inventario/ajustar/route";
import { POST as RECIBIR } from "@/app/api/compras/recibir/route";

const WS = "int-inv-ws";              // empresa ficticia (uid de su admin)
const OTHER_WS = "int-inv-other";     // segunda empresa, para aislamiento
const LOGISTICA = "int-inv-logistica";
const COMPRAS = "int-inv-compras";
const VENTAS = "int-inv-ventas";
const PASSWORD = "test-password-123!";
const EMAIL = {
  [WS]: "inv-admin@integration.test",
  [OTHER_WS]: "inv-other@integration.test",
  [LOGISTICA]: "inv-logistica@integration.test",
  [COMPRAS]: "inv-compras@integration.test",
  [VENTAS]: "inv-ventas@integration.test",
} as Record<string, string>;

const admin = () => getAdminDb();
const itemsCol = (ws: string) => admin().collection("inventory").doc(ws).collection("items");
const movsCol = (ws: string) => admin().collection("inventoryMovements").doc(ws).collection("records");
const ordersCol = (ws: string) => admin().collection("purchaseOrders").doc(ws).collection("orders");
const rawCol = (ws: string) => admin().collection("users").doc(ws).collection("rawMaterials");
const rawMovsCol = (ws: string) => admin().collection("users").doc(ws).collection("rawMaterialMovements");
const auditCol = (ws: string) => admin().collection("auditLog").doc(ws).collection("events");
const signIn = (uid: string) => signInWithEmailAndPassword(auth, EMAIL[uid], PASSWORD);

const item = (stock: number, name = "Producto") => ({
  sku: "SKU", name, category: "x", unitCost: 40, salePrice: 100, currentStock: stock,
  minStock: 1, updatedAt: new Date(),
});
const line = (inventoryId: string, qtyOrdered: number, qtyReceived = 0, extra: Record<string, unknown> = {}) => ({
  inventoryId, sku: "SKU", productName: `Línea ${inventoryId}`, category: "x",
  qtyOrdered, qtyReceived, unitCost: 40, total: qtyOrdered * 40, ...extra,
});
const order = (orderNumber: string, items: unknown[], extra: Record<string, unknown> = {}) => ({
  orderNumber, orderType: "producto", supplierId: "S1", supplierName: "Proveedor Ficticio", supplierRnc: "",
  supplierPhone: "", supplierEmail: "", status: "pendiente", items, subtotal: 0, tax: 0, total: 0, note: "",
  expectedDate: new Date(), createdAt: new Date(), updatedAt: new Date(), ...extra,
});

const stock = async (ws: string, id: string) => (await itemsCol(ws).doc(id).get()).data()!.currentStock as number;
const movements = async (ws: string, id: string) =>
  (await movsCol(ws).where("inventoryId", "==", id).get()).docs.map((d) => ({ id: d.id, ...d.data() } as Record<string, unknown> & { id: string; quantity: number }));
const orderData = async (ws: string, id: string) => (await ordersCol(ws).doc(id).get()).data()!;
const events = async (ws: string) =>
  (await auditCol(ws).get()).docs.map((d) => ({ id: d.id, ...d.data() } as Record<string, unknown> & { id: string }));

/** Conciliación: existencias finales == existencias iniciales + Σ cantidades de los movimientos del producto. */
async function expectConciliado(ws: string, id: string, stockInicial: number, movimientosEsperados?: number) {
  const movs = await movements(ws, id);
  const suma = movs.reduce((s, m) => s + m.quantity, 0);
  expect(await stock(ws, id), `conciliación de ${id}`).toBe(stockInicial + suma);
  if (movimientosEsperados !== undefined) expect(movs.length, `movimientos de ${id}`).toBe(movimientosEsperados);
}

/** Foto de todo lo que estas operaciones pueden tocar, para comprobar que un rechazo no cambió nada. */
async function estado() {
  const out: Record<string, unknown> = {};
  for (const ws of [WS, OTHER_WS]) {
    const [items, movs, orders, raws, rawMovs, audit] = await Promise.all([
      itemsCol(ws).get(), movsCol(ws).get(), ordersCol(ws).get(), rawCol(ws).get(), rawMovsCol(ws).get(), auditCol(ws).get(),
    ]);
    out[ws] = {
      stock: Object.fromEntries(items.docs.map((d) => [d.id, d.data().currentStock])),
      movimientos: movs.docs.map((d) => d.id).sort(),
      ordenes: Object.fromEntries(orders.docs.map((d) => {
        const o = d.data();
        return [d.id, { status: o.status, items: o.items, operaciones: Object.keys(o.receiptOperations ?? {}).sort() }];
      })),
      insumos: Object.fromEntries(raws.docs.map((d) => [d.id, d.data().currentStock])),
      movimientosInsumos: rawMovs.docs.map((d) => d.id).sort(),
      auditoria: audit.docs.map((d) => d.id).sort(),
    };
  }
  return out;
}

async function reset() {
  for (const ws of [WS, OTHER_WS]) {
    for (const col of [itemsCol(ws), movsCol(ws), ordersCol(ws), rawCol(ws), rawMovsCol(ws), auditCol(ws)]) {
      const snap = await col.get();
      await Promise.all(snap.docs.map((d) => d.ref.delete()));
    }
  }
  await admin().collection("users").doc(WS).set({ email: EMAIL[WS], role: "admin", workspaceId: WS, fullName: "Dueña Ficticia" });
  await itemsCol(WS).doc("P1").set(item(10, "Uno"));
  await itemsCol(WS).doc("P2").set(item(5, "Dos"));
  await itemsCol(WS).doc("P3").set(item(0, "Tres"));
  await itemsCol(OTHER_WS).doc("P1").set(item(7, "Ajeno"));
  await itemsCol(OTHER_WS).doc("X1").set(item(7, "Ajeno X"));
  await ordersCol(OTHER_WS).doc("OX").set(order("OC-AJENA", [line("X1", 4)]));
}

// Redirige el fetch del cliente al handler real de la ruta (mismo contrato HTTP).
async function routeFetch(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(String(input), "http://localhost");
  const { cache: _cache, ...rest } = init ?? {};
  const req = new NextRequest(url, rest as ConstructorParameters<typeof NextRequest>[1]);
  if (url.pathname === "/api/inventario/ajustar") return AJUSTAR(req);
  if (url.pathname === "/api/compras/recibir") return RECIBIR(req);
  throw new Error(`ruta no esperada: ${url.pathname}`);
}

async function rawPost(path: string, token: string | null, body: unknown) {
  const res = await routeFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}
const token = () => auth.currentUser!.getIdToken();

const ajuste = (op: string, id: string, delta: number, type: "purchase" | "sale" | "adjustment" = delta > 0 ? "purchase" : "sale") =>
  adjustStock(WS, id, delta, "Ajuste manual", type, op);
const recibir = (op: string, orderId: string, lines: ReceiveLine[]) => receivePurchaseOrder(WS, orderId, lines, op);
const rl = (index: number, inventoryId: string, quantity: number, extra: Partial<ReceiveLine> = {}): ReceiveLine =>
  ({ index, inventoryId, quantity, serialNumber: "", batchCode: "", receiptPhotoUrl: "", ...extra });

beforeAll(async () => {
  vi.stubGlobal("fetch", routeFetch);
  for (const uid of Object.keys(EMAIL)) {
    await getAdminAuth().createUser({ uid, email: EMAIL[uid], password: PASSWORD }).catch(() => {});
  }
  await admin().collection("users").doc(OTHER_WS).set({ email: EMAIL[OTHER_WS], role: "admin", workspaceId: OTHER_WS });
  await admin().collection("users").doc(LOGISTICA).set({ email: EMAIL[LOGISTICA], role: "logistica", workspaceId: WS, fullName: "Logística Ficticia" });
  await admin().collection("users").doc(COMPRAS).set({ email: EMAIL[COMPRAS], role: "compras", workspaceId: WS });
  await admin().collection("users").doc(VENTAS).set({ email: EMAIL[VENTAS], role: "ventas", workspaceId: WS });
});

beforeEach(async () => {
  await reset();
  await signIn(LOGISTICA);
});

describe("ajuste de stock", () => {
  it("guarda existencias, movimiento y auditoría juntos", async () => {
    const r = await ajuste("op-aj-ok-0001", "P1", 4);
    expect(r).toEqual({ ok: true, message: "Stock actualizado: 14 unidades" });
    const [mov] = await movements(WS, "P1");
    expect(mov).toMatchObject({
      id: "op-aj-ok-0001_m0", inventoryId: "P1", sku: "SKU", productName: "Uno", movementType: "purchase",
      quantity: 4, reference: "", note: "Ajuste manual", serialNumber: "", batchCode: "", receiptPhotoUrl: "",
    });
    expect(await events(WS)).toEqual([expect.objectContaining({
      id: "ajuste_op-aj-ok-0001", action: "stock_adjust", entityId: "P1", entityName: "Uno",
      detail: "purchase: +4 → 14 uds. (Ajuste manual)", actorUid: LOGISTICA, actorRole: "logistica",
    })]);
    await expectConciliado(WS, "P1", 10, 1);

    const salida = await ajuste("op-aj-ok-0002", "P1", -14);
    expect(salida).toEqual({ ok: true, message: "Stock actualizado: 0 unidades" });
    await expectConciliado(WS, "P1", 10, 2);
  });

  it("falla: una salida mayor que las existencias o un producto inexistente no cambian nada", async () => {
    const antes = await estado();
    const negativo = await ajuste("op-aj-neg-0001", "P2", -6);
    expect(negativo).toMatchObject({ ok: false, code: "insufficient_stock" });
    expect(negativo.message).toContain("disponible 5");
    expect(await ajuste("op-aj-nf-0001", "NO-EXISTE", 3)).toMatchObject({ ok: false, code: "not_found", message: "Producto no encontrado" });
    expect(await estado()).toEqual(antes);
    await expectConciliado(WS, "P2", 5, 0);
  });

  it("rechaza datos no válidos sin escribir (decimales, cero, signo contrario al tipo, límites)", async () => {
    const antes = await estado();
    const t = await token();
    const base = { operationId: "op-aj-inv-0001", inventoryId: "P1", note: "x", type: "purchase" };
    for (const delta of [1.5, 0, -2, 1_000_001, "3", null]) {
      const r = await rawPost("/api/inventario/ajustar", t, { ...base, delta });
      expect(r.status, `delta ${delta}`).toBe(400);
    }
    expect((await rawPost("/api/inventario/ajustar", t, { ...base, delta: 2, type: "production" })).status).toBe(400);
    expect((await rawPost("/api/inventario/ajustar", t, { ...base, delta: 2, operationId: "a/b" })).status).toBe(400);
    expect((await rawPost("/api/inventario/ajustar", t, { ...base, delta: 2, note: "x".repeat(200_000) })).status).toBe(413);
    expect(await estado()).toEqual(antes);
  });

  it("reintento: el mismo ajuste repetido se aplica UNA vez; el mismo id con otros datos se rechaza", async () => {
    const a = await ajuste("op-aj-retry-0001", "P1", 3);
    const b = await ajuste("op-aj-retry-0001", "P1", 3);
    const c = await Promise.all([ajuste("op-aj-retry-0001", "P1", 3), ajuste("op-aj-retry-0001", "P1", 3)]);
    expect(a.ok && !a.alreadyRegistered).toBe(true);
    expect(b.ok && b.alreadyRegistered).toBe(true);
    expect(c.every((x) => x.ok && x.alreadyRegistered)).toBe(true);
    expect(await stock(WS, "P1")).toBe(13);
    await expectConciliado(WS, "P1", 10, 1);
    expect((await events(WS)).length).toBe(1);

    const antes = await estado();
    expect(await ajuste("op-aj-retry-0001", "P1", 4)).toMatchObject({ ok: false, code: "operation_mismatch" });
    expect(await estado()).toEqual(antes);
  });

  it("reintento simultáneo de un ajuste nuevo: dos envíos a la vez del mismo id suman una vez", async () => {
    const r = await Promise.all([ajuste("op-aj-dup-0001", "P1", 2), ajuste("op-aj-dup-0001", "P1", 2), ajuste("op-aj-dup-0001", "P1", 2)]);
    expect(r.every((x) => x.ok)).toBe(true);
    expect(r.filter((x) => x.ok && !x.alreadyRegistered).length).toBe(1);
    await expectConciliado(WS, "P1", 10, 1);
    expect(await stock(WS, "P1")).toBe(12);
  });

  it("simultáneas: dos ajustes a la vez sobre el mismo producto se suman los dos", async () => {
    const r = await Promise.all([ajuste("op-aj-sim-0001", "P1", 3), ajuste("op-aj-sim-0002", "P1", 5)]);
    expect(r.every((x) => x.ok)).toBe(true);
    expect(await stock(WS, "P1")).toBe(18);
    await expectConciliado(WS, "P1", 10, 2);
  });

  it("simultáneas: diez ajustes a la vez (entradas y salidas) concilian", async () => {
    const deltas = [3, -2, 5, 1, -4, 7, 2, -1, 6, 4]; // suma 21
    const r = await Promise.all(deltas.map((d, i) => ajuste(`op-aj-diez-000${i}`, "P1", d)));
    expect(r.map((x) => x.ok), JSON.stringify(r.filter((x) => !x.ok))).toEqual(deltas.map(() => true));
    expect(await stock(WS, "P1")).toBe(31);
    await expectConciliado(WS, "P1", 10, 10);
    expect((await events(WS)).length).toBe(10);
  });

  it("simultáneas: salidas que compiten no dejan existencias negativas", async () => {
    // P2 tiene 5: seis salidas de 2 a la vez; solo caben dos.
    const r = await Promise.all(Array.from({ length: 6 }, (_, i) => ajuste(`op-aj-comp-000${i}`, "P2", -2)));
    const ok = r.filter((x) => x.ok).length;
    expect(ok).toBe(2);
    expect(r.filter((x) => !x.ok).every((x) => !x.ok && x.code === "insufficient_stock")).toBe(true);
    expect(await stock(WS, "P2")).toBe(1);
    await expectConciliado(WS, "P2", 5, 2);
  });

  it("permisos: Ventas, Compras y quien no tiene sesión no ajustan; Admin sí", async () => {
    const antes = await estado();
    for (const uid of [VENTAS, COMPRAS]) {
      await signIn(uid);
      const r = await rawPost("/api/inventario/ajustar", await token(), { operationId: `op-aj-perm-${uid}`, inventoryId: "P1", delta: 1, note: "x", type: "purchase" });
      expect(r.status, uid).toBe(403);
      expect(await ajuste(`op-aj-perm2-${uid}`, "P1", 1)).toMatchObject({ ok: false, code: "forbidden" });
    }
    const sinToken = await rawPost("/api/inventario/ajustar", null, { operationId: "op-aj-perm-0003", inventoryId: "P1", delta: 1, note: "x", type: "purchase" });
    expect(sinToken.status).toBe(401);
    const tokenFalso = await rawPost("/api/inventario/ajustar", "no-es-un-token", { operationId: "op-aj-perm-0004", inventoryId: "P1", delta: 1, note: "x", type: "purchase" });
    expect(tokenFalso.status).toBe(401);
    expect(await estado()).toEqual(antes);

    await signIn(WS);
    expect(await ajuste("op-aj-perm-0005", "P1", 1)).toMatchObject({ ok: true });
  });

  it("permisos: otra empresa no toca esta, ni esta la otra", async () => {
    const antes = await estado();
    // Logística de WS pidiendo operar en OTHER_WS: rechazado por el cuerpo y, sin él, opera solo en la suya.
    const cruzado = await adjustStock(OTHER_WS, "X1", 5, "x", "purchase", "op-aj-cross-0001");
    expect(cruzado).toMatchObject({ ok: false, code: "forbidden" });
    const sinWs = await rawPost("/api/inventario/ajustar", await token(), { operationId: "op-aj-cross-0002", inventoryId: "X1", delta: 5, note: "x", type: "purchase" });
    expect(sinWs.status).toBe(404); // X1 solo existe en la otra empresa
    // Admin de la otra empresa: "P1" es SU P1, nunca el de WS; y P2 (solo de WS) no existe para ella.
    await signIn(OTHER_WS);
    expect((await rawPost("/api/inventario/ajustar", await token(), { workspaceId: WS, operationId: "op-aj-cross-0003", inventoryId: "P1", delta: 5, note: "x", type: "purchase" })).status).toBe(403);
    expect((await rawPost("/api/inventario/ajustar", await token(), { operationId: "op-aj-cross-0004", inventoryId: "P2", delta: 5, note: "x", type: "purchase" })).status).toBe(404);
    expect(await estado()).toEqual(antes);
    const propio = await rawPost("/api/inventario/ajustar", await token(), { operationId: "op-aj-cross-0005", inventoryId: "P1", delta: 5, note: "x", type: "purchase" });
    expect(propio.status).toBe(200);
    expect(await stock(OTHER_WS, "P1")).toBe(12);
    expect(await stock(WS, "P1")).toBe(10);
    await expectConciliado(OTHER_WS, "P1", 7, 1);
    await expectConciliado(WS, "P1", 10, 0);
  });

  it("permisos: empresa suspendida o con el módulo apagado no ajusta", async () => {
    const antes = await estado();
    await admin().collection("users").doc(WS).update({ disabledModules: ["inventario"] });
    expect(await ajuste("op-aj-mod-0001", "P1", 1)).toMatchObject({ ok: false, code: "forbidden" });
    await admin().collection("users").doc(WS).update({ disabledModules: [], workspaceStatus: "suspended" });
    expect(await ajuste("op-aj-mod-0002", "P1", 1)).toMatchObject({ ok: false, code: "forbidden" });
    expect(await estado()).toEqual(antes);
  });
});

describe("recepción de orden de compra", () => {
  it("recepción total: existencias, un movimiento por línea, orden y auditoría juntos", async () => {
    await ordersCol(WS).doc("O1").set(order("OC-T-1", [line("P1", 6), line("P2", 3)]));
    const r = await recibir("op-rc-ok-0001", "O1", [
      rl(0, "P1", 6, { serialNumber: "SN-1", batchCode: "L-9", receiptPhotoUrl: "https://example.test/foto.jpg" }),
      rl(1, "P2", 3),
    ]);
    expect(r).toEqual({ ok: true, message: "Orden marcada como recibida" });
    expect(await stock(WS, "P1")).toBe(16);
    expect(await stock(WS, "P2")).toBe(8);
    expect((await movements(WS, "P1"))[0]).toMatchObject({
      id: "op-rc-ok-0001_m0", sku: "SKU", productName: "Uno", movementType: "purchase", quantity: 6,
      reference: "OC-T-1", note: "Recepción OC OC-T-1", serialNumber: "SN-1", batchCode: "L-9",
      receiptPhotoUrl: "https://example.test/foto.jpg",
    });
    const o = await orderData(WS, "O1");
    expect(o.status).toBe("recibida");
    expect(o.receivedDate).toBeTruthy();
    expect(o.items.map((i: { qtyReceived: number }) => i.qtyReceived)).toEqual([6, 3]);
    expect(o.items[0]).toMatchObject({ serialNumber: "SN-1", batchCode: "L-9", receiptPhotoUrl: "https://example.test/foto.jpg", qtyOrdered: 6, unitCost: 40 });
    const ev = await events(WS);
    expect(ev.map((e) => e.id).sort()).toEqual(["recepcion_op-rc-ok-0001", "recepcion_op-rc-ok-0001_l0", "recepcion_op-rc-ok-0001_l1"]);
    expect(ev.find((e) => e.id === "recepcion_op-rc-ok-0001")).toMatchObject({
      action: "purchase_receive", entityId: "O1", entityName: "Proveedor Ficticio", detail: "Estado: recibida · 2 productos recibidos",
    });
    expect(ev.find((e) => e.id === "recepcion_op-rc-ok-0001_l0")).toMatchObject({
      action: "stock_adjust", entityId: "P1", detail: "purchase: +6 → 16 uds. (Recepción OC OC-T-1)",
    });
    await expectConciliado(WS, "P1", 10, 1);
    await expectConciliado(WS, "P2", 5, 1);
  });

  it("recepciones parciales: cada una es una operación; la orden pasa de parcial a recibida", async () => {
    await ordersCol(WS).doc("O1").set(order("OC-T-2", [line("P1", 10), line("P2", 4)]));
    expect(await recibir("op-rc-par-0001", "O1", [rl(0, "P1", 4)])).toEqual({ ok: true, message: "Orden marcada como parcial" });
    expect((await orderData(WS, "O1")).status).toBe("parcial");
    expect(await recibir("op-rc-par-0002", "O1", [rl(0, "P1", 6), rl(1, "P2", 1)])).toMatchObject({ ok: true, message: "Orden marcada como parcial" });
    expect(await recibir("op-rc-par-0003", "O1", [rl(1, "P2", 3)])).toEqual({ ok: true, message: "Orden marcada como recibida" });
    const o = await orderData(WS, "O1");
    expect(o.items.map((i: { qtyReceived: number }) => i.qtyReceived)).toEqual([10, 4]);
    expect(Object.keys(o.receiptOperations).sort()).toEqual(["op-rc-par-0001", "op-rc-par-0002", "op-rc-par-0003"]);
    await expectConciliado(WS, "P1", 10, 2);
    await expectConciliado(WS, "P2", 5, 2);
    expect(await stock(WS, "P1")).toBe(20);
    expect(await stock(WS, "P2")).toBe(9);
  });

  it("una orden con el mismo producto en dos líneas suma las dos y deja un movimiento por línea", async () => {
    await ordersCol(WS).doc("O1").set(order("OC-T-3", [line("P1", 2), line("P1", 3)]));
    expect(await recibir("op-rc-rep-0001", "O1", [rl(0, "P1", 2), rl(1, "P1", 3)])).toMatchObject({ ok: true });
    expect(await stock(WS, "P1")).toBe(15);
    await expectConciliado(WS, "P1", 10, 2);
  });

  it("falla a mitad: una línea con un producto inexistente no deja nada guardado", async () => {
    await ordersCol(WS).doc("O1").set(order("OC-T-4", [line("P1", 6), line("FANTASMA", 2), line("P2", 3)]));
    const antes = await estado();
    const r = await recibir("op-rc-fail-0001", "O1", [rl(0, "P1", 6), rl(1, "FANTASMA", 2), rl(2, "P2", 3)]);
    expect(r).toMatchObject({ ok: false, code: "not_found" });
    expect(await estado()).toEqual(antes);
    await expectConciliado(WS, "P1", 10, 0);
    await expectConciliado(WS, "P2", 5, 0);
    // la misma operación, ya sin la línea rota, sigue pudiendo registrarse (no quedó marca alguna)
    expect(await recibir("op-rc-fail-0001", "O1", [rl(0, "P1", 6), rl(2, "P2", 3)])).toMatchObject({ ok: true, message: "Orden marcada como parcial" });
  });

  it("falla: recibir más de lo pendiente, una orden cerrada o una orden que cambió no guardan nada", async () => {
    await ordersCol(WS).doc("O1").set(order("OC-T-5", [line("P1", 6, 4), line("P2", 3)], { status: "parcial" }));
    await ordersCol(WS).doc("O2").set(order("OC-T-6", [line("P1", 6, 6)], { status: "recibida" }));
    await ordersCol(WS).doc("O3").set(order("OC-T-7", [line("P1", 6)], { status: "cancelada" }));
    const antes = await estado();
    // la primera línea es válida y la segunda se pasa: no se guarda ninguna de las dos
    expect(await recibir("op-rc-over-0001", "O1", [rl(1, "P2", 3), rl(0, "P1", 3)])).toMatchObject({ ok: false, code: "over_receipt" });
    expect(await recibir("op-rc-over-0002", "O2", [rl(0, "P1", 1)])).toMatchObject({ ok: false, code: "order_closed" });
    expect(await recibir("op-rc-over-0003", "O3", [rl(0, "P1", 1)])).toMatchObject({ ok: false, code: "order_closed" });
    expect(await recibir("op-rc-over-0004", "O1", [rl(0, "P2", 1)])).toMatchObject({ ok: false, code: "order_changed" });
    expect(await recibir("op-rc-over-0005", "O1", [rl(7, "P1", 1)])).toMatchObject({ ok: false, code: "order_changed" });
    expect(await recibir("op-rc-over-0006", "NO-EXISTE", [rl(0, "P1", 1)])).toMatchObject({ ok: false, code: "not_found", message: "Orden no encontrada" });
    expect(await recibir("op-rc-over-0007", "O1", [rl(0, "P1", 0)])).toMatchObject({ ok: false, code: "invalid" });
    expect(await recibir("op-rc-over-0008", "O1", [rl(0, "P1", 1.5)])).toMatchObject({ ok: false, code: "invalid" });
    expect(await recibir("op-rc-over-0009", "O1", [rl(0, "P1", 1), rl(0, "P1", 1)])).toMatchObject({ ok: false, code: "invalid" });
    const t = await token();
    expect((await rawPost("/api/compras/recibir", t, { operationId: "op-rc-over-0010", orderId: "O1", lines: [rl(0, "P1", -1)] })).status).toBe(400);
    expect((await rawPost("/api/compras/recibir", t, { operationId: "op-rc-over-0011", orderId: "O1", lines: [] })).status).toBe(400);
    expect(await estado()).toEqual(antes);
  });

  it("reintento: la misma recepción repetida suma UNA vez y deja un movimiento por línea", async () => {
    await ordersCol(WS).doc("O1").set(order("OC-T-8", [line("P1", 6), line("P2", 3)]));
    const lines = [rl(0, "P1", 2), rl(1, "P2", 3)];
    const a = await recibir("op-rc-retry-0001", "O1", lines);
    const b = await recibir("op-rc-retry-0001", "O1", lines);
    const c = await Promise.all([recibir("op-rc-retry-0001", "O1", lines), recibir("op-rc-retry-0001", "O1", lines)]);
    expect(a.ok && !a.alreadyRegistered).toBe(true);
    expect(b.ok && b.alreadyRegistered).toBe(true);
    expect(c.every((x) => x.ok && x.alreadyRegistered)).toBe(true);
    expect(await stock(WS, "P1")).toBe(12);
    expect(await stock(WS, "P2")).toBe(8);
    await expectConciliado(WS, "P1", 10, 1);
    await expectConciliado(WS, "P2", 5, 1);
    const o = await orderData(WS, "O1");
    expect(o.items.map((i: { qtyReceived: number }) => i.qtyReceived)).toEqual([2, 3]);
    expect((await events(WS)).length).toBe(3);

    const antes = await estado();
    expect(await recibir("op-rc-retry-0001", "O1", [rl(0, "P1", 4)])).toMatchObject({ ok: false, code: "operation_mismatch" });
    expect(await estado()).toEqual(antes);
    // el reintento de una recepción que completó la orden también se reconoce (no "orden cerrada")
    const fin = [rl(0, "P1", 4)];
    expect(await recibir("op-rc-retry-0002", "O1", fin)).toEqual({ ok: true, message: "Orden marcada como recibida" });
    expect(await recibir("op-rc-retry-0002", "O1", fin)).toMatchObject({ ok: true, alreadyRegistered: true });
    await expectConciliado(WS, "P1", 10, 2);
  });

  it("reintento simultáneo de una recepción nueva: tres envíos a la vez del mismo id suman una vez", async () => {
    await ordersCol(WS).doc("O1").set(order("OC-T-9", [line("P1", 6)]));
    const r = await Promise.all([1, 2, 3].map(() => recibir("op-rc-dup-0001", "O1", [rl(0, "P1", 6)])));
    expect(r.every((x) => x.ok)).toBe(true);
    expect(r.filter((x) => x.ok && !x.alreadyRegistered).length).toBe(1);
    expect(await stock(WS, "P1")).toBe(16);
    await expectConciliado(WS, "P1", 10, 1);
  });

  it("simultáneas: dos recepciones completas de la MISMA orden no reciben más de lo pedido", async () => {
    await ordersCol(WS).doc("O1").set(order("OC-T-10", [line("P1", 6), line("P2", 3)]));
    const lines = [rl(0, "P1", 6), rl(1, "P2", 3)];
    const r = await Promise.all([recibir("op-rc-sim-0001", "O1", lines), recibir("op-rc-sim-0002", "O1", lines)]);
    expect(r.filter((x) => x.ok).length).toBe(1);
    const perdedor = r.find((x) => !x.ok)!;
    expect(perdedor).toMatchObject({ ok: false, code: "order_closed" });
    expect(await stock(WS, "P1")).toBe(16);
    expect(await stock(WS, "P2")).toBe(8);
    const o = await orderData(WS, "O1");
    expect(o.status).toBe("recibida");
    expect(o.items.map((i: { qtyReceived: number }) => i.qtyReceived)).toEqual([6, 3]);
    await expectConciliado(WS, "P1", 10, 1);
    await expectConciliado(WS, "P2", 5, 1);
  });

  it("simultáneas: parciales de la misma orden que juntas se pasan — solo entra lo que cabe", async () => {
    await ordersCol(WS).doc("O1").set(order("OC-T-11", [line("P1", 10)]));
    // cinco recepciones de 4 sobre 10 pedidas: caben dos (8); las otras tres se rechazan enteras
    const r = await Promise.all([1, 2, 3, 4, 5].map((i) => recibir(`op-rc-parsim-000${i}`, "O1", [rl(0, "P1", 4)])));
    expect(r.filter((x) => x.ok).length).toBe(2);
    expect(r.filter((x) => !x.ok).every((x) => !x.ok && x.code === "over_receipt")).toBe(true);
    const o = await orderData(WS, "O1");
    expect(o.items[0].qtyReceived).toBe(8);
    expect(o.status).toBe("parcial");
    expect(Object.keys(o.receiptOperations).length).toBe(2);
    expect(await stock(WS, "P1")).toBe(18);
    await expectConciliado(WS, "P1", 10, 2);
  });

  it("simultáneas: dos parciales de la misma orden que sí caben entran las dos", async () => {
    await ordersCol(WS).doc("O1").set(order("OC-T-12", [line("P1", 10)]));
    const r = await Promise.all([recibir("op-rc-dos-0001", "O1", [rl(0, "P1", 4)]), recibir("op-rc-dos-0002", "O1", [rl(0, "P1", 6)])]);
    expect(r.every((x) => x.ok)).toBe(true);
    const o = await orderData(WS, "O1");
    expect(o.items[0].qtyReceived).toBe(10);
    expect(o.status).toBe("recibida");
    await expectConciliado(WS, "P1", 10, 2);
    expect(await stock(WS, "P1")).toBe(20);
  });

  it("simultáneas: ocho órdenes distintas y cuatro ajustes a la vez sobre el mismo producto concilian", async () => {
    const qty = [1, 2, 3, 4, 5, 6, 7, 8]; // 36
    await Promise.all(qty.map((q, i) => ordersCol(WS).doc(`OM${i}`).set(order(`OC-M-${i}`, [line("P1", q)]))));
    const ajustes = [5, -3, 2, -4]; // 0
    const r = await Promise.all([
      ...qty.map((q, i) => recibir(`op-rc-multi-000${i}`, `OM${i}`, [rl(0, "P1", q)])),
      ...ajustes.map((d, i) => ajuste(`op-aj-multi-000${i}`, "P1", d)),
    ]);
    expect(r.map((x) => x.ok), JSON.stringify(r.filter((x) => !x.ok))).toEqual(r.map(() => true));
    expect(await stock(WS, "P1")).toBe(46);
    await expectConciliado(WS, "P1", 10, 12);
    for (let i = 0; i < qty.length; i++) expect((await orderData(WS, `OM${i}`)).status).toBe("recibida");
  });

  it("permisos: Compras y Ventas no reciben; sin sesión tampoco", async () => {
    await ordersCol(WS).doc("O1").set(order("OC-T-13", [line("P1", 6)]));
    const antes = await estado();
    for (const uid of [COMPRAS, VENTAS]) {
      await signIn(uid);
      expect(await recibir(`op-rc-perm-${uid}`, "O1", [rl(0, "P1", 6)]), uid).toMatchObject({ ok: false, code: "forbidden" });
    }
    expect((await rawPost("/api/compras/recibir", null, { operationId: "op-rc-perm-0003", orderId: "O1", lines: [rl(0, "P1", 6)] })).status).toBe(401);
    await signIn(LOGISTICA);
    await admin().collection("users").doc(WS).update({ disabledModules: ["recepciones"] });
    expect(await recibir("op-rc-perm-0004", "O1", [rl(0, "P1", 6)])).toMatchObject({ ok: false, code: "forbidden" });
    expect(await estado()).toEqual(antes);
  });

  it("permisos: otra empresa no recibe las órdenes de esta ni le suma inventario", async () => {
    await ordersCol(WS).doc("O1").set(order("OC-T-14", [line("P1", 6)]));
    const antes = await estado();
    await signIn(OTHER_WS);
    const t = await token();
    expect((await rawPost("/api/compras/recibir", t, { workspaceId: WS, operationId: "op-rc-cross-0001", orderId: "O1", lines: [rl(0, "P1", 6)] })).status).toBe(403);
    expect((await rawPost("/api/compras/recibir", t, { operationId: "op-rc-cross-0002", orderId: "O1", lines: [rl(0, "P1", 6)] })).status).toBe(404);
    await signIn(LOGISTICA);
    expect(await receivePurchaseOrder(OTHER_WS, "OX", [rl(0, "X1", 4)], "op-rc-cross-0003")).toMatchObject({ ok: false, code: "forbidden" });
    expect((await rawPost("/api/compras/recibir", await token(), { operationId: "op-rc-cross-0004", orderId: "OX", lines: [rl(0, "X1", 4)] })).status).toBe(404);
    expect(await estado()).toEqual(antes);
  });

  it("insumos: Logística no recibe órdenes de insumos (solo Administración) y no cambia nada", async () => {
    await rawCol(WS).doc("R1").set({ name: "Hilo", unit: "m", unitCost: 2, currentStock: 10, minStock: 0, supplier: "", notes: "" });
    await ordersCol(WS).doc("OI").set(order("OC-I-1", [line("R1", 5, 0, { unit: "m" })], { orderType: "insumo" }));
    const antes = await estado();
    expect(await recibir("op-rc-ins-0001", "OI", [rl(0, "R1", 5)])).toMatchObject({ ok: false, code: "forbidden" });
    expect(await estado()).toEqual(antes);
  });

  it("insumos: Administración recibe, crea el insumo nuevo y un reintento no duplica", async () => {
    await signIn(WS);
    await rawCol(WS).doc("R1").set({ name: "Hilo", unit: "m", unitCost: 2, currentStock: 10, minStock: 0, supplier: "", notes: "" });
    await ordersCol(WS).doc("OI").set(order("OC-I-2", [
      line("R1", 5, 0, { unit: "m" }),
      line("tmp-123", 3, 0, { unit: "kg", productName: "Relleno", isNewRawMaterial: true, unitCost: 9 }),
    ], { orderType: "insumo" }));
    const lines = [rl(0, "R1", 2.5, { batchCode: "L-1" }), rl(1, "tmp-123", 3)];
    expect(await recibir("op-rc-insok-0001", "OI", lines)).toEqual({ ok: true, message: "Orden marcada como parcial" });
    expect(await recibir("op-rc-insok-0001", "OI", lines)).toMatchObject({ ok: true, alreadyRegistered: true });

    expect((await rawCol(WS).doc("R1").get()).data()!.currentStock).toBe(12.5);
    const nuevo = (await rawCol(WS).doc("op-rc-insok-0001_rm1").get()).data()!;
    expect(nuevo).toMatchObject({ name: "Relleno", unit: "kg", unitCost: 9, currentStock: 3, minStock: 0, supplier: "Proveedor Ficticio" });
    const movs = (await rawMovsCol(WS).get()).docs.map((d) => ({ id: d.id, ...d.data() } as Record<string, unknown>));
    expect(movs.length).toBe(2);
    expect(movs.find((m) => m.id === "op-rc-insok-0001_m0")).toMatchObject({
      rawMaterialId: "R1", rawMaterialName: "Hilo", movementType: "compra", quantity: 2.5, reference: "OC-I-2", note: "Recepción OC OC-I-2 · Lote L-1",
    });
    const o = await orderData(WS, "OI");
    expect(o.items[1]).toMatchObject({ inventoryId: "op-rc-insok-0001_rm1", isNewRawMaterial: false, qtyReceived: 3 });
    expect((await movsCol(WS).get()).size).toBe(0); // no toca el inventario de producto terminado
    expect((await events(WS)).map((e) => e.action).sort()).toEqual(["purchase_receive", "raw_material_add", "raw_material_stock_adjust", "raw_material_stock_adjust"]);

    // el resto: el insumo recién creado ya se recibe por su id real
    expect(await recibir("op-rc-insok-0002", "OI", [rl(0, "R1", 2.5)])).toEqual({ ok: true, message: "Orden marcada como recibida" });
    expect((await rawCol(WS).doc("R1").get()).data()!.currentStock).toBe(15);
  });
});
