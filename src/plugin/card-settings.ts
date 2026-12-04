/**
 * 词条出图选项的持久化（面板可调，不写进 `koishi.yml`）。
 *
 * 两项：
 * - **图片匿名化**——全局默认：开启时出图前把全部昵称替换成假名
 *   （`maskPublicView`），关闭时按会话原文的昵称出图。默认开启：卡片会被投递到
 *   群相册，脱敏是安全默认值，关闭必须是显式动作。
 * - **分群覆盖**——按监听群单独指定匿名化，缺省跟随全局默认。
 *
 * 文件：`<wikiDir>/.patchouli/card-settings.json`（只存可调子集，与凭据/路由分离）。
 */

import { promises as fs } from 'node:fs';
import * as nodePath from 'node:path';
import { resolveWikiLayout } from '../wiki/layout';

export interface CardSettings {
  /** 未单独设置的群按此执行；`false` = 原样输出真实昵称。 */
  maskNames: boolean;
  /** 群号（去平台前缀）→ 是否匿名；缺省 = 跟随 `maskNames`。 */
  maskByGroup: Record<string, boolean>;
}

/** 分群覆盖条数上限：脏配置不得让文件无限增长。 */
export const MAX_MASK_GROUP_OVERRIDES = 256;

/** 群号只认纯数字（QQ 群）；带平台前缀的写法在归一化时剥掉前缀。 */
const GROUP_ID_PATTERN = /^\d{3,20}$/;

export const CARD_SETTINGS_DEFAULT: Readonly<CardSettings> = Object.freeze({
  maskNames: true,
  maskByGroup: Object.freeze({}) as Record<string, boolean>,
});

interface CardSettingsFile {
  version: 1;
  settings: Partial<CardSettings>;
}

/** 群号归一化：`onebot:100000001` → `100000001`；非纯数字群号返回 `undefined`。 */
export function normalizeMaskGroupId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  const bare = trimmed.slice(trimmed.lastIndexOf(':') + 1).trim();
  return GROUP_ID_PATTERN.test(bare) ? bare : undefined;
}

/**
 * 分群覆盖归一化：键必须是群号、值必须是布尔；非布尔值丢弃（不猜意图）。
 *
 * 返回 `undefined` 只表示「载荷本身不是对象」——调用方据此保留旧值，绝不清空。
 * 空对象是合法输入，表示「清空全部分群覆盖」。
 */
export function normalizeMaskByGroup(input: unknown): Record<string, boolean> | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
  const next: Record<string, boolean> = {};
  let kept = 0;
  for (const [rawKey, rawValue] of Object.entries(input as Record<string, unknown>)) {
    if (typeof rawValue !== 'boolean') continue;
    const id = normalizeMaskGroupId(rawKey);
    if (id === undefined) continue;
    next[id] = rawValue;
    kept += 1;
    if (kept >= MAX_MASK_GROUP_OVERRIDES) break;
  }
  return next;
}

/** 归一化：只认已知字段，未知值一律丢弃（不猜意图）。 */
export function normalizeCardSettingsPatch(input: unknown): Partial<CardSettings> {
  if (typeof input !== 'object' || input === null) return {};
  const raw = input as Record<string, unknown>;
  const next: Partial<CardSettings> = {};
  if (typeof raw.maskNames === 'boolean') next.maskNames = raw.maskNames;
  if (Object.hasOwn(raw, 'maskByGroup')) {
    const map = normalizeMaskByGroup(raw.maskByGroup);
    if (map !== undefined) next.maskByGroup = map;
  }
  return next;
}

/** 某个群最终是否匿名：显式覆盖优先，否则跟随全局默认。 */
export function resolveCardMaskNames(settings: CardSettings, channelId: string): boolean {
  const id = normalizeMaskGroupId(channelId);
  if (id !== undefined && Object.hasOwn(settings.maskByGroup, id)) {
    const override = settings.maskByGroup[id];
    if (typeof override === 'boolean') return override;
  }
  return settings.maskNames;
}

/** 读取持久化选项；文件缺失 / 损坏 / 版本不符一律退回默认值。 */
export async function readCardSettings(wikiDir: string): Promise<CardSettings> {
  try {
    const file = nodePath.join(resolveWikiLayout(wikiDir).patchouliDir, 'card-settings.json');
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as unknown;
    if (typeof raw !== 'object' || raw === null) return { maskNames: true, maskByGroup: {} };
    const record = raw as { version?: unknown; settings?: unknown };
    if (record.version !== 1) return { maskNames: true, maskByGroup: {} };
    const patch = normalizeCardSettingsPatch(record.settings);
    return {
      maskNames: patch.maskNames ?? CARD_SETTINGS_DEFAULT.maskNames,
      maskByGroup: patch.maskByGroup ?? {},
    };
  } catch {
    return { maskNames: true, maskByGroup: {} };
  }
}

/** 原子写入：临时文件 + rename，进程中断不会留下半截配置。 */
export async function writeCardSettings(wikiDir: string, settings: CardSettings): Promise<void> {
  const target = nodePath.join(resolveWikiLayout(wikiDir).patchouliDir, 'card-settings.json');
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const document: CardSettingsFile = {
    version: 1,
    settings: { maskNames: settings.maskNames, maskByGroup: { ...settings.maskByGroup } },
  };
  await fs.mkdir(nodePath.dirname(target), { recursive: true });
  try {
    await fs.writeFile(temp, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch((): undefined => undefined);
    throw error;
  }
}
