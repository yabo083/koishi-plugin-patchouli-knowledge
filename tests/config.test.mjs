import test from 'node:test';
import assert from 'node:assert/strict';

import { ALBUM_SCHEMA_KEY, Config, DEFAULT_WEEKLY_CRON } from '../lib/index.js';

test('CONFIG-01: 条件 dispatcher Schema 默认 chatluna，只展示模型与采样参数', () => {
  const resolved = Config({});

  assert.equal(resolved.dispatcher.provider, 'chatluna');
  assert.equal('chatlunaPreset' in resolved.dispatcher, false, 'ChatLuna 角色预设必须彻底移除');
  assert.equal('systemPromptPreset' in resolved.dispatcher, false, '系统提示词预设配置项必须彻底删除');
  assert.equal(
    'customSystemPrompt' in resolved.dispatcher,
    false,
    '自定义提示词配置项必须彻底删除：默认即内置最高品质提示词，改动只走悬浮窗设置页',
  );
  assert.equal(resolved.dispatcher.temperature, 0.3);
  assert.equal(resolved.dispatcher.maxTokens, 6000);
  assert.equal(resolved.dispatcher.protocol, 'responses');
  assert.equal(resolved.dispatcher.baseURL, 'https://api.openai.com/v1');
  assert.equal(resolved.dispatcher.model, '');
  assert.equal(resolved.dispatcher.responseFormat, 'json_object');

  const dispatcher = Config.dict.dispatcher;
  assert.equal(dispatcher.type, 'intersect', 'dispatcher 必须是 Intersect + Union 条件表单');
  assert.equal(dispatcher.list[1].type, 'union', '第二段必须是分支 Union');

  const branches = dispatcher.list[1].list;
  const visibleKeys = (branch) =>
    Object.keys(branch.dict)
      .filter((key) => branch.dict[key].meta.hidden !== true)
      .sort();
  const chatluna = branches.find((branch) => branch.dict.provider.value === 'chatluna');
  assert.ok(chatluna, '必须存在 chatluna 分支');
  assert.deepEqual(visibleKeys(chatluna), ['model', 'provider']);
  const standalone = branches.find((branch) => branch.dict.provider.value === 'standalone');
  assert.deepEqual(visibleKeys(standalone), ['apiKey', 'baseURL', 'model', 'provider']);
});

test('CONFIG-02: 条件 Schema 写回稳定，chatluna 模式保留端点字段但不参与解析', () => {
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
  assert.equal('chatlunaPreset' in resolved.dispatcher, false, 'ChatLuna 角色预设不得再参与配置解析');
  assert.equal(resolved.dispatcher.baseURL, 'https://example.invalid/v1');
  assert.equal(resolved.dispatcher.apiKey, 'sk-ignored');

  // 条件表单回归：provider 由公共段持有，分支只用 const 判别，不得反向覆盖用户选择。
  assert.equal(Config.dict.dispatcher.type, 'intersect');
  assert.equal(Config.dict.dispatcher.list[1].type, 'union');
  assert.equal(resolved.dispatcher.provider, 'chatluna', '写回后 provider 必须保持 chatluna');
});

test('CONFIG-03: standalone 模式补齐协议与直连默认值，凭据缺失交由运行时明确报错', () => {
  const resolved = Config({ dispatcher: { provider: 'standalone', apiKey: 'sk-test' } });

  assert.equal(resolved.dispatcher.provider, 'standalone');
  assert.equal(resolved.dispatcher.protocol, 'responses');
  assert.equal(resolved.dispatcher.baseURL, 'https://api.openai.com/v1');
  assert.equal(resolved.dispatcher.model, '');
  assert.equal(resolved.dispatcher.responseFormat, 'json_object');
  assert.equal('chatlunaPreset' in resolved.dispatcher, false, 'standalone 模式不呈现 ChatLuna 预设');

  const missingKey = Config({ dispatcher: { provider: 'standalone' } });
  assert.equal(missingKey.dispatcher.apiKey, undefined, '缺失 apiKey 保留为空，由运行时给出可读失败原因');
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

test('CONFIG-06: 知识周报最前方是 cron 表达式输入框，相册候选走动态 schema', () => {
  const resolved = Config({});
  assert.equal(resolved.topicDelivery.cron, DEFAULT_WEEKLY_CRON, '默认每周一 04:30');
  assert.deepEqual(resolved.topicDelivery.albums, []);

  const fields = Config.dict.topicDelivery.dict;
  assert.equal(Object.keys(fields)[0], 'cron', 'cron 必须排在知识周报最前方');
  assert.equal(fields.cron.type, 'string');
  assert.equal(JSON.stringify(fields.cron.meta).includes('miyako-delivery'), true, '说明文字点明调度服务来源');

  assert.equal(fields.albums.type, 'array');
  assert.equal(fields.albums.inner.type, 'any');
  assert.equal(fields.albums.inner.meta.role, 'dynamic', '相册候选项必须由 ctx.schema 动态注入');
  assert.equal(fields.albums.inner.meta.extra.name, ALBUM_SCHEMA_KEY);
});

test('CONFIG-05: 序列化 Schema 保留条件分支、协议枚举与自动调参开关', () => {
  const serialized = JSON.stringify(Config.toJSON());
  assert.ok(serialized.includes('ChatLuna 通道'), '必须序列化 ChatLuna 分支');
  assert.ok(serialized.includes('Standalone 直连'), '必须序列化 standalone 分支');
  assert.ok(serialized.includes('"Auto"'), '必须序列化 auto 分支');
  assert.equal(serialized.includes('systemPromptPreset'), false, '系统提示词预设配置项必须彻底删除');
  assert.equal(serialized.includes('customSystemPrompt'), false, '自定义提示词配置项必须彻底删除');
  assert.equal(serialized.includes('"role":"textarea"'), false, '配置表单不得再出现提示词多行文本框');
  assert.ok(serialized.includes('"chatluna"') && serialized.includes('"standalone"'));
  assert.ok(serialized.includes('"auto"'), 'provider 暴露 auto 基座');
  assert.ok(serialized.includes('"responses"') && serialized.includes('"chat-completions"'));
  assert.ok(serialized.includes('"json_object"') && serialized.includes('"structured"'));
  assert.ok(!serialized.includes('_preview'), '不得残留 _preview 字段');
});
