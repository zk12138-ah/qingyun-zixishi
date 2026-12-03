/**
 * 统一登录与鉴权：口令登录 + 小程序 openid 登录
 * 文件位置：functions/api/auth/login.js  （或并入 functions/api/[[path]].js 的 login 分支）
 *
 * 环境变量（Cloudflare Pages → Settings → Environment variables）：
 *   ADMIN_PASSWORD   管理口令（占位即可，真实口令请在 Pages 后台设置）
 *   WX_APPID / WX_SECRET   小程序 AppID / Secret（小程序登录用）
 *   ADMIN_OPENIDS    管理员 openid 白名单，逗号分隔
 *
 * KV 绑定：SESSIONS
 *   key: s:<token>  value: {"openid":"wechat:<openid>" 或 "password","role":"admin"}
 *   TTL: 2 小时（令牌过期后前端自动回到登录页）
 */
const resp = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
});
const ok = (data, msg = 'ok') => resp({ code: 0, data, msg });
const fail = (code, msg) => resp({ code, data: null, msg });

/** 常量时间比较，避免口令被逐字符试探 */
function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i += 1) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function issue(env, identity, role) {
  const token = crypto.randomUUID();
  await env.SESSIONS.put(`s:${token}`, JSON.stringify({ openid: identity, role }), { expirationTtl: 7200 });
  return { token, role, identity };
}

export async function onRequestPost({ request, env }) {
  let body;
  try {
    body = await request.json();
  } catch {
    return fail(400, '请求体必须是 JSON');
  }

  // ---------- 方式一：口令登录 ----------
  if (body.password) {
    const expected = env.ADMIN_PASSWORD;
    if (!expected) return fail(500, '服务端未配置 ADMIN_PASSWORD');
    if (!safeEqual(body.password, expected)) return fail(401, '口令错误');
    const data = await issue(env, 'password', 'admin');
    return ok({ token: data.token, role: 'admin' });
  }

  // ---------- 方式二：小程序登录（code → openid → 角色）----------
  if (body.code) {
    if (!env.WX_APPID || !env.WX_SECRET) return fail(500, '服务端未配置 WX_APPID / WX_SECRET');
    const url = 'https://api.weixin.qq.com/sns/jscode2session'
      + `?appid=${env.WX_APPID}&secret=${env.WX_SECRET}&js_code=${encodeURIComponent(body.code)}&grant_type=authorization_code`;
    const r = await fetch(url).then((x) => x.json());
    if (!r.openid) return fail(401, `微信登录失败：${r.errmsg || '未知错误'}`);
    const admins = (env.ADMIN_OPENIDS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const role = admins.includes(r.openid) ? 'admin' : 'user';
    const data = await issue(env, r.openid, role);
    return ok({ token: data.token, role });
  }

  return fail(400, '缺少 password 或 code');
}

/** 退出登录：删除会话 */
export async function onRequestDelete({ request, env }) {
  const token = (request.headers.get('authorization') || '').replace('Bearer ', '');
  if (token) await env.SESSIONS.delete(`s:${token}`);
  return ok({ loggedOut: true });
}
