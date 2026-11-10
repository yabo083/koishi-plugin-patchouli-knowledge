import test from 'node:test';
import assert from 'node:assert/strict';

import { createApiGuard, extractToken, handleLogin, isAuthorized } from '../lib/web/auth.js';

const TOKEN = 's3cret-token';

test('AUTH-01: 令牌来源优先级：Bearer → x-api-token → 查询串 → Cookie', () => {
  assert.equal(extractToken({ headers: { authorization: `Bearer ${TOKEN}` } }), TOKEN);
  assert.equal(extractToken({ headers: { 'x-api-token': TOKEN } }), TOKEN);
  assert.equal(extractToken({ query: { token: TOKEN } }), TOKEN);
  assert.equal(extractToken({ headers: { cookie: `a=1; patchouli_token=${TOKEN}; b=2` } }), TOKEN);
  assert.equal(extractToken({ headers: {} }), undefined);
});

test('AUTH-02: 未配置令牌时任何请求都不通过（fail closed）', () => {
  assert.equal(isAuthorized({ headers: { authorization: `Bearer ${TOKEN}` } }, ''), false);
  assert.equal(isAuthorized({ headers: { authorization: 'Bearer ' } }, '   '), false);
});

test('AUTH-03: 正确令牌通过，错误 / 空令牌拒绝，长度不同也不崩', () => {
  assert.equal(isAuthorized({ headers: { authorization: `Bearer ${TOKEN}` } }, TOKEN), true);
  assert.equal(isAuthorized({ headers: { authorization: 'Bearer nope' } }, TOKEN), false);
  assert.equal(isAuthorized({ headers: {} }, TOKEN), false);
  assert.equal(isAuthorized({ headers: { 'x-api-token': `${TOKEN}x` } }, TOKEN), false);
});

test('AUTH-04: 中间件在未配置 / 未授权时返回 403 且不调用 next', async () => {
  const reached = { value: false };
  const ctx = { status: 200, headers: {} };

  await createApiGuard('')(ctx, async () => { reached.value = true; });
  assert.equal(ctx.status, 403);
  assert.equal(reached.value, false, '未配置令牌必须短路');

  const denied = { status: 200, headers: {} };
  await createApiGuard(TOKEN)(denied, async () => { reached.value = true; });
  assert.equal(denied.status, 403);
  assert.equal(reached.value, false);

  const allowed = { status: 200, headers: { authorization: `Bearer ${TOKEN}` } };
  await createApiGuard(TOKEN)(allowed, async () => { reached.value = true; });
  assert.equal(reached.value, true);
  assert.equal(allowed.status, 200, '通过鉴权时不改写状态');
});

test('AUTH-05: 登录用正确令牌换 Cookie，错误令牌不写 Cookie', () => {
  const ok = { status: 0, headers: {}, set: (name, value) => { ok.cookie = `${name}: ${value}`; } };
  assert.equal(handleLogin(ok, TOKEN, { token: TOKEN }), true);
  assert.equal(ok.status, 204);
  assert.match(String(ok.cookie), /HttpOnly/u);
  assert.match(String(ok.cookie), /SameSite=Strict/u);

  const bad = { status: 0, headers: {}, set: () => { bad.cookie = 'x'; } };
  assert.equal(handleLogin(bad, TOKEN, { token: 'wrong' }), false);
  assert.equal(bad.status, 403);
  assert.equal(bad.cookie, undefined);
});
