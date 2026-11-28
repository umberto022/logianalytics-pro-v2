import { NextRequest } from "next/server";
import { z } from "zod";
import { noStoreJson as json } from "@/lib/noStoreJson";
import { authorizeSeller } from "@/lib/salesAuth";
import { registerSaleOrderServer, registerSaleServer } from "@/lib/salesServer";
import { SALE_LIMITS, type SaleErrorCode } from "@/lib/salesShared";
import { PRICE_REASON_MAX } from "@/lib/salePricing";
import { companyTimeZone } from "@/lib/businessDayServer";

export const dynamic = "force-dynamic";

// Registra una venta (normal o rápida) para el workspace del que llama. Requiere un Firebase ID
// token de un usuario Admin o Ventas de una empresa activa. El navegador ya no escribe
// inventario, movimientos ni ventas directamente: aquí el servidor valida y hace todo en una
// sola transacción (ver src/lib/salesServer.ts). El workspace sale SIEMPRE del perfil del token,
// nunca del cuerpo (si el cliente manda otro, se rechaza). El precio unitario del cuerpo es una
// propuesta: la transacción lo contrasta con el precio de lista y la política de la empresa.

const id = z.string().min(1).max(128).regex(/^[^/]+$/);
const operationId = z.string().min(8).max(100).regex(/^[A-Za-z0-9_-]+$/);
const text = (max: number) => z.string().max(max);
const date = z.string().refine((s) => !Number.isNaN(new Date(s).getTime()), "fecha inválida").transform((s) => new Date(s));
const qty = z.number().int().min(1).max(SALE_LIMITS.maxQuantity);
const price = z.number().finite().min(0).max(SALE_LIMITS.maxUnitPrice);
const priceReason = text(PRICE_REASON_MAX).optional();

const orderSchema = z.object({
  kind: z.literal("order"),
  workspaceId: id.optional(),
  operationId,
  items: z.array(z.object({ inventoryId: id, quantity: qty, unitPrice: price })).min(1).max(SALE_LIMITS.maxLines),
  route: text(200), zone: text(80), client: text(300),
  clientRnc: text(40).optional(), clientAddress: text(500).optional(), clientPhone: text(60).optional(),
  clientEmail: text(200).optional(), notes: text(2000).optional(), ncf: text(40).optional(),
  saleDate: date,
  invoiceDay: z.string().regex(/^\d{6}$/).optional(),
  paymentStatus: z.enum(["pagado", "pendiente", "credito"]),
  dueDate: date.optional(),
  priceReason,
});

const quickSchema = z.object({
  kind: z.literal("quick"),
  workspaceId: id.optional(),
  operationId,
  inventoryId: id,
  quantity: qty, unitPrice: price,
  route: text(200), zone: text(80), client: text(300),
  saleDate: date,
  priceReason,
});

const bodySchema = z.discriminatedUnion("kind", [orderSchema, quickSchema]);

const STATUS: Record<SaleErrorCode, number> = {
  unauthenticated: 401, forbidden: 403, invalid: 400, not_found: 404,
  operation_mismatch: 409, insufficient_stock: 409, price_not_allowed: 422, network: 502,
};

export async function POST(req: NextRequest) {
  try {
    const authz = await authorizeSeller(req);
    if (!authz.ok) return authz.response;
    const { db, workspaceId, actor } = authz;

    const raw = await req.text();
    if (raw.length > SALE_LIMITS.maxBodyBytes) {
      return json({ ok: false, code: "invalid", message: "La venta es demasiado grande para registrarla de una sola vez." }, { status: 413 });
    }
    let payload: unknown = null;
    try { payload = JSON.parse(raw); } catch { /* queda null → 400 */ }
    const parsed = bodySchema.safeParse(payload);
    if (!parsed.success) {
      return json({ ok: false, code: "invalid", message: "Los datos de la venta no son válidos. Revisa productos, cantidades y fechas." }, { status: 400 });
    }
    const body = parsed.data;
    if (body.workspaceId && body.workspaceId !== workspaceId) {
      return json({ ok: false, code: "forbidden", message: "No puedes registrar ventas en otra empresa." }, { status: 403 });
    }

    const timeZone = await companyTimeZone(db, workspaceId);
    const result = body.kind === "order"
      ? await registerSaleOrderServer(db, workspaceId, body, actor, { timeZone })
      : await registerSaleServer(db, workspaceId, body, actor, { timeZone });

    if (result.ok) return json(result);
    return json(result, { status: result.code ? STATUS[result.code] : 500 });
  } catch (e) {
    console.error("ventas/registrar:", e);
    return json({ ok: false, message: "No se pudo registrar la venta. Intenta de nuevo; si ya se guardó, no se duplicará." }, { status: 500 });
  }
}
