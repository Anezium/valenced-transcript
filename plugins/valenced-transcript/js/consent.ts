// Accords manuels persistants (traitement externe/coût, publication de ses propres vocaux) et
// écrivain unique du document JSON du plugin. Pur : aucun import Discord/React ; le compte est injecté.
// Le JSON ne contient jamais de clé, d’audio, de texte ni d’URL : seulement des booléens et un identifiant de compte.
import { SafeError } from './core.js';
import { DEFAULT_PROVIDER, PROVIDERS, PROVIDER_IDS, isProvider, validModelId } from './providers.js';
import type { ProviderId } from './providers.js';

/** Selected service and the model picked for each service. No key ever lives here. */
/** Consents a provider had when the user switched away from it, restored when they switch back. */
export interface ProviderProfile { external: boolean; publish: boolean; incoming: boolean; ownReplies: boolean; accountId: string }
export interface SetupRecord { provider: ProviderId; models: Partial<Record<ProviderId, string>>; profiles: Partial<Record<ProviderId, ProviderProfile>> }
export const DEFAULT_SETUP: SetupRecord = { provider: DEFAULT_PROVIDER, models: {}, profiles: {} };
function normalizeProfile(value: unknown): ProviderProfile | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const x = value as Record<string, unknown>;
  const accountId = typeof x.accountId === 'string' && /^\d{1,22}$/.test(x.accountId) ? x.accountId : '';
  if (!accountId) return undefined;
  const external = x.external === true;
  return { external, publish: external && x.publish === true, incoming: x.incoming === true, ownReplies: x.ownReplies === true, accountId };
}
export function normalizeSetup(value: unknown): SetupRecord {
  const x = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
  const raw = x.models !== null && typeof x.models === 'object' ? x.models as Record<string, unknown> : {};
  const models: Partial<Record<ProviderId, string>> = {};
  for (const id of PROVIDER_IDS) { const model = raw[id]; if (validModelId(model)) models[id] = model; }
  const rawProfiles = x.profiles !== null && typeof x.profiles === 'object' ? x.profiles as Record<string, unknown> : {};
  const profiles: Partial<Record<ProviderId, ProviderProfile>> = {};
  for (const id of PROVIDER_IDS) { const profile = normalizeProfile(rawProfiles[id]); if (profile) profiles[id] = profile; }
  return { provider: isProvider(x.provider) ? x.provider : DEFAULT_PROVIDER, models, profiles };
}
export function selectedModel(setup: SetupRecord, provider: ProviderId = setup.provider): string {
  return setup.models[provider] ?? PROVIDERS[provider].defaultModel;
}

export interface ManualConsentRecord { external: boolean; publish: boolean; accountId: string }
export const DEFAULT_MANUAL: ManualConsentRecord = { external: false, publish: false, accountId: '' };
export type ManualKind = 'external' | 'publish';
export interface ManualMode { external: boolean; publish: boolean }
type Doc<A> = A & { manual?: unknown; setup?: unknown };
interface RawStorage<A> { get(): Promise<Doc<A>>; set(value: A & { manual: ManualConsentRecord; setup: SetupRecord }, replace: true): Promise<void> }
const validId = (x: unknown): x is string => typeof x === 'string' && /^\d{1,22}$/.test(x);
export function normalizeManual(value: unknown): ManualConsentRecord {
  const x = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
  return { external: x.external === true, publish: x.publish === true, accountId: validId(x.accountId) ? x.accountId : '' };
}

/**
 * Sérialise toutes les écritures du document. ClientAutomation conserve son contrat (remplacement du
 * document entier) via la façade `automation` ; cette façade réinjecte l’accord manuel courant pour
 * qu’un remplacement n’efface jamais l’autre famille d’accords. Aucune permission automatique n’est
 * dérivée en accord manuel, ni l’inverse.
 */
export class PreferenceStore<A extends object> {
  private tail: Promise<unknown> = Promise.resolve();
  private writes = 0;
  private auto?: A;
  private manual: ManualConsentRecord = { ...DEFAULT_MANUAL };
  private setup: SetupRecord = { ...DEFAULT_SETUP, models: {}, profiles: {} };
  constructor(private readonly raw: RawStorage<A>, private readonly defaults: A) {}
  private split(doc: Doc<A> | undefined) {
    const record = { ...(doc ?? {}) } as unknown as Record<string, unknown>;
    const manual = record.manual; delete record.manual;
    const setup = record.setup; delete record.setup;
    // Les champs automatiques inconnus reprennent leurs valeurs par défaut (toutes fermées) ; jamais inventés « actifs ».
    const auto = { ...this.defaults, ...(record as unknown as Partial<A>) } as A;
    return { auto, manual: normalizeManual(manual), setup: normalizeSetup(setup) };
  }
  private async read() {
    const writes = this.writes;
    const doc = await this.raw.get();
    const parts = this.split(doc);
    // Une lecture ancienne ne doit pas régresser un état déjà écrit depuis.
    if (writes === this.writes) { this.auto = parts.auto; this.manual = parts.manual; this.setup = parts.setup; }
    return { doc, ...parts };
  }
  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const next = this.tail.then(op);
    this.tail = next.catch(() => {});
    return next;
  }
  readonly automation = {
    get: (): Promise<A> => this.read().then(parts => parts.doc as A),
    set: (value: A, replace: true): Promise<void> => this.enqueue(async () => {
      if (replace !== true) throw new SafeError('preferences', 'Partial writes are not supported.');
      await this.raw.set({ ...value, manual: this.manual, setup: this.setup }, true);
      ++this.writes; this.auto = value;
    }),
  };
  load(): Promise<ManualConsentRecord> { return this.read().then(parts => parts.manual); }
  writeManual(manual: ManualConsentRecord): Promise<void> {
    return this.enqueue(async () => {
      await this.raw.set({ ...(this.auto ?? this.defaults), manual: { ...manual }, setup: this.setup }, true);
      ++this.writes; this.manual = { ...manual };
    });
  }
  loadSetup(): Promise<SetupRecord> { return this.read().then(parts => parts.setup); }
  currentSetup(): SetupRecord { return { provider: this.setup.provider, models: { ...this.setup.models }, profiles: { ...this.setup.profiles } }; }
  writeSetup(setup: SetupRecord): Promise<void> {
    const next = normalizeSetup(setup);
    return this.enqueue(async () => {
      await this.raw.set({ ...(this.auto ?? this.defaults), manual: this.manual, setup: next }, true);
      ++this.writes; this.setup = next;
    });
  }
}

export interface ManualStore { load(): Promise<ManualConsentRecord>; writeManual(record: ManualConsentRecord): Promise<void> }
/**
 * État effectif des accords manuels : lié au compte courant, fermé par défaut, retraits immédiats en
 * mémoire, accords exposés seulement après écriture réussie de la révision courante.
 */
export class ManualConsent {
  private record: ManualConsentRecord = { ...DEFAULT_MANUAL };
  private loaded = false;
  private revision = 0;
  private stopped = false;
  /** Dernier problème de persistance, affiché tel quel par l’UI ; vide sinon. */
  problem = '';
  constructor(private readonly store: ManualStore, private readonly account: () => string, private readonly changed: () => void) {}
  mode(): ManualMode {
    const id = this.account();
    const bound = !this.stopped && this.loaded && !!id && this.record.accountId === id;
    return { external: bound && this.record.external, publish: bound && this.record.external && this.record.publish };
  }
  async load(): Promise<void> {
    const revision = this.revision;
    try {
      const record = await this.store.load();
      if (revision === this.revision && !this.stopped) { this.record = record; this.loaded = true; this.problem = ''; }
    } catch {
      if (revision === this.revision && !this.stopped) {
        this.record = { ...DEFAULT_MANUAL }; this.loaded = false;
        this.problem = 'Manual consents could not be read: no manual upload until a new explicit consent is saved.';
      }
    } finally { this.changed(); }
  }
  set(kind: ManualKind, value: boolean): Promise<void> {
    if (this.stopped) return Promise.reject(new SafeError('stopped', 'Plugin stopped.'));
    const id = this.account();
    if (!id) return Promise.reject(new SafeError('account', 'Unknown active account: manual consent is not possible.'));
    const current = this.mode(); const grant = value === true;
    const next: ManualConsentRecord = {
      external: kind === 'external' ? grant : current.external,
      publish: kind === 'publish' ? grant : current.publish,
      accountId: id,
    };
    if (!next.external) next.publish = false;
    const revision = ++this.revision;
    // Retraits effectifs avant l’écriture ; accords seulement après succès de la révision courante.
    this.record = { external: current.external && next.external, publish: current.publish && next.publish, accountId: id };
    this.loaded = true; this.problem = ''; this.changed();
    return this.store.writeManual(next).then(() => {
      if (revision === this.revision && !this.stopped && this.account() === id) this.record = next;
      this.changed();
    }, () => {
      const message = grant
        ? 'Consent not saved: nothing is authorized. Try again.'
        : 'Withdrawal effective for this session only: the disk may keep the old consent after a restart. Retry the withdrawal before closing the app.';
      if (revision === this.revision) this.problem = message;
      this.changed();
      throw new SafeError('preferences', message);
    });
  }
  stop() { this.stopped = true; ++this.revision; this.record = { ...DEFAULT_MANUAL }; this.loaded = false; }
}
