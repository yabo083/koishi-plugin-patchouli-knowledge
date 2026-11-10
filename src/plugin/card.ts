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
const DEFAULT_LONG_IMAGE_QUALITY = 90;
const DEFAULT_LONG_IMAGE_MAX_HEIGHT = 20_000;
const MAX_LONG_IMAGE_MAX_HEIGHT = 40_000;

const STATUS_LABELS: Record<string, string> = {
  verified: '已确证',
  tentative: '待考',
  open: '存疑',
};

interface ScreenshotOptions {
  type?: 'jpeg' | 'png';
  quality?: number;
  fullPage?: boolean;
  captureBeyondViewport?: boolean;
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
 * 观点碰撞矩阵 → 原句引证 → 页脚品牌与词条 id。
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

  const names = collectKnownNames(source);
  const rich = (text: string): string => chipify(escapeHtml(text), names);
  const paragraphs = (text: string): string =>
    text
      .split(/\n{2,}/u)
      .map((item) => item.trim())
      .filter((item) => item !== '')
      .map((item) => `<p>${rich(item)}</p>`)
      .join('');

  const tags = source.tags
    .filter((tag) => tag.trim() !== '')
    .map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`)
    .join('');

  const narrative = typeof source.narrative === 'string' ? source.narrative.trim() : '';
  const bullets = (items: readonly string[], kind: 'keep' | 'split'): string =>
    items.length === 0
      ? ''
      : `<ul class="bullets ${kind}">${items.map((item) => `<li>${rich(item)}</li>`).join('')}</ul>`;

  const debates = (source.debate ?? [])
    .map((point) => {
      const side = (label: string, list: readonly string[] | undefined, tone: 'pro' | 'con'): string => {
        const items = (list ?? []).filter((name) => name.trim() !== '');
        if (items.length === 0) return '';
        return (
          `<div class="side"><span class="side-label ${tone}">${label}</span>` +
          `<span class="side-names">${items.map((name) => chip(name)).join('')}</span></div>`
        );
      };
      const args = (point.arguments ?? []).filter((item) => item.trim() !== '');
      const counters = (point.counterArguments ?? []).filter((item) => item.trim() !== '');
      return (
        `<article class="view">` +
        `<h3>${rich(point.viewpoint)}</h3>` +
        side('支持', point.proponents, 'pro') +
        side('质疑', point.opponents, 'con') +
        (args.length === 0
          ? ''
          : `<div class="arg-group"><span class="arg-label">论据</span><ul>${args.map((item) => `<li>${rich(item)}</li>`).join('')}</ul></div>`) +
        (counters.length === 0
          ? ''
          : `<div class="arg-group counter"><span class="arg-label">反驳</span><ul>${counters.map((item) => `<li>${rich(item)}</li>`).join('')}</ul></div>`) +
        `</article>`
      );
    })
    .join('');

  const quotes = source.quotes
    .filter((quote) => quote.text.trim() !== '')
    .map(
      (quote) =>
        `<figure class="quote"><blockquote>${rich(quote.text)}</blockquote>` +
        `<figcaption>${chip(quote.speaker)}</figcaption></figure>`,
    )
    .join('');

  const timeline = (source.timeline ?? [])
    .filter((item) => item.title.trim() !== '' || item.summary.trim() !== '')
    .map((item) => {
      const contribution = (item.contribution ?? '').trim();
      return (
        `<li class="tl-item"><span class="tl-date">${escapeHtml(item.date)}</span>` +
        `<p class="tl-title">${rich(item.title)}</p>` +
        (item.summary.trim() === '' ? '' : `<p class="tl-note">${rich(item.summary.trim())}</p>`) +
        (contribution === '' ? '' : `<p class="tl-note tl-contrib">${rich(contribution)}</p>`) +
        `</li>`
      );
    })
    .join('');

  const glossary = (source.glossary ?? [])
    .filter((item) => item.term.trim() !== '')
    .map(
      (item) =>
        `<div class="gl-row"><dt>${rich(item.term)}</dt><dd>${rich(item.note)}</dd></div>`,
    )
    .join('');

  let index = 0;
  const section = (title: string, body: string, className = ''): string => {
    if (body === '') return '';
    index += 1;
    const number = String(index).padStart(2, '0');
    return (
      `<section class="sec glass ${className}">` +
      `<header class="sec-head"><span class="sec-no">${number}</span><h2>${title}</h2><span class="sec-line"></span></header>` +
      `${body}</section>`
    );
  };

  const status = statusLabel(source.status);

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(source.title)}</title>
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
html{background:#05080c}
body{
  position:relative;min-height:100%;padding:44px 0 56px;
  font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei UI","Microsoft YaHei","Noto Sans SC",system-ui,-apple-system,"Segoe UI",sans-serif;
  color:#eef4f1;-webkit-font-smoothing:antialiased;
  background-color:#05080c;
  background-image:
    radial-gradient(680px 480px at 4% 18%,rgba(24,163,124,.24),transparent 68%),
    radial-gradient(600px 520px at 106% 52%,rgba(86,110,238,.19),transparent 68%),
    radial-gradient(700px 540px at 32% 86%,rgba(206,150,86,.12),transparent 70%);
  background-size:100% 1320px;
  background-repeat:repeat-y;
}
body::before{
  content:"";position:absolute;inset:0;pointer-events:none;opacity:.5;
  background-image:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='140' height='140'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.012' numOctaves='2' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='140' height='140' filter='url(%23n)' opacity='.09'/%3E%3C/svg%3E");
}
.sheet{position:relative;width:${width}px;margin:0 auto;padding:0 40px}
.glass{
  position:relative;isolation:isolate;border-radius:24px;
  background:linear-gradient(158deg,rgba(255,255,255,.125),rgba(255,255,255,.045) 54%,rgba(255,255,255,.062));
  border:1px solid rgba(255,255,255,.12);
  border-top-color:rgba(255,255,255,.24);
  border-left-color:rgba(255,255,255,.16);
  box-shadow:
    inset 0 1px 0 rgba(255,255,255,.24),
    inset 0 -1px 0 rgba(0,0,0,.28),
    0 22px 48px rgba(0,0,0,.38);
  backdrop-filter:blur(26px) saturate(1.45);
}
.glass::before{
  content:"";position:absolute;inset:0;border-radius:inherit;pointer-events:none;
  background:linear-gradient(118deg,rgba(255,255,255,.10) 0%,rgba(255,255,255,.02) 26%,transparent 46%,transparent 78%,rgba(255,255,255,.035) 100%);
  mix-blend-mode:screen;
}
.head{padding:30px 30px 26px;overflow:hidden}
.head::after{
  content:"";position:absolute;inset:-40% -30% auto auto;width:320px;height:320px;border-radius:50%;
  background:radial-gradient(circle,rgba(61,220,154,.20),transparent 68%);pointer-events:none;
}
.eyebrow{font-size:10.5px;letter-spacing:.24em;text-transform:uppercase;color:rgba(202,226,216,.66);font-weight:600}
h1{margin-top:14px;font-size:29px;line-height:1.32;font-weight:700;letter-spacing:-.2px;color:#f6fbf8}
.meta{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:16px}
.badge{
  display:inline-flex;align-items:center;height:24px;padding:0 10px;border-radius:999px;
  font-size:11px;font-weight:600;letter-spacing:.04em;
  background:rgba(45,212,148,.16);color:#8cf0c2;border:1px solid rgba(72,226,164,.32);
}
.badge[data-status="tentative"]{background:rgba(226,170,72,.16);color:#f3cd8a;border-color:rgba(236,186,96,.32)}
.badge[data-status="open"]{background:rgba(110,124,244,.16);color:#b8c3ff;border-color:rgba(126,140,250,.32)}
.date{font-size:12px;color:rgba(214,230,222,.62);letter-spacing:.04em;font-variant-numeric:tabular-nums}
.tags{display:flex;flex-wrap:wrap;gap:7px;margin-top:14px}
.tag{
  padding:3px 10px;border-radius:999px;font-size:11.5px;letter-spacing:.02em;
  color:rgba(226,240,233,.78);background:rgba(255,255,255,.055);border:1px solid rgba(255,255,255,.10);
}
.sec{margin-top:20px;padding:26px 28px 24px}
.sec-head{display:flex;align-items:center;gap:10px;margin-bottom:14px}
.sec-no{font:600 10.5px/1 ui-monospace,"Cascadia Mono",monospace;color:rgba(120,214,178,.85);letter-spacing:.1em}
.sec h2{font-size:12.5px;font-weight:650;letter-spacing:.14em;color:rgba(232,246,239,.9)}
.sec-line{flex:1;height:1px;background:linear-gradient(90deg,rgba(255,255,255,.16),rgba(255,255,255,0))}
p{font-size:14px;line-height:1.92;color:rgba(238,246,242,.9);letter-spacing:.005em}
p+p{margin-top:12px}
.bullets{list-style:none;display:flex;flex-direction:column;gap:9px}
.bullets li{position:relative;padding-left:18px;font-size:13.5px;line-height:1.8;color:rgba(238,246,242,.88)}
.bullets li::before{content:"";position:absolute;left:2px;top:.72em;width:6px;height:6px;border-radius:50%}
.bullets.keep li::before{background:rgba(61,220,154,.9);box-shadow:0 0 10px rgba(61,220,154,.55)}
.bullets.split li::before{background:rgba(240,176,92,.92);box-shadow:0 0 10px rgba(240,176,92,.5)}
.view+.view{margin-top:18px;padding-top:18px;border-top:1px solid rgba(255,255,255,.09)}
.view h3{font-size:15.5px;line-height:1.55;font-weight:650;color:#f4faf7}
.side{display:flex;align-items:center;gap:9px;flex-wrap:wrap;margin-top:10px}
.side-label{font-size:10.5px;letter-spacing:.14em;font-weight:600;color:rgba(200,222,212,.55)}
.side-label.pro{color:rgba(120,226,178,.8)}
.side-label.con{color:rgba(240,190,120,.8)}
.side-names{display:flex;flex-wrap:wrap;gap:5px}
.arg-group{margin-top:11px;padding-left:12px;border-left:1px solid rgba(61,220,154,.28)}
.arg-group.counter{border-left-color:rgba(240,176,92,.3)}
.arg-label{display:block;font-size:10.5px;letter-spacing:.14em;font-weight:600;color:rgba(200,222,212,.5);margin-bottom:5px}
.arg-group ul{list-style:none;display:flex;flex-direction:column;gap:5px}
.arg-group li{font-size:13px;line-height:1.78;color:rgba(233,242,237,.84)}
.quote{position:relative;padding:16px 18px 14px;border-radius:16px;background:linear-gradient(158deg,rgba(255,255,255,.07),rgba(255,255,255,.028));border:1px solid rgba(255,255,255,.10);box-shadow:inset 0 1px 0 rgba(255,255,255,.14)}
.quote+.quote{margin-top:10px}
.quote::before{content:"\\201C";position:absolute;top:-2px;right:14px;font-size:40px;line-height:1;color:rgba(61,220,154,.22);font-family:Georgia,serif}
.quote blockquote{font-size:14px;line-height:1.85;color:rgba(241,248,244,.92)}
.quote figcaption{margin-top:9px;display:flex;justify-content:flex-end}
.tl{list-style:none;position:relative;padding-left:20px}
.tl::before{content:"";position:absolute;left:4px;top:6px;bottom:10px;width:1px;background:linear-gradient(180deg,rgba(61,220,154,.42),rgba(61,220,154,.06))}
.tl-item{position:relative;padding-bottom:16px}
.tl-item:last-child{padding-bottom:0}
.tl-item::before{content:"";position:absolute;left:-19px;top:6px;width:7px;height:7px;border-radius:50%;background:rgba(61,220,154,.85);box-shadow:0 0 0 3px rgba(61,220,154,.14)}
.tl-date{font:600 10.5px/1 ui-monospace,"Cascadia Mono",monospace;letter-spacing:.08em;color:rgba(120,214,178,.8)}
.tl-title{margin-top:6px;font-size:14px;line-height:1.7;font-weight:600;color:rgba(242,250,246,.92)}
.tl-note{margin-top:4px;font-size:12.8px;line-height:1.75;color:rgba(226,238,232,.62)}
.tl-contrib{color:rgba(226,238,232,.74)}
.gl{display:flex;flex-direction:column;gap:10px}
.gl-row dt{font-size:13px;font-weight:600;color:rgba(150,232,198,.92)}
.gl-row dd{margin-top:3px;font-size:12.8px;line-height:1.75;color:rgba(226,238,232,.66)}
.foot{display:flex;align-items:center;justify-content:space-between;gap:16px;margin-top:24px;padding:0 6px;
  font:500 10.5px/1 ui-monospace,"Cascadia Mono",monospace;letter-spacing:.16em;color:rgba(196,220,209,.42)}
.nm{
  display:inline-block;margin:0 .1em;padding:.05em .42em .1em;border-radius:.42em;
  font-weight:600;font-size:.94em;line-height:1.45;white-space:nowrap;
  background:var(--nm-bg);color:var(--nm-fg);border:1px solid var(--nm-bd);
}
</style>
</head>
<body>
<main class="sheet">
<section class="glass head">
<p class="eyebrow">不动的大图书馆 · 词条</p>
<h1>${rich(source.title)}</h1>
<div class="meta"><span class="badge" data-status="${escapeHtml(source.status)}">${escapeHtml(status)}</span><span class="date">${escapeHtml(source.date)}</span></div>
${tags === '' ? '' : `<div class="tags">${tags}</div>`}
</section>
${section('摘要', source.summary.trim() === '' ? '' : `<p>${rich(source.summary.trim())}</p>`)}
${section('主题综述', narrative === '' ? '' : paragraphs(narrative))}
${section('时间轴', timeline === '' ? '' : `<ul class="tl">${timeline}</ul>`, 'timeline')}
${section('共识', bullets(source.consensus, 'keep'))}
${section('分歧', bullets(source.divergence, 'split'))}
${section('观点碰撞', debates)}
${section('名词注', glossary === '' ? '' : `<dl class="gl">${glossary}</dl>`)}
${section('原句引证', quotes)}
<footer class="foot"><span>patchouli-knowledge</span><span>${escapeHtml(source.id)}</span></footer>
</main>
</body>
</html>`;
}

/** FNV-1a 32 位散列：名字 → 稳定色相（同一名字在任何词条里同色）。 */
function nameHue(name: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < name.length; index += 1) {
    hash ^= name.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return (hash >>> 0) % 360;
}

/** 名字 chip：同名同色，色相散列后用固定饱和度/明度保证正文可读。 */
function chip(name: string): string {
  const hue = nameHue(name);
  const style =
    `--nm-bg:hsl(${hue} 72% 62% / .17);` +
    `--nm-bd:hsl(${hue} 80% 70% / .34);` +
    `--nm-fg:hsl(${hue} 88% 87%)`;
  return `<span class="nm" style="${style}">${escapeHtml(name)}</span>`;
}

/** 视图可能附带但契约未声明的人名字段（`maskPublicView` 同款做法）。 */
interface ViewNameExtras {
  participants?: string[];
}

/** 收集一篇视图里出现的全部人名（发言人 / 支持者 / 质疑者 / 引证署名）。 */
function collectKnownNames(view: PublicWikiView): string[] {
  const names = new Set<string>();
  for (const name of (view as PublicWikiView & ViewNameExtras).participants ?? []) names.add(name.trim());
  for (const quote of view.quotes) names.add(quote.speaker.trim());
  for (const point of view.debate ?? []) {
    for (const name of point.proponents ?? []) names.add(name.trim());
    for (const name of point.opponents ?? []) names.add(name.trim());
  }
  return [...names].filter((name) => name.length >= 2).sort((left, right) => right.length - left.length);
}

/**
 * 把正文里裸写的人名包成 chip（长者优先，避免短名先命中把长名切碎）。
 *
 * 输入必须是**已转义**的 HTML 片段；只用于我们自己生成的文本节点，
 * 绝不作用于属性或标签结构。
 */
function chipify(html: string, names: readonly string[]): string {
  if (names.length === 0 || html === '') return html;
  let output = html;
  for (const name of names) {
    const escaped = escapeHtml(name);
    if (!output.includes(escaped)) continue;
    output = output.split(escaped).join(chip(name));
  }
  return output;
}

export interface LongImageOptions {
  width?: number;
  maxHeight?: number;
  masked?: boolean;
  masker?: Masker;
  /** JPEG 质量（仅 `renderEntryLongImageJpeg` 使用），默认 90。 */
  quality?: number;
}

/**
 * 截长图（PNG / JPEG 共用一套几何逻辑）。
 *
 * 优先 `fullPage` 整页截；宿主不支持时按实测高度设视口 + `clip`；
 * 超过 `maxHeight` 时按上限裁剪。任何路径都关页，失败返回 `null`。
 */
async function captureLongImage(
  ctx: unknown,
  view: PublicWikiView,
  options: LongImageOptions,
  type: 'png' | 'jpeg',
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
  const quality = clampInt(options.quality, DEFAULT_LONG_IMAGE_QUALITY, 40, 100);
  const html = renderEntryLongImageHtml(view, { width, masked: options.masked, masker: options.masker });
  const encode = (): Partial<ScreenshotOptions> => (type === 'jpeg' ? { type, quality } : { type });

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
          await page.screenshot({ ...encode(), fullPage: true, captureBeyondViewport: true } as ScreenshotOptions),
        );
        if (whole !== undefined) return whole;
      } catch {
        // 宿主不支持 `fullPage`：落到下面的视口 + clip 路径。
      }
    }

    const height = Math.min(maxHeight, measured);
    await page.setViewport?.({ width, height, deviceScaleFactor: 2 });
    const shot = await page.screenshot({
      ...encode(),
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

/** 长图 PNG；宿主无 puppeteer 或截图失败时返回 `null`。 */
export async function renderEntryLongImagePng(
  ctx: unknown,
  view: PublicWikiView,
  options: LongImageOptions = {},
): Promise<Buffer | null> {
  return captureLongImage(ctx, view, options, 'png');
}

/**
 * 长图 JPEG（默认 q90）。
 *
 * 为什么需要它：玻璃 + 环境光是一整片低对比渐变，PNG 在这种画面上几乎不压缩
 * （实测 1440×5130 达 2.8 MB），JPEG 同画质约 1/4 体积，适合发群。
 */
export async function renderEntryLongImageJpeg(
  ctx: unknown,
  view: PublicWikiView,
  options: LongImageOptions = {},
): Promise<Buffer | null> {
  return captureLongImage(ctx, view, options, 'jpeg');
}
