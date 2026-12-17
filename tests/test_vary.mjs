import assert from 'node:assert/strict';
import test from 'node:test';
import { buildGenerateBody, estimateCost, pickVaryRefs } from '../web/js/nai.js';
import { b64ToBlob, dataUrlToBlob } from '../web/js/util.js';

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

test('pickVaryRefs keeps charRefs (including V5 outfit refs) and strips vibes for V5 models', () => {
  const OUT_C = Object.freeze({ hash: 'hC', b64: 'Q0ND', type: 'costume', strength: 2.5, fidelity: 1 });
  const picked = pickVaryRefs({ charRefs: [CHAR_A, OUT_C], vibes: [VIBE_1] }, { charRefs: [CHAR_B], vibes: [VIBE_1] }, 'nai-diffusion-5-full');
  assert.equal(picked.charRefs.length, 2);
  assert.equal(picked.charRefs[0].hash, 'hA');
  assert.equal(picked.charRefs[1].type, 'costume');
  assert.deepEqual(picked.vibes, []);
  assert.equal(picked.charSource, 'record');
  assert.equal(picked.vibeSource, null);

  // V4.5 skips costume (outfit) references
  const pickedV45 = pickVaryRefs({ charRefs: [CHAR_A, OUT_C], vibes: [] }, { charRefs: [], vibes: [] }, 'nai-diffusion-4-5-full');
  assert.equal(pickedV45.charRefs.length, 1);
  assert.equal(pickedV45.charRefs[0].hash, 'hA');
});

test('buildGenerateBody handles V5 Precise Reference captions, strength up to 5.0, and omits charRefs during V5 infill', () => {
  const v5State = {
    modelId: 'nai-diffusion-5-full',
    prompt: '1girl, standing',
    negative: '',
    ucPreset: 'heavy',
    quality: true,
    characters: [],
    autoPosition: true,
    width: 832,
    height: 1216,
    steps: 23,
    scale: 7,
    sampler: 'k_euler_ancestral',
    noiseSchedule: 'karras',
    cfgRescale: 0,
    nSamples: 1,
    variety: false,
    transparent: false,
    base: null,
    charRefs: [
      { b64: 'UEFE', b64V5: 'QlVDS0VU', type: 'character', preferSameOutfit: true, strength: 1.5, fidelity: 0.6 },
      { b64: 'U1RZ', type: 'character&style', preferSameOutfit: false, strength: 3.2, fidelity: 0.5 },
      { b64: 'T1VU', type: 'costume', strength: 2.0 },
    ],
    vibes: [],
  };
  const body = buildGenerateBody(v5State, { seed: 42 });
  assert.deepEqual(body.parameters.director_reference_images, ['QlVDS0VU', 'U1RZ', 'T1VU']);
  assert.deepEqual(body.parameters.director_reference_descriptions, [
    { caption: { base_caption: 'character_mainoutfit', char_captions: [] }, legacy_uc: false },
    { caption: { base_caption: 'character&style_anyoutfit', char_captions: [] }, legacy_uc: false },
    { caption: { base_caption: 'costume', char_captions: [] }, legacy_uc: false },
  ]);
  assert.deepEqual(body.parameters.director_reference_strength_values, [1.5, 3.2, 2.0]);
  assert.deepEqual(body.parameters.director_reference_secondary_strength_values, [0, 0, 0]);
  assert.deepEqual(body.parameters.director_reference_information_extracted, [1, 1, 1]);

  // V5 Full inpainting does not support Precise Reference yet
  const infillBody = buildGenerateBody({
    ...v5State,
    base: { b64: 'QkFTRQ==', width: 832, height: 1216, strength: 0.7, noise: 0, mask: 'TUFT' },
  }, { seed: 42 });
  assert.equal(infillBody.action, 'infill');
  assert.equal(infillBody.parameters.director_reference_images, undefined);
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

test('estimateCost accounts for charRef surcharge while keeping Opus first-image discount on 4-image variations', () => {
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
  assert.equal(withRef.discount, true);
  assert.equal(withRef.extra, 20);
  assert.equal(withRef.total, withRef.per * 3 + 20);
  assert.ok(withRef.total > withoutRef.total);
});

test('disabled charRefs (enabled: false) are skipped in buildGenerateBody, estimateCost, and pickVaryRefs', () => {
  const disabledA = { ...CHAR_A, enabled: false };
  const enabledB = { ...CHAR_B, enabled: true };
  const opus = { isOpus: true, active: true };
  const baseState = {
    modelId: 'nai-diffusion-4-5-full',
    prompt: '1girl',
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
    nSamples: 1,
    variety: false,
    transparent: false,
    base: null,
    charRefs: [disabledA],
    vibes: [{ ...VIBE_1 }],
  };

  // All charRefs disabled -> omit director_reference_images and fall back to vibes
  const bodyFallback = buildGenerateBody(baseState, { seed: 42, vibes: [{ encoded: 'RU5DMQ==', strength: 0.6, info: 1 }] });
  assert.equal(bodyFallback.parameters.director_reference_images, undefined);
  assert.deepEqual(bodyFallback.parameters.reference_image_multiple, ['RU5DMQ==']);

  // Mixed enabled + disabled -> only enabled charRef sent, vibes suppressed
  const bodyMixed = buildGenerateBody({ ...baseState, charRefs: [disabledA, enabledB] }, { seed: 42, vibes: [{ encoded: 'RU5DMQ==', strength: 0.6, info: 1 }] });
  assert.deepEqual(bodyMixed.parameters.director_reference_images, ['QkJC']);
  assert.equal(bodyMixed.parameters.reference_image_multiple, undefined);

  // Cost removes +5 Anlas surcharge for disabled charRefs
  const costDisabled = estimateCost({ ...baseState, charRefs: [disabledA], vibes: [] }, opus);
  const costMixed = estimateCost({ ...baseState, charRefs: [disabledA, enabledB], vibes: [] }, opus);
  assert.equal(costDisabled.extra, 0);
  assert.equal(costMixed.extra, 5);

  // pickVaryRefs skips disabled current charRefs and falls back to vibes
  const legacy = { params: { modelId: 'nai-diffusion-4-5-full' } };
  const varyFallback = pickVaryRefs(legacy, { charRefs: [disabledA], vibes: [VIBE_1] }, 'nai-diffusion-4-5-full');
  assert.deepEqual(varyFallback.charRefs, []);
  assert.equal(varyFallback.charSource, null);
  assert.equal(varyFallback.vibes.length, 1);
  assert.equal(varyFallback.vibeSource, 'current');

  const varyMixed = pickVaryRefs(legacy, { charRefs: [disabledA, enabledB], vibes: [VIBE_1] }, 'nai-diffusion-4-5-full');
  assert.equal(varyMixed.charRefs.length, 1);
  assert.equal(varyMixed.charRefs[0].hash, 'hB');
  assert.deepEqual(varyMixed.vibes, []);
});

test('b64ToBlob and dataUrlToBlob decode base64 image data without fetch()', async () => {
  const b1 = b64ToBlob('SGVsbG8=', 'image/png');
  assert.equal(b1.type, 'image/png');
  assert.equal(await b1.text(), 'Hello');

  const b2 = dataUrlToBlob('data:image/webp;base64,V2ViUA==');
  assert.equal(b2.type, 'image/webp');
  assert.equal(await b2.text(), 'WebP');

  assert.equal(dataUrlToBlob('https://example.com/a.png'), null);
  assert.equal(dataUrlToBlob(''), null);
});
