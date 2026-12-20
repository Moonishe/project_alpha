export type MessageCardFixtureId = 'release-note' | 'weekend-plan';
export type MessageCardTheme = 'light' | 'dark';
export type MessageCardBackground = 'plain' | 'gradient' | 'dots';

export interface MessageCardOptions {
  theme: MessageCardTheme;
  background: MessageCardBackground;
  anonymizeName: boolean;
  anonymizeAvatar: boolean;
  anonymizeQuote: boolean;
  showDate: boolean;
  showReactions: boolean;
}

export interface MessageCardRequest {
  fixtureId: MessageCardFixtureId;
  options?: Partial<MessageCardOptions>;
}

export interface MessageCardReaction {
  readonly label: string;
  readonly count: number;
}

export interface MessageCardQuote {
  readonly author: string;
  readonly body: string;
}

export interface MessageCardContent {
  readonly fixtureId: MessageCardFixtureId;
  readonly fixtureLabel: string;
  readonly demoLabel: string;
  readonly options: MessageCardOptions;
  readonly author: string;
  readonly avatar: string;
  readonly body: string;
  readonly quote: MessageCardQuote;
  readonly date: string | null;
  readonly reactions: readonly MessageCardReaction[];
}

export const DEMO_MESSAGE_CARD_LABEL = 'Синтетические демонстрационные данные';

export const MESSAGE_CARD_FIXTURES = Object.freeze([
  Object.freeze({ id: 'release-note' as const, label: 'Демо: заметка о релизе' }),
  Object.freeze({ id: 'weekend-plan' as const, label: 'Демо: план выходных' }),
]);

export const DEFAULT_MESSAGE_CARD_OPTIONS: Readonly<MessageCardOptions> = Object.freeze({
  theme: 'light',
  background: 'gradient',
  anonymizeName: true,
  anonymizeAvatar: true,
  anonymizeQuote: true,
  showDate: true,
  showReactions: true,
});

// These fixtures are intentionally local and contain no Telegram, account, network, or IPC data.
const fixtures = {
  'release-note': {
    author: 'Nova Demo',
    avatar: 'ND',
    body: 'The imaginary paper-plane club has a new meeting spot. Bring a colorful sheet of paper and one bright idea!',
    quote: { author: 'Kai Example', body: 'Shall we try a new design at our next fictional meetup?' },
    date: '12 May 2025 · 14:30 UTC',
    reactions: [{ label: '★', count: 4 }, { label: '♥', count: 2 }],
  },
  'weekend-plan': {
    author: 'Mira Sample',
    avatar: 'MS',
    body: 'A made-up weekend plan: sketch a tiny garden, invent names for the flowers, and enjoy a cup of tea.',
    quote: { author: 'Rowan Demo', body: 'Let’s add a little reading bench to our imaginary garden.' },
    date: '18 May 2025 · 09:15 UTC',
    reactions: [{ label: '♥', count: 3 }, { label: '★', count: 1 }],
  },
} satisfies Record<MessageCardFixtureId, Omit<MessageCardContent, 'fixtureId' | 'fixtureLabel' | 'demoLabel' | 'options'>>;

function fixtureLabel(id: MessageCardFixtureId): string {
  return MESSAGE_CARD_FIXTURES.find((fixture) => fixture.id === id)?.label ?? id;
}

export function buildMessageCard(request: MessageCardRequest): MessageCardContent {
  if (!Object.prototype.hasOwnProperty.call(fixtures, request.fixtureId)) {
    throw new Error('Unknown synthetic message-card fixture.');
  }
  const input = request.options;
  const options: MessageCardOptions = {
    theme: input?.theme === 'dark' ? 'dark' : 'light',
    background: input?.background === 'plain' || input?.background === 'dots' ? input.background : 'gradient',
    anonymizeName: input?.anonymizeName !== false,
    anonymizeAvatar: input?.anonymizeAvatar !== false,
    anonymizeQuote: input?.anonymizeQuote !== false,
    showDate: input?.showDate !== false,
    showReactions: input?.showReactions !== false,
  };
  const fixture = fixtures[request.fixtureId];
  return {
    fixtureId: request.fixtureId,
    fixtureLabel: fixtureLabel(request.fixtureId),
    demoLabel: DEMO_MESSAGE_CARD_LABEL,
    options,
    author: options.anonymizeName ? 'Anonymous' : fixture.author,
    avatar: options.anonymizeAvatar ? '?' : fixture.avatar,
    body: fixture.body,
    quote: options.anonymizeQuote
      ? { author: 'Anonymous quote', body: '[Quoted content hidden]' }
      : { ...fixture.quote },
    date: options.showDate ? fixture.date : null,
    reactions: options.showReactions ? fixture.reactions.map((reaction) => ({ ...reaction })) : [],
  };
}
