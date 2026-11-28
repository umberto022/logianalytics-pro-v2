import { describe, expect, it } from "vitest";
import {
  DEFAULT_TIME_ZONE, allocateDiscountCents, dayAsLocalDate, dayInZone, displaySaleDay, invoiceDayOf, isDateOnly,
  resolveTimeZone, saleDayFor,
} from "@/lib/businessDay";

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe("zona horaria de la empresa", () => {
  it("usa la zona explícita si es válida, si no la del país, si no la de por defecto", () => {
    expect(resolveTimeZone({ timeZone: "America/Bogota", country: "Chile" })).toBe("America/Bogota");
    expect(resolveTimeZone({ timeZone: "No/Existe", country: "Chile" })).toBe("America/Santiago");
    expect(resolveTimeZone({ country: "República Dominicana" })).toBe("America/Santo_Domingo");
    expect(resolveTimeZone({ country: "Otro" })).toBe(DEFAULT_TIME_ZONE);
    expect(resolveTimeZone(null)).toBe(DEFAULT_TIME_ZONE);
    expect(resolveTimeZone({ timeZone: 5 })).toBe(DEFAULT_TIME_ZONE);
  });
});

describe("día de la venta cerca de medianoche", () => {
  // Santo Domingo es UTC-4 todo el año.
  it("una venta a las 22:30 del 27 en Santo Domingo es del 27, aunque en UTC ya sea 28", () => {
    const instant = new Date("2026-11-28T02:30:00.000Z");
    expect(dayInZone(instant, "America/Santo_Domingo")).toBe("2026-11-27");
    expect(saleDayFor(instant, "America/Santo_Domingo")).toBe("2026-11-27");
    expect(invoiceDayOf(saleDayFor(instant, "America/Santo_Domingo"))).toBe("261127");
  });

  it("un minuto antes y un minuto después de la medianoche local caen en días distintos", () => {
    expect(saleDayFor(new Date("2026-11-28T03:59:00.000Z"), "America/Santo_Domingo")).toBe("2026-11-27");
    expect(saleDayFor(new Date("2026-11-28T04:01:00.000Z"), "America/Santo_Domingo")).toBe("2026-11-28");
  });

  it("cambio de año: 31 de diciembre a las 23:30 locales sigue siendo el año que termina", () => {
    const instant = new Date("2027-01-01T03:30:00.000Z");
    expect(saleDayFor(instant, "America/Santo_Domingo")).toBe("2026-12-31");
    expect(invoiceDayOf("2026-12-31")).toBe("261231");
  });

  it("otra zona da otro día para el mismo instante", () => {
    const instant = new Date("2026-11-28T02:30:00.000Z");
    expect(saleDayFor(instant, "America/Argentina/Buenos_Aires")).toBe("2026-11-27"); // 23:30
    expect(saleDayFor(new Date("2026-11-28T03:30:00.000Z"), "America/Argentina/Buenos_Aires")).toBe("2026-11-28"); // 00:30
  });

  it("la fecha elegida en el formulario es un día calendario: no se convierte de zona", () => {
    const chosen = new Date("2026-11-27"); // medianoche UTC
    expect(isDateOnly(chosen)).toBe(true);
    expect(saleDayFor(chosen, "America/Santo_Domingo")).toBe("2026-11-27");
    expect(saleDayFor(chosen, "Asia/Tokyo")).toBe("2026-11-27");
  });
});

describe("día que muestran los recibos", () => {
  it("venta nueva: el día guardado por el servidor", () => {
    expect(displaySaleDay({ saleDay: "2026-11-27" }, new Date("2026-11-28T02:30:00.000Z"))).toBe("2026-11-27");
  });

  it("venta anterior con fecha de formulario: el día elegido, no el anterior", () => {
    expect(displaySaleDay({}, new Date("2026-10-15"))).toBe("2026-10-15");
  });

  it("venta anterior con instante: el día del dispositivo, como antes", () => {
    const instant = new Date(2026, 9, 15, 21, 0, 0);
    expect(displaySaleDay({}, instant)).toBe("2026-10-15");
    expect(displaySaleDay({ saleDay: "no-es-un-dia" }, instant)).toBe("2026-10-15");
  });

  it("el día se convierte en una fecha local que se formatea como ese mismo día", () => {
    const d = dayAsLocalDate("2026-11-27");
    expect([d.getFullYear(), d.getMonth() + 1, d.getDate()]).toEqual([2026, 11, 27]);
  });
});

describe("reparto del descuento entre líneas", () => {
  it("la suma es exactamente el descuento del subtotal, aunque sobre un centavo", () => {
    // 3 líneas de 33.33 con 10 %: cada una 3.333 → por línea serían 3.33 × 3 = 9.99, el total es 10.00.
    const gross = [3333, 3333, 3333];
    const shares = allocateDiscountCents(gross, 10);
    expect(sum(shares)).toBe(Math.round((sum(gross) * 10) / 100));
    expect(sum(shares)).toBe(1000);
    expect(shares).toEqual([333, 334, 333]);
  });

  it("es determinista y cada línea queda a menos de un centavo de su parte exacta", () => {
    const gross = [1999, 4, 12345, 7, 501];
    const pct = 12.5;
    const a = allocateDiscountCents(gross, pct);
    expect(allocateDiscountCents(gross, pct)).toEqual(a);
    expect(sum(a)).toBe(Math.round((sum(gross) * pct) / 100));
    a.forEach((share, i) => expect(Math.abs(share - (gross[i] * pct) / 100)).toBeLessThanOrEqual(1));
    a.forEach((share, i) => { expect(share).toBeGreaterThanOrEqual(0); expect(share).toBeLessThanOrEqual(gross[i]); });
  });

  it("sin descuento no reparte nada; con 100 % descuenta todo", () => {
    expect(allocateDiscountCents([500, 250], 0)).toEqual([0, 0]);
    expect(allocateDiscountCents([500, 250], -3)).toEqual([0, 0]);
    expect(allocateDiscountCents([500, 250], 100)).toEqual([500, 250]);
  });

  it("una sola línea recibe todo el descuento", () => {
    expect(allocateDiscountCents([40000], 20)).toEqual([8000]);
  });
});
