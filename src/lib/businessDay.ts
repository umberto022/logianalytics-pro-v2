// Día calendario de la empresa. Regla pura, compartida por el servidor y las pantallas.
//
// El recibo (fecha y número) usa el día de la zona horaria de la EMPRESA, no el del servidor (UTC)
// ni el del dispositivo. La zona sale de `timeZone` de la empresa si es válida; si no, del país;
// si no, de la zona por defecto.
//
// Dos clases de fecha de venta:
// - Fecha elegida en el formulario (AAAA-MM-DD): llega como medianoche UTC exacta. Es un día
//   calendario, no un instante: el día es el que se eligió, sin convertir de zona.
// - Instante real (p. ej. la conversión de una solicitud del catálogo): se convierte a la zona de
//   la empresa.

export const DEFAULT_TIME_ZONE = "America/Santo_Domingo";

/** Países que ofrece Configuración → zona principal. Países con varias zonas usan la de la capital. */
const COUNTRY_TIME_ZONE: Record<string, string> = {
  "República Dominicana": "America/Santo_Domingo",
  Venezuela: "America/Caracas",
  Colombia: "America/Bogota",
  "México": "America/Mexico_City",
  Argentina: "America/Argentina/Buenos_Aires",
  Chile: "America/Santiago",
  "Perú": "America/Lima",
  Ecuador: "America/Guayaquil",
  Uruguay: "America/Montevideo",
};

export function isValidTimeZone(tz: unknown): tz is string {
  if (typeof tz !== "string" || tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Zona horaria de la empresa: la explícita si es válida, si no la del país, si no la de por defecto. */
export function resolveTimeZone(company?: { timeZone?: unknown; country?: unknown } | null): string {
  if (isValidTimeZone(company?.timeZone)) return company!.timeZone as string;
  const byCountry = typeof company?.country === "string" ? COUNTRY_TIME_ZONE[company.country] : undefined;
  return byCountry ?? DEFAULT_TIME_ZONE;
}

/** Día calendario (AAAA-MM-DD) de un instante en una zona horaria. */
export function dayInZone(instant: Date, timeZone: string): string {
  const tz = isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(instant);
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** ¿La fecha es un día elegido en el formulario (medianoche UTC exacta) y no un instante? */
export function isDateOnly(d: Date): boolean {
  return d.getTime() % 86_400_000 === 0;
}

/** Día de la venta (AAAA-MM-DD) según la zona de la empresa. */
export function saleDayFor(saleDate: Date, timeZone: string): string {
  return isDateOnly(saleDate) ? saleDate.toISOString().slice(0, 10) : dayInZone(saleDate, timeZone);
}

/** AAAA-MM-DD → AAMMDD, la parte del día del número interno FAC-AAMMDD-XXXX. */
export function invoiceDayOf(day: string): string {
  return `${day.slice(2, 4)}${day.slice(5, 7)}${day.slice(8, 10)}`;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Día que debe mostrar un recibo o un listado para una venta guardada.
 * - Ventas nuevas: el `saleDay` que guardó el servidor.
 * - Ventas anteriores (sin `saleDay`): si la fecha es un día elegido en el formulario, ese día;
 *   si es un instante, el día del dispositivo, como se mostraba antes.
 */
export function displaySaleDay(sale: { saleDay?: unknown }, saleDate: Date): string {
  if (typeof sale.saleDay === "string" && DAY_RE.test(sale.saleDay)) return sale.saleDay;
  if (isDateOnly(saleDate)) return saleDate.toISOString().slice(0, 10);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${saleDate.getFullYear()}-${p(saleDate.getMonth() + 1)}-${p(saleDate.getDate())}`;
}

/** Fecha local a mediodía de un día calendario: al formatearla, cualquier dispositivo muestra ese día. */
export function dayAsLocalDate(day: string): Date {
  return new Date(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)), 12);
}

/**
 * Reparte un descuento porcentual entre líneas, en centavos, de forma que la suma sea exactamente
 * el descuento calculado sobre el subtotal (redondeo del total, no de cada línea). Reparto
 * acumulado: cada línea recibe la diferencia entre el descuento redondeado del acumulado hasta
 * ella y el de la anterior. Es determinista, no depende de qué línea sea la última y ninguna
 * línea se desvía más de un centavo de su parte exacta.
 */
export function allocateDiscountCents(lineGrossCents: number[], pct: number): number[] {
  const rate = Number.isFinite(pct) && pct > 0 ? Math.min(pct, 100) : 0;
  let cumGross = 0;
  let cumDiscount = 0;
  return lineGrossCents.map((gross) => {
    cumGross += gross;
    const upTo = Math.round((cumGross * rate) / 100);
    const share = upTo - cumDiscount;
    cumDiscount = upTo;
    return share;
  });
}
