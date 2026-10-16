import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Company } from "@/types";
const mocks = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn(), set: vi.fn() }));
vi.mock("@/lib/firebase", () => ({ db: {} }));
vi.mock("firebase/firestore", () => ({
  collection: (_db: unknown, path: string) => ({ path }),
  doc: (base: { path?: string }, ...parts: string[]) => ({ path: [base.path, ...parts].filter(Boolean).join("/") || "new-company", id: parts.at(-1) || "new-company" }),
  runTransaction: (_db: unknown, fn: (tx: typeof mocks) => Promise<unknown>) => fn(mocks),
  Timestamp: { now: () => ({ seconds: 1 }) },
  addDoc: vi.fn(), getDoc: vi.fn(), updateDoc: vi.fn(),
}));
import { saveCompanyRnc } from "./companies";
const initial = { name: "Empresa", rif: "", address: "", phone: "", email: "", industry: "Otro", country: "República Dominicana" } as Omit<Company, "id" | "ownerId" | "createdAt">;
const snap = (id: string, data: object) => ({ id, exists: () => true, data: () => data });
beforeEach(() => { vi.resetAllMocks(); });

describe("guardado del RNC por empresa", () => {
  it("usa la empresa del perfil y actualiza únicamente su RNC", async () => {
    mocks.get.mockResolvedValueOnce(snap("owner-a", { role: "admin", companyId: "company-a" }))
      .mockResolvedValueOnce(snap("company-a", { ...initial, ownerId: "owner-a", name: "Nombre original" }));
    const result = await saveCompanyRnc("owner-a", "123-45678-9", { ...initial, name: "Cambio sin guardar" });
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ path: "companies/company-a" }), { rif: "123456789" });
    expect(mocks.set).not.toHaveBeenCalled();
    expect(result.company.name).toBe("Nombre original");
  });
  it("una ficha nueva y su vínculo se escriben en la misma transacción", async () => {
    mocks.get.mockResolvedValueOnce(snap("owner-a", { role: "admin" }));
    const result = await saveCompanyRnc("owner-a", "00112345678", initial);
    expect(result.created).toBe(true);
    expect(mocks.set).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ ownerId: "owner-a", rif: "00112345678" }));
    expect(mocks.update).toHaveBeenCalledWith(expect.objectContaining({ path: "users/owner-a" }), { companyId: result.company.id, companyName: "Empresa" });
  });
  it("rechaza una empresa vinculada que pertenece a otra cuenta", async () => {
    mocks.get.mockResolvedValueOnce(snap("owner-a", { role: "admin", companyId: "company-b" }))
      .mockResolvedValueOnce(snap("company-b", { ...initial, ownerId: "owner-b" }));
    await expect(saveCompanyRnc("owner-a", "123456789", initial)).rejects.toThrow("empresa vinculada");
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.set).not.toHaveBeenCalled();
  });
  it("rechaza formatos incompletos antes de acceder a datos", async () => {
    await expect(saveCompanyRnc("owner-a", "123", initial)).rejects.toThrow("9 dígitos");
    expect(mocks.get).not.toHaveBeenCalled();
  });
});
