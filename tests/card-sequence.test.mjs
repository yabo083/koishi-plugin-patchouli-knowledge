import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { CardSequence } from '../lib/media/card-sequence.js';

const ROOT = path.resolve('projects/patchouli-knowledge/tmp/card-seq-test');

async function freshFile(name) {
  const dir = path.join(ROOT, name);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  return path.join(dir, 'card-seq.json');
}

test('CARDSEQ-01: 序号从 1 开始，按首次渲染顺序递增', async () => {
  const file = await freshFile('increment');
  const seq = new CardSequence({ file });
  assert.equal(await seq.allocate('a'), 1);
  assert.equal(await seq.allocate('b'), 2);
  assert.equal(await seq.allocate('c'), 3);
});

test('CARDSEQ-02: 同一词条重复分配沿用原号', async () => {
  const file = await freshFile('stable');
  const seq = new CardSequence({ file });
  const first = await seq.allocate('entry-1');
  assert.equal(await seq.allocate('entry-1'), first);
  assert.equal(await seq.allocate('entry-2'), first + 1);
  assert.equal(await seq.allocate('entry-1'), first);
});

test('CARDSEQ-03: 跨实例延续（重启不重置）', async () => {
  const file = await freshFile('persist');
  const first = new CardSequence({ file });
  await first.allocate('a');
  await first.allocate('b');

  const second = new CardSequence({ file });
  assert.equal(await second.allocate('c'), 3, '重启后接着数');
  assert.equal(await second.allocate('a'), 1, '旧词条的号仍在');
  const raw = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(raw, { next: 4, map: { a: 1, b: 2, c: 3 } });
});

test('CARDSEQ-04: 同 id 并发只占一个号，不同 id 不重号', async () => {
  const file = await freshFile('concurrent');
  const seq = new CardSequence({ file });
  const same = await Promise.all([seq.allocate('x'), seq.allocate('x'), seq.allocate('x')]);
  assert.deepEqual(new Set(same).size, 1, '同一 id 并发分配必须同号');

  const many = await Promise.all(['p', 'q', 'r', 's'].map((id) => seq.allocate(id)));
  assert.deepEqual([...many].sort((left, right) => left - right), [2, 3, 4, 5]);
  assert.equal(new Set(many).size, 4, '不同 id 不重号');
});

test('CARDSEQ-05: 文件损坏时从 1 重来且不抛', async () => {
  const file = await freshFile('corrupt');
  await writeFile(file, '{ not json', 'utf8');
  const seq = new CardSequence({ file });
  assert.equal(await seq.allocate('a'), 1);
});

test('CARDSEQ-06: 未配置文件路径时只做内存计数', async () => {
  const seq = new CardSequence({ file: '' });
  assert.equal(await seq.allocate('a'), 1);
  assert.equal(await seq.allocate('b'), 2);
});

test.after(async () => {
  await rm(ROOT, { recursive: true, force: true });
});
