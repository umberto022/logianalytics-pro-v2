// Pruebas de firestore.rules: quién lee los documentos que contienen costo y ganancia.
// Emulador de Firestore en el host/puerto de FIRESTORE_EMULATOR_HOST (127.0.0.1:8080 si no está
// definida). Ejecutar con `npm run test:rules`.
//
// Comprueba que:
// 1. Los documentos completos de inventario (con costo) solo los leen los roles que ven el costo,
//    y los de ventas (con costo y ganancia) solo los que ven la ganancia. La lista de roles de
//    las reglas debe coincidir con la matriz de src/lib/costVisibility.ts.
// 2. Lo que cada rol ya hacía y debe seguir haciendo, sigue funcionando.
// 3. Otra empresa y un visitante sin sesión no leen nada.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import {
  initializeTestEnvironment, assertSucceeds, assertFails, type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, addDoc, collection, query, where, orderBy, limit,
  onSnapshot, serverTimestamp, Timestamp,
} from "firebase/firestore";
import { canSeeCost, canSeeProfit } from "@/lib/costVisibility";
import type { Department } from "@/types";

const PROJECT_ID = "demo-logianalytics-test";
const [EMULATOR_HOST, EMULATOR_PORT] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");
let testEnv: RulesTestEnvironment;

const WS = "costoAdminA";
const USERS: Record<Department, string> = {
  admin: WS, ventas: "costoVentasA", logistica: "costoLogisticaA", compras: "costoComprasA",
};
const ROLES = Object.keys(USERS) as Department[];
const as = (role: Department) => testEnv.authenticatedContext(USERS[role]).firestore();

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: { rules: readFileSync("firestore.rules", "utf8"), host: EMULATOR_HOST, port: Number(EMULATOR_PORT) },
  });
});

afterAll(async () => {
  await testEnv.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    const db = ctx.firestore();
    const now = Timestamp.now();
    for (const role of ROLES) {
      await setDoc(doc(db, "users", USERS[role]), { email: `${role}@costos.test`, role, workspaceId: WS, createdAt: now });
    }
    await setDoc(doc(db, "users", "costoAdminB"), { email: "b@costos.test", role: "admin", workspaceId: "costoAdminB", createdAt: now });

    await setDoc(doc(db, "inventory", WS, "items", "item1"), {
      sku: "SKU-1", name: "Producto 1", category: "Cat", color: "", supplier: "",
      currentStock: 10, minStock: 1, maxStock: 100, unitCost: 100, salePrice: 200,
      leadTimeDays: 7, updatedAt: now, priceHistory: [{ date: now, unitCost: 90, salePrice: 190 }],
    });
    await setDoc(doc(db, "sales", WS, "records", "sale1"), {
      inventoryId: "item1", sku: "SKU-1", productName: "Producto 1", category: "Cat",
      quantity: 2, unitPrice: 200, unitCost: 100, route: "R", zone: "", client: "Ana",
      paymentStatus: "pendiente", saleDate: now, totalRevenue: 400, totalCost: 200, profit: 200,
    });
    await setDoc(doc(db, "inventoryMovements", WS, "records", "mov1"), {
      inventoryId: "item1", sku: "SKU-1", productName: "Producto 1", movementType: "production",
      quantity: 5, reference: "", note: "Producción propia", createdAt: now,
    });
    await setDoc(doc(db, "customers", WS, "records", "c1"), { name: "Ana", createdAt: now, updatedAt: now });
    await setDoc(doc(db, "users", WS, "suppliers", "s1"), { name: "Proveedor 1" });
    await setDoc(doc(db, "caja", WS, "sessions", "caja1"), { date: "2026-11-27", status: "open", initialCash: 0, openedAt: now });
    await setDoc(doc(db, "purchaseOrders", WS, "orders", "oc1"), { orderNumber: "OC-1", status: "pendiente", total: 100 });
  });
});

const itemRef = (role: Department) => doc(as(role), "inventory", WS, "items", "item1");
const saleRef = (role: Department) => doc(as(role), "sales", WS, "records", "sale1");

describe("documentos con costo: lectura directa según el rol", () => {
  it.each(ROLES)("inventario completo: '%s' lo lee solo si la matriz le deja ver el costo", async (role) => {
    const check = canSeeCost(role) ? assertSucceeds : assertFails;
    await check(getDoc(itemRef(role)));
    await check(getDocs(collection(as(role), "inventory", WS, "items")));
  });

  it.each(ROLES)("ventas completas: '%s' las lee solo si la matriz le deja ver la ganancia", async (role) => {
    const check = canSeeProfit(role) ? assertSucceeds : assertFails;
    await check(getDoc(saleRef(role)));
    await check(getDocs(query(
      collection(as(role), "sales", WS, "records"),
      where("saleDate", ">=", Timestamp.fromMillis(0)), orderBy("saleDate", "desc"), limit(1000),
    )));
  });

  it("Ventas ya no lee inventario, ventas ni movimientos directamente (ni documento, ni lista, ni consulta)", async () => {
    const db = as("ventas");
    await assertFails(getDoc(doc(db, "inventory", WS, "items", "item1")));
    await assertFails(getDocs(collection(db, "inventory", WS, "items")));
    await assertFails(getDocs(query(collection(db, "inventory", WS, "items"), where("sku", "==", "SKU-1"))));
    await assertFails(getDoc(doc(db, "sales", WS, "records", "sale1")));
    await assertFails(getDocs(collection(db, "sales", WS, "records")));
    await assertFails(getDocs(query(collection(db, "sales", WS, "records"), where("client", "==", "Ana"))));
    await assertFails(getDoc(doc(db, "inventoryMovements", WS, "records", "mov1")));
    await assertFails(getDocs(collection(db, "inventoryMovements", WS, "records")));
  });

  it("Ventas tampoco puede abrir un listener en tiempo real sobre el inventario", async () => {
    const db = as("ventas");
    const code = await new Promise<string>((resolve) => {
      const unsub = onSnapshot(collection(db, "inventory", WS, "items"),
        () => { unsub(); resolve("leido"); },
        (e) => resolve(e.code));
    });
    expect(code).toBe("permission-denied");
  });

  it("Administración lee inventario, ventas y movimientos", async () => {
    const db = as("admin");
    const item = await assertSucceeds(getDoc(doc(db, "inventory", WS, "items", "item1")));
    expect(item.data()?.unitCost).toBe(100);
    const sale = await assertSucceeds(getDoc(doc(db, "sales", WS, "records", "sale1")));
    expect(sale.data()?.profit).toBe(200);
    await assertSucceeds(getDocs(collection(db, "inventoryMovements", WS, "records")));
  });

  it("Logística y Compras no leen las ventas (sin cambios)", async () => {
    await assertFails(getDoc(saleRef("logistica")));
    await assertFails(getDoc(saleRef("compras")));
  });
});

describe("lo que cada rol ya hacía sigue funcionando", () => {
  it("Ventas cambia el estado de pago de una venta existente sin poder leerla", async () => {
    await assertSucceeds(updateDoc(saleRef("ventas"), { paymentStatus: "pagado", updatedAt: Timestamp.now() }));
  });

  it("Ventas no reescribe importes ni costo de una venta, no crea ni borra ventas", async () => {
    await assertFails(updateDoc(saleRef("ventas"), { profit: 1 }));
    await assertFails(updateDoc(saleRef("ventas"), { unitCost: 1, paymentStatus: "pagado" }));
    await assertFails(setDoc(doc(as("ventas"), "sales", WS, "records", "nueva"), { quantity: 1 }));
    await assertFails(deleteDoc(saleRef("ventas")));
  });

  it("Ventas no escribe inventario ni movimientos (sin cambios)", async () => {
    await assertFails(updateDoc(itemRef("ventas"), { currentStock: 9 }));
    await assertFails(setDoc(doc(as("ventas"), "inventory", WS, "items", "nuevo"), { name: "x" }));
    await assertFails(addDoc(collection(as("ventas"), "inventoryMovements", WS, "records"), { quantity: 1 }));
  });

  it("Ventas sigue leyendo y editando clientes, y leyendo proveedores y su caja", async () => {
    const db = as("ventas");
    await assertSucceeds(getDocs(query(collection(db, "customers", WS, "records"), orderBy("name", "asc"))));
    await assertSucceeds(addDoc(collection(db, "customers", WS, "records"), { name: "Luis" }));
    await assertSucceeds(updateDoc(doc(db, "customers", WS, "records", "c1"), { name: "Ana María" }));
    await assertSucceeds(getDocs(collection(db, "users", WS, "suppliers")));
    await assertSucceeds(getDocs(collection(db, "caja", WS, "sessions")));
    await assertSucceeds(updateDoc(doc(db, "caja", WS, "sessions", "caja1"), { status: "closed" }));
  });

  it("Ventas sigue registrando su actividad en la auditoría (solo crear)", async () => {
    await assertSucceeds(addDoc(collection(as("ventas"), "auditLog", WS, "events"), {
      action: "customer_add", entityId: "c1", entityName: "Ana", detail: "Sin RNC",
      actorUid: USERS.ventas, createdAt: serverTimestamp(),
    }));
    await assertFails(getDocs(collection(as("ventas"), "auditLog", WS, "events")));
  });

  it("Administración conserva control total de inventario y ventas", async () => {
    const db = as("admin");
    await assertSucceeds(updateDoc(doc(db, "inventory", WS, "items", "item1"), { unitCost: 120 }));
    await assertSucceeds(setDoc(doc(db, "sales", WS, "records", "sale2"), { quantity: 1, saleDate: Timestamp.now() }));
    await assertSucceeds(updateDoc(doc(db, "sales", WS, "records", "sale1"), { quantity: 3 }));
    await assertSucceeds(deleteDoc(doc(db, "sales", WS, "records", "sale2")));
    await assertSucceeds(deleteDoc(doc(db, "inventory", WS, "items", "item1")));
  });

  it("Logística sigue leyendo y editando inventario y movimientos, y leyendo órdenes", async () => {
    const db = as("logistica");
    await assertSucceeds(getDoc(doc(db, "inventory", WS, "items", "item1")));
    await assertSucceeds(updateDoc(doc(db, "inventory", WS, "items", "item1"), { currentStock: 15 }));
    await assertSucceeds(setDoc(doc(db, "inventory", WS, "items", "item2"), { name: "Nuevo", unitCost: 5 }));
    await assertSucceeds(getDocs(collection(db, "inventoryMovements", WS, "records")));
    await assertSucceeds(addDoc(collection(db, "inventoryMovements", WS, "records"), { quantity: 5 }));
    await assertSucceeds(getDoc(doc(db, "purchaseOrders", WS, "orders", "oc1")));
    // La recepción la escribe el servidor (/api/compras/recibir): desde el navegador ya no se marca.
    await assertFails(updateDoc(doc(db, "purchaseOrders", WS, "orders", "oc1"), { status: "recibida" }));
    await assertFails(deleteDoc(doc(db, "inventory", WS, "items", "item1")));
  });

  it("Compras sigue leyendo inventario y gestionando órdenes; no escribe inventario ni lee movimientos", async () => {
    const db = as("compras");
    await assertSucceeds(getDocs(collection(db, "inventory", WS, "items")));
    await assertSucceeds(getDocs(collection(db, "purchaseOrders", WS, "orders")));
    await assertSucceeds(setDoc(doc(db, "purchaseOrders", WS, "orders", "oc2"), {
      orderNumber: "OC-2", status: "pendiente", supplierName: "Proveedor 1", total: 100,
      items: [{ inventoryId: "item1", productName: "Producto 1", qtyOrdered: 1, qtyReceived: 0, unitCost: 100, total: 100 }],
    }));
    await assertSucceeds(updateDoc(doc(db, "purchaseOrders", WS, "orders", "oc1"), { note: "Entregar en almacén" }));
    await assertFails(updateDoc(doc(db, "inventory", WS, "items", "item1"), { currentStock: 1 }));
    await assertFails(getDocs(collection(db, "inventoryMovements", WS, "records")));
  });
});

describe("aislamiento", () => {
  it("la Administración de otra empresa no lee inventario, ventas ni movimientos", async () => {
    const db = testEnv.authenticatedContext("costoAdminB").firestore();
    await assertFails(getDoc(doc(db, "inventory", WS, "items", "item1")));
    await assertFails(getDocs(collection(db, "sales", WS, "records")));
    await assertFails(getDocs(collection(db, "inventoryMovements", WS, "records")));
  });

  it("sin sesión no se lee nada", async () => {
    const db = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(db, "inventory", WS, "items", "item1")));
    await assertFails(getDoc(doc(db, "sales", WS, "records", "sale1")));
  });

  it("con la empresa suspendida, Administración tampoco lee", async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await updateDoc(doc(ctx.firestore(), "users", WS), { workspaceStatus: "suspended" });
    });
    await assertFails(getDoc(itemRef("admin")));
    await assertFails(getDoc(saleRef("admin")));
  });
});
