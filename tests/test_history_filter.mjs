import test from 'node:test';
import assert from 'node:assert/strict';
import { filterHistory } from '../web/js/nai.js';

const ITEMS = [
  {
    id: '1', kind: 'gen', tool: null,
    params: { modelId: 'nai-diffusion-4-5-full', prompt: '1girl, silver hair, night sky', negative: 'blurry', seed: 1001, characters: [{ prompt: 'red eyes' }] },
    charRefs: [{ hash: 'h1', name: 'Miku' }],
  },
  {
    id: '2', kind: 'gen', tool: '变体',
    params: { modelId: 'nai-diffusion-4-5-curated', prompt: '1girl, sunset beach', negative: '', seed: 2002, characters: [] },
    charRefs: [],
  },
  {
    id: '3', kind: 'tool', tool: '放大',
    params: { modelId: 'nai-diffusion-5-full', prompt: 'cyberpunk street, neon', negative: '', seed: 3003, characters: [] },
  },
  {
    id: '4', kind: 'gen', tool: '重绘',
    params: { modelId: 'nai-diffusion-5-curated', prompt: 'forest cabin', negative: 'fog', seed: 4004, characters: [] },
  },
];

test('filterHistory filters by kind categories', () => {
  assert.deepEqual(filterHistory(ITEMS, '', 'all').map((r) => r.id), ['1', '2', '3', '4']);
  assert.deepEqual(filterHistory(ITEMS, '', 'gen').map((r) => r.id), ['1']);
  assert.deepEqual(filterHistory(ITEMS, '', 'vary').map((r) => r.id), ['2']);
  assert.deepEqual(filterHistory(ITEMS, '', 'upscale').map((r) => r.id), ['3']);
  assert.deepEqual(filterHistory(ITEMS, '', 'inpaint').map((r) => r.id), ['4']);
  assert.deepEqual(filterHistory(ITEMS, '', 'charRef').map((r) => r.id), ['1']);
  assert.deepEqual(filterHistory(ITEMS, '', 'v5').map((r) => r.id), ['3', '4']);
  assert.deepEqual(filterHistory(ITEMS, '', 'v45').map((r) => r.id), ['1', '2']);
});

test('filterHistory matches multi-term queries across prompt, characters, seed, ref names, and models', () => {
  assert.deepEqual(filterHistory(ITEMS, 'silver red eyes').map((r) => r.id), ['1']);
  assert.deepEqual(filterHistory(ITEMS, '2002').map((r) => r.id), ['2']);
  assert.deepEqual(filterHistory(ITEMS, 'miku').map((r) => r.id), ['1']);
  assert.deepEqual(filterHistory(ITEMS, 'neon v5').map((r) => r.id), ['3']);
  assert.deepEqual(filterHistory(ITEMS, 'forest', 'v45').map((r) => r.id), []);
  assert.deepEqual(filterHistory(ITEMS, 'forest', 'v5').map((r) => r.id), ['4']);
});
