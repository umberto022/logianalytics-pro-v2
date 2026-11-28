import { NextRequest } from "next/server";
import { Timestamp } from "firebase-admin/firestore";
import { z } from "zod";
import { noStoreJson as json } from "@/lib/noStoreJson";
import { authorizeSeller } from "@/lib/salesAuth";
import { auditCol, maxDiscountFromSnap, policyDoc } from "@/lib/salesPolicyServer";
import { fmtPct, normalizeMaxDiscountPct } from "@/lib/salePricing";

export const dynamic = "force-dynamic";

// Política de precios de venta de la empresa del que llama.
//   GET  → Admin o Ventas: descuento máximo vigente para Ventas (0 % si nunca se guardó).
//   PUT  → solo Admin: cambia ese porcentaje. Queda en el registro de auditoría.
// La empresa sale del perfil del token, nunca del cuerpo.

const bodySchema = z.object({ maxDiscountPct: z.number().finite().min(0).max(100) });

export async function GET(req: NextRequest) {
  try {
    const authz = await authorizeSeller(req);
    if (!authz.ok) return authz.response;
    const snap = await policyDoc(authz.db, authz.workspaceId).get();
    return json({ ok: true, ...maxDiscountFromSnap(snap), canEdit: authz.actor.role === "admin" });
  } catch (e) {
    console.error("ventas/politica GET:", e);
    return json({ ok: false, message: "No se pudo leer la política de precios." }, { status: 500 });
  }
}

export async function PUT(req: NextRequest) {
  try {
    const authz = await authorizeSeller(req);
    if (!authz.ok) return authz.response;
    const { db, workspaceId, actor } = authz;
    if (actor.role !== "admin") {
      return json({ ok: false, code: "forbidden", message: "Solo Administración puede cambiar la política de precios." }, { status: 403 });
    }

    const parsed = bodySchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return json({ ok: false, code: "invalid", message: "Escribe un porcentaje entre 0 y 100." }, { status: 400 });
    }
    const maxDiscountPct = normalizeMaxDiscountPct(parsed.data.maxDiscountPct);

    const previous = await db.runTransaction(async (tx) => {
      const ref = policyDoc(db, workspaceId);
      const before = maxDiscountFromSnap(await tx.get(ref));
      const now = Timestamp.now();
      tx.set(ref, { maxDiscountPct, updatedAt: now, updatedBy: { uid: actor.uid, name: actor.name } });
      tx.set(auditCol(db, workspaceId).doc(), {
        action: "sales_policy_update",
        entityId: workspaceId,
        entityName: "Política de precios de venta",
        detail: `Descuento máximo de Ventas: ${before.configured ? `${fmtPct(before.maxDiscountPct)} %` : "sin configurar (0 %)"} → ${fmtPct(maxDiscountPct)} % · cambiado por ${actor.name}`,
        actorUid: actor.uid, actorName: actor.name, actorRole: actor.role,
        createdAt: now,
      });
      return before;
    });

    return json({ ok: true, maxDiscountPct, configured: true, previous: previous.maxDiscountPct, canEdit: true });
  } catch (e) {
    console.error("ventas/politica PUT:", e);
    return json({ ok: false, message: "No se pudo guardar la política de precios." }, { status: 500 });
  }
}
