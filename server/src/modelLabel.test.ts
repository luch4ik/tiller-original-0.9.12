import assert from 'node:assert/strict';
import test from 'node:test';
import { modelLabel } from './modelLabel.js';
test('formats Bedrock routes without changing other labels', () => {
  assert.equal(modelLabel('tiller-proxy::bedrock/us.openai.gpt-6-astra'), 'GPT-6 Astra');
  assert.equal(modelLabel('Hermes · us.anthropic.claude-opus-5'), 'Hermes · Opus 5');
  assert.equal(modelLabel('GLM-5.3'), 'GLM-5.3');
});
