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
  isCoderModelName,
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
export const QWEN35_THINKING_MIN_NUM_PREDICT = 3584;
export const QWEN35_SMALL_THINKING_MIN_NUM_CTX = 6144;
export const DEFAULT_CHAT_MAX_TOKENS = 2048;

export const CONCISE_THINKING_HINT =
  'Keep your internal reasoning brief and concise, and move quickly to the final answer.';

export function isQwen35Model(model: ModelDescriptor): boolean {
  const name = typeof model === 'string' ? model : model?.name || '';
  return /qwen3\.5/i.test(name);
}

/**
 * Computes Ollama `options.num_predict` for `/api/chat`.
 * Because Ollama counts `message.thinking` tokens against `num_predict`,
 * any active `think: true` request enforces a floor of at least 3072 tokens
 * (or 3584 tokens for Qwen 3.5) so internal reasoning does not starve the visible answer.
 */
export function resolveChatNumPredict(
  requestedMaxTokens: unknown,
  thinkEnabled: boolean,
  model?: ModelDescriptor
): number {
  const num = Number(requestedMaxTokens);
  if (num === -1) {
    return -1;
  }
  const parsed = Number.isFinite(num) && num > 0 ? Math.round(num) : DEFAULT_CHAT_MAX_TOKENS;
  if (thinkEnabled) {
    const floor =
      model && isQwen35Model(model) ? QWEN35_THINKING_MIN_NUM_PREDICT : THINKING_MIN_NUM_PREDICT;
    return Math.max(parsed, floor);
  }
  return parsed;
}

/**
 * Resolves `options.num_ctx` for `/api/chat`, bumping `<= 3B` Qwen 3.5 models
 * to at least 6144 tokens on 4 GB+ GPUs during Thinking mode so multi-part
 * reasoning never crowds out the final answer.
 */
export function resolveChatOllamaNumCtxForRequest(
  model: ModelDescriptor,
  hardware?: HardwareProfile | null,
  thinkEnabled = false
): number {
  const baseCtx = resolveTierNumCtx(model, hardware);
  if (isQwen35Model(model) && thinkEnabled) {
    const paramsB = resolveModelParamsB(model);
    const vramGb = hardware?.vramGb ?? 0;
    if (paramsB !== null && paramsB <= 3 && vramGb >= 4) {
      return Math.max(baseCtx, QWEN35_SMALL_THINKING_MIN_NUM_CTX);
    }
  }
  return baseCtx;
}

export interface OllamaChatOptions {
  temperature: number;
  num_ctx: number;
  num_predict: number;
  top_p?: number;
  top_k?: number;
  presence_penalty?: number;
  repeat_penalty?: number;
}

export interface BuildOllamaChatOptionsParams {
  model: ModelDescriptor;
  thinkEnabled: boolean;
  requestedTemperature?: unknown;
  requestedMaxTokens?: unknown;
  hardware?: HardwareProfile | null;
  isCoding?: boolean;
  isJson?: boolean;
  hasImages?: boolean;
}

export const CODING_ROUTE_REGEX =
  /\b(code|python|java|c\+\+|javascript|typescript|html|css|program|script|leetcode|bug|error|debug|function|class|react|sql|api|compile|algorithm|loop|variable|component|rust|golang|csharp|c#)\b/i;

/**
 * Detects whether a `/api/jarvis/chat` request belongs to the coding route
 * (explicit coding prompt, `/coder/i` resolved model, or immediate sticky coding history).
 */
export function isCodingRouteRequest(
  prompt: string,
  history?: Array<{ role?: string; content?: unknown }>,
  resolvedModel?: ModelDescriptor
): boolean {
  const modelName =
    typeof resolvedModel === 'string' ? resolvedModel : resolvedModel?.name || '';
  if (/coder/i.test(modelName) || isCoderModelName(modelName)) {
    return true;
  }
  if (CODING_ROUTE_REGEX.test(prompt || '')) {
    return true;
  }
  if (Array.isArray(history) && history.length > 0) {
    const recentTail = history.slice(-2);
    for (const msg of recentTail) {
      const content = typeof msg?.content === 'string' ? msg.content : '';
      if (!content) continue;
      if (/```[\s\S]*?```/.test(content) || CODING_ROUTE_REGEX.test(content)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Builds `options` for Ollama `/api/chat`:
 * - Coding route or `/coder/i` models: clamps `temperature <= 0.2`, `top_p: 0.9`,
 *   `top_k: 40`, `repeat_penalty: 1.1`, `presence_penalty: 0`.
 * - Qwen 3.5 Thinking / Non-Thinking general chat & JSON/Vision presets preserved.
 */
export function buildOllamaChatOptions(params: BuildOllamaChatOptionsParams): OllamaChatOptions {
  const parsedTemp = Number(params.requestedTemperature);
  const userTemp = Number.isFinite(parsedTemp) && parsedTemp >= 0 ? parsedTemp : 0.7;
  const numCtx = resolveChatOllamaNumCtxForRequest(
    params.model,
    params.hardware,
    params.thinkEnabled
  );
  const numPredict = resolveChatNumPredict(
    params.requestedMaxTokens,
    params.thinkEnabled,
    params.model
  );

  const modelName = typeof params.model === 'string' ? params.model : params.model?.name || '';
  const isCoderOrCodingRoute = Boolean(
    params.isCoding || /coder/i.test(modelName) || isCoderModelName(modelName)
  );

  if (isCoderOrCodingRoute) {
    return {
      temperature: Math.min(userTemp, 0.2),
      top_p: 0.9,
      top_k: 40,
      repeat_penalty: 1.1,
      presence_penalty: 0,
      num_ctx: numCtx,
      num_predict: numPredict
    };
  }

  if (!isQwen35Model(params.model)) {
    return {
      temperature: userTemp,
      num_ctx: numCtx,
      num_predict: numPredict
    };
  }

  if (params.isJson || params.hasImages) {
    return {
      temperature: userTemp,
      top_p: params.thinkEnabled ? 0.95 : 0.8,
      top_k: 20,
      presence_penalty: 0,
      repeat_penalty: 1.0,
      num_ctx: numCtx,
      num_predict: numPredict
    };
  }

  if (params.thinkEnabled) {
    return {
      temperature: Math.max(userTemp, 1.0),
      top_p: 0.95,
      top_k: 20,
      presence_penalty: 1.5,
      repeat_penalty: 1.0,
      num_ctx: numCtx,
      num_predict: numPredict
    };
  }

  return {
    temperature: userTemp,
    top_p: 0.8,
    top_k: 20,
    presence_penalty: 1.5,
    repeat_penalty: 1.0,
    num_ctx: numCtx,
    num_predict: numPredict
  };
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

/**
 * Portable VRAM Swap Guard decision helper:
 * On CPU / Low VRAM and Entry GPU tiers (`vramGb < 8`), switching to a different
 * Ollama model requires explicitly unloading the previous model (`keep_alive: 0`)
 * first so two quantized models never compete for limited VRAM/RAM.
 */
export function shouldUnloadPreviousOllamaModel(
  lastActiveModel: string | null | undefined,
  nextModel: string | null | undefined,
  hardware?: HardwareProfile | null
): boolean {
  const prev = typeof lastActiveModel === 'string' ? lastActiveModel.trim() : '';
  const next = typeof nextModel === 'string' ? nextModel.trim() : '';
  if (!prev || !next) return false;
  if (prev.toLowerCase() === next.toLowerCase()) return false;
  if (!hardware) return false;
  return (
    hardware.vramGb < 8 ||
    hardware.tier === 'CPU / Low VRAM' ||
    hardware.tier === 'Entry GPU'
  );
}

