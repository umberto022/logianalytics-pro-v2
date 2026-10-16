import { createHash } from "crypto";
import type { Firestore } from "firebase-admin/firestore";
import type { Company, Sale } from "@/types";
import type { InvoiceDraft } from "./mapper";

export class InvoiceReservationError extends Error {
  constructor(message: string, public status: number, public invoiceId?: string) {
    super(message);
    this.name = "InvoiceReservationError";
  }
}

/** Solo reserva local: nunca llamar a Alanube dentro de una transacción que puede repetirse. */
export async function reserveInvoice(db: Firestore, input: {
  workspaceId: string;
  companyId: string;
  saleOrderId?: string;
  sales: Sale[];
  eCfType: "31" | "32";
  draft: InvoiceDraft;
}) {
  const { workspaceId, companyId, saleOrderId, sales, eCfType, draft } = input;
  const saleIds = sales.map((sale) => sale.id).sort();
  if (!saleIds.length || saleIds.length > 1000 || new Set(saleIds).size !== saleIds.length) {
    throw new InvoiceReservationError("La venta debe contener entre 1 y 1000 líneas distintas", 422);
  }
  const key = saleOrderId ? `order:${saleOrderId}` : `sale:${saleIds.join(":")}`;
  const invoiceId = createHash("sha256").update(key).digest("hex");
  const invoices = db.collection("electronicInvoices").doc(workspaceId).collection("records");
  const invoiceRef = invoices.doc(invoiceId);
  const companyRef = db.collection("companies").doc(companyId);

  const eNcf = await db.runTransaction(async (tx) => {
    const existing = await tx.get(invoiceRef);
    if (existing.exists) {
      throw new InvoiceReservationError("Esta venta ya tiene un comprobante reservado. Revisa su estado antes de volver a emitir", 409, existing.id);
    }
    // También protege los comprobantes anteriores, cuyos IDs eran aleatorios,
    // y las emisiones parciales de una orden. Cualquier intento previo exige revisión.
    if (saleOrderId) {
      const priorOrder = await tx.get(invoices.where("saleOrderId", "==", saleOrderId).limit(1));
      if (!priorOrder.empty) {
        throw new InvoiceReservationError("La orden ya tiene un comprobante. Revisa su estado antes de volver a emitir", 409, priorOrder.docs[0].id);
      }
    }
    for (let offset = 0; offset < saleIds.length; offset += 30) {
      const priorLines = await tx.get(invoices.where("saleIds", "array-contains-any", saleIds.slice(offset, offset + 30)).limit(1));
      if (!priorLines.empty) {
        throw new InvoiceReservationError("Una línea de esta venta ya tiene un comprobante. Revisa su estado antes de volver a emitir", 409, priorLines.docs[0].id);
      }
    }
    const company = await tx.get(companyRef);
    const range = (company.data()?.eCfSequences as Company["eCfSequences"])?.[eCfType];
    if (!range || !Number.isSafeInteger(range.nextNumber) || !Number.isSafeInteger(range.rangeEnd)
      || range.nextNumber < 1 || range.rangeEnd > 9999999999 || range.nextNumber > range.rangeEnd) {
      throw new InvoiceReservationError(`No hay un rango válido disponible de e-NCF para el tipo ${eCfType}. Revisa Configuración`, 422);
    }
    const number = `E${eCfType}${String(range.nextNumber).padStart(10, "0")}`;
    const now = new Date();
    // Ambas escrituras se confirman juntas: si el borrador falla, no se consume número.
    tx.update(companyRef, { [`eCfSequences.${eCfType}.nextNumber`]: range.nextNumber + 1 });
    tx.create(invoiceRef, {
      ...(saleOrderId ? { saleOrderId } : {}),
      saleIds, eCfType, status: "borrador", eNcf: number,
      ...(draft.buyerRnc ? { buyerRnc: draft.buyerRnc } : {}),
      buyerName: draft.buyerName, totalAmount: draft.totalAmount,
      itbis: draft.itbis, currency: draft.currency,
      createdAt: now, updatedAt: now,
    });
    return number;
  });
  return { invoiceRef, eNcf };
}
