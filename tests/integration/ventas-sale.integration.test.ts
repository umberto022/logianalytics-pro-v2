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
import { getSalesPolicy, saveSalesPolicy } from "@/lib/salesPolicyClient";
import { POST } from "@/app/api/ventas/registrar/route";
import { GET as POLICY_GET, PUT as POLICY_PUT } from "@/app/api/ventas/politica/route";

const WS = "int-ventas-ws";            // workspace (admin dueño)
const OTHER_WS = "int-ventas-other";   // otra empresa
const SELLER = "int-ventas-seller";    // rol ventas de WS
const LOGISTICA = "int-ventas-logistica";
const PASSWORD = "test-password-123!";
const SELLER_EMAIL = "seller@integration.test";
const LOGISTICA_EMAIL = "logistica@integration.test";
const ADMIN_EMAIL = "admin@integration.test";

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
const auditEvents = async (ws: string) =>
  (await admin().collection("auditLog").doc(ws).collection("events").get()).docs.map((d) => ({ id: d.id, ...d.data() } as Record<string, unknown> & { id: string }));
const saleDoc = async (ws: string, id: string) =>
  (await admin().collection("sales").doc(ws).collection("records").doc(id).get()).data();
const signIn = (email: string) => signInWithEmailAndPassword(auth, email, PASSWORD);

async function reset() {
  for (const ws of [WS, OTHER_WS]) {
    for (const col of ["sales", "inventoryMovements"]) {
      const snap = await admin().collection(col).doc(ws).collection("records").get();
      await Promise.all(snap.docs.map((d) => d.ref.delete()));
    }
    const items = await admin().collection("inventory").doc(ws).collection("items").get();
    await Promise.all(items.docs.map((d) => d.ref.delete()));
    const events = await admin().collection("auditLog").doc(ws).collection("events").get();
    await Promise.all(events.docs.map((d) => d.ref.delete()));
    await admin().collection("salesPolicy").doc(ws).delete();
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
  const url = new URL(String(input), "http://localhost");
  const { cache: _cache, ...rest } = init ?? {};
  const req = new NextRequest(url, rest as ConstructorParameters<typeof NextRequest>[1]);
  if (url.pathname === "/api/ventas/politica") return (init?.method ?? "GET") === "PUT" ? POLICY_PUT(req) : POLICY_GET(req);
  return POST(req);
}

async function rawPolicy(method: "GET" | "PUT", token: string | null, body?: unknown) {
  const res = await routeFetch("/api/ventas/politica", {
    method,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: await res.json() };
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
  for (const [uid, email] of [[SELLER, SELLER_EMAIL], [LOGISTICA, LOGISTICA_EMAIL], [WS, ADMIN_EMAIL]]) {
    await getAdminAuth().createUser({ uid, email, password: PASSWORD }).catch(() => {});
  }
  await admin().collection("users").doc(WS).set({ email: ADMIN_EMAIL, role: "admin", workspaceId: WS, fullName: "Dueña Demo" });
  await admin().collection("users").doc(OTHER_WS).set({ email: "other@integration.test", role: "admin", workspaceId: OTHER_WS });
  await admin().collection("users").doc(SELLER).set({ email: SELLER_EMAIL, role: "ventas", workspaceId: WS, fullName: "Vendedora" });
  await admin().collection("users").doc(LOGISTICA).set({ email: LOGISTICA_EMAIL, role: "logistica", workspaceId: WS });
  await signInWithEmailAndPassword(auth, SELLER_EMAIL, PASSWORD);
});

afterAll(async () => {
  await reset();
  for (const uid of [WS, OTHER_WS, SELLER, LOGISTICA]) await admin().collection("users").doc(uid).delete().catch(() => {});
  for (const uid of [SELLER, LOGISTICA, WS]) await getAdminAuth().deleteUser(uid).catch(() => {});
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

// ─── Precio de venta: lo decide el servidor ───────────────────────────────────────────────
// Los productos de prueba tienen precio de lista 100 y costo 40. Sin política guardada, Ventas
// solo puede vender al precio de lista.

const priced = (operationId: string, lines: Array<{ inventoryId: string; quantity: number; unitPrice: number }>, extra: Record<string, unknown> = {}) => ({
  operationId, items: lines, route: "R1", zone: "Z1", client: "Ana",
  saleDate: new Date("2026-10-19T12:00:00"), paymentStatus: "pagado" as const, ...extra,
});
const quick = (operationId: string, unitPrice: number, extra: Record<string, unknown> = {}) => ({
  operationId, inventoryId: "P1", quantity: 1, unitPrice, route: "R", zone: "", client: "Ana",
  saleDate: new Date("2026-10-19T12:00:00"), ...extra,
});
const snapshot = async () => ({
  p1: await adminStock(WS, "P1"), p2: await adminStock(WS, "P2"),
  sales: await adminCount("sales", WS), movs: await adminCount("inventoryMovements", WS),
  audit: (await auditEvents(WS)).length,
});

describe("precio de venta validado en el servidor", () => {
  it("Ventas al precio de lista: guarda precio de lista, descuento, quién registró y un evento de auditoría", async () => {
    await reset();
    await signIn(SELLER_EMAIL);
    const r = await registerSaleOrder(WS, priced("op-price-0001", [{ inventoryId: "P1", quantity: 2, unitPrice: 100 }]));
    expect(r.ok, r.ok ? "" : r.message).toBe(true);
    const sale = (await saleDoc(WS, "op-price-0001_0"))!;
    expect(sale).toMatchObject({
      unitPrice: 100, listPrice: 100, discountPct: 0, priceMaxDiscountPct: 0, priceOverride: false,
      totalRevenue: 200, totalCost: 80, profit: 120,
      registeredBy: { uid: SELLER, name: "Vendedora", role: "ventas" },
    });
    expect(sale.priceReason).toBeUndefined();
    const events = await auditEvents(WS);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ id: "venta_op-price-0001", action: "sale_register", actorUid: SELLER, actorRole: "ventas" });
    expect(String(events[0].detail)).toContain("Vendedora");

    const q = await registerSale(WS, quick("op-price-q001", 100));
    expect(q.ok, q.ok ? "" : q.message).toBe(true);
    expect(await saleDoc(WS, "op-price-q001_0")).toMatchObject({ listPrice: 100, discountPct: 0, registeredBy: { uid: SELLER, role: "ventas" } });
    expect(await auditEvents(WS)).toHaveLength(2);
  });

  it("Ventas por debajo del precio de lista sin política: se rechaza, explica cómo corregir y no cambia nada", async () => {
    await reset();
    await signIn(SELLER_EMAIL);
    const before = await snapshot();

    const r = await registerSaleOrder(WS, priced("op-low-0001", [
      { inventoryId: "P1", quantity: 1, unitPrice: 100 }, { inventoryId: "P2", quantity: 1, unitPrice: 99.99 },
    ]));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.code).toBe("price_not_allowed");
    expect(r.message).toContain("100.00");               // precio de lista
    expect(r.message).toContain("no tienes descuento autorizado");
    expect(r.message).not.toContain("40");               // el costo no sale en la respuesta
    expect(r.priceIssues).toEqual([
      { inventoryId: "P2", productName: "Producto", problem: "below_min", listPrice: 100, minPrice: 100, maxPrice: 100, maxDiscountPct: 0 },
    ]);
    expect(JSON.stringify(r)).not.toMatch(/cost/i);
    expect(await snapshot()).toEqual(before);            // ni stock, ni ventas, ni movimientos, ni auditoría

    const q = await registerSale(WS, quick("op-low-q001", 50));
    expect(q.ok).toBe(false);
    if (!q.ok) expect(q.code).toBe("price_not_allowed");
    expect(await snapshot()).toEqual(before);

    // El pedido se puede corregir y reenviar con la misma operación: nada quedó a medias.
    const fixed = await registerSaleOrder(WS, priced("op-low-0001", [
      { inventoryId: "P1", quantity: 1, unitPrice: 100 }, { inventoryId: "P2", quantity: 1, unitPrice: 100 },
    ]));
    expect(fixed.ok, fixed.ok ? "" : fixed.message).toBe(true);
    expect(await adminCount("sales", WS)).toBe(2);

    const raw = await rawPost(await auth.currentUser!.getIdToken(), { kind: "quick", ...quick("op-low-q002", 1), saleDate: new Date().toISOString() });
    expect(raw.status).toBe(422);
  });

  it("solo Administración cambia la política; Ventas la consulta y el navegador no la toca directamente", async () => {
    await reset();
    await signIn(LOGISTICA_EMAIL);
    const logisticaToken = await auth.currentUser!.getIdToken();
    await signIn(SELLER_EMAIL);
    const sellerToken = await auth.currentUser!.getIdToken();

    expect((await rawPolicy("GET", null)).status).toBe(401);
    expect((await rawPolicy("GET", logisticaToken)).status).toBe(403);
    expect((await rawPolicy("PUT", logisticaToken, { maxDiscountPct: 50 })).status).toBe(403);
    expect((await rawPolicy("GET", sellerToken)).json).toMatchObject({ ok: true, maxDiscountPct: 0, configured: false, canEdit: false });

    // Ventas no puede cambiarla, ni por la ruta ni escribiendo en Firestore.
    expect((await rawPolicy("PUT", sellerToken, { maxDiscountPct: 50 })).status).toBe(403);
    const denied = async (p: Promise<unknown>) => { await expect(p).rejects.toMatchObject({ code: "permission-denied" }); };
    await denied(setDoc(doc(db, "salesPolicy", WS), { maxDiscountPct: 99 }));
    await denied(getDoc(doc(db, "salesPolicy", WS)));
    expect((await admin().collection("salesPolicy").doc(WS).get()).exists).toBe(false);
    expect(await auditEvents(WS)).toHaveLength(0);

    await signIn(ADMIN_EMAIL);
    const adminToken = await auth.currentUser!.getIdToken();
    for (const bad of [{ maxDiscountPct: -1 }, { maxDiscountPct: 101 }, { maxDiscountPct: "10" }, {}]) {
      expect((await rawPolicy("PUT", adminToken, bad)).status).toBe(400);
    }
    const saved = await saveSalesPolicy(10);
    expect(saved).toMatchObject({ ok: true, maxDiscountPct: 10, configured: true });
    const stored = (await admin().collection("salesPolicy").doc(WS).get()).data()!;
    expect(stored).toMatchObject({ maxDiscountPct: 10, updatedBy: { uid: WS, name: "Dueña Demo" } });
    const events = await auditEvents(WS);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: "sales_policy_update", actorUid: WS });
    expect(String(events[0].detail)).toContain("sin configurar (0 %) → 10 %");

    await signIn(SELLER_EMAIL);
    expect(await getSalesPolicy()).toMatchObject({ ok: true, maxDiscountPct: 10, configured: true, canEdit: false });
  });

  it("rango de Ventas: con lista 100.00 y 10 %, 90.00 y 100.00 se aceptan; 89.99 y 100.01 se rechazan sin cambiar nada", async () => {
    await reset();
    await admin().collection("salesPolicy").doc(WS).set({ maxDiscountPct: 10 });
    await signIn(SELLER_EMAIL);

    // Los dos extremos del rango, en venta normal y en venta rápida.
    const low = await registerSaleOrder(WS, priced("op-lim-0001", [{ inventoryId: "P1", quantity: 1, unitPrice: 90 }]));
    expect(low.ok, low.ok ? "" : low.message).toBe(true);
    expect(await saleDoc(WS, "op-lim-0001_0")).toMatchObject({ unitPrice: 90, listPrice: 100, discountPct: 10, priceMaxDiscountPct: 10, priceOverride: false, totalRevenue: 90 });
    const high = await registerSaleOrder(WS, priced("op-lim-0002", [{ inventoryId: "P1", quantity: 1, unitPrice: 100 }]));
    expect(high.ok, high.ok ? "" : high.message).toBe(true);
    expect(await saleDoc(WS, "op-lim-0002_0")).toMatchObject({ unitPrice: 100, listPrice: 100, discountPct: 0, priceOverride: false });
    for (const [op, price] of [["op-lim-q001", 90], ["op-lim-q002", 100]] as const) {
      const q = await registerSale(WS, quick(op, price));
      expect(q.ok, q.ok ? "" : q.message).toBe(true);
    }
    const within = (await saleDoc(WS, "op-lim-q001_0"))!;
    expect(within.priceAuthorizedBy).toBeUndefined();
    expect(within.priceReason).toBeUndefined();

    // Un centavo fuera por cada lado: se rechaza y no cambia stock, ventas, movimientos ni auditoría.
    const before = await snapshot();
    const cases = [[89.99, "below_min", "Sube el precio"], [100.01, "above_list", "Baja el precio"]] as const;
    for (const [price, problem, hint] of cases) {
      const attempts = [
        await registerSaleOrder(WS, priced(`op-out-${problem}`, [{ inventoryId: "P1", quantity: 1, unitPrice: price }], { priceReason: "el cliente insistió mucho" })),
        await registerSale(WS, quick(`op-outq-${problem}`, price)),
      ];
      for (const r of attempts) {
        expect(r.ok).toBe(false);
        if (r.ok) continue;
        expect(r.code).toBe("price_not_allowed");
        expect(r.message).toContain("10 %");
        expect(r.message).toContain("entre RD$90.00 y RD$100.00");
        expect(r.message).toContain(hint);
        expect(r.message).not.toContain("40");
        expect(r.priceIssues).toEqual([{ inventoryId: "P1", productName: "Producto", problem, listPrice: 100, minPrice: 90, maxPrice: 100, maxDiscountPct: 10 }]);
      }
      expect(await snapshot()).toEqual(before);
    }
    const raw = await rawPost(await auth.currentUser!.getIdToken(), { kind: "quick", ...quick("op-out-raw", 100.01), saleDate: new Date().toISOString() });
    expect(raw.status).toBe(422);

    // Con 0 % (sin política) el rango es un solo precio: el de lista.
    await admin().collection("salesPolicy").doc(WS).delete();
    for (const price of [99.99, 100.01, 120]) {
      const r = await registerSale(WS, quick(`op-zero-pct-${String(price).replace(".", "-")}`, price));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toContain("solo puedes cobrar RD$100.00");
    }
    expect(await snapshot()).toEqual(before);
    const exact = await registerSale(WS, quick("op-zero-pct-lista", 100));
    expect(exact.ok, exact.ok ? "" : exact.message).toBe(true);
  });

  it("Administración: dentro del rango sin motivo; fuera del rango (más bajo, más alto o cero) solo con motivo, y queda quién lo autorizó", async () => {
    await reset();
    await admin().collection("salesPolicy").doc(WS).set({ maxDiscountPct: 10 });

    // El precio cero sigue reservado a Administración, incluso con 100 % de descuento y con motivo.
    await signIn(SELLER_EMAIL);
    const start = await snapshot();
    await admin().collection("salesPolicy").doc(WS).set({ maxDiscountPct: 100 });
    for (const attempt of [
      await registerSaleOrder(WS, priced("op-zero-0001", [{ inventoryId: "P1", quantity: 1, unitPrice: 0 }], { priceReason: "muestra para cliente" })),
      await registerSale(WS, quick("op-zero-q001", 0, { priceReason: "muestra para cliente" })),
    ]) {
      expect(attempt.ok).toBe(false);
      if (!attempt.ok) {
        expect(attempt.code).toBe("price_not_allowed");
        expect(attempt.message).toContain("reservado a Administración");
        expect(attempt.priceIssues?.[0].problem).toBe("zero_price");
      }
    }
    expect(await snapshot()).toEqual(start);
    await admin().collection("salesPolicy").doc(WS).set({ maxDiscountPct: 10 });

    await signIn(ADMIN_EMAIL);
    // Dentro del rango: sin motivo y sin marca de autorización.
    const inside = await registerSale(WS, quick("op-adm-in", 95));
    expect(inside.ok, inside.ok ? "" : inside.message).toBe(true);
    const insideSale = (await saleDoc(WS, "op-adm-in_0"))!;
    expect(insideSale).toMatchObject({ unitPrice: 95, listPrice: 100, discountPct: 5, priceOverride: false, registeredBy: { uid: WS, role: "admin" } });
    expect(insideSale.priceAuthorizedBy).toBeUndefined();
    expect(insideSale.priceReason).toBeUndefined();

    // Fuera del rango sin motivo (o con uno demasiado corto): se rechaza y nada cambia.
    const before = await snapshot();
    for (const price of [89.99, 100.01, 0]) {
      for (const priceReason of [undefined, "ok"]) {
        const extra = priceReason ? { priceReason } : {};
        const attempts = [
          await registerSaleOrder(WS, priced(`op-adm-nr-${String(price).replace(".", "-")}`, [{ inventoryId: "P1", quantity: 1, unitPrice: price }], extra)),
          await registerSale(WS, quick(`op-adm-nrq-${String(price).replace(".", "-")}`, price, extra)),
        ];
        for (const r of attempts) {
          expect(r.ok).toBe(false);
          if (r.ok) continue;
          expect(r.code).toBe("price_not_allowed");
          expect(r.priceIssues?.[0]).toMatchObject({ problem: "reason_required", listPrice: 100, minPrice: 90, maxPrice: 100 });
          expect(r.message).toContain("fuera del rango de Ventas (RD$90.00 a RD$100.00)");
          expect(r.message).toContain("escribe el motivo");
        }
      }
    }
    expect(await snapshot()).toEqual(before);

    // Con motivo: se registra y guarda precio de lista, precio aplicado, motivo y quién autorizó.
    const authorizedBy = { uid: WS, name: "Dueña Demo", role: "admin" };
    const lowOk = await registerSaleOrder(WS, priced("op-adm-low", [{ inventoryId: "P2", quantity: 1, unitPrice: 89.99 }], { priceReason: "Cliente mayorista, acuerdo anual" }));
    expect(lowOk.ok, lowOk.ok ? "" : lowOk.message).toBe(true);
    expect(await saleDoc(WS, "op-adm-low_0")).toMatchObject({
      unitPrice: 89.99, listPrice: 100, discountPct: 10.01, priceMaxDiscountPct: 10, priceOverride: true,
      priceReason: "Cliente mayorista, acuerdo anual", priceAuthorizedBy: authorizedBy, registeredBy: authorizedBy,
    });
    const highOk = await registerSale(WS, quick("op-adm-high", 100.01, { priceReason: "Entrega urgente fuera de horario" }));
    expect(highOk.ok, highOk.ok ? "" : highOk.message).toBe(true);
    expect(await saleDoc(WS, "op-adm-high_0")).toMatchObject({
      unitPrice: 100.01, listPrice: 100, discountPct: 0, priceOverride: true,
      priceReason: "Entrega urgente fuera de horario", priceAuthorizedBy: authorizedBy,
    });
    const free = await registerSale(WS, quick("op-adm-zero", 0, { priceReason: "Muestra para cliente nuevo" }));
    expect(free.ok, free.ok ? "" : free.message).toBe(true);
    expect(await saleDoc(WS, "op-adm-zero_0")).toMatchObject({
      unitPrice: 0, listPrice: 100, discountPct: 100, priceOverride: true, priceReason: "Muestra para cliente nuevo",
      priceAuthorizedBy: authorizedBy, totalRevenue: 0,
    });

    const detail = String((await auditEvents(WS)).find((e) => e.id === "venta_op-adm-low")!.detail);
    expect(detail).toContain("precio fuera del rango autorizado por Dueña Demo (Administración)");
    expect(detail).toContain("motivo: Cliente mayorista, acuerdo anual");
    expect(detail).not.toContain("40.00"); // tampoco el costo en la auditoría
    const insideDetail = String((await auditEvents(WS)).find((e) => e.id === "venta_op-adm-in")!.detail);
    expect(insideDetail).not.toContain("fuera del rango");
  });

  it("repetir una solicitud válida no duplica venta, movimiento, descuento de stock ni auditoría; los importes guardados no cambian", async () => {
    await reset();
    await admin().collection("salesPolicy").doc(WS).set({ maxDiscountPct: 10 });
    // Venta anterior a la regla: sin campos de precio. Debe quedar tal cual.
    const legacy = { inventoryId: "P1", sku: "SKU", productName: "Producto", quantity: 1, unitPrice: 55, unitCost: 40, totalRevenue: 55, totalCost: 40, profit: 15, route: "R", zone: "", client: "Ana" };
    await admin().collection("sales").doc(WS).collection("records").doc("legacy-0001").set(legacy);
    await signIn(SELLER_EMAIL);

    const o = priced("op-rep-0001", [{ inventoryId: "P1", quantity: 3, unitPrice: 95 }]);
    const a = await registerSaleOrder(WS, o);
    const b = await registerSaleOrder(WS, o);
    const c = await Promise.all([registerSaleOrder(WS, o), registerSaleOrder(WS, o)]);
    expect(a.ok && !a.alreadyRegistered).toBe(true);
    expect(b.ok && b.alreadyRegistered).toBe(true);
    expect(c.every((x) => x.ok)).toBe(true);

    const q = quick("op-rep-q001", 90);
    const qa = await registerSale(WS, q);
    const qb = await registerSale(WS, q);
    expect(qa.ok && !qa.alreadyRegistered).toBe(true);
    expect(qb.ok && qb.alreadyRegistered).toBe(true);

    expect(await adminStock(WS, "P1")).toBe(6);                 // 10 − 3 − 1
    expect(await adminCount("sales", WS)).toBe(3);              // la anterior + 2 nuevas
    // Por id y no por conteo: si algo sobra o falta, el fallo dice exactamente qué movimiento.
    expect((await admin().collection("inventoryMovements").doc(WS).collection("records").get()).docs.map((d) => d.id).sort()).toEqual(["op-rep-0001_m0", "op-rep-q001_m0"]);
    expect((await auditEvents(WS)).map((e) => e.id).sort()).toEqual(["venta_op-rep-0001", "venta_op-rep-q001"]);

    // Bajar la política después no reescribe lo vendido, y el reintento sigue devolviendo la venta original.
    await admin().collection("salesPolicy").doc(WS).set({ maxDiscountPct: 0 });
    const later = await registerSaleOrder(WS, o);
    expect(later.ok && later.alreadyRegistered).toBe(true);
    expect(await saleDoc(WS, "op-rep-0001_0")).toMatchObject({ unitPrice: 95, listPrice: 100, discountPct: 5, priceMaxDiscountPct: 10, totalRevenue: 285 });
    expect(await saleDoc(WS, "legacy-0001")).toEqual(legacy);
    expect(await adminStock(WS, "P1")).toBe(6);
  });
});
