// Costo, ganancia y margen por perfil, contra los emuladores de Firestore + Auth: las rutas REALES
// /api/inventario/lista y /api/ventas/lista (Admin SDK) —aquí `fetch` se redirige a sus
// handlers—, las funciones REALES del cliente que eligen la fuente según el rol y las
// firestore.rules REALES para el acceso directo. Sin mocks de Firestore. Solo datos ficticios.
//
// Requiere `firebase emulators:start --only firestore,auth --project demo-logianalytics-test`
// (host/puerto por variables de entorno). Ejecutar con `npm run test:integration`.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { signInWithEmailAndPassword } from "firebase/auth";
import { collection, doc, getDoc, getDocs, Timestamp as ClientTimestamp } from "firebase/firestore";
import { Timestamp } from "firebase-admin/firestore";

import { auth, db } from "@/lib/firebase";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import { registerSaleOrder, updateSalePaymentStatus } from "@/lib/firestore/sales";
import { listInventoryForRole, getSalesForRole } from "@/lib/costScopedData";
import { findCostKeys, INVENTORY_PUBLIC_FIELDS, SALE_PUBLIC_FIELDS } from "@/lib/costVisibility";
import { GET as INVENTARIO_GET } from "@/app/api/inventario/lista/route";
import { GET as VENTAS_GET } from "@/app/api/ventas/lista/route";
import { POST as REGISTRAR_POST } from "@/app/api/ventas/registrar/route";
import { POST as REPORTE_POST } from "@/app/api/send-test-report/route";

const WS = "int-costos-ws";              // empresa 1 (uid de su Administración)
const OTHER_WS = "int-costos-other";     // empresa 2
const SELLER = "int-costos-seller";      // Ventas de la empresa 1
const OTHER_SELLER = "int-costos-seller2"; // Ventas de la empresa 2
const LOGISTICA = "int-costos-logistica";
const COMPRAS = "int-costos-compras";
const HUERFANO = "int-costos-sin-perfil"; // cuenta sin perfil en Firestore
const PASSWORD = "clave-ficticia-123!";
const email = (uid: string) => `${uid}@costos.test`;
const ALL_UIDS = [WS, OTHER_WS, SELLER, OTHER_SELLER, LOGISTICA, COMPRAS, HUERFANO];

const DAY = 24 * 60 * 60 * 1000;
const admin = () => getAdminDb();
const itemsCol = (ws: string) => admin().collection("inventory").doc(ws).collection("items");
const salesCol = (ws: string) => admin().collection("sales").doc(ws).collection("records");

const item = (name: string, unitCost: number, salePrice: number, stock: number) => ({
  sku: `SKU-${name}`, name, category: "Cat", color: "", supplier: "Proveedor ficticio",
  currentStock: stock, minStock: 1, maxStock: 100, unitCost, salePrice, leadTimeDays: 7,
  updatedAt: Timestamp.now(),
  priceHistory: [{ date: Timestamp.now(), unitCost: unitCost - 1, salePrice: salePrice - 1 }],
});
const sale = (productName: string, daysAgo: number, client: string) => ({
  inventoryId: "P1", sku: "SKU-x", productName, category: "Cat", quantity: 2,
  unitPrice: 100, unitCost: 37, route: "R1", zone: "Z1", client, paymentStatus: "pendiente",
  saleDate: Timestamp.fromMillis(Date.now() - daysAgo * DAY),
  totalRevenue: 200, totalCost: 74, profit: 126,
});

async function clear(ws: string) {
  for (const col of ["sales", "inventoryMovements"]) {
    const snap = await admin().collection(col).doc(ws).collection("records").get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
  for (const [col, sub] of [["inventory", "items"], ["auditLog", "events"]]) {
    const snap = await admin().collection(col).doc(ws).collection(sub).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
  await admin().collection("salesPolicy").doc(ws).delete();
}

async function seed() {
  for (const ws of [WS, OTHER_WS]) await clear(ws);
  await itemsCol(WS).doc("P1").set(item("Uno", 40, 100, 10));
  await itemsCol(WS).doc("P2").set(item("Dos", 55, 150, 5));
  await itemsCol(OTHER_WS).doc("X1").set(item("Ajeno", 77, 300, 8));
  await salesCol(WS).doc("v-reciente").set(sale("Uno", 1, "Ana"));
  await salesCol(WS).doc("v-semana").set(sale("Dos", 6, "Luis"));
  await salesCol(WS).doc("v-antigua").set(sale("Uno", 45, "Ana"));
  await salesCol(OTHER_WS).doc("v-ajena").set(sale("Ajeno", 1, "Cliente de otra empresa"));
}

// Redirige el fetch del cliente al handler real de cada ruta (mismo contrato HTTP).
async function routeFetch(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(String(input), "http://localhost");
  const { cache: _cache, ...rest } = init ?? {};
  const req = new NextRequest(url, rest as ConstructorParameters<typeof NextRequest>[1]);
  if (url.pathname === "/api/inventario/lista") return INVENTARIO_GET(req);
  if (url.pathname === "/api/ventas/lista") return VENTAS_GET(req);
  if (url.pathname === "/api/ventas/registrar") return REGISTRAR_POST(req);
  if (url.pathname === "/api/send-test-report") return REPORTE_POST(req);
  throw new Error(`Ruta no prevista en la prueba: ${url.pathname}`);
}

async function raw(path: string, token: string | null, method = "GET") {
  const res = await routeFetch(path, { method, headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) as Record<string, unknown>, cache: res.headers.get("Cache-Control") };
}

const signIn = async (uid: string) => (await signInWithEmailAndPassword(auth, email(uid), PASSWORD)).user.getIdToken();
type Row = Record<string, unknown>;
const rows = (r: { json: Record<string, unknown> }, key: "items" | "sales") => r.json[key] as Row[];

beforeAll(async () => {
  vi.stubGlobal("fetch", routeFetch);
  for (const uid of ALL_UIDS) {
    await getAdminAuth().createUser({ uid, email: email(uid), password: PASSWORD }).catch(() => {});
  }
  const users = admin().collection("users");
  await users.doc(WS).set({ email: email(WS), role: "admin", workspaceId: WS, fullName: "Dueña Ficticia" });
  await users.doc(OTHER_WS).set({ email: email(OTHER_WS), role: "admin", workspaceId: OTHER_WS, fullName: "Otra Dueña" });
  await users.doc(SELLER).set({ email: email(SELLER), role: "ventas", workspaceId: WS, fullName: "Vendedora Ficticia" });
  await users.doc(OTHER_SELLER).set({ email: email(OTHER_SELLER), role: "ventas", workspaceId: OTHER_WS, fullName: "Vendedor Ajeno" });
  await users.doc(LOGISTICA).set({ email: email(LOGISTICA), role: "logistica", workspaceId: WS });
  await users.doc(COMPRAS).set({ email: email(COMPRAS), role: "compras", workspaceId: WS });
  await users.doc(HUERFANO).delete();
  await seed();
});

afterAll(async () => {
  for (const ws of [WS, OTHER_WS]) await clear(ws);
  for (const uid of ALL_UIDS) {
    await admin().collection("users").doc(uid).delete().catch(() => {});
    await getAdminAuth().deleteUser(uid).catch(() => {});
  }
  vi.unstubAllGlobals();
});

describe("Ventas recibe inventario y ventas sin costo, ganancia ni margen", () => {
  it("inventario: sin ninguna clave de costo, solo campos permitidos y solo de su empresa", async () => {
    const r = await raw("/api/inventario/lista", await signIn(SELLER));
    expect(r.status).toBe(200);
    expect(r.cache).toContain("no-store");
    const items = rows(r, "items");
    expect(items.map((i) => i.id).sort()).toEqual(["P1", "P2"]);

    expect(findCostKeys(r.json)).toEqual([]);
    const allowed = new Set<string>(["id", ...INVENTORY_PUBLIC_FIELDS]);
    for (const i of items) {
      for (const k of Object.keys(i)) expect(allowed.has(k), `campo inesperado: ${k}`).toBe(true);
      expect(i).not.toHaveProperty("unitCost");
      expect(i).not.toHaveProperty("priceHistory");
    }
    // Ni siquiera el valor del costo aparece en el texto de la respuesta.
    expect(r.text).not.toMatch(/unitCost|priceHistory|profit|totalCost|margin/i);

    // Lo que Ventas necesita para vender sí llega.
    const p1 = items.find((i) => i.id === "P1")!;
    expect(p1).toMatchObject({ name: "Uno", sku: "SKU-Uno", salePrice: 100, currentStock: 10, minStock: 1 });
    expect(typeof p1.updatedAt).toBe("number");
  });

  it("ventas: sin costo, ganancia ni margen, solo de su empresa y dentro del periodo pedido", async () => {
    const token = await signIn(SELLER);
    const r = await raw("/api/ventas/lista?dias=30", token);
    expect(r.status).toBe(200);
    expect(r.cache).toContain("no-store");
    const sales = rows(r, "sales");
    expect(sales.map((s) => s.id)).toEqual(["v-reciente", "v-semana"]); // más reciente primero; sin la de hace 45 días

    expect(findCostKeys(r.json)).toEqual([]);
    const allowed = new Set<string>(["id", ...SALE_PUBLIC_FIELDS]);
    for (const s of sales) {
      for (const k of Object.keys(s)) expect(allowed.has(k), `campo inesperado: ${k}`).toBe(true);
      for (const k of ["unitCost", "totalCost", "profit", "margin", "marginPct"]) expect(s).not.toHaveProperty(k);
    }
    expect(r.text).not.toMatch(/unitCost|totalCost|profit|margin/i);
    expect(sales[0]).toMatchObject({ productName: "Uno", quantity: 2, unitPrice: 100, totalRevenue: 200, client: "Ana", paymentStatus: "pendiente" });
    expect(typeof sales[0].saleDate).toBe("number");

    const semana = await raw("/api/ventas/lista?dias=7", token);
    expect(rows(semana, "sales").map((s) => s.id)).toEqual(["v-reciente", "v-semana"]);
    const dosDias = await raw("/api/ventas/lista?dias=2", token);
    expect(rows(dosDias, "sales").map((s) => s.id)).toEqual(["v-reciente"]);
    const todo = await raw("/api/ventas/lista?dias=180", token);
    expect(rows(todo, "sales").map((s) => s.id)).toEqual(["v-reciente", "v-semana", "v-antigua"]);
    expect(findCostKeys(todo.json)).toEqual([]);
  });

  it("la empresa sale del perfil: no se puede pedir la de otra por la URL ni por cabeceras", async () => {
    const token = await signIn(SELLER);
    const inv = await routeFetch(`/api/inventario/lista?workspaceId=${OTHER_WS}&uid=${OTHER_WS}`, {
      headers: { Authorization: `Bearer ${token}`, "x-workspace-id": OTHER_WS },
    });
    expect(((await inv.json()).items as Row[]).map((i) => i.id).sort()).toEqual(["P1", "P2"]);
    const ven = await routeFetch(`/api/ventas/lista?dias=180&workspaceId=${OTHER_WS}`, {
      headers: { Authorization: `Bearer ${token}`, "x-workspace-id": OTHER_WS },
    });
    const ids = ((await ven.json()).sales as Row[]).map((s) => s.id);
    expect(ids).not.toContain("v-ajena");
    expect(ids).toContain("v-reciente");
  });

  it("aislamiento: Ventas de la otra empresa solo ve lo suyo, también sin costo", async () => {
    const token = await signIn(OTHER_SELLER);
    const inv = await raw("/api/inventario/lista", token);
    expect(rows(inv, "items").map((i) => i.id)).toEqual(["X1"]);
    expect(findCostKeys(inv.json)).toEqual([]);
    const ven = await raw("/api/ventas/lista?dias=180", token);
    expect(rows(ven, "sales").map((s) => s.id)).toEqual(["v-ajena"]);
    expect(findCostKeys(ven.json)).toEqual([]);
  });

  it("las funciones del cliente usan el servidor para Ventas: fechas reconstruidas y costo en cero", async () => {
    await signIn(SELLER);
    const items = await listInventoryForRole(WS, "ventas");
    expect(items.map((i) => i.name)).toEqual(["Dos", "Uno"]); // mismo orden que la lista de siempre
    for (const i of items) {
      expect(i.unitCost).toBe(0);
      expect(i.priceHistory).toBeUndefined();
      expect(i.updatedAt).toBeInstanceOf(ClientTimestamp);
    }
    expect(items.find((i) => i.id === "P2")).toMatchObject({ salePrice: 150, currentStock: 5 });

    const sales = await getSalesForRole(WS, "ventas", 30);
    expect(sales.map((s) => s.id)).toEqual(["v-reciente", "v-semana"]);
    for (const s of sales) {
      expect([s.unitCost, s.totalCost, s.profit]).toEqual([0, 0, 0]);
      expect(s.saleDate).toBeInstanceOf(ClientTimestamp);
      expect(s.totalRevenue).toBe(200);
    }
  });

  it("Ventas ya no lee esos documentos directamente de Firestore", async () => {
    await signIn(SELLER);
    const denied = async (p: Promise<unknown>) => { await expect(p).rejects.toMatchObject({ code: "permission-denied" }); };
    await denied(getDoc(doc(db, "inventory", WS, "items", "P1")));
    await denied(getDocs(collection(db, "inventory", WS, "items")));
    await denied(getDoc(doc(db, "sales", WS, "records", "v-reciente")));
    await denied(getDocs(collection(db, "sales", WS, "records")));
    await denied(getDocs(collection(db, "inventoryMovements", WS, "records")));
  });

  it("Ventas sigue trabajando: vende, ve la venta y el stock nuevos sin costo, y cobra una venta", async () => {
    await signIn(SELLER);
    const r = await registerSaleOrder(WS, {
      operationId: "op-costos-0001",
      items: [{ inventoryId: "P1", quantity: 3, unitPrice: 100 }],
      route: "R1", zone: "Z1", client: "Ana", saleDate: new Date(), paymentStatus: "pendiente",
    });
    expect(r.ok, r.ok ? "" : r.message).toBe(true);

    // La respuesta del registro tampoco trae costo.
    expect(findCostKeys(r)).toEqual([]);

    const items = await listInventoryForRole(WS, "ventas");
    expect(items.find((i) => i.id === "P1")!.currentStock).toBe(7);

    const token = await auth.currentUser!.getIdToken();
    const lista = await raw("/api/ventas/lista?dias=7", token);
    expect(findCostKeys(lista.json)).toEqual([]);
    const nueva = rows(lista, "sales").find((s) => s.id === "op-costos-0001_0")!;
    expect(nueva).toMatchObject({ productName: "Uno", quantity: 3, totalRevenue: 300, listPrice: 100 });
    expect(nueva.registeredBy).toMatchObject({ uid: SELLER, role: "ventas" });
    // El documento guardado sí conserva costo y ganancia para Administración.
    const stored = (await salesCol(WS).doc("op-costos-0001_0").get()).data()!;
    expect(stored).toMatchObject({ unitCost: 40, totalCost: 120, profit: 180 });

    // Cuentas por cobrar: marcar pagada sigue funcionando sin leer el documento.
    const pay = await updateSalePaymentStatus(WS, "op-costos-0001_0", "pagado");
    expect(pay.ok, pay.message).toBe(true);
    const despues = await getSalesForRole(WS, "ventas", 7);
    expect(despues.find((s) => s.id === "op-costos-0001_0")!.paymentStatus).toBe("pagado");
  });
});

describe("Administración conserva el costo y la ganancia", () => {
  it("lee Firestore directamente con todos los campos", async () => {
    await signIn(WS);
    const items = await listInventoryForRole(WS, "admin");
    expect(items.find((i) => i.id === "P1")).toMatchObject({ unitCost: 40, salePrice: 100 });
    expect(items.find((i) => i.id === "P1")!.priceHistory).toHaveLength(1);
    const sales = await getSalesForRole(WS, "admin", 30);
    expect(sales.find((s) => s.id === "v-reciente")).toMatchObject({ unitCost: 37, totalCost: 74, profit: 126 });
  });

  it("las rutas devuelven la misma proyección sin costo sea cual sea el rol", async () => {
    const token = await signIn(WS);
    const inv = await raw("/api/inventario/lista", token);
    expect(inv.status).toBe(200);
    expect(findCostKeys(inv.json)).toEqual([]);
    const ven = await raw("/api/ventas/lista?dias=30", token);
    expect(ven.status).toBe(200);
    expect(findCostKeys(ven.json)).toEqual([]);
  });

  it("Logística y Compras (ven el costo de compra) siguen leyendo el inventario completo", async () => {
    await signIn(LOGISTICA);
    expect((await listInventoryForRole(WS, "logistica")).find((i) => i.id === "P2")!.unitCost).toBe(55);
    await signIn(COMPRAS);
    expect((await listInventoryForRole(WS, "compras")).find((i) => i.id === "P2")!.unitCost).toBe(55);
  });
});

describe("accesos denegados", () => {
  it("sin token o con un token inválido: 401, sin datos", async () => {
    for (const path of ["/api/inventario/lista", "/api/ventas/lista?dias=30"]) {
      for (const token of [null, "token-inventado", ""]) {
        const r = await raw(path, token);
        expect(r.status, `${path} con ${token}`).toBe(401);
        expect(r.json).toMatchObject({ ok: false, code: "unauthenticated" });
        expect(r.json).not.toHaveProperty("items");
        expect(r.json).not.toHaveProperty("sales");
        expect(r.cache).toContain("no-store");
      }
    }
  });

  it("un rol sin acceso a ventas recibe 403 en el historial de ventas", async () => {
    for (const uid of [LOGISTICA, COMPRAS]) {
      const r = await raw("/api/ventas/lista?dias=30", await signIn(uid));
      expect(r.status).toBe(403);
      expect(r.json).toMatchObject({ ok: false, code: "forbidden" });
      expect(r.json).not.toHaveProperty("sales");
      await expect(getSalesForRole(WS, uid === LOGISTICA ? "logistica" : "compras", 30)).rejects.toThrow();
    }
  });

  it("una cuenta sin perfil, con un rol desconocido o sin empresa recibe 403", async () => {
    const huerfano = await signIn(HUERFANO);
    expect((await raw("/api/inventario/lista", huerfano)).status).toBe(403);
    expect((await raw("/api/ventas/lista?dias=30", huerfano)).status).toBe(403);

    const users = admin().collection("users");
    await users.doc(HUERFANO).set({ email: email(HUERFANO), role: "gerente", workspaceId: WS });
    expect((await raw("/api/inventario/lista", huerfano)).status).toBe(403);
    await users.doc(HUERFANO).set({ email: email(HUERFANO), role: "ventas" });
    expect((await raw("/api/inventario/lista", huerfano)).status).toBe(403);
    expect((await raw("/api/ventas/lista?dias=30", huerfano)).status).toBe(403);
    await users.doc(HUERFANO).delete();
  });

  it("con la empresa suspendida nadie recibe datos", async () => {
    const users = admin().collection("users");
    await users.doc(WS).update({ workspaceStatus: "suspended" });
    try {
      for (const uid of [SELLER, WS]) {
        const token = await signIn(uid);
        const inv = await raw("/api/inventario/lista", token);
        expect(inv.status).toBe(403);
        expect(inv.json).not.toHaveProperty("items");
        expect((await raw("/api/ventas/lista?dias=30", token)).status).toBe(403);
      }
    } finally {
      await users.doc(WS).update({ workspaceStatus: "active" });
    }
    expect((await raw("/api/inventario/lista", await signIn(SELLER))).status).toBe(200);
  });

  it("un periodo fuera de rango o mal escrito recibe 400", async () => {
    const token = await signIn(SELLER);
    for (const q of ["", "?dias=0", "?dias=181", "?dias=9999", "?dias=-5", "?dias=1.5", "?dias=abc", "?dias=30%20OR%201"]) {
      const r = await raw(`/api/ventas/lista${q}`, token);
      expect(r.status, q).toBe(400);
      expect(r.json).not.toHaveProperty("sales");
    }
  });

  it("Ventas no puede pedir el reporte por correo, que incluye ganancia y margen", async () => {
    const before = process.env.RESEND_API_KEY;
    process.env.RESEND_API_KEY = "clave-ficticia-de-prueba";
    try {
      for (const uid of [SELLER, LOGISTICA, COMPRAS]) {
        const r = await raw("/api/send-test-report", await signIn(uid), "POST");
        expect(r.status, uid).toBe(403);
      }
    } finally {
      if (before === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = before;
    }
  });
});
