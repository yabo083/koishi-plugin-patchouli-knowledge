import test from 'node:test';
import assert from 'node:assert/strict';

import { renderEntryCardPng, renderEntryLongImageHtml, renderEntryLongImagePng } from '../lib/plugin/card.js';
import { createMasker, maskPublicView } from '../lib/wiki/mask.js';

function makeView(overrides = {}) {
  return {
    id: '2026-11-10-long',
    title: '长图渲染与脱敏',
    date: '2026-11-10',
    status: 'verified',
    tags: ['管线', '脱敏'],
    summary: '一句话摘要。',
    background: '',
    consensus: ['共识一', '共识二'],
    divergence: ['分歧一'],
    quotes: [{ speaker: '张三', text: '原句。' }],
    sources: ['raw/sessions/2026-11-10-long.json'],
    ...overrides,
  };
}

function createFakePage({ height = 6400, shot = Buffer.from('png-bytes'), failFullPage = false } = {}) {
  const calls = { viewport: [], screenshot: [], closeCount: 0, html: '' };
  return {
    calls,
    handle: {
      setViewport: async (options) => {
        calls.viewport.push(options);
      },
      setContent: async (html) => {
        calls.html = html;
      },
      evaluate: async () => height,
      screenshot: async (options) => {
        calls.screenshot.push(options);
        if (options.fullPage && failFullPage) throw new Error('宿主不支持 fullPage');
        return shot;
      },
      close: async () => {
        calls.closeCount += 1;
      },
    },
  };
}

test('LONGIMAGE-01: 长图 HTML 自包含，含标题、矩阵与词条 id，零脚本零外链', () => {
  const view = makeView({
    debate: [
      {
        viewpoint: '是否收录',
        proponents: ['李四'],
        opponents: ['王五'],
        arguments: ['论据一'],
        counterArguments: ['反驳一'],
      },
    ],
  });
  const html = renderEntryLongImageHtml(view);

  assert.ok(html.includes('<title>长图渲染与脱敏</title>'));
  assert.ok(html.includes('<h1>长图渲染与脱敏</h1>'));
  assert.ok(html.includes('2026-11-10-long'));
  assert.ok(html.includes('patchouli-knowledge'));
  assert.equal((html.match(/<script/gu) ?? []).length, 0, '长图不得包含脚本');
  assert.equal((html.match(/https?:(?!\/\/www\.w3\.org\/2000\/svg)/gu) ?? []).length, 0, '长图不得引用外链（仅允许内联 SVG 命名空间）');
  assert.ok(!/@import|<link|src=/u.test(html), '不得引入外部字体 / 样式 / 图片');
  assert.ok(html.includes('width:720px'));
  // 五要素（立场 / 支持 / 质疑 / 论据 / 反驳）在窄宽下改为「争点块」而非五列表格。
  assert.ok(html.includes('class="view"'), '争点必须以独立区块呈现');
  assert.ok(html.includes('是否收录'), '争点立场必须出现');
  for (const label of ['支持', '质疑', '论据', '反驳']) {
    assert.ok(html.includes(`>${label}<`), `争点五要素缺 ${label}`);
  }
  assert.ok(html.includes('已确证'), '状态徽章走既有映射');
  assert.ok(html.includes('class="nm"'), '人名必须由 chip 组件包裹');
  assert.ok(html.includes('--nm-bg:hsl('), 'chip 必须带同名同色的色相变量');
});

test('LONGIMAGE-02: 真实昵称与号码不出现在长图，同一人多处别名一致', () => {
  const view = makeView({
    summary: '@张三 提出 QQ 123456789 的疑问。',
    quotes: [{ speaker: '张三', text: '我认为 987654321 这个群号才是关键。' }],
    debate: [
      {
        viewpoint: '是否该收录',
        proponents: ['张三'],
        opponents: ['李四'],
        arguments: ['论据一'],
        counterArguments: ['反驳一'],
      },
    ],
  });
  const html = renderEntryLongImageHtml(view);

  for (const secret of ['张三', '李四', '123456789', '987654321']) {
    assert.ok(!html.includes(secret), `${secret} 不得出现在长图里`);
  }
  const alias = createMasker().maskName('张三');
  assert.ok(html.includes(alias));
  assert.ok(html.includes(`>${alias}</span>`), '别名必须由 chip 包裹（正文提及与署名同步替换）');
  assert.ok(html.split(alias).length - 1 >= 3, '同一人在摘要、署名与争点支持列使用同一别名');
});

test('LONGIMAGE-03: 无 puppeteer 时返回 null 且不抛', async () => {
  await assert.doesNotReject(async () => {
    assert.equal(await renderEntryLongImagePng({}, makeView()), null);
  });
  assert.equal(await renderEntryLongImagePng(undefined, makeView()), null);
  assert.equal(await renderEntryLongImagePng({ puppeteer: {} }, makeView()), null);
  assert.equal(await renderEntryLongImagePng({ puppeteer: { page: async () => ({}) } }, makeView()), null);
});

test('LONGIMAGE-04: masked:false 时原始昵称可见', () => {
  const view = makeView({
    summary: '@张三 提出 QQ 123456789 的疑问。',
    quotes: [{ speaker: '张三', text: '原句。' }],
  });
  const html = renderEntryLongImageHtml(view, { masked: false });

  assert.ok(/@<span class="nm"[^>]*>张三<\/span>/u.test(html), '正文提及保持原文（@ + chip）');
  assert.ok(html.includes('123456789'));
  assert.ok(/<figcaption><span class="nm"[^>]*>张三<\/span><\/figcaption>/u.test(html), '署名仍由 chip 包裹');
});

test('LONGIMAGE-05: 优先 fullPage 截长图并关闭页面；超 maxHeight 或宿主不支持时走视口 + clip', async () => {
  const full = createFakePage({ height: 6400 });
  const png = await renderEntryLongImagePng({ puppeteer: { page: async () => full.handle } }, makeView());
  assert.equal(png?.toString(), 'png-bytes');
  assert.deepEqual(full.calls.viewport[0], { width: 720, height: 900, deviceScaleFactor: 2 });
  assert.equal(full.calls.screenshot.length, 1);
  assert.equal(full.calls.screenshot[0].fullPage, true);
  assert.ok(full.calls.html.includes('长图渲染与脱敏'));
  assert.equal(full.calls.closeCount, 1);

  const tall = createFakePage({ height: 30_000 });
  await renderEntryLongImagePng({ puppeteer: { page: async () => tall.handle } }, makeView());
  assert.equal(tall.calls.screenshot.length, 1);
  assert.equal(tall.calls.screenshot[0].fullPage, undefined);
  assert.deepEqual(tall.calls.screenshot[0].clip, { x: 0, y: 0, width: 720, height: 20_000 });
  assert.equal(tall.calls.closeCount, 1);

  const fallback = createFakePage({ height: 800, failFullPage: true });
  await renderEntryLongImagePng({ puppeteer: { page: async () => fallback.handle } }, makeView());
  assert.equal(fallback.calls.screenshot.length, 2);
  assert.deepEqual(fallback.calls.screenshot[1].clip, { x: 0, y: 0, width: 720, height: 800 });
  assert.deepEqual(fallback.calls.viewport[1], { width: 720, height: 800, deviceScaleFactor: 2 });
  assert.equal(fallback.calls.closeCount, 1);
});

test('LONGIMAGE-06: 长图失败回落短卡时，短卡只用同一份脱敏视图（绝不发原始视图）', async () => {
  const view = makeView({
    title: '张三的 123456789 观察',
    summary: '@张三 提出 QQ 123456789 的疑问。',
    quotes: [{ speaker: '张三', text: '原句。' }],
  });
  // 插件 `.card` 出图前唯一的一次脱敏：长图与短卡共用这一份视图。
  const masked = maskPublicView(view);

  // 长图失败（宿主截图整体抛错 → 返回 null），进入短卡降级路径。
  const brokenLong = {
    puppeteer: {
      page: async () => ({
        setViewport: async () => {},
        setContent: async () => {},
        evaluate: async () => 6400,
        screenshot: async () => {
          throw new Error('长图截图失败');
        },
        close: async () => {},
      }),
    },
  };
  assert.equal(await renderEntryLongImagePng(brokenLong, masked, { masked: false }), null);

  const cardPage = createFakePage({ height: 420, shot: Buffer.from('card-bytes') });
  const cardPng = await renderEntryCardPng(
    { puppeteer: { page: async () => cardPage.handle } },
    masked,
    { maxHeight: 3000 },
  );
  assert.ok(Buffer.isBuffer(cardPng), '长图失败后短卡必须能出图');
  for (const secret of ['张三', '123456789']) {
    assert.ok(!cardPage.calls.html.includes(secret), `短卡不得出现真实内容 ${secret}`);
  }

  // 控制组：短卡渲染器本身不脱敏（这正是原 bug 的根因），喂原始视图就会泄露。
  const leakPage = createFakePage({ height: 420, shot: Buffer.from('card-bytes') });
  await renderEntryCardPng({ puppeteer: { page: async () => leakPage.handle } }, view, { maxHeight: 3000 });
  assert.ok(leakPage.calls.html.includes('123456789'), '控制组必须泄露，否则本断言无意义');

  // 长图同样只拿这份脱敏视图（masked:false 避免二次映射）。
  const longHtml = renderEntryLongImageHtml(masked, { masked: false });
  assert.ok(!longHtml.includes('张三') && !longHtml.includes('123456789'));
  assert.ok(longHtml.includes(masked.title));
});
