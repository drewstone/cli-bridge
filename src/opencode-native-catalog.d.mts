export function readOpenCodeCatalogModel(output: string, provider: string, model: string): Record<string, unknown> | undefined;
export function openCodeCatalogModelIsFree(row: Record<string, unknown> | undefined): boolean;
export const OPENCODE_PUBLIC_CHAT_ENDPOINT: string;
export function isNativeOpenCodeFreeModel(row: Record<string, unknown> | undefined, exact: string): boolean;
export function assertOpenCodePublicFreeModel(exact: string, signal?: AbortSignal): Promise<void>;
