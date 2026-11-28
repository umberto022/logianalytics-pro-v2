// Piezas comunes de las rutas /api/inventario/ajustar y /api/compras/recibir.
import type { NextRequest } from "next/server";
import { z } from "zod";
import { noStoreJson as json } from "@/lib/noStoreJson";
import { STOCK_LIMITS, type StockErrorCode, type StockResult } from "@/lib/stockShared";

export const docId = z.string().min(1).max(128).regex(/^[^/]+$/);
export const operationId = z.string().min(8).max(100).regex(/^[A-Za-z0-9_-]+$/);

const STATUS: Record<StockErrorCode, number> = {
  unauthenticated: 401, forbidden: 403, invalid: 400, not_found: 404,
  operation_mismatch: 409, insufficient_stock: 409, over_receipt: 409, order_closed: 409, order_changed: 409,
  network: 502,
};

export const invalid = (message: string, status = 400) => json({ ok: false, code: "invalid", message }, { status });

/** Lee y valida el cuerpo. Devuelve los datos o la respuesta de error ya armada. */
export async function readBody<T extends z.ZodTypeAny>(req: NextRequest, schema: T, invalidMessage: string):
  Promise<{ ok: true; data: z.infer<T> } | { ok: false; response: ReturnType<typeof json> }> {
  const raw = await req.text();
  if (raw.length > STOCK_LIMITS.maxBodyBytes) {
    return { ok: false, response: invalid("La operación es demasiado grande para guardarla de una sola vez.", 413) };
  }
  let payload: unknown = null;
  try { payload = JSON.parse(raw); } catch { /* queda null → 400 */ }
  const parsed = schema.safeParse(payload);
  if (!parsed.success) return { ok: false, response: invalid(invalidMessage) };
  return { ok: true, data: parsed.data };
}

export function respond(result: StockResult) {
  if (result.ok) return json(result);
  return json(result, { status: result.code ? STATUS[result.code] : 500 });
}

export const otherWorkspace = () =>
  json({ ok: false, code: "forbidden", message: "No puedes operar el inventario de otra empresa." }, { status: 403 });

export const serverError = () =>
  json({ ok: false, message: "No se pudo guardar la operación. Intenta de nuevo; si ya se guardó, no se duplicará." }, { status: 500 });
