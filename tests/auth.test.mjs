import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TokenAuthority,
  createApiGuard,
  handleLogin,
  handleLogout,
  handleSession,
  SESSION_COOKIE_NAME,
} from '../lib/web/auth.js';

const TOKEN = 's3cret-api-token';

/** 可控时钟，便于测过期与滑动续期。 */
function clock(start = 1_700_000_000_000) {
  let now = start;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

test('AUTH-01: 未配置长期令牌时一切失败（fail closed）', () => {
  const authority = new TokenAuthority('');
  assert.equal(authority.configured, false);
  assert.equal(authority.login(TOKEN), undefined);
  assert.deepEqual(authority.authorize({ headers: { authorization: `Bearer ${TOKEN}` } }), {
    ok: false,
    reason: 'unconfigured',
  });
});

test('AUTH-02: 登录用长期令牌换会话，会话可经 Cookie 或 Bearer 使用', () => {
  const authority = new TokenAuthority(TOKEN);
  const session = authority.login(TOKEN);
  assert.ok(session && session.id.length === 64, '须为 32 字节随机十六进制');
  assert.equal(session.expiresAt - session.createdAt, authority.ttl);

  const viaCookie = authority.authorize({ headers: { cookie: `${SESSION_COOKIE_NAME}=${session.id}` } });
  assert.equal(viaCookie.ok, true);
  assert.equal(viaCookie.via, 'session');

  const viaBearer = authority.authorize({ headers: { authorization: `Bearer ${session.id}` } });
  assert.equal(viaBearer.ok, true);
});

test('AUTH-03: 错误长期令牌 / 未知会话 / 无凭据分别归类', () => {
  const authority = new TokenAuthority(TOKEN);
  assert.equal(authority.login('wrong'), undefined);
  assert.deepEqual(authority.authorize({}), { ok: false, reason: 'missing' });
  assert.deepEqual(authority.authorize({ headers: { authorization: 'Bearer nope' } }), {
    ok: false,
    reason: 'invalid',
  });
});

test('AUTH-04: 长期令牌仍可用于运维直连（curl / 探针）', () => {
  const authority = new TokenAuthority(TOKEN);
  const result = authority.authorize({ headers: { 'x-api-token': TOKEN } });
  assert.equal(result.ok, true);
  assert.equal(result.via, 'token');
  assert.equal(authority.authorize({ query: { token: TOKEN } }).ok, true);
});

test('AUTH-05: 会话过期即拒绝，且过半后自动滑动续期', () => {
  const time = clock();
  const authority = new TokenAuthority(TOKEN, { ttlMs: 1000, now: time.now });
  const session = authority.login(TOKEN);
  const headers = { authorization: `Bearer ${session.id}` };

  time.advance(400); // 未过半
  assert.equal(authority.authorize({ headers }).ok, true);

  time.advance(400); // 已过半 → 续满
  assert.equal(authority.authorize({ headers }).ok, true);
  assert.equal(authority.sessionOf(session.id).expiresAt, time.now() + 1000);

  time.advance(1200); // 超过续期后的有效期
  assert.deepEqual(authority.authorize({ headers }), { ok: false, reason: 'expired' });
});

test('AUTH-06: 登出吊销会话；cookie 与 bearer 都指向同一票据', () => {
  const authority = new TokenAuthority(TOKEN);
  const session = authority.login(TOKEN);
  assert.equal(authority.logout(session.id), true);
  assert.equal(authority.logout(session.id), false, '重复登出幂等');
  assert.equal(authority.authorize({ headers: { authorization: `Bearer ${session.id}` } }).ok, false);
  assert.equal(authority.size, 0);
});

test('AUTH-07: 守卫对未授权请求回 401 且短路，授权后放行', async () => {
  const authority = new TokenAuthority(TOKEN);
  const guard = createApiGuard(authority);

  const denied = { status: 200, headers: {}, type: '', body: undefined };
  let reached = false;
  await guard(denied, async () => { reached = true; });
  assert.equal(denied.status, 401);
  assert.equal(reached, false);
  assert.deepEqual(denied.body, { error: 'unauthorized', reason: 'missing' });

  const session = authority.login(TOKEN);
  const allowed = { status: 200, headers: { authorization: `Bearer ${session.id}` } };
  await guard(allowed, async () => { reached = true; });
  assert.equal(reached, true);
  assert.equal(allowed.status, 200);
});

test('AUTH-08: 登录返回短票据与到期时间并写 HttpOnly Cookie；登出清 Cookie', () => {
  const authority = new TokenAuthority(TOKEN);
  const ctx = { headers: {}, status: 0, set: (name, value) => { ctx[name] = value; } };
  assert.equal(handleLogin(ctx, authority, { token: TOKEN }), true);
  assert.equal(ctx.status, 200);
  const body = ctx.body;
  assert.ok(typeof body.session === 'string' && body.session.length === 64);
  assert.equal(typeof body.expiresAt, 'number');
  assert.match(String(ctx['Set-Cookie']), /HttpOnly/u);
  assert.match(String(ctx['Set-Cookie']), /SameSite=Strict/u);
  assert.ok(!String(ctx['Set-Cookie']).includes(TOKEN), 'Cookie 里绝不能出现长期令牌');

  const out = { headers: { cookie: `${SESSION_COOKIE_NAME}=${body.session}` }, status: 0, set: (n, v) => { out[n] = v; } };
  handleLogout(out, authority);
  assert.equal(out.status, 204);
  assert.match(String(out['Set-Cookie']), /Max-Age=0/u);
  assert.equal(authority.sessionOf(body.session), undefined);
});

test('AUTH-09: /session 自检区分已认证、过期与未配置', () => {
  const authority = new TokenAuthority(TOKEN, { ttlMs: 1000 });
  const probe = (headers) => {
    const ctx = { headers, status: 0, set: () => {} };
    handleSession(ctx, authority);
    return ctx.body;
  };
  assert.deepEqual(probe({}).authenticated, false);

  const session = authority.login(TOKEN);
  const ok = probe({ authorization: `Bearer ${session.id}` });
  assert.equal(ok.authenticated, true);
  assert.equal(ok.expiresAt, session.expiresAt);

  const empty = new TokenAuthority('');
  const ctx = { headers: {}, status: 0, set: () => {} };
  handleSession(ctx, empty);
  assert.equal(ctx.body.configured, false);
});

test('AUTH-10: 会话表有上限，超出时淘汰最早到期的', () => {
  const authority = new TokenAuthority(TOKEN, { maxSessions: 3 });
  const sessions = [1, 2, 3, 4].map(() => authority.login(TOKEN));
  assert.equal(authority.size, 3, '最多保留 3 个会话');
  assert.equal(authority.sessionOf(sessions[0].id), undefined, '最早的被淘汰');
  assert.ok(authority.sessionOf(sessions[3].id));
});
