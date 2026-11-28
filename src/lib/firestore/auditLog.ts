import { collection, addDoc, getDocs, query, orderBy, limit, serverTimestamp, Timestamp, where } from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import { clipAuditTexts, type AuditAction } from "@/lib/auditActions";

export type { AuditAction } from "@/lib/auditActions";

export interface AuditEntry {
  id: string;
  action: AuditAction;
  entityId: string;
  entityName: string;
  detail: string;
  /** Quién hizo la acción. Ausente en eventos anteriores a que se guardara este dato. */
  actorUid?: string;
  actorName?: string;
  actorRole?: string;
  createdAt: Timestamp;
}

const col = (uid: string) => collection(db, "auditLog", uid, "events");

// Eventos que registra el NAVEGADOR. Las reglas de Firestore exigen que `actorUid` sea el usuario
// con sesión, que la fecha la ponga el servidor y que `action` no sea una de las reservadas al
// servidor (src/lib/auditActions.ts, docs/REGLAS_RECEPCION_AUDITORIA.md).
export async function logAudit(
  uid: string,
  action: AuditAction,
  entityId: string,
  entityName: string,
  detail: string
): Promise<void> {
  try {
    const actorUid = auth.currentUser?.uid;
    if (!actorUid) return;
    await addDoc(col(uid), {
      action,
      ...clipAuditTexts(entityId, entityName, detail),
      actorUid,
      createdAt: serverTimestamp(),
    });
  } catch {
    // audit failures must never break main flows
  }
}

export async function listAuditLog(uid: string, days = 30): Promise<AuditEntry[]> {
  try {
    const since = Timestamp.fromDate(
      new Date(Date.now() - days * 24 * 60 * 60 * 1000)
    );
    const q = query(
      col(uid),
      where("createdAt", ">=", since),
      orderBy("createdAt", "desc"),
      limit(500)
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({ id: d.id, ...d.data() } as AuditEntry));
  } catch {
    return [];
  }
}
