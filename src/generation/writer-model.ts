import type { PluginBackendContext, PluginModelSpec } from '../../sdk/index.d.ts';
import type { ModelCatalogEntry } from '../../sdk/src/core/contracts/models.d.ts';
import type { GenerationSettings } from './types.ts';

type Catalog = Awaited<ReturnType<PluginBackendContext['inference']['catalog']>>;

export function resolveWriterModel(catalog: Catalog, settings: GenerationSettings): { model: ModelCatalogEntry; spec: PluginModelSpec } {
  // Follow the host's strong slot unless the learner overrides it: writing permanent cards is an explicit, confirmed step.
  const pin = settings.model ? { model: settings.model, thinkingLevel: settings.model.thinkingLevel } : catalog.slots?.strong;
  if (!pin?.model) throw new Error('Set a strong model in LearnHarness settings, or choose a model for Anki Bridge.');
  const pinned = pin.model;
  const model = catalog.models.find(m => m.provider === pinned.provider && m.id === pinned.id);
  if (!model || !catalog.providers.some(p => p.id === model.provider && p.keyPresent)) throw new Error(settings.model ? 'The selected model is unavailable. Choose an available model; no fallback is used.' : 'The strong model slot is unavailable. Fix it in LearnHarness settings or choose a model for Anki Bridge.');
  if (pin.thinkingLevel !== undefined && !model.supportedLevels?.includes(pin.thinkingLevel)) throw new Error(settings.model
    ? `The selected model does not support ${pin.thinkingLevel} reasoning. Choose a supported level or Model default.`
    : `The strong model does not support its configured thinking level (${pin.thinkingLevel}). Fix it in LearnHarness settings or choose an override.`);
  const spec: PluginModelSpec = { provider: pinned.provider, id: pinned.id, ...(pin.thinkingLevel !== undefined ? { thinkingLevel: pin.thinkingLevel } : {}) };
  return { model, spec };
}

export function resolveConfirmedModel(catalog: Catalog, spec: { provider: string; id: string; thinkingLevel?: string }): { model: ModelCatalogEntry; spec: PluginModelSpec } {
  const model = catalog.models.find(m => m.provider === spec.provider && m.id === spec.id);
  if (!model || !catalog.providers.some(p => p.id === model.provider && p.keyPresent)
    || (spec.thinkingLevel !== undefined && !(model.supportedLevels as readonly string[] | undefined)?.includes(spec.thinkingLevel))) {
    throw new Error('The confirmed model is no longer available. Keep the original and start a new rewrite.');
  }
  const confirmed: PluginModelSpec = { provider: spec.provider, id: spec.id, ...(spec.thinkingLevel !== undefined ? { thinkingLevel: spec.thinkingLevel as PluginModelSpec['thinkingLevel'] } : {}) };
  return { model, spec: confirmed };
}
