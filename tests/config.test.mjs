import test from 'node:test';
import assert from 'node:assert/strict';

import { Config } from '../lib/index.js';

test('CONFIG-01: provider 默认 chatluna，绝不呈现 baseURL / apiKey / ChatLuna 预设 / 提示词配置', () => {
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
  assert.equal(resolved.dispatcher.maxTokens, 3000);
  assert.equal('baseURL' in resolved.dispatcher, false, 'ChatLuna 模式不得注入 baseURL');
  assert.equal('apiKey' in resolved.dispatcher, false, 'ChatLuna 模式不得注入 apiKey');
  assert.equal('responseFormat' in resolved.dispatcher, false, 'ChatLuna 模式不呈现响应协议');

  // 控制台配置表单只剩 provider / model / temperature / maxTokens / enableAutoTuning
  const commonDict = Config.dict.dispatcher.list[0].dict;
  const [chatlunaBranch] = Config.dict.dispatcher.list[1].list;
  const formKeys = new Set([...Object.keys(commonDict), ...Object.keys(chatlunaBranch.dict)]);
  assert.deepEqual([...formKeys].sort(), ['enableAutoTuning', 'maxTokens', 'model', 'provider', 'temperature']);
});

test('CONFIG-02: chatluna 分支允许实时下拉模型，且不声明直连凭据 / 角色预设字段', () => {
  const resolved = Config({
    dispatcher: {
      provider: 'chatluna',
      model: 'openai/gpt-4o',
    },
  });

  assert.equal(resolved.dispatcher.provider, 'chatluna');
  assert.equal(resolved.dispatcher.model, 'openai/gpt-4o');
  assert.equal('chatlunaPreset' in resolved.dispatcher, false, 'ChatLuna 角色预设不得再参与配置解析');

  // 面板渲染与校验都以 Schema 分支声明为准：chatluna 分支中不得存在 baseURL / apiKey。
  const dispatcherSchema = Config.dict.dispatcher;
  assert.ok(dispatcherSchema, '顶层必须声明 dispatcher');
  const conditional = dispatcherSchema.list[1];
  const [chatlunaBranch, standaloneBranch] = conditional.list;
  assert.deepEqual(Object.keys(chatlunaBranch.dict).sort(), ['model', 'provider']);
  assert.equal('chatlunaPreset' in chatlunaBranch.dict, false);
  assert.equal('apiKey' in chatlunaBranch.dict, false);
  assert.equal('baseURL' in chatlunaBranch.dict, false);
  assert.equal('responseFormat' in chatlunaBranch.dict, false);
  assert.equal('apiKey' in standaloneBranch.dict, true);
  assert.equal('baseURL' in standaloneBranch.dict, true);
});

test('CONFIG-03: standalone 分支补齐直连默认值并强制 apiKey', () => {
  const resolved = Config({ dispatcher: { provider: 'standalone', apiKey: 'sk-test' } });

  assert.equal(resolved.dispatcher.provider, 'standalone');
  assert.equal(resolved.dispatcher.baseURL, 'https://api.openai.com/v1');
  assert.equal(resolved.dispatcher.model, 'gpt-4o-mini');
  assert.equal(resolved.dispatcher.responseFormat, 'json_object');
  assert.equal('chatlunaPreset' in resolved.dispatcher, false, 'standalone 模式不呈现 ChatLuna 预设');

  assert.throws(
    () => Config({ dispatcher: { provider: 'standalone' } }),
    /apiKey|required|standalone/iu,
    'standalone 模式缺少 apiKey 必须校验失败',
  );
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

test('CONFIG-05: 序列化 Schema 只剩动态模型与 provider 分支，彻底不含提示词项', () => {
  const serialized = JSON.stringify(Config.toJSON());

  assert.ok(serialized.includes('"role":"dynamic"'), 'model 必须是 dynamic 角色');
  assert.ok(serialized.includes('"name":"model"'), '模型下拉必须绑定 model 动态键');
  assert.equal(serialized.includes('"name":"preset"'), false, 'ChatLuna 预设动态键必须彻底移除');
  assert.equal(serialized.includes('systemPromptPreset'), false, '系统提示词预设配置项必须彻底删除');
  assert.equal(serialized.includes('customSystemPrompt'), false, '自定义提示词配置项必须彻底删除');
  assert.equal(serialized.includes('"role":"textarea"'), false, '配置表单不得再出现提示词多行文本框');
  assert.ok(serialized.includes('chatluna') && serialized.includes('standalone'));
  assert.ok(serialized.includes('json_object') && serialized.includes('structured'));
  assert.ok(serialized.includes('enableAutoTuning'), '自动调参开关必须保留');
  assert.ok(!serialized.includes('"auto"'), 'provider 不再暴露 auto 基座');
  assert.ok(!serialized.includes('_preview'), '不得残留 _preview 字段');
});
