import test from 'node:test';
import assert from 'node:assert/strict';

import { FANTASY_NAME_POOL, createMasker, maskPublicView } from '../lib/wiki/mask.js';

function makeView(overrides = {}) {
  return {
    id: '2026-11-10-mask',
    title: '脱敏主题',
    date: '2026-11-10',
    status: 'verified',
    tags: ['分类学'],
    summary: '摘要正文。',
    background: '',
    consensus: ['共识一'],
    divergence: ['分歧一'],
    quotes: [{ speaker: '张三', text: '原话。' }],
    sources: ['raw/sessions/2026-11-10-mask.json'],
    ...overrides,
  };
}

test('MASK-01: 同一 masker 内真实名多次映射恒定', () => {
  const masker = createMasker('stable-seed');
  const first = masker.maskName('张三');
  assert.ok(FANTASY_NAME_POOL.includes(first), '假名应来自内置角色池');
  assert.notEqual(first, '张三');
  for (let round = 0; round < 5; round += 1) assert.equal(masker.maskName('张三'), first);

  const twin = createMasker('stable-seed');
  assert.equal(twin.maskName('张三'), first, '同 seed 可复现同一映射');
  assert.equal(twin.maskName('李四'), masker.maskName('李四'));
  assert.notEqual(masker.maskName('李四'), first, '不同真实名不共用假名');
});

test('MASK-02: 不同 seed 洗牌不同，假名均来自角色池且互不重复', () => {
  const names = ['张三', '李四', '王五', '赵六', '钱七', '孙八', '周九', '吴十'];
  const alphaMasker = createMasker('alpha');
  const betaMasker = createMasker('beta');
  const alpha = names.map((name) => alphaMasker.maskName(name));
  const beta = names.map((name) => betaMasker.maskName(name));

  for (const alias of [...alpha, ...beta]) assert.ok(FANTASY_NAME_POOL.includes(alias), `${alias} 应来自角色池`);
  assert.equal(new Set(alpha).size, names.length, '同一 masker 内假名互不重复');
  assert.equal(new Set(beta).size, names.length, '同一 masker 内假名互不重复');
  assert.notDeepEqual(alpha, beta, '不同 seed 应洗出不同假名');
  assert.ok(FANTASY_NAME_POOL.length >= 40, '角色池至少 40 个');
  assert.equal(new Set(FANTASY_NAME_POOL).size, FANTASY_NAME_POOL.length, '角色池自身无重复');
});

test('MASK-03: 视图脱敏 participants / speaker / 支持者 / 质疑者且指代一致', () => {
  const view = makeView({
    participants: ['张三', '李四', '王五'],
    quotes: [{ speaker: '张三', text: '原文。' }],
    debate: [
      {
        viewpoint: '是否收敛',
        proponents: ['李四'],
        opponents: ['张三'],
        arguments: ['论据一'],
        counterArguments: ['反驳一'],
      },
    ],
    debateMatrix: [
      {
        viewpoint: '矩阵立场',
        proponents: ['王五'],
        opponents: ['李四'],
        arguments: ['矩阵论据'],
        counterArguments: ['矩阵反驳'],
      },
    ],
  });
  const masked = maskPublicView(view, createMasker('view-seed'));

  const aliasOf = new Map();
  for (const [index, real] of ['张三', '李四', '王五'].entries()) {
    const alias = masked.participants[index];
    assert.ok(FANTASY_NAME_POOL.includes(alias), `${alias} 应来自角色池`);
    aliasOf.set(real, alias);
  }

  assert.equal(masked.quotes[0].speaker, aliasOf.get('张三'));
  assert.equal(masked.debate[0].opponents[0], aliasOf.get('张三'));
  assert.equal(masked.debate[0].proponents[0], aliasOf.get('李四'));
  assert.equal(masked.debateMatrix[0].proponents[0], aliasOf.get('王五'));
  assert.equal(masked.debateMatrix[0].opponents[0], aliasOf.get('李四'));
  const serialized = JSON.stringify(masked);
  for (const real of ['张三', '李四', '王五']) assert.ok(!serialized.includes(real), `${real} 不得残留在视图里`);
});

test('MASK-04: @昵称 与 5–12 位号码被替换，伪号不等于原号且同号同伪号', () => {
  const masker = createMasker('number-seed');
  const alias = masker.maskName('张三');
  const text = '@张三 你好，QQ 123456789，群 987654321，重帖 123456789。';
  const masked = masker.maskText(text);

  assert.ok(masked.includes(`@${alias}`), '提及替换成同一假名');
  assert.ok(!masked.includes('@张三'));
  assert.ok(!masked.includes('123456789'));
  assert.ok(!masked.includes('987654321'));

  const pseudos = masked.match(/\d{5,12}/gu) ?? [];
  assert.equal(pseudos.length, 3, '三处号码都应替换为伪号');
  assert.equal(pseudos[0], pseudos[2], '同一个真实号永远得到同一伪号');
  assert.notEqual(pseudos[0], pseudos[1], '不同真实号得到不同伪号');
  assert.ok(pseudos.every((pseudo) => pseudo !== '123456789' && pseudo !== '987654321'));

  assert.equal(masker.maskText(''), '');
  assert.equal(masker.maskText('2026-11-10'), '2026-11-10', '四位年份不是号码');
  assert.equal(masker.maskText('编号 1234567890123'), '编号 1234567890123', '超过 12 位的长串不是独立号码');
});

test('MASK-05: maskPublicView 不改入参（深比较不变）、短名与空串不崩', () => {
  const view = makeView({
    participants: ['张三'],
    summary: '@张三 说 QQ 123456789 才是关键。',
  });
  const snapshot = structuredClone(view);
  const masked = maskPublicView(view);

  assert.notEqual(masked, view);
  assert.deepEqual(view, snapshot, '入参必须原样保留');
  assert.ok(!JSON.stringify(masked).includes('张三'));
  assert.ok(!JSON.stringify(masked).includes('123456789'));

  const masker = createMasker();
  assert.equal(masker.maskName(''), '');
  assert.equal(masker.maskName('   '), '   ');
  assert.doesNotThrow(() => masker.maskName('甲'));
  assert.equal(masker.maskText(''), '');

  const lean = maskPublicView({ ...makeView(), quotes: [], consensus: [], divergence: [], tags: [] });
  assert.equal(lean.id, '2026-11-10-mask');
  assert.deepEqual(lean.tags, []);
});

test('MASK-06: 伪号先扫全视图登记真实号码，后处理字段的真实号码不会被写成伪号', () => {
  // bug 现场：只扫引文时 12345678 会拿到伪号 P；若标题里真实写着 P，P 就成了「漏网的真实号码」。
  const pseudo = createMasker().maskText('联系 12345678');
  const candidate = (pseudo.match(/\d{5,12}/gu) ?? [])[0];
  assert.ok(candidate !== undefined && candidate !== '12345678', '前置探针必须产出伪号');

  const view = makeView({
    title: `关于 ${candidate} 的讨论`,
    quotes: [{ speaker: '张三', text: '联系 12345678 即可' }],
  });
  const masked = maskPublicView(view);
  const text = `${masked.title} ${masked.quotes[0].text}`;

  assert.ok(!text.includes('12345678'), '真实号码 12345678 不得出现在脱敏视图里');
  assert.ok(!text.includes(candidate), `伪号不得撞上后处理字段里的真实号码 ${candidate}`);
  const numbers = text.match(/\d{5,12}/gu) ?? [];
  assert.equal(numbers.length, 2, '两个号码都应被替换且各自独立');
  assert.notEqual(numbers[0], numbers[1], '两个号码不得映射到同一伪号');

  // 映射稳定：同一视图重复脱敏得到同一结果。
  assert.deepEqual(maskPublicView(view), masked);
});

test('MASK-07: 仅出现在参与名单、正文裸写的名字由 extraNames 覆盖（VMNXD 回归）', () => {
  // 线上事故：VMNXD 只被综述正文提到、没进金句 / 观点矩阵，
  // 视图契约又不携带 participants——必须由调用方把 record.participants 喂进来。
  const view = makeView({
    narrative: '讨论始于群友对阵容表现的强烈不满。VMNXD 直言该阵营在高难下几乎无法取胜。',
    quotes: [],
  });
  const masked = maskPublicView(view, createMasker('leak-seed'), ['VMNXD', 'VMNXD 1606987772', '7', 'fufuu']);

  assert.ok(!masked.narrative.includes('VMNXD'), '正文裸写的 VMNXD 必须被替换');
  // 复合昵称与其底名共享同一个假名（maskName 归一）。
  const masker = createMasker('leak-seed');
  assert.equal(masker.maskName('VMNXD 1606987772'), masker.maskName('VMNXD'));
});

test('MASK-08: 单字符 / 纯数字昵称不做裸替换，复合昵称底名归一', () => {
  const masker = createMasker('guard-seed');
  masker.reserveRealNames(['7', '123456', 'VMNXD 1606987772', '空庭流萤（B服天蓝色的海#9937）']);

  // `7` 若进裸替换表会把正文所有数字 7 换成假名——必须跳过。
  assert.equal(masker.maskText('第 7 回合，编号 7 号'), '第 7 回合，编号 7 号');
  // 纯数字昵称交给号码通道：5~12 位仍会被伪号化。
  assert.notEqual(masker.maskText('QQ 123456 上线'), 'QQ 123456 上线');
  // 复合昵称的裸写形态命中底名。
  const masked = masker.maskText('VMNXD 直言难度过高');
  assert.ok(!masked.includes('VMNXD'), 'VMNXD 底名必须命中');
  // 括号附注剥掉后底名归一。
  const masked2 = masker.maskText('空庭流萤 补充了数据');
  assert.ok(!masked2.includes('空庭流萤'), '括号附注昵称的底名必须命中');
});
