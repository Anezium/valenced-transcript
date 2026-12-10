import { MAX_BYTES, SafeError, bytesToBase64, throwIfAborted, validateAudioURL } from './core.js';
import type { Audio, Download, Target, Transport } from './core.js';
import { PROVIDERS, catalogHeaders, fileName, parseCatalog, uploadSpec } from './providers.js';
import type { Credential, ModelInfo, ProviderId } from './providers.js';
export interface Multipart { append(name: string, value: unknown): void }
export interface Wire { xhr(): XMLHttpRequest; form(): Multipart }
type Kind = 'download' | 'upload' | 'catalog';
export function statusError(status: number, upload: boolean, service = 'Transcription service'): SafeError {
  const messages: Record<number, string> = {
    400: `Request rejected by ${service} (400): check the model and the audio format.`,
    401: `${service} key rejected (401). Delete it and enter a valid key.`,
    403: upload ? `${service} access denied (403): check the key permissions and your plan.` : 'Discord file inaccessible (403). Reopen the voice message to refresh its URL.',
    402: `Insufficient ${service} credit (402). No automatic retry.`,
    404: upload ? `${service}: model or endpoint not found (404). Pick another model.` : 'The Discord file is no longer available (404).',
    413: 'File too large for the service (413).',
    422: `Audio or parameters rejected by ${service} (422).`,
    429: 'Rate limit or quota reached (429). Wait before trying again manually.',
  };
  return new SafeError(`http-${status}`, messages[status] ?? `${upload ? `${service} request` : 'Download'} failed (HTTP ${Number.isFinite(status) ? status : 0}). No automatic retry.`);
}
export class XHRTransport implements Transport {
  constructor(private readonly wire: Wire, private readonly timeoutMs = 90000) {}
  download(target: Target, signal: AbortSignal): Promise<Download> {
    validateAudioURL(target.url, target.channelId, target.attachmentId);
    return this.request('GET', target.url, signal, undefined, {}, Math.min(target.size, MAX_BYTES), 'download').then(xhr => {
      const finalURL = validateAudioURL(xhr.responseURL, target.channelId, target.attachmentId);
      const bytes = xhr.response;
      if (!(bytes instanceof ArrayBuffer) || bytes.byteLength > MAX_BYTES) throw new SafeError('binary', 'The runtime did not return valid binary audio.');
      return { bytes, finalURL, mime: xhr.getResponseHeader('Content-Type') ?? '' };
    });
  }
  async upload(audio: Audio, credential: Credential, signal: AbortSignal): Promise<string> {
    throwIfAborted(signal);
    if (!audio.uri.startsWith('file://') || credential.key.length < 16) throw new SafeError('upload', 'File or key not available.');
    const spec = uploadSpec(credential, audio.mime);
    const service = PROVIDERS[credential.provider].name;
    let body: unknown;
    if (spec.body.kind === 'multipart') {
      const form = this.wire.form();
      for (const [name, value] of spec.body.fields) form.append(name, value);
      form.append('file', { uri: audio.uri, name: fileName(audio.mime), type: audio.mime });
      body = form;
    } else if (spec.body.kind === 'json') body = JSON.stringify(spec.body.build(bytesToBase64(audio.bytes)));
    else body = audio.bytes;
    const xhr = await this.request('POST', spec.url, signal, body, spec.headers, 512 * 1024, 'upload', service);
    if (xhr.responseURL !== spec.url) throw new SafeError('redirect', `${service} response was redirected or its origin cannot be verified.`);
    let payload: unknown;
    try { payload = JSON.parse(xhr.responseText); }
    catch { throw new SafeError('json', `Unreadable ${service} response. No automatic retry.`); }
    const text = spec.parse(payload);
    if (typeof text !== 'string' || !text.trim() || text.length > 100000) throw new SafeError('response', `No usable transcript in the ${service} response.`);
    return text;
  }
  /** Lists the transcription models the key can use. Read-only; nothing is uploaded. */
  async models(provider: ProviderId, key: string, signal: AbortSignal): Promise<ModelInfo[]> {
    throwIfAborted(signal);
    const catalog = PROVIDERS[provider].catalog; const service = PROVIDERS[provider].name;
    if (!catalog) throw new SafeError('catalog', `${service} has no model list: enter a custom model ID instead.`);
    if (key.length < 16) throw new SafeError('key', `Add a ${service} key first.`);
    const xhr = await this.request('GET', catalog.url, signal, undefined, catalogHeaders(provider, key), 1024 * 1024, 'catalog', service);
    if (xhr.responseURL !== catalog.url) throw new SafeError('redirect', `${service} response was redirected or its origin cannot be verified.`);
    let payload: unknown;
    try { payload = JSON.parse(xhr.responseText); }
    catch { throw new SafeError('json', `Unreadable ${service} model list.`); }
    return parseCatalog(provider, payload);
  }
  private request(method: 'GET' | 'POST', url: string, signal: AbortSignal, body: unknown, headers: Record<string, string>, limit: number, kind: Kind, service?: string): Promise<XMLHttpRequest> {
    const remote = kind !== 'download';
    return new Promise((resolve, reject) => {
      try { throwIfAborted(signal); } catch (e) { reject(e); return; }
      const xhr = this.wire.xhr(); let finished = false; let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: SafeError) => {
        if (finished) return;
        finished = true; if (timer) clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        xhr.onload = xhr.onerror = xhr.onabort = xhr.ontimeout = xhr.onprogress = xhr.onreadystatechange = null;
        if (error) reject(error); else resolve(xhr);
      };
      const fail = (error: SafeError) => { finish(error); try { xhr.abort(); } catch { /* nothing to log */ } };
      const abort = () => fail(new SafeError('cancelled', 'Operation cancelled. An upload that has already started may be billed.'));
      signal.addEventListener('abort', abort, { once: true });
      xhr.onload = () => {
        if (xhr.status < 200 || xhr.status >= 300) { finish(statusError(xhr.status, kind === 'upload', service)); return; }
        if (!remote && (!(xhr.response instanceof ArrayBuffer) || xhr.response.byteLength > limit)) { finish(new SafeError('size', 'The actual audio size exceeds the announced limit.')); return; }
        if (remote && (typeof xhr.responseText !== 'string' || xhr.responseText.length > limit)) { finish(new SafeError('response', `${service} response too large.`)); return; }
        finish();
      };
      xhr.onerror = () => finish(new SafeError('network', 'Network error. No automatic retry; an upload that has started may be billed.'));
      xhr.onabort = () => finish(new SafeError('cancelled', 'Operation cancelled. An upload that has started may be billed.'));
      xhr.ontimeout = () => fail(new SafeError('timeout', 'Timed out. No automatic retry; an upload that has started may be billed.'));
      xhr.onprogress = event => { if (event.loaded > limit || (event.lengthComputable && event.total > limit)) fail(new SafeError('size', 'Transfer interrupted: size above the limit.')); };
      xhr.onreadystatechange = () => {
        if (xhr.readyState !== 2) return;
        const declared = xhr.getResponseHeader('Content-Length');
        if (declared && (!/^\d+$/.test(declared) || Number(declared) > limit)) { fail(new SafeError('size', 'Transfer interrupted: announced size is excessive.')); return; }
        if (xhr.responseURL) {
          try {
            if (remote) { if (xhr.responseURL !== url) throw new Error(); }
            else validateAudioURL(xhr.responseURL);
          } catch { fail(new SafeError('redirect', 'Redirect destination not allowed.')); }
        }
      };
      try {
        xhr.open(method, url, true);
        xhr.withCredentials = false;
        xhr.timeout = this.timeoutMs;
        if (!remote) xhr.responseType = 'arraybuffer';
        // Multipart: the RN runtime builds the boundary, so no manual Content-Type is ever set for it.
        for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
        timer = setTimeout(() => fail(new SafeError('timeout', 'Timed out. An upload that has started may be billed.')), this.timeoutMs);
        throwIfAborted(signal);
        xhr.send(body as XMLHttpRequestBodyInit | undefined);
      } catch { fail(new SafeError('network', 'The network runtime could not start the transfer.')); }
    });
  }
}
