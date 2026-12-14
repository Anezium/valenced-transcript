// Pure active-channel resolution for Guild channels, Threads, DMs and Group DMs (Tabs v2 + legacy).
// No Discord/React imports; always resolves at most one currently focused channel so background chats stay isolated.

const validId = (x: unknown): x is string => typeof x === 'string' && /^\d{1,22}$/.test(x);
const asObject = (x: unknown): Record<string, unknown> | undefined =>
  x !== null && typeof x === 'object' && !Array.isArray(x) ? x as Record<string, unknown> : undefined;

export interface ChannelSignals {
  /** Root navigation state from RootNavigationRef.getRootNavigationRef()?.getRootState?.() */
  navState?: unknown;
  /** Focused leaf route from RootNavigationRef.getRootNavigationRef()?.getCurrentRoute?.() */
  currentRoute?: unknown;
  /** SelectedChannelStore.getCurrentlySelectedChannelId?.() */
  currentChannelId?: unknown;
  /** SelectedChannelStore.getChannelId?.() */
  selectedChannelId?: unknown;
  /** Verified DM/Group-DM channel from SelectedChannelStore.getChannelId?.(null | '@me') */
  dmChannelId?: unknown;
  /** SelectedGuildStore.getGuildId?.() */
  selectedGuildId?: unknown;
  /** True when SelectedGuildStore.getGuildId was readable (distinguishes null=DM from absent store). */
  hasGuildStore?: boolean;
  /** Most recent CHANNEL_SELECT dispatch if not superseded by guild/tab navigation. */
  lastChannelSelect?: { channelId: string; isDM: boolean } | undefined;
}

const NON_CHAT_WORDS = new Set(['setting', 'settings', 'notification', 'notifications', 'friend', 'friends', 'profile', 'search', 'nitro', 'shop', 'you']);
const DM_WORDS = new Set(['message', 'messages', 'dm', 'dms']);
const GUILD_WORDS = new Set(['server', 'servers', 'guild', 'guilds']);

function routeWords(name: string): string[] {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}
function isNonChatRoute(name: string) {
  return routeWords(name).some(w => NON_CHAT_WORDS.has(w));
}
function routeTab(name: string): 'dm' | 'guild' | undefined {
  const words = routeWords(name);
  if (words.some(w => NON_CHAT_WORDS.has(w))) return undefined;
  if (words.some(w => DM_WORDS.has(w)) || (words.includes('private') && (words.includes('channel') || words.includes('channels')))) return 'dm';
  if (words.some(w => GUILD_WORDS.has(w))) return 'guild';
  return undefined;
}

function routeChannelId(route: Record<string, unknown> | undefined): string | undefined {
  const params = asObject(route?.params);
  if (!params) return undefined;
  if (validId(params.channelId)) return params.channelId;
  const channel = asObject(params.channel);
  if (validId(channel?.id)) return channel.id;
  return undefined;
}

function collectFocusedChain(navState: unknown, currentRoute: unknown): Record<string, unknown>[] {
  const chain: Record<string, unknown>[] = [];
  const seen = new Set<object>();
  let state = asObject(navState);
  for (let depth = 0; depth < 12 && state && !seen.has(state); depth++) {
    seen.add(state);
    const routes = Array.isArray(state.routes) ? state.routes : undefined;
    if (!routes || !routes.length) break;
    const index = typeof state.index === 'number' && Number.isInteger(state.index) ? state.index : routes.length - 1;
    const route = index >= 0 && index < routes.length ? asObject(routes[index]) : undefined;
    if (!route) break;
    chain.push(route);
    state = asObject(route.state);
  }
  const current = asObject(currentRoute);
  if (current) {
    const last = chain[chain.length - 1];
    if (!last || (last !== current && (last.name !== current.name || last.key !== current.key))) {
      chain.push(current);
    }
  }
  return chain;
}

export function inspectNavigation(navState: unknown, currentRoute: unknown): {
  channelId: string | undefined;
  tab: 'dm' | 'guild' | 'unknown';
} {
  const chain = collectFocusedChain(navState, currentRoute);
  let channelId: string | undefined;
  for (let i = chain.length - 1; i >= 0; i--) {
    const route = chain[i]!;
    const name = typeof route.name === 'string' ? route.name : '';
    const candidate = routeChannelId(route);
    if (candidate) { channelId = candidate; break; }
    if (name && isNonChatRoute(name)) break;
  }
  let tab: 'dm' | 'guild' | 'unknown' = 'unknown';
  for (let i = chain.length - 1; i >= 0; i--) {
    const name = typeof chain[i]?.name === 'string' ? chain[i]!.name as string : '';
    if (!name) continue;
    const detected = routeTab(name);
    if (detected) { tab = detected; break; }
  }
  return { channelId, tab };
}

export function resolveSelectedChannel(signals: ChannelSignals): string | undefined {
  const nav = inspectNavigation(signals.navState, signals.currentRoute);
  if (nav.channelId) return nav.channelId;

  const dm = validId(signals.dmChannelId) ? signals.dmChannelId : undefined;
  const current = validId(signals.currentChannelId) ? signals.currentChannelId : undefined;
  const selected = validId(signals.selectedChannelId) ? signals.selectedChannelId : undefined;

  if (nav.tab === 'dm') {
    if (dm) return dm;
    if (signals.lastChannelSelect?.isDM && validId(signals.lastChannelSelect.channelId)) return signals.lastChannelSelect.channelId;
    return undefined;
  }
  if (nav.tab === 'guild') {
    return current ?? selected;
  }
  if (signals.hasGuildStore && (signals.selectedGuildId === null || signals.selectedGuildId === undefined || signals.selectedGuildId === '@me')) {
    return dm ?? current ?? selected;
  }
  if (signals.lastChannelSelect?.isDM && validId(signals.lastChannelSelect.channelId)) {
    if (!dm || dm === signals.lastChannelSelect.channelId) return signals.lastChannelSelect.channelId;
  }
  return current ?? selected;
}
