import { NextRequest, NextResponse } from "next/server";
import { Resend } from "resend";
import { getAdminDb } from "@/lib/firebase-admin";
import { buildMonthlyReport, buildEmailHtml } from "@/lib/monthlyReport";
import { verifyBearerSecret } from "@/lib/workerAuth";

export const dynamic = "force-dynamic";

const getResend = () => new Resend(process.env.RESEND_API_KEY);

// Vercel Cron calls this route once a month (vercel.json: "0 9 1 * *").
// Authorization header must match CRON_SECRET env var.
async function handle(req: NextRequest) {
  const authHeader = req.headers.get("authorization");
  if (!verifyBearerSecret(authHeader, process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (!process.env.RESEND_API_KEY) {
    console.error("Monthly report error: falta RESEND_API_KEY en las env vars de Vercel");
    return NextResponse.json({ error: "El envío de emails no está configurado (falta RESEND_API_KEY)" }, { status: 500 });
  }

  try {
    const db     = getAdminDb();
    const resend = getResend();
    const sent: string[] = [];
    const errors: string[] = [];

    const usersSnap = await db.collection("users").get();

    for (const userDoc of usersSnap.docs) {
      const profile     = userDoc.data();
      const uid         = userDoc.id;
      const email       = profile.email as string | undefined;
      const workspaceId = (profile.workspaceId as string | undefined) ?? uid;
      if (!uid || !email) continue;

      try {
        const report = await buildMonthlyReport(db, workspaceId);
        await resend.emails.send({
          from:    process.env.REPORT_FROM_EMAIL ?? "reportes@logianalytics.app",
          to:      email,
          subject: `📊 Reporte mensual — ${report.monthLabel}`,
          html:    buildEmailHtml(report, (profile.fullName as string) ?? ""),
        });
        sent.push(email);
      } catch (e) {
        console.error(`Monthly report error for ${email}:`, e);
        errors.push(`${email}: ${e instanceof Error ? e.message : "error"}`);
      }
    }

    return NextResponse.json({ sent: sent.length, errors });
  } catch (e) {
    console.error("Monthly report error:", e);
    return NextResponse.json({ error: String(e) }, { status: 500 });
  }
}

// Vercel Cron usa GET; POST se conserva para llamadas manuales existentes.
export async function GET(req: NextRequest) {
  if (!verifyBearerSecret(req.headers.get("authorization"), process.env.CRON_SECRET)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (process.env.MONTHLY_REPORTS_ENABLED !== "true") {
    return NextResponse.json({ skipped: true, reason: "scheduled_reports_disabled" });
  }
  return handle(req);
}
export const POST = handle;
