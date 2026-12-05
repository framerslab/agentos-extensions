import { afterEach, expect, it, vi } from 'vitest';
import { TelegramBotService } from '../src/services/telegramBot';

afterEach(() => vi.unstubAllGlobals());

it('sends a message through the SDK fetch transport without starting a poller', async () => {
  const message = { message_id: 12, chat: { id: 34 }, date: 123, text: 'fixture message' };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ ok: true, result: message }));
  vi.stubGlobal('fetch', fetch);
  const service = new TelegramBotService({
    botToken: '123:fixture-token',
    defaultParseMode: 'HTML',
    enableTypingAction: false,
    rateLimit: { maxRequests: 5, windowMs: 1000 },
    sendOnly: true,
  });

  await service.initialize();
  await expect(service.sendMessage({ chatId: 34, text: 'fixture message', replyToMessageId: 8 })).resolves.toEqual(message);
  expect(fetch).toHaveBeenCalledTimes(1);
  const request = new Request(...fetch.mock.calls[0]);
  expect(request.url).toMatch(/\/sendMessage$/);
  const body = await request.formData();
  expect(body.get('text')).toBe('fixture message');
  expect(JSON.parse(String(body.get('reply_parameters')))).toEqual({ message_id: 8 });
});
