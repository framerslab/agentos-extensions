// Compile a consumer against the package entry point after the build: the Mastodon package's count and instance
// limits are accepted as they are, and the count and fit exports carry their declared types.
import { countMastodonCharacters, type MastodonInstanceLimits } from '@framers/agentos-ext-channel-mastodon';
import {
  countText,
  fitText,
  MultiChannelPostTool,
  type CountUnit,
  type FitResult,
  type MastodonCount,
  type SuppliedCounts,
  type TextCount,
} from '@framers/agentos-ext-tool-multi-channel-post';

export function preview(text: string, limits: MastodonInstanceLimits, weighted: (text: string) => number) {
  const mastodon: MastodonCount = { count: countMastodonCharacters, limits };
  const counts: SuppliedCounts = { mastodon, twitter: { count: weighted, limit: 280 } };
  const counted: TextCount = countText(text, { network: 'mastodon', spoilerText: 'Spoiler' }, counts);
  const fitted: FitResult = fitText(
    { required: 'Launch:', optional: text, links: ['https://example.com/'], omission: '...' },
    { network: 'twitter' },
    counts,
  );
  const unit: CountUnit = fitted.unit;
  const left: string = fitted.omitted.text;
  new MultiChannelPostTool().setSuppliedCounts(counts);
  return { counted, fitted, unit, left };
}
