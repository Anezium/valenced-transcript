# Valenced Transcript

> `0.3.5`: DM and Group DM support (long-press menu insertion across multi-group/mixed action sheets and active DM channel detection for automatic transcription), on top of multi-provider STT, per-provider model picker, per-provider settings and the redesigned settings screen. New plugin id `anezium.valenced-transcript`; the old `anezium.elevenlabs-transcription` entry stays in the index at `0.2.2`.

## Providers

| Provider | Default model | Model list refresh | Request |
| --- | --- | --- | --- |
| ElevenLabs | `scribe_v3` | no (curated list + custom ID) | multipart, `xi-api-key` |
| Google Gemini | `gemini-transcribe-1` | yes, `v1beta/models` | Transcribe models: Interactions API (`v1beta/interactions`); others: `generateContent`; inline base64 audio, `x-goog-api-key` |
| OpenAI | `gpt-4o-transcribe` | yes, `/v1/models` filtered to transcription models | multipart, Bearer |
| Groq | `whisper-large-v3-turbo` | yes | OpenAI-compatible multipart, Bearer |
| Mistral | `voxtral-mini-latest` | yes | multipart, Bearer |
| Deepgram | `nova-3` | no (curated list + custom ID) | raw audio body, `Token` |

Each provider has its own encrypted key slot in the Android vault (new plugin id `anezium.valenced-transcript`: keys from the old `anezium.elevenlabs-transcription` plugin are not carried over). Only the selected provider's key is loaded into memory. The model picker lists curated models; "Refresh list" asks the provider which models the saved key can use (a read-only GET, no audio); a custom model ID can also be typed. Switching provider turns off sending and automation for the new company; each provider keeps its own consents and automation, restored when you switch back (same Discord account, key still saved). Model IDs change often: the curated lists are a starting point, the refresh is the source of truth. Tested on a Galaxy S23 (Discord 352.6): install, key vault, settings, ElevenLabs transcription and publishing. The other providers have not been tested against the real API.

Settings layout (mockups in `design/settings-mockups.html`): a status row, then Transcription service (Provider, Model, API key, Send audio to …), Manual transcription, Automatic transcription (collapsed) and About and diagnostics (collapsed). Provider, model and key are edited in bottom sheets.

## 0.2.2 and earlier

Version `0.2.2`, experimental, NOT validated on Android and NOT validated end to end with ElevenLabs/Discord. This release is not a device certification. Versions `0.1.0`, `0.2.0-dev` and `0.2.1` remain available, with their tags and assets untouched.

`0.2.2` redesigns the settings screen following a UI/UX review: a status line that always says what to do next, a single API key row with Add/Replace/Remove, manual and automatic transcription grouped separately, the automatic options and the diagnostics in collapsible sections (the automatic summary row always shows Off / On / Unavailable), and shorter wording in the voice-message sheet. The consent model, limits, native bridge and the double-send warning are unchanged. Developer caveats were moved out of the main screen; a short line “Not yet verified on a device” remains under Status and about. The UI and this README stay in English and the published reply is still labelled `Transcript:`. The version was bumped from `0.2.1` because the host updater offers an update only for a strictly higher version.

## Repository and updates

Keep exactly the index already added in Valenced:

https://raw.githubusercontent.com/Anezium/valenced-transcript/main/index.json

The index lists two plugins: `anezium.valenced-transcript` (channels `latest`, `beta` and `testing` at `0.3.5`) and the old `anezium.elevenlabs-transcription` (still `0.2.2`). They are separate plugins: the old one does not update into the new one; install Valenced Transcript from the repository and remove the old plugin.

Plugin ZIP `0.3.5` (56,413 bytes), SHA256 `507c790620f9ec8b6cef670c4fba9da8996eaa4a05ae0967978d33625aaed099`:
https://github.com/Anezium/valenced-transcript/releases/download/v0.3.5/anezium.valenced-transcript@0.3.5.zip An older install from a file may not follow the repository: check its source in the plugin settings.

In Settings > Valenced > Plugins, refresh the repositories, then check the proposed update and confirm it. A reload may be necessary. None of these steps has been performed on a phone for this publication; the exact presentation depends on the host.

Alternative, plugin ZIP without extraction:
https://github.com/Anezium/valenced-transcript/releases/download/v0.2.2/anezium.elevenlabs-transcription@0.2.2.zip

The source ZIP is NOT installable as a plugin. SHA256 of the plugin ZIP (47,328 bytes):
`fcf170039e2a02f5bce0c9503cea040173933dfdf62a9f3e3f99b8449e774ec1`.

## Target and native bridge

Discord `352.6 (35220600000000) - canaryRelease`, details `App: 352.6 (352206) canaryRelease`. Target Valenced source `d3e17fe0416c3dc5f4b4d783b465eeb4a99caec1`, API `1.0.0`. Dependencies are strict: `discord =352.6`, `valenced.api =1.0.0`, complemented by runtime guards and module uniqueness/shape checks.

The same ZIP includes `index.js` AND `transcript.jar` containing DEX. The manifest declares `dist.android.path` and `dist.android.class`; the official loader can load this PluginBuilder from an external plugin. No modified APK or separately installed bridge is required by this source contract. This is NOT proof that this bridge runs on the user's phone. Missing bridge, context or expected module = fail closed, with no plaintext fallback storage.

## Features and consents

- Key: hidden field in the settings, saved/deleted through the Android bridge; AES-256-GCM, non-exportable AndroidKeyStore key, ciphertext/IV in noBackupFilesDir via AtomicFile. Never give your key in a chat/report. Persistence after an Android process kill remains to be verified on a device.
- Manual action kept for an existing voice message, with consent to external processing/cost. Insertion into the native group is refused if its structure is not recognized; actual position/icon not validated.
- Automation is off by default. Separate explicit consents for transfer/cost and for publishing your own transcripts. Saving the key does not enable these consents and does not verify the key with the provider.
- New voice messages in the selected channel only; no history collection and no catch-up. Others' messages: rendered locally in the chat, never published by the plugin. Your SENT voice messages: text reply referencing the original in the original channel after explicit activation, mentions disabled. Published replies start with `Transcript:`.
- Bounded queue, permission check before cost and sending, durable deduplication. At most one automatic attempt, NO exactly-once delivery guarantee. Journal limited to 1024 reservations; a full journal = fail closed, with no automatic rotation.

## Privacy and limits

A local result is not local processing: the audio is sent to the selected provider (ElevenLabs, Google, OpenAI, Groq, Mistral or Deepgram), potentially paid. Retention/cost depending on the provider plan; no zero-retention promise. Permission from the people concerned is required. Application caps: 8 MiB / 5 minutes; in-memory cache of 10 results, automatic queue of 8 pending + 1 active, 3 attempts/minute.

Keystore protection concerns data at rest, not isolation between plugins of the same UID/process, nor a hardware guarantee. The key stays in memory during processing. Cache cleanup in finally and at startup; a failed purge = fail closed. No Discord token is added to the audio/STT transport. The RN/XHR transport guarantees neither prior native blocking of every redirect nor a strict memory cap before allocation.

Background, stop, key/account/channel change or revocation invalidate in-flight jobs. A request already sent cannot be recalled; cost or publication already committed remain possible. If the disk refuses a revocation, it holds for the session but the old consents may reappear after a crash/restart: the UI warns, retry before leaving. Do not automatically resend an uncertain reply.

## Verification and caveats

Rebuild of the exact candidate: typecheck, 56 TS tests, 59 tests of the real bundle with a synthetic host, 2 extra UI probes, 41 JVM assertions, compilation against the real host API, Kotlin and D8 successful. Vendor/secrets audit and Fable provenance verified; npm audit with no reported vulnerability. A pattern scan is not absolute proof of the absence of secrets. All of these checks were re-run for 0.2.2 with `npm run verify` (typecheck, 56 TS tests, 59 real-bundle tests, 41 JVM assertions, native build against the pinned host source, deterministic package).

UI actually generated by `claude-fable-5-1` / effort high with no substitution; its run ended on HTTP429, not on a final success. Fixes and the build were verified independently. The 0.2.1 texts are an English translation of that UI; 0.2.2 reworks the settings screen after a separate read-only UI/UX review.

NOT verified: AndroidKeyStore/AtomicFile on a device, real Android stop/reload, menu 352.6, visual/mobile/TalkBack rendering, real client hooks and an actual Discord reply. No device install, user audio, paid STT call or Discord POST was run in this publication. Synthetic tests prove none of these points. Final v0.2 validation remains open; any real test requires a separate agreement.

## Stopping and rollback

Disable the automatic modes, then use “Remove key” (Settings > API key; it also cancels transfers and clears local transcripts) before uninstalling the plugin. The vault and the Keystore alias may survive uninstalling the plugin alone. No forensic erasure promise. Clear the clipboard if a result was copied; messages already published are not removed automatically.

The `legacy` channel keeps 0.1.0, as well as the original download:
https://github.com/Anezium/valenced-transcript/releases/download/v0.1.0/anezium.valenced-transcript@0.1.0.zip

A downgrade may require manual version selection depending on the host; it is not tested here. Do not delete data to work around an error.

## Build and sources

Node >=22.18 (verified 22.21.1), Python >=3.11. Local toolchain only, see V020_TECHNICAL.md and scripts/setup-native.py for versions/hashes/licenses. Obtain the official Valenced source at the target commit and set VALENCED_SOURCE to its checkout.

    python3 scripts/setup-native.py
    npm ci --ignore-scripts --legacy-peer-deps
    npm run verify
    node scripts/audit-dev.mjs
    npm audit --audit-level=high

Output: `dist/anezium.valenced-transcript@0.2.2.zip`. `verify` does not modify the public index. The official CLI generates the index from the ZIPs and the explicit channels in repo.config.json. PREVIEW_020.md documents the distribution checks. V020_TECHNICAL.md and V020_DIAGNOSTIC.md keep the history of the steps, not the current authorization state; these engineering documents are still in French.

GPL-3.0-only, without warranty; attributions in NOTICE, external APIs and pinned vendored sources. No official affiliation with Discord, Valenced, ElevenLabs, Google, OpenAI, Groq, Mistral AI or Deepgram.
