// Cuadre del descuento del catálogo con varias líneas y día del recibo según la zona horaria de la
// empresa, contra el emulador de Firestore (Admin SDK, funciones reales del servidor, sin mocks).
//
// Requiere `firebase emulators:start --only firestore,auth --project demo-logianalytics-test`.
import { beforeAll, describe, expect, it } from "vitest";
import { Timestamp } from "firebase-admin/firestore";
import { getAdminDb } from "@/lib/firebase-admin";
import { convertQuoteToSaleServer } from "@/lib/catalogQuoteConvertServer";
import { registerSaleOrderServer, registerSaleServer } from "@/lib/salesServer";
import { companyTimeZone } from "@/lib/businessDayServer";
import { computeCartPricing } from "@/lib/catalogPricing";
import { dayAsLocalDate, displaySaleDay, invoiceDayOf } from "@/lib/businessDay";
import { receiptNumber } from "@/lib/commercialDocs";
import type { SaleActor } from "@/lib/salesShared";

const WS = "int-recibo-ws";          // empresa en República Dominicana (UTC-4)
const WS_AR = "int-recibo-ar";       // empresa en Argentina (UTC-3)
const WS_SIN = "int-recibo-sin";     // empresa sin datos registrados
const ADMIN: SaleActor = { uid: WS, name: "Dueña Ficticia", role: "admin" };
const MOTIVO = "Descuento por volumen del catálogo (prueba)";
const db = () => getAdminDb();
const col = (c: string, ws: string) => db().collection(c).doc(ws).collection(c === "inventory" ? "items" : c === "auditLog" ? "events" : "records");

const product = (name: string, salePrice: number, stock: number) => ({
  sku: `SKU-${name}`, name, category: "Prueba", unitCost: 10, salePrice, currentStock: stock, minStock: 1,
  createdAt: new Date(), updatedAt: new Date(),
});
const line = (inventoryId: string, quantity: number, unitPriceCents: number) => ({
  inventoryId, sku: `SKU-${inventoryId}`, productName: inventoryId, category: "Prueba", quantity, unitPriceCents,
});

/** Solicitud confirmada con los importes que calcula el catálogo: descuento redondeado sobre el SUBTOTAL. */
async function seedQuote(ws: string, id: string, lines: ReturnType<typeof line>[], pct: number, paid: boolean) {
  const subtotalCents = lines.reduce((s, l) => s + l.quantity * l.unitPriceCents, 0);
  const discountCents = Math.round((subtotalCents * pct) / 100);
  const productsTotalCents = subtotalCents - discountCents;
  await col("catalogQuotes", ws).doc(id).set({
    publicRef: `REF-${id}`, status: "confirmado", items: lines, customerName: "Cliente Ficticio", customerPhone: "+18095550100",
    deliveryMethod: "retiro", subtotalCents, discountPct: pct, discountCents, productsTotalCents,
    shippingCents: 0, totalCents: productsTotalCents,
    advanceAmountCents: paid ? productsTotalCents : 0, balanceDueCents: paid ? 0 : productsTotalCents,
    createdAt: Timestamp.now(), updatedAt: Timestamp.now(), history: [],
  });
  return { subtotalCents, discountCents, productsTotalCents };
}
const salesOf = async (ws: string, quoteId: string) =>
  (await col("sales", ws).where("quoteId", "==", quoteId).get()).docs.map((d) => ({ id: d.id, ...d.data() } as Record<string, any>)).sort((a, b) => a.id.localeCompare(b.id));
const cents = (v: number) => Math.round(v * 100);

async function wipe(ws: string) {
  for (const c of ["sales", "inventoryMovements", "catalogQuotes", "inventory", "auditLog"]) {
    const snap = await col(c, ws).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
  await db().collection("salesPolicy").doc(ws).delete();
}

beforeAll(async () => {
  for (const ws of [WS, WS_AR, WS_SIN]) await wipe(ws);
  await db().collection("users").doc(WS).set({ role: "admin", workspaceId: WS, companyId: "int-recibo-co", email: "duena@recibo.test" });
  await db().collection("companies").doc("int-recibo-co").set({ name: "Empresa Ficticia", country: "República Dominicana", ownerId: WS });
  await db().collection("users").doc(WS_AR).set({ role: "admin", workspaceId: WS_AR, companyId: "int-recibo-co-ar", email: "duena-ar@recibo.test" });
  await db().collection("companies").doc("int-recibo-co-ar").set({ name: "Empresa Ficticia AR", country: "Argentina", ownerId: WS_AR });
  await db().collection("users").doc(WS_SIN).set({ role: "admin", workspaceId: WS_SIN, email: "duena-sin@recibo.test" });
  for (const id of ["A", "B", "C"]) await col("inventory", WS).doc(id).set(product(id, 33.33, 50));
  await col("inventory", WS).doc("D").set(product("D", 100, 50));
  await col("inventory", WS_AR).doc("A").set(product("A", 100, 50));
});

describe("descuento del catálogo con varias líneas y un centavo por repartir", () => {
  // 3 líneas de 33.33: subtotal 99.99; 10 % = 9.999 → descuento 10.00; total de productos 89.99.
  // Redondeando línea por línea serían 3 × 3.33 = 9.99 de descuento y 90.00 de total: sobra un centavo.
  const LINES = [line("A", 1, 3333), line("B", 1, 3333), line("C", 1, 3333)];

  it("el caso de prueba realmente deja un centavo por repartir, igual que lo calcula el catálogo", () => {
    const perLine = LINES.map((l) => Math.round(l.quantity * l.unitPriceCents * 0.1)).reduce((a, b) => a + b, 0);
    expect(perLine).toBe(999);
    const totals = computeCartPricing(
      LINES.map((l) => ({ quantity: l.quantity, unitPriceCents: l.unitPriceCents })) as Parameters<typeof computeCartPricing>[0],
      {
        customerType: "recurrente" as Parameters<typeof computeCartPricing>[1]["customerType"],
        discountRule: { minQty: 3, pct: 10, appliesToShipping: false },
        advanceRule: { pct: 50, largeOrderThresholdCents: 10_000_000, thresholdAfterDiscountExcludingShipping: true },
        shippingCents: 0,
      },
    );
    expect(totals.discountCents).toBe(1000);
    expect(totals.productsTotalCents).toBe(8999);
  });

  it("caso a crédito: las líneas suman el total de productos y cuadran recibo, cuentas por cobrar y rentabilidad", async () => {
    const q = await seedQuote(WS, "q-credito", LINES, 10, false);
    expect(q).toEqual({ subtotalCents: 9999, discountCents: 1000, productsTotalCents: 8999 });

    const r = await convertQuoteToSaleServer(db(), WS, "q-credito", ADMIN, { priceReason: MOTIVO, timeZone: await companyTimeZone(db(), WS) });
    expect(r.ok).toBe(true);
    const sales = await salesOf(WS, "q-credito");
    expect(sales).toHaveLength(3);

    // Reparto consistente: 3.33 + 3.34 + 3.33 = 10.00 (el centavo no se pierde ni se duplica).
    expect(sales.map((s) => s.catalogDiscountCents)).toEqual([333, 334, 333]);
    expect(sales.map((s) => cents(s.totalRevenue))).toEqual([3000, 2999, 3000]);
    expect(sales.reduce((a, s) => a + s.catalogDiscountCents, 0)).toBe(q.discountCents);
    const net = sales.reduce((a, s) => a + cents(s.totalRevenue), 0);
    expect(net).toBe(q.productsTotalCents); // 89.99

    // Recibo: el total de cada línea es el importe guardado; el total del recibo es el neto.
    const receiptTotal = sales.reduce((a, s) => a + cents(s.quoteId ? s.totalRevenue : s.quantity * s.unitPrice), 0);
    expect(receiptTotal).toBe(8999);
    // Cuentas por cobrar: el saldo es el mismo neto.
    expect(sales.every((s) => s.paymentStatus === "credito" && s.balanceDueCents === 8999)).toBe(true);
    // Rentabilidad: ingreso − costo = ganancia, línea por línea y en total.
    for (const s of sales) expect(cents(s.profit)).toBe(cents(s.totalRevenue) - cents(s.totalCost));
    expect(sales.reduce((a, s) => a + cents(s.profit), 0)).toBe(8999 - 3000);
    // Bruto conservado: 33.33 por unidad.
    expect(sales.every((s) => s.grossUnitPrice === 33.33 && s.catalogDiscountPct === 10)).toBe(true);
    // Auditoría con el total neto.
    const audit = (await col("auditLog", WS).doc("venta_cq-q-credito").get()).data()!;
    expect(audit.detail).toContain("89.99");
  });

  it("caso pagado: el cierre de caja (ventas pagadas) suma el mismo neto", async () => {
    await seedQuote(WS, "q-pagado", LINES, 10, true);
    const r = await convertQuoteToSaleServer(db(), WS, "q-pagado", ADMIN, { priceReason: MOTIVO });
    expect(r.ok).toBe(true);
    const sales = await salesOf(WS, "q-pagado");
    expect(sales.every((s) => s.paymentStatus === "pagado")).toBe(true);
    expect(sales.reduce((a, s) => a + cents(s.totalRevenue), 0)).toBe(8999);
  });

  it("repetir la conversión no cambia el reparto ni duplica líneas", async () => {
    const before = await salesOf(WS, "q-credito");
    const again = await convertQuoteToSaleServer(db(), WS, "q-credito", ADMIN, { priceReason: MOTIVO });
    expect(again).toMatchObject({ ok: true, alreadyConverted: true });
    expect(await salesOf(WS, "q-credito")).toEqual(before);
  });

  it("cantidades y precios distintos: sigue cuadrando al centavo", async () => {
    const lines = [line("A", 3, 3333), line("B", 7, 1999), line("C", 1, 5), line("D", 2, 10000)];
    const q = await seedQuote(WS, "q-mixta", lines, 12.5, false);
    const r = await convertQuoteToSaleServer(db(), WS, "q-mixta", ADMIN, { priceReason: MOTIVO });
    expect(r.ok).toBe(true);
    const sales = await salesOf(WS, "q-mixta");
    expect(sales.reduce((a, s) => a + cents(s.totalRevenue), 0)).toBe(q.productsTotalCents);
    expect(sales.reduce((a, s) => a + s.catalogDiscountCents, 0)).toBe(q.discountCents);
    sales.forEach((s, i) => {
      const exact = (lines[i].quantity * lines[i].unitPriceCents * 12.5) / 100;
      expect(Math.abs(s.catalogDiscountCents - exact)).toBeLessThanOrEqual(1);
    });
  });

  it("una solicitud cuyos importes no cuadran con sus líneas no se convierte ni escribe nada", async () => {
    await seedQuote(WS, "q-rota", LINES, 10, false);
    await col("catalogQuotes", WS).doc("q-rota").update({ productsTotalCents: 9000 });
    const stock = (await col("inventory", WS).doc("A").get()).data()!.currentStock;
    const r = await convertQuoteToSaleServer(db(), WS, "q-rota", ADMIN, { priceReason: MOTIVO });
    expect(r).toMatchObject({ ok: false, code: "invalid" });
    expect(await salesOf(WS, "q-rota")).toHaveLength(0);
    expect((await col("inventory", WS).doc("A").get()).data()!.currentStock).toBe(stock);
    expect((await col("catalogQuotes", WS).doc("q-rota").get()).data()!.status).toBe("confirmado");
  });
});

describe("día y número del recibo según la zona horaria de la empresa", () => {
  it("resuelve la zona de cada empresa; sin datos usa la de por defecto", async () => {
    expect(await companyTimeZone(db(), WS)).toBe("America/Santo_Domingo");
    expect(await companyTimeZone(db(), WS_AR)).toBe("America/Argentina/Buenos_Aires");
    expect(await companyTimeZone(db(), WS_SIN)).toBe("America/Santo_Domingo");
    expect(await companyTimeZone(db(), "int-recibo-no-existe")).toBe("America/Santo_Domingo");
  });

  it("conversión a las 22:30 del 27 (ya es 28 en UTC): recibo del 27", async () => {
    await seedQuote(WS, "q-noche", [line("D", 1, 10000)], 0, true);
    const now = new Date("2026-11-28T02:30:00.000Z");
    const r = await convertQuoteToSaleServer(db(), WS, "q-noche", ADMIN, { timeZone: await companyTimeZone(db(), WS), now });
    expect(r).toMatchObject({ ok: true, invoiceNumber: "FAC-261127-OCHE" });
    const [sale] = await salesOf(WS, "q-noche");
    expect(sale.saleDay).toBe("2026-11-27");
    expect(sale.invoiceNumber).toBe("FAC-261127-OCHE");
    expect(receiptNumber(sale.invoiceNumber)).toBe("VTA-261127-OCHE");
    // El recibo muestra ese día en cualquier dispositivo.
    const shown = dayAsLocalDate(displaySaleDay(sale, sale.saleDate.toDate()));
    expect([shown.getFullYear(), shown.getMonth() + 1, shown.getDate()]).toEqual([2026, 11, 27]);
  });

  it("un minuto después de la medianoche local el recibo ya es del 28", async () => {
    await seedQuote(WS, "q-madrugada", [line("D", 1, 10000)], 0, true);
    const r = await convertQuoteToSaleServer(db(), WS, "q-madrugada", ADMIN, { timeZone: "America/Santo_Domingo", now: new Date("2026-11-28T04:01:00.000Z") });
    expect(r.ok).toBe(true);
    expect((await salesOf(WS, "q-madrugada"))[0]).toMatchObject({ saleDay: "2026-11-28", invoiceNumber: "FAC-261128-GADA" });
  });

  it("el mismo instante es otro día para una empresa en otra zona", async () => {
    await seedQuote(WS_AR, "q-ar", [line("A", 1, 10000)], 0, true);
    const now = new Date("2026-11-28T03:30:00.000Z"); // 23:30 del 27 en Santo Domingo, 00:30 del 28 en Buenos Aires
    const r = await convertQuoteToSaleServer(db(), WS_AR, "q-ar", { ...ADMIN, uid: WS_AR }, { timeZone: await companyTimeZone(db(), WS_AR), now });
    expect(r.ok).toBe(true);
    expect((await salesOf(WS_AR, "q-ar"))[0].saleDay).toBe("2026-11-28");
  });

  it("venta normal con fecha elegida en el formulario: el recibo usa ese día y no el que envíe el navegador", async () => {
    const r = await registerSaleOrderServer(db(), WS, {
      operationId: "op-recibo-0001", items: [{ inventoryId: "D", quantity: 1, unitPrice: 100 }],
      route: "Ruta ficticia", zone: "", client: "Cliente Ficticio", saleDate: new Date("2026-11-27"), paymentStatus: "pagado",
      invoiceDay: "261126", // un navegador en UTC-4 calculaba el día anterior
    }, ADMIN, { timeZone: "America/Santo_Domingo" });
    expect(r).toMatchObject({ ok: true, invoiceNumber: "FAC-261127-0001" });
    const sale = (await col("sales", WS).doc("op-recibo-0001_0").get()).data()!;
    expect(sale).toMatchObject({ saleDay: "2026-11-27", invoiceNumber: "FAC-261127-0001" });

    // Reintento de la misma operación: mismo número, sin duplicar.
    const again = await registerSaleOrderServer(db(), WS, {
      operationId: "op-recibo-0001", items: [{ inventoryId: "D", quantity: 1, unitPrice: 100 }],
      route: "Ruta ficticia", zone: "", client: "Cliente Ficticio", saleDate: new Date("2026-11-27"), paymentStatus: "pagado",
    }, ADMIN, { timeZone: "America/Santo_Domingo" });
    expect(again).toMatchObject({ ok: true, invoiceNumber: "FAC-261127-0001" });
  });

  it("venta rápida: guarda el día de la venta", async () => {
    const r = await registerSaleServer(db(), WS, {
      operationId: "op-recibo-rapida-0002", inventoryId: "D", quantity: 1, unitPrice: 100,
      route: "Ruta ficticia", zone: "", client: "Cliente Ficticio", saleDate: new Date("2026-11-27"),
    }, ADMIN, { timeZone: "America/Santo_Domingo" });
    expect(r.ok).toBe(true);
    const snap = await col("sales", WS).where("saleDay", "==", "2026-11-27").get();
    expect(snap.docs.some((d) => d.data().quantity === 1 && !d.data().saleOrderId && !d.data().quoteId)).toBe(true);
  });

  it("los recibos anteriores se conservan: número guardado intacto y fecha sin correrse de día", async () => {
    // Venta histórica tal como se guardaba: sin `saleDay`, con su número y la fecha del formulario (medianoche UTC).
    await col("sales", WS).doc("historica_0").set({
      saleOrderId: "historica", invoiceNumber: "FAC-261014-RICA", inventoryId: "D", sku: "SKU-D", productName: "D", category: "Prueba",
      quantity: 1, unitPrice: 100, unitCost: 10, route: "Ruta", zone: "", client: "Cliente", paymentStatus: "pagado",
      saleDate: Timestamp.fromDate(new Date("2026-10-15")), totalRevenue: 100, totalCost: 10, profit: 90,
    });
    const sale = (await col("sales", WS).doc("historica_0").get()).data()!;
    expect(sale.invoiceNumber).toBe("FAC-261014-RICA");   // el número guardado no se recalcula
    expect(sale.saleDay).toBeUndefined();
    expect(displaySaleDay(sale, sale.saleDate.toDate())).toBe("2026-10-15"); // la fecha mostrada es el día elegido
    expect(invoiceDayOf(displaySaleDay(sale, sale.saleDate.toDate()))).toBe("261015");
  });
});
