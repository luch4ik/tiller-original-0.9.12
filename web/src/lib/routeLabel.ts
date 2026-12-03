/**
 * How a model route is named in the chrome. Lives apart from the sheets so
 * the top bar can name the route without loading the model picker.
 */
import { tr } from './i18n';
import type { ModelChoice } from './protocol';

function routeModelName(label: string): string {
  return label.split('/').at(-1)!.replace(/glm[- ]?5\.3/i, 'GLM-5.3');
}

export function routeTitle(model: ModelChoice): string {
  if (model.provider === 'hermes') {
    const name = routeModelName(model.label);
    return /^hermes\b/i.test(name) ? name : `Hermes · ${name}`;
  }
  if (model.provider === 'claude') return 'Claude Code';
  if (!model.provider) return `Codex · ${model.label}`;
  return model.label;
}

export function routeSubtitle(model: ModelChoice): string {
  if (model.provider === 'hermes') return tr('Chat, tools and memory');
  if (model.provider === 'claude') return tr('Agent route · Claude engine');
  if (!model.provider) return tr('Agent route · Codex native access');
  return model.upstream ? `Direct AI-proxy · ${model.upstream}` : 'Direct AI-proxy model';
}
