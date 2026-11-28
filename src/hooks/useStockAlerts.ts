import { useMemo } from "react";
import { useRole } from "@/hooks/useRole";
import { useInventory } from "@/hooks/useInventory";
import { getStockStatus } from "@/lib/utils";

// Usa el mismo caché de inventario que el resto de la app (useInventory elige la fuente según
// el rol), así el contador no hace una lectura propia ni depende del acceso directo a Firestore.
export function useStockAlerts() {
  const { can } = useRole();
  const { items } = useInventory(can("inventario").canView);

  return useMemo(
    () => items.filter((i) => getStockStatus(i) === "critical").length,
    [items]
  );
}
