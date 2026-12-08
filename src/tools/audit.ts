import { getSettings } from "./state";

export interface AuditEntry { ts: number; host: string; action: string; detail?: string }
const KEY = "auditLogEntries";

export async function audit(entry: Omit<AuditEntry, "ts">): Promise<void> {
  const s = await getSettings();
  if (!s.auditLog) return;
  const cur: AuditEntry[] = (await chrome.storage.local.get(KEY))[KEY] ?? [];
  cur.push({ ts: Date.now(), ...entry });
  if (cur.length > 500) cur.splice(0, cur.length - 500);
  await chrome.storage.local.set({ [KEY]: cur });
}

export async function getAuditLog(): Promise<AuditEntry[]> {
  return (await chrome.storage.local.get(KEY))[KEY] ?? [];
}
export async function clearAuditLog(): Promise<void> {
  await chrome.storage.local.remove(KEY);
}
