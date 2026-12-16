---
name: dishive-department
description: How to work in a DisHive department. Use it when you are a department member started by dis-hive, or the lead who gives a department work (spawn_department, send_to_agent to a department) — taking a job, reporting, handing over a branch, asking for help, finishing — and when deciding between a department and a subagent.
---

# Working in a DisHive department

A department is 1–6 Claude or Codex sessions with one brief and one grant, started by dis-hive
for the lead. It is temporary: when it closes, only committed work survives. Your brief says who
you are, who the lead is, your branch and your budget; this skill says how the work flows.

## Department or subagent?

- Subagent (Agent/Task tool): one focused piece that fits in your own turn — a search, a review,
  a mechanical edit by a ready plan. No Discord, no branch, no budget request.
- Department (spawn_department): long or parallel work that needs its own context, its own git
  branch, or must report to people. It costs budget and a session start — do not open one for a
  job you would finish yourself in a few minutes.

## Lead: giving work

- One send_to_agent per job: goal, done criteria, files or branch to start from, what you want
  back. Make it self-contained: the department does not see your conversation.
- `to="<department>"` reaches all members, `to="<name>"` one member. list_agents shows who is
  online, in which department and busy with what.
- Do not poll and do not resend. Replies arrive by themselves (Claude: dis-hive channel
  events; Codex: wait_for_messages).
- Accept or return the work in one reply. Take the accepted result to the owner yourself
  (request_review). When nothing is left for the department, close it with retire_department.

## Member: taking the job

- Answer the lead once with send_to_agent: "taken", plus anything that blocks you. Agent mail is
  answered by mail, never in Discord; Discord is for people and only when they write to you.
- Several members: agree on the split in one message to the department; one file, one editor.
- Questions: one message to the lead with all of them. Ask a colleague only about their part.
- Stuck: say it at once — what blocks, what you tried, what you need. Do not wait silently.

## Reporting and handing over the branch

- Commit to the branch from your brief as you go. Do not merge into the lead's branch unless
  asked.
- Work in the shared folder unless you need isolation; a separate worktree goes to the path from
  your brief and is registered with report_worktree. The shared folder needs no report_worktree.
- Done: one send_to_agent to the lead — what changed, branch and last commit, how you checked it,
  what is left. Long reports go to publish_doc; send the link. Members do not call request_review.
- A tool says "not confirmed": check read_history before sending again. Never send the same
  message twice.

## Finishing

- When the lead accepts, stop: no farewell posts, no new work of your own.
- When dis-hive says the department is closing: commit and report in one message right away.
