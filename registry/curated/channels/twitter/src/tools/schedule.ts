import type { TwitterService } from '../TwitterService.js';

/**
 * @deprecated Use a durable scheduler to invoke the posting API when due.
 * Kept for callers that import the tool or look up its descriptor.
 */
export class TwitterScheduleTool {
  readonly id = 'twitterSchedule';
  readonly name = 'twitterSchedule';
  readonly displayName = 'Schedule Tweet (disabled)';
  readonly description = 'Scheduling is disabled. Use a durable scheduler.';
  readonly category = 'social';
  readonly version = '0.1.0';
  readonly hasSideEffects = false;

  readonly inputSchema = {
    type: 'object' as const,
    properties: {
      text: { type: 'string', description: 'Tweet text' },
      scheduledAt: { type: 'string', description: 'ISO 8601 timestamp for when to post' },
      mediaPath: { type: 'string', description: 'Optional media file path' },
    },
    required: ['text', 'scheduledAt'],
  };

  constructor(_service: TwitterService) {}

  async execute(_args: { text: string; scheduledAt: string; mediaPath?: string }): Promise<{ success: boolean; data?: any; error?: string }> {
    return { success: false, error: 'Scheduling is disabled. Use a durable scheduler to post when due.' };
  }
}
