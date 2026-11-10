/**
 * Patchouli Knowledge - 统一投递适配层
 *
 * 目标服务名是 `miyako-delivery`（**不是** `notifier`）：目标宿主上 `ctx.notifier` 已被
 * `@koishijs/plugin-notifier` 占用，两者语义不同，绝不能混用。
 *
 * 优先级：
 *   1. 宿主提供 `ctx['miyako-delivery']`（含去重窗口、静默时段、重试策略）→ 全量委托；
 *   2. 服务缺失时仅对**频道**目标降级：解析 `platform:cid` / `platform:private:uid`，
 *      从 `ctx.bots` 里挑同平台机器人直接发送；
 *   3. 相册目标没有降级路径（只有 `delivery` 服务知道相册语义）→ 结构化失败。
 */

import { h } from 'koishi';

/** 投递目标：群聊频道或相册。 */
export type DeliveryTargetLike =
  | { kind?: 'channel'; channelId: string; silent?: boolean }
  | { kind: 'album'; channelId: string; albumId: string; albumName?: string };

/** 一条投递请求（与 `ctx['miyako-delivery'].deliver` 的入参同构）。 */
export interface DeliveryLike {
  target: DeliveryTargetLike;
  elements: readonly unknown[];
  scope?: string;
  dedupeKey?: string;
}

/** 投递结果（与 `ctx['miyako-delivery'].deliver` 的出参同构）。 */
export interface DeliveryOutcomeLike {
  ok: boolean;
  skipped?: string;
  messageId?: string;
  error?: { code: string; message: string };
  attempts: number;
}

/** 一次投递的重试策略（透传给 miyako-delivery，未提供时用服务端默认）。 */
export interface DeliveryRetryOptions {
  /** 含首次发送的总尝试次数。 */
  maxAttempts?: number;
  /** 首次退避基数（毫秒），第 n 次重试等待 `base * 2^(n-1)`。 */
  baseDelayMs?: number;
}

/** 批量投递汇总（`broadcast` 的返回面）。 */
export interface DeliveryBatchResultLike {
  ok: boolean;
  deliveredCount?: number;
  totalCount?: number;
  outcomes?: readonly DeliveryOutcomeLike[];
}

/** `ctx['miyako-delivery']` 的最小面。 */
export interface DeliveryServiceLike {
  deliver(delivery: DeliveryLike & { retry?: DeliveryRetryOptions }): Promise<DeliveryOutcomeLike>;
  /** 批量入口；宿主未实现时调用方退化为逐个 `deliver`。 */
  broadcast?(
    deliveries: ReadonlyArray<DeliveryLike & { retry?: DeliveryRetryOptions }>,
  ): Promise<DeliveryBatchResultLike>;
}

/** 宿主注入的投递服务句柄（字段在读取处逐一 `typeof` 校验）。 */
interface DeliveryServiceHandle {
  deliver?: (delivery: DeliveryLike) => unknown;
  broadcast?: (deliveries: readonly DeliveryLike[]) => unknown;
}

/** 宿主 bot 实例的公共子集。 */
interface BotHandle {
  platform?: unknown;
  sendMessage?: (target: string, content: unknown) => unknown;
  sendPrivateMessage?: (target: string, content: unknown) => unknown;
}

interface ChannelAddress {
  platform?: string;
  sessionId: string;
  isPrivate: boolean;
}

type Sender = (target: string, content: unknown) => Promise<unknown>;

/** 外部对象边界：只做「是对象」这一层判断，字段在读取处校验。 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function asDeliveryService(value: unknown): DeliveryServiceHandle | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  // 外部服务实例无法在此逐字段建模；`deliver` 在调用前会用 typeof 校验。
  const handle = value as DeliveryServiceHandle;
  return typeof handle.deliver === 'function' ? handle : undefined;
}

function asBot(value: unknown): BotHandle | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const handle = value as BotHandle;
  const usable =
    typeof handle.sendMessage === 'function' || typeof handle.sendPrivateMessage === 'function';
  return usable ? handle : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '未知投递错误';
}

function failure(code: string, message: string, attempts = 0): DeliveryOutcomeLike {
  return { ok: false, attempts, error: { code, message } };
}

/** 把服务返回值归一化为 `DeliveryOutcomeLike`（宿主实现可能缺字段）。 */
function normalizeOutcome(raw: unknown): DeliveryOutcomeLike {
  const record = asRecord(raw);
  const ok = record?.ok === true;
  const attempts = typeof record?.attempts === 'number' && Number.isFinite(record.attempts) ? record.attempts : 0;
  const outcome: DeliveryOutcomeLike = { ok, attempts };
  if (typeof record?.skipped === 'string') outcome.skipped = record.skipped;
  if (typeof record?.messageId === 'string') outcome.messageId = record.messageId;
  if (!ok) {
    const error = asRecord(record?.error);
    const code = typeof error?.code === 'string' ? error.code : 'DELIVERY_FAILED';
    const message = typeof error?.message === 'string' ? error.message : '投递未成功';
    outcome.error = { code, message };
  }
  return outcome;
}

/**
 * 读取宿主的 `ctx['miyako-delivery']` 服务。
 *
 * 服务必须暴露 `deliver` 函数；缺失或形状不符时返回 `undefined`（调用方走降级）。
 */
export function getDeliveryService(ctx: unknown): DeliveryServiceLike | undefined {
  const service = asDeliveryService(asRecord(ctx)?.['miyako-delivery']);
  if (service?.deliver === undefined) return undefined;
  const deliver = service.deliver;
  const wrapper: DeliveryServiceLike = {
    deliver: async (delivery) => normalizeOutcome(await deliver.call(service, delivery)),
  };
  // `broadcast` 是 miyako-delivery 的批量入口（一次 Write-Ahead + 每目标退避重试）；
  // 存在就透传，缺失时调用方自动退化为逐个 `deliver`。
  const broadcast = service.broadcast;
  if (typeof broadcast === 'function') {
    wrapper.broadcast = async (deliveries) => {
      const raw: unknown = await broadcast.call(service, deliveries);
      const record = asRecord(raw);
      if (record === undefined) return { ok: false };
      const result: DeliveryBatchResultLike = { ok: record.ok === true };
      if (typeof record.deliveredCount === 'number') result.deliveredCount = record.deliveredCount;
      if (typeof record.totalCount === 'number') result.totalCount = record.totalCount;
      if (Array.isArray(record.outcomes)) result.outcomes = record.outcomes.map((item) => normalizeOutcome(item));
      return result;
    };
  }
  return wrapper;
}

/** 解析 `platform:cid` / `platform:private:uid`；无法解析返回 `undefined`。 */
function parseChannelAddress(raw: string): ChannelAddress | undefined {
  const parts = raw.split(':').map((part) => part.trim());
  if (parts.some((part) => part === '')) return undefined;
  if (parts.length === 1) return { sessionId: parts[0], isPrivate: false };
  if (parts.length === 2) return { platform: parts[0], sessionId: parts[1], isPrivate: false };
  if (parts.length === 3 && parts[1] === 'private') {
    return { platform: parts[0], sessionId: parts[2], isPrivate: true };
  }
  return undefined;
}

/** 收集 `ctx.bots`（数组 / 迭代器 / Map 三种宿主形态）。 */
function listBots(ctx: unknown): BotHandle[] {
  const bots = asRecord(ctx)?.bots;
  if (bots === undefined || bots === null) return [];

  const collected: BotHandle[] = [];
  const push = (value: unknown): void => {
    const bot = asBot(value);
    if (bot !== undefined) collected.push(bot);
  };

  if (Array.isArray(bots)) {
    bots.forEach(push);
    return collected;
  }

  const iterable = asIterable(bots);
  if (iterable !== undefined) {
    for (const bot of iterable) push(bot);
    return collected;
  }

  const values = asRecord(bots)?.values;
  if (typeof values === 'function') {
    const produce = values as () => Iterable<unknown>;
    for (const bot of produce.call(bots)) push(bot);
  }
  return collected;
}

/** 宿主容器（数组 / Set / Map）都实现了 `Symbol.iterator`；断言后由 `for..of` 兜底。 */
function asIterable(value: unknown): Iterable<unknown> | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const candidate = value as Partial<Iterable<unknown>>;
  if (typeof candidate[Symbol.iterator] !== 'function') return undefined;
  return candidate as Iterable<unknown>;
}

/** 取该 bot 在目标语义（群 / 私聊）下的发送函数。 */
function pickSender(bot: BotHandle, isPrivate: boolean): Sender | undefined {
  const candidate = isPrivate ? bot.sendPrivateMessage : bot.sendMessage;
  if (candidate === undefined) return undefined;
  return (target, content) => Promise.resolve(candidate.call(bot, target, content));
}

function readMessageId(result: unknown): string | undefined {
  if (typeof result === 'string') return result;
  if (Array.isArray(result)) return result.find((item): item is string => typeof item === 'string');
  const record = asRecord(result);
  return typeof record?.id === 'string' ? record.id : undefined;
}

/** 无 `ctx['miyako-delivery']` 时的 bot 直发降级（仅频道目标）。 */
async function sendViaBot(
  ctx: unknown,
  channelId: string,
  elements: readonly unknown[],
): Promise<DeliveryOutcomeLike> {
  const address = parseChannelAddress(channelId);
  if (address === undefined) return failure('INVALID_CHANNEL', `无法解析频道地址：${channelId}`);

  const bots = listBots(ctx);
  const candidates = bots.filter((bot) => address.platform === undefined || bot.platform === address.platform);
  const bot = candidates.find((candidate) => pickSender(candidate, address.isPrivate) !== undefined);
  if (bot === undefined) {
    return failure('NO_AVAILABLE_BOT', `没有可用于 ${address.platform ?? '当前平台'} 的机器人实例`);
  }

  const send = pickSender(bot, address.isPrivate);
  if (send === undefined) return failure('NO_AVAILABLE_BOT', '目标机器人不支持该发送方式');

  try {
    const outcome: DeliveryOutcomeLike = { ok: true, attempts: 1 };
    const messageId = readMessageId(await send(address.sessionId, elements));
    if (messageId !== undefined) outcome.messageId = messageId;
    return outcome;
  } catch (error) {
    return failure('BOT_SEND_FAILED', errorMessage(error), 1);
  }
}

/**
 * 投递任意消息元素。
 *
 * `ctx['miyako-delivery']` 存在时全量委托（scope / dedupeKey 原样透传）；
 * 缺失时频道目标走 bot 直发，相册目标返回 `NO_DELIVERY_SERVICE`。
 */
export async function deliverElements(
  ctx: unknown,
  target: DeliveryTargetLike,
  elements: readonly unknown[],
  meta: { scope?: string; dedupeKey?: string } = {},
): Promise<DeliveryOutcomeLike> {
  const service = getDeliveryService(ctx);
  if (service !== undefined) {
    try {
      return await service.deliver({ target, elements, scope: meta.scope, dedupeKey: meta.dedupeKey });
    } catch (error) {
      return failure('DELIVERY_FAILED', errorMessage(error));
    }
  }

  if (target.kind === 'album') {
    return failure('NO_DELIVERY_SERVICE', "相册投递需要宿主提供 ctx['miyako-delivery'] 服务");
  }
  return sendViaBot(ctx, target.channelId, elements);
}

/** 一次批量投递的汇总结果。 */
export interface DeliveryBatchOutcome {
  ok: boolean;
  /** 真正送达的目标数（不含 skip）。 */
  delivered: number;
  total: number;
  outcomes: readonly DeliveryOutcomeLike[];
}

/**
 * 把同一张 PNG 投递到多个目标。
 *
 * 优先走 `miyako-delivery` 的 `broadcast`：一次 Write-Ahead + 每目标独立退避重试，
 * 结果按目标返回；服务缺失或没有 `broadcast` 时退化为逐个 `deliverCardPng`，
 * 相册目标在无服务时保持原有的结构化失败。
 *
 * **重试不在这里实现**——`maxAttempts` / `baseDelayMs` 只是透传，真正的退避归服务。
 */
export async function deliverCardToTargets(
  ctx: unknown,
  targets: readonly DeliveryTargetLike[],
  png: Buffer,
  meta: { scope?: string; dedupeKeyOf: (target: DeliveryTargetLike) => string; retry?: DeliveryRetryOptions },
): Promise<DeliveryBatchOutcome> {
  if (targets.length === 0) return { ok: true, delivered: 0, total: 0, outcomes: [] };
  const elements = [h.image(png, 'image/png')];
  const service = getDeliveryService(ctx);

  if (service?.broadcast !== undefined) {
    try {
      const result = await service.broadcast(
        targets.map((target) => ({
          target,
          elements,
          scope: meta.scope,
          dedupeKey: meta.dedupeKeyOf(target),
          retry: meta.retry,
        })),
      );
      const outcomes = result.outcomes ?? [];
      return {
        ok: result.ok,
        delivered: result.deliveredCount ?? outcomes.filter((item) => item.ok && item.skipped === undefined).length,
        total: result.totalCount ?? targets.length,
        outcomes,
      };
    } catch (error) {
      return { ok: false, delivered: 0, total: targets.length, outcomes: [failure('DELIVERY_FAILED', errorMessage(error))] };
    }
  }

  const outcomes: DeliveryOutcomeLike[] = [];
  let delivered = 0;
  for (const target of targets) {
    const outcome = await deliverCardPng(ctx, target, png, {
      scope: meta.scope,
      dedupeKey: meta.dedupeKeyOf(target),
    });
    outcomes.push(outcome);
    if (outcome.ok && outcome.skipped === undefined) delivered += 1;
  }
  return { ok: outcomes.every((item) => item.ok), delivered, total: targets.length, outcomes };
}

/** 把 PNG 卡片作为图片元素投递。 */
export async function deliverCardPng(
  ctx: unknown,
  target: DeliveryTargetLike,
  png: Buffer,
  meta: { scope?: string; dedupeKey?: string } = {},
): Promise<DeliveryOutcomeLike> {
  return deliverElements(ctx, target, [h.image(png, 'image/png')], meta);
}
