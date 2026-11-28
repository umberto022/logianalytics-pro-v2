// Pruebas de firestore.rules: órdenes de compra (la recepción solo la escribe el servidor) y
// registro de auditoría (el navegador no crea eventos de operaciones del servidor ni a nombre de
// otro usuario). Emulador de Firestore en FIRESTORE_EMULATOR_HOST (127.0.0.1:8080 si no está
// definida). Ejecutar con `npm run test:rules`. Todos los datos son ficticios.
//
// Para cada perfil (Administración, Compras, Logística, Ventas) y un usuario de OTRA empresa:
// 1. Ningún cambio de recepción entra desde el navegador (estado parcial/recibida, cantidades
//    recibidas, marcas de operación, fecha de recepción, orden que nace recibida).
// 2. Lo que cada perfil ya hacía con las órdenes sigue funcionando.
// 3. Ninguna acción reservada al servidor se puede registrar en auditoría; las del navegador sí,
//    solo a nombre propio y por los roles que pueden hacer la operación.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import {
  initializeTestEnvironment, assertSucceeds, assertFails, type RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {
  doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, addDoc, collection, deleteField, serverTimestamp,
  Timestamp,
} from "firebase/firestore";
import {
  AUDIT_LIMITS, CLIENT_AUDIT_ACTIONS, CLIENT_AUDIT_ACTIONS_BY_ROLES, SERVER_ONLY_AUDIT_ACTIONS,
} from "@/lib/auditActions";
import type { Department } from "@/types";

const PROJECT_ID = "demo-logianalytics-test";
const [EMULATOR_HOST, EMULATOR_PORT] = (process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8080").split(":");
let testEnv: RulesTestEnvironment;

const WS = "recAdminA";
const OTRA = "recAdminB";
const USERS: Record<Department, string> = {
  admin: WS, ventas: "recVentasA", logistica: "recLogisticaA", compras: "recComprasA",
};
type Actor = Department | "otraEmpresa";
const ACTORES: Actor[] = ["admin", "compras", "logistica", "ventas", "otraEmpresa"];
/** Roles que gestionan órdenes desde el navegador según las reglas. */
const GESTORES: Actor[] = ["admin", "compras", "logistica"];
const uidOf = (a: Actor) => (a === "otraEmpresa" ? OTRA : USERS[a]);
const as = (a: Actor) => testEnv.authenticatedContext(uidOf(a)).firestore();
const orderRef = (a: Actor, id: string) => doc(as(a), "purchaseOrders", WS, "orders", id);
const ordersCol = (a: Actor) => collection(as(a), "purchaseOrders", WS, "orders");
const auditCol = (a: Actor) => collection(as(a), "auditLog", WS, "events");

const linea = (inventoryId: string, qtyOrdered: number, qtyReceived = 0) => ({
  inventoryId, _inventoryId: inventoryId, sku: `SKU-${inventoryId}`, productName: `Producto ${inventoryId}`,
  category: "Cat", qtyOrdered, qtyReceived, unitCost: 10, total: qtyOrdered * 10,
});
const lineas = (n: number) => Array.from({ length: n }, (_, i) => linea(`p${i}`, 1));
const LINEAS = [linea("p1", 5), linea("p2", 3)];

/** Lo que escribe createPurchaseOrder (src/lib/firestore/purchases.ts) con el formulario de Compras. */
const ordenNueva = (extra: Record<string, unknown> = {}) => ({
  supplierId: "s1", supplierName: "Proveedor Ficticio", supplierRnc: "", supplierPhone: "", supplierEmail: "",
  note: "", expectedDate: Timestamp.now(), status: "pendiente", orderType: "producto",
  items: LINEAS, subtotal: 80, tax: 14.4, total: 94.4,
  orderNumber: "OC-261127-1234", createdAt: Timestamp.now(), updatedAt: Timestamp.now(),
  ...extra,
});
const MARCA = { hash: "h", status: "parcial", at: Timestamp.now(), by: "recLogisticaA" };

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
    for (const role of Object.keys(USERS) as Department[]) {
      await setDoc(doc(db, "users", USERS[role]), { email: `${role}@recepcion.test`, role, workspaceId: WS, createdAt: now });
    }
    await setDoc(doc(db, "users", OTRA), { email: "b@recepcion.test", role: "admin", workspaceId: OTRA, createdAt: now });

    const orders = (id: string) => doc(db, "purchaseOrders", WS, "orders", id);
    await setDoc(orders("pendiente"), ordenNueva());
    await setDoc(orders("parcial"), ordenNueva({
      status: "parcial", items: [linea("p1", 5, 2), linea("p2", 3)], receivedDate: now, receiptOperations: { op1: MARCA },
    }));
    await setDoc(orders("recibida"), ordenNueva({
      status: "recibida", items: [linea("p1", 5, 5), linea("p2", 3, 3)], receivedDate: now,
      receiptOperations: { op1: { ...MARCA, status: "recibida" } },
    }));
    await setDoc(orders("cancelada"), ordenNueva({ status: "cancelada" }));
    // Orden anterior a los campos orderType / receiptOperations, que quedó "pendiente" con unidades recibidas.
    const { orderType: _sinTipo, ...antigua } = ordenNueva({ items: [linea("p1", 5, 2), linea("p2", 3)] });
    await setDoc(orders("antigua"), antigua);
    // Orden antigua "pendiente" sin nada recibido y sin orderType.
    const { orderType: _sinTipo2, ...antiguaLimpia } = ordenNueva();
    await setDoc(orders("antiguaLimpia"), antiguaLimpia);
    await setDoc(orders("cienLineas"), ordenNueva({ items: lineas(100) }));
    await setDoc(orders("cientoUnaLineas"), ordenNueva({ items: lineas(101) }));

    await setDoc(doc(db, "auditLog", WS, "events", "ev1"), {
      action: "stock_adjust", entityId: "p1", entityName: "Producto p1", detail: "purchase: +2 → 12 uds.",
      actorUid: USERS.logistica, actorName: "Logística", actorRole: "logistica", createdAt: now,
    });
    // Evento anterior a que se guardara el actor.
    await setDoc(doc(db, "auditLog", WS, "events", "evAntiguo"), {
      action: "inventory_add", entityId: "p1", entityName: "Producto p1", detail: "Stock inicial: 10", createdAt: now,
    });
  });
});

// ─── Órdenes de compra ────────────────────────────────────────────────────────

describe("órdenes de compra: la recepción no se puede escribir desde el navegador", () => {
  describe.each(ACTORES)("como '%s'", (actor) => {
    it.each(["recibida", "parcial"])("no puede pasar una orden pendiente a '%s'", async (status) => {
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { status, updatedAt: Timestamp.now() }));
    });

    it("no puede marcarla recibida junto con cantidades recibidas (como hacía una recepción completa)", async () => {
      await assertFails(updateDoc(orderRef(actor, "pendiente"), {
        status: "recibida", items: [linea("p1", 5, 5), linea("p2", 3, 3)], receivedDate: Timestamp.now(), updatedAt: Timestamp.now(),
      }));
    });

    it("no puede cambiar la cantidad recibida de una línea de una orden pendiente", async () => {
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { items: [linea("p1", 5, 5), linea("p2", 3)] }));
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { items: [linea("p1", 5), linea("p2", 3, 1)] }));
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { items: [linea("p1", 5, -1), linea("p2", 3)] }));
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { items: [{ ...linea("p1", 5), qtyReceived: "5" }, linea("p2", 3)] }));
    });

    it("no puede escribir marcas de operación ni la fecha de recepción", async () => {
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { receiptOperations: { falsa: MARCA } }));
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { "receiptOperations.falsa": MARCA }));
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { receivedDate: Timestamp.now() }));
    });

    it("no puede tocar una orden con recepción parcial: ni cantidades, ni líneas, ni marcas, ni estado", async () => {
      const ref = orderRef(actor, "parcial");
      await assertFails(updateDoc(ref, { items: [linea("p1", 5, 5), linea("p2", 3, 3)] }));
      await assertFails(updateDoc(ref, { items: [linea("p1", 5, 0), linea("p2", 3)] }));
      await assertFails(updateDoc(ref, { items: [linea("p1", 9, 2), linea("p2", 3)] }));
      await assertFails(updateDoc(ref, { receiptOperations: deleteField() }));
      await assertFails(updateDoc(ref, { "receiptOperations.op1.hash": "otro" }));
      await assertFails(updateDoc(ref, { receivedDate: deleteField() }));
      for (const status of ["recibida", "pendiente", "cancelada"]) {
        await assertFails(updateDoc(ref, { status }));
      }
      await assertFails(updateDoc(ref, { note: "cambio" }));
    });

    it("no puede tocar una orden recibida ni reabrir una cancelada", async () => {
      await assertFails(updateDoc(orderRef(actor, "recibida"), { status: "pendiente" }));
      await assertFails(updateDoc(orderRef(actor, "recibida"), { items: LINEAS }));
      await assertFails(updateDoc(orderRef(actor, "recibida"), { receiptOperations: {} }));
      await assertFails(updateDoc(orderRef(actor, "cancelada"), { status: "pendiente" }));
      await assertFails(updateDoc(orderRef(actor, "cancelada"), { status: "recibida" }));
    });

    it("no puede subir las unidades recibidas de una orden antigua ni marcarla recibida", async () => {
      await assertFails(updateDoc(orderRef(actor, "antigua"), { items: [linea("p1", 5, 5), linea("p2", 3)] }));
      await assertFails(updateDoc(orderRef(actor, "antigua"), { items: [linea("p1", 5, 2), linea("p2", 3, 3)] }));
      await assertFails(updateDoc(orderRef(actor, "antigua"), { status: "recibida" }));
    });

    it("no puede crear una orden que nazca recibida, parcial o con campos de recepción", async () => {
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ status: "recibida" })));
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ status: "parcial" })));
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ status: "recibida", items: [linea("p1", 5, 5)], receivedDate: Timestamp.now() })));
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ items: [linea("p1", 5, 5), linea("p2", 3)] })));
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ items: [linea("p1", 5), linea("p2", 3, 0.5)] })));
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ receiptOperations: { falsa: MARCA } })));
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ receivedDate: Timestamp.now() })));
      const { status: _sinEstado, ...sinEstado } = ordenNueva();
      await assertFails(addDoc(ordersCol(actor), sinEstado));
      const { items: _sinLineas, ...sinLineas } = ordenNueva();
      await assertFails(addDoc(ordersCol(actor), sinLineas));
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ items: [] })));
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ items: "p1" })));
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ items: ["p1"] })));
      // Cada línea debe traer su cantidad recibida (en cero).
      const { qtyReceived: _sinCampo, ...lineaSinCampo } = linea("p1", 5);
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ items: [lineaSinCampo] })));
    });

    it("no puede reemplazar una orden existente con setDoc para saltarse lo anterior", async () => {
      await assertFails(setDoc(orderRef(actor, "pendiente"), ordenNueva({ status: "recibida", items: [linea("p1", 5, 5)] })));
      await assertFails(setDoc(orderRef(actor, "parcial"), ordenNueva()));
    });

    it("no puede cambiar el número ni la fecha de creación, ni añadir campos desconocidos", async () => {
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { orderNumber: "OC-OTRA" }));
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { createdAt: Timestamp.now() }));
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { otroCampo: 1 }));
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ otroCampo: 1 })));
    });

    it("no puede crear ni cambiar líneas en una orden de más de 100 líneas", async () => {
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ items: lineas(101) })));
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { items: lineas(101) }));
      await assertFails(updateDoc(orderRef(actor, "cientoUnaLineas"), { items: lineas(101).reverse() }));
    });

    it.each([0, 19, 20, 57, 80, 99])("no puede colar una cantidad recibida en la línea %i de una orden de 100", async (i) => {
      const con = lineas(100);
      con[i] = linea(`p${i}`, 1, 1);
      await assertFails(addDoc(ordersCol(actor), ordenNueva({ items: con })));
      await assertFails(updateDoc(orderRef(actor, "cienLineas"), { items: con }));
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { items: con.slice(0, i + 1) }));
    });
  });
});

describe("órdenes de compra: las ediciones de cada perfil siguen funcionando", () => {
  describe.each(ACTORES)("como '%s'", (actor) => {
    const gestor = GESTORES.includes(actor);
    const expectar = <T,>(p: Promise<T>) => (gestor ? assertSucceeds(p) : assertFails(p));

    it(`${gestor ? "crea" : "NO crea"} una orden pendiente (lo que envía el formulario de Compras)`, async () => {
      await expectar(addDoc(ordersCol(actor), ordenNueva()));
      // Sin orderType (compatibilidad) también es una orden de productos.
      const { orderType: _sinTipo, ...sinTipo } = ordenNueva();
      await expectar(addDoc(ordersCol(actor), sinTipo));
    });

    it(`${gestor ? "edita" : "NO edita"} proveedor, fecha y nota de una orden pendiente`, async () => {
      await expectar(updateDoc(orderRef(actor, "pendiente"), {
        supplierId: "s2", supplierName: "Otro Proveedor", supplierRnc: "101", supplierPhone: "809-555-0000",
        supplierEmail: "otro@proveedor.test", note: "Entregar en almacén", expectedDate: Timestamp.now(),
        updatedAt: Timestamp.now(),
      }));
    });

    it(`${gestor ? "edita" : "NO edita"} las líneas de una orden pendiente (cantidad, costo, añadir, quitar)`, async () => {
      const ref = orderRef(actor, "pendiente");
      await expectar(updateDoc(ref, { items: [linea("p1", 8), linea("p2", 3), linea("p3", 1)], subtotal: 120, tax: 21.6, total: 141.6, updatedAt: Timestamp.now() }));
      await expectar(updateDoc(ref, { items: [linea("p3", 2)], subtotal: 20, tax: 3.6, total: 23.6, updatedAt: Timestamp.now() }));
    });

    it(`${gestor ? "guarda" : "NO guarda"} el formulario completo de edición (todos los campos, estado sin cambiar)`, async () => {
      const { orderNumber: _n, createdAt: _c, ...formulario } = ordenNueva({ note: "Nota nueva", items: [linea("p1", 6), linea("p2", 3)] });
      await expectar(updateDoc(orderRef(actor, "pendiente"), formulario));
      // Orden antigua sin orderType: el formulario lo completa como "producto".
      await expectar(updateDoc(orderRef(actor, "antiguaLimpia"), formulario));
    });

    it(`${gestor ? "cancela" : "NO cancela"} una orden pendiente`, async () => {
      await expectar(updateDoc(orderRef(actor, "pendiente"), { status: "cancelada", updatedAt: Timestamp.now() }));
    });

    it(`${gestor ? "edita" : "NO edita"} la nota de una orden antigua con unidades recibidas, sin cambiar sus líneas`, async () => {
      await expectar(updateDoc(orderRef(actor, "antigua"), {
        note: "Nota", items: [linea("p1", 5, 2), linea("p2", 3)], status: "pendiente", updatedAt: Timestamp.now(),
      }));
    });

    it(`${gestor ? "crea y edita" : "NO crea ni edita"} una orden de 100 líneas`, async () => {
      await expectar(addDoc(ordersCol(actor), ordenNueva({ items: lineas(100) })));
      const otras = lineas(100).map((l) => ({ ...l, qtyOrdered: 2, total: 20 }));
      await expectar(updateDoc(orderRef(actor, "cienLineas"), { items: otras, subtotal: 2000, tax: 360, total: 2360 }));
    });

    it(`${gestor ? "edita" : "NO edita"} los demás datos de una orden de más de 100 líneas, y puede reducirla`, async () => {
      const ref = orderRef(actor, "cientoUnaLineas");
      await expectar(updateDoc(ref, { note: "Nota", items: lineas(101), status: "pendiente", updatedAt: Timestamp.now() }));
      await expectar(updateDoc(ref, { items: lineas(100), subtotal: 1000, tax: 180, total: 1180 }));
    });

    it(`${gestor ? "lee" : "NO lee"} las órdenes`, async () => {
      await expectar(getDoc(orderRef(actor, "parcial")));
      await expectar(getDocs(ordersCol(actor)));
    });

    it(`${actor === "admin" ? "elimina" : "NO elimina"} órdenes (solo Administración)`, async () => {
      const p = deleteDoc(orderRef(actor, "pendiente"));
      await (actor === "admin" ? assertSucceeds(p) : assertFails(p));
      const q = deleteDoc(orderRef(actor, "cancelada"));
      await (actor === "admin" ? assertSucceeds(q) : assertFails(q));
    });

    it(`${actor === "admin" ? "crea" : "NO crea"} órdenes de insumos (solo Administración)`, async () => {
      const insumo = ordenNueva({
        orderType: "insumo",
        items: [{ ...linea("new_1", 2), sku: "", category: "", unit: "kg", isNewRawMaterial: true }],
      });
      const p = addDoc(ordersCol(actor), insumo);
      await (actor === "admin" ? assertSucceeds(p) : assertFails(p));
    });

    it("no puede convertir una orden de productos en una de insumos", async () => {
      await assertFails(updateDoc(orderRef(actor, "pendiente"), { orderType: "insumo" }));
      await assertFails(updateDoc(orderRef(actor, "antiguaLimpia"), { orderType: "insumo" }));
    });
  });

  it("nadie sin sesión lee ni escribe órdenes", async () => {
    const db = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(db, "purchaseOrders", WS, "orders", "pendiente")));
    await assertFails(addDoc(collection(db, "purchaseOrders", WS, "orders"), ordenNueva()));
    await assertFails(updateDoc(doc(db, "purchaseOrders", WS, "orders", "pendiente"), { note: "x" }));
  });
});

// ─── Auditoría ────────────────────────────────────────────────────────────────

/** Lo que escribe logAudit (src/lib/firestore/auditLog.ts). */
const evento = (actor: Actor, action: string, extra: Record<string, unknown> = {}) => ({
  action, entityId: "e1", entityName: "Entidad", detail: "Detalle", actorUid: uidOf(actor), createdAt: serverTimestamp(),
  ...extra,
});
const rolesDe = (action: string): readonly string[] =>
  Object.values(CLIENT_AUDIT_ACTIONS_BY_ROLES).find((g) => (g.actions as readonly string[]).includes(action))!.roles;

describe("auditoría: acciones reservadas al servidor", () => {
  it("la lista de acciones reservadas no está vacía ni se cruza con la del navegador", () => {
    expect(SERVER_ONLY_AUDIT_ACTIONS.length).toBeGreaterThan(0);
    for (const a of SERVER_ONLY_AUDIT_ACTIONS) expect(CLIENT_AUDIT_ACTIONS).not.toContain(a);
  });

  describe.each(ACTORES)("como '%s'", (actor) => {
    it.each([...SERVER_ONLY_AUDIT_ACTIONS])("no puede registrar '%s'", async (action) => {
      await assertFails(addDoc(auditCol(actor), evento(actor, action)));
      // Tampoco con la forma que usa el servidor (id fijo, nombre y rol del actor).
      await assertFails(setDoc(doc(auditCol(actor), `recepcion_op-falsa-${action}`), {
        ...evento(actor, action), actorName: "Alguien", actorRole: "admin",
      }));
    });
  });
});

describe("auditoría: acciones que registra el navegador", () => {
  describe.each(ACTORES)("como '%s'", (actor) => {
    it.each([...CLIENT_AUDIT_ACTIONS])("'%s': solo si su rol puede hacer esa operación", async (action) => {
      const permitido = actor !== "otraEmpresa" && rolesDe(action).includes(actor);
      const p = addDoc(auditCol(actor), evento(actor, action));
      await (permitido ? assertSucceeds(p) : assertFails(p));
    });

    it("no puede registrar un evento a nombre de otro usuario, ni sin actor", async () => {
      // Acción que su rol sí puede registrar (para que lo único incorrecto sea el actor).
      const propia = CLIENT_AUDIT_ACTIONS.find((a) => rolesDe(a).includes(actor)) ?? "inventory_add";
      const otro: Actor = actor === "admin" ? "compras" : "admin";
      await assertFails(addDoc(auditCol(actor), evento(otro, propia)));
      await assertFails(addDoc(auditCol(actor), evento(actor, propia, { actorUid: "uid-inventado" })));
      const { actorUid: _sinActor, ...sinActor } = evento(actor, propia);
      await assertFails(addDoc(auditCol(actor), sinActor));
      // Ni adornarlo con el nombre o el rol de otra persona (campos que solo escribe el servidor).
      await assertFails(addDoc(auditCol(actor), evento(actor, propia, { actorName: "Dueña" })));
      await assertFails(addDoc(auditCol(actor), evento(actor, propia, { actorRole: "admin" })));
    });

    it("no puede editar ni borrar eventos", async () => {
      const ref = doc(as(actor), "auditLog", WS, "events", "ev1");
      await assertFails(updateDoc(ref, { detail: "otro" }));
      await assertFails(deleteDoc(ref));
      await assertFails(setDoc(ref, evento(actor, "inventory_add")));
      await assertFails(deleteDoc(doc(as(actor), "auditLog", WS, "events", "evAntiguo")));
    });

    it(`${actor === "admin" ? "lee" : "NO lee"} el registro (solo Administración)`, async () => {
      const p = getDocs(auditCol(actor));
      await (actor === "admin" ? assertSucceeds(p) : assertFails(p));
      const q = getDoc(doc(as(actor), "auditLog", WS, "events", "evAntiguo"));
      await (actor === "admin" ? assertSucceeds(q) : assertFails(q));
    });
  });

  it("rechaza fecha puesta por el navegador, acciones desconocidas, tipos y tamaños fuera de límite", async () => {
    const col = auditCol("admin");
    await assertSucceeds(addDoc(col, evento("admin", "inventory_update")));
    await assertFails(addDoc(col, evento("admin", "inventory_update", { createdAt: Timestamp.fromMillis(Date.now() - 86_400_000) })));
    await assertFails(addDoc(col, evento("admin", "accion_inventada")));
    await assertFails(addDoc(col, evento("admin", "inventory_update", { action: ["inventory_update"] })));
    await assertFails(addDoc(col, evento("admin", "inventory_update", { detail: 5 })));
    await assertFails(addDoc(col, evento("admin", "inventory_update", { detail: "x".repeat(AUDIT_LIMITS.detail + 1) })));
    await assertFails(addDoc(col, evento("admin", "inventory_update", { entityName: "x".repeat(AUDIT_LIMITS.entityName + 1) })));
    await assertFails(addDoc(col, evento("admin", "inventory_update", { entityId: "x".repeat(AUDIT_LIMITS.entityId + 1) })));
    await assertSucceeds(addDoc(col, evento("admin", "inventory_update", {
      entityId: "x".repeat(AUDIT_LIMITS.entityId), entityName: "x".repeat(AUDIT_LIMITS.entityName), detail: "x".repeat(AUDIT_LIMITS.detail),
    })));
  });

  it("nadie sin sesión escribe ni lee auditoría", async () => {
    const db = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDocs(collection(db, "auditLog", WS, "events")));
    await assertFails(addDoc(collection(db, "auditLog", WS, "events"), {
      action: "inventory_add", entityId: "e", entityName: "n", detail: "d", actorUid: "x", createdAt: serverTimestamp(),
    }));
  });
});
