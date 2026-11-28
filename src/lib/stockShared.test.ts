import { describe, expect, it } from "vitest";
import { adjustHash, operationIdFor, receiveHash, type ReceiveLine } from "@/lib/stockShared";

describe("operationIdFor", () => {
  it("conserva el identificador mientras los datos no cambian y lo renueva si cambian", () => {
    const holder = { current: null as { key: string; id: string } | null };
    const a = operationIdFor(holder, "datos-1");
    expect(a).toMatch(/^[A-Za-z0-9_-]{8,100}$/);
    expect(operationIdFor(holder, "datos-1")).toBe(a);
    const b = operationIdFor(holder, "datos-2");
    expect(b).not.toBe(a);
    expect(operationIdFor(holder, "datos-2")).toBe(b);
  });
});

describe("huellas de operación", () => {
  const base = { operationId: "op-12345678", inventoryId: "P1", delta: 3, note: "Ajuste manual", type: "purchase" as const };

  it("el ajuste cambia de huella con cualquier dato, no con el identificador", () => {
    expect(adjustHash({ ...base, operationId: "otro-12345678" })).toBe(adjustHash(base));
    expect(adjustHash({ ...base, delta: 4 })).not.toBe(adjustHash(base));
    expect(adjustHash({ ...base, inventoryId: "P2" })).not.toBe(adjustHash(base));
    expect(adjustHash({ ...base, note: "otra" })).not.toBe(adjustHash(base));
    expect(adjustHash({ ...base, type: "adjustment" })).not.toBe(adjustHash(base));
  });

  it("la recepción no depende del orden de las líneas ni de campos vacíos frente a ausentes", () => {
    const l0: ReceiveLine = { index: 0, inventoryId: "P1", quantity: 2 };
    const l1: ReceiveLine = { index: 1, inventoryId: "P2", quantity: 1, batchCode: "L-1" };
    const p = { operationId: "op-12345678", orderId: "O1", lines: [l0, l1] };
    expect(receiveHash({ ...p, lines: [l1, l0] })).toBe(receiveHash(p));
    expect(receiveHash({ ...p, lines: [{ ...l0, serialNumber: "", batchCode: "", receiptPhotoUrl: "" }, l1] })).toBe(receiveHash(p));
    expect(receiveHash({ ...p, lines: [{ ...l0, quantity: 3 }, l1] })).not.toBe(receiveHash(p));
    expect(receiveHash({ ...p, orderId: "O2" })).not.toBe(receiveHash(p));
    expect(receiveHash({ ...p, lines: [l0, { ...l1, batchCode: "L-2" }] })).not.toBe(receiveHash(p));
  });
});
