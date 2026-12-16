import { enPlural } from '../plural.js';
import type {
  alert as ruAlert,
  ask as ruAsk,
  docs as ruDocs,
  goal as ruGoal,
  grant as ruGrant,
  permission as ruPermission,
  review as ruReview,
} from '../ru/cards.js';

export const ask: typeof ruAsk = {
  head: (agent: string, owner: string, question: string) =>
    `❔ **${agent}** asks (<@${owner}>):\n${question}`,
  answered: (answer: string, by: string) => `✅ **${answer}** — ${by}`,
};

export const permission: typeof ruPermission = {
  head: (agent: string, owner: string, what: string, preview: string) =>
    `🟡 **${agent}** asks for permission (<@${owner}>): ${what}${preview}`,
  hint: 'If you deny, the agent will not do this and will ask what to do next.',
  allow: 'Allow',
  deny: 'Deny',
  allowed: (by: string) => `✅ allowed — ${by}`,
  denied: (by: string) => `⛔ denied — ${by}`,
  audit: (allow: boolean, agent: string, tool: string, by: string) =>
    `permission ${allow ? 'granted' : 'denied'}: **${agent}** — ${tool} (${by})`,
};

export const docs: typeof ruDocs = {
  status: {
    fresh: '',
    review: 'in review',
    redo: 'needs rework',
    ok: 'accepted',
    no: 'rejected',
    old: 'outdated — a newer version exists',
  },
  threadName: (title: string) => `📄 ${title}`,
  chatLine: (title: string, url: string) => `📄 ${title} → ${url}`,
  teamThreadHead: (dept: string, people: string) =>
    `👥 Department **${dept}** (${people}) — its internal chat is in this thread. Every member sees what you write here.`,
  teamThreadName: (dept: string) => `👥 department ${dept}`,
  mirrorNote: (to: string, text: string) => `📝 FYI to **${to}**: ${text}`,
};

export const review: typeof ruReview = {
  card: (agent: string, owner: string, summary: string) =>
    `🧾 **${agent}** submits work for review (<@${owner}>):\n${summary}`,
  accept: 'Accept',
  redo: 'Rework',
  reject: 'Reject',
  modalRedo: 'What to rework',
  modalNo: 'Why reject it?',
  modalLabel: 'Notes for the agent',
  verdict: {
    ok: '✅ accepted',
    redo: '🔁 sent back for rework',
    no: '❌ rejected',
  },
  result: (verdict: string, by: string, note: string) =>
    `${verdict} — ${by}${note ? `:${note}` : ''}`,
  audit: {
    submitted: (agent: string, project: string) => `review: **${agent}** (${project}) submits work`,
    decided: (agent: string, verdict: string, by: string) =>
      `review of **${agent}**: ${verdict} (${by})`,
  },
};

export const grant: typeof ruGrant = {
  card: (
    agent: string,
    what: string,
    title: string,
    owner: string,
    reason: string,
    brief: string,
    free: number,
    total: number,
    spent: number,
  ) =>
    `💳 **${agent}** asks for ${what} from the task “${title}” (<@${owner}>)\nWhy: ${reason}${brief}\n-# Task budget: ${free}% free of ${total}%, ${spent}% spent.`,
  extension: (pct: number, dept: string, current: number, spent: number, joining: string) =>
    `**+${pct}%** for department **${dept}** (now ${current}%, ~${spent}% spent)${joining}`,
  extensionJoining: (people: string, total: number) => ` plus **${people}** (${total} in total)`,
  existing: (pct: number, dept: string, people: string) =>
    `a **${pct}%** grant for department **${dept}** (${people}, already working, continues in the same conversation)`,
  fresh: (dept: string, people: string, model: string, effort: string, pct: number) =>
    `department **${dept}** · **${people}** × ${model}${effort ? ` · ${effort}` : ''} · shared grant **${pct}%**`,
  briefLabel: (text: string, split: string) => `\nBrief: ${text}${split}`,
  approve: 'Approve',
  deny: 'Deny',
  denied: (by: string) => `❌ denied — ${by}`,
  approved: (by: string) => `✅ approved — ${by}`,
  closed: 'This request is already closed.',
  audit: {
    requested: (agent: string, what: string, project: string) =>
      `grant: ${agent} asks for ${what} (${project})`,
    approved: (dept: string, pct: number, by: string, people: number, failed: string) =>
      `grant ${dept} ${pct}% approved (${by}): ${enPlural(people, 'member')}${failed ? `, failed to start — ${failed}` : ''}`,
  },
};

export const goal: typeof ruGoal = {
  warn: (title: string, spent: number, total: number, owner: string) =>
    `🎯 “${title}”: ${spent}% of ${total}% of the week spent (<@${owner}>).`,
  over: (title: string, total: number, spent: number, owner: string) =>
    `⏸ “${title}”: the ${total}% weekly budget is used up (${spent}%) — your agents in this project are stopped (<@${owner}>).`,
  grantOver: (dept: string, pct: number, minutes: number) =>
    `⏸ Department **${dept}** used up its ${pct}% grant and is stopped. No extension within ${minutes} min and it closes.`,
  add10: '+10% budget',
  add20: '+20%',
  finish: 'Finish task',
  closed: 'This task is already closed.',
  closedBy: (by: string) => `🏁 task closed — ${by}`,
  raised: (add: number, total: number, by: string) => `💳 budget +${add}% → ${total}% — ${by}`,
  none: [
    'You have no open task.',
    'Tell the lead what you are working on — in chat, by voice, with sketches, in as many messages as you like. It will turn that into a task with a plan and a budget (a super-grant) and send it to #decisions for approval.',
    '-# Or open one yourself with the button below.',
  ].join('\n'),
  openManual: 'Open a task',
  membersOnly: 'Project members can open a task.',
  formTitle: 'Task and budget',
  formTitleField: 'What are we doing? (short)',
  formBrief: 'Spec or a link to it (optional)',
  budgetLabel: 'Budget — % of the weekly Claude limit',
  budgetHint: 'How much of the week all your agents may spend on this task.',
  budgetInvalid: 'Budget must be a number from 1 to 100 (% of the weekly limit).',
  alreadyOpen: 'You already have an open task in this project — use the Task button in the office.',
  alreadyOpenShort: 'You already have an open task in this project.',
  opened: (title: string, pct: number) =>
    `🎯 Task **${title}** is open with a ${pct}% weekly budget. Departments start only with your approval in #decisions; when the budget runs out, your agents stop.`,
  proposal: (
    agent: string,
    title: string,
    pct: number,
    owner: string,
    summary: string,
    plan: string,
    links: string,
  ) =>
    `🎯 **${agent}** proposes the task “**${title}**” — **${pct}%** of the week as budget (<@${owner}>)\n${summary}${plan}${links}`,
  proposalPlan: (plan: string) => `\n**Plan:** ${plan}`,
  approveBudget: (pct: number) => `Approve ${pct}%`,
  otherBudget: 'Change budget',
  notThat: 'Send back',
  modalEdit: 'Approve with a different budget',
  modalNo: 'What needs fixing?',
  commentLead: 'Comment for the lead (optional)',
  commentFix: 'What to fix',
  sentBack: (by: string, comment: string) => `↩️ sent back — ${by}: ${comment}`,
  accepted: (pct: number, by: string, comment: string) =>
    `✅ approved: ${pct}% of the week — ${by}${comment ? `: ${comment}` : ''}`,
  audit: {
    over: (title: string, project: string) =>
      `budget of “${title}” used up — agents stopped (${project})`,
    result: (title: string, result: string) => `task “${title}”: ${result}`,
    opened: (title: string, pct: number, owner: string, project: string) =>
      `task “${title}” opened: ${pct}% budget (${owner}, ${project})`,
    proposed: (agent: string, title: string, pct: number) =>
      `${agent} proposes the task “${title}” (${pct}%)`,
  },
};

export const alert: typeof ruAlert = {
  waiting: (agent: string, owner: string) =>
    `🟡 **${agent}** is waiting for your answer in the terminal (<@${owner}>)`,
  crashed: (agent: string, owner: string) => `🔴 **${agent}** crashed (<@${owner}>)`,
  starting: (agent: string, owner: string) =>
    `🟡 **${agent}** is starting and has a question (<@${owner}>)`,
  resumed: '✅ resumed work',
  answered: '✅ answered',
  audit: (waiting: boolean, agent: string, project: string) =>
    `${waiting ? 'waiting for an answer' : 'crashed'}: **${agent}** (${project})`,
  clipped: (n: number) => `… ${n} chars skipped …`,
};
