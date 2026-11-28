import { NextRequest } from "next/server";
import { z } from "zod";
import { noStoreJson as json } from "@/lib/noStoreJson";
import { authorizeSeller } from "@/lib/salesAuth";
import { convertQuoteToSaleServer } from "@/lib/catalogQuoteConvertServer";
import { PRICE_REASON_MAX } from "@/lib/salePricing";
import { companyTimeZone } from "@/lib/businessDayServer";
import type { SaleErrorCode } from "@/lib/salesShared";

export const dynamic = "force-dynamic";

// Convierte una solicitud del catálogo en venta. Solo Administración de una empresa activa con
// el módulo "catalogo" habilitado. La empresa sale del perfil del token; del cuerpo solo se usa
// el id de la solicitud. El control de precio, la auditoría y la idempotencia están en
// src/lib/catalogQuoteConvertServer.ts.

const bodySchema = z.object({
  quoteId: z.string().min(1).max(128).regex(/^[^/]+$/),
  invoiceDay: z.string().regex(/^\d{6}$/).optional(),
  priceReason: z.string().max(PRICE_REASON_MAX).optional(),
});

const STATUS: Record<SaleErrorCode, number> = {
  unauthenticated: 401, forbidden: 403, invalid: 409, not_found: 404,
  operation_mismatch: 409, insufficient_stock: 409, price_not_allowed: 422, network: 502,
};

export async function POST(req: NextRequest) {
  try {
    const authz = await authorizeSeller(req);
    if (!authz.ok) return authz.response;
    const { db, workspaceId, actor } = authz;
    if (actor.role !== "admin") {
      return json({ ok: false, code: "forbidden", message: "Solo Administración puede convertir una solicitud en venta." }, { status: 403 });
    }
    const wsSnap = await db.collection("users").doc(workspaceId).get();
    if (!((wsSnap.data()?.enabledModules ?? []) as string[]).includes("catalogo")) {
      return json({ ok: false, code: "forbidden", message: "El catálogo no está habilitado para esta empresa." }, { status: 403 });
    }

    const parsed = bodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return json({ ok: false, code: "invalid", message: "Solicitud no válida." }, { status: 400 });
    }
    const { quoteId, priceReason } = parsed.data;

    const timeZone = await companyTimeZone(db, workspaceId);
    const result = await convertQuoteToSaleServer(db, workspaceId, quoteId, actor, { priceReason, timeZone });
    if (result.ok) return json(result);
    return json(result, { status: result.code ? STATUS[result.code] : 500 });
  } catch (e) {
    console.error("catalogo/solicitudes/convertir:", e);
    return json({ ok: false, message: "No se pudo convertir la solicitud. Intenta de nuevo; si ya se convirtió, no se duplicará." }, { status: 500 });
  }
}
