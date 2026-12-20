/**
 * The board in a bot package (issue #143): the projects, cards (needs) and tasks a bot worked
 * with, carried beside its config and memory when the person asks for them.
 *
 * A card names its project and its tasks, and a task names the card it was asked for, so the
 * rows keep their ids: {@link collectBoard} gathers them around one bot, and {@link applyBoard}
 * puts them back with those relations intact. Nothing is overwritten: a row whose id is already
 * here is skipped and counted, so an import into a Bots that has the same work cannot silently
 * replace it. What cannot travel is dropped rather than faked:
 *
 * - a task's Session (it stayed on the other install) and its worktree (a folder over there);
 * - Threads (chat and panel conversations of the other install) and `origin.threadKey`;
 * - the ids of the other install's bots: the exported bot's own rows are handed to the bot it
 *   becomes here, and a requester that was another bot is told apart only by `who`.
 *
 * @module @kadaliao/dsh-bots/lib/board-transfer
 */

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A card's reference as the person reads it (`OPC-12`), else its id. */
function cardLabel(need, projects) {
  const p = need?.projectId ? projects.find((x) => x.id === need.projectId) : undefined;
  return p && Number.isInteger(need?.number) && need.number > 0 ? `${p.key}-${need.number}` : String(need?.id ?? '');
}

/**
 * The rows that go with one bot: its tasks, the cards those tasks serve, and the projects those
 * cards are filed under. A card it was asked for with no task yet comes too (a card in To do).
 * @param {{botId: string, tickets: {list: Function}, needs: {list: Function}, projects: {get: Function, list: Function}}} input
 * @returns {{projects: object[], needs: object[], tickets: object[]}}
 */
export function collectBoard({ botId, tickets, needs, projects }) {
  if (!botId) return { projects: [], needs: [], tickets: [] };
  const mine = tickets.list({ botId });
  const ids = new Set(mine.map((t) => t.id));
  const cards = needs.list().filter((n) => n.botId === botId || (n.tickets ?? []).some((id) => ids.has(id)));
  const held = new Map();
  for (const n of cards) {
    const p = n.projectId ? projects.get(n.projectId) : undefined;
    if (p && !held.has(p.id)) held.set(p.id, p);
  }
  return {
    projects: [...held.values()].map((p) => ({ ...p })),
    needs: cards.map(cleanNeedRow),
    tickets: mine.map(cleanTicketRow),
  };
}

/** A task as it travels: without the Session and worktree of the install it came from. */
function cleanTicketRow(t) {
  const row = { ...t };
  delete row.sessionId;
  delete row.worktree;
  delete row.parked;
  delete row.stalledAt;
  delete row.nudgedAt;
  delete row.remindedAt;
  delete row.lastEventAt;
  delete row.threads;
  if (isObj(row.origin)) {
    const { threadKey: _threadKey, ...origin } = row.origin;
    row.origin = origin;
  }
  if (isObj(row.requester)) {
    const { sessionId: _sessionId, ...requester } = row.requester;
    row.requester = requester;
  }
  return row;
}

/** A card as it travels: without the Threads of the install it came from. */
function cleanNeedRow(n) {
  const row = { ...n };
  if (isObj(row.origin)) {
    const { threadKey: _threadKey, ...origin } = row.origin;
    row.origin = origin;
  }
  return row;
}

/**
 * Put a package's board data back. Projects come first (a card is filed under one), then cards,
 * then tasks (a card lists its tasks). A row already here by id is skipped and counted; a project
 * whose key another project holds is skipped too, and the cards that were filed under it stay
 * unfiled rather than pointing at a project that is not here. A write that fails outside one `adopt`
 * (a read-only data folder, a full disk) stops the run and answers `partial: true` with the rows that
 * did land, so the caller says "some came in" rather than "nothing came in".
 *
 * `conflict` says what happens to a row that is already here (issue #149): `skip` (the default)
 * leaves it as it is and names it, `overwrite` takes the package's row, `merge` fills in what the
 * local one lacks. Nothing is ever overwritten silently: a row that is left alone is named, and a row
 * that is taken over is counted apart from the ones that came in.
 * @param {{pkg: object, botId: string, sourceBotId?: string, projects: object, needs: object, tickets: object, botExists?: (id: string) => boolean, conflict?: 'skip'|'overwrite'|'merge'}} input
 * @returns {{projects: object, needs: object, tickets: object, conflicts: string[], addedNeeds: string[], partial?: true, error?: string}}
 */
export function applyBoard({ pkg, botId, sourceBotId = '', projects, needs, tickets, botExists = () => false, conflict = 'skip' }) {
  const conflicts = [];
  const counts = {
    projects: { added: 0, skipped: 0, merged: 0 },
    needs: { added: 0, skipped: 0, merged: 0 },
    tickets: { added: 0, skipped: 0, merged: 0 },
  };
  /**
   * The bot a row belonged to on the other install: the one imported here, or '' (another bot).
   * A package written before 0.27.4 names no source bot: then a row of a bot that is not here is
   * this bot's, since a package is one bot's.
   */
  const botHere = (id) => {
    if (!id) return '';
    if (sourceBotId) return id === sourceBotId ? botId : '';
    return botExists(id) ? '' : botId;
  };

  // Which tasks come over: the imported bot's own, or (a package from before 0.27.4) those of a
  // bot that is not here. Decided first, so a card lists only the tasks that will be here.
  const ticketOwners = new Map();
  for (const raw of pkg.tickets ?? []) {
    ticketOwners.set(raw.id, botHere(raw.botId));
  }
  const keptTicket = (id) => Boolean(ticketOwners.get(id)) || Boolean(tickets.get(id));

  const here = new Set(projects.list().map((p) => p.id));
  const addedNeeds = [];
  /** What a caller gets when a write fails halfway: the rows that did land, and that it is partial. */
  const partialOf = (error) => ({ ...counts, conflicts, addedNeeds, partial: true, error: String(error?.message ?? error) });
  try {
    for (const raw of pkg.projects ?? []) {
      const wasHere = here.has(raw.id);
      if (wasHere && conflict === 'skip') {
        counts.projects.skipped += 1;
        conflicts.push(`${raw.key ?? raw.id} (project)`);
        continue;
      }
      try {
        projects.adopt(raw, { conflict });
        here.add(raw.id);
        if (wasHere) counts.projects.merged += 1;
        else counts.projects.added += 1;
      } catch {
        // Its key belongs to another project here: its cards come over unfiled.
        counts.projects.skipped += 1;
        conflicts.push(`${raw.key ?? raw.id} (project)`);
      }
    }

    for (const raw of pkg.needs ?? []) {
      const wasHere = needs.has(raw.id);
      if (wasHere && conflict === 'skip') {
        counts.needs.skipped += 1;
        conflicts.push(cardLabel(raw, projects.list()));
        continue;
      }
      const row = cleanNeedRow(raw);
      // A package is one bot's: its cards come in as that bot's here, whichever bot carried them
      // over there, and a card filed without a bot is this bot's too — it worked on it.
      row.botId = botId;
      if (row.startWith) row.startWith = botHere(row.startWith) || '';
      // A card brought over waits for nothing here: the cards it waited for may already be done on
      // this install, which would start its work by itself — work nobody asked for here yet.
      row.after = undefined;
      // A task of another bot did not come over: the card does not list it.
      row.tickets = (Array.isArray(row.tickets) ? row.tickets : []).filter(keptTicket);
      try {
        needs.adopt(row, { projects: here, conflict });
        addedNeeds.push(row.id);
        if (wasHere) counts.needs.merged += 1;
        else counts.needs.added += 1;
      } catch {
        counts.needs.skipped += 1;
        conflicts.push(cardLabel(raw, projects.list()));
      }
    }

    for (const raw of pkg.tickets ?? []) {
      const wasHere = Boolean(tickets.get(raw.id));
      if (wasHere && conflict === 'skip') {
        counts.tickets.skipped += 1;
        conflicts.push(`${raw.title ? `"${String(raw.title).slice(0, 40)}"` : raw.id} (task)`);
        continue;
      }
      const owner = ticketOwners.get(raw.id);
      if (!owner) {
        // A task of another bot would show up with nobody to work on it: it stays with its card.
        counts.tickets.skipped += 1;
        continue;
      }
      const row = cleanTicketRow(raw);
      row.botId = owner;
      if (isObj(row.requester) && row.requester.botId) row.requester.botId = botHere(row.requester.botId) || undefined;
      // A task or a parent task that did not come over is not named: it would point at nothing here.
      if (row.parentId && !keptTicket(row.parentId)) delete row.parentId;
      if (isObj(row.requester) && row.requester.ticketId && !keptTicket(row.requester.ticketId)) delete row.requester.ticketId;
      if (row.projectId && !here.has(row.projectId)) row.projectId = undefined;
      try {
        tickets.adopt(row, { conflict });
        if (wasHere) counts.tickets.merged += 1;
        else counts.tickets.added += 1;
      } catch {
        counts.tickets.skipped += 1;
        conflicts.push(`${raw.title ? `"${String(raw.title).slice(0, 40)}"` : raw.id} (task)`);
      }
    }
  } catch (error) {
    // A write that fails outside a single `adopt` (a read-only data folder, a full disk): what came in
    // stays, and the caller is told it is partial rather than that nothing came in.
    return partialOf(error);
  }

  return { ...counts, conflicts, addedNeeds };
}

/** How many rows of each kind a package carries, for the panel to show before an import. */
export function boardCounts(pkg) {
  return {
    projects: Array.isArray(pkg?.projects) ? pkg.projects.length : 0,
    needs: Array.isArray(pkg?.needs) ? pkg.needs.length : 0,
    tickets: Array.isArray(pkg?.tickets) ? pkg.tickets.length : 0,
  };
}

/** Whether a package carries board data at all. */
export const hasBoard = (pkg) => Boolean(pkg?.projects?.length || pkg?.needs?.length || pkg?.tickets?.length);
