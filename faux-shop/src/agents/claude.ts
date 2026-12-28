// The one place the shop calls Claude
import type Anthropic from '@anthropic-ai/sdk';

export const MODEL = 'claude-sonnet-5-6';

/** Claude declined to answer. */
export class ClaudeRefusal extends Error {}

/**
 * Ask Claude and return the text of the reply. The model thinks before it
 * writes: thinking counts toward max_tokens, and comes back as blocks of its own
 * ahead of the text.
 */
export async function askClaude(
  client: Anthropic,
  request: { system: string; messages: Anthropic.MessageParam[]; maxTokens: number }
): Promise<string> {
  const response = await client.messages.create({
    model: MODEL,
    max_tokens: request.maxTokens,
    system: request.system,
    messages: request.messages,
    output_config: { effort: 'low' },
  });
  if (response.stop_reason === 'refusal') {
    throw new ClaudeRefusal('Claude declined to answer');
  }
  const text = response.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('');
  if (!text) throw new Error(`Claude replied without text (${response.stop_reason})`);
  return text;
}
