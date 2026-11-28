// Quién ve el costo, la ganancia y el margen. ÚNICA fuente de verdad: las pantallas, las
// exportaciones, los hooks que eligen de dónde leer y las rutas de servidor consultan este
// módulo. `firestore.rules` no puede importarlo: sus listas de roles deben coincidir con
// ROLES_CON_COSTO (ver docs/COSTOS_POR_PERFIL.md) y las pruebas de reglas lo comprueban.
//
// Módulo puro (sin React ni Firebase) para poder usarlo en cliente, servidor y pruebas.
import type { Department } from "@/types";

/**
 * Matriz de visibilidad.
 *
 * - `cost`: costo de compra/fabricación de un producto (`unitCost`, `totalCost`, historial de
 *   costos, valor del inventario a costo).
 * - `profit`: ganancia y margen de las ventas (cualquier dato del que se deduzcan).
 *
 * Decisiones del negocio (noviembre de 2026): Compras y Logística conservan el costo de compra;
 * Ventas no ve costo, ganancia ni margen, ni en pantalla ni en los datos.
 * - Compras ve el costo de compra (arma órdenes y negocia con proveedores) pero no la ganancia
 *   ni el margen de las ventas.
 * - Logística ve el costo de compra: hoy crea y edita productos (el costo unitario es un campo
 *   de ese formulario), importa inventario por CSV, recibe órdenes de compra y arma las
 *   sugerencias de reposición, todo con su costo. No ve ganancia ni margen. Quitarle el costo
 *   exige antes mover esas escrituras al servidor.
 */
export const COST_VISIBILITY: Record<Department, { cost: boolean; profit: boolean }> = {
  admin:     { cost: true,  profit: true  },
  compras:   { cost: true,  profit: false },
  logistica: { cost: true,  profit: false },
  ventas:    { cost: false, profit: false },
};

const entry = (role: Department | string | null | undefined) =>
  (role && Object.prototype.hasOwnProperty.call(COST_VISIBILITY, role))
    ? COST_VISIBILITY[role as Department]
    : { cost: false, profit: false }; // rol desconocido o ausente: no ve nada

/** ¿Este rol puede ver el costo de compra/fabricación? Rol desconocido = no. */
export function canSeeCost(role: Department | string | null | undefined): boolean {
  return entry(role).cost;
}

/** ¿Este rol puede ver ganancia y margen? Rol desconocido = no. */
export function canSeeProfit(role: Department | string | null | undefined): boolean {
  return entry(role).profit;
}

/** Roles que ven el costo: los únicos que leen los documentos completos de inventario. */
export const ROLES_CON_COSTO = (Object.keys(COST_VISIBILITY) as Department[]).filter((r) => COST_VISIBILITY[r].cost);

/** Roles que ven ganancia: los únicos que leen los documentos completos de ventas. */
export const ROLES_CON_GANANCIA = (Object.keys(COST_VISIBILITY) as Department[]).filter((r) => COST_VISIBILITY[r].profit);

// ─── Proyección sin costo ─────────────────────────────────────────────────────
//
// Lista de campos PERMITIDOS (no una lista de campos prohibidos): un campo nuevo en el
// documento no sale hacia un perfil sin permiso hasta que alguien lo agregue aquí a propósito.

/** Campos de un producto de inventario que puede ver un perfil sin acceso al costo. */
export const INVENTORY_PUBLIC_FIELDS = [
  "sku", "name", "category", "color", "supplier", "currentStock", "minStock", "maxStock",
  "salePrice", "dailyDemand", "leadTimeDays", "imageUrl", "updatedAt", "catalog",
] as const;

/** Campos de una venta que puede ver un perfil sin acceso al costo ni a la ganancia. */
export const SALE_PUBLIC_FIELDS = [
  "saleOrderId", "invoiceNumber", "ncf", "inventoryId", "sku", "productName", "category",
  "quantity", "unitPrice", "route", "zone", "client", "clientRnc", "clientAddress", "clientPhone",
  "clientEmail", "notes", "paymentStatus", "dueDate", "saleDate", "totalRevenue", "listPrice",
  "discountPct", "priceMaxDiscountPct", "priceOverride", "priceReason", "priceAuthorizedBy",
  "catalogDiscountPct", "catalogDiscountCents", "grossUnitPrice", "saleDay", "registeredBy", "registeredAt", "quoteId",
  "advanceAmountCents", "balanceDueCents", "deliveryStatus", "updatedAt",
] as const;

/** Campos de fecha (Timestamp de Firestore) que viajan como milisegundos en el JSON. */
export const INVENTORY_DATE_FIELDS = ["updatedAt"] as const;
export const SALE_DATE_FIELDS = ["dueDate", "saleDate", "registeredAt", "updatedAt"] as const;

/** Claves que NUNCA deben aparecer en una respuesta para un perfil sin permiso (para pruebas). */
export const COST_KEYS = [
  "unitCost", "totalCost", "profit", "cost", "margin", "marginPct", "priceHistory",
] as const;

/** Copia solo los campos permitidos (y definidos) de un documento. */
export function pickFields<T extends Record<string, unknown>>(
  data: T, fields: readonly string[]
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of fields) {
    if (Object.prototype.hasOwnProperty.call(data, k) && data[k] !== undefined) out[k] = data[k];
  }
  return out;
}

/** Busca en profundidad claves de costo en un valor JSON. Devuelve las rutas encontradas. */
export function findCostKeys(value: unknown, path = ""): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => findCostKeys(v, `${path}[${i}]`));
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => {
      const here = path ? `${path}.${k}` : k;
      const hit = (COST_KEYS as readonly string[]).includes(k) ? [here] : [];
      return [...hit, ...findCostKeys(v, here)];
    });
  }
  return [];
}
