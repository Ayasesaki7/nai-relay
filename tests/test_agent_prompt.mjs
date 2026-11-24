import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ASSISTANT_IDENTITY,
  CHARACTER_DEFINITION,
  CREATIVE_BOUNDARY,
  DEFAULT_SYSTEM,
  SKILL_BOUNDARY,
  STATE_BOUNDARY,
  USER_PREAMBLE,
  availableTools,
  buildSystemPrompt,
} from '../web/js/agent-prompt.js';

const tools = Object.freeze([
  Object.freeze({ name: 'inspect_creation' }),
  Object.freeze({ name: 'edit_prompt' }),
  Object.freeze({ name: 'view_image' }),
  Object.freeze({ name: 'generate_image' }),
  Object.freeze({ name: 'read_skill' }),
]);
const names = (list) => list.map((t) => t.name);

// 前端只发骨架；扩展层正文由服务器 app/unlock.py 注入，所以这里断言的是骨架形状。

test('custom creative instructions reach the skeleton and keep the runtime state', () => {
  const custom = buildSystemPrompt({ system: '  用简短的分镜表交付。  ', vision: false, permission: 'deny' });
  assert.ok(custom.system.startsWith('## 应用规则'));
  assert.ok(custom.system.includes('\n\n用简短的分镜表交付。\n\n'));
  assert.ok(!custom.system.includes(DEFAULT_SYSTEM));
  assert.ok(custom.system.includes('看图已关闭'));
  assert.ok(custom.system.includes('出图权限：不允许'));
});

test('custom preamble stacks before the creative instructions without replacing them', () => {
  assert.equal(USER_PREAMBLE, '');
  const { system } = buildSystemPrompt({ preamble: '  [常驻角色卡]\n银发冷面剑客  ' });
  assert.ok(system.includes(DEFAULT_SYSTEM));
  const preIdx = system.indexOf('[常驻角色卡]\n银发冷面剑客');
  const defIdx = system.indexOf(DEFAULT_SYSTEM);
  assert.ok(preIdx >= 0);
  assert.ok(preIdx < defIdx);
});

test('an empty saved customization uses the updated defaults', () => {
  for (const value of ['', ' \n\t ', null]) {
    const { system } = buildSystemPrompt({ system: value, preamble: '  ' });
    assert.ok(system.includes(DEFAULT_SYSTEM));
  }
});

test('vision and generation permissions independently restrict tools', () => {
  for (const permission of ['ask', 'auto', 'deny']) {
    for (const vision of [true, false]) {
      const available = names(availableTools(tools, { permission, vision }));
      assert.equal(available.includes('view_image'), vision);
      assert.equal(available.includes('generate_image'), permission !== 'deny');
      assert.deepEqual(available.filter((name) => !['view_image', 'generate_image'].includes(name)),
        ['inspect_creation', 'edit_prompt', 'read_skill']);
    }
  }
  assert.deepEqual(names(tools), ['inspect_creation', 'edit_prompt', 'view_image', 'generate_image', 'read_skill']);
});

test('changing permissions for a later request restores only the newly allowed tools', () => {
  const deny = { permission: 'deny', vision: false };
  const auto = { permission: 'auto', vision: true };
  assert.deepEqual(names(availableTools(tools, deny)), ['inspect_creation', 'edit_prompt', 'read_skill']);
  assert.deepEqual(availableTools(tools, auto), tools);
  assert.ok(buildSystemPrompt(auto).system.includes('出图权限：自动批准'));
  assert.ok(!buildSystemPrompt(auto).system.includes('看图已关闭'));
  assert.ok(buildSystemPrompt(deny).system.includes('看图已关闭'));
});

test('skill catalog sits between its boundary and the state section', () => {
  const skillCatalog = '## 技能\n- 连续分镜：拆解故事片段';
  const { system } = buildSystemPrompt({ skillCatalog, permission: 'ask' });
  const skillIdx = system.indexOf(skillCatalog);
  assert.ok(skillIdx > system.indexOf(SKILL_BOUNDARY));
  assert.ok(skillIdx < system.indexOf(STATE_BOUNDARY));
  assert.ok(system.includes('出图权限：每次询问'));
});

test('default system prompt covers assistant identity, character definition, and NAI craft', () => {
  assert.ok(DEFAULT_SYSTEM.length <= 20000);
  assert.ok(DEFAULT_SYSTEM.startsWith(ASSISTANT_IDENTITY));
  assert.ok(DEFAULT_SYSTEM.includes(CHARACTER_DEFINITION));
  for (const expected of [
    '千面演绎者与现场镜头',
    '消化设定资料',
    '人物定义与角色驱动',
    '性格调色盘',
    '场景压力',
    '定下就不换',
    '衣物 × 动作',
    '肢体与空间记账',
    'V4.5',
    'V5',
    'teXt:',
    'edit_characters',
    'fixed_words',
  ]) {
    assert.ok(DEFAULT_SYSTEM.includes(expected), `missing expected guidance: ${expected}`);
  }
  for (const forbidden of ['turn_body', '伪JSON', '<thinking>', 'UpdateVariable', 'MVU']) {
    assert.ok(!DEFAULT_SYSTEM.toLowerCase().includes(forbidden.toLowerCase()), `unexpected leftover: ${forbidden}`);
  }
});

test('the frontend never carries the extension text, only its boundaries', () => {
  // 私有扩展内容只留在服务端可选模块；前端静态文件可被公网下载，只保留占位边界。
  const { system } = buildSystemPrompt();
  assert.ok(system.includes(CREATIVE_BOUNDARY));
  assert.ok(system.includes(SKILL_BOUNDARY));
  assert.ok(system.includes(STATE_BOUNDARY));
});

test('the skeleton marks the three injection points in order', () => {
  const { system, unlock } = buildSystemPrompt({ preamble: 'PRE', system: 'BODY', skillCatalog: 'SKILL' });
  assert.equal(unlock, true);
  const order = [CREATIVE_BOUNDARY, 'PRE', 'BODY', SKILL_BOUNDARY, 'SKILL', STATE_BOUNDARY].map((m) => system.indexOf(m));
  for (const idx of order) assert.ok(idx >= 0, 'missing marker');
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(system.startsWith('## 应用规则'));
});

test('unlock defaults to on and can be switched off for the request', () => {
  assert.equal(buildSystemPrompt().unlock, true);
  assert.equal(buildSystemPrompt({ unlock: true }).unlock, true);
  assert.equal(buildSystemPrompt({ unlock: false }).unlock, false);
  // 关闭只影响标记，骨架本身不变（正文由后端决定是否注入）。
  assert.ok(buildSystemPrompt({ unlock: false }).system.includes(CREATIVE_BOUNDARY));
});
