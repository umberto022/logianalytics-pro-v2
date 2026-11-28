// Las listas de acciones de auditoría viven en dos sitios que no pueden importarse entre sí:
// src/lib/auditActions.ts (código) y firestore.rules (reglas). Esta prueba lee el archivo de
// reglas y el código fuente y falla si se desincronizan. No necesita emulador.
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "fs";
import path from "path";
import {
  AUDIT_LIMITS, CLIENT_AUDIT_ACTIONS, CLIENT_AUDIT_ACTIONS_BY_ROLES, SERVER_ONLY_AUDIT_ACTIONS, clipAuditTexts,
} from "@/lib/auditActions";

const root = process.cwd();
const read = (p: string) => readFileSync(path.join(root, p), "utf8");
const rules = read("firestore.rules");
const lista = (texto: string) => Array.from(texto.matchAll(/'([^']+)'/g), (m) => m[1]);
const cuerpo = (fn: string) => {
  const m = rules.match(new RegExp(`function ${fn}\\([^)]*\\) \\{([\\s\\S]*?)\\n    \\}`));
  if (!m) throw new Error(`No se encontró la función ${fn} en firestore.rules`);
  return m[1];
};

/** Archivos del servidor (Admin SDK) que escriben eventos de auditoría. */
const SERVER_FILES = [
  "src/lib/stockServer.ts", "src/lib/salesServer.ts", "src/lib/catalogQuoteConvertServer.ts",
  "src/app/api/ventas/politica/route.ts",
];
/** Acciones que escriben tanto el servidor (recepción de insumos) como el navegador. */
const SHARED_ACTIONS = ["raw_material_add", "raw_material_stock_adjust"];

describe("acciones de auditoría: código y reglas coinciden", () => {
  it("las acciones reservadas al servidor son las mismas en las reglas", () => {
    expect(lista(cuerpo("auditoriaAccionesServidor")).sort()).toEqual([...SERVER_ONLY_AUDIT_ACTIONS].sort());
  });

  it("las acciones del navegador y sus roles son los mismos en las reglas", () => {
    const grupos = Array.from(
      cuerpo("auditoriaAccionPermitida").matchAll(/action in \[([^\]]+)\] && role in \[([^\]]+)\]/g),
      (m) => ({ actions: lista(m[1]).sort(), roles: lista(m[2]).sort() }),
    );
    const esperado = Object.values(CLIENT_AUDIT_ACTIONS_BY_ROLES).map((g) => ({
      actions: [...g.actions].sort(), roles: [...g.roles].sort(),
    }));
    const orden = (a: { actions: string[] }, b: { actions: string[] }) => a.actions[0].localeCompare(b.actions[0]);
    expect(grupos.sort(orden)).toEqual(esperado.sort(orden));
  });

  it("ninguna acción está en las dos listas ni repetida", () => {
    const todas = [...SERVER_ONLY_AUDIT_ACTIONS, ...CLIENT_AUDIT_ACTIONS];
    expect(new Set(todas).size).toBe(todas.length);
  });

  it("los límites de tamaño son los mismos en las reglas", () => {
    const fn = cuerpo("auditoriaEventoValido");
    for (const [campo, max] of Object.entries(AUDIT_LIMITS)) {
      expect(fn).toContain(`d.${campo}.size() <= ${max}`);
    }
    expect(lista(fn.match(/hasOnly\(\[([^\]]+)\]\)/)![1]).sort())
      .toEqual(["action", "actorUid", "createdAt", "detail", "entityId", "entityName"]);
  });
});

describe("acciones de auditoría: quién escribe cada una en el código", () => {
  const clientDir = "src/lib/firestore";
  const clientFiles = readdirSync(path.join(root, clientDir))
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f) => `${clientDir}/${f}`);

  it("el navegador (logAudit) solo usa acciones de su lista", () => {
    const usadas = new Set<string>();
    for (const f of clientFiles) {
      for (const m of Array.from(read(f).matchAll(/logAudit\(\s*[\w.]+,\s*"([a-z_]+)"/g))) usadas.add(m[1]);
    }
    expect(usadas.size).toBeGreaterThan(0);
    for (const a of Array.from(usadas)) {
      expect(CLIENT_AUDIT_ACTIONS, `logAudit usa "${a}"`).toContain(a);
      expect(SERVER_ONLY_AUDIT_ACTIONS as readonly string[], `logAudit usa "${a}", reservada al servidor`).not.toContain(a);
    }
  });

  it("cada acción reservada la escribe el servidor, y el servidor no escribe otras fuera de las compartidas", () => {
    const conocidas = new Set<string>([...SERVER_ONLY_AUDIT_ACTIONS, ...CLIENT_AUDIT_ACTIONS]);
    const delServidor = new Set<string>();
    for (const f of SERVER_FILES) {
      for (const m of Array.from(read(f).matchAll(/action:\s*"([a-z_]+)"/g))) if (conocidas.has(m[1])) delServidor.add(m[1]);
    }
    for (const a of SERVER_ONLY_AUDIT_ACTIONS) expect(delServidor, `el servidor no escribe "${a}"`).toContain(a);
    const fueraDeLista = Array.from(delServidor).filter((a) => !(SERVER_ONLY_AUDIT_ACTIONS as readonly string[]).includes(a));
    expect(fueraDeLista.sort()).toEqual([...SHARED_ACTIONS].sort());
  });
});

describe("clipAuditTexts", () => {
  it("recorta a los límites y convierte valores vacíos en texto", () => {
    const r = clipAuditTexts("x".repeat(500), undefined, "d".repeat(5000));
    expect(r.entityId).toHaveLength(AUDIT_LIMITS.entityId);
    expect(r.entityName).toBe("");
    expect(r.detail).toHaveLength(AUDIT_LIMITS.detail);
    expect(clipAuditTexts("a", "b", "c")).toEqual({ entityId: "a", entityName: "b", detail: "c" });
  });
});

describe("líneas por orden de compra", () => {
  it("el máximo del código es el que comprueban las reglas", () => {
    const max = Number(read("src/lib/firestore/purchases.ts").match(/export const MAX_ORDER_LINES = (\d+);/)![1]);
    expect(cuerpo("lineasSinRecepcion")).toContain(`n <= ${max} &&`);
    // Cada línea hasta el máximo tiene su comprobación por índice.
    for (let i = 0; i < max; i++) expect(rules).toContain(`l[${i}].qtyReceived`);
    expect(rules).not.toContain(`l[${max}].qtyReceived`);
  });
});
