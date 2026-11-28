// Cliente de /api/ventas/politica: la política de precios no se lee ni se escribe en Firestore
// desde el navegador, siempre por el servidor.
import { auth } from "@/lib/firebase";

export interface SalesPolicy {
  maxDiscountPct: number;
  /** false mientras la empresa no haya guardado una política (rige 0 %). */
  configured: boolean;
  canEdit: boolean;
}

type PolicyResult = ({ ok: true } & SalesPolicy) | { ok: false; message: string };

async function call(method: "GET" | "PUT", body?: unknown): Promise<PolicyResult> {
  try {
    const user = auth.currentUser;
    if (!user) return { ok: false, message: "Inicia sesión para ver la política de precios." };
    const token = await user.getIdToken();
    // `t` evita que un caché intermedio devuelva la respuesta de otra consulta (ver noStoreJson).
    const res = await fetch(`/api/ventas/politica?t=${Date.now()}`, {
      method,
      cache: "no-store",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = await res.json().catch(() => null);
    if (json && typeof json === "object" && "ok" in json) return json as PolicyResult;
    return { ok: false, message: "Respuesta inesperada del servidor." };
  } catch {
    return { ok: false, message: "No se pudo conectar con el servidor." };
  }
}

export const getSalesPolicy = () => call("GET");
export const saveSalesPolicy = (maxDiscountPct: number) => call("PUT", { maxDiscountPct });
