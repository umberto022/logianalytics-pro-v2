import { describe, expect, it } from "vitest";
import {
  COST_VISIBILITY, canSeeCost, canSeeProfit, ROLES_CON_COSTO, ROLES_CON_GANANCIA,
  INVENTORY_PUBLIC_FIELDS, SALE_PUBLIC_FIELDS, COST_KEYS, pickFields, findCostKeys,
} from "./costVisibility";

describe("matriz de visibilidad de costo y ganancia", () => {
  it("Administración ve costo y ganancia", () => {
    expect(canSeeCost("admin")).toBe(true);
    expect(canSeeProfit("admin")).toBe(true);
  });

  it("Ventas no ve costo ni ganancia", () => {
    expect(canSeeCost("ventas")).toBe(false);
    expect(canSeeProfit("ventas")).toBe(false);
  });

  it("Compras ve el costo de compra pero no la ganancia", () => {
    expect(canSeeCost("compras")).toBe(true);
    expect(canSeeProfit("compras")).toBe(false);
  });

  it("Logística ve el costo de compra pero no la ganancia", () => {
    expect(canSeeCost("logistica")).toBe(true);
    expect(canSeeProfit("logistica")).toBe(false);
  });

  it("solo Administración ve la ganancia", () => {
    expect(ROLES_CON_GANANCIA).toEqual(["admin"]);
  });

  it("la lista de roles con costo sale de la matriz", () => {
    expect([...ROLES_CON_COSTO].sort()).toEqual(["admin", "compras", "logistica"]);
  });

  it("ningún rol ve la ganancia sin ver el costo", () => {
    for (const v of Object.values(COST_VISIBILITY)) expect(v.profit && !v.cost).toBe(false);
  });

  it("un rol desconocido, vacío o ausente no ve nada", () => {
    for (const r of ["", "gerente", "ADMIN", "toString", "__proto__", null, undefined]) {
      expect(canSeeCost(r)).toBe(false);
      expect(canSeeProfit(r)).toBe(false);
    }
  });
});

describe("proyección sin costo", () => {
  it("las listas de campos permitidos no incluyen ninguna clave de costo", () => {
    for (const k of COST_KEYS) {
      expect(INVENTORY_PUBLIC_FIELDS as readonly string[]).not.toContain(k);
      expect(SALE_PUBLIC_FIELDS as readonly string[]).not.toContain(k);
    }
  });

  it("pickFields copia solo lo permitido y descarta lo demás", () => {
    const doc = {
      sku: "A-1", name: "Caja", salePrice: 200, unitCost: 80, currentStock: 3,
      priceHistory: [{ unitCost: 70, salePrice: 190 }], campoNuevo: "x", imageUrl: undefined,
    };
    const out = pickFields(doc, INVENTORY_PUBLIC_FIELDS);
    expect(out).toEqual({ sku: "A-1", name: "Caja", salePrice: 200, currentStock: 3 });
    expect(findCostKeys(out)).toEqual([]);
  });

  it("pickFields de una venta quita costo y ganancia y conserva el importe", () => {
    const sale = { productName: "Caja", quantity: 2, unitPrice: 200, unitCost: 80, totalRevenue: 400, totalCost: 160, profit: 240 };
    expect(pickFields(sale, SALE_PUBLIC_FIELDS)).toEqual({ productName: "Caja", quantity: 2, unitPrice: 200, totalRevenue: 400 });
  });

  it("pickFields no copia propiedades heredadas", () => {
    const heredado = Object.create({ sku: "heredado" }) as Record<string, unknown>;
    expect(pickFields(heredado, INVENTORY_PUBLIC_FIELDS)).toEqual({});
  });

  it("findCostKeys encuentra claves de costo a cualquier profundidad", () => {
    expect(findCostKeys({ a: 1, items: [{ id: "x", unitCost: 1 }, { nested: { profit: 2 } }] }))
      .toEqual(["items[0].unitCost", "items[1].nested.profit"]);
    expect(findCostKeys({ a: 1, items: [{ id: "x", salePrice: 1 }] })).toEqual([]);
    expect(findCostKeys(null)).toEqual([]);
  });
});
