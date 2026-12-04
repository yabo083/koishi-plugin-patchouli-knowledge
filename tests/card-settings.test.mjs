import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  CARD_SETTINGS_DEFAULT,
  normalizeCardSettingsPatch,
  normalizeMaskByGroup,
  readCardSettings,
  resolveCardMaskNames,
  writeCardSettings,
} from '../lib/index.js';

const DEFAULT_SETTINGS = { maskNames: true, maskByGroup: {} };

test('CARD-SETTINGS-01: 缺文件即默认脱敏；写入后可回读；损坏文件退回默认', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'patchouli-card-'));
  try {
    assert.deepEqual(await readCardSettings(dir), DEFAULT_SETTINGS, '缺文件必须默认脱敏');
    assert.equal(CARD_SETTINGS_DEFAULT.maskNames, true);

    await writeCardSettings(dir, { maskNames: false, maskByGroup: { '100000001': true } });
    assert.deepEqual(
      await readCardSettings(dir),
      { maskNames: false, maskByGroup: { '100000001': true } },
      '关闭状态与分群覆盖必须跨重启存活',
    );

    const file = path.join(dir, '.patchouli', 'card-settings.json');
    assert.match(await fs.readFile(file, 'utf8'), /"version": 1/u);

    await fs.writeFile(file, '{ 损坏的 JSON', 'utf8');
    assert.deepEqual(await readCardSettings(dir), DEFAULT_SETTINGS, '损坏文件不得让插件起不来');

    await fs.writeFile(file, JSON.stringify({ version: 2, settings: { maskNames: false } }), 'utf8');
    assert.deepEqual(await readCardSettings(dir), DEFAULT_SETTINGS, '未知版本一律退回默认');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('CARD-SETTINGS-02: 归一化只接受布尔与纯数字群号（字符串/数组/未知键丢弃）', () => {
  assert.deepEqual(normalizeCardSettingsPatch({ maskNames: false }), { maskNames: false });
  assert.deepEqual(normalizeCardSettingsPatch({ maskNames: 'false' }), {}, '字符串不得被当成布尔');
  assert.deepEqual(normalizeCardSettingsPatch({ maskNames: 0 }), {});
  assert.deepEqual(normalizeCardSettingsPatch({ apiKey: 'x', maskNames: true }), { maskNames: true });
  assert.deepEqual(normalizeCardSettingsPatch(null), {});
  assert.deepEqual(normalizeCardSettingsPatch('nope'), {});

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

test('CARD-SETTINGS-03: 分群覆盖优先于全局默认，未覆盖的群跟随默认', () => {
  const settings = { maskNames: true, maskByGroup: { '100000001': false } };
  assert.equal(resolveCardMaskNames(settings, '100000001'), false, '覆盖键必须压过默认值');
  assert.equal(resolveCardMaskNames(settings, 'onebot:100000001'), false, '平台前缀不影响命中');
  assert.equal(resolveCardMaskNames(settings, '100000002'), true, '未覆盖的群跟随默认');
  assert.equal(resolveCardMaskNames(settings, 'group-x'), true, '非数字群号按默认处理');

  const off = { maskNames: false, maskByGroup: { '100000001': true } };
  assert.equal(resolveCardMaskNames(off, '100000001'), true);
  assert.equal(resolveCardMaskNames(off, '100000002'), false);
});
