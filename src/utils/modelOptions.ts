import {
  getModelFitBadge,
  HardwareProfile,
  isEmbeddingOrNonChatModel,
  ModelDescriptor,
  ModelFitBadge,
  ModelMetadataInput,
  resolveModelParamsB
} from './hardwareTier';

export const DEFAULT_STUDIO_MODEL = 'auto';

/**
 * Looks up enriched metadata for a model tag when `modelDetails` is supplied,
 * allowing `:latest` models to resolve accurate parameter-size fit badges.
 */
export function findModelDescriptor(
  modelName: string,
  modelDetails?: ModelMetadataInput[]
): ModelDescriptor {
  const clean = (modelName || '').trim();
  if (!clean || !Array.isArray(modelDetails) || modelDetails.length === 0) {
    return clean;
  }
  const lower = clean.toLowerCase();
  const match = modelDetails.find((m) => m.name.toLowerCase() === lower);
  return match || clean;
}

/**
 * Filters out embedding-only and non-chat utility models (`nomic-embed-text:latest`,
 * `bge-*`, `mxbai-embed-*`, or any model lacking `"completion"` capability).
 */
export function filterChatModels(
  models: string[],
  modelDetails?: ModelMetadataInput[]
): string[] {
  if (!Array.isArray(models)) return [];
  const detailMap = new Map<string, ModelMetadataInput>();
  if (Array.isArray(modelDetails)) {
    for (const d of modelDetails) {
      if (d?.name) detailMap.set(d.name.toLowerCase(), d);
    }
  }

  return models.filter((name) => {
    const clean = typeof name === 'string' ? name.trim() : '';
    if (!clean) return false;
    if (clean.toLowerCase() === 'auto') return true;
    const detail = detailMap.get(clean.toLowerCase());
    if (detail?.isChat === false) return false;
    return !isEmbeddingOrNonChatModel(clean, detail?.capabilities);
  });
}

/**
 * Builds an ordered, deduplicated list of Ollama model tags for studio selectors
 * (Xslide and Settings), prioritizing `'auto'`, the user's active model,
 * installed chat models (excluding embeddings), and configured Qwen 3/3.5 defaults.
 */
export function buildStudioModelOptions(params: {
  activeModel?: string;
  installedModels?: string[];
  installedModelDetails?: ModelMetadataInput[];
  generalModel?: string;
  codingModel?: string;
}): string[] {
  const installedChat = filterChatModels(
    params.installedModels || [],
    params.installedModelDetails
  );

  const activeClean = (params.activeModel || '').trim();
  const effectiveActive =
    activeClean && activeClean.toLowerCase() === 'vai-doc:latest'
      ? installedChat.some((m) => m.toLowerCase() === 'vai-doc:latest')
        ? activeClean
        : DEFAULT_STUDIO_MODEL
      : activeClean;

  const candidates = [
    effectiveActive,
    DEFAULT_STUDIO_MODEL,
    ...installedChat,
    params.generalModel || 'qwen3.5:2b',
    'qwen3:4b',
    'qwen3.5:4b',
    params.codingModel || 'qwen2.5-coder:3b'
  ];

  const seen = new Set<string>();
  const result: string[] = [];

  for (const item of candidates) {
    const clean = typeof item === 'string' ? item.trim() : '';
    if (!clean) continue;
    const detail = params.installedModelDetails?.find(
      (d) => d.name.toLowerCase() === clean.toLowerCase()
    );
    if (
      clean.toLowerCase() !== 'auto' &&
      (detail?.isChat === false || isEmbeddingOrNonChatModel(clean, detail?.capabilities))
    ) {
      continue;
    }
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
  }

  return result;
}

/**
 * Returns true when a model is classified as Heavy or Too Heavy for the given
 * hardware profile (defaults to Entry GPU when hardware is omitted).
 */
export function isHeavyModelName(
  modelName: string,
  hardware?: Pick<HardwareProfile, 'vramGb' | 'tier'> | null,
  modelDetails?: ModelMetadataInput[]
): boolean {
  const descriptor = findModelDescriptor(modelName, modelDetails);
  if (!hardware) {
    const billions = resolveModelParamsB(descriptor);
    return billions !== null && billions >= 7;
  }
  const badge = getModelFitBadge(descriptor, hardware);
  return badge === 'Heavy' || badge === 'Too Heavy';
}

/**
 * Returns the dynamic fit badge (`Optimal`, `Heavy`, or `Too Heavy`) for a model
 * on the user's detected hardware tier.
 */
export function getModelOptionBadge(
  modelName: string,
  hardware?: Pick<HardwareProfile, 'vramGb' | 'tier'> | null,
  modelDetails?: ModelMetadataInput[]
): ModelFitBadge {
  const descriptor = findModelDescriptor(modelName, modelDetails);
  return getModelFitBadge(descriptor, hardware);
}

/**
 * Formats a model identifier for <select> option labels, dynamically tagging
 * each model with `(Optimal)`, `(Heavy)`, or `(Too Heavy)` based on the user's
 * detected hardware tier and true parameter size metadata.
 */
export function formatModelOptionLabel(
  modelName: string,
  resolvedForAuto?: string,
  hardware?: Pick<HardwareProfile, 'vramGb' | 'tier'> | null,
  modelDetails?: ModelMetadataInput[]
): string {
  const clean = (modelName || '').trim();
  if (!clean) return '';
  if (clean === 'auto') {
    if (!resolvedForAuto) return 'auto';
    const resolvedClean = resolvedForAuto.trim();
    const badge = getModelOptionBadge(resolvedClean, hardware, modelDetails);
    return `auto (${resolvedClean} · ${badge})`;
  }
  const badge = getModelOptionBadge(clean, hardware, modelDetails);
  return `${clean} (${badge})`;
}
