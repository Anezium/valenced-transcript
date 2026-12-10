// Speech-to-text provider catalog. Pure: no Discord, React or network access.
// Every request a provider needs is described here; transport.ts only executes it.
import { SafeError } from './core.js';

export type ProviderId = 'elevenlabs' | 'gemini' | 'openai' | 'groq' | 'mistral' | 'deepgram';
export interface ModelInfo { id: string; label: string; note?: string }
export interface Route { provider: ProviderId; model: string }
export interface Credential extends Route { key: string }
export interface ProviderInfo {
  id: ProviderId; name: string; company: string; keyHint: string;
  models: ModelInfo[]; defaultModel: string;
  /** Present when the provider exposes a model list endpoint usable with the same key. */
  catalog?: { url: string; parse(payload: unknown): ModelInfo[] };
}
export type UploadBody =
  | { kind: 'multipart'; fields: [string, string][] }
  | { kind: 'json'; build(base64: string): unknown }
  | { kind: 'binary' };
export interface UploadSpec { url: string; headers: Record<string, string>; body: UploadBody; parse(payload: unknown): string }

const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' ? value as Record<string, unknown> : undefined;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const MAX_MODELS = 60;
export const GEMINI_PROMPT = 'Transcribe this voice message verbatim in the language it is spoken. Output only the transcript text: no introduction, no timestamps, no speaker labels, no translation. If there is no speech, output an empty string.';

function bearer(key: string) { return { Authorization: `Bearer ${key}` }; }
function textField(payload: unknown): string {
  const text = record(payload)?.text;
  if (typeof text !== 'string') throw new SafeError('response', 'No usable transcript in the response.');
  return text;
}
/** OpenAI-compatible `/models` list (OpenAI, Groq, Mistral), filtered to transcription models. */
function openAIList(accept: (id: string, item: Record<string, unknown>) => boolean) {
  return (payload: unknown): ModelInfo[] => list(record(payload)?.data)
    .map(record).filter((item): item is Record<string, unknown> => !!item && typeof item.id === 'string' && MODEL_ID.test(item.id) && accept(item.id, item))
    .map(item => ({ id: item.id as string, label: item.id as string }));
}
function multipart(url: string, headers: Record<string, string>, fields: [string, string][]): Omit<UploadSpec, 'parse'> {
  return { url, headers, body: { kind: 'multipart', fields } };
}

export const PROVIDERS: Record<ProviderId, ProviderInfo> = {
  elevenlabs: {
    id: 'elevenlabs', name: 'ElevenLabs', company: 'ElevenLabs', keyHint: 'elevenlabs.io → Developers → API keys',
    defaultModel: 'scribe_v3',
    models: [
      { id: 'scribe_v3', label: 'Scribe v3', note: 'Most accurate' },
      { id: 'scribe_v2', label: 'Scribe v2', note: 'Previous generation' },
      { id: 'scribe_v1', label: 'Scribe v1', note: 'Oldest' },
    ],
  },
  gemini: {
    id: 'gemini', name: 'Gemini', company: 'Google', keyHint: 'aistudio.google.com → Get API key',
    defaultModel: 'gemini-transcribe-1',
    models: [
      { id: 'gemini-transcribe-1', label: 'Gemini Transcribe 1', note: 'Dedicated speech-to-text model' },
      { id: 'gemini-3.5-transcribe', label: 'Gemini 3.5 Transcribe', note: 'Previous speech-to-text model' },
      { id: 'gemini-flash-latest', label: 'Gemini Flash (latest)', note: 'General model, prompted to transcribe' },
      { id: 'gemini-flash-lite-latest', label: 'Gemini Flash-Lite (latest)', note: 'Cheapest' },
      { id: 'gemini-pro-latest', label: 'Gemini Pro (latest)', note: 'Most capable, slower' },
      { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', note: 'Pinned version' },
    ],
    catalog: {
      url: 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000',
      parse: payload => list(record(payload)?.models).map(record).flatMap(item => {
        const name = typeof item?.name === 'string' ? item.name.replace(/^models\//, '') : '';
        const methods = list(item?.supportedGenerationMethods);
        if (!name.startsWith('gemini') || !MODEL_ID.test(name)) return [];
        // Dedicated transcription models go through the Interactions API; others must support generateContent.
        if (!geminiTranscribeModel(name) && !methods.includes('generateContent')) return [];
        if (/(tts|image|embedding|live|native-audio|computer-use|robotics)/.test(name)) return [];
        const label = typeof item?.displayName === 'string' && item.displayName.length <= 80 ? item.displayName : name;
        return [{ id: name, label, note: name }];
      }),
    },
  },
  openai: {
    id: 'openai', name: 'OpenAI', company: 'OpenAI', keyHint: 'platform.openai.com → API keys',
    defaultModel: 'gpt-4o-transcribe',
    models: [
      { id: 'gpt-4o-transcribe', label: 'GPT-4o Transcribe', note: 'Most accurate' },
      { id: 'gpt-4o-mini-transcribe', label: 'GPT-4o mini Transcribe', note: 'Cheaper' },
      { id: 'whisper-1', label: 'Whisper', note: 'Original Whisper model' },
    ],
    catalog: { url: 'https://api.openai.com/v1/models', parse: openAIList(id => /(transcribe|whisper)/.test(id) && !/(realtime|live|diarize|translate)/.test(id)) },
  },
  groq: {
    id: 'groq', name: 'Groq', company: 'Groq', keyHint: 'console.groq.com → API Keys',
    defaultModel: 'whisper-large-v3-turbo',
    models: [
      { id: 'whisper-large-v3-turbo', label: 'Whisper Large v3 Turbo', note: 'Fastest' },
      { id: 'whisper-large-v3', label: 'Whisper Large v3', note: 'Most accurate' },
    ],
    catalog: { url: 'https://api.groq.com/openai/v1/models', parse: openAIList(id => id.includes('whisper') && !id.includes('distil')) },
  },
  mistral: {
    id: 'mistral', name: 'Mistral', company: 'Mistral AI', keyHint: 'console.mistral.ai → API Keys',
    defaultModel: 'voxtral-mini-latest',
    models: [{ id: 'voxtral-mini-latest', label: 'Voxtral Mini Transcribe', note: 'Latest version' }],
    catalog: {
      url: 'https://api.mistral.ai/v1/models',
      parse: openAIList((id, item) => record(item.capabilities)?.audio_transcription === true || /voxtral-mini.*(transcribe|latest|\d{4})/.test(id)),
    },
  },
  deepgram: {
    id: 'deepgram', name: 'Deepgram', company: 'Deepgram', keyHint: 'console.deepgram.com → API Keys',
    defaultModel: 'nova-3',
    models: [
      { id: 'nova-3', label: 'Nova-3', note: 'Most accurate' },
      { id: 'nova-2', label: 'Nova-2', note: 'Previous generation' },
    ],
  },
};
export const PROVIDER_IDS = Object.keys(PROVIDERS) as ProviderId[];
export const DEFAULT_PROVIDER: ProviderId = 'elevenlabs';

/** Gemini's dedicated speech-to-text models (gemini-transcribe-1, gemini-3.5-transcribe) use the Interactions API. */
export function geminiTranscribeModel(model: string) { return /transcribe/.test(model) && !/live/.test(model); }
export function isProvider(value: unknown): value is ProviderId { return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PROVIDERS, value); }
export function validModelId(value: unknown): value is string { return typeof value === 'string' && MODEL_ID.test(value); }
export function validateModel(value: string): string {
  const id = value.trim();
  if (!validModelId(id)) throw new SafeError('model', 'Invalid model ID: letters, digits and . _ - : / only (max 100).');
  return id;
}
export function modelLabel(provider: ProviderId, model: string, extra: ModelInfo[] = []): string {
  return [...PROVIDERS[provider].models, ...extra].find(m => m.id === model)?.label ?? model;
}
/** Merges the curated list with models returned by the provider: curated first, no duplicates, bounded. */
export function mergeModels(provider: ProviderId, fetched: ModelInfo[]): ModelInfo[] {
  const seen = new Set<string>(); const out: ModelInfo[] = [];
  for (const model of [...PROVIDERS[provider].models, ...fetched]) {
    if (seen.has(model.id) || out.length >= MAX_MODELS) continue;
    seen.add(model.id); out.push(model);
  }
  return out;
}
export function parseCatalog(provider: ProviderId, payload: unknown): ModelInfo[] {
  const parse = PROVIDERS[provider].catalog?.parse;
  if (!parse) throw new SafeError('catalog', 'This service has no model list.');
  const models = parse(payload);
  if (!models.length) throw new SafeError('catalog', 'The service returned no usable transcription model.');
  return models.slice(0, MAX_MODELS);
}
export function catalogHeaders(provider: ProviderId, key: string): Record<string, string> {
  return provider === 'gemini' ? { 'x-goog-api-key': key } : bearer(key);
}

const EXTENSIONS: Record<string, string> = { 'audio/ogg': 'ogg', 'audio/opus': 'opus', 'audio/mp4': 'm4a', 'audio/mpeg': 'mp3', 'audio/webm': 'webm', 'audio/wav': 'wav', 'audio/x-m4a': 'm4a' };
export function fileName(mime: string) { return `voice.${EXTENSIONS[mime] ?? 'ogg'}`; }

/** Exact request for one transcription. Never logs; the key only goes into the auth header. */
export function uploadSpec(credential: Credential, mime: string): UploadSpec {
  const { provider, key } = credential;
  if (!isProvider(provider)) throw new SafeError('provider', 'Unknown transcription service.');
  const model = validateModel(typeof credential.model === 'string' ? credential.model : '');
  switch (provider) {
    case 'elevenlabs': return { ...multipart('https://api.elevenlabs.io/v1/speech-to-text', { 'xi-api-key': key }, [
      ['model_id', model], ['webhook', 'false'], ['diarize', 'false'], ['use_multi_channel', 'false'], ['tag_audio_events', 'false'],
    ]), parse: textField };
    case 'openai': return { ...multipart('https://api.openai.com/v1/audio/transcriptions', bearer(key), [['model', model], ['response_format', 'json']]), parse: textField };
    case 'groq': return { ...multipart('https://api.groq.com/openai/v1/audio/transcriptions', bearer(key), [['model', model], ['response_format', 'json']]), parse: textField };
    case 'mistral': return { ...multipart('https://api.mistral.ai/v1/audio/transcriptions', bearer(key), [['model', model]]), parse: textField };
    case 'gemini': if (geminiTranscribeModel(model)) return {
      url: 'https://generativelanguage.googleapis.com/v1beta/interactions',
      headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
      // store:false: stateless call, the request is not kept for later retrieval.
      body: { kind: 'json', build: data => ({
        model, store: false,
        input: [{ type: 'audio', data, mime_type: mime === 'audio/opus' ? 'audio/ogg' : mime }],
        generation_config: { transcription_config: { language_codes: [], mode: { type: 'verbatim' } } },
      }) },
      parse: payload => {
        const steps = list(record(payload)?.steps).map(record).filter(step => step?.type === undefined || step.type === 'model_output');
        const text = steps.flatMap(step => list(step?.content).map(record)).filter(item => typeof item?.text === 'string' && (item.type === undefined || item.type === 'text')).map(item => item!.text as string).join('');
        if (!text.trim()) {
          const state = record(payload)?.status;
          throw new SafeError('response', typeof state === 'string' && /^[a-z_]{1,40}$/.test(state) ? `Gemini returned no transcript (${state}).` : 'Gemini returned no transcript.');
        }
        return text.trim();
      },
    };
    return {
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json' },
      body: { kind: 'json', build: data => ({
        contents: [{ role: 'user', parts: [{ text: GEMINI_PROMPT }, { inline_data: { mime_type: mime === 'audio/opus' ? 'audio/ogg' : mime, data } }] }],
        generationConfig: { temperature: 0 },
      }) },
      parse: payload => {
        const candidate = record(list(record(payload)?.candidates)[0]);
        const parts = list(record(candidate?.content)?.parts).map(record);
        const text = parts.filter(part => typeof part?.text === 'string' && part.thought !== true).map(part => part!.text as string).join('');
        if (!text.trim()) {
          const reason = record(record(payload)?.promptFeedback)?.blockReason ?? candidate?.finishReason;
          throw new SafeError('response', typeof reason === 'string' && /^[A-Z_]{1,40}$/.test(reason) ? `Gemini returned no transcript (${reason}).` : 'Gemini returned no transcript.');
        }
        return text.trim();
      },
    };
    case 'deepgram': return {
      url: `https://api.deepgram.com/v1/listen?model=${encodeURIComponent(model)}&smart_format=true&detect_language=true`,
      headers: { Authorization: `Token ${key}`, 'Content-Type': mime },
      body: { kind: 'binary' },
      parse: payload => {
        const channel = record(list(record(record(payload)?.results)?.channels)[0]);
        const text = record(list(channel?.alternatives)[0])?.transcript;
        if (typeof text !== 'string') throw new SafeError('response', 'No usable transcript in the Deepgram response.');
        return text;
      },
    };
  }
}
