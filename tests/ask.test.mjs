import test from 'node:test';
import assert from 'node:assert/strict';

import { AskService } from '../lib/plugin/ask.js';

function makeRecord(id, overrides = {}) {
  return {
    id,
    title: `词条 ${id}`,
    channelId: 'qq-group-1000',
    date: '2026-10-30',
    status: 'verified',
    tags: ['测试'],
    summary: `摘要 ${id}`,
    participants: ['馆员甲'],
    metadata: { messageCount: 3, participantCount: 1, durationMinutes: 2, peakRate: 1.5 },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

/** 关键词命中标题或摘要的假仓储。 */
function createStore(records) {
  const calls = [];
  return {
    calls,
    getEntry: async (id) => records.find((record) => record.id === id),
    searchEntries: async (keyword) => {
      calls.push(keyword);
      return records.filter((record) => `${record.title} ${record.summary}`.includes(keyword));
    },
  };
}

function createClock(start = 1_000_000) {
  const state = { t: start };
  return {
    now: () => state.t,
    advance(ms) {
      state.t += ms;
    },
  };
}

const CHANNEL = 'qq-group-1000';
const ASKER = 'user-42';

test('ASK-01: 检索不到 → miss，且不复述任何内容', async () => {
  const store = createStore([makeRecord('2026-10-30-a')]);
  const service = new AskService({ localStore: store }, { now: createClock().now, minIntervalMs: 0 });

  const outcome = await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '不存在的记载' });
  assert.equal(outcome.kind, 'miss');
  assert.equal(outcome.voiceLine, '馆里未曾记载过此事。');
  assert.deepEqual(store.calls, ['不存在的记载']);
});

test('ASK-02: 空查询与仓储异常都按未记载处理', async () => {
  const broken = {
    getEntry: async () => undefined,
    searchEntries: async () => {
      throw new Error('仓储损坏');
    },
  };
  const service = new AskService({ localStore: broken }, { now: createClock().now, minIntervalMs: 0 });

  assert.equal((await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '   ' })).kind, 'miss');
  assert.equal((await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '任意' })).kind, 'miss');
});

test('ASK-03: 单条命中 → hit（正文取 Markdown、口播含标题日期摘要）', async () => {
  const record = makeRecord('2026-10-30-only', { title: '唯一命中', summary: '记录摘要' });
  const store = createStore([record]);
  const engine = {
    readEntry: async (id) =>
      `# 唯一命中\n\nStatus: verified\nDate: 2026-10-30\n\n## 摘要\n\n来自 Markdown 的摘要\n`,
  };
  const service = new AskService({ localStore: store, wikiEngine: engine }, { now: createClock().now, minIntervalMs: 0 });

  const outcome = await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '唯一' });
  assert.equal(outcome.kind, 'hit');
  assert.equal(outcome.view.id, '2026-10-30-only');
  assert.equal(outcome.view.summary, '来自 Markdown 的摘要');
  const lines = outcome.voiceLine.split('\n');
  assert.ok(lines.length >= 2 && lines.length <= 3, '口播应为 1~3 行');
  assert.ok(lines[0].includes('唯一命中'));
  assert.ok(lines[0].includes('2026-10-30'));
  assert.ok(outcome.voiceLine.includes('来自 Markdown 的摘要'));
  assert.ok(!outcome.voiceLine.includes('qq-group-1000'));
});

test('ASK-04: 多条命中 → choices（最多 5 条），编号取件后清空选择态', async () => {
  const records = [
    makeRecord('2026-10-30-a', { title: '编目之争 A' }),
    makeRecord('2026-10-30-b', { title: '编目之争 B' }),
    makeRecord('2026-10-30-c', { title: '编目之争 C' }),
    makeRecord('2026-10-30-d', { title: '编目之争 D' }),
    makeRecord('2026-10-30-e', { title: '编目之争 E' }),
    makeRecord('2026-10-30-f', { title: '编目之争 F' }),
  ];
  const service = new AskService({ localStore: createStore(records) }, { now: createClock().now, minIntervalMs: 0 });

  const choices = await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '编目之争' });
  assert.equal(choices.kind, 'choices');
  assert.equal(choices.candidates.length, 5);
  assert.deepEqual(choices.candidates[1], { id: '2026-10-30-b', title: '编目之争 B', date: '2026-10-30' });

  const picked = await service.select(CHANNEL, ASKER, '2');
  assert.equal(picked.kind, 'hit');
  assert.equal(picked.view.id, '2026-10-30-b');

  const again = await service.select(CHANNEL, ASKER, '2');
  assert.equal(again.kind, 'miss');
  assert.equal(again.voiceLine, '这一页已经翻过去了。');
});

test('ASK-05: 选择态按 channel + asker 隔离；非编号输入不消费状态', async () => {
  const records = [makeRecord('2026-10-30-a'), makeRecord('2026-10-30-b')];
  const service = new AskService({ localStore: createStore(records) }, { now: createClock().now, minIntervalMs: 0 });

  const choices = await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '词条' });
  assert.equal(choices.kind, 'choices');

  assert.equal((await service.select('qq-group-other', ASKER, '1')).kind, 'miss');
  assert.equal((await service.select(CHANNEL, 'someone-else', '1')).kind, 'miss');

  const chat = await service.select(CHANNEL, ASKER, '今天天气不错');
  assert.equal(chat.kind, 'miss');
  assert.equal(chat.voiceLine, '这一页已经翻过去了。');

  const picked = await service.select(CHANNEL, ASKER, '1');
  assert.equal(picked.kind, 'hit');
  assert.equal(picked.view.id, '2026-10-30-a');
});

test('ASK-06: 选择态 TTL 过期与编号越界都返回 miss', async () => {
  const clock = createClock();
  const records = [makeRecord('2026-10-30-a'), makeRecord('2026-10-30-b')];
  const service = new AskService(
    { localStore: createStore(records) },
    { now: clock.now, minIntervalMs: 0, selectionTtlMs: 1000 },
  );

  assert.equal((await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '词条' })).kind, 'choices');
  assert.equal((await service.select(CHANNEL, ASKER, '9')).kind, 'miss');

  assert.equal((await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '词条' })).kind, 'choices');
  clock.advance(1001);
  const expired = await service.select(CHANNEL, ASKER, '1');
  assert.equal(expired.kind, 'miss');
  assert.equal(expired.voiceLine, '这一页已经翻过去了。');
});

test('ASK-07: 频控——最小间隔 3 秒，超限返回 busy 与 retryAfterMs', async () => {
  const clock = createClock();
  const service = new AskService(
    { localStore: createStore([makeRecord('2026-10-30-a')]) },
    { now: clock.now },
  );

  assert.equal((await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '词条' })).kind, 'hit');

  const busy = await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '词条' });
  assert.equal(busy.kind, 'busy');
  assert.equal(busy.retryAfterMs, 3000);

  clock.advance(2000);
  const stillBusy = await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '词条' });
  assert.equal(stillBusy.kind, 'busy');
  assert.equal(stillBusy.retryAfterMs, 1000);

  clock.advance(1000);
  assert.equal((await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '词条' })).kind, 'hit');

  // 其他问询者不受影响。
  assert.equal((await service.ask({ channelId: CHANNEL, askerId: 'another', query: '词条' })).kind, 'hit');
});

test('ASK-08: 频控——每分钟最多 8 次', async () => {
  const clock = createClock();
  const service = new AskService(
    { localStore: createStore([makeRecord('2026-10-30-a')]) },
    { now: clock.now, minIntervalMs: 0 },
  );

  for (let index = 0; index < 8; index += 1) {
    const outcome = await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '词条' });
    assert.equal(outcome.kind, 'hit');
  }
  const blocked = await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '词条' });
  assert.equal(blocked.kind, 'busy');
  assert.equal(blocked.retryAfterMs, 60_000);

  clock.advance(60_000);
  assert.equal((await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '词条' })).kind, 'hit');
});

test('ASK-09: quoteEntryId 直查不检索；缺失或已废弃 → miss', async () => {
  const store = {
    calls: 0,
    getEntry: async (id) =>
      id === '2026-10-30-quoted'
        ? makeRecord(id, { title: '被引用的词条' })
        : id === '2026-10-30-old'
          ? makeRecord(id, { status: 'superseded' })
          : undefined,
    searchEntries: async () => {
      store.calls += 1;
      throw new Error('不应检索');
    },
  };
  const service = new AskService({ localStore: store }, { now: createClock().now, minIntervalMs: 0 });

  const hit = await service.ask({
    channelId: CHANNEL,
    askerId: ASKER,
    query: '随便问问',
    quoteEntryId: '2026-10-30-quoted',
  });
  assert.equal(hit.kind, 'hit');
  assert.equal(hit.view.title, '被引用的词条');

  const missing = await service.ask({
    channelId: CHANNEL,
    askerId: ASKER,
    query: '',
    quoteEntryId: '2026-10-30-nope',
  });
  assert.equal(missing.kind, 'miss');

  const superseded = await service.ask({
    channelId: CHANNEL,
    askerId: ASKER,
    query: '',
    quoteEntryId: '2026-10-30-old',
  });
  assert.equal(superseded.kind, 'miss');
  assert.equal(store.calls, 0);
});

test('ASK-10: 不再生成公开链接；dispose 清空选择态', async () => {
  const records = [makeRecord('2026-10-30-a'), makeRecord('2026-10-30-b')];
  const service = new AskService(
    { localStore: createStore(records) },
    { now: createClock().now, minIntervalMs: 0 },
  );

  assert.equal((await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '词条' })).kind, 'choices');
  service.dispose();
  assert.equal((await service.select(CHANNEL, ASKER, '1')).kind, 'miss');

  const hit = await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '2026-10-30-a' });
  assert.equal(hit.kind, 'hit');
  assert.equal('url' in hit, false);
});

test('ASK-11: superseded 词条不参与检索', async () => {
  const records = [makeRecord('2026-10-30-a'), makeRecord('2026-10-30-old', { status: 'superseded' })];
  const service = new AskService({ localStore: createStore(records) }, { now: createClock().now, minIntervalMs: 0 });

  const outcome = await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '词条' });
  assert.equal(outcome.kind, 'hit');
  assert.equal(outcome.view.id, '2026-10-30-a');
});

test('ASK-12: 口播在超长标题与摘要下仍保持 1~3 行', async () => {
  const longTitle = '很长很长的标题'.repeat(20);
  const longSummary = '很长很长的摘要'.repeat(40);
  const service = new AskService(
    { localStore: createStore([makeRecord('2026-10-30-long', { title: longTitle, summary: longSummary })]) },
    { now: createClock().now, minIntervalMs: 0 },
  );

  const outcome = await service.ask({ channelId: CHANNEL, askerId: ASKER, query: '很长' });
  assert.equal(outcome.kind, 'hit');
  assert.equal(outcome.voiceLine.split('\n').length, 2);
  assert.ok(outcome.voiceLine.length < longTitle.length + longSummary.length);
});
