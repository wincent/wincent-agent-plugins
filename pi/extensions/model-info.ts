/**
 * Model Info Extension
 *
 * Injects a small block into the system prompt on every turn that names
 * the Pi version, active model (provider + id + display name), and active
 * thinking level.
 *
 * Use case: skills that need accurate self-attribution. The `git-commit`
 * and `jj-commit` skills derive their `Co-Authored-By` trailer from the
 * model identity; without this extension they fall back to a generic
 * `AI Assistant <noreply@example.com>` line.
 *
 * The block is regenerated on every turn (`before_agent_start` runs once
 * per user prompt), so `/model` swaps and thinking-level changes via
 * `/thinking` are reflected live without restart.
 *
 * Note: Pi 1.9.1 added model info to the system prompt in:
 *
 * - https://github.com/earendil-works/pi/commit/9a71cb5697b0e2089daac856ca9961d21c15514f
 *
 * but it does not include the thinking level or Pi version, so we're keeping
 * this extension around for now.
 */

import {type ExtensionAPI, VERSION} from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
  pi.on('before_agent_start', async (event, ctx) => {
    const model = ctx.model;
    const thinking = pi.getThinkingLevel();

    const lines = ['## Pi runtime', '', `- Pi version: \`${VERSION}\``];
    if (model) {
      lines.push(
        `- Active model: \`${model.provider}/${model.id}\` (${model.name})`,
      );
    } else {
      lines.push('- Active model: unknown');
    }
    lines.push(`- Active thinking level: \`${thinking}\``);

    return {
      systemPrompt: event.systemPrompt + '\n\n' + lines.join('\n') + '\n',
    };
  });
}
