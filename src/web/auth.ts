/**
 * 管理面 API 鉴权。
 *
 * 公网部署时 `/patchouli/api/*` 是唯一能读全库、改词条、触发出图的入口，必须默认关门：
 * `security.apiToken` 未配置 → 一律 403（fail closed），绝不因为「没配」而放开。
 *
 * 凭据来源（任一命中即可）：
 * - `Authorization: Bearer <token>`
 * - `x-api-token: <token>`
 * - 查询串 `?token=<token>`（给 curl / `<img>` 直链用）
 * - Cookie `patchouli_token`（页面过一次 `POST /login` 后自动携带）
 */

import { timingSafeEqual } from 'node:crypto';

/** 页面登录后写入的 Cookie 名。 */
export const AUTH_COOKIE_NAME = 'patchouli_token';

/** 鉴权所需的最小 Koa 上下文面。 */
interface AuthContextLike {
  method?: string;
  path?: string;
  headers?: Record<string, string | string[] | undefined>;
  query?: Record<string, unknown>;
  set?: (name: string, value: string) => void;
  status?: number;
  type?: string;
  body?: unknown;
}

function headerValue(headers: AuthContextLike['headers'], name: string): string | undefined {
  if (headers === undefined) return undefined;
  const raw = headers[name] ?? headers[name.toLowerCase()];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw[0];
  return undefined;
}

/** 从 Cookie 头里取指定名字的值。 */
function cookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (cookieHeader === undefined) return undefined;
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
  }
  return undefined;
}

/** 恒定时间比较，长度不同直接判失败（不泄露长度信息以外的东西）。 */
function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** 取出请求携带的令牌（按来源优先级）。 */
export function extractToken(ctx: AuthContextLike): string | undefined {
  const authorization = headerValue(ctx.headers, 'authorization');
  if (authorization !== undefined) {
    const match = /^Bearer\s+(.+)$/iu.exec(authorization.trim());
    if (match !== null) return match[1].trim();
  }
  const explicit = headerValue(ctx.headers, 'x-api-token');
  if (explicit !== undefined && explicit.trim() !== '') return explicit.trim();
  const queryToken = ctx.query?.token;
  if (typeof queryToken === 'string' && queryToken.trim() !== '') return queryToken.trim();
  const cookie = cookieValue(headerValue(ctx.headers, 'cookie'), AUTH_COOKIE_NAME);
  if (cookie !== undefined && cookie.trim() !== '') return cookie.trim();
  return undefined;
}

/** 请求是否已通过鉴权（未配置令牌时恒为 false）。 */
export function isAuthorized(ctx: AuthContextLike, apiToken: string): boolean {
  const expected = apiToken.trim();
  if (expected === '') return false;
  const provided = extractToken(ctx);
  return provided !== undefined && safeEqual(provided, expected);
}

/** 统一拒绝响应：不泄露任何服务端状态。 */
function reject(ctx: AuthContextLike, message: string): void {
  ctx.status = 403;
  ctx.type = 'application/json; charset=utf-8';
  ctx.body = { error: message };
}

/**
 * 生成挂在 `/patchouli/api` 上的 Koa 中间件。
 *
 * `apiToken` 为空时**全部拒绝**并提示去配置：安全默认值优先于可用性。
 */
export function createApiGuard(apiToken: string): (ctx: AuthContextLike, next: () => Promise<unknown>) => Promise<unknown> {
  return async (ctx, next) => {
    if (apiToken.trim() === '') {
      reject(ctx, 'API 鉴权未配置：请在插件配置填写 security.apiToken');
      return;
    }
    if (!isAuthorized(ctx, apiToken)) {
      reject(ctx, '未授权：缺少或错误的访问令牌');
      return;
    }
    return next();
  };
}

/** 登录：令牌正确时写入 HttpOnly Cookie，供页面后续请求自动携带。 */
export function handleLogin(ctx: AuthContextLike, apiToken: string, body: unknown): boolean {
  if (apiToken.trim() === '') {
    reject(ctx, 'API 鉴权未配置：请在插件配置填写 security.apiToken');
    return false;
  }
  const token = typeof body === 'object' && body !== null && 'token' in body
    ? String((body as { token: unknown }).token ?? '').trim()
    : '';
  if (token === '' || !isAuthorized({ ...ctx, headers: { ...ctx.headers, authorization: `Bearer ${token}` } }, apiToken)) {
    reject(ctx, '令牌无效');
    return false;
  }
  ctx.set?.(
    'Set-Cookie',
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(apiToken)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800`,
  );
  ctx.status = 204;
  return true;
}
