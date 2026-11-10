/**
 * Patchouli Knowledge - 词条卡片
 *
 * 两种产物共用一份外观：`renderEntryCardHtml` 给出自包含 HTML（720px 宽、无脚本、
 * 无外链资源），`renderEntryCardPng` 交给宿主 puppeteer 服务截图为 PNG（无损，避免群聊二次压缩发糊）。
 *
 * 铁律：
 *  - 卡片只承载 `PublicWikiView`（已脱敏），文本一律 `escapeHtml`；
 *  - 超长正文由 CSS 裁剪（行数 / 高度上限），绝不依赖脚本；
 *  - puppeteer 服务缺失、页面创建失败或截图失败时返回 `null`，**绝不抛**。
 */

import { escapeHtml, type PublicDebatePoint, type PublicWikiView } from '../wiki/public-view';
import { createMasker, maskPublicView, type Masker } from '../wiki/mask';

const DEFAULT_CARD_WIDTH = 720;
const MIN_CARD_WIDTH = 320;
const MAX_CARD_WIDTH = 1600;
const DEFAULT_MAX_HEIGHT = 3000;
const MIN_MAX_HEIGHT = 320;
const MAX_MAX_HEIGHT = 20_000;
const CARD_CONSENSUS_LIMIT = 3;
const CARD_TAG_LIMIT = 6;
const DEFAULT_LONG_IMAGE_MAX_HEIGHT = 20_000;
const MAX_LONG_IMAGE_MAX_HEIGHT = 40_000;

const STATUS_LABELS: Record<string, string> = {
  verified: '已确证',
  tentative: '待考',
  open: '存疑',
};

interface ScreenshotOptions {
  type?: 'jpeg' | 'png';
  fullPage?: boolean;
  clip?: { x: number; y: number; width: number; height: number };
}

/** 页面句柄的公共子集（puppeteer `Page` 结构兼容）。 */
interface PageHandle {
  setViewport?: (options: { width: number; height?: number; deviceScaleFactor?: number }) => unknown;
  setContent?: (html: string, options?: { waitUntil?: string }) => unknown;
  evaluate?: (fn: () => number) => unknown;
  screenshot?: (options: ScreenshotOptions) => unknown;
  close?: () => unknown;
}

/** `ctx.puppeteer` 的最小面。 */
interface PuppeteerHandle {
  page: () => unknown;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** 从宿主上下文读取 puppeteer 服务；缺失或形状不符返回 `undefined`。 */
function getPuppeteer(ctx: unknown): PuppeteerHandle | undefined {
  if (typeof asRecord(ctx)?.puppeteer !== 'object') return undefined;
  // 外部服务实例无法在此逐字段建模；`page` 在下方用 typeof 校验。
  const service = asRecord(ctx)?.puppeteer as PuppeteerHandle | undefined;
  if (service === undefined || typeof service.page !== 'function') return undefined;
  return { page: () => service.page.call(service) };
}

/** 已确认具备截图能力的页面句柄。 */
type ReadyPage = PageHandle & {
  setContent: (html: string, options?: { waitUntil?: string }) => unknown;
  screenshot: (options: ScreenshotOptions) => unknown;
};

function toPage(value: unknown): ReadyPage | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  // 外部页面句柄：断言为公共子集后在调用点逐一做可选调用，缺方法即跳过。
  const page = value as ReadyPage;
  return typeof page.setContent === 'function' && typeof page.screenshot === 'function' ? page : undefined;
}

function toBuffer(shot: unknown): Buffer | undefined {
  if (Buffer.isBuffer(shot)) return shot;
  if (shot instanceof Uint8Array) return Buffer.from(shot);
  if (typeof shot === 'string') return Buffer.from(shot, 'base64');
  return undefined;
}

function statusLabel(status: string): string {
  const key = status.trim().toLowerCase();
  return STATUS_LABELS[key] ?? status;
}

/**
 * 渲染自包含卡片 HTML。
 *
 * @param options.width 卡片 CSS 宽度，默认 720
 */
export function renderEntryCardHtml(view: PublicWikiView, options: { width?: number } = {}): string {
  const width = clampInt(options.width, DEFAULT_CARD_WIDTH, MIN_CARD_WIDTH, MAX_CARD_WIDTH);
  const tags = view.tags
    .filter((tag) => tag.trim() !== '')
    .slice(0, CARD_TAG_LIMIT)
    .map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`)
    .join('');
  const consensus = view.consensus
    .slice(0, CARD_CONSENSUS_LIMIT)
    .map((item) => `<li>${escapeHtml(item)}</li>`)
    .join('');
  const narrative = typeof view.narrative === 'string' ? view.narrative.trim() : '';
  const timeline = (view.timeline ?? [])
    .slice(0, 4)
    .map((item) => `<li><time>${escapeHtml(item.date)}</time><span>${escapeHtml(item.title)}</span></li>`)
    .join('');
  const debate = (view.debate ?? [])
    .slice(0, 3)
    .map((point) => `<li><b>${escapeHtml(point.viewpoint)}</b>${point.proponents.length > 0 ? `<span>${escapeHtml(point.proponents.join('、'))}</span>` : ''}</li>`)
    .join('');
  const quotes = (view.quotes ?? [])
    .slice(0, 2)
    .map((quote) => `<blockquote>${escapeHtml(quote.text)}<cite>${escapeHtml(quote.speaker)}</cite></blockquote>`)
    .join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(view.title)}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#f4f6f2;font-family:system-ui,-apple-system,"Segoe UI","Noto Sans SC","PingFang SC",sans-serif;color:#101a17}
.card{width:${width}px;background:#fbfdfa;border:1px solid #dfe6de;border-radius:3px;padding:26px 28px 20px}
.crumb{color:#5c6b64;font-size:9px;letter-spacing:.22em;text-transform:uppercase;margin-bottom:14px}
h1{font-size:24px;line-height:1.35;margin-bottom:12px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.meta{display:flex;align-items:center;gap:12px;color:#5c6b64;font-size:11px;margin-bottom:12px}
.badge{color:#0fa36b;border:1px solid #0fa36b;border-radius:2px;padding:1px 7px;font-size:10px;letter-spacing:.08em}
.tags{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:16px}
.tag{border:1px solid #dfe6de;border-radius:2px;padding:1px 7px;color:#5c6b64;font-size:10px}
.summary{font-size:13px;line-height:1.7;color:#101a17;padding-left:12px;border-left:2px solid #0fa36b;margin-bottom:18px;max-height:88px;overflow:hidden}
.section-title{font-size:9px;letter-spacing:.2em;color:#0fa36b;text-transform:uppercase;margin-bottom:8px}
ol{padding-left:16px;margin-bottom:16px;max-height:110px;overflow:hidden}
li{font-size:12px;line-height:1.65;margin-bottom:5px}
.narrative{font-size:12px;line-height:1.7;color:#33423b;display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden;margin-bottom:14px}
.timeline{list-style:none;padding:0;margin-bottom:14px;border-left:1px solid #dfe6de}
.timeline li{display:grid;grid-template-columns:72px 1fr;gap:8px;padding:4px 0 4px 10px;font-size:11px}
.timeline time{font-family:ui-monospace,monospace;color:#6b7870}
.points{list-style:none;padding:0;margin-bottom:14px}
.points li{font-size:11.5px;line-height:1.55;margin-bottom:6px}
.points b{display:block;color:#101a17;font-weight:600}
.points span{color:#6b7870;font-size:10px}
blockquote{border-left:2px solid #b9a1d8;padding-left:9px;margin:0 0 8px;font-size:11.5px;line-height:1.6;color:#33423b}
blockquote cite{display:block;margin-top:3px;font-style:normal;font-family:ui-monospace,monospace;font-size:9px;color:#7c3aed}
.footer{border-top:1px solid #dfe6de;padding-top:10px;color:#5c6b64;font-size:9px;letter-spacing:.18em}
</style>
</head>
<body>
<div class="card">
<p class="crumb">不动的大图书馆</p>
<h1>${escapeHtml(view.title)}</h1>
<div class="meta"><span class="badge">${escapeHtml(statusLabel(view.status))}</span><span>${escapeHtml(view.date)}</span></div>
${tags === '' ? '' : `<div class="tags">${tags}</div>`}
<p class="summary">${escapeHtml(view.summary)}</p>
${narrative === '' ? '' : `<p class="section-title">主题综述</p><p class="narrative">${escapeHtml(narrative)}</p>`}
${timeline === '' ? '' : `<p class="section-title">时间轴</p><ul class="timeline">${timeline}</ul>`}
${debate === '' ? '' : `<p class="section-title">争点</p><ul class="points">${debate}</ul>`}
${consensus === '' ? '' : `<p class="section-title">共识</p><ol>${consensus}</ol>`}
${quotes === '' ? '' : `<p class="section-title">摘句</p>${quotes}`}
<p class="footer">不动的大图书馆</p>
</div>
</body>
</html>`;
}

/** 每周相册总结：一页列出本周主题，不逐条复刻正文。 */
export function renderWeeklyAlbumSummaryHtml(
  views: readonly PublicWikiView[],
  options: { width?: number; weekLabel?: string } = {},
): string {
  const width = clampInt(options.width, DEFAULT_CARD_WIDTH, MIN_CARD_WIDTH, MAX_CARD_WIDTH);
  const week = options.weekLabel ?? '';
  const items = views
    .slice(0, 8)
    .map(
      (view) =>
        `<li><time>${escapeHtml(view.date)}</time><div><h2>${escapeHtml(view.title)}</h2><p>${escapeHtml(view.summary)}</p></div></li>`,
    )
    .join('');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>不动的大图书馆 · 每周相册</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#f4f6f2;font-family:system-ui,-apple-system,"Segoe UI","Noto Sans SC","PingFang SC",sans-serif;color:#101a17}
.card{width:${width}px;background:#fbfdfa;border:1px solid #dfe6de;border-radius:3px;padding:26px 28px 20px}
.crumb{color:#5c6b64;font-size:9px;letter-spacing:.22em;text-transform:uppercase;margin-bottom:8px}
h1{font-size:22px;line-height:1.3;margin-bottom:4px}
.week{font-family:ui-monospace,monospace;font-size:10px;color:#7c3aed;margin-bottom:16px}
ul{list-style:none;border-top:1px solid #dfe6de}
li{display:grid;grid-template-columns:76px 1fr;gap:12px;padding:11px 0;border-bottom:1px solid #dfe6de}
time{font-family:ui-monospace,monospace;font-size:9px;color:#6b7870;padding-top:2px}
h2{font-size:13px;line-height:1.45;margin-bottom:3px}
li p{font-size:10.5px;line-height:1.55;color:#5c6b64;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.footer{border-top:1px solid #dfe6de;margin-top:4px;padding-top:10px;color:#5c6b64;font-size:9px;letter-spacing:.18em}
</style>
</head>
<body>
<div class="card">
<p class="crumb">不动的大图书馆</p>
<h1>每周知识相册</h1>
<p class="week">${escapeHtml(week)} · 本周 ${views.length} 个主题</p>
<ul>${items}</ul>
<p class="footer">不动的大图书馆</p>
</div>
</body>
</html>`;
}

/** 页面高度（CSS px）；不支持 `evaluate` 或读取失败时返回 `undefined`。 */
async function measureHeight(page: PageHandle): Promise<number | undefined> {
  if (page.evaluate === undefined) return undefined;
  try {
    const value = await page.evaluate(() => {
      const scope = globalThis as { document?: { querySelector?: (selector: string) => { getBoundingClientRect?: () => { height?: number } } | null } };
      const card = scope.document?.querySelector?.('.card');
      return card?.getBoundingClientRect?.().height ?? 0;
    });
    const height = Number(value);
    return Number.isFinite(height) && height > 0 ? height : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 把卡片截成 PNG。
 *
 * 需要宿主提供 `ctx.puppeteer`（`{ page(): Promise<Page> }`）；缺失时返回 `null`，
 * 页面按 2 倍像素密度渲染，超过 `maxHeight` 的部分用 `clip` 裁掉。
 */
export async function renderEntryCardPng(
  ctx: unknown,
  view: PublicWikiView,
  options: { width?: number; maxHeight?: number } = {},
): Promise<Buffer | null> {
  const puppeteer = getPuppeteer(ctx);
  if (puppeteer === undefined) return null;

  const width = clampInt(options.width, DEFAULT_CARD_WIDTH, MIN_CARD_WIDTH, MAX_CARD_WIDTH);
  const maxHeight = clampInt(options.maxHeight, DEFAULT_MAX_HEIGHT, MIN_MAX_HEIGHT, MAX_MAX_HEIGHT);
  let page: ReadyPage | undefined;
  try {
    page = toPage(await puppeteer.page());
    if (page === undefined) return null;

    // puppeteer-core 新版本要求 height 必填，否则 Emulation.setDeviceMetricsOverride 直接拒参。
    await page.setViewport?.({ width, height: 900, deviceScaleFactor: 2 });
    await page.setContent(renderEntryCardHtml(view, { width }), { waitUntil: 'load' });

    const measured = await measureHeight(page);
    const height = Math.min(maxHeight, Math.max(1, Math.round(measured ?? 900)));
    const shot = await page.screenshot({
      type: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height },
    } as ScreenshotOptions);
    return toBuffer(shot) ?? null;
  } catch {
    return null;
  } finally {
    try {
      await page?.close?.();
    } catch {
      // 页面已被宿主回收，忽略。
    }
  }
}

/** 每周相册总结截图；宿主无 puppeteer 或截图失败时返回 null。 */
export async function renderWeeklyAlbumSummaryPng(
  ctx: unknown,
  views: readonly PublicWikiView[],
  options: { width?: number; maxHeight?: number; weekLabel?: string } = {},
): Promise<Buffer | null> {
  const puppeteer = getPuppeteer(ctx);
  if (puppeteer === undefined) return null;
  const width = clampInt(options.width, DEFAULT_CARD_WIDTH, MIN_CARD_WIDTH, MAX_CARD_WIDTH);
  const maxHeight = clampInt(options.maxHeight, DEFAULT_MAX_HEIGHT, MIN_MAX_HEIGHT, MAX_MAX_HEIGHT);
  let page: ReadyPage | undefined;
  try {
    page = toPage(await puppeteer.page());
    if (page === undefined) return null;
    await page.setViewport?.({ width, height: 900, deviceScaleFactor: 2 });
    await page.setContent(renderWeeklyAlbumSummaryHtml(views, { width, weekLabel: options.weekLabel }), { waitUntil: 'load' });
    const measured = await measureHeight(page);
    const height = Math.min(maxHeight, Math.max(1, Math.round(measured ?? 900)));
    const shot = await page.screenshot({ type: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width, height } } as ScreenshotOptions);
    return toBuffer(shot) ?? null;
  } catch {
    return null;
  } finally {
    try {
      await page?.close?.();
    } catch {
      // 页面已关闭或宿主回收，忽略
    }
  }
}

/* ------------------------------------------------------------------ *
 * 长图（Phase 8）：整篇词条一图排完，出图前内置脱敏
 * ------------------------------------------------------------------ */

/**
 * 渲染整篇词条的长图 HTML（暗色学术基调，零脚本、零外链资源）。
 *
 * 分节用发丝线而非卡片堆叠：标题区 → 摘要 → 主题综述 → 共识 → 分歧 →
 * 观点碰撞矩阵 → 原句引证 → 页脚品牌与 `/k/:id` 直链。
 *
 * @param options.width  CSS 宽度，默认 720
 * @param options.masked 默认 `true`：出图前先脱敏；`false` 仅供内部排障
 * @param options.masker 复用同一份昵称映射；缺省按默认 seed 新建
 */
export function renderEntryLongImageHtml(
  view: PublicWikiView,
  options: { width?: number; masked?: boolean; masker?: Masker } = {},
): string {
  const width = clampInt(options.width, DEFAULT_CARD_WIDTH, MIN_CARD_WIDTH, MAX_CARD_WIDTH);
  const source = options.masked === false ? view : maskPublicView(view, options.masker ?? createMasker());

  const tags = source.tags
    .filter((tag) => tag.trim() !== '')
    .map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`)
    .join('');
  const narrative = typeof source.narrative === 'string' ? source.narrative.trim() : '';
  const section = (title: string, body: string): string =>
    body === '' ? '' : `<section class="sec"><h2>${title}</h2>${body}</section>`;
  const list = (items: readonly string[]): string =>
    items.length === 0 ? '' : `<ul class="list">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
  const argsCell = (items: readonly string[]): string =>
    items.length === 0
      ? '<span class="dash">—</span>'
      : `<ul class="args">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;

  const matrixView = source as PublicWikiView & { debateMatrix?: PublicDebatePoint[] };
  const points =
    Array.isArray(matrixView.debateMatrix) && matrixView.debateMatrix.length > 0
      ? matrixView.debateMatrix
      : (source.debate ?? []);
  const debateRows = points
    .map(
      (point) => `<tr>
<td class="viewpoint">${escapeHtml(point.viewpoint)}</td>
<td>${point.proponents.length === 0 ? '<span class="dash">—</span>' : escapeHtml(point.proponents.join('、'))}</td>
<td>${point.opponents.length === 0 ? '<span class="dash">—</span>' : escapeHtml(point.opponents.join('、'))}</td>
<td>${argsCell(point.arguments)}</td>
<td>${argsCell(point.counterArguments)}</td>
</tr>`,
    )
    .join('');
  const matrix =
    debateRows === ''
      ? ''
      : `<table class="matrix">
<colgroup><col style="width:23%"><col style="width:15%"><col style="width:15%"><col style="width:24%"><col style="width:23%"></colgroup>
<thead><tr><th>立场</th><th>支持</th><th>质疑</th><th>论据</th><th>反驳</th></tr></thead>
<tbody>${debateRows}</tbody>
</table>`;

  const quotes = source.quotes
    .map(
      (quote) =>
        `<figure class="quote"><blockquote>${escapeHtml(quote.text)}</blockquote><figcaption>${escapeHtml(quote.speaker)}</figcaption></figure>`,
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(source.title)}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
html{background:#0a120f}
body{background:#0a120f;color:#dbe6df;font-family:system-ui,-apple-system,"Segoe UI","Noto Sans SC","PingFang SC",sans-serif;line-height:1.65}
.card{width:${width}px;background:#0e1714;border-top:2px solid #0fa36b;padding:44px 48px 34px}
.eyebrow{font-family:ui-monospace,"Cascadia Mono",monospace;font-size:9px;letter-spacing:.34em;text-transform:uppercase;color:#0fa36b}
h1{font-size:29px;line-height:1.34;font-weight:650;letter-spacing:.01em;margin:14px 0 16px;color:#f0f6f2}
.meta{display:flex;flex-wrap:wrap;align-items:center;gap:12px;padding-bottom:15px;border-bottom:1px solid #1e2d26;font-family:ui-monospace,"Cascadia Mono",monospace;font-size:10px;letter-spacing:.08em;color:#7e968b}
.badge{border:1px solid #0fa36b;border-radius:2px;padding:2px 8px;font-size:9px;letter-spacing:.16em;color:#3ddc9a}
.tags{display:flex;flex-wrap:wrap;gap:6px;margin-top:15px}
.tag{border:1px solid #24352d;border-radius:2px;padding:2px 8px;font-size:10px;letter-spacing:.06em;color:#8fa79b}
.sec{margin-top:24px;padding-top:24px;border-top:1px solid #1b2922}
.sec>h2{font-family:ui-monospace,"Cascadia Mono",monospace;font-size:9px;font-weight:500;letter-spacing:.28em;text-transform:uppercase;color:#0fa36b;margin-bottom:12px}
.sec>p{font-size:13px;line-height:1.85;color:#cad8d0;white-space:pre-line}
.list{list-style:none}
.list li{position:relative;padding-left:16px;margin-bottom:8px;font-size:12.5px;line-height:1.75;color:#cad8d0}
.list li:before{content:"";position:absolute;left:0;top:.62em;width:6px;height:1px;background:#0fa36b}
.matrix{width:100%;border-collapse:collapse;table-layout:fixed;font-size:11.5px}
.matrix th{padding:0 10px 8px;border-bottom:1px solid #26382f;font-family:ui-monospace,monospace;font-size:9px;font-weight:500;letter-spacing:.16em;text-align:left;color:#7e968b}
.matrix td{padding:12px 10px;border-bottom:1px solid #182620;vertical-align:top;line-height:1.68;color:#cad8d0}
.matrix td.viewpoint{font-weight:600;color:#f0f6f2}
.dash{color:#4d6157}
.args{list-style:none}
.args li{position:relative;padding-left:12px;margin-bottom:5px}
.args li:before{content:"";position:absolute;left:0;top:.6em;width:4px;height:1px;background:#3a4d43}
.quote{margin-bottom:10px;padding:13px 16px;border-left:1px solid #b9a1d8;border-radius:2px;background:#111d18}
.quote blockquote{font-size:12.5px;line-height:1.8;color:#d7e2db}
.quote figcaption{margin-top:8px;font-family:ui-monospace,monospace;font-size:9px;letter-spacing:.14em;color:#b9a1d8}
.quote figcaption:before{content:"— "}
.foot{display:flex;justify-content:space-between;gap:16px;margin-top:30px;padding-top:14px;border-top:1px solid #1e2d26;font-family:ui-monospace,monospace;font-size:9px;letter-spacing:.2em;color:#63796e}
</style>
</head>
<body>
<main class="card">
<header>
<p class="eyebrow">不动的大图书馆 · 词条长图</p>
<h1>${escapeHtml(source.title)}</h1>
<div class="meta"><span class="badge">${escapeHtml(statusLabel(source.status))}</span><span>${escapeHtml(source.date)}</span></div>
${tags === '' ? '' : `<div class="tags">${tags}</div>`}
</header>
${section('摘要', `<p>${escapeHtml(source.summary)}</p>`)}
${section('主题综述', narrative === '' ? '' : `<p>${escapeHtml(narrative)}</p>`)}
${section('共识', list(source.consensus))}
${section('分歧', list(source.divergence))}
${section('观点碰撞矩阵', matrix)}
${section('原句引证', quotes)}
<footer class="foot"><span>patchouli-knowledge</span><span>/k/${escapeHtml(source.id)}</span></footer>
</main>
</body>
</html>`;
}

/**
 * 把整篇词条截成长图 PNG。
 *
 * 优先 `fullPage: true` 整页截；宿主不支持时按实测高度设视口并用 `clip` 截；
 * 结果超过 `maxHeight` 时按 `maxHeight` 裁剪。无 puppeteer / 截图失败一律返回 `null`。
 */
export async function renderEntryLongImagePng(
  ctx: unknown,
  view: PublicWikiView,
  options: { width?: number; maxHeight?: number; masked?: boolean; masker?: Masker } = {},
): Promise<Buffer | null> {
  const puppeteer = getPuppeteer(ctx);
  if (puppeteer === undefined) return null;

  const width = clampInt(options.width, DEFAULT_CARD_WIDTH, MIN_CARD_WIDTH, MAX_CARD_WIDTH);
  const maxHeight = clampInt(
    options.maxHeight,
    DEFAULT_LONG_IMAGE_MAX_HEIGHT,
    MIN_MAX_HEIGHT,
    MAX_LONG_IMAGE_MAX_HEIGHT,
  );
  const html = renderEntryLongImageHtml(view, { width, masked: options.masked, masker: options.masker });

  let page: ReadyPage | undefined;
  try {
    page = toPage(await puppeteer.page());
    if (page === undefined) return null;

    // puppeteer-core 要求 height 必填；长图先给一个中性视口，整页截图不受它限制。
    await page.setViewport?.({ width, height: 900, deviceScaleFactor: 2 });
    await page.setContent(html, { waitUntil: 'load' });

    const measured = Math.max(1, Math.round((await measureHeight(page)) ?? 900));
    if (measured <= maxHeight) {
      try {
        const whole = toBuffer(
          await page.screenshot({ type: 'png', fullPage: true, captureBeyondViewport: true } as ScreenshotOptions),
        );
        if (whole !== undefined) return whole;
      } catch {
        // 宿主不支持 `fullPage`：落到下面的视口 + clip 路径。
      }
    }

    const height = Math.min(maxHeight, measured);
    await page.setViewport?.({ width, height, deviceScaleFactor: 2 });
    const shot = await page.screenshot({
      type: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width, height },
    } as ScreenshotOptions);
    return toBuffer(shot) ?? null;
  } catch {
    return null;
  } finally {
    try {
      await page?.close?.();
    } catch {
      // 页面已被宿主回收，忽略。
    }
  }
}
