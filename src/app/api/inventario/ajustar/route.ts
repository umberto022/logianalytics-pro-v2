import { NextRequest } from "next/server";
import { z } from "zod";
import { authorizeStockOperator } from "@/lib/stockAuth";
import { adjustStockServer } from "@/lib/stockServer";
import { STOCK_LIMITS } from "@/lib/stockShared";
import { docId, operationId, otherWorkspace, readBody, respond, serverError } from "@/lib/stockRoute";

export const dynamic = "force-dynamic";

// Ajuste de stock (entrada, salida o ajuste) de un producto del workspace del que llama. Requiere
// un Firebase ID token de Admin o Logística de una empresa activa. Existencias, movimiento y
// auditoría se guardan en una sola transacción (ver src/lib/stockServer.ts). El workspace sale
// SIEMPRE del perfil del token; si el cuerpo trae otro, se rechaza.

const bodySchema = z.object({
  workspaceId: docId.optional(),
  operationId,
  inventoryId: docId,
  delta: z.number().int().min(-STOCK_LIMITS.maxQuantity).max(STOCK_LIMITS.maxQuantity).refine((n) => n !== 0),
  note: z.string().max(STOCK_LIMITS.maxNote),
  type: z.enum(["purchase", "sale", "adjustment"]),
});

export async function POST(req: NextRequest) {
  try {
    const authz = await authorizeStockOperator(req, "ajuste");
    if (!authz.ok) return authz.response;
    const { db, workspaceId, actor } = authz;

    const body = await readBody(req, bodySchema, "Los datos del ajuste no son válidos. Revisa el producto y la cantidad.");
    if (!body.ok) return body.response;
    if (body.data.workspaceId && body.data.workspaceId !== workspaceId) return otherWorkspace();

    return respond(await adjustStockServer(db, workspaceId, body.data, actor));
  } catch (e) {
    console.error("inventario/ajustar:", e);
    return serverError();
  }
}
