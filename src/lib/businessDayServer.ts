// Zona horaria de la empresa leída en el servidor (Admin SDK). Ver src/lib/businessDay.ts.
import type { Firestore } from "firebase-admin/firestore";
import { DEFAULT_TIME_ZONE, resolveTimeZone } from "@/lib/businessDay";

/**
 * Zona de la empresa `ws`: users/{ws}.companyId → companies/{id} (`timeZone` o `country`).
 * Si la empresa no registró sus datos, o la lectura falla, se usa la zona por defecto: una venta
 * nunca se rechaza por esto.
 */
export async function companyTimeZone(db: Firestore, ws: string): Promise<string> {
  try {
    const owner = await db.collection("users").doc(ws).get();
    const companyId = owner.data()?.companyId as string | undefined;
    if (!companyId) return DEFAULT_TIME_ZONE;
    const company = await db.collection("companies").doc(companyId).get();
    return resolveTimeZone(company.exists ? company.data() : null);
  } catch (e) {
    console.error("companyTimeZone:", e);
    return DEFAULT_TIME_ZONE;
  }
}
