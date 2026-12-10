import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ACTION_LABEL, clientHost, tick } from './client-host.mjs';
// 0.3.0 settings screen (Fable mockups, design/settings-mockups.html): status row, service group with
// Provider / Model / API key value rows opening sheets, Manual and Automatic groups, collapsed About.
// Synthetic host, real bundle. Collapse state lives in the runtime (rt.toggle / rt.update) so it is testable.
const render=h=>h.collect(h.definition.SettingsComponent());
const rows=h=>render(h).filter(x=>x.type===h.ActionSheetRow).map(x=>x.props);
const switches=h=>render(h).filter(x=>x.type==='TableSwitchRow').map(x=>x.props);
const row=(h,label)=>rows(h).find(r=>r.label===label);
const status=h=>rows(h)[0];
const textOf=x=>[x.props.children].flat(Infinity).join('');
const buttonsOf=r=>r().filter(x=>x.type==='Button').map(x=>x.props);
async function openSheet(h,record){
 const found=h.findRow(h.menu(record));assert(found);found.props.onPress();await tick();const props=h.opened;
 return ()=>h.collect(h.sheet(props));
}
async function settingsSheet(h,label){const r=row(h,label);assert(r,label);r.onPress();await tick();const props=h.opened;const C=h.sheet;return ()=>h.collect(C(props))}
const sheetRows=(h,r)=>r().filter(x=>x.type===h.ActionSheetRow).map(x=>x.props);
const WARNING='An upload was already attempted for this voice message: retrying may be billed a second time, even without a result.';

test('status row: one computed state always first; problems are danger rows',async()=>{
 const h=clientHost();const rt=await h.ready();
 assert.equal(status(h).label,'Allow sending audio to finish');assert.match(status(h).subLabel,/Send audio to ElevenLabs/);
 await rt.forget();assert.equal(status(h).label,'Add an API key to start');assert.match(status(h).subLabel,/ElevenLabs is selected/);
 await rt.setKey('synthetic_key_fixture_000000');await rt.consent.set('external',true);
 assert.equal(status(h).label,'Ready');assert.equal(status(h).subLabel,`Long-press a voice message, then tap ${ACTION_LABEL}.`);assert.equal(status(h).variant,'default');
 rt.update({compatible:false,problem:'Different client build or missing metadata: x'});
 assert.equal(status(h).variant,'danger');assert.match(status(h).label,/isn’t supported/);
 status(h).onPress();assert.equal(rt.diagnostics.openStatus,true);
 rt.update({compatible:true,problem:'Several menu modules match; no patch kept.'});
 assert.equal(status(h).variant,'danger');assert.match(status(h).subLabel,/Several menu modules match/);
 rt.update({problem:'',rejected:'elevenlabs'});assert.equal(status(h).label,'ElevenLabs rejected the API key');assert.equal(row(h,'API key').subLabel,'Rejected');
 status(h).onPress();await tick();assert(h.sheet(h.opened)); // opens the key sheet
 await rt.setKey('synthetic_replacement_111111');assert.equal(rt.diagnostics.rejected,'');assert.equal(status(h).label,'Ready');
 h.stop();await tick();
});

test('service group: Provider, Model and API key are value rows with arrows; first run shows one primary button',async()=>{
 const h=clientHost();const rt=await h.ready();
 assert.equal(row(h,'Provider').subLabel,'ElevenLabs');assert.equal(row(h,'Provider').arrow,true);
 assert.equal(row(h,'Model').subLabel,'Scribe v3');assert.equal(row(h,'API key').subLabel,'Saved');
 assert.equal(buttonsOf(()=>render(h)).length,0);
 await rt.forget();
 assert.deepEqual(buttonsOf(()=>render(h)).map(b=>b.text),['Add ElevenLabs API key']);
 const send=switches(h).find(s=>s.label==='Send audio to ElevenLabs');assert.equal(send.disabled,true);assert.equal(send.subLabel,'Add an API key first.');
 // Manual and Automatic stay hidden until a key exists
 assert.equal(switches(h).some(s=>s.label==='Publish my transcripts'),false);assert.equal(rows(h).some(r=>r.label==='Automatic transcription'),false);
 h.stop();await tick();
});

test('provider sheet: radio list of six services with key state; switching withdraws sending and opens the other vault slot',async()=>{
 const h=clientHost();const rt=await h.ready();await rt.consent.set('external',true);await rt.auto.configure({incoming:true,ownReplies:false});
 const sheet=await settingsSheet(h,'Provider');
 const options=sheetRows(h,sheet);
 assert.deepEqual(options.map(o=>o.label),['ElevenLabs','Gemini','OpenAI','Groq','Mistral','Deepgram']);
 assert.equal(options[0].subLabel,'Key saved · Selected');assert.equal(options[1].subLabel,'No key');
 options.find(o=>o.label==='Gemini').onPress();await tick();await tick();
 assert.equal(rt.diagnostics.provider,'gemini');assert.equal(rt.key,'');assert.equal(rt.diagnostics.keySet,false);
 assert.deepEqual(rt.consent.mode(),{external:false,publish:false});assert.equal(rt.diagnostics.incoming,false);assert.equal(h.prefs.incoming,false);
 assert.deepEqual(h.prefs.setup.provider,'gemini');assert.deepEqual(h.prefs.setup.models,{});assert(h.calls.includes('hide'));
 assert.equal(row(h,'Provider').subLabel,'Gemini');assert.equal(row(h,'Model').subLabel,'Gemini Transcribe 1');
 assert(switches(h).some(s=>s.label==='Send audio to Gemini'));
 await rt.setKey('synthetic_gemini_key_222222');assert.equal(rt.key,'synthetic_gemini_key_222222');
 // back to ElevenLabs: its own key comes back from its own slot
 await rt.selectProvider('elevenlabs');assert.equal(rt.key,'synthetic_key_fixture_000000');assert.equal(rt.credential().provider,'elevenlabs');
 assert(!JSON.stringify(h.prefs).includes('synthetic_'));
 h.stop();await tick();
});

test('each provider keeps its consents: switching away withdraws them, switching back restores them (same account, key present)',async()=>{
 const h=clientHost();const rt=await h.ready();
 await rt.consent.set('external',true);await rt.consent.set('publish',true);await rt.auto.configure({incoming:false,ownReplies:true});
 await rt.selectProvider('gemini');
 assert.deepEqual(rt.consent.mode(),{external:false,publish:false});assert.equal(rt.diagnostics.ownReplies,false);
 assert.deepEqual(h.prefs.setup.profiles.elevenlabs,{external:true,publish:true,incoming:false,ownReplies:true,accountId:h.prefs.manual.accountId});
 // Gemini has no key yet: nothing to restore, nothing granted
 await rt.setKey('synthetic_gemini_key_222222');await rt.consent.set('external',true);
 await rt.selectProvider('elevenlabs');
 assert.deepEqual(rt.consent.mode(),{external:true,publish:true});assert.equal(rt.diagnostics.ownReplies,true);assert.equal(rt.diagnostics.incoming,false);
 assert.deepEqual(h.prefs.setup.profiles.gemini,{external:true,publish:false,incoming:false,ownReplies:false,accountId:h.prefs.manual.accountId});
 await rt.selectProvider('gemini');assert.deepEqual(rt.consent.mode(),{external:true,publish:false});assert.equal(rt.diagnostics.ownReplies,false);
 // a provider whose key was removed gets nothing back
 await rt.forget();await rt.selectProvider('elevenlabs');await rt.selectProvider('gemini');
 assert.deepEqual(rt.consent.mode(),{external:false,publish:false});
 h.stop();await tick();
});

test('model sheet: curated list, pick persists per provider, refresh merges API models, custom id validated',async()=>{
 const h=clientHost();const rt=await h.ready();
 const sheet=await settingsSheet(h,'Model');
 assert(sheet().some(x=>x.type==='Header'&&x.props.title==='ElevenLabs model'));
 assert.deepEqual(sheetRows(h,sheet).map(o=>o.label),['Scribe v3','Scribe v2','Scribe v1']); // ElevenLabs: no refresh row
 sheetRows(h,sheet).find(o=>o.label==='Scribe v1').onPress();await tick();
 assert.equal(rt.diagnostics.model,'scribe_v1');assert.equal(h.prefs.setup.provider,'elevenlabs');assert.deepEqual(h.prefs.setup.models,{elevenlabs:'scribe_v1'});assert.equal(rt.credential().model,'scribe_v1');
 await rt.selectProvider('openai');await rt.setKey('synthetic_openai_key_333333');
 rt.transport.models=async(provider,key)=>{assert.equal(provider,'openai');assert.equal(key,'synthetic_openai_key_333333');return [{id:'gpt-transcribe',label:'gpt-transcribe'}]};
 const openai=await settingsSheet(h,'Model');
 const refresh=sheetRows(h,openai).find(o=>o.label==='Refresh list from OpenAI');assert(refresh);assert.equal(refresh.disabled,false);
 refresh.onPress();await tick();
 assert.deepEqual(sheetRows(h,openai).map(o=>o.label).slice(0,4),['GPT-4o Transcribe','GPT-4o mini Transcribe','Whisper','gpt-transcribe']);
 assert.equal(sheetRows(h,openai).find(o=>o.label.startsWith('Refresh')).subLabel,'List updated');
 rt.transport.models=async()=>{throw Object.assign(new Error('x'),{})};await rt.refreshModels();
 assert.equal(sheetRows(h,openai).find(o=>o.label.startsWith('Refresh')).variant,'danger');
 await assert.rejects(rt.selectModel('../../files'),{code:'model'});
 await rt.selectModel('gpt-4o-mini-transcribe');assert.deepEqual(h.prefs.setup.models,{elevenlabs:'scribe_v1',openai:'gpt-4o-mini-transcribe'});
 h.stop();await tick();h.start();await tick();await tick();
 assert.equal(h.rt.diagnostics.provider,'openai');assert.equal(h.rt.diagnostics.model,'gpt-4o-mini-transcribe');assert.equal(h.rt.key,'synthetic_openai_key_333333');
 h.stop();await tick();
});

test('automatic row is collapsed by default and ALWAYS shows its state; switches appear on expand',async()=>{
 const h=clientHost();const rt=await h.ready();await rt.consent.set('external',true);
 const summary=()=>rows(h).find(r=>r.label==='Automatic transcription'||(r.label==='Hide'&&rt.diagnostics.openAuto));
 assert.equal(summary().subLabel,'Off');assert.equal(switches(h).some(s=>s.label.startsWith('Transcribe others')),false);
 rt.toggle('openAuto');assert.equal(switches(h).filter(s=>/^(Transcribe others|Auto-publish)/.test(s.label)).length,2);
 switches(h).find(s=>s.label==='Transcribe others’ messages').onValueChange(true);await tick();
 rt.toggle('openAuto');assert.equal(summary().subLabel,'On: others');assert.equal(switches(h).some(s=>s.label.startsWith('Transcribe others')),false);
 await rt.auto.configure({incoming:true,ownReplies:true});assert.equal(summary().subLabel,'On: all');
 await rt.auto.configure({incoming:false,ownReplies:true});assert.equal(summary().subLabel,'On: mine');
 await rt.auto.configure({incoming:false,ownReplies:false});assert.equal(summary().subLabel,'Off');
 rt.update({autoReady:false});assert.equal(summary().subLabel,'Unavailable');
 h.stop();await tick();
});

test('disabled automatic switches say why; reasons are in the sublabel',async()=>{
 const h=clientHost();const rt=await h.ready();rt.toggle('openAuto');
 const auto=()=>switches(h).filter(s=>/^(Transcribe others|Auto-publish)/.test(s.label));
 assert.equal(auto().every(s=>s.disabled===false),true);
 rt.update({autoReady:false});assert.equal(auto().every(s=>s.disabled===true&&s.subLabel==='Unavailable on this build.'),true);
 h.stop();await tick();
});

test('About and diagnostics: collapsed with the version; expanded rows are label/value; privacy text is the group description',async()=>{
 const h=clientHost();const rt=await h.ready();
 const manifest=JSON.parse(readFileSync('plugins/valenced-transcript/manifest.json','utf8'));
 assert.equal(row(h,'About and diagnostics').subLabel,`v${manifest.version}`);assert.equal(rows(h).some(r=>r.label==='Discord build'),false);
 rt.toggle('openStatus');
 assert.equal(row(h,'Verification').subLabel,'Not yet verified on a device');assert.equal(row(h,'Discord build').subLabel,'Supported');assert.equal(row(h,'Limits').subLabel,'8 MiB, 5 min');
 assert.equal(row(h,'Consents in effect').subLabel,'None');await rt.consent.set('external',true);assert.equal(row(h,'Consents in effect').subLabel,'Sending');
 assert.match(row(h,'License').subLabel,/GPL-3\.0/);
 const about=render(h).filter(x=>x.type==='Group').map(x=>String(x.props.description??'')).find(d=>/not on this device/.test(d));
 assert.match(about,/processed by ElevenLabs/);assert.match(about,/cleared when the app goes to the background/);
 h.stop();await tick();
});

test('saving progress is a plain row; real consent failures are danger rows in the status group',async()=>{
 const h=clientHost();const rt=await h.ready();rt.toggle('openAuto');let release;h.beforeSave(()=>new Promise(r=>release=r));
 const done=rt.auto.configure({incoming:true,ownReplies:false});await tick();
 assert.match(rt.diagnostics.autoStatus,/Consents are being saved/);assert.equal(rt.diagnostics.autoProblem,'');
 const saving=row(h,'Saving');assert(saving);assert.notEqual(saving.variant,'danger');
 release();await done;assert.equal(rt.diagnostics.autoStatus,'');assert.equal(row(h,'Saving'),undefined);h.beforeSave(async()=>{});
 h.failStorage(true);await assert.rejects(rt.auto.configure({incoming:false,ownReplies:false}));
 assert(rows(h).some(r=>r.label==='Not saved'&&r.variant==='danger'&&/Consents not saved/.test(r.subLabel)));
 h.failStorage(false);
 // per-source ui errors: another section cannot clear this one
 rt.setUiError('synthetic key failure','key');rt.setUiError('','auto');assert.equal(rt.diagnostics.uiError,'synthetic key failure');
 rt.setUiError('','key');assert.equal(rt.diagnostics.uiError,'');
 h.stop();await tick();
});

test('sheet: cost note directly above Transcribe names the selected provider; double-billing warning unchanged',async()=>{
 const h=clientHost();const rt=await h.ready();const record=h.voice(2);h.records.set(`1/${record.id}`,record);
 const render=await openSheet(h,record);
 assert(buttonsOf(render).some(b=>b.text==='Allow sending to ElevenLabs'));assert(!buttonsOf(render).some(b=>b.text.startsWith('Transcribe')));
 buttonsOf(render).find(b=>b.text==='Allow sending to ElevenLabs').onPress();await tick();
 const idx=render().findIndex(x=>x.type==='Button'&&x.props.text==='Transcribe');assert(idx>0);
 const above=render()[idx-1];assert.equal(above.type,'Text');assert.match(textOf(above),/ElevenLabs/);assert.match(textOf(above),/[Cc]ost/);
 const warning=()=>render().filter(x=>x.type==='Text'&&textOf(x)===WARNING);
 assert.equal(warning().length,0);rt.engine.wasAttempted=()=>true;
 assert.equal(warning().length,1);assert.equal(warning()[0].props.accessibilityRole,'alert');assert.equal(warning()[0].props.color,'text-feedback-warning');
 await rt.selectProvider('groq');await rt.setKey('synthetic_groq_key_444444');await rt.consent.set('external',true);
 assert(render().some(x=>x.type==='Text'&&/sends the audio of this voice message to Groq/.test(textOf(x))));
 h.stop();await tick();
});

test('sheet: publish wording and small clear action; publish consent still explicit',async()=>{
 const h=clientHost();const rt=await h.ready();const own=h.voice(2,true);h.records.set(`1/${own.id}`,own);
 await rt.consent.set('external',true);rt.engine.cached=()=>'manual transcript';
 const render=await openSheet(h,own);
 assert(buttonsOf(render).some(b=>b.text==='Allow publishing my transcripts'));assert(!buttonsOf(render).some(b=>b.text==='Publish as reply'));
 const clear=buttonsOf(render).find(b=>b.text==='Clear local transcripts');assert.equal(clear.size,'sm');assert.equal(clear.variant,'tertiary');
 await rt.consent.set('publish',true);assert(buttonsOf(render).some(b=>b.text==='Publish as reply'));
 h.stop();await tick();
});

test('key sheet: masked input with an accessible label naming the provider; wording stays consistent on cost',async()=>{
 const h=clientHost();const rt=await h.ready();
 const sheet=await settingsSheet(h,'API key');const input=sheet().find(x=>x.type==='TextInput');assert(input);
 assert.equal(input.props.secureTextEntry,true);assert.equal(input.props.importantForAutofill,'no');assert.match(String(input.props.accessibilityLabel),/ElevenLabs API key/);
 assert(sheet().some(x=>x.type==='Text'&&/Android Keystore/.test(textOf(x))));
 rt.toggle('openAuto');const groups=render(h).filter(x=>x.type==='Group').map(x=>String(x.props.description??''));
 const all=[...rows(h).map(r=>String(r.subLabel??'')),...switches(h).map(s=>String(s.subLabel??'')),...groups].join('\n');
 assert.equal(/billed/.test(all),false);assert.match(all,/cost possible/i);
 h.stop();await tick();
});
