// Acciones del registro de auditoría (`auditLog/{empresa}/events`) y quién puede escribir cada una.
//
// ÚNICA fuente en el código. `firestore.rules` repite estas listas (las reglas no pueden importar
// código) y `src/lib/auditActions.test.ts` comprueba que ambas coinciden: si se añade una acción
// aquí hay que añadirla también en las reglas, o la prueba falla.
// Ver docs/REGLAS_RECEPCION_AUDITORIA.md.

/**
 * Acciones que SOLO escribe el servidor (Admin SDK), dentro de la misma transacción que la
 * operación que describen. Las reglas rechazan que el navegador cree eventos con estas acciones.
 *  - sale_register        → /api/ventas/registrar y /api/catalogo/solicitudes/convertir
 *  - sales_policy_update  → /api/ventas/politica
 *  - stock_adjust         → /api/inventario/ajustar y /api/compras/recibir
 *  - purchase_receive     → /api/compras/recibir
 */
export const SERVER_ONLY_AUDIT_ACTIONS = [
  "sale_register",
  "sales_policy_update",
  "stock_adjust",
  "purchase_receive",
] as const;

/**
 * Acciones que el navegador registra con `logAudit` (src/lib/firestore/auditLog.ts), agrupadas
 * por los roles que pueden hacer la operación según las reglas de la colección correspondiente.
 * Las reglas solo aceptan cada acción a los roles de su grupo.
 *
 * `raw_material_add` y `raw_material_stock_adjust` también las escribe el servidor al recibir una
 * orden de insumos (src/lib/stockServer.ts); siguen aquí porque el alta y el ajuste manual de
 * insumos se registran desde el navegador (solo Administración).
 */
export const CLIENT_AUDIT_ACTIONS_BY_ROLES = {
  inventario: {
    roles: ["admin", "logistica"],
    actions: ["inventory_add", "inventory_update", "inventory_delete"],
  },
  compras: {
    roles: ["admin", "compras", "logistica"],
    actions: ["purchase_create", "purchase_update", "purchase_delete"],
  },
  clientes: {
    roles: ["admin", "ventas"],
    actions: ["customer_add", "customer_update", "customer_delete"],
  },
  proveedores: {
    roles: ["admin", "compras"],
    actions: ["supplier_add", "supplier_update", "supplier_delete"],
  },
  insumos: {
    roles: ["admin"],
    actions: [
      "raw_material_add", "raw_material_update", "raw_material_delete",
      "raw_material_stock_adjust", "production_register",
    ],
  },
} as const;

type ClientGroup = (typeof CLIENT_AUDIT_ACTIONS_BY_ROLES)[keyof typeof CLIENT_AUDIT_ACTIONS_BY_ROLES];

export type ServerOnlyAuditAction = (typeof SERVER_ONLY_AUDIT_ACTIONS)[number];
export type ClientAuditAction = ClientGroup["actions"][number];
export type AuditAction = ServerOnlyAuditAction | ClientAuditAction;

/** Todas las acciones que el navegador puede registrar. */
export const CLIENT_AUDIT_ACTIONS: readonly ClientAuditAction[] =
  Object.values(CLIENT_AUDIT_ACTIONS_BY_ROLES).flatMap((g) => [...g.actions] as ClientAuditAction[]);

/** Límites de tamaño de un evento escrito desde el navegador (los mismos que en las reglas). */
export const AUDIT_LIMITS = { entityId: 200, entityName: 500, detail: 2000 } as const;

const clip = (v: unknown, max: number) => String(v ?? "").slice(0, max);

/** Recorta los textos de un evento a los límites que aceptan las reglas. */
export function clipAuditTexts(entityId: unknown, entityName: unknown, detail: unknown) {
  return {
    entityId: clip(entityId, AUDIT_LIMITS.entityId),
    entityName: clip(entityName, AUDIT_LIMITS.entityName),
    detail: clip(detail, AUDIT_LIMITS.detail),
  };
}
