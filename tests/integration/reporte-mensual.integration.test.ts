// Reporte mensual por correo contra los emuladores de Firestore + Auth: handlers REALES de
// /api/send-monthly-report (programado) y /api/send-test-report (manual), datos reales de ventas
// en Firestore y tokens reales del emulador de Auth. Lo ÚNICO simulado es el proveedor de correo
// (resend): aquí nunca se llama a un servicio real.
//
// Requiere `firebase emulators:start --only firestore,auth --project
// demo-logianalytics-test` corriendo (emulador de Firestore con Java 21+).
// Ejecutar con `npm run test:integration`.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { signInWithEmailAndPassword, signOut } from "firebase/auth";

const correo = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("resend", () => ({
  Resend: vi.fn().mockImplementation(() => ({ emails: { send: correo.send } })),
}));

import { auth } from "@/lib/firebase";
import { getAdminAuth, getAdminDb } from "@/lib/firebase-admin";
import { GET as CRON_GET, POST as CRON_POST } from "@/app/api/send-monthly-report/route";
import { POST as MANUAL_POST } from "@/app/api/send-test-report/route";

const PASSWORD = "test-password-123!";
const SECRET   = "secreto-de-prueba-del-cron-123";
const DOMINIO  = "@reporte.test";
const A_OWNER  = "int-rep-a-duena";
const A_ADMIN2 = "int-rep-a-admin2";   // admin de A que no es la dueña
const A_VENTAS = "int-rep-a-ventas";
const B_OWNER  = "int-rep-b-dueno";
const B_COMPRAS = "int-rep-b-compras";
const S_OWNER  = "int-rep-s-dueno";    // empresa suspendida
const email = (uid: string) => `${uid}${DOMINIO}`;

const PERFILES: Record<string, Record<string, unknown>> = {
  [A_OWNER]:   { role: "admin", workspaceId: A_OWNER, fullName: "Dueña A" },
  [A_ADMIN2]:  { role: "admin", workspaceId: A_OWNER, fullName: "Admin Dos A" },
  [A_VENTAS]:  { role: "ventas", workspaceId: A_OWNER, fullName: "Vendedor A" },
  [B_OWNER]:   { role: "admin", workspaceId: B_OWNER, fullName: "Dueño B" },
  [B_COMPRAS]: { role: "compras", workspaceId: B_OWNER, fullName: "Compras B" },
  [S_OWNER]:   { role: "admin", workspaceId: S_OWNER, fullName: "Dueño S", workspaceStatus: "suspended" },
};

// Cada empresa vende un producto distinto, el mes pasado (reporte programado) y este mes (prueba).
const ahora = new Date();
const MES_PASADO = new Date(ahora.getFullYear(), ahora.getMonth() - 1, 15, 12);
const ESTE_MES   = new Date(ahora.getFullYear(), ahora.getMonth(), 1, 0, 0, 0);
const VENTAS: Array<[string, string, Date]> = [
  [A_OWNER, "Producto-A-mes-pasado", MES_PASADO], [A_OWNER, "Producto-A-este-mes", ESTE_MES],
  [B_OWNER, "Producto-B-mes-pasado", MES_PASADO], [B_OWNER, "Producto-B-este-mes", ESTE_MES],
  [S_OWNER, "Producto-S-mes-pasado", MES_PASADO], [S_OWNER, "Producto-S-este-mes", ESTE_MES],
];

const db = () => getAdminDb();
const registros = (ws: string) => db().collection("sales").doc(ws).collection("records");

async function limpiar() {
  for (const uid of Object.keys(PERFILES)) {
    await db().collection("users").doc(uid).delete().catch(() => {});
    await getAdminAuth().deleteUser(uid).catch(() => {});
  }
  for (const ws of [A_OWNER, B_OWNER, S_OWNER]) {
    const snap = await registros(ws).get();
    await Promise.all(snap.docs.map((d) => d.ref.delete()));
  }
}

async function tokenDe(uid: string) {
  const cred = await signInWithEmailAndPassword(auth, email(uid), PASSWORD);
  return cred.user.getIdToken();
}
const cron = (metodo: "GET" | "POST", autorizacion?: string) => (metodo === "GET" ? CRON_GET : CRON_POST)(
  new NextRequest("http://localhost/api/send-monthly-report", { method: metodo, headers: autorizacion ? { authorization: autorizacion } : {} }),
);
const manual = (token: string | null, body?: unknown) => MANUAL_POST(new NextRequest("http://localhost/api/send-test-report", {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}));

type Mensaje = { to: string; subject: string; html: string };
/** Correos simulados dirigidos a las cuentas de ESTA prueba (el emulador puede tener otras). */
const enviados = () => correo.send.mock.calls.map((c) => c[0] as Mensaje).filter((m) => m.to.endsWith(DOMINIO));
const para = (uid: string) => enviados().filter((m) => m.to === email(uid));

beforeAll(async () => {
  await limpiar();
  for (const [uid, p] of Object.entries(PERFILES)) {
    await getAdminAuth().createUser({ uid, email: email(uid), password: PASSWORD });
    await db().collection("users").doc(uid).set({ email: email(uid), ...p });
  }
  for (const [ws, productName, saleDate] of VENTAS) {
    await registros(ws).add({ productName, totalRevenue: 1000, totalCost: 400, saleDate });
  }
});

beforeEach(() => {
  correo.send.mockReset();
  correo.send.mockResolvedValue({ data: { id: "correo-simulado" }, error: null });
  vi.stubEnv("CRON_SECRET", SECRET);
  vi.stubEnv("RESEND_API_KEY", "clave-solo-de-prueba");
  vi.stubEnv("MONTHLY_REPORTS_ENABLED", "true");
});

afterEach(() => { vi.unstubAllEnvs(); });

afterAll(async () => {
  await signOut(auth).catch(() => {});
  await limpiar();
});

describe("interruptor apagado", () => {
  it("no sale ningún correo por la vía programada ni por la manual", async () => {
    vi.stubEnv("MONTHLY_REPORTS_ENABLED", "false");

    for (const metodo of ["GET", "POST"] as const) {
      const res = await cron(metodo, `Bearer ${SECRET}`);
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ skipped: true });
    }
    const res = await manual(await tokenDe(A_OWNER));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, skipped: true, reason: "monthly_reports_disabled" });

    expect(correo.send).not.toHaveBeenCalled();
  });
});

describe("envío programado (interruptor encendido)", () => {
  it("sin CRON_SECRET válido no envía, tampoco con el token de un administrador", async () => {
    expect((await cron("POST")).status).toBe(401);
    expect((await cron("POST", `Bearer ${await tokenDe(A_OWNER)}`)).status).toBe(401);
    expect((await cron("GET", "Bearer clave-equivocada-123456")).status).toBe(401);
    expect(correo.send).not.toHaveBeenCalled();
  });

  it("llega solo a los admins de empresas activas, cada uno con los datos de su empresa", async () => {
    const res = await cron("GET", `Bearer ${SECRET}`);
    expect(res.status).toBe(200);
    const cuerpo = await res.json();
    expect(cuerpo.failed).toBe(0);
    expect(cuerpo.sent).toBe(correo.send.mock.calls.length);

    expect(enviados().map((m) => m.to).sort()).toEqual([email(A_ADMIN2), email(A_OWNER), email(B_OWNER)].sort());

    for (const uid of [A_OWNER, A_ADMIN2]) {
      const [mensaje] = para(uid);
      expect(mensaje.html).toContain("Producto-A-mes-pasado");
      expect(mensaje.html).not.toContain("Producto-A-este-mes");
      expect(mensaje.html).not.toMatch(/Producto-[BS]-/);
    }
    const [mensajeB] = para(B_OWNER);
    expect(mensajeB.html).toContain("Producto-B-mes-pasado");
    expect(mensajeB.html).not.toMatch(/Producto-[AS]-/);

    // Ningún destinatario del envío (de esta prueba o no) tiene un rol distinto de admin.
    for (const [mensaje] of correo.send.mock.calls) {
      const snap = await db().collection("users").where("email", "==", (mensaje as Mensaje).to).get();
      expect(snap.docs.some((d) => d.data().role === "admin")).toBe(true);
    }
  });
});

describe("envío manual de prueba (interruptor encendido)", () => {
  it("sin token responde 401 y un rol no admin responde 403: no se envía nada", async () => {
    expect((await manual(null)).status).toBe(401);
    expect((await manual("esto-no-es-un-token")).status).toBe(401);
    expect((await manual(await tokenDe(A_VENTAS))).status).toBe(403);
    expect((await manual(await tokenDe(B_COMPRAS))).status).toBe(403);
    expect(correo.send).not.toHaveBeenCalled();
  });

  it("el admin de una empresa suspendida recibe 403", async () => {
    expect((await manual(await tokenDe(S_OWNER))).status).toBe(403);
    expect(correo.send).not.toHaveBeenCalled();
  });

  it.each([
    [A_OWNER, "A", /Producto-[BS]-/],
    [A_ADMIN2, "A", /Producto-[BS]-/],   // admin que no es la dueña: empresa de su perfil
    [B_OWNER, "B", /Producto-[AS]-/],
  ])("%s recibe un solo correo, en su dirección, con datos de la empresa %s", async (uid, empresa, ajeno) => {
    // Aunque la petición nombre otra empresa u otro destinatario, se ignora.
    const res = await manual(await tokenDe(uid), { workspaceId: uid === B_OWNER ? A_OWNER : B_OWNER, email: email(S_OWNER), to: email(S_OWNER) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, email: email(uid) });

    expect(correo.send).toHaveBeenCalledTimes(1);
    const mensaje = correo.send.mock.calls[0][0] as Mensaje;
    expect(mensaje.to).toBe(email(uid));
    expect(mensaje.html).toContain(`Producto-${empresa}-este-mes`);
    expect(mensaje.html).not.toContain(`Producto-${empresa}-mes-pasado`);
    expect(mensaje.html).not.toMatch(ajeno);
  });
});
