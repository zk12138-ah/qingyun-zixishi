/**
 * 安全预警模块 · Cloudflare Pages Functions
 * 文件位置：functions/api/safety/[[path]].js
 * 依赖：沿用现有 Pages 环境变量 SUPABASE_URL / SUPABASE_SERVICE_KEY
 *      + KV 绑定 SESSIONS（登录态，见 miniapp/functions/api/[[path]].js）
 *
 * 说明：本接口返回的数据全部带 data_source='simulation'，前端据此显示“仿真数据”横幅。
 *      仿真数据由 tools/safety_import.mjs 写入数据库，本接口只负责读取与处置。
 */

const ok = (data, msg = 'ok') => resp({ code: 0, data, msg });
const fail = (code, msg) => resp({ code, data: null, msg });
const resp = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});

async function sb(env, path, init = {}) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: env.SUPABASE_SERVICE_KEY,
      Authorization: `Bearer ${env.SUPABASE_SERVICE_KEY}`,
      'content-type': 'application/json',
      Prefer: 'return=representation',
      ...(init.headers || {}),
    },
  });
  if (!r.ok) throw new Error(`supabase ${r.status}: ${await r.text()}`);
  return r.status === 204 ? null : r.json();
}

async function auth(req, env) {
  const token = (req.headers.get('authorization') || '').replace('Bearer ', '');
  const raw = token ? await env.SESSIONS.get(`s:${token}`) : null;
  return raw ? JSON.parse(raw) : null;
}

const ADMIN_ONLY = (act) => !act || act.role !== 'admin';

/** 安全总览：分级计数、未处置数、平均确认耗时、房间状态 */
async function overview(env, { since }) {
  const sinceParam = since ? `&triggered_at=gte.${encodeURIComponent(since)}` : '';
  const [events, rules] = await Promise.all([
    sb(env, `safety_events?select=*&order=triggered_at.desc&limit=500${sinceParam}`),
    sb(env, 'safety_rules?select=*&order=code'),
  ]);
  const byLevel = { red: 0, orange: 0, yellow: 0 };
  let open = 0;
  const ack = [];
  for (const e of events) {
    byLevel[e.level] = (byLevel[e.level] || 0) + 1;
    if (e.status === 'open') open += 1;
    if (e.acked_at) ack.push((new Date(e.acked_at) - new Date(e.triggered_at)) / 60000);
  }
  const byRoom = {};
  for (const e of events) {
    const r = (byRoom[e.room] = byRoom[e.room] || { red: 0, orange: 0, yellow: 0, open: 0 });
    r[e.level] = (r[e.level] || 0) + 1;
    if (e.status === 'open') r.open += 1;
  }
  return ok({
    data_source: 'simulation',
    notice: '本模块当前数据来自安全预警仿真模型，非实测',
    range_hours: 72,
    total: events.length,
    by_level: byLevel,
    open,
    avg_ack_min: ack.length ? +(ack.reduce((a, b) => a + b, 0) / ack.length).toFixed(2) : null,
    by_room: byRoom,
    rules: rules.map((r) => ({ code: r.code, level: r.level, threshold: r.threshold, confirm_min: r.confirm_min, cooldown_min: r.cooldown_min })),
    latest: events.slice(0, 10),
  });
}

/** 告警列表：支持房间/等级/状态筛选 */
async function listEvents(env, url) {
  const q = url.searchParams;
  const filters = [];
  if (q.get('room')) filters.push(`room=eq.${encodeURIComponent(q.get('room'))}`);
  if (q.get('level')) filters.push(`level=eq.${encodeURIComponent(q.get('level'))}`);
  if (q.get('status')) filters.push(`status=eq.${encodeURIComponent(q.get('status'))}`);
  const limit = Math.min(Number(q.get('limit') || 100), 500);
  const path = `safety_events?select=*&order=triggered_at.desc&limit=${limit}${filters.length ? '&' + filters.join('&') : ''}`;
  const rows = await sb(env, path);
  return ok({ data_source: 'simulation', total: rows.length, list: rows });
}

/** 处置流转：open → ack → resolved → closed */
const NEXT = { open: 'ack', ack: 'resolved', resolved: 'closed' };

async function transition(req, env, act) {
  if (ADMIN_ONLY(act)) return fail(403, '无权限');
  const { id, action, note } = await req.json();
  const rows = await sb(env, `safety_events?id=eq.${id}&select=*`);
  if (!rows.length) return fail(404, '告警不存在');
  const cur = rows[0];
  if (action === 'ack') {
    if (cur.status !== 'open') return fail(400, `当前状态 ${cur.status} 不可确认`);
    const patch = { status: 'ack', acked_at: new Date().toISOString(), ack_by: act.openid };
    await sb(env, `safety_events?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
    await log(env, id, act.openid, 'ack', note);
    return ok({ id, status: 'ack' });
  }
  if (action === 'resolve') {
    if (cur.status !== 'ack') return fail(400, '请先确认告警');
    if (!note || !note.trim()) return fail(400, '处置措施必填');
    const patch = {
      status: 'resolved',
      resolved_at: new Date().toISOString(),
      resolve_by: act.openid,
      action_taken: note.trim(),
    };
    await sb(env, `safety_events?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
    await log(env, id, act.openid, 'resolve', note);
    return ok({ id, status: 'resolved' });
  }
  if (action === 'close') {
    const patch = { status: 'closed', closed_at: new Date().toISOString(), close_by: act.openid };
    await sb(env, `safety_events?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
    await log(env, id, act.openid, 'close', note);
    return ok({ id, status: 'closed' });
  }
  return fail(400, `未知动作 ${action}，可用：ack / resolve / close`);
}

async function log(env, eventId, openid, action, note) {
  await sb(env, 'safety_logs', {
    method: 'POST',
    body: JSON.stringify([{ event_id: eventId, operator: openid, action, note: note || null }]),
  });
}

/** 规则配置：只允许改阈值、去抖、冷却 */
async function updateRule(req, env, act) {
  if (ADMIN_ONLY(act)) return fail(403, '无权限');
  const { code, threshold, confirm_min, cooldown_min } = await req.json();
  if (!code) return fail(400, '缺少指标编码');
  const patch = {};
  if (threshold !== undefined) patch.threshold = Number(threshold);
  if (confirm_min !== undefined) patch.confirm_min = Math.max(1, Number(confirm_min));
  if (cooldown_min !== undefined) patch.cooldown_min = Math.max(1, Number(cooldown_min));
  if (!Object.keys(patch).length) return fail(400, '没有可更新字段');
  const rows = await sb(env, `safety_rules?code=eq.${encodeURIComponent(code)}`, {
    method: 'PATCH',
    body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() }),
  });
  await log(env, null, act.openid, 'rule_update', `${code} ${JSON.stringify(patch)}`);
  return ok(rows[0] || patch);
}

/** 导出：CSV，用于安全检查记录与报告附件 */
async function exportCsv(env, act) {
  if (ADMIN_ONLY(act)) return fail(403, '无权限');
  const rows = await sb(env, 'safety_events?select=*&order=triggered_at.asc&limit=2000');
  const cols = ['id', 'triggered_at', 'level', 'code', 'room', 'value', 'threshold', 'msg',
                'status', 'acked_at', 'resolved_at', 'action_taken', 'data_source'];
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
  return new Response('\ufeff' + csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': 'attachment; filename="safety_events.csv"',
    },
  });
}

export async function onRequest({ request, env }) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/safety\/?/, '');
  const method = request.method.toUpperCase();
  try {
    if (path === 'overview' && method === 'GET') return await overview(env, { since: url.searchParams.get('since') });
    if (path === 'events' && method === 'GET') return await listEvents(env, url);
    if (path === 'events/action' && method === 'POST') return await transition(request, env, await auth(request, env));
    if (path === 'rules' && method === 'PATCH') return await updateRule(request, env, await auth(request, env));
    if (path === 'export' && method === 'GET') return await exportCsv(env, await auth(request, env));
    return fail(404, `未知接口 ${method} /api/safety/${path}`);
  } catch (e) {
    return fail(500, String(e.message || e));
  }
}
