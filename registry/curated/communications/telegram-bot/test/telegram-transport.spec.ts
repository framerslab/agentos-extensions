import { afterEach, expect, it, vi } from 'vitest';
import { TelegramBotService } from '../src/services/telegramBot';

afterEach(() => vi.unstubAllGlobals());

it('validates the bot and sends a message through the SDK fetch transport', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ ok: true, result: { username: 'fixture_bot' } }))
    .mockResolvedValueOnce(Response.json({
      ok: true,
      result: { message_id: 12, chat: { id: 34 }, date: 123, text: 'fixture message' },
    }));
  vi.stubGlobal('fetch', fetch);
  const service = new TelegramBotService({
    botToken: '123:fixture-token',
    defaultParseMode: 'HTML',
    pollingInterval: 1000,
    maxRetries: 0,
  });

  await service.initialize();
  await expect(service.sendMessage({ chatId: 34, text: 'fixture message', replyToMessageId: 8 })).resolves.toMatchObject({
    success: true,
    messageId: 12,
    chatId: 34,
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  for (const [index, method] of ['getMe', 'sendMessage'].entries()) {
    expect(new Request(...fetch.mock.calls[index]).url).toMatch(new RegExp(`/${method}$`));
  }
  const body = await new Request(...fetch.mock.calls[1]).formData();
  expect(body.get('chat_id')).toBe('34');
  expect(body.get('parse_mode')).toBe('HTML');
  expect(JSON.parse(String(body.get('reply_parameters')))).toEqual({ message_id: 8 });
});
