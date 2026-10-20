// Registro de ventas por un usuario del rol Ventas contra los emuladores de
// Firestore + Auth, con las firestore.rules REALES y las funciones reales de la
// app (registerSaleOrder / registerSale), sin mocks de Firestore.
//
// Requiere `firebase emulators:start --only firestore,auth --project
// demo-logianalytics-test` corriendo (emulador de Firestore con Java 21+).
// Ejecutar con `npm run test:integration`.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signInWithEmailAndPassword } from "firebase/auth";
import { doc, getDoc, setDoc, updateDoc, deleteDoc } from "firebase/firestore";

import { auth, db } from "@/lib/firebase";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import { registerSaleOrder, registerSale } from "@/lib/firestore/sales";

const WS = "int-ventas-ws";            // workspace (admin dueño)
const OTHER_WS = "int-ventas-other";   // otra empresa
const SELLER = "int-ventas-seller";    // rol ventas de WS
const PASSWORD = "test-password-123!";
const EMAIL = "seller@integration.test";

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
    for (const id of ["P1", "P2", "P3"]) await admin().collection("inventory").doc(ws).collection("items").doc(id).delete();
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

beforeAll(async () => {
  await getAdminAuth().createUser({ uid: SELLER, email: EMAIL, password: PASSWORD }).catch(() => {});
  await admin().collection("users").doc(WS).set({ email: "admin@integration.test", role: "admin", workspaceId: WS });
  await admin().collection("users").doc(OTHER_WS).set({ email: "other@integration.test", role: "admin", workspaceId: OTHER_WS });
  await admin().collection("users").doc(SELLER).set({ email: EMAIL, role: "ventas", workspaceId: WS, fullName: "Vendedora" });
  await signInWithEmailAndPassword(auth, EMAIL, PASSWORD);
});

afterAll(async () => {
  await reset();
  for (const uid of [WS, OTHER_WS, SELLER]) await admin().collection("users").doc(uid).delete().catch(() => {});
  await getAdminAuth().deleteUser(SELLER).catch(() => {});
});

describe("rol Ventas registra ventas (reglas reales)", () => {
  it("Ventas completa una venta autorizada de varios productos (venta normal)", async () => {
    await reset();
    const r = await registerSaleOrder(WS, order("op-ok", [
      { inventoryId: "P1", quantity: 3 }, { inventoryId: "P2", quantity: 2 },
    ]));
    expect(r.ok, r.ok ? "" : r.message).toBe(true);
    expect(await adminStock(WS, "P1")).toBe(7);
    expect(await adminStock(WS, "P2")).toBe(3);
    expect(await adminCount("sales", WS)).toBe(2);
    expect(await adminCount("inventoryMovements", WS)).toBe(2);
  });

  it("Ventas completa una venta rápida", async () => {
    await reset();
    const r = await registerSale(WS, {
      operationId: "op-quick", inventoryId: "P1", quantity: 2, unitPrice: 100,
      route: "R", zone: "", client: "Ana", saleDate: new Date("2026-10-19T12:00:00"),
    });
    expect(r.ok, r.ok ? "" : r.message).toBe(true);
    expect(await adminStock(WS, "P1")).toBe(8);
  });

  it("Ventas NO puede modificar inventario arbitrariamente ni tocar otra empresa", async () => {
    await reset();
    const denied = async (p: Promise<unknown>) => { await expect(p).rejects.toMatchObject({ code: "permission-denied" }); };
    // subir stock, bajar stock sin venta, cambiar precio/costo, borrar
    await denied(updateDoc(itemRef(WS, "P1"), { currentStock: 999 }));
    await denied(updateDoc(itemRef(WS, "P1"), { currentStock: 1 }));
    await denied(updateDoc(itemRef(WS, "P1"), { salePrice: 1 }));
    await denied(updateDoc(itemRef(WS, "P1"), { unitCost: 1 }));
    await denied(deleteDoc(itemRef(WS, "P1")));
    await denied(setDoc(itemRef(WS, "P9"), item(50)));
    // movimientos que no son venta
    await denied(setDoc(doc(db, "inventoryMovements", WS, "records", "m1"),
      { inventoryId: "P1", sku: "S", productName: "P", movementType: "adjustment", quantity: 100, reference: "x", note: "", createdAt: new Date() }));
    // otra empresa: ni leer ni vender
    await denied(getDoc(itemRef(OTHER_WS, "P3")));
    const cross = await registerSaleOrder(OTHER_WS, order("op-cross", [{ inventoryId: "P3", quantity: 1 }]));
    expect(cross.ok).toBe(false);
    expect(await adminStock(WS, "P1")).toBe(10);
    expect(await adminStock(OTHER_WS, "P3")).toBe(10);
  });

  it("reintentar la misma operación no duplica venta ni descuento", async () => {
    await reset();
    const o = order("op-retry", [{ inventoryId: "P1", quantity: 3 }]);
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
      registerSaleOrder(WS, order("op-c1", [{ inventoryId: "P2", quantity: 4 }])),
      registerSaleOrder(WS, order("op-c2", [{ inventoryId: "P2", quantity: 4 }])),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(await adminStock(WS, "P2")).toBe(1);
    expect(await adminCount("sales", WS)).toBe(1);
  });
});
