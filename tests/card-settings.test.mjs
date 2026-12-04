import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  CARD_SETTINGS_DEFAULT,
  DEFAULT_MASK_NAMES,
  normalizeCardSettingsPatch,
  normalizeMaskByGroup,
  readCardSettings,
  resolveCardMaskNames,
  writeCardSettings,
} from '../lib/index.js';

const DEFAULT_SETTINGS = { maskByGroup: {} };

test('CARD-SETTINGS-01: 缺文件即默认匿名；写入后可回读；损坏文件退回默认', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'patchouli-card-'));
  try {
    assert.deepEqual(await readCardSettings(dir), DEFAULT_SETTINGS, '缺文件必须默认匿名');
    assert.equal(DEFAULT_MASK_NAMES, true);
    assert.deepEqual(CARD_SETTINGS_DEFAULT, DEFAULT_SETTINGS);

    await writeCardSettings(dir, { maskByGroup: { '100000001': false } });
    assert.deepEqual(
      await readCardSettings(dir),
      { maskByGroup: { '100000001': false } },
      '分群覆盖必须跨重启存活',
    );

    const file = path.join(dir, '.patchouli', 'card-settings.json');
    assert.match(await fs.readFile(file, 'utf8'), /"version": 1/u);

    await fs.writeFile(file, '{ 损坏的 JSON', 'utf8');
    assert.deepEqual(await readCardSettings(dir), DEFAULT_SETTINGS, '损坏文件不得让插件起不来');

    await fs.writeFile(file, JSON.stringify({ version: 2, settings: { maskByGroup: { '100000001': false } } }), 'utf8');
    assert.deepEqual(await readCardSettings(dir), DEFAULT_SETTINGS, '未知版本一律退回默认');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('CARD-SETTINGS-02: 归一化只接受纯数字群号与布尔值（旧 maskNames 字段丢弃）', () => {
  assert.deepEqual(normalizeCardSettingsPatch(null), {});
  assert.deepEqual(normalizeCardSettingsPatch('nope'), {});
  assert.deepEqual(normalizeCardSettingsPatch({ maskNames: false }), {}, '旧全局字段不再参与，且不得被当成覆盖');
  assert.deepEqual(normalizeCardSettingsPatch({ apiKey: 'x' }), {});

  assert.deepEqual(
    normalizeCardSettingsPatch({
      maskByGroup: {
        'onebot:100000001': false,
        '100000002': true,
        '100000003': 'yes',
        'group-x': true,
        '': false,
      },
    }),
    { maskByGroup: { '100000001': false, '100000002': true } },
    '群号剥平台前缀、非纯数字与非布尔值丢弃',
  );
  assert.deepEqual(normalizeCardSettingsPatch({ maskByGroup: [] }), {}, '数组不是映射，保留旧值');
  assert.deepEqual(normalizeCardSettingsPatch({ maskByGroup: 'nope' }), {});
  assert.deepEqual(normalizeMaskByGroup({}), {}, '空对象 = 清空全部覆盖');
});

test('CARD-SETTINGS-03: 未配置的群默认匿名，只有显式 false 才关闭', () => {
  const settings = { maskByGroup: { '100000001': false } };
  assert.equal(resolveCardMaskNames(settings, '100000001'), false, '显式关闭必须生效');
  assert.equal(resolveCardMaskNames(settings, 'onebot:100000001'), false, '平台前缀不影响命中');
  assert.equal(resolveCardMaskNames(settings, '100000002'), true, '未配置的群默认匿名');
  assert.equal(resolveCardMaskNames(settings, 'group-x'), true, '非数字群号按默认匿名');
  assert.equal(resolveCardMaskNames({ maskByGroup: { '100000001': true } }, '100000001'), true);
});
