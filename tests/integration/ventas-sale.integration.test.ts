// Registro de ventas por un usuario del rol Ventas contra los emuladores de Firestore + Auth:
// las funciones REALES del cliente (registerSaleOrder / registerSale) llaman a la ruta REAL
// /api/ventas/registrar (Admin SDK) —aquí `fetch` se redirige al handler de la ruta— y las
// firestore.rules REALES protegen el acceso directo. Sin mocks de Firestore.
//
// Requiere `firebase emulators:start --only firestore,auth --project
// demo-logianalytics-test` corriendo (emulador de Firestore con Java 21+).
// Ejecutar con `npm run test:integration`.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { signInWithEmailAndPassword } from "firebase/auth";
import { doc, getDoc, setDoc, updateDoc, deleteDoc } from "firebase/firestore";

import { auth, db } from "@/lib/firebase";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import { registerSaleOrder, registerSale } from "@/lib/firestore/sales";
import { POST } from "@/app/api/ventas/registrar/route";

const WS = "int-ventas-ws";            // workspace (admin dueño)
const OTHER_WS = "int-ventas-other";   // otra empresa
const SELLER = "int-ventas-seller";    // rol ventas de WS
const LOGISTICA = "int-ventas-logistica";
const PASSWORD = "test-password-123!";
const SELLER_EMAIL = "seller@integration.test";
const LOGISTICA_EMAIL = "logistica@integration.test";

const item = (stock: number) => ({
  sku: "SKU", name: "Producto", category: "x", unitCost: 40, salePrice: 100, currentStock: stock,
  minStock: 1, createdAt: new Date(), updatedAt: new Date(),
});
const itemRef = (ws: string, id: string) => doc(db, "inventory", ws, "items", id);
const admin = () => getAdminDb();
const adminStock = async (ws: string, id: string) =>
  (await admin().collection("inventory").doc(ws).collection("items").doc(id).get()).data()!.currentStock as number;
const adminCount = async (col: string, ws: string) =>
  (await admin().collection(col).doc(ws).collection("records").get()).size;

async function reset() {
  for (const ws of [WS, OTHER_WS]) {
    for (const col of ["sales", "inventoryMovements"]) {
      const snap = await admin().collection(col).doc(ws).collection("records").get();
      await Promise.all(snap.docs.map((d) => d.ref.delete()));
    }
    const items = await admin().collection("inventory").doc(ws).collection("items").get();
    await Promise.all(items.docs.map((d) => d.ref.delete()));
  }
  await admin().collection("inventory").doc(WS).collection("items").doc("P1").set(item(10));
  await admin().collection("inventory").doc(WS).collection("items").doc("P2").set(item(5));
  await admin().collection("inventory").doc(OTHER_WS).collection("items").doc("P3").set(item(10));
}

function order(operationId: string, items: Array<{ inventoryId: string; quantity: number }>) {
  return {
    operationId,
    items: items.map((i) => ({ ...i, unitPrice: 100 })),
    route: "R1", zone: "Z1", client: "Ana",
    saleDate: new Date("2026-10-19T12:00:00"),
    paymentStatus: "pagado" as const,
  };
}

// Redirige el fetch del cliente al handler real de la ruta (mismo contrato HTTP).
async function routeFetch(input: RequestInfo | URL, init?: RequestInit) {
  const req = new NextRequest(new URL(String(input), "http://localhost"), init as ConstructorParameters<typeof NextRequest>[1]);
  return POST(req);
}

async function rawPost(token: string | null, body: unknown) {
  const res = await routeFetch("/api/ventas/registrar", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

beforeAll(async () => {
  vi.stubGlobal("fetch", routeFetch);
  for (const [uid, email] of [[SELLER, SELLER_EMAIL], [LOGISTICA, LOGISTICA_EMAIL]]) {
    await getAdminAuth().createUser({ uid, email, password: PASSWORD }).catch(() => {});
  }
  await admin().collection("users").doc(WS).set({ email: "admin@integration.test", role: "admin", workspaceId: WS });
  await admin().collection("users").doc(OTHER_WS).set({ email: "other@integration.test", role: "admin", workspaceId: OTHER_WS });
  await admin().collection("users").doc(SELLER).set({ email: SELLER_EMAIL, role: "ventas", workspaceId: WS, fullName: "Vendedora" });
  await admin().collection("users").doc(LOGISTICA).set({ email: LOGISTICA_EMAIL, role: "logistica", workspaceId: WS });
  await signInWithEmailAndPassword(auth, SELLER_EMAIL, PASSWORD);
});

afterAll(async () => {
  await reset();
  for (const uid of [WS, OTHER_WS, SELLER, LOGISTICA]) await admin().collection("users").doc(uid).delete().catch(() => {});
  for (const uid of [SELLER, LOGISTICA]) await getAdminAuth().deleteUser(uid).catch(() => {});
  vi.unstubAllGlobals();
});

describe("rol Ventas registra ventas vía servidor", () => {
  it("Ventas completa una venta normal de varios productos y una venta rápida", async () => {
    await reset();
    const r = await registerSaleOrder(WS, order("op-ok-0001", [
      { inventoryId: "P1", quantity: 3 }, { inventoryId: "P2", quantity: 2 },
    ]));
    expect(r.ok, r.ok ? "" : r.message).toBe(true);
    expect(await adminStock(WS, "P1")).toBe(7);
    expect(await adminStock(WS, "P2")).toBe(3);
    expect(await adminCount("sales", WS)).toBe(2);
    expect(await adminCount("inventoryMovements", WS)).toBe(2);

    const q = await registerSale(WS, {
      operationId: "op-quick-0001", inventoryId: "P1", quantity: 2, unitPrice: 100,
      route: "R", zone: "", client: "Ana", saleDate: new Date("2026-10-19T12:00:00"),
    });
    expect(q.ok, q.ok ? "" : q.message).toBe(true);
    expect(await adminStock(WS, "P1")).toBe(5);
  });

  it("un carrito grande no depende de ningún tope de reglas (12 productos distintos)", async () => {
    await reset();
    const ids = Array.from({ length: 12 }, (_, i) => `BIG${i}`);
    await Promise.all(ids.map((id) => admin().collection("inventory").doc(WS).collection("items").doc(id).set(item(10))));
    const r = await registerSaleOrder(WS, order("op-big-0001", ids.map((inventoryId) => ({ inventoryId, quantity: 1 }))));
    expect(r.ok, r.ok ? "" : r.message).toBe(true);
    expect(await adminCount("sales", WS)).toBe(12);
    expect(await adminStock(WS, "BIG11")).toBe(9);
  });

  it("Ventas NO escribe inventario, movimientos ni ventas directamente, ni toca otra empresa", async () => {
    await reset();
    await registerSaleOrder(WS, order("op-seed-0001", [{ inventoryId: "P1", quantity: 1 }]));
    const denied = async (p: Promise<unknown>) => { await expect(p).rejects.toMatchObject({ code: "permission-denied" }); };
    await denied(updateDoc(itemRef(WS, "P1"), { currentStock: 999 }));
    await denied(updateDoc(itemRef(WS, "P1"), { currentStock: 1 }));
    await denied(updateDoc(itemRef(WS, "P1"), { salePrice: 1 }));
    await denied(deleteDoc(itemRef(WS, "P1")));
    await denied(setDoc(itemRef(WS, "P9"), item(50)));
    await denied(setDoc(doc(db, "inventoryMovements", WS, "records", "m1"),
      { inventoryId: "P1", sku: "S", productName: "P", movementType: "sale", quantity: -1, reference: "x", note: "", createdAt: new Date() }));
    await denied(setDoc(doc(db, "sales", WS, "records", "fake"), { inventoryId: "P1", quantity: 1 }));
    await denied(updateDoc(doc(db, "sales", WS, "records", "op-seed-0001_0"), { quantity: 99 }));
    await denied(deleteDoc(doc(db, "sales", WS, "records", "op-seed-0001_0")));
    // sí puede cambiar el estado de pago de una venta existente
    await expect(updateDoc(doc(db, "sales", WS, "records", "op-seed-0001_0"), { paymentStatus: "pendiente", updatedAt: new Date() })).resolves.toBeUndefined();
    // otra empresa: ni leer ni vender
    await denied(getDoc(itemRef(OTHER_WS, "P3")));
    const cross = await registerSaleOrder(OTHER_WS, order("op-cross-0001", [{ inventoryId: "P3", quantity: 1 }]));
    expect(cross.ok).toBe(false);
    if (!cross.ok) expect(cross.code).toBe("forbidden");
    expect(await adminStock(WS, "P1")).toBe(9);
    expect(await adminStock(OTHER_WS, "P3")).toBe(10);
  });

  it("la ruta exige sesión y un rol que pueda vender", async () => {
    await reset();
    const body = { kind: "order", ...order("op-auth-0001", [{ inventoryId: "P1", quantity: 1 }]), saleDate: new Date().toISOString() };
    expect((await rawPost(null, body)).status).toBe(401);
    expect((await rawPost("token-falso", body)).status).toBe(401);
    await signInWithEmailAndPassword(auth, LOGISTICA_EMAIL, PASSWORD);
    const logisticaToken = await auth.currentUser!.getIdToken();
    await signInWithEmailAndPassword(auth, SELLER_EMAIL, PASSWORD);
    expect((await rawPost(logisticaToken, body)).status).toBe(403);
    expect(await adminStock(WS, "P1")).toBe(10);
  });

  it("reintentar la misma operación no duplica venta ni descuento", async () => {
    await reset();
    const o = order("op-retry-0001", [{ inventoryId: "P1", quantity: 3 }]);
    const a = await registerSaleOrder(WS, o);
    const b = await registerSaleOrder(WS, o);
    const c = await Promise.all([registerSaleOrder(WS, o), registerSaleOrder(WS, o)]);
    expect(a.ok && !a.alreadyRegistered).toBe(true);
    expect(b.ok && b.alreadyRegistered).toBe(true);
    expect(c.every((x) => x.ok)).toBe(true);
    expect(await adminStock(WS, "P1")).toBe(7);
    expect(await adminCount("sales", WS)).toBe(1);
    expect(await adminCount("inventoryMovements", WS)).toBe(1);
  });

  it("dos operaciones que compiten por el stock no venden más de lo disponible", async () => {
    await reset(); // P2 tiene 5
    const results = await Promise.all([
      registerSaleOrder(WS, order("op-comp-0001", [{ inventoryId: "P2", quantity: 4 }])),
      registerSaleOrder(WS, order("op-comp-0002", [{ inventoryId: "P2", quantity: 4 }])),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const failed = results.find((r) => !r.ok)!;
    if (!failed.ok) expect(failed.code).toBe("insufficient_stock");
    expect(await adminStock(WS, "P2")).toBe(1);
    expect(await adminCount("sales", WS)).toBe(1);
  });

  it("stock insuficiente en una línea rechaza toda la venta sin escrituras parciales", async () => {
    await reset();
    const r = await registerSaleOrder(WS, order("op-part-0001", [
      { inventoryId: "P1", quantity: 2 }, { inventoryId: "P2", quantity: 9 },
    ]));
    expect(r.ok).toBe(false);
    expect(await adminStock(WS, "P1")).toBe(10);
    expect(await adminStock(WS, "P2")).toBe(5);
    expect(await adminCount("sales", WS)).toBe(0);
    expect(await adminCount("inventoryMovements", WS)).toBe(0);
  });

  it("reusar la misma operación con otros datos no registra nada y avisa", async () => {
    await reset();
    await registerSaleOrder(WS, order("op-mism-0001", [{ inventoryId: "P1", quantity: 1 }]));
    const r = await registerSaleOrder(WS, order("op-mism-0001", [{ inventoryId: "P1", quantity: 2 }]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("operation_mismatch");
    expect(await adminStock(WS, "P1")).toBe(9);
  });
});
