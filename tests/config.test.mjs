import test from 'node:test';
import assert from 'node:assert/strict';

import { ALBUM_SCHEMA_KEY, Config, DEFAULT_WEEKLY_CRON } from '../lib/index.js';

/** dispatcher 扁平字段全集（provider + 公共段 + standalone 端点段）。 */
const DISPATCHER_KEYS = [
  'apiKey',
  'baseURL',
  'enableAutoTuning',
  'maxTokens',
  'model',
  'protocol',
  'provider',
  'responseFormat',
  'temperature',
];

const DISPATCHER_DEFAULTS = {
  provider: 'chatluna',
  model: '',
  temperature: 0.3,
  maxTokens: 6000,
  enableAutoTuning: true,
  protocol: 'responses',
  baseURL: 'https://api.openai.com/v1',
  apiKey: '',
  responseFormat: 'json_object',
};

test('CONFIG-01: 扁平 dispatcher Schema 默认 chatluna，provider 与端点字段始终存在', () => {
  const resolved = Config({});

  assert.equal(resolved.dispatcher.provider, 'chatluna');
  assert.equal(resolved.dispatcher.temperature, 0.3);
  assert.equal(resolved.dispatcher.maxTokens, 6000);
  assert.equal(resolved.dispatcher.enableAutoTuning, true);
  assert.equal(resolved.dispatcher.model, '');
  assert.equal(resolved.dispatcher.protocol, 'responses');
  assert.equal(resolved.dispatcher.baseURL, 'https://api.openai.com/v1');
  assert.equal(resolved.dispatcher.apiKey, '', 'apiKey 必须始终存在（扁平表单不删字段），默认空串');
  assert.equal(resolved.dispatcher.responseFormat, 'json_object');

  for (const removed of ['chatlunaPreset', 'systemPromptPreset', 'customSystemPrompt']) {
    assert.equal(removed in resolved.dispatcher, false, `${removed} 不得出现在 dispatcher 配置里`);
  }

  assert.deepEqual(
    Object.keys(resolved.dispatcher).sort(),
    DISPATCHER_KEYS,
    '解析结果必须是扁平全集，而不是某一分支的子集',
  );

  const dispatcher = Config.dict.dispatcher;
  assert.equal(dispatcher.type, 'object', 'dispatcher 必须是单个 object 表单，不再是 intersect');
  assert.deepEqual(Object.keys(dispatcher.dict).sort(), DISPATCHER_KEYS, 'Schema 字段必须平铺、始终存在');
});

test('CONFIG-02: dispatcher 是单层 object，provider 与 standalone 四字段同层共存，无分支结构', () => {
  const dispatcher = Config.dict.dispatcher;

  assert.equal(dispatcher.type, 'object');
  assert.equal(dispatcher.list, undefined, '不得残留 intersect / union 的分支列表');

  const dict = dispatcher.dict;
  assert.equal(dict.provider.type, 'union');
  assert.deepEqual(
    dict.provider.list.map((item) => item.value),
    ['auto', 'chatluna', 'standalone'],
    'provider 三态必须保持',
  );

  for (const key of ['protocol', 'baseURL', 'apiKey', 'responseFormat']) {
    assert.ok(dict[key], `扁平表单必须始终包含 ${key}`);
  }
  for (const branchKey of ['chatluna', 'standalone', 'auto']) {
    assert.equal(branchKey in dict, false, `不得残留 ${branchKey} 这类 const 判别分支键`);
  }

  assert.equal(dict.apiKey.meta.role, 'secret', 'apiKey 仍是 secret 角色');
  assert.equal(dict.apiKey.meta.required, undefined, '扁平表单不得引入条件必填校验');
  assert.equal(dict.baseURL.meta.hidden, false, '端点字段必须可在控制台填写：扁平表单无法按 provider 条件隐藏');
  assert.equal(dict.apiKey.meta.hidden, false);
  assert.equal(dict.protocol.meta.hidden, true, '协议 / 输出格式是高级覆盖，始终收起');
  assert.equal(dict.responseFormat.meta.hidden, true);

  assert.deepEqual(dispatcher.meta.default, DISPATCHER_DEFAULTS, '必须保留完整默认对象');

  const resolved = Config({
    dispatcher: {
      provider: 'chatluna',
      model: 'openai/gpt-4o',
      baseURL: 'https://example.invalid/v1',
      apiKey: 'sk-ignored',
    },
  });
  assert.equal(resolved.dispatcher.provider, 'chatluna');
  assert.equal(resolved.dispatcher.model, 'openai/gpt-4o');
  assert.equal(resolved.dispatcher.baseURL, 'https://example.invalid/v1', '端点字段写回后不得被丢弃');
  assert.equal(resolved.dispatcher.apiKey, 'sk-ignored');
  assert.equal('chatlunaPreset' in resolved.dispatcher, false);
});

test('CONFIG-03: standalone 模式补齐端点默认值，apiKey 允许空串且不再条件必填', () => {
  const resolved = Config({ dispatcher: { provider: 'standalone', apiKey: '' } });

  assert.equal(resolved.dispatcher.provider, 'standalone');
  assert.equal(resolved.dispatcher.protocol, 'responses');
  assert.equal(resolved.dispatcher.baseURL, 'https://api.openai.com/v1');
  assert.equal(resolved.dispatcher.model, '');
  assert.equal(resolved.dispatcher.responseFormat, 'json_object');
  assert.equal(resolved.dispatcher.apiKey, '', '空串 apiKey 必须能被解析');

  const missingKey = Config({ dispatcher: { provider: 'standalone' } });
  assert.equal(missingKey.dispatcher.provider, 'standalone');
  assert.equal(missingKey.dispatcher.apiKey, undefined, '扁平 schema 不校验凭据，缺省即缺省，由运行时明确报错');
  assert.equal(missingKey.dispatcher.baseURL, 'https://api.openai.com/v1');
});

test('CONFIG-04: 响应协议三态可选，非法值被拒绝', () => {
  for (const responseFormat of ['json_object', 'structured', 'text']) {
    const resolved = Config({ dispatcher: { provider: 'standalone', apiKey: 'sk-test', responseFormat } });
    assert.equal(resolved.dispatcher.responseFormat, responseFormat);
  }

  assert.throws(
    () => Config({ dispatcher: { provider: 'standalone', apiKey: 'sk-test', responseFormat: 'yaml' } }),
    /responseFormat|json_object|structured|text/iu,
  );
});

test('CONFIG-05: 序列化契约保留 provider 三态、端点枚举与角色标记，无预览残留', () => {
  const serialized = JSON.stringify(Config.toJSON());
  const dict = Config.dict.dispatcher.dict;

  assert.deepEqual(
    dict.provider.list.map((item) => item.value),
    ['auto', 'chatluna', 'standalone'],
    'provider 序列化后仍是 auto / chatluna / standalone',
  );
  assert.equal(dict.model.type, 'string', 'model 覆盖项仍是字符串输入');
  assert.equal(dict.model.meta.default, '');

  assert.ok(serialized.includes('"auto"'), 'provider 暴露 auto 基座');
  assert.ok(serialized.includes('"chatluna"') && serialized.includes('"standalone"'));
  assert.ok(serialized.includes('"responses"') && serialized.includes('"chat-completions"'));
  assert.ok(serialized.includes('"json_object"') && serialized.includes('"structured"'));
  assert.ok(serialized.includes('"role":"dynamic"'), '相册候选的 dynamic 角色必须保留（topicDelivery.albums）');
  assert.ok(serialized.includes('"role":"secret"'), 'apiKey 的 secret 角色必须保留');

  assert.equal(serialized.includes('systemPromptPreset'), false, '系统提示词预设配置项必须彻底删除');
  assert.equal(serialized.includes('customSystemPrompt'), false, '自定义提示词配置项必须彻底删除');
  assert.equal(serialized.includes('"role":"textarea"'), false, '配置表单不得再出现提示词多行文本框');
  assert.equal(serialized.includes('_preview'), false, '不得残留 _preview 字段');
  assert.equal(serialized.includes('iframe'), false, '不得残留 iframe 字段');
});

test('CONFIG-06: 词条与主题共用一个相册列表，cron 与动态相册候选仍在', () => {
  const resolved = Config({});
  assert.equal(resolved.albumDelivery.cron, DEFAULT_WEEKLY_CRON, '默认每周一 04:30');
  assert.deepEqual(resolved.albumDelivery.albums, []);
  assert.equal(resolved.albumDelivery.entryEnabled, true, '讨论后立即投词条默认开启');
  assert.equal(resolved.albumDelivery.entryRedirectChannelId, '', '默认不带宽改道');

  const fields = Config.dict.albumDelivery.dict;
  assert.deepEqual(Object.keys(fields), ['entryEnabled', 'entryRedirectChannelId', 'cron', 'albums']);
  assert.equal(fields.cron.type, 'string');
  assert.equal(JSON.stringify(fields.cron.meta).includes('miyako-delivery'), true, '说明文字点明调度服务来源');

  assert.equal(fields.albums.type, 'array');
  assert.equal(fields.albums.inner.type, 'any');
  assert.equal(fields.albums.inner.meta.role, 'dynamic', '相册候选项必须由 ctx.schema 动态注入');
  assert.equal(fields.albums.inner.meta.extra.name, ALBUM_SCHEMA_KEY);
});

test('CONFIG-07: provider 持久化回归——standalone 写回后不再被覆盖回 chatluna', () => {
  const first = Config({ dispatcher: { provider: 'standalone', apiKey: 'sk-test' } });

  assert.equal(first.dispatcher.provider, 'standalone', '用户选择的 provider 必须在解析后保留');
  assert.equal(first.dispatcher.apiKey, 'sk-test');
  assert.equal(first.dispatcher.baseURL, 'https://api.openai.com/v1', '未显式给出的端点字段回到默认值');

  const second = Config(first);
  assert.equal(second.dispatcher.provider, 'standalone', '二次解析（写回后再读）仍必须是 standalone');
  assert.equal(second.dispatcher.apiKey, 'sk-test');
  assert.equal(second.dispatcher.baseURL, 'https://api.openai.com/v1');

  const third = Config(second);
  assert.deepEqual(third.dispatcher, second.dispatcher, '反复写回必须幂等');
});
