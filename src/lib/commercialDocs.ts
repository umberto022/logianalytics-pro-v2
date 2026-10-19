// Documentos comerciales INTERNOS (recibos y cotizaciones). Ninguno es un
// comprobante fiscal: no usan NCF/e-NCF ni se emiten ante la DGII. Los números
// se derivan de datos ya guardados (no hay contador ni escritura nueva), así
// reabrir o reimprimir siempre da el mismo número y nunca duplica nada.

/**
 * Hasta octubre 2026 `registerSaleOrder` fabricaba un "NCF" local con el
 * formato B01|B02 + AAMMDD + 8 caracteres del id de la venta (17 caracteres).
 * Un NCF real tiene 11 (B01 + 8 dígitos) o 13 (E31 + 10 dígitos), así que ese
 * patrón identifica con seguridad los números inventados por el sistema.
 */
export function isLegacyGeneratedNcf(ncf?: string | null): boolean {
  return !!ncf && /^B0[12]\d{6}[A-Z0-9]{8}$/.test(ncf.trim());
}

/** NCF que escribió una persona a mano; undefined si no hay o si lo fabricó el sistema. */
export function declaredNcf(ncf?: string | null): string | undefined {
  const v = (ncf ?? "").trim();
  if (!v || isLegacyGeneratedNcf(v)) return undefined;
  return v;
}

/**
 * Número interno del comprobante de venta. Reusa el sufijo del número guardado
 * (FAC-AAMMDD-XXXX → VTA-AAMMDD-XXXX). El prefijo es neutro a propósito: el
 * mismo documento se titula "Recibo" si la venta está pagada y "Comprobante de
 * venta" si queda saldo, y el número no debe cambiar al marcarla como pagada.
 */
export function receiptNumber(storedInvoiceNumber: string): string {
  return storedInvoiceNumber.replace(/^FAC-/, "VTA-");
}

/** Número interno de cotización: la referencia corta de la solicitud + la revisión vigente. */
export function quoteDocNumber(quote: { publicRef: string; revision?: number }): string {
  return `COT-${quote.publicRef}-R${quote.revision ?? 1}`;
}

export const NON_FISCAL_NOTICE = "Documento comercial interno · No es un comprobante fiscal";

export function escapeHtml(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
