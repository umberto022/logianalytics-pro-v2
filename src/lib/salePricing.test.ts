import { describe, expect, it } from "vitest";
import {
  allowedRange, appliedDiscountPct, evaluateSalePrice, isOutsideRange, minAllowedCents, normalizeMaxDiscountPct, priceProblemMessage,
} from "@/lib/salePricing";

const money = (v: number) => `RD$${v.toFixed(2)}`;
const MOTIVO = "cliente mayorista, acuerdo anual";
const ventas = (unitPrice: number, listPrice: unknown, maxDiscountPct: unknown = undefined, reason?: string) =>
  evaluateSalePrice({ role: "ventas", unitPrice, listPrice, maxDiscountPct, reason });
const admin = (unitPrice: number, listPrice: unknown, maxDiscountPct: unknown = undefined, reason?: string) =>
  evaluateSalePrice({ role: "admin", unitPrice, listPrice, maxDiscountPct, reason });

describe("política de descuento y rango", () => {
  it("sin política guardada o con un valor inválido, el descuento máximo es 0 %", () => {
    for (const v of [undefined, null, "10", NaN, Infinity, {}]) expect(normalizeMaxDiscountPct(v)).toBe(0);
  });

  it("acota a 0–100 y guarda dos decimales", () => {
    expect(normalizeMaxDiscountPct(-5)).toBe(0);
    expect(normalizeMaxDiscountPct(250)).toBe(100);
    expect(normalizeMaxDiscountPct(12.345)).toBe(12.35);
  });

  it("el precio mínimo se redondea hacia arriba al centavo", () => {
    expect(minAllowedCents(10000, 10)).toBe(9000);
    expect(minAllowedCents(9999, 10)).toBe(9000); // 8999.1 → 9000
    expect(minAllowedCents(3333, 12.5)).toBe(2917); // 2916.375 → 2917
    expect(minAllowedCents(10000, 0)).toBe(10000);
    expect(minAllowedCents(10000, 100)).toBe(0);
  });

  it("el rango va del mínimo al precio de lista, ambos inclusive; sin precio de lista no hay rango", () => {
    expect(allowedRange(100, 10)).toEqual({ min: 90, max: 100 });
    expect(allowedRange(100, undefined)).toEqual({ min: 100, max: 100 });
    expect(allowedRange(undefined, 10)).toBeNull();
    expect([90, 95, 100].map((p) => isOutsideRange(p, 100, 10))).toEqual([false, false, false]);
    expect([89.99, 100.01, 0].map((p) => isOutsideRange(p, 100, 10))).toEqual([true, true, true]);
    expect(isOutsideRange(50, undefined, 10)).toBe(true);
  });
});

describe("rol Ventas", () => {
  it("lista 100 y 10 %: puede cobrar 90.00 y 100.00; 89.99 y 100.01 se rechazan", () => {
    expect(ventas(90, 100, 10)).toMatchObject({ ok: true, listPrice: 100, discountPct: 10, override: false });
    expect(ventas(100, 100, 10)).toMatchObject({ ok: true, listPrice: 100, discountPct: 0, override: false });
    expect(ventas(95.5, 100, 10)).toMatchObject({ ok: true, discountPct: 4.5, override: false });
    expect(ventas(89.99, 100, 10)).toMatchObject({ ok: false, problem: "below_min", listPrice: 100, minPrice: 90, maxPrice: 100, maxDiscountPct: 10 });
    expect(ventas(100.01, 100, 10)).toMatchObject({ ok: false, problem: "above_list", listPrice: 100, minPrice: 90, maxPrice: 100, maxDiscountPct: 10 });
  });

  it("con 0 % solo puede cobrar el precio de lista", () => {
    expect(ventas(100, 100)).toMatchObject({ ok: true, discountPct: 0, override: false });
    expect(ventas(99.99, 100)).toMatchObject({ ok: false, problem: "below_min", minPrice: 100, maxPrice: 100, maxDiscountPct: 0 });
    expect(ventas(100.01, 100)).toMatchObject({ ok: false, problem: "above_list", minPrice: 100, maxPrice: 100 });
    expect(ventas(120, 100)).toMatchObject({ ok: false, problem: "above_list" });
  });

  it("el motivo no le sirve: fuera del rango se rechaza igual", () => {
    expect(ventas(89.99, 100, 10, MOTIVO)).toMatchObject({ ok: false, problem: "below_min" });
    expect(ventas(100.01, 100, 10, MOTIVO)).toMatchObject({ ok: false, problem: "above_list" });
  });

  it("límite con centavos fraccionarios: el mínimo pasa y un centavo menos no", () => {
    expect(ventas(29.17, 33.33, 12.5)).toMatchObject({ ok: true });
    expect(ventas(29.16, 33.33, 12.5)).toMatchObject({ ok: false, problem: "below_min", minPrice: 29.17, maxPrice: 33.33 });
    expect(ventas(33.34, 33.33, 12.5)).toMatchObject({ ok: false, problem: "above_list" });
  });

  it("no puede vender a precio cero, ni con motivo ni con 100 % de descuento", () => {
    expect(ventas(0, 100, 100, MOTIVO)).toMatchObject({ ok: false, problem: "zero_price" });
    expect(ventas(0.01, 100, 100)).toMatchObject({ ok: true, override: false });
    expect(admin(0, 100, 100)).toMatchObject({ ok: false, problem: "reason_required" });
    expect(ventas(0, 100)).toMatchObject({ ok: false, problem: "zero_price" });
  });

  it("sin precio de lista no puede fijar el precio", () => {
    for (const list of [undefined, null, 0, -5, "100", NaN]) {
      expect(ventas(50, list, 50)).toMatchObject({ ok: false, problem: "no_list_price", listPrice: null, minPrice: null, maxPrice: null });
    }
  });
});

describe("rol Administración", () => {
  it("dentro del rango no necesita motivo y no queda marcado", () => {
    expect(admin(100, 100)).toMatchObject({ ok: true, override: false, discountPct: 0 });
    expect(admin(90, 100, 10)).toMatchObject({ ok: true, override: false, discountPct: 10 });
  });

  it("fuera del rango exige motivo: por debajo, por encima y a precio cero", () => {
    for (const price of [89.99, 100.01, 50, 250, 0]) {
      expect(admin(price, 100, 10)).toMatchObject({ ok: false, problem: "reason_required", minPrice: 90, maxPrice: 100 });
      expect(admin(price, 100, 10, "  ok ")).toMatchObject({ ok: false, problem: "reason_required" });
      expect(admin(price, 100, 10, MOTIVO)).toMatchObject({ ok: true, override: true, listPrice: 100 });
    }
    expect(admin(0, 100, 0, MOTIVO)).toMatchObject({ ok: true, override: true, discountPct: 100 });
    expect(admin(120, 100, 0, MOTIVO)).toMatchObject({ ok: true, override: true, discountPct: 0 });
  });

  it("un producto sin precio de lista no tiene rango: también exige motivo", () => {
    expect(admin(50, undefined)).toMatchObject({ ok: false, problem: "reason_required", listPrice: null });
    expect(admin(50, undefined, 0, MOTIVO)).toMatchObject({ ok: true, listPrice: null, discountPct: 0, override: true });
  });
});

describe("descuento aplicado y mensajes", () => {
  it("calcula el descuento con dos decimales y nunca negativo", () => {
    expect(appliedDiscountPct(100, 90)).toBe(10);
    expect(appliedDiscountPct(33.33, 29.17)).toBe(12.48);
    expect(appliedDiscountPct(100, 120)).toBe(0);
    expect(appliedDiscountPct(0, 10)).toBe(0);
  });

  it("explica cómo corregir con el rango permitido y solo habla de precio de lista y descuento", () => {
    const below = ventas(80, 100, 10);
    if (below.ok) throw new Error("debía rechazarse");
    const msg = priceProblemMessage("Agua", below, money);
    expect(msg).toContain("RD$100.00");
    expect(msg).toContain("10 %");
    expect(msg).toContain("entre RD$90.00 y RD$100.00");
    expect(msg).toContain("Sube el precio");
    expect(msg.toLowerCase()).not.toContain("costo");

    const above = ventas(100.01, 100, 10);
    if (above.ok) throw new Error("debía rechazarse");
    expect(priceProblemMessage("Agua", above, money)).toContain("Baja el precio");

    const noDiscount = ventas(80, 100);
    if (noDiscount.ok) throw new Error("debía rechazarse");
    expect(priceProblemMessage("Agua", noDiscount, money)).toContain("solo puedes cobrar RD$100.00");

    const zero = ventas(0, 100);
    if (zero.ok) throw new Error("debía rechazarse");
    expect(priceProblemMessage("Agua", zero, money)).toContain("reservado a Administración");

    const needs = admin(150, 100, 10);
    if (needs.ok) throw new Error("debía pedir motivo");
    const adminMsg = priceProblemMessage("Agua", needs, money);
    expect(adminMsg).toContain("fuera del rango de Ventas (RD$90.00 a RD$100.00)");
    expect(adminMsg).toContain("escribe el motivo");
  });
});
