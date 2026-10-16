import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(), verifyToken: vi.fn(), reserve: vi.fn(), emit: vi.fn(), update: vi.fn(),
  getSale: vi.fn(), getOrder: vi.fn(),
}));
vi.mock("@/lib/firebase-admin", () => ({ getAdminDb: mocks.getDb, getAdminAuth: () => ({ verifyIdToken: mocks.verifyToken }) }));
vi.mock("@/lib/firestore/einvoicing", () => ({ defaultECfType: () => "32" }));
vi.mock("@/lib/einvoicing/alanube", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/einvoicing/alanube")>(),
  getAlanubeConfig: () => ({ apiKey: "test-only", env: "sandbox" }),
  alanubeCreateInvoice: mocks.emit,
}));
vi.mock("@/lib/einvoicing/reserveInvoice", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/einvoicing/reserveInvoice")>(),
  reserveInvoice: mocks.reserve,
}));

import { POST } from "./route";
import { InvoiceReservationError } from "@/lib/einvoicing/reserveInvoice";

const sale = { id: "line-a", productName: "Prueba", quantity: 1, unitPrice: 118, totalRevenue: 118, client: "Prueba", paymentStatus: "pagado" };
const doc = (id: string, data: object) => ({ id, exists: true, data: () => data });
const request = (body: unknown, token = true) => new NextRequest("http://localhost/api/einvoicing/emit", {
  method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer fake-token" } : {}) },
  body: JSON.stringify(body),
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.verifyToken.mockResolvedValue({ uid: "caller-test" });
  mocks.getSale.mockResolvedValue(doc(sale.id, sale));
  mocks.getOrder.mockResolvedValue({ empty: false, docs: [doc(sale.id, sale)] });
  const records = { doc: () => ({ get: mocks.getSale }), where: () => ({ get: mocks.getOrder }) };
  mocks.getDb.mockReturnValue({ collection: (name: string) => ({ doc: (id: string) => ({
    get: async () => name === "companies"
      ? doc(id, { rif: "123456789", name: "Prueba", address: "Prueba" })
      : doc(id, id === "caller-test" ? { role: "admin", workspaceId: "workspace-test" } : { companyId: "company-test" }),
    collection: () => records,
  }) }) });
  mocks.reserve.mockResolvedValue({ invoiceRef: { id: "invoice-test", update: mocks.update }, eNcf: "E320000000005" });
  mocks.emit.mockResolvedValue({ trackId: "track-test" });
  mocks.update.mockResolvedValue(undefined);
});
afterEach(() => { vi.restoreAllMocks(); });

describe("emisión fiscal sin servicios reales", () => {
  it("sin sesión no accede a datos", async () => {
    expect((await POST(request({ saleId: "line-a" }, false))).status).toBe(401);
    expect(mocks.getDb).not.toHaveBeenCalled();
  });
  it("entrada ambigua no reserva numeración", async () => {
    expect((await POST(request({ saleId: "line-a", saleOrderId: "order-a" }))).status).toBe(400);
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(mocks.emit).not.toHaveBeenCalled();
  });
  it("montos inválidos no consumen numeración", async () => {
    mocks.getSale.mockResolvedValue(doc(sale.id, { ...sale, totalRevenue: -1 }));
    expect((await POST(request({ saleId: "line-a" }))).status).toBe(422);
    expect(mocks.reserve).not.toHaveBeenCalled();
    expect(mocks.emit).not.toHaveBeenCalled();
  });
  it("una reserva previa impide llamar al proveedor", async () => {
    mocks.reserve.mockRejectedValue(new InvoiceReservationError("Revisar comprobante", 409, "existing-test"));
    const response = await POST(request({ saleId: "line-a" }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ invoiceId: "existing-test" });
    expect(mocks.emit).not.toHaveBeenCalled();
  });
  it("pedir una línea de una orden reserva la orden completa", async () => {
    mocks.getSale.mockResolvedValue(doc(sale.id, { ...sale, saleOrderId: "order-a" }));
    mocks.getOrder.mockResolvedValue({ empty: false, docs: [doc("line-a", sale), doc("line-b", { ...sale, id: "line-b" })] });
    const response = await POST(request({ saleId: "line-a" }));
    expect(response.status).toBe(200);
    expect(mocks.reserve).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ saleOrderId: "order-a", sales: expect.arrayContaining([expect.objectContaining({ id: "line-a" }), expect.objectContaining({ id: "line-b" })]) }));
    expect(mocks.emit).toHaveBeenCalledTimes(1);
  });
  it("un timeout conserva la reserva y no reenvía automáticamente", async () => {
    mocks.emit.mockRejectedValue(new Error("timeout simulado"));
    const response = await POST(request({ saleId: "line-a" }));
    expect(response.status).toBe(502);
    expect(mocks.reserve).toHaveBeenCalledTimes(1);
    expect(mocks.emit).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ status: "error", errorMessage: expect.stringContaining("No vuelvas a emitir") }));
  });
});
