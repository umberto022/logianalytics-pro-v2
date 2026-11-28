import { NextRequest } from "next/server";
import { z } from "zod";
import { authorizeStockOperator } from "@/lib/stockAuth";
import { receivePurchaseOrderServer } from "@/lib/stockServer";
import { STOCK_LIMITS } from "@/lib/stockShared";
import { docId, operationId, otherWorkspace, readBody, respond, serverError } from "@/lib/stockRoute";

export const dynamic = "force-dynamic";

// Recepción (total o parcial) de una orden de compra del workspace del que llama. Requiere un
// Firebase ID token de Admin o Logística de una empresa activa (las órdenes de insumos, solo
// Admin). Existencias, movimientos, la orden y la auditoría se guardan en una sola transacción
// (ver src/lib/stockServer.ts). Cada línea trae lo que se recibe AHORA; lo pendiente lo decide el
// servidor leyendo la orden dentro de la transacción.

const text = (max: number) => z.string().max(max).optional();

const bodySchema = z.object({
  workspaceId: docId.optional(),
  operationId,
  orderId: docId,
  lines: z.array(z.object({
    index: z.number().int().min(0).max(10_000),
    inventoryId: docId,
    quantity: z.number().finite().min(0).max(STOCK_LIMITS.maxQuantity),
    serialNumber: text(STOCK_LIMITS.maxText),
    batchCode: text(STOCK_LIMITS.maxText),
    receiptPhotoUrl: text(STOCK_LIMITS.maxUrl),
  })).min(1).max(STOCK_LIMITS.maxLines),
});

export async function POST(req: NextRequest) {
  try {
    const authz = await authorizeStockOperator(req, "recepcion");
    if (!authz.ok) return authz.response;
    const { db, workspaceId, actor } = authz;

    const body = await readBody(req, bodySchema, "Los datos de la recepción no son válidos. Revisa las cantidades.");
    if (!body.ok) return body.response;
    if (body.data.workspaceId && body.data.workspaceId !== workspaceId) return otherWorkspace();

    return respond(await receivePurchaseOrderServer(db, workspaceId, body.data, actor));
  } catch (e) {
    console.error("compras/recibir:", e);
    return serverError();
  }
}
