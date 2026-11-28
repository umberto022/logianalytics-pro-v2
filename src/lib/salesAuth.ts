// Autorización compartida por las rutas de ventas (/api/ventas/registrar y /api/ventas/politica).
// Todo sale del servidor: el uid del Firebase ID token, y el rol, la empresa y su estado del
// perfil en Firestore. Nada de esto se toma del cuerpo de la petición.
import type { NextRequest } from "next/server";
import type { Firestore } from "firebase-admin/firestore";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import { noStoreJson as json } from "@/lib/noStoreJson";
import type { SaleActor } from "@/lib/salesShared";

export type SellerAuth =
  | { ok: true; db: Firestore; workspaceId: string; actor: SaleActor }
  | { ok: false; response: ReturnType<typeof json> };

const deny = (status: number, code: string, message: string): SellerAuth =>
  ({ ok: false, response: json({ ok: false, code, message }, { status }) });

/**
 * Exige sesión, rol Admin o Ventas (el mismo criterio que las reglas de Firestore para ventas),
 * empresa activa y módulo Ventas encendido. Los errores de infraestructura se propagan: cada
 * ruta los convierte en su 500 genérico.
 */
export async function authorizeSeller(req: NextRequest): Promise<SellerAuth> {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!token) return deny(401, "unauthenticated", "Inicia sesión para registrar ventas.");

  let uid: string;
  try {
    uid = (await getAdminAuth().verifyIdToken(token)).uid;
  } catch {
    return deny(401, "unauthenticated", "Tu sesión venció. Vuelve a iniciar sesión.");
  }

  const db = getAdminDb();
  const profileSnap = await db.collection("users").doc(uid).get();
  if (!profileSnap.exists) return deny(403, "forbidden", "Perfil no encontrado.");
  const profile = profileSnap.data()!;

  const role = profile.role as string | undefined;
  if (role !== "admin" && role !== "ventas") return deny(403, "forbidden", "Tu rol no puede registrar ventas.");
  const workspaceId = (profile.workspaceId as string | undefined) ?? uid;

  // Empresa activa y con el módulo Ventas encendido (como workspaceIsActive()/disabledModules).
  const wsSnap = workspaceId === uid ? profileSnap : await db.collection("users").doc(workspaceId).get();
  const ws = wsSnap.exists ? wsSnap.data()! : {};
  const status = (ws.workspaceStatus as string | undefined) ?? "active";
  if (status !== "active") return deny(403, "forbidden", "La cuenta de la empresa no está activa.");
  if (((ws.disabledModules as string[] | undefined) ?? []).includes("ventas")) {
    return deny(403, "forbidden", "El módulo de ventas está desactivado para esta empresa.");
  }

  const name = String(profile.fullName || profile.email || "Usuario").slice(0, 120);
  return { ok: true, db, workspaceId, actor: { uid, name, role } };
}
