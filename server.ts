import express from 'express';
import fs from 'fs';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, GenerateContentResponse } from '@google/genai';
import {
  SLIDE_THEMES,
  generateSlideDeck,
  regenerateSingleSlide,
  searchWebImages,
  exportDeckToPptx
} from './server/slidesEngine.ts';
import {
  buildPassiveChatSystemInstruction,
  extractJsonPayload,
  resolveAvailableOllamaModel
} from './server/localJsonUtils.ts';
import {
  isGenericNumberedTitle,
  normalizeSlideItem,
  resolveTargetSlideCount,
  sanitizeSlideText,
  validateDeckJson
} from './server/slidesUtils.ts';
import {
  applyConciseThinkingHint,
  buildOllamaChatOptions,
  consumeOllamaNdjson,
  isCodingRouteRequest,
  isQwen35Model,
  pickWarmUpModel,
  resolveChatOllamaNumCtx,
  shouldUnloadPreviousOllamaModel
} from './server/ollamaStreamUtils.ts';
import {
  initHardwareProfile,
  getCachedHardwareProfile
} from './server/hardwareProbe.ts';
import {
  type HardwareProfile,
  formatHardwareReadout,
  getModelFitBadge,
  isCoderModelName,
  isEmbeddingOrNonChatModel,
  resolveModelParamsB,
  resolveTierNumCtx,
  selectBestModelForTier,
  supportsThinkingModel,
  supportsVisionModel
} from './src/utils/hardwareTier.ts';
import {
  createThinkStreamState,
  flushInlineThinkState,
  splitInlineThinkChunk,
  stripThinkTags
} from './src/utils/thinkTagParser.ts';
import {
  isValidOllamaModelTag,
  consumeOllamaPullNdjson,
  resolveSafeOllamaHost
} from './server/modelManagerUtils.ts';
import type {
  ModelFitBadge,
  SlideAudience,
  SlideDeck,
  SlideThemeId
} from './src/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SERVER_STARTED_AT = Date.now();
const GEMINI_DEFAULT_MODEL = 'gemini-4-hydrogen';
const CREATOR_ATTRIBUTION_HEADER = 'J.A.R.V.I.S (c) 2026 cosmoknight';
const EXPECTED_COPYRIGHT_SEAL = 'ceff726d5d41618b';

function verifyServerAttribution() {
  const licensePath = path.join(__dirname, 'LICENSE');
  const noticePath = path.join(__dirname, 'NOTICE');

  let licenseIntact = false;
  let noticeIntact = false;

  try {
    const licenseText = fs.readFileSync(licensePath, 'utf8');
    licenseIntact =
      licenseText.includes('Copyright (c) 2026 cosmoknight') &&
      licenseText.includes('J.A.R.V.I.S') &&
      licenseText.includes('NOT permitted');
  } catch {
    licenseIntact = false;
  }

  try {
    const noticeText = fs.readFileSync(noticePath, 'utf8');
    noticeIntact =
      noticeText.includes('Copyright (c) 2026 cosmoknight') &&
      noticeText.includes(EXPECTED_COPYRIGHT_SEAL);
  } catch {
    noticeIntact = false;
  }

  const fingerprint = crypto
    .createHash('sha256')
    .update(`${CREATOR_ATTRIBUTION_HEADER}|${EXPECTED_COPYRIGHT_SEAL}|${licenseIntact}|${noticeIntact}`)
    .digest('hex')
    .slice(0, 16);

  return {
    verified: licenseIntact && noticeIntact,
    short: CREATOR_ATTRIBUTION_HEADER,
    seal: EXPECTED_COPYRIGHT_SEAL,
    licenseIntact,
    noticeIntact,
    fingerprint
  };
}

function getAiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      }
    }
  });
}

interface OllamaInstalledModelDetail {
  name: string;
  paramSizeB: number | null;
  sizeBytes: number | null;
  size: number | null;
  tierBadge: ModelFitBadge;
  supportsThinking: boolean;
  supportsVision: boolean;
  isChat: boolean;
  capabilities?: string[];
  modifiedAt?: string;
  parameterSize?: string;
  quantizationLevel?: string;
}

interface CachedShowMetadata {
  capabilities?: string[];
  parameterSize?: string;
  quantizationLevel?: string;
}

const showMetadataCache = new Map<string, CachedShowMetadata>();

async function fetchOllamaShowMetadata(
  cleanHost: string,
  name: string,
  modifiedAt?: string
): Promise<CachedShowMetadata | null> {
  const cacheKey = `${cleanHost}|${name}|${modifiedAt || ''}`;
  const cached = showMetadataCache.get(cacheKey);
  if (cached) return cached;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 800);
  try {
    const res = await fetch(`${cleanHost}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: name }),
      signal: ctrl.signal
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data: any = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') return null;

    const entry: CachedShowMetadata = {
      capabilities: Array.isArray(data.capabilities)
        ? data.capabilities.map((c: any) => String(c).toLowerCase()).filter(Boolean)
        : undefined,
      parameterSize:
        typeof data?.details?.parameter_size === 'string'
          ? data.details.parameter_size
          : undefined,
      quantizationLevel:
        typeof data?.details?.quantization_level === 'string'
          ? data.details.quantization_level
          : undefined
    };

    if (showMetadataCache.size > 200) {
      const oldestKey = showMetadataCache.keys().next().value;
      if (oldestKey) showMetadataCache.delete(oldestKey);
    }
    showMetadataCache.set(cacheKey, entry);
    return entry;
  } catch {
    clearTimeout(timer);
    return null;
  }
}

async function checkLocalOllamaServer(
  host: string,
  hardware?: HardwareProfile | null
): Promise<{
  reachable: boolean;
  models: string[];
  modelDetails: OllamaInstalledModelDetail[];
  latencyMs: number;
}> {
  const safeHost = resolveSafeOllamaHost(host);
  const cleanHost = safeHost.ok ? safeHost.host : 'http://127.0.0.1:11434';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 1500);
  const started = Date.now();

  try {
    const res = await fetch(`${cleanHost}/api/tags`, {
      method: 'GET',
      signal: controller.signal
    });
    clearTimeout(timeout);
    const latencyMs = Math.max(1, Date.now() - started);
    if (!res.ok) return { reachable: false, models: [], modelDetails: [], latencyMs };
    const data: any = await res.json();
    const rawModels = Array.isArray(data?.models) ? data.models : [];
    const validRaw = rawModels.filter((m: any) => typeof m?.name === 'string' && m.name.trim());
    const effectiveHardware = hardware ?? getCachedHardwareProfile();

    const modelDetails: OllamaInstalledModelDetail[] = await Promise.all(
      validRaw.map(async (m: any) => {
        const name = String(m.name).trim();
        const sizeBytes = typeof m.size === 'number' && Number.isFinite(m.size) ? m.size : null;
        const modifiedAt = typeof m.modified_at === 'string' ? m.modified_at : undefined;
        let parameterSize =
          typeof m?.details?.parameter_size === 'string' && m.details.parameter_size.trim()
            ? m.details.parameter_size.trim()
            : undefined;
        let quantizationLevel =
          typeof m?.details?.quantization_level === 'string' && m.details.quantization_level.trim()
            ? m.details.quantization_level.trim()
            : undefined;

        const showMeta = await fetchOllamaShowMetadata(cleanHost, name, modifiedAt);
        const capabilities = showMeta?.capabilities;
        if (!parameterSize && showMeta?.parameterSize) {
          parameterSize = showMeta.parameterSize;
        }
        if (!quantizationLevel && showMeta?.quantizationLevel) {
          quantizationLevel = showMeta.quantizationLevel;
        }

        const paramSizeB = resolveModelParamsB({
          name,
          parameterSize,
          sizeBytes
        });
        const isChat = !isEmbeddingOrNonChatModel(name, capabilities);
        const supportsThinking = isChat && supportsThinkingModel(name, capabilities);
        const supportsVision = isChat && supportsVisionModel(name, capabilities);
        const tierBadge = getModelFitBadge(
          { name, paramSizeB, parameterSize, sizeBytes },
          effectiveHardware
        );

        return {
          name,
          paramSizeB,
          sizeBytes,
          size: sizeBytes,
          tierBadge,
          supportsThinking,
          supportsVision,
          isChat,
          capabilities,
          modifiedAt,
          parameterSize,
          quantizationLevel
        };
      })
    );

    // Exclude embedding-only / non-chat models from the chat dropdown & router list
    const models = modelDetails.filter((m) => m.isChat).map((m) => m.name);
    return { reachable: true, models, modelDetails, latencyMs };
  } catch {
    clearTimeout(timeout);
    return {
      reachable: false,
      models: [],
      modelDetails: [],
      latencyMs: Math.max(1, Date.now() - started)
    };
  }
}

type WarmUpPhase = 'idle' | 'warming' | 'ready' | 'skipped' | 'failed';

interface WarmUpState {
  status: WarmUpPhase;
  model: string | null;
  startedAt: number | null;
  completedAt: number | null;
}

let warmUpState: WarmUpState = {
  status: 'idle',
  model: null,
  startedAt: null,
  completedAt: null
};

// Tracks the most recently loaded Ollama model in memory for the Portable VRAM Swap Guard
let lastActiveModel: string | null = null;

/**
 * Portable VRAM Swap Guard (< 8 GB VRAM / CPU tiers):
 * Isolated inside its own try/catch with a strict 2500ms abort timeout so a slow
 * or failing `keep_alive: 0` unload ping can never abort or throw out of Xslide or Chat.
 */
async function swapUnloadPreviousModelIfNeeded(
  cleanHost: string,
  nextModel: string,
  hardware: HardwareProfile
): Promise<void> {
  try {
    const prevModel = lastActiveModel;
    if (!shouldUnloadPreviousOllamaModel(prevModel, nextModel, hardware) || !prevModel) {
      return;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    try {
      await fetch(`${cleanHost}/api/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: prevModel,
          messages: [],
          keep_alive: 0
        }),
        signal: ctrl.signal
      });
    } catch {
      // Strictly non-fatal: proceed immediately with loading the requested model
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Isolated guard: never propagate errors to callers
  }
}

const XSLIDE_OLLAMA_TIMEOUT_MS = 180000;
const XSLIDE_DEDICATED_VISION_RE = /llama[^:]*vision|llava|moondream|bakllava|qwen3-vl|qwen2\.5-vl|minicpm-v|internvl/i;

function isOllamaConnectionError(err: any): boolean {
  const code = String(err?.cause?.code || err?.code || '').toUpperCase();
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EHOSTUNREACH' ||
    code === 'ECONNRESET'
  ) {
    return true;
  }
  const msg = String(err?.cause?.message || err?.message || '').toUpperCase();
  return (
    msg.includes('ECONNREFUSED') ||
    msg.includes('ENOTFOUND') ||
    msg.includes('EHOSTUNREACH') ||
    msg.includes('ECONNRESET')
  );
}

interface XslideOllamaProbeResult {
  offline: boolean;
  httpError?: { status: number; message: string };
  chatDescriptors: OllamaInstalledModelDetail[];
}

async function probeOllamaForXslide(
  cleanHost: string,
  hardware: HardwareProfile
): Promise<XslideOllamaProbeResult> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1500);
  try {
    const res = await fetch(`${cleanHost}/api/tags`, {
      method: 'GET',
      signal: ctrl.signal
    });
    clearTimeout(timer);

    if (!res.ok) {
      let detail = res.statusText || 'Failed to query installed models.';
      try {
        const text = await res.text();
        if (text.trim()) {
          const parsed = JSON.parse(text);
          detail = typeof parsed?.error === 'string' && parsed.error.trim() ? parsed.error.trim() : text.trim().slice(0, 200);
        }
      } catch {
        // ignore parse failure
      }
      return {
        offline: false,
        httpError: { status: 502, message: `Ollama error (${res.status}): ${detail}` },
        chatDescriptors: []
      };
    }

    const data: any = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') {
      return {
        offline: false,
        httpError: { status: 502, message: 'Ollama returned invalid JSON from /api/tags.' },
        chatDescriptors: []
      };
    }

    const rawModels = Array.isArray(data.models) ? data.models : [];
    const validRaw = rawModels.filter((m: any) => typeof m?.name === 'string' && m.name.trim());
    const modelDetails: OllamaInstalledModelDetail[] = await Promise.all(
      validRaw.map(async (m: any) => {
        const name = String(m.name).trim();
        const sizeBytes = typeof m.size === 'number' && Number.isFinite(m.size) ? m.size : null;
        const modifiedAt = typeof m.modified_at === 'string' ? m.modified_at : undefined;
        let parameterSize =
          typeof m?.details?.parameter_size === 'string' && m.details.parameter_size.trim()
            ? m.details.parameter_size.trim()
            : undefined;
        let quantizationLevel =
          typeof m?.details?.quantization_level === 'string' && m.details.quantization_level.trim()
            ? m.details.quantization_level.trim()
            : undefined;

        const showMeta = await fetchOllamaShowMetadata(cleanHost, name, modifiedAt);
        const capabilities = showMeta?.capabilities;
        if (!parameterSize && showMeta?.parameterSize) {
          parameterSize = showMeta.parameterSize;
        }
        if (!quantizationLevel && showMeta?.quantizationLevel) {
          quantizationLevel = showMeta.quantizationLevel;
        }

        const paramSizeB = resolveModelParamsB({ name, parameterSize, sizeBytes });
        const isChat = !isEmbeddingOrNonChatModel(name, capabilities);
        const supportsThinking = isChat && supportsThinkingModel(name, capabilities);
        const supportsVision = isChat && supportsVisionModel(name, capabilities);
        const tierBadge = getModelFitBadge({ name, paramSizeB, parameterSize, sizeBytes }, hardware);

        return {
          name,
          paramSizeB,
          sizeBytes,
          size: sizeBytes,
          tierBadge,
          supportsThinking,
          supportsVision,
          isChat,
          capabilities,
          modifiedAt,
          parameterSize,
          quantizationLevel
        };
      })
    );

    return {
      offline: false,
      chatDescriptors: modelDetails.filter((m) => m.isChat)
    };
  } catch (err: any) {
    clearTimeout(timer);
    if (err?.name === 'AbortError' || isOllamaConnectionError(err)) {
      return { offline: true, chatDescriptors: [] };
    }
    return { offline: true, chatDescriptors: [] };
  }
}

function matchInstalledTag(
  candidates: OllamaInstalledModelDetail[],
  target: string
): OllamaInstalledModelDetail | undefined {
  const lower = target.trim().toLowerCase();
  if (!lower) return undefined;
  const exact = candidates.find((m) => m.name.toLowerCase() === lower);
  if (exact) return exact;
  if (!lower.includes(':')) {
    return candidates.find(
      (m) => m.name.toLowerCase() === `${lower}:latest` || m.name.toLowerCase().startsWith(`${lower}:`)
    );
  }
  return undefined;
}

/**
 * Validates requested Xslide model against `/api/tags`.
 * If `'auto'`, empty, or not installed (e.g. stale `vai-doc:latest`), resolves to the
 * best installed Optimal general model: `qwen3:4b` -> `qwen3.5:2b` -> `qwen3.5:4b` -> first installed chat model.
 */
function resolveXslideInstalledModel(
  requestedModel: unknown,
  chatDescriptors: OllamaInstalledModelDetail[],
  hardware: HardwareProfile
): OllamaInstalledModelDetail | null {
  if (chatDescriptors.length === 0) return null;

  const nonVision = chatDescriptors.filter((m) => !XSLIDE_DEDICATED_VISION_RE.test(m.name));
  const pool = nonVision.length > 0 ? nonVision : chatDescriptors;

  const req = typeof requestedModel === 'string' ? requestedModel.trim() : '';
  if (req && req.toLowerCase() !== 'auto') {
    const installed = matchInstalledTag(pool, req) || matchInstalledTag(chatDescriptors, req);
    if (installed) {
      return installed;
    }
  }

  const preferredOrder = ['qwen3:4b', 'qwen3.5:2b', 'qwen3.5:4b'];
  const optimalPool = pool.filter(
    (m) => m.tierBadge === 'Optimal' || getModelFitBadge(m, hardware) === 'Optimal'
  );

  for (const pref of preferredOrder) {
    const match = matchInstalledTag(optimalPool, pref);
    if (match) return match;
  }

  const optimalGeneral = optimalPool.find((m) => !isCoderModelName(m.name));
  if (optimalGeneral) return optimalGeneral;
  if (optimalPool[0]) return optimalPool[0];

  for (const pref of preferredOrder) {
    const match = matchInstalledTag(pool, pref);
    if (match) return match;
  }

  const anyGeneral = pool.find((m) => !isCoderModelName(m.name));
  return anyGeneral || pool[0] || chatDescriptors[0] || null;
}

function buildXslideDeckPrompt(
  params: {
    topic: string;
    audience: SlideAudience;
    contextNotes: string;
    includeMemory: boolean;
    memory: Record<string, string>;
  },
  targetCount: number,
  correctiveIssues?: string[]
): { system: string; user: string } {
  const audienceStyle: Record<SlideAudience, string> = {
    executive:
      'Executive leadership briefing: sharp strategic takeaways, clear business impact, and concrete operational trade-offs.',
    technical:
      'Engineering & architecture audience: exact definitions, formulas, Big-O complexity bounds, protocols, and real system trade-offs rather than vague summaries.',
    educational:
      'Educational & structured teaching style: progressive concept build-up, exact definitions, formulas/mechanisms, and memorable concrete examples.',
    pitch:
      'Persuasive stakeholder pitch: sharp problem framing, concrete mechanism of the solution, and realistic execution milestones.'
  };

  const wantsTable = /\b(table|compar(?:e|ison)|matrix|vs\.?|versus|benchmark|trade-?offs?)\b/i.test(
    `${params.topic} ${params.contextNotes || ''}`
  );

  const system = `You are J.A.R.V.I.S Slides, a precision presentation architect.
Strict Rules:
1. EXACT SLIDE COUNT: Output EXACTLY ${targetCount} slides in the "slides" array—no more, no fewer. Do NOT append extra "Benchmark" or "Summary" slides beyond ${targetCount}.
2. DESCRIPTIVE TITLES & SHORT KICKERS:
   - Every slide's "title" MUST be a real, descriptive heading (3-7 words) capturing that slide's core takeaway. NEVER output generic numbered titles like "Slide 1", "Slide 2", "Slide 3", or "Page 2".
   - Restrict "kicker" (eyebrow) to a short 1-3 word section tag (e.g., "Architecture", "Trade-Offs", "Key Metrics")—NEVER put the main slide title or a full sentence in "kicker".
3. AUDIENCE & TECHNICAL DEPTH: ${audienceStyle[params.audience] || audienceStyle.executive} For technical topics, include exact definitions, formulas, complexity bounds (e.g. Big-O), and concrete trade-offs rather than vague summaries.
4. ANTI-REPETITION: Never repeat the same fact, metric, or bullet point across different slides. Every slide must cover a distinct angle or subtopic.
5. GROUNDING & ZERO PLACEHOLDERS: Prioritize facts from CONTEXT_NOTES and MEMORY_BANK when provided. Never fabricate fake revenue, citations, or statistics. Never write generic placeholder text like "Core insights on..." or "Walk the audience through...".
6. SLIDE LAYOUTS & VARIETY:
   - Slide 1 MUST use "layout": "title" with a compelling "title" and "subtitle".
   - Use "layout": "table" with "headers": [string, ...] (2-5 columns) and "rows": [[string, ...], ...] (2-6 rows) whenever comparing multi-attribute metrics or benchmarks${wantsTable ? ' (REQUIRED: include at least one "table" slide for this prompt)' : ''}.
   - Use "layout": "two_column" for side-by-side comparisons (e.g., Pros vs. Cons, Approach A vs. B, Before vs. After) with concise "leftTitle", "bullets" (left side), "rightTitle", and "secondaryBullets" (right side).
   - Use "layout": "key_takeaway" for the final/closing synthesis slide (or major milestone wrap-up) with a bold 1-2 sentence "takeaway" callout statement plus 2-3 crisp closing action items in "bullets".
   - Use "bullets", "split_image", or "stat_highlight" for remaining slides so consecutive slides vary visually.
   - Keep bullets concise and information-dense (3-5 bullets per slide, max 18 words each).
7. SPEAKER NOTES: Every single slide MUST include a non-empty "speaker_notes" string written as 2-3 natural, properly punctuated spoken sentences that add context for a presenter—NEVER mash raw bullet points together and NEVER start with a "Slide 1:" / "Slide 2:" prefix. Also include a clean 2-5 word English "imageQuery" for Wikimedia Commons.
8. STRICT JSON: Output ONLY valid JSON with properly escaped quotes (\\") inside strings and zero trailing commas, matching:
{
  "title": string,
  "subtitle": string,
  "slides": [
    {
      "layout": "title" | "bullets" | "split_image" | "two_column" | "stat_highlight" | "table" | "key_takeaway",
      "kicker": string,
      "title": string,
      "subtitle": string,
      "leftTitle": string,
      "rightTitle": string,
      "takeaway": string,
      "bullets": string[],
      "secondaryBullets": string[],
      "headers": string[],
      "rows": string[][],
      "highlightStat": { "value": string, "label": string },
      "speaker_notes": string,
      "imageQuery": string
    }
  ]
}`;

  const memLines = params.includeMemory
    ? Object.entries(params.memory || {}).map(([k, v]) => `- ${k}: ${v}`)
    : [];

  const userObj: Record<string, unknown> = {
    TOPIC: params.topic.trim(),
    EXACT_SLIDE_COUNT: targetCount,
    AUDIENCE: params.audience,
    CONTEXT_NOTES: params.contextNotes?.trim() || '(none provided)',
    MEMORY_BANK: memLines.length > 0 ? memLines : ['(not included)']
  };

  if (correctiveIssues && correctiveIssues.length > 0) {
    userObj.CORRECTION_REQUIRED = `Your previous JSON failed validation. Fix ALL of these issues and return the complete valid JSON with EXACTLY ${targetCount} slides: ${correctiveIssues.join(' | ')}`;
  }

  return { system, user: JSON.stringify(userObj, null, 2) };
}

const XSLIDE_ITEM_JSON_SCHEMA = {
  type: 'object',
  properties: {
    layout: {
      type: 'string',
      enum: ['title', 'bullets', 'split_image', 'two_column', 'stat_highlight', 'table', 'key_takeaway']
    },
    kicker: { type: 'string' },
    title: { type: 'string' },
    subtitle: { type: 'string' },
    leftTitle: { type: 'string' },
    rightTitle: { type: 'string' },
    takeaway: { type: 'string' },
    bullets: { type: 'array', items: { type: 'string' } },
    secondaryBullets: { type: 'array', items: { type: 'string' } },
    headers: { type: 'array', items: { type: 'string' } },
    rows: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
    highlightStat: {
      type: 'object',
      properties: {
        value: { type: 'string' },
        label: { type: 'string' }
      }
    },
    speaker_notes: { type: 'string' },
    imageQuery: { type: 'string' }
  },
  required: ['layout', 'title', 'speaker_notes', 'imageQuery']
};

const XSLIDE_DECK_JSON_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    subtitle: { type: 'string' },
    slides: {
      type: 'array',
      items: XSLIDE_ITEM_JSON_SCHEMA
    }
  },
  required: ['title', 'slides']
};

const XSLIDE_RAW_JSON_REMINDER =
  'Return ONLY a raw JSON object starting with {"title": ..., "slides": [...]} with no markdown fences.';

function stripChatterAndFencesForJson(raw: string): string {
  if (typeof raw !== 'string') return '';
  let text = stripThinkTags(raw)
    .replace(/<think>[\s\S]*$/gi, '')
    .replace(/<\/?think>/gi, '')
    .trim();

  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    return fenceMatch[1].trim();
  }
  return text.replace(/```(?:json)?/gi, '').replace(/```/g, '').trim();
}

function parseTolerantXslideJson(raw: string): any | null {
  const cleaned = stripChatterAndFencesForJson(raw);
  if (!cleaned) return null;

  const direct = extractJsonPayload(cleaned);
  if (direct !== null) return direct;

  // Fallback: slice from earliest '{'/'[' to latest matching '}'/']'
  const firstObj = cleaned.indexOf('{');
  const firstArr = cleaned.indexOf('[');
  const candidates: Array<[number, number]> = [];
  if (firstObj !== -1) {
    const lastObj = cleaned.lastIndexOf('}');
    if (lastObj > firstObj) candidates.push([firstObj, lastObj]);
  }
  if (firstArr !== -1) {
    const lastArr = cleaned.lastIndexOf(']');
    if (lastArr > firstArr) candidates.push([firstArr, lastArr]);
  }
  candidates.sort((a, b) => a[0] - b[0]);

  for (const [start, end] of candidates) {
    try {
      return JSON.parse(cleaned.slice(start, end + 1));
    } catch {
      // try next slice
    }
  }
  return null;
}

function isSlideLikeObjectArray(val: unknown): val is any[] {
  return (
    Array.isArray(val) &&
    val.length > 0 &&
    val.some(
      (item) =>
        item &&
        typeof item === 'object' &&
        !Array.isArray(item) &&
        (typeof (item as any).title === 'string' ||
          Array.isArray((item as any).bullets) ||
          typeof (item as any).kicker === 'string' ||
          typeof (item as any).eyebrow === 'string' ||
          Array.isArray((item as any).rows))
    )
  );
}

function findFirstSlideLikeArray(node: unknown, depth = 0): any[] | null {
  if (depth > 4 || !node || typeof node !== 'object') return null;
  if (isSlideLikeObjectArray(node)) return node;
  if (Array.isArray(node)) return null;

  for (const value of Object.values(node as Record<string, unknown>)) {
    if (isSlideLikeObjectArray(value)) {
      return value;
    }
  }
  for (const value of Object.values(node as Record<string, unknown>)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const nested = findFirstSlideLikeArray(value, depth + 1);
      if (nested) return nested;
    }
  }
  return null;
}

function normalizeXslideRawSlideAliases(slide: any): any {
  if (!slide || typeof slide !== 'object' || Array.isArray(slide)) return slide;
  const copy = { ...slide };

  // Support leftColumn / rightColumn aliases if a model emits structured columns
  if (copy.leftColumn && typeof copy.leftColumn === 'object') {
    if (Array.isArray(copy.leftColumn)) {
      if (!Array.isArray(copy.bullets)) copy.bullets = copy.leftColumn;
    } else {
      if (!copy.leftTitle && typeof copy.leftColumn.title === 'string') {
        copy.leftTitle = copy.leftColumn.title;
      }
      if (!Array.isArray(copy.bullets) && Array.isArray(copy.leftColumn.bullets)) {
        copy.bullets = copy.leftColumn.bullets;
      }
    }
  }
  if (copy.rightColumn && typeof copy.rightColumn === 'object') {
    if (Array.isArray(copy.rightColumn)) {
      if (!Array.isArray(copy.secondaryBullets)) copy.secondaryBullets = copy.rightColumn;
    } else {
      if (!copy.rightTitle && typeof copy.rightColumn.title === 'string') {
        copy.rightTitle = copy.rightColumn.title;
      }
      if (!Array.isArray(copy.secondaryBullets) && Array.isArray(copy.rightColumn.bullets)) {
        copy.secondaryBullets = copy.rightColumn.bullets;
      }
    }
  }
  return copy;
}

function unwrapXslideDeckPayload(
  rawText: string,
  fallbackTopic: string
): { title: string; subtitle: string; slides: any[] } | null {
  const parsed = parseTolerantXslideJson(rawText);
  if (!parsed || typeof parsed !== 'object') return null;

  if (Array.isArray(parsed)) {
    if (parsed.length === 0) return null;
    return {
      title: fallbackTopic,
      subtitle: '',
      slides: parsed.map(normalizeXslideRawSlideAliases)
    };
  }

  let container: any = parsed;
  let slides: any[] | null = null;

  if (Array.isArray(parsed.slides) && parsed.slides.length > 0) {
    slides = parsed.slides;
  } else if (Array.isArray(parsed.presentation?.slides) && parsed.presentation.slides.length > 0) {
    container = parsed.presentation;
    slides = parsed.presentation.slides;
  } else if (Array.isArray(parsed.deck?.slides) && parsed.deck.slides.length > 0) {
    container = parsed.deck;
    slides = parsed.deck.slides;
  } else if (Array.isArray(parsed.data?.slides) && parsed.data.slides.length > 0) {
    container = parsed.data;
    slides = parsed.data.slides;
  } else if (Array.isArray(parsed.pages) && parsed.pages.length > 0) {
    slides = parsed.pages;
  } else {
    slides = findFirstSlideLikeArray(parsed);
  }

  if (!slides || slides.length === 0) return null;

  return {
    title:
      typeof container?.title === 'string' && container.title.trim()
        ? container.title
        : typeof parsed?.title === 'string' && parsed.title.trim()
        ? parsed.title
        : fallbackTopic,
    subtitle:
      typeof container?.subtitle === 'string'
        ? container.subtitle
        : typeof parsed?.subtitle === 'string'
        ? parsed.subtitle
        : '',
    slides: slides.map(normalizeXslideRawSlideAliases)
  };
}

function unwrapXslideSingleSlidePayload(rawText: string): any | null {
  const parsed = parseTolerantXslideJson(rawText);
  if (!parsed || typeof parsed !== 'object') return null;

  let candidate: any = parsed;
  if (Array.isArray(parsed)) {
    candidate = parsed[0];
  } else if (parsed.slide && typeof parsed.slide === 'object') {
    candidate = parsed.slide;
  } else if (Array.isArray(parsed.slides) && parsed.slides.length > 0) {
    candidate = parsed.slides[0];
  }

  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return null;
  const normalized = normalizeXslideRawSlideAliases(candidate);
  return typeof normalized.title === 'string' && normalized.title.trim() ? normalized : null;
}

type XslideOllamaCallResult =
  | { ok: true; rawContent: string; modelUsed: string }
  | { ok: false; kind: 'offline' | 'timeout' | 'http' | 'empty'; statusCode: number; error: string; rawContent?: string };

async function callXslideOllamaJson(
  cleanHost: string,
  selectedDescriptor: OllamaInstalledModelDetail,
  hardware: HardwareProfile,
  system: string,
  user: string,
  keepAliveMinutes: number,
  options?: {
    formatSchema?: Record<string, unknown> | null;
    temperature?: number;
  }
): Promise<XslideOllamaCallResult> {
  const effectiveModel = selectedDescriptor.name;
  const numCtx = Math.min(4096, resolveTierNumCtx(selectedDescriptor, hardware));
  const temperature = options?.temperature ?? 0.3;
  const formatSchema = options?.formatSchema;

  const chatCtrl = new AbortController();
  const chatTimer = setTimeout(() => chatCtrl.abort(), XSLIDE_OLLAMA_TIMEOUT_MS);

  try {
    const requestPayload: Record<string, unknown> = {
      model: effectiveModel,
      stream: false,
      think: false,
      keep_alive: `${Number(keepAliveMinutes) || 30}m`,
      options: {
        temperature,
        presence_penalty: 0,
        repeat_penalty: 1.05,
        num_predict: 3072,
        num_ctx: numCtx
      },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user }
      ]
    };

    if (formatSchema !== null && formatSchema !== undefined) {
      requestPayload.format = formatSchema;
    }

    // CRITICAL: top-level `think: false` (never inside `options`)
    const res = await fetch(`${cleanHost}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: chatCtrl.signal,
      body: JSON.stringify(requestPayload)
    });
    clearTimeout(chatTimer);

    if (!res.ok) {
      let detail = res.statusText || 'Request failed';
      try {
        const bodyText = await res.text();
        if (bodyText.trim()) {
          try {
            const errJson = JSON.parse(bodyText);
            if (typeof errJson?.error === 'string' && errJson.error.trim()) {
              detail = errJson.error.trim();
            } else {
              detail = bodyText.trim().slice(0, 240);
            }
          } catch {
            detail = bodyText.trim().slice(0, 240);
          }
        }
      } catch {
        // ignore body read error
      }
      return {
        ok: false,
        kind: 'http',
        statusCode: 502,
        error: `Ollama error (${res.status}): ${detail}`
      };
    }

    let payload: any;
    try {
      payload = await res.json();
    } catch {
      return {
        ok: false,
        kind: 'empty',
        statusCode: 502,
        error: `Model "${effectiveModel}" returned invalid JSON.`,
        rawContent: ''
      };
    }

    if (typeof payload?.error === 'string' && payload.error.trim()) {
      return {
        ok: false,
        kind: 'http',
        statusCode: 502,
        error: `Ollama error: ${payload.error.trim()}`
      };
    }

    const rawContent = typeof payload?.message?.content === 'string' ? payload.message.content : '';
    if (!rawContent.trim()) {
      return {
        ok: false,
        kind: 'empty',
        statusCode: 502,
        error: `Model "${effectiveModel}" returned invalid JSON (empty response).`,
        rawContent
      };
    }

    return { ok: true, rawContent, modelUsed: effectiveModel };
  } catch (err: any) {
    clearTimeout(chatTimer);
    if (err?.name === 'AbortError') {
      return {
        ok: false,
        kind: 'timeout',
        statusCode: 504,
        error: 'Xslide generation timed out after 180s.'
      };
    }
    if (isOllamaConnectionError(err)) {
      return {
        ok: false,
        kind: 'offline',
        statusCode: 503,
        error: 'Local Ollama connection failed.'
      };
    }
    return {
      ok: false,
      kind: 'http',
      statusCode: 502,
      error: `Ollama request failed: ${err?.message || 'Unknown network error'}`
    };
  }
}

/**
 * Silent, non-blocking background warm-up for local Ollama on server startup.
 * Loads the resolved default general model into memory (keep_alive: "30m", empty prompt)
 * so the user's first chat message avoids a cold-start delay, while tracking live warm-up
 * status for Engine Diagnostics and the chat footer.
 */
async function warmUpLocalOllama(host = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434'): Promise<void> {
  if (warmUpState.status === 'warming') return;

  const safeHost = resolveSafeOllamaHost(host);
  const cleanHost = safeHost.ok ? safeHost.host : 'http://127.0.0.1:11434';

  const hardware = await initHardwareProfile();
  const status = await checkLocalOllamaServer(cleanHost, hardware);
  if (!status.reachable) {
    warmUpState = {
      status: 'skipped',
      model: null,
      startedAt: null,
      completedAt: Date.now()
    };
    return;
  }

  const targetModel = pickWarmUpModel(status.modelDetails, undefined, hardware);
  if (!targetModel) {
    warmUpState = {
      status: 'ready',
      model: null,
      startedAt: null,
      completedAt: Date.now()
    };
    return;
  }

  const targetDescriptor =
    status.modelDetails.find((m) => m.name.toLowerCase() === targetModel.toLowerCase()) ||
    targetModel;

  const startedAt = Date.now();
  warmUpState = {
    status: 'warming',
    model: targetModel,
    startedAt,
    completedAt: null
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 35000);
  try {
    await swapUnloadPreviousModelIfNeeded(cleanHost, targetModel, hardware);
    const res = await fetch(`${cleanHost}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: targetModel,
        prompt: '',
        stream: false,
        keep_alive: '30m',
        options: {
          num_ctx: resolveChatOllamaNumCtx(targetDescriptor, hardware)
        }
      }),
      signal: controller.signal
    });
    if (res.ok) {
      lastActiveModel = targetModel;
    }
    warmUpState = {
      status: res.ok ? 'ready' : 'failed',
      model: targetModel,
      startedAt,
      completedAt: Date.now()
    };
  } catch {
    warmUpState = {
      status: 'failed',
      model: targetModel,
      startedAt,
      completedAt: Date.now()
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '15mb' }));

  // Stamp creator attribution on all API responses (DMCA §1202 CMI)
  app.use(['/api/jarvis', '/api/models'], (_req, res, next) => {
    res.setHeader('X-Creator-Attribution', CREATOR_ATTRIBUTION_HEADER);
    res.setHeader('X-Copyright-Seal', EXPECTED_COPYRIGHT_SEAL);
    next();
  });

  // One-time cached surface-level hardware profile & adaptive VRAM tier
  app.get('/api/system/hardware', async (_req, res) => {
    const profile = await initHardwareProfile();
    res.json({
      gpuName: profile.gpuName,
      vramGb: profile.vramGb,
      systemRamGb: profile.systemRamGb,
      tier: profile.tier,
      recommendedMaxParamsB: profile.recommendedMaxParamsB,
      defaultCtx: profile.defaultCtx
    });
  });

  // Real Server-Side Health, Provider, Latency & Copyright Integrity Endpoint
  app.get('/api/jarvis/health', async (req, res) => {
    const reqStart = Date.now();
    const host = typeof req.query.host === 'string' ? req.query.host : 'http://127.0.0.1:11434';
    const hardware = await initHardwareProfile();
    const ollamaStatus = await checkLocalOllamaServer(host, hardware);
    if (ollamaStatus.reachable && (warmUpState.status === 'skipped' || warmUpState.status === 'idle')) {
      void warmUpLocalOllama(host);
    }
    const geminiAvailable = Boolean(process.env.GEMINI_API_KEY);
    const activeProvider = ollamaStatus.reachable
      ? 'ollama'
      : geminiAvailable
      ? 'gemini'
      : 'offline';
    const attribution = verifyServerAttribution();

    res.json({
      reachable: ollamaStatus.reachable,
      models: ollamaStatus.models,
      modelDetails: ollamaStatus.modelDetails,
      geminiAvailable,
      activeProvider,
      probeLatencyMs: ollamaStatus.reachable ? ollamaStatus.latencyMs : Math.max(1, Date.now() - reqStart),
      serverUptimeSec: Math.floor((Date.now() - SERVER_STARTED_AT) / 1000),
      warmUp: warmUpState,
      attribution
    });
  });

  // ============================================================================
  // In-App Ollama Model Manager Endpoints (Pull Stream + Delete)
  // ============================================================================

  app.post('/api/models/pull', async (req, res) => {
    const rawModel = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
    const rawHost = typeof req.body?.ollamaHost === 'string' ? req.body.ollamaHost : undefined;

    if (!isValidOllamaModelTag(rawModel)) {
      res.status(400).json({
        error: 'Provide a valid Ollama model tag (for example: qwen2.5:3b or gemma4).'
      });
      return;
    }

    const safeHost = resolveSafeOllamaHost(rawHost);
    if (!safeHost.ok) {
      res.status(400).json({ error: safeHost.error });
      return;
    }

    let clientClosed = false;
    const upstreamAbort = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true;
        upstreamAbort.abort();
      }
    });

    const connectTimer = setTimeout(() => {
      upstreamAbort.abort();
    }, 15000);

    try {
      const ollamaRes = await fetch(`${safeHost.host}/api/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: rawModel, stream: true }),
        signal: upstreamAbort.signal
      });
      clearTimeout(connectTimer);

      if (!ollamaRes.ok) {
        let errMessage = `Ollama returned HTTP ${ollamaRes.status} while pulling "${rawModel}".`;
        try {
          const errJson: any = await ollamaRes.json();
          if (typeof errJson?.error === 'string' && errJson.error.trim()) {
            errMessage = errJson.error.trim();
          }
        } catch {
          // ignore non-json error
        }
        res.status(ollamaRes.status >= 400 && ollamaRes.status < 600 ? ollamaRes.status : 502).json({
          error: errMessage
        });
        return;
      }

      if (!ollamaRes.body) {
        res.status(502).json({ error: 'Ollama returned an empty pull stream.' });
        return;
      }

      res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const writeLine = (payload: Record<string, unknown>) => {
        if (!clientClosed && !res.writableEnded) {
          res.write(`${JSON.stringify(payload)}\n`);
        }
      };

      const reader = ollamaRes.body.getReader();
      const decoder = new TextDecoder();
      let carry = '';
      let sawTerminal = false;

      while (!clientClosed) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunkText = decoder.decode(value, { stream: true });
        if (carry.length + chunkText.length > 262144) {
          carry = '';
        }
        const { events, remainder } = consumeOllamaPullNdjson(carry, chunkText);
        carry = remainder;

        for (const evt of events) {
          writeLine({
            status: evt.status,
            digest: evt.digest,
            completed: evt.completed,
            total: evt.total,
            percent: evt.percent,
            done: evt.done,
            error: evt.error
          });
          if (evt.done || evt.error) {
            sawTerminal = true;
          }
        }
      }

      if (!clientClosed && carry.trim()) {
        const { events } = consumeOllamaPullNdjson('', `${carry}\n`);
        for (const evt of events) {
          writeLine({
            status: evt.status,
            digest: evt.digest,
            completed: evt.completed,
            total: evt.total,
            percent: evt.percent,
            done: evt.done,
            error: evt.error
          });
          if (evt.done || evt.error) {
            sawTerminal = true;
          }
        }
      }

      reader.cancel().catch(() => {});

      if (!clientClosed && !res.writableEnded) {
        if (!sawTerminal) {
          writeLine({ status: 'success', percent: 100, done: true });
        }
        res.end();
      }
    } catch (err: any) {
      clearTimeout(connectTimer);
      if (clientClosed) return;
      const isAbort = err?.name === 'AbortError';
      const errMsg = isAbort
        ? 'Timed out connecting to local Ollama. Ensure Ollama is running and try again.'
        : 'Local AI Engine (Ollama) is not running. Launch Ollama and try again.';
      if (!res.headersSent) {
        res.status(503).json({ error: errMsg });
      } else if (!res.writableEnded) {
        res.write(`${JSON.stringify({ status: 'error', error: errMsg, done: true })}\n`);
        res.end();
      }
    }
  });

  app.delete('/api/models/delete', async (req, res) => {
    const rawModel = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
    const rawHost = typeof req.body?.ollamaHost === 'string' ? req.body.ollamaHost : undefined;

    if (!isValidOllamaModelTag(rawModel)) {
      res.status(400).json({ error: 'Provide a valid Ollama model tag to delete.' });
      return;
    }

    const safeHost = resolveSafeOllamaHost(rawHost);
    if (!safeHost.ok) {
      res.status(400).json({ error: safeHost.error });
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    try {
      const ollamaRes = await fetch(`${safeHost.host}/api/delete`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: rawModel }),
        signal: controller.signal
      });
      clearTimeout(timeout);

      if (!ollamaRes.ok) {
        let errMessage = `Could not delete model "${rawModel}" (HTTP ${ollamaRes.status}).`;
        try {
          const errJson: any = await ollamaRes.json();
          if (typeof errJson?.error === 'string' && errJson.error.trim()) {
            errMessage = errJson.error.trim();
          }
        } catch {
          // ignore non-json error
        }
        res.status(ollamaRes.status >= 400 && ollamaRes.status < 600 ? ollamaRes.status : 502).json({
          error: errMessage
        });
        return;
      }

      if (lastActiveModel && lastActiveModel.toLowerCase() === rawModel.toLowerCase()) {
        lastActiveModel = null;
      }
      res.json({ deleted: true, model: rawModel });
    } catch {
      clearTimeout(timeout);
      res.status(503).json({
        error: 'Local AI Engine (Ollama) is not running. Launch Ollama before deleting models.'
      });
    }
  });

  // Streaming Chat Endpoint (Local Ollama -> Gemini Cloud via SSE with real latency & abort handling)
  app.post('/api/jarvis/chat', async (req, res) => {
    let clientClosed = false;
    const upstreamAbort = new AbortController();

    // IMPORTANT: In Node.js 18+, `req` emits 'close' as soon as express.json() finishes
    // consuming the POST body. Listen on `res` and check `!res.writableEnded` so we only
    // abort when the client actually disconnects mid-stream (e.g. clicking Stop).
    res.on('close', () => {
      if (!res.writableEnded) {
        clientClosed = true;
        upstreamAbort.abort();
      }
    });

    try {
      const {
        prompt,
        history = [],
        systemInstruction,
        memory,
        temperature = 0.7,
        modelName = 'auto',
        ollamaHost = 'http://127.0.0.1:11434',
        keepAliveMinutes = 30,
        maxTokens = 2048,
        think = false,
        format,
        images
      } = req.body || {};

      if (!prompt || typeof prompt !== 'string') {
        res.status(400).json({ error: 'Prompt is required' });
        return;
      }

      const effectiveSystemInstruction = buildPassiveChatSystemInstruction(
        systemInstruction,
        memory,
        prompt
      );

      const attachedImages: string[] = Array.isArray(images)
        ? images.filter((img: any) => typeof img === 'string' && img.trim().length > 0)
        : [];
      const hasImages = attachedImages.length > 0;

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const requestStart = Date.now();

      const writeEvent = (payload: Record<string, unknown>) => {
        if (!clientClosed && !res.writableEnded) {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
      };

      const endStream = () => {
        if (!clientClosed && !res.writableEnded) {
          res.write('data: [DONE]\n\n');
          res.end();
        }
      };

      // 1. Try local Ollama first (fast /api/tags probe, then generous model-load + stall watchdogs)
      const safeChatHost = resolveSafeOllamaHost(ollamaHost);
      const cleanHost = safeChatHost.ok ? safeChatHost.host : 'http://127.0.0.1:11434';
      const hardware = getCachedHardwareProfile();

      const ollamaProbe = safeChatHost.ok
        ? await checkLocalOllamaServer(cleanHost, hardware)
        : { reachable: false, models: [], modelDetails: [], latencyMs: 0 };
      if (ollamaProbe.reachable && !clientClosed) {
        const chatDescriptors = ollamaProbe.modelDetails.filter((m) => m.isChat);
        const lowerPrompt = prompt.toLowerCase();
        const isCodingPrompt = /\b(code|python|java|c\+\+|javascript|typescript|html|css|program|script|leetcode|bug|error|debug|function|class|react|sql|api|compile|algorithm|loop|variable|component|rust|golang|csharp|c#)\b/i.test(
          lowerPrompt
        );

        let requestedModel = typeof modelName === 'string' ? modelName.trim() : 'auto';
        if (hasImages) {
          const explicitDetail = chatDescriptors.find(
            (m) => m.name.toLowerCase() === requestedModel.toLowerCase()
          );
          if (!explicitDetail || !explicitDetail.supportsVision) {
            requestedModel =
              selectBestModelForTier(chatDescriptors, {
                hardware,
                preferVision: true,
                allowUnfitFallback: true
              }) || requestedModel;
          }
        } else if (!requestedModel || requestedModel.toLowerCase() === 'auto') {
          requestedModel =
            selectBestModelForTier(chatDescriptors, {
              hardware,
              preferCoding: isCodingPrompt,
              preferredDefault: 'qwen3.5:2b',
              allowUnfitFallback: true
            }) || 'qwen3.5:2b';
        }

        const effectiveModel = resolveAvailableOllamaModel(
          requestedModel,
          chatDescriptors.length > 0 ? chatDescriptors : ollamaProbe.modelDetails,
          'qwen3.5:2b',
          hardware
        );
        const selectedDescriptor =
          ollamaProbe.modelDetails.find(
            (m) => m.name.toLowerCase() === effectiveModel.toLowerCase()
          ) || effectiveModel;

        const modelSupportsThinking =
          typeof selectedDescriptor !== 'string'
            ? selectedDescriptor.supportsThinking
            : supportsThinkingModel(effectiveModel);
        const enableThinking = Boolean(think) && modelSupportsThinking && !hasImages;

        // Immediately notify client which model is loading/swapping into VRAM and keep SSE alive
        if (!res.writableEnded) {
          res.write(': ollama-stream-init\n\n');
          writeEvent({
            status: {
              phase: 'loading_model',
              provider: 'ollama',
              model: effectiveModel
            }
          });
        }

        const ollamaAbort = new AbortController();
        const onUpstreamAbort = () => ollamaAbort.abort();
        upstreamAbort.signal.addEventListener('abort', onUpstreamAbort, { once: true });

        // 90s timeout for cold-loading models into RAM/VRAM; tightened to 45s per chunk once streaming
        let timedOutReason: string | null = null;
        let stallTimer = setTimeout(() => {
          timedOutReason = `Local Ollama timed out waiting for "${effectiveModel}" to start generating (90s). Check available RAM/VRAM or switch to a smaller model like qwen3.5:2b.`;
          ollamaAbort.abort();
        }, 90000);

        const resetChunkWatchdog = () => {
          clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            timedOutReason = `Local Ollama stalled mid-response on "${effectiveModel}" (no tokens for 45s).`;
            ollamaAbort.abort();
          }, 45000);
        };

        try {
          const finalUserMsg: Record<string, unknown> = { role: 'user', content: prompt };
          if (hasImages) {
            finalUserMsg.images = attachedImages;
          }

          const ollamaSystemInstruction = applyConciseThinkingHint(
            effectiveSystemInstruction,
            selectedDescriptor,
            enableThinking
          );
          const isJsonRequest =
            format === 'json' ||
            (Boolean(format) && typeof format === 'object') ||
            /\b(?:json|json\s+schema|json\s+object|json\s+array)\b/i.test(lowerPrompt);
          const isCodingRoute =
            isCodingPrompt ||
            isCodingRouteRequest(
              prompt,
              Array.isArray(history) ? history : undefined,
              selectedDescriptor
            );
          const ollamaOptions = buildOllamaChatOptions({
            model: selectedDescriptor,
            thinkEnabled: enableThinking,
            requestedTemperature: temperature,
            requestedMaxTokens: maxTokens,
            hardware,
            isCoding: isCodingRoute,
            isJson: isJsonRequest,
            hasImages
          });

          const ollamaMessages = [
            {
              role: 'system',
              content: ollamaSystemInstruction
            },
            ...(Array.isArray(history)
              ? history.slice(-6).map((m: any) => ({
                  role: m.role === 'user' ? 'user' : 'assistant',
                  content: String(m.content || '')
                }))
              : []),
            finalUserMsg
          ];

          await swapUnloadPreviousModelIfNeeded(cleanHost, effectiveModel, hardware);
          if (clientClosed) {
            clearTimeout(stallTimer);
            upstreamAbort.signal.removeEventListener('abort', onUpstreamAbort);
            return;
          }
          lastActiveModel = effectiveModel;

          // CRITICAL: `think` MUST be a top-level field in Ollama `/api/chat` (never inside `options`)
          const ollamaRes = await fetch(`${cleanHost}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: effectiveModel,
              messages: ollamaMessages,
              stream: true,
              think: enableThinking,
              keep_alive: `${keepAliveMinutes}m`,
              options: ollamaOptions
            }),
            signal: ollamaAbort.signal
          });

          if (!ollamaRes.ok) {
            let errBody = '';
            try {
              const errJson: any = await ollamaRes.json();
              errBody = errJson?.error || '';
            } catch {
              // ignore non-json error body
            }
            clearTimeout(stallTimer);
            upstreamAbort.signal.removeEventListener('abort', onUpstreamAbort);
            if (!getAiClient()) {
              writeEvent({
                error:
                  errBody ||
                  `Ollama returned HTTP ${ollamaRes.status} for model "${effectiveModel}". Run "ollama list" to confirm it is installed.`
              });
              endStream();
              return;
            }
          } else if (ollamaRes.body) {
            const reader = ollamaRes.body.getReader();
            const decoder = new TextDecoder();
            const thinkState = createThinkStreamState();
            let ndjsonCarry = '';
            let hasOutput = false;
            let ttftMs: number | null = null;
            let totalChars = 0;
            let streamDone = false;
            let doneReason: string | undefined;
            let ollamaErr: string | null = null;

            const markFirstOutput = () => {
              if (!hasOutput) {
                hasOutput = true;
                ttftMs = Math.max(1, Date.now() - requestStart);
                writeEvent({
                  meta: {
                    provider: 'ollama',
                    model: effectiveModel,
                    ttftMs
                  }
                });
              }
            };

            const emitThinkingAndContent = (thinkingText?: string, contentText?: string) => {
              if (thinkingText) {
                markFirstOutput();
                totalChars += thinkingText.length;
                writeEvent({ type: 'thinking', thinking: thinkingText });
              }
              if (contentText) {
                const seg = splitInlineThinkChunk(thinkState, contentText);
                if (seg.thinking) {
                  markFirstOutput();
                  totalChars += seg.thinking.length;
                  writeEvent({ type: 'thinking', thinking: seg.thinking });
                }
                if (seg.content) {
                  markFirstOutput();
                  totalChars += seg.content.length;
                  writeEvent({ type: 'content', text: seg.content });
                }
              }
            };

            while (!clientClosed && !streamDone) {
              const { done, value } = await reader.read();
              if (done) break;
              resetChunkWatchdog();

              const chunkText = decoder.decode(value, { stream: true });
              const { events, remainder } = consumeOllamaNdjson(ndjsonCarry, chunkText);
              ndjsonCarry = remainder;

              for (const evt of events) {
                if (evt.error) {
                  ollamaErr = evt.error;
                  streamDone = true;
                  break;
                }
                emitThinkingAndContent(evt.thinking, evt.text);
                if (evt.doneReason) {
                  doneReason = evt.doneReason;
                }
                if (evt.done) {
                  streamDone = true;
                  break;
                }
              }
            }

            // Flush any final line without trailing newline
            if (!clientClosed && !streamDone && ndjsonCarry.trim()) {
              const { events } = consumeOllamaNdjson('', ndjsonCarry + '\n');
              for (const evt of events) {
                if (evt.error) {
                  ollamaErr = evt.error;
                } else {
                  emitThinkingAndContent(evt.thinking, evt.text);
                  if (evt.doneReason) {
                    doneReason = evt.doneReason;
                  }
                }
              }
            }

            // Flush any buffered inline <think> tag tail
            if (!clientClosed && !ollamaErr) {
              const tail = flushInlineThinkState(thinkState);
              if (tail.thinking) {
                markFirstOutput();
                totalChars += tail.thinking.length;
                writeEvent({ type: 'thinking', thinking: tail.thinking });
              }
              if (tail.content) {
                markFirstOutput();
                totalChars += tail.content.length;
                writeEvent({ type: 'content', text: tail.content });
              }
            }

            clearTimeout(stallTimer);
            upstreamAbort.signal.removeEventListener('abort', onUpstreamAbort);
            reader.cancel().catch(() => {});

            if (clientClosed) return;

            if (ollamaErr) {
              writeEvent({ error: `Local Ollama error (${effectiveModel}): ${ollamaErr}` });
              endStream();
              return;
            }

            if (hasOutput) {
              const elapsedMs = Math.max(1, Date.now() - requestStart);
              const approxTokens = Math.max(1, Math.round(totalChars / 4));
              const tokensPerSec = Number((approxTokens / (elapsedMs / 1000)).toFixed(1));
              writeEvent({
                stats: {
                  provider: 'ollama',
                  model: effectiveModel,
                  ttftMs: ttftMs ?? elapsedMs,
                  elapsedMs,
                  tokensPerSec,
                  doneReason: doneReason || 'stop'
                }
              });
              endStream();
              return;
            }
          }
        } catch (err: any) {
          clearTimeout(stallTimer);
          upstreamAbort.signal.removeEventListener('abort', onUpstreamAbort);
          if (clientClosed) return;
          const failureReason =
            timedOutReason ||
            `Local Ollama request failed for "${effectiveModel}": ${err?.message || 'stream interrupted'}`;
          if (!getAiClient()) {
            writeEvent({ error: failureReason });
            endStream();
            return;
          }
          // Otherwise fall through to Gemini Cloud if configured
        }
      }

      // 2. Stream via Gemini Cloud (gemini-4-hydrogen)
      const ai = getAiClient();
      if (!ai) {
        writeEvent({
          error:
            'Local Ollama is offline and no cloud Gemini API key is configured. Start Ollama locally or configure GEMINI_API_KEY in Settings > Secrets.'
        });
        endStream();
        return;
      }

      const contents: any[] = [];
      if (Array.isArray(history)) {
        for (const msg of history.slice(-6)) {
          if (msg && msg.content && typeof msg.content === 'string') {
            contents.push({
              role: msg.role === 'user' ? 'user' : 'model',
              parts: [{ text: msg.content }]
            });
          }
        }
      }
      const finalParts: any[] = [];
      if (hasImages) {
        for (const rawImg of attachedImages) {
          const dataUrlMatch = rawImg.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
          finalParts.push({
            inlineData: {
              mimeType: dataUrlMatch ? dataUrlMatch[1] : 'image/png',
              data: dataUrlMatch ? dataUrlMatch[2] : rawImg
            }
          });
        }
      }
      finalParts.push({ text: prompt });
      contents.push({
        role: 'user',
        parts: finalParts
      });

      writeEvent({
        status: {
          phase: 'loading_model',
          provider: 'gemini',
          model: GEMINI_DEFAULT_MODEL
        }
      });

      const geminiStart = Date.now();
      const responseStream = await ai.models.generateContentStream({
        model: GEMINI_DEFAULT_MODEL,
        contents,
        config: {
          systemInstruction:
            `${effectiveSystemInstruction}\n\n` +
            `You are J.A.R.V.I.S (preferred route: ${modelName}), a sharp, concise, and technically accurate personal AI assistant. Answer the user request directly using clear Markdown formatting (headings, lists, tables, and language-tagged fenced code blocks when helpful). When asked for code in a specific language, provide complete, working code in that exact language.`
        }
      });

      let ttftMs: number | null = null;
      let totalChars = 0;
      let geminiDoneReason = 'stop';

      for await (const chunk of responseStream) {
        if (clientClosed) break;
        const c = chunk as GenerateContentResponse;
        const finishReason = c.candidates?.[0]?.finishReason;
        if (typeof finishReason === 'string' && finishReason.toUpperCase().includes('MAX_TOKENS')) {
          geminiDoneReason = 'length';
        }
        const text = c.text;
        if (text) {
          if (ttftMs === null) {
            ttftMs = Math.max(1, Date.now() - geminiStart);
            writeEvent({
              meta: {
                provider: 'gemini',
                model: GEMINI_DEFAULT_MODEL,
                ttftMs
              }
            });
          }
          totalChars += text.length;
          writeEvent({ type: 'content', text });
        }
      }

      if (clientClosed) return;

      const elapsedMs = Math.max(1, Date.now() - geminiStart);
      const approxTokens = Math.max(1, Math.round(totalChars / 4));
      const tokensPerSec = Number((approxTokens / (elapsedMs / 1000)).toFixed(1));
      writeEvent({
        stats: {
          provider: 'gemini',
          model: GEMINI_DEFAULT_MODEL,
          ttftMs: ttftMs ?? elapsedMs,
          elapsedMs,
          tokensPerSec,
          doneReason: geminiDoneReason
        }
      });

      endStream();
    } catch (error: any) {
      if (clientClosed) return;
      console.error('Chat stream error:', error);
      const errMsg = error?.message || 'Failed to generate response from AI engine.';
      if (!res.headersSent) {
        res.status(500).json({ error: errMsg });
      } else {
        res.write(`data: ${JSON.stringify({ error: errMsg })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
    }
  });

  // Vision Analysis Endpoint (auto-routes to installed native vision models like qwen3.5 / qwen3-vl)
  app.post('/api/jarvis/vision', async (req, res) => {
    try {
      const {
        prompt = 'Describe this image concisely and list key technical components.',
        imageBase64,
        mimeType = 'image/png',
        visionModel = 'auto',
        ollamaHost = 'http://127.0.0.1:11434'
      } = req.body || {};

      if (!imageBase64) {
        res.status(400).json({ error: 'imageBase64 is required' });
        return;
      }

      // 1. Try local Ollama Vision first (probe installed vision-capable models)
      const safeVisionHost = resolveSafeOllamaHost(ollamaHost);
      const cleanHost = safeVisionHost.ok ? safeVisionHost.host : 'http://127.0.0.1:11434';

      if (safeVisionHost.ok && !mimeType.includes('svg')) {
        try {
          const hardware = getCachedHardwareProfile();
          const probe = await checkLocalOllamaServer(cleanHost, hardware);
          if (probe.reachable) {
            const requestedVision = typeof visionModel === 'string' ? visionModel.trim() : 'auto';
            const installedMatch = probe.modelDetails.find(
              (m) =>
                m.isChat &&
                m.supportsVision &&
                m.name.toLowerCase() === requestedVision.toLowerCase()
            );
            const effectiveVisionModel =
              installedMatch?.name ||
              selectBestModelForTier(probe.modelDetails, {
                hardware,
                preferVision: true,
                allowUnfitFallback: true
              }) ||
              (requestedVision && requestedVision.toLowerCase() !== 'auto'
                ? requestedVision
                : 'qwen3.5:2b');

            await swapUnloadPreviousModelIfNeeded(cleanHost, effectiveVisionModel, hardware);
            lastActiveModel = effectiveVisionModel;

            const ctrl = new AbortController();
            const tId = setTimeout(() => ctrl.abort(), 45000);
            const visionOptions = isQwen35Model(effectiveVisionModel)
              ? {
                  temperature: 0.7,
                  top_p: 0.8,
                  top_k: 20,
                  presence_penalty: 0,
                  repeat_penalty: 1.0
                }
              : undefined;
            const ollamaRes = await fetch(`${cleanHost}/api/chat`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                model: effectiveVisionModel,
                messages: [{ role: 'user', content: prompt, images: [imageBase64] }],
                stream: false,
                think: false,
                ...(visionOptions ? { options: visionOptions } : {})
              }),
              signal: ctrl.signal
            });
            clearTimeout(tId);
            if (ollamaRes.ok) {
              const data: any = await ollamaRes.json();
              const cleanSummary = stripThinkTags(data?.message?.content || '').trim();
              if (cleanSummary) {
                res.json({
                  summary: cleanSummary,
                  source: 'ollama',
                  modelUsed: effectiveVisionModel
                });
                return;
              }
            }
          }
        } catch {
          // Proceed to Gemini vision
        }
      }

      // 2. Gemini Cloud Vision (gemini-4-hydrogen)
      const ai = getAiClient();
      if (!ai) {
        res.status(200).json({ summary: null, fallback: true });
        return;
      }

      const response: GenerateContentResponse = await ai.models.generateContent({
        model: GEMINI_DEFAULT_MODEL,
        contents: {
          parts: [
            {
              inlineData: {
                mimeType,
                data: imageBase64
              }
            },
            {
              text: prompt
            }
          ]
        }
      });

      res.json({
        summary: response.text || 'Visual analysis complete.',
        source: 'gemini'
      });
    } catch (error: any) {
      console.error('Vision analysis error:', error);
      res.status(200).json({ summary: null, fallback: true, error: error?.message });
    }
  });

  // ============================================================================
  // Slides PPT Generator Endpoints (Local Ollama -> Gemini Cloud + Consent Web Images)
  // ============================================================================

  app.post('/api/jarvis/slides/generate', async (req, res) => {
    try {
      const {
        topic = '',
        slideCount = 8,
        audience = 'executive',
        themeId = 'obsidian-orange',
        contextNotes = '',
        includeMemory = false,
        memory = {},
        modelName = 'auto',
        ollamaHost = 'http://127.0.0.1:11434',
        keepAliveMinutes = 30
      } = req.body || {};

      const cleanTopic = typeof topic === 'string' ? topic.trim() : '';
      if (!cleanTopic) {
        res.status(400).json({ error: 'Presentation topic is required.' });
        return;
      }

      const safeAudience: SlideAudience =
        audience === 'technical' || audience === 'educational' || audience === 'pitch'
          ? audience
          : 'executive';
      const safeThemeId: SlideThemeId = (SLIDE_THEMES as Record<string, unknown>)[themeId]
        ? (themeId as SlideThemeId)
        : 'obsidian-orange';
      const safeNotes = typeof contextNotes === 'string' ? contextNotes : '';
      const safeIncludeMemory = Boolean(includeMemory);
      const safeMemory: Record<string, string> = memory && typeof memory === 'object' ? memory : {};
      const safeKeepAlive = Number(keepAliveMinutes) || 30;
      const safeSlideCount = Number(slideCount) || 8;
      const started = Date.now();
      const hardware = getCachedHardwareProfile();
      const safeHost = resolveSafeOllamaHost(ollamaHost);

      const probe = safeHost.ok
        ? await probeOllamaForXslide(safeHost.host, hardware)
        : { offline: true, chatDescriptors: [] };

      if (probe.offline) {
        const aiClient = getAiClient();
        if (!aiClient) {
          res.status(503).json({
            error:
              'Local Ollama is offline and no GEMINI_API_KEY is configured. Start Ollama locally or configure GEMINI_API_KEY in Settings > Secrets.'
          });
          return;
        }
        const fallbackResult = await generateSlideDeck(
          {
            topic: cleanTopic,
            slideCount: safeSlideCount,
            audience: safeAudience,
            themeId: safeThemeId,
            contextNotes: safeNotes,
            includeMemory: safeIncludeMemory,
            memory: safeMemory,
            modelName,
            ollamaHost: 'http://127.0.0.1:1',
            keepAliveMinutes: safeKeepAlive
          },
          aiClient
        );
        res.json(fallbackResult);
        return;
      }

      if (probe.httpError) {
        res.status(probe.httpError.status).json({ error: probe.httpError.message });
        return;
      }

      const selectedDescriptor = resolveXslideInstalledModel(
        modelName,
        probe.chatDescriptors,
        hardware
      );
      if (!selectedDescriptor) {
        res.status(502).json({
          error:
            'Local Ollama is running, but no chat models are installed. Open Manage Models to pull qwen3:4b or qwen3.5:2b.'
        });
        return;
      }

      await swapUnloadPreviousModelIfNeeded(safeHost.host, selectedDescriptor.name, hardware);
      lastActiveModel = selectedDescriptor.name;

      const { count } = resolveTargetSlideCount(cleanTopic, safeSlideCount);
      const initialPrompt = buildXslideDeckPrompt(
        {
          topic: cleanTopic,
          audience: safeAudience,
          contextNotes: safeNotes,
          includeMemory: safeIncludeMemory,
          memory: safeMemory
        },
        count
      );

      const firstCall = await callXslideOllamaJson(
        safeHost.host,
        selectedDescriptor,
        hardware,
        initialPrompt.system,
        initialPrompt.user,
        safeKeepAlive,
        { formatSchema: XSLIDE_DECK_JSON_SCHEMA, temperature: 0.3 }
      );

      if (firstCall.ok === false && firstCall.kind !== 'empty') {
        if (firstCall.kind === 'offline') {
          const aiClient = getAiClient();
          if (aiClient) {
            const fallbackResult = await generateSlideDeck(
              {
                topic: cleanTopic,
                slideCount: safeSlideCount,
                audience: safeAudience,
                themeId: safeThemeId,
                contextNotes: safeNotes,
                includeMemory: safeIncludeMemory,
                memory: safeMemory,
                modelName,
                ollamaHost: 'http://127.0.0.1:1',
                keepAliveMinutes: safeKeepAlive
              },
              aiClient
            );
            res.json(fallbackResult);
            return;
          }
        }
        res.status(firstCall.statusCode).json({ error: firstCall.error });
        return;
      }

      const firstRawContent = firstCall.ok ? firstCall.rawContent : firstCall.rawContent || '';
      let parsed = unwrapXslideDeckPayload(firstRawContent, cleanTopic);

      // Qwen 3 / 3.5 `format` quirk fallback: 1-shot retry without `format` if empty, `{}`, or missing `slides`
      if (!parsed) {
        console.warn(
          `[Xslide] Model "${selectedDescriptor.name}" returned empty/unwrapped JSON under strict format schema; retrying once without format. Raw preview: ${firstRawContent.slice(0, 250)}`
        );

        const retryCall = await callXslideOllamaJson(
          safeHost.host,
          selectedDescriptor,
          hardware,
          `${initialPrompt.system}\n\n${XSLIDE_RAW_JSON_REMINDER}`,
          `${initialPrompt.user}\n\n${XSLIDE_RAW_JSON_REMINDER}`,
          safeKeepAlive,
          { formatSchema: null, temperature: 0.2 }
        );

        if (retryCall.ok === false && retryCall.kind !== 'empty') {
          if (retryCall.kind === 'offline') {
            const aiClient = getAiClient();
            if (aiClient) {
              const fallbackResult = await generateSlideDeck(
                {
                  topic: cleanTopic,
                  slideCount: safeSlideCount,
                  audience: safeAudience,
                  themeId: safeThemeId,
                  contextNotes: safeNotes,
                  includeMemory: safeIncludeMemory,
                  memory: safeMemory,
                  modelName,
                  ollamaHost: 'http://127.0.0.1:1',
                  keepAliveMinutes: safeKeepAlive
                },
                aiClient
              );
              res.json(fallbackResult);
              return;
            }
          }
          res.status(retryCall.statusCode).json({ error: retryCall.error });
          return;
        }

        const retryRaw = retryCall.ok ? retryCall.rawContent : retryCall.rawContent || '';
        parsed = unwrapXslideDeckPayload(retryRaw, cleanTopic);
      }

      if (!parsed || !Array.isArray(parsed.slides) || parsed.slides.length === 0) {
        res.status(502).json({
          error: `Model "${selectedDescriptor.name}" returned invalid JSON (missing "slides" array).`
        });
        return;
      }

      const check = validateDeckJson(parsed, count);
      if (!check.valid) {
        const retryPrompt = buildXslideDeckPrompt(
          {
            topic: cleanTopic,
            audience: safeAudience,
            contextNotes: safeNotes,
            includeMemory: safeIncludeMemory,
            memory: safeMemory
          },
          count,
          check.issues
        );
        const polishCall = await callXslideOllamaJson(
          safeHost.host,
          selectedDescriptor,
          hardware,
          retryPrompt.system,
          retryPrompt.user,
          safeKeepAlive,
          { formatSchema: XSLIDE_DECK_JSON_SCHEMA, temperature: 0.2 }
        );
        if (polishCall.ok) {
          const polished = unwrapXslideDeckPayload(polishCall.rawContent, cleanTopic);
          if (polished && polished.slides.length > 0) {
            const polishCheck = validateDeckJson(polished, count);
            if (
              polishCheck.valid ||
              Math.abs(polished.slides.length - count) < Math.abs(parsed.slides.length - count) ||
              polishCheck.issues.length < check.issues.length
            ) {
              parsed = polished;
            }
          }
        }
      }

      const normalizedSlides = (parsed.slides as any[])
        .slice(0, count)
        .map((s, idx) => normalizeSlideItem(s, idx, cleanTopic));

      const now = new Date().toISOString();
      const rawDeckTitle = sanitizeSlideText(parsed?.title, 120);
      const deckTitle =
        rawDeckTitle && !isGenericNumberedTitle(rawDeckTitle)
          ? rawDeckTitle
          : normalizedSlides[0]?.title || cleanTopic;
      const deckSubtitle =
        sanitizeSlideText(parsed?.subtitle, 180) || normalizedSlides[0]?.subtitle || '';

      const deck: SlideDeck = {
        id: `deck_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        title: deckTitle,
        subtitle: deckSubtitle,
        topic: cleanTopic,
        themeId: safeThemeId,
        audience: safeAudience,
        provider: 'ollama',
        model: selectedDescriptor.name,
        createdAt: now,
        updatedAt: now,
        slides: normalizedSlides
      };

      res.json({
        deck,
        elapsedMs: Math.max(1, Date.now() - started)
      });
    } catch (error: any) {
      console.error('Slides generate error:', error);
      res.status(500).json({ error: error?.message || 'Failed to generate presentation deck.' });
    }
  });

  app.post('/api/jarvis/slides/regenerate-slide', async (req, res) => {
    try {
      const {
        deckTitle = '',
        topic = '',
        audience = 'executive',
        slide,
        slideIndex = 0,
        totalSlides = 1,
        instruction = '',
        contextNotes = '',
        modelName = 'auto',
        ollamaHost = 'http://127.0.0.1:11434',
        keepAliveMinutes = 30
      } = req.body || {};

      if (!slide || typeof slide !== 'object') {
        res.status(400).json({ error: 'slide object is required.' });
        return;
      }

      const safeKeepAlive = Number(keepAliveMinutes) || 30;
      const hardware = getCachedHardwareProfile();
      const safeHost = resolveSafeOllamaHost(ollamaHost);

      const probe = safeHost.ok
        ? await probeOllamaForXslide(safeHost.host, hardware)
        : { offline: true, chatDescriptors: [] };

      if (probe.offline) {
        const aiClient = getAiClient();
        if (!aiClient) {
          res.status(503).json({
            error:
              'Local Ollama is offline and no GEMINI_API_KEY is configured. Start Ollama locally or configure GEMINI_API_KEY in Settings > Secrets.'
          });
          return;
        }
        const fallbackResult = await regenerateSingleSlide(
          {
            deckTitle,
            topic,
            audience,
            slide,
            slideIndex: Number(slideIndex) || 0,
            totalSlides: Number(totalSlides) || 1,
            instruction,
            contextNotes,
            modelName,
            ollamaHost: 'http://127.0.0.1:1',
            keepAliveMinutes: safeKeepAlive
          },
          aiClient
        );
        res.json(fallbackResult);
        return;
      }

      if (probe.httpError) {
        res.status(probe.httpError.status).json({ error: probe.httpError.message });
        return;
      }

      const selectedDescriptor = resolveXslideInstalledModel(
        modelName,
        probe.chatDescriptors,
        hardware
      );
      if (!selectedDescriptor) {
        res.status(502).json({
          error:
            'Local Ollama is running, but no chat models are installed. Open Manage Models to pull qwen3:4b or qwen3.5:2b.'
        });
        return;
      }

      await swapUnloadPreviousModelIfNeeded(safeHost.host, selectedDescriptor.name, hardware);
      lastActiveModel = selectedDescriptor.name;

      const system = `You are J.A.R.V.I.S Slides. Rewrite and improve ONE presentation slide accurately without hallucinations or filler.
- "title" MUST be a real, descriptive 3-7 word heading—never generic numbered titles like "Slide 2" or "Page 3".
- Keep "kicker" to a short 1-3 word section tag, never the main slide title.
- For technical topics, include exact definitions, formulas, complexity bounds, and concrete trade-offs.
- Support "table" layout with "headers" and "rows" when comparing concepts/metrics, "two_column" with "leftTitle"/"rightTitle" for side-by-side comparisons, and "key_takeaway" with a prominent "takeaway" callout for summary/closing slides.
- Keep bullets concise (3-5 bullets, max 18 words each), write "speaker_notes" as 2-3 natural, properly punctuated spoken sentences (never concatenated raw bullets or a "Slide N:" prefix), and output a clean 2-5 word English "imageQuery" for Wikimedia Commons.
Return ONLY valid JSON:
{
  "layout": "title" | "bullets" | "split_image" | "two_column" | "stat_highlight" | "table" | "key_takeaway",
  "kicker": string,
  "title": string,
  "subtitle": string,
  "leftTitle": string,
  "rightTitle": string,
  "takeaway": string,
  "bullets": string[],
  "secondaryBullets": string[],
  "headers": string[],
  "rows": string[][],
  "highlightStat": { "value": string, "label": string },
  "speaker_notes": string,
  "imageQuery": string
}`;

      const user = JSON.stringify(
        {
          DECK_TITLE: deckTitle,
          TOPIC: topic,
          AUDIENCE: audience,
          SLIDE_POSITION: `${(Number(slideIndex) || 0) + 1} of ${Number(totalSlides) || 1}`,
          CURRENT_SLIDE: {
            layout: slide.layout,
            kicker: slide.kicker,
            title: slide.title,
            subtitle: slide.subtitle || '',
            leftTitle: slide.leftTitle || '',
            rightTitle: slide.rightTitle || '',
            takeaway: slide.takeaway || '',
            bullets: slide.bullets,
            secondaryBullets: slide.secondaryBullets || [],
            headers: slide.table?.headers || [],
            rows: slide.table?.rows || [],
            speaker_notes: slide.speakerNotes
          },
          REFINEMENT_INSTRUCTION:
            String(instruction || '').trim() || 'Make this slide sharper, clearer, and more technically concrete.',
          CONTEXT_NOTES: String(contextNotes || '').trim() || '(none)'
        },
        null,
        2
      );

      const firstSlideCall = await callXslideOllamaJson(
        safeHost.host,
        selectedDescriptor,
        hardware,
        system,
        user,
        safeKeepAlive,
        { formatSchema: XSLIDE_ITEM_JSON_SCHEMA, temperature: 0.3 }
      );

      if (firstSlideCall.ok === false && firstSlideCall.kind !== 'empty') {
        if (firstSlideCall.kind === 'offline') {
          const aiClient = getAiClient();
          if (aiClient) {
            const fallbackResult = await regenerateSingleSlide(
              {
                deckTitle,
                topic,
                audience,
                slide,
                slideIndex: Number(slideIndex) || 0,
                totalSlides: Number(totalSlides) || 1,
                instruction,
                contextNotes,
                modelName,
                ollamaHost: 'http://127.0.0.1:1',
                keepAliveMinutes: safeKeepAlive
              },
              aiClient
            );
            res.json(fallbackResult);
            return;
          }
        }
        res.status(firstSlideCall.statusCode).json({ error: firstSlideCall.error });
        return;
      }

      const firstSlideRaw = firstSlideCall.ok ? firstSlideCall.rawContent : firstSlideCall.rawContent || '';
      let parsedSlide = unwrapXslideSingleSlidePayload(firstSlideRaw);

      if (!parsedSlide) {
        console.warn(
          `[Xslide] Model "${selectedDescriptor.name}" returned empty/unwrapped slide JSON under strict format schema; retrying once without format. Raw preview: ${firstSlideRaw.slice(0, 250)}`
        );

        const singleReminder =
          'Return ONLY a raw JSON object starting with {"layout": ..., "title": ..., "bullets": [...]} with no markdown fences.';
        const retrySlideCall = await callXslideOllamaJson(
          safeHost.host,
          selectedDescriptor,
          hardware,
          `${system}\n\n${singleReminder}`,
          `${user}\n\n${singleReminder}`,
          safeKeepAlive,
          { formatSchema: null, temperature: 0.2 }
        );

        if (retrySlideCall.ok === false && retrySlideCall.kind !== 'empty') {
          res.status(retrySlideCall.statusCode).json({ error: retrySlideCall.error });
          return;
        }

        const retrySlideRaw = retrySlideCall.ok ? retrySlideCall.rawContent : retrySlideCall.rawContent || '';
        parsedSlide = unwrapXslideSingleSlidePayload(retrySlideRaw);
      }

      if (!parsedSlide) {
        res.status(502).json({
          error: `Model "${selectedDescriptor.name}" returned invalid JSON for slide refinement.`
        });
        return;
      }

      const normalized = normalizeSlideItem(parsedSlide, Number(slideIndex) || 0, topic);
      normalized.id = slide.id;
      normalized.image = slide.image || null;

      res.json({
        slide: normalized,
        provider: 'ollama',
        model: selectedDescriptor.name
      });
    } catch (error: any) {
      console.error('Slides regenerate error:', error);
      res.status(500).json({ error: error?.message || 'Failed to regenerate slide.' });
    }
  });

  app.post('/api/jarvis/slides/image-search', async (req, res) => {
    try {
      const { query = '', consentGranted = false, limit = 6 } = req.body || {};
      if (!consentGranted) {
        res.status(403).json({
          error: 'Explicit user consent is required before accessing web image search.'
        });
        return;
      }
      if (!query || typeof query !== 'string' || !query.trim()) {
        res.status(400).json({ error: 'Search query is required.' });
        return;
      }

      const images = await searchWebImages(query.trim(), true, Math.min(10, Number(limit) || 6));
      res.json({ images });
    } catch (error: any) {
      const code = error?.statusCode === 403 ? 403 : 500;
      console.error('Slides image search error:', error);
      res.status(code).json({ error: error?.message || 'Web image search failed.' });
    }
  });

  app.post('/api/jarvis/slides/export', async (req, res) => {
    try {
      const { deck } = req.body || {};
      if (!deck || !Array.isArray(deck.slides) || deck.slides.length === 0) {
        res.status(400).json({ error: 'A valid slide deck with at least one slide is required.' });
        return;
      }

      const exported = await exportDeckToPptx(deck);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${exported.fileName.replace(/"/g, '')}"`
      );
      res.setHeader('X-Embedded-Images', String(exported.embeddedImages));
      res.send(exported.buffer);
    } catch (error: any) {
      console.error('Slides export error:', error);
      res.status(500).json({ error: error?.message || 'Failed to compile PowerPoint file.' });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, allowedHosts: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.use((_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const parsedPort = Number(process.env.PORT);
  const PORT = Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort < 65536 ? parsedPort : 3000;
  const bootAttribution = verifyServerAttribution();
  const bootHardware = await initHardwareProfile();
  const httpServer = app.listen(PORT, '0.0.0.0', () => {
    console.log(`J.A.R.V.I.S server running on http://0.0.0.0:${PORT}`);
    console.log(
      `[Hardware] ${formatHardwareReadout(bootHardware)} · maxParams<=${bootHardware.recommendedMaxParamsB}B · defaultCtx=${bootHardware.defaultCtx}`
    );
    console.log(
      `[Attribution] ${bootAttribution.short} · Seal ${bootAttribution.seal} · ${
        bootAttribution.verified ? 'VERIFIED' : 'INTEGRITY WARNING (LICENSE/NOTICE modified)'
      }`
    );
    void warmUpLocalOllama();
  });

  const gracefulShutdown = () => {
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.once('SIGTERM', gracefulShutdown);
  process.once('SIGINT', gracefulShutdown);
}

startServer();
