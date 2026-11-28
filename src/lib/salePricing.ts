// Regla de precio de una venta. Sin dependencias: la usan el servidor (salesServer.ts y
// catalogQuoteConvertServer.ts, que son quienes deciden) y el navegador (solo para avisar antes
// de enviar).
//
// - El precio de lista es `salePrice` del producto, leído por el servidor en la transacción.
// - Ventas puede cobrar dentro de un RANGO CERRADO: desde el precio mínimo (precio de lista menos
//   el descuento máximo de la empresa) hasta el precio de lista, ambos inclusive. Si la empresa no
//   ha guardado una política, el descuento máximo es 0 %: Ventas solo puede cobrar el precio de
//   lista. Ni por debajo del mínimo ni por encima de la lista.
// - Administración puede registrar un precio fuera de ese rango (más bajo, más alto o cero) si
//   indica el motivo. Queda marcado en la venta, con el motivo y quién lo autorizó.
// - El precio cero siempre cuenta como fuera del rango: queda reservado a Administración.
// - Un producto sin precio de lista no tiene rango: Ventas no puede venderlo y Administración
//   necesita indicar el motivo.
//
// Todo se compara en centavos enteros para que los dos límites sean exactos.

export const DEFAULT_MAX_DISCOUNT_PCT = 0;
export const PRICE_REASON_MIN = 5;
export const PRICE_REASON_MAX = 300;

export type SellerRole = "admin" | "ventas";

export const toCents = (n: number) => Math.round(n * 100);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Porcentaje guardado en la política: 0 a 100, con dos decimales. Cualquier otra cosa cuenta como 0. */
export function normalizeMaxDiscountPct(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return DEFAULT_MAX_DISCOUNT_PCT;
  return Math.min(100, Math.max(0, round2(v)));
}

/** ¿El valor sirve como precio de lista? (número finito mayor que cero) */
export function validListPrice(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && toCents(v) > 0;
}

/** Precio mínimo (en centavos) con el descuento máximo. Redondea hacia arriba: nunca regala un centavo. */
export function minAllowedCents(listCents: number, maxDiscountPct: number): number {
  const bp = Math.round(normalizeMaxDiscountPct(maxDiscountPct) * 100); // centésimas de punto porcentual
  return Math.ceil((listCents * (10000 - bp)) / 10000);
}

/** Descuento aplicado respecto del precio de lista, de 0 a 100 con dos decimales. Un precio mayor que el de lista cuenta como 0. */
export function appliedDiscountPct(listPrice: number, unitPrice: number): number {
  const list = toCents(listPrice);
  if (list <= 0) return 0;
  return Math.max(0, round2(((list - toCents(unitPrice)) / list) * 100));
}

/**
 * Rango que Ventas puede cobrar, o null si el producto no tiene precio de lista.
 * `min` y `max` (= precio de lista) son inclusivos.
 */
export function allowedRange(listPrice: unknown, maxDiscountPct: unknown): { min: number; max: number } | null {
  if (!validListPrice(listPrice)) return null;
  const listCents = toCents(listPrice);
  return { min: minAllowedCents(listCents, normalizeMaxDiscountPct(maxDiscountPct)) / 100, max: listCents / 100 };
}

/**
 * ¿El precio queda fuera del rango de Ventas? También cuando no hay precio de lista, y siempre
 * a precio cero: regalar un producto queda reservado a Administración aunque el descuento
 * máximo sea del 100 %.
 */
export function isOutsideRange(unitPrice: number, listPrice: unknown, maxDiscountPct: unknown): boolean {
  const range = allowedRange(listPrice, maxDiscountPct);
  if (!range) return true;
  const cents = toCents(unitPrice);
  return cents <= 0 || cents < toCents(range.min) || cents > toCents(range.max);
}

export type PriceProblem =
  | "zero_price"        // Ventas a precio cero
  | "below_min"         // Ventas por debajo del mínimo
  | "above_list"        // Ventas por encima del precio de lista
  | "no_list_price"     // Ventas con un producto sin precio de lista
  | "reason_required";  // Administración fuera del rango sin motivo

export type PriceCheck =
  | {
      ok: true;
      /** Precio de lista del producto, o null si el producto no lo tiene. */
      listPrice: number | null;
      discountPct: number;
      /** true cuando Administración registró un precio fuera del rango de Ventas (con motivo). */
      override: boolean;
    }
  | {
      ok: false;
      problem: PriceProblem;
      listPrice: number | null;
      /** Límites del rango de Ventas; null si no hay precio de lista. `maxPrice` es el precio de lista. */
      minPrice: number | null;
      maxPrice: number | null;
      maxDiscountPct: number;
    };

export function evaluateSalePrice(input: {
  role: SellerRole;
  unitPrice: number;
  listPrice: unknown;
  maxDiscountPct: unknown;
  reason?: string;
}): PriceCheck {
  const maxDiscountPct = normalizeMaxDiscountPct(input.maxDiscountPct);
  const range = allowedRange(input.listPrice, maxDiscountPct);
  const listPrice = range ? range.max : null;
  const priceCents = toCents(input.unitPrice);
  const fail = (problem: PriceProblem): PriceCheck =>
    ({ ok: false, problem, listPrice, minPrice: range?.min ?? null, maxPrice: range?.max ?? null, maxDiscountPct });
  const discountPct = listPrice === null ? 0 : appliedDiscountPct(listPrice, input.unitPrice);
  const outside = isOutsideRange(input.unitPrice, input.listPrice, maxDiscountPct);

  if (!outside) return { ok: true, listPrice, discountPct, override: false };

  if (input.role === "admin") {
    if ((input.reason ?? "").trim().length < PRICE_REASON_MIN) return fail("reason_required");
    return { ok: true, listPrice, discountPct, override: true };
  }
  if (priceCents <= 0) return fail("zero_price");
  if (!range) return fail("no_list_price");
  return fail(priceCents < toCents(range.min) ? "below_min" : "above_list");
}

/** Texto del porcentaje sin ceros de más: 0, 10, 12.5 */
export const fmtPct = (n: number) => String(round2(n));

/**
 * Explica al usuario cómo corregir el precio. Solo menciona el precio de lista y el descuento
 * permitido: el costo nunca aparece en este mensaje.
 */
export function priceProblemMessage(
  productName: string,
  check: Extract<PriceCheck, { ok: false }>,
  money: (v: number) => string,
): string {
  const p = `"${productName}"`;
  const rango = check.listPrice === null
    ? "el producto no tiene precio de lista"
    : check.maxDiscountPct > 0
      ? `el precio de lista es ${money(check.listPrice)} y tu descuento máximo es ${fmtPct(check.maxDiscountPct)} %, así que puedes cobrar entre ${money(check.minPrice!)} y ${money(check.maxPrice!)}`
      : `el precio de lista es ${money(check.listPrice)} y no tienes descuento autorizado, así que solo puedes cobrar ${money(check.listPrice)}`;
  switch (check.problem) {
    case "zero_price":
      return `${p}: el precio cero está reservado a Administración. Escribe un precio dentro del rango o pide a Administración que registre esta venta.`;
    case "no_list_price":
      return `${p}: el producto no tiene precio de lista. Pide a Administración que lo configure en Inventario o que registre esta venta.`;
    case "below_min":
      return `${p}: ${rango}. Sube el precio o pide a Administración que autorice la venta.`;
    case "above_list":
      return `${p}: ${rango}. Baja el precio o pide a Administración que autorice la venta.`;
    case "reason_required":
      return check.listPrice === null
        ? `${p}: el producto no tiene precio de lista. Para registrar la venta escribe el motivo del precio (al menos ${PRICE_REASON_MIN} caracteres).`
        : `${p}: el precio queda fuera del rango de Ventas (${money(check.minPrice!)} a ${money(check.maxPrice!)}). Para autorizarlo escribe el motivo (al menos ${PRICE_REASON_MIN} caracteres).`;
  }
}
