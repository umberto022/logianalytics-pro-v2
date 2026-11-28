import { NextRequest } from "next/server";
import { noStoreJson } from "@/lib/noStoreJson";
import { authorizeCompanyAdmin } from "@/lib/companyAdminAuth";
import { monthlyReportsEnabled, reportEmailConfigured, sendTestMonthlyReport } from "@/lib/monthlyReportDelivery";

export const dynamic = "force-dynamic";

// Vía MANUAL del reporte ("Enviarme un reporte de prueba" en Configuración). Exige el Firebase
// ID token de un administrador de una empresa activa y envía UN solo correo: al correo de la
// propia cuenta (el del token), con los datos de SU empresa (`workspaceId` de su perfil). No
// acepta destinatario ni empresa en la petición, así que no puede usarse para un envío masivo.
// Respeta el mismo interruptor MONTHLY_REPORTS_ENABLED que la vía programada.
export async function POST(req: NextRequest) {
  try {
    const caller = await authorizeCompanyAdmin(req);
    if (!caller.ok) return caller.response;

    if (!monthlyReportsEnabled()) {
      return noStoreJson({
        ok: false,
        skipped: true,
        reason: "monthly_reports_disabled",
        error: "El envío de reportes por correo está desactivado. No se envió nada.",
      }, { status: 503 });
    }

    if (!reportEmailConfigured()) {
      console.error("Test report error: falta RESEND_API_KEY en las env vars de Vercel");
      return noStoreJson({ ok: false, error: "El envío de emails no está configurado." }, { status: 500 });
    }

    const email = caller.tokenEmail;
    if (!email) return noStoreJson({ ok: false, error: "Tu cuenta no tiene un correo al que enviar el reporte." }, { status: 400 });

    await sendTestMonthlyReport(caller.db, {
      workspaceId: caller.workspaceId,
      to:          email,
      fullName:    (caller.profile.fullName as string | undefined) ?? "",
    });

    return noStoreJson({ ok: true, email });
  } catch (e) {
    console.error("Test report error:", e);
    return noStoreJson({ ok: false, error: "No se pudo enviar el reporte. Intenta de nuevo." }, { status: 500 });
  }
}
