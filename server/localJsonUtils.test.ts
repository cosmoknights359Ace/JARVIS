import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractJsonPayload,
  isMissingFieldAnswer,
  resolveAvailableOllamaModel,
  buildPassiveChatSystemInstruction,
  selectRelevantMemoryEntries,
  MEMORY_PASSIVE_GUIDANCE,
  DEFAULT_STUDIO_MODEL
} from './localJsonUtils';

test('extractJsonPayload parses clean JSON objects and arrays', () => {
  const obj = extractJsonPayload('{"answers":[{"id":"slot_1","answer":"42"}]}');
  assert.deepEqual(obj, { answers: [{ id: 'slot_1', answer: '42' }] });

  const arr = extractJsonPayload('[{"id":"slot_1","answer":"ok"}]');
  assert.deepEqual(arr, [{ id: 'slot_1', answer: 'ok' }]);
});

test('extractJsonPayload strips markdown code fences and surrounding prose', () => {
  const fenced = 'Here is your JSON:\n```json\n{"title":"Deck","slides":[{"title":"Intro"}]}\n```\nDone.';
  assert.deepEqual(extractJsonPayload(fenced), {
    title: 'Deck',
    slides: [{ title: 'Intro' }]
  });

  const wrapped = 'Sure! {"answers": [{"id": "s1", "answer": "Use {braces} safely"}]} Hope this helps.';
  assert.deepEqual(extractJsonPayload(wrapped), {
    answers: [{ id: 's1', answer: 'Use {braces} safely' }]
  });

  const withThink = '<think>planning schema fields</think>\n{"title":"Slides","slides":[]}';
  assert.deepEqual(extractJsonPayload(withThink), {
    title: 'Slides',
    slides: []
  });
});

test('extractJsonPayload returns null for empty or invalid JSON', () => {
  assert.equal(extractJsonPayload(''), null);
  assert.equal(extractJsonPayload('not json at all'), null);
  assert.equal(extractJsonPayload('{"unclosed": true'), null);
});

test('isMissingFieldAnswer catches vai-doc "I don\'t know." and [NEEDS INPUT] without false positives', () => {
  assert.equal(isMissingFieldAnswer(''), true);
  assert.equal(isMissingFieldAnswer('[NEEDS INPUT]'), true);
  assert.equal(isMissingFieldAnswer("I don't know."), true);
  assert.equal(isMissingFieldAnswer("I don’t know"), true);
  assert.equal(isMissingFieldAnswer('I do not know.'), true);
  assert.equal(isMissingFieldAnswer('Not provided in context.'), true);
  assert.equal(isMissingFieldAnswer('Unknown'), true);

  // Real factual answers must NOT be flagged as missing
  assert.equal(
    isMissingFieldAnswer('HTTP 429 means Too Many Requests; clients should retry with exponential backoff.'),
    false
  );
  assert.equal(
    isMissingFieldAnswer('When an unknown key is queried, the cache returns null.'),
    false
  );
  assert.equal(isMissingFieldAnswer('J.A.R.V.I.S'), false);
});

test('resolveAvailableOllamaModel routes Xslide & auto through Qwen 3/3.5 and excludes embeddings', () => {
  assert.equal(
    resolveAvailableOllamaModel('vai-doc:latest', ['qwen3.5:2b', 'vai-doc:latest']),
    'vai-doc:latest'
  );
  assert.equal(
    resolveAvailableOllamaModel('auto', ['nomic-embed-text:latest', 'qwen3.5:2b', 'qwen3:4b'], 'qwen3:4b', undefined, {
      preferSlides: true
    }),
    'qwen3:4b'
  );
  assert.equal(
    resolveAvailableOllamaModel('vai-doc:latest', ['qwen3.5:2b', 'qwen2.5-coder:7b'], 'qwen3:4b', undefined, {
      preferSlides: true
    }),
    'qwen3.5:2b'
  );
  assert.equal(
    resolveAvailableOllamaModel(
      'qwen2.5:3b',
      ['llama3.2-vision:latest', 'nomic-embed-text:latest', 'qwen2.5-coder:3b', 'qwen2.5-coder:7b'],
      'qwen3.5:2b'
    ),
    'qwen2.5-coder:3b'
  );
  assert.equal(resolveAvailableOllamaModel(DEFAULT_STUDIO_MODEL, [], 'qwen3:4b'), 'qwen3:4b');
});

test('buildPassiveChatSystemInstruction enforces passive background reference framing for memory facts', () => {
  const fromMemory = buildPassiveChatSystemInstruction(undefined, {
    project_codename: 'Apollo',
    interface_theme: 'Obsidian & Orange'
  });
  assert.ok(fromMemory.includes(MEMORY_PASSIVE_GUIDANCE));
  assert.ok(fromMemory.includes('- project_codename: Apollo'));

  const legacyPrompt = buildPassiveChatSystemInstruction(
    'You are J.A.R.V.I.S.\n\nUser memory:\ncodename: Helios'
  );
  assert.ok(legacyPrompt.includes(MEMORY_PASSIVE_GUIDANCE));
  assert.ok(legacyPrompt.includes('codename: Helios'));

  // Legacy buildPassiveChatSystemInstruction without prompt still preserves memory
  const alreadyFramed = buildPassiveChatSystemInstruction(fromMemory, {
    project_codename: 'Apollo'
  });
  assert.equal(alreadyFramed.split(MEMORY_PASSIVE_GUIDANCE).length - 1, 1);

  // Standalone math / coding / vision queries omit Memory Bank completely (even if pre-embedded)
  const mathSystem = buildPassiveChatSystemInstruction(fromMemory, undefined, 'Solve 2x^2 - 8 = 0');
  assert.equal(mathSystem.includes('Apollo'), false);
  assert.equal(mathSystem.includes(MEMORY_PASSIVE_GUIDANCE), false);

  const codeSystem = buildPassiveChatSystemInstruction(
    fromMemory,
    { project_codename: 'Aegis-9', interface_theme: 'Obsidian & Orange' },
    'Write a Python binary search function'
  );
  assert.equal(codeSystem.includes('Aegis-9'), false);
  assert.equal(codeSystem.includes('Obsidian & Orange'), false);

  // Matching value token injects ONLY the matching entry
  const partialMatch = buildPassiveChatSystemInstruction(
    undefined,
    { project_codename: 'Aegis-9', gpu_spec: 'RTX 4070' },
    'Summarize the Aegis-9 architecture'
  );
  assert.equal(partialMatch.includes('Aegis-9'), true);
  assert.equal(partialMatch.includes('RTX 4070'), false);

  // Explicit personal / recall intent injects all entries
  const recallMatch = buildPassiveChatSystemInstruction(
    undefined,
    { project_codename: 'Aegis-9', gpu_spec: 'RTX 4070' },
    'What is my current setup and project?'
  );
  assert.equal(recallMatch.includes('Aegis-9'), true);
  assert.equal(recallMatch.includes('RTX 4070'), true);

  // Stopword / substring sanity check ("some" must not trigger "me")
  assert.deepEqual(
    selectRelevantMemoryEntries([['codename', 'Aegis-9']], 'Explain some properties of prime numbers'),
    []
  );
});

