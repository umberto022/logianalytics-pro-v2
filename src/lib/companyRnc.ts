/** Solo comprueba formato; no certifica inscripción ni habilitación ante DGII. */
export function normalizeCompanyRnc(value: string): string | null {
  const normalized = value.trim().replace(/[\s-]/g, "");
  return /^(?:\d{9}|\d{11})$/.test(normalized) ? normalized : null;
}
