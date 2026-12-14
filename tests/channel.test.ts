import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectNavigation, resolveSelectedChannel } from '../plugins/valenced-transcript/js/channel.js';

test('standard guild channel: uses SelectedChannelStore when navigation is absent', () => {
  assert.equal(resolveSelectedChannel({ selectedChannelId: '100' }), '100');
  assert.equal(resolveSelectedChannel({ currentChannelId: '101', selectedChannelId: '100' }), '101');
  assert.equal(resolveSelectedChannel({ selectedChannelId: 'not-an-id' }), undefined);
});

test('Tabs v2 DM: focused navigation route channelId overrides stale guild channel', () => {
  const navState = {
    index: 1,
    routes: [
      { name: 'ServersTab', state: { index: 0, routes: [{ name: 'Channel', params: { channelId: '222' } }] } },
      { name: 'MessagesTab', state: { index: 0, routes: [{ name: 'DMChat', params: { channelId: '999' } }] } },
    ],
  };
  assert.deepEqual(inspectNavigation(navState, undefined), { channelId: '999', tab: 'dm' });
  assert.equal(resolveSelectedChannel({
    navState,
    selectedGuildId: '111',
    hasGuildStore: true,
    selectedChannelId: '222',
    dmChannelId: '999',
  }), '999');
  // Switching active tab back to Servers immediately isolates the background DM.
  const backToGuild = { ...navState, index: 0 };
  assert.equal(resolveSelectedChannel({
    navState: backToGuild,
    selectedGuildId: '111',
    hasGuildStore: true,
    selectedChannelId: '222',
    dmChannelId: '999',
  }), '222');
});

test('Tabs v2 DM: messages tab without route params resolves dmChannelId and never leaks server channel', () => {
  const dmTabState = {
    index: 1,
    routes: [
      { name: 'ServersTab' },
      { name: 'MessagesTab', state: { index: 0, routes: [{ name: 'Chat' }] } },
    ],
  };
  assert.equal(resolveSelectedChannel({
    navState: dmTabState,
    selectedGuildId: '111',
    hasGuildStore: true,
    selectedChannelId: '222',
    dmChannelId: '999',
  }), '999');
  // No DM selected yet on Messages tab: fails closed (undefined), never matches background server channel.
  assert.equal(resolveSelectedChannel({
    navState: dmTabState,
    selectedGuildId: '111',
    hasGuildStore: true,
    selectedChannelId: '222',
  }), undefined);
  // Switching back to Servers tab never leaks background DM.
  const guildTabState = { ...dmTabState, index: 0 };
  assert.equal(resolveSelectedChannel({
    navState: guildTabState,
    selectedGuildId: '111',
    hasGuildStore: true,
    selectedChannelId: '222',
    dmChannelId: '999',
    lastChannelSelect: { channelId: '999', isDM: true },
  }), '222');
});

test('SelectedGuildStore in DM context (@me or null) resolves DM channel even if getChannelId() is empty', () => {
  for (const selectedGuildId of [null, undefined, '@me']) {
    assert.equal(resolveSelectedChannel({
      selectedGuildId,
      hasGuildStore: true,
      selectedChannelId: undefined,
      dmChannelId: '999',
    }), '999');
  }
});

test('CHANNEL_SELECT DM fallback works when route names are opaque and clears once superseded', () => {
  const opaqueNav = { index: 0, routes: [{ name: 'MainTabs', state: { index: 1, routes: [{ name: 'TabA' }, { name: 'TabB' }] } }] };
  assert.equal(resolveSelectedChannel({
    navState: opaqueNav,
    selectedGuildId: '111',
    hasGuildStore: true,
    selectedChannelId: '222',
    dmChannelId: '999',
    lastChannelSelect: { channelId: '999', isDM: true },
  }), '999');
  // Once cleared (e.g. after GUILD_SELECT or guild CHANNEL_SELECT), guild channel is used again.
  assert.equal(resolveSelectedChannel({
    navState: opaqueNav,
    selectedGuildId: '111',
    hasGuildStore: true,
    selectedChannelId: '222',
    dmChannelId: '999',
    lastChannelSelect: undefined,
  }), '222');
});

test('non-chat screens do not read buried parent params; cyclic nav state stays bounded', () => {
  const settingsOverChat = {
    index: 0,
    routes: [{ name: 'DMChat', params: { channelId: '999' }, state: { index: 0, routes: [{ name: 'UserSettings' }] } }],
  };
  assert.deepEqual(inspectNavigation(settingsOverChat, { name: 'UserSettings' }), { channelId: undefined, tab: 'dm' });
  const cyclic: Record<string, unknown> = { index: 0, routes: [] };
  const node: Record<string, unknown> = { name: 'Loop', state: cyclic };
  (cyclic.routes as unknown[]).push(node);
  assert.deepEqual(inspectNavigation(cyclic, undefined), { channelId: undefined, tab: 'unknown' });
});
