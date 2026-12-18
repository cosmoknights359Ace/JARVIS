import express from 'express';
import fs from 'fs';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, GenerateContentResponse } from '@google/genai';
import {
  generateSlideDeck,
  regenerateSingleSlide,
  searchWebImages,
  exportDeckToPptx
} from './server/slidesEngine.ts';
import {
  buildPassiveChatSystemInstruction,
  resolveAvailableOllamaModel
} from './server/localJsonUtils.ts';
import {
  applyConciseThinkingHint,
  buildOllamaChatOptions,
  consumeOllamaNdjson,
  isQwen35Model,
  pickWarmUpModel,
  resolveChatOllamaNumCtx
} from './server/ollamaStreamUtils.ts';
import {
  initHardwareProfile,
  getCachedHardwareProfile
} from './server/hardwareProbe.ts';
import {
  type HardwareProfile,
  formatHardwareReadout,
  getModelFitBadge,
  isEmbeddingOrNonChatModel,
  resolveModelParamsB,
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
import type { ModelFitBadge } from './src/types.ts';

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
          const ollamaOptions = buildOllamaChatOptions({
            model: selectedDescriptor,
            thinkEnabled: enableThinking,
            requestedTemperature: temperature,
            requestedMaxTokens: maxTokens,
            hardware,
            isCoding: isCodingPrompt,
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

      if (!topic || typeof topic !== 'string' || !topic.trim()) {
        res.status(400).json({ error: 'Presentation topic is required.' });
        return;
      }

      const result = await generateSlideDeck(
        {
          topic: topic.trim(),
          slideCount: Number(slideCount) || 8,
          audience:
            audience === 'technical' || audience === 'educational' || audience === 'pitch'
              ? audience
              : 'executive',
          themeId,
          contextNotes: typeof contextNotes === 'string' ? contextNotes : '',
          includeMemory: Boolean(includeMemory),
          memory: memory && typeof memory === 'object' ? memory : {},
          modelName,
          ollamaHost,
          keepAliveMinutes: Number(keepAliveMinutes) || 30
        },
        getAiClient()
      );

      res.json(result);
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

      const result = await regenerateSingleSlide(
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
          ollamaHost,
          keepAliveMinutes: Number(keepAliveMinutes) || 30
        },
        getAiClient()
      );

      res.json(result);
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
