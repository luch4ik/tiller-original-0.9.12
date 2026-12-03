import test from 'node:test';
import assert from 'node:assert/strict';
import { looksLikeAssistant, looksLikeId, usableSuggestions } from './suggestions.js';

test('ids and assistant greetings are not offered as prompts', () => {
  const list = [
    { text: 'Hola, ¿en qué te puedo ayudar hoy?' },
    { text: 'tiller-mu7ug172-keouqq' },
    { text: '019a2b3c-0000-7000-8000-000000000000' },
    { text: 'Hello! How can I help you today?' },
    { text: 'Здравствуйте! Чем могу помочь?' },
    { text: "I'll start by reading the config." },
    { text: 'Turn off the kitchen lights' },
    { text: 'Run the tests in tiller' },
    { text: 'deploy-v2 to staging' },
    { text: 'Help me plan a trip to Site C' },
  ];
  assert.deepEqual(usableSuggestions(list).map(s => s.text), [
    'Turn off the kitchen lights', 'Run the tests in tiller', 'deploy-v2 to staging', 'Help me plan a trip to Site C',
  ]);
});

test('id detection stays narrow: real one-word prompts survive', () => {
  assert.equal(looksLikeId('tiller-mu7ug172-keouqq'), true);
  assert.equal(looksLikeId('deadbeefcafe1234'), true);
  assert.equal(looksLikeId('status'), false);
  assert.equal(looksLikeId('re-deploy'), false);
  assert.equal(looksLikeId('gpt-5'), false);
  assert.equal(looksLikeAssistant('How can I help you?'), true);
  assert.equal(looksLikeAssistant('How can I help my son with maths?'), false);
});
