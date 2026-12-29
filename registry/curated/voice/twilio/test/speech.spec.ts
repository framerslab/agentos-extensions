/** A prompt spoken into a live Twilio call does not end the call: the conversation goes back to its media stream. */
import { describe, expect, it, vi } from 'vitest';
import { TwilioVoiceProvider, TwilioVoiceService } from '../src/index';

const STREAM = 'wss://host.example/media';

async function conversation(mode: 'conversation' | 'notify' = 'conversation') {
  const service = new TwilioVoiceService({ accountSid: 'AC1', authToken: 'token', fromNumber: '+15550100' });
  const created = vi.spyOn(service, 'createCall').mockResolvedValue({ sid: 'CA1' } as never);
  const updated = vi.spyOn(service, 'updateCall').mockResolvedValue();
  const provider = new TwilioVoiceProvider(service);
  await provider.initiateCall({
    callId: 'call-1', toNumber: '+15550199', fromNumber: '+15550100', webhookUrl: 'https://host.example/twilio', mode,
    ...(mode === 'conversation' ? { mediaStreamUrl: STREAM, mediaStreamToken: 'a&b' } : { message: 'Your order is ready.' }),
  } as never);
  const spoken = async (input: Record<string, unknown> = {}) => {
    await provider.playTts({ providerCallId: 'CA1', text: 'One <moment>', ...input } as never);
    return (updated.mock.calls.at(-1)![1] as { twiml: string }).twiml;
  };
  return { created, provider, spoken, updated };
}

describe('a prompt spoken into a live call', () => {
  it('is followed by the conversation\'s own stream, every time', async () => {
    const { created, spoken } = await conversation();
    const opened = (created.mock.calls[0]![4] as string).match(/<Connect>[\s\S]*<\/Connect>/)![0];
    for (let turn = 0; turn < 2; turn += 1) {
      const twiml = await spoken();
      expect(twiml).toContain('One &lt;moment&gt;</Say>');
      expect(twiml.slice(twiml.indexOf('</Say>'))).toContain(opened);
      expect(twiml).not.toContain('<Hangup');
    }
    expect(opened).toContain(`${STREAM}?token=a%26b`);
  });

  it('is followed by a redirect where the caller names where to go on', async () => {
    const { spoken } = await conversation();
    const twiml = await spoken({ continuationUrl: 'https://host.example/next?a=1&b=2' });
    expect(twiml).toContain('<Redirect method="POST">https://host.example/next?a=1&amp;b=2</Redirect>');
    expect(twiml).not.toContain('<Connect>');
  });

  it('leaves a notify call as it was: the message, then the end of the call', async () => {
    const { created } = await conversation('notify');
    expect(created.mock.calls[0]![4]).toMatch(/Your order is ready\.<\/Say>\s*<Hangup\/>/);
  });
});
