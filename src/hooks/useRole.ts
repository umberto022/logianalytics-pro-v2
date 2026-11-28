"use client";

import { useAuth } from "@/contexts/AuthContext";
import { canEditModule, canViewModule, type ModuleKey } from "@/lib/permissions";
import { canSeeCost, canSeeProfit } from "@/lib/costVisibility";
import type { Department } from "@/types";

export function useRole() {
  const { profile, disabledModules, enabledModules } = useAuth();
  const role: Department = profile?.role ?? "ventas";
  const workspaceId = profile?.workspaceId ?? profile?.id ?? "";

  return {
    role,
    workspaceId,
    isAdmin: role === "admin",
    isPlatformAdmin: profile?.platformAdmin === true,
    /** Ve el costo de compra/fabricación (matriz en src/lib/costVisibility.ts). */
    canSeeCost: canSeeCost(role),
    /** Ve ganancia y margen (matriz en src/lib/costVisibility.ts). */
    canSeeProfit: canSeeProfit(role),
    can(moduleKey: ModuleKey) {
      return {
        canEdit: canEditModule(role, moduleKey, disabledModules, enabledModules),
        canView: canViewModule(role, moduleKey, disabledModules, enabledModules),
      };
    },
  };
}
