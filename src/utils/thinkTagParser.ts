/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 cosmoknight — J.A.R.V.I.S Streaming Think-Tag Splitter
 *
 * Separates inline `<think>...</think>` blocks from model output streams in real time
 * without breaking across arbitrary chunk boundaries, while preserving clean Markdown.
 */

export interface ThinkStreamState {
  inThink: boolean;
  carry: string;
}

export function createThinkStreamState(): ThinkStreamState {
  return { inThink: false, carry: '' };
}

const OPEN_TAG = '<think>';
const CLOSE_TAG = '</think>';

function trailingPrefixLength(text: string, target: string): number {
  const lower = text.toLowerCase();
  const maxLen = Math.min(lower.length, target.length - 1);
  for (let len = maxLen; len > 0; len--) {
    if (lower.endsWith(target.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Consumes a streaming text chunk and routes text inside `<think>...</think>`
 * to `thinking` and everything else to `content`. Holds back partial tag prefixes
 * across chunk boundaries so tags split across packets never leak into output.
 */
export function splitInlineThinkChunk(
  state: ThinkStreamState,
  incoming: string
): { thinking: string; content: string } {
  if (!incoming) return { thinking: '', content: '' };

  let buf = state.carry + incoming;
  state.carry = '';

  let thinking = '';
  let content = '';

  while (buf.length > 0) {
    const lower = buf.toLowerCase();
    if (!state.inThink) {
      const openIdx = lower.indexOf(OPEN_TAG);
      const strayCloseIdx = lower.indexOf(CLOSE_TAG);

      if (strayCloseIdx !== -1 && (openIdx === -1 || strayCloseIdx < openIdx)) {
        // Strip stray closing </think> tag if model emitted it without an opening tag
        content += buf.slice(0, strayCloseIdx);
        buf = buf.slice(strayCloseIdx + CLOSE_TAG.length);
        continue;
      }

      if (openIdx !== -1) {
        content += buf.slice(0, openIdx);
        buf = buf.slice(openIdx + OPEN_TAG.length);
        state.inThink = true;
        continue;
      }

      const holdOpen = trailingPrefixLength(buf, OPEN_TAG);
      const holdClose = trailingPrefixLength(buf, CLOSE_TAG);
      const hold = Math.max(holdOpen, holdClose);
      if (hold > 0) {
        content += buf.slice(0, buf.length - hold);
        state.carry = buf.slice(buf.length - hold);
      } else {
        content += buf;
      }
      buf = '';
    } else {
      const closeIdx = lower.indexOf(CLOSE_TAG);
      if (closeIdx !== -1) {
        thinking += buf.slice(0, closeIdx);
        buf = buf.slice(closeIdx + CLOSE_TAG.length);
        state.inThink = false;
        continue;
      }

      const hold = trailingPrefixLength(buf, CLOSE_TAG);
      if (hold > 0) {
        thinking += buf.slice(0, buf.length - hold);
        state.carry = buf.slice(buf.length - hold);
      } else {
        thinking += buf;
      }
      buf = '';
    }
  }

  return { thinking, content };
}

/**
 * Flushes any buffered trailing characters at end-of-stream.
 */
export function flushInlineThinkState(state: ThinkStreamState): {
  thinking: string;
  content: string;
} {
  const leftover = state.carry;
  state.carry = '';
  if (!leftover) return { thinking: '', content: '' };
  if (state.inThink) {
    state.inThink = false;
    return { thinking: leftover, content: '' };
  }
  return { thinking: '', content: leftover };
}

/**
 * Strips any complete or stray `<think>...</think>` tags from a static string.
 */
export function stripThinkTags(text: string): string {
  if (typeof text !== 'string' || !text) return '';
  return text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<\/?think>/gi, '')
    .trimStart();
}
