// "Mi Equipo" (/api/admin/employees) contra los emuladores de Firestore + Auth: se llama a los
// handlers REALES de la ruta con NextRequest y tokens reales del emulador de Auth. Sin mocks de
// Firestore. Dos empresas ficticias (A y B); A tiene un administrador que NO es su dueño.
//
// Requiere `firebase emulators:start --only firestore,auth --project
// demo-logianalytics-test` corriendo (emulador de Firestore con Java 21+).
// Ejecutar con `npm run test:integration`.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { signInWithEmailAndPassword, signOut } from "firebase/auth";

import { auth } from "@/lib/firebase";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import { GET, POST, PATCH } from "@/app/api/admin/employees/route";

const PASSWORD = "test-password-123!";
const A_OWNER  = "int-emp-a-duena";      // dueña de A (uid == workspaceId)
const A_ADMIN2 = "int-emp-a-admin2";     // admin de A que no es la dueña (uid != workspaceId)
const A_VENTAS = "int-emp-a-ventas";     // empleado de A
const B_OWNER  = "int-emp-b-dueno";      // dueño de B
const B_LOGIS  = "int-emp-b-logistica";  // empleado de B
const S_OWNER  = "int-emp-s-dueno";      // dueño de una empresa suspendida
const S_ADMIN2 = "int-emp-s-admin2";     // admin secundario de la empresa suspendida
const L_OWNER  = "int-emp-l-dueno";      // dueño con perfil antiguo (sin workspaceId)
const email = (uid: string) => `${uid}@empleados.test`;

type Perfil = { role: string; workspaceId?: string; fullName: string; workspaceStatus?: string };
const PERFILES: Record<string, Perfil> = {
  [A_OWNER]:  { role: "admin", workspaceId: A_OWNER, fullName: "Dueña A" },
  [A_ADMIN2]: { role: "admin", workspaceId: A_OWNER, fullName: "Admin Dos A" },
  [A_VENTAS]: { role: "ventas", workspaceId: A_OWNER, fullName: "Vendedor A" },
  [B_OWNER]:  { role: "admin", workspaceId: B_OWNER, fullName: "Dueño B" },
  [B_LOGIS]:  { role: "logistica", workspaceId: B_OWNER, fullName: "Logística B" },
  [S_OWNER]:  { role: "admin", workspaceId: S_OWNER, fullName: "Dueño S", workspaceStatus: "suspended" },
  [S_ADMIN2]: { role: "admin", workspaceId: S_OWNER, fullName: "Admin Dos S" },
  [L_OWNER]:  { role: "admin", fullName: "Dueño antiguo" },
};

const users = () => getAdminDb().collection("users");
const perfil = async (uid: string) => (await users().doc(uid).get()).data();
const creados: string[] = [];

async function seedPerfiles() {
  for (const [uid, p] of Object.entries(PERFILES)) await users().doc(uid).set({ email: email(uid), ...p });
}

const tokens = new Map<string, string>();
async function tokenDe(uid: string): Promise<string> {
  const cached = tokens.get(uid);
  if (cached) return cached;
  const cred = await signInWithEmailAndPassword(auth, email(uid), PASSWORD);
  const token = await cred.user.getIdToken();
  tokens.set(uid, token);
  return token;
}

type Metodo = "GET" | "POST" | "PATCH";
const handlers = { GET, POST, PATCH };
async function llamar(metodo: Metodo, token: string | null, body?: unknown) {
  const req = new NextRequest("http://localhost/api/admin/employees", {
    method: metodo,
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const res = await handlers[metodo](req);
  return { status: res.status, json: await res.json() as Record<string, any> };
}
const como = async (uid: string, metodo: Metodo, body?: unknown) => llamar(metodo, await tokenDe(uid), body);
const uidsListados = async (uid: string) => {
  const r = await como(uid, "GET");
  expect(r.status).toBe(200);
  return (r.json.employees as Array<{ uid: string }>).map((e) => e.uid).sort();
};

const nuevoEmpleado = (alias: string, extra: Record<string, unknown> = {}) => ({
  email: `nuevo-${alias}-${Date.now()}@empleados.test`, password: PASSWORD, fullName: `Nuevo ${alias}`, role: "ventas", ...extra,
});

async function limpiar() {
  for (const uid of [...Object.keys(PERFILES), ...creados]) {
    await users().doc(uid).delete().catch(() => {});
    await getAdminAuth().deleteUser(uid).catch(() => {});
  }
  // Cualquier resto de una corrida anterior interrumpida.
  for (const ws of [A_OWNER, B_OWNER, S_OWNER, A_ADMIN2]) {
    const snap = await users().where("workspaceId", "==", ws).get();
    for (const d of snap.docs) {
      await d.ref.delete().catch(() => {});
      await getAdminAuth().deleteUser(d.id).catch(() => {});
    }
  }
}

beforeAll(async () => {
  await limpiar();
  for (const uid of Object.keys(PERFILES)) await getAdminAuth().createUser({ uid, email: email(uid), password: PASSWORD });
  await seedPerfiles();
});

beforeEach(seedPerfiles); // cada prueba parte de los mismos roles

afterAll(async () => {
  await signOut(auth).catch(() => {});
  await limpiar();
});

describe("acceso a /api/admin/employees", () => {
  it.each(["GET", "POST", "PATCH"] as const)("%s sin token responde 401", async (metodo) => {
    const r = await llamar(metodo, null, metodo === "GET" ? undefined : { uid: A_VENTAS, role: "admin" });
    expect(r.status).toBe(401);
  });

  it.each(["GET", "POST", "PATCH"] as const)("%s con un token inválido responde 401 sin detalle interno", async (metodo) => {
    const r = await llamar(metodo, "esto-no-es-un-token", metodo === "GET" ? undefined : { uid: A_VENTAS, role: "admin" });
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.json)).not.toMatch(/Decoding|Firebase ID token|auth\//);
  });

  it.each([A_VENTAS, B_LOGIS])("un rol no admin (%s) recibe 403 al listar, crear y editar", async (uid) => {
    expect((await como(uid, "GET")).status).toBe(403);

    const alta = nuevoEmpleado("no-permitido");
    expect((await como(uid, "POST", alta)).status).toBe(403);
    await expect(getAdminAuth().getUserByEmail(alta.email)).rejects.toBeTruthy(); // no se creó la cuenta

    expect((await como(uid, "PATCH", { uid, role: "admin" })).status).toBe(403);
    expect((await como(uid, "PATCH", { uid: A_VENTAS, role: "compras" })).status).toBe(403);
    expect((await perfil(uid))!.role).toBe(PERFILES[uid].role);
    expect((await perfil(A_VENTAS))!.role).toBe("ventas");
  });

  it.each([S_OWNER, S_ADMIN2])("un admin (%s) de una empresa suspendida recibe 403", async (uid) => {
    expect((await como(uid, "GET")).status).toBe(403);
    expect((await como(uid, "POST", nuevoEmpleado("suspendida"))).status).toBe(403);
    expect((await como(uid, "PATCH", { uid: S_ADMIN2, role: "ventas" })).status).toBe(403);
    expect((await perfil(S_ADMIN2))!.role).toBe("admin");
  });

  it("un dueño con perfil antiguo (sin workspaceId) administra su propia empresa", async () => {
    expect(await uidsListados(L_OWNER)).toEqual([]);
    expect((await como(L_OWNER, "PATCH", { uid: A_VENTAS, role: "admin" })).status).toBe(404);
    // Ningún dueño con perfil antiguo es editable desde otra empresa.
    expect((await como(A_OWNER, "PATCH", { uid: L_OWNER, role: "ventas" })).status).toBe(404);
    expect((await perfil(L_OWNER))!.role).toBe("admin");
  });
});

describe("administrador que no es el dueño (uid != workspaceId)", () => {
  it("lista a los empleados de su empresa y solo de su empresa", async () => {
    const r = await como(A_ADMIN2, "GET");
    expect(r.status).toBe(200);
    const lista = r.json.employees as Array<{ uid: string; isSelf: boolean; email: string }>;
    expect(lista.map((e) => e.uid).sort()).toEqual([A_ADMIN2, A_VENTAS].sort()); // sin la dueña, sin nadie de B
    expect(lista.find((e) => e.uid === A_ADMIN2)!.isSelf).toBe(true);
    expect(lista.find((e) => e.uid === A_VENTAS)!.isSelf).toBe(false);
    // La dueña ve exactamente la misma empresa.
    expect(await uidsListados(A_OWNER)).toEqual([A_ADMIN2, A_VENTAS].sort());
  });

  it("crea un empleado y queda en la empresa del perfil, no en una empresa con su uid", async () => {
    const alta = nuevoEmpleado("de-admin2");
    const r = await como(A_ADMIN2, "POST", alta);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    creados.push(r.json.uid);

    const creado = (await perfil(r.json.uid))!;
    expect(creado.workspaceId).toBe(A_OWNER);
    expect(creado.role).toBe("ventas");
    expect(creado.email).toBe(alta.email);

    expect(await uidsListados(A_OWNER)).toContain(r.json.uid);
    expect(await uidsListados(A_ADMIN2)).toContain(r.json.uid);
    expect(await uidsListados(B_OWNER)).not.toContain(r.json.uid);
    // No nació ninguna "empresa" con el uid del admin secundario.
    expect((await users().where("workspaceId", "==", A_ADMIN2).get()).size).toBe(0);
  });

  it("la empresa de la petición se ignora: no se puede crear un empleado en otra empresa", async () => {
    const r = await como(A_ADMIN2, "POST", nuevoEmpleado("cruzado", { workspaceId: B_OWNER }));
    expect(r.status).toBe(200);
    creados.push(r.json.uid);
    expect((await perfil(r.json.uid))!.workspaceId).toBe(A_OWNER);
    expect(await uidsListados(B_OWNER)).toEqual([B_LOGIS]);
  });

  it("cambia el área de un empleado de su empresa", async () => {
    const r = await como(A_ADMIN2, "PATCH", { uid: A_VENTAS, role: "compras" });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect((await perfil(A_VENTAS))!.role).toBe("compras");
  });

  it("valida los datos de alta y de cambio de área", async () => {
    expect((await como(A_ADMIN2, "POST", nuevoEmpleado("x", { role: "superadmin" }))).status).toBe(400);
    expect((await como(A_ADMIN2, "POST", nuevoEmpleado("x", { password: "123" }))).status).toBe(400);
    expect((await como(A_ADMIN2, "POST", { email: "falta-todo@empleados.test" })).status).toBe(400);
    expect((await como(A_ADMIN2, "PATCH", { uid: A_VENTAS, role: "superadmin" })).status).toBe(400);
    expect((await como(A_ADMIN2, "PATCH", { uid: "a/b", role: "ventas" })).status).toBe(400);

    const repetido = await como(A_ADMIN2, "POST", nuevoEmpleado("x", { email: email(B_LOGIS) }));
    expect(repetido.status).toBe(400);
    expect(repetido.json.error).toBe("Ese email ya está registrado");
    expect((await perfil(B_LOGIS))!.workspaceId).toBe(B_OWNER); // el perfil existente no se toca
  });
});

describe("aislamiento entre empresas", () => {
  it("nadie de A ve usuarios de B y nadie de B ve usuarios de A", async () => {
    const deA = [A_OWNER, A_ADMIN2, A_VENTAS];
    const deB = [B_OWNER, B_LOGIS];
    for (const admin of [A_OWNER, A_ADMIN2]) {
      const lista = await uidsListados(admin);
      for (const uid of deB) expect(lista).not.toContain(uid);
    }
    const listaB = await uidsListados(B_OWNER);
    expect(listaB).toEqual([B_LOGIS]);
    for (const uid of deA) expect(listaB).not.toContain(uid);
  });

  it.each([
    [A_OWNER, B_LOGIS], [A_OWNER, B_OWNER], [A_ADMIN2, B_LOGIS], [A_ADMIN2, B_OWNER],
    [B_OWNER, A_VENTAS], [B_OWNER, A_ADMIN2], [B_OWNER, A_OWNER],
  ])("%s no puede cambiar el área de %s (otra empresa)", async (quien, objetivo) => {
    const antes = (await perfil(objetivo))!.role;
    const r = await como(quien, "PATCH", { uid: objetivo, role: antes === "admin" ? "ventas" : "admin" });
    expect(r.status).toBe(404);
    expect((await perfil(objetivo))!.role).toBe(antes);
    expect((await perfil(objetivo))!.workspaceId).toBe(PERFILES[objetivo].workspaceId);
  });
});

describe("la empresa nunca se queda sin administrador", () => {
  it("el área del dueño no se puede cambiar (ni él mismo ni otro admin)", async () => {
    for (const quien of [A_OWNER, A_ADMIN2]) {
      const r = await como(quien, "PATCH", { uid: A_OWNER, role: "ventas" });
      expect(r.status).toBe(403);
    }
    expect((await perfil(A_OWNER))!.role).toBe("admin");
  });

  it("un admin no cambia su propia área; otro admin de la empresa sí puede cambiársela", async () => {
    expect((await como(A_ADMIN2, "PATCH", { uid: A_ADMIN2, role: "ventas" })).status).toBe(403);
    expect((await perfil(A_ADMIN2))!.role).toBe("admin");

    expect((await como(A_OWNER, "PATCH", { uid: A_ADMIN2, role: "ventas" })).status).toBe(200);
    expect((await perfil(A_ADMIN2))!.role).toBe("ventas");
    // Con el área cambiada deja de poder administrar, aunque su token siga vigente.
    expect((await como(A_ADMIN2, "GET")).status).toBe(403);
  });
});
