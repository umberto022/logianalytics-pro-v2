import { NextRequest } from "next/server";
import { noStoreJson } from "@/lib/noStoreJson";
import { getAdminDb, getAdminAuth } from "@/lib/firebase-admin";
import { profileWorkspaceId } from "@/lib/companyAdminAuth";
import type { Department } from "@/types";

export const dynamic = "force-dynamic";

const DEPARTMENTS: Department[] = ["admin", "ventas", "compras", "logistica"];

// Mismo patrón que /api/admin/employees (que usa "Mi Equipo" para que una
// empresa gestione a su propio personal) pero gateado por platformAdmin en
// vez de "sos el admin de tu propia empresa" — así el operador de la
// plataforma puede gestionar el equipo de CUALQUIER empresa, sin tener que
// loguearse como ella. El workspaceId objetivo viaja explícito en cada
// request (querystring en GET, body en POST/PATCH), a diferencia de
// /api/admin/employees donde el workspaceId sale del perfil del propio caller.
async function requirePlatformAdmin(req: NextRequest) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!token) return false;
  let uid: string;
  try {
    uid = (await getAdminAuth().verifyIdToken(token)).uid;
  } catch {
    return false; // token inválido o vencido
  }
  const userSnap = await getAdminDb().collection("users").doc(uid).get();
  return userSnap.exists && userSnap.data()?.platformAdmin === true;
}

const forbidden = () => noStoreJson({ error: "Forbidden" }, { status: 403 });
const internalError = (where: string, e: unknown) => {
  console.error(`[api/admin/team] ${where}:`, e);
  return noStoreJson({ error: "No se pudo completar la operación. Intenta de nuevo." }, { status: 500 });
};
const isUid = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 128 && !v.includes("/");

async function readBody(req: NextRequest): Promise<Record<string, unknown> | null> {
  try {
    const body = await req.json();
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function GET(req: NextRequest) {
  try {
    if (!(await requirePlatformAdmin(req))) return forbidden();

    const workspaceId = req.nextUrl.searchParams.get("workspaceId");
    if (!isUid(workspaceId)) return noStoreJson({ error: "Falta workspaceId" }, { status: 400 });

    const snap = await getAdminDb().collection("users").where("workspaceId", "==", workspaceId).get();
    const employees = snap.docs.map((d) => {
      const data = d.data();
      return {
        uid:       d.id,
        email:     data.email as string,
        fullName:  data.fullName as string,
        role:      data.role as Department,
        isOwner:   d.id === workspaceId,
        createdAt: data.createdAt?.toDate?.()?.toISOString() ?? null,
        lastLogin: data.lastLogin?.toDate?.()?.toISOString() ?? null,
      };
    });
    return noStoreJson({ employees });
  } catch (e) {
    return internalError("GET", e);
  }
}

export async function POST(req: NextRequest) {
  try {
    if (!(await requirePlatformAdmin(req))) return forbidden();

    const body = await readBody(req);
    if (!body) return noStoreJson({ error: "Datos inválidos" }, { status: 400 });
    const workspaceId = body.workspaceId;
    const email    = typeof body.email === "string" ? body.email.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const fullName = typeof body.fullName === "string" ? body.fullName.trim().slice(0, 120) : "";
    const role     = body.role as Department;
    if (!isUid(workspaceId) || !email || !password || !fullName || !role) {
      return noStoreJson({ error: "Faltan datos" }, { status: 400 });
    }
    if (!DEPARTMENTS.includes(role)) {
      return noStoreJson({ error: "Área inválida" }, { status: 400 });
    }
    if (password.length < 6) {
      return noStoreJson({ error: "La contraseña debe tener al menos 6 caracteres" }, { status: 400 });
    }

    const db = getAdminDb();
    const wsSnap = await db.collection("users").doc(workspaceId).get();
    if (!wsSnap.exists || wsSnap.data()?.workspaceId !== workspaceId) {
      return noStoreJson({ error: "Empresa no encontrada" }, { status: 404 });
    }

    let newUid: string;
    try {
      newUid = (await getAdminAuth().createUser({ email, password, displayName: fullName })).uid;
    } catch (e) {
      const code = (e as { code?: string })?.code;
      if (code === "auth/email-already-exists") return noStoreJson({ error: "Ese email ya está registrado" }, { status: 400 });
      if (code === "auth/invalid-email")        return noStoreJson({ error: "El email no es válido" }, { status: 400 });
      if (code === "auth/invalid-password")     return noStoreJson({ error: "La contraseña no es válida" }, { status: 400 });
      return internalError("POST createUser", e);
    }

    try {
      await db.collection("users").doc(newUid).set({
        email,
        fullName,
        phone: "",
        role,
        workspaceId,
        subscriptionPlan: "free",
        onboardingCompleted: true,
        createdAt: new Date(),
      });
    } catch (e) {
      // Sin perfil la cuenta no pertenece a ninguna empresa: se retira para no dejarla suelta.
      await getAdminAuth().deleteUser(newUid).catch((err) => console.error("[api/admin/team] POST limpieza:", err));
      return internalError("POST perfil", e);
    }

    return noStoreJson({ ok: true, uid: newUid });
  } catch (e) {
    return internalError("POST", e);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    if (!(await requirePlatformAdmin(req))) return forbidden();

    const body = await readBody(req);
    const uid  = body?.uid;
    const role = body?.role as Department;
    if (!isUid(uid) || !role || !DEPARTMENTS.includes(role)) {
      return noStoreJson({ error: "Datos inválidos" }, { status: 400 });
    }

    const db = getAdminDb();
    const targetRef  = db.collection("users").doc(uid);
    const targetSnap = await targetRef.get();
    if (!targetSnap.exists) return noStoreJson({ error: "Usuario no encontrado" }, { status: 404 });
    // El dueño de una empresa (uid == workspaceId) es siempre su administrador: si se le
    // cambiara el área, la empresa quedaría sin administrador y fuera del panel de empresas.
    if (role !== "admin" && profileWorkspaceId(uid, targetSnap.data()) === uid) {
      return noStoreJson({ error: "El área del dueño de la empresa no se puede cambiar" }, { status: 403 });
    }

    await targetRef.update({ role });
    return noStoreJson({ ok: true });
  } catch (e) {
    return internalError("PATCH", e);
  }
}
