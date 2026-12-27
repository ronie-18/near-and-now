import { getAdminToken } from '../services/adminSession';
import { apiUrl } from './apiBase';

/**
 * Approved shops (or riders) whose phone never registered for notifications:
 * an order offered to them sends no alert (B58). The panel cannot read the
 * token column, so the backend answers with ids only. Null when it could not
 * be checked: show nothing rather than "everyone is fine".
 */
export async function fetchIdsWithoutAlerts(kind: 'stores' | 'riders'): Promise<Set<string> | null> {
  try {
    const res = await fetch(apiUrl(`/api/admin/${kind}/without-alerts`), {
      headers: { Authorization: `Bearer ${getAdminToken() || ''}` },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { ids } = (await res.json()) as { ids: string[] };
    return new Set(ids);
  } catch (err) {
    console.error(`Could not check which ${kind} get order alerts:`, err);
    return null;
  }
}
