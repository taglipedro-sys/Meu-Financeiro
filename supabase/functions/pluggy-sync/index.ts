// Meu Financeiro · pluggy-sync
// Busca contas e transações do Meu Pluggy e grava na caixa de entrada (tabela bank_tx).
// Cada usuário usa as próprias chaves da Pluggy, guardadas criptografadas no Vault (tabela pluggy_creds).
// O segredo só é lido aqui, com a chave service_role, pela função SQL pluggy_get_creds.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const API = "https://api.pluggy.ai";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

// Contexto da requisição: as chaves e a apiKey são sempre de quem está logado (nunca compartilhadas entre usuários)
type Ctx = { clientId: string; clientSecret: string; key?: string; at?: number };
async function apiKey(c: Ctx): Promise<string> {
  if (c.key && Date.now() - (c.at || 0) < 90 * 60e3) return c.key;
  const { clientId, clientSecret } = c;
  const r = await fetch(API + "/auth", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId, clientSecret }),
  });
  if (!r.ok) throw new Error("pluggy_auth_" + r.status);
  const k = (await r.json()).apiKey;
  c.key = k; c.at = Date.now();
  return k;
}
async function get(c: Ctx, path: string) {
  const r = await fetch(API + path, { headers: { "X-API-KEY": await apiKey(c) } });
  if (!r.ok) throw new Error("pluggy_" + r.status + " " + path.split("?")[0]);
  return r.json();
}
const day = (d: Date) => d.toISOString().slice(0, 10);
// Data no fuso de São Paulo. Meia-noite UTC em ponto é "só data" e fica como veio.
const localDay = (s: string) => /T00:00:00(\.0+)?Z$/.test(s) || !s.includes("T")
  ? s.slice(0, 10)
  : new Date(s).toLocaleDateString("en-CA", { timeZone: "America/Sao_Paulo" });

async function syncItem(c: Ctx, admin: ReturnType<typeof createClient>, uid: string, it: any) {
  const res = { item: it.item_id, accounts: 0, fetched: 0, inserted: 0, error: null as string | null };
  try {
    const item = await get(c, "/items/" + it.item_id);
    await admin.from("bank_items").update({
      name: it.name || item?.connector?.name || null,
      status: item?.status || null,
      status_detail: item?.executionStatus || item?.error?.code || null,
      consent_expires_at: item?.consentExpiresAt || null,
    }).eq("item_id", it.item_id);

    const accs = (await get(c, "/accounts?itemId=" + it.item_id)).results || [];
    res.accounts = accs.length;
    if (accs.length) {
      await admin.from("bank_accounts").upsert(accs.map((a: any) => ({
        user_id: uid, pluggy_account_id: a.id, item_id: it.item_id,
        name: a.marketingName || a.name, type: a.type, subtype: a.subtype, number: a.number,
        balance: a.balance, updated_at: new Date().toISOString(),
      })), { onConflict: "user_id,pluggy_account_id" });
    }
    const from = it.last_sync_at
      ? day(new Date(new Date(it.last_sync_at).getTime() - 15 * 864e5))
      : day(new Date(Date.now() - 60 * 864e5));
    for (const a of accs) {
      // GET /v2/transactions (paginação por cursor; o /transactions antigo responde 410)
      let next: string | null = `?accountId=${a.id}&dateFrom=${from}T00:00:00.000Z`, guard = 0;
      do {
        const p = await get(c, "/v2/transactions" + next);
        next = p.next ? (String(p.next).startsWith("?") ? String(p.next) : "?" + String(p.next).split("?").pop()) : null;
        const rows = (p.results || []).map((t: any) => ({
          ext_id: t.id, pluggy_account_id: a.id, date: localDay(String(t.date)),
          amount: Math.abs(Number(t.amount) || 0),
          direction: t.type === "CREDIT" ? "in" : "out",
          description: t.merchant?.name || t.description || t.descriptionRaw || "",
          category: t.category || null, pending: t.status === "PENDING",
        }));
        res.fetched += rows.length;
        if (rows.length) {
          const { data, error } = await admin.rpc("bank_tx_ingest", { p_user: uid, p_rows: rows });
          if (error) throw new Error("db " + error.message);
          res.inserted += data || 0;
        }
      } while (next && ++guard < 200);
    }
    await admin.from("bank_items").update({ last_sync_at: new Date().toISOString(), last_error: null }).eq("item_id", it.item_id);
  } catch (e) {
    res.error = String((e as Error).message || e);
    await admin.from("bank_items").update({ last_error: res.error }).eq("item_id", it.item_id);
    if (/^pluggy_auth/.test(res.error)) throw e;
  }
  return res;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  const url = Deno.env.get("SUPABASE_URL")!;
  const auth = req.headers.get("Authorization") || "";
  const userClient = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, { global: { headers: { Authorization: auth } } });
  const { data: u } = await userClient.auth.getUser();
  if (!u?.user) return json({ error: "login" }, 401);
  const uid = u.user.id;
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const body = await req.json().catch(() => ({}));

  const { data: cr } = await admin.rpc("pluggy_get_creds", { p_user: uid });
  const row = Array.isArray(cr) ? cr[0] : cr;
  if (!row?.client_id || !row?.client_secret) return json({ error: "missing_creds" }, 412);
  const c: Ctx = { clientId: row.client_id, clientSecret: row.client_secret };

  try {
    if (body.action === "test") { await apiKey(c); return json({ ok: true }); }
    if (body.action === "add") {
      const itemId = String(body.itemId || "").trim();
      if (!/^[0-9a-f-]{36}$/i.test(itemId)) return json({ error: "itemId inválido" }, 400);
      await get(c, "/items/" + itemId); // confirma que o item existe para estas chaves
      const { data: ex } = await admin.from("bank_items").select("user_id").eq("item_id", itemId).maybeSingle();
      if (ex && ex.user_id !== uid) return json({ error: "Este banco já está ligado a outro usuário" }, 409);
      if (!ex) {
        const { error } = await admin.from("bank_items").insert({ user_id: uid, item_id: itemId, name: body.name || null });
        if (error) return json({ error: error.message }, 400);
      }
    }
    const q = admin.from("bank_items").select("*").eq("user_id", uid);
    const { data: items } = body.itemId ? await q.eq("item_id", String(body.itemId).trim()) : await q;
    const results = [];
    for (const it of items || []) results.push(await syncItem(c, admin, uid, it));
    return json({ ok: true, results });
  } catch (e) {
    const m = String((e as Error).message || e);
    return json({ error: m }, /^pluggy_auth/.test(m) ? 401 : 502);
  }
});
