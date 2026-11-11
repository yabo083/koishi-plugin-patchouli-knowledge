/**
 * 词条长图的统一出图管线。
 *
 * 管理面导出与灰度投递共用这一条路径：读词条 → 脱敏投影 → 从素材池取背景图 /
 * 一言 → 分配卡片序号 → 渲染 JPEG。放在这里是为了避免两处各写一份而漂移。
 */

import { maskPublicView, type Masker } from '../wiki/mask';
import { toPublicView, type PublicWikiView } from '../wiki/public-view';
import type { WikiEntryRecord } from '../wiki/storage';
import type { CardSequence } from '../media/card-sequence';
import type { MediaPool } from '../media/pool';
import { renderEntryLongImageJpeg } from './card';

/** 出图需要的最小宿主面（`PatchouliKnowledgeSystem` 满足）。 */
export interface CardPipelineHost {
  localStore: { getEntry: (id: string) => Promise<WikiEntryRecord | undefined> };
  wikiEngine: { readEntry: (id: string) => Promise<string | undefined> };
  media: Pick<MediaPool, 'take'>;
  cardSequence: Pick<CardSequence, 'allocate'>;
}

/** 出图结果：要么是图片，要么是可判定的失败原因（调用方各自映射到 HTTP / 日志）。 */
export type EntryCardResult =
  | { kind: 'image'; image: Buffer; view: PublicWikiView }
  | { kind: 'empty-id' }
  | { kind: 'not-found' }
  | { kind: 'no-puppeteer' };

/**
 * 渲染一篇词条的长图。
 *
 * 一切失败都收敛成结果枚举，绝不抛：HTTP 路由映射到 400/404/503，灰度投递只记日志。
 */
export async function renderEntryCard(
  ctx: unknown,
  host: CardPipelineHost,
  id: string,
  options: { masked?: boolean; masker?: Masker } = {},
): Promise<EntryCardResult> {
  const trimmed = id.trim();
  if (trimmed.length === 0) return { kind: 'empty-id' };

  const record = await host.localStore.getEntry(trimmed);
  if (record === undefined) return { kind: 'not-found' };

  const markdown = (await host.wikiEngine.readEntry(trimmed)) ?? '';
  // record.participants 必须喂进 masker：PublicWikiView 契约不携带参与者，
  // 只被正文裸提（不进金句 / 观点矩阵）的群友会漏替换（MASK-06 回归）。
  const masked = maskPublicView(toPublicView(record, markdown), options.masker, record.participants);
  const [backdrop, saying, index] = await Promise.all([
    host.media.take('image'),
    host.media.take('saying'),
    // 序号按**词条所属群**独立计数：改道投递不改号，同一群内从 1 递增。
    host.cardSequence.allocate(masked.id, record.channelId),
  ]);
  const image = await renderEntryLongImageJpeg(ctx, masked, {
    masked: false,
    backdrop,
    saying,
    index,
  });
  if (image === null) return { kind: 'no-puppeteer' };
  return { kind: 'image', image, view: masked };
}
