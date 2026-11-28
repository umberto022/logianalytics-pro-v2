// Autorización de las rutas de inventario (/api/inventario/ajustar y /api/compras/recibir), con
// el mismo esquema que src/lib/salesAuth.ts: el uid sale del Firebase ID token, y el rol, la
// empresa y su estado del perfil en Firestore. Nada de esto se toma del cuerpo de la petición.
import type { NextRequest } from "next/server";
import type { Firestore } from "firebase-admin/firestore";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import { noStoreJson as json } from "@/lib/noStoreJson";
import type { StockActor } from "@/lib/stockShared";

export type StockAuth =
  | { ok: true; db: Firestore; workspaceId: string; actor: StockActor }
  | { ok: false; response: ReturnType<typeof json> };

const deny = (status: number, code: string, message: string): StockAuth =>
  ({ ok: false, response: json({ ok: false, code, message }, { status }) });

const OPERATIONS = {
  ajuste: { module: "inventario", verb: "ajustar existencias" },
  recepcion: { module: "recepciones", verb: "recibir órdenes de compra" },
} as const;

/**
 * Exige sesión, rol Admin o Logística, empresa activa y el módulo correspondiente encendido.
 * Son los roles que ya podían escribir existencias y movimientos según las reglas de Firestore
 * (`inventory` e `inventoryMovements`) y los que ven estas acciones en pantalla (permissions.ts:
 * `inventario` y `recepciones`). Los errores de infraestructura se propagan a la ruta.
 */
export async function authorizeStockOperator(req: NextRequest, operation: keyof typeof OPERATIONS): Promise<StockAuth> {
  const { module, verb } = OPERATIONS[operation];
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!token) return deny(401, "unauthenticated", `Inicia sesión para ${verb}.`);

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
  if (role !== "admin" && role !== "logistica") return deny(403, "forbidden", `Tu rol no puede ${verb}.`);
  const workspaceId = (profile.workspaceId as string | undefined) ?? uid;

  const wsSnap = workspaceId === uid ? profileSnap : await db.collection("users").doc(workspaceId).get();
  const ws = wsSnap.exists ? wsSnap.data()! : {};
  const status = (ws.workspaceStatus as string | undefined) ?? "active";
  if (status !== "active") return deny(403, "forbidden", "La cuenta de la empresa no está activa.");
  if (((ws.disabledModules as string[] | undefined) ?? []).includes(module)) {
    return deny(403, "forbidden", "Este módulo está desactivado para esta empresa.");
  }

  const name = String(profile.fullName || profile.email || "Usuario").slice(0, 120);
  return { ok: true, db, workspaceId, actor: { uid, name, role } };
}
