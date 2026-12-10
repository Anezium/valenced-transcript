import { callNativeMethod } from '@valenced/modules/native';
import { SafeError } from './core.js';
import type { Vault } from './key-state.js';
import { isProvider } from './providers.js';
import type { ProviderId } from './providers.js';
const call = callNativeMethod as unknown as (name: string, args: unknown[]) => Promise<unknown>;
const VAULT_ERROR = 'Android vault unavailable or key invalidated. No plaintext storage. Retry or delete the key before replacing it.';
// One encrypted slot per provider. The native side keeps the 0.2.x ElevenLabs slot as-is.
async function operation(provider: ProviderId, name: string, args: unknown[] = []): Promise<string | null> {
  try {
    const result = await call(`anezium.elevenlabs.vault.${name}`, [provider, ...args]) as { ok?: boolean; key?: unknown };
    if (!result || result.ok !== true) throw new Error();
    if (name === 'load') {
      if (result.key !== null && typeof result.key !== 'string') throw new Error();
      return result.key;
    }
    return null;
  } catch { throw new SafeError('vault', VAULT_ERROR); }
}
export function vaultFor(provider: ProviderId): Vault {
  return {
    load: () => operation(provider, 'load'),
    save: async key => { await operation(provider, 'save', [key]); },
    delete: async () => { await operation(provider, 'delete'); },
  };
}
/** Which providers have a stored key. Existence only: nothing is decrypted. */
export async function savedProviders(): Promise<ProviderId[]> {
  try {
    const result = await call('anezium.elevenlabs.vault.list', []) as { ok?: boolean; providers?: unknown };
    if (!result || result.ok !== true || !Array.isArray(result.providers)) throw new Error();
    return result.providers.filter(isProvider);
  } catch { throw new SafeError('vault', VAULT_ERROR); }
}
export async function reserveAutomaticIdentity(identity: string): Promise<boolean> {
  try {
    const result = await call('anezium.elevenlabs.auto.reserve', [identity]) as { ok?: boolean; reserved?: boolean };
    if (!result || result.ok !== true || typeof result.reserved !== 'boolean') throw new Error();
    return result.reserved;
  } catch { throw new SafeError('journal', 'Durable reservation unavailable or full. No automatic processing.'); }
}
