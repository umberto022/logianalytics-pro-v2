import { beforeEach, describe, expect, it, vi } from "vitest";
import { Firestore, type Transaction } from "firebase-admin/firestore";
import type { Sale } from "@/types";
import { reserveInvoice, InvoiceReservationError } from "./reserveInvoice";

const companyPath = "companies/company-test";
const draft = { buyerName: "Prueba", totalAmount: 118, itbis: 18, currency: "DOP" };
const sales = [{ id: "line-a" }, { id: "line-b" }] as Sale[];

function fixture(options: { existing?: string; legacy?: boolean; next?: number; end?: number } = {}) {
  const db = new Firestore({ projectId: "demo-logi-invoice-test" });
  const tx = {
    get: vi.fn(async (ref: { path?: string }) => {
      if (ref.path === companyPath) return { data: () => ({ eCfSequences: { "31": {
        nextNumber: options.next ?? 5, rangeEnd: options.end ?? 10,
      } } }) };
      if (ref.path) return { exists: Boolean(options.existing), id: "existing-test", data: () => ({ status: options.existing }) };
      return options.legacy
        ? { empty: false, docs: [{ id: "legacy-test" }] }
        : { empty: true, docs: [] };
    }),
    update: vi.fn(),
    create: vi.fn(),
  };
  vi.spyOn(db, "runTransaction").mockImplementation(async (fn) => fn(tx as unknown as Transaction));
  return { db, tx };
}

beforeEach(() => { vi.restoreAllMocks(); });

const input = { workspaceId: "workspace-test", companyId: "company-test", saleOrderId: "order-test", sales, eCfType: "31" as const, draft };

describe("reserva fiscal local", () => {
  it("reserva número y borrador juntos sin campos undefined", async () => {
    const { db, tx } = fixture();
    const result = await reserveInvoice(db, input);
    expect(result.eNcf).toBe("E310000000005");
    expect(tx.update).toHaveBeenCalledWith(expect.objectContaining({ path: companyPath }), { "eCfSequences.31.nextNumber": 6 });
    const record = tx.create.mock.calls[0][1];
    expect(record).toMatchObject({ eNcf: result.eNcf, saleIds: ["line-a", "line-b"], status: "borrador", totalAmount: 118 });
    expect(record).not.toHaveProperty("buyerRnc");
    expect(Object.values(record)).not.toContain(undefined);
    expect(tx.get.mock.invocationCallOrder.at(-1)!).toBeLessThan(tx.update.mock.invocationCallOrder[0]);
  });

  it("la misma orden tiene un único identificador, independiente del orden de líneas", async () => {
    const a = fixture();
    const b = fixture();
    const first = await reserveInvoice(a.db, input);
    const second = await reserveInvoice(b.db, { ...input, sales: [...sales].reverse() });
    expect(first.invoiceRef.path).toBe(second.invoiceRef.path);
  });

  it.each(["borrador", "error", "enviado", "aceptado"])("un intento previo en estado %s bloquea otra numeración", async (existing) => {
    const { db, tx } = fixture({ existing });
    await expect(reserveInvoice(db, input)).rejects.toMatchObject({ status: 409, invoiceId: "existing-test" });
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.create).not.toHaveBeenCalled();
  });

  it("respeta comprobantes anteriores con identificador aleatorio", async () => {
    const { db, tx } = fixture({ legacy: true });
    await expect(reserveInvoice(db, input)).rejects.toMatchObject({ status: 409, invoiceId: "legacy-test" });
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.create).not.toHaveBeenCalled();
  });

  it.each([{ next: 11 }, { next: 0 }, { next: 1.5 }, { end: 10000000000 }])("rango inválido o agotado %j no escribe", async (options) => {
    const { db, tx } = fixture(options);
    await expect(reserveInvoice(db, input)).rejects.toBeInstanceOf(InvoiceReservationError);
    expect(tx.update).not.toHaveBeenCalled();
    expect(tx.create).not.toHaveBeenCalled();
  });

  it("una venta individual no guarda saleOrderId undefined", async () => {
    const { db, tx } = fixture();
    await reserveInvoice(db, { ...input, saleOrderId: undefined, sales: [sales[0]] });
    expect(tx.create.mock.calls[0][1]).not.toHaveProperty("saleOrderId");
  });
});
