/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 cosmoknight — J.A.R.V.I.S Local Model & JSON Utilities
 *
 * Pure, testable helpers for local Ollama models:
 * - Resilient JSON extraction (handles <think> blocks, markdown code fences, or stray wrapper text)
 * - Missing-fact detection (maps "I don't know." / "[NEEDS INPUT]" cleanly)
 * - Installed-model tag resolution with Qwen 3 / 3.5 tier-aware local fallback
 */

import {
  type HardwareProfile,
  isEmbeddingOrNonChatModel,
  type ModelDescriptor,
  selectBestModelForTier
} from '../src/utils/hardwareTier.ts';
import { stripThinkTags } from '../src/utils/thinkTagParser.ts';

export const DEFAULT_STUDIO_MODEL = 'auto';
export const DEFAULT_STUDIO_NUM_CTX = 8192;

/**
 * Extracts and parses the primary JSON object or array from a local LLM response.
 * Strips inline `<think>...</think>` blocks, handles raw JSON, ```json fenced blocks,
 * or JSON surrounded by minor prose.
 */
export function extractJsonPayload(raw: string): any | null {
  if (typeof raw !== 'string') return null;
  const trimmed = stripThinkTags(raw).trim();
  if (!trimmed) return null;

  // 1. Direct parse fast-path
  try {
    return JSON.parse(trimmed);
  } catch {
    // continue to extraction heuristics
  }

  // 2. Strip ```json ... ``` or ``` ... ``` fenced block if present
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    try {
      return JSON.parse(fenceMatch[1].trim());
    } catch {
      // continue
    }
  }

  // 3. Balanced top-level JSON object or array scan
  const firstObj = trimmed.indexOf('{');
  const firstArr = trimmed.indexOf('[');
  let startIdx = -1;
  let openChar = '{';
  let closeChar = '}';

  if (firstObj !== -1 && (firstArr === -1 || firstObj < firstArr)) {
    startIdx = firstObj;
    openChar = '{';
    closeChar = '}';
  } else if (firstArr !== -1) {
    startIdx = firstArr;
    openChar = '[';
    closeChar = ']';
  }

  if (startIdx === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = startIdx; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === openChar) {
      depth++;
    } else if (ch === closeChar) {
      depth--;
      if (depth === 0) {
        const candidate = trimmed.slice(startIdx, i + 1);
        try {
          return JSON.parse(candidate);
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

/**
 * Returns true when a model answer indicates missing/ungrounded information
 * (including "[NEEDS INPUT]" and tuned "I don't know." response).
 */
export function isMissingFieldAnswer(answer: string): boolean {
  const normalized = String(answer || '')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim();

  if (!normalized) return true;
  if (/\[needs input\]/i.test(normalized)) return true;

  const exactMissingPatterns = [
    /^i\s+don['’]?t\s+know\.?!*$/i,
    /^i\s+do\s+not\s+know\.?!*$/i,
    /^unknown\.?$/i,
    /^n\/a\.?$/i,
    /^none\s+provided\.?$/i,
    /^not\s+(?:provided|specified|available|found|mentioned)(?:\s+in(?:\s+the)?\s+(?:context|document|memory|notes))?\.?$/i,
    /^missing(?:\s+data|\s+information)?\.?$/i,
    /^cannot\s+be\s+determined(?:\s+from(?:\s+the)?\s+context)?\.?$/i
  ];

  return exactMissingPatterns.some((re) => re.test(normalized));
}

function toName(d: ModelDescriptor): string {
  return typeof d === 'string' ? d.trim() : (d?.name || '').trim();
}

/**
 * Resolves the requested Ollama model against the server's installed model list.
 * - Excludes embedding/non-chat models automatically.
 * - When `preferredModel` is `'auto'` (or empty), routes to the best Qwen 3/3.5
 *   or compatible installed general chat model.
 * - Prefers exact match or implicit `:latest` match for explicit tags, falling back
 *   to `fallbackModel` or tier-matched chat models when absent.
 */
export function resolveAvailableOllamaModel(
  preferredModel: string,
  installedModels: ModelDescriptor[],
  fallbackModel = 'qwen3.5:2b',
  hardware?: HardwareProfile | null,
  options?: { preferSlides?: boolean }
): string {
  const requested = (preferredModel || DEFAULT_STUDIO_MODEL).trim();
  if (!Array.isArray(installedModels) || installedModels.length === 0) {
    return requested === 'auto' ? fallbackModel : requested;
  }

  const chatDescriptors = installedModels.filter((item) => {
    const name = toName(item);
    if (!name) return false;
    if (typeof item !== 'string' && item.isChat === false) return false;
    const caps = typeof item !== 'string' ? item.capabilities : undefined;
    return !isEmbeddingOrNonChatModel(name, caps);
  });

  const installedNames = chatDescriptors.map(toName);
  if (installedNames.length === 0) {
    return requested === 'auto' ? fallbackModel : requested;
  }

  const findMatch = (target: string): string | null => {
    const clean = target.trim();
    if (!clean || clean.toLowerCase() === 'auto') return null;
    const exact = installedNames.find((m) => m === clean);
    if (exact) return exact;

    const lower = clean.toLowerCase();
    const ciExact = installedNames.find((m) => m.toLowerCase() === lower);
    if (ciExact) return ciExact;

    const base = lower.endsWith(':latest') ? lower.slice(0, -7) : lower;
    const withLatest = `${base}:latest`;
    const tagMatch = installedNames.find((m) => {
      const ml = m.toLowerCase();
      return ml === base || ml === withLatest;
    });
    return tagMatch || null;
  };

  if (requested.toLowerCase() === 'auto') {
    const autoPick = selectBestModelForTier(chatDescriptors, {
      hardware,
      preferSlides: options?.preferSlides,
      preferredDefault: fallbackModel,
      allowUnfitFallback: true
    });
    if (autoPick) return autoPick;
  }

  const direct = findMatch(requested);
  if (direct) return direct;

  if (options?.preferSlides) {
    const slidePick = selectBestModelForTier(chatDescriptors, {
      hardware,
      preferSlides: true,
      preferredDefault: fallbackModel,
      allowUnfitFallback: true
    });
    if (slidePick) return slidePick;
  }

  const fallback = findMatch(fallbackModel);
  if (fallback) return fallback;

  const tierPick = selectBestModelForTier(chatDescriptors, {
    hardware,
    preferSlides: options?.preferSlides,
    preferredDefault: fallbackModel,
    allowUnfitFallback: true
  });
  return tierPick || installedNames[0] || requested;
}

export const MEMORY_PASSIVE_GUIDANCE =
  "The saved user facts below are passive background reference ONLY. Use them ONLY when the user's current prompt directly asks about or depends on them. Never insert saved project names, codenames, or unrelated facts into headings, titles, or general answers.";

/**
 * Ensures any memory bank facts passed via `systemInstruction` or `memory`
 * are strictly framed as passive background reference so small local models
 * (e.g. qwen3.5:2b, qwen3:4b) do not leak saved project names or themes into
 * unrelated headings, titles, or general responses.
 */
export function buildPassiveChatSystemInstruction(
  systemInstruction?: unknown,
  memory?: unknown
): string {
  const base =
    typeof systemInstruction === 'string' && systemInstruction.trim()
      ? systemInstruction.trim()
      : 'You are J.A.R.V.I.S, a concise and technically accurate personal AI assistant.';

  const memEntries =
    memory && typeof memory === 'object' && !Array.isArray(memory)
      ? Object.entries(memory as Record<string, unknown>).filter(
          ([k, v]) => k.trim().length > 0 && v !== undefined && v !== null && String(v).trim().length > 0
        )
      : [];

  let framed = base;

  // If a caller injected raw "User memory:" without passive guidance, wrap it cleanly
  if (/User memory:/i.test(framed) && !framed.includes('passive background reference ONLY')) {
    framed = framed.replace(
      /User memory:/i,
      `${MEMORY_PASSIVE_GUIDANCE}\n\nSaved user facts (passive reference):`
    );
  }

  // If structured memory entries were sent alongside systemInstruction without already being embedded
  if (
    memEntries.length > 0 &&
    !framed.includes('Saved user facts (passive reference):') &&
    !framed.includes('passive background reference ONLY')
  ) {
    const formattedFacts = memEntries.map(([k, v]) => `- ${k.trim()}: ${String(v).trim()}`).join('\n');
    framed = `${framed}\n\n${MEMORY_PASSIVE_GUIDANCE}\n\nSaved user facts (passive reference):\n${formattedFacts}`;
  }

  return framed;
}
