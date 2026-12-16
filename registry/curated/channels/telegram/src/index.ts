// @ts-nocheck
/**
 * @fileoverview Telegram Channel Extension for AgentOS.
 *
 * Provides a bidirectional messaging channel adapter using grammY,
 * plus ITool descriptors for programmatic message sending.
 *
 * @module @framers/agentos-ext-channel-telegram
 */

import type { ExtensionContext, ExtensionPack } from '@framers/agentos';
import {
  TelegramService,
  TELEGRAM_BUSINESS_UPDATE_TYPES,
  allowedUpdatesWithoutBusiness,
  isTelegramTokenRejected,
  type TelegramChannelConfig,
  type TelegramServiceLogger,
} from './TelegramService';
import {
  TelegramChannelAdapter,
  CHANNEL_AUTH_FAILED_CODE,
  type ChannelAuthFailedData,
} from './TelegramChannelAdapter';
import { TelegramSendMessageTool } from './tools/sendMessage';
import { TelegramSendMediaTool } from './tools/sendMedia';
import { PACKAGE_VERSION } from './packageVersion.js';

export interface TelegramChannelOptions {
  botToken?: string;
  botTokenEnv?: string;
  webhookUrl?: string;
  pollingTimeout?: number;
  defaultParseMode?: 'Markdown' | 'MarkdownV2' | 'HTML';
  rateLimit?: { maxRequests: number; windowMs: number };
  priority?: number;
  /** Send-only mode — no polling, no webhook. Avoids 409 Conflict errors. */
  sendOnly?: boolean;
  /**
   * Turn Telegram Business updates off (see `TelegramChannelConfig.dropBusinessUpdates`).
   * Defaults to true when the environment sets `TELEGRAM_BUSINESS_UPDATES=off`.
   */
  dropBusinessUpdates?: boolean;
  /**
   * The Bot API server's address, without a trailing slash (see
   * `TelegramChannelConfig.apiRoot`). Defaults to the environment's
   * `TELEGRAM_API_ROOT`, then to `https://api.telegram.org`.
   */
  apiRoot?: string;
}

function resolveBotToken(options: TelegramChannelOptions, secrets?: Record<string, string>): string {
  if (options.botToken) return options.botToken;

  // Check secrets map from registry
  if (secrets?.['telegram.botToken']) return secrets['telegram.botToken'];

  // Environment variable fallback
  const envName = options.botTokenEnv ?? 'TELEGRAM_BOT_TOKEN';
  const envValue = process.env[envName];
  if (envValue) return envValue;

  // Common variations
  for (const v of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_TOKEN']) {
    if (process.env[v]) return process.env[v]!;
  }

  throw new Error(
    'Telegram bot token not found. Provide via options.botToken, secrets["telegram.botToken"], or TELEGRAM_BOT_TOKEN env var.',
  );
}

export function createExtensionPack(context: ExtensionContext): ExtensionPack {
  const options = (context.options ?? {}) as TelegramChannelOptions & { secrets?: Record<string, string> };
  const botToken = resolveBotToken(options, options.secrets);

  const config: TelegramChannelConfig = {
    botToken,
    webhookUrl: options.webhookUrl,
    pollingTimeout: options.pollingTimeout,
    defaultParseMode: options.defaultParseMode ?? 'HTML',
    rateLimit: options.rateLimit ?? { maxRequests: 30, windowMs: 1000 },
    sendOnly: options.sendOnly,
    dropBusinessUpdates: options.dropBusinessUpdates ?? process.env.TELEGRAM_BUSINESS_UPDATES === 'off',
    logger: context.logger,
    apiRoot: options.apiRoot || process.env.TELEGRAM_API_ROOT || undefined,
  };

  const service = new TelegramService(config);
  const adapter = new TelegramChannelAdapter(service);
  const sendMessageTool = new TelegramSendMessageTool(service);
  const sendMediaTool = new TelegramSendMediaTool(service);

  const priority = options.priority ?? 50;

  return {
    name: '@framers/agentos-ext-channel-telegram',
    version: PACKAGE_VERSION,
    descriptors: [
      { id: 'telegramChannelSendMessage', kind: 'tool', priority, payload: sendMessageTool },
      { id: 'telegramChannelSendMedia', kind: 'tool', priority, payload: sendMediaTool },
      { id: 'telegramChannel', kind: 'messaging-channel', priority, payload: adapter },
    ],
    onActivate: async () => {
      await service.initialize();
      // Wire adapter event listeners after service is running
      await adapter.initialize({ platform: 'telegram', credential: botToken });
      context.logger?.info('[TelegramChannel] Extension activated');
    },
    onDeactivate: async () => {
      await adapter.shutdown();
      await service.shutdown();
      context.logger?.info('[TelegramChannel] Extension deactivated');
    },
  };
}

export {
  TelegramService,
  TelegramChannelAdapter,
  TelegramSendMessageTool,
  TelegramSendMediaTool,
  TELEGRAM_BUSINESS_UPDATE_TYPES,
  allowedUpdatesWithoutBusiness,
  isTelegramTokenRejected,
  CHANNEL_AUTH_FAILED_CODE,
};
export type { TelegramChannelConfig, TelegramServiceLogger, ChannelAuthFailedData };
export { TELEGRAM_MESSAGE_LIMIT, TELEGRAM_CAPTION_LIMIT } from './channelPost';
export type {
  TelegramChannelTarget,
  TelegramChannelAccess,
  TelegramChannelRefusal,
  TelegramChannelCheck,
  TelegramChannelPost,
  TelegramChannelPostResult,
} from './channelPost';
export default createExtensionPack;
