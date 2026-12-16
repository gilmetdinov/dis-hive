import type { restore as ruRestore, state as ruState } from '../ru/restore.js';

export const restore: typeof ruRestore = {
  sessionGone: (agent: string) =>
    `The **${agent}** session that asked this has ended — there is no one to pass the answer to.`,
  ownerChanged: (agent: string) =>
    `The name **${agent}** now belongs to another person’s agent — the answer is not passed to it.`,
  askedAgain: (link: string) => `The agent asked this again — answer on the new card: ${link}`,
  askedAgainLine: (link: string) => `↪️ asked again: ${link}`,
  sessionGoneLine: '⚪ the session has ended — no answer needed',
  answeredBy: (by: string) => `${by} has already answered this.`,
  expired: (days: number) =>
    `This card is out of date: card decisions are kept for ${days} days. If the question still matters, the agent will ask again.`,
  queued: (agent: string) =>
    `-# **${agent}** is offline right now — it will get this when it reconnects.`,
};

export const state: typeof ruState = {
  corrupt: (file: string, copy: string, error: string) =>
    `The dis-hive state file ${file} is damaged (${error}). A copy is saved at ${copy}. The Hub stopped and did not touch the file: restore it from the copy or a backup and start again.`,
  newer: (file: string, version: number) =>
    `The state file ${file} was written by a newer dis-hive (format ${version}). Update dis-hive; the file is untouched.`,
  locked: (file: string, holder: string) =>
    `The state file ${file} is held by another process (${holder}). Try again in a few seconds.`,
  runtimeCorrupt: (file: string, copy: string) =>
    `The runtime state file ${file} was damaged and moved aside to ${copy}; the Hub continues without it: queued letters, questions and cards from before the restart are not restored.`,
};
