import {
  collection, doc, getDoc, getDocs, query, orderBy, updateDoc,
  Timestamp, arrayUnion,
} from "firebase/firestore";
import { db, auth } from "@/lib/firebase";
import type { CatalogQuote, CatalogQuoteStatus, CatalogSettings } from "@/types";
import { computeCartPricing } from "@/lib/catalogPricing";

const quotesCol = (uid: string) => collection(db, "catalogQuotes", uid, "records");
const quoteDoc = (uid: string, id: string) => doc(db, "catalogQuotes", uid, "records", id);

export async function listQuotes(uid: string): Promise<CatalogQuote[]> {
  const q = query(quotesCol(uid), orderBy("createdAt", "desc"));
  const snap = await getDocs(q);
  return snap.docs.map((d) => ({ id: d.id, ...d.data() } as CatalogQuote));
}

export async function getQuote(uid: string, quoteId: string): Promise<CatalogQuote | null> {
  const snap = await getDoc(quoteDoc(uid, quoteId));
  if (!snap.exists()) return null;
  return { id: snap.id, ...snap.data() } as CatalogQuote;
}

function fmtBy(by: string) {
  return by || "sistema";
}

/**
 * Preparar/repreparar la cotización: fija envío (o lo deja "por cotizar"),
 * recalcula descuento/anticipo con la MISMA función que usó la solicitud
 * pública (computeCartPricing), e incrementa `revision`. Si el cliente ya
 * había aceptado una revisión anterior, `acceptedVersion` queda vieja a
 * propósito — la UI debe mostrar "el cliente aceptó la versión N, esta es la M".
 */
export async function prepareQuote(
  uid: string,
  quoteId: string,
  params: { shippingCents?: number; settings: CatalogSettings; by: string }
): Promise<{ ok: boolean; message: string }> {
  try {
    const quote = await getQuote(uid, quoteId);
    if (!quote) return { ok: false, message: "Solicitud no encontrada" };

    const pricing = computeCartPricing(
      quote.items.map((it) => ({ unitPriceCents: it.unitPriceCents, quantity: it.quantity })),
      {
        customerType: quote.customerType,
        discountRule: params.settings.discountRule,
        advanceRule: params.settings.advanceRule,
        shippingCents: params.shippingCents,
      }
    );

    await updateDoc(quoteDoc(uid, quoteId), {
      shippingCents: pricing.shippingCents ?? null,
      totalCents: pricing.totalCents ?? null,
      subtotalCents: pricing.subtotalCents,
      discountCents: pricing.discountCents,
      discountPct: pricing.discountPct,
      productsTotalCents: pricing.productsTotalCents,
      requiresAdvance: pricing.requiresAdvance,
      advancePct: pricing.advancePct ?? null,
      advanceAmountCents: pricing.advanceAmountCents,
      balanceDueCents: pricing.balanceDueCents ?? null,
      status: "preparada" as CatalogQuoteStatus,
      revision: (quote.revision ?? 1) + 1,
      updatedAt: Timestamp.now(),
      history: arrayUnion({
        action: "preparada", by: fmtBy(params.by), at: Timestamp.now(),
        note: pricing.shippingCents !== undefined ? "Envío cotizado" : "Envío pendiente",
      }),
    });
    return { ok: true, message: "Cotización preparada" };
  } catch (e: unknown) {
    return { ok: false, message: e instanceof Error ? e.message : "Error desconocido" };
  }
}

/** Marca que Stefany abrió/envió el mensaje de WhatsApp — acción manual explícita, nunca automática. */
export async function markQuoteSent(uid: string, quoteId: string, by: string): Promise<{ ok: boolean; message: string }> {
  try {
    await updateDoc(quoteDoc(uid, quoteId), {
      status: "enviada" as CatalogQuoteStatus,
      updatedAt: Timestamp.now(),
      history: arrayUnion({ action: "enviada", by: fmtBy(by), at: Timestamp.now() }),
    });
    return { ok: true, message: "Marcada como enviada" };
  } catch (e: unknown) {
    return { ok: false, message: e instanceof Error ? e.message : "Error" };
  }
}

export async function markQuoteAccepted(uid: string, quoteId: string, by: string): Promise<{ ok: boolean; message: string }> {
  try {
    const quote = await getQuote(uid, quoteId);
    if (!quote) return { ok: false, message: "Solicitud no encontrada" };
    const nextStatus: CatalogQuoteStatus = quote.requiresAdvance ? "pendiente_anticipo" : "aceptada";
    await updateDoc(quoteDoc(uid, quoteId), {
      status: nextStatus,
      acceptedVersion: quote.revision,
      updatedAt: Timestamp.now(),
      history: arrayUnion({ action: "aceptada", by: fmtBy(by), at: Timestamp.now(), note: `Versión ${quote.revision}` }),
    });
    return { ok: true, message: "Aceptación registrada" };
  } catch (e: unknown) {
    return { ok: false, message: e instanceof Error ? e.message : "Error" };
  }
}

export async function registerQuoteAdvance(
  uid: string,
  quoteId: string,
  params: { amountCents: number; method?: string; note?: string; by: string }
): Promise<{ ok: boolean; message: string }> {
  try {
    const quote = await getQuote(uid, quoteId);
    if (!quote) return { ok: false, message: "Solicitud no encontrada" };
    const paidSoFar = (quote.payments ?? []).reduce((s, p) => s + p.amountCents, 0) + params.amountCents;
    const advanceMet = quote.advanceAmountCents !== undefined && paidSoFar >= quote.advanceAmountCents;

    await updateDoc(quoteDoc(uid, quoteId), {
      payments: arrayUnion({
        amountCents: params.amountCents, method: params.method ?? "", note: params.note ?? "",
        recordedBy: fmtBy(params.by), recordedAt: Timestamp.now(),
      }),
      ...(advanceMet ? { status: "confirmado" as CatalogQuoteStatus } : {}),
      updatedAt: Timestamp.now(),
      history: arrayUnion({
        action: "anticipo_registrado", by: fmtBy(params.by), at: Timestamp.now(),
        note: `${params.method ?? ""} ${params.note ?? ""}`.trim() || "",
      }),
    });
    return { ok: true, message: advanceMet ? "Anticipo registrado — pedido confirmado" : "Anticipo registrado" };
  } catch (e: unknown) {
    return { ok: false, message: e instanceof Error ? e.message : "Error" };
  }
}

/** Confirmar sin anticipo (pago contra entrega — cliente frecuente sin pedido grande). */
export async function markQuoteConfirmed(uid: string, quoteId: string, by: string): Promise<{ ok: boolean; message: string }> {
  try {
    await updateDoc(quoteDoc(uid, quoteId), {
      status: "confirmado" as CatalogQuoteStatus,
      updatedAt: Timestamp.now(),
      history: arrayUnion({ action: "confirmado", by: fmtBy(by), at: Timestamp.now() }),
    });
    return { ok: true, message: "Pedido confirmado" };
  } catch (e: unknown) {
    return { ok: false, message: e instanceof Error ? e.message : "Error" };
  }
}

export async function cancelQuote(uid: string, quoteId: string, by: string, note?: string): Promise<{ ok: boolean; message: string }> {
  try {
    await updateDoc(quoteDoc(uid, quoteId), {
      status: "cancelada" as CatalogQuoteStatus,
      updatedAt: Timestamp.now(),
      history: arrayUnion({ action: "cancelada", by: fmtBy(by), at: Timestamp.now(), note: note ?? "" }),
    });
    return { ok: true, message: "Solicitud cancelada" };
  } catch (e: unknown) {
    return { ok: false, message: e instanceof Error ? e.message : "Error" };
  }
}

/**
 * Convierte una cotización confirmada en Venta. Lo hace el SERVIDOR
 * (/api/catalogo/solicitudes/convertir, Admin SDK), igual que el registro de ventas: una sola
 * transacción revalida existencias, aplica el control de precio de la empresa, crea la venta y
 * sus movimientos, descuenta el inventario, marca la solicitud como convertida y deja el evento
 * de auditoría (ver src/lib/catalogQuoteConvertServer.ts).
 *
 * - Solo Administración. Doble clic o reintento no duplican: la solicitud ya convertida devuelve
 *   la venta existente.
 * - SIN conversión parcial: si cualquier ítem no tiene existencias suficientes, no se crea
 *   ninguna venta ni se toca el inventario.
 * - Exige que el envío ya esté cotizado (total definido).
 *
 * `params.by` se conserva por compatibilidad: quién convierte lo decide el servidor con el token.
 */
export async function convertQuoteToSale(
  uid: string,
  quoteId: string,
  params: { by: string; priceReason?: string }
): Promise<{ ok: boolean; message: string; saleOrderId?: string; code?: string }> {
  try {
    const user = auth.currentUser;
    if (!user) return { ok: false, code: "unauthenticated", message: "Inicia sesión para convertir la solicitud." };
    const token = await user.getIdToken();
    const d = new Date();
    const invoiceDay = `${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
    const res = await fetch("/api/catalogo/solicitudes/convertir", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ quoteId, invoiceDay, ...(params.priceReason?.trim() ? { priceReason: params.priceReason.trim() } : {}) }),
    });
    const json = await res.json().catch(() => null);
    if (json && typeof json === "object" && "ok" in json) {
      return json as { ok: boolean; message: string; saleOrderId?: string; code?: string };
    }
    return { ok: false, message: "Respuesta inesperada del servidor. Revisa la solicitud antes de reintentar." };
  } catch {
    return { ok: false, code: "network", message: "No se pudo conectar con el servidor. Reintenta: si ya se convirtió, no se duplicará." };
  }
}
