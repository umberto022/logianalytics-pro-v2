// Conversión de una solicitud del catálogo en VENTA, en el servidor (Admin SDK). La llama
// /api/catalogo/solicitudes/convertir, que ya verificó token, rol, empresa y módulo.
//
// Es una venta definitiva: crea las líneas de venta y sus movimientos, descuenta el inventario y
// marca la solicitud como convertida, todo en una sola transacción. Por eso pasa por el mismo
// control que /api/ventas/registrar (src/lib/salePricing.ts): precio de lista del producto y
// política de la empresa leídos aquí, quién la registró y evento de auditoría.
//
// - Sin conversión parcial: si falta stock de cualquier producto no se escribe nada.
// - Idempotencia: la solicitud ya `convertida` devuelve la venta existente; además los ids de los
//   documentos salen del id de la solicitud, así que una repetición no puede crear otros.
// - Importes: la línea guarda el precio NETO (ya con el descuento del catálogo) como precio
//   aplicado e ingreso, para que recibo, reportes y cierre de caja coincidan con lo que paga el
//   cliente. El precio bruto de la solicitud queda en `grossUnitPrice`. La suma de las líneas es
//   el total de productos de la solicitud (el envío no forma parte de la venta).
//   El control compara con el precio de lista ese precio neto. Si queda fuera del rango de
//   Ventas, Administración debe indicar el motivo para convertir.
import { FieldValue, Timestamp, type Firestore, type DocumentSnapshot } from "firebase-admin/firestore";
import { SaleError, buildInvoiceNumber, fmtMoney, type SaleActor, type SaleFailure } from "@/lib/salesShared";
import { DEFAULT_TIME_ZONE, allocateDiscountCents, dayInZone, invoiceDayOf } from "@/lib/businessDay";
import { auditCol, maxDiscountFromSnap, policyDoc } from "@/lib/salesPolicyServer";
import { auditDetail, checkPrices, priceFields, toFailure } from "@/lib/salesServer";

export type QuoteConvertResult =
  | { ok: true; message: string; saleOrderId: string; invoiceNumber?: string; alreadyConverted?: boolean }
  | SaleFailure;

interface QuoteLine {
  inventoryId: string; sku: string; productName: string; category: string;
  variantLabel?: string; quantity: number; unitPriceCents: number;
}

const quoteDoc = (db: Firestore, ws: string, id: string) => db.collection("catalogQuotes").doc(ws).collection("records").doc(id);
const salesCol = (db: Firestore, ws: string) => db.collection("sales").doc(ws).collection("records");
const movCol = (db: Firestore, ws: string) => db.collection("inventoryMovements").doc(ws).collection("records");
const itemDoc = (db: Firestore, ws: string, id: string) => db.collection("inventory").doc(ws).collection("items").doc(id);

export async function convertQuoteToSaleServer(
  db: Firestore, ws: string, quoteId: string, actor: SaleActor,
  // `timeZone`: zona de la empresa (la resuelve la ruta). `now`: solo para pruebas.
  opts: { priceReason?: string; timeZone?: string; now?: Date } = {},
): Promise<QuoteConvertResult> {
  try {
    const saleOrderId = `cq-${quoteId}`;
    const reason = (opts.priceReason ?? "").trim();

    return await db.runTransaction(async (tx): Promise<QuoteConvertResult> => {
      const qRef = quoteDoc(db, ws, quoteId);
      const qSnap = await tx.get(qRef);
      if (!qSnap.exists) throw new SaleError("Solicitud no encontrada", "not_found");
      const quote = qSnap.data()!;

      if (quote.status === "convertida") {
        return {
          ok: true, alreadyConverted: true, saleOrderId: (quote.saleOrderId as string) ?? saleOrderId,
          message: "Esta solicitud ya había sido convertida a venta.",
        };
      }
      if (quote.status !== "confirmado") {
        throw new SaleError(`La solicitud debe estar "confirmado" antes de convertir (estado actual: ${quote.status})`, "invalid");
      }
      if (quote.totalCents === undefined) {
        throw new SaleError(`Falta cotizar el envío antes de convertir — el total todavía está "por cotizar".`, "invalid");
      }
      const lines = (quote.items ?? []) as QuoteLine[];
      if (lines.length === 0) throw new SaleError("La solicitud no tiene productos.", "invalid");

      // Leer cada producto una vez y validar existencias sumando lo pedido por producto.
      const needed = new Map<string, number>();
      for (const it of lines) needed.set(it.inventoryId, (needed.get(it.inventoryId) ?? 0) + it.quantity);
      const productIds = Array.from(needed.keys());
      const snaps = new Map<string, DocumentSnapshot>();
      const read = await tx.getAll(...productIds.map((id) => itemDoc(db, ws, id)));
      productIds.forEach((id, i) => snaps.set(id, read[i]));
      const { maxDiscountPct } = maxDiscountFromSnap(await tx.get(policyDoc(db, ws)));

      const insufficient: string[] = [];
      for (const id of productIds) {
        const snap = snaps.get(id)!;
        const name = lines.find((l) => l.inventoryId === id)!.productName;
        if (!snap.exists) { insufficient.push(`"${name}" ya no existe en inventario`); continue; }
        const stock = snap.data()!.currentStock as number;
        if (stock < needed.get(id)!) insufficient.push(`"${name}" (disponible ${stock}, pedido ${needed.get(id)})`);
      }
      if (insufficient.length > 0) {
        throw new SaleError(
          `No se puede convertir: falta stock de ${insufficient.join(", ")}. Reponé el inventario y reintentá, o cancelá/ajustá la solicitud — no se vende parcialmente para no descuadrar el descuento/anticipo.`,
          "insufficient_stock",
        );
      }

      // Precio efectivo de cada línea (con el descuento del catálogo) contra el precio de lista y la política.
      const catalogDiscountPct = Number(quote.discountPct) > 0 ? Number(quote.discountPct) : 0;
      const effectivePrice = (cents: number) => Math.round(cents * (1 - catalogDiscountPct / 100)) / 100;
      const checks = checkPrices(actor, maxDiscountPct, reason, lines.map((it) => ({
        inventoryId: it.inventoryId, name: it.productName,
        unitPrice: effectivePrice(it.unitPriceCents), listPrice: snaps.get(it.inventoryId)!.data()!.salePrice,
      })));

      // Neto por línea en centavos. El descuento de la solicitud se calculó sobre el subtotal
      // (src/lib/catalogPricing.ts), así que se reparte con el mismo criterio: reparto acumulado
      // (allocateDiscountCents), cuya suma es exactamente ese descuento. Así la suma de las líneas
      // es el total de productos de la solicitud sin ajustar ninguna línea a mano.
      const grossCents = lines.map((it) => it.quantity * it.unitPriceCents);
      const discountShares = allocateDiscountCents(grossCents, catalogDiscountPct);
      const netCents = grossCents.map((g, i) => g - discountShares[i]);
      const productsTotalCents = quote.productsTotalCents as number | undefined;
      if (typeof productsTotalCents === "number" && productsTotalCents !== netCents.reduce((a, b) => a + b, 0)) {
        // La solicitud guardada no coincide con sus propias líneas: no se registra una venta que no cuadra.
        throw new SaleError("Los importes de la solicitud no cuadran con sus productos. Revisa la solicitud antes de convertirla.", "invalid");
      }

      const now = opts.now ? Timestamp.fromDate(opts.now) : Timestamp.now();
      // Día del recibo: el de la empresa en el momento de convertir (no el del servidor ni el del dispositivo).
      const saleDay = dayInZone(now.toDate(), opts.timeZone ?? DEFAULT_TIME_ZONE);
      const invoiceNumber = buildInvoiceNumber(invoiceDayOf(saleDay), quoteId);
      // El anticipo ya cobrado vive en quote.payments[]; aquí solo se refleja el saldo para que
      // Cuentas por Cobrar sepa cuánto falta. "credito" (no "pendiente") para que aparezca allí.
      const balanceDueCents = (quote.balanceDueCents as number | undefined) ?? 0;
      const paymentStatus = balanceDueCents > 0 ? "credito" : "pagado";

      lines.forEach((it, i) => {
        const data = snaps.get(it.inventoryId)!.data()!;
        const unitCost = data.unitCost as number;
        const grossUnitPrice = it.unitPriceCents / 100;
        const unitPrice = effectivePrice(it.unitPriceCents);
        const totalRevenue = netCents[i] / 100;
        const totalCost = it.quantity * unitCost;
        tx.set(salesCol(db, ws).doc(`${saleOrderId}_${i}`), {
          saleOrderId, invoiceNumber,
          inventoryId: it.inventoryId, sku: it.sku, productName: it.productName, category: it.category,
          quantity: it.quantity, unitPrice, unitCost,
          ...priceFields(checks[i], maxDiscountPct, reason, actor, now),
          catalogDiscountPct, grossUnitPrice, catalogDiscountCents: discountShares[i],
          route: quote.deliveryMethod === "retiro" ? "Retiro en tienda" : `Entrega - ${quote.zone ?? ""}`,
          zone: quote.zone ?? (quote.deliveryMethod === "retiro" ? "Retiro" : ""),
          client: quote.customerName,
          clientPhone: quote.customerPhone,
          clientAddress: quote.address ?? "",
          notes: [it.variantLabel, quote.customerNote].filter(Boolean).join(" · "),
          paymentStatus,
          saleDate: now, saleDay,
          totalRevenue, totalCost, profit: Math.round(netCents[i] - totalCost * 100) / 100,
          quoteId,
          advanceAmountCents: (quote.advanceAmountCents as number | undefined) ?? 0,
          balanceDueCents,
          deliveryStatus: "pendiente",
        });
        tx.set(movCol(db, ws).doc(`${saleOrderId}_m${i}`), {
          inventoryId: it.inventoryId, sku: it.sku, productName: it.productName,
          movementType: "sale", quantity: -it.quantity,
          reference: `Catálogo ${quoteId.slice(-6)}`,
          note: `${it.productName} x${it.quantity} @ ${fmtMoney(unitPrice)} (solicitud ${quote.publicRef})`,
          createdAt: now,
        });
      });
      for (const id of productIds) {
        const stock = snaps.get(id)!.data()!.currentStock as number;
        tx.update(itemDoc(db, ws, id), { currentStock: stock - needed.get(id)!, updatedAt: now });
      }

      tx.update(qRef, {
        status: "convertida",
        saleOrderId,
        updatedAt: now,
        history: FieldValue.arrayUnion({
          action: "convertida", by: actor.name || "sistema", at: now,
          note: `${lines.length} ítem(s) vendidos`,
        }),
      });

      const total = netCents.reduce((a, b) => a + b, 0) / 100;
      tx.set(auditCol(db, ws).doc(`venta_${saleOrderId}`), {
        action: "sale_register",
        entityId: saleOrderId,
        entityName: invoiceNumber,
        detail: auditDetail(
          `Venta de ${lines.length} producto(s) desde la solicitud ${quote.publicRef} · Total ${fmtMoney(total)}`,
          actor, checks, reason,
        ),
        actorUid: actor.uid, actorName: actor.name, actorRole: actor.role,
        createdAt: now,
      });

      return { ok: true, message: "Venta registrada a partir de la solicitud.", saleOrderId, invoiceNumber };
    });
  } catch (e: unknown) {
    return toFailure(e);
  }
}
