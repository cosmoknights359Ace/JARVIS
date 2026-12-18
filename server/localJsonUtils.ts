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

export const PERSONAL_MEMORY_INTENT_REGEX =
  /\b(?:my|me|i'm|i\s+am|mine|myself|remember|recall|memory|memories|project|projects|setup|hardware|gpu|profile|about\s+me)\b/i;

const MEMORY_MATCH_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'onto', 'about',
  'your', 'you', 'are', 'was', 'were', 'will', 'can', 'has', 'have', 'had',
  'not', 'but', 'use', 'used', 'using', 'only', 'when', 'auto', 'default',
  'sticky', 'turn', 'turns', 'mode', 'assistant', 'user', 'system', 'jarvis',
  'j.a.r.v.i.s', 'general', 'fast', 'model', 'models', 'interface', 'theme',
  'value', 'note', 'notes', 'key', 'keys', 'fact', 'facts'
]);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholeToken(haystackLower: string, tokenLower: string): boolean {
  if (!tokenLower) return false;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegex(tokenLower)}(?=$|[^a-z0-9])`, 'i');
  return re.test(haystackLower);
}

function extractMeaningfulWords(raw: string, minLength: number): string[] {
  const tokens = String(raw || '')
    .toLowerCase()
    .split(/[^a-z0-9._-]+/i)
    .map((t) => t.replace(/^[._-]+|[._-]+$/g, '').trim())
    .filter((t) => t.length >= minLength && !MEMORY_MATCH_STOPWORDS.has(t));

  const expanded = new Set<string>();
  for (const token of tokens) {
    expanded.add(token);
    if (token.includes('_') || token.includes('-')) {
      for (const sub of token.split(/[._-]+/)) {
        if (sub.length >= minLength && !MEMORY_MATCH_STOPWORDS.has(sub)) {
          expanded.add(sub);
        }
      }
    }
  }
  return Array.from(expanded);
}

/**
 * Filters Memory Bank entries by relevance to `userPrompt`.
 * - Returns all entries if `userPrompt` shows explicit personal/recall intent.
 * - Otherwise returns only entries whose key or meaningful value token appears in `userPrompt`.
 */
export function selectRelevantMemoryEntries(
  entries: Array<[string, string]>,
  userPrompt: string
): Array<[string, string]> {
  if (!Array.isArray(entries) || entries.length === 0) return [];
  const prompt = String(userPrompt || '').trim();
  if (!prompt) return [];

  if (PERSONAL_MEMORY_INTENT_REGEX.test(prompt)) {
    return entries;
  }

  const lowerPrompt = prompt.toLowerCase();
  return entries.filter(([key, val]) => {
    const keyLower = key.trim().toLowerCase();
    const keyPhrase = keyLower.replace(/[_-]+/g, ' ').trim();
    if (
      keyLower.length >= 2 &&
      !MEMORY_MATCH_STOPWORDS.has(keyLower) &&
      containsWholeToken(lowerPrompt, keyLower)
    ) {
      return true;
    }
    if (
      keyPhrase.length >= 3 &&
      !MEMORY_MATCH_STOPWORDS.has(keyPhrase) &&
      containsWholeToken(lowerPrompt, keyPhrase)
    ) {
      return true;
    }

    const keyTokens = extractMeaningfulWords(key, 3);
    if (keyTokens.some((tok) => containsWholeToken(lowerPrompt, tok))) {
      return true;
    }

    const valTokens = extractMeaningfulWords(val, 3);
    return valTokens.some((tok) => containsWholeToken(lowerPrompt, tok));
  });
}

function stripAndExtractEmbeddedMemory(systemText: string): {
  cleanedSystem: string;
  extractedEntries: Array<[string, string]>;
} {
  const extractedEntries: Array<[string, string]> = [];
  const lines = systemText.split(/\r?\n/);
  const keptLines: string[] = [];

  let inMemoryBlock = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (trimmed.includes('passive background reference ONLY') || trimmed === MEMORY_PASSIVE_GUIDANCE) {
      continue;
    }

    if (
      /^Saved user facts \(passive reference\):$/i.test(trimmed) ||
      /^User memory:$/i.test(trimmed)
    ) {
      inMemoryBlock = true;
      continue;
    }

    if (inMemoryBlock) {
      if (!trimmed) {
        inMemoryBlock = false;
        continue;
      }
      const entryMatch = trimmed.match(/^(?:[-*]\s+)?([^:]+?):\s*(.+)$/);
      if (entryMatch) {
        const k = entryMatch[1].trim();
        const v = entryMatch[2].trim();
        if (k && v) extractedEntries.push([k, v]);
        continue;
      }
      inMemoryBlock = false;
    }

    keptLines.push(line);
  }

  const cleanedSystem = keptLines
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { cleanedSystem, extractedEntries };
}

/**
 * Ensures Memory Bank facts passed via `systemInstruction` or `memory`
 * are relevance-gated against `userPrompt` (when provided) and strictly framed
 * as passive background reference. On standalone math, coding, vision, or JSON
 * queries with no memory trigger, omits the Memory Bank block completely.
 */
export function buildPassiveChatSystemInstruction(
  systemInstruction?: unknown,
  memory?: unknown,
  userPrompt?: string
): string {
  const rawBase =
    typeof systemInstruction === 'string' && systemInstruction.trim()
      ? systemInstruction.trim()
      : 'You are J.A.R.V.I.S, a concise and technically accurate personal AI assistant.';

  const memMap = new Map<string, string>();
  const { cleanedSystem, extractedEntries } = stripAndExtractEmbeddedMemory(rawBase);

  for (const [k, v] of extractedEntries) {
    memMap.set(k, v);
  }

  if (memory && typeof memory === 'object' && !Array.isArray(memory)) {
    for (const [k, v] of Object.entries(memory as Record<string, unknown>)) {
      const cleanKey = k.trim();
      const cleanVal = v !== undefined && v !== null ? String(v).trim() : '';
      if (cleanKey && cleanVal) {
        memMap.set(cleanKey, cleanVal);
      }
    }
  }

  const allEntries = Array.from(memMap.entries());
  const selectedEntries =
    typeof userPrompt === 'string'
      ? selectRelevantMemoryEntries(allEntries, userPrompt)
      : allEntries;

  const base =
    cleanedSystem ||
    'You are J.A.R.V.I.S, a concise and technically accurate personal AI assistant.';

  if (selectedEntries.length === 0) {
    return base;
  }

  const formattedFacts = selectedEntries.map(([k, v]) => `- ${k}: ${v}`).join('\n');
  return `${base}\n\n${MEMORY_PASSIVE_GUIDANCE}\n\nSaved user facts (passive reference):\n${formattedFacts}`;
}

