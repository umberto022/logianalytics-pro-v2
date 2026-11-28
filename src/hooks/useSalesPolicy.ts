"use client";

import { useCallback, useEffect, useState } from "react";
import { useAuth } from "@/contexts/AuthContext";
import { getSalesPolicy, type SalesPolicy } from "@/lib/salesPolicyClient";

/**
 * Política de precios de la empresa, leída del servidor. Sirve para avisar en pantalla antes de
 * enviar una venta; quien decide es /api/ventas/registrar. `policy` es null mientras carga o si
 * la consulta falló (en ese caso la pantalla no adelanta nada y responde el servidor).
 */
export function useSalesPolicy(enabled = true) {
  const { user } = useAuth();
  const [policy, setPolicy] = useState<SalesPolicy | null>(null);

  const reload = useCallback(async () => {
    if (!user || !enabled) return;
    const r = await getSalesPolicy();
    setPolicy(r.ok ? { maxDiscountPct: r.maxDiscountPct, configured: r.configured, canEdit: r.canEdit } : null);
  }, [user, enabled]);

  useEffect(() => { reload(); }, [reload]);

  return { policy, reload };
}
