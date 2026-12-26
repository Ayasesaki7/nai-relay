import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMatrixStates, parseAxisValues, MAX_MATRIX } from '../web/js/queue.js';

const baseState = () => ({
  modelId: 'nai-diffusion-4-5-full',
  prompt: '1girl, red dress, outdoors',
  negative: '',
  ucPreset: 'heavy',
  quality: true,
  characters: [{ id: 'c1', enabled: true, prompt: 'solo, red dress', negative: '', x: 0.5, y: 0.5 }],
  autoPosition: true,
  width: 832,
  height: 1216,
  steps: 28,
  scale: 5,
  sampler: 'k_euler_ancestral',
  noiseSchedule: 'karras',
  cfgRescale: 0,
  seed: '',
  nSamples: 1,
  variety: false,
  transparent: false,
  base: null,
  charRefs: [],
  vibes: [],
});

test('parseAxisValues keeps commas inside prompt lines but splits scalars on commas', () => {
  assert.deepEqual(parseAxisValues('sunset, warm light\nnight sky, moon', 'prompt_add'), ['sunset, warm light', 'night sky, moon']);
  assert.deepEqual(parseAxisValues('4, 5，6; 7', 'scale'), ['4', '5', '6', '7']);
});

test('buildMatrixStates generates 2-axis Cartesian product and locks shared seed', () => {
  const res = buildMatrixStates(baseState(), {
    x: { type: 'scale', values: '4, 5, 6' },
    y: { type: 'steps', values: '20, 28' },
    lockSeed: true,
  }, { defaultSeed: 424242 });

  assert.equal(res.error, '');
  assert.equal(res.total, 6);
  assert.equal(res.truncated, false);
  assert.equal(res.seed, '424242');
  assert.equal(res.items.length, 6);
  assert.deepEqual(res.items.map((x) => [x.state.scale, x.state.steps, x.state.seed]), [
    [4, 20, '424242'],
    [5, 20, '424242'],
    [6, 20, '424242'],
    [4, 28, '424242'],
    [5, 28, '424242'],
    [6, 28, '424242'],
  ]);
  assert.equal(res.items[0].label, 'CFG 4 · 20步');
});

test('buildMatrixStates supports prompt_replace across base and character prompts', () => {
  const res = buildMatrixStates(baseState(), {
    x: { type: 'prompt_replace', find: 'red dress', values: 'blue dress | white dress' },
    y: { type: 'none' },
    lockSeed: false,
  });
  assert.equal(res.error, '');
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].state.prompt, '1girl, blue dress, outdoors');
  assert.equal(res.items[0].state.characters[0].prompt, 'solo, blue dress');
  assert.equal(res.items[1].state.prompt, '1girl, white dress, outdoors');
});

test('buildMatrixStates resolves sampler aliases and validates strength/base requirement', () => {
  const r1 = buildMatrixStates(baseState(), {
    x: { type: 'sampler', values: 'Euler A, DPM++ 2M, k_euler' },
    lockSeed: false,
  });
  assert.equal(r1.error, '');
  assert.deepEqual(r1.items.map((x) => x.state.sampler), ['k_euler_ancestral', 'k_dpmpp_2m', 'k_euler']);

  const rNoBase = buildMatrixStates(baseState(), {
    x: { type: 'strength', values: '0.5, 0.7' },
  });
  assert.match(rNoBase.error, /底图/);

  const withBase = { ...baseState(), base: { b64: 'AAA', width: 832, height: 1216, strength: 0.7, noise: 0, mask: null } };
  const rWithBase = buildMatrixStates(withBase, {
    x: { type: 'strength', values: '0.4, 0.8' },
  });
  assert.equal(rWithBase.error, '');
  assert.deepEqual(rWithBase.items.map((x) => x.state.base.strength), [0.4, 0.8]);
  assert.equal(withBase.base.strength, 0.7); // 不污染原始对象
});

test('buildMatrixStates caps output at MAX_MATRIX (20)', () => {
  assert.equal(MAX_MATRIX, 20);
  const ten = Array.from({ length: 10 }, (_, i) => i + 1).join(',');
  const res = buildMatrixStates(baseState(), {
    x: { type: 'seed', values: ten },
    y: { type: 'prompt_add', values: Array.from({ length: 8 }, (_, i) => `tag_${i}`).join('\n') },
  });
  assert.equal(res.error, '');
  assert.equal(res.total, 80);
  assert.equal(res.truncated, true);
  assert.equal(res.items.length, MAX_MATRIX);
});
