"use client";

import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { updatePassword, type User } from "firebase/auth";
import { doc, updateDoc } from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import { updateUserProfile } from "@/lib/firestore/users";
import { createCompany, getCompany, updateCompany, saveCompanyRnc } from "@/lib/firestore/companies";
import { normalizeCompanyRnc } from "@/lib/companyRnc";
import { CompanyRncField } from "@/components/ui/CompanyRncField";
import { SalesPricePolicyCard } from "@/components/ui/SalesPricePolicyCard";
import { getCatalogSettings } from "@/lib/firestore/catalogSettings";
import { uploadToCloudinary } from "@/lib/cloudinaryUpload";
import { useAuth } from "@/contexts/AuthContext";
import { useRole } from "@/hooks/useRole";
import { PageHeader } from "@/components/ui/PageHeader";
import { INDUSTRIES, COUNTRIES, ECF_TYPE_LABELS, type Company, type TaxpayerType, type ECfType } from "@/types";
import { CheckCircle2, Bell, BellOff, Camera, User as UserIcon, History, ShieldCheck, Mail, Send, Receipt, Image as ImageIcon, Copy } from "lucide-react";
import { listAuditLog, type AuditEntry, type AuditAction } from "@/lib/firestore/auditLog";
import {
  isPushEnabled,
  setPushEnabled,
  requestNotificationPermission,
} from "@/lib/notifications";
import { registerFcmToken, unregisterFcmToken, getCurrentFcmToken } from "@/lib/fcm";

const ACTION_LABELS: Record<AuditAction, string> = {
  inventory_add:    "Producto agregado",
  inventory_update: "Producto actualizado",
  inventory_delete: "Producto eliminado",
  stock_adjust:     "Ajuste de stock",
  purchase_create:  "Orden creada",
  purchase_update:  "Orden actualizada",
  purchase_receive: "Orden recibida",
  purchase_delete:  "Orden eliminada",
  sale_register:    "Venta registrada",
  sales_policy_update: "Política de precios cambiada",
  customer_add:     "Cliente agregado",
  customer_update:  "Cliente actualizado",
  customer_delete:  "Cliente eliminado",
  supplier_add:     "Proveedor agregado",
  supplier_update:  "Proveedor actualizado",
  supplier_delete:  "Proveedor eliminado",
  raw_material_add:          "Insumo agregado",
  raw_material_update:       "Insumo actualizado",
  raw_material_delete:       "Insumo eliminado",
  raw_material_stock_adjust: "Ajuste de stock de insumo",
  production_register:       "Producción registrada",
};

const ACTION_COLOR: Record<AuditAction, string> = {
  inventory_add: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
  inventory_update: "bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300",
  inventory_delete: "bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-300",
  stock_adjust: "bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300",
  purchase_create: "bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300",
  purchase_update: "bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300",
  purchase_receive: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
  purchase_delete: "bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-300",
  sale_register: "bg-purple-50 text-purple-700 dark:bg-purple-500/15 dark:text-purple-300",
  sales_policy_update: "bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300",
  customer_add: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
  customer_update: "bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300",
  customer_delete: "bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-300",
  supplier_add: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
  supplier_update: "bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300",
  supplier_delete: "bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-300",
  raw_material_add: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300",
  raw_material_update: "bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300",
  raw_material_delete: "bg-red-50 text-red-700 dark:bg-red-500/15 dark:text-red-300",
  raw_material_stock_adjust: "bg-amber-50 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300",
  production_register: "bg-indigo-50 text-indigo-700 dark:bg-indigo-500/15 dark:text-indigo-300",
};

export default function ConfiguracionPage() {
  const { user, profile, refreshProfile, enabledModules } = useAuth();
  const { workspaceId, isAdmin, canSeeProfit } = useRole();
  const [company, setCompany] = useState<Company | null>(null);
  const [auditLog,     setAuditLog]     = useState<AuditEntry[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditDays,    setAuditDays]    = useState(7);
  const [pushEnabled, setPushEnabledState] = useState(false);
  const [pushPermission, setPushPermission] = useState<NotificationPermission>("default");
  const [sendingReport, setSendingReport] = useState(false);

  useEffect(() => {
    if (typeof window !== "undefined") {
      const enabled = isPushEnabled();
      setPushEnabledState(enabled);
      if ("Notification" in window) setPushPermission(Notification.permission);
      // Backfill: gente que ya tenía notificaciones activadas antes de que existiera el push
      // real (FCM) nunca registró un token — de(re)gistrarlo es gratis si ya existe.
      if (enabled && Notification.permission === "granted" && user) registerFcmToken(user.uid);
    }
  }, [user]);

  async function sendTestReport() {
    const currentUser = auth.currentUser;
    if (!currentUser) return;
    setSendingReport(true);
    try {
      const token = await currentUser.getIdToken();
      const res   = await fetch("/api/send-test-report", {
        method:  "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (data.ok) {
        toast.success(`Reporte enviado a ${data.email}`);
      } else {
        toast.error(`Error: ${data.error ?? "Intenta de nuevo"}`);
      }
    } catch {
      toast.error("Error al enviar el reporte");
    } finally {
      setSendingReport(false);
    }
  }

  async function togglePush() {
    if (!pushEnabled) {
      const permission = await requestNotificationPermission();
      setPushPermission(permission);
      if (permission !== "granted") {
        toast.error("Permite las notificaciones en tu navegador para activar esta función.");
        return;
      }
      setPushEnabled(true);
      setPushEnabledState(true);
      toast.success("Notificaciones de stock crítico activadas");
      // Best-effort: registra este dispositivo para recibir el push real (FCM) aunque la
      // pestaña esté cerrada. Si el navegador no soporta Push API, sigue funcionando con la
      // notificación local instantánea de siempre — no bloquea el toggle.
      if (user) registerFcmToken(user.uid);
    } else {
      setPushEnabled(false);
      setPushEnabledState(false);
      toast("Notificaciones desactivadas", { icon: "🔕" });
      if (user) {
        const token = await getCurrentFcmToken();
        if (token) unregisterFcmToken(user.uid, token);
      }
    }
  }

  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [savingProfile,  setSavingProfile]  = useState(false);
  const [savingCompany,  setSavingCompany]  = useState(false);
  const [savingRnc, setSavingRnc] = useState(false);
  const rncSaving = useRef(false);
  const [savingPassword, setSavingPassword] = useState(false);
  const [savedProfile,   setSavedProfile]   = useState(false);
  const [savedCompany,   setSavedCompany]   = useState(false);
  const [savedPassword,  setSavedPassword]  = useState(false);

  const [prof, setProf] = useState({ fullName: "", phone: "" });
  const [comp, setComp] = useState<{
    name: string; rif: string; address: string; phone: string; email: string;
    industry: string; country: string; tradeName: string; logoUrl: string;
  }>({
    name: "", rif: "", address: "", phone: "", email: "", industry: INDUSTRIES[0], country: COUNTRIES[0],
    tradeName: "", logoUrl: "",
  });
  const [uploadingLogo, setUploadingLogo] = useState(false);
  const [catalogBrand, setCatalogBrand] = useState<{ businessName: string; logoUrl?: string } | null>(null);
  const [pw, setPw] = useState({ current: "", next: "", confirm: "" });

  const [savingECf, setSavingECf] = useState(false);
  const [savedECf,  setSavedECf]  = useState(false);
  const [eCf, setECf] = useState<{
    taxpayerType: TaxpayerType | "";
    eCfEnvironment: "sandbox" | "production";
    alanubeCompanyId: string;
    sequences: Record<Extract<ECfType, "31" | "32">, { nextNumber: string; rangeEnd: string }>;
  }>({
    taxpayerType: "",
    eCfEnvironment: "sandbox",
    alanubeCompanyId: "",
    sequences: { "31": { nextNumber: "", rangeEnd: "" }, "32": { nextNumber: "", rangeEnd: "" } },
  });

  useEffect(() => {
    if (profile) setProf({ fullName: profile.fullName, phone: profile.phone });
  }, [profile]);

  // Si la empresa ya tiene un catálogo público configurado, ofrece copiar de
  // ahí el nombre/logo en vez de subirlo de nuevo (evita duplicar la fuente —
  // ella ya cargó ese logo real para su catálogo).
  useEffect(() => {
    if (!profile?.workspaceId || !enabledModules.includes("catalogo")) return;
    getCatalogSettings(profile.workspaceId).then((cs) => {
      if (cs?.businessName) setCatalogBrand({ businessName: cs.businessName, logoUrl: cs.logoUrl });
    }).catch(() => {});
  }, [profile?.workspaceId, enabledModules]);

  useEffect(() => {
    if (profile?.companyId) {
      getCompany(profile.companyId).then((c) => {
        if (c) {
          setCompany(c);
          setComp({
            name: c.name, rif: c.rif, address: c.address, phone: c.phone, email: c.email,
            industry: c.industry, country: c.country,
            tradeName: c.tradeName ?? "", logoUrl: c.logoUrl ?? "",
          });
          setECf({
            taxpayerType: c.taxpayerType ?? "",
            eCfEnvironment: c.eCfEnvironment ?? "sandbox",
            alanubeCompanyId: c.alanubeCompanyId ?? "",
            sequences: {
              "31": {
                nextNumber: c.eCfSequences?.["31"]?.nextNumber?.toString() ?? "",
                rangeEnd:   c.eCfSequences?.["31"]?.rangeEnd?.toString()   ?? "",
              },
              "32": {
                nextNumber: c.eCfSequences?.["32"]?.nextNumber?.toString() ?? "",
                rangeEnd:   c.eCfSequences?.["32"]?.rangeEnd?.toString()   ?? "",
              },
            },
          });
        }
      });
    }
  }, [profile?.companyId]);

  useEffect(() => {
    if (!user || !isAdmin) return;
    setAuditLoading(true);
    listAuditLog(workspaceId, auditDays).then((entries) => {
      setAuditLog(entries);
      setAuditLoading(false);
    });
  }, [user, auditDays]);

  async function handlePhotoUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file || !user) return;
    setUploadingPhoto(true);
    try {
      const url = await uploadToCloudinary(file, file.name, "profile-photos");
      await updateUserProfile(user.uid, { photoURL: url });
      await refreshProfile();
      toast.success("Foto actualizada");
    } catch {
      toast.error("Error al subir la foto");
    } finally {
      setUploadingPhoto(false);
      e.target.value = "";
    }
  }

  async function handleLogoUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingLogo(true);
    try {
      const url = await uploadToCloudinary(file, file.name, "company-logos");
      setComp((p) => ({ ...p, logoUrl: url }));
    } catch {
      toast.error("Error al subir el logo");
    } finally {
      setUploadingLogo(false);
      e.target.value = "";
    }
  }

  function copyFromCatalog() {
    if (!catalogBrand) return;
    setComp((p) => ({
      ...p,
      tradeName: p.tradeName || catalogBrand.businessName,
      logoUrl: p.logoUrl || catalogBrand.logoUrl || "",
      name: p.name || catalogBrand.businessName,
    }));
    toast.success("Copiado desde Mi catálogo — revisá y guardá");
  }

  function flashSaved(setter: (v: boolean) => void) {
    setter(true);
    setTimeout(() => setter(false), 3000);
  }

  async function saveProfile(e: React.FormEvent) {
    e.preventDefault();
    if (!user) return;
    setSavingProfile(true);
    await updateUserProfile(user.uid, { fullName: prof.fullName, phone: prof.phone });
    await refreshProfile();
    flashSaved(setSavedProfile);
    setSavingProfile(false);
  }

  async function autoSaveRnc(rif: string) {
    if (!user || !isAdmin || rncSaving.current) throw new Error("No se puede guardar en este momento");
    rncSaving.current = true;
    setSavingRnc(true);
    try {
      const result = await saveCompanyRnc(user.uid, rif, {
        ...comp, name: comp.name.trim() || profile?.companyName || "",
      });
      setCompany(result.company);
      if (result.created) await refreshProfile();
    } finally {
      rncSaving.current = false;
      setSavingRnc(false);
    }
  }
  async function saveCompany(e: React.FormEvent) {
    e.preventDefault();
    if (!user || rncSaving.current) return;
    const isDominican = comp.country === "República Dominicana";
    const rif = isDominican && comp.rif ? normalizeCompanyRnc(comp.rif) : comp.rif;
    if ((isDominican && comp.rif && !rif) || (isDominican && company?.rif && !comp.rif)) {
      toast.error("Revisa el RNC antes de guardar. El dato anterior se conserva.");
      return;
    }
    setSavingCompany(true);
    try {
      const data = { ...comp, rif: rif || "" };
      if (company) {
        await updateCompany(company.id, data);
        setCompany({ ...company, ...data });
      } else if (isDominican && rif) {
        const result = await saveCompanyRnc(user.uid, rif, data);
        await updateCompany(result.company.id, data);
        setCompany({ ...result.company, ...data });
      } else {
        const result = await createCompany(user.uid, data);
        if (!result.ok || !result.id) throw new Error(result.message);
        await updateUserProfile(user.uid, { companyId: result.id, companyName: comp.name });
      }
      await refreshProfile();
      flashSaved(setSavedCompany);
    } catch {
      toast.error("No se pudieron guardar los datos de la empresa");
    } finally { setSavingCompany(false); }
  }
  async function saveECf(e: React.FormEvent) {
    e.preventDefault();
    if (!company) return;
    setSavingECf(true);
    try {
      const sequences: Company["eCfSequences"] = {};
      for (const type of ["31", "32"] as const) {
        const { nextNumber, rangeEnd } = eCf.sequences[type];
        if (nextNumber !== "" && rangeEnd !== "") {
          sequences[type] = { nextNumber: Number(nextNumber), rangeEnd: Number(rangeEnd) };
        }
      }
      await updateCompany(company.id, {
        taxpayerType: eCf.taxpayerType || undefined,
        eCfEnvironment: eCf.eCfEnvironment,
        alanubeCompanyId: eCf.alanubeCompanyId || undefined,
        eCfSequences: sequences,
      });
      flashSaved(setSavedECf);
    } catch {
      toast.error("Error al guardar la configuración de facturación electrónica");
    }
    setSavingECf(false);
  }

  async function savePassword(e: React.FormEvent) {
    e.preventDefault();
    if (pw.next !== pw.confirm) { toast.error("Las contraseñas no coinciden"); return; }
    if (pw.next.length < 6)     { toast.error("Mínimo 6 caracteres"); return; }
    setSavingPassword(true);
    try {
      await updatePassword(auth.currentUser as User, pw.next);
      setPw({ current: "", next: "", confirm: "" });
      flashSaved(setSavedPassword);
    } catch {
      toast.error("Re-inicia sesión para cambiar la contraseña");
    }
    setSavingPassword(false);
  }

  const inputCls = "w-full px-3 py-2 border border-slate-200 dark:border-slate-700 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-brand-500 bg-white dark:bg-slate-800 dark:text-slate-100 dark:placeholder-slate-400";
  const labelCls = "block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1";

  return (
    <div>
      <PageHeader title="Configuración" subtitle="Administra tu perfil y empresa" />

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">

        {/* Profile */}
        <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-100 dark:border-slate-700 p-6 shadow-sm">
          <h2 className="font-semibold text-slate-700 dark:text-slate-100 mb-5">Perfil de usuario</h2>

          {/* Avatar */}
          <div className="flex items-center gap-4 mb-5">
            <div className="relative">
              <div className="w-16 h-16 rounded-full overflow-hidden bg-slate-100 dark:bg-slate-700 flex items-center justify-center border-2 border-slate-200 dark:border-slate-600">
                {profile?.photoURL ? (
                  <img src={profile.photoURL} alt="Foto de perfil" className="w-full h-full object-cover" />
                ) : (
                  <UserIcon size={28} className="text-slate-400 dark:text-slate-500" />
                )}
              </div>
              <label className={`absolute -bottom-1 -right-1 w-7 h-7 rounded-full bg-brand-600 text-white flex items-center justify-center cursor-pointer hover:bg-brand-700 transition shadow-sm ${uploadingPhoto ? "opacity-50 pointer-events-none" : ""}`}>
                {uploadingPhoto
                  ? <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  : <Camera size={13} />
                }
                <input type="file" accept="image/*" className="hidden" onChange={handlePhotoUpload} disabled={uploadingPhoto} />
              </label>
            </div>
            <div>
              <p className="text-sm font-semibold text-slate-800 dark:text-slate-100">{profile?.fullName || "Sin nombre"}</p>
              <p className="text-xs text-slate-400 dark:text-slate-400 mt-0.5">Haz clic en la cámara para cambiar tu foto</p>
            </div>
          </div>

          <div className="mb-4 p-3 bg-slate-50 dark:bg-slate-700/40 rounded-xl text-sm space-y-2">
            <div className="flex justify-between">
              <span className="text-slate-500 dark:text-slate-400">Email</span>
              <span className="font-medium dark:text-slate-100">{user?.email}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-slate-500 dark:text-slate-400">Rol</span>
              <span className="font-medium capitalize dark:text-slate-100">{profile?.role ?? "—"}</span>
            </div>
          </div>

          <form onSubmit={saveProfile} className="space-y-3">
            <div>
              <label className={labelCls}>Nombre completo</label>
              <input value={prof.fullName} onChange={(e) => setProf((p) => ({ ...p, fullName: e.target.value }))} className={inputCls} />
            </div>
            <div>
              <label className={labelCls}>Teléfono</label>
              <input value={prof.phone} onChange={(e) => setProf((p) => ({ ...p, phone: e.target.value }))} className={inputCls} />
            </div>
            <button type="submit" disabled={savingProfile}
              className={`w-full font-semibold py-2.5 rounded-lg transition disabled:opacity-50 flex items-center justify-center gap-2 ${savedProfile ? "bg-emerald-600 text-white" : "bg-brand-600 hover:bg-brand-700 text-white"}`}>
              {savingProfile ? "Guardando…" : savedProfile ? <><CheckCircle2 size={16} /> Guardado</> : "Guardar perfil"}
            </button>
          </form>
        </div>

        {/* Password */}
        <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-100 dark:border-slate-700 p-6 shadow-sm">
          <h2 className="font-semibold text-slate-700 dark:text-slate-100 mb-5">Cambiar contraseña</h2>
          <form onSubmit={savePassword} className="space-y-3">
            {[
              { label: "Nueva contraseña",    key: "next"    as const },
              { label: "Confirmar contraseña", key: "confirm" as const },
            ].map(({ label, key }) => (
              <div key={key}>
                <label className={labelCls}>{label}</label>
                <input type="password" value={pw[key]} onChange={(e) => setPw((p) => ({ ...p, [key]: e.target.value }))} className={inputCls} />
              </div>
            ))}
            <button type="submit" disabled={savingPassword}
              className={`w-full font-semibold py-2.5 rounded-lg transition disabled:opacity-50 flex items-center justify-center gap-2 ${savedPassword ? "bg-emerald-600 text-white" : "bg-slate-800 hover:bg-slate-900 text-white"}`}>
              {savingPassword ? "Actualizando…" : savedPassword ? <><CheckCircle2 size={16} /> Actualizada</> : "Cambiar contraseña"}
            </button>
          </form>
        </div>

        {/* Company — full width, admin only */}
        {isAdmin && (
        <div className="md:col-span-2 bg-white dark:bg-slate-800 rounded-2xl border border-slate-100 dark:border-slate-700 p-6 shadow-sm">
          <h2 className="font-semibold text-slate-700 dark:text-slate-100 mb-5">
            {company ? "Datos de la empresa" : "Registrar empresa"}
          </h2>
          <form onSubmit={saveCompany}>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-4">
              {[
                { label: "Nombre de la empresa *", key: "name" as const },
                { label: "Teléfono",               key: "phone" as const },
                { label: "Email empresarial",      key: "email" as const },
              ].map(({ label, key }) => (
                <div key={key}>
                  <label className={labelCls}>{label}</label>
                  <input value={comp[key]} onChange={(e) => setComp((p) => ({ ...p, [key]: e.target.value }))} className={inputCls} />
                </div>
              ))}

              {comp.country === "República Dominicana" ? (
                <CompanyRncField value={comp.rif} savedValue={company?.rif ?? ""}
                  onChange={(rif) => setComp((previous) => ({ ...previous, rif }))}
                  onSave={autoSaveRnc} disabled={savingCompany || Boolean(profile?.companyId && !company)}
                  inputClassName={inputCls} labelClassName={labelCls} />
              ) : (
                <div>
                  <label htmlFor="company-tax-id" className={labelCls}>RIF / NIT / RFC</label>
                  <input id="company-tax-id" value={comp.rif} onChange={(event) => setComp((previous) => ({ ...previous, rif: event.target.value }))} className={inputCls} />
                </div>
              )}
              <div>
                <label className={labelCls}>Industria</label>
                <select value={comp.industry} onChange={(e) => setComp((p) => ({ ...p, industry: e.target.value }))}
                  className={inputCls}>
                  {INDUSTRIES.map((i) => <option key={i}>{i}</option>)}
                </select>
              </div>

              <div>
                <label className={labelCls}>País</label>
                <select value={comp.country} onChange={(e) => setComp((p) => ({ ...p, country: e.target.value }))}
                  className={inputCls}>
                  {COUNTRIES.map((c) => <option key={c}>{c}</option>)}
                </select>
              </div>

              <div className="md:col-span-3">
                <label className={labelCls}>Dirección</label>
                <textarea value={comp.address} onChange={(e) => setComp((p) => ({ ...p, address: e.target.value }))}
                  className={`${inputCls} resize-none`} rows={2} />
              </div>
            </div>

            <div className="mb-4 p-4 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-700/30">
              <h3 className="text-sm font-semibold text-slate-700 dark:text-slate-100 mb-1">Identidad visual</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 mb-3">
                Nombre y logo para mostrar en el menú, la factura y el título de la pestaña. El nombre y documento fiscal de arriba
                no cambian — siguen siendo los que se usan para la facturación electrónica (DGII).
              </p>

              {catalogBrand && (!comp.tradeName || !comp.logoUrl) && (
                <button type="button" onClick={copyFromCatalog}
                  className="mb-3 inline-flex items-center gap-1.5 text-xs font-medium px-3 py-1.5 rounded-lg bg-brand-50 text-brand-700 hover:bg-brand-100 dark:bg-brand-500/15 dark:text-brand-300 dark:hover:bg-brand-500/25 transition">
                  <Copy size={13} /> Copiar desde Mi catálogo
                </button>
              )}

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div className="md:col-span-2">
                  <label className={labelCls}>Nombre comercial (para mostrar)</label>
                  <input value={comp.tradeName} onChange={(e) => setComp((p) => ({ ...p, tradeName: e.target.value }))}
                    className={inputCls} placeholder={comp.name || "Ej: Stefany's Creations"} />
                </div>
                <div>
                  <label className={labelCls}>Logo</label>
                  <div className="flex items-center gap-3">
                    <div className="w-11 h-11 rounded-lg overflow-hidden bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 flex items-center justify-center flex-shrink-0">
                      {comp.logoUrl
                        ? <img src={comp.logoUrl} alt="" className="w-full h-full object-contain" />
                        : <ImageIcon size={16} className="text-slate-300" />}
                    </div>
                    <label className={`text-xs font-medium px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-600 cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-600 transition ${uploadingLogo ? "opacity-50 pointer-events-none" : ""}`}>
                      {uploadingLogo ? "Subiendo…" : "Cambiar"}
                      <input type="file" accept="image/*" className="hidden" onChange={handleLogoUpload} disabled={uploadingLogo} />
                    </label>
                  </div>
                </div>
              </div>
            </div>

            <button type="submit" disabled={savingCompany || savingRnc}
              className={`font-semibold px-6 py-2.5 rounded-lg transition disabled:opacity-50 flex items-center gap-2 ${savedCompany ? "bg-emerald-600 text-white" : "bg-brand-600 hover:bg-brand-700 text-white"}`}>
              {savingCompany ? "Guardando…" : savedCompany ? <><CheckCircle2 size={16} /> Guardado</> : (company ? "Actualizar empresa" : "Registrar empresa")}
            </button>
          </form>
        </div>
        )}

        {/* Facturación electrónica (DGII / e-CF) — admin only, requiere empresa ya registrada */}
        {isAdmin && company && (
        <div className="md:col-span-2 bg-white dark:bg-slate-800 rounded-2xl border border-slate-100 dark:border-slate-700 p-6 shadow-sm">
          <h2 className="font-semibold text-slate-700 dark:text-slate-100 mb-1 flex items-center gap-2">
            <Receipt size={16} className="text-brand-500" /> Facturación electrónica (DGII)
          </h2>
          <p className="text-sm text-slate-500 dark:text-slate-400 mb-5">
            Se utiliza el RNC guardado en los datos de esta empresa. Guardarlo no activa por sí solo la emisión fiscal. LogiAnalytics es la cuenta
            principal en Alanube — esta empresa debe registrarse ahí como compañía asociada primero;
            pegá acá el ID que Alanube le asigne, más la categoría de contribuyente y el rango de
            e-NCF que le haya autorizado DGII para cada tipo de comprobante.
          </p>
          <form onSubmit={saveECf}>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-5">
              <div>
                <label className={labelCls}>ID de empresa asociada en Alanube</label>
                <input
                  value={eCf.alanubeCompanyId}
                  onChange={(e) => setECf((p) => ({ ...p, alanubeCompanyId: e.target.value }))}
                  placeholder="Ej: 01FVK1KD4581EF7CCK7TX55420"
                  className={`${inputCls} font-mono text-xs`}
                />
              </div>
              <div>
                <label className={labelCls}>Categoría de contribuyente (DGII)</label>
                <select
                  value={eCf.taxpayerType}
                  onChange={(e) => setECf((p) => ({ ...p, taxpayerType: e.target.value as TaxpayerType | "" }))}
                  className={inputCls}
                >
                  <option value="">Sin definir</option>
                  <option value="grande">Gran contribuyente</option>
                  <option value="mediano">Mediano contribuyente</option>
                  <option value="pequeno">Pequeño contribuyente</option>
                  <option value="micro">Micro contribuyente</option>
                </select>
              </div>
              <div>
                <label className={labelCls}>Ambiente Alanube</label>
                <select
                  value={eCf.eCfEnvironment}
                  onChange={(e) => setECf((p) => ({ ...p, eCfEnvironment: e.target.value as "sandbox" | "production" }))}
                  className={inputCls}
                >
                  <option value="sandbox">Pruebas (sandbox)</option>
                  <option value="production">Producción</option>
                </select>
              </div>
            </div>

            <div className="space-y-3 mb-5">
              {(["31", "32"] as const).map((type) => (
                <div key={type} className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end p-3 bg-slate-50 dark:bg-slate-700/40 rounded-xl">
                  <div className="sm:col-span-1">
                    <p className="text-xs font-semibold text-slate-600 dark:text-slate-400">{ECF_TYPE_LABELS[type]}</p>
                    <p className="text-[11px] text-slate-400 dark:text-slate-400">e-NCF tipo {type}</p>
                  </div>
                  <div>
                    <label className={labelCls}>Próximo número</label>
                    <input
                      type="number" min={1}
                      value={eCf.sequences[type].nextNumber}
                      onChange={(e) => setECf((p) => ({
                        ...p, sequences: { ...p.sequences, [type]: { ...p.sequences[type], nextNumber: e.target.value } },
                      }))}
                      placeholder="Ej: 1"
                      className={inputCls}
                    />
                  </div>
                  <div>
                    <label className={labelCls}>Hasta (fin del rango autorizado)</label>
                    <input
                      type="number" min={1}
                      value={eCf.sequences[type].rangeEnd}
                      onChange={(e) => setECf((p) => ({
                        ...p, sequences: { ...p.sequences, [type]: { ...p.sequences[type], rangeEnd: e.target.value } },
                      }))}
                      placeholder="Ej: 50000"
                      className={inputCls}
                    />
                  </div>
                </div>
              ))}
            </div>

            <button type="submit" disabled={savingECf}
              className={`font-semibold px-6 py-2.5 rounded-lg transition disabled:opacity-50 flex items-center gap-2 ${savedECf ? "bg-emerald-600 text-white" : "bg-brand-600 hover:bg-brand-700 text-white"}`}>
              {savingECf ? "Guardando…" : savedECf ? <><CheckCircle2 size={16} /> Guardado</> : "Guardar configuración"}
            </button>
          </form>
        </div>
        )}

        {/* Política de precios de venta (solo Administración) */}
        {isAdmin && <SalesPricePolicyCard />}

        {/* Push Notifications */}
        <div className="md:col-span-2 bg-white dark:bg-slate-800 rounded-2xl border border-slate-100 dark:border-slate-700 p-6 shadow-sm">
          <h2 className="font-semibold text-slate-700 dark:text-slate-100 mb-1">Notificaciones de stock</h2>
          <p className="text-sm text-slate-500 dark:text-slate-400 mb-5">
            Recibe alertas del navegador cuando un producto caiga por debajo del stock mínimo.
          </p>

          <div className="flex items-center justify-between gap-4 p-4 bg-slate-50 dark:bg-slate-700/40 rounded-xl">
            <div className="flex items-center gap-3">
              {pushEnabled
                ? <Bell size={20} className="text-brand-600" />
                : <BellOff size={20} className="text-slate-400 dark:text-slate-500" />}
              <div>
                <p className="text-sm font-medium text-slate-700 dark:text-slate-100">
                  {pushEnabled ? "Notificaciones activas" : "Notificaciones desactivadas"}
                </p>
                {pushPermission === "denied" && (
                  <p className="text-xs text-red-500 dark:text-red-400 mt-0.5">
                    Bloqueadas en el navegador — actívalas desde la configuración del sitio.
                  </p>
                )}
              </div>
            </div>

            <button
              onClick={togglePush}
              disabled={pushPermission === "denied"}
              className={`relative inline-flex h-7 w-12 items-center rounded-full transition-colors disabled:opacity-40 ${
                pushEnabled ? "bg-brand-600" : "bg-slate-300 dark:bg-slate-600"
              }`}
            >
              <span
                className={`inline-block h-5 w-5 transform rounded-full bg-white shadow transition-transform ${
                  pushEnabled ? "translate-x-6" : "translate-x-1"
                }`}
              />
            </button>
          </div>
        </div>

        {/* Reportes por email: incluyen ganancia y margen, solo para quien puede verlos */}
        {canSeeProfit && (
        <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-100 dark:border-slate-700 p-6 shadow-sm">
          <div className="flex items-center gap-2 mb-4">
            <Mail size={18} className="text-brand-600" />
            <h2 className="font-semibold text-slate-700 dark:text-slate-100">Reportes por email</h2>
          </div>
          <p className="text-sm text-slate-500 dark:text-slate-400 mb-4 leading-relaxed">
            Recibe un resumen mensual con KPIs, top productos y alertas de stock directamente en tu correo. Se envía automáticamente el 1° de cada mes.
          </p>
          <div className="bg-slate-50 dark:bg-slate-700/40 rounded-xl p-3.5 mb-4 text-xs text-slate-500 dark:text-slate-400 space-y-1">
            <p>✉️ Se enviará a: <span className="font-semibold text-slate-700 dark:text-slate-100">{profile?.email}</span></p>
            <p>🗓️ Frecuencia: primer día de cada mes a las 9:00 AM</p>
            <p>📊 Incluye: ingresos, ganancia, margen, top 5 productos y alertas</p>
          </div>
          <button
            onClick={sendTestReport}
            disabled={sendingReport}
            className="w-full flex items-center justify-center gap-2 bg-brand-600 hover:bg-brand-700 disabled:opacity-60 text-white font-semibold py-2.5 rounded-xl text-sm transition"
          >
            {sendingReport
              ? <><span className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" /> Enviando…</>
              : <><Send size={14} /> Enviarme un reporte de prueba</>}
          </button>
        </div>
        )}

        {/* Audit Log — admin only */}
        {isAdmin && (
        <div className="md:col-span-2 bg-white dark:bg-slate-800 rounded-2xl border border-slate-100 dark:border-slate-700 p-6 shadow-sm">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2">
              <ShieldCheck size={18} className="text-brand-600" />
              <h2 className="font-semibold text-slate-700 dark:text-slate-100">Auditoría de actividad</h2>
            </div>
            <div className="flex gap-1 bg-slate-100 dark:bg-slate-700 rounded-lg p-1">
              {([7, 30, 90] as const).map((d) => (
                <button key={d} onClick={() => setAuditDays(d)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition ${auditDays === d ? "bg-white dark:bg-slate-800 shadow-sm text-slate-900 dark:text-slate-100" : "text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"}`}>
                  {d}d
                </button>
              ))}
            </div>
          </div>

          {auditLoading ? (
            <div className="py-10 text-center text-sm text-slate-400 dark:text-slate-400">Cargando…</div>
          ) : auditLog.length === 0 ? (
            <div className="py-10 text-center">
              <History size={32} className="mx-auto mb-2 text-slate-300 dark:text-slate-500" />
              <p className="text-sm text-slate-400 dark:text-slate-400">Sin actividad en los últimos {auditDays} días</p>
            </div>
          ) : (
            <div className="rounded-xl border border-slate-100 dark:border-slate-700 overflow-hidden">
              <table className="w-full text-sm">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-700/40 text-xs text-slate-500 dark:text-slate-400">
                    <th className="text-left px-4 py-2.5 font-medium">Acción</th>
                    <th className="text-left px-4 py-2.5 font-medium">Entidad</th>
                    <th className="text-left px-4 py-2.5 font-medium hidden sm:table-cell">Detalle</th>
                    <th className="text-right px-4 py-2.5 font-medium">Fecha</th>
                  </tr>
                </thead>
                <tbody>
                  {auditLog.slice(0, 50).map((e) => (
                    <tr key={e.id} className="border-t border-slate-50 dark:border-slate-700/50 hover:bg-slate-50 dark:hover:bg-slate-700/50">
                      <td className="px-4 py-2.5">
                        <span className={`inline-block px-2 py-0.5 rounded-full text-xs font-medium ${ACTION_COLOR[e.action] ?? "bg-slate-100 text-slate-600 dark:bg-slate-700 dark:text-slate-300"}`}>
                          {ACTION_LABELS[e.action] ?? e.action}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 font-medium text-slate-800 dark:text-slate-100 max-w-[140px] truncate">{e.entityName}</td>
                      <td className="px-4 py-2.5 text-slate-500 dark:text-slate-400 text-xs hidden sm:table-cell max-w-[200px] truncate">{e.detail}</td>
                      <td className="px-4 py-2.5 text-right text-xs text-slate-400 dark:text-slate-400 whitespace-nowrap">
                        {e.createdAt?.toDate?.()?.toLocaleDateString("es-ES", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {auditLog.length > 50 && (
                <p className="px-4 py-2 text-xs text-slate-400 dark:text-slate-400 bg-slate-50 dark:bg-slate-700/40 border-t border-slate-100 dark:border-slate-700">
                  Mostrando 50 de {auditLog.length} eventos
                </p>
              )}
            </div>
          )}
        </div>
        )}

      </div>
    </div>
  );
}
