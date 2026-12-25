import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
  type Client,
} from 'discord.js';
import {
  DeptCloser,
  SWEEP_MS,
  SETTLE_MS,
  closingNotice,
  isDeptSession,
  leadReport,
  sessionView,
  sweep,
  type CloseOutcome,
  type CloserPort,
  type DeptClosure,
  type HostView,
  type WorktreeCard,
} from './departments.js';
import { teamOf } from './goals.js';
import type { Messages } from './i18n/index.js';
import type { Store } from './store.js';
import { background, safely } from './process-guard.js';
import {
  FEATURE_CLOSE_DEPT,
  type CloseReason,
  type CloseReport,
  type CloseRequest,
  type ControlAction,
  type KeptWorktree,
} from './wire.js';
import type { AgentEntry, Connection, ControlResult, HostState, Project } from './hub-types.js';

/**
 * Departments in Discord: ties `departments.ts` decisions to Hub (who is alive, whom to tell,
 * who executes, where to post the outcome), worktree cards and "Close department" buttons.
 * Decisions: departments.ts; execution on the person's machine: host service (closing.ts).
 */

/** What the department desk needs from Hub. */
export interface DeskHub {
  t(): Messages;
  store: Store;
  client: Client;
  projects: Map<string, Project>;
  live(agent: AgentEntry): boolean;
  hostFor(project: Project, userId: string): { conn: Connection; host: HostState } | undefined;
  hostWith(project: Project, name: string): { conn: Connection; host: HostState } | undefined;
  controlConn(
    conn: Connection | undefined,
    agent: string,
    action: ControlAction,
    by: string,
    options?: { target?: string; timeoutMs?: number },
  ): Promise<ControlResult>;
  notice(agent: AgentEntry | undefined, text: string, authorId: string): void;
  leadOf(project: Project, ownerId: string): AgentEntry | undefined;
  forgetAgent(project: Project, name: string, why: string): void;
  scheduleOffice(project: Project, delay?: number): void;
  audit(text: string): Promise<void>;
  log(event: string, data?: Record<string, unknown>): void;
  tidyRoles(depts: boolean): Promise<void>;
}

export class DeptDesk {
  readonly closer: DeptCloser;
  private readonly startedAt = Date.now();

  constructor(private readonly hub: DeskHub) {
    this.closer = new DeptCloser(hub.store, this.port());
  }

  /** Timers: closings finish every 15 s; sweep once all have reconnected, then every SWEEP_MS. */
  start(): void {
    // One failed pass must not bring Hub down and does not cancel later ones.
    const log = (event: string, data?: Record<string, unknown>) => this.hub.log(event, data);
    const tick = safely(log, 'closure_error', () => this.closer.tick());
    const sweep = safely(log, 'dept_sweep_error', () => this.deptSweep());
    setInterval(tick, 15_000).unref();
    setTimeout(sweep, SETTLE_MS + 30_000).unref();
    setInterval(sweep, SWEEP_MS).unref();
  }

  /** Close a department (or some members): the single point for all reasons. */
  closeDept(
    project: Project,
    ownerId: string,
    dept: string,
    members: string[],
    whole: boolean,
    reason: CloseReason,
    by?: string,
  ): DeptClosure {
    const lead = this.hub.store.lead(project.id);
    const closure = this.closer.request({
      project: project.id,
      ownerId,
      dept,
      members: members.filter((name) => name !== lead),
      whole,
      reason,
      ...(by ? { by } : {}),
    });
    this.hub.log('dept_closing', { project: project.id, dept, reason, whole, members });
    void this.hub.audit(
      this.hub.t().depts.audit.requested(dept, this.hub.t().depts.reason[reason], by ?? ''),
    );
    this.hub.scheduleOffice(project);
    return closure;
  }

  /** Closing sessions: by department labels from the host service; if offline, as recorded. */
  private closureNames(project: Project, closure: DeptClosure): string[] {
    const lead = this.hub.store.lead(project.id);
    const sessions = this.hub.hostFor(project, closure.ownerId)?.host.sessions;
    if (!sessions) return closure.members.filter((name) => name !== lead);
    return sessions
      .filter(
        (s) =>
          isDeptSession(sessionView(s), lead) &&
          (closure.members.includes(s.name) || (closure.whole && s.dept === closure.dept)),
      )
      .map((s) => s.name);
  }

  private port(): CloserPort {
    return {
      now: () => Date.now(),
      live: (closure) => {
        const project = this.hub.projects.get(closure.project);
        if (!project) return [];
        return this.closureNames(project, closure).filter((name) => {
          const agent = project.agents.get(name);
          return agent !== undefined && this.hub.live(agent);
        });
      },
      warn: (closure, names) => {
        const project = this.hub.projects.get(closure.project);
        const lead = project ? this.hub.leadOf(project, closure.ownerId)?.name : undefined;
        for (const name of names)
          this.hub.notice(project?.agents.get(name), closingNotice(closure, lead), closure.ownerId);
      },
      execute: (closure) => this.executeClosure(closure),
      finish: (closure, outcome) => this.finishClosure(closure, outcome),
      failed: (closure, outcome) => {
        this.hub.log('dept_close_failed', {
          project: closure.project,
          dept: closure.dept,
          attempts: closure.attempts,
          error: outcome.text,
        });
        if (closure.attempts === 3)
          void this.hub.audit(
            this.hub.t().depts.audit.failed(closure.dept, outcome.text, closure.attempts),
          );
      },
    };
  }

  /** Hand the closing to the owner's host service; an old one goes session by session (remove). */
  private executeClosure(closure: DeptClosure): Promise<CloseOutcome> | undefined {
    const project = this.hub.projects.get(closure.project);
    const host = project ? this.hub.hostFor(project, closure.ownerId) : undefined;
    if (!project || !host) return undefined;
    const by = closure.by ?? 'dis-hive';
    if (host.host.info.features?.includes(FEATURE_CLOSE_DEPT)) {
      const request: CloseRequest = {
        dept: closure.dept,
        members: closure.members,
        whole: closure.whole,
        reason: closure.reason,
      };
      return this.hub
        .controlConn(host.conn, closure.dept, 'close_dept', by, {
          target: JSON.stringify(request),
          timeoutMs: 120_000,
        })
        .then((r) => ({ ok: r.ok, text: r.text, ...(r.closed ? { report: r.closed } : {}) }));
    }
    const names = this.closureNames(project, closure);
    return (async () => {
      const report: CloseReport = { stopped: [], skipped: [], removed: [], kept: [], errors: [] };
      for (const name of names) {
        const result = await this.hub.controlConn(host.conn, name, 'forget', by, {
          target: name,
          timeoutMs: 60_000,
        });
        if (result.ok) report.stopped.push(name);
        else report.errors.push(`${name}: ${result.text}`);
      }
      return { ok: report.errors.length === 0, text: report.errors.join('; '), report };
    })();
  }

  /** Closed: grant, office, summary to the department thread, worktree cards, lead digest. */
  private async finishClosure(closure: DeptClosure, outcome: CloseOutcome): Promise<void> {
    const project = this.hub.projects.get(closure.project);
    if (!project) return;
    const report: CloseReport = outcome.report ?? {
      stopped: [],
      skipped: [],
      removed: [],
      kept: [],
      errors: [],
    };
    let threadId: string | undefined;
    for (const goal of this.hub.store.goals(project.id, true))
      if (goal.ownerId === closure.ownerId)
        for (const grant of goal.grants)
          if (grant.agent === closure.dept && grant.threadId) threadId = grant.threadId;
    if (closure.whole)
      for (const goal of this.hub.store.goals(project.id)) {
        if (goal.ownerId !== closure.ownerId) continue;
        let changed = false;
        for (const grant of goal.grants)
          if (grant.agent === closure.dept && grant.status === 'active') {
            grant.status = 'closed';
            delete grant.requestPct;
            delete grant.requestMembers;
            changed = true;
          }
        if (changed) this.hub.store.putGoal(goal);
      }
    const host = this.hub.hostFor(project, closure.ownerId);
    if (host)
      host.host.sessions = host.host.sessions.filter((s) => !report.stopped.includes(s.name));
    for (const name of report.stopped) {
      const agent = project.agents.get(name);
      if (agent?.conn) agent.retired = true;
      else if (agent) this.hub.forgetAgent(project, name, `closed: ${closure.reason}`);
    }
    const m = this.hub.t().depts;
    // Nothing to close (the department had already dispersed): nothing to tell people or the lead.
    const quiet =
      report.stopped.length === 0 && report.removed.length === 0 && report.kept.length === 0;
    const details = [
      report.removed.length > 0 ? m.removed(report.removed.map((w) => w.path).join(', ')) : '',
      report.kept.length > 0 ? m.kept(report.kept.length) : '',
    ]
      .filter(Boolean)
      .join('\n');
    const reason = m.reason[closure.reason];
    const summary = closure.whole
      ? m.summary(closure.dept, reason, report.stopped.length, details)
      : `${m.summaryPart(closure.dept, report.stopped.join(', ') || '—', reason)}${details ? `\n${details}` : ''}`;
    if (!quiet)
      await this.postDeptNote(project, threadId, summary).catch((error) =>
        this.hub.log('dept_note_error', { dept: closure.dept, error: String(error) }),
      );
    for (const kept of report.kept)
      await this.worktreeCard(project, closure, kept).catch((error) =>
        this.hub.log('worktree_card_error', { path: kept.path, error: String(error) }),
      );
    if (!quiet)
      this.hub.notice(
        this.hub.leadOf(project, closure.ownerId),
        leadReport(closure, report),
        closure.ownerId,
      );
    this.hub.log('dept_closed', {
      project: project.id,
      dept: closure.dept,
      reason: closure.reason,
      stopped: report.stopped,
      removed: report.removed.length,
      kept: report.kept.length,
      ...(report.errors.length > 0 ? { errors: report.errors } : {}),
    });
    void this.hub.audit(
      m.audit.done(closure.dept, report.stopped.length, report.removed.length, report.kept.length),
    );
    this.hub.scheduleOffice(project, 0);
    // Department roles: removed by the existing cleanup once its agents disconnect.
    setTimeout(
      () =>
        void this.hub
          .tidyRoles(true)
          .catch((error) => this.hub.log('roles_error', { error: String(error) })),
      30_000,
    ).unref();
  }

  /** Department outcome: to its thread; if none (or unreachable), to the project chat. */
  private async postDeptNote(
    project: Project,
    threadId: string | undefined,
    text: string,
  ): Promise<void> {
    const content = text.slice(0, 1990);
    if (threadId) {
      const thread = await this.hub.client.channels.fetch(threadId).catch(() => null);
      if (thread?.isThread()) {
        const sent = await thread
          .send({ content, allowedMentions: { parse: [] } })
          .then(() => true)
          .catch(() => false);
        if (sent) return;
      }
    }
    await project.channels.work?.send({ content, allowedMentions: { parse: [] } });
  }

  /** What was left in the worktrees, in words. */
  private worktreeWhat(kept: KeptWorktree): string {
    const wt = this.hub.t().depts.wt;
    return [
      kept.changed > 0 ? wt.changed(kept.changed) : '',
      kept.untracked > 0 ? wt.untracked(kept.untracked) : '',
      kept.unmerged > 0 ? wt.unmerged(kept.unmerged) : '',
      kept.busy ? wt.busy : '',
    ]
      .filter(Boolean)
      .join(', ');
  }

  /** Card for a worktree with work: "Keep" / "Delete" (the latter asks for confirmation). */
  private async worktreeCard(
    project: Project,
    closure: DeptClosure,
    kept: KeptWorktree,
  ): Promise<void> {
    const channel = project.channels.decisions ?? project.channels.work;
    if (!channel) return;
    const card: WorktreeCard = {
      ...kept,
      id: randomUUID().slice(0, 8),
      project: project.id,
      ownerId: closure.ownerId,
      dept: closure.dept,
      at: Date.now(),
    };
    const wt = this.hub.t().depts.wt;
    const message = await channel.send({
      content: wt
        .card(closure.ownerId, closure.dept, kept.path, kept.branch ?? '', this.worktreeWhat(kept))
        .slice(0, 1990),
      components: [
        new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`wt:${card.id}:keep`)
            .setLabel(wt.keep)
            .setStyle(ButtonStyle.Secondary),
          new ButtonBuilder()
            .setCustomId(`wt:${card.id}:del`)
            .setLabel(wt.remove)
            .setStyle(ButtonStyle.Danger),
        ),
      ],
      allowedMentions: { users: [closure.ownerId] },
    });
    this.hub.store.putWorktreeCard({ ...card, channelId: channel.id, messageId: message.id });
  }

  async onWorktreeButton(
    interaction: ButtonInteraction,
    id: string,
    action: string,
  ): Promise<void> {
    const wt = this.hub.t().depts.wt;
    const card = this.hub.store.worktreeCards().find((c) => c.id === id);
    if (!card) {
      await interaction.reply({ content: wt.gone, flags: MessageFlags.Ephemeral });
      return;
    }
    if (interaction.user.id !== card.ownerId) {
      await interaction.reply({
        content: wt.ownerOnly(`<@${card.ownerId}>`),
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return;
    }
    const by = interaction.user.username;
    if (action === 'keep') {
      this.hub.store.dropWorktreeCard(card.id);
      void this.hub.audit(this.hub.t().depts.audit.worktree(card.path, wt.verdictKept, by));
      await interaction.update({
        content: `${interaction.message.content}\n\n${wt.kept(by)}`.slice(0, 1990),
        components: [],
      });
      return;
    }
    if (action === 'del') {
      await interaction.reply({
        content: wt.confirm(card.path, this.worktreeWhat(card)).slice(0, 1990),
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`wt:${card.id}:delyes`)
              .setLabel(wt.confirmYes)
              .setStyle(ButtonStyle.Danger),
          ),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    if (action !== 'delyes') return;
    const project = this.hub.projects.get(card.project);
    const host = project ? this.hub.hostFor(project, card.ownerId) : undefined;
    if (!host) {
      await interaction.update({ content: wt.hostOffline, components: [] });
      return;
    }
    await interaction.deferUpdate();
    const result = await this.hub.controlConn(host.conn, card.dept, 'worktree_remove', by, {
      target: JSON.stringify({ repo: card.repo, path: card.path }),
      timeoutMs: 60_000,
    });
    if (result.ok) {
      this.hub.store.dropWorktreeCard(card.id);
      void this.hub.audit(this.hub.t().depts.audit.worktree(card.path, wt.verdictRemoved, by));
      const channel = card.channelId
        ? await this.hub.client.channels.fetch(card.channelId).catch(() => null)
        : null;
      const message =
        channel?.isTextBased() && card.messageId
          ? await channel.messages.fetch(card.messageId).catch(() => null)
          : null;
      await message
        ?.edit({
          content: `${message.content}\n\n${wt.removed(by)}`.slice(0, 1990),
          components: [],
        })
        .catch(() => undefined);
    }
    await interaction.editReply({
      content: result.ok ? result.text : this.hub.t().ctl.failed(result.text),
      components: [],
    });
  }

  /** "Close department" button under a member's screen: confirm first. */
  async onCloseDeptButton(
    interaction: ButtonInteraction,
    project: Project,
    name: string,
    confirmed: boolean,
  ): Promise<void> {
    const managed = this.hub.hostWith(project, name);
    const session = managed?.host.sessions.find((s) => s.name === name);
    const lead = this.hub.store.lead(project.id);
    if (!managed || !session?.dept || !isDeptSession(sessionView(session), lead)) {
      await interaction.reply({
        content: this.hub.t().depts.notDept(name),
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const dept = session.dept;
    const team = managed.host.sessions
      .filter((s) => s.dept === dept && isDeptSession(sessionView(s), lead))
      .map((s) => s.name);
    if (!confirmed) {
      await interaction.reply({
        content: this.hub.t().depts.confirm(dept, this.hub.t().office.people(team.length)),
        components: [
          new ActionRowBuilder<ButtonBuilder>().addComponents(
            new ButtonBuilder()
              .setCustomId(`ctl:${project.id}:${name}:closedept:yes`)
              .setLabel(this.hub.t().depts.confirmYes)
              .setStyle(ButtonStyle.Danger),
          ),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    this.closeDept(
      project,
      managed.conn.invite.userId,
      dept,
      team,
      true,
      'human',
      interaction.user.username,
    );
    await interaction.update({ content: this.hub.t().depts.closing(dept), components: [] });
  }

  /** The lead closes a department or a member (retire_department): the same path through Hub. */
  retireByLead(project: Project, agent: AgentEntry, name: string): { ok: boolean; text: string } {
    const lead = this.hub.store.lead(project.id);
    if (agent.name !== lead)
      return {
        ok: false,
        text: `departments are closed by the project lead (${lead ?? 'not set'}): ask it`,
      };
    if (name === lead) return { ok: false, text: 'you cannot close yourself' };
    const ownerId = agent.ownerId;
    const sessions = (this.hub.hostFor(project, ownerId)?.host.sessions ?? []).filter((s) =>
      isDeptSession(sessionView(s), lead),
    );
    const grants = this.hub.store
      .goals(project.id)
      .filter((g) => g.ownerId === ownerId)
      .flatMap((g) => g.grants.filter((x) => x.status === 'active'));
    const grant = grants.find((g) => g.agent === name);
    const deptSessions = sessions.filter((s) => s.dept === name);
    if (grant || deptSessions.length > 0) {
      const members = [
        ...new Set([...(grant ? teamOf(grant) : []), ...deptSessions.map((s) => s.name)]),
      ];
      this.closeDept(project, ownerId, name, members, true, 'lead', agent.name);
      return {
        ok: true,
        text: `closing department ${name} (${members.join(', ') || 'no sessions'}): live members get up to 2 minutes to commit and report to you, then the sessions stop; you get a summary`,
      };
    }
    const dept =
      sessions.find((s) => s.name === name)?.dept ??
      grants.find((g) => teamOf(g).includes(name))?.agent;
    if (!dept)
      return {
        ok: false,
        text: `${name} is not a department or a department member: dis-hive closes only departments (list_departments shows them)`,
      };
    this.closeDept(project, ownerId, dept, [name], false, 'lead', agent.name);
    return {
      ok: true,
      text: `closing ${name} in department ${dept}: it gets up to 2 minutes to commit and report to you, then the session stops; you get a summary`,
    };
  }

  /** Department sweep: timers (grant, all down, orphans) to closings; observations to Store. */
  deptSweep(): void {
    const now = Date.now();
    for (const project of this.hub.projects.values()) {
      const lead = this.hub.store.lead(project.id);
      const goals = this.hub.store.goals(project.id);
      // Grant ran out before the closing timer existed: count from this sweep.
      for (const goal of goals)
        if (goal.grants.some((g) => g.stopped && g.stoppedAt === undefined)) {
          for (const grant of goal.grants)
            if (grant.stopped && grant.stoppedAt === undefined) grant.stoppedAt = now;
          this.hub.store.putGoal(goal);
        }
      const hosts = new Map<string, HostView>();
      for (const [conn, host] of project.hosts ?? [])
        if (conn.ws.readyState === 1 && !hosts.has(conn.invite.userId))
          hosts.set(conn.invite.userId, {
            ownerId: conn.invite.userId,
            since: host.since,
            sessions: host.sessions.map(sessionView),
          });
      const { orders, watch } = sweep({
        now,
        hubSince: this.startedAt,
        ...(lead ? { lead } : {}),
        goals,
        hosts: [...hosts.values()],
        reviewing: (name) => Boolean(project.agents.get(name)?.review),
        closing: this.closer.closing(project.id),
        watch: this.hub.store.deptWatch(project.id),
      });
      this.hub.store.setDeptWatch(project.id, watch);
      for (const order of orders)
        this.closeDept(
          project,
          order.ownerId,
          order.dept,
          order.members,
          order.whole,
          order.reason,
        );
    }
    background((event, data) => this.hub.log(event, data), 'closure_error', this.closer.tick());
  }
}
