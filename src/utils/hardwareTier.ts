/**
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 cosmoknight — J.A.R.V.I.S Hardware-Aware VRAM Tiering
 *
 * Pure, runtime-agnostic classification of GPU/VRAM tiers, Ollama model
 * parameter-size parsing (metadata-first), capability detection (embedding,
 * thinking, vision), dynamic `num_ctx` guardrails, model fit badges,
 * and Qwen 3 / 3.5 tier-aware auto-routing / warm-up model selection.
 */

export type HardwareTier =
  | 'CPU / Low VRAM'
  | 'Entry GPU'
  | 'Mid-Range GPU'
  | 'High-End GPU';

export type ModelFitBadge = 'Optimal' | 'Heavy' | 'Too Heavy';

export interface HardwareProfile {
  gpuName: string;
  vramGb: number;
  systemRamGb: number;
  tier: HardwareTier;
  recommendedMaxParamsB: number;
  defaultCtx: number;
}

export interface ModelMetadataInput {
  name: string;
  paramSizeB?: number | null;
  parameterSize?: string | null;
  sizeBytes?: number | null;
  size?: number | null;
  capabilities?: string[];
  supportsThinking?: boolean;
  supportsVision?: boolean;
  isChat?: boolean;
}

export type ModelDescriptor = string | ModelMetadataInput;

const MOE_PARAM_REGEX = /(?:^|[:\-_.\s])(\d+)x(\d+(?:\.\d+)?)b(?=$|[:\-_.\s])/i;
const SINGLE_PARAM_REGEX = /(?:^|[:\-_.\s])(\d+(?:\.\d+)?)b(?=$|[:\-_.\s])/i;
const EMBEDDING_MODEL_REGEX = /embed|bge-|e5-|nomic-embed|mxbai-embed|snowflake-arctic|minilm|rerank/i;
const DEDICATED_VISION_REGEX = /llama[^:]*vision|llava|moondream|bakllava|qwen3-vl|qwen2\.5-vl|minicpm-v|internvl/i;
const UTILITY_MODEL_REGEX = /vision|embed|minilm|nomic|bge|mxbai|rerank|llava|moondream|bakllava|qwen3-vl|qwen2\.5-vl/i;
const CODER_MODEL_REGEX = /coder|codellama|starcoder|codegemma|codestral|devstral/i;
const THINKING_MODEL_REGEX = /qwen3(?:\.5)?|deepseek-r1|gpt-oss|qwq/i;
const VISION_CAPABLE_REGEX = /qwen3\.5|qwen3-vl|qwen2\.5-vl|vision|llava|moondream|bakllava|gemma3|minicpm-v|internvl/i;

function getDescriptorName(model: ModelDescriptor): string {
  return typeof model === 'string' ? model : model?.name || '';
}

/**
 * Parses Ollama `details.parameter_size` strings such as `"7.6B"`, `"4.0B"`,
 * `"11B"`, `"270M"`, or `"8x7B"` into billions of parameters.
 */
export function parseParameterSizeString(raw?: string | null): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const moeMatch = trimmed.match(/^(\d+)\s*x\s*(\d+(?:\.\d+)?)\s*([bm])$/i);
  if (moeMatch) {
    const experts = parseInt(moeMatch[1], 10);
    const val = parseFloat(moeMatch[2]);
    const unit = moeMatch[3].toLowerCase();
    if (Number.isFinite(experts) && Number.isFinite(val) && experts > 0 && val > 0) {
      const perExpertB = unit === 'm' ? val / 1000 : val;
      return Number((experts * perExpertB).toFixed(2));
    }
  }

  const singleMatch = trimmed.match(/^(\d+(?:\.\d+)?)\s*([bm])$/i);
  if (!singleMatch) return null;
  const num = parseFloat(singleMatch[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = singleMatch[2].toLowerCase();
  const billions = unit === 'm' ? num / 1000 : num;
  return Number(billions.toFixed(2));
}

/**
 * Estimates parameter size in billions from quantized GGUF weight size in bytes
 * when neither `details.parameter_size` nor tag size is available (e.g., `:latest`).
 * Typical Q4_K_M weights occupy ~0.65 GB per 1B parameters.
 */
export function estimateParamsBFromSizeBytes(sizeBytes?: number | null): number | null {
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return null;
  }
  const gb = sizeBytes / 1024 ** 3;
  if (gb < 0.25) return null;
  return Number((gb / 0.65).toFixed(1));
}

/**
 * Parses parameter size in billions from an Ollama model identifier
 * (e.g., `qwen2.5:3b` -> 3, `llama3.1:8b-instruct` -> 8, `qwen2.5:14b` -> 14,
 * `mixtral:8x7b` -> 56). Returns `null` if no explicit size tag is present.
 */
export function parseModelParamsB(modelName: string): number | null {
  if (typeof modelName !== 'string' || !modelName.trim()) return null;
  const trimmed = modelName.trim();

  const moeMatch = trimmed.match(MOE_PARAM_REGEX);
  if (moeMatch) {
    const experts = parseInt(moeMatch[1], 10);
    const perExpert = parseFloat(moeMatch[2]);
    if (Number.isFinite(experts) && Number.isFinite(perExpert) && experts > 0 && perExpert > 0) {
      return Number((experts * perExpert).toFixed(1));
    }
  }

  const match = trimmed.match(SINGLE_PARAM_REGEX);
  if (!match) return null;
  const billions = parseFloat(match[1]);
  return Number.isFinite(billions) && billions > 0 ? billions : null;
}

/**
 * Resolves parameter size in billions using Ollama metadata first:
 * 1. Explicit `paramSizeB`
 * 2. `details.parameter_size` string (e.g., `"7.6B"`, `"4.0B"`, `"11B"`)
 * 3. Tag-name suffix (`:3b`, `:7b`, etc.)
 * 4. Quantized weight `sizeBytes` estimate (for untagged `:latest` models)
 */
export function resolveModelParamsB(model: ModelDescriptor): number | null {
  if (typeof model === 'string') {
    return parseModelParamsB(model);
  }
  if (!model) return null;

  if (typeof model.paramSizeB === 'number' && Number.isFinite(model.paramSizeB) && model.paramSizeB > 0) {
    return model.paramSizeB;
  }

  const fromDetails = parseParameterSizeString(model.parameterSize);
  if (fromDetails !== null) return fromDetails;

  const fromTag = parseModelParamsB(model.name);
  if (fromTag !== null) return fromTag;

  const rawBytes = model.sizeBytes ?? model.size ?? null;
  return estimateParamsBFromSizeBytes(rawBytes);
}

/**
 * Detects non-chat / embedding-only models by name pattern or Ollama `/api/show` capabilities.
 */
export function isEmbeddingOrNonChatModel(
  modelName: string,
  capabilities?: string[]
): boolean {
  if (EMBEDDING_MODEL_REGEX.test(modelName || '')) {
    return true;
  }
  if (Array.isArray(capabilities) && capabilities.length > 0) {
    const lowerCaps = capabilities.map((c) => String(c).toLowerCase());
    if (!lowerCaps.includes('completion')) {
      return true;
    }
  }
  return false;
}

export function isNonChatUtilityModel(modelName: string): boolean {
  return UTILITY_MODEL_REGEX.test(modelName || '');
}

export function isCoderModelName(modelName: string): boolean {
  return CODER_MODEL_REGEX.test(modelName || '');
}

export function supportsThinkingModel(
  modelName: string,
  capabilities?: string[]
): boolean {
  if (isEmbeddingOrNonChatModel(modelName, capabilities)) return false;
  if (Array.isArray(capabilities) && capabilities.length > 0) {
    const lowerCaps = capabilities.map((c) => String(c).toLowerCase());
    if (lowerCaps.includes('thinking') || lowerCaps.includes('reasoning')) {
      return true;
    }
  }
  if (/qwen3-coder/i.test(modelName || '')) {
    return false;
  }
  return THINKING_MODEL_REGEX.test(modelName || '');
}

export function supportsVisionModel(
  modelName: string,
  capabilities?: string[]
): boolean {
  if (isEmbeddingOrNonChatModel(modelName, capabilities)) return false;
  if (Array.isArray(capabilities) && capabilities.length > 0) {
    const lowerCaps = capabilities.map((c) => String(c).toLowerCase());
    if (lowerCaps.includes('vision')) {
      return true;
    }
  }
  return VISION_CAPABLE_REGEX.test(modelName || '');
}

/**
 * Normalizes a numeric GB value to clean display precision (e.g., 8.0 -> 8, 11.2 -> 11.2).
 */
export function roundGb(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const rounded = Math.round(value * 10) / 10;
  return Math.abs(rounded - Math.round(rounded)) < 0.05 ? Math.round(rounded) : rounded;
}

/**
 * Classifies hardware into one of 4 adaptive VRAM tiers.
 */
export function classifyHardwareTier(vramGb: number): {
  tier: HardwareTier;
  recommendedMaxParamsB: number;
  defaultCtx: number;
} {
  const safeVram = Number.isFinite(vramGb) && vramGb > 0 ? vramGb : 0;

  if (safeVram >= 16) {
    return {
      tier: 'High-End GPU',
      recommendedMaxParamsB: 32,
      defaultCtx: 16384
    };
  }
  if (safeVram >= 8) {
    return {
      tier: 'Mid-Range GPU',
      recommendedMaxParamsB: 14,
      defaultCtx: 8192
    };
  }
  if (safeVram >= 4) {
    return {
      tier: 'Entry GPU',
      recommendedMaxParamsB: 4,
      defaultCtx: 4096
    };
  }
  return {
    tier: 'CPU / Low VRAM',
    recommendedMaxParamsB: 3,
    defaultCtx: 2048
  };
}

export function buildHardwareProfile(
  gpuName: string,
  vramGb: number,
  systemRamGb: number
): HardwareProfile {
  const normalizedVram = roundGb(vramGb);
  const normalizedRam = roundGb(systemRamGb);
  const classification = classifyHardwareTier(normalizedVram);

  return {
    gpuName: (gpuName || 'Integrated / CPU').trim() || 'Integrated / CPU',
    vramGb: normalizedVram,
    systemRamGb: normalizedRam,
    ...classification
  };
}

/**
 * Default fallback hardware profile (Entry GPU) when hardware info has not loaded yet.
 */
export const DEFAULT_FALLBACK_HARDWARE: HardwareProfile = buildHardwareProfile(
  'Entry GPU',
  4,
  16
);

/**
 * Dynamic `options.num_ctx` allocation based on detected VRAM tier and model size:
 * - Tier 1 (CPU / Low VRAM, < 4 GB): 2048 for <= 3B, 1536 for 4B-6B, 1024 for 7B+
 * - Tier 2 (Entry GPU, 4-8 GB):      4096 for <= 4B, 3072 for 7B-8B (< 13B), 2048 for 13B+
 * - Tier 3 (Mid-Range GPU, 8-16 GB): 8192 for <= 8B, 4096 for 13B-14B (<= 14B), 2048 for 20B+
 * - Tier 4 (High-End GPU, >= 16 GB): 16384 for <= 14B, 8192 for 20B+ (> 14B)
 */
export function resolveTierNumCtx(
  model: ModelDescriptor,
  hardware?: Pick<HardwareProfile, 'vramGb' | 'tier'> | null
): number {
  const effective = hardware ?? DEFAULT_FALLBACK_HARDWARE;
  const tier = effective.tier || classifyHardwareTier(effective.vramGb).tier;
  const paramsB = resolveModelParamsB(model);

  if (tier === 'High-End GPU') {
    if (paramsB === null || paramsB <= 14) return 16384;
    return 8192;
  }

  if (tier === 'Mid-Range GPU') {
    if (paramsB === null || paramsB <= 8) return 8192;
    if (paramsB <= 14) return 4096;
    return 2048;
  }

  if (tier === 'Entry GPU') {
    if (paramsB === null || paramsB <= 4) return 4096;
    if (paramsB < 13) return 3072;
    return 2048;
  }

  // Tier 1: CPU / Low VRAM (< 4 GB)
  if (paramsB === null || paramsB <= 3) return 2048;
  if (paramsB < 7) return 1536;
  return 1024;
}

/**
 * Dynamic model fit badge (`Optimal`, `Heavy`, or `Too Heavy`) for the detected hardware tier.
 * Accepts either a raw model tag string or enriched metadata object so `:latest` models
 * with known `parameterSize` / `sizeBytes` are badged accurately.
 */
export function getModelFitBadge(
  model: ModelDescriptor,
  hardware?: Pick<HardwareProfile, 'vramGb' | 'tier'> | null
): ModelFitBadge {
  const effective = hardware ?? DEFAULT_FALLBACK_HARDWARE;
  const tier = effective.tier || classifyHardwareTier(effective.vramGb).tier;
  const paramsB = resolveModelParamsB(model);

  // Models without an explicit size tag or metadata (e.g., compact custom GGUFs)
  if (paramsB === null) {
    return 'Optimal';
  }

  if (tier === 'High-End GPU') {
    if (paramsB <= 32) return 'Optimal';
    if (paramsB >= 70 && effective.vramGb < 40) return 'Too Heavy';
    return 'Heavy';
  }

  if (tier === 'Mid-Range GPU') {
    if (paramsB <= 14) return 'Optimal';
    if (paramsB >= 65) return 'Too Heavy';
    return 'Heavy';
  }

  if (tier === 'Entry GPU') {
    if (paramsB <= 4) return 'Optimal';
    if (paramsB >= 13) return 'Too Heavy';
    return 'Heavy';
  }

  // Tier 1: CPU / Low VRAM (< 4 GB)
  if (paramsB <= 3) return 'Optimal';
  if (paramsB >= 7) return 'Too Heavy';
  return 'Heavy';
}

export interface SelectTierModelOptions {
  hardware?: Pick<HardwareProfile, 'vramGb' | 'tier' | 'recommendedMaxParamsB'> | null;
  preferCoding?: boolean;
  preferVision?: boolean;
  preferSlides?: boolean;
  preferredDefault?: string;
  /**
   * When true (e.g. active chat auto-routing), if no installed model fits within
   * `recommendedMaxParamsB`, fall back to the smallest installed chat model so chat
   * still works. When false (e.g. startup warm-up), return `null` instead of loading
   * an oversized model into VRAM.
   */
  allowUnfitFallback?: boolean;
}

function matchPreferenceOrder(nameLower: string, preferences: string[]): number {
  for (let i = 0; i < preferences.length; i++) {
    const pref = preferences[i].toLowerCase();
    if (nameLower === pref) return i;
    if (!pref.includes(':') && (nameLower === `${pref}:latest` || nameLower.startsWith(`${pref}:`))) {
      return i;
    }
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * Selects the best installed chat (or vision/coding/slides) model using
 * Qwen 3 / 3.5 preference chains and hardware tier fit rules, falling back
 * gracefully to whatever compatible installed model fits the user's GPU.
 */
export function selectBestModelForTier(
  installedModels: ModelDescriptor[],
  options: SelectTierModelOptions = {}
): string | null {
  if (!Array.isArray(installedModels) || installedModels.length === 0) {
    return null;
  }

  const effectiveHw = options.hardware ?? DEFAULT_FALLBACK_HARDWARE;
  const vramGb = Number.isFinite(effectiveHw.vramGb) ? effectiveHw.vramGb : 0;
  const tier = effectiveHw.tier || classifyHardwareTier(vramGb).tier;
  const maxParamsB =
    typeof effectiveHw.recommendedMaxParamsB === 'number' && effectiveHw.recommendedMaxParamsB > 0
      ? effectiveHw.recommendedMaxParamsB
      : classifyHardwareTier(vramGb).recommendedMaxParamsB;

  const preferCoding = Boolean(options.preferCoding);
  const preferVision = Boolean(options.preferVision);
  const preferSlides = Boolean(options.preferSlides);
  const prefLower = (options.preferredDefault || '').trim().toLowerCase();
  const prefBase = prefLower ? prefLower.split(':')[0] : '';

  const normalized = installedModels
    .map((raw, index) => {
      const name = getDescriptorName(raw).trim();
      const meta: ModelMetadataInput =
        typeof raw === 'string' ? { name } : { ...raw, name };
      const capabilities = meta.capabilities;
      const isEmbedding =
        meta.isChat === false || isEmbeddingOrNonChatModel(name, capabilities);
      const isDedicatedVision = DEDICATED_VISION_REGEX.test(name);
      const hasVision =
        typeof meta.supportsVision === 'boolean'
          ? meta.supportsVision
          : supportsVisionModel(name, capabilities);

      return {
        name,
        lower: name.toLowerCase(),
        paramsB: resolveModelParamsB(meta),
        isCoder: isCoderModelName(name),
        isEmbedding,
        isDedicatedVision,
        hasVision,
        index
      };
    })
    .filter((item) => Boolean(item.name) && !item.isEmbedding);

  if (normalized.length === 0) {
    return null;
  }

  // Vision / Image attachment route: prefer native vision models (`qwen3.5`, `qwen3-vl`, etc.)
  if (preferVision) {
    const visionCandidates = normalized.filter((c) => c.hasVision);
    if (visionCandidates.length > 0) {
      const visionPrefs =
        vramGb >= 8
          ? ['qwen3.5:9b', 'qwen3.5:4b', 'qwen3-vl', 'qwen3.5:2b', 'llama3.2-vision']
          : ['qwen3.5:2b', 'qwen3.5:4b', 'qwen3-vl', 'llama3.2-vision', 'qwen3.5:9b'];
      const sortedVision = [...visionCandidates].sort((a, b) => {
        const aPref = matchPreferenceOrder(a.lower, visionPrefs);
        const bPref = matchPreferenceOrder(b.lower, visionPrefs);
        if (aPref !== bPref) return aPref - bPref;

        const aFits = a.paramsB === null || a.paramsB <= maxParamsB ? 1 : 0;
        const bFits = b.paramsB === null || b.paramsB <= maxParamsB ? 1 : 0;
        if (aFits !== bFits) return bFits - aFits;

        if (a.paramsB !== null && b.paramsB !== null) {
          return vramGb >= 8 ? b.paramsB - a.paramsB : a.paramsB - b.paramsB;
        }
        return a.index - b.index;
      });
      return sortedVision[0]?.name ?? null;
    }
  }

  // Non-vision routes exclude dedicated vision-only models (llama3.2-vision, llava, etc.)
  // while keeping multimodal general chat models like qwen3.5.
  const candidates = normalized.filter((c) => !c.isDedicatedVision);
  if (candidates.length === 0) {
    return null;
  }

  // Preference chains per route & hardware tier
  let routePrefs: string[] = [];
  if (preferSlides) {
    routePrefs =
      vramGb >= 8
        ? ['qwen3:4b', 'qwen3.5:4b', 'qwen3.5:9b', 'qwen3.5:2b', 'qwen3:8b', 'qwen2.5:3b']
        : ['qwen3:4b', 'qwen3.5:4b', 'qwen3.5:2b', 'qwen2.5:3b'];
  } else if (preferCoding) {
    if (tier === 'High-End GPU' || vramGb >= 16) {
      routePrefs = ['qwen3-coder', 'qwen2.5-coder:14b', 'qwen2.5-coder:7b', 'qwen2.5-coder:3b'];
    } else if (tier === 'Mid-Range GPU' || vramGb >= 8) {
      routePrefs = ['qwen3-coder', 'qwen2.5-coder:14b', 'qwen2.5-coder:7b', 'qwen2.5-coder:3b'];
    } else {
      // Entry GPU (4-8 GB) & CPU: fast 3b coder or 7b coder, falling back to qwen3:4b / qwen3.5:2b
      routePrefs = ['qwen2.5-coder:3b', 'qwen2.5-coder:7b', 'qwen3:4b', 'qwen3.5:2b'];
    }
  } else if (vramGb >= 8) {
    routePrefs = ['qwen3.5:9b', 'qwen3.5:4b', 'qwen3:8b', 'qwen3:4b'];
  } else {
    routePrefs = ['qwen3.5:2b', 'qwen3:4b', 'qwen3.5:4b', 'qwen2.5:3b'];
  }

  // Note: For coding on Entry GPU (< 8 GB), qwen2.5-coder:7b is Heavy but explicitly allowed in the preference chain
  const sizedFitting = candidates.filter((c) => c.paramsB !== null && c.paramsB <= maxParamsB);
  const untagged = candidates.filter((c) => c.paramsB === null);

  const pickBestFromPool = (pool: typeof candidates): string | null => {
    if (pool.length === 0) return null;
    const sorted = [...pool].sort((a, b) => {
      // 1. Qwen 3 / 3.5 route preference chain when matching installed tags exist
      const aRoutePref = matchPreferenceOrder(a.lower, routePrefs);
      const bRoutePref = matchPreferenceOrder(b.lower, routePrefs);
      if (aRoutePref !== bRoutePref) return aRoutePref - bRoutePref;

      // 2. Match coding vs general specialization
      if (preferCoding) {
        if (a.isCoder !== b.isCoder) return a.isCoder ? -1 : 1;
      } else {
        if (a.isCoder !== b.isCoder) return a.isCoder ? 1 : -1;
      }

      // 3. Prefer highest parameter size that still fits inside recommendedMaxParamsB
      const sizeDiff = (b.paramsB ?? 0) - (a.paramsB ?? 0);
      if (sizeDiff !== 0) return sizeDiff;

      // 4. Tie-break on preferredDefault exact/base match
      if (prefLower && prefLower !== 'auto') {
        const aExact = a.lower === prefLower ? 1 : 0;
        const bExact = b.lower === prefLower ? 1 : 0;
        if (aExact !== bExact) return bExact - aExact;

        const aBase = prefBase && a.lower.startsWith(`${prefBase}:`) ? 1 : 0;
        const bBase = prefBase && b.lower.startsWith(`${prefBase}:`) ? 1 : 0;
        if (aBase !== bBase) return bBase - aBase;
      }

      // 5. Preserve original installed order
      return a.index - b.index;
    });
    return sorted[0]?.name ?? null;
  };

  // For coding on Entry GPU, allow qwen2.5-coder:3b or qwen2.5-coder:7b preference match even if 7b > 4B
  if (preferCoding) {
    const explicitCoderPref = candidates
      .filter((c) => matchPreferenceOrder(c.lower, routePrefs) !== Number.POSITIVE_INFINITY)
      .filter((c) => c.paramsB === null || c.paramsB <= maxParamsB || (vramGb >= 4 && c.paramsB <= 7));
    if (explicitCoderPref.length > 0) {
      return pickBestFromPool(explicitCoderPref);
    }
  }

  if (sizedFitting.length > 0) {
    if (preferCoding) {
      const fittingCoders = sizedFitting.filter((c) => c.isCoder);
      if (fittingCoders.length > 0) {
        return pickBestFromPool(fittingCoders);
      }
    } else {
      const fittingGeneral = sizedFitting.filter((c) => !c.isCoder);
      if (fittingGeneral.length > 0) {
        return pickBestFromPool(fittingGeneral);
      }
    }
    return pickBestFromPool(sizedFitting);
  }

  if (untagged.length > 0) {
    return pickBestFromPool(untagged);
  }

  if (options.allowUnfitFallback) {
    // Graceful chat fallback when all installed models exceed recommendedMaxParamsB:
    // pick the smallest installed chat model to minimize OOM/swap pressure.
    const smallestFirst = [...candidates].sort((a, b) => {
      const sizeDiff =
        (a.paramsB ?? Number.POSITIVE_INFINITY) - (b.paramsB ?? Number.POSITIVE_INFINITY);
      if (sizeDiff !== 0) return sizeDiff;
      if (preferCoding && a.isCoder !== b.isCoder) return a.isCoder ? -1 : 1;
      return a.index - b.index;
    });
    return smallestFirst[0]?.name ?? null;
  }

  return null;
}

/**
 * Produces a concise GPU label for compact single-line diagnostics while
 * preserving the recognizable GPU model (e.g., `NVIDIA GeForce RTX 3050 Laptop GPU` -> `RTX 3050`).
 */
export function shortenGpuName(gpuName: string): string {
  const clean = (gpuName || 'Integrated / CPU').trim();
  if (!clean) return 'Integrated / CPU';
  return clean
    .replace(/^NVIDIA\s+GeForce\s+/i, '')
    .replace(/^NVIDIA\s+/i, '')
    .replace(/\s+Laptop\s+GPU$/i, '')
    .replace(/\s+Unified\s+GPU$/i, '')
    .trim();
}

/**
 * Formats the single-line hardware readout showing GPU, VRAM, System RAM, and active tier.
 * Example: `RTX 3050 · 4 GB VRAM · 16 GB RAM · Entry GPU`
 */
export function formatHardwareReadout(
  hardware: HardwareProfile,
  options: { compact?: boolean } = {}
): string {
  const gpuLabel = options.compact ? shortenGpuName(hardware.gpuName) : hardware.gpuName;
  const vramText = `${roundGb(hardware.vramGb)} GB VRAM`;
  const ramText = `${roundGb(hardware.systemRamGb)} GB RAM`;
  return `${gpuLabel} · ${vramText} · ${ramText} · ${hardware.tier}`;
}
