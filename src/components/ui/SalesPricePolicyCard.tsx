"use client";

import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { Percent } from "lucide-react";
import { useSalesPolicy } from "@/hooks/useSalesPolicy";
import { saveSalesPolicy } from "@/lib/salesPolicyClient";
import { fmtPct } from "@/lib/salePricing";

/**
 * Configuración → Política de precios de venta. Solo se muestra a Administración; el servidor
 * vuelve a comprobar el rol al guardar.
 */
export function SalesPricePolicyCard() {
  const { policy, reload } = useSalesPolicy();
  const [value, setValue] = useState("0");
  const [saving, setSaving] = useState(false);

  useEffect(() => { if (policy) setValue(fmtPct(policy.maxDiscountPct)); }, [policy]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const pct = Number(value);
    if (value.trim() === "" || !Number.isFinite(pct) || pct < 0 || pct > 100) {
      toast.error("Escribe un porcentaje entre 0 y 100.");
      return;
    }
    setSaving(true);
    const r = await saveSalesPolicy(pct);
    setSaving(false);
    if (r.ok) {
      toast.success(`Descuento máximo de Ventas: ${fmtPct(r.maxDiscountPct)} %`);
      reload();
    } else {
      toast.error(r.message);
    }
  }

  return (
    <div className="md:col-span-2 bg-white dark:bg-slate-800 rounded-2xl border border-slate-100 dark:border-slate-700 p-6 shadow-sm">
      <div className="flex items-center gap-2 mb-1">
        <Percent size={18} className="text-brand-600" />
        <h2 className="font-semibold text-slate-700 dark:text-slate-100">Política de precios de venta</h2>
      </div>
      <p className="text-sm text-slate-500 dark:text-slate-400 mb-4 leading-relaxed">
        El precio de lista es el precio de venta de cada producto en Inventario. El rol Ventas puede cobrar
        desde ese precio menos este descuento máximo hasta el precio de lista, ambos inclusive. Fuera de ese
        rango (más bajo, más alto o a precio cero) solo puede vender Administración, indicando el motivo.
      </p>

      <form onSubmit={save} className="flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor="sales-max-discount" className="block text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide mb-1.5">
            Descuento máximo de Ventas (%)
          </label>
          <input
            id="sales-max-discount"
            type="number" min={0} max={100} step="0.01" inputMode="decimal"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            disabled={!policy || saving}
            className="w-40 px-3 py-2.5 border border-slate-200 dark:border-slate-700 rounded-xl text-sm bg-slate-50 dark:bg-slate-800 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:opacity-50"
          />
        </div>
        <button
          type="submit"
          disabled={!policy || saving}
          className="px-4 py-2.5 rounded-xl bg-brand-600 text-white text-sm font-semibold hover:bg-brand-700 transition disabled:opacity-50"
        >
          {saving ? "Guardando…" : "Guardar política"}
        </button>
      </form>

      <p className="text-xs text-slate-500 dark:text-slate-400 mt-3">
        {!policy
          ? "Cargando la política vigente…"
          : policy.configured
            ? `Vigente: Ventas puede cobrar desde ${fmtPct(policy.maxDiscountPct)} % menos hasta el precio de lista.`
            : "Todavía no hay una política guardada: Ventas solo puede cobrar el precio de lista (0 % de descuento)."}
        {" "}Cada cambio queda en la auditoría de actividad.
      </p>
    </div>
  );
}
