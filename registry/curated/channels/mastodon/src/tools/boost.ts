// @ts-nocheck
import { toolError } from '../failures.js';
import type { MastodonService } from '../MastodonService.js';

export class MastodonBoostTool {
  readonly id = 'mastodonBoost';
  readonly name = 'mastodonBoost';
  readonly displayName = 'Boost Status';
  readonly description = 'Boost (reblog) or unboost a Mastodon status.';
  readonly category = 'social';
  readonly version = '0.1.0';
  readonly hasSideEffects = true;

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      statusId: { type: 'string', description: 'ID of the status to boost' },
      undo: { type: 'boolean', description: 'Set to true to unboost', default: false },
    },
    required: ['statusId'],
  };

  constructor(private service: MastodonService) {}

  async execute(args: { statusId: string; undo?: boolean }): Promise<{ success: boolean; error?: string }> {
    try {
      if (args.undo) {
        await this.service.unboostStatus(args.statusId);
      } else {
        await this.service.boostStatus(args.statusId);
      }
      return { success: true };
    } catch (err: unknown) {
      // Only the package's wording: the server's text can echo the bearer.
      return { success: false, error: toolError(err, args.undo ? 'Could not undo the boost.' : 'Could not boost the status.') };
    }
  }
}
