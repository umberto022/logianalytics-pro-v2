// Órdenes de compra y auditoría escritas desde el NAVEGADOR, contra los emuladores de Firestore +
// Auth con las reglas reales: las funciones REALES del cliente (createPurchaseOrder,
// updatePurchaseOrder, deletePurchaseOrder, logAudit, listAuditLog) con sesión de cada perfil.
// Sin mocks de Firestore. Todos los datos son ficticios.
//
// Requiere `firebase emulators:start --only firestore,auth --project demo-logianalytics-test`
// corriendo. Ejecutar con `npm run test:integration`.
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signInWithEmailAndPassword } from "firebase/auth";
import { Timestamp } from "firebase/firestore";

import { auth } from "@/lib/firebase";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import {
  createPurchaseOrder, deletePurchaseOrder, listPurchaseOrders, updatePurchaseOrder, MAX_ORDER_LINES,
} from "@/lib/firestore/purchases";
import { listAuditLog, logAudit } from "@/lib/firestore/auditLog";
import { AUDIT_LIMITS } from "@/lib/auditActions";
import type { PurchaseOrder, PurchaseOrderItem } from "@/types";

const WS = "int-oc-ws";               // empresa ficticia (uid de su admin)
const COMPRAS = "int-oc-compras";
const LOGISTICA = "int-oc-logistica";
const VENTAS = "int-oc-ventas";
const OTHER_WS = "int-oc-other";
const PASSWORD = "test-password-123!";
const EMAIL = {
  [WS]: "oc-admin@integration.test",
  [COMPRAS]: "oc-compras@integration.test",
  [LOGISTICA]: "oc-logistica@integration.test",
  [VENTAS]: "oc-ventas@integration.test",
  [OTHER_WS]: "oc-other@integration.test",
} as Record<string, string>;

const admin = () => getAdminDb();
const ordersCol = (ws: string) => admin().collection("purchaseOrders").doc(ws).collection("orders");
const auditCol = (ws: string) => admin().collection("auditLog").doc(ws).collection("events");
const signIn = (uid: string) => signInWithEmailAndPassword(auth, EMAIL[uid], PASSWORD);
const orderData = async (id: string) => (await ordersCol(WS).doc(id).get()).data()!;

const linea = (inventoryId: string, qtyOrdered: number, qtyReceived = 0): PurchaseOrderItem => ({
  inventoryId, sku: `SKU-${inventoryId}`, productName: `Producto ${inventoryId}`, category: "Cat",
  qtyOrdered, qtyReceived, unitCost: 10, total: qtyOrdered * 10,
});
/** Lo que arma el formulario de Compras al crear o guardar una orden. */
const formulario = (items: PurchaseOrderItem[], extra: Partial<PurchaseOrder> = {}) => ({
  supplierId: "s1", supplierName: "Proveedor Ficticio", supplierRnc: "", supplierPhone: "", supplierEmail: "",
  note: "", status: "pendiente" as const, orderType: "producto" as const, items,
  subtotal: 80, tax: 14.4, total: 94.4, expectedDate: Timestamp.fromDate(new Date("2026-12-15")),
  ...extra,
});

/** logAudit se lanza sin esperar (`void`): espera a que el evento aparezca. */
async function esperarEventos(n: number) {
  for (let i = 0; i < 50; i++) {
    const snap = await auditCol(WS).get();
    if (snap.size >= n) return snap.docs.map((d) => d.data());
    await new Promise((r) => setTimeout(r, 100));
  }
  return (await auditCol(WS).get()).docs.map((d) => d.data());
}

beforeAll(async () => {
  for (const uid of Object.keys(EMAIL)) {
    await getAdminAuth().createUser({ uid, email: EMAIL[uid], password: PASSWORD }).catch(() => {});
  }
  await admin().collection("users").doc(WS).set({ email: EMAIL[WS], role: "admin", workspaceId: WS });
  await admin().collection("users").doc(COMPRAS).set({ email: EMAIL[COMPRAS], role: "compras", workspaceId: WS });
  await admin().collection("users").doc(LOGISTICA).set({ email: EMAIL[LOGISTICA], role: "logistica", workspaceId: WS });
  await admin().collection("users").doc(VENTAS).set({ email: EMAIL[VENTAS], role: "ventas", workspaceId: WS });
  await admin().collection("users").doc(OTHER_WS).set({ email: EMAIL[OTHER_WS], role: "admin", workspaceId: OTHER_WS });
});

beforeEach(async () => {
  for (const col of [ordersCol(WS), auditCol(WS)]) {
    const snap = await col.get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
});

describe("órdenes de compra desde el navegador", () => {
  it("Compras crea una orden, edita sus datos y sus líneas, y la cancela", async () => {
    await signIn(COMPRAS);
    const creada = await createPurchaseOrder(WS, formulario([linea("p1", 5), linea("p2", 3)]));
    expect(creada).toMatchObject({ ok: true });
    const id = creada.id!;
    expect(await orderData(id)).toMatchObject({ status: "pendiente", supplierName: "Proveedor Ficticio", total: 94.4 });
    expect((await orderData(id)).orderNumber).toMatch(/^OC-\d{6}-\d{4}$/);

    // El formulario de edición envía siempre todos los campos.
    const editada = await updatePurchaseOrder(WS, id, formulario(
      [linea("p1", 8), linea("p3", 1)],
      { supplierName: "Otro Proveedor", note: "Entregar en almacén", subtotal: 90, tax: 16.2, total: 106.2 },
    ));
    expect(editada).toEqual({ ok: true, message: "Orden actualizada" });
    const despues = await orderData(id);
    expect(despues).toMatchObject({ status: "pendiente", supplierName: "Otro Proveedor", note: "Entregar en almacén", total: 106.2 });
    expect(despues.items.map((i: PurchaseOrderItem) => [i.inventoryId, i.qtyOrdered, i.qtyReceived])).toEqual([["p1", 8, 0], ["p3", 1, 0]]);

    expect((await listPurchaseOrders(WS)).map((o) => o.id)).toEqual([id]);

    expect(await updatePurchaseOrder(WS, id, { status: "cancelada" })).toMatchObject({ ok: true });
    expect((await orderData(id)).status).toBe("cancelada");

    // Solo Administración elimina.
    expect(await deletePurchaseOrder(WS, id)).toMatchObject({ ok: false });
    await signIn(WS);
    expect(await deletePurchaseOrder(WS, id)).toMatchObject({ ok: true });
    expect((await ordersCol(WS).doc(id).get()).exists).toBe(false);
  });

  it("Administración crea una orden de insumos con un insumo nuevo; Compras no", async () => {
    const insumo = formulario(
      [{ ...linea("new_1", 2), sku: "", category: "", unit: "kg", isNewRawMaterial: true }],
      { orderType: "insumo" },
    );
    await signIn(COMPRAS);
    expect(await createPurchaseOrder(WS, insumo)).toMatchObject({ ok: false });
    await signIn(WS);
    expect(await createPurchaseOrder(WS, insumo)).toMatchObject({ ok: true });
  });

  it("una orden admite hasta el máximo de líneas", async () => {
    await signIn(COMPRAS);
    const lineas = (n: number) => Array.from({ length: n }, (_, i) => linea(`p${i}`, 1));
    expect(await createPurchaseOrder(WS, formulario(lineas(MAX_ORDER_LINES)))).toMatchObject({ ok: true });
    expect(await createPurchaseOrder(WS, formulario(lineas(MAX_ORDER_LINES + 1)))).toMatchObject({ ok: false });
  });

  it("la recepción no entra por estas funciones: ni el estado, ni las cantidades recibidas", async () => {
    await signIn(WS);
    const { id } = await createPurchaseOrder(WS, formulario([linea("p1", 5)]));
    const antes = await orderData(id!);
    for (const cambio of [
      { status: "recibida" as const },
      { status: "parcial" as const },
      { items: [linea("p1", 5, 5)] },
      { status: "recibida" as const, items: [linea("p1", 5, 5)], receivedDate: Timestamp.now() },
    ]) {
      expect(await updatePurchaseOrder(WS, id!, cambio)).toMatchObject({ ok: false });
    }
    expect(await createPurchaseOrder(WS, formulario([linea("p1", 5, 5)], { status: "recibida" }))).toMatchObject({ ok: false });
    expect(await createPurchaseOrder(WS, formulario([linea("p1", 5, 1)]))).toMatchObject({ ok: false });
    const despues = await orderData(id!);
    expect({ status: despues.status, items: despues.items }).toEqual({ status: antes.status, items: antes.items });

    // Una orden que el servidor ya recibió en parte queda cerrada a la edición desde el navegador.
    await ordersCol(WS).doc("parcial").set({
      ...formulario([linea("p1", 5, 2)]), status: "parcial", orderNumber: "OC-PARCIAL", expectedDate: new Date(), createdAt: new Date(), updatedAt: new Date(),
      receivedDate: new Date(), receiptOperations: { "op-1": { hash: "h", status: "parcial", at: new Date(), by: LOGISTICA } },
    });
    for (const cambio of [{ items: [linea("p1", 5, 5)] }, { status: "recibida" as const }, { note: "x" }]) {
      expect(await updatePurchaseOrder(WS, "parcial", cambio)).toMatchObject({ ok: false });
    }
  });

  it("Ventas y otra empresa no crean ni editan órdenes", async () => {
    await ordersCol(WS).doc("o1").set({
      ...formulario([linea("p1", 5)]), orderNumber: "OC-1", expectedDate: new Date(), createdAt: new Date(), updatedAt: new Date(),
    });
    for (const uid of [VENTAS, OTHER_WS]) {
      await signIn(uid);
      expect(await createPurchaseOrder(WS, formulario([linea("p1", 5)]))).toMatchObject({ ok: false });
      expect(await updatePurchaseOrder(WS, "o1", { note: "x" })).toMatchObject({ ok: false });
      expect(await deletePurchaseOrder(WS, "o1")).toMatchObject({ ok: false });
    }
    expect((await ordersCol(WS).get()).size).toBe(1);
  });
});

describe("auditoría desde el navegador", () => {
  it("crear una orden deja su evento con el usuario que la creó y la fecha del servidor", async () => {
    await signIn(COMPRAS);
    const inicio = Date.now();
    const { id } = await createPurchaseOrder(WS, formulario([linea("p1", 5), linea("p2", 3)]));
    const [ev] = await esperarEventos(1);
    expect(ev).toMatchObject({
      action: "purchase_create", entityId: id, entityName: "Proveedor Ficticio",
      detail: "2 productos · Total: 94.4", actorUid: COMPRAS,
    });
    expect(Object.keys(ev).sort()).toEqual(["action", "actorUid", "createdAt", "detail", "entityId", "entityName"]);
    expect(Math.abs(ev.createdAt.toMillis() - inicio)).toBeLessThan(60_000);
  });

  it("logAudit: registra las acciones del navegador, recorta textos largos y no registra las reservadas al servidor", async () => {
    await signIn(WS);
    await logAudit(WS, "inventory_update", "p1", "n".repeat(AUDIT_LIMITS.entityName + 50), "d".repeat(AUDIT_LIMITS.detail + 50));
    await logAudit(WS, "raw_material_stock_adjust", "rm1", "Insumo", "+2 → 5 kg.");
    // Acciones que solo escribe el servidor: logAudit no falla (nunca rompe el flujo), pero no se guardan.
    await logAudit(WS, "stock_adjust", "p1", "Producto", "purchase: +5 → 15 uds.");
    await logAudit(WS, "purchase_receive", "o1", "Proveedor", "Estado: recibida");
    await logAudit(WS, "sale_register", "v1", "Venta", "1 uds.");
    await logAudit(WS, "sales_policy_update", "politica", "Política", "cambio");
    const eventos = (await auditCol(WS).get()).docs.map((d) => d.data());
    expect(eventos.map((e) => e.action).sort()).toEqual(["inventory_update", "raw_material_stock_adjust"]);
    const largo = eventos.find((e) => e.action === "inventory_update")!;
    expect(largo.entityName).toHaveLength(AUDIT_LIMITS.entityName);
    expect(largo.detail).toHaveLength(AUDIT_LIMITS.detail);
    expect(eventos.every((e) => e.actorUid === WS)).toBe(true);

    // Un rol que no hace esa operación tampoco la registra.
    await signIn(VENTAS);
    await logAudit(WS, "inventory_update", "p1", "Producto", "Datos actualizados");
    await logAudit(WS, "customer_add", "c1", "Ana", "Sin RNC");
    const acciones = (await auditCol(WS).get()).docs.map((d) => d.data()).filter((e) => e.actorUid === VENTAS).map((e) => e.action);
    expect(acciones).toEqual(["customer_add"]);
  });

  it("Administración sigue viendo en la lista los eventos nuevos, los del servidor y los antiguos sin actor", async () => {
    const hace = (min: number) => new Date(Date.now() - min * 60_000);
    await auditCol(WS).doc("antiguo").set({
      action: "inventory_add", entityId: "p1", entityName: "Producto antiguo", detail: "Stock inicial: 10", createdAt: hace(30),
    });
    await auditCol(WS).doc("recepcion_op-1").set({
      action: "purchase_receive", entityId: "o1", entityName: "Proveedor", detail: "Estado: recibida · 1 productos recibidos",
      actorUid: LOGISTICA, actorName: "Logística Ficticia", actorRole: "logistica", createdAt: hace(20),
    });
    await signIn(WS);
    await logAudit(WS, "supplier_add", "s9", "Proveedor nuevo", "Sin RNC");
    const lista = await listAuditLog(WS);
    expect(lista.map((e) => [e.action, e.entityName, e.actorUid])).toEqual([
      ["supplier_add", "Proveedor nuevo", WS],
      ["purchase_receive", "Proveedor", LOGISTICA],
      ["inventory_add", "Producto antiguo", undefined],
    ]);

    // Los demás perfiles no leen el registro (la función devuelve lista vacía).
    await signIn(COMPRAS);
    expect(await listAuditLog(WS)).toEqual([]);
  });
});
