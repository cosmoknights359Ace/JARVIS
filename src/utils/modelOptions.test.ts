import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildStudioModelOptions,
  DEFAULT_STUDIO_MODEL,
  filterChatModels,
  isHeavyModelName,
  formatModelOptionLabel,
  reconcileSettingsWithInstalledModels
} from './modelOptions';
import { buildHardwareProfile } from './hardwareTier';
import type { JarvisSettings } from '../types';

test('buildStudioModelOptions prioritizes activeModel, includes auto, and filters embeddings', () => {
  const opts = buildStudioModelOptions({
    activeModel: 'vai-doc:latest',
    installedModels: ['qwen3.5:2b', 'vai-doc:latest', 'nomic-embed-text:latest', 'qwen3:4b'],
    generalModel: 'qwen3.5:2b',
    codingModel: 'qwen2.5-coder:3b'
  });

  assert.equal(opts[0], 'vai-doc:latest');
  assert.ok(opts.includes('auto'));
  assert.ok(opts.includes('qwen3.5:2b'));
  assert.ok(opts.includes('qwen3:4b'));
  assert.equal(opts.includes('nomic-embed-text:latest'), false);
});

test('buildStudioModelOptions defaults to auto and omits missing vai-doc when offline', () => {
  const opts = buildStudioModelOptions({
    activeModel: 'vai-doc:latest',
    installedModels: [],
    generalModel: 'qwen3.5:2b',
    codingModel: 'qwen2.5-coder:3b'
  });

  assert.equal(opts[0], DEFAULT_STUDIO_MODEL);
  assert.equal(opts.includes('vai-doc:latest'), false);
  assert.ok(opts.includes('qwen3.5:2b'));
  assert.ok(opts.includes('qwen2.5-coder:3b'));
});

test('filterChatModels excludes embedding models by name and capabilities', () => {
  const filtered = filterChatModels(
    ['qwen3.5:2b', 'nomic-embed-text:latest', 'bge-m3:latest', 'custom-model:latest'],
    [
      { name: 'qwen3.5:2b', isChat: true, capabilities: ['completion', 'vision', 'thinking'] },
      { name: 'nomic-embed-text:latest', isChat: false, capabilities: ['embedding'] },
      { name: 'bge-m3:latest', isChat: false, capabilities: ['embedding'] },
      { name: 'custom-model:latest', isChat: false, capabilities: ['embedding'] }
    ]
  );
  assert.deepEqual(filtered, ['qwen3.5:2b']);
});

test('formatModelOptionLabel dynamically tags Optimal, Heavy, and Too Heavy including :latest metadata', () => {
  const tier1 = buildHardwareProfile('Integrated / CPU', 0, 16);
  const tier2 = buildHardwareProfile('NVIDIA GeForce RTX 3050', 4, 16);
  const tier3 = buildHardwareProfile('NVIDIA GeForce RTX 4060', 8, 32);
  const tier4 = buildHardwareProfile('NVIDIA GeForce RTX 4090', 24, 64);

  // Tier 1: CPU / Low VRAM
  assert.equal(formatModelOptionLabel('qwen2.5:3b', undefined, tier1), 'qwen2.5:3b (Optimal)');
  assert.equal(formatModelOptionLabel('qwen2.5-coder:7b', undefined, tier1), 'qwen2.5-coder:7b (Too Heavy)');
  assert.equal(isHeavyModelName('qwen2.5-coder:7b', tier1), true);

  // Tier 2: Entry GPU (4 GB) with :latest metadata override
  const details = [
    { name: 'qwen2.5-coder:latest', parameterSize: '7.6B', sizeBytes: 4_700_000_000 },
    { name: 'qwen3.5:2b', parameterSize: '2.0B', sizeBytes: 2_700_000_000 }
  ];
  assert.equal(
    formatModelOptionLabel('qwen2.5-coder:latest', undefined, tier2, details),
    'qwen2.5-coder:latest (Heavy)'
  );
  assert.equal(
    formatModelOptionLabel('auto', 'qwen3.5:2b', tier2, details),
    'auto (qwen3.5:2b · Optimal)'
  );
  assert.equal(formatModelOptionLabel('qwen2.5:14b', undefined, tier2), 'qwen2.5:14b (Too Heavy)');

  // Tier 3: Mid-Range GPU (8 GB) — 7B and 14B are Optimal, 20B+ is Heavy
  assert.equal(formatModelOptionLabel('qwen2.5-coder:7b', undefined, tier3), 'qwen2.5-coder:7b (Optimal)');
  assert.equal(formatModelOptionLabel('qwen2.5:14b', undefined, tier3), 'qwen2.5:14b (Optimal)');
  assert.equal(formatModelOptionLabel('codestral:22b', undefined, tier3), 'codestral:22b (Heavy)');
  assert.equal(isHeavyModelName('qwen2.5-coder:7b', tier3), false);

  // Tier 4: High-End GPU (24 GB) — 32B is Optimal
  assert.equal(formatModelOptionLabel('qwen2.5:32b', undefined, tier4), 'qwen2.5:32b (Optimal)');
  assert.equal(isHeavyModelName('qwen2.5:32b', tier4), false);
});

test('reconcileSettingsWithInstalledModels cleans stale deleted models and leaves valid/offline settings intact', () => {
  const tier2 = buildHardwareProfile('NVIDIA GeForce RTX 3050', 4, 16);
  const baseSettings: JarvisSettings = {
    model: 'qwen2.5:3b',
    generalModel: 'qwen2.5:3b',
    codingModel: 'qwen2.5-coder:3b',
    visionModel: 'llama3.2-vision:latest',
    slidesModel: 'vai-doc:latest',
    ollamaHost: 'http://localhost:11434',
    temperature: 0.7,
    maxTokens: 2048,
    keepAliveMinutes: 30,
    thinkEnabled: false,
    voiceEnabled: true,
    sfxEnabled: true,
    handsFreeMode: false,
    voicePitch: 1.0,
    voiceRate: 1.0,
    preferredVoice: ''
  };

  // Offline / empty installed list must not touch saved settings
  const offline = reconcileSettingsWithInstalledModels(baseSettings, [], tier2);
  assert.equal(offline.changed, false);
  assert.deepEqual(offline.nextSettings, baseSettings);

  // Installed models contain qwen3.5:2b and qwen3:4b (deleted qwen2.5:3b, qwen2.5-coder:3b, vai-doc, llama3.2-vision)
  const reconciled = reconcileSettingsWithInstalledModels(
    baseSettings,
    [
      { name: 'qwen3.5:2b', isChat: true, supportsVision: true, supportsThinking: true },
      { name: 'qwen3:4b', isChat: true, supportsThinking: true }
    ],
    tier2
  );
  assert.equal(reconciled.changed, true);
  assert.equal(reconciled.nextSettings.model, 'auto');
  assert.equal(reconciled.nextSettings.generalModel, 'qwen3.5:2b');
  assert.equal(reconciled.nextSettings.codingModel, 'qwen3:4b');
  assert.equal(reconciled.nextSettings.slidesModel, 'auto');
  assert.equal(reconciled.nextSettings.visionModel, 'auto');

  // Re-running on reconciled settings is a clean no-op
  const idempotent = reconcileSettingsWithInstalledModels(
    reconciled.nextSettings,
    [
      { name: 'qwen3.5:2b', isChat: true, supportsVision: true, supportsThinking: true },
      { name: 'qwen3:4b', isChat: true, supportsThinking: true }
    ],
    tier2
  );
  assert.equal(idempotent.changed, false);
});

