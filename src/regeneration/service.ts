import { createHash, randomUUID } from 'node:crypto';
import type { PluginBackendContext, PluginModelSpec } from '../../sdk/index.d.ts';
import type { PluginTaskSnapshot, PluginWorkerStartOptions } from '../../sdk/src/core/plugin-workers.d.ts';
import type { DeliveryService, PublicSnapshot } from '../anki/delivery.ts';
import type { StateStore } from '../anki/state.ts';
import { isStoredKind, type WriterResult } from '../writer/types.ts';
import { validateResult } from '../writer/validate.ts';
import type { WriterInput } from '../writer/types.ts';
import { indexEarlierRepeats, possibleEarlierRepeat } from '../generation/earlier-repeats.ts';
import { currentRepeat, repeatReference } from '../generation/repeat-reference.ts';
import { assertDistinctReplacement, prepareRegeneration } from './request.ts';
import { canRegenerate, confirmedSettings, regenerationRevision, REWRITE_INSTRUCTION_LIMIT, type Regeneration, type Replacement } from './types.ts';
import type { GenerationSettings } from '../generation/types.ts';

export const REGENERATION_OPERATIONS = ['preflightRegeneration', 'regenerateCard', 'acceptRegeneration', 'keepOriginalCard', 'retryRegenerationResult', 'preflightRewriteAnyway', 'rewriteAnyway'] as const;
export const REWRITE_INPUT_GROWTH_FACTOR = 1.25;
type Operation = typeof REGENERATION_OPERATIONS[number];
export interface RegenerationPreflight {
  preflightId: string;
  model: PluginModelSpec;
  modelName: string;
  followsStrongSlot: boolean;
  inputTokens: number;
  outputTokens: number;
  estimatedCost: number | null;
}
/** settings are frozen into the job; seenSettings detects a settings change before the learner confirms. */
type StoredPreflight =
  | { kind: 'regenerate'; cardId: string; revision: string; instruction: string; spec: PluginModelSpec; settings: GenerationSettings; seenSettings: string; inputTokens: number }
  | { kind: 'rewriteAnyway'; cardId: string; requestId: string; revision: string; spec: PluginModelSpec; settings: GenerationSettings; seenSettings: string; inputTokens: number };
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const activeRequest = (r: Regeneration) => r.status === 'queued' || r.status === 'running';
const binding = (id: string, { input, prompt }: PluginWorkerStartOptions) =>
  createHash('sha256').update(JSON.stringify([id, input, prompt])).digest('hex');

/** Jobs and decisions share delivery's fence. The worker never writes cards. */
export class RegenerationService {
  private readonly lifetime = new AbortController();
  private readonly abort = () => this.lifetime.abort();
  private readonly preflights = new Map<string, StoredPreflight>();
  private driver?: Promise<void>;
  private readonly ctx: PluginBackendContext;
  private readonly store: StateStore;
  private readonly delivery: DeliveryService;

  constructor(ctx: PluginBackendContext, store: StateStore, delivery: DeliveryService) {
    this.ctx = ctx; this.store = store; this.delivery = delivery;
    if (ctx.signal.aborted) this.abort(); else ctx.signal.addEventListener('abort', this.abort, { once: true });
  }
  private active(): void {
    if (this.lifetime.signal.aborted) throw new Error('Anki Bridge is disabled.');
  }
  private find(requestId: string): Regeneration | undefined {
    return this.store.snapshot().regenerations?.find(r => r.requestId === requestId);
  }
  private worker(r: Regeneration): PluginTaskSnapshot | undefined {
    return r.workerBinding ? this.ctx.workers.list().find(w => w.requestId === r.requestId && binding(w.definitionId, w) === r.workerBinding) : undefined;
  }
  private async patch(r: Regeneration, patch: Partial<Regeneration>): Promise<void> {
    await this.delivery.save(s => { Object.assign(s.regenerations!.find(x => x.requestId === r.requestId)!, patch); });
  }
  private cancel(worker: PluginTaskSnapshot | undefined): void {
    if (worker && (worker.status === 'queued' || worker.status === 'running')) {
      try { this.ctx.workers.cancel(worker.id); }
      catch (error) { this.delivery.reportGenerationRecoveryError(error); }
    }
  }
  async activate(): Promise<void> {
    await this.delivery.exclusive(async () => {
      this.active();
      for (const r of this.store.snapshot().regenerations ?? []) {
        if (!activeRequest(r) && r.status !== 'resultPending') continue;
        const worker = this.worker(r);
        if (worker?.status === 'succeeded') await this.recordResult(r, worker);
        else if (activeRequest(r)) {
          this.cancel(worker);
          await this.patch(r, { status: 'failed', error: 'The rewrite was interrupted. Keep the original to start a new rewrite.' });
        }
      }
    }, true);
  }
  private parseInstruction(raw: unknown): string {
    const instruction = raw === undefined ? '' : typeof raw === 'string' ? raw.trim() : undefined;
    if (instruction === undefined || instruction.length > REWRITE_INSTRUCTION_LIMIT || instruction.includes('\0')) {
      throw new Error(`Use a rewrite instruction of at most ${REWRITE_INSTRUCTION_LIMIT} characters.`);
    }
    return instruction;
  }
  private storePreflight(preflightId: string, entry: StoredPreflight, model: ReturnType<typeof prepareRegeneration>['model'],
    outputTokens: number, followsStrongSlot: boolean): RegenerationPreflight {
    if (this.preflights.size >= 32) this.preflights.delete(this.preflights.keys().next().value!);
    this.preflights.set(preflightId, entry);
    return {
      preflightId,
      model: { ...entry.spec },
      modelName: model.name,
      followsStrongSlot,
      inputTokens: entry.inputTokens,
      outputTokens,
      estimatedCost: model.cost ? (entry.inputTokens * model.cost.input + outputTokens * model.cost.output) / 1_000_000 : null,
    };
  }
  async command(name: 'preflightRegeneration' | 'preflightRewriteAnyway', input: unknown): Promise<RegenerationPreflight>;
  async command(name: Exclude<Operation, 'preflightRegeneration' | 'preflightRewriteAnyway'>, input: unknown): Promise<PublicSnapshot>;
  async command(name: Operation, input: unknown): Promise<PublicSnapshot | RegenerationPreflight>;
  async command(name: Operation, input: unknown): Promise<PublicSnapshot | RegenerationPreflight> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected a card rewrite request.');
    const value = input as Record<string, unknown>;
    const allowed = name === 'preflightRegeneration' ? ['id', 'revision', 'instruction']
      : name === 'regenerateCard' ? ['id', 'revision', 'instruction', 'preflightId']
      : name === 'rewriteAnyway' ? ['id', 'requestId', 'preflightId']
      : ['id', 'requestId'];
    if (typeof value.id !== 'string' || Object.keys(value).some(k => !allowed.includes(k))) throw new Error('Invalid card rewrite request.');
    if (name === 'preflightRegeneration' || name === 'preflightRewriteAnyway') {
      this.active();
      const catalog = await this.ctx.inference.catalog();
      return this.delivery.exclusive(async () => {
        this.active();
        const state = this.store.snapshot(), card = state.cards.find(c => c.id === value.id);
        if (!card) throw new Error('Card not found.');
        const seenSettings = JSON.stringify(state.generationSettings);
        const preflightId = randomUUID();
        if (name === 'preflightRegeneration') {
          if (state.regenerations?.some(r => r.cardId === card.id)) throw new Error('This card already has a rewrite request.');
          if (!canRegenerate(card)) throw new Error('Only an unsent draft with no unresolved delivery can be rewritten.');
          const revision = regenerationRevision(card);
          if (value.revision !== revision) throw new Error('This card changed. Refresh Review and start a new rewrite.');
          const instruction = this.parseInstruction(value.instruction);
          const settings = confirmedSettings(state.generationSettings);
          const { model, spec, inputTokens, outputAllowance } = prepareRegeneration(
            state, card, { cardId: card.id, requestId: preflightId, revision, instruction, status: 'queued', settings }, catalog,
          );
          return this.storePreflight(
            preflightId,
            { kind: 'regenerate', cardId: card.id, revision, instruction, spec, settings, seenSettings, inputTokens },
            model, outputAllowance, !state.generationSettings.model,
          );
        }
        const current = state.regenerations?.find(r => r.cardId === card.id);
        if (!current || current.requestId !== value.requestId) throw new Error('This rewrite is no longer current. Refresh Review.');
        if (current.status !== 'repeatSkipped' || !canRegenerate(card) || regenerationRevision(card) !== current.revision) {
          throw new Error('This rewrite cannot be retried. Refresh Review.');
        }
        // Write anyway repeats the skipped job, so it keeps that job's model and writer settings.
        const settings = current.settings ?? confirmedSettings(state.generationSettings);
        const { model, spec, inputTokens, outputAllowance } = prepareRegeneration(
          state, card,
          { cardId: card.id, requestId: preflightId, revision: current.revision, instruction: current.instruction, status: 'queued', writeAnyway: true,
            ...(current.modelSpec ? { modelSpec: current.modelSpec } : {}), settings },
          catalog,
        );
        return this.storePreflight(
          preflightId,
          { kind: 'rewriteAnyway', cardId: card.id, requestId: current.requestId, revision: current.revision, spec, settings, seenSettings, inputTokens },
          model, outputAllowance, !current.modelSpec && !state.generationSettings.model,
        );
      });
    }
    return this.delivery.exclusive(async () => {
      this.active();
      const state = this.store.snapshot(), card = state.cards.find(c => c.id === value.id);
      if (!card) throw new Error('Card not found.');
      const current = state.regenerations?.find(r => r.cardId === card.id);
      if (name === 'regenerateCard') {
        if (current) throw new Error('This card already has a rewrite request.');
        if (!canRegenerate(card)) throw new Error('Only an unsent draft with no unresolved delivery can be rewritten.');
        const preflightId = typeof value.preflightId === 'string' ? value.preflightId : undefined;
        const preflight = preflightId ? this.preflights.get(preflightId) : undefined;
        if (!preflight || preflight.kind !== 'regenerate') throw new Error('Confirm the rewrite again.');
        const revision = regenerationRevision(card);
        const instruction = this.parseInstruction(value.instruction);
        if (preflight.cardId !== card.id || preflight.revision !== revision || preflight.revision !== value.revision
          || preflight.instruction !== instruction || preflight.seenSettings !== JSON.stringify(state.generationSettings)) {
          throw new Error('The rewrite estimate is out of date. Queue the rewrite again.');
        }
        const request: Regeneration = { cardId: card.id, requestId: randomUUID(), revision, instruction, status: 'queued', modelSpec: { ...preflight.spec },
          settings: preflight.settings, confirmedInputTokens: preflight.inputTokens };
        try { await this.delivery.save(s => { (s.regenerations ??= []).push(request); }); }
        finally { if (this.find(request.requestId)) { this.preflights.delete(preflightId!); this.kick(); } }
      } else {
        if (!current || current.requestId !== value.requestId) throw new Error('This rewrite is no longer current. Refresh Review.');
        if (name === 'rewriteAnyway') {
          if (current.status !== 'repeatSkipped' || !canRegenerate(card) || regenerationRevision(card) !== current.revision) throw new Error('This rewrite cannot be retried. Refresh Review.');
          const preflightId = typeof value.preflightId === 'string' ? value.preflightId : undefined;
          const preflight = preflightId ? this.preflights.get(preflightId) : undefined;
          if (!preflight || preflight.kind !== 'rewriteAnyway') throw new Error('Confirm the rewrite again.');
          if (preflight.cardId !== card.id || preflight.requestId !== current.requestId || preflight.revision !== current.revision
            || preflight.seenSettings !== JSON.stringify(state.generationSettings)) {
            throw new Error('The rewrite estimate is out of date. Queue the rewrite again.');
          }
          const retry: Regeneration = { cardId: card.id, requestId: randomUUID(), revision: current.revision, instruction: current.instruction, status: 'queued', writeAnyway: true,
            modelSpec: { ...preflight.spec }, settings: preflight.settings, confirmedInputTokens: preflight.inputTokens };
          try { await this.delivery.save(s => { s.regenerations = [...s.regenerations!.filter(r => r.requestId !== current.requestId), retry]; }); }
          finally { if (this.find(retry.requestId)) { this.preflights.delete(preflightId!); this.kick(); } }
        } else if (name === 'retryRegenerationResult') {
          if (current.status !== 'resultPending') throw new Error('This rewrite has no result waiting to be saved.');
          const worker = this.worker(current);
          if (worker?.status !== 'succeeded') throw new Error('The saved rewrite is unavailable. Keep the original to continue.');
          await this.recordResult(current, worker);
        } else if (name === 'acceptRegeneration') {
          if (current.status !== 'ready' || !current.replacement) throw new Error('The replacement is not ready.');
          if (!canRegenerate(card) || regenerationRevision(card) !== current.revision) throw new Error('The original changed. Keep the original to continue.');
          assertDistinctReplacement(state, card, current.replacement);
          const replacement = current.replacement;
          const earlier = indexEarlierRepeats(state.cards, { cardId: card.id });
          const possibleRepeatOf = currentRepeat(replacement, new Map(state.cards.map(c => [c.id, c]))) ?? earlier.possible(replacement);
          await this.delivery.save(s => {
            const stored = s.cards.find(c => c.id === card.id)!;
            delete stored.format;
            delete stored.possibleRepeatOf;
            delete stored.possibleRepeatFingerprint;
            delete stored.lastError;
            const { possibleRepeatOf: _previous, possibleRepeatFingerprint: _fingerprint, ...fields } = replacement;
            Object.assign(stored, fields, { status: 'draft' }, repeatReference(possibleRepeatOf, s.cards));
            s.regenerations = s.regenerations!.filter(r => r.requestId !== current.requestId);
          });
        } else {
          await this.delivery.save(s => { s.regenerations = s.regenerations!.filter(r => r.requestId !== current.requestId); });
          // Clearing the request is authoritative even if the host cannot cancel.
          this.cancel(this.worker(current));
          this.kick();
        }
      }
      return this.delivery.snapshot();
    });
  }
  private kick(): void {
    if (this.driver || this.lifetime.signal.aborted) return;
    this.driver = this.run().then(() => {
      this.driver = undefined;
      // Requests can arrive as a drained driver releases its fence.
      if (this.store.snapshot().regenerations?.some(r => r.status === 'queued')) this.kick();
    }, error => {
      this.driver = undefined;
      if (!this.lifetime.signal.aborted) this.delivery.reportGenerationRecoveryError(error);
    });
  }
  private async run(): Promise<void> {
    while (!this.lifetime.signal.aborted) {
      const next = this.store.snapshot().regenerations?.find(r => r.status === 'queued');
      if (!next) return;
      try {
        const catalog = await this.ctx.inference.catalog();
        const worker = await this.delivery.exclusive(async () => {
          this.active();
          const state = this.store.snapshot(), r = state.regenerations?.find(r => r.requestId === next.requestId);
          if (r?.status !== 'queued') return;
          const card = state.cards.find(c => c.id === r.cardId)!;
          if (!canRegenerate(card) || regenerationRevision(card) !== r.revision) throw new Error('The original changed. Start a new rewrite.');
          const { definitionId, options, inputTokens } = prepareRegeneration(state, card, r, catalog);
          if (r.confirmedInputTokens !== undefined && inputTokens > Math.ceil(r.confirmedInputTokens * REWRITE_INPUT_GROWTH_FACTOR)) {
            await this.patch(r, {
              status: 'failed',
              error: 'This rewrite now needs a larger prompt than the estimate you confirmed. Keep the original, then queue the rewrite again to see a new estimate.',
            });
            return;
          }
          await this.patch(r, { status: 'running', workerBinding: binding(definitionId, options) });
          this.active();
          return this.ctx.workers.start(definitionId, options);
        }, true);
        if (!worker) continue;
        this.active();
        await this.ctx.workers.wait(worker.id, this.lifetime.signal);
        await this.delivery.exclusive(async () => {
          this.active();
          const r = this.find(next.requestId);
          if (!r || r.status !== 'running') return;
          const finished = this.ctx.workers.get(worker.id);
          if (finished.status === 'succeeded') await this.recordResult(r, finished);
          else await this.patch(r, { status: 'failed', error: finished.error?.message ?? 'The writer did not finish the rewrite.' });
        }, true);
      } catch (error) {
        if (this.lifetime.signal.aborted) return;
        await this.delivery.exclusive(async () => {
          this.active();
          const r = this.find(next.requestId);
          if (!r || !activeRequest(r)) return;
          const worker = this.worker(r);
          if (worker?.status === 'succeeded') await this.recordResult(r, worker);
          else {
            this.cancel(worker);
            await this.patch(r, { status: 'failed', error: errorText(error) });
          }
        }, true);
      }
    }
  }
  private async recordResult(r: Regeneration, worker: PluginTaskSnapshot): Promise<void> {
    let update: Partial<Regeneration>;
    try {
      if (worker.status !== 'succeeded' || worker.requestId !== r.requestId || binding(worker.definitionId, worker) !== r.workerBinding) throw new Error('The saved result does not match this rewrite request.');
      const state = this.store.snapshot(), card = state.cards.find(c => c.id === r.cardId)!;
      if (!canRegenerate(card) || regenerationRevision(card) !== r.revision) throw new Error('The original changed. Keep the original to continue.');
      validateResult(worker.result, { input: worker.input });
      const target = (worker.result as WriterResult).targets[0]!;
      const earlier = indexEarlierRepeats(state.cards, { cardId: card.id });
      const candidates = (worker.input as WriterInput).targets[0]?.earlierRepeatCandidates;
      if (target.earlierRepeatOf) {
        const repeatSkip = candidates?.find(c => c.id === target.earlierRepeatOf);
        if (!repeatSkip || !earlier.current(repeatSkip)) throw new Error('The earlier card used to skip this rewrite changed or is unavailable.');
        update = { status: 'repeatSkipped', repeatSkip, error: target.skipReason };
      } else {
        const output = target.cards[0];
        if (!output) throw new Error(target.skipReason || 'The writer did not return a replacement.');
        const { kind, front, back, extra, format } = output;
        if (!isStoredKind(kind) || extra !== undefined && typeof extra !== 'string') throw new Error('The writer returned invalid card fields.');
        const possibleRepeatOf = possibleEarlierRepeat(output, candidates, earlier);
        const replacement: Replacement = { kind, front, back, extra: extra ?? '', ...(format === 'cloze' ? { format } : {}), ...repeatReference(possibleRepeatOf, state.cards) };
        assertDistinctReplacement(state, card, replacement);
        update = { status: 'ready', replacement, error: undefined };
      }
    } catch (error) {
      update = { status: 'failed', error: errorText(error) };
    }
    try { await this.patch(r, update); }
    catch (error) {
      // A rename may have committed the comparison even if durability was not confirmed.
      const stored = this.find(r.requestId);
      if (stored?.status === 'ready' || stored?.status === 'failed' || stored?.status === 'repeatSkipped') {
        this.delivery.reportGenerationRecoveryError(error);
        return;
      }
      await this.patch(r, { status: 'resultPending', error: 'The rewrite finished, but its result could not be saved. Retry saving without another model call, or keep the original.' });
    }
  }
  async close(): Promise<void> {
    this.abort();
    this.ctx.signal.removeEventListener('abort', this.abort);
    await this.driver;
  }
}
