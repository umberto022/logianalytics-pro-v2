import { NextRequest, NextResponse } from "next/server";
import { getAdminDb, getAdminAuth } from "@/lib/firebase-admin";
import { getAlanubeConfig, alanubeCreateInvoice, AlanubeError } from "@/lib/einvoicing/alanube";
import { buildAlanubePayload, buildInvoiceDraft } from "@/lib/einvoicing/mapper";
import { defaultECfType } from "@/lib/firestore/einvoicing";
import type { Company, ECfType, Sale } from "@/types";
import { z } from "zod";
import { reserveInvoice, InvoiceReservationError } from "@/lib/einvoicing/reserveInvoice";

const emissionSchema = z.object({
  saleOrderId: z.string().min(1).max(128).regex(/^[^/]+$/).optional(),
  saleId: z.string().min(1).max(128).regex(/^[^/]+$/).optional(),
  eCfType: z.enum(["31", "32"]).optional(),
}).refine((body) => Boolean(body.saleOrderId) !== Boolean(body.saleId));

// Los otros endpoints/mapeos aún no están armados.
function isEmittableType(t: ECfType): t is "31" | "32" {
  return t === "31" || t === "32";
}

// Emite un e-CF (Alanube → DGII) para una venta ya registrada.
// Requiere: Firebase ID token del caller (rol admin o ventas de su workspace),
// ALANUBE_API_KEY configurada en el server, y un rango de e-NCF autorizado
// por DGII cargado en Configuración para el tipo de comprobante pedido.
export async function POST(req: NextRequest) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!token) return NextResponse.json({ error: "No autenticado" }, { status: 401 });

  try {
    const decoded = await getAdminAuth().verifyIdToken(token);
    const db = getAdminDb();

    const callerSnap = await db.collection("users").doc(decoded.uid).get();
    if (!callerSnap.exists) return NextResponse.json({ error: "Perfil no encontrado" }, { status: 404 });
    const callerProfile = callerSnap.data()!;
    const role = callerProfile.role as string;
    if (role !== "admin" && role !== "ventas") {
      return NextResponse.json({ error: "Sin permiso para emitir facturas" }, { status: 403 });
    }
    const workspaceId = (callerProfile.workspaceId as string | undefined) ?? decoded.uid;

    const parsed = emissionSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: "Indica una sola venta u orden válida y un tipo de e-CF soportado (31 o 32)" }, { status: 400 });
    }
    let { saleOrderId } = parsed.data;
    const { saleId, eCfType: requestedType } = parsed.data;

    // ── 1. Cargar la(s) línea(s) de venta ──────────────────────────────────
    const recordsCol = db.collection("sales").doc(workspaceId).collection("records");
    let sales: Sale[];
    if (saleOrderId) {
      const snap = await recordsCol.where("saleOrderId", "==", saleOrderId).get();
      if (snap.empty) return NextResponse.json({ error: "Venta no encontrada" }, { status: 404 });
      sales = snap.docs.map((d) => ({ ...d.data(), id: d.id } as Sale));
    } else {
      const snap = await recordsCol.doc(saleId!).get();
      if (!snap.exists) return NextResponse.json({ error: "Venta no encontrada" }, { status: 404 });
      const sale = { ...snap.data(), id: snap.id } as Sale;
      if (sale.saleOrderId) {
        saleOrderId = sale.saleOrderId;
        const order = await recordsCol.where("saleOrderId", "==", saleOrderId).get();
        sales = order.docs.map((d) => ({ ...d.data(), id: d.id } as Sale));
      } else {
        sales = [sale];
      }
    }

    // Preparar y validar montos antes de reservar numeración.
    if (!sales.length || sales.some((sale) => !Number.isFinite(sale.totalRevenue)
      || sale.totalRevenue <= 0 || !Number.isFinite(sale.quantity) || sale.quantity <= 0
      || !Number.isFinite(sale.unitPrice) || sale.unitPrice <= 0)) {
      return NextResponse.json({ error: "La venta contiene cantidades o montos inválidos" }, { status: 422 });
    }

    // ── 3. Cargar datos fiscales de la empresa ──────────────────────────────
    // El perfil de empresa cuelga del admin dueño del workspace, no de cada empleado.
    const ownerSnap = await db.collection("users").doc(workspaceId).get();
    const companyId = ownerSnap.data()?.companyId as string | undefined;
    if (!companyId) {
      return NextResponse.json(
        { error: "Falta registrar los datos de la empresa en Configuración antes de facturar" },
        { status: 422 }
      );
    }
    const companySnap = await db.collection("companies").doc(companyId).get();
    if (!companySnap.exists) {
      return NextResponse.json({ error: "Empresa no encontrada" }, { status: 404 });
    }
    const company = { id: companySnap.id, ...companySnap.data() } as Company;
    if (!company.rif) {
      return NextResponse.json({ error: "Falta el RNC de la empresa en Configuración" }, { status: 422 });
    }

    const eCfType = requestedType ?? defaultECfType(sales[0].clientRnc);
    if (!isEmittableType(eCfType)) {
      return NextResponse.json({ error: `Tipo de e-CF "${eCfType}" aún no soportado` }, { status: 400 });
    }

    // ── 4. Alanube configurada ──────────────────────────────────────────────
    const alanubeConfig = getAlanubeConfig();
    if (!alanubeConfig) {
      return NextResponse.json(
        { error: "Facturación electrónica no configurada — falta ALANUBE_API_KEY en el servidor" },
        { status: 503 }
      );
    }

    const draft = buildInvoiceDraft({ company, eNcf: "", eCfType, sales });
    if (!Number.isFinite(draft.totalAmount) || !Number.isFinite(draft.itbis)) {
      return NextResponse.json({ error: "El total de la venta no es válido" }, { status: 422 });
    }
    const { invoiceRef: draftRef, eNcf } = await reserveInvoice(db, {
      workspaceId, companyId, saleOrderId, sales, eCfType, draft,
    });
    // ── 7. Enviar a Alanube ──────────────────────────────────────────────────
    try {
      const payload = buildAlanubePayload({ company, eNcf, eCfType, sales });
      const response = await alanubeCreateInvoice(alanubeConfig, payload, eCfType);
      await draftRef.update({
        status: "enviado",
        trackId: response.trackId ?? null,
        securityCode: response.securityCode ?? null,
        printUrl: response.printUrl ?? null,
        updatedAt: new Date(),
      });
      return NextResponse.json({ ok: true, invoiceId: draftRef.id, eNcf, response });
    } catch (e) {
      const message = e instanceof AlanubeError ? e.message : e instanceof Error ? e.message : "Error desconocido";
      await draftRef.update({ status: "error", errorMessage: `${message}. No vuelvas a emitir sin consultar el estado en Alanube`, updatedAt: new Date() });
      // Un timeout no demuestra que Alanube no recibió el documento.
      // La reserva se conserva; nunca liberar el e-NCF ni reenviar automáticamente.
      return NextResponse.json({ error: message, invoiceId: draftRef.id }, { status: 502 });
    }
  } catch (e) {
    if (e instanceof InvoiceReservationError) {
      return NextResponse.json({ error: e.message, ...(e.invoiceId ? { invoiceId: e.invoiceId } : {}) }, { status: e.status });
    }
    console.error("e-CF emit error:", e);
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}
