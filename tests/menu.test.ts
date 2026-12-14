import test from 'node:test';
import assert from 'node:assert/strict';
import { eligibleGroup, flattenChildren, planInsertion, usableGroup } from '../plugins/valenced-transcript/js/menu.js';
import type { ElementLike } from '../plugins/valenced-transcript/js/tree.js';
// Arbres SYNTHÉTIQUES : aucune observation du client Discord réel. Ils prouvent la politique d’insertion.
const el = (type: unknown, props: Record<string, unknown> = {}): ElementLike => ({ type, props });
const Sheet = 'Sheet'; const Group = 'Group'; const Row = () => null; const AliasRow = 'TableRow'; const Icon = 'Icon';
const identity = { sheet: Sheet, groups: new Set<unknown>([Group]), rows: new Set<unknown>([Row, AliasRow]) };
const row = (label: string, extra: Record<string, unknown> = {}) => el(Row, { label, icon: el(Icon), onPress() {}, ...extra });
const group = (children: unknown, extra: Record<string, unknown> = {}) => el(Group, { children, ...extra });
const sheet = (children: unknown) => el(Sheet, { children });

test('insertion prefers first eligible native group (single or multiple, as in DMs), then mixed group, then dedicated group in sheet', () => {
  const primary = group([row('a'), row('b')]);
  assert.deepEqual(planInsertion(sheet([primary, group([row('x', { variant: 'danger' })])]), identity), {
    ok: true, mode: 'group', group: primary, groups: 2, eligible: 1, mixed: false,
  });
  // Multiple non-danger groups (e.g. DM action sheet): pick the first eligible group instead of refusing.
  const first = group([row('reply'), row('forward')]);
  const second = group([row('pin'), row('copy-link')]);
  assert.deepEqual(planInsertion(sheet([first, second]), identity), {
    ok: true, mode: 'group', group: first, groups: 2, eligible: 2, mixed: false,
  });
  // Mixed group (e.g. DM sheet combining regular actions with a danger row or wrapper): insert at its top.
  const mixed = group([row('reply'), row('delete', { variant: 'danger' })]);
  assert.deepEqual(planInsertion(sheet([mixed]), identity), {
    ok: true, mode: 'group', group: mixed, groups: 1, eligible: 0, mixed: true,
  });
  // Empty sheet or danger-only / iconless groups: append a dedicated native group into the unique sheet.
  const empty = sheet([]);
  assert.deepEqual(planInsertion(empty, identity), { ok: true, mode: 'append', sheet: empty, groups: 0, eligible: 0 });
  const dangerOnly = sheet([group([row('x', { variant: 'danger' })])]);
  assert.deepEqual(planInsertion(dangerOnly, identity), { ok: true, mode: 'append', sheet: dangerOnly, groups: 1, eligible: 0 });
  // Still refuses when the sheet itself is missing or duplicated.
  assert.deepEqual(planInsertion(el('View', { children: [group([row('a')])] }), identity), { ok: false, reason: 'sheet', groups: 0 });
  assert.deepEqual(planInsertion(el('View', { children: [sheet([group([row('a')])]), sheet([group([row('b')])])] }), identity), { ok: false, reason: 'sheet', groups: 0 });
  assert.deepEqual(planInsertion(null, identity), { ok: false, reason: 'sheet', groups: 0 });
});

test('eligibility vs usable fallback: pure native rows preferred, mixed groups accepted when pressable with icons', () => {
  const rows = identity.rows;
  assert.equal(eligibleGroup(group([row('a'), el(AliasRow, { label: 'alias', icon: el(Icon), onPress() {} })]), rows), true);
  assert.equal(eligibleGroup(group([el('Fragment', { children: [row('a')] })]), rows), false);
  assert.equal(eligibleGroup(group([row('a'), el('Custom', { onPress() {}, icon: el(Icon) })]), rows), false);
  assert.equal(usableGroup(group([row('a'), el('Custom', { onPress() {}, icon: el(Icon) })]), rows), true);
  assert.equal(eligibleGroup(group([row('a', { icon: undefined })]), rows), false);
  assert.equal(usableGroup(group([row('a', { icon: undefined })]), rows), false);
  assert.equal(eligibleGroup(group([row('a', { icon: undefined })], { hasIcons: true }), rows), true);
  assert.equal(eligibleGroup(group([el(Row, { label: 'static', icon: el(Icon) })]), rows), false);
  assert.equal(usableGroup(group([el(Row, { label: 'static', icon: el(Icon) })]), rows), false);
  assert.equal(eligibleGroup(group([row('a'), row('b', { variant: 'danger' })]), rows), false);
  assert.equal(usableGroup(group([row('a'), row('b', { variant: 'danger' })]), rows), true);
  assert.equal(usableGroup(group([row('b', { variant: 'danger' })]), rows), false);
  assert.equal(eligibleGroup(group([]), rows), false);
  assert.equal(eligibleGroup(group([[row('a'), null, false], undefined, [[row('b')]]]), rows), true);
});

test('visibility: traversal through host containers only; composite wrappers fall back to dedicated group', () => {
  const inner = group([row('a')]);
  const wrapped = sheet([el('View', { children: el('ScrollView', { children: [null, [inner]] }) })]);
  assert.deepEqual(planInsertion(wrapped, identity), { ok: true, mode: 'group', group: inner, groups: 1, eligible: 1, mixed: false });
  // A group nested inside another group: outer is mixed (usable because it has a pressable row with icon).
  const outer = group([row('a'), group([row('b')])]);
  assert.deepEqual(planInsertion(sheet([outer]), identity), { ok: true, mode: 'group', group: outer, groups: 1, eligible: 0, mixed: true });
  // Content hidden behind a composite component: append a dedicated native group to the unique sheet.
  const Composite = () => group([row('hidden')]);
  const compositeSheet = sheet([el(Composite, {})]);
  assert.deepEqual(planInsertion(compositeSheet, identity), { ok: true, mode: 'append', sheet: compositeSheet, groups: 0, eligible: 0 });
});

test('bounded traversal: excessive depth or width refuses; cycles terminate without refusing the rest', () => {
  let deep: unknown = group([row('a')]);
  for (let i = 0; i < 20; i++) deep = el('View', { children: deep });
  assert.deepEqual(planInsertion(sheet(deep), identity), { ok: false, reason: 'budget', groups: 0 });
  const wide = sheet(Array.from({ length: 400 }, () => el('View', {})));
  assert.deepEqual(planInsertion(wide, identity), { ok: false, reason: 'budget', groups: 0 });
  const cyclic = el('View', {}); cyclic.props.children = cyclic;
  const target = group([row('a')]);
  assert.deepEqual(planInsertion(sheet([cyclic, target]), identity), { ok: true, mode: 'group', group: target, groups: 1, eligible: 1, mixed: false });
});

test('flattenChildren mirrors React child flattening', () => {
  assert.deepEqual(flattenChildren([null, ['a', [false, 'b']], undefined, true, 0]), ['a', 'b', 0]);
  assert.deepEqual(flattenChildren('single'), ['single']);
  assert.deepEqual(flattenChildren(undefined), []);
});
