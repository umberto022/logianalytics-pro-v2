// Envío del reporte mensual por correo — server-only. Aquí vive TODO lo que decide si se envía
// y a quién: el interruptor, los roles destinatarios y el único punto que habla con el proveedor
// de correo (Resend). Las rutas /api/send-monthly-report (programada) y /api/send-test-report
// (manual) solo autentican y delegan en este módulo.
import type { Firestore } from "firebase-admin/firestore";
import { Resend } from "resend";
import { buildMonthlyReport, buildEmailHtml, type MonthlyReport } from "@/lib/monthlyReport";
import { profileWorkspaceId } from "@/lib/companyAdminAuth";
import type { Department } from "@/types";

/**
 * Roles que reciben el reporte mensual (trae ingresos, ganancia y margen de la empresa).
 * DECISIÓN DE NEGOCIO PENDIENTE DE CONFIRMAR: qué perfiles deben recibirlo. Mientras no se
 * confirme otra cosa, solo los administradores. Para ampliarlo basta con cambiar esta lista
 * (el envío manual de prueba sigue siendo solo para administradores).
 */
export const MONTHLY_REPORT_RECIPIENT_ROLES: readonly Department[] = ["admin"];

/** Interruptor general: sin MONTHLY_REPORTS_ENABLED="true" no sale ningún reporte por ninguna vía. */
export function monthlyReportsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.MONTHLY_REPORTS_ENABLED === "true";
}

export function reportEmailConfigured(env: Record<string, string | undefined> = process.env): boolean {
  return !!env.RESEND_API_KEY;
}

/** Único punto de salida de correo del reporte. Lanza si el proveedor rechaza el envío. */
export async function sendReportEmail(message: { to: string; subject: string; html: string }): Promise<void> {
  const resend = new Resend(process.env.RESEND_API_KEY);
  const result = await resend.emails.send({
    from: process.env.REPORT_FROM_EMAIL ?? "reportes@logianalytics.app",
    ...message,
  });
  // El SDK no lanza ante un rechazo del proveedor: lo devuelve en `error`.
  const error = (result as { error?: { message?: string } | null } | undefined)?.error;
  if (error) throw new Error(error.message ?? "El proveedor de correo rechazó el envío");
}

export interface ScheduledReportsResult {
  /** Correos entregados al proveedor. */
  sent: number;
  /** Destinatarios a los que no se pudo enviar (el detalle queda solo en el log del servidor). */
  failed: number;
}

/**
 * Envío programado: un correo por cada usuario con rol destinatario de cada empresa ACTIVA,
 * cada uno con los datos de SU empresa (`workspaceId` de su perfil). No se envía a cuentas sin
 * correo, a cuentas operativas de la plataforma ni a empresas pendientes, suspendidas,
 * canceladas o inexistentes.
 */
export async function sendScheduledMonthlyReports(db: Firestore): Promise<ScheduledReportsResult> {
  const recipientsSnap = await db.collection("users")
    .where("role", "in", [...MONTHLY_REPORT_RECIPIENT_ROLES])
    .get();
  const profiles = new Map(recipientsSnap.docs.map((d) => [d.id, d.data()]));

  const activeByWorkspace = new Map<string, boolean>();
  async function workspaceIsActive(workspaceId: string): Promise<boolean> {
    const known = activeByWorkspace.get(workspaceId);
    if (known !== undefined) return known;
    let owner = profiles.get(workspaceId);
    if (!owner) {
      const snap = await db.collection("users").doc(workspaceId).get();
      owner = snap.exists ? snap.data() : undefined;
    }
    const active = !!owner
      && profileWorkspaceId(workspaceId, owner) === workspaceId
      && owner.platformOnly !== true
      && ((owner.workspaceStatus as string | undefined) ?? "active") === "active";
    activeByWorkspace.set(workspaceId, active);
    return active;
  }

  const reportByWorkspace = new Map<string, Promise<MonthlyReport>>();
  const reportFor = (workspaceId: string) => {
    let report = reportByWorkspace.get(workspaceId);
    if (!report) {
      report = buildMonthlyReport(db, workspaceId);
      reportByWorkspace.set(workspaceId, report);
    }
    return report;
  };

  let sent = 0;
  let failed = 0;
  for (const [uid, profile] of Array.from(profiles.entries())) {
    const email = typeof profile.email === "string" ? profile.email.trim() : "";
    if (!email || profile.platformOnly === true) continue;
    // La consulta ya filtra por rol; se vuelve a comprobar para que la lista sea la única fuente.
    if (!MONTHLY_REPORT_RECIPIENT_ROLES.includes(profile.role as Department)) continue;

    const workspaceId = profileWorkspaceId(uid, profile);
    try {
      if (!(await workspaceIsActive(workspaceId))) continue;
      const report = await reportFor(workspaceId);
      await sendReportEmail({
        to:      email,
        subject: `📊 Reporte mensual — ${report.monthLabel}`,
        html:    buildEmailHtml(report, (profile.fullName as string | undefined) ?? ""),
      });
      sent++;
    } catch (e) {
      failed++;
      console.error(`[reporte mensual] no se pudo enviar al usuario ${uid} (empresa ${workspaceId}):`, e);
    }
  }
  return { sent, failed };
}

/** Envío manual de prueba: mes en curso de UNA empresa, a UN destinatario ya autorizado por la ruta. */
export async function sendTestMonthlyReport(
  db: Firestore,
  params: { workspaceId: string; to: string; fullName: string },
): Promise<void> {
  const report = await buildMonthlyReport(db, params.workspaceId, true);
  await sendReportEmail({
    to:      params.to,
    subject: `📊 Reporte de prueba — ${report.monthLabel}`,
    html:    buildEmailHtml(report, params.fullName),
  });
}
