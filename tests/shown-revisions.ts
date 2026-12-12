// Approve, Save and Drop name the card revisions a Review view showed (src/anki/delivery.ts).
// Backend tests read them from a snapshot, as the view does.
import { regenerationRevision } from '../src/regeneration/types.ts';

type ShownCard = Parameters<typeof regenerationRevision>[0];

/** The revision of one card in a snapshot, or '' when the card is not there. */
export const shownRevision = (cards: readonly ShownCard[], id: string): string => {
  const card = cards.find(c => c.id === id);
  return card ? regenerationRevision(card) : '';
};

/** Approve and Drop input for these cards as the snapshot shows them. */
export const shown = (cards: readonly ShownCard[], ids: readonly string[]): { ids: string[]; revisions: string[] } =>
  ({ ids: [...ids], revisions: ids.map(id => shownRevision(cards, id)) });
