// Reporte mensual por correo: vía programada (/api/send-monthly-report, CRON_SECRET) y vía manual
// (/api/send-test-report, token de usuario). El proveedor de correo (resend) está SIMULADO: aquí
// nunca se llama a un servicio real. Firestore y Auth también son dobles en memoria.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Perfil = Record<string, unknown>;

const mocks = vi.hoisted(() => ({
  getAdminDb: vi.fn(),
  verifyIdToken: vi.fn(),
  send: vi.fn(),
  buildReport: vi.fn(),
  buildHtml: vi.fn(),
}));

vi.mock("@/lib/firebase-admin", () => ({
  getAdminDb: mocks.getAdminDb,
  getAdminAuth: () => ({ verifyIdToken: mocks.verifyIdToken }),
}));
vi.mock("@/lib/monthlyReport", () => ({
  buildMonthlyReport: mocks.buildReport,
  buildEmailHtml: mocks.buildHtml,
}));
vi.mock("resend", () => ({
  Resend: vi.fn().mockImplementation(() => ({ emails: { send: mocks.send } })),
}));

import { GET, POST } from "./route";
import { POST as TEST_POST } from "../send-test-report/route";
import { MONTHLY_REPORT_RECIPIENT_ROLES } from "@/lib/monthlyReportDelivery";

const SECRET = "test-monthly-report-secret";

// Dos empresas activas (A y B), una suspendida (S), una pendiente (P) y la cuenta del operador.
const USUARIOS: Record<string, Perfil> = {
  "duena-a":    { email: "duena-a@empresa-a.test", role: "admin", workspaceId: "duena-a", fullName: "Dueña A" },
  "admin2-a":   { email: "admin2-a@empresa-a.test", role: "admin", workspaceId: "duena-a", fullName: "Admin Dos A" },
  "ventas-a":   { email: "ventas-a@empresa-a.test", role: "ventas", workspaceId: "duena-a" },
  "compras-a":  { email: "compras-a@empresa-a.test", role: "compras", workspaceId: "duena-a" },
  "logis-a":    { email: "logis-a@empresa-a.test", role: "logistica", workspaceId: "duena-a" },
  "dueno-b":    { email: "dueno-b@empresa-b.test", role: "admin", fullName: "Dueño B" }, // perfil antiguo sin workspaceId
  "ventas-b":   { email: "ventas-b@empresa-b.test", role: "ventas", workspaceId: "dueno-b" },
  "dueno-s":    { email: "dueno-s@empresa-s.test", role: "admin", workspaceId: "dueno-s", workspaceStatus: "suspended" },
  "admin2-s":   { email: "admin2-s@empresa-s.test", role: "admin", workspaceId: "dueno-s" },
  "dueno-p":    { email: "dueno-p@empresa-p.test", role: "admin", workspaceId: "dueno-p", workspaceStatus: "pending" },
  "operador":   { email: "operador@plataforma.test", role: "admin", workspaceId: "operador", platformAdmin: true, platformOnly: true },
  "huerfano":   { email: "huerfano@sin-empresa.test", role: "admin", workspaceId: "empresa-inexistente" },
  "sin-correo": { role: "admin", workspaceId: "duena-a" },
};

const snap = (id: string, data: Perfil | undefined) => ({ id, exists: !!data, data: () => data });

/** Doble mínimo de Firestore: users.doc(id).get() y users.where(campo, "=="|"in", valor).get(). */
function fakeDb(usuarios: Record<string, Perfil>) {
  return {
    collection: (name: string) => {
      if (name !== "users") throw new Error(`colección inesperada: ${name}`);
      return {
        doc: (id: string) => ({ get: async () => snap(id, usuarios[id]) }),
        where: (field: string, op: string, value: unknown) => ({
          get: async () => ({
            docs: Object.entries(usuarios)
              .filter(([, d]) => (op === "in" ? (value as unknown[]).includes(d[field]) : d[field] === value))
              .map(([id, d]) => snap(id, d)),
          }),
        }),
      };
    },
  };
}

const cronRequest = (method: string, authorization?: string) => new NextRequest(
  "http://localhost/api/send-monthly-report",
  { method, headers: authorization ? { authorization } : {} },
);
/** Petición manual: el "token" simulado es el uid; el correo del token es el de la cuenta. */
const manualRequest = (uid?: string, body?: unknown) => new NextRequest(
  "http://localhost/api/send-test-report",
  {
    method: "POST",
    headers: uid ? { authorization: `Bearer ${uid}`, "content-type": "application/json" } : {},
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  },
);
const destinatarios = () => mocks.send.mock.calls.map((c) => c[0].to as string).sort();

let errorLog: { mockRestore: () => void };

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CRON_SECRET", SECRET);
  vi.stubEnv("RESEND_API_KEY", "test-only-key");
  vi.stubEnv("MONTHLY_REPORTS_ENABLED", "true");
  mocks.getAdminDb.mockReturnValue(fakeDb(USUARIOS));
  mocks.verifyIdToken.mockImplementation(async (token: string) => {
    if (!(token in USUARIOS)) throw new Error("token inválido");
    return { uid: token, email: USUARIOS[token].email };
  });
  // El contenido simulado lleva el id de la empresa: permite comprobar que no se cruzan datos.
  mocks.buildReport.mockImplementation(async (_db: unknown, workspaceId: string) => ({ monthLabel: "septiembre", workspaceId }));
  mocks.buildHtml.mockImplementation((report: { workspaceId: string }) => `<p>datos de ${report.workspaceId}</p>`);
  mocks.send.mockResolvedValue({ data: { id: "mock-email" }, error: null });
  errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => { vi.unstubAllEnvs(); errorLog.mockRestore(); });

describe("interruptor MONTHLY_REPORTS_ENABLED", () => {
  it.each(["GET", "POST"])("apagado por defecto: %s programado no consulta usuarios ni envía correos", async (method) => {
    delete process.env.MONTHLY_REPORTS_ENABLED;
    const response = await (method === "GET" ? GET : POST)(cronRequest(method, `Bearer ${SECRET}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ skipped: true, reason: "scheduled_reports_disabled" });
    expect(mocks.getAdminDb).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each(["false", "1", "TRUE", ""])("solo el valor exacto \"true\" lo enciende (%j no envía)", async (value) => {
    vi.stubEnv("MONTHLY_REPORTS_ENABLED", value);
    const programado = await POST(cronRequest("POST", `Bearer ${SECRET}`));
    expect(await programado.json()).toMatchObject({ skipped: true });
    const manual = await TEST_POST(manualRequest("duena-a"));
    expect(manual.status).toBe(503);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("apagado: el envío manual de un admin no envía nada y la respuesta lo dice", async () => {
    delete process.env.MONTHLY_REPORTS_ENABLED;
    const response = await TEST_POST(manualRequest("duena-a"));
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, skipped: true, reason: "monthly_reports_disabled" });
    expect(body.error).toMatch(/desactivado/i);
    expect(mocks.buildReport).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });
});

describe("reporte mensual programado", () => {
  it.each(["GET", "POST"])("%s sin autorización no consulta datos ni envía correo", async (method) => {
    const response = await (method === "GET" ? GET : POST)(cronRequest(method));
    expect(response.status).toBe(401);
    expect(mocks.getAdminDb).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("sin CRON_SECRET rechaza incluso Bearer undefined", async () => {
    delete process.env.CRON_SECRET;
    const response = await GET(cronRequest("GET", "Bearer undefined"));
    expect(response.status).toBe(401);
    expect(mocks.getAdminDb).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("con clave incorrecta no accede a los usuarios", async () => {
    const response = await GET(cronRequest("GET", "Bearer wrong-secret"));
    expect(response.status).toBe(401);
    expect(mocks.getAdminDb).not.toHaveBeenCalled();
  });

  it.each(["GET", "POST"])("%s con un token de usuario (aunque sea admin) no dispara el envío a todas las empresas", async (method) => {
    const response = await (method === "GET" ? GET : POST)(cronRequest(method, "Bearer duena-a"));
    expect(response.status).toBe(401);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("la lista de roles destinatarios por defecto es solo admin", () => {
    expect([...MONTHLY_REPORT_RECIPIENT_ROLES]).toEqual(["admin"]);
  });

  it.each(["GET", "POST"])("%s encendido: solo admins de empresas activas, cada uno con los datos de su empresa", async (method) => {
    const response = await (method === "GET" ? GET : POST)(cronRequest(method, `Bearer ${SECRET}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sent: 3, failed: 0 });

    // Ni ventas/compras/logística, ni empresas suspendida/pendiente/inexistente, ni el operador.
    expect(destinatarios()).toEqual(["admin2-a@empresa-a.test", "duena-a@empresa-a.test", "dueno-b@empresa-b.test"]);
    for (const [message] of mocks.send.mock.calls) {
      const empresa = (message.to as string).endsWith("@empresa-a.test") ? "duena-a" : "dueno-b";
      expect(message.html).toBe(`<p>datos de ${empresa}</p>`);
    }
    // Un reporte por empresa activa, nunca de otra.
    expect(mocks.buildReport.mock.calls.map((c) => c[1]).sort()).toEqual(["duena-a", "dueno-b"]);
  });

  it("un rechazo del proveedor cuenta como fallo, no como enviado, y no corta el resto", async () => {
    mocks.send.mockResolvedValueOnce({ data: null, error: { message: "detalle interno del proveedor" } });
    const response = await GET(cronRequest("GET", `Bearer ${SECRET}`));
    const body = await response.json();
    expect(body).toEqual({ sent: 2, failed: 1 });
    expect(JSON.stringify(body)).not.toContain("detalle interno");
    expect(mocks.send).toHaveBeenCalledTimes(3);
  });

  it("sin proveedor de correo configurado no consulta datos", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const response = await GET(cronRequest("GET", `Bearer ${SECRET}`));
    expect(response.status).toBe(500);
    expect(mocks.getAdminDb).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("un error interno no llega al cliente", async () => {
    mocks.getAdminDb.mockImplementation(() => { throw new Error("detalle interno de la base"); });
    const response = await GET(cronRequest("GET", `Bearer ${SECRET}`));
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("detalle interno");
  });
});

describe("envío manual (reporte de prueba)", () => {
  it("sin token responde 401 y no envía", async () => {
    const response = await TEST_POST(manualRequest());
    expect(response.status).toBe(401);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("con token inválido responde 401 y no envía", async () => {
    const response = await TEST_POST(manualRequest("token-que-no-existe"));
    expect(response.status).toBe(401);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each(["ventas-a", "compras-a", "logis-a", "ventas-b"])("el rol no admin %s recibe 403 y no se arma ni envía nada", async (uid) => {
    const response = await TEST_POST(manualRequest(uid));
    expect(response.status).toBe(403);
    expect(mocks.buildReport).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each(["dueno-s", "admin2-s", "dueno-p", "huerfano"])("el admin %s de una empresa no activa o inexistente recibe 403", async (uid) => {
    const response = await TEST_POST(manualRequest(uid));
    expect(response.status).toBe(403);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it.each([
    ["duena-a", "duena-a@empresa-a.test", "duena-a"],
    ["admin2-a", "admin2-a@empresa-a.test", "duena-a"],   // admin que no es el dueño: empresa del perfil
    ["dueno-b", "dueno-b@empresa-b.test", "dueno-b"],     // perfil antiguo sin workspaceId
  ])("el admin %s recibe UN correo, en su propia dirección, con datos de su empresa", async (uid, email, empresa) => {
    const response = await TEST_POST(manualRequest(uid));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, email });
    expect(mocks.buildReport).toHaveBeenCalledTimes(1);
    expect(mocks.buildReport).toHaveBeenCalledWith(expect.anything(), empresa, true);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ to: email, html: `<p>datos de ${empresa}</p>` }));
  });

  it("ignora destinatario y empresa enviados en la petición", async () => {
    const response = await TEST_POST(manualRequest("duena-a", {
      email: "otro@empresa-b.test", to: "otro@empresa-b.test", workspaceId: "dueno-b", uid: "dueno-b",
    }));
    expect(response.status).toBe(200);
    expect(destinatarios()).toEqual(["duena-a@empresa-a.test"]);
    expect(mocks.buildReport).toHaveBeenCalledWith(expect.anything(), "duena-a", true);
  });

  it("usa el correo de la cuenta (token), no el del perfil", async () => {
    mocks.getAdminDb.mockReturnValue(fakeDb({ ...USUARIOS, "duena-a": { ...USUARIOS["duena-a"], email: "otra-direccion@externo.test" } }));
    const response = await TEST_POST(manualRequest("duena-a"));
    expect(response.status).toBe(200);
    expect(destinatarios()).toEqual(["duena-a@empresa-a.test"]);
  });

  it("un rechazo del proveedor responde 500 genérico", async () => {
    mocks.send.mockResolvedValueOnce({ data: null, error: { message: "detalle interno del proveedor" } });
    const response = await TEST_POST(manualRequest("duena-a"));
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(JSON.stringify(body)).not.toContain("detalle interno");
  });
});
