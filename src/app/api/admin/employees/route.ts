import { NextRequest } from "next/server";
import { noStoreJson } from "@/lib/noStoreJson";
import { getAdminAuth } from "@/lib/firebase-admin";
import { authorizeCompanyAdmin, profileWorkspaceId } from "@/lib/companyAdminAuth";
import type { Department } from "@/types";

export const dynamic = "force-dynamic";

const DEPARTMENTS: Department[] = ["admin", "ventas", "compras", "logistica"];

// "Mi Equipo": un administrador gestiona al personal de SU empresa. La empresa sale siempre del
// `workspaceId` del perfil de quien llama (authorizeCompanyAdmin), nunca de su uid ni de la
// petición: una empresa puede tener administradores que no son su dueño.

const internalError = (where: string, e: unknown) => {
  console.error(`[api/admin/employees] ${where}:`, e);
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
    const caller = await authorizeCompanyAdmin(req);
    if (!caller.ok) return caller.response;
    const { db, uid, workspaceId } = caller;

    const snap = await db.collection("users").where("workspaceId", "==", workspaceId).get();

    const employees = snap.docs
      .filter((d) => d.id !== workspaceId) // el dueño no es un empleado gestionable
      .map((d) => {
        const data = d.data();
        return {
          uid:       d.id,
          email:     data.email as string,
          fullName:  data.fullName as string,
          role:      data.role as Department,
          isSelf:    d.id === uid,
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
    const caller = await authorizeCompanyAdmin(req);
    if (!caller.ok) return caller.response;
    const { db, workspaceId } = caller;

    const body = await readBody(req);
    if (!body) return noStoreJson({ error: "Datos inválidos" }, { status: 400 });
    const email    = typeof body.email === "string" ? body.email.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const fullName = typeof body.fullName === "string" ? body.fullName.trim().slice(0, 120) : "";
    const role     = body.role as Department;
    if (!email || !password || !fullName || !role) {
      return noStoreJson({ error: "Faltan datos" }, { status: 400 });
    }
    if (!DEPARTMENTS.includes(role)) {
      return noStoreJson({ error: "Área inválida" }, { status: 400 });
    }
    if (password.length < 6) {
      return noStoreJson({ error: "La contraseña debe tener al menos 6 caracteres" }, { status: 400 });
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
      await getAdminAuth().deleteUser(newUid).catch((err) => console.error("[api/admin/employees] POST limpieza:", err));
      return internalError("POST perfil", e);
    }

    return noStoreJson({ ok: true, uid: newUid });
  } catch (e) {
    return internalError("POST", e);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const caller = await authorizeCompanyAdmin(req);
    if (!caller.ok) return caller.response;
    const { db, workspaceId } = caller;

    const body = await readBody(req);
    const uid  = body?.uid;
    const role = body?.role as Department;
    if (!isUid(uid) || !role || !DEPARTMENTS.includes(role)) {
      return noStoreJson({ error: "Datos inválidos" }, { status: 400 });
    }

    const targetRef  = db.collection("users").doc(uid);
    const targetSnap = await targetRef.get();
    if (!targetSnap.exists || profileWorkspaceId(uid, targetSnap.data()) !== workspaceId) {
      return noStoreJson({ error: "Usuario no encontrado en tu empresa" }, { status: 404 });
    }
    // La empresa nunca se queda sin administrador: el área del dueño no se cambia desde aquí
    // y nadie cambia su propia área (otro administrador debe hacerlo).
    if (uid === workspaceId) {
      return noStoreJson({ error: "El área del dueño de la empresa no se puede cambiar" }, { status: 403 });
    }
    if (uid === caller.uid) {
      return noStoreJson({ error: "No puedes cambiar tu propia área. Pídeselo a otro administrador." }, { status: 403 });
    }

    await targetRef.update({ role });
    return noStoreJson({ ok: true });
  } catch (e) {
    return internalError("PATCH", e);
  }
}
