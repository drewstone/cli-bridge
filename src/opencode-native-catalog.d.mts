export function readOpenCodeCatalogModel(output: string, provider: string, model: string): Record<string, unknown> | undefined;
export function openCodeCatalogModelIsFree(row: Record<string, unknown> | undefined): boolean;
export const OPENCODE_PUBLIC_CHAT_ENDPOINT: string;
export function isNativeOpenCodeFreeModel(row: Record<string, unknown> | undefined, exact: string): boolean;
export function assertOpenCodePublicFreeModel(exact: string, signal?: AbortSignal): Promise<void>;
export interface NativeOpenCodeFreeConfig {
  model: string;
  small_model: string;
  enabled_providers: string[];
  provider: Record<string, { whitelist: string[] }>;
  agent: { title: { disable: true } };
}
export function nativeOpenCodeFreeConfig(exact: string): NativeOpenCodeFreeConfig;
export function hasNativeOpenCodeFreeConfig(config: unknown, exact: string): boolean;
export const OPENCODE_ZAI_PLAN_PROVIDER: 'zai-coding-plan';
export const OPENCODE_ZAI_PLAN_ENDPOINT: string;
export function isNativeOpenCodeZaiPlanModel(row: Record<string, unknown> | undefined, exact: string): boolean;
export function nativeOpenCodeScopedConfig(provider: string, exact: string): NativeOpenCodeFreeConfig;
export function hasNativeOpenCodeScopedConfig(config: unknown, provider: string, exact: string): boolean;
