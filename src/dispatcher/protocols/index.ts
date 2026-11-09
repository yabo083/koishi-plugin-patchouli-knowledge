/**
 * 协议注册表与端点归一化。
 *
 * 新增协议：实现 `ModelProtocol` 并在 `MODEL_PROTOCOLS` 增加一行，
 * 同时扩展 `ProtocolId` 联合类型与配置 Schema 的枚举。
 * 未知 / 缺失的 id 一律回退到 `responses`，不会因配置漂移阻断沉淀。
 */

import { chatCompletionsProtocol, chatCompletionsUrl } from './chat-completions';
import { responsesProtocol, responsesUrl } from './responses';
import type { ModelProtocol, ProtocolId } from './types';

export * from './types';
export { chatCompletionsProtocol, chatCompletionsUrl } from './chat-completions';
export { responsesProtocol, responsesUrl, RESPONSES_SCHEMA_NAME } from './responses';

export const DEFAULT_DISPATCHER_BASE_URL = 'https://api.openai.com/v1';

/** 已注册协议；键即配置值。 */
export const MODEL_PROTOCOLS: Readonly<Record<ProtocolId, ModelProtocol>> = {
  responses: responsesProtocol,
  'chat-completions': chatCompletionsProtocol,
};

export const DEFAULT_PROTOCOL_ID: ProtocolId = 'responses';

export function isProtocolId(value: unknown): value is ProtocolId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(MODEL_PROTOCOLS, value);
}

/** 按 id 取协议；未知 id 回退默认协议。 */
export function resolveProtocol(id?: string): ModelProtocol {
  return isProtocolId(id) ? MODEL_PROTOCOLS[id] : MODEL_PROTOCOLS[DEFAULT_PROTOCOL_ID];
}

/**
 * 归一化 baseURL：允许 `https://host/v1`、`.../v1/`、完整 `/chat/completions`
 * 或完整 `/responses`，统一去掉端点后缀与尾斜杠。
 */
export function normalizeBaseURL(baseURL?: string): string {
  const raw = (baseURL ?? '').trim() || DEFAULT_DISPATCHER_BASE_URL;
  const withoutSlash = raw.replace(/\/+$/u, '');
  const withoutEndpoint = withoutSlash.replace(/\/(chat\/completions|responses)$/u, '');
  return withoutEndpoint.replace(/\/+$/u, '') || DEFAULT_DISPATCHER_BASE_URL;
}

/** 协议对应的实际请求 URL（自检 / 诊断展示用）。 */
export function protocolUrl(protocol: ModelProtocol, baseURL?: string): string {
  return protocol.url(normalizeBaseURL(baseURL));
}
