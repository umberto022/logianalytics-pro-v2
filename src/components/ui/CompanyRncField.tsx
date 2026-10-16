"use client";

import { useRef, useState } from "react";
import { normalizeCompanyRnc } from "@/lib/companyRnc";

type Props = {
  value: string;
  savedValue: string;
  onChange: (value: string) => void;
  onSave: (value: string) => Promise<void>;
  disabled?: boolean;
  inputClassName: string;
  labelClassName: string;
};

export function CompanyRncField({ value, savedValue, onChange, onSave, disabled, inputClassName, labelClassName }: Props) {
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [error, setError] = useState("");
  const saving = useRef(false);

  async function persist() {
    if (disabled || saving.current || value === savedValue) return;
    const normalized = normalizeCompanyRnc(value);
    if (!normalized) {
      if (!value && !savedValue) return;
      setError("Escribe un RNC de 9 dígitos o una cédula de 11 dígitos. El dato anterior se conserva.");
      setStatus("error");
      return;
    }
    if (normalized === savedValue) { onChange(normalized); setStatus("saved"); return; }
    saving.current = true;
    setStatus("saving");
    try {
      await onSave(normalized);
      onChange(normalized);
      setStatus("saved");
    } catch {
      setError("No se pudo guardar el RNC. Revisa tu conexión y vuelve a intentarlo.");
      setStatus("error");
    } finally { saving.current = false; }
  }

  return (
    <div>
      <label htmlFor="company-rnc" className={labelClassName}>RNC / Cédula de la empresa</label>
      <input id="company-rnc" value={value} inputMode="numeric" autoComplete="off"
        disabled={disabled || status === "saving"} aria-invalid={status === "error"}
        aria-describedby="company-rnc-status" className={inputClassName}
        onChange={(event) => { onChange(event.target.value); setStatus("idle"); }} onBlur={persist} />
      <p id="company-rnc-status" role="status" className={`text-xs mt-1 ${status === "error" ? "text-red-600" : "text-slate-500 dark:text-slate-400"}`}>
        {status === "saving" ? "Guardando RNC…" : status === "error" ? error
          : status === "saved" || (value && value === savedValue) ? "RNC guardado en esta empresa."
          : "Se guarda automáticamente al salir del campo."}
      </p>
      {status === "error" && normalizeCompanyRnc(value) && (
        <button type="button" onClick={persist} disabled={disabled} className="text-xs text-brand-600 underline mt-1">Reintentar guardado</button>
      )}
    </div>
  );
}
