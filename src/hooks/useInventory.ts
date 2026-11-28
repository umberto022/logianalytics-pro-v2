"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRole } from "@/hooks/useRole";
import { listInventoryForRole } from "@/lib/costScopedData";
import type { InventoryItem } from "@/types";

export const INVENTORY_KEY = (uid: string) => ["inventory", uid];

const EMPTY: InventoryItem[] = [];

export function useInventory(enabled: boolean = true) {
  const { workspaceId, role, canSeeCost } = useRole();

  // La fuente depende del rol: Firestore directo para quien ve el costo, lista del servidor sin
  // costo para quien no (ver src/lib/costScopedData.ts). La fuente va al final de la clave para
  // que un cambio de cuenta en el mismo navegador no reutilice la lista de otro perfil; la
  // invalidación por prefijo (INVENTORY_KEY) sigue funcionando igual.
  const query = useQuery({
    queryKey:  [...INVENTORY_KEY(workspaceId), canSeeCost ? "completo" : "sin-costo"],
    queryFn:   () => listInventoryForRole(workspaceId, role),
    enabled:   !!workspaceId && enabled,
    staleTime: 60 * 1000,
  });

  return {
    items:   query.data ?? EMPTY,
    loading: query.isLoading,
    error:   query.error,
    refetch: query.refetch,
  };
}

/** Invalida el caché de inventario desde cualquier componente tras una mutación */
export function useInvalidateInventory() {
  const { workspaceId } = useRole();
  const qc = useQueryClient();
  return () => qc.invalidateQueries({ queryKey: INVENTORY_KEY(workspaceId) });
}
