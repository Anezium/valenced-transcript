import Page from '@valenced/components/Page';
import { getAssetIdByName } from '@valenced/assets';
import { Design } from '@valenced/discord/design';
import { ActionSheetActionCreators } from '@valenced/discord/actions';
import { Stores } from '@valenced/discord/flux';
import { FileModule, ClientInfoModule } from '@valenced/discord/native';
import { Clipboard } from '@valenced/externals/react-native-clipboard';
import { getModules } from '@valenced/modules/finders';
import { withName } from '@valenced/modules/finders/filters';
import { instead } from '@valenced/patcher';
import { lookupGeneratedIconComponent } from '@valenced/utils/discord';
import { cloneElement, isValidElement, useEffect, useState } from 'react';
import { AppState, ScrollView, TextInput } from 'react-native';
import type { FC, ReactElement, ReactNode } from 'react';
import { CACHE_DIR, SafeError, Transcriber, bytesToBase64, compatibleClient, extractTarget, safeMessage } from './core.js';
import type { Files, Phase, Target } from './core.js';
import { XHRTransport } from './transport.js';
import type { ElementLike } from './tree.js';
import { KeyState } from './key-state.js';
import { savedProviders, vaultFor } from './vault.js';
import { PROVIDERS, PROVIDER_IDS, mergeModels, modelLabel, validateModel } from './providers.js';
import type { Credential, ModelInfo, ProviderId } from './providers.js';
import { ClientAutomation, DEFAULT_AUTO } from './client.js';
import type { AutoPreferences } from './client.js';
import type { AutoMode } from './automation.js';
import { DEFAULT_MANUAL, DEFAULT_SETUP, ManualConsent, PreferenceStore, selectedModel } from './consent.js';
import type { ManualConsentRecord, ManualKind, SetupRecord } from './consent.js';
import { REFUSAL_MESSAGES, flattenChildren, planInsertion } from './menu.js';

const SHEET_KEY = 'anezium-valenced-transcript';
const SETTINGS_SHEET_KEY = 'anezium-stt-settings';
const ACTION_LABEL = 'Transcribe voice message';
const PLUGIN_VERSION = '0.3.5';
// Nom d’asset que le host Valenced d3e17fe utilise lui-même (HermesVersionSetting). Sa présence dans le
// client 352.6 installé reste à vérifier sur appareil : résolution via API host, refus fermé sinon.
const ICON_ASSET = 'TranscriptOutlineIcon';
// Un reload rapide ne doit pas purger le fichier d’un ancien upload encore en arrêt.
let previousStop: Promise<void> = Promise.resolve();
// Champ secret : TextInput React Native conservé pour ses propriétés anti-autofill/anti-suggestion
// évidentes ; Design.TextInput n’expose pas ces propriétés dans les types vendor. Couleurs fixes (thème sombre).
const secretInputStyle = { color: '#f3f4f7', backgroundColor: '#30333e', padding: 12, borderRadius: 8, minHeight: 48 } as const;
type IconComponent = NonNullable<ReturnType<typeof lookupGeneratedIconComponent>>;
type ResolvedIcon = { IconComponent: IconComponent } | { source: number };
type Document = AutoPreferences & { manual: ManualConsentRecord; setup: SetupRecord };
interface Storage { get(): Promise<Document>; set(value: Document, replace: true): Promise<void> }
interface Diagnostics {
  compatible: boolean; ready: boolean; candidates: number; menu: boolean; problem: string; keySet: boolean; last: string;
  autoReady: boolean; incoming: boolean; ownReplies: boolean; autoProblem: string;
  placement: string; manualExternal: boolean; manualPublish: boolean;
  autoStatus: string; uiError: string; uiErrorAt: '' | 'key' | 'manual' | 'auto' | 'service'; openAuto: boolean; openStatus: boolean; openPrivacy: boolean;
  provider: ProviderId; model: string; saved: ProviderId[]; catalog: '' | 'loading' | 'done'; catalogError: string;
  /** Provider whose key was refused (HTTP 401) since it was saved. */
  rejected: ProviderId | '';
}
function currentAccount(): string {
  try {
    const store = (Stores as unknown as Record<string, { getId?: () => unknown } | undefined>)['AuthenticationStore'];
    const id = store?.getId?.();
    return typeof id === 'string' && /^\d{1,22}$/.test(id) ? id : '';
  } catch { return ''; }
}
class Runtime {
  alive = true;
  vaults = new Map<ProviderId, KeyState>(PROVIDER_IDS.map(id => [id, new KeyState(vaultFor(id), () => this.keyChanged(id))]));
  /** Key state of the selected service. Other services' keys are never loaded into memory. */
  get keys() { return this.vaults.get(this.diagnostics.provider)!; }
  get key() { return this.keys.key; }
  catalogs = new Map<ProviderId, ModelInfo[]>();
  private catalogJob?: AbortController;
  transport: XHRTransport;
  listeners = new Set<() => void>();
  diagnostics: Diagnostics = {
    compatible: false, ready: false, candidates: 0, menu: false, problem: '', keySet: false, last: 'No transfer yet',
    autoReady: false, incoming: false, ownReplies: false, autoProblem: '',
    placement: 'No voice message menu opened yet.', manualExternal: false, manualPublish: false,
    autoStatus: '', uiError: '', uiErrorAt: '', openAuto: false, openStatus: false, openPrivacy: false,
    provider: DEFAULT_SETUP.provider, model: selectedModel(DEFAULT_SETUP), saved: [], catalog: '', catalogError: '', rejected: '',
  };
  auto?: ClientAutomation;
  engine: Transcriber;
  store: PreferenceStore<AutoPreferences>;
  consent: ManualConsent;
  icon?: ResolvedIcon;
  constructor(storage: Storage) {
    this.store = new PreferenceStore<AutoPreferences>(storage, DEFAULT_AUTO);
    this.consent = new ManualConsent(this.store, currentAccount, () => {
      const mode = this.consent.mode();
      if ((this.diagnostics.manualExternal && !mode.external) || (this.diagnostics.manualPublish && !mode.publish)) {
        this.auto?.invalidate(); this.engine.cancelAll(); this.engine.clearResults();
      }
      this.update({ manualExternal: mode.external, manualPublish: mode.publish });
    });
    const files: Files = {
      prepare: async () => {
        await previousStop;
        // Crée le dossier privé si absent, puis purge AUSSI après redémarrage/crash.
        await FileModule.writeFile('cache', `${CACHE_DIR}/init.txt`, '', 'utf8');
        const cleared = await FileModule.clearFolder('cache', CACHE_DIR);
        if (cleared !== true) throw new SafeError('cache', 'Unable to clear the cache. No transfer allowed.');
      },
      write: async (name, bytes) => {
        const path = await FileModule.writeFile('cache', `${CACHE_DIR}/${name}`, bytesToBase64(bytes), 'base64');
        if (typeof path !== 'string' || !path.startsWith('/')) throw new SafeError('file', 'Unsupported cache path.');
        return `file://${path}`;
      },
      remove: async name => {
        const relative = `${CACHE_DIR}/${name}`;
        const path = `${FileModule.getConstants().CacheDirPath}/${relative}`;
        if (await FileModule.fileExists(path)) {
          await FileModule.removeFile('cache', relative);
          if (await FileModule.fileExists(path)) throw new SafeError('cleanup', 'Unable to delete the cache.');
        }
      },
    };
    this.transport = new XHRTransport({ xhr: () => new XMLHttpRequest(), form: () => new FormData() as never });
    this.engine = new Transcriber(this.transport, files);
  }
  private keyChanged(id: ProviderId) {
    const key = this.vaults.get(id)?.key ?? '';
    const saved = key ? [...new Set([...this.diagnostics.saved, id])] : this.diagnostics.saved;
    this.update({ saved, ...(id === this.diagnostics.provider ? { keySet: !!key } : {}) });
  }
  get service() { return PROVIDERS[this.diagnostics.provider]; }
  serviceName() { return this.service.name; }
  credential(): Credential | undefined {
    const key = this.key;
    return key ? { provider: this.diagnostics.provider, model: this.diagnostics.model, key } : undefined;
  }
  models(): ModelInfo[] { return mergeModels(this.diagnostics.provider, this.catalogs.get(this.diagnostics.provider) ?? []); }
  modelName() { return modelLabel(this.diagnostics.provider, this.diagnostics.model, this.catalogs.get(this.diagnostics.provider)); }
  applySetup(setup: SetupRecord) { this.update({ provider: setup.provider, model: selectedModel(setup), keySet: !!this.vaults.get(setup.provider)?.key }); }
  async refreshSaved() {
    try { const saved = await savedProviders(); if (this.alive) this.update({ saved }); } catch { /* status only: the picker shows "Unknown" */ }
  }
  /**
   * Switching service withdraws every sending consent: they were given for the previous company.
   * What the old provider had is kept in its profile and given back when the user returns to it,
   * for the same account and only when its key is still there.
   */
  async selectProvider(id: ProviderId) {
    if (!this.alive || id === this.diagnostics.provider) return;
    this.catalogJob?.abort(); this.update({ catalog: '', catalogError: '' });
    this.auto?.invalidate(); this.engine.cancelAll(); this.engine.clearResults();
    const previous = this.keys; const old = this.diagnostics.provider; const account = currentAccount();
    const mode = this.consent.mode();
    const setup = this.store.currentSetup(); setup.provider = id;
    if (account) setup.profiles = { ...setup.profiles, [old]: { external: mode.external, publish: mode.publish, incoming: this.diagnostics.incoming, ownReplies: this.diagnostics.ownReplies, accountId: account } };
    const restore = setup.profiles[id];
    previous.suspend();
    this.applySetup(setup);
    const withdrawals: Promise<unknown>[] = [];
    if (mode.external) withdrawals.push(this.consent.set('external', false));
    if (this.diagnostics.incoming || this.diagnostics.ownReplies) withdrawals.push(this.auto?.configure({ incoming: false, ownReplies: false }) ?? Promise.resolve());
    const results = await Promise.allSettled([...withdrawals, this.store.writeSetup(setup), this.keys.resume()]);
    if (results.some(r => r.status === 'rejected')) throw new SafeError('setup', 'Service switched for this session, but not every change was saved. Check the settings again.');
    if (!restore || !this.alive || this.diagnostics.provider !== id || !this.keys.key || restore.accountId !== currentAccount()) return;
    try {
      if (restore.external) await this.consent.set('external', true);
      if (restore.external && restore.publish) await this.consent.set('publish', true);
      if ((restore.incoming || restore.ownReplies) && this.diagnostics.autoReady) await this.auto?.configure({ incoming: restore.incoming, ownReplies: restore.ownReplies });
    } catch { throw new SafeError('setup', `Switched to ${PROVIDERS[id].name}, but its previous settings could not all be restored. Turn them on again.`); }
  }
  async selectModel(model: string) {
    const id = validateModel(model);
    const setup = this.store.currentSetup(); setup.models = { ...setup.models, [this.diagnostics.provider]: id };
    this.engine.clearResults(); this.update({ model: id });
    await this.store.writeSetup(setup);
  }
  /** Fetches the service's model list with the saved key. Read-only call, nothing is uploaded. */
  async refreshModels() {
    const provider = this.diagnostics.provider; const key = this.key;
    this.catalogJob?.abort(); const job = new AbortController(); this.catalogJob = job;
    this.update({ catalog: 'loading', catalogError: '' });
    try {
      const models = await this.transport.models(provider, key, job.signal);
      if (!this.alive || job.signal.aborted || provider !== this.diagnostics.provider) return;
      this.catalogs.set(provider, models); this.update({ catalog: 'done' });
    } catch (e) { if (this.alive && !job.signal.aborted) this.update({ catalog: '', catalogError: safeMessage(e) }); }
  }
  update(update: Partial<Diagnostics>) { this.diagnostics = { ...this.diagnostics, ...update }; for (const notify of this.listeners) notify(); }
  /** Mise à jour différée depuis un rendu (patch du menu) : évite un setState pendant le rendu d’un autre composant. */
  defer(update: Partial<Diagnostics>) { void Promise.resolve().then(() => { if (this.alive) this.update(update); }); }
  pause() { this.auto?.pause(); this.catalogJob?.abort(); for (const keys of this.vaults.values()) keys.suspend(); this.engine.cancelAll(); this.engine.clearResults(); }
  async forget() { this.auto?.invalidate(); this.engine.cancelAll(); this.engine.clearResults(); const provider = this.diagnostics.provider; await this.keys.delete(); this.update({ last: 'Key removed', saved: this.diagnostics.saved.filter(id => id !== provider) }); }
  async setKey(value: string) { if (!this.alive) throw new SafeError('stopped', 'Plugin stopped.'); this.auto?.invalidate(); this.engine.cancelAll(); this.engine.clearResults(); const provider = this.diagnostics.provider; await this.keys.save(value); if (this.diagnostics.rejected === provider) this.update({ rejected: '' }); }
  notifyAuto(autoReady: boolean, mode: AutoMode, autoProblem?: string, autoStatus?: string) { this.update({ autoReady, incoming: mode.incoming, ownReplies: mode.ownReplies, autoStatus: autoStatus ?? '', ...(autoProblem !== undefined ? { autoProblem } : {}) }); }
  /** Error shown in the status banner and inline under the section that raised it; a section only clears its own error. */
  setUiError(uiError: string, at: 'key' | 'manual' | 'auto' | 'service') { if (!uiError) { if (this.diagnostics.uiErrorAt === at) this.update({ uiError: '', uiErrorAt: '' }); } else if (this.alive) this.update({ uiError, uiErrorAt: at }); }
  toggle(section: 'openAuto' | 'openStatus' | 'openPrivacy') { this.update({ [section]: !this.diagnostics[section] }); }
}
let runtime: Runtime | undefined;
function useRuntime(rt: Runtime | undefined) {
  const [, render] = useState(0);
  useEffect(() => {
    if (!rt) return;
    const changed = () => render(n => n + 1); rt.listeners.add(changed);
    return () => { rt.listeners.delete(changed); };
  }, [rt]);
  return rt?.diagnostics;
}
function Note({ children, tone = 'muted', alert = false }: { children: ReactNode; tone?: 'muted' | 'default' | 'critical' | 'warning'; alert?: boolean }) {
  const { Text } = Design;
  const color = tone === 'critical' ? 'text-feedback-critical' : tone === 'warning' ? 'text-feedback-warning' : tone === 'default' ? 'text-default' : 'text-muted';
  return <Text accessibilityRole={alert ? 'alert' : undefined} accessibilityLiveRegion={alert ? 'assertive' : undefined} selectable={alert} variant={alert ? 'text-sm/medium' : 'text-sm/normal'} color={color}>{children}</Text>;
}
function KeyEditor({ rt, onDone, onCancel }: { rt: Runtime; onDone?(): void; onCancel?(): void }) {
  const [entry, setEntry] = useState(''); const [error, setError] = useState(''); const [saving, setSaving] = useState(false);
  const d = useRuntime(rt)!;
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state !== 'active') { setEntry(''); setError(''); }
    });
    return () => subscription.remove();
  }, [rt]);
  const { Button, Card, Stack } = Design;
  const name = rt.serviceName();
  const save = () => {
    const value = entry; setEntry(''); setError(''); setSaving(true);
    void rt.setKey(value).then(() => {
      if (!rt.alive) return;
      // Une résolution ne prouve pas la disponibilité : en arrière-plan la clé reste volontairement vide.
      if (rt.diagnostics.keySet) onDone?.(); else setError('Write completed, but the key is not available yet: bring the app to the foreground, then check the status.');
    }).catch(e => { if (rt.alive) setError(safeMessage(e)); }).finally(() => { if (rt.alive) setSaving(false); });
  };
  return <Stack spacing={8}>
    <Card><TextInput accessibilityLabel={`${name} API key (hidden)`} placeholder={`${name} API key`} placeholderTextColor="#adb2c4" value={entry} onChangeText={setEntry} secureTextEntry autoCorrect={false} autoCapitalize="none" autoComplete="off" textContentType="none" importantForAutofill="no" contextMenuHidden style={secretInputStyle} editable={rt.alive && !saving} /></Card>
    <Note>Encrypted with Android Keystore, stays on this device, excluded from backups.</Note>
    <Button text={d.keySet ? 'Replace key' : 'Save key'} variant="primary" loading={saving} disabled={!entry.trim() || !rt.alive || saving} onPress={save} />
    {onCancel && <Button text="Cancel" variant="tertiary" disabled={saving} onPress={() => { setEntry(''); setError(''); onCancel(); }} />}
    {!!error && <Note tone="critical" alert>{error}</Note>}
  </Stack>;
}
/** Value shown at the end of a row: native trailing text when the build has it, subLabel otherwise. */
function valueProps(value: string): { trailing?: ReactNode; subLabel?: string } {
  const Trailing = Design.TableRow?.TrailingText;
  return Trailing ? { trailing: <Trailing text={value} /> } : { subLabel: value };
}
function openSettingsSheet(rt: Runtime, component: FC<{ rt: Runtime }>) {
  if (!rt.alive) return;
  try { ActionSheetActionCreators.openLazy(Promise.resolve({ default: component }), SETTINGS_SHEET_KEY, { rt }, 'stack'); }
  catch { rt.setUiError('This screen cannot open on this build.', 'service'); }
}
const closeSettingsSheet = () => { try { ActionSheetActionCreators.hideActionSheet(SETTINGS_SHEET_KEY); } catch { /* already closed */ } };
/** Radio list with the native radio rows; plain rows marked "Selected" if this build lacks them. */
function RadioList<T extends string>({ title, description, value, options, onChange, disabled }: { title?: string; description?: string; value: T; options: { value: T; label: string; subLabel?: string }[]; onChange(value: T): void; disabled?: boolean }) {
  const { TableRadioGroup, TableRadioRow, TableRowGroup, TableRow } = Design;
  if (TableRadioGroup && TableRadioRow) return <TableRadioGroup title={title} description={description} value={value} onChange={(next: T) => { if (!disabled && next !== value) onChange(next); }}>
    {options.map(option => <TableRadioRow key={option.value} label={option.label} subLabel={option.subLabel} value={option.value} disabled={disabled} />)}
  </TableRadioGroup>;
  return <TableRowGroup title={title} description={description}>
    {options.map(option => <TableRow key={option.value} label={option.label} subLabel={option.value === value ? [option.subLabel, 'Selected'].filter(Boolean).join(' · ') : option.subLabel} disabled={disabled} onPress={() => { if (!disabled && option.value !== value) onChange(option.value); }} />)}
  </TableRowGroup>;
}
function SheetFrame({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  const { ActionSheet, BottomSheetTitleHeader, Stack } = Design;
  return <ActionSheet>
    <BottomSheetTitleHeader title={title} subtitle={subtitle} />
    <ScrollView style={{ maxHeight: 560 }} contentContainerStyle={{ padding: 16, paddingBottom: 24 }} keyboardShouldPersistTaps="handled">
      <Stack spacing={16}>{children}</Stack>
    </ScrollView>
  </ActionSheet>;
}
function ProviderSheet({ rt }: { rt: Runtime }) {
  const d = useRuntime(rt)!; const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  const options = PROVIDER_IDS.map(id => ({ value: id, label: PROVIDERS[id].name, subLabel: d.saved.includes(id) ? 'Key saved' : 'No key' }));
  const choose = (id: ProviderId) => {
    setBusy(true); setError('');
    void rt.selectProvider(id).then(closeSettingsSheet, e => { if (rt.alive) setError(safeMessage(e)); }).finally(() => { if (rt.alive) setBusy(false); });
  };
  return <SheetFrame title="Provider" subtitle="Each provider uses its own API key.">
    <RadioList value={d.provider} options={options} onChange={choose} disabled={busy || !rt.alive} description="Each provider keeps its own settings: switching back restores them." />
    {!!error && <Note tone="critical" alert>{error}</Note>}
  </SheetFrame>;
}
function ModelSheet({ rt }: { rt: Runtime }) {
  const d = useRuntime(rt)!; const [custom, setCustom] = useState(''); const [error, setError] = useState('');
  const service = rt.service;
  const options = rt.models().map(model => ({ value: model.id, label: model.label, subLabel: model.note ?? model.id }));
  if (!options.some(option => option.value === d.model)) options.push({ value: d.model, label: d.model, subLabel: 'Custom model ID' });
  const choose = (model: string) => { setError(''); void rt.selectModel(model).then(closeSettingsSheet, e => { if (rt.alive) setError(safeMessage(e)); }); };
  const refresh = d.catalog === 'loading' ? 'Loading…' : d.catalogError ? d.catalogError : d.catalog === 'done' ? 'List updated' : !d.keySet ? `Add a ${service.name} key first` : 'Ask the provider which models your key can use';
  const { TableRowGroup, TableRow, Button, Card, Stack } = Design;
  return <SheetFrame title={`${service.name} model`} subtitle={`Current: ${rt.modelName()}`}>
    <RadioList title="Models" value={d.model} options={options} onChange={choose} disabled={!rt.alive} />
    {service.catalog && <TableRowGroup>
      <TableRow label={`Refresh list from ${service.company}`} subLabel={refresh} variant={d.catalogError ? 'danger' : 'default'} disabled={!rt.alive || !d.keySet || d.catalog === 'loading'} onPress={() => { void rt.refreshModels(); }} />
    </TableRowGroup>}
    <Stack spacing={8}>
      <Note>Or type a model ID from the {service.name} documentation.</Note>
      <Card><TextInput accessibilityLabel="Custom model ID" placeholder={service.defaultModel} placeholderTextColor="#adb2c4" value={custom} onChangeText={setCustom} autoCorrect={false} autoCapitalize="none" style={secretInputStyle} editable={rt.alive} /></Card>
      <Button text="Use this model ID" variant="secondary" disabled={!custom.trim() || !rt.alive} onPress={() => { const value = custom; setCustom(''); choose(value); }} />
    </Stack>
    {!!error && <Note tone="critical" alert>{error}</Note>}
  </SheetFrame>;
}
function KeySheet({ rt }: { rt: Runtime }) {
  const d = useRuntime(rt)!; const [deleting, setDeleting] = useState(false); const [error, setError] = useState('');
  const { TableRowGroup, TableRow } = Design;
  return <SheetFrame title={`${rt.serviceName()} API key`} subtitle={rt.service.keyHint}>
    <KeyEditor rt={rt} onDone={closeSettingsSheet} onCancel={closeSettingsSheet} />
    {/* Also shown when a key is stored but not in memory (failed deletion, locked vault): removal stays retryable. */}
    {(d.keySet || d.saved.includes(d.provider)) && <TableRowGroup>
      <TableRow label="Remove key" subLabel={deleting ? 'Removing…' : undefined} variant="danger" disabled={deleting || !rt.alive} onPress={() => {
        setDeleting(true); setError('');
        void rt.forget().then(closeSettingsSheet, e => { if (rt.alive) setError(safeMessage(e)); }).finally(() => { if (rt.alive) setDeleting(false); });
      }} />
    </TableRowGroup>}
    {!!error && <Note tone="critical" alert>{error}</Note>}
  </SheetFrame>;
}
/** One status row, always first: what works, or the one thing to do next. */
function StatusSection({ rt }: { rt: Runtime }) {
  const d = useRuntime(rt)!;
  const name = rt.serviceName(); const manual = rt.consent.mode();
  let label: string; let subLabel: string; let danger = false; let onPress: (() => void) | undefined;
  if (!d.compatible) { danger = true; label = 'This Discord build isn’t supported'; subLabel = 'See About and diagnostics.'; onPress = () => { if (!d.openStatus) rt.toggle('openStatus'); }; }
  else if (d.problem) { danger = true; label = 'Something needs attention'; subLabel = d.problem; }
  else if (d.rejected === d.provider && d.keySet) { danger = true; label = `${name} rejected the API key`; subLabel = 'Tap to replace the key.'; onPress = () => openSettingsSheet(rt, KeySheet); }
  else if (!d.keySet) { label = 'Add an API key to start'; subLabel = `${name} is selected. Pick another provider below if you prefer.`; }
  else if (!manual.external) { label = 'Allow sending audio to finish'; subLabel = `Turn on “Send audio to ${name}” below.`; }
  else { label = 'Ready'; subLabel = `Long-press a voice message, then tap ${ACTION_LABEL}.`; }
  const errors = [d.uiError, rt.consent.problem, d.autoProblem].filter((value, index, all) => !!value && all.indexOf(value) === index);
  const { TableRowGroup, TableRow } = Design;
  return <TableRowGroup>
    <TableRow label={label} subLabel={subLabel} variant={danger ? 'danger' : 'default'} arrow={!!onPress} onPress={onPress} subLabelLineClamp={4} />
    {errors.map(message => <TableRow key={message} label="Not saved" subLabel={message} variant="danger" subLabelLineClamp={6} />)}
  </TableRowGroup>;
}
function ServiceSection({ rt }: { rt: Runtime }) {
  const d = useRuntime(rt)!; const [busy, setBusy] = useState(false);
  const name = rt.serviceName(); const mode = rt.consent.mode();
  const toggle = (value: boolean) => {
    if (busy) return;
    setBusy(true); rt.setUiError('', 'manual');
    void rt.consent.set('external', value).catch(e => { if (rt.alive) rt.setUiError(safeMessage(e), 'manual'); }).finally(() => { if (rt.alive) setBusy(false); });
  };
  const keyState = !d.keySet ? 'Not set' : d.rejected === d.provider ? 'Rejected' : 'Saved';
  const { TableRowGroup, TableRow, TableSwitchRow, Button } = Design;
  return <>
    <TableRowGroup title="Transcription service" description="Keys are encrypted with Android Keystore and stay on this device.">
      <TableRow label="Provider" {...valueProps(name)} arrow disabled={!rt.alive} onPress={() => openSettingsSheet(rt, ProviderSheet)} />
      <TableRow label="Model" {...valueProps(rt.modelName())} arrow disabled={!rt.alive} onPress={() => openSettingsSheet(rt, ModelSheet)} />
      <TableRow label="API key" {...valueProps(keyState)} arrow disabled={!rt.alive} onPress={() => { rt.setUiError('', 'key'); openSettingsSheet(rt, KeySheet); }} />
      <TableSwitchRow label={`Send audio to ${name}`} subLabel={d.keySet || mode.external ? `Only when a transcription runs. Cost and retention depend on your ${name} plan.` : 'Add an API key first.'} accessibilityHint="Persistent consent tied to this account and provider, revocable at any time" value={mode.external} disabled={!rt.alive || busy || (!mode.external && !d.keySet)} onValueChange={toggle} />
    </TableRowGroup>
    {!d.keySet && <Button text={`Add ${name} API key`} variant="primary" disabled={!rt.alive} onPress={() => openSettingsSheet(rt, KeySheet)} />}
  </>;
}
function ManualSection({ rt }: { rt: Runtime }) {
  useRuntime(rt); const [busy, setBusy] = useState(false);
  const mode = rt.consent.mode();
  const toggle = (value: boolean) => {
    if (busy) return;
    setBusy(true); rt.setUiError('', 'manual');
    void rt.consent.set('publish', value).catch(e => { if (rt.alive) rt.setUiError(safeMessage(e), 'manual'); }).finally(() => { if (rt.alive) setBusy(false); });
  };
  const { TableRowGroup, TableSwitchRow } = Design;
  return <TableRowGroup title="Manual transcription">
    <TableSwitchRow label="Publish my transcripts" subLabel={mode.external ? 'Adds a Publish button under your own voice messages. Never other people’s.' : 'Turn on sending first.'} accessibilityHint="Requires the sending consent; revocable at any time" value={mode.publish} disabled={!rt.alive || busy || !mode.external} onValueChange={toggle} />
  </TableRowGroup>;
}
function AutomaticSection({ rt }: { rt: Runtime }) {
  const d = useRuntime(rt)!; const [busy, setBusy] = useState(false);
  const configure = (mode: AutoMode) => {
    if (!rt.auto || busy) return;
    setBusy(true); rt.setUiError('', 'auto');
    void rt.auto.configure(mode).catch(e => { if (rt.alive) rt.setUiError(safeMessage(e), 'auto'); }).finally(() => { if (rt.alive) setBusy(false); });
  };
  const canEnable = d.autoReady && d.keySet;
  const reason = !d.keySet ? 'Add an API key first.' : !d.autoReady ? 'Unavailable on this build.' : '';
  // The collapsed row ALWAYS states the current mode, so a switch that is on is never hidden.
  const state = d.incoming && d.ownReplies ? 'On: all' : d.incoming ? 'On: others' : d.ownReplies ? 'On: mine' : d.autoReady ? 'Off' : 'Unavailable';
  const { TableRowGroup, TableSwitchRow, TableRow } = Design;
  return <TableRowGroup title={d.openAuto ? 'Automatic transcription' : undefined} description={d.openAuto ? `New voice messages in the open chat only. Each one is sent to ${rt.serviceName()}: cost possible.` : undefined}>
    <TableRow label={d.openAuto ? 'Hide' : 'Automatic transcription'} {...valueProps(state)} arrow onPress={() => rt.toggle('openAuto')} />
    {d.openAuto && <TableSwitchRow label="Transcribe others’ messages" subLabel={!d.incoming && !canEnable ? reason : 'Shown only to you. Ask the senders first.'} value={d.incoming} disabled={busy || (!d.incoming && !canEnable)} onValueChange={value => configure({ incoming: value, ownReplies: d.ownReplies })} />}
    {d.openAuto && <TableSwitchRow label="Auto-publish my transcripts" subLabel={!d.ownReplies && !canEnable ? reason : 'Posts a reply after each of your voice messages.'} value={d.ownReplies} disabled={busy || (!d.ownReplies && !canEnable)} onValueChange={value => configure({ incoming: d.incoming, ownReplies: value })} />}
    {d.openAuto && (d.incoming || d.ownReplies) && <TableRow label="Turn off all automation" variant="danger" disabled={busy} onPress={() => configure({ incoming: false, ownReplies: false })} />}
    {!!d.autoStatus && <TableRow label="Saving" subLabel={d.autoStatus} subLabelLineClamp={4} />}
  </TableRowGroup>;
}
function StatusAboutSection({ rt }: { rt: Runtime }) {
  const d = useRuntime(rt)!;
  const { TableRowGroup, TableRow } = Design;
  const menu = d.placement.startsWith('Inserted') ? 'Available' : d.placement.startsWith('Refused') ? 'Not available' : 'Not checked yet';
  const consents = [d.manualExternal ? 'Sending' : '', d.manualPublish ? 'Publishing' : ''].filter(Boolean).join(', ') || 'None';
  const name = rt.serviceName();
  return <TableRowGroup title={d.openStatus ? 'About and diagnostics' : undefined} description={d.openStatus ? `Audio is processed by ${name}, not on this device. Transcripts stay in memory and are cleared when the app goes to the background. The key vault protects keys at rest, not against other plugins in the same process.` : undefined}>
    <TableRow label={d.openStatus ? 'Hide' : 'About and diagnostics'} {...valueProps(`v${PLUGIN_VERSION}`)} arrow onPress={() => rt.toggle('openStatus')} />
    {d.openStatus && <>
      <TableRow label="Discord build" {...valueProps(d.compatible ? 'Supported' : 'Not supported')} />
      <TableRow label="Menu action" subLabel={`${menu}. ${d.placement}`} subLabelLineClamp={4} />
      <TableRow label="Transcript cache" {...valueProps(d.ready ? 'Ready' : 'Not ready')} />
      <TableRow label="Last activity" subLabel={d.last} />
      <TableRow label="Consents in effect" {...valueProps(consents)} />
      <TableRow label="Limits" {...valueProps('8 MiB, 5 min')} />
      <TableRow label="License" subLabel="GPL-3.0 · github.com/Anezium/valenced-transcript" />
    </>}
  </TableRowGroup>;
}
export function SettingsComponent() {
  const rt = runtime; const d = useRuntime(rt);
  const { Stack } = Design;
  return <Page spacing={0}><ScrollView keyboardShouldPersistTaps="handled"><Stack spacing={16} style={{ padding: 16, paddingBottom: 32 }}>
    {!rt && <Note tone="default">Enable the plugin to get started.</Note>}
    {rt && <StatusSection rt={rt} />}
    {rt && <ServiceSection rt={rt} />}
    {rt && d?.keySet && <ManualSection rt={rt} />}
    {rt && (d?.keySet || d?.incoming || d?.ownReplies) && <AutomaticSection rt={rt} />}
    {rt && <StatusAboutSection rt={rt} />}
  </Stack></ScrollView></Page>;
}
function TranscriptSheet({ rt, target, initialError }: { rt: Runtime; target?: Target; initialError?: string }) {
  const d = useRuntime(rt);
  const [text, setText] = useState(() => target ? rt.engine.cached(target) ?? '' : '');
  const [error, setError] = useState(initialError ?? '');
  const [phase, setPhase] = useState<Phase | ''>(''); const [copied, setCopied] = useState(false);
  const [granting, setGranting] = useState<ManualKind | ''>('');
  const [publishing, setPublishing] = useState(false); const [published, setPublished] = useState(false);
  useEffect(() => () => { if (target) rt.engine.cancel(target); }, [rt, target]);
  useEffect(() => { if (!d?.keySet || !d.manualExternal) setText(''); }, [d?.keySet, d?.manualExternal]);
  const manual = rt.consent.mode(); const busy = phase !== ''; const name = rt.serviceName();
  const enabled = !!target && rt.alive && !!d?.compatible && !!d.ready && d.menu && d.keySet && manual.external;
  const run = async () => {
    // L’accord persistant est relu au moment de l’action ; jamais déduit du mode automatique.
    if (!enabled || !target || busy || !rt.consent.mode().external) return;
    setPhase('download'); setError(''); setCopied(false);
    try {
      const credential = rt.credential();
      if (!credential) throw new SafeError('key', `Add a ${name} API key first.`);
      const result = await rt.engine.run(target, credential, true, stage => { if (rt.alive) { setPhase(stage); rt.update({ last: stage === 'upload' ? `${name} upload in progress` : 'Discord download in progress' }); } });
      if (rt.alive && rt.diagnostics.keySet && rt.consent.mode().external) { setText(result); rt.update({ last: 'Transcript received and audio cache cleaned' }); }
    } catch (e) { if (rt.alive) { setError(safeMessage(e)); rt.update({ last: e instanceof SafeError ? `Controlled failure: ${e.code}` : 'Controlled failure', ...(e instanceof SafeError && e.code === 'http-401' ? { rejected: rt.diagnostics.provider } : {}) }); } }
    finally { if (rt.alive) setPhase(''); }
  };
  const grant = (kind: ManualKind) => {
    setGranting(kind); setError('');
    void rt.consent.set(kind, true).catch(e => { if (rt.alive) setError(safeMessage(e)); }).finally(() => { if (rt.alive) setGranting(''); });
  };
  const publish = () => {
    if (!rt.auto || !target || publishing || published) return;
    const allowed = rt.consent.mode().publish === true;
    if (!allowed) { setError('Consent to manual publishing required.'); return; }
    setPublishing(true); setError('');
    void rt.auto.replyManually(target, text, allowed).then(() => { if (rt.alive) setPublished(true); }).catch(e => { if (rt.alive) setError(safeMessage(e)); }).finally(() => { if (rt.alive) setPublishing(false); });
  };
  const close = () => { if (target) rt.engine.cancel(target); ActionSheetActionCreators.hideActionSheet(SHEET_KEY); };
  const { ActionSheet, BottomSheetTitleHeader, Button, Card, Stack, Text } = Design;
  const own = !!target && !!text && !!rt.auto?.canReplyTo(target);
  return <ActionSheet>
    <BottomSheetTitleHeader title={ACTION_LABEL} subtitle={target ? `Voice message, ${Math.ceil(target.seconds)} s · ${(target.size / 1024 / 1024).toFixed(2)} MiB` : undefined} />
    <ScrollView style={{ maxHeight: 560 }} contentContainerStyle={{ padding: 16, paddingBottom: 24 }} keyboardShouldPersistTaps="handled">
      <Stack spacing={12}>
        {!rt.alive && <Note tone="critical" alert>Plugin stopped.</Note>}
        {!text && !busy && <>
          {!d?.keySet && <>
            <Note tone="default">{`A ${name} API key is required before any transfer.`}</Note>
            <KeyEditor rt={rt} />
          </>}
          {d?.keySet && !manual.external && <>
            <Note tone="default">{`Allow once: the audio of the voice messages you choose is sent to ${name} (${rt.modelName()}), an external service that may be paid, with retention depending on your plan. After that, the Transcribe button is enough, with no further confirmation. Nothing is published without a separate action. Reversible in the plugin settings.`}</Note>
            <Button text={`Allow sending to ${name}`} variant="primary" loading={granting === 'external'} disabled={!rt.alive || !!granting} onPress={() => grant('external')} />
          </>}
          {d?.keySet && manual.external && <>
            <Note>Result shown here only. Only transcribe other people’s voice messages if you are allowed to share them with this provider.</Note>
            {target && rt.engine.wasAttempted(target) && <Note tone="warning" alert>An upload was already attempted for this voice message: retrying may be billed a second time, even without a result.</Note>}
            <Note>{`This sends the audio of this voice message to ${name}. Cost possible.`}</Note>
            <Button text={error ? 'Retry' : 'Transcribe'} variant="primary" disabled={!enabled} onPress={() => { void run(); }} />
          </>}
        </>}
        {busy && <>
          <Text accessibilityLiveRegion="polite" variant="text-sm/medium" color="text-default">{phase === 'upload' ? `Sending to ${name}…` : 'Downloading the voice message from Discord…'}</Text>
          <Button text="Cancel" variant="secondary" onPress={() => { if (target) rt.engine.cancel(target); }} />
        </>}
        {!!error && <Note tone="critical" alert>{error}</Note>}
        {!!text && <>
          <Note>{`${name} transcript — may contain errors. Kept in memory only.`}</Note>
          <Card><Text selectable variant="text-md/normal" color="text-default">{text}</Text></Card>
          <Button text={copied ? 'Copied to the Android clipboard' : 'Copy the text'} variant="secondary" disabled={!rt.alive || !d?.keySet} onPress={() => { try { Clipboard.setString(text); setCopied(true); } catch { setError('Clipboard unavailable. You can select the text instead.'); } }} />
          {own && <Note>After an uncertain send, check the channel before publishing again: a duplicate is possible. No automatic resend.</Note>}
          {own && (manual.publish
            ? <Button text={published ? 'Reply published' : 'Publish as reply'} variant="primary" loading={publishing} disabled={publishing || published || !rt.alive || !d?.keySet} onPress={publish} />
            : <>
              <Note>To publish the text of your own voice messages as a reply in their channel, allow it once. Never other people’s voice messages. After an uncertain send, there is no automatic resend: a duplicate remains possible.</Note>
              <Button text="Allow publishing my transcripts" variant="secondary" loading={granting === 'publish'} disabled={!rt.alive || !!granting} onPress={() => grant('publish')} />
            </>)}
          <Button text="Clear local transcripts" size="sm" variant="tertiary" onPress={() => { rt.auto?.invalidate(); rt.engine.clearResults(); setText(''); setCopied(false); setPublished(false); }} />
        </>}
        <Button text={busy ? 'Close (cancels the upload)' : 'Close'} variant="tertiary" onPress={close} />
      </Stack>
    </ScrollView>
  </ActionSheet>;
}
function openSheet(rt: Runtime, target?: Target, initialError?: string) {
  if (!rt.alive) return;
  try { ActionSheetActionCreators.openLazy(Promise.resolve({ default: TranscriptSheet }), SHEET_KEY, { rt, target, initialError }, 'stack'); }
  catch { rt.update({ problem: 'Transcription sheet unavailable on this build.' }); }
}
/** Icône via les API host évidentes (types vendor, usage du host lui-même). Aucune invention : undefined = refus. */
function resolveIcon(rt: Runtime): ResolvedIcon | undefined {
  if (rt.icon) return rt.icon;
  try { const component = lookupGeneratedIconComponent(ICON_ASSET); if (typeof component === 'function') return rt.icon = { IconComponent: component }; } catch { /* module introuvable : essayer l’asset brut */ }
  try { const id = getAssetIdByName(ICON_ASSET); if (typeof id === 'number' && Number.isInteger(id) && id > 0) return rt.icon = { source: id }; } catch { /* asset absent */ }
  return undefined;
}
const identities = (...types: unknown[]) => new Set(types.filter(type => type !== undefined && type !== null));
/** Insère un élément en tête (ligne dans un groupe) ou en fin (groupe dédié dans la feuille) sans muter l’arbre. */
function insertIntoNode(node: unknown, target: ElementLike, item: ReactElement, position: 'prepend' | 'append', depth = 0): unknown {
  if (depth > 20) return node;
  if (node === target && isValidElement(node)) {
    const existing = flattenChildren(target.props.children) as ReactNode[];
    return cloneElement(node, undefined, ...(position === 'prepend' ? [item, ...existing] : [...existing, item]));
  }
  if (Array.isArray(node)) {
    let changed = false;
    const mapped = node.map(child => { const next = insertIntoNode(child, target, item, position, depth + 1); if (next !== child) changed = true; return next; });
    return changed ? mapped : node;
  }
  if (isValidElement<{ children?: ReactNode }>(node) && node.props.children) {
    const next = insertIntoNode(node.props.children, target, item, position, depth + 1);
    return next === node.props.children ? node : cloneElement(node, undefined, next as ReactNode);
  }
  return node;
}
export default plugin<{ jsonStorage: Document }>({
  jsonStorage: { load: true, default: { ...DEFAULT_AUTO, manual: DEFAULT_MANUAL, setup: DEFAULT_SETUP } },
  start({ cleanup, jsonStorage }) {
    const rt = new Runtime(jsonStorage); runtime = rt;
    let unpatch: (() => void) | undefined;
    let unsubscribe: (() => void) | undefined;
    let appState: { remove(): void } | undefined;
    // Le cleanup est enregistré AVANT toute découverte/résolution native susceptible d’échouer.
    cleanup(() => {
      rt.alive = false; rt.pause(); for (const keys of rt.vaults.values()) keys.stop(); rt.consent.stop();
      try { unpatch?.(); } catch { /* pas de log sensible */ }
      try { unsubscribe?.(); } catch { /* idem */ }
      try { appState?.remove(); } catch { /* poursuivre tous les cleanups */ }
      try { ActionSheetActionCreators.hideActionSheet(SHEET_KEY); } catch { /* aucun sheet ouvert */ }
      previousStop = Promise.allSettled([rt.engine.stop(), rt.auto?.stop()]).then(() => {});
      if (runtime === rt) runtime = undefined;
      rt.listeners.clear();
    });
    try {
      if (typeof XMLHttpRequest !== 'function' || typeof FormData !== 'function' || typeof AbortController !== 'function' || typeof URL !== 'function') throw new SafeError('runtime', 'Missing network primitives; no transfer possible.');
      const compatible = compatibleClient(ClientInfoModule.getConstants());
      rt.update({ compatible });
      if (!compatible) { rt.update({ problem: 'Different client build or missing metadata: target 352.6 / 352206 (or build 35220600000000) / canaryRelease. Plugin disabled for this client.' }); return; }
      rt.auto = new ClientAutomation(rt, rt.store.automation); rt.auto.start();
      void rt.consent.load();
      const restoreKey = () => { void rt.keys.resume().then(() => { if (rt.alive) rt.auto?.resume(); }).catch(() => { if (rt.alive) rt.update({ problem: 'Android vault unavailable. No plaintext storage and no transfer without a key.' }); }); };
      appState = AppState.addEventListener('change', state => { if (state !== 'active') rt.pause(); else restoreKey(); });
      // The selected service decides which vault slot is opened, so it is read first.
      void rt.store.loadSetup().then(setup => { if (rt.alive) rt.applySetup(setup); }, () => { if (rt.alive) rt.update({ problem: 'Settings could not be read: using ElevenLabs until a service is picked again.' }); }).finally(() => { if (rt.alive) { restoreKey(); void rt.refreshSaved(); } });
      void rt.engine.initialize().then(() => { if (rt.alive) rt.update({ ready: true }); }).catch(() => { if (rt.alive) rt.update({ ready: false, problem: 'Private cache cannot be cleared. Stop and restart the plugin.' }); });
      const candidates = new Set<unknown>();
      type LongPress = FC<{ message: unknown; channel: unknown }>;
      unsubscribe = getModules(withName<LongPress>('LongPressMessageActionSheet'), mod => {
        try {
        if (!rt.alive || candidates.has(mod)) return;
        candidates.add(mod); rt.update({ candidates: candidates.size });
        if (candidates.size !== 1) { unpatch?.(); unpatch = undefined; rt.update({ menu: false, problem: 'Several menu modules match; no patch kept.' }); return; }
        const module = mod as unknown as { default: LongPress };
        if (!module || typeof module.default !== 'function') { rt.update({ problem: 'Unsupported menu signature.' }); return; }
        unpatch = instead(module, 'default', function (args, original) {
          const tree = Reflect.apply(original, this, args);
          if (!rt.alive || !rt.diagnostics.menu) return tree;
          try {
            const props = args[0]; let target: Target | undefined; let error: string | undefined;
            const msgChannel = props?.message && typeof props.message === 'object' ? (props.message as { channel_id?: unknown }).channel_id : undefined;
            const channel = props?.channel && typeof props.channel === 'object' && typeof (props.channel as { id?: unknown }).id === 'string'
              ? props.channel
              : typeof msgChannel === 'string' ? { id: msgChannel } : undefined;
            try { target = extractTarget(props?.message, channel); }
            catch (e) { error = safeMessage(e); }
            if (!target && !error) return tree;
            // Alias déclarés par les types vendor : ActionSheetRow = TableRow, ActionSheetRowGroup = TableRowGroup. Valeurs absentes ignorées.
            const { ActionSheet, ActionSheetRow, TableRow, TableRowGroup } = Design;
            if (!ActionSheet || !ActionSheetRow || !ActionSheetRow.Icon) { rt.defer({ placement: 'Refused: native ActionSheet/ActionSheetRow/Icon components unavailable on this build; nothing inserted.' }); return tree; }
            const plan = planInsertion(tree, { sheet: ActionSheet, groups: identities(ActionSheetRow.Group, TableRow?.Group, TableRowGroup), rows: identities(ActionSheetRow, TableRow) });
            if (!plan.ok) { rt.defer({ placement: REFUSAL_MESSAGES[plan.reason] }); return tree; }
            const icon = resolveIcon(rt);
            if (!icon) { rt.defer({ placement: `Refused: native icon “${ICON_ASSET}” not found via the host; nothing inserted without an icon.` }); return tree; }
            const row = <ActionSheetRow key="anezium-valenced-transcript" label={ACTION_LABEL} icon={<ActionSheetRow.Icon {...icon} />} onPress={() => openSheet(rt, target, error)} />;
            if (plan.mode === 'group') {
              const detail = plan.mixed
                ? `Inserted at the top of a mixed native group (${plan.groups} visible group(s)).`
                : `Inserted at the top of native group 1/${plan.eligible} eligible (${plan.groups} visible group(s)).`;
              rt.defer({ placement: detail });
              return insertIntoNode(tree, plan.group, row, 'prepend') as ReactElement;
            }
            const Group = ActionSheetRow.Group ?? TableRow?.Group ?? TableRowGroup;
            if (!Group) { rt.defer({ placement: 'Refused: native ActionSheetRow.Group unavailable on this build; nothing inserted.' }); return tree; }
            const group = <Group key="anezium-valenced-transcript-group" hasIcons>{row}</Group>;
            rt.defer({ placement: `Inserted as a dedicated native group (${plan.groups} visible group(s)).` });
            return insertIntoNode(tree, plan.sheet, group, 'append') as ReactElement;
          } catch { rt.defer({ problem: 'Voice message menu not supported; no transfer triggered.' }); return tree; }
        });
        rt.update({ menu: true });
        } catch {
          try { unpatch?.(); } catch { /* désactivation logique même si dépatch impossible */ }
          unpatch = undefined;
          rt.update({ menu: false, problem: 'Menu module cannot be patched; no transfer allowed.' });
        }
      }, { returnNamespace: true });
    } catch (e) { unpatch?.(); rt.update({ menu: false, problem: safeMessage(e) }); }
  },
  SettingsComponent,
});
