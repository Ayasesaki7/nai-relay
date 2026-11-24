import assert from 'node:assert/strict';
import test from 'node:test';
import { favPlan, normLib, pickFromPool } from '../web/js/library.js';

const mkTa = (id, value = '') => ({ id, value });

test('normLib keeps positive-only, negative-only, and paired positive+negative items', () => {
  const lib = normLib({
    cats: [{ id: 'c1', name: '画风' }],
    items: [
      { id: 'i1', text: 'watercolor, painterly', cat: 'c1' },
      { id: 'i2', text: '', neg: 'lowres, bad hands', title: '基础负面', cat: 'c1' },
      { id: 'i3', text: '1girl, silver hair', neg: 'twintails', title: '银发', cat: 'c1' },
      { id: 'i4', text: '   ', neg: '  ', cat: 'c1' },
    ],
  });
  assert.equal(lib.items.length, 3);
  assert.deepEqual(lib.items.map((x) => [x.id, x.text, x.neg]), [
    ['i1', 'watercolor, painterly', ''],
    ['i2', '', 'lowres, bad hands'],
    ['i3', '1girl, silver hair', 'twintails'],
  ]);
});

test('favPlan routes positive-only items to whichever target is selected', () => {
  const posTa = mkTa('prompt');
  const negTa = mkTa('negative');
  const c1Pos = mkTa('c1p');
  const c1Neg = mkTa('c1n');
  const targets = [
    { id: 'prompt', label: '正面', ta: posTa, negTa },
    { id: 'negative', label: '负面', ta: negTa },
    { id: 'char:1', label: '角色 1', ta: c1Pos, negTa: c1Neg },
  ];

  const item = { text: 'silver hair', neg: '' };
  assert.deepEqual(favPlan(item, targets[0], targets), { ops: [{ ta: posTa, text: 'silver hair' }], label: '正面' });
  assert.deepEqual(favPlan(item, targets[1], targets), { ops: [{ ta: negTa, text: 'silver hair' }], label: '负面' });
  assert.deepEqual(favPlan(item, targets[2], targets), { ops: [{ ta: c1Pos, text: 'silver hair' }], label: '角色 1' });
});

test('favPlan routes negative-only items to paired negative box for main or character target', () => {
  const posTa = mkTa('prompt');
  const negTa = mkTa('negative');
  const c1Pos = mkTa('c1p');
  const c1Neg = mkTa('c1n');
  const targets = [
    { id: 'prompt', label: '正面', ta: posTa, negTa },
    { id: 'negative', label: '负面', ta: negTa },
    { id: 'char:1', label: '角色 1', ta: c1Pos, negTa: c1Neg },
  ];

  const item = { text: '', neg: 'bad hands, extra fingers' };
  assert.deepEqual(favPlan(item, targets[0], targets), { ops: [{ ta: negTa, text: 'bad hands, extra fingers' }], label: '负面' });
  assert.deepEqual(favPlan(item, targets[1], targets), { ops: [{ ta: negTa, text: 'bad hands, extra fingers' }], label: '负面' });
  assert.deepEqual(favPlan(item, targets[2], targets), { ops: [{ ta: c1Neg, text: 'bad hands, extra fingers' }], label: '角色 1负面' });
});

test('favPlan inserts both positive and negative into paired boxes for main and character targets', () => {
  const posTa = mkTa('prompt');
  const negTa = mkTa('negative');
  const c1Pos = mkTa('c1p');
  const c1Neg = mkTa('c1n');
  const targets = [
    { id: 'prompt', label: '正面', ta: posTa, negTa },
    { id: 'negative', label: '负面', ta: negTa },
    { id: 'char:1', label: '角色 1', ta: c1Pos, negTa: c1Neg },
  ];

  const item = { text: 'watercolor, soft lighting', neg: 'cel shading, flat color' };
  assert.deepEqual(favPlan(item, targets[0], targets), {
    ops: [{ ta: posTa, text: 'watercolor, soft lighting' }, { ta: negTa, text: 'cel shading, flat color' }],
    label: '正面 + 负面',
  });
  assert.deepEqual(favPlan(item, targets[1], targets), {
    ops: [{ ta: posTa, text: 'watercolor, soft lighting' }, { ta: negTa, text: 'cel shading, flat color' }],
    label: '正面 + 负面',
  });
  assert.deepEqual(favPlan(item, targets[2], targets), {
    ops: [{ ta: c1Pos, text: 'watercolor, soft lighting' }, { ta: c1Neg, text: 'cel shading, flat color' }],
    label: '角色 1（正面 + 负面）',
  });
});

test('pickFromPool prefers matching side and falls back gracefully', () => {
  const pool = [
    { text: 'white dress', neg: '' },
    { text: '', neg: 'lowres, bad hands' },
    { text: 'black coat', neg: 'bright colors' },
  ];
  assert.equal(pickFromPool(pool, 'pos', () => 0), 'white dress');
  assert.equal(pickFromPool(pool, 'pos', () => 0.99), 'black coat');
  assert.equal(pickFromPool(pool, 'neg', () => 0), 'lowres, bad hands');
  assert.equal(pickFromPool(pool, 'neg', () => 0.99), 'bright colors');
  assert.equal(pickFromPool([{ text: '', neg: 'only neg' }], 'pos', () => 0), 'only neg');
  assert.equal(pickFromPool([{ text: 'only pos', neg: '' }], 'neg', () => 0), 'only pos');
});
