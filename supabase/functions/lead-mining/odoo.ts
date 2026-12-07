// Odoo CRM over JSON-RPC, for lead mining. Uses the same Edge Function
// secrets as sync-odoo-lead: ODOO_URL, ODOO_DB, ODOO_USERNAME, ODOO_API_KEY.

export interface OdooConn {
  url: string;
  db: string;
  uid: number;
  key: string;
}

export const odooConfigured = () =>
  ["ODOO_URL", "ODOO_DB", "ODOO_USERNAME", "ODOO_API_KEY"].every((k) => !!Deno.env.get(k));

async function rpc(url: string, service: string, method: string, args: unknown[]): Promise<any> {
  const res = await fetch(`${url}/jsonrpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method: "call", params: { service, method, args }, id: Date.now() }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`Odoo HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(`Odoo: ${json.error.data?.message || json.error.message || "error"}`);
  return json.result;
}

export async function odooConnect(): Promise<OdooConn> {
  const url = Deno.env.get("ODOO_URL")!.replace(/\/$/, "");
  const db = Deno.env.get("ODOO_DB")!;
  const key = Deno.env.get("ODOO_API_KEY")!;
  const uid = await rpc(url, "common", "authenticate", [db, Deno.env.get("ODOO_USERNAME")!, key, {}]);
  if (!uid) throw new Error("Odoo sign-in failed: check the ODOO_* secrets.");
  return { url, db, uid, key };
}

export const odooCall = (c: OdooConn, model: string, method: string, args: unknown[], kwargs: Record<string, unknown> = {}) =>
  rpc(c.url, "object", "execute_kw", [c.db, c.uid, c.key, model, method, args, kwargs]);

/** The id of a CRM tag, created if it doesn't exist. */
export async function tagId(c: OdooConn, name: string): Promise<number> {
  const found: number[] = await odooCall(c, "crm.tag", "search", [[["name", "=", name]]], { limit: 1 });
  if (found.length) return found[0];
  return await odooCall(c, "crm.tag", "create", [{ name }]);
}
