/**
 * Patchouli Knowledge - 公开只读面（`/k`）
 *
 * 只读、只出 `PublicWikiView`：不带 `channelId` / `participants` / `userId` / `metadata`，
 * `status: 'superseded'` 的归并词条对外等同不存在；全库枚举入口一律不注册。
 *
 * 三条路由的**注册顺序**是契约：`api/entries/:id` 与 `card/:id` 必须先于裸 `/:id`，
 * 否则固定段会被当作词条 id 吞掉（`WEB-PUBLIC-01`）。
 *
 * 长图导出（Phase 8）与命令行、WebUI 共用 `src/plugin/card.ts` 的同一条管线：
 * 默认脱敏出图；宿主没有 puppeteer 时返回 503 + 纯文本说明，**绝不伪造图片**。
 */

import type { Context } from 'koishi';
import type { WikiEntryRecord } from '../wiki/storage';
import { escapeHtml, toPublicView, type PublicWikiView } from '../wiki/public-view';
import { renderEntryLongImagePng } from '../plugin/card';

/** 词条 id 的文件名安全形态（与 `wiki/public-view.ts` 的路由校验同源）。 */
const SAFE_ENTRY_ID = /^[A-Za-z0-9._-]{1,120}$/u;
/** 裸 `/:id` 必须让开的保留段：它们由更早注册的固定前缀路由承担。 */
const RESERVED_SEGMENTS: Readonly<Record<string, true>> = { api: true, card: true };
/** 公开前缀的默认挂载点。 */
const DEFAULT_PUBLIC_BASE = '/k';

type RouteHandler = (kCtx: KoishiKoaContext) => Promise<void> | void;

interface KoishiRouter {
  get(path: string, handler: RouteHandler): void;
}

interface KoishiKoaContext {
  params: Record<string, string | undefined>;
  query: Record<string, string | string[] | undefined>;
  status: number;
  body: unknown;
  type?: string;
  set?(name: string, value: string): void;
}

/** 公开路由的宿主依赖（测试用替身即按此形状注入）。 */
export interface PublicRouteDeps {
  /** 词条索引；只用到 `getEntry` 这一面。 */
  localStore: { getEntry(id: string): Promise<WikiEntryRecord | undefined> };
  /** 词条 Markdown 读取器；缺省时视图回退到记录元数据。 */
  readMarkdown?: (id: string) => Promise<string | undefined>;
  /** 宿主 puppeteer 服务（即 `ctx.puppeteer`）；缺省时 `/card/:id` 一律 503。 */
  puppeteer?: unknown;
  /** 公开前缀，默认 `/k`。 */
  basePath?: string;
  logger?: { warn?(message: string): void };
}

/** 读取路径参数（Koa Router 已解码，这里只做存在性收敛）。 */
function readParam(kCtx: KoishiKoaContext, name: string): string {
  const value = kCtx.params?.[name];
  return typeof value === 'string' ? value.trim() : '';
}

/** 纯文本回包：状态码 + 人话说明（绝不返回二进制占位图）。 */
function textResponse(kCtx: KoishiKoaContext, status: number, message: string): void {
  kCtx.status = status;
  kCtx.type = 'text/plain; charset=utf-8';
  kCtx.set?.('Content-Type', 'text/plain; charset=utf-8');
  kCtx.body = `${message}\n`;
}

/** PNG 回包：显式声明 `image/png`，避免宿主按二进制流猜成 `octet-stream`。 */
function pngResponse(kCtx: KoishiKoaContext, png: Buffer): void {
  kCtx.status = 200;
  kCtx.type = 'image/png';
  kCtx.set?.('Content-Type', 'image/png');
  kCtx.body = png;
}

/**
 * 取公开视图：不存在与 `superseded` 一律 `undefined`（对外不可区分）。
 *
 * Markdown 读取失败只降级为「仅元数据视图」，不影响路由可用性。
 */
async function loadView(deps: PublicRouteDeps, id: string): Promise<PublicWikiView | undefined> {
  let record: WikiEntryRecord | undefined;
  try {
    record = await deps.localStore.getEntry(id);
  } catch (err: unknown) {
    deps.logger?.warn?.(`[Patchouli] 公开面读取词条 ${id} 失败: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  }
  if (record === undefined || record.status === 'superseded') return undefined;

  let markdown: string | undefined;
  if (deps.readMarkdown !== undefined) {
    try {
      markdown = await deps.readMarkdown(id);
    } catch {
      markdown = undefined;
    }
  }
  return toPublicView(record, markdown);
}

/* ------------------------------------------------------------------ *
 * 阅读页 HTML（自包含：零脚本、零外链资源）
 * ------------------------------------------------------------------ */

function listBlock(items: readonly string[]): string {
  const usable = items.filter((item) => item.trim() !== '');
  if (usable.length === 0) return '';
  return `<ul class="list">${usable.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
}

function section(title: string, body: string): string {
  return body === '' ? '' : `<section class="sec"><h2>${title}</h2>${body}</section>`;
}

const STATUS_LABELS: Record<string, string> = {
  verified: '已确证',
  tentative: '待考',
  open: '存疑',
};

function statusLabel(status: string): string {
  return STATUS_LABELS[status.trim().toLowerCase()] ?? status;
}

function renderTimeline(view: PublicWikiView): string {
  const timeline = view.timeline ?? [];
  if (timeline.length === 0) return '';
  return `<ol class="timeline">${timeline
    .map(
      (item) =>
        `<li><time>${escapeHtml(item.date)}</time><b>${escapeHtml(item.title)}</b>` +
        `${item.summary === '' ? '' : `<p>${escapeHtml(item.summary)}</p>`}</li>`,
    )
    .join('')}</ol>`;
}

function renderDebate(view: PublicWikiView): string {
  const points = view.debate ?? [];
  if (points.length === 0) return '';
  const cell = (items: readonly string[]): string =>
    items.length === 0
      ? '<span class="dash">—</span>'
      : `<ul class="args">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
  const rows = points
    .map(
      (point) =>
        `<tr><td class="viewpoint">${escapeHtml(point.viewpoint)}</td>` +
        `<td>${cell(point.proponents)}</td><td>${cell(point.opponents)}</td>` +
        `<td>${cell(point.arguments)}</td><td>${cell(point.counterArguments)}</td></tr>`,
    )
    .join('');
  return (
    '<table class="matrix">' +
    '<colgroup><col style="width:22%"><col style="width:15%"><col style="width:15%"><col style="width:24%"><col style="width:24%"></colgroup>' +
    '<thead><tr><th>立场</th><th>支持</th><th>质疑</th><th>论据</th><th>反驳</th></tr></thead>' +
    `<tbody>${rows}</tbody></table>`
  );
}

function renderQuotes(view: PublicWikiView): string {
  const quotes = view.quotes.filter((quote) => quote.text.trim() !== '');
  if (quotes.length === 0) return '';
  return quotes
    .map(
      (quote) =>
        `<figure class="quote"><blockquote>${escapeHtml(quote.text)}</blockquote>` +
        `<figcaption>${escapeHtml(quote.speaker)}</figcaption></figure>`,
    )
    .join('');
}

function renderGlossary(view: PublicWikiView): string {
  const glossary = view.glossary ?? [];
  if (glossary.length === 0) return '';
  return `<dl class="glossary">${glossary
    .map((item) => `<dt>${escapeHtml(item.term)}</dt><dd>${escapeHtml(item.note)}</dd>`)
    .join('')}</dl>`;
}

/**
 * 渲染公开阅读页。
 *
 * 版面与词条卡同源（暗色学术基调、发丝线分节），但纵向展开全文；
 * 页脚挂「导出长图」普通链接，零脚本、零外链。
 */
export function renderPublicEntryHtml(view: PublicWikiView, basePath = DEFAULT_PUBLIC_BASE): string {
  const base = basePath.replace(/\/+$/u, '');
  const id = escapeHtml(view.id);
  const tags = view.tags
    .filter((tag) => tag.trim() !== '')
    .map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`)
    .join('');
  const narrative = typeof view.narrative === 'string' ? view.narrative.trim() : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(view.title)} · 不动的大图书馆</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#0a120f;color:#dbe6df;font-family:system-ui,-apple-system,"Segoe UI","Noto Sans SC","PingFang SC",sans-serif;line-height:1.7;padding:40px 20px 64px}
.page{max-width:760px;margin:0 auto;background:#0e1714;border-top:2px solid #0fa36b;padding:44px 48px 34px}
.eyebrow{font-family:ui-monospace,"Cascadia Mono",monospace;font-size:9px;letter-spacing:.34em;text-transform:uppercase;color:#0fa36b}
h1{font-size:29px;line-height:1.34;font-weight:650;letter-spacing:.01em;margin:14px 0 16px;color:#f0f6f2}
.meta{display:flex;flex-wrap:wrap;align-items:center;gap:12px;padding-bottom:15px;border-bottom:1px solid #1e2d26;font-family:ui-monospace,"Cascadia Mono",monospace;font-size:10px;letter-spacing:.08em;color:#7e968b}
.badge{border:1px solid #0fa36b;border-radius:2px;padding:2px 8px;font-size:9px;letter-spacing:.16em;color:#3ddc9a}
.tags{display:flex;flex-wrap:wrap;gap:6px;margin-top:15px}
.tag{border:1px solid #24352d;border-radius:2px;padding:2px 8px;font-size:10px;letter-spacing:.06em;color:#8fa79b}
.sec{margin-top:24px;padding-top:24px;border-top:1px solid #1b2922}
.sec>h2{font-family:ui-monospace,"Cascadia Mono",monospace;font-size:9px;font-weight:500;letter-spacing:.28em;text-transform:uppercase;color:#0fa36b;margin-bottom:12px}
.sec>p{font-size:13.5px;line-height:1.9;color:#cad8d0;white-space:pre-line}
.list{list-style:none}
.list li{position:relative;padding-left:16px;margin-bottom:8px;font-size:13px;line-height:1.8;color:#cad8d0}
.list li:before{content:"";position:absolute;left:0;top:.66em;width:6px;height:1px;background:#0fa36b}
.timeline{list-style:none;border-left:1px solid #1e2d26;padding-left:16px}
.timeline li{margin-bottom:14px}
.timeline time{display:block;font-family:ui-monospace,monospace;font-size:9px;letter-spacing:.16em;color:#5aa4ae}
.timeline b{font-size:13px;color:#f0f6f2}
.timeline p{margin-top:3px;font-size:12.5px;color:#a8bbb2}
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
.glossary{display:grid;grid-template-columns:minmax(88px,max-content) 1fr;gap:6px 16px;font-size:12.5px}
.glossary dt{color:#f0f6f2;font-weight:600}
.glossary dd{color:#a8bbb2}
.foot{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px;margin-top:30px;padding-top:14px;border-top:1px solid #1e2d26;font-family:ui-monospace,monospace;font-size:9px;letter-spacing:.2em;color:#63796e}
.export{display:inline-block;border:1px solid #0fa36b;border-radius:2px;padding:5px 12px;color:#3ddc9a;text-decoration:none;letter-spacing:.14em}
.export:hover{border-color:#3ddc9a;color:#7ff0bd}
</style>
</head>
<body>
<main class="page">
<header>
<p class="eyebrow">不动的大图书馆 · 词条</p>
<h1>${escapeHtml(view.title)}</h1>
<div class="meta"><span class="badge">${escapeHtml(statusLabel(view.status))}</span><span>${escapeHtml(view.date)}</span></div>
${tags === '' ? '' : `<div class="tags">${tags}</div>`}
</header>
${section('摘要', `<p>${escapeHtml(view.summary)}</p>`)}
${section('主题综述', narrative === '' ? '' : `<p>${escapeHtml(narrative)}</p>`)}
${section('时间轴', renderTimeline(view))}
${section('共识', listBlock(view.consensus))}
${section('分歧', listBlock(view.divergence))}
${section('争点对照', renderDebate(view))}
${section('原句引证', renderQuotes(view))}
${section('名词注', renderGlossary(view))}
<footer class="foot">
<span>patchouli-knowledge · ${base}/${id}</span>
<a class="export" href="${base}/card/${encodeURIComponent(view.id)}" rel="alternate" type="image/png">导出长图</a>
</footer>
</main>
</body>
</html>`;
}

/* ------------------------------------------------------------------ *
 * 路由注册
 * ------------------------------------------------------------------ */

/**
 * 挂载公开只读面。
 *
 * 注册顺序（契约）：`api/entries/:id` → `card/:id` → 裸 `/:id`。
 * 宿主没有 Koa Router 时静默跳过（与 `registerWebUi` 同策略）。
 */
export function registerPublicRoutes(ctx: Context, deps: PublicRouteDeps): void {
  const rawCtx = ctx as unknown as { server?: KoishiRouter; router?: KoishiRouter } | undefined;
  if (!rawCtx || typeof rawCtx !== 'object') return;

  // 只在测试替身 / 旧宿主显式持有 `router` 自有属性时回退；直接读未注册属性会触发 Koishi 警告。
  const legacyRouter = Object.prototype.hasOwnProperty.call(rawCtx, 'router') ? rawCtx.router : undefined;
  const router = rawCtx.server ?? legacyRouter;
  if (router === undefined || typeof router.get !== 'function') return;

  const cleanBase = (deps.basePath ?? DEFAULT_PUBLIC_BASE).replace(/\/+$/u, '') || DEFAULT_PUBLIC_BASE;

  // 1. 词条 JSON（固定段优先于裸 `/:id`）
  router.get(`${cleanBase}/api/entries/:id`, async (kCtx) => {
    const id = readParam(kCtx, 'id');
    if (!SAFE_ENTRY_ID.test(id)) {
      textResponse(kCtx, 400, '词条 id 不合法：只允许字母、数字、点、下划线、连字符（1~120 字）。');
      return;
    }
    const view = await loadView(deps, id);
    if (view === undefined) {
      textResponse(kCtx, 404, '馆藏中没有这篇记载。');
      return;
    }
    kCtx.status = 200;
    kCtx.type = 'application/json; charset=utf-8';
    kCtx.set?.('Content-Type', 'application/json; charset=utf-8');
    kCtx.body = view;
  });

  // 2. 长图导出（PNG，默认脱敏；无 puppeteer 一律 503，绝不出占位图）
  router.get(`${cleanBase}/card/:id`, async (kCtx) => {
    const id = readParam(kCtx, 'id');
    if (!SAFE_ENTRY_ID.test(id)) {
      textResponse(kCtx, 400, '词条 id 不合法：只允许字母、数字、点、下划线、连字符（1~120 字）。');
      return;
    }
    const view = await loadView(deps, id);
    if (view === undefined) {
      textResponse(kCtx, 404, '馆藏中没有这篇记载。');
      return;
    }

    const masked = kCtx.query.masked !== 'false';
    let png: Buffer | null = null;
    try {
      png = await renderEntryLongImagePng({ puppeteer: deps.puppeteer }, view, { masked });
    } catch (err: unknown) {
      deps.logger?.warn?.(`[Patchouli] 长图渲染异常 ${id}: ${err instanceof Error ? err.message : String(err)}`);
      png = null;
    }
    if (png === null) {
      textResponse(kCtx, 503, '宿主未提供可用的 puppeteer 服务，暂时无法导出长图；请改用阅读页查看。');
      return;
    }
    pngResponse(kCtx, png);
  });

  // 3. 裸 `/:id` 阅读页（必须最后注册；保留段直接 404，绝不回落到 id 查询）
  router.get(`${cleanBase}/:id`, async (kCtx) => {
    const id = readParam(kCtx, 'id');
    if (RESERVED_SEGMENTS[id] === true || !SAFE_ENTRY_ID.test(id)) {
      textResponse(kCtx, 404, '页面不存在。');
      return;
    }
    const view = await loadView(deps, id);
    if (view === undefined) {
      textResponse(kCtx, 404, '馆藏中没有这篇记载。');
      return;
    }
    kCtx.status = 200;
    kCtx.type = 'text/html; charset=utf-8';
    kCtx.set?.('Content-Type', 'text/html; charset=utf-8');
    kCtx.body = renderPublicEntryHtml(view, cleanBase);
  });
}
