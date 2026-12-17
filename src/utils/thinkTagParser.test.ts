import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createThinkStreamState,
  flushInlineThinkState,
  splitInlineThinkChunk,
  stripThinkTags
} from './thinkTagParser';

test('splitInlineThinkChunk splits <think>...</think> safely across partial tag chunk boundaries', () => {
  const state = createThinkStreamState();
  const chunks = [
    'Pre<thi',
    'nk>step 1',
    ' step 2</th',
    'ink>\n\nFinal answer'
  ];

  let thinking = '';
  let content = '';
  for (const chunk of chunks) {
    const res = splitInlineThinkChunk(state, chunk);
    thinking += res.thinking;
    content += res.content;
  }
  const tail = flushInlineThinkState(state);
  thinking += tail.thinking;
  content += tail.content;

  assert.equal(thinking, 'step 1 step 2');
  assert.equal(content, 'Pre\n\nFinal answer');
});

test('splitInlineThinkChunk strips stray closing </think> tags without losing answer', () => {
  const state = createThinkStreamState();
  const res1 = splitInlineThinkChunk(state, 'Wait</th');
  const res2 = splitInlineThinkChunk(state, 'ink>\n\nHello!');
  const tail = flushInlineThinkState(state);

  assert.equal(res1.thinking + res2.thinking + tail.thinking, '');
  assert.equal(res1.content + res2.content + tail.content, 'Wait\n\nHello!');
});

test('stripThinkTags removes complete blocks and stray tags cleanly', () => {
  assert.equal(
    stripThinkTags('<think>internal reasoning</think>\n\n{"ok":true}'),
    '{"ok":true}'
  );
  assert.equal(stripThinkTags('</think>\n{"ok":true}'), '{"ok":true}');
});
