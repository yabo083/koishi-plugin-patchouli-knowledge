/**
 * 公开只读面（`/k`）路由契约测试：注册顺序、状态码与长图导出降级链。
 *
 * 路由以模拟 Router 注入（与 `tests/webui.test.mjs` 同一替身写法），
 * 不启动 Koishi、不启动真实 puppeteer。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { registerPublicRoutes, renderPublicEntryHtml } from '../lib/web/public.js';

const ENTRY_ID = '2026-11-10-card';
const SUPERSEDED_ID = '2026-11-10-superseded';

const RECORD = {
  id: ENTRY_ID,
  title: '长图导出接线',
  channelId: '854365377',
  date: '2026-11-10',
  status: 'verified',
  tags: ['导出', '长图'],
  summary: '一句话摘要。',
  participants: ['张三'],
  metadata: { messageCount: 20, participantCount: 5, peakRate: 12 },
  createdAt: 1,
  updatedAt: 2,
};

const MARKDOWN = [
  '# 长图导出接线',
  '',
  '## 摘要',
  '',
  '一句话摘要。',
  '',
  '## 共识',
  '',
  '- 共识一',
  '',
  '## 金句',
  '',
  '> **张三**：这句话来自群友。',
  '',
].join('\n');

function createRouter() {
  const order = [];
  const routes = new Map();
  return {
    order,
    routes,
    get(path, handler) {
      order.push(path);
      routes.set(`GET:${path}`, handler);
    },
  };
}

function createSystem() {
  return {
    localStore: {
      getEntry: async (id) => {
        if (id === ENTRY_ID) return RECORD;
        if (id === SUPERSEDED_ID) return { ...RECORD, id, status: 'superseded' };
        return undefined;
      },
    },
  };
}

function makeDeps(system, extra = {}) {
  return {
    localStore: system.localStore,
    readMarkdown: async () => MARKDOWN,
    basePath: '/k',
    ...extra,
  };
}

function makeKoaCtx(params, query = {}) {
  return {
    params,
    query,
    status: 200,
    body: null,
    type: undefined,
    headers: {},
    set(name, value) {
      this.headers[name] = value;
    },
  };
}

function createFakePage({ shot = Buffer.from('fake-png'), height = 1200 } = {}) {
  const calls = { html: '', screenshots: 0 };
  return {
    calls,
    handle: {
      setViewport: async () => {},
      setContent: async (html) => {
        calls.html = html;
      },
      evaluate: async () => height,
      screenshot: async () => {
        calls.screenshots += 1;
        return shot;
      },
      close: async () => {},
    },
  };
}

function mount(deps) {
  const router = createRouter();
  // 测试替身只持有 `router` 自有属性（与 webui.test.mjs 的 mockCtx 同形）。
  registerPublicRoutes({ router }, deps);
  return router;
}

test('PUBLIC-CARD-01: 固定段路由先于裸 /:id 注册', () => {
  const router = mount(makeDeps(createSystem()));

  assert.deepEqual(
    router.order,
    ['/k/api/entries/:id', '/k/card/:id', '/k/:id'],
    '必须按 api/entries → card → 裸 /:id 的顺序注册',
  );
  assert.ok(
    router.order.indexOf('/k/api/entries/:id') < router.order.indexOf('/k/:id'),
    'api/entries 必须先于 /:id 注册',
  );
  assert.ok(router.order.indexOf('/k/card/:id') < router.order.indexOf('/k/:id'), 'card 必须先于 /:id 注册');
});

test('PUBLIC-CARD-02: 非法 id 400、缺失与 superseded 404、保留段不回落', async () => {
  const router = mount(makeDeps(createSystem()));

  const bad = makeKoaCtx({ id: 'bad id/../etc' });
  await router.routes.get('GET:/k/api/entries/:id')(bad);
  assert.equal(bad.status, 400, '非法 id 必须 400');

  const missing = makeKoaCtx({ id: '2026-01-01-nope' });
  await router.routes.get('GET:/k/api/entries/:id')(missing);
  assert.equal(missing.status, 404, '不存在的 id 必须 404');

  const superseded = makeKoaCtx({ id: SUPERSEDED_ID });
  await router.routes.get('GET:/k/api/entries/:id')(superseded);
  assert.equal(superseded.status, 404, 'superseded 对外等同不存在');

  const ok = makeKoaCtx({ id: ENTRY_ID });
  await router.routes.get('GET:/k/api/entries/:id')(ok);
  assert.equal(ok.status, 200);
  assert.equal(ok.type, 'application/json; charset=utf-8');
  assert.equal(ok.body.id, ENTRY_ID);
  assert.equal('channelId' in ok.body, false, '公开视图不得携带群号');
  assert.equal('participants' in ok.body, false, '公开视图不得携带参与者名单');

  const reserved = makeKoaCtx({ id: 'api' });
  await router.routes.get('GET:/k/:id')(reserved);
  assert.equal(reserved.status, 404, '保留段 api 不得被当作词条 id 查询');

  const pageMissing = makeKoaCtx({ id: '2026-01-01-nope' });
  await router.routes.get('GET:/k/:id')(pageMissing);
  assert.equal(pageMissing.status, 404, '阅读页缺失词条必须 404');
});

test('PUBLIC-CARD-03: 无 puppeteer 时 /k/card/:id 返回 503 且响应体不是 PNG', async () => {
  const router = mount(makeDeps(createSystem()));
  const kCtx = makeKoaCtx({ id: ENTRY_ID });

  await router.routes.get('GET:/k/card/:id')(kCtx);

  assert.equal(kCtx.status, 503, '无 puppeteer 必须 503');
  assert.notEqual(kCtx.type, 'image/png', '绝不伪造图片内容类型');
  assert.equal(Buffer.isBuffer(kCtx.body), false, '响应体不得是二进制图片');
  assert.ok(String(kCtx.body).includes('puppeteer'), '必须以纯文本说明缺 puppeteer');

  const missing = makeKoaCtx({ id: '2026-01-01-nope' });
  await router.routes.get('GET:/k/card/:id')(missing);
  assert.equal(missing.status, 404, '不存在的词条不出图');

  const superseded = makeKoaCtx({ id: SUPERSEDED_ID });
  await router.routes.get('GET:/k/card/:id')(superseded);
  assert.equal(superseded.status, 404, 'superseded 不出图');
});

test('PUBLIC-CARD-04: 成功路径返回 image/png，且默认脱敏出图', async () => {
  const page = createFakePage();
  const router = mount(makeDeps(createSystem(), { puppeteer: { page: async () => page.handle } }));

  const kCtx = makeKoaCtx({ id: ENTRY_ID });
  await router.routes.get('GET:/k/card/:id')(kCtx);

  assert.equal(kCtx.status, 200);
  assert.equal(kCtx.type, 'image/png');
  assert.equal(kCtx.headers['Content-Type'], 'image/png');
  assert.ok(Buffer.isBuffer(kCtx.body), '响应体必须是 PNG Buffer');
  assert.equal(kCtx.body.toString(), 'fake-png');
  assert.equal(page.calls.screenshots, 1);
  assert.equal(page.calls.html.includes('张三'), false, '默认脱敏：图中不得出现原始昵称');

  const raw = createFakePage();
  const rawRouter = mount(makeDeps(createSystem(), { puppeteer: { page: async () => raw.handle } }));
  const rawCtx = makeKoaCtx({ id: ENTRY_ID }, { masked: 'false' });
  await rawRouter.routes.get('GET:/k/card/:id')(rawCtx);
  assert.equal(rawCtx.status, 200);
  assert.ok(raw.calls.html.includes('张三'), 'masked=false 才显示原始昵称（排障用途）');
});

test('PUBLIC-CARD-05: 阅读页含导出长图普通链接，零脚本零外链', () => {
  const html = renderPublicEntryHtml(
    {
      id: ENTRY_ID,
      title: '长图导出接线',
      date: '2026-11-10',
      status: 'verified',
      tags: ['导出'],
      summary: '一句话摘要。',
      background: '',
      consensus: ['共识一'],
      divergence: [],
      quotes: [{ speaker: '张三', text: '原话。' }],
      sources: ['raw/sessions/2026-11-10-card.json'],
    },
    '/k',
  );

  assert.ok(html.includes('href="/k/card/2026-11-10-card"'), '页脚必须挂导出长图链接');
  assert.ok(html.includes('导出长图'));
  assert.equal((html.match(/<script/gu) ?? []).length, 0, '阅读页不得包含脚本');
  assert.equal((html.match(/https?:/gu) ?? []).length, 0, '阅读页不得引用外链资源');
  assert.ok(html.includes('一句话摘要。'));
});
