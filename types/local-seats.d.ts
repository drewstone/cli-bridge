import { localHarnesses, type Config } from './config.js';
import { type OpenCodeProbe } from './opencode-reads.js';
export interface LocalSeat {
    harness: typeof localHarnesses[number][1] | 'grok';
    provider: string | null;
    /** Native configured default, never a served model identity. */
    defaultModel?: string;
    status: 'authenticated' | 'configured' | 'signed_out' | 'missing' | 'unknown';
    /** `free`: the harness's own catalog prices this exact model at zero and it needs no credential. */
    authMode: 'subscription' | 'free' | 'api_key' | 'unknown';
    /** `plan_key`: the stored key belongs to a flat-rate plan in the Bridge's plan-keyed provider table; `authMode` is `subscription`. */
    credential?: 'plan_key';
    source: 'native_status' | 'native_store' | 'native_catalog';
    fix?: string;
}
export interface LocalSeatOptions {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    model?: string;
    flags?: readonly string[];
    /** Resolve this native provider only; omitted retains aggregate harness inventory. */
    provider?: string;
    harnesses?: readonly LocalSeat['harness'][];
    config?: Config;
    timeoutMs?: number;
    signal?: AbortSignal;
}
/** Query local login state without an inference, refresh, or credential in the returned value. */
export declare function detectLocalSeats(options?: LocalSeatOptions): Promise<LocalSeat[]>;
/** The providers OpenCode's own resolved configuration declares, and its configured default model. */
export interface OpenCodeConfig {
    model?: string;
    /** `key`: the provider's resolved options carry a non-empty `apiKey`. The key itself never leaves `readOpenCodeConfig`. */
    providers: Map<string, {
        key: boolean;
    }>;
}
/**
 * OpenCode's own answer for its effective configuration (`opencode debug config`): every config layer and `{env:...}`
 * reference resolved the way a turn resolves them. A Tangle Sandbox writes its provider there (an OpenAI-compatible
 * Router endpoint whose key is an environment reference), so no credential store entry exists for it.
 */
export declare function readOpenCodeConfig(probe: OpenCodeProbe): Promise<OpenCodeConfig>;
/** Read Gemini's selected native auth mode without retrieving a key from its keychain. */
export declare function geminiLoginState(home: string, env: NodeJS.ProcessEnv): Promise<Pick<LocalSeat, 'status' | 'authMode'>>;
