import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAdminDb: vi.fn(),
  getUsers: vi.fn(),
  send: vi.fn(),
  buildReport: vi.fn(),
  buildHtml: vi.fn(),
}));

vi.mock("@/lib/firebase-admin", () => ({ getAdminDb: mocks.getAdminDb }));
vi.mock("@/lib/monthlyReport", () => ({
  buildMonthlyReport: mocks.buildReport,
  buildEmailHtml: mocks.buildHtml,
}));
vi.mock("resend", () => ({
  Resend: vi.fn().mockImplementation(() => ({ emails: { send: mocks.send } })),
}));

import { GET, POST } from "./route";

const SECRET = "test-monthly-report-secret";
const request = (method: string, authorization?: string) => new NextRequest(
  "http://localhost/api/send-monthly-report",
  { method, headers: authorization ? { authorization } : {} },
);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("CRON_SECRET", SECRET);
  vi.stubEnv("RESEND_API_KEY", "test-only-key");
  vi.stubEnv("MONTHLY_REPORTS_ENABLED", "true");
  mocks.getAdminDb.mockReturnValue({ collection: () => ({ get: mocks.getUsers }) });
  mocks.getUsers.mockResolvedValue({ docs: [{
    id: "employee-test",
    data: () => ({ email: "test@example.invalid", workspaceId: "workspace-test", fullName: "Prueba" }),
  }] });
  mocks.buildReport.mockResolvedValue({ monthLabel: "septiembre" });
  mocks.buildHtml.mockReturnValue("<p>reporte simulado</p>");
  mocks.send.mockResolvedValue({ data: { id: "mock-email" }, error: null });
});

afterEach(() => { vi.unstubAllEnvs(); });

describe("reporte mensual programado", () => {
  it("el cron queda apagado por defecto y no consulta usuarios ni envía correos", async () => {
    delete process.env.MONTHLY_REPORTS_ENABLED;
    const response = await GET(request("GET", `Bearer ${SECRET}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ skipped: true, reason: "scheduled_reports_disabled" });
    expect(mocks.getAdminDb).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });
  it.each(["GET", "POST"])("%s sin autorización no consulta datos ni envía correo", async (method) => {
    const response = await (method === "GET" ? GET : POST)(request(method));
    expect(response.status).toBe(401);
    expect(mocks.getAdminDb).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("sin CRON_SECRET rechaza incluso Bearer undefined", async () => {
    delete process.env.CRON_SECRET;
    const response = await GET(request("GET", "Bearer undefined"));
    expect(response.status).toBe(401);
    expect(mocks.getAdminDb).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("con clave incorrecta no accede a los usuarios", async () => {
    const response = await GET(request("GET", "Bearer wrong-secret"));
    expect(response.status).toBe(401);
    expect(mocks.getAdminDb).not.toHaveBeenCalled();
  });

  it.each(["GET", "POST"])("%s autorizado usa el workspace del destinatario", async (method) => {
    const response = await (method === "GET" ? GET : POST)(request(method, `Bearer ${SECRET}`));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ sent: 1, errors: [] });
    expect(mocks.buildReport).toHaveBeenCalledWith(expect.anything(), "workspace-test");
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send).toHaveBeenCalledWith(expect.objectContaining({ to: "test@example.invalid" }));
  });

  it("sin proveedor de correo configurado no consulta datos", async () => {
    vi.stubEnv("RESEND_API_KEY", "");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await GET(request("GET", `Bearer ${SECRET}`));
      expect(response.status).toBe(500);
      expect(mocks.getAdminDb).not.toHaveBeenCalled();
      expect(mocks.send).not.toHaveBeenCalled();
    } finally { log.mockRestore(); }
  });
});
