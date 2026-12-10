import test from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDERS, PROVIDER_IDS, mergeModels, modelLabel, validateModel } from '../plugins/elevenlabs-transcription/js/providers.js';
import { DEFAULT_SETUP, PreferenceStore, normalizeSetup, selectedModel } from '../plugins/elevenlabs-transcription/js/consent.js';
test('catalog: every provider has a valid default model listed first in its picker', () => {
  for (const id of PROVIDER_IDS) {
    const p = PROVIDERS[id]; assert.equal(p.id, id); assert(p.models.some(m => m.id === p.defaultModel)); assert.equal(validateModel(p.defaultModel), p.defaultModel);
  }
});
test('merge keeps curated models first and drops duplicates; labels fall back to the raw id', () => {
  const merged = mergeModels('openai', [{ id: 'whisper-1', label: 'whisper-1' }, { id: 'gpt-transcribe', label: 'gpt-transcribe' }]);
  assert.deepEqual(merged.map(m => m.id), ['gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-1', 'gpt-transcribe']);
  assert.equal(modelLabel('groq', 'whisper-large-v3'), 'Whisper Large v3'); assert.equal(modelLabel('groq', 'custom-x'), 'custom-x');
});
test('setup normalization: unknown provider and malformed models fall back to defaults', () => {
  assert.deepEqual(normalizeSetup(undefined), DEFAULT_SETUP);
  assert.deepEqual(normalizeSetup({ provider: 'evil', models: { gemini: 'gemini-3-flash-preview', openai: '../x', evil: 'y' } }), { provider: 'elevenlabs', models: { gemini: 'gemini-3-flash-preview' } });
  assert.equal(selectedModel({ provider: 'deepgram', models: {} }), 'nova-3');
  assert.equal(selectedModel({ provider: 'gemini', models: { gemini: 'gemini-2.5-flash' } }), 'gemini-2.5-flash');
});
test('setup is kept by automatic and manual writes; setup writes keep both consent families', async () => {
  let doc: Record<string, unknown> = { incoming: true, manual: { external: true, publish: false, accountId: '1' }, setup: { provider: 'gemini', models: { gemini: 'gemini-pro-latest' } } };
  const store = new PreferenceStore<{ incoming: boolean }>({ async get() { return doc as never; }, async set(value) { doc = JSON.parse(JSON.stringify(value)); } }, { incoming: false });
  assert.deepEqual(await store.loadSetup(), { provider: 'gemini', models: { gemini: 'gemini-pro-latest' } });
  await store.automation.set({ incoming: false }, true); assert.deepEqual(doc.setup, { provider: 'gemini', models: { gemini: 'gemini-pro-latest' } });
  await store.writeManual({ external: false, publish: false, accountId: '1' }); assert.deepEqual(doc.setup, { provider: 'gemini', models: { gemini: 'gemini-pro-latest' } });
  await store.writeSetup({ provider: 'openai', models: { openai: 'whisper-1' } });
  assert.deepEqual(doc, { incoming: false, manual: { external: false, publish: false, accountId: '1' }, setup: { provider: 'openai', models: { openai: 'whisper-1' } } });
  assert.equal(JSON.stringify(doc).includes('synthetic_key'), false);
});
