import { describe, it, expect, beforeEach, vi } from "vitest";

// Firestore SIMULADO en memoria (no el emulador real, que aquí no corre: su jar
// exige Java 21 y la máquina tiene Java 8). runTransaction reproduce el control
// optimista de Firestore: si un documento leído cambió antes de confirmar, la
// transacción se reintenta. Sirve para comprobar la lógica de idempotencia y de
// no-escrituras-parciales; la concurrencia contra Firestore real sigue pendiente.
const store = new Map<string, Record<string, unknown>>();
const versions = new Map<string, number>();

vi.mock("@/lib/firebase", () => ({ db: {} }));
vi.mock("firebase/firestore", () => {
  const path = (segs: unknown[]) => segs.filter((s) => typeof s === "string").join("/");
  return {
    collection: (_db: unknown, ...segs: string[]) => ({ path: path(segs) }),
    doc: (parent: { path: string } | unknown, ...segs: string[]) => ({
      path: parent && typeof parent === "object" && "path" in (parent as object)
        ? `${(parent as { path: string }).path}/${segs.join("/")}`
        : path(segs),
    }),
    Timestamp: { now: () => ({ t: 1 }), fromDate: (d: Date) => ({ t: d.getTime() }) },
    getDocs: vi.fn(), query: vi.fn(), orderBy: vi.fn(), where: vi.fn(), limit: vi.fn(), updateDoc: vi.fn(), addDoc: vi.fn(),
    runTransaction: async (_db: unknown, fn: (tx: unknown) => Promise<unknown>) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        const reads = new Map<string, number>();
        const writes: Array<{ op: "set" | "update"; path: string; data: Record<string, unknown> }> = [];
        const tx = {
          get: async (ref: { path: string }) => {
            await new Promise((r) => setTimeout(r, 0)); // deja intercalar transacciones concurrentes
            reads.set(ref.path, versions.get(ref.path) ?? 0);
            const d = store.get(ref.path);
            return { exists: () => d !== undefined, data: () => (d ? { ...d } : undefined) };
          },
          set: (ref: { path: string }, data: Record<string, unknown>) => writes.push({ op: "set", path: ref.path, data }),
          update: (ref: { path: string }, data: Record<string, unknown>) => writes.push({ op: "update", path: ref.path, data }),
        };
        const result = await fn(tx);
        const stale = Array.from(reads).some(([p, v]) => (versions.get(p) ?? 0) !== v);
        if (stale) continue; // conflicto: Firestore reintenta
        for (const w of writes) {
          store.set(w.path, w.op === "set" ? { ...w.data } : { ...(store.get(w.path) ?? {}), ...w.data });
          versions.set(w.path, (versions.get(w.path) ?? 0) + 1);
        }
        return result;
      }
      throw new Error("too much contention");
    },
  };
});

import { registerSaleOrder } from "./sales";

const UID = "ws1";
const itemPath = (id: string) => `inventory/${UID}/items/${id}`;
const stock = (id: string) => store.get(itemPath(id))!.currentStock as number;
const count = (prefix: string) => Array.from(store.keys()).filter((k) => k.startsWith(prefix)).length;

function order(operationId: string, items: Array<{ inventoryId: string; quantity: number }>) {
  return {
    operationId,
    items: items.map((i) => ({ ...i, unitPrice: 100 })),
    route: "R1", zone: "Z1", client: "Ana",
    saleDate: new Date("2026-10-18T12:00:00"),
    paymentStatus: "pagado" as const,
  };
}

beforeEach(() => {
  store.clear(); versions.clear();
  store.set(itemPath("A"), { sku: "A", name: "Producto A", category: "x", unitCost: 40, currentStock: 10 });
  store.set(itemPath("B"), { sku: "B", name: "Producto B", category: "x", unitCost: 40, currentStock: 5 });
});

describe("registerSaleOrder: idempotencia y existencias (Firestore simulado)", () => {
  it("el reintento de la misma operación devuelve la venta ya creada y no descuenta otra vez", async () => {
    const op = "op-1";
    const first = await registerSaleOrder(UID, order(op, [{ inventoryId: "A", quantity: 3 }]));
    const retry = await registerSaleOrder(UID, order(op, [{ inventoryId: "A", quantity: 3 }]));
    const parallel = await Promise.all([
      registerSaleOrder(UID, order(op, [{ inventoryId: "A", quantity: 3 }])),
      registerSaleOrder(UID, order(op, [{ inventoryId: "A", quantity: 3 }])),
    ]);
    expect(first.ok && !first.alreadyRegistered).toBe(true);
    expect(retry.ok && retry.alreadyRegistered).toBe(true);
    expect(parallel.every((r) => r.ok)).toBe(true);
    expect(stock("A")).toBe(7);
    expect(count(`sales/${UID}/records/`)).toBe(1);
    expect(count(`inventoryMovements/${UID}/records/`)).toBe(1);
    if (first.ok && retry.ok) expect(retry.invoiceNumber).toBe(first.invoiceNumber);
  });

  it("dos ventas distintas (aunque idénticas) sobre el mismo producto descuentan ambas", async () => {
    const [a, b] = await Promise.all([
      registerSaleOrder(UID, order("op-a", [{ inventoryId: "A", quantity: 3 }])),
      registerSaleOrder(UID, order("op-b", [{ inventoryId: "A", quantity: 3 }])),
    ]);
    expect(a.ok && b.ok).toBe(true);
    expect(stock("A")).toBe(4);
    expect(count(`sales/${UID}/records/`)).toBe(2);
  });

  it("stock insuficiente rechaza TODA la operación sin escrituras parciales", async () => {
    const r = await registerSaleOrder(UID, order("op-x", [
      { inventoryId: "A", quantity: 2 },
      { inventoryId: "B", quantity: 9 },
    ]));
    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.code).toBe("insufficient_stock"); expect(r.message).toMatch(/Producto B/); }
    expect(stock("A")).toBe(10);
    expect(stock("B")).toBe(5);
    expect(count(`sales/${UID}/records/`)).toBe(0);
    expect(count(`inventoryMovements/${UID}/records/`)).toBe(0);
  });

  it("dos ventas concurrentes que no caben juntas: una entra y la otra se rechaza", async () => {
    const [a, b] = await Promise.all([
      registerSaleOrder(UID, order("op-1", [{ inventoryId: "B", quantity: 4 }])),
      registerSaleOrder(UID, order("op-2", [{ inventoryId: "B", quantity: 4 }])),
    ]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(stock("B")).toBe(1);
    expect(count(`sales/${UID}/records/`)).toBe(1);
  });

  it("reusar el mismo operationId con otros datos no registra nada y avisa", async () => {
    await registerSaleOrder(UID, order("op-7", [{ inventoryId: "A", quantity: 1 }]));
    const r = await registerSaleOrder(UID, order("op-7", [{ inventoryId: "A", quantity: 2 }]));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe("operation_mismatch");
    expect(stock("A")).toBe(9);
  });
});
