// Pure poll helpers: the results-before-voting preview gate and the
// answer percentage. No IPC, no state — vitest pins the exact rules.

import type { PollAnswer, PollData } from "./ipc";

/**
 * Whether an OPEN, not-yet-voted poll may show its results as a preview
 * (the showResultsBeforeVoting setting). The server already sends
 * pollResults for public polls; this gate only decides if they are drawn.
 * Closed or voted polls show results through the normal path instead —
 * this function covers the PRE-VOTE preview only, and previewing never
 * sends a vote.
 */
export function pollPreviewVisible(poll: PollData, showResultsBeforeVoting: boolean): boolean {
  return (
    showResultsBeforeVoting &&
    poll.hasResults &&
    poll.totalVoters > 0 &&
    poll.answers.length > 0 &&
    !poll.closed &&
    (!poll.hideResultsUntilClose || poll.creator)
  );
}

/** Share of the vote one answer holds, rounded to whole percents. */
export function answerPercent(poll: PollData, answer: PollAnswer): number {
  return poll.totalVoters > 0 ? Math.round((answer.voters / poll.totalVoters) * 100) : 0;
}