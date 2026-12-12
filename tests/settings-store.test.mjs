import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  Config,
  MAX_TARGET_POLICIES,
  PatchouliKnowledgeSystem,
  SETTINGS_META,
  SETTINGS_SECTIONS,
  SettingsConflictError,
  SettingsDocumentError,
  flattenConfig,
  readSettingsOverrides,
  readSettingsOverridesSync,
  readTargetBindingMigration,
  readTargetBindings,
  readTargetPolicies,
  registerWebUi,
  settingsPath,
  validateSettingsPatch,
  writeSettingsOverrides,
  writeSubscriptionOverride,
  writeTargetBindings,
  writeTargetPolicies,
} from '../lib/index.js';
import { patchTargetPolicy } from '../lib/plugin/settings-store.js';

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

const makeWiki = () => mkdtemp(path.join(tmpdir(), 'patchouli-settings-'));

const cleanup = (wikiDir) => rm(wikiDir, { recursive: true, force: true });

test('SETTINGS-STORE-01: 原子写入 settings.json，读回等价、未知键丢弃、重复写幂等', async () => {
  const wikiDir = await makeWiki();
  try {
    const sections = await writeSettingsOverrides(wikiDir, 'trigger', {
      maxBufferMessages: 900,
      triggerMode: 'rate',
      bogusKey: 1,
    });
    assert.equal(sections.trigger.maxBufferMessages, 900);
    assert.equal(sections.trigger.triggerMode, 'rate');
    assert.equal('bogusKey' in sections.trigger, false, '未知键必须丢弃，不得落盘');

    // 文件契约：`{ version: 1, sections: { ... } }`，只存白名单字段。
    const raw = JSON.parse(await readFile(settingsPath(wikiDir), 'utf8'));
    assert.equal(raw.version, 1);
    assert.deepEqual(raw.sections.trigger, { maxBufferMessages: 900, triggerMode: 'rate' });
    assert.equal(path.basename(settingsPath(wikiDir)), 'settings.json');
    assert.equal(path.basename(path.dirname(settingsPath(wikiDir))), '.patchouli');

    assert.deepEqual(await readSettingsOverrides(wikiDir), sections);
    assert.deepEqual(readSettingsOverridesSync(wikiDir), sections, '同步读取与异步读取必须同源');

    const again = await writeSettingsOverrides(wikiDir, 'trigger', {
      maxBufferMessages: 900,
      triggerMode: 'rate',
    });
    assert.deepEqual(again, sections, '重复写同样的值必须幂等（不产生新键）');
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-02: 非法值拒绝、未知段拒绝、未知键丢弃', () => {
  assert.equal(validateSettingsPatch('nope', {}).ok, false, '段名必须在白名单内');
  assert.equal(validateSettingsPatch('trigger', null).ok, false, 'patch 必须是对象');
  assert.equal(validateSettingsPatch('trigger', []).ok, false, 'patch 不得是数组');

  for (const bad of [NaN, Infinity, '900', true]) {
    const result = validateSettingsPatch('trigger', { maxBufferMessages: bad });
    assert.equal(result.ok, false, `${String(bad)} 必须被拒绝`);
    assert.match(result.error, /trigger\.maxBufferMessages/u);
  }
  assert.equal(validateSettingsPatch('trigger', { maxBufferMessages: 1 }).ok, false, '低于 min 必须拒绝');
  assert.equal(validateSettingsPatch('trigger', { maxBufferMessages: 999999 }).ok, false, '高于 max 必须拒绝');
  assert.equal(validateSettingsPatch('topics', { hour: 4.5 }).ok, false, 'step=1 只接受整数');
  assert.equal(validateSettingsPatch('topics', { hour: 26 }).ok, false);
  assert.equal(validateSettingsPatch('trigger', { triggerMode: 'shadow' }).ok, false, 'shadow 不是面板选项');
  assert.equal(validateSettingsPatch('trigger', { triggerMode: 'potential' }).ok, true);
  assert.equal(validateSettingsPatch('media', { offline: 'yes' }).ok, false);
  assert.equal(validateSettingsPatch('judge', { timeoutMs: -1 }).ok, false);

  const unknown = validateSettingsPatch('query', { cardMaxHeight: 6000, surprise: 1 });
  assert.equal(unknown.ok, true);
  assert.deepEqual(unknown.value, { cardMaxHeight: 6000 }, '未知键静默丢弃，其余照常通过');
});

test('SETTINGS-STORE-03: 损坏文件 / 未知段 / 非法存值一律静默清洗', async () => {
  const wikiDir = await makeWiki();
  try {
    const target = settingsPath(wikiDir);
    await mkdir(path.dirname(target), { recursive: true });

    await writeFile(target, '{not json', 'utf8');
    assert.deepEqual(await readSettingsOverrides(wikiDir), {}, '损坏 JSON 当空表');

    await writeFile(target, JSON.stringify({ version: 2, sections: { trigger: { maxBufferMessages: 700 } } }), 'utf8');
    assert.deepEqual(await readSettingsOverrides(wikiDir), {}, '未知版本当空表');

    await writeFile(
      target,
      JSON.stringify({
        version: 1,
        sections: {
          trigger: { maxBufferMessages: 700, bogus: 'x', triggerMode: 'nope' },
          topics: { hour: 99 },
          billing: { enabled: true },
        },
      }),
      'utf8',
    );
    const stored = await readSettingsOverrides(wikiDir);
    assert.deepEqual(stored, { trigger: { maxBufferMessages: 700 } }, '只保留白名单内的合法值');
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-04: 覆盖层优先于 config，且回灌绝不写宿主 config', async () => {
  const wikiDir = await makeWiki();
  try {
    await writeSettingsOverrides(wikiDir, 'trigger', { maxBufferMessages: 900 });
    await writeSettingsOverrides(wikiDir, 'topics', { hour: 5 });
    await writeSettingsOverrides(wikiDir, 'query', { cardMaxHeight: 7200 });

    const config = Config({ storage: { wikiDir }, advanced: { trigger: { maxBufferMessages: 300 } } });
    const before = JSON.stringify(config);
    const system = new PatchouliKnowledgeSystem(config, quiet);
    try {
      await system.ready;
      assert.equal(system.settings('trigger').maxBufferMessages, 900, '覆盖层优先于 config');
      assert.equal(system.settings('topics').hour, 5);
      assert.equal(system.settings('query').cardMaxHeight, 7200);
      assert.equal(system.config.trigger.maxBufferMessages, 300, 'config 原值保持不动');
      assert.equal(JSON.stringify(config), before, '启动回灌不得写宿主 config（ADR-022）');

      const defaults = flattenConfig(Config({}));
      assert.equal(system.settings('media').lowWater, defaults.media.lowWater, '未覆盖段回落 Schema 默认值');
      assert.equal(system.settings('judge').enabled, false, '裁判默认关闭');
    } finally {
      system.dispose();
    }
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-05: updateSettings 落盘即生效，非法补丁返回 ok:false', async () => {
  const wikiDir = await makeWiki();
  try {
    const config = Config({ storage: { wikiDir } });
    const system = new PatchouliKnowledgeSystem(config, quiet);
    try {
      await system.ready;
      assert.equal(system.settings('query').cardMaxHeight, 6000, '默认长图上限');

      const ok = await system.updateSettings('query', { cardMaxHeight: 8000 });
      assert.equal(ok.ok, true);
      assert.equal(ok.section, 'query');
      assert.equal(ok.value.cardMaxHeight, 8000);
      assert.equal(system.settings('query').cardMaxHeight, 8000, '合并读取必须即时生效');
      assert.equal((await readSettingsOverrides(wikiDir)).query.cardMaxHeight, 8000, '必须落盘');

      const rejected = await system.updateSettings('query', { cardMaxHeight: '8000' });
      assert.equal(rejected.ok, false);
      assert.match(rejected.error, /query\.cardMaxHeight/u);

      const unknownSection = await system.updateSettings('dispatcher', {});
      assert.equal(unknownSection.ok, false);

      const topics = await system.updateSettings('topics', { hour: 6, minEntries: 4 });
      assert.equal(topics.ok, true);
      assert.equal(system.getTopicSettings().hour, 6, '主题运行时副本同步更新');
      assert.equal(system.topicConfig.minEntries, 4, '调度器持有的引用同源');

      assert.equal(system.config.query.cardMaxHeight, 6000, '热更新不得写宿主 config');
    } finally {
      system.dispose();
    }
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-06: 并发写不同段串行合并，三段的覆盖值全部保留', async () => {
  const wikiDir = await makeWiki();
  try {
    await Promise.all([
      writeSettingsOverrides(wikiDir, 'trigger', { maxBufferMessages: 800 }),
      writeSettingsOverrides(wikiDir, 'topics', { hour: 7 }),
      writeSettingsOverrides(wikiDir, 'query', { cardMaxHeight: 5000 }),
      writeSettingsOverrides(wikiDir, 'trigger', { minDiscussionMessages: 9 }),
    ]);
    const stored = await readSettingsOverrides(wikiDir);
    assert.equal(stored.trigger.maxBufferMessages, 800, '同段并发写不得互相覆盖');
    assert.equal(stored.trigger.minDiscussionMessages, 9);
    assert.equal(stored.topics.hour, 7);
    assert.equal(stored.query.cardMaxHeight, 5000);
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-07: SETTINGS_META 覆盖五段全部可调字段，且与运行时段键一一对应', async () => {
  assert.deepEqual([...SETTINGS_SECTIONS], ['trigger', 'topics', 'media', 'query', 'judge']);
  assert.deepEqual(
    [...new Set(SETTINGS_META.map((field) => field.section))].sort(),
    [...SETTINGS_SECTIONS].sort(),
  );

  const wikiDir = await makeWiki();
  try {
    const system = new PatchouliKnowledgeSystem(Config({ storage: { wikiDir } }), quiet);
    try {
      await system.ready;
      for (const section of SETTINGS_SECTIONS) {
        const metaKeys = SETTINGS_META.filter((field) => field.section === section).map((field) => field.key);
        assert.deepEqual(
          [...metaKeys].sort(),
          Object.keys(system.settings(section)).sort(),
          `${section} 段必须全部可调（不多不少）`,
        );
      }
    } finally {
      system.dispose();
    }
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-08: trigger 段 modes 与源码读取点一致（rate / potential / 共用）', () => {
  // 核对依据是 `src/trigger/detector.ts` 的实际读取点，不是字段名的直觉：
  // - rate 专属：`windowSizeSeconds`（`burstThreshold` / `currentRate` / 冷却观察点）
  //   与 `minBurstRate`（速率门限 + 上行滞回闸门）只服务速率判据；
  // - potential 专属：`thetaMin`（`potentialBurstThreshold` / `potentialCoolThreshold`）、
  //   `rhoMin`（`effectiveRhoMin` 密度闸门）、`densityMultiplier`、`peakCoolFraction`、
  //   `dispatchMargin`（宿主质量门只读非 rate 模式填的 `potentialPeak`）；
  // - 共用：`burstMultiplier` 与 `coolingRatioThreshold` 同时出现在
  //   `potentialBurstThreshold` / `potentialCoolThreshold` 里，并非 rate 独占；
  //   `quiescenceSeconds` 由 `enterCooling` 在 rate / potential 两条分支共用；
  //   `minDiscussionMessages` / `maxBufferMessages` / `baselineEwmaAlpha` /
  //   `triggerMode` 本身与判据模式无关；
  // - `potentialAutoTuning` 只在 `triggerMode === 'shadow'` 时被读取，面板没有
  //   shadow 选项，因此两种面板模式下都不显示（`modes: []`）。
  const expected = {
    windowSizeSeconds: ['rate'],
    burstMultiplier: undefined,
    minBurstRate: ['rate'],
    quiescenceSeconds: undefined,
    coolingRatioThreshold: undefined,
    minDiscussionMessages: undefined,
    maxBufferMessages: undefined,
    baselineEwmaAlpha: undefined,
    triggerMode: undefined,
    thetaMin: ['potential'],
    potentialAutoTuning: [],
    dispatchMargin: ['potential'],
    densityMultiplier: ['potential'],
    peakCoolFraction: ['potential'],
    rhoMin: ['potential'],
  };

  const trigger = SETTINGS_META.filter((field) => field.section === 'trigger');
  const byKey = new Map(trigger.map((field) => [field.key, field]));
  assert.deepEqual(
    [...byKey.keys()].sort(),
    Object.keys(expected).sort(),
    'trigger 段的字段清单必须与核对结果一一对应（不多不少）',
  );

  for (const field of trigger) {
    const want = expected[field.key];
    if (want === undefined) {
      assert.equal(field.modes, undefined, `${field.key} 是两模式共用字段，不得标注 modes`);
    } else {
      assert.deepEqual(field.modes, want, `${field.key} 的 modes 必须与源码读取点一致`);
    }
  }

  // 未标注 modes 的字段两种模式都可见（与前端过滤口径一致）；标注的只在其列出的模式可见。
  const visibleIn = (field, mode) => field.modes === undefined || field.modes.includes(mode);

  const shared = [
    'burstMultiplier',
    'quiescenceSeconds',
    'coolingRatioThreshold',
    'minDiscussionMessages',
    'maxBufferMessages',
    'baselineEwmaAlpha',
    'triggerMode',
  ];
  for (const key of shared) {
    assert.equal(visibleIn(byKey.get(key), 'rate'), true, `${key} 在 rate 模式可见`);
    assert.equal(visibleIn(byKey.get(key), 'potential'), true, `${key} 在 potential 模式可见`);
  }

  for (const key of ['windowSizeSeconds', 'minBurstRate']) {
    assert.equal(visibleIn(byKey.get(key), 'rate'), true, `${key} 在 rate 模式可见`);
    assert.equal(visibleIn(byKey.get(key), 'potential'), false, `${key} 在 potential 模式隐藏`);
  }

  for (const key of ['thetaMin', 'rhoMin', 'dispatchMargin', 'densityMultiplier', 'peakCoolFraction']) {
    assert.equal(visibleIn(byKey.get(key), 'potential'), true, `${key} 在 potential 模式可见`);
    assert.equal(visibleIn(byKey.get(key), 'rate'), false, `${key} 在 rate 模式隐藏`);
  }

  assert.equal(visibleIn(byKey.get('potentialAutoTuning'), 'potential'), false);
  assert.equal(visibleIn(byKey.get('potentialAutoTuning'), 'rate'), false);

  // modes 只允许两个判据模式值，且不出现在 trigger 段之外（其余段与判据模式无关）。
  for (const field of SETTINGS_META) {
    if (field.modes === undefined) continue;
    for (const mode of field.modes) {
      assert.ok(mode === 'potential' || mode === 'rate', `${field.section}.${field.key} 含未知模式 ${mode}`);
    }
    assert.equal(field.section, 'trigger', `${field.section}.${field.key} 不应标注 modes`);
  }

  // GET /patchouli/api/settings 原样序列化 SETTINGS_META：modes 必须随 JSON 带出。
  const serialized = JSON.parse(JSON.stringify(SETTINGS_META)).filter((field) => field.section === 'trigger');
  assert.deepEqual(
    serialized.map((field) => field.modes),
    trigger.map((field) => field.modes),
    'JSON 序列化后 trigger 段的 modes 必须与内存中的元数据一致',
  );
  assert.deepEqual(serialized.find((field) => field.key === 'thetaMin').modes, ['potential']);
  assert.deepEqual(serialized.find((field) => field.key === 'potentialAutoTuning').modes, []);
});

/* ────────────────────────────────────────────────────────────────────────────
 * 合并后校验（BLOCKER 2）：面板单字段合法、但「config ⊕ 覆盖 ⊕ 补丁」合并后
 * 违反触发器运行时断言的补丁，必须在**落盘之前**被拒（400），文件与运行态都不变。
 * 预置坏 settings.json 时插件必须能起来（自愈 + 告警），不能把管理路由一起带倒。
 * ──────────────────────────────────────────────────────────────────────────── */

const GUARD_API_TOKEN = 'settings-guard-token';

/** Koa Router 替身：`use` 必须存在，否则插件按 fail closed 跳过全部 `/api/*` 路由。 */
function createGuardRouterDouble() {
  const routes = new Map();
  const middlewares = [];
  const router = {
    use: (prefix, middleware) => {
      middlewares.push({ prefix, middleware });
    },
    get: (route, handler) => routes.set(`GET ${route}`, handler),
    post: (route, handler) => routes.set(`POST ${route}`, handler),
  };
  const request = async (key, kCtx) => {
    const handler = routes.get(key);
    if (handler === undefined) return undefined;
    const routePath = key.slice(key.indexOf(' ') + 1);
    const applicable = middlewares.filter(({ prefix }) => routePath === prefix || routePath.startsWith(`${prefix}/`));
    let index = -1;
    const dispatch = async () => {
      index += 1;
      if (index < applicable.length) return applicable[index].middleware(kCtx, dispatch);
      return handler(kCtx);
    };
    return dispatch();
  };
  return { router, routes, request };
}

/** 带长期令牌的 Koa 上下文（管理面守卫只认 `x-api-token` / Bearer / Cookie）。 */
function guardKoaCtx({ body } = {}) {
  return {
    params: {},
    query: {},
    headers: { 'x-api-token': GUARD_API_TOKEN },
    request: { body, headers: { 'x-api-token': GUARD_API_TOKEN } },
    status: 200,
    body: undefined,
    set: () => {},
  };
}

/** 起一个真 system + 真 WebUI 路由（覆盖层读写全走真实现）。 */
async function bootGuard(wikiDir, logger = quiet) {
  const config = Config({ storage: { wikiDir }, security: { apiToken: GUARD_API_TOKEN } });
  const system = new PatchouliKnowledgeSystem(config, logger);
  await system.ready;
  const { router, routes, request } = createGuardRouterDouble();
  registerWebUi({ router }, system, '/patchouli');
  return { system, routes, request };
}

test('SETTINGS-GUARD-01: thetaMin=0 在合并校验被拒，文件与运行态都不变', async () => {
  const wikiDir = await makeWiki();
  const { system } = await bootGuard(wikiDir);
  try {
    // 先写一段合法覆盖：证明「文件没变」而不是「文件不存在」。
    assert.equal((await system.updateSettings('query', { cardMaxHeight: 7200 })).ok, true);
    const before = await readFile(settingsPath(wikiDir), 'utf8');
    const beforeTrigger = system.settings('trigger');

    // 面板 SETTINGS_META 允许 thetaMin = 0（min: 0），但触发器要求 ≥ 1e-3。
    const rejected = await system.updateSettings('trigger', { thetaMin: 0 });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /thetaMin/u, '错误必须指名越界字段');

    assert.equal(await readFile(settingsPath(wikiDir), 'utf8'), before, '非法补丁不得落盘');
    assert.deepEqual(system.settings('trigger'), beforeTrigger, '运行态不得变化');
    assert.equal((await readSettingsOverrides(wikiDir)).trigger, undefined, '覆盖层里不得出现 trigger 段');
  } finally {
    system.dispose();
    await cleanup(wikiDir);
  }
});

test('SETTINGS-GUARD-02: coolingRatioThreshold >= burstMultiplier 被拒（单字段与成对两条路径）', async () => {
  const wikiDir = await makeWiki();
  const { system } = await bootGuard(wikiDir);
  try {
    const before = system.settings('trigger');
    // ① 只抬回落倍率：默认 burstMultiplier 2.5，cooling 3 会抹掉迟滞区间。
    const alone = await system.updateSettings('trigger', { coolingRatioThreshold: 3 });
    assert.equal(alone.ok, false);
    assert.match(alone.error, /coolingRatioThreshold/u);

    // ② 同一补丁里成对越界（字段级都合法：cooling ∈ [1,5]、burst ∈ [1,20]）。
    const pair = await system.updateSettings('trigger', { burstMultiplier: 2, coolingRatioThreshold: 2 });
    assert.equal(pair.ok, false, '相等同样非法（必须严格小于）');
    assert.match(pair.error, /burstMultiplier/u);

    assert.deepEqual(system.settings('trigger'), before, '被拒后运行态保持原值');
    assert.equal((await readSettingsOverrides(wikiDir)).trigger, undefined, '被拒后不落盘');
  } finally {
    system.dispose();
    await cleanup(wikiDir);
  }
});

test('SETTINGS-GUARD-03: 合法补丁 200 且落盘（跨字段约束被满足）', async () => {
  const wikiDir = await makeWiki();
  const { system } = await bootGuard(wikiDir);
  try {
    const accepted = await system.updateSettings('trigger', {
      coolingRatioThreshold: 1.5,
      burstMultiplier: 4,
      thetaMin: 12,
    });
    assert.equal(accepted.ok, true);
    assert.equal(accepted.value.coolingRatioThreshold, 1.5);
    assert.equal(accepted.value.burstMultiplier, 4);
    assert.equal(accepted.value.thetaMin, 12);
    assert.equal(system.settings('trigger').thetaMin, 12, '合并读取即时生效');

    const raw = JSON.parse(await readFile(settingsPath(wikiDir), 'utf8'));
    assert.deepEqual(raw.sections.trigger, { coolingRatioThreshold: 1.5, burstMultiplier: 4, thetaMin: 12 });
    assert.deepEqual(await readSettingsOverrides(wikiDir), { trigger: raw.sections.trigger });
  } finally {
    system.dispose();
    await cleanup(wikiDir);
  }
});

test('SETTINGS-GUARD-04: POST /api/settings 对合并后非法补丁返回 400（不是 500）', async () => {
  const wikiDir = await makeWiki();
  const { system, request } = await bootGuard(wikiDir);
  try {
    await writeSettingsOverrides(wikiDir, 'query', { cardMaxHeight: 7000 });
    const before = await readFile(settingsPath(wikiDir), 'utf8');

    const rejected = guardKoaCtx({ body: { section: 'trigger', patch: { thetaMin: 0 } } });
    await request('POST /patchouli/api/settings', rejected);
    assert.equal(rejected.status, 400, '合并后非法必须是 400');
    assert.equal(rejected.body.ok, false);
    assert.match(rejected.body.error, /thetaMin/u);
    assert.equal(await readFile(settingsPath(wikiDir), 'utf8'), before, '400 时文件不得变化');

    const accepted = guardKoaCtx({ body: { section: 'trigger', patch: { thetaMin: 15, burstMultiplier: 3 } } });
    await request('POST /patchouli/api/settings', accepted);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.ok, true);
    const stored = JSON.parse(await readFile(settingsPath(wikiDir), 'utf8'));
    assert.equal(stored.sections.trigger.thetaMin, 15, '合法补丁必须落盘');
    assert.equal(stored.sections.query.cardMaxHeight, 7000, '写入其他段不得抹掉既有覆盖');
  } finally {
    system.dispose();
    await cleanup(wikiDir);
  }
});

test('SETTINGS-GUARD-05: 预置坏 settings.json → 构造不抛、回落 config 并告警', async () => {
  const wikiDir = await makeWiki();
  const warnings = [];
  const logger = { info: () => {}, warn: (message) => warnings.push(message), error: () => {} };
  const file = settingsPath(wikiDir);
  try {
    await mkdir(path.dirname(file), { recursive: true });

    // ① thetaMin = 0（面板曾允许的合法单字段）+ 同一段里的合法键：整段丢弃。
    await writeFile(
      file,
      JSON.stringify({ version: 1, sections: { trigger: { thetaMin: 0, maxBufferMessages: 900 } } }),
      'utf8',
    );
    const config = Config({ storage: { wikiDir }, advanced: { trigger: { maxBufferMessages: 777 } } });
    const system = new PatchouliKnowledgeSystem(config, logger);
    try {
      await system.ready;
      assert.equal(system.settings('trigger').thetaMin, 20, 'thetaMin 回落 config 默认值');
      assert.equal(system.settings('trigger').maxBufferMessages, 777, '坏段整段丢弃，同段的合法键也不生效');
      assert.equal(system.detector.size, 0, '触发器必须构造成功（没有任何启动期异常）');
      assert.ok(
        warnings.some((message) => /settings\.json 的 trigger 段合并后非法/u.test(message)),
        `必须留下自愈告警，实际 ${JSON.stringify(warnings)}`,
      );
    } finally {
      system.dispose();
    }

    // ② 迟滞区间失效的成对坏值：同样整段丢弃。
    await writeFile(
      file,
      JSON.stringify({ version: 1, sections: { trigger: { burstMultiplier: 2, coolingRatioThreshold: 2.5 } } }),
      'utf8',
    );
    const second = new PatchouliKnowledgeSystem(Config({ storage: { wikiDir } }), logger);
    try {
      await second.ready;
      assert.equal(second.settings('trigger').burstMultiplier, 2.5, '回落 config 默认倍率');
      assert.equal(second.settings('trigger').coolingRatioThreshold, 1.1, '回落 config 默认回落倍率');
    } finally {
      second.dispose();
    }
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-GUARD-06: 坏文件在下一次合法保存时被就地修复', async () => {
  const wikiDir = await makeWiki();
  const warnings = [];
  const logger = { info: () => {}, warn: (message) => warnings.push(message), error: () => {} };
  const file = settingsPath(wikiDir);
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({ version: 1, sections: { trigger: { thetaMin: 0, maxBufferMessages: 900 }, topics: { hour: 6 } } }),
      'utf8',
    );

    const system = new PatchouliKnowledgeSystem(Config({ storage: { wikiDir } }), logger);
    try {
      await system.ready;
      const accepted = await system.updateSettings('trigger', { rhoMin: 1.6 });
      assert.equal(accepted.ok, true);

      const raw = JSON.parse(await readFile(file, 'utf8'));
      assert.equal('thetaMin' in raw.sections.trigger, false, '坏键必须从文件里消失');
      assert.equal(raw.sections.trigger.rhoMin, 1.6, '本次合法补丁必须落盘');
      assert.equal(raw.sections.topics.hour, 6, '其他段（含合法段）不得被牵连');
      assert.equal(system.settings('trigger').thetaMin, 20);
    } finally {
      system.dispose();
    }
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-GUARD-07: 文件里的旧覆盖与本次补丁冲突时拒绝写入（400，文件不变）', async () => {
  const wikiDir = await makeWiki();
  const { system, request } = await bootGuard(wikiDir);
  const file = settingsPath(wikiDir);
  try {
    await system.ready;
    // 绕过面板直接改文件（等价于外部编辑器 / 另一个进程）：内存快照看不到这个值。
    await writeFile(
      file,
      JSON.stringify({ version: 1, sections: { trigger: { coolingRatioThreshold: 2 } } }),
      'utf8',
    );
    const before = await readFile(file, 'utf8');

    // 内存里的合并值（config burstMultiplier 2.5 ⊕ 补丁 1.5）合法；落盘时才与文件里的 2 撞车。
    const rejected = guardKoaCtx({ body: { section: 'trigger', patch: { burstMultiplier: 1.5 } } });
    await request('POST /patchouli/api/settings', rejected);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.ok, false);
    assert.match(rejected.body.error, /coolingRatioThreshold/u, '400 文案必须按文件里的真实值给出');
    assert.equal(await readFile(file, 'utf8'), before, '冲突时不得写盘');
    assert.equal(system.settings('trigger').burstMultiplier, 2.5, '冲突时运行态保持 config 值');

    // 冲突后内存快照已与文件对齐：再提一个真正合法的补丁就正常落地。
    const accepted = await system.updateSettings('trigger', { burstMultiplier: 3 });
    assert.equal(accepted.ok, true);
    const stored = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(stored.sections.trigger.burstMultiplier, 3);
    assert.equal(stored.sections.trigger.coolingRatioThreshold, 2, '旧值本身合法，必须保留');
    assert.equal(system.settings('trigger').burstMultiplier, 3);
  } finally {
    system.dispose();
    await cleanup(wikiDir);
  }
});

test('SETTINGS-GUARD-08: 密钥只出空串 + secretConfigured；空串写入不修改，非空才覆盖', async () => {
  const wikiDir = await makeWiki();
  const { system, request } = await bootGuard(wikiDir);
  try {
    const first = guardKoaCtx();
    await request('GET /patchouli/api/settings', first);
    assert.equal(first.body.sections.media.apiKey, '');
    assert.equal(first.body.sections.judge.apiKey, '');
    assert.deepEqual(first.body.sections.media.secretConfigured, { apiKey: false });
    assert.deepEqual(first.body.sections.judge.secretConfigured, { apiKey: false });
    assert.equal('secretConfigured' in first.body.sections.trigger, false, '非密钥段不得凭空多出字段');

    const saved = await system.updateSettings('media', { apiKey: 'media-secret-1' });
    assert.equal(saved.ok, true);
    assert.equal(saved.value.apiKey, '', 'POST 回包同样不得回显明文');
    assert.deepEqual(saved.value.secretConfigured, { apiKey: true });
    assert.equal(
      JSON.parse(await readFile(settingsPath(wikiDir), 'utf8')).sections.media.apiKey,
      'media-secret-1',
      '磁盘必须存真值（运行态要用）',
    );
    assert.equal(system.settings('media').apiKey, 'media-secret-1', '运行态不得被打码');

    const second = guardKoaCtx();
    await request('GET /patchouli/api/settings', second);
    assert.equal(second.body.sections.media.apiKey, '');
    assert.deepEqual(second.body.sections.media.secretConfigured, { apiKey: true });
    assert.ok(!JSON.stringify(second.body).includes('media-secret-1'), '响应体任何位置都不得出现明文');

    // 面板把空串原样回传：等同「不修改」，不得把已配置密钥冲掉。
    const noop = await system.updateSettings('media', { apiKey: '', lowWater: 7 });
    assert.equal(noop.ok, true);
    assert.deepEqual(noop.value.secretConfigured, { apiKey: true });
    const afterNoop = JSON.parse(await readFile(settingsPath(wikiDir), 'utf8'));
    assert.equal(afterNoop.sections.media.apiKey, 'media-secret-1');
    assert.equal(afterNoop.sections.media.lowWater, 7, '同补丁的其他字段照常落盘');

    // 非空才覆盖。
    const replaced = await system.updateSettings('judge', { apiKey: 'judge-secret-1' });
    assert.equal(replaced.ok, true);
    assert.equal(
      JSON.parse(await readFile(settingsPath(wikiDir), 'utf8')).sections.judge.apiKey,
      'judge-secret-1',
    );
  } finally {
    system.dispose();
    await cleanup(wikiDir);
  }
});

test('SETTINGS-GUARD-09: settings.json 落盘权限 0600（Windows 无 POSIX 权限位，跳过）', { skip: process.platform === 'win32' }, async () => {
  const wikiDir = await makeWiki();
  try {
    await writeSettingsOverrides(wikiDir, 'media', { apiKey: 'k1' });
    assert.equal((await stat(settingsPath(wikiDir))).mode & 0o777, 0o600, '首次落盘必须 0600');

    // 覆盖写（temp + rename）同样保持 0600。
    await writeSettingsOverrides(wikiDir, 'query', { cardMaxHeight: 6000 });
    assert.equal((await stat(settingsPath(wikiDir))).mode & 0o777, 0o600, '覆写后仍须 0600');
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-GUARD-10: 字符串长度上限 / 控制字符 / URL 形态在字段级就 400', async () => {
  const wikiDir = await makeWiki();
  const { system } = await bootGuard(wikiDir);
  try {
    // 长度上限：secret 512 / URL 2048 / media.dir 512
    const tooLongDir = validateSettingsPatch('media', { dir: 'a'.repeat(513) });
    assert.equal(tooLongDir.ok, false);
    assert.match(tooLongDir.error, /media\.dir/u);
    assert.equal(validateSettingsPatch('media', { dir: 'a'.repeat(512) }).ok, true);
    assert.equal(validateSettingsPatch('media', { apiKey: 'k'.repeat(512) }).ok, true);
    assert.equal(validateSettingsPatch('media', { apiKey: 'k'.repeat(513) }).ok, false);
    assert.equal(validateSettingsPatch('judge', { baseURL: `https://x.example/${'a'.repeat(2048)}` }).ok, false);

    // 控制字符（含换行 / 制表 / NUL）
    for (const bad of ['a\nb', 'a\tb', 'a\u0000b', 'a\u007fb']) {
      const rejected = validateSettingsPatch('media', { dir: bad });
      assert.equal(rejected.ok, false, `${JSON.stringify(bad)} 必须被拒绝`);
      assert.match(rejected.error, /控制字符/u);
    }

    // URL 形态：只接受 http(s) 绝对地址且无 userinfo；留空 = 用默认值
    for (const bad of ['ftp://x.example', 'javascript:alert(1)', 'not a url', 'https://user:pw@x.example']) {
      const rejected = validateSettingsPatch('judge', { baseURL: bad });
      assert.equal(rejected.ok, false, `${bad} 必须被拒绝`);
    }
    for (const good of ['https://judge.example/v1', 'http://127.0.0.1:11434', '']) {
      assert.equal(validateSettingsPatch('judge', { baseURL: good }).ok, true, `${good || '空串'} 必须通过`);
    }

    // 系统级：400 且文件不变
    assert.equal((await system.updateSettings('query', { cardMaxHeight: 6800 })).ok, true);
    const before = await readFile(settingsPath(wikiDir), 'utf8');
    const rejected = await system.updateSettings('media', { imageSource: 'ftp://x.example/a' });
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /imageSource/u);
    assert.equal(await readFile(settingsPath(wikiDir), 'utf8'), before, '被拒补丁不得落盘');
  } finally {
    system.dispose();
    await cleanup(wikiDir);
  }
});

test('SETTINGS-GUARD-11: 旧文件里的明文密钥 → GET 不回显，但运行态照旧使用', async () => {
  const wikiDir = await makeWiki();
  const warnings = [];
  const logger = { info: () => {}, warn: (message) => warnings.push(message), error: () => {} };
  const file = settingsPath(wikiDir);
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        sections: {
          media: { apiKey: 'legacy-media-key', lowWater: 9 },
          judge: { enabled: true, apiKey: 'legacy-judge-key', baseURL: 'http://127.0.0.1:11434' },
        },
      }),
      'utf8',
    );

    const system = new PatchouliKnowledgeSystem(
      Config({ storage: { wikiDir }, security: { apiToken: GUARD_API_TOKEN } }),
      logger,
    );
    try {
      await system.ready;
      assert.deepEqual(warnings, [], '合法旧文件不得触发自愈告警');

      // 运行态 / 合并值仍是真值（功能不能被打码弄坏）。
      assert.equal(system.settings('media').apiKey, 'legacy-media-key');
      assert.equal(system.settings('judge').apiKey, 'legacy-judge-key');
      assert.equal(system.settings('judge').enabled, true);

      const { router, request } = createGuardRouterDouble();
      registerWebUi({ router }, system, '/patchouli');
      const ctx = guardKoaCtx();
      await request('GET /patchouli/api/settings', ctx);
      assert.equal(ctx.body.sections.media.apiKey, '');
      assert.equal(ctx.body.sections.judge.apiKey, '');
      assert.deepEqual(ctx.body.sections.media.secretConfigured, { apiKey: true });
      assert.deepEqual(ctx.body.sections.judge.secretConfigured, { apiKey: true });
      const serialized = JSON.stringify(ctx.body);
      assert.ok(!serialized.includes('legacy-media-key'));
      assert.ok(!serialized.includes('legacy-judge-key'));
    } finally {
      system.dispose();
    }
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-12: 绑定迁移只做一次——删光绑定后重启也不重新解析同名相册', async () => {
  const wikiDir = await makeWiki();
  const rows = [{ source: '100', targets: ['周报相册'], entry: true, weekly: false }];
  try {
    // ① 首轮迁移：绑定表与迁移标记同一次原子写。
    assert.equal(await readTargetBindingMigration(wikiDir), false, '文件不存在 = 从未迁移');
    assert.deepEqual(await writeTargetBindings(wikiDir, { 周报相册: '100/A1' }), { 周报相册: '100/A1' });
    assert.equal(await readTargetBindingMigration(wikiDir), true);
    const first = JSON.parse(await readFile(settingsPath(wikiDir), 'utf8'));
    assert.equal(first.bindingMigration, 1, '标记必须与绑定表同一次落盘');
    assert.deepEqual(first.targetBindings, { 周报相册: '100/A1' });

    // ② 面板把绑定删空（行里的名字保留，等用户重选）：标记必须留着。
    await writeSubscriptionOverride(wikiDir, rows, {});
    assert.deepEqual(await readTargetBindings(wikiDir), {});
    assert.equal(await readTargetBindingMigration(wikiDir), true, '删空绑定 ≠ 从未迁移（两者语义必须分开）');
    const cleared = JSON.parse(await readFile(settingsPath(wikiDir), 'utf8'));
    assert.equal(cleared.targetBindings, undefined, '空绑定表仍不写键');
    assert.equal(cleared.bindingMigration, 1);

    // ③ 重启后的首轮迁移：同名新相册出现了也不得自动绑定（收件人绝不悄悄换主）。
    const before = await readFile(settingsPath(wikiDir), 'utf8');
    assert.deepEqual(
      await writeTargetBindings(wikiDir, { 周报相册: '200/B9' }),
      {},
      '迁移已完成 → 迁移写入被拒绝、不落盘',
    );
    assert.equal(await readFile(settingsPath(wikiDir), 'utf8'), before, '文件必须原样');
    assert.deepEqual(await readTargetBindings(wikiDir), {}, '绑定保持为空：停投 + 面板提示重选');

    // ④ 升级前的文件没有标记：非空绑定表本身就证明迁移发生过。
    const legacy = await makeWiki();
    try {
      const legacyFile = settingsPath(legacy);
      await mkdir(path.dirname(legacyFile), { recursive: true });
      await writeFile(
        legacyFile,
        JSON.stringify({ version: 1, targetBindings: { 周报相册: '100/A1' } }),
        'utf8',
      );
      assert.equal(await readTargetBindingMigration(legacy), true, '有绑定 = 已迁移');
      assert.deepEqual(await writeTargetBindings(legacy, { 周报相册: '200/B9' }), { 周报相册: '100/A1' });
    } finally {
      await cleanup(legacy);
    }
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-19: 迁移之后再写绑定表（启动期补绑）——无变化不落盘，新名字照常写入', async () => {
  const wikiDir = await makeWiki();
  try {
    assert.deepEqual(await writeTargetBindings(wikiDir, { 知识库: '100/A1' }), { 知识库: '100/A1' });
    const first = await readFile(settingsPath(wikiDir), 'utf8');

    // 每次重载都会调用：表没变化 → 原样返回、不重写文件。
    assert.deepEqual(await writeTargetBindings(wikiDir, { 知识库: '100/A1' }), { 知识库: '100/A1' });
    assert.equal(await readFile(settingsPath(wikiDir), 'utf8'), first, '无变化不得重写文件');

    // Console 里新加的目标名补绑：整表写入，迁移标记保持。
    assert.deepEqual(await writeTargetBindings(wikiDir, { 知识库: '100/A1', 新相册: '200/B9' }), {
      知识库: '100/A1',
      新相册: '200/B9',
    });
    assert.deepEqual(await readTargetBindings(wikiDir), { 知识库: '100/A1', 新相册: '200/B9' });
    assert.equal(JSON.parse(await readFile(settingsPath(wikiDir), 'utf8')).bindingMigration, 1);

    // 有标记 + 空表 = 用户把绑定删光了：补绑不得把同名相册猜回来（破坏性用例见 -12 ③）。
    await writeSubscriptionOverride(wikiDir, [], {});
    assert.deepEqual(await writeTargetBindings(wikiDir, { 知识库: '200/B9' }), {});
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-13: 读不懂的 settings.json 拒绝写入（文件原样），ENOENT 正常新建', async () => {
  const wikiDir = await makeWiki();
  const file = settingsPath(wikiDir);
  try {
    await mkdir(path.dirname(file), { recursive: true });

    // ① JSON 损坏：读路径宽松（插件必须起得来、留一次告警），写路径拒绝。
    const corrupt = '{"version":1,"sections":{"trigger":{"maxBufferMessages":';
    await writeFile(file, corrupt, 'utf8');
    assert.deepEqual(await readSettingsOverrides(wikiDir), {}, '读路径按空表降级');
    const warnings = [];
    assert.deepEqual(await readSettingsOverrides(wikiDir, { warn: (message) => warnings.push(message) }), {});
    assert.equal(warnings.length, 1, '启动读路径必须留下一次告警');
    assert.match(warnings[0], /无法解析/u);
    assert.ok(!warnings[0].includes('\n'), '告警必须是单行');

    await assert.rejects(
      writeSettingsOverrides(wikiDir, 'trigger', { maxBufferMessages: 800 }),
      (error) => error instanceof SettingsDocumentError && /已拒绝写入/u.test(error.message),
      '一次单段保存不得把整份设置抹成只剩该段',
    );
    assert.equal(await readFile(file, 'utf8'), corrupt, '被拒写入不得改动文件字节');
    await assert.rejects(
      writeSubscriptionOverride(wikiDir, [], {}),
      (error) => error instanceof SettingsDocumentError,
    );
    await assert.rejects(
      writeTargetBindings(wikiDir, { 周报相册: '100/A1' }),
      (error) => error instanceof SettingsDocumentError,
    );
    assert.equal(await readFile(file, 'utf8'), corrupt, '失败路径一律不写盘');

    // ② 版本不符 = 不认识的格式：同样拒绝覆写。
    const v2 = JSON.stringify({ version: 2, sections: { trigger: { maxBufferMessages: 700 } } });
    await writeFile(file, v2, 'utf8');
    await assert.rejects(
      writeSettingsOverrides(wikiDir, 'trigger', { maxBufferMessages: 800 }),
      /version 不是 1/u,
    );
    assert.equal(await readFile(file, 'utf8'), v2);

    // ③ 文件不存在（ENOENT）才允许新建，新建后一切照旧。
    await rm(file, { force: true });
    assert.deepEqual(await writeSettingsOverrides(wikiDir, 'trigger', { maxBufferMessages: 800 }), {
      trigger: { maxBufferMessages: 800 },
    });
    assert.deepEqual(await readSettingsOverrides(wikiDir), { trigger: { maxBufferMessages: 800 } });

    // ④ 修好文件（合法 JSON）之后可以继续写，旧内容不被抹掉。
    await writeFile(file, JSON.stringify({ version: 1, sections: { topics: { hour: 6 } } }), 'utf8');
    await writeSettingsOverrides(wikiDir, 'query', { cardMaxHeight: 7000 });
    const healed = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(healed.sections.topics.hour, 6, '合法文件里的其他段必须保留');
    assert.equal(healed.sections.query.cardMaxHeight, 7000);
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-14: 改 topics 段必须重排主题调度器，其他段与同值写入不重排', async () => {
  const wikiDir = await makeWiki();
  try {
    const system = new PatchouliKnowledgeSystem(Config({ storage: { wikiDir } }), quiet);
    try {
      await system.ready;
      let reschedules = 0;
      // 调度器接口只用到 reschedule：这里挂一个记账桩，断言的是「何时重排」。
      system.attachTopicScheduler({
        reschedule: () => {
          reschedules += 1;
        },
      });

      assert.equal((await system.updateSettings('query', { cardMaxHeight: 7200 })).ok, true);
      assert.equal(reschedules, 0, '与主题无关的段不得重排定时器');

      assert.equal((await system.updateSettings('topics', { minute: 30 })).ok, true);
      assert.equal(reschedules, 1, '改 hour/minute 必须按新值重排');
      assert.equal(system.topicConfig.minute, 30, '调度器持有的实时引用同源');

      assert.equal((await system.updateSettings('topics', { minute: 30 })).ok, true);
      assert.equal(reschedules, 1, '写入相同值不得重排');

      assert.equal((await system.updateSettings('topics', { enabled: false })).ok, true);
      assert.equal(reschedules, 2, '禁用同样要重排（只清定时器，不再排）');

      // 旧写入口（`POST /api/topics/settings`）走 updateTopicSettings：同样必须重排。
      const legacy = await system.updateTopicSettings({ minute: 45 });
      assert.equal(legacy.minute, 45);
      assert.equal(reschedules, 3, '旧写入口不得绕过定时器重排');
    } finally {
      system.dispose();
    }
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-15: 保存 media.dir 后素材池立即换扫描根', async () => {
  const wikiDir = await makeWiki();
  const firstDir = path.join(wikiDir, 'media-a');
  const secondDir = path.join(wikiDir, 'media-b');
  try {
    const system = new PatchouliKnowledgeSystem(
      Config({ storage: { wikiDir }, media: { dir: firstDir } }),
      quiet,
    );
    try {
      await system.ready;
      await mkdir(path.join(firstDir, 'image', 'pending'), { recursive: true });
      await writeFile(path.join(firstDir, 'image', 'pending', 'a-01.png'), 'png');
      assert.deepEqual(await system.media.stats('image'), { pending: 1, used: 0 });

      const saved = await system.updateSettings('media', { dir: secondDir });
      assert.equal(saved.ok, true);
      await mkdir(path.join(secondDir, 'image', 'pending'), { recursive: true });
      await writeFile(path.join(secondDir, 'image', 'pending', 'b-01.png'), 'png');
      assert.deepEqual(
        await system.media.stats('image'),
        { pending: 1, used: 0 },
        '必须在新的扫描根下统计（旧目录里那条不该再算进来）',
      );

      // 清空新根 → 归零：证明读的确实是新目录，而不是把旧目录的结果缓存下来。
      await rm(path.join(secondDir, 'image'), { recursive: true, force: true });
      assert.deepEqual(await system.media.stats('image'), { pending: 0, used: 0 });
    } finally {
      system.dispose();
    }
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-16: 策略与绑定表同一次原子写；坏文档读空、写拒绝', async () => {
  const wikiDir = await makeWiki();
  const key = '200\u0000100/A1';
  const policy = { entryCron: '0 22 * * *', weeklyCron: '0 9 * * 1', perDay: 3, perWeek: 1 };
  try {
    // ① 并发写：策略与绑定表共用同一个文件、同一条串行链，两个键必须同时存在。
    const [policies, bindings] = await Promise.all([
      writeTargetPolicies(wikiDir, { [key]: policy }),
      writeTargetBindings(wikiDir, { 周报相册: '100/A1' }),
    ]);
    assert.deepEqual(policies, { [key]: policy });
    assert.deepEqual(bindings, { 周报相册: '100/A1' });

    const raw = JSON.parse(await readFile(settingsPath(wikiDir), 'utf8'));
    assert.equal(raw.version, 1);
    assert.deepEqual(raw.policies, { [key]: policy }, '并发写不得互相抹掉');
    assert.deepEqual(raw.targetBindings, { 周报相册: '100/A1' });
    assert.equal(raw.bindingMigration, 1, '绑定表与迁移标记仍是同一次落盘');
    assert.deepEqual(await readTargetPolicies(wikiDir), { [key]: policy });

    // ② 标量段 / 订阅表写入必须原样保留策略（单文档读改写）：新订阅表仍引用该目标。
    await writeSettingsOverrides(wikiDir, 'query', { cardMaxHeight: 7200 });
    await writeSubscriptionOverride(wikiDir, [
      { source: '100', targets: ['@chat'], entry: true, weekly: false },
      { source: '200', targets: ['100/A1'], entry: true, weekly: false },
    ]);
    assert.deepEqual(await readTargetPolicies(wikiDir), { [key]: policy });
    assert.deepEqual(await readTargetBindings(wikiDir), { 周报相册: '100/A1' });

    // ③ 清洗：坏 cron / 非法键 / 旧形状一律丢弃，合法的留下；全空 = 删除键（没有策略）。
    const chatKey = '300\u0000@chat:300';
    const chatPolicy = { entryCron: '0 9 * * 1', weeklyCron: '0 20 * * 5', perDay: 5, perWeek: 0 };
    const cleaned = await writeTargetPolicies(wikiDir, {
      [key]: { ...policy, entryCron: '25:00-26:00' },
      '*\u0000100/A1': policy,
      '100/A1': policy,
      200: policy,
      [chatKey]: chatPolicy,
    });
    assert.deepEqual(cleaned, { [chatKey]: chatPolicy }, '非法项一律丢弃');

    assert.deepEqual(await writeTargetPolicies(wikiDir, { [key]: { ...policy, weeklyCron: 'nope' } }), {});
    assert.equal(
      JSON.parse(await readFile(settingsPath(wikiDir), 'utf8')).policies,
      undefined,
      '空表与键缺失同一语义：不写键',
    );

    // ④ cron 归一到同一份文本（去空白）；缺省字段补齐为 '' / 0。
    assert.deepEqual(
      await writeTargetPolicies(wikiDir, { [chatKey]: { entryCron: ' 0 22 * * * ', perDay: 2 } }),
      {
        [chatKey]: { entryCron: '0 22 * * *', weeklyCron: '', perDay: 2, perWeek: 0 },
      },
    );

    // ⑤ 坏文档：读路径空表（绝不带病运行），写路径拒绝且文件字节不变。
    const file = settingsPath(wikiDir);
    const corrupt = `{"version":1,"policies":{"${chatKey.replace('\u0000', '\\u0000')}":`;
    await writeFile(file, corrupt, 'utf8');
    assert.deepEqual(await readTargetPolicies(wikiDir), {});
    await assert.rejects(
      writeTargetPolicies(wikiDir, { [key]: policy }),
      (error) => error instanceof SettingsDocumentError && /已拒绝写入/u.test(error.message),
      '坏文件下一次保存不得把整份设置抹掉',
    );
    assert.equal(await readFile(file, 'utf8'), corrupt, '被拒写入不得改动文件字节');
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-17: /api/settings 只读展示 policies（数组形状）；整表写入收口成 400', async () => {
  const wikiDir = await makeWiki();
  const key = '200\u0000100/A1';
  const policy = { entryCron: '0 22 * * *', weeklyCron: '0 9 * * 1', perDay: 3, perWeek: 1 };
  try {
    // 绑定表先落盘：面板的目标清单取**稳定地址**，不是可读名。
    await writeTargetBindings(wikiDir, { 周报相册: '100/A1' });
    const system = new PatchouliKnowledgeSystem(
      Config({
        storage: { wikiDir },
        security: { apiToken: GUARD_API_TOKEN },
        subscriptions: [{ source: '200', targets: ['@chat'], entry: true, weekly: false }],
      }),
      quiet,
    );
    try {
      await system.ready;
      const { router, request } = createGuardRouterDouble();
      registerWebUi({ router }, system, '/patchouli');

      const getCtx = guardKoaCtx();
      await request('GET /patchouli/api/settings', getCtx);
      assert.equal(getCtx.status, 200);
      assert.deepEqual(getCtx.body.policies, [], '未配置 = 空数组');
      assert.deepEqual(getCtx.body.targets, ['100/A1', '@chat:200'], '绑定表的稳定地址 + 每个投递 @chat 的行');

      // 整表写入只认 `/api/policies`（逐项 upsert）：`/api/settings` 连合法整表也不收。
      for (const patch of [{ [key]: policy }, { '*\u0000100/A1': policy }, null]) {
        const postCtx = guardKoaCtx({ body: { section: 'policies', patch } });
        await request('POST /patchouli/api/settings', postCtx);
        assert.equal(postCtx.status, 400, `${JSON.stringify(patch)} 必须 400`);
        assert.equal(postCtx.body.ok, false);
        assert.match(postCtx.body.error, /\/api\/policies/u);
      }
      assert.deepEqual(await readTargetPolicies(wikiDir), {}, '400 不得改动文件');

      // 只读展示照旧：逐项写入的策略，面板读得到（键拆成 source + target）。
      await writeTargetPolicies(wikiDir, { [key]: policy });
      const after = guardKoaCtx();
      await request('GET /patchouli/api/settings', after);
      assert.deepEqual(after.body.policies, [
        {
          source: '200',
          target: '100/A1',
          entryCron: '0 22 * * *',
          weeklyCron: '0 9 * * 1',
          perDay: 3,
          perWeek: 1,
        },
      ]);
      assert.deepEqual(after.body.targets, ['100/A1', '@chat:200']);

      // 标量段保存不受收口影响。
      const queryCtx = guardKoaCtx({ body: { section: 'query', patch: { cardMaxHeight: 7300 } } });
      await request('POST /patchouli/api/settings', queryCtx);
      assert.equal(queryCtx.status, 200, '原有标量段保存路径不得被 policies 分支影响');
      assert.equal((await readSettingsOverrides(wikiDir)).query.cardMaxHeight, 7300);
    } finally {
      system.dispose();
    }
  } finally {
    await cleanup(wikiDir);
  }
});

test('SETTINGS-STORE-18: 删订阅目标 / 删行时同一次落盘清掉孤儿策略，不再占 256 项上限', async () => {
  const wikiDir = await makeWiki();
  const policy = { entryCron: '0 22 * * *', weeklyCron: '', perDay: 0, perWeek: 0 };
  const keptKey = '100\u0000100/A1';
  const chatKey = '100\u0000@chat:100';
  const droppedTargetKey = '100\u0000100/A2';
  const droppedRowKey = '300\u0000300/A9';
  try {
    // ① 两条行 · 三个目标：策略与绑定表一起落盘。
    await writeSubscriptionOverride(
      wikiDir,
      [
        { source: '100', targets: ['@chat', '周报相册', '已删相册'], entry: true, weekly: false },
        { source: '300', targets: ['300/A9'], entry: true, weekly: false },
      ],
      { 周报相册: '100/A1', 已删相册: '100/A2' },
    );
    await writeTargetPolicies(wikiDir, {
      [keptKey]: policy,
      [chatKey]: policy,
      [droppedTargetKey]: policy,
      [droppedRowKey]: policy,
    });

    // ② 删掉一个目标（名字也从绑定表消失）+ 删掉一整行：这两项已经没有标签能打开。
    await writeSubscriptionOverride(wikiDir, [{ source: '100', targets: ['@chat', '周报相册'], entry: true, weekly: false }], {
      周报相册: '100/A1',
    });
    assert.deepEqual(
      await readTargetPolicies(wikiDir),
      { [keptKey]: policy, [chatKey]: policy },
      '同一次落盘清掉孤儿策略，仍被引用的策略原样保留',
    );

    // ③ 相册暂时探不到 → 名字还在行里、绑定掉了：策略必须留住（重新绑回同一地址时还该生效）。
    await writeSubscriptionOverride(wikiDir, [{ source: '100', targets: ['@chat', '周报相册'], entry: true, weekly: false }], {});
    assert.deepEqual(
      await readTargetPolicies(wikiDir),
      { [keptKey]: policy, [chatKey]: policy },
      '掉绑但名字仍在行里 → 不算孤儿（沿用上一次绑定）',
    );

    // ④ 上限：孤儿项能堆满 256 项，之后新策略保存 400；清掉后必须能重新保存。
    const full = {};
    for (let index = 0; index < MAX_TARGET_POLICIES; index += 1) full[`400\u0000400/A${index}`] = policy;
    assert.equal(Object.keys(await writeTargetPolicies(wikiDir, full)).length, MAX_TARGET_POLICIES);
    await assert.rejects(
      patchTargetPolicy(wikiDir, '500\u0000500/A1', { perDay: 1 }),
      (error) => error instanceof SettingsConflictError,
      '孤儿项堆满上限时新策略确实保存不了',
    );

    await writeSubscriptionOverride(wikiDir, [{ source: '100', targets: ['@chat', '周报相册'], entry: true, weekly: false }], {
      周报相册: '100/A1',
    });
    assert.deepEqual(await readTargetPolicies(wikiDir), {}, '一整表孤儿项一次性清空');
    const accepted = await patchTargetPolicy(wikiDir, '500\u0000500/A1', { perDay: 1 });
    assert.equal(accepted.ok, true, '清掉孤儿后新策略不再被上限挡住');
  } finally {
    await cleanup(wikiDir);
  }
});
