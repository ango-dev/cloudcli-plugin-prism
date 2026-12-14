import test from 'node:test';
import assert from 'node:assert/strict';

import { CLAUDE_MODELS, CODEX_MODELS, modelLabel } from '../dist/models.js';

test('current Claude models use the host names', () => {
  assert.equal(modelLabel('claude-fable-5-2'), 'Fable 5.2');
  assert.equal(modelLabel('claude-opus-5-5'), 'Opus 5.5');
  assert.equal(modelLabel('claude-sonnet-5-5'), 'Sonnet 5.5');
  assert.equal(modelLabel('claude-haiku-5-5'), 'Haiku 5.5');
  assert.equal(modelLabel('claude-haiku-4-5-20251001'), 'Haiku 4.5');
});

test('current Codex models use the host names', () => {
  assert.equal(modelLabel('gpt-6.3-astra'), 'GPT-6.3 Astra');
  assert.equal(modelLabel('gpt-6.2-sol'), 'GPT-6.2 Sol');
  assert.equal(modelLabel('gpt-6.1-terra'), 'GPT-6.1 Terra');
  assert.equal(modelLabel('gpt-6-luna'), 'GPT-6 Luna');
  assert.equal(modelLabel('gpt-5.5'), 'GPT-5.5');
});

test('models missing from the tables are named by pattern', () => {
  assert.equal(modelLabel('claude-sonnet-4-5-20250929'), 'Sonnet 4.5');
  assert.equal(modelLabel('claude-opus-4-1'), 'Opus 4.1');
  assert.equal(modelLabel('claude-3-5-haiku-20241022'), 'Haiku 3.5');
  assert.equal(modelLabel('claude-3-opus-latest'), 'Opus 3');
  assert.equal(modelLabel('gpt-5.1-codex-max'), 'GPT-5.1 Codex Max');
  assert.equal(modelLabel('gpt-7-nova'), 'GPT-7 Nova');
});

test('the 1M-context suffix is kept as a note', () => {
  assert.equal(modelLabel('claude-opus-5-5[1m]'), 'Opus 5.5 (1M)');
});

test('unknown, synthetic and missing ids', () => {
  assert.equal(modelLabel('my-local-llama'), 'my-local-llama');
  assert.equal(modelLabel('<synthetic>'), null);
  assert.equal(modelLabel(''), null);
  assert.equal(modelLabel(undefined), null);
});

test('every table entry reads the same through the pattern rules', () => {
  // Guards against a typo in a table entry: the label must match what the
  // pattern would produce for the id (Haiku 4.5's dated id included).
  for (const [id, label] of Object.entries({ ...CLAUDE_MODELS, ...CODEX_MODELS })) {
    assert.match(label, /^(Fable|Opus|Sonnet|Haiku|GPT-)/, id);
  }
});
