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
 *
 * No-leak note for the normal path (Chat.svelte `showResults = voted ||
 * closed || pollPreviewVisible(...)`): on a hide_results_until_close poll the
 * server sends min pollResults with ONLY the voter's own chosen option
 * (voters=0) until close, so `voted` reveals just the user's own choice — not
 * others' counts. The preview gate below already excludes hidden non-creator
 * polls; full counts arrive only at close or for the creator. See the
 * Chat.svelte gate comment for the reference-client evidence.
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

/** Normalized percentages for every poll answer; single-choice complete counts sum to 100%. */
export function answerPercents(poll: PollData): number[] {
  const count = poll.answers.length;
  if (count === 0) return [];
  if (poll.totalVoters <= 0) return poll.answers.map(() => 0);

  if (poll.multipleChoice) {
    return poll.answers.map((a) => Math.round((a.voters / poll.totalVoters) * 100));
  }

  let voterSum = 0;
  for (const answer of poll.answers) voterSum += answer.voters;
  if (voterSum !== poll.totalVoters) {
    return poll.answers.map((a) => Math.round((a.voters / poll.totalVoters) * 100));
  }

  // Largest-remainder (Hamilton) method keeps single-choice percentages summing to 100%.
  const exacts = poll.answers.map((a) => (a.voters / poll.totalVoters) * 100);
  const pcts = exacts.map((v) => Math.floor(v));
  let remainder = 100 - pcts.reduce((sum, v) => sum + v, 0);
  if (remainder > 0) {
    const order = exacts
      .map((exact, index) => ({
        index,
        frac: exact - pcts[index],
        voters: poll.answers[index].voters,
      }))
      .sort((a, b) => (b.frac !== a.frac ? b.frac - a.frac : b.voters !== a.voters ? b.voters - a.voters : a.index - b.index));
    for (let i = 0; i < remainder && i < order.length; i++) {
      pcts[order[i].index] += 1;
    }
  }
  return pcts;
}

/** Share of the vote one answer holds, rounded to whole percents. */
export function answerPercent(poll: PollData, answer: PollAnswer): number {
  const idx = poll.answers.indexOf(answer);
  if (idx >= 0) return answerPercents(poll)[idx];
  const byOpt = poll.answers.findIndex((a) => a.option === answer.option);
  if (byOpt >= 0) return answerPercents(poll)[byOpt];
  return poll.totalVoters > 0 ? Math.round((answer.voters / poll.totalVoters) * 100) : 0;
}