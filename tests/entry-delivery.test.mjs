import test from 'node:test';
import assert from 'node:assert/strict';

import { planEntryTargets } from '../lib/plugin/entry-delivery.js';

test('ENTRY-DELIVER-01: 未配置改道时按相册目标表逐个投递', () => {
  const targets = planEntryTargets(['966138163/album-a', '635492503/album-b'], '');
  assert.deepEqual(targets, [
    { kind: 'album', channelId: 'onebot:966138163', albumId: 'album-a' },
    { kind: 'album', channelId: 'onebot:635492503', albumId: 'album-b' },
  ]);
});

test('ENTRY-DELIVER-02: 配置改道后只发该群聊天，相册列表被忽略', () => {
  const targets = planEntryTargets(['966138163/album-a'], '836510950');
  assert.deepEqual(targets, [{ kind: 'channel', channelId: 'onebot:836510950' }]);
});

test('ENTRY-DELIVER-03: 改道目标允许带平台前缀，且不会重复加前缀', () => {
  assert.deepEqual(planEntryTargets([], 'onebot:836510950'), [
    { kind: 'channel', channelId: 'onebot:836510950' },
  ]);
});

test('ENTRY-DELIVER-04: 非法与重复的相册目标被丢弃', () => {
  const targets = planEntryTargets(
    ['no-slash', '/only-album', '966138163/', '966138163/album-a', ' 966138163/album-a ', ''],
    '',
  );
  assert.deepEqual(targets, [{ kind: 'album', channelId: 'onebot:966138163', albumId: 'album-a' }]);
});

test('ENTRY-DELIVER-05: 既无相册也未改道时返回空表（调用方据此告警）', () => {
  assert.deepEqual(planEntryTargets([], '   '), []);
});
