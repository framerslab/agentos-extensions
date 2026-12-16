// Compile a consumer against the package entry point after the build.
import {
  countMastodonCharacters, type MastodonConfig, type MastodonInstanceLimits, MastodonService,
} from '@framers/agentos-ext-channel-mastodon';

async function preview(credentials: MastodonConfig, text: string) {
  const result = await new MastodonService().verifyAccount(credentials);
  if (result.outcome === 'refused') return result;
  const limits: MastodonInstanceLimits = result.limits;
  const remaining: number = limits.maxCharacters - countMastodonCharacters(text, limits);
  const types: readonly string[] = limits.supportedMimeTypes;
  return { remaining, types };
}
