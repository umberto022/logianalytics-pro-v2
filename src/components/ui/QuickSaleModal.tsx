"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { X, Zap, ShoppingCart } from "lucide-react";
import toast from "react-hot-toast";
import { format } from "date-fns";
import { useAuth } from "@/contexts/AuthContext";
import { useRole } from "@/hooks/useRole";
import { useSalesPolicy } from "@/hooks/useSalesPolicy";
import { evaluateSalePrice, isOutsideRange, priceProblemMessage, fmtPct, PRICE_REASON_MIN, PRICE_REASON_MAX } from "@/lib/salePricing";
import { listInventoryForRole } from "@/lib/costScopedData";
import { registerSale, newSaleOperationId } from "@/lib/firestore/sales";
import { fmtCurrency, fmt } from "@/lib/utils";
import type { InventoryItem } from "@/types";

interface Props {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
}

export function QuickSaleModal({ isOpen, onClose, onSuccess }: Props) {
  const { user } = useAuth();
  const { workspaceId, role, isAdmin, canSeeProfit } = useRole();
  const { policy: salesPolicy } = useSalesPolicy(isOpen);
  const [priceReason, setPriceReason] = useState("");
  const [items,  setItems]  = useState<InventoryItem[]>([]);
  const [saving, setSaving] = useState(false);
  const operationIdRef = useRef<string | null>(null);
  const submittingRef  = useRef(false);
  const [form,   setForm]   = useState({
    inventoryId: "", quantity: 1, unitPrice: 0,
    route: "", client: "", saleDate: format(new Date(), "yyyy-MM-dd"),
  });

  const load = useCallback(async () => {
    if (!user || !isOpen) return;
    // La fuente depende del rol: quien no ve el costo recibe la lista sin costo del servidor.
    const inv = await listInventoryForRole(workspaceId, role);
    setItems(inv);
    if (inv.length) {
      setForm((p) => ({ ...p, inventoryId: inv[0].id, unitPrice: inv[0].salePrice }));
    }
  }, [user, isOpen]);

  useEffect(() => { load(); }, [load]);

  // Close on Escape
  useEffect(() => {
    if (!isOpen) return;
    const handler = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [isOpen, onClose]);

  const selected = items.find((i) => i.id === form.inventoryId);
  // Administración debe indicar el motivo si el precio queda fuera del rango de Ventas.
  const adminNeedsPriceReason = isAdmin && !!selected && isOutsideRange(form.unitPrice, selected.salePrice, salesPolicy?.maxDiscountPct ?? 0);
  const total  = form.quantity * form.unitPrice;
  // Ganancia y margen: solo para quien puede verlos (el costo ni siquiera llega a los demás).
  const cost   = canSeeProfit ? form.quantity * (selected?.unitCost ?? 0) : 0;
  const profit = total - cost;
  const pct    = total > 0 ? (profit / total) * 100 : 0;

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!form.inventoryId || !user || submittingRef.current) return;
    if (form.quantity < 1) { toast.error("La cantidad debe ser al menos 1"); return; }
    if (form.unitPrice < 0) { toast.error("El precio no puede ser negativo"); return; }
    if (selected && form.quantity > selected.currentStock) {
      toast.error(`Stock insuficiente (disponible: ${selected.currentStock})`); return;
    }
    // Aviso antes de enviar; quien decide el precio es el servidor.
    const reason = adminNeedsPriceReason ? priceReason.trim() : "";
    if (!isAdmin && form.unitPrice <= 0) {
      toast.error("El precio cero está reservado a Administración. Escribe un precio mayor que cero."); return;
    }
    if (selected && salesPolicy) {
      const check = evaluateSalePrice({
        role: isAdmin ? "admin" : "ventas", unitPrice: form.unitPrice, listPrice: selected.salePrice,
        maxDiscountPct: salesPolicy.maxDiscountPct, reason,
      });
      if (!check.ok) { toast.error(priceProblemMessage(selected.name, check, fmtCurrency)); return; }
    }
    submittingRef.current = true;
    setSaving(true);
    operationIdRef.current ??= newSaleOperationId();
    const r = await registerSale(workspaceId, {
      operationId: operationIdRef.current,
      inventoryId: form.inventoryId,
      quantity: form.quantity,
      unitPrice: form.unitPrice,
      route: form.route,
      zone: "",
      client: form.client,
      saleDate: new Date(form.saleDate),
      ...(reason ? { priceReason: reason } : {}),
    });
    submittingRef.current = false;
    setSaving(false);
    if (r.ok) {
      operationIdRef.current = null;
      toast.success(r.message);
      setForm((p) => ({ ...p, quantity: 1, route: "", client: "" }));
      setPriceReason("");
      onSuccess?.();
      onClose();
    } else {
      if (r.code === "operation_mismatch") operationIdRef.current = null;
      toast.error(r.message);
    }
  }

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/50 backdrop-blur-sm animate-fade-in"
        onClick={onClose}
      />

      {/* Sheet */}
      <div className="relative w-full sm:max-w-lg bg-white rounded-t-3xl sm:rounded-2xl shadow-2xl p-6 z-10 animate-slide-up dark:bg-slate-800">
        {/* Handle bar (mobile) */}
        <div className="w-10 h-1 bg-slate-200 rounded-full mx-auto mb-5 sm:hidden dark:bg-slate-700" />

        <div className="flex items-center justify-between mb-5">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 bg-brand-500 rounded-xl flex items-center justify-center shadow-sm">
              <Zap size={17} className="text-white" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-800 leading-none dark:text-slate-100">Venta rápida</h2>
              <p className="text-xs text-slate-400 mt-0.5">Registra sin salir de esta pantalla</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 flex items-center justify-center rounded-xl text-slate-400 hover:text-slate-600 hover:bg-slate-100 dark:hover:text-slate-200 dark:hover:bg-slate-700 transition"
          >
            <X size={17} />
          </button>
        </div>

        {items.length === 0 ? (
          <div className="text-center py-10 text-slate-400">
            <ShoppingCart size={36} className="mx-auto mb-3 text-slate-200 dark:text-slate-600" />
            <p className="text-sm font-medium">No tienes productos en inventario</p>
            <p className="text-xs mt-1">Ve a <strong className="text-slate-500 dark:text-slate-400">Inventario</strong> para agregarlos primero</p>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            {/* Product */}
            <div>
              <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5 dark:text-slate-400">Producto</label>
              <select
                value={form.inventoryId}
                onChange={(e) => {
                  const item = items.find((i) => i.id === e.target.value);
                  setForm((p) => ({ ...p, inventoryId: e.target.value, unitPrice: item?.salePrice ?? 0 }));
                }}
                className="w-full px-3 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
              >
                {items.map((i) => (
                  <option key={i.id} value={i.id}>
                    {i.name}{i.color ? ` · ${i.color}` : ""} — stock: {i.currentStock}
                  </option>
                ))}
              </select>
              {selected && (
                <p className="text-xs text-slate-400 mt-1 pl-1">
                  Precio sugerido: <strong className="text-slate-600 dark:text-slate-300">{fmtCurrency(selected.salePrice)}</strong>
                </p>
              )}
            </div>

            {/* Fields grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5 dark:text-slate-400">Cantidad</label>
                <input
                  type="number" min={1} max={selected?.currentStock}
                  value={form.quantity}
                  onChange={(e) => setForm((p) => ({ ...p, quantity: Number(e.target.value) }))}
                  className="w-full px-3 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5 dark:text-slate-400">Precio ($)</label>
                <input
                  type="number" min={isAdmin ? 0 : 0.01} step="0.01"
                  value={form.unitPrice}
                  onChange={(e) => setForm((p) => ({ ...p, unitPrice: Number(e.target.value) }))}
                  className="w-full px-3 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5 dark:text-slate-400">Ruta</label>
                <input
                  value={form.route}
                  placeholder="ej. Norte, Sur"
                  onChange={(e) => setForm((p) => ({ ...p, route: e.target.value }))}
                  className="w-full px-3 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder-slate-400"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-500 uppercase tracking-wide mb-1.5 dark:text-slate-400">Cliente</label>
                <input
                  value={form.client}
                  placeholder="Nombre o código"
                  onChange={(e) => setForm((p) => ({ ...p, client: e.target.value }))}
                  className="w-full px-3 py-2.5 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder-slate-400"
                />
              </div>
            </div>

            {salesPolicy && !isAdmin && (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {salesPolicy.maxDiscountPct > 0
                  ? `Puedes cobrar desde ${fmtPct(salesPolicy.maxDiscountPct)} % menos hasta el precio de lista. Fuera de ese rango lo autoriza Administración.`
                  : "Solo puedes cobrar el precio de lista. Otro precio lo autoriza Administración."}
              </p>
            )}
            {adminNeedsPriceReason && (
              <div>
                <label htmlFor="quick-price-reason" className="block text-xs font-semibold text-amber-700 uppercase tracking-wide mb-1.5 dark:text-amber-300">
                  Motivo del precio fuera del rango (obligatorio)
                </label>
                <input
                  id="quick-price-reason" value={priceReason} maxLength={PRICE_REASON_MAX}
                  onChange={(e) => setPriceReason(e.target.value)}
                  placeholder={`Mínimo ${PRICE_REASON_MIN} caracteres; queda en la venta y en la auditoría`}
                  className="w-full px-3 py-2.5 border border-amber-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 bg-amber-50 dark:border-amber-500/30 dark:bg-slate-800 dark:text-slate-100"
                />
              </div>
            )}

            {/* Vista previa: total para todos; ganancia y margen solo para quien puede verlos */}
            <div className="bg-gradient-to-r from-slate-50 to-brand-50 rounded-xl px-4 py-3 border border-slate-100 flex items-center gap-0 divide-x divide-slate-200 dark:from-slate-700/40 dark:to-brand-500/10 dark:border-slate-700 dark:divide-slate-700">
              {[
                { label: "Total",    value: fmtCurrency(total),  color: "text-indigo-600 dark:text-indigo-300" },
                ...(canSeeProfit ? [
                  { label: "Ganancia", value: fmtCurrency(profit), color: profit >= 0 ? "text-emerald-600 dark:text-emerald-400" : "text-red-500 dark:text-red-400" },
                  { label: "Margen",   value: `${fmt(pct, 1)}%`,   color: pct >= 20 ? "text-emerald-600 dark:text-emerald-400" : pct >= 10 ? "text-amber-500 dark:text-amber-400" : "text-red-500 dark:text-red-400" },
                ] : []),
              ].map(({ label, value, color }) => (
                <div key={label} className="flex-1 px-3 text-center">
                  <p className="text-xs text-slate-400 mb-0.5">{label}</p>
                  <p className={`font-bold text-sm ${color}`}>{value}</p>
                </div>
              ))}
            </div>

            <button
              type="submit"
              disabled={saving}
              className="w-full bg-brand-600 hover:bg-brand-700 active:bg-brand-800 text-white font-bold py-3.5 rounded-xl transition-all disabled:opacity-50 flex items-center justify-center gap-2 shadow-sm hover:shadow-md"
            >
              {saving ? (
                <><div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" /> Registrando…</>
              ) : (
                <><Zap size={16} /> Registrar venta</>
              )}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
