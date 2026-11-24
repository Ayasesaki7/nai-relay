import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGenerateBody, estimateCost, pickVaryRefs } from '../web/js/nai.js';

const CHAR_A = Object.freeze({ hash: 'hA', b64: 'QUFB', type: 'character&style', strength: 1, fidelity: 0.8 });
const CHAR_B = Object.freeze({ hash: 'hB', b64: 'QkJC', type: 'character', strength: 0.7, fidelity: 0.6 });
const VIBE_1 = Object.freeze({ hash: 'v1', b64: 'VjE=', encoded: 'RU5DMQ==', strength: 0.6, info: 1 });

test('pickVaryRefs preserves recorded charRefs even if panel changed or cleared', () => {
  const rec = { charRefs: [CHAR_A], vibes: [] };
  const fromSwitched = pickVaryRefs(rec, { charRefs: [CHAR_B], vibes: [VIBE_1] }, 'nai-diffusion-4-5-full');
  assert.equal(fromSwitched.charSource, 'record');
  assert.equal(fromSwitched.vibeSource, null);
  assert.equal(fromSwitched.charRefs.length, 1);
  assert.equal(fromSwitched.charRefs[0].hash, 'hA');
  assert.notEqual(fromSwitched.charRefs[0], CHAR_A);
  assert.deepEqual(fromSwitched.vibes, []);

  const fromCleared = pickVaryRefs(rec, { charRefs: [], vibes: [] }, 'nai-diffusion-4-5-full');
  assert.equal(fromCleared.charSource, 'record');
  assert.equal(fromCleared.charRefs[0].hash, 'hA');
});

test('pickVaryRefs falls back to current panel refs when record has no saved ref snapshot', () => {
  const legacy = { params: { modelId: 'nai-diffusion-4-5-full' } };
  const picked = pickVaryRefs(legacy, { charRefs: [CHAR_A], vibes: [VIBE_1] }, 'nai-diffusion-4-5-full');
  assert.equal(picked.charSource, 'current');
  assert.equal(picked.charRefs.length, 1);
  assert.equal(picked.charRefs[0].hash, 'hA');
  assert.deepEqual(picked.vibes, []);
  assert.equal(picked.vibeSource, null);

  const vibeOnly = pickVaryRefs(legacy, { charRefs: [], vibes: [VIBE_1] }, 'nai-diffusion-4-5-full');
  assert.equal(vibeOnly.charSource, null);
  assert.equal(vibeOnly.vibeSource, 'current');
  assert.equal(vibeOnly.vibes.length, 1);
});

test('pickVaryRefs respects explicitly empty recorded refs instead of leaking unrelated panel refs', () => {
  const withoutRef = { charRefs: [], vibes: [] };
  const picked = pickVaryRefs(withoutRef, { charRefs: [CHAR_B], vibes: [VIBE_1] }, 'nai-diffusion-4-5-full');
  assert.deepEqual(picked.charRefs, []);
  assert.deepEqual(picked.vibes, []);
  assert.equal(picked.charSource, null);
  assert.equal(picked.vibeSource, null);
});

test('pickVaryRefs strips charRefs and vibes for V5 models', () => {
  const picked = pickVaryRefs({ charRefs: [CHAR_A], vibes: [VIBE_1] }, { charRefs: [CHAR_B], vibes: [VIBE_1] }, 'nai-diffusion-5-full');
  assert.deepEqual(picked.charRefs, []);
  assert.deepEqual(picked.vibes, []);
  assert.equal(picked.charSource, null);
  assert.equal(picked.vibeSource, null);
});

test('buildGenerateBody includes director_reference fields for V4.5 img2img variations with charRefs', () => {
  const state = {
    modelId: 'nai-diffusion-4-5-full',
    prompt: '1girl, standing',
    negative: '',
    ucPreset: 'heavy',
    quality: true,
    characters: [],
    autoPosition: true,
    width: 832,
    height: 1216,
    steps: 28,
    scale: 5,
    sampler: 'k_euler_ancestral',
    noiseSchedule: 'karras',
    cfgRescale: 0,
    nSamples: 4,
    variety: false,
    transparent: false,
    base: { b64: 'QkFTRQ==', width: 832, height: 1216, strength: 0.8, noise: 0.1, mask: null },
    charRefs: [{ ...CHAR_A }],
    vibes: [{ ...VIBE_1 }],
  };
  const body = buildGenerateBody(state, { seed: 12345, vibes: [{ encoded: 'RU5DMQ==', strength: 0.6, info: 1 }] });
  assert.equal(body.action, 'img2img');
  assert.equal(body.parameters.image, 'QkFTRQ==');
  assert.equal(body.parameters.strength, 0.8);
  assert.equal(body.parameters.noise, 0.1);
  assert.equal(body.parameters.extra_noise_seed, 12345);
  assert.deepEqual(body.parameters.director_reference_images, ['QUFB']);
  assert.deepEqual(body.parameters.director_reference_descriptions, [{ caption: { base_caption: 'character&style', char_captions: [] }, legacy_uc: false }]);
  assert.deepEqual(body.parameters.director_reference_strength_values, [1]);
  assert.deepEqual(body.parameters.director_reference_secondary_strength_values, [0.2]);
  assert.deepEqual(body.parameters.director_reference_information_extracted, [1]);
  assert.equal(body.parameters.reference_image_multiple, undefined);
});

test('estimateCost accounts for charRef surcharge and Opus discount removal on 4-image variations', () => {
  const opus = { isOpus: true, active: true };
  const baseState = {
    modelId: 'nai-diffusion-4-5-full',
    width: 832,
    height: 1216,
    steps: 28,
    nSamples: 4,
    base: { strength: 0.8, noise: 0.1, mask: null },
    charRefs: [],
    vibes: [],
  };
  const withoutRef = estimateCost(baseState, opus);
  const withRef = estimateCost({ ...baseState, charRefs: [{ ...CHAR_A }] }, opus);
  assert.equal(withoutRef.discount, true);
  assert.equal(withoutRef.extra, 0);
  assert.equal(withRef.discount, false);
  assert.equal(withRef.extra, 20);
  assert.equal(withRef.total, withRef.per * 4 + 20);
  assert.ok(withRef.total > withoutRef.total);
});
