import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

/**
 * 订阅表投递群标签（`el-tag.is-closable`）的右键策略菜单契约。
 *
 * 策略真源在 `settings.json`，编辑入口是 Console 插件页订阅表里投递群标签的右键菜单：
 *   - 后缀：`cron·perDay/perWeek`，挂成 `.ptx-tag-policy`（pointer-events:none）；
 *   - 菜单：指针定位、两项折叠（投递时间 / 限量）、保存走 POST /api/policies；
 *   - 非本插件页：不接管右键、零请求。
 * 客户端产物里这一段用 `BEGIN/END TAG POLICY MENU` 标记，独立载入即可（只依赖注入的
 * document / window），因此这里给一个最小 DOM 桩，不用真的跑宿主 Vue。
 */
const CLIENT_SOURCE = fs.readFileSync(new URL('../client/dist/index.js', import.meta.url), 'utf8');
const BEGIN = '// BEGIN TAG POLICY MENU';
const END = '// END TAG POLICY MENU';

/* ---------------- 最小 DOM 桩 ---------------- */

/** 只覆盖本段代码真正用到的选择器：标签名、`.a.b` 复合类、`#id`、`[attr="v"]`。 */
function matchesOne(node, selector) {
  const sel = String(selector).trim();
  if (!sel) return false;
  const attr = /^\[([\w-]+)(?:=(["']?)(.*?)\2)?\]$/.exec(sel);
  if (attr) {
    const value = node.getAttribute(attr[1]);
    return attr[2] === undefined ? value != null : value === attr[3];
  }
  const tag = /^([a-zA-Z][\w-]*)/.exec(sel);
  if (tag && node.tagName !== tag[1].toUpperCase()) return false;
  for (const cls of [...sel.matchAll(/\.([\w-]+)/g)].map((m) => m[1])) {
    if (!node._classes.has(cls)) return false;
  }
  const id = /#([\w-]+)/.exec(sel);
  if (id && node.getAttribute('id') !== id[1]) return false;
  return true;
}

function matches(node, selector) {
  return String(selector)
    .split(',')
    .some((part) => matchesOne(node, part));
}

function walk(node, visit) {
  for (const child of node.children) {
    visit(child);
    walk(child, visit);
  }
}

class StubNode {
  constructor(tagName, ownerDocument) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.style = {};
    this.listeners = new Map();
    this._classes = new Set();
    this._text = '';
    this.value = '';
    this.disabled = false;
    this.classList = {
      add: (...names) => { for (const name of names) this._classes.add(name); },
      remove: (...names) => { for (const name of names) this._classes.delete(name); },
      contains: (name) => this._classes.has(name),
      toggle: (name, force) => {
        const on = force === undefined ? !this._classes.has(name) : !!force;
        if (on) this._classes.add(name);
        else this._classes.delete(name);
        return on;
      },
    };
  }

  get className() { return [...this._classes].join(' '); }
  set className(value) { this._classes = new Set(String(value).split(/\s+/).filter(Boolean)); }

  get id() { return this.getAttribute('id') || ''; }
  set id(value) { this.setAttribute('id', value); }

  setAttribute(name, value) { this.attributes.set(String(name), String(value)); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  removeAttribute(name) { this.attributes.delete(name); }

  appendChild(node) {
    node.parentNode = this;
    this.children.push(node);
    return node;
  }

  removeChild(node) {
    const at = this.children.indexOf(node);
    if (at >= 0) this.children.splice(at, 1);
    node.parentNode = null;
    return node;
  }

  insertBefore(node, reference) {
    const at = reference ? this.children.indexOf(reference) : -1;
    node.parentNode = this;
    if (at < 0) this.children.push(node);
    else this.children.splice(at, 0, node);
    return node;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  addEventListener(type, handler) {
    const list = this.listeners.get(type) || [];
    list.push(handler);
    this.listeners.set(type, list);
  }

  removeEventListener(type, handler) {
    const list = this.listeners.get(type) || [];
    const at = list.indexOf(handler);
    if (at >= 0) list.splice(at, 1);
  }

  /* DOM 语义：写 textContent 会清空子节点；读时文本节点在前、子节点文本在后。 */
  get textContent() {
    if (!this.children.length) return this._text;
    return this._text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    this._text = String(value == null ? '' : value);
    this.children = [];
  }

  getBoundingClientRect() {
    return { width: 260, height: 380, left: 0, top: 0 };
  }

  contains(node) {
    let cursor = node;
    while (cursor) {
      if (cursor === this) return true;
      cursor = cursor.parentNode;
    }
    return false;
  }

  closest(selector) {
    let cursor = this;
    while (cursor) {
      if (cursor instanceof StubNode && matches(cursor, selector)) return cursor;
      cursor = cursor.parentNode;
    }
    return null;
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }

  querySelectorAll(selector) {
    const out = [];
    walk(this, (node) => { if (matches(node, selector)) out.push(node); });
    return out;
  }

  dispatchEvent(event) {
    if (!event.target) event.target = this;
    let cursor = this;
    while (cursor && !event._stopped) {
      const list = cursor.listeners.get(event.type) || [];
      for (const handler of list.slice()) handler.call(cursor, event);
      cursor = cursor.parentNode;
    }
    if (!event._stopped) {
      const doc = this.ownerDocument;
      const list = doc.listeners.get(event.type) || [];
      for (const handler of list.slice()) handler.call(doc, event);
    }
    return !event.defaultPrevented;
  }
}

function createDom() {
  const document = {
    readyState: 'complete',
    listeners: new Map(),
    addEventListener(type, handler) {
      const list = this.listeners.get(type) || [];
      list.push(handler);
      this.listeners.set(type, list);
    },
    removeEventListener(type, handler) {
      const list = this.listeners.get(type) || [];
      const at = list.indexOf(handler);
      if (at >= 0) list.splice(at, 1);
    },
    createElement(tagName) { return new StubNode(tagName, document); },
    getElementById(id) {
      let found = null;
      walk(document.documentElement, (node) => {
        if (!found && node.getAttribute('id') === id) found = node;
      });
      return found;
    },
    querySelector(selector) { return document.documentElement.querySelector(selector); },
    querySelectorAll(selector) { return document.documentElement.querySelectorAll(selector); },
  };
  document.documentElement = new StubNode('html', document);
  document.head = new StubNode('head', document);
  document.body = new StubNode('body', document);
  document.documentElement.appendChild(document.head);
  document.documentElement.appendChild(document.body);

  const window = {
    innerWidth: 1280,
    innerHeight: 900,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  return { document, window };
}

/* ---------------- 产物载入 ---------------- */

function loadFactory() {
  const start = CLIENT_SOURCE.indexOf(BEGIN);
  const stop = CLIENT_SOURCE.indexOf(END, start);
  assert.ok(start >= 0 && stop > start, '客户端产物里缺 TAG POLICY MENU 标记');
  const body = CLIENT_SOURCE.slice(start + BEGIN.length, stop);
  return new Function(
    'window', 'document',
    `${body}\nreturn { createTagPolicyMenu, TAG_POLICY_STYLES, formatTagPolicy };`,
  );
}

function makeEvent(type, props) {
  return {
    type,
    target: null,
    defaultPrevented: false,
    _stopped: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this._stopped = true; },
    ...props,
  };
}

/** 造一行订阅表：第一列监听群号，第二列 el-select 里的投递群标签。 */
function buildSubscriptionTable(doc, rows) {
  const table = doc.createElement('table');
  const tbody = doc.createElement('tbody');
  table.appendChild(tbody);
  const built = [];
  for (const row of rows) {
    const tr = doc.createElement('tr');
    const sourceCell = doc.createElement('td');
    sourceCell.textContent = row.source;
    const targetCell = doc.createElement('td');
    const select = doc.createElement('div');
    select.className = 'el-select';
    const tag = doc.createElement('span');
    tag.className = 'el-tag el-tag--info el-tag--default el-tag--light is-closable';
    const content = doc.createElement('span');
    content.className = 'el-tag__content';
    content.textContent = row.target;
    const close = doc.createElement('span');
    close.className = 'el-tag__close';
    tag.appendChild(content);
    tag.appendChild(close);
    select.appendChild(tag);
    targetCell.appendChild(select);
    tr.appendChild(sourceCell);
    tr.appendChild(targetCell);
    tbody.appendChild(tr);
    built.push({ tr, tag, content, close });
  }
  doc.body.appendChild(table);
  return built;
}

function setup(options = {}) {
  const dom = createDom();
  const factory = loadFactory();
  const api = factory(dom.window, dom.document);
  const state = { own: options.own !== false };
  const calls = { reads: 0, writes: [] };
  const menu = api.createTagPolicyMenu({
    document: dom.document,
    window: dom.window,
    MutationObserver: options.MutationObserver || null,
    isOwnPage: () => state.own,
    read: () => {
      calls.reads += 1;
      return Promise.resolve({ policies: options.policies || [] });
    },
    write:
      options.write ||
      ((payload) => {
        calls.writes.push(payload);
        return Promise.resolve({ ok: true });
      }),
    scanDelay: 0,
  });
  return { ...dom, api, menu, calls, state };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/* ---------------- 用例 ---------------- */

test('TAG-01: 策略回显只落在有策略的标签上，文案为 cron·perDay/perWeek', async () => {
  const client = setup({
    policies: [
      { source: '111111', target: '甲群', cron: '0 22 * * *', perDay: 3, perWeek: 1 },
      { source: '222222', target: '乙群', cron: '', perDay: 0, perWeek: 2 },
    ],
  });
  const rows = buildSubscriptionTable(client.document, [
    { source: '111111', target: '甲群' },
    { source: '222222', target: '乙群' },
    { source: '333333', target: '丙群' },
  ]);

  client.menu.attach();
  await client.menu.refresh();

  const suffixes = rows.map((row) => row.tag.querySelector('.ptx-tag-policy'));
  assert.equal(suffixes.filter(Boolean).length, 2, '只有两条策略对应标签带后缀');
  assert.equal(suffixes[0].textContent, '0 22 * * *·3/1');
  assert.equal(suffixes[1].textContent, '0/2', 'cron 为空时省略该段，只留限量');
  assert.equal(suffixes[2], null, '没有策略的标签不得挂后缀');

  for (const row of rows) {
    assert.ok(row.tag.querySelector('.el-tag__close'), '关闭按钮必须原样保留');
    assert.equal(row.close.parentNode, row.tag, '后缀不得挪动关闭按钮的父节点');
  }
  const firstChildren = rows[0].tag.children;
  assert.ok(
    firstChildren.indexOf(rows[0].tag.querySelector('.ptx-tag-policy')) < firstChildren.indexOf(rows[0].close),
    '后缀插在关闭按钮之前，关闭按钮留在最右端',
  );
  assert.match(client.api.TAG_POLICY_STYLES, /\.ptx-tag-policy\s*\{[^}]*pointer-events:\s*none/,
    '后缀必须 pointer-events:none，否则会吃掉关闭按钮 / 下拉的点击');
  assert.equal(client.calls.reads, 1, '进入页面只读一次策略');
});

test('TAG-02: 右键在指针坐标弹菜单，菜单项正确，换标签时菜单跟随', async () => {
  const client = setup({
    policies: [{ source: '111111', target: '甲群', cron: '0 22 * * *', perDay: 3, perWeek: 1 }],
  });
  const rows = buildSubscriptionTable(client.document, [
    { source: '111111', target: '甲群' },
    { source: '222222', target: '乙群' },
  ]);
  client.menu.attach();
  await client.menu.refresh();

  rows[0].tag.dispatchEvent(makeEvent('contextmenu', { clientX: 320, clientY: 210 }));
  let menus = client.document.querySelectorAll('.ptx-policy-menu');
  assert.equal(menus.length, 1, '右键后只允许一个菜单');
  assert.equal(menus[0].style.left, '320px');
  assert.equal(menus[0].style.top, '210px');

  const toggles = menus[0].querySelectorAll('.ptx-policy-toggle').map((node) => node.textContent);
  assert.deepEqual(toggles, ['投递时间', '限量']);
  assert.ok(menus[0].querySelector('.ptx-policy-cron'), '投递时间下要有 cron 输入框');
  assert.equal(menus[0].querySelector('.ptx-policy-cron').getAttribute('placeholder'), '0 22 * * *');
  assert.ok(menus[0].querySelector('.ptx-policy-perday'), '限量下要有词条/日');
  assert.ok(menus[0].querySelector('.ptx-policy-perweek'), '限量下要有周报/周');
  assert.ok(menus[0].querySelector('.ptx-policy-save'));
  assert.ok(menus[0].querySelector('.ptx-policy-cancel'));
  assert.match(menus[0].querySelector('.ptx-policy-who').textContent, /111111 → 甲群/);

  /* 菜单的两种常规退场：Esc 与点击菜单外。 */
  client.document.body.dispatchEvent(makeEvent('keydown', { key: 'Escape' }));
  assert.equal(client.document.querySelectorAll('.ptx-policy-menu').length, 0, 'Esc 收起菜单');

  rows[1].tag.dispatchEvent(makeEvent('contextmenu', { clientX: 410, clientY: 300 }));
  client.document.body.dispatchEvent(makeEvent('mousedown'));
  assert.equal(client.document.querySelectorAll('.ptx-policy-menu').length, 0, '点菜单外收起菜单');

  rows[1].tag.dispatchEvent(makeEvent('contextmenu', { clientX: 410, clientY: 300 }));
  menus = client.document.querySelectorAll('.ptx-policy-menu');
  assert.equal(menus.length, 1, '换标签时必须先收起旧菜单');
  assert.equal(menus[0].style.left, '410px');
  assert.equal(menus[0].style.top, '300px');
  assert.match(menus[0].querySelector('.ptx-policy-who').textContent, /222222 → 乙群/);
  assert.equal(menus[0].querySelector('.ptx-policy-cron').value, '', '无策略的标签回显为空');
});

test('TAG-03: 保存只发一次 POST，body 带 source/target/新值，成功后后缀更新', async () => {
  const client = setup({
    policies: [{ source: '111111', target: '甲群', cron: '0 22 * * *', perDay: 3, perWeek: 1 }],
  });
  const [row] = buildSubscriptionTable(client.document, [{ source: '111111', target: '甲群' }]);
  client.menu.attach();
  await client.menu.refresh();

  row.tag.dispatchEvent(makeEvent('contextmenu', { clientX: 200, clientY: 160 }));
  const menu = client.document.querySelector('.ptx-policy-menu');
  menu.querySelector('.ptx-policy-cron').value = '0 9 * * 1';
  menu.querySelector('.ptx-policy-perday').value = '5';
  menu.querySelector('.ptx-policy-perweek').value = '2';

  const save = menu.querySelector('.ptx-policy-save');
  save.dispatchEvent(makeEvent('click'));
  save.dispatchEvent(makeEvent('click')); // 连点：回执前不得再发
  await flush();

  assert.equal(client.calls.writes.length, 1, '一次保存只能有一个 POST');
  assert.deepEqual(client.calls.writes[0], {
    source: '111111',
    target: '甲群',
    cron: '0 9 * * 1',
    perDay: 5,
    perWeek: 2,
  });
  assert.equal(row.tag.querySelector('.ptx-tag-policy').textContent, '0 9 * * 1·5/2');
  assert.equal(client.document.querySelectorAll('.ptx-policy-menu').length, 0, '保存成功后收起菜单');
});

test('TAG-04: 服务端 400 的原因显示在菜单里，后缀不变', async () => {
  const client = setup({
    policies: [{ source: '111111', target: '甲群', cron: '0 22 * * *', perDay: 3, perWeek: 1 }],
    write: (payload) => {
      client.calls.writes.push(payload);
      return Promise.reject(new Error('cron 非法：字段数必须是 5'));
    },
  });
  const [row] = buildSubscriptionTable(client.document, [{ source: '111111', target: '甲群' }]);
  client.menu.attach();
  await client.menu.refresh();

  row.tag.dispatchEvent(makeEvent('contextmenu', { clientX: 200, clientY: 160 }));
  const menu = client.document.querySelector('.ptx-policy-menu');
  menu.querySelector('.ptx-policy-cron').value = '0 22 *';
  menu.querySelector('.ptx-policy-save').dispatchEvent(makeEvent('click'));
  await flush();

  const menuAfter = client.document.querySelector('.ptx-policy-menu');
  assert.ok(menuAfter, '400 时菜单必须保持打开，用户才能改');
  const error = menuAfter.querySelector('.ptx-policy-error');
  assert.ok(error.classList.contains('is-visible'));
  assert.match(error.textContent, /cron 非法：字段数必须是 5/);
  assert.equal(row.tag.querySelector('.ptx-tag-policy').textContent, '0 22 * * *·3/1', '失败不得改写后缀');
  assert.equal(client.calls.writes.length, 1);
});

test('TAG-05: 非本插件页不接管右键，零请求', async () => {
  const client = setup({
    own: false,
    policies: [{ source: '111111', target: '甲群', cron: '0 22 * * *', perDay: 3, perWeek: 1 }],
  });
  const [row] = buildSubscriptionTable(client.document, [{ source: '111111', target: '甲群' }]);
  client.menu.attach();
  client.menu.syncOwn(false);
  await client.menu.refresh();

  row.tag.dispatchEvent(makeEvent('contextmenu', { clientX: 200, clientY: 160 }));

  assert.equal(client.document.querySelectorAll('.ptx-policy-menu').length, 0, '别的插件页不弹菜单');
  assert.equal(client.calls.reads, 0, '非本插件页连策略都不读');
  assert.equal(client.calls.writes.length, 0);
  assert.equal(row.tag.querySelector('.ptx-tag-policy'), null, '非本插件页也不挂后缀');
});

test('TAG-07: 后挂载的订阅表由 MutationObserver 补绑，不用刷新页面', async () => {
  class FakeObserver {
    static last = null;
    constructor(callback) { this.callback = callback; this.observing = false; FakeObserver.last = this; }
    observe(target) { this.observing = true; this.target = target; }
    disconnect() { this.observing = false; }
    fire() { this.callback([]); }
  }

  const client = setup({
    MutationObserver: FakeObserver,
    policies: [{ source: '111111', target: '甲群', cron: '0 22 * * *', perDay: 3, perWeek: 1 }],
  });
  client.menu.attach();
  client.menu.syncOwn(true);
  await flush();

  const observer = FakeObserver.last;
  assert.ok(observer && observer.observing, 'attach 必须监听宿主主区域');
  assert.equal(client.document.querySelectorAll('.el-tag.is-closable').length, 0);

  const [row] = buildSubscriptionTable(client.document, [{ source: '111111', target: '甲群' }]);
  observer.fire();
  await flush();

  assert.equal(row.tag.getAttribute('data-ptx-policy-tag'), '1', '新标签要打上已绑标记');
  assert.equal(row.tag.querySelector('.ptx-tag-policy').textContent, '0 22 * * *·3/1');

  client.menu.destroy();
  assert.equal(observer.observing, false, 'destroy 要断掉宿主观察');
  assert.equal(row.tag.querySelector('.ptx-tag-policy'), null, 'destroy 要摘掉自己塞的后缀');
});

test('TAG-08: 策略还没读回来时保存先补读，不拿默认值覆盖服务端', async () => {
  const client = setup({
    policies: [{ source: '111111', target: '甲群', cron: '0 22 * * *', perDay: 3, perWeek: 1 }],
  });
  const [row] = buildSubscriptionTable(client.document, [{ source: '111111', target: '甲群' }]);
  /* 只挂菜单，不做 refresh：模拟策略读取失败 / 迟到。 */
  client.menu.attach();
  row.tag.dispatchEvent(makeEvent('contextmenu', { clientX: 200, clientY: 160 }));

  const menu = client.document.querySelector('.ptx-policy-menu');
  menu.querySelector('.ptx-policy-cron').value = '0 9 * * 1';
  menu.querySelector('.ptx-policy-save').dispatchEvent(makeEvent('click'));
  await flush();

  assert.equal(client.calls.writes.length, 0, '策略未读回时不得发出 POST');
  assert.equal(client.calls.reads, 1, '拦下后要补读一次');
  assert.match(menu.querySelector('.ptx-policy-error').textContent, /尚未读取完成/);
  assert.equal(row.tag.querySelector('.ptx-tag-policy').textContent, '0 22 * * *·3/1', '读回后后缀照常出现');
});

test('TAG-09: 通配来源行（*）只提示不可配置，没有保存入口', async () => {
  const client = setup({
    policies: [{ source: '*', target: '甲群', cron: '0 22 * * *', perDay: 3, perWeek: 1 }],
  });
  const [row] = buildSubscriptionTable(client.document, [{ source: '*', target: '甲群' }]);
  client.menu.attach();
  await client.menu.refresh();

  row.tag.dispatchEvent(makeEvent('contextmenu', { clientX: 200, clientY: 160 }));
  const menu = client.document.querySelector('.ptx-policy-menu');
  assert.ok(menu, '通配行也要给反馈，不能静默');
  assert.match(menu.querySelector('.ptx-policy-blocked').textContent, /通配来源（\*）/);
  assert.equal(menu.querySelector('.ptx-policy-save'), null, '通配行不给保存入口');
  assert.equal(menu.querySelector('.ptx-policy-cron'), null, '通配行也不给编辑框');

  menu.querySelector('.ptx-policy-cancel').dispatchEvent(makeEvent('click'));
  assert.equal(client.document.querySelectorAll('.ptx-policy-menu').length, 0);
  assert.equal(client.calls.writes.length, 0);
});

test('TAG-10: 表里带平台前缀时与后端去前缀的键等价', async () => {
  const client = setup({
    policies: [{ source: '444444', target: '甲群', cron: '0 9 * * 1', perDay: 0, perWeek: 0 }],
  });
  const [row] = buildSubscriptionTable(client.document, [{ source: 'onebot:444444', target: '甲群' }]);
  client.menu.attach();
  await client.menu.refresh();

  assert.equal(row.tag.querySelector('.ptx-tag-policy').textContent, '0 9 * * 1');
});

test('TAG-06: 入口装上菜单，路由归属变化时同步（本页才读策略）', () => {
  const apply = /export default function applyPatchouliWikiReader[\s\S]*$/m.exec(CLIENT_SOURCE);
  assert.ok(apply, '找不到 Console 入口');
  assert.match(apply[0], /tagPolicyMenu = createTagPolicyMenu\(/);
  assert.match(apply[0], /\/api\/policies/);
  assert.match(apply[0], /tagPolicyMenu\.attach\(\)/, 'boot 里要挂上（不依赖浮窗打开）');

  const route = /function checkRoute\(\)[\s\S]*?\n\}/.exec(CLIENT_SOURCE);
  assert.ok(route, '找不到 checkRoute');
  assert.match(route[0], /tagPolicyMenu\.syncOwn\(state\.own\)/);
  assert.match(route[0], /tagPolicyMenu\.syncOwn\(false\)/, '离开插件页要收起菜单');
});
