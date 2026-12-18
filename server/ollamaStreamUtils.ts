/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 cosmoknight — J.A.R.V.I.S Ollama NDJSON Stream Parser
 *
 * Stateful chunk parser for Ollama `/api/chat` streaming responses.
 * Prevents dropped tokens on TCP packet splits, forwards `message.thinking`
 * and `message.content`, detects `done: true` cleanly, and surfaces Ollama
 * server errors instead of hanging forever.
 */

import {
  type HardwareProfile,
  type ModelDescriptor,
  resolveModelParamsB,
  resolveTierNumCtx,
  selectBestModelForTier
} from '../src/utils/hardwareTier.ts';

export interface OllamaNdjsonChunk {
  text?: string;
  thinking?: string;
  done?: boolean;
  doneReason?: string;
  error?: string;
}

export function consumeOllamaNdjson(
  carryBuffer: string,
  incomingText: string
): { events: OllamaNdjsonChunk[]; remainder: string } {
  const combined = carryBuffer + incomingText;
  const lines = combined.split('\n');
  const remainder = lines.pop() ?? '';
  const events: OllamaNdjsonChunk[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed?.error === 'string' && parsed.error.trim()) {
        events.push({ error: parsed.error.trim() });
        continue;
      }
      const thinking =
        typeof parsed?.message?.thinking === 'string' && parsed.message.thinking.length > 0
          ? parsed.message.thinking
          : undefined;
      const text =
        typeof parsed?.message?.content === 'string' ? parsed.message.content : undefined;
      const done = Boolean(parsed?.done);
      const doneReason =
        typeof parsed?.done_reason === 'string' && parsed.done_reason.trim()
          ? parsed.done_reason.trim()
          : undefined;
      if (text || thinking || done || doneReason) {
        const chunk: OllamaNdjsonChunk = { text, done };
        if (thinking !== undefined) {
          chunk.thinking = thinking;
        }
        if (doneReason) {
          chunk.doneReason = doneReason;
        }
        events.push(chunk);
      }
    } catch {
      // Ignore malformed/corrupt single line without stalling the stream
    }
  }

  return { events, remainder };
}

/**
 * Detects 7B, 8B, or larger local models from metadata or an Ollama tag name.
 */
export function isHeavyOllamaModel(model: ModelDescriptor): boolean {
  const billions = resolveModelParamsB(model);
  return billions !== null && billions >= 7;
}

/**
 * Studio / legacy VRAM guardrail for Ollama `options.num_ctx`:
 * - When `hardware` is supplied, uses dynamic tier rules capped by `defaultCtx`.
 * - Preserves existing 2-arg/3-arg behavior for studio engines (Xslide).
 */
export function resolveOllamaNumCtx(
  model: ModelDescriptor,
  defaultCtx = 4096,
  heavyCap = 2048,
  hardware?: HardwareProfile | null
): number {
  const safeDefault = Number.isFinite(defaultCtx) && defaultCtx > 0 ? Math.round(defaultCtx) : 4096;
  if (hardware) {
    return resolveTierNumCtx(model, hardware);
  }
  const safeHeavyCap = Number.isFinite(heavyCap) && heavyCap > 0 ? Math.round(heavyCap) : 2048;
  if (isHeavyOllamaModel(model)) {
    return Math.min(safeDefault, safeHeavyCap);
  }
  return safeDefault;
}

/**
 * Dynamic chat context window tuning driven by the detected hardware VRAM tier:
 * - Tier 1 (< 4 GB): 2048 for <= 3B, 1024 for 7B+
 * - Tier 2 (4-8 GB): 4096 for <= 4B, 3072 for 7B-8B
 * - Tier 3 (8-16 GB): 8192 for <= 8B, 4096 for 13B-14B
 * - Tier 4 (>= 16 GB): 16384 for <= 14B, 8192 for 20B+
 */
export function resolveChatOllamaNumCtx(
  model: ModelDescriptor,
  hardware?: HardwareProfile | null
): number {
  return resolveTierNumCtx(model, hardware);
}

/**
 * Selects the highest-capability installed chat model that fits comfortably
 * inside the detected hardware tier's `recommendedMaxParamsB` for startup warm-up.
 * Never warms vision/embedding models or models exceeding the tier limit.
 */
export function pickWarmUpModel(
  installedModels: ModelDescriptor[],
  preferredDefault = 'qwen3.5:2b',
  hardware?: HardwareProfile | null
): string | null {
  return selectBestModelForTier(installedModels, {
    hardware,
    preferCoding: false,
    preferredDefault,
    allowUnfitFallback: false
  });
}

export const THINKING_MIN_NUM_PREDICT = 3072;
export const DEFAULT_CHAT_MAX_TOKENS = 2048;

export const CONCISE_THINKING_HINT =
  'Keep your internal reasoning brief and concise, and move quickly to the final answer.';

/**
 * Computes Ollama `options.num_predict` for `/api/chat`.
 * Because Ollama counts `message.thinking` tokens against `num_predict`,
 * any active `think: true` request enforces a floor of at least 3072 tokens
 * so internal reasoning does not starve the visible answer.
 */
export function resolveChatNumPredict(
  requestedMaxTokens: unknown,
  thinkEnabled: boolean
): number {
  const num = Number(requestedMaxTokens);
  if (num === -1) {
    return -1;
  }
  const parsed = Number.isFinite(num) && num > 0 ? Math.round(num) : DEFAULT_CHAT_MAX_TOKENS;
  if (thinkEnabled) {
    return Math.max(parsed, THINKING_MIN_NUM_PREDICT);
  }
  return parsed;
}

/**
 * Appends a concise-reasoning guidance hint when `think: true` is active
 * on small local models (<= 4B parameters) so they avoid over-thinking.
 */
export function applyConciseThinkingHint(
  systemInstruction: string,
  model: ModelDescriptor,
  thinkEnabled: boolean
): string {
  if (!thinkEnabled) return systemInstruction;
  const paramsB = resolveModelParamsB(model);
  if (paramsB === null || paramsB > 4) {
    return systemInstruction;
  }
  const base = (systemInstruction || '').trim();
  if (base.includes(CONCISE_THINKING_HINT)) {
    return systemInstruction;
  }
  return base ? `${base}\n\n${CONCISE_THINKING_HINT}` : CONCISE_THINKING_HINT;
}

