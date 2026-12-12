import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Window } from 'happy-dom';
import type { PluginFrontendContext } from '../sdk/index.d.ts';
import { activate } from '../src/backend.ts';
import { DeliveryService, type PublicSnapshot } from '../src/anki/delivery.ts';
import { initialState, StateStore, type Card, type State } from '../src/anki/state.ts';
import { GenerationService } from '../src/generation/service.ts';
import { prepareRegeneration } from '../src/regeneration/request.ts';
import { RegenerationService, REWRITE_INPUT_GROWTH_FACTOR, type RegenerationPreflight } from '../src/regeneration/service.ts';
import { regenerationRevision, validateRegenerations } from '../src/regeneration/types.ts';
import { mountReview } from '../src/review-ui.ts';
import type { DraftCard, WriterInput } from '../src/writer/types.ts';
import { FakeHost, until } from './fake-host.ts';
import { fakeUi } from './fake-ui.ts';
import { fakeAnkiConnect } from './fake-anki-connect.ts';
import { shown, shownRevision } from './shown-revisions.ts';

const makeCard = (patch: Partial<Card> = {}): Card => ({
  id: randomUUID(), nodeId: 'n_a', nodeName: 'Alpha', sessionId: 's1', sessionName: 'Synthetic', statementHash: 'hash-a',
  kind: 'fact', front: 'What must be assumed for alpha to imply beta?', back: 'Assumption A.', extra: '', status: 'draft',
  sourceSnapshot: { nodeId: 'n_a', name: 'Alpha', statement: 'Alpha implies beta under assumption A.', statementHash: 'hash-a',
    sessionId: 's1', sessionName: 'Synthetic', source: 'The implication needs assumption A.' }, ...patch,
});
const replacement = { kind: 'fact' as const, front: 'Under which assumption does the implication hold?', back: 'A.', extra: '' };
const result = (cards: DraftCard[] = [replacement]) => ({ targets: [{ nodeId: 'n_a', cards, ...(!cards.length && { skipReason: 'No distinct card fits the source.' }) }] });
const startInput = (card: Card, instruction?: string) => ({ id: card.id, revision: regenerationRevision(card), instruction });
type Call = <T = PublicSnapshot>(name: string, input?: unknown) => Promise<T>;
const queue = (call: Call, card: Card, instruction?: string): Promise<PublicSnapshot> =>
  call<RegenerationPreflight>('preflightRegeneration', startInput(card, instruction))
    .then(p => call<PublicSnapshot>('regenerateCard', { ...startInput(card, instruction), preflightId: p.preflightId }));
const queueRewriteAnyway = (call: Call, card: Card, requestId: string): Promise<PublicSnapshot> =>
  call<RegenerationPreflight>('preflightRewriteAnyway', { id: card.id, requestId })
    .then(p => call<PublicSnapshot>('rewriteAnyway', { id: card.id, requestId, preflightId: p.preflightId }));

async function fixture(run: (host: FakeHost, directory: string, state: State) => Promise<void>, cards: Card[] = []) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'anki-regeneration-'));
  try {
    const host = new FakeHost(), store = await StateStore.open(directory), state = initialState();
    host.catalog.slots.strong = { model: { provider: 'scratch', id: 'writer' } };
    state.cards = cards;
    try { await store.replace(state); } finally { await store.close(); }
    await run(host, directory, state);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
const withBackend = (cards: Card[], run: (host: FakeHost, c: ReturnType<FakeHost['context']>) => Promise<void>) => fixture(async (host, directory) => {
  const c = host.context(directory), close = await activate(c.ctx);
  try { await run(host, c); } finally { await close(); }
}, cards);
const byId = (snap: PublicSnapshot, id: string) => snap.cards.find(c => c.id === id)!;
const waitForJob = async (c: ReturnType<FakeHost['context']>, id: string, status: string) => {
  await until(async () => byId(await c.call('snapshot'), id).regeneration?.status === status, `${status} rewrite`);
  return byId(await c.call('snapshot'), id).regeneration!;
};
const workerFor = (host: FakeHost, requestId: string) => host.workers.list().find(w => w.requestId === requestId)!;

test('regenerateCard queues one normal worker per card, passes saved edits and source, and waits for Accept or Keep original', async () => {
  const a = makeCard(), b = makeCard({ front: 'What follows from alpha under A?', back: 'Beta.' });
  const unrelated = makeCard({ nodeId: 'n_b', sourceSnapshot: undefined, status: 'approved' });
  await withBackend([a, b, unrelated], async (host, c) => {
    const edited = byId(await c.call('edit', { id: a.id, revision: shownRevision((await c.call('snapshot')).cards, a.id), front: 'Edited cue?', back: 'Edited answer.', extra: 'Edited context.' }), a.id);
    const approved = byId(await c.call('approve', shown((await c.call('snapshot')).cards, [a.id])), a.id);
    host.nodes[0].statement = 'New graph text that was not part of this draft.';
    await assert.rejects(queue(c.call, a), /card changed/);
    await assert.rejects(queue(c.call, approved, 'x'.repeat(301)), /at most 300/);
    const first = byId(await queue(c.call, approved, '  Make it shorter.  '), a.id).regeneration!;
    const second = byId(await queue(c.call, b), b.id).regeneration!;
    await until(() => host.workers.starts.length === 1);
    const start = host.workers.starts[0], input = start.input as WriterInput;
    assert.equal(start.requestId, first.requestId);
    assert.equal(start.maxTurns, 3);
    assert.equal(start.purpose, 'user');
    assert.equal(input.maxCardsPerNode, 1);
    assert.equal(input.targets[0].statement, a.sourceSnapshot!.statement);
    assert.equal(input.targets[0].source, a.sourceSnapshot!.source);
    assert.deepEqual(input.targets[0].existingCards, [{ kind: b.kind, front: b.front, back: b.back }]);
    assert.ok(start.prompt.includes(edited.front) && start.prompt.includes(edited.back) && start.prompt.includes(edited.extra));
    assert.ok(start.prompt.includes('"Make it shorter."') && !start.prompt.includes(host.nodes[0].statement));
    assert.equal((await waitForJob(c, b.id, 'queued')).requestId, second.requestId);
    for (const card of [a, b]) await assert.rejects(c.call('send', { ids: [card.id], deck: 'Scratch' }), /Accept the replacement/);
    await assert.rejects(c.call('exportPackage', { ids: [a.id], deck: 'Scratch' }), /Accept the replacement/);
    await assert.rejects(c.call('markImported', { ids: [a.id], deck: 'Scratch' }), /Accept the replacement/);
    await assert.rejects(c.call('drop', { ids: [a.id] }), /Accept the replacement/);
    await assert.rejects(c.call('edit', { id: a.id, front: 'A racing edit', back: 'Answer' }), /Accept the replacement/);
    await assert.rejects(c.call('acceptRegeneration', { id: b.id, requestId: second.requestId }), /not ready/);
    assert.equal((await c.call('exportPackage', { ids: [unrelated.id], deck: 'Scratch' })).ids[0], unrelated.id);

    host.workers.succeed(workerFor(host, first.requestId).id, result());
    const ready = await waitForJob(c, a.id, 'ready');
    await until(() => host.workers.starts.length === 2);
    const original = byId(await c.call('snapshot'), a.id);
    assert.equal(original.front, edited.front);
    assert.equal(original.status, 'approved');
    assert.deepEqual(ready.replacement, replacement);
    await assert.rejects(c.call('send', { ids: [a.id], deck: 'Scratch' }), /Accept the replacement/);
    assert.ok(!host.workers.starts[1].prompt.includes('Optional rewrite instruction'));
    const accepted = byId(await c.call('acceptRegeneration', { id: a.id, requestId: first.requestId }), a.id);
    assert.equal(accepted.front, replacement.front);
    assert.equal(accepted.status, 'draft');
    assert.equal(accepted.id, a.id);
    assert.deepEqual(accepted.sourceSnapshot, a.sourceSnapshot);
    assert.equal(accepted.regeneration, undefined);

    await c.call('keepOriginalCard', { id: b.id, requestId: second.requestId });
    assert.deepEqual(byId(await c.call('snapshot'), b.id).front, b.front);
    assert.equal(byId(await c.call('snapshot'), b.id).regeneration, undefined);
    assert.equal(host.workers.starts.length, 2);
  });
});

test('rewrite checks earlier cards across nodes, shows a possible repeat before Accept, and drops a stale match', async () => {
  const original = makeCard();
  const earlier = makeCard({ nodeId: 'n_other', sourceSnapshot: undefined, front: 'Which assumption supports alpha?', back: 'Assumption A.' });
  await withBackend([original, earlier], async (host, c) => {
    const queueOnce = async () => {
      const job = byId(await queue(c.call, original), original.id).regeneration!;
      await until(() => !!workerFor(host, job.requestId));
      const worker = workerFor(host, job.requestId);
      assert.deepEqual((worker.input as WriterInput).targets[0].earlierRepeatCandidates?.map(c => c.id), [earlier.id]);
      host.workers.succeed(worker.id, result([{ ...replacement, possibleRepeatOf: earlier.id }]));
      assert.equal((await waitForJob(c, original.id, 'ready')).replacement?.possibleRepeatOf, earlier.id);
      return job;
    };
    const first = await queueOnce();
    await c.call('edit', { id: earlier.id, revision: shownRevision((await c.call('snapshot')).cards, earlier.id), front: 'What is the capital of Peru?', back: 'Lima.' });
    assert.equal(byId(await c.call('snapshot'), original.id).regeneration?.replacement?.possibleRepeatOf, undefined);
    const accepted = byId(await c.call('acceptRegeneration', { id: original.id, requestId: first.requestId }), original.id);
    assert.equal(accepted.front, replacement.front);
    assert.equal(accepted.possibleRepeatOf, undefined);
  });
});

test('rewrite keeps sure-repeat evidence and can queue one override without unprotecting the original or consulting a deleted sibling', async () => {
  const original = makeCard();
  const covering = makeCard({ nodeId: 'n_other', sourceSnapshot: undefined, ...replacement, back: 'Assumption A.' });
  const deletedSibling = makeCard({ ...replacement, status: 'sent', deck: 'Scratch', noteId: 7, presence: 'deleted', destination: { url: 'http://localhost:1234/', profile: 'Scratch' } });
  await withBackend([original, covering, deletedSibling], async (host, c) => {
    const first = byId(await queue(c.call, original, 'Use a short question.'), original.id).regeneration!;
    await until(() => !!workerFor(host, first.requestId));
    const worker = workerFor(host, first.requestId), input = worker.input as WriterInput;
    assert.deepEqual(input.targets[0].existingCards, []);
    assert.deepEqual(input.targets[0].earlierRepeatCandidates?.map(c => c.id), [covering.id]);
    host.workers.succeed(worker.id, { targets: [{ nodeId: 'n_a', cards: [], skipReason: 'Already covered.', earlierRepeatOf: covering.id }] });
    const skipped = await waitForJob(c, original.id, 'repeatSkipped');
    assert.equal(skipped.repeatSkip?.front, covering.front);
    await assert.rejects(c.call('send', { ids: [original.id], deck: 'Scratch' }), /Accept the replacement/);
    const retry = byId(await queueRewriteAnyway(c.call, original, skipped.requestId), original.id).regeneration!;
    assert.notEqual(retry.requestId, skipped.requestId);
    await assert.rejects(c.call('rewriteAnyway', { id: original.id, requestId: skipped.requestId, preflightId: 'stale' }), /no longer current/);
    await until(() => !!workerFor(host, retry.requestId));
    const override = workerFor(host, retry.requestId);
    assert.equal((override.input as WriterInput).maxCardsPerNode, 1);
    assert.equal((override.input as WriterInput).writeAnyway, true);
    assert.match(override.prompt, /Use a short question/);
    host.workers.succeed(override.id, result());
    assert.equal((await waitForJob(c, original.id, 'ready')).replacement?.front, replacement.front);
    assert.equal(byId(await c.call('snapshot'), original.id).front, original.front);
  });
});

test('stale Keep and Accept cannot clear a later rewrite, even when the first worker returns late', async () => {
  const card = makeCard({ status: 'approved' });
  await withBackend([card], async (host, c) => {
    const first = byId(await queue(c.call, card), card.id).regeneration!;
    await until(() => !!workerFor(host, first.requestId));
    host.workers.cancel = () => {}; // A task can finish even after the learner keeps the card.
    await c.call('keepOriginalCard', { id: card.id, requestId: first.requestId });
    const second = byId(await queue(c.call, card), card.id).regeneration!;
    host.workers.succeed(workerFor(host, first.requestId).id, result());
    await until(() => !!workerFor(host, second.requestId));
    assert.equal(byId(await c.call('snapshot'), card.id).front, card.front);
    host.workers.succeed(workerFor(host, second.requestId).id, result());
    await waitForJob(c, card.id, 'ready');
    for (const name of ['acceptRegeneration', 'keepOriginalCard']) await assert.rejects(c.call(name, { id: card.id, requestId: first.requestId }), /no longer current/);
    assert.equal(byId(await c.call('snapshot'), card.id).regeneration!.requestId, second.requestId);
    await c.call('keepOriginalCard', { id: card.id, requestId: second.requestId });
    const kept = byId(await c.call('snapshot'), card.id);
    assert.equal(kept.status, 'approved');
    assert.equal(kept.front, card.front);
  });
});

test('per-node duplicate check excludes only the original and rechecks after comparison', async () => {
  const card = makeCard();
  const older = makeCard({ ...replacement, kind: 'fact', status: 'approved' });
  await withBackend([card, older], async (host, c) => {
    const first = byId(await queue(c.call, card), card.id).regeneration!;
    await until(() => !!workerFor(host, first.requestId));
    host.workers.succeed(workerFor(host, first.requestId).id, result());
    const failed = await waitForJob(c, card.id, 'failed');
    assert.match(failed.error!, /duplicates another card/);
    await c.call('keepOriginalCard', { id: card.id, requestId: first.requestId });
    await c.call('drop', shown((await c.call('snapshot')).cards, [older.id]));
    const second = byId(await queue(c.call, card), card.id).regeneration!;
    await until(() => !!workerFor(host, second.requestId));
    host.workers.succeed(workerFor(host, second.requestId).id, result([{ kind: card.kind, front: card.front, back: card.back, extra: card.extra }]));
    await waitForJob(c, card.id, 'ready');
    await c.call('draft', { kind: card.kind, nodeId: card.nodeId, front: card.front, back: card.back });
    await assert.rejects(c.call('acceptRegeneration', { id: card.id, requestId: second.requestId }), /duplicates another card/);
    assert.equal(byId(await c.call('snapshot'), card.id).front, card.front);
    await c.call('keepOriginalCard', { id: card.id, requestId: second.requestId });
  });
});

test('failed, skipped and malformed worker results preserve the original and permit a fresh request', async () => {
  const card = makeCard();
  await withBackend([card], async (host, c) => {
    const attempts: { finish: (id: string) => void; error: RegExp }[] = [
      { finish: id => host.workers.fail(id, 'Synthetic worker failure.'), error: /Synthetic worker failure/ },
      { finish: id => host.workers.succeed(id, result([])), error: /No distinct card/ },
      { finish: id => host.workers.succeed(id, result([replacement, { ...replacement, front: 'A second card?' }])), error: /cap is 1/ },
    ];
    for (const { finish, error } of attempts) {
      const r = byId(await queue(c.call, card), card.id).regeneration!;
      await until(() => !!workerFor(host, r.requestId));
      finish(workerFor(host, r.requestId).id);
      assert.match((await waitForJob(c, card.id, 'failed')).error!, error);
      assert.equal(byId(await c.call('snapshot'), card.id).front, card.front);
      await c.call('keepOriginalCard', { id: card.id, requestId: r.requestId });
    }
    assert.equal(host.workers.starts.length, attempts.length);
  });
});

test('a failed result save blocks delivery and retries the same result without another worker', async () => {
  const card = makeCard({ status: 'approved', format: 'cloze', front: 'Alpha implies beta under {{blank}}.', back: 'assumption A' });
  await fixture(async (host, directory) => {
    const store = await StateStore.open(directory), c = host.context(directory), delivery = new DeliveryService(store);
    const generation = new GenerationService(c.ctx, store, delivery), rewrite = new RegenerationService(c.ctx, store, delivery);
    const replace = store.replace.bind(store);
    let fail = true;
    store.replace = async next => {
      if (fail && next.regenerations?.some(r => r.status === 'ready')) { fail = false; throw new Error('Synthetic pre-commit failure'); }
      await replace(next);
    };
    try {
      await generation.activate(); await rewrite.activate();
      const r = byId(await queue(rewrite.command.bind(rewrite) as Call, card), card.id).regeneration!;
      await until(() => !!workerFor(host, r.requestId));
      host.workers.succeed(workerFor(host, r.requestId).id, result());
      await until(() => byId(delivery.snapshot(), card.id).regeneration?.status === 'resultPending');
      await assert.rejects(delivery.command('send', { ids: [card.id], deck: 'Scratch' }), /Accept the replacement/);
      assert.deepEqual(store.snapshot().cards[0], card);
      const ready = byId(await rewrite.command('retryRegenerationResult', { id: card.id, requestId: r.requestId }), card.id);
      assert.equal(ready.regeneration?.status, 'ready');
      assert.equal(ready.format, 'cloze');
      const accepted = byId(await rewrite.command('acceptRegeneration', { id: card.id, requestId: r.requestId }), card.id);
      assert.equal(accepted.format, undefined);
      assert.equal(host.workers.starts.length, 1);
    } finally { await rewrite.close(); await generation.close(); await delivery.close(); }
  }, [card]);
});

test('activation recovers a finished result but does not silently restart queued requests', async () => {
  const a = makeCard(), b = makeCard({ front: 'An independent original?', back: 'A.' });
  await fixture(async (host, directory) => {
    const c = host.context(directory), close = await activate(c.ctx);
    let firstId = '';
    try {
      firstId = byId(await queue(c.call, a), a.id).regeneration!.requestId;
      await queue(c.call, b);
      await until(() => !!workerFor(host, firstId));
    } finally { await close(); }
    host.workers.succeed(workerFor(host, firstId).id, result());
    const reloaded = host.context(directory), stop = await activate(reloaded.ctx);
    try {
      const snapshot = await reloaded.call('snapshot');
      assert.equal(byId(snapshot, a.id).regeneration?.status, 'ready');
      assert.equal(byId(snapshot, a.id).front, a.front);
      assert.match(byId(snapshot, b.id).regeneration?.error ?? '', /interrupted/);
      assert.equal(host.workers.starts.length, 1);
    } finally { await stop(); }
  }, [a, b]);
});

test('rewrite eligibility rejects sent, imported and unverified delivery-attempted cards', async () => {
  const destination = { url: 'http://localhost:1234/', profile: 'Synthetic' };
  const cards = [makeCard({ status: 'sending', destination, deck: 'Scratch' }), makeCard({ status: 'sent', destination, deck: 'Scratch', noteId: 1 }),
    makeCard({ status: 'imported', deck: 'Scratch' }), makeCard({ status: 'approved', destination }),
    makeCard({ status: 'failed', destination, deck: 'Scratch', lastError: 'There is an existing note of another type.' })];
  await fixture(async (host, directory) => {
    const store = await StateStore.open(directory), c = host.context(directory), delivery = new DeliveryService(store);
    const rewrite = new RegenerationService(c.ctx, store, delivery);
    try {
      for (const card of cards) {
        assert.equal(byId(delivery.snapshot(), card.id).canRegenerate, undefined);
        await assert.rejects(queue(rewrite.command.bind(rewrite) as Call, card), /unsent draft with no unresolved delivery/);
      }
      assert.equal(host.workers.starts.length, 0);
    } finally { await rewrite.close(); await delivery.close(); }
  }, cards);
});

test('a hand-written draft is eligible and supplies its saved text as the only source', async () => {
  await withBackend([], async (host, c) => {
    const draft = (await c.call('draft', { front: 'Where is the landmark?', back: 'At the west gate.' })).cards[0];
    assert.equal(draft.canRegenerate, true);
    const job = byId(await queue(c.call, draft), draft.id).regeneration!;
    await until(() => !!workerFor(host, job.requestId));
    const worker = workerFor(host, job.requestId), target = (worker.input as WriterInput).targets[0];
    assert.equal(target.statement, 'Where is the landmark?\nAt the west gate.');
    assert.equal(target.source, undefined);
    assert.match(worker.prompt, /No independent source was saved/);
    host.workers.succeed(worker.id, { targets: [{ nodeId: draft.nodeId, cards: [{ kind: 'fact', front: 'At which gate is the landmark?', back: 'West gate.' }] }] });
    assert.equal((await waitForJob(c, draft.id, 'ready')).replacement?.back, 'West gate.');
  });
});

test('a verified no-note reconciliation enables rewriting without changing the delivery destination', async () => {
  const card = makeCard({ status: 'sending', deck: 'Scratch', destination: { url: 'http://localhost:1234/', profile: 'Throwaway' } });
  await fixture(async (host, directory, state) => {
    const anki = await fakeAnkiConnect({ deliveryLookup: true });
    try {
      const s = await StateStore.open(directory), destination = { url: anki.url, profile: 'Throwaway' };
      try { await s.replace({ ...state, cards: [{ ...card, destination }], destination, settings: { ...state.settings, url: anki.url } }); }
      finally { await s.close(); }
      const c = host.context(directory), close = await activate(c.ctx);
      try {
        const reconciled = byId(await c.call('snapshot'), card.id);
        assert.equal(reconciled.status, 'failed');
        assert.equal(reconciled.canRegenerate, true);
        const job = byId(await queue(c.call, reconciled), card.id).regeneration!;
        await until(() => !!workerFor(host, job.requestId));
        host.workers.succeed(workerFor(host, job.requestId).id, result());
        await waitForJob(c, card.id, 'ready');
        const accepted = byId(await c.call('acceptRegeneration', { id: card.id, requestId: job.requestId }), card.id);
        assert.equal(accepted.status, 'draft');
        assert.equal(accepted.lastError, undefined);
        assert.deepEqual(accepted.destination, destination);
        assert.equal(anki.state.notes.length, 0);
      } finally { await close(); }
    } finally { await anki.close(); }
  }, [card]);
});

test('opening an old no-note record enables rewriting without querying Anki or unlocking other failures', async () => {
  const destination = { url: 'http://localhost:1234/', profile: 'Throwaway' };
  const verified = (['failed', 'approved', 'draft'] as const).map(status =>
    makeCard({ status, deck: 'Scratch', destination, lastError: 'No note found for the interrupted send. You can retry this card.' }));
  const conflict = makeCard({ status: 'failed', deck: 'Scratch', destination, lastError: 'This card is already in Anki as a cloze note.' });
  await withBackend([...verified, conflict], async (host, c) => {
    const snapshot = await c.call('snapshot');
    for (const card of verified) assert.equal(byId(snapshot, card.id).canRegenerate, true, `legacy ${card.status}`);
    assert.equal(byId(snapshot, conflict.id).canRegenerate, undefined);
    const legacyDraft = verified[2];
    const job = byId(await queue(c.call, legacyDraft), legacyDraft.id).regeneration!;
    await until(() => !!workerFor(host, job.requestId));
    host.workers.succeed(workerFor(host, job.requestId).id, result());
    await waitForJob(c, legacyDraft.id, 'ready');
    const accepted = byId(await c.call('acceptRegeneration', { id: legacyDraft.id, requestId: job.requestId }), legacyDraft.id);
    assert.equal(accepted.canRegenerate, true);
    assert.deepEqual(accepted.destination, destination);
  });
});

test('regenerateCard cannot queue while a send owns the writer fence', async () => {
  const card = makeCard({ status: 'approved' });
  await fixture(async (host, directory, state) => {
    const anki = await fakeAnkiConnect();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(r => { release = r; }), reached = new Promise<void>(r => { entered = r; });
    let send: Promise<unknown> | undefined, close: (() => Promise<void>) | undefined;
    try {
      const store = await StateStore.open(directory);
      const destination = { url: anki.url, profile: 'Throwaway' };
      try { await store.replace({ ...state, destination, settings: { ...state.settings, url: anki.url } }); } finally { await store.close(); }
      const c = host.context(directory); close = await activate(c.ctx);
      anki.state.errors.set('getActiveProfile', 'Synthetic send interruption');
      anki.state.after = async action => { if (action === 'getActiveProfile') { entered(); await gate; } };
      send = c.call('send', { ids: [card.id], deck: 'Scratch', expectedDestination: destination });
      await reached;
      await assert.rejects(queue(c.call, card), /Busy/);
      assert.equal(byId(await c.call('snapshot'), card.id).regeneration, undefined);
      release();
      await assert.rejects(send, /Synthetic send interruption/);
    } finally { release(); await send?.catch(() => undefined); await close?.(); await anki.close(); }
  }, [card]);
});

test('Review only offers rewrites on eligible cards and polls into a side-by-side decision', async () => {
  const card = makeCard({ status: 'approved' }), imported = makeCard({ status: 'imported', deck: 'Scratch' });
  await withBackend([card, imported], async (host, c) => {
    const window = new Window(); Object.assign(globalThis, { document: window.document });
    const view = window.document.createElement('div'), header = window.document.createElement('div');
    window.document.body.append(view, header);
    const controller = new AbortController();
    const ctx = { call: c.call, signal: controller.signal, ui: fakeUi(), onResync: () => () => {} } as unknown as PluginFrontendContext;
    const rendered = mountReview(ctx, view as unknown as HTMLElement, controller.signal, { peers: new Set(), onChanged: async () => {}, headerAside: header as unknown as HTMLElement });
    const label = (text: string) => [...view.querySelectorAll('button')].find(button => button.textContent === text);
    try {
      await until(() => !!view.querySelector('.ab-rewrite-form'));
      assert.equal(view.querySelectorAll('.ab-rewrite-form').length, 1);
      assert.equal(view.querySelector('.ab-rewrite-form summary')?.textContent, 'Regenerate this card');
      view.querySelector('textarea')!.value = 'Use a shorter cue';
      label('Queue rewrite')!.click();
      await until(() => !!window.document.querySelector('.ab-dialog'));
      const dialog = window.document.querySelector('.ab-dialog')!;
      [...dialog.querySelectorAll('button')].find(b => b.textContent === 'Queue rewrite')!.click();
      await until(() => host.workers.starts.length === 1 && !!label('Keep original'));
      assert.equal(label('Send 1 card to Anki'), undefined);
      assert.equal(label('Send this card'), undefined);
      assert.match(host.workers.starts[0].prompt, /Use a shorter cue/);
      host.workers.succeed(host.workers.list()[0].id, result());
      await new Promise(resolve => setTimeout(resolve, 1250)); // One Review poll, no manual refresh.
      await until(() => !!label('Accept'));
      const comparison = view.querySelector('.ab-rewrite-comparison')!;
      assert.match(comparison.textContent, /Original/);
      assert.match(comparison.textContent, /Replacement/);
      assert.ok(comparison.textContent.includes(card.front) && comparison.textContent.includes(replacement.front));
      label('Accept')!.click();
      await until(() => !!label('Approve') && !label('Accept'));
      assert.equal(byId(await c.call('snapshot'), card.id).status, 'draft');
    } finally { rendered.dispose(); controller.abort(); await window.close(); }
  });
});

test('preflightRegeneration reports model, slot status, tokens and cost or null', async () => {
  const card = makeCard();
  await withBackend([card], async (host, c) => {
    Object.assign(host.catalog.models[0], { supportedLevels: ['low', 'high'] });
    host.catalog.slots.strong = { model: { provider: 'scratch', id: 'writer' }, thinkingLevel: 'high' };
    const p1 = await c.call<RegenerationPreflight>('preflightRegeneration', startInput(card, 'Shorter.'));
    assert.ok(p1.preflightId);
    assert.deepEqual(p1.model, { provider: 'scratch', id: 'writer', thinkingLevel: 'high' });
    assert.equal(p1.modelName, 'Writer');
    assert.equal(p1.followsStrongSlot, true);
    assert.ok(p1.inputTokens > 0 && p1.outputTokens > 0);
    assert.equal(p1.estimatedCost, (p1.inputTokens * 3 + p1.outputTokens * 15) / 1_000_000);

    await c.call('generationSettings', { model: { provider: 'scratch', id: 'free' } });
    const p2 = await c.call<RegenerationPreflight>('preflightRegeneration', startInput(card));
    assert.deepEqual(p2.model, { provider: 'scratch', id: 'free' });
    assert.equal(p2.modelName, 'Free');
    assert.equal(p2.followsStrongSlot, false);
    assert.ok(p2.inputTokens > 0 && p2.outputTokens > 0);
    assert.equal(p2.estimatedCost, null);
  });
});

test('preflightRegeneration refuses when strong slot is unset even if cheap slot is available', async () => {
  const card = makeCard();
  await withBackend([card], async (host, c) => {
    host.catalog.slots.strong = null;
    host.catalog.slots.cheap = { model: { provider: 'scratch', id: 'free' } };
    await assert.rejects(
      c.call('preflightRegeneration', startInput(card)),
      { message: 'Set a strong model in LearnHarness settings, or choose a model for Anki Bridge.' },
    );
    assert.equal(host.workers.starts.length, 0);
  });
});

test('regenerateCard rejects missing, unknown, replayed and evicted preflightIds', async () => {
  const card = makeCard();
  await withBackend([card], async (host, c) => {
    await assert.rejects(c.call('regenerateCard', startInput(card)), /Confirm the rewrite again/);
    await assert.rejects(c.call('regenerateCard', { ...startInput(card), preflightId: 'unknown-id' }), /Confirm the rewrite again/);

    const ids: string[] = [];
    for (let i = 0; i < 33; i++) {
      ids.push((await c.call<RegenerationPreflight>('preflightRegeneration', startInput(card))).preflightId);
    }
    await assert.rejects(c.call('regenerateCard', { ...startInput(card), preflightId: ids[0] }), /Confirm the rewrite again/);

    const latest = ids[32]!;
    const job = byId(await c.call('regenerateCard', { ...startInput(card), preflightId: latest }), card.id).regeneration!;
    await until(() => !!workerFor(host, job.requestId));
    await c.call('keepOriginalCard', { id: card.id, requestId: job.requestId });
    await assert.rejects(c.call('regenerateCard', { ...startInput(card), preflightId: latest }), /Confirm the rewrite again/);
  });
});

test('regenerateCard rejects stale preflights when instruction, card, revision or generationSettings change', async () => {
  const a = makeCard(), b = makeCard({ front: 'Another question?', back: 'Another answer.' });
  await withBackend([a, b], async (_host, c) => {
    const pInstr = await c.call<RegenerationPreflight>('preflightRegeneration', startInput(a, 'Keep it short.'));
    await assert.rejects(c.call('regenerateCard', { ...startInput(a, 'Make it detailed.'), preflightId: pInstr.preflightId }), /rewrite estimate is out of date/);
    await assert.rejects(c.call('regenerateCard', { ...startInput(b, 'Keep it short.'), preflightId: pInstr.preflightId }), /rewrite estimate is out of date/);

    const edited = byId(await c.call('edit', { id: a.id, revision: shownRevision((await c.call('snapshot')).cards, a.id), front: 'Updated cue?', back: a.back, extra: a.extra }), a.id);
    await assert.rejects(c.call('regenerateCard', { ...startInput(a, 'Keep it short.'), preflightId: pInstr.preflightId }), /rewrite estimate is out of date/);
    await assert.rejects(c.call('regenerateCard', { ...startInput(edited, 'Keep it short.'), preflightId: pInstr.preflightId }), /rewrite estimate is out of date/);

    const pSettings = await c.call<RegenerationPreflight>('preflightRegeneration', startInput(b));
    await c.call('generationSettings', { writerNotes: 'State SI units explicitly.' });
    await assert.rejects(c.call('regenerateCard', { ...startInput(b), preflightId: pSettings.preflightId }), /rewrite estimate is out of date/);
  });
});

test('regenerateCard freezes the confirmed model across slot changes and legacy requests fall back', async () => {
  const a = makeCard(), b = makeCard({ front: 'Second question?', back: 'Second answer.' });
  await withBackend([a, b], async (host, c) => {
    Object.assign(host.catalog.models[0], { supportedLevels: ['low', 'high'] });
    host.catalog.slots.strong = { model: { provider: 'scratch', id: 'writer' }, thinkingLevel: 'high' };
    const first = byId(await queue(c.call, a), a.id).regeneration!;
    await until(() => !!workerFor(host, first.requestId));
    const second = byId(await queue(c.call, b), b.id).regeneration!;
    assert.equal((await waitForJob(c, b.id, 'queued')).requestId, second.requestId);

    // Change both the strong slot and writer settings before the queued rewrite runs.
    host.catalog.slots.strong = { model: { provider: 'scratch', id: 'free' } };
    await c.call('generationSettings', { model: { provider: 'scratch', id: 'free' } });

    host.workers.succeed(workerFor(host, first.requestId).id, result());
    await until(() => !!workerFor(host, second.requestId));
    assert.deepEqual(workerFor(host, second.requestId).model, { provider: 'scratch', id: 'writer', thinkingLevel: 'high' });

    // Without modelSpec (legacy state), prepareRegeneration falls back to resolveWriterModel.
    const state = { ...initialState(), cards: [b] };
    const legacy = prepareRegeneration(state, b, { cardId: b.id, requestId: 'legacy-req', revision: regenerationRevision(b), instruction: '', status: 'queued' }, host.catalog as never);
    assert.deepEqual(legacy.spec, { provider: 'scratch', id: 'free' });
  });
});

test('a confirmed model that leaves the catalog, loses its key or loses its thinking level fails clearly', async () => {
  const a = makeCard(), b = makeCard({ front: 'Second question?', back: 'Second answer.' });
  await withBackend([a, b], async (host, c) => {
    Object.assign(host.catalog.models[0], { supportedLevels: ['low', 'high'] });
    host.catalog.slots.strong = { model: { provider: 'scratch', id: 'writer' }, thinkingLevel: 'high' };
    const first = byId(await queue(c.call, a), a.id).regeneration!;
    await until(() => !!workerFor(host, first.requestId));
    await queue(c.call, b);

    host.catalog.models = host.catalog.models.filter(m => m.id !== 'writer');
    host.workers.succeed(workerFor(host, first.requestId).id, result());
    const failed = await waitForJob(c, b.id, 'failed');
    assert.match(failed.error!, /confirmed model is no longer available\. Keep the original and start a new rewrite/);

    const state = { ...initialState(), cards: [b] };
    const request = { cardId: b.id, requestId: 'r1', revision: regenerationRevision(b), instruction: '', status: 'queued' as const,
      modelSpec: { provider: 'scratch', id: 'free', thinkingLevel: 'high' } };
    assert.throws(() => prepareRegeneration(state, b, request, host.catalog as never), /confirmed model is no longer available/);

    const noKeyCatalog = structuredClone(host.catalog);
    noKeyCatalog.providers[0].keyPresent = false;
    assert.throws(() => prepareRegeneration(state, b, { ...request, modelSpec: { provider: 'scratch', id: 'free' } }, noKeyCatalog as never), /confirmed model is no longer available/);
  });
});

test('rewriteAnyway preserves the confirmed modelSpec across slot changes', async () => {
  const original = makeCard();
  const covering = makeCard({ nodeId: 'n_other', sourceSnapshot: undefined, ...replacement, back: 'Assumption A.' });
  await withBackend([original, covering], async (host, c) => {
    Object.assign(host.catalog.models[0], { supportedLevels: ['medium'] });
    host.catalog.slots.strong = { model: { provider: 'scratch', id: 'writer' }, thinkingLevel: 'medium' };
    const first = byId(await queue(c.call, original), original.id).regeneration!;
    await until(() => !!workerFor(host, first.requestId));
    host.workers.succeed(workerFor(host, first.requestId).id, { targets: [{ nodeId: 'n_a', cards: [], skipReason: 'Already covered.', earlierRepeatOf: covering.id }] });
    const skipped = await waitForJob(c, original.id, 'repeatSkipped');

    host.catalog.slots.strong = { model: { provider: 'scratch', id: 'free' } };
    const preflight = await c.call<RegenerationPreflight>('preflightRewriteAnyway', { id: original.id, requestId: skipped.requestId });
    assert.ok(preflight.preflightId);
    assert.deepEqual(preflight.model, { provider: 'scratch', id: 'writer', thinkingLevel: 'medium' });
    assert.equal(preflight.modelName, 'Writer');
    assert.equal(preflight.followsStrongSlot, false);
    assert.ok(preflight.inputTokens > 0 && preflight.outputTokens > 0);
    assert.equal(preflight.estimatedCost, (preflight.inputTokens * 3 + preflight.outputTokens * 15) / 1_000_000);
    assert.equal(host.workers.starts.length, 1);

    const retry = byId(await c.call('rewriteAnyway', { id: original.id, requestId: skipped.requestId, preflightId: preflight.preflightId }), original.id).regeneration!;
    await until(() => !!workerFor(host, retry.requestId));
    assert.deepEqual(workerFor(host, retry.requestId).model, { provider: 'scratch', id: 'writer', thinkingLevel: 'medium' });
  });
});

test('a queued rewrite and its Write anyway keep the confirmed Writer notes, card types and Cloze mode after settings change', async () => {
  const a = makeCard(), b = makeCard({ front: 'Second question?', back: 'Second answer.' });
  const covering = makeCard({ nodeId: 'n_other', sourceSnapshot: undefined, ...replacement, back: 'Assumption A.' });
  await withBackend([a, b, covering], async (host, c) => {
    host.catalog.models.push({ ...host.catalog.models[0], provider: 'local' });
    host.catalog.providers.push({ id: 'local', keyPresent: true });
    await c.call('generationSettings', { enabledKinds: ['fact', 'equation', 'why'], cloze: 'prefer', writerNotes: 'CONFIRMED_NOTES' });
    const first = byId(await queue(c.call, a), a.id).regeneration!;
    await until(() => !!workerFor(host, first.requestId));
    const second = byId(await queue(c.call, b), b.id).regeneration!;
    assert.equal((await waitForJob(c, b.id, 'queued')).requestId, second.requestId);

    // While the second job waits, switch provider and every writer setting the prompt uses.
    await c.call('generationSettings', { model: { provider: 'local', id: 'writer' }, enabledKinds: ['fact'], cloze: 'off', writerNotes: 'LATER_MARKER' });
    host.workers.succeed(workerFor(host, first.requestId).id, result());
    await until(() => !!workerFor(host, second.requestId));
    const confirmed = (w: ReturnType<typeof workerFor>) => {
      const input = w.input as WriterInput;
      assert.deepEqual(w.model, { provider: 'scratch', id: 'writer' });
      assert.equal(w.definitionId, 'manual-card-writer-cloze');
      assert.deepEqual([input.enabledKinds, input.cloze, input.writerNotes], [['fact', 'equation', 'why'], 'prefer', 'CONFIRMED_NOTES']);
      assert.ok(w.prompt.includes('CONFIRMED_NOTES') && !w.prompt.includes('LATER_MARKER'));
    };
    confirmed(workerFor(host, second.requestId));

    host.workers.succeed(workerFor(host, second.requestId).id, { targets: [{ nodeId: 'n_a', cards: [], skipReason: 'Already covered.', earlierRepeatOf: covering.id }] });
    const skipped = await waitForJob(c, b.id, 'repeatSkipped');
    const retry = byId(await queueRewriteAnyway(c.call, b, skipped.requestId), b.id).regeneration!;
    await until(() => !!workerFor(host, retry.requestId));
    confirmed(workerFor(host, retry.requestId));
    assert.equal((workerFor(host, retry.requestId).input as WriterInput).writeAnyway, true);
  });
});

test('preflightRewriteAnyway returns model/cost without starting a worker and rejects extra keys or unavailable confirmed models', async () => {
  const original = makeCard();
  const covering = makeCard({ nodeId: 'n_other', sourceSnapshot: undefined, ...replacement, back: 'Assumption A.' });
  await withBackend([original, covering], async (host, c) => {
    Object.assign(host.catalog.models[0], { supportedLevels: ['high'] });
    host.catalog.slots.strong = { model: { provider: 'scratch', id: 'writer' }, thinkingLevel: 'high' };
    const first = byId(await queue(c.call, original), original.id).regeneration!;
    await until(() => !!workerFor(host, first.requestId));
    host.workers.succeed(workerFor(host, first.requestId).id, { targets: [{ nodeId: 'n_a', cards: [], skipReason: 'Already covered.', earlierRepeatOf: covering.id }] });
    const skipped = await waitForJob(c, original.id, 'repeatSkipped');

    await assert.rejects(c.call('preflightRewriteAnyway', { id: original.id, requestId: skipped.requestId, extra: 1 }), /Invalid card rewrite request/);
    await assert.rejects(c.call('preflightRewriteAnyway', { id: original.id, requestId: 'wrong-id' }), /no longer current/);

    const preflight = await c.call<RegenerationPreflight>('preflightRewriteAnyway', { id: original.id, requestId: skipped.requestId });
    assert.deepEqual(preflight.model, { provider: 'scratch', id: 'writer', thinkingLevel: 'high' });
    assert.equal(preflight.modelName, 'Writer');
    assert.equal(preflight.followsStrongSlot, false);
    assert.ok(preflight.inputTokens > 0 && preflight.outputTokens > 0);
    assert.equal(preflight.estimatedCost, (preflight.inputTokens * 3 + preflight.outputTokens * 15) / 1_000_000);
    assert.equal(host.workers.starts.length, 1);

    host.catalog.models = host.catalog.models.filter(m => m.id !== 'writer');
    await assert.rejects(
      c.call('preflightRewriteAnyway', { id: original.id, requestId: skipped.requestId }),
      /confirmed model is no longer available\. Keep the original and start a new rewrite/,
    );
    assert.equal(host.workers.starts.length, 1);
  });
});

test('rewriteAnyway rejects missing, wrong, replayed, stale and regenerateCard-kind preflightIds and vice versa', async () => {
  const a = makeCard(), b = makeCard({ front: 'Second question?', back: 'Second answer.' }), cCard = makeCard({ front: 'Third question?', back: 'Third answer.' });
  const covering = makeCard({ nodeId: 'n_other', sourceSnapshot: undefined, ...replacement, back: 'Assumption A.' });
  await fixture(async (host, directory, state) => {
    const store = await StateStore.open(directory);
    const repeatSkip = { id: covering.id, front: covering.front, back: covering.back };
    try {
      await store.replace({
        ...state,
        regenerations: [
          { cardId: a.id, requestId: 'skip-a', revision: regenerationRevision(a), instruction: '', status: 'repeatSkipped', repeatSkip, error: 'Already covered.',
            modelSpec: { provider: 'scratch', id: 'writer' } },
          { cardId: b.id, requestId: 'skip-b', revision: regenerationRevision(b), instruction: '', status: 'repeatSkipped', repeatSkip, error: 'Already covered.',
            modelSpec: { provider: 'scratch', id: 'writer' } },
        ],
      });
    } finally { await store.close(); }
    const c = host.context(directory), close = await activate(c.ctx);
    try {
      const regenPreflight = await c.call<RegenerationPreflight>('preflightRegeneration', startInput(cCard));
      const pA = await c.call<RegenerationPreflight>('preflightRewriteAnyway', { id: a.id, requestId: 'skip-a' });

      await assert.rejects(c.call('rewriteAnyway', { id: a.id, requestId: 'skip-a' }), /Confirm the rewrite again/);
      await assert.rejects(c.call('rewriteAnyway', { id: a.id, requestId: 'skip-a', preflightId: 'unknown-id' }), /Confirm the rewrite again/);
      await assert.rejects(c.call('rewriteAnyway', { id: a.id, requestId: 'skip-a', preflightId: regenPreflight.preflightId }), /Confirm the rewrite again/);
      await assert.rejects(c.call('regenerateCard', { ...startInput(cCard), preflightId: pA.preflightId }), /Confirm the rewrite again/);
      await assert.rejects(c.call('rewriteAnyway', { id: b.id, requestId: 'skip-b', preflightId: pA.preflightId }), /rewrite estimate is out of date/);

      await c.call('generationSettings', { writerNotes: 'State units explicitly.' });
      await assert.rejects(c.call('rewriteAnyway', { id: a.id, requestId: 'skip-a', preflightId: pA.preflightId }), /rewrite estimate is out of date/);

      const freshA = await c.call<RegenerationPreflight>('preflightRewriteAnyway', { id: a.id, requestId: 'skip-a' });
      const retry = byId(await c.call('rewriteAnyway', { id: a.id, requestId: 'skip-a', preflightId: freshA.preflightId }), a.id).regeneration!;
      await until(() => !!workerFor(host, retry.requestId));

      // Consumed preflight was deleted and cannot be replayed against either card.
      await assert.rejects(c.call('rewriteAnyway', { id: b.id, requestId: 'skip-b', preflightId: freshA.preflightId }), /Confirm the rewrite again/);
      await assert.rejects(c.call('rewriteAnyway', { id: a.id, requestId: 'skip-a', preflightId: freshA.preflightId }), /no longer current/);
    } finally { await close(); }
  }, [a, b, cCard, covering]);
});

test('a persisted legacy repeatSkipped record without modelSpec gets confirmed and carries confirmed modelSpec across slot changes', async () => {
  const original = makeCard();
  const covering = makeCard({ nodeId: 'n_other', sourceSnapshot: undefined, ...replacement, back: 'Assumption A.' });
  await fixture(async (host, directory, state) => {
    Object.assign(host.catalog.models[0], { supportedLevels: ['high'] });
    host.catalog.slots.strong = { model: { provider: 'scratch', id: 'writer' }, thinkingLevel: 'high' };
    const store = await StateStore.open(directory);
    try {
      await store.replace({
        ...state,
        regenerations: [{
          cardId: original.id, requestId: 'legacy-skip', revision: regenerationRevision(original), instruction: 'Keep it brief.',
          status: 'repeatSkipped', repeatSkip: { id: covering.id, front: covering.front, back: covering.back }, error: 'Already covered.',
        }],
      });
    } finally { await store.close(); }
    const c = host.context(directory), close = await activate(c.ctx);
    try {
      const preflight = await c.call<RegenerationPreflight>('preflightRewriteAnyway', { id: original.id, requestId: 'legacy-skip' });
      assert.deepEqual(preflight.model, { provider: 'scratch', id: 'writer', thinkingLevel: 'high' });
      assert.equal(preflight.modelName, 'Writer');
      assert.equal(preflight.followsStrongSlot, true);
      assert.ok(preflight.inputTokens > 0 && preflight.outputTokens > 0);
      assert.equal(preflight.estimatedCost, (preflight.inputTokens * 3 + preflight.outputTokens * 15) / 1_000_000);
      assert.equal(host.workers.starts.length, 0);

      host.catalog.slots.strong = { model: { provider: 'scratch', id: 'free' } };
      const retry = byId(await c.call('rewriteAnyway', { id: original.id, requestId: 'legacy-skip', preflightId: preflight.preflightId }), original.id).regeneration!;
      await until(() => !!workerFor(host, retry.requestId));
      assert.deepEqual(workerFor(host, retry.requestId).model, { provider: 'scratch', id: 'writer', thinkingLevel: 'high' });

      const persisted = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8')) as State;
      const savedRetry = persisted.regenerations?.find(r => r.requestId === retry.requestId);
      assert.deepEqual(savedRetry?.modelSpec, { provider: 'scratch', id: 'writer', thinkingLevel: 'high' });
    } finally { await close(); }
  }, [original, covering]);
});

test('validateRegenerations accepts absent or valid modelSpec and rejects malformed values', () => {
  const card = makeCard(), ids = new Set([card.id]);
  const base = { cardId: card.id, requestId: 'req-1', revision: regenerationRevision(card), instruction: '', status: 'queued' };
  assert.doesNotThrow(() => validateRegenerations([base], ids));
  assert.doesNotThrow(() => validateRegenerations([{ ...base, modelSpec: { provider: 'scratch', id: 'writer' } }], ids));
  assert.doesNotThrow(() => validateRegenerations([{ ...base, modelSpec: { provider: 'scratch', id: 'writer', thinkingLevel: 'high' } }], ids));
  for (const modelSpec of [null, [], 'writer', { provider: '', id: 'writer' }, { provider: 'scratch', id: '' }, { provider: 'scratch', id: 'writer', thinkingLevel: 42 }]) {
    assert.throws(() => validateRegenerations([{ ...base, modelSpec }], ids), /Invalid card regeneration state/);
  }
});

test('Review confirms model and cost before queueing a rewrite and sends no regenerateCard on Cancel', async () => {
  const card = makeCard({ status: 'approved' });
  await withBackend([card], async (host, c) => {
    Object.assign(host.catalog.models[0], { supportedLevels: ['high'] });
    host.catalog.slots.strong = { model: { provider: 'scratch', id: 'writer' }, thinkingLevel: 'high' };
    const window = new Window(); Object.assign(globalThis, { document: window.document });
    const view = window.document.createElement('div'), header = window.document.createElement('div');
    window.document.body.append(view, header);
    const controller = new AbortController();
    const calls: string[] = [];
    const ctx = {
      call: async (name: string, input?: unknown) => { calls.push(name); return c.call(name, input); },
      signal: controller.signal, ui: fakeUi(), onResync: () => () => {},
    } as unknown as PluginFrontendContext;
    const rendered = mountReview(ctx, view as unknown as HTMLElement, controller.signal, { peers: new Set(), onChanged: async () => {}, headerAside: header as unknown as HTMLElement });
    const buttonIn = (root: { querySelectorAll(selector: string): Iterable<{ textContent: string | null; click(): void }> }, text: string) =>
      [...root.querySelectorAll('button')].find(b => b.textContent === text);
    try {
      await until(() => !!view.querySelector('.ab-rewrite-form'));
      buttonIn(view, 'Queue rewrite')!.click();
      await until(() => !!window.document.querySelector('.ab-dialog'));
      const dialog = window.document.querySelector('.ab-dialog')!;
      assert.match(dialog.textContent!, /Queue rewrite/);
      assert.match(dialog.textContent!, /Writer, high reasoning \(strong model\)/);
      assert.match(dialog.textContent!, /About \$\d+\.\d{4}, first attempt/);
      assert.match(dialog.textContent!, /original.*unchanged.*accept/i);
      assert.equal(calls.includes('regenerateCard'), false);
      buttonIn(dialog, 'Cancel')!.click();
      await until(() => !window.document.querySelector('.ab-dialog') && !view.querySelector('.ab-status')?.textContent);
      assert.ok(calls.includes('preflightRegeneration'));
      assert.equal(calls.includes('regenerateCard'), false);
      assert.equal(host.workers.starts.length, 0);

      await c.call('generationSettings', { model: { provider: 'scratch', id: 'free' } });
      buttonIn(view, 'Queue rewrite')!.click();
      await until(() => !!window.document.querySelector('.ab-dialog'));
      const freeDialog = window.document.querySelector('.ab-dialog')!;
      assert.match(freeDialog.textContent!, /Free/);
      assert.doesNotMatch(freeDialog.textContent!, /\(strong model\)/);
      assert.match(freeDialog.textContent!, /No cost estimate available\./);
      buttonIn(freeDialog, 'Cancel')!.click();
      await until(() => !window.document.querySelector('.ab-dialog'));
      assert.equal(calls.includes('regenerateCard'), false);
      assert.equal(host.workers.starts.length, 0);
    } finally { rendered.dispose(); controller.abort(); await window.close(); }
  });
});

test('Review confirms model and cost before Write anyway on a skipped rewrite, cancels cleanly, and confirms with preflightId', async () => {
  const original = makeCard({ status: 'approved' });
  const covering = makeCard({ nodeId: 'n_other', sourceSnapshot: undefined, ...replacement, back: 'Assumption A.' });
  await withBackend([original, covering], async (host, c) => {
    Object.assign(host.catalog.models[0], { supportedLevels: ['high'] });
    host.catalog.slots.strong = { model: { provider: 'scratch', id: 'writer' }, thinkingLevel: 'high' };
    const first = byId(await queue(c.call, original), original.id).regeneration!;
    await until(() => !!workerFor(host, first.requestId));
    host.workers.succeed(workerFor(host, first.requestId).id, { targets: [{ nodeId: 'n_a', cards: [], skipReason: 'Already covered.', earlierRepeatOf: covering.id }] });
    const skipped = await waitForJob(c, original.id, 'repeatSkipped');

    const window = new Window(); Object.assign(globalThis, { document: window.document });
    const view = window.document.createElement('div'), header = window.document.createElement('div');
    window.document.body.append(view, header);
    const controller = new AbortController();
    const calls: Array<{ name: string; input?: unknown }> = [];
    const ctx = {
      call: async (name: string, input?: unknown) => { calls.push({ name, input }); return c.call(name, input); },
      signal: controller.signal, ui: fakeUi(), onResync: () => () => {},
    } as unknown as PluginFrontendContext;
    const rendered = mountReview(ctx, view as unknown as HTMLElement, controller.signal, { peers: new Set(), onChanged: async () => {}, headerAside: header as unknown as HTMLElement });
    const buttonIn = (root: { querySelectorAll(selector: string): Iterable<{ textContent: string | null; click(): void }> }, text: string) =>
      [...root.querySelectorAll('button')].find(b => b.textContent === text);
    try {
      await until(() => !!buttonIn(view, 'Write anyway'));
      buttonIn(view, 'Write anyway')!.click();
      await until(() => !!window.document.querySelector('.ab-dialog'));
      const dialog = window.document.querySelector('.ab-dialog')!;
      assert.match(dialog.textContent!, /Write anyway/);
      assert.match(dialog.textContent!, /Writer, high reasoning/);
      assert.doesNotMatch(dialog.textContent!, /\(strong model\)/);
      assert.match(dialog.textContent!, /About \$\d+\.\d{4}, first attempt/);
      assert.match(dialog.textContent!, /original.*unchanged.*accept/i);
      assert.equal(calls.some(entry => entry.name === 'rewriteAnyway'), false);
      buttonIn(dialog, 'Cancel')!.click();
      await until(() => !window.document.querySelector('.ab-dialog') && !view.querySelector('.ab-status')?.textContent);
      assert.ok(calls.some(entry => entry.name === 'preflightRewriteAnyway'));
      assert.equal(calls.some(entry => entry.name === 'rewriteAnyway'), false);
      assert.equal(host.workers.starts.length, 1);

      buttonIn(view, 'Write anyway')!.click();
      await until(() => !!window.document.querySelector('.ab-dialog'));
      const confirmDialogEl = window.document.querySelector('.ab-dialog')!;
      buttonIn(confirmDialogEl, 'Write anyway')!.click();
      await until(() => host.workers.starts.length === 2);
      const rewriteCall = calls.find(entry => entry.name === 'rewriteAnyway');
      assert.ok(rewriteCall);
      const sent = rewriteCall.input as { id: string; requestId: string; preflightId?: string };
      assert.equal(sent.id, original.id);
      assert.equal(sent.requestId, skipped.requestId);
      assert.equal(typeof sent.preflightId, 'string');
      assert.ok(sent.preflightId!.length > 0);
    } finally { rendered.dispose(); controller.abort(); await window.close(); }
  });
});

test('queued rewrite fails without starting a worker if a sibling edit grows the prompt beyond the confirmed margin', async () => {
  const blocker = makeCard({ nodeId: 'n_b', nodeName: 'Beta', sourceSnapshot: undefined, front: 'Blocker cue?', back: 'Blocker answer.' });
  const target = makeCard();
  const sibling = makeCard({ front: 'What follows from alpha under A?', back: 'Beta.' });
  await withBackend([blocker, target, sibling], async (host, c) => {
    assert.equal(REWRITE_INPUT_GROWTH_FACTOR, 1.25);
    const first = byId(await queue(c.call, blocker), blocker.id).regeneration!;
    await until(() => !!workerFor(host, first.requestId));
    assert.equal(host.workers.starts.length, 1);

    const second = byId(await queue(c.call, target), target.id).regeneration!;
    assert.equal((await waitForJob(c, target.id, 'queued')).requestId, second.requestId);

    await c.call('edit', { id: sibling.id, revision: shownRevision((await c.call('snapshot')).cards, sibling.id), front: sibling.front, back: 'Long sibling explanation. '.repeat(2000), extra: '' });
    host.workers.succeed(workerFor(host, first.requestId).id, { targets: [{ nodeId: 'n_b', cards: [replacement] }] });

    const failed = await waitForJob(c, target.id, 'failed');
    assert.equal(
      failed.error,
      'This rewrite now needs a larger prompt than the estimate you confirmed. Keep the original, then queue the rewrite again to see a new estimate.',
    );
    assert.equal(host.workers.starts.length, 1);
  });
});

test('a small sibling edit within the confirmed margin still dispatches, and a grown rewrite does not stall later queued jobs', async () => {
  const blocker = makeCard({ nodeId: 'n_b', nodeName: 'Beta', sourceSnapshot: undefined, front: 'Blocker cue?', back: 'Blocker answer.' });
  const grown = makeCard();
  const grownSibling = makeCard({ front: 'Alpha sibling?', back: 'Short.' });
  const within = makeCard({ nodeId: 'n_c', nodeName: 'Gamma', sourceSnapshot: undefined, front: 'Gamma cue?', back: 'Gamma answer.' });
  const withinSibling = makeCard({ nodeId: 'n_c', nodeName: 'Gamma', sourceSnapshot: undefined, front: 'Gamma sibling?', back: 'Original.' });
  await withBackend([blocker, grown, grownSibling, within, withinSibling], async (host, c) => {
    const first = byId(await queue(c.call, blocker), blocker.id).regeneration!;
    await until(() => !!workerFor(host, first.requestId));
    const grownJob = byId(await queue(c.call, grown), grown.id).regeneration!;
    const withinJob = byId(await queue(c.call, within), within.id).regeneration!;
    assert.equal((await waitForJob(c, grown.id, 'queued')).requestId, grownJob.requestId);
    assert.equal((await waitForJob(c, within.id, 'queued')).requestId, withinJob.requestId);

    await c.call('edit', { id: grownSibling.id, revision: shownRevision((await c.call('snapshot')).cards, grownSibling.id), front: grownSibling.front, back: 'Long sibling explanation. '.repeat(2000), extra: '' });
    await c.call('edit', { id: withinSibling.id, revision: shownRevision((await c.call('snapshot')).cards, withinSibling.id), front: withinSibling.front, back: 'Original, slightly clarified.', extra: '' });
    host.workers.succeed(workerFor(host, first.requestId).id, { targets: [{ nodeId: 'n_b', cards: [replacement] }] });

    const failed = await waitForJob(c, grown.id, 'failed');
    assert.equal(
      failed.error,
      'This rewrite now needs a larger prompt than the estimate you confirmed. Keep the original, then queue the rewrite again to see a new estimate.',
    );
    await until(() => !!workerFor(host, withinJob.requestId));
    assert.equal(workerFor(host, grownJob.requestId), undefined);
    assert.equal(host.workers.starts.length, 2);
    assert.match(workerFor(host, withinJob.requestId).prompt, /Original, slightly clarified\./);
  });
});

test('the prompt-growth guard applies to a confirmed Write anyway retry', async () => {
  const blocker = makeCard({ nodeId: 'n_b', nodeName: 'Beta', sourceSnapshot: undefined, front: 'Blocker cue?', back: 'Blocker answer.' });
  const original = makeCard();
  const sibling = makeCard({ front: 'Alpha sibling?', back: 'Short.' });
  const covering = makeCard({ nodeId: 'n_other', sourceSnapshot: undefined, ...replacement, back: 'Assumption A.' });
  await withBackend([blocker, original, sibling, covering], async (host, c) => {
    const initial = byId(await queue(c.call, original), original.id).regeneration!;
    await until(() => !!workerFor(host, initial.requestId));
    host.workers.succeed(workerFor(host, initial.requestId).id, { targets: [{ nodeId: 'n_a', cards: [], skipReason: 'Already covered.', earlierRepeatOf: covering.id }] });
    const skipped = await waitForJob(c, original.id, 'repeatSkipped');

    const blockJob = byId(await queue(c.call, blocker), blocker.id).regeneration!;
    await until(() => !!workerFor(host, blockJob.requestId));
    assert.equal(host.workers.starts.length, 2);

    const retry = byId(await queueRewriteAnyway(c.call, original, skipped.requestId), original.id).regeneration!;
    assert.equal((await waitForJob(c, original.id, 'queued')).requestId, retry.requestId);

    await c.call('edit', { id: sibling.id, revision: shownRevision((await c.call('snapshot')).cards, sibling.id), front: sibling.front, back: 'Long sibling explanation. '.repeat(2000), extra: '' });
    host.workers.succeed(workerFor(host, blockJob.requestId).id, { targets: [{ nodeId: 'n_b', cards: [replacement] }] });

    const failed = await waitForJob(c, original.id, 'failed');
    assert.equal(
      failed.error,
      'This rewrite now needs a larger prompt than the estimate you confirmed. Keep the original, then queue the rewrite again to see a new estimate.',
    );
    assert.equal(host.workers.starts.length, 2);
  });
});

test('regenerateCard and rewriteAnyway persist confirmedInputTokens equal to preflight inputTokens, and legacy queued records still dispatch', async () => {
  const original = makeCard();
  const covering = makeCard({ nodeId: 'n_other', sourceSnapshot: undefined, ...replacement, back: 'Assumption A.' });
  const legacyCard = makeCard({ nodeId: 'n_c', nodeName: 'Gamma', sourceSnapshot: undefined, front: 'Gamma cue?', back: 'Gamma answer.' });
  const legacySibling = makeCard({ nodeId: 'n_c', nodeName: 'Gamma', sourceSnapshot: undefined, front: 'Gamma sibling?', back: 'Long sibling explanation. '.repeat(2000) });
  await fixture(async (host, directory) => {
    const store = await StateStore.open(directory), c = host.context(directory), delivery = new DeliveryService(store);
    const rewrite = new RegenerationService(c.ctx, store, delivery);
    const call = rewrite.command.bind(rewrite) as Call;
    try {
      await rewrite.activate();

      const p1 = await call<RegenerationPreflight>('preflightRegeneration', startInput(original));
      const prepared1 = prepareRegeneration(
        store.snapshot(), original,
        { cardId: original.id, requestId: 'check-1', revision: regenerationRevision(original), instruction: '', status: 'queued', modelSpec: p1.model },
        host.catalog as never,
      );
      assert.equal(p1.inputTokens, prepared1.inputTokens);
      assert.ok(((prepared1.options.input as WriterInput).targets[0].earlierRepeatCandidates?.length ?? 0) > 0);

      const first = byId(await call('regenerateCard', { ...startInput(original), preflightId: p1.preflightId }), original.id).regeneration!;
      await until(() => !!workerFor(host, first.requestId));
      const savedAfterRegenerate = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8')) as State;
      assert.equal(savedAfterRegenerate.regenerations?.find(r => r.requestId === first.requestId)?.confirmedInputTokens, p1.inputTokens);

      host.workers.succeed(workerFor(host, first.requestId).id, { targets: [{ nodeId: 'n_a', cards: [], skipReason: 'Already covered.', earlierRepeatOf: covering.id }] });
      await until(() => byId(delivery.snapshot(), original.id).regeneration?.status === 'repeatSkipped');

      const p2 = await call<RegenerationPreflight>('preflightRewriteAnyway', { id: original.id, requestId: first.requestId });
      const prepared2 = prepareRegeneration(
        store.snapshot(), original,
        { cardId: original.id, requestId: 'check-2', revision: regenerationRevision(original), instruction: '', status: 'queued', writeAnyway: true, modelSpec: p2.model },
        host.catalog as never,
      );
      assert.equal(p2.inputTokens, prepared2.inputTokens);

      const retry = byId(await call('rewriteAnyway', { id: original.id, requestId: first.requestId, preflightId: p2.preflightId }), original.id).regeneration!;
      await until(() => !!workerFor(host, retry.requestId));
      const savedAfterRetry = JSON.parse(await readFile(path.join(directory, 'state.json'), 'utf8')) as State;
      assert.equal(savedAfterRetry.regenerations?.find(r => r.requestId === retry.requestId)?.confirmedInputTokens, p2.inputTokens);

      // Inject a legacy queued record without confirmedInputTokens while retry is running; it must still dispatch.
      await delivery.exclusive(async () => {
        await delivery.save(s => {
          s.regenerations!.push({ cardId: legacyCard.id, requestId: 'legacy-queued', revision: regenerationRevision(legacyCard), instruction: '', status: 'queued' });
        });
      });
      host.workers.succeed(workerFor(host, retry.requestId).id, result());
      await until(() => !!workerFor(host, 'legacy-queued'));
      assert.equal(workerFor(host, 'legacy-queued').requestId, 'legacy-queued');
    } finally { await rewrite.close(); await delivery.close(); }
  }, [original, covering, legacyCard, legacySibling]);
});

test('validateRegenerations accepts absent or valid confirmedInputTokens and rejects invalid values', () => {
  const card = makeCard(), ids = new Set([card.id]);
  const base = { cardId: card.id, requestId: 'req-1', revision: regenerationRevision(card), instruction: '', status: 'queued' };
  assert.doesNotThrow(() => validateRegenerations([base], ids));
  assert.doesNotThrow(() => validateRegenerations([{ ...base, confirmedInputTokens: 1 }], ids));
  assert.doesNotThrow(() => validateRegenerations([{ ...base, confirmedInputTokens: 2500 }], ids));
  for (const confirmedInputTokens of [0, -1, -50, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '100', null, true, {}]) {
    assert.throws(() => validateRegenerations([{ ...base, confirmedInputTokens }], ids), /Invalid card regeneration state/);
  }
});

test('validateRegenerations accepts absent or valid confirmed writer settings and rejects malformed ones', () => {
  const card = makeCard(), ids = new Set([card.id]);
  const base = { cardId: card.id, requestId: 'req-1', revision: regenerationRevision(card), instruction: '', status: 'queued' };
  const settings = { cardsPerNode: 2, model: null, enabledKinds: ['fact'], cloze: 'auto', writerNotes: 'Short answers.' };
  assert.doesNotThrow(() => validateRegenerations([{ ...base, settings }], ids));
  const { writerNotes: _notes, ...withoutNotes } = settings;
  assert.doesNotThrow(() => validateRegenerations([{ ...base, settings: withoutNotes }], ids));
  const { cloze: _cloze, ...unresolvedCloze } = settings;
  for (const bad of [null, 'auto', unresolvedCloze, { ...settings, cloze: 'always' }, { ...settings, enabledKinds: ['compose'] }, { ...settings, writerNotes: ' padded ' }]) {
    assert.throws(() => validateRegenerations([{ ...base, settings: bad }], ids), /Invalid card regeneration state/);
  }
});

test('a stale Review view cannot approve, save over or drop cards changed in another view, and keeps unsent edits', async () => {
  const card = makeCard(), other = makeCard({ nodeId: 'n_b', front: 'Which assumption does beta need?', back: 'Assumption B.' });
  await withBackend([card, other], async (host, c) => {
    const window = new Window(); Object.assign(globalThis, { document: window.document });
    const view = window.document.createElement('div'), header = window.document.createElement('div');
    window.document.body.append(view, header);
    const controller = new AbortController();
    const ctx = { call: c.call, signal: controller.signal, ui: fakeUi(), onResync: () => () => {} } as unknown as PluginFrontendContext;
    const rendered = mountReview(ctx, view as unknown as HTMLElement, controller.signal, { peers: new Set(), onChanged: async () => {}, headerAside: header as unknown as HTMLElement });
    const article = (id: string) => view.querySelector(`article[data-card-id="${id}"]`)!;
    const label = (text: string, root: { querySelectorAll(s: string): ArrayLike<Element> } = view) => [...Array.from(root.querySelectorAll('button'))].find(b => b.textContent === text) as HTMLButtonElement | undefined;
    const saved = async (id: string) => byId(await c.call('snapshot'), id);
    const editElsewhere = async (id: string, front: string) => {
      const now = await saved(id);
      await c.call('edit', { id, revision: regenerationRevision(now), front, back: now.back, extra: now.extra });
    };
    try {
      await until(() => !!article(card.id) && !!article(other.id) && !!label('Approve all drafts (2)'));
      // Start an edit, then another view accepts a rewrite of the same card.
      label('Edit', article(card.id))!.click();
      const front = article(card.id).querySelector('textarea')!;
      front.value = 'My unsaved wording?'; front.dispatchEvent(new window.Event('input'));
      const job = byId(await queue(c.call, card), card.id).regeneration!;
      await until(() => !!workerFor(host, job.requestId));
      host.workers.succeed(workerFor(host, job.requestId).id, result());
      await waitForJob(c, card.id, 'ready');
      await c.call('acceptRegeneration', { id: card.id, requestId: job.requestId });
      label('Save', article(card.id))!.click();
      await until(() => /changed in another view/.test(view.textContent ?? '') && !label('Save', article(card.id)));
      assert.equal(article(card.id).querySelector('textarea')!.value, 'My unsaved wording?');
      assert.match(article(card.id).textContent!, /Copy your unsaved edits before cancelling to see the current card/);
      assert.equal((await saved(card.id)).front, replacement.front);
      label('Cancel', article(card.id))!.click();
      await until(() => article(card.id).textContent!.includes(replacement.front));

      // A stale single approval is refused, and the view shows the current card.
      await editElsewhere(card.id, 'Changed in the other view?');
      label('Approve', article(card.id))!.click();
      await until(() => article(card.id).textContent!.includes('Changed in the other view?'));
      assert.equal((await saved(card.id)).status, 'draft');

      // Bulk approval checks the whole selection before changing anything.
      await editElsewhere(other.id, 'Which assumption does beta need, exactly?');
      label('Approve all drafts (2)')!.click();
      await until(() => !!window.document.querySelector('.ab-dialog'));
      label('Approve', window.document.querySelector('.ab-dialog')!)!.click();
      await until(() => /1 of 2 selected cards changed in another view\. Nothing was saved/.test(view.textContent ?? ''));
      assert.deepEqual([(await saved(card.id)).status, (await saved(other.id)).status], ['draft', 'draft']);
      assert.ok(article(other.id).textContent!.includes('Which assumption does beta need, exactly?'));

      // A stale drop is refused too.
      await editElsewhere(other.id, 'Which assumption does beta rely on?');
      label('Drop', article(other.id))!.click();
      await until(() => article(other.id).textContent!.includes('Which assumption does beta rely on?'));
      assert.equal((await saved(other.id)).status, 'draft');
    } finally { rendered.dispose(); controller.abort(); await window.close(); }
  });
});

test('approve, edit and drop require the revisions the view showed', async () => {
  const card = makeCard();
  await withBackend([card], async (_host, c) => {
    const revision = regenerationRevision(card);
    await assert.rejects(c.call('approve', { ids: [card.id] }), /Refresh the cards/);
    await assert.rejects(c.call('approve', { ids: [card.id], revisions: ['old'] }), /This card changed in another view\. Nothing was saved/);
    await assert.rejects(c.call('edit', { id: card.id, front: 'New?', back: 'A.', extra: '' }), /Refresh the cards/);
    await assert.rejects(c.call('drop', { ids: [card.id], revisions: [revision, revision] }), /Refresh the cards/);
    assert.equal(byId(await c.call('snapshot'), card.id).status, 'draft');
    const edited = byId(await c.call('edit', { id: card.id, revision, front: 'New?', back: 'A.', extra: '' }), card.id);
    await assert.rejects(c.call('approve', { ids: [card.id], revisions: [revision] }), /changed in another view/);
    assert.equal(byId(await c.call('approve', { ids: [card.id], revisions: [regenerationRevision(edited)] }), card.id).status, 'approved');
  });
});
