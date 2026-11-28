"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRole } from "@/hooks/useRole";
import { getSalesForRole } from "@/lib/costScopedData";
import type { Period } from "@/types";

export const SALES_KEY = (uid: string, period: Period) => ["sales", uid, period];

export function useSales(period: Period, enabled: boolean = true) {
  const { workspaceId, role, canSeeProfit } = useRole();

  // La fuente depende del rol: Firestore directo para quien ve la ganancia, lista del servidor
  // sin costo ni ganancia para quien no (ver src/lib/costScopedData.ts). La fuente va al final
  // de la clave para que un cambio de cuenta no reutilice la lista de otro perfil.
  const query = useQuery({
    queryKey:  [...SALES_KEY(workspaceId, period), canSeeProfit ? "completo" : "sin-costo"],
    queryFn:   () => getSalesForRole(workspaceId, role, period),
    enabled:   !!workspaceId && enabled,
    staleTime: 60 * 1000,
  });

  return {
    sales:   query.data ?? [],
    loading: query.isLoading,
    error:   query.error,
    refetch: query.refetch,
  };
}

export function useInvalidateSales() {
  const { workspaceId } = useRole();
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: ["sales", workspaceId] });
}
