import {
  collection, doc, addDoc, getDoc, updateDoc, runTransaction, Timestamp,
} from "firebase/firestore";
import { db } from "@/lib/firebase";
import type { Company } from "@/types";
import { normalizeCompanyRnc } from "@/lib/companyRnc";

const companiesCol = collection(db, "companies");

export async function createCompany(
  ownerId: string,
  data: Omit<Company, "id" | "ownerId" | "createdAt">
): Promise<{ ok: boolean; id?: string; message: string }> {
  try {
    const ref = await addDoc(companiesCol, {
      ...data,
      ownerId,
      createdAt: Timestamp.now(),
    });
    return { ok: true, id: ref.id, message: "Empresa registrada" };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Error";
    return { ok: false, message: msg };
  }
}

export async function getCompany(companyId: string): Promise<Company | null> {
  const snap = await getDoc(doc(companiesCol, companyId));
  if (!snap.exists()) return null;
  return { id: snap.id, ...snap.data() } as Company;
}

export async function updateCompany(
  companyId: string,
  data: Partial<Omit<Company, "id" | "ownerId" | "createdAt">>
): Promise<void> {
  await updateDoc(doc(companiesCol, companyId), data);
}

/** Guarda solo el RNC de la empresa vinculada al administrador autenticado.
 * Si no existe ficha, la creación y el vínculo se confirman juntos.
 */
export async function saveCompanyRnc(
  ownerId: string,
  value: string,
  initial: Omit<Company, "id" | "ownerId" | "createdAt">,
): Promise<{ company: Company; created: boolean }> {
  const rif = normalizeCompanyRnc(value);
  if (!rif) throw new Error("Escribe un RNC de 9 dígitos o una cédula de 11 dígitos");
  const userRef = doc(db, "users", ownerId);
  const newCompanyRef = doc(companiesCol);
  return runTransaction(db, async (tx) => {
    const user = await tx.get(userRef);
    if (!user.exists() || user.data().role !== "admin") {
      throw new Error("Solo el administrador puede guardar el RNC de su empresa");
    }
    const companyId = user.data().companyId as string | undefined;
    if (companyId) {
      const companyRef = doc(companiesCol, companyId);
      const existing = await tx.get(companyRef);
      if (!existing.exists() || existing.data().ownerId !== ownerId) {
        throw new Error("No se pudo verificar la empresa vinculada a tu cuenta");
      }
      tx.update(companyRef, { rif });
      return { company: { ...existing.data(), id: existing.id, rif } as Company, created: false };
    }
    const company: Company = { ...initial, rif, id: newCompanyRef.id, ownerId, createdAt: Timestamp.now() };
    const { id: _id, ...data } = company;
    tx.set(newCompanyRef, data);
    tx.update(userRef, { companyId: newCompanyRef.id, companyName: initial.name });
    return { company, created: true };
  });
}
