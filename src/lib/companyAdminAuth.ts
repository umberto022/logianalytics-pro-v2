// Autorización compartida por las rutas que solo puede usar un administrador de empresa
// (/api/admin/employees y /api/send-test-report). Mismo patrón que salesAuth.ts: el uid sale del
// Firebase ID token, y el rol, la empresa y su estado salen del perfil en Firestore. La empresa
// es SIEMPRE el `workspaceId` del perfil (una empresa puede tener administradores que no son su
// dueño); nada de esto se toma del cuerpo ni de la URL de la petición.
import type { NextRequest } from "next/server";
import type { Firestore } from "firebase-admin/firestore";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import { noStoreJson as json } from "@/lib/noStoreJson";

export type CompanyAdminAuth =
  | {
      ok: true;
      db: Firestore;
      uid: string;
      /** Correo verificado por Firebase Auth (el del token), no el del perfil. */
      tokenEmail: string | null;
      workspaceId: string;
      /** true si quien llama es el dueño de la empresa (uid == workspaceId). */
      isOwner: boolean;
      profile: FirebaseFirestore.DocumentData;
    }
  | { ok: false; response: ReturnType<typeof json> };

const deny = (status: number, code: string, message: string): CompanyAdminAuth =>
  ({ ok: false, response: json({ ok: false, code, error: message }, { status }) });

/** Empresa a la que pertenece un perfil. Los perfiles antiguos sin `workspaceId` son su propia empresa. */
export function profileWorkspaceId(uid: string, profile: FirebaseFirestore.DocumentData | undefined): string {
  const ws = profile?.workspaceId;
  return typeof ws === "string" && ws ? ws : uid;
}

/**
 * Exige sesión válida, rol Admin y empresa existente y activa. Los errores de infraestructura
 * se propagan: cada ruta los convierte en su 500 genérico.
 */
export async function authorizeCompanyAdmin(req: NextRequest): Promise<CompanyAdminAuth> {
  const header = req.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) return deny(401, "unauthenticated", "Inicia sesión para continuar.");

  let uid: string;
  let tokenEmail: string | null;
  try {
    const decoded = await getAdminAuth().verifyIdToken(token);
    uid = decoded.uid;
    tokenEmail = typeof decoded.email === "string" && decoded.email ? decoded.email : null;
  } catch {
    return deny(401, "unauthenticated", "Tu sesión venció. Vuelve a iniciar sesión.");
  }

  const db = getAdminDb();
  const profileSnap = await db.collection("users").doc(uid).get();
  if (!profileSnap.exists) return deny(403, "forbidden", "Perfil no encontrado.");
  const profile = profileSnap.data()!;
  if (profile.role !== "admin") return deny(403, "forbidden", "Solo un administrador de la empresa puede hacer esto.");

  const workspaceId = profileWorkspaceId(uid, profile);
  const wsSnap = workspaceId === uid ? profileSnap : await db.collection("users").doc(workspaceId).get();
  if (!wsSnap.exists) return deny(403, "forbidden", "La empresa de tu perfil no existe.");
  const status = (wsSnap.data()!.workspaceStatus as string | undefined) ?? "active";
  if (status !== "active") return deny(403, "forbidden", "La cuenta de la empresa no está activa.");

  return { ok: true, db, uid, tokenEmail, workspaceId, isOwner: uid === workspaceId, profile };
}
