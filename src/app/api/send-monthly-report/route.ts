import { NextRequest, NextResponse } from "next/server";
import { getAdminDb } from "@/lib/firebase-admin";
import { verifyBearerSecret } from "@/lib/workerAuth";
import { monthlyReportsEnabled, reportEmailConfigured, sendScheduledMonthlyReports } from "@/lib/monthlyReportDelivery";

export const dynamic = "force-dynamic";

// Vía PROGRAMADA del reporte mensual. Vercel Cron llama a esta ruta una vez al mes
// (vercel.json: "0 9 1 * *") con `Authorization: Bearer <CRON_SECRET>`. Es la única vía que
// envía a varias empresas, y solo se abre con CRON_SECRET: un token de usuario no sirve aquí
// (el envío manual es /api/send-test-report, que solo envía a quien lo pide).
// GET y POST pasan exactamente por los mismos controles, en este orden:
//   1. CRON_SECRET  2. interruptor MONTHLY_REPORTS_ENABLED  3. proveedor de correo configurado.
async function handle(req: NextRequest) {
  if (!verifyBearerSecret(req.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!monthlyReportsEnabled()) {
    return NextResponse.json({
      skipped: true,
      reason: "scheduled_reports_disabled",
      message: "El envío de reportes por correo está desactivado (MONTHLY_REPORTS_ENABLED). No se envió nada.",
    });
  }

  if (!reportEmailConfigured()) {
    console.error("Monthly report error: falta RESEND_API_KEY en las env vars de Vercel");
    return NextResponse.json({ error: "El envío de emails no está configurado (falta RESEND_API_KEY)" }, { status: 500 });
  }

  try {
    const result = await sendScheduledMonthlyReports(getAdminDb());
    return NextResponse.json(result);
  } catch (e) {
    console.error("Monthly report error:", e);
    return NextResponse.json({ error: "No se pudo enviar el reporte mensual." }, { status: 500 });
  }
}

// Vercel Cron usa GET; POST se conserva para el disparo manual del operador con CRON_SECRET.
export const GET = handle;
export const POST = handle;
