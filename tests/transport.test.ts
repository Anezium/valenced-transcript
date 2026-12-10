import test from 'node:test';
import assert from 'node:assert/strict';
import { SafeError } from '../plugins/elevenlabs-transcription/js/core.js';
const ENDPOINT = 'https://api.elevenlabs.io/v1/speech-to-text';
import { XHRTransport, statusError } from '../plugins/elevenlabs-transcription/js/transport.js';
import type { Target } from '../plugins/elevenlabs-transcription/js/core.js';
// Faux transport explicite : aucune connexion et aucun audio réel.
const KEY = 'synthetic_key_fixture_000000';
const CRED = { provider: 'elevenlabs' as const, model: 'scribe_v2', key: KEY };
const audio = (uri: string) => ({ uri, bytes: new Uint8Array([1, 2, 3]).buffer, mime: 'audio/ogg' });
const target: Target = { channelId: '1', messageId: '2', attachmentId: '3', url: 'https://cdn.discordapp.com/attachments/1/3/a.ogg?ex=synthetic', mime: 'audio/ogg', size: 3, seconds: 1 };
interface Plan { status?: number; text?: string; bytes?: ArrayBuffer; mime?: string; finalURL?: string; length?: string; progress?: number; hold?: boolean; error?: boolean; timeout?: boolean }
class FakeXHR {
  method = ''; url = ''; body: unknown; headers: Record<string, string> = {}; readyState = 0; status = 200; responseURL = ''; response: unknown; responseText = ''; responseType = ''; timeout = 0; withCredentials = true; aborted = false;
  onload: (() => void) | null = null; onerror: (() => void) | null = null; onabort: (() => void) | null = null; ontimeout: (() => void) | null = null; onreadystatechange: (() => void) | null = null;
  onprogress: ((event: { loaded: number; lengthComputable: boolean; total: number }) => void) | null = null;
  constructor(readonly plan: Plan) {}
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; }
  getResponseHeader(name: string) { return name.toLowerCase() === 'content-type' ? this.plan.mime ?? 'audio/ogg' : name.toLowerCase() === 'content-length' ? this.plan.length ?? null : null; }
  abort() { this.aborted = true; this.onabort?.(); }
  send(body?: unknown) {
    this.body = body;
    if (this.plan.hold) return;
    queueMicrotask(() => {
      if (this.aborted) return;
      this.status = this.plan.status ?? 200; this.responseURL = this.plan.finalURL ?? this.url; this.readyState = 2;
      this.onreadystatechange?.(); if (this.aborted) return;
      if (this.plan.error) { this.onerror?.(); return; }
      if (this.plan.timeout) { this.ontimeout?.(); return; }
      if (this.plan.progress) this.onprogress?.({ loaded: this.plan.progress, lengthComputable: false, total: 0 });
      if (this.aborted) return;
      this.response = this.plan.bytes ?? new Uint8Array([1, 2, 3]).buffer;
      this.responseText = this.plan.text ?? '{"text":"FIXTURE SYNTHÉTIQUE"}';
      this.onload?.();
    });
  }
}
function setup(plans: Plan[]) {
  const requests: FakeXHR[] = []; const forms: Map<string, unknown>[] = [];
  const transport = new XHRTransport({
    xhr() { const plan = plans.shift(); assert(plan, 'Chaque requête doit avoir un scénario synthétique'); const xhr = new FakeXHR(plan); requests.push(xhr); return xhr as unknown as XMLHttpRequest; },
    form() { const fields = new Map<string, unknown>(); forms.push(fields); return { append(name, value) { fields.set(name, value); } }; },
  }, 1000);
  return { transport, requests, forms };
}
test('download GET uniquement CDN, pas de clé/token/cookie, arraybuffer et timeout', async () => {
  const f = setup([{}]); const result = await f.transport.download(target, new AbortController().signal);
  assert.equal(result.bytes.byteLength, 3); const req = f.requests[0]!;
  assert.equal(req.method, 'GET'); assert.equal(req.url, target.url); assert.deepEqual(req.headers, {}); assert.equal(req.withCredentials, false); assert.equal(req.responseType, 'arraybuffer'); assert.equal(req.timeout, 1000);
});
test('upload réel construit multipart RN, endpoint et options STT exacts', async () => {
  const f = setup([{}]); const result = await f.transport.upload(audio('file:///private/fixture'), CRED, new AbortController().signal);
  assert.equal(result, 'FIXTURE SYNTHÉTIQUE'); const req = f.requests[0]!;
  assert.equal(req.url, ENDPOINT); assert.equal(req.method, 'POST');
  assert.equal(req.headers['content-type'], undefined); assert.equal(req.withCredentials, false);
  assert.deepEqual(req.headers, { 'xi-api-key': KEY });
  const form = f.forms[0]!;
  assert.deepEqual(Object.fromEntries(form), { model_id: 'scribe_v2', webhook: 'false', diarize: 'false', use_multi_channel: 'false', tag_audio_events: 'false', file: { uri: 'file:///private/fixture', name: 'voice.ogg', type: 'audio/ogg' } });
  assert.equal(form.has('enable_logging'), false); assert.equal(form.has('cloud_storage_url'), false); assert.equal(form.has('source_url'), false);
});
test('401/403/402/413/422/429/500 sont des erreurs sûres, aucun retry', async () => {
  for (const status of [401, 403, 402, 413, 422, 429, 500]) {
    const f = setup([{ status, text: JSON.stringify({ detail: KEY }) }]);
    await assert.rejects(f.transport.upload(audio('file:///fixture'), CRED, new AbortController().signal), (e: unknown) => e instanceof SafeError && e.code === `http-${status}` && !e.message.includes(KEY));
    assert.equal(f.requests.length, 1);
  }
  assert.match(statusError(403, false).message, /Discord/);
});
test('Content-Length et progression excessive provoquent abort', async () => {
  for (const plan of [{ length: '99' }, { progress: 99 }, { length: 'invalid' }]) {
    const f = setup([plan]); await assert.rejects(f.transport.download(target, new AbortController().signal), { code: 'size' }); assert.equal(f.requests[0]!.aborted, true);
  }
});
test('contrôle final limite même sans header/progression', async () => {
  const f = setup([{ bytes: new Uint8Array(10).buffer }]); await assert.rejects(f.transport.download(target, new AbortController().signal), { code: 'size' });
});
test('URL initiale étrangère rejetée avant création XHR', async () => {
  const f = setup([]); assert.throws(() => f.transport.download({ ...target, url: 'https://evil.invalid/a' }, new AbortController().signal), SafeError); assert.equal(f.requests.length, 0);
});
test('redirections détectées et résultat refusé (pas preuve blocage natif préalable)', async () => {
  const f = setup([{ finalURL: 'https://evil.invalid/a' }]); await assert.rejects(f.transport.download(target, new AbortController().signal), { code: 'redirect' });
  const g = setup([{ finalURL: 'https://api.elevenlabs.io/other' }]); await assert.rejects(g.transport.upload(audio('file:///fixture'), CRED, new AbortController().signal), { code: 'redirect' });
});
test('réponses JSON invalides, vides ou trop longues refusées', async () => {
  for (const text of ['not json', '{}', '{"text":""}', '{"text":123}', JSON.stringify({ text: 'x'.repeat(100001) })]) {
    const f = setup([{ text }]); await assert.rejects(f.transport.upload(audio('file:///fixture'), CRED, new AbortController().signal), SafeError);
  }
});
test('erreur réseau et timeout : pas de retry, handlers détachés', async () => {
  for (const plan of [{ error: true }, { timeout: true }]) {
    const f = setup([plan]); await assert.rejects(f.transport.upload(audio('file:///fixture'), CRED, new AbortController().signal), SafeError);
    assert.equal(f.requests.length, 1); assert.equal(f.requests[0]!.onload, null); assert.equal(f.requests[0]!.onprogress, null);
  }
});
test('annulation avant requête et pendant transfert', async () => {
  const c = new AbortController(); c.abort(); const f = setup([]);
  await assert.rejects(f.transport.upload(audio('file:///fixture'), CRED, c.signal), { code: 'cancelled' }); assert.equal(f.requests.length, 0);
  const d = new AbortController(); const g = setup([{ hold: true }]);
  const pending = g.transport.download(target, d.signal); d.abort();
  await assert.rejects(pending, { code: 'cancelled' }); assert.equal(g.requests[0]!.aborted, true); assert.equal(g.requests[0]!.onabort, null);
});
// Multi-provider requests: exact URL, auth header and body shape per service. Synthetic fixtures only.
test('each provider gets its exact endpoint, auth header and body; no Content-Type for multipart', async () => {
  const cases = [
    { provider: 'openai', model: 'gpt-4o-transcribe', url: 'https://api.openai.com/v1/audio/transcriptions', headers: { authorization: `Bearer ${KEY}` }, fields: { model: 'gpt-4o-transcribe', response_format: 'json' } },
    { provider: 'groq', model: 'whisper-large-v3-turbo', url: 'https://api.groq.com/openai/v1/audio/transcriptions', headers: { authorization: `Bearer ${KEY}` }, fields: { model: 'whisper-large-v3-turbo', response_format: 'json' } },
    { provider: 'mistral', model: 'voxtral-mini-latest', url: 'https://api.mistral.ai/v1/audio/transcriptions', headers: { authorization: `Bearer ${KEY}` }, fields: { model: 'voxtral-mini-latest' } },
    { provider: 'elevenlabs', model: 'scribe_v1', url: ENDPOINT, headers: { 'xi-api-key': KEY }, fields: { model_id: 'scribe_v1', webhook: 'false', diarize: 'false', use_multi_channel: 'false', tag_audio_events: 'false' } },
  ] as const;
  for (const c of cases) {
    const f = setup([{}]);
    assert.equal(await f.transport.upload(audio('file:///private/fixture'), { provider: c.provider, model: c.model, key: KEY }, new AbortController().signal), 'FIXTURE SYNTHÉTIQUE');
    const req = f.requests[0]!; assert.equal(req.url, c.url); assert.deepEqual(req.headers, c.headers);
    assert.deepEqual(Object.fromEntries(f.forms[0]!), { ...c.fields, file: { uri: 'file:///private/fixture', name: 'voice.ogg', type: 'audio/ogg' } });
  }
});
test('gemini: inline base64 audio in JSON, key in x-goog-api-key, text joined from parts', async () => {
  const f = setup([{ text: JSON.stringify({ candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: 'Bonjour ' }, { text: 'à tous' }] } }] }) }]);
  const text = await f.transport.upload(audio('file:///private/fixture'), { provider: 'gemini', model: 'gemini-flash-latest', key: KEY }, new AbortController().signal);
  assert.equal(text, 'Bonjour à tous');
  const req = f.requests[0]!;
  assert.equal(req.url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent');
  assert.deepEqual(req.headers, { 'x-goog-api-key': KEY, 'content-type': 'application/json' });
  const body = JSON.parse(req.body as string); const parts = body.contents[0].parts;
  assert.equal(parts[1].inline_data.mime_type, 'audio/ogg'); assert.equal(parts[1].inline_data.data, 'AQID'); assert.match(parts[0].text, /verbatim/);
  assert.equal(f.forms.length, 0); assert.equal(req.url.includes(KEY), false);
  const blocked = setup([{ text: JSON.stringify({ promptFeedback: { blockReason: 'SAFETY' } }) }]);
  await assert.rejects(blocked.transport.upload(audio('file:///f'), { provider: 'gemini', model: 'gemini-flash-latest', key: KEY }, new AbortController().signal), (e: unknown) => e instanceof SafeError && /SAFETY/.test(e.message));
});
test('deepgram: raw audio body with its MIME type and Token auth; transcript from the first alternative', async () => {
  const f = setup([{ text: JSON.stringify({ results: { channels: [{ alternatives: [{ transcript: 'hello there' }] }] } }) }]);
  assert.equal(await f.transport.upload(audio('file:///private/fixture'), { provider: 'deepgram', model: 'nova-3', key: KEY }, new AbortController().signal), 'hello there');
  const req = f.requests[0]!;
  assert.equal(req.url, 'https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&detect_language=true');
  assert.deepEqual(req.headers, { authorization: `Token ${KEY}`, 'content-type': 'audio/ogg' });
  assert(req.body instanceof ArrayBuffer); assert.equal(f.forms.length, 0);
});
test('invalid model IDs and unknown providers are refused before any request', async () => {
  for (const credential of [{ provider: 'openai', model: '../v1/files', key: KEY }, { provider: 'openai', model: '', key: KEY }, { provider: 'evil', model: 'x', key: KEY }]) {
    const f = setup([]); await assert.rejects(f.transport.upload(audio('file:///f'), credential as never, new AbortController().signal), SafeError); assert.equal(f.requests.length, 0);
  }
});
test('model list: filtered per provider, read-only GET, redirect refused, no list for ElevenLabs', async () => {
  const f = setup([{ text: JSON.stringify({ data: [{ id: 'gpt-4o-transcribe' }, { id: 'gpt-5' }, { id: 'whisper-1' }, { id: 'gpt-4o-transcribe-diarize' }, { id: 'gpt-realtime-transcribe' }] }) }]);
  assert.deepEqual((await f.transport.models('openai', KEY, new AbortController().signal)).map(m => m.id), ['gpt-4o-transcribe', 'whisper-1']);
  assert.equal(f.requests[0]!.method, 'GET'); assert.equal(f.requests[0]!.url, 'https://api.openai.com/v1/models'); assert.equal(f.requests[0]!.body, undefined);
  const g = setup([{ text: JSON.stringify({ models: [
    { name: 'models/gemini-3-flash-preview', displayName: 'Gemini 3 Flash Preview', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
  ] }) }]);
  assert.deepEqual((await g.transport.models('gemini', KEY, new AbortController().signal)).map(m => m.id), ['gemini-3-flash-preview']);
  assert.deepEqual(g.requests[0]!.headers, { 'x-goog-api-key': KEY });
  const r = setup([{ finalURL: 'https://evil.invalid/models' }]); await assert.rejects(r.transport.models('groq', KEY, new AbortController().signal), { code: 'redirect' });
  const e = setup([]); await assert.rejects(e.transport.models('elevenlabs', KEY, new AbortController().signal), { code: 'catalog' }); assert.equal(e.requests.length, 0);
  const empty = setup([{ text: JSON.stringify({ data: [{ id: 'gpt-5' }] }) }]); await assert.rejects(empty.transport.models('openai', KEY, new AbortController().signal), { code: 'catalog' });
});
test('provider-named HTTP errors never echo the key', async () => {
  const f = setup([{ status: 401, text: JSON.stringify({ error: KEY }) }]);
  await assert.rejects(f.transport.upload(audio('file:///f'), { provider: 'gemini', model: 'gemini-flash-latest', key: KEY }, new AbortController().signal), (e: unknown) => e instanceof SafeError && /Gemini key rejected/.test(e.message) && !e.message.includes(KEY));
});
test('gemini transcribe models: Interactions API, inline audio, store:false, verbatim; text from model_output steps', async () => {
  const f = setup([{ text: JSON.stringify({ id: 'i1', status: 'completed', steps: [{ type: 'model_output', content: [{ type: 'text', text: 'Salut, ça va ?' }] }] }) }]);
  assert.equal(await f.transport.upload(audio('file:///private/fixture'), { provider: 'gemini', model: 'gemini-transcribe-1', key: KEY }, new AbortController().signal), 'Salut, ça va ?');
  const req = f.requests[0]!;
  assert.equal(req.url, 'https://generativelanguage.googleapis.com/v1beta/interactions');
  assert.deepEqual(req.headers, { 'x-goog-api-key': KEY, 'content-type': 'application/json' });
  assert.deepEqual(JSON.parse(req.body as string), { model: 'gemini-transcribe-1', store: false, input: [{ type: 'audio', data: 'AQID', mime_type: 'audio/ogg' }], generation_config: { transcription_config: { language_codes: [], mode: { type: 'verbatim' } } } });
  const empty = setup([{ text: JSON.stringify({ status: 'failed', steps: [] }) }]);
  await assert.rejects(empty.transport.upload(audio('file:///f'), { provider: 'gemini', model: 'gemini-3.5-transcribe', key: KEY }, new AbortController().signal), (e: unknown) => e instanceof SafeError && /failed/.test(e.message));
  // the model list keeps dedicated transcription models even without generateContent, never the live ones
  const g = setup([{ text: JSON.stringify({ models: [{ name: 'models/gemini-transcribe-1', supportedGenerationMethods: [] }, { name: 'models/gemini-transcribe-live-1', supportedGenerationMethods: [] }] }) }]);
  assert.deepEqual((await g.transport.models('gemini', KEY, new AbortController().signal)).map(m => m.id), ['gemini-transcribe-1']);
});
