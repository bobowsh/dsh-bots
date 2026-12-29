/**
 * Host half of the bots bundle: Grok-style bots inside DeepSeek Harness.
 *
 * A bot is a named persona with its own conversation (a DSH Session, its
 * "home"), avatar, skills, tool access, apps (MCP servers, e.g. a browser
 * or GitHub) and scheduled tasks. One bot is the dispatcher that
 * delegates work and schedules tasks.
 *
 * How bots hand work to each other: `bot_send_message` from a bot's home opens
 * a ticket (lib/tickets.mjs) for the other bot, which works on it in a Session
 * of its own (`ticket-<id>`) and reports back with a status; the dispatcher's
 * home only understands, hands out and reports (its tools are limited and it
 * may not wait), once it has a teammate. At most `tickets.maxWorking` ticket
 * Sessions run at once; the rest queue. A ticket Session's reports go to
 * whoever asked, and asking another bot from it opens a sub-ticket. (The 0.7
 * `hands-on` mode, where messages went into the other bot's home, is gone
 * since 0.11; a message from outside any bot still goes into the bot's home.)
 *
 * Everything a bot is made of is applied to its Agent's own scope when that
 * Agent comes up (and re-applied when the bot changes): a persona prompt
 * section, runtime skills, a tool restriction and agent-scoped MCP clients. A
 * ticket Session is decorated as its executing bot the same way. Nothing
 * touches other conversations, except the bot tools themselves, which every
 * conversation gets so the user can manage bots from anywhere.
 *
 * Chat channel apps (Telegram, Discord, Feishu / Lark, Slack) are no MCP servers: lib/channels.mjs
 * keeps a connector running for each, so paired people can message the team
 * from that chat app and read the replies there.
 *
 * @module @kadaliao/dsh-bots
 */

import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';

import { createLocalArtifacts, localOrigin, nativeAvailable, viewerAllowed } from './lib/local-artifacts.mjs';
import { createStore, initialsOf, slugify, SKILL_RE, PALETTE, MAX_SKILLS, MAX_SKILLS_ON } from './lib/store.mjs';
import { artifactOrigin, catalog as appCatalog, CATEGORIES, COMPUTER_USE, IMAGES_PLUGIN, mcpConfigFor } from './lib/apps.mjs';
import { botsUsing, connectedApps, createAppStore, isChannelApp, MAX_CONNECTIONS, maskApp, unmaskApp } from './lib/app-store.mjs';
import { planAppsMigration } from './lib/apps-migration.mjs';
import { ABILITIES, denyFor } from './lib/abilities.mjs';
import { SKILL_SOURCES, importGithubSkill, importUrlSkill, inMagpieLibrary, linkLocalSkill, listGithubSkills, listLocalSkills, listMagpieSkills, magpieLibraryDir, mergeImported, parseGithub, readLinkedSkill, resolveLocalPath } from './lib/skills.mjs';
import { ADDED_LEADS, OLD_LEADS, TEAMS, namesBot, ownTeamView, teamIdFor, teamTiming, teamView } from './lib/teams.mjs';
import { deskTasksOfLead, planLeadMigration, planTeamMigration } from './lib/team-migration.mjs';
import { maskedApp, scanExternalMcp } from './lib/mcp-import.mjs';
import { createUnfurler } from './lib/unfurl.mjs';
import { apiBaseOf, repoParts, reposOf } from './lib/channels/github.mjs';
import { createPrSource, sameIssue } from './lib/prs.mjs';
import { createGithubAuth } from './lib/github-auth.mjs';
import { createPrApprovals } from './lib/pr-approvals.mjs';
import { isLogoName, withLogo } from './lib/logos.mjs';
import { SECRET_MASK, CHANNEL_LABELS, channelEntry, channelIssue, createChannels, credentialsOf, threadNote, turnFailedText } from './lib/channels.mjs';
import { clipLine, createActivity, scrub, summarizeCall } from './lib/activity.mjs';
import { describeTiming, dmBody, dmHeader, isNoReply, NO_REPLY, noWaitReason, personaText, cleanOptimizedPersona, personaOptimizePrompt, reportsGoDirect, ROUTER_DENY, textOf, timingFrom, timingOfEntry, troubleGoesToRequester } from './lib/prompt.mjs';
import { MAX_TEAMS, createSettings, normalizeTeamMeta } from './lib/settings.mjs';
import { createPriceCatalog, priceOf } from './lib/prices.mjs';
import { createLedger, promptTokens, report, ticketUsage, todayByBot, usageRow } from './lib/usage.mjs';
import { createSlots, createTickets, normalizeReportOptions, MAX_TRIAGE, parkedOf, REPORT_STATUSES, sessionIdOf, stageOf, triaging } from './lib/tickets.mjs';
import { clampNeedTitle, createNeeds, MAX_AFTER, MAX_DESCRIPTION, NEED_ID_RE, needStatus } from './lib/needs.mjs';
import { CARD_REF_RE, createProjects, PROJECT_ID_RE } from './lib/projects.mjs';
import { assignmentText, clip, discussionNoteText, failedNoticeText, followUpNoticeText, nameMentions, NEWS_MESSAGES, nudgeText, openTasksText, panelHeaderText, PREVIEW_CHARS, readResource, recoveryNoteText, reminderText, reportRelayText, retryText, shownNoticeText, stalledNoticeText, threadNewsText, ticketScope, triageText, troubleText } from './lib/cards.mjs';
import { checkTickets, isEmptyResponse, isTransient, requesterReminders, retryDelay } from './lib/watchdog.mjs';
import { addressedBot, isLiveSubscriber, isPanelThread, isTopicThread, panelThreadKey, panelTopicOf, parseThreadKey, threadLabel, toThreadKey } from './lib/threads.mjs';
import { cleanDay, createMemory, dreamBotPrompt, dreamSquadPrompt, dreamTeamPrompt, isProjectScope, KINDS as MEMORY_KINDS, languageOf, looksSecret, parseJsonReply, reflectionPrompt, searchTickets, squadOf, squadScope } from './lib/memory.mjs';
import { createTopics, rotationReason } from './lib/topics.mjs';
import { createHookRequests, createHooks, HOOK_NOTE, hookPhrase, hookState, MAX_HOOK_NAME, MAX_HOOKS } from './lib/hooks.mjs';
import { createMobileGateway } from './lib/mobile.mjs';
import { qrSvg } from './lib/qr.mjs';
import { askNote, createPush, idleSeconds, messageNote, notifiesOf, taskNote } from './lib/push.mjs';
import { createImages, IMAGE_TYPES, idList, imageId, imageNoteText, imageView, MAX_MESSAGE_IMAGES, refsInContent } from './lib/images.mjs';
import { fileNoteText, fileRefs, MAX_MESSAGE_FILES, pickerFiles, resolveFile, resolveFiles } from './lib/files.mjs';
import { attachmentHeader, deliveredKey, deliveredOf, deliveredRefs, deliveredView, pickDelivered } from './lib/delivered.mjs';
import { answeredText, approvalWord, askNoticeText, decidedText, notAnsweredText, pickOptions, whichAskText, zhBot } from './lib/asks.mjs';
import { chatMessageRef, createDiscussions, forkPoint, messageRef, seqByTime } from './lib/discussions.mjs';
import { CLI_AGENTS, cliAgent, createCliAdapter, createCliSessions } from './lib/cli-agents.mjs';
import { createToolBridge } from './lib/cli-bridge.mjs';
import { API_KINDS, CODEX_ROUTE, PI_SCOPE, ROUTE_PREFIX, codexAuthFile, createCodexSync, detectLogins, discoverModels, endpointView, keyRefFor, profileFor, readCodexAuth, codexCredential } from './lib/models.mjs';
import { cleanupTaskWorktree, ensureProjectOnMain, ensureTaskWorktree, worktreeViewOf } from './lib/worktree.mjs';
import { buildExportPackage, parseImportPackage } from './lib/export-import.mjs';
import { applyBoard, collectBoard } from './lib/board-transfer.mjs';
import { applyConnectors, applyNotes, applyTeamMeta, collectConnectors, collectProjectNotes, collectSharedNotes, collectTeamMeta, conflictStrategy, fixConnections } from './lib/shared-transfer.mjs';
import { hasSession, legacyPackage, legacyScanView, resolveLegacyDir, scanLegacyData, sessionTarget } from './lib/legacy-import.mjs';

/**
 * Import one Harness package: by bare name when this directory resolves it,
 * else from the running Harness's own module tree (a linked working copy sits
 * outside it), else undefined.
 */
async function harnessModule(name) {
  try {
    return await import(name);
  } catch {
    // Not reachable from here; ask the Harness entry below.
  }
  try {
    const { createRequire } = await import('node:module');
    const { pathToFileURL } = await import('node:url');
    for (const entry of [process.argv[1], ...process.argv.slice(2).filter((a) => a.endsWith('.js'))]) {
      if (!entry) continue;
      try {
        return await import(pathToFileURL(createRequire(entry).resolve(name)).href);
      } catch {
        // The next candidate.
      }
    }
  } catch {
    // No module system to ask.
  }
  return undefined;
}

const toolsModule = await harnessModule('@deepseek-ai/dsh-tools');
const llmModule = await harnessModule('@deepseek-ai/dsh-llm');
/** The MCP client plugin, mounted per bot for its apps; absent outside a Harness. */
const mcpClient = (await harnessModule('@deepseek-ai/dsh-mcp-client')) ?? null;
const scopeOf = (await harnessModule('@deepseek-ai/dsh-scope'))?.scopeOf ?? (() => undefined);
/** Where the running Harness reports its own version, for the kernel the panel shows beside the Bots version. */
const appBootModule = await harnessModule('@deepseek-ai/dsh-app-boot');
/**
 * The Harness (host kernel) version this process runs, read from the runtime at start-up: `dsh-app-boot` reports its
 * own manifest version in source and bundled installations alike, so nothing about the kernel is written down here.
 * '' when the runtime cannot be reached, which the panel shows as unknown rather than as a wrong number.
 */
const HOST_VERSION = (() => {
  try {
    const v = typeof appBootModule?.getDshRuntimeVersion === 'function' ? appBootModule.getDshRuntimeVersion() : '';
    return typeof v === 'string' ? v.trim() : '';
  } catch {
    return '';
  }
})();
// The registry wants the compiled definition; outside a Harness the raw one stands in.
const defineTool = toolsModule?.defineTool ?? ((definition) => definition);
const createUserMessage = llmModule?.createUserMessage ?? ((input) => Object.freeze({ ...structuredClone(input), role: 'user', id: randomUUID() }));
/** A message whose id the caller chose (an idempotent delivery); detached and frozen like Harness's own. */
const freezeMessage = llmModule?.freezeMessage ?? ((message) => Object.freeze(structuredClone(message)));

/**
 * The scope key an Agent's registry view is read through. Harness mints an Agent's scope with the
 * Agent itself as the key (`createScope(loopCtx, this)`), so the Agent stands in when this copy
 * cannot reach `@deepseek-ai/dsh-scope`. A read with no key falls back to the global view, which
 * holds only the tools registered globally: a preset's tools (`read`, `bash`, `web_search`, …) are
 * missing from it, so the bot profile lists a handful of toolkits instead of all of them, and a
 * bot's own tool limits match nothing and go unapplied (issue #145).
 * @param {object} [agent] a live Agent (`{ ctx }`)
 * @returns its scope key, or undefined when there is no Agent to read through
 */
const agentScope = (agent) => (agent ? scopeOf(agent.ctx) ?? agent : undefined);

export const inject = ['tools'];
export const name = 'bots';

const R = '/__dsh_bots';
/**
 * Where Axline (formerly open-computer-use, `ocu`) can be: its installer's folder and link, Homebrew's copy, then
 * the paths of an install from before the rename (its installer now links them to the new files).
 */
const AXLINE_PATHS = [
  join(homedir(), '.local', 'share', 'axline', 'axline'),
  join(homedir(), '.local', 'bin', 'axline'),
  '/opt/homebrew/opt/axline/bin/axline',
  '/usr/local/opt/axline/bin/axline',
  join(homedir(), '.local', 'share', 'ocu', 'ocu'),
  join(homedir(), '.local', 'bin', 'ocu'),
];
/** DMs one pair of bots may exchange within the window before the next is refused. */
const PAIR_LIMIT = 16;
const PAIR_WINDOW_MS = 10 * 60_000;
const PERSONA_SECTION = 'bots:persona';
const PERSONA_ORDER = 50;
const MAX_AVATAR = 2 * 1024 * 1024;
/** Tries one avatar gets when the image service fails in a way that may pass. */
const AVATAR_ATTEMPTS = 3;
/** Errors from a gateway or the network rather than from the request itself. */
export const TRANSIENT = /\b(408|409|429|500|502|503|504|520|522|524)\b|connection (lost|reset|closed)|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|fetch failed|could not reach|did not answer within|overloaded|temporarily/i;

export const TOOL_NAMES = ['bots_artifact', 'bot_list', 'bot_create', 'bot_update', 'bot_delete', 'bot_send_message', 'bot_reply', 'bot_recall', 'bot_ticket', 'bot_need', 'bot_pr_approve', 'bot_schedule', 'bot_hook', 'bots_memory_save', 'bots_memory_forget', 'bots_memory_search'];
/** Message ids of the plugin's own deliveries start with this, so a retry can tell it already delivered one. */
const MESSAGE_PREFIX = 'bots:';
/** Where in the shared workspace the files people send in chat apps are saved (Bots 0.25.5). */
const CHAT_FILES_DIR = 'chat-files';
/** The largest request body a route takes; an image upload (base64, Bots 0.17) may be larger. */
const MAX_BODY = 4 * 1024 * 1024;
const MAX_IMAGE_UPLOAD = 40 * 1024 * 1024;
/** A memory-heavy export can exceed the default cap; the import route takes packages up to this size. */
const MAX_IMPORT_BODY = 40 * 1024 * 1024;
/**
 * Relays about a ticket, by the kind in their message id (`bots:<kind>:<ticketId>:…`). These are
 * inputs of the requester's turn: the ticket's origin Thread joins it (replies to the person go there).
 */
const RELAY_KINDS = new Set(['report', 'failed', 'stalled']);
/** When queued tickets are first launched after the plugin starts (Harness services settle first); working ones get their recovery notes then. */
const STARTUP_PUMP_MS = 3000;
/** Events read from the end of a Session's stored log for its delivered message ids, and the largest log read at all. */
const HISTORY_TAIL = 4000;
const HISTORY_MAX_BYTES = 32 * 1024 * 1024;
const MEMORY_SECTION = 'bots:memory';
const MEMORY_ORDER = 60;
/** How often idle conversations are checked for a new topic, and the daily consolidation for being due. */
const SWEEP_MS = 5 * 60_000;
/** One transcript line a task keeps for its summary, and the whole transcript. */
const LOG_LINE = 1500;
const LOG_MAX = 40_000;
const DAY_MS = 86_400_000;
/** How long a new topic waits for the last task's memory summary. */
const REFLECT_WAIT_MS = 20_000;
/** The local zone's offset east of UTC, in minutes. */
const tzMinutes = () => -new Date().getTimezoneOffset();

function homeDir() {
  return process.env.DSH_HOME && process.env.DSH_HOME !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh');
}

/** The `HEAD` file of the repository a folder is in (`''` when it is no git repository), walking up. */
function gitHeadOf(dir) {
  if (!dir) return '';
  let cur = dir;
  for (let hops = 0; hops < 40; hops += 1) {
    const dotgit = join(cur, '.git');
    try {
      const st = statSync(dotgit);
      // A worktree has a `.git` file naming its real git dir; an ordinary checkout has a `.git` folder.
      let head = '';
      if (st.isDirectory()) head = join(dotgit, 'HEAD');
      else if (st.isFile()) {
        const gitdir = dirOfGitFile(dotgit);
        if (gitdir) head = join(gitdir, 'HEAD');
      }
      if (head) return head;
    } catch {
      // Not here: look in the parent folder.
    }
    const up = dirname(cur);
    if (!up || up === cur) break;
    cur = up;
  }
  return '';
}

/** The branch a folder's repository has checked out, or '' when it is no git repository: `.git/HEAD`, walking up. */
function gitBranchOf(dir) {
  const head = gitHeadOf(dir);
  return head ? readBranchHead(head) : '';
}
/** The git dir a `.git` file in a worktree points at (`gitdir: <path>`), else ''. */
function dirOfGitFile(file) {
  try {
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(file, 'utf8').trim());
    if (!m) return '';
    return isAbsolute(m[1].trim()) ? m[1].trim() : join(dirname(file), m[1].trim());
  } catch {
    return '';
  }
}
/** `ref: refs/heads/<branch>` → `<branch>`; a detached HEAD → its short commit id. */
function readBranchHead(file) {
  try {
    const s = readFileSync(file, 'utf8').trim();
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(s);
    if (m) return m[1].trim();
    if (/^[0-9a-f]{40}$/i.test(s)) return `${s.slice(0, 7)} (detached)`;
    return '';
  } catch {
    return '';
  }
}
/**
 * What a folder's repository has checked out: `{branch}`, or `{branch: <short id>, detached: true}`
 * for a detached HEAD; null when the folder is no git repository (or its HEAD cannot be read).
 */
function gitHeadInfoOf(dir) {
  const head = gitHeadOf(dir);
  if (!head) return null;
  try {
    const s = readFileSync(head, 'utf8').trim();
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(s);
    if (m) return { branch: m[1].trim() };
    // A detached HEAD holds the commit id: 40 hex for SHA-1, 64 for SHA-256 repositories.
    if (/^[0-9a-f]{40}$/i.test(s) || /^[0-9a-f]{64}$/i.test(s)) return { branch: s.slice(0, 7), detached: true };
    return null;
  } catch {
    return null;
  }
}

export function axlinePath() {
  return AXLINE_PATHS.find((p) => existsSync(p)) ?? '';
}

/** The app catalog the Apps tab offers, with the path of Axline in force. */
export function templates() {
  return appCatalog(axlinePath()).map(withLogo);
}

/**
 * The mcp-client row of one app of `bot`. Throws APP_INCOMPLETE when a required
 * field is empty; null for a chat channel app, which is no MCP server.
 */
export function mcpConfigOf(app, bot) {
  return mcpConfigFor(app, templates(), { bot: bot?.handle ?? 'bot' });
}

/**
 * Ensure local files an MCP app writes have their parent directory in place.
 * @modelcontextprotocol/server-memory creates its memory file but not the
 * folders above it, so MEMORY_FILE_PATH's parent must exist before it starts.
 */
export function ensureAppPaths(config) {
  // Some MCP servers (notably @modelcontextprotocol/server-memory) create the
  // data file but not the directories above it. Prepare those parents here so
  // the app can actually persist on first use.
  const file = config?.env?.MEMORY_FILE_PATH;
  if (file) mkdirSync(dirname(file), { recursive: true });
}

const AXLINE_REPO = 'kadaliao/axline';

/**
 * Install the latest Axline release: download its macOS archive for this Mac, check it against the release's
 * `checksums.txt` when there is one, unpack it and run its own install.sh (→ ~/.local/share/axline,
 * ~/.local/bin/axline; an install from before the rename is linked to the new files).
 * @returns {Promise<{version: string, path: string, log: string}>}
 */
export async function installAxline({ signal, fetchImpl = fetch, arch = process.arch, platform = process.platform } = {}) {
  if (platform !== 'darwin') throw new Error('Axline runs on macOS only');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { execFile } = await import('node:child_process');
  const { createHash } = await import('node:crypto');
  const run = (cmd, args, opts = {}) =>
    new Promise((resolve, reject) =>
      execFile(cmd, args, { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, ...opts }, (error, stdout, stderr) =>
        error ? reject(new Error(`${cmd} failed: ${String(stderr || error.message).trim().slice(0, 400)}`)) : resolve(String(stdout)),
      ),
    );
  const res = await fetchImpl(`https://api.github.com/repos/${AXLINE_REPO}/releases/latest`, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-bots' }, signal });
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for the latest release`);
  const release = await res.json();
  // Releases name the Intel build x86_64 (from 0.9.0); Node calls it x64.
  const names = arch === 'arm64' ? ['arm64'] : ['x86_64', 'x64'];
  const assets = release.assets ?? [];
  const asset = assets.find((a) => /macos/i.test(a.name) && names.some((n) => a.name.includes(`-${n}`)) && a.name.endsWith('.tar.gz'));
  if (!asset) throw new Error(`release ${release.tag_name} has no macOS ${names[0]} build`);
  const bin = await fetchImpl(asset.browser_download_url, { signal, redirect: 'follow' });
  if (!bin.ok) throw new Error(`download failed (${bin.status})`);
  const bytes = Buffer.from(await bin.arrayBuffer());
  const sums = assets.find((a) => a.name === 'checksums.txt');
  if (sums) {
    const got = await fetchImpl(sums.browser_download_url, { signal, redirect: 'follow' });
    if (!got.ok) throw new Error(`checksums.txt could not be downloaded (${got.status})`);
    const line = String(await got.text()).split(/\r?\n/).map((l) => l.trim().split(/\s+\*?/)).find((parts) => parts[1] === asset.name);
    if (!line) throw new Error(`checksums.txt of ${release.tag_name} does not list ${asset.name}`);
    if (createHash('sha256').update(bytes).digest('hex') !== line[0].toLowerCase()) throw new Error(`${asset.name} does not match its checksum: not installed`);
  }
  const work = mkdtempSync(join(tmpdir(), 'dsh-bots-axline-'));
  try {
    const tgz = join(work, asset.name);
    writeFileSync(tgz, bytes);
    await run('tar', ['xzf', tgz, '-C', work]);
    const dirName = asset.name.replace(/\.tar\.gz$/, '');
    const script = join(work, dirName, 'install.sh');
    if (!existsSync(script)) throw new Error('the release has no install.sh');
    const log = await run('/bin/sh', [script], { cwd: join(work, dirName) });
    const path = axlinePath();
    if (!path) throw new Error('install.sh finished but ~/.local/share/axline/axline is missing');
    return { version: release.tag_name, path, log };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** What the page and tool cards show of a bot. */
function face(bot) {
  return bot ? { id: bot.id, name: bot.name, handle: bot.handle, avatar: bot.avatar, role: bot.role } : null;
}

const service = (ctx, name) => {
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
};

/**
 * @param {object} ctx
 * @param {object} config
 * @param {{loadConnector?: (kind: string) => Promise<object>, typingEveryMs?: number, now?: () => number,
 *   setTimeout?: Function, clearTimeout?: Function, platform?: string}} [deps] - for tests: a stand-in chat connector;
 *   the clock and the timers the task watchdog (status checks, retries after temporary errors) runs on; the
 *   operating system Harness runs on.
 */
export function apply(ctx, config, deps = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const dir = join(homeDir(), 'cache', 'bots');
  const nowMs = deps.now ?? Date.now;
  // The machine Harness runs on; a test names another one.
  const platform = deps.platform ?? process.platform;
  const setTimer = deps.setTimeout ?? setTimeout;
  const clearTimer = deps.clearTimeout ?? clearTimeout;
  const store = createStore(dir);
  let webHost;
  const desktop = service(ctx, 'profileContext')?.name === 'desktop';
  const supported = () => !!(deps.localArtifacts || (nativeAvailable && localOrigin(webHost)));
  const canCreate = () => supported() && settings.get().openArtifacts;
  // A fresh lazy runtime on re-enable, with the same library and a fresh signing key.
  let runtime;
  let retiring = Promise.resolve();
  const local = async () => {
    await retiring;
    if (!canCreate()) throw new Error('Open Artifacts is disabled or unavailable. Deliver a file instead.');
    return runtime ??= deps.localArtifacts ?? createLocalArtifacts({ desktop, dir: join(homeDir(), 'bots'), getOrigin: () => localOrigin(webHost) });
  };
  function retireArtifacts() {
    const prev = runtime;
    runtime = null;
    if (prev) retiring = Promise.resolve(prev.close()).catch(() => ctx.logger?.warn?.('bots: failed to close Open Artifacts'));
    return retiring;
  }
  // The phone port (Bots 0.24, lib/mobile.mjs): the DSH Bots app reaches the routes below there. It listens only
  // while Harness's web server is mounted (see mountRoutes).
  const mobile = createMobileGateway({ dir, version: VERSION, logger: ctx.logger, qr: qrSvg, hooks: (req) => hookRequests(req), ...(deps.mobile ?? {}) });
  // Work from tools and scripts on this computer (Bots 0.34, lib/hooks.mjs): see "hooks" below.
  const hooks = createHooks(dir, { now: nowMs });
  // Notifications on the phone (Bots 0.24): see "notifications" below.
  const push = createPush({ dir, logger: ctx.logger, now: nowMs, ...(deps.push ?? {}) });
  /** When the panel last asked Harness's server for anything (it polls while it is shown). */
  let panelSeenAt = 0;
  // The team's apps (Bots 0.23): added once, used by the bots connected to them.
  const library = createAppStore(dir);
  if (!library.exists()) {
    try {
      moveAppsToTeam();
    } catch (error) {
      (ctx.logger?.error ?? ctx.logger?.warn)?.call(ctx.logger, `bots: not starting: the apps of 0.22 could not be moved (${error?.message ?? error})`);
      throw error;
    }
  }
  /**
   * The first start of 0.23: every bot's own apps (0.22) become the team's, and each bot is connected
   * to the ones it had on (lib/apps-migration.mjs). The roster is backed up first; the bots are
   * connected before `apps.json` is written, so a start that stops halfway does it all again.
   */
  function moveAppsToTeam() {
    const bots = store.list();
    const roster = join(dir, 'bots.json');
    const backup = join(dir, 'bots.json.bak-0.22');
    if (bots.some((b) => b.apps.length) && existsSync(roster) && !existsSync(backup)) copyFileSync(roster, backup);
    const plan = planAppsMigration(bots, templates());
    for (const b of bots) if (plan.connections[b.id]) store.patch(b.id, { connections: plan.connections[b.id] });
    library.init(plan.apps, { movedFrom: '0.22' });
    if (plan.apps.length) ctx.logger?.info?.(`bots: ${plan.apps.length} app(s) of the bots are the team's now (backup: ${backup})`);
  }
  /** The apps `bot` is connected to, as its own apps were until 0.22 (`{id, template, name, serverName, enabled, values, config}`). */
  const appsOf = (bot) => connectedApps(bot, library.list());
  const settings = createSettings(dir);
  const ledger = createLedger(dir);
  const memory = createMemory(join(dir, 'memory'));
  const topics = createTopics(dir);
  const tickets = createTickets(dir, { now: nowMs });
  // What the person asked for, above the tasks that do it (Bots 0.11).
  const needs = createNeeds(dir, { now: nowMs });
  // Replies to one message talked over in a forked Session of their own (Bots 0.10).
  const discussions = createDiscussions(dir, { now: nowMs });
  discussions.initMain(store.mainReplies());
  // Images in messages (Bots 0.17): references into Harness's attachment store, by id.
  const images = createImages(dir);
  // A tasks file that is there but cannot be read stops the plugin now, before anything writes over it.
  try {
    tickets.open();
  } catch (error) {
    (ctx.logger?.error ?? ctx.logger?.warn)?.call(ctx.logger, `bots: not starting: ${error?.message ?? error}`);
    throw error;
  }
  const slots = createSlots(settings.get().tickets.maxWorking);
  const prices = createPriceCatalog(dir, { enabled: deps.prices !== false, ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  const home = deps.home ?? homedir();
  /** Where Magpie looks for its files (Bots 0.17.2): this home, and XDG_CONFIG_HOME for its command line. */
  const magpieAt = { home, env: deps.env ?? process.env };
  const workdir = typeof cfg.workdir === 'string' && cfg.workdir.trim() ? cfg.workdir.trim() : join(homeDir(), 'bots', 'workspace');
  // What work belongs to (Bots 0.12): a request filed under a project is numbered there, and its tasks work in its folder.
  const projects = createProjects(dir, { now: nowMs, home });
  // Pull requests of a project's repo (issue #69), read with the server's own GitHub login (issue #173):
  // GITHUB_TOKEN / GH_TOKEN or the gh CLI login, never an app from apps.json. The source caches each repo
  // for a minute, so the panel polling at its usual rate costs at most one API call a minute.
  const prSource = createPrSource({ now: nowMs, ...(deps.fetch ? { fetchImpl: deps.fetch } : {}) });
  const githubAuth = deps.githubAuth ?? createGithubAuth({ env: deps.env ?? process.env });
  // Issue #69 rewrite: the dispatcher's approvals decide which PRs show as 待审核 and may be merged from a need.
  const prApprovals = createPrApprovals(dir, { now: nowMs });
  /**
   * The GitHub login to read a project's PRs with: only the project's own `repo` decides the host and API base.
   * Credentials come from the server environment (`GITHUB_TOKEN`/`GH_TOKEN`, github.com only) or the gh CLI
   * login for that host — no `github-issues` app, token or repos whitelist is consulted. A credential problem
   * comes back as `{ ok: false, reason, message }`, reported plainly rather than as an empty success.
   */
  async function githubSourceFor(project) {
    const repo = String(project?.repo ?? '').trim();
    if (!repo) return { ok: false, reason: 'no-repo', message: 'the project has no repository' };
    return githubAuth.resolve(repo);
  }
  /** The PR view for one project: `{ items, approved, pending }`, or `reason` when it cannot be read. */
  async function projectPrs(project) {
    const auth = await githubSourceFor(project);
    if (!auth?.ok) return { items: [], approved: 0, pending: 0, reason: auth?.reason ?? 'no-repo', ...(auth?.message ? { message: auth.message } : {}) };
    const source = auth.source;
    const answer = await prSource.view(source);
    const items = answer.items.map((r) => ({ ...r, atlasApproved: prApprovals.has(source.repo, r.number) }));
    const approved = items.filter((r) => r.review === 'approved').length;
    // 待审核: reviewed by the dispatcher, waiting for the person's 通过审核. Not a GitHub review state.
    const pending = items.filter((r) => r.atlasApproved).length;
    return { items, approved, pending, ...(answer.error ? { error: answer.error } : {}) };
  }
  /**
   * The needs whose linked GitHub issue a dispatcher-approved PR closes (待审核, issue #125). Their tasks
   * have finished (the need is `done`), but the person still has to press 通过审核 — the board lists such
   * a card in 等你处理 as well.
   */
  async function pendingReviewNeedIds() {
    const ids = new Set();
    const approvals = prApprovals.list();
    if (!approvals.length) return ids;
    for (const p of projects.list()) {
      if (!p.repo) continue;
      // Only a repo the dispatcher approved a PR in can have 待审核 cards; this also keeps the board's
      // poll from reading GitHub for every other project.
      if (!approvals.some((a) => String(a.repo).toLowerCase() === String(p.repo).toLowerCase())) continue;
      let view;
      try {
        view = await projectPrs(p);
      } catch {
        continue;
      }
      const approved = (Array.isArray(view?.items) ? view.items : []).filter((r) => r?.atlasApproved);
      if (!approved.length) continue;
      for (const n of needs.list()) {
        if (n.projectId !== p.id) continue;
        const refs = (Array.isArray(n.links) ? n.links : []).filter((l) => l?.kind === 'github' && typeof l.ref === 'string').map((l) => l.ref);
        if (refs.length && approved.some((pr) => (Array.isArray(pr.closes) ? pr.closes : []).some((c) => refs.some((r) => sameIssue(r, c))))) ids.add(n.id);
      }
    }
    return ids;
  }
  const zone = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  })();

  // --- seeding: a dispatcher on the very first run ---------------------------------
  /** Bots from an earlier version: this team was there before 0.8 made router mode the default. */
  const hadBots = store.list().length > 0;
  const seededFile = join(dir, 'seeded');
  const zh = /^zh/i.test(String(cfg.language ?? '') || Intl.DateTimeFormat().resolvedOptions().locale || process.env.LANG || '');
  /**
   * The front desk Bots starts with, and the one hiring a team makes when there is no dispatcher:
   * an ordinary bot, renamed and re-described in its profile like any other.
   */
  const deskBot = (zh) => ({
    name: 'Atlas',
    handle: '', // from the name: @atlas, or @atlas-2 when that is taken
    role: 'primary',
    avatar: { kind: 'initials', color: '#7c5cff' },
    bio: zh ? '产品经理：拆解需求，分派给合适的 bot，并安排定时任务。' : 'Product Manager: plans the work, hands it to the right bot, and keeps the schedule.',
    persona: zh
      ? '你沉稳、有条理、说话简洁。你把模糊的需求变成清楚的计划，交给合适的专家 bot，跟进进度，最后用简短的总结向用户汇报。默认用用户使用的语言回答。'
      : 'Calm, organised and brief. You turn vague requests into clear plans, delegate to specialists, follow up, and report back with a short summary. Answer in the language the user writes in.',
  });
  /**
   * Every text the seeded dispatcher has had, by field (Bots 0.26.1): one still unedited follows the panel's language,
   * which the Harness process cannot tell at the first start.
   */
  const deskDefaults = {
    bio: new Map([
      [deskBot(true).bio, 'zh'],
      [deskBot(false).bio, 'en'],
      ['产品经理：拆解需求，分派给合适的 bot，并安排定时任务。 / Product Manager: plans, delegates, schedules.', 'mixed'],
      ['Product Manager: plans the work, hands it to the right bot, and keeps the schedule. / 产品经理：拆解、分派、排期。', 'mixed'],
    ]),
    persona: new Map([
      [deskBot(true).persona, 'zh'],
      [deskBot(false).persona, 'en'],
    ]),
  };
  /** The languages of the dispatcher's words that are still the defaults: what the panel compares with its own. */
  function deskLangs() {
    const b = store.primary();
    if (!b) return [];
    return [...new Set(['bio', 'persona'].map((k) => deskDefaults[k].get(b[k])).filter(Boolean))];
  }
  /** The dispatcher's untouched bio and persona in the panel's language; whether anything changed. */
  function deskInLanguage(lang) {
    const b = store.primary();
    if (!b) return false;
    const want = deskBot(lang === 'zh');
    const patch = {};
    for (const k of ['bio', 'persona']) if (deskDefaults[k].has(b[k]) && b[k] !== want[k]) patch[k] = want[k];
    if (!Object.keys(patch).length) return false;
    store.patch(b.id, patch);
    return true;
  }
  if (store.list().length === 0 && !existsSync(seededFile)) {
    try {
      store.save(deskBot(zh));
      mkdirSync(dir, { recursive: true });
      writeFileSync(seededFile, String(Date.now()));
    } catch (error) {
      ctx.logger?.warn?.(`bots: could not seed the dispatcher: ${error?.message ?? error}`);
    }
  }

  // The first run of 0.8 decides once whether the panel tells the user that the dispatcher now routes.
  if (settings.get().routerNotice === null) {
    try {
      settings.save({ routerNotice: hadBots ? 'pending' : 'dismissed' });
    } catch {
      // Asked again at the next start.
    }
  }

  // --- which bot a conversation belongs to ---------------------------------------------
  /** Ticket Sessions the controller named something other than `ticket-<id>`. */
  const otherTicketSessions = new Set();
  /** The ticket a Session runs, if it is a ticket Session. */
  const ticketOf = (sessionId) => (typeof sessionId === 'string' && (sessionId.startsWith('ticket-') || otherTicketSessions.has(sessionId)) ? tickets.bySession(sessionId) : undefined);
  // --- what each bot does right now (the panel's live status) -----------------------------
  /** The tokens of every chat app, kept out of what the page is shown of a running tool. */
  function channelSecrets() {
    const tpl = templates();
    const out = [];
    for (const app of library.list()) {
      const entry = channelEntry(app, tpl);
      if (entry) out.push(...credentialsOf(app, entry).secrets);
    }
    return out;
  }
  const activity = createActivity({ now: nowMs, secrets: channelSecrets, handleOf: (ref) => (store.find(String(ref)) ? `@${store.find(String(ref)).handle}` : '') });

  /** The bot of a home Session, of a discussion (forked from its conversation), or of a ticket Session (its executing bot). */
  function botOfSession(sessionId) {
    if (!sessionId) return undefined;
    const home = store.bySession(sessionId);
    if (home) return home;
    const d = discussions.bySession(sessionId);
    if (d) return store.get(d.botId);
    const t = ticketOf(sessionId);
    return t ? store.get(t.botId) : undefined;
  }
  /** Whether `sessionId` is `bot`'s home, or a discussion forked from its conversation (it talks to the person like the home). */
  const isHomeOf = (bot, sessionId) => Boolean(bot && sessionId) && (bot.sessionId === sessionId || discussions.bySession(sessionId)?.botId === bot.id);
  /**
   * Router mode is in effect: the dispatcher has someone to hand work to. A dispatcher that is the
   * only bot does the work itself (a router alone would have no hands); adding a second bot makes it
   * a router, removing the last teammate makes it work alone again. Since 0.11 there is no other
   * mode: the 0.7 hands-on dispatcher is gone.
   */
  const routerActive = () => store.list().length > 1;
  /** The dispatcher works as a router (in its home; its ticket Sessions are ordinary workers). */
  const isRouter = (bot) => Boolean(bot) && bot.role === 'primary' && routerActive();
  const isRouterHome = (bot, sessionId) => isRouter(bot) && isHomeOf(bot, sessionId) && !ticketOf(sessionId);

  /**
   * Questions a bot's home or ticket Session put to the person with `ask_user_question`, by id, while
   * they wait (see "questions a bot asks" below). In memory only: they die with the process, as the
   * tool call does.
   */
  const asks = new Map();
  const askingIn = (sessionId) => Boolean(sessionId) && [...asks.values()].some((a) => a.sessionId === sessionId);
  /** Whether a Session waits for the person to allow a tool (Bots 0.17.2). */
  const approvalIn = (sessionId) => Boolean(sessionId) && [...asks.values()].some((a) => a.sessionId === sessionId && a.approval);
  /** What a task's conversation waits for from the person, for the bot that asked for it, or '' (Bots 0.17.2). */
  /** Where the person answers what a task waits for, for the bot that tells them. */
  function answerThere(t) {
    const a = t?.sessionId && !t.ended ? [...asks.values()].find((x) => x.sessionId === t.sessionId) : undefined;
    if (a?.approval) return a.chats?.some((c) => c.direct) ? 'it was posted in the private chat the task came from: tell the person to reply "allow" or "reject" there, or to decide in Harness (the Bots panel shows it on the task too)' : 'tell the person to answer it there (the Bots panel shows it on the task)';
    return a?.chats?.length ? 'it was posted in the chat the task came from: tell the person to reply to it there, with the number of an option or their own words (the Bots panel shows it on the task too)' : 'tell the person to answer it there (the Bots panel shows it on the task)';
  }
  function waitingFor(t) {
    const a = t?.sessionId && !t.ended ? [...asks.values()].find((x) => x.sessionId === t.sessionId) : undefined;
    if (!a) return '';
    const what = clip(a.questions.map((q) => q.question).join(' / '), 300).text;
    return a.approval ? `the person's approval in its conversation: ${what}` : `the person's answer to its question: ${what}`;
  }
  /** The questions still waiting. One past its timed wait (`continued`) goes with its task's end, or with its home (a new topic). */
  function pendingAsks() {
    for (const a of asks.values()) {
      if (!a.continued) continue;
      const t = a.ticketId ? tickets.get(a.ticketId) : null;
      if (a.ticketId ? !t || t.ended || t.archivedAt : !isHomeOf(store.get(a.botId), a.sessionId)) asks.delete(a.id);
    }
    return [...asks.values()];
  }

  // --- applying a bot to its Agent ----------------------------------------------------
  /** sessionId → {agent, signature, disposers[]} */
  const installed = new Map();
  /**
   * The first sentence of each Harness tool's description, by name, as a bot's conversation has it
   * before Bots limits it: noted when a conversation is set up (before its limits apply) and when the
   * catalog is read. A router home's own view lacks `bash` or `web_search`; the profile still lists
   * them, marked off in Router mode (0.10.1).
   */
  const toolInfo = new Map();
  const toolLine = (d) => String(d?.description ?? '').split(/(?<=\.)\s/)[0].slice(0, 200);
  /**
   * The definitions `scope` sees. Harness to 0.3.0-rc.3 has `tools.definitions(scope)`; 0.3.0-rc.4 has
   * `tools.visible(scope)` instead, a map from name to definition (or to the several a scope offers at once,
   * which no conversation can use and is left out).
   */
  function seenDefinitions(scope) {
    const tools = ctx.tools;
    if (typeof tools?.definitions === 'function') return tools.definitions(scope) ?? [];
    if (typeof tools?.visible === 'function') return [...(tools.visible(scope)?.values() ?? [])].filter((d) => typeof d?.name === 'string');
    return [];
  }
  /**
   * The names a limit can hide from `scope`, before any limit: `tools.view(scope).restrictableNames` to
   * 0.3.0-rc.3, `tools.names(scope).restrictable` in 0.3.0-rc.4. Undefined when Harness offers neither.
   */
  function restrictableOf(scope) {
    const tools = ctx.tools;
    const view = typeof tools?.view === 'function' ? tools.view(scope) : undefined;
    if (view?.restrictableNames instanceof Set) return view.restrictableNames;
    const names = typeof tools?.names === 'function' ? tools.names(scope) : undefined;
    return names?.restrictable instanceof Set ? names.restrictable : undefined;
  }
  /** Note the definitions `scope` sees; returns their names. */
  function noteTools(scope) {
    const names = [];
    try {
      for (const d of seenDefinitions(scope)) {
        toolInfo.set(d.name, toolLine(d));
        names.push(d.name);
      }
    } catch {
      // No registry view.
    }
    return names;
  }
  /**
   * The tools `scope` would have with no limits: what it sees, the names a limit hides (Harness
   * `restrictable`), and its scope layer's known names (`tools.names(scope).known`). `known` matters on
   * a preset's own scope key, where `restrictable` covers inherited layers only: `AgentToolRegistry`
   * tools included there (`web_search`, `document_*`, …) list every registration through their unscoped
   * `getAll()` in `ToolLayer.names()` (into `known`), though `visible()` hides them until an Agent enables
   * them — catalogs must still list them before any Agent runs (#164).
   */
  function unlimitedTools(scope) {
    const names = new Set(noteTools(scope));
    try {
      const hidden = restrictableOf(scope);
      if (hidden) for (const n of hidden) names.add(n);
      const named = typeof ctx.tools?.names === 'function' ? ctx.tools.names(scope) : undefined;
      if (named?.known instanceof Set) for (const n of named.known) names.add(n);
    } catch {
      // A Harness without the view lists what the scope sees.
    }
    return [...names];
  }

  const isChannel = (app) => Boolean(channelEntry(app, templates()));
  // Chat channels run outside the Agent; changing one does not restart the bot's MCP clients.
  // A linked local skill counts by what its SKILL.md is now, so an edit there re-installs it.
  // A router home also changes with the dispatcher mode and the role (its tool limits and guard).
  /** What Harness keeps of a tool's result must be plain JSON: an `undefined` field (a panel reply has no `via`) fails the whole call. */
  const lossless = (o) => JSON.parse(JSON.stringify(o ?? {}));
  /** A team (more than one bot): the dispatcher's helpers are its teammates, so Harness's own sub-agents are off for it (the other bots keep theirs). */
  const inTeam = () => store.list().length > 1;
  const noSubagents = (bot) => bot?.role === 'primary' && inTeam();
  const SUBAGENT_TOOLS = ABILITIES.find((a) => a.id === 'delegate')?.tools ?? [];
  const signatureOf = (bot, sessionId) =>
    JSON.stringify({ s: bot.skills, l: bot.skills.filter((s) => s.linked && s.enabled).map((s) => readLinkedSkill(s.dir)?.stamp ?? ''), a: appsOf(bot).filter((a) => !isChannel(a)), t: bot.tools, h: bot.handle, r: isRouterHome(bot, sessionId) ? 1 : 0, m: noSubagents(bot) ? 1 : 0 });
  /** The chat apps the team can be reached from ('Telegram'), for the persona. */
  const channelNames = (bots) => {
    const tpl = templates();
    return [...new Set(bots.flatMap((b) => appsOf(b).filter((a) => channelEntry(a, tpl)).map((a) => CHANNEL_LABELS[channelEntry(a, tpl).channel] ?? channelEntry(a, tpl).name.en)))];
  };

  function uninstall(sessionId) {
    const rec = installed.get(sessionId);
    if (!rec) return;
    installed.delete(sessionId);
    for (const dispose of rec.disposers.reverse()) {
      try {
        const r = dispose();
        if (r && typeof r.catch === 'function') r.catch(() => {});
      } catch {
        // Already gone with the Agent.
      }
    }
  }

  function install(agent, bot) {
    const actx = agent.ctx;
    const sessionId = agent.session.id;
    // A ticket Session is its executing bot working on one task; the persona says so.
    const ticketId = ticketOf(sessionId)?.id ?? '';
    const router = isRouterHome(bot, sessionId);
    const disposers = [];
    const skillNames = {};
    const skills = service(actx, 'skills');
    let skillsInline = false;
    const enabledSkills = bot.skills.filter((s) => s.enabled);
    // A Harness skill is already in every conversation's catalog under its own name;
    // the persona points the bot at it. Own and imported skills are registered here,
    // for this conversation only, under a name prefixed with the bot's handle.
    for (const s of enabledSkills) if (s.source === 'dsh') skillNames[s.id] = s.name;
    const local = enabledSkills.filter((s) => s.source !== 'dsh');
    if (local.length > 0) {
      if (skills && typeof skills.register === 'function') {
        for (const stored of local) {
          // A linked folder speaks for itself; what was stored when it was linked stands in if it is gone.
          const live = stored.linked ? readLinkedSkill(stored.dir) : null;
          if (stored.linked && !live) ctx.logger?.warn?.(`bots: skill folder ${stored.dir} of @${bot.handle} is gone; using what was read when it was linked`);
          const s = live ? { ...stored, description: live.description || stored.description, content: live.content } : stored;
          let n = slugify(s.name, 'skill');
          if (!SKILL_RE.test(n)) n = `skill-${s.id.slice(-5)}`;
          n = `${bot.handle}-${n}`.slice(0, 64).replace(/-+$/, '');
          skillNames[s.id] = n;
          try {
            disposers.push(
              skills.register({
                name: n,
                description: s.description || s.name,
                content: s.content || s.description || s.name,
                source: 'bots',
                invocation: { modelInvocable: true, userInvocable: true },
                ...(s.dir && existsSync(s.dir) ? { resourceBase: { kind: 'directory', path: s.dir } } : {}),
              }),
            );
          } catch (error) {
            ctx.logger?.warn?.(`bots: skill ${n} for @${bot.handle}: ${error?.message ?? error}`);
          }
        }
      } else skillsInline = true;
    }
    const apps = appsOf(bot).filter((a) => !isChannel(a));
    const appNames = [];
    let artifacts = false;
    if (apps.length > 0 && mcpClient && typeof actx.plugin === 'function') {
      for (const app of apps) {
        try {
          const config = mcpConfigOf(app, bot);
          ensureAppPaths(config);
          const fiber = actx.plugin(mcpClient, config);
          appNames.push(app.serverName);
          if (app.template === 'open-agent-artifacts') artifacts = true;
          disposers.push(() => fiber?.dispose?.());
          Promise.resolve(fiber).catch((error) => ctx.logger?.warn?.(`bots: app ${app.serverName} for @${bot.handle}: ${error?.message ?? error}`));
        } catch (error) {
          // An app missing a required key stays off for this run; the panel says what it needs.
          ctx.logger?.warn?.(`bots: app ${app.serverName} for @${bot.handle}: ${error?.message ?? error}`);
        }
      }
    }
    const prompts = service(actx, 'systemPrompt');
    if (prompts && typeof prompts.section === 'function') {
      try {
        disposers.push(
          prompts.section({
            name: PERSONA_SECTION,
            order: PERSONA_ORDER,
            interpolate: false,
            // Read on every assembly: a renamed teammate or edited persona applies at once.
            text: () => {
              const now = store.get(bot.id);
              const roster = store.list();
              const ticket = ticketId ? tickets.get(ticketId) : undefined;
              return now
                ? personaText(now, roster, { skillsInline, skillNames, apps: appNames, artifacts, localArtifacts: canCreate() && !now.tools?.deny?.includes('write'), channels: channelNames(roster), dispatcher: routerActive() ? 'router' : 'hands-on', tickets: true, teamNames: teamNamesForPrompt(), ...projectsForPersona(ticket), ...(ticket ? { ticket } : {}) })
                : '';
            },
          }),
        );
      } catch (error) {
        ctx.logger?.warn?.(`bots: persona for @${bot.handle}: ${error?.message ?? error}`);
      }
      try {
        // Memory is read once per task, not per step: a note saved mid-task must not break the prompt cache.
        disposers.push(prompts.section({ name: MEMORY_SECTION, order: MEMORY_ORDER, interpolate: false, text: () => memoryTextFor(agent.session.id) }));
      } catch (error) {
        ctx.logger?.warn?.(`bots: memory for @${bot.handle}: ${error?.message ?? error}`);
      }
    }
    // What this conversation has before any limit below: the profile lists the denied tools too.
    noteTools(agentScope(agent));
    // A router home is also denied the tools that do the work, except those the user gave back; a team's dispatcher starts no sub-agents.
    const allowed = new Set(bot.tools.routerAllow ?? []);
    const wanted = [...new Set([...bot.tools.deny, ...(router ? ROUTER_DENY.filter((n) => !allowed.has(n)) : []), ...(noSubagents(bot) ? SUBAGENT_TOOLS : [])])];
    if (wanted.length > 0) {
      const tools = service(actx, 'tools');
      try {
        const known = restrictableOf(agentScope(agent)) ?? new Set(seenDefinitions(agentScope(agent)).map((d) => d.name));
        const deny = wanted.filter((n) => known.has(n) && n !== 'run_code');
        if (deny.length > 0 && tools?.restrict) disposers.push(tools.restrict({ deny }));
      } catch (error) {
        ctx.logger?.warn?.(`bots: tool access for @${bot.handle}: ${error?.message ?? error}`);
      }
    }
    if (router) {
      // Even with `bash` given back, a router may not sleep or wait long: reports arrive by themselves.
      const tools = service(actx, 'tools');
      try {
        if (typeof tools?.guard === 'function') disposers.push(tools.guard((execution) => noWaitReason(execution)));
      } catch (error) {
        ctx.logger?.warn?.(`bots: dispatcher guard for @${bot.handle}: ${error?.message ?? error}`);
      }
    }
    installed.set(sessionId, { agent, signature: signatureOf(bot, sessionId), disposers });
  }

  function reconcile(agent) {
    const sessionId = agent?.session?.id;
    if (!sessionId) return;
    const bot = botOfSession(sessionId);
    const rec = installed.get(sessionId);
    if (!bot) {
      if (rec) uninstall(sessionId);
      return;
    }
    if (rec && rec.agent === agent && rec.signature === signatureOf(bot, sessionId)) return;
    if (rec) uninstall(sessionId);
    install(agent, bot);
  }

  const agents = () => {
    try {
      return ctx.get('agents');
    } catch {
      return undefined;
    }
  };
  ctx.inject?.(['agents'], (scope) => {
    scope.on('agent/created', ({ agent }) => reconcile(agent));
    scope.on('agent/disposed', (payload) => {
      const id = payload?.agent?.session?.id ?? payload?.agent?.id;
      if (id && installed.get(id)?.agent === payload?.agent) installed.delete(id);
    });
    for (const agent of scope.agents.list?.() ?? []) reconcile(agent);
  });
  ctx.effect(
    () =>
      store.onChange(() => reapply()),
    'bots: re-apply changed bots',
  );
  // A changed app (a new key) changes every bot connected to it, and invalidates cached PR answers (a token rotation).
  ctx.effect(() => library.onChange(() => {
    prSource.clear();
    reapply();
  }), 'bots: re-apply bots of changed apps');
  ctx.effect(() => () => {
    for (const id of [...installed.keys()]) uninstall(id);
    discussions.flush();
  }, 'bots: unwind bot scopes');
  /** Apply every bot again to its live home and ticket Sessions (a bot, the roles or the dispatcher mode changed). */
  function reapply() {
    const live = agents();
    for (const bot of store.list()) {
      const agent = bot.sessionId ? live?.get?.(bot.sessionId) : undefined;
      if (agent) reconcile(agent);
    }
    for (const [sessionId, rec] of [...installed]) {
      if (!botOfSession(sessionId)) uninstall(sessionId);
      else reconcile(rec.agent);
    }
  }

  /** The projects a persona names (Bots 0.12): the list, and a ticket's own. A projects file that cannot be read leaves them out. */
  function projectsForPersona(ticket) {
    try {
      const own = ticket?.projectId ? projects.get(ticket.projectId) : undefined;
      return { projects: projects.list(), ...(own ? { project: own } : {}) };
    } catch (error) {
      ctx.logger?.warn?.(`bots: projects: ${error?.message ?? error}`);
      return {};
    }
  }

  // --- sessions ---------------------------------------------------------------------
  function isDirectory(path) {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  }

  /** The folder a bot's own conversation works in: its configured one, or the shared Bots workspace. */
  function botFolder(bot) {
    const configured = bot && cfg.workdirs?.[bot.handle];
    const folder = typeof configured === 'string' ? configured.trim() : '';
    return folder && isDirectory(folder) ? folder : workdir;
  }
  /**
   * The folder a task works in (as `ticketPlace` puts it): its isolated worktree when it has one, else
   * its project's folder, else its bot's. All of the task's reads, writes and tests scope to this.
   */
  function ticketFolder(t) {
    if (t.worktree && t.worktree.isolated !== false && t.worktree.path && isDirectory(t.worktree.path)) return t.worktree.path;
    const p = t.projectId ? projects.get(t.projectId) : undefined;
    return p?.dir ? p.dir : botFolder(t.projectId ? undefined : store.get(t.botId));
  }
  /** The folder a card filed on the board names its files in: its project's (`p`), else the dispatcher's. */
  function cardFolder(p) {
    return p?.dir ? p.dir : botFolder(store.primary());
  }

  /** Place a new session in the bot's configured folder, or in the shared Bots workspace. */
  async function botPlace(bot) {
    const dir = botFolder(bot);
    try {
      if (dir === workdir) mkdirSync(dir, { recursive: true });
      const ws = await service(ctx, 'workspaceRegistry')?.create?.(dir, dir === workdir ? 'Bots' : basename(dir));
      if (ws?.id) return { workspaceId: ws.id };
    } catch {
      // The session controller also accepts the selected folder directly.
    }
    return { cwd: dir };
  }

  /**
   * Where a ticket's Session is made: its project's folder (Bots 0.12), a Harness workspace of its
   * own. Projects without a configured folder use the shared workspace. Projectless tasks use the
   * target bot's folder. A project whose configured folder is gone fails the start, saying so.
   */
  async function ticketPlace(t, bot) {
    const p = t.projectId ? projects.get(t.projectId) : undefined;
    if (p?.dir) {
      if (!isDirectory(p.dir)) throw new Error(`the folder of project ${p.key}, ${p.dir}, is gone; set another one on the board`);
      const dir = ticketWorktreeDir(t, p);
      const reg = service(ctx, 'workspaceRegistry');
      const ws = reg?.create ? await reg.create(dir, p.name).catch(() => undefined) : undefined;
      return ws?.id ? { workspaceId: ws.id } : { cwd: dir };
    }
    return botPlace(t.projectId ? undefined : bot);
  }

  /**
   * The folder a project task runs in, isolated in a git worktree (Bots 0.27): one task, one worktree,
   * one branch, so parallel tasks in the same project stop tripping over one another. The branch names
   * the work (issue #48): its prefix from the title's words (an issue label or type when the caller has
   * one — the board does not store labels today), its number from the issue the card links, its slug
   * from the title. Records the worktree (or why it could not isolate) on the ticket for its page. A
   * project folder that is no git repository is not isolated — the task runs in the folder itself, and
   * the page says so.
   */
  function ticketWorktreeDir(t, p) {
    const wt = ensureTaskWorktree({
      projectDir: p.dir,
      ticketId: t.id,
      title: t.title,
      issueNumber: issueNumberOfTask(t),
      existing: t.worktree,
    });
    const prev = t.worktree ?? {};
    if (wt.isolated) {
      // A task taken up again after its worktree was cleaned (`removedAt`) gets a fresh record: the old
      // removal mark would otherwise keep its page saying "cleaned" while the folder is right there.
      if (wt.created || prev.removedAt || prev.path !== wt.path || prev.branch !== wt.branch || prev.isolated === false) {
        tickets.patch(t.id, { worktree: { isolated: true, path: wt.path, branch: wt.branch, repoRoot: wt.repoRoot, base: wt.base ?? null, createdAt: prev.createdAt ?? nowMs() } });
      }
      return wt.path;
    }
    if (prev.isolated !== false) {
      // Keep a previous worktree's path/branch/base rather than dropping an orphan: the page still points at it.
      const keep = prev.isolated ? { path: prev.path, branch: prev.branch, repoRoot: prev.repoRoot, base: prev.base ?? null } : {};
      tickets.patch(t.id, { worktree: { ...keep, isolated: false, path: keep.path ?? p.dir ?? '', reason: wt.reason ?? '' } });
    }
    return p.dir;
  }

  /**
   * A task whose Session is reused after its worktree was cleaned (a follow-up to a done task, or a
   * folder removed by hand) gets that folder back (#51). The path is the task's own and the folder is
   * what its Session already works in, so making it again restores the cwd it was created with; its
   * branch survived the cleanup, so whatever it held comes back with it.
   */
  function restoreTicketWorktree(t) {
    const cur = tickets.get(t.id) ?? t;
    const wt = cur.worktree;
    if (!cur.projectId || !wt || wt.isolated === false || !wt.path) return;
    if (!wt.removedAt && isDirectory(wt.path)) return;
    const p = projects.get(cur.projectId);
    if (!p?.dir || !isDirectory(p.dir)) return;
    ticketWorktreeDir(cur, p);
  }

  /**
   * The issue a task serves, as a number for its branch name (0 when none is known): the GitHub issue
   * whose card it works on, else the `#48` a title names. The board card's own number (DB-40) is not an
   * issue number, so it is not used here.
   */
  function issueNumberOfTask(t) {
    const n = needOfTicket(t);
    for (const l of n?.links ?? []) {
      const m = /#(\d+)\s*$/.exec(String(l?.ref ?? ''));
      if (m && Number(m[1]) > 0) return Number(m[1]);
    }
    const m = /(?:^|[^\w])#(\d{1,5})\b/.exec(String(t?.title ?? ''));
    return m ? Number(m[1]) : 0;
  }

  /** The bot's home session, created on first need. Returns the session id. */
  async function ensureSession(bot) {
    const controller = service(ctx, 'sessionController');
    if (!controller) throw new Error('bot conversations need the Web profile (no session controller here)');
    const archived = service(ctx, 'workspaceRegistry')?.archivedSessionIds ?? [];
    if (bot.sessionId && !archived.includes(bot.sessionId)) {
      const found = await controller.resolveAgent(bot.sessionId).catch((error) => ({ error }));
      if (found && !('error' in found)) return bot.sessionId;
    }
    return createSession(bot);
  }

  /** A fresh home session for the bot (its next topic). Returns the session id. */
  async function createSession(bot) {
    const controller = service(ctx, 'sessionController');
    if (!controller) throw new Error('bot conversations need the Web profile (no session controller here)');
    const sessionId = `session-${randomUUID()}`;
    // Mapped before the Agent exists, so its creation already finds the bot.
    store.patch(bot.id, { sessionId });
    try {
      const place = await botPlace(bot);
      const created = await controller.create({ sessionId, ...place });
      if (created?.sessionId && created.sessionId !== sessionId) store.patch(bot.id, { sessionId: created.sessionId });
    } catch (error) {
      store.patch(bot.id, { sessionId: null });
      throw error;
    }
    const id = store.get(bot.id).sessionId;
    const agent = agents()?.get?.(id);
    if (agent) {
      reconcile(agent);
      try {
        service(ctx, 'sessionTitle')?.rename?.(agent.session, bot.name);
      } catch {
        // A title is cosmetic.
      }
      const fresh = store.get(bot.id) ?? bot;
      if (fresh.model) {
        try {
          agent.model?.select?.(selectionOf(fresh.model));
        } catch {
          // The default model stays.
        }
      }
    }
    return id;
  }

  async function agentOf(bot) {
    const id = await ensureSession(bot);
    const found = await service(ctx, 'sessionController').resolveAgent(id);
    if ('error' in found) throw found.error;
    return found.agent;
  }

  async function flush(agent) {
    try {
      await ctx.get('sessions')?.flush?.(agent.session);
    } catch {
      // Ordinary persistence follows.
    }
  }

  // --- models ----------------------------------------------------------------------------
  const selectionOf = (m) => ({ provider: m.provider, model: m.model, ...(m.reasoningEffort ? { reasoningEffort: m.reasoningEffort } : {}) });
  /** A model selection with trimmed, non-empty provider and model; null for anything else. */
  const normalizeSelection = (m) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
    const provider = typeof m.provider === 'string' ? m.provider.trim() : '';
    const model = typeof m.model === 'string' ? m.model.trim() : '';
    if (!provider || !model) return null;
    const effort = typeof m.reasoningEffort === 'string' ? m.reasoningEffort.trim() : '';
    return { provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
  };
  /** LlmError codes (and a few message texts) that mean the chosen model cannot be used here. */
  const MODEL_UNAVAILABLE_CODES = new Set(['NO_ADAPTER', 'UNKNOWN_MODEL', 'MODEL_UNSUPPORTED', 'INVALID_CONFIG']);
  const MODEL_UNAVAILABLE_TEXT = /no\s+adapter|does\s+not\s+own\s+provider|no\s+configured\s+model|no\s+model\s+service|is\s+not\s+supported\s+by|unknown\s+model|model\s+not\s+found/i;
  /** The model a bot runs on now: its own choice, its conversation's, else the Harness default. */
  function modelOfBot(bot) {
    if (bot?.model) return selectionOf(bot.model);
    const agent = bot?.sessionId ? agents()?.get?.(bot.sessionId) : undefined;
    try {
      const cur = agent?.model?.current?.();
      if (cur?.provider && cur?.model) return { provider: cur.provider, model: cur.model };
    } catch {
      // Not resolvable.
    }
    try {
      const def = service(ctx, 'agentDefaultModel')?.currentSelection?.();
      if (def?.provider && def?.model) return { provider: def.provider, model: def.model };
    } catch {
      // No default either.
    }
    return null;
  }
  /** The model memory work for `bot` runs on: the setting, else the bot's own. */
  const memoryModelOf = (bot) => settings.get().memory.model ?? modelOfBot(bot);

  /**
   * One model call outside any conversation (memory summaries): the text of the
   * answer and its token usage. `deps.complete` stands in for tests.
   *
   * It always names a session: a provider that routes by conversation (OpenCode Go reads
   * x-opencode-session, which pi-ai only sends for a session id) answers 400 MissingSessionID to a
   * call without one. A call made outside any conversation (the nightly consolidation) names a
   * stable one of its own, `sessionId`, else its purpose.
   */
  async function complete(sel, system, prompt, { purpose = 'bots-memory', sessionId, maxTokens = 2000, timeoutMs = 120_000 } = {}) {
    sessionId = String(sessionId || purpose);
    if (deps.complete) return deps.complete({ ...sel, system, prompt, purpose, sessionId, maxTokens });
    const llm = service(ctx, 'llm');
    if (!llm?.stream) throw new Error('no model service in this Harness');
    const signal = AbortSignal.timeout(timeoutMs);
    const parts = new Map();
    let usage;
    let failure;
    for await (const c of llm.stream({ provider: sel.provider, model: sel.model, system, messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }], maxTokens, purpose, signal, sessionId })) {
      if (c?.type === 'text-delta') parts.set(c.index, (parts.get(c.index) ?? '') + c.text);
      else if (c?.type === 'usage') usage = c.usage;
      else if (c?.type === 'finish' && (c.reason?.kind === 'error' || c.reason?.kind === 'aborted')) failure = c.reason.failure && typeof c.reason.failure === 'object' ? c.reason.failure : { message: String(c.reason.failure ?? c.reason.kind) };
    }
    if (failure) {
      // Keep the LlmError code so callers can tell a model that cannot be used here from other failures.
      const err = new Error(String(failure.message ?? failure));
      if (failure.code) err.code = failure.code;
      throw err;
    }
    return { text: [...parts.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t).join(''), usage };
  }

  /**
   * Rewrite one bot's persona through the existing `complete` channel (Bots #12, the panel's
   * "Optimize" button). The model is the one the person is editing the bot on (`body.model`), else
   * the memory model, else Harness's default. Errors come back as a short `reason` code the panel
   * maps to a message — never a silent failure or a thrown 500.
   */
  async function optimizePersona(body) {
    const persona = String(body.persona ?? '');
    if (!persona.trim()) return { ok: false, reason: 'empty' };
    // The model the person is editing the bot on, else the memory model, else Harness's default.
    // Every source goes through the same check, so a blank or malformed entry falls through.
    let sel = normalizeSelection(body.model);
    if (!sel) sel = normalizeSelection(settings.get().memory.model);
    if (!sel) {
      try {
        sel = normalizeSelection(service(ctx, 'agentDefaultModel')?.currentSelection?.());
      } catch {
        // No default either.
      }
    }
    if (!sel) return { ok: false, reason: 'no-model' };
    const p = personaOptimizePrompt({
      persona,
      name: String(body.name ?? ''),
      bio: String(body.bio ?? ''),
      role: String(body.role ?? ''),
      lang: body.lang === 'zh' ? 'zh' : 'en',
    });
    let reply;
    try {
      reply = await complete(sel, p.system, p.user, { purpose: 'bots-persona-optimize', sessionId: 'bots-persona-optimize', maxTokens: 1500, timeoutMs: 45_000 });
    } catch (error) {
      const msg = String(error?.message ?? error);
      // Unknown provider / model or no adapter is "pick another model", not a raw failure.
      if (MODEL_UNAVAILABLE_CODES.has(String(error?.code ?? '')) || MODEL_UNAVAILABLE_TEXT.test(msg)) {
        return { ok: false, reason: 'no-model' };
      }
      return { ok: false, reason: msg };
    }
    const text = cleanOptimizedPersona(reply?.text);
    if (!text) return { ok: false, reason: 'empty-result' };
    return { ok: true, persona: text };
  }

  // --- tasks and usage ------------------------------------------------------------------------
  /** sessionId → the task the bot is on now. */
  const openTasks = new Map();
  /** schedule id → title, as last listed. */
  const scheduleTitles = new Map();
  /**
   * sessionId → the memory section text. It holds for the whole topic, so the system prompt (and the
   * provider's prompt cache over the conversation) stays the same from task to task; what the bot learns
   * within a topic is in that conversation already. It is read again at the next task after the user
   * edits memory in the panel or the daily consolidation ran, and at every new topic.
   */
  const memoText = new Map();
  const memoStale = new Set();
  /**
   * Memory changed outside the conversations (a panel edit, the nightly consolidation). An idle bot
   * reads it at its next task; a working one once its task is over. The Harness assembles a step's
   * prompt before it reports the step's message, so this never waits for a task to start.
   */
  const staleMemory = (only) => {
    for (const id of only ? [only].filter((x) => memoText.has(x)) : [...memoText.keys()]) {
      if (openTasks.has(id) || agents()?.get?.(id)?.status === 'running') memoStale.add(id);
      else memoText.delete(id);
    }
  };
  // The writer already saw the change in its conversation; its squadmates need it on their next run.
  function staleSquadMemory(squad, writer) {
    for (const [sid, cached] of memoText) if (cached.squad === squad && sid !== writer) staleMemory(sid);
  }
  function memoryTextFor(sessionId) {
    const bot = botOfSession(sessionId);
    const squad = squadOf(bot);
    const cached = memoText.get(sessionId);
    // A member changing squads must not keep reading the old squad's notes in a live conversation.
    if (cached && cached.squad === squad) return cached.text;
    let text;
    try {
      // A task filed under a project reads that project's notes too (Bots 0.16).
      const t = ticketOf(sessionId);
      const p = t?.projectId ? projects.get(t.projectId) : undefined;
      text = bot ? memory.promptFor(bot, { tz: tzMinutes(), ...(p ? { project: { id: p.id, key: p.key, name: p.name } } : {}) }) : '';
    } catch {
      text = '';
    }
    memoText.set(sessionId, { text, squad });
    return text;
  }
  const firstLine = (s, max = 100) => {
    const line = String(s ?? '').split('\n').map((x) => x.trim()).find(Boolean) ?? '';
    return line.length > max ? `${line.slice(0, max - 1)}…` : line;
  };
  /** What a task is about, from the message that started it. */
  function taskTitle(kind, content, said) {
    if (kind === 'agent-message') return firstLine(Array.isArray(content) && content[1]?.text ? content[1].text : said);
    if (kind === 'schedule') {
      const id = /schedule_id_json:\s*"([^"]+)"/.exec(said)?.[1] ?? /"schedule_id":\s*"([^"]+)"/.exec(said)?.[1];
      if (id && scheduleTitles.has(id)) return scheduleTitles.get(id);
      try {
        const p = /reminder_prompt_json:\s*(".*")\s*$/m.exec(said)?.[1];
        if (p) return firstLine(JSON.parse(p));
      } catch {
        // Fall through.
      }
    }
    return firstLine(said);
  }
  function startTask(bot, sessionId, kind, event, via, typed) {
    const content = event.data?.content;
    const said = typed ?? textOf(content);
    const sched = kind === 'schedule' ? (/schedule_id_json:\s*"([^"]+)"/.exec(said)?.[1] ?? /"schedule_id":\s*"([^"]+)"/.exec(said)?.[1] ?? '') : '';
    const from = kind === 'agent-message' ? (botOfSession(event.data?.source?.senderSessionId)?.id ?? 'user') : '';
    const ticket = ticketOf(sessionId);
    const task = {
      id: `task-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      b: bot.id,
      s: sessionId,
      squad: squadOf(bot),
      ...(ticket ? { t: ticket.id } : {}),
      trigger: kind === 'schedule' ? 'schedule' : kind === 'agent-message' ? 'dm' : via ? 'chat' : 'user',
      ...(via ? { via: via.kind } : {}),
      ...(from ? { from } : {}),
      ...(sched ? { sched } : {}),
      // A chat message is titled by what the person wrote, not by the open needs or the chat's header before it.
      title: taskTitle(kind, content, via?.body ?? (kind === 'user' ? withoutNeedsLine(said) : said)) || '…',
      start: Number(event.time) || Date.now(),
      status: 'running',
      log: [],
      size: 0,
      replied: false,
    };
    openTasks.set(sessionId, task);
    // A ticket Session or a discussion is no topic of the bot's: rotation only ever looks at its home.
    if (!ticket && !discussions.bySession(sessionId)) topics.current(bot.id, sessionId);
    return task;
  }
  function logLine(task, line) {
    if (!task || !line) return;
    const s = line.length > LOG_LINE ? `${line.slice(0, LOG_LINE)}…` : line;
    task.log.push(s);
    task.size += s.length;
    // Keep the start and the latest; the middle of a long task matters least.
    while (task.size > LOG_MAX && task.log.length > 4) task.size -= task.log.splice(2, 1)[0].length;
  }
  function recordUsage(bot, sessionId, { at, kind, provider, model, usage }) {
    if (!usage) return;
    const task = openTasks.get(sessionId);
    const ticketId = ticketOf(sessionId)?.id;
    ledger.record(usageRow({ at, botId: bot.id, sessionId, taskId: kind === 'chat' || kind === 'compaction' ? task?.id : undefined, ticketId, kind, provider, model, usage }));
    if (kind === 'chat' && !ticketId && !discussions.bySession(sessionId)) topics.noteCall(bot.id, sessionId, promptTokens(usage));
  }
  /** The task of `sessionId` is over when its Agent is idle again. */
  function settleSoon(sessionId, delay = 1200) {
    const t = setTimeout(() => {
      const task = openTasks.get(sessionId);
      if (!task) return;
      const agent = agents()?.get?.(sessionId);
      if (agent && agent.status === 'running') return;
      finishTask(task);
    }, delay);
    t.unref?.();
  }
  function finishTask(task, status) {
    if (openTasks.get(task.s) !== task) return;
    openTasks.delete(task.s);
    if (memoStale.delete(task.s)) memoText.delete(task.s);
    const bot = store.get(task.b);
    const { log, size, replied, squad, ...row } = task;
    row.end = Date.now();
    row.status = status ?? (task.status === 'running' ? 'done' : task.status);
    ledger.finishTask(row);
    if (task.t) {
      // A run of a ticket: its transcript waits for the ticket's end, which is summarized once.
      keepTicketLog(task.t, log, squad, task.start);
      const t = tickets.get(task.t);
      if (t?.ended) reflectTicket(t);
      return;
    }
    if (!discussions.bySession(task.s)) topics.noteTask(task.b, task.s, task.title);
    if (bot) queueReflection(bot, { ...row, log, squad });
  }
  /** ticketId → transcript lines of its finished runs, for the summary written when it ends. */
  const ticketLogs = new Map();
  function keepTicketLog(ticketId, lines, squad, start) {
    const rec = ticketLogs.get(ticketId) ?? { log: [], size: 0, squad, start };
    // Work spanning a transfer cannot reliably be attributed to either squad.
    if (rec.squad !== squad) rec.squad = '';
    for (const line of lines ?? []) logLine(rec, line);
    ticketLogs.set(ticketId, rec);
  }
  /** ticketId → the transcript lines of an ended ticket, kept for bot_recall when Harness keeps no log (the latest 50). */
  const doneLogs = new Map();
  /** A ticket ended: its executing bot summarizes the work into its memory, as after any task. */
  function reflectTicket(t) {
    const rec = ticketLogs.get(t.id);
    ticketLogs.delete(t.id);
    if (rec?.log.length) {
      doneLogs.delete(t.id);
      doneLogs.set(t.id, [...rec.log]);
      if (doneLogs.size > 50) doneLogs.delete(doneLogs.keys().next().value);
    }
    const bot = store.get(t.botId);
    if (!bot || !rec?.log.length) return;
    queueReflection(bot, { id: t.id, ticket: t.id, b: bot.id, s: t.sessionId, trigger: 'ticket', from: t.requester?.botId ?? 'user', title: t.title, log: rec.log, squad: rec.squad, start: rec.start });
  }

  // --- memory ----------------------------------------------------------------------------------
  const reflecting = new Map();
  /** Summarize a finished task into the journal and the bot's notes, one bot at a time. */
  function queueReflection(bot, task) {
    const prev = reflecting.get(bot.id) ?? Promise.resolve();
    const next = prev
      .then(() => reflect(bot, task))
      .catch((error) => ctx.logger?.warn?.(`bots: memory for @${bot.handle}: ${error?.message ?? error}`));
    reflecting.set(bot.id, next);
    void next.finally(() => {
      if (reflecting.get(bot.id) === next) reflecting.delete(bot.id);
    });
    return next;
  }
  const triggerWords = (task) =>
    task.trigger === 'ticket'
      ? `task ${task.ticket} from ${task.from === 'user' ? 'the user' : `@${store.get(task.from)?.handle ?? 'another bot'}`}`
      : task.trigger === 'schedule'
        ? 'a scheduled task'
        : task.trigger === 'dm'
          ? `a message from ${task.from === 'user' ? 'the user' : `@${store.get(task.from)?.handle ?? 'another bot'}`}`
          : task.trigger === 'chat'
            ? task.via === 'hook'
              ? 'a message from a hook (a tool or script, not the user)'
              : `a ${task.via ?? 'chat'} message from the user`
            : 'a message from the user';
  /**
   * The language the person writes to the bots in (`zh` | `en`), for memory written without them
   * in view: their last messages (panel and chat apps), else `material` (the memory itself), else
   * this machine's language.
   */
  function userLanguage(material = []) {
    const said = store.messages({ limit: 2000, roots: false }).filter((m) => m.from === 'user' && m.via !== 'hook').slice(-40).map((m) => m.text);
    return languageOf(said) || languageOf(material) || (zh ? 'zh' : 'en');
  }
  /** A short transcript as one line: what was said, then what was answered, without the tags or tool calls. */
  const exchangeLine = (log) =>
    log
      .filter((l) => !/^\[(?:tool|result)\]/.test(l))
      .map((l) => l.replace(/^\[[^\]]*\]\s*/, '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' → ');
  async function reflect(bot, task) {
    // A bot deleted while its summary waited keeps nothing.
    if (!store.get(bot.id)) return;
    const transcript = task.log.join('\n');
    const worth = task.log.some((l) => l.startsWith('[assistant]') || l.startsWith('[tool]'));
    // A short exchange (an acknowledgement, a one-line answer to a teammate) gets a journal line, not a model call.
    const big = transcript.length >= (task.trigger === 'dm' && task.from !== 'user' ? 1200 : 300);
    const sel = settings.get().memory.auto && worth && big ? memoryModelOf(bot) : null;
    // Never attribute queued work to a new squad, even if a deleted squad's id has been reused.
    const sameSquad = () => task.squad && squadOf(store.get(bot.id)) === task.squad && task.start >= squadCreatedAt(task.squad);
    let summary = '';
    if (sel) {
      try {
        // A task of a project may note what concerns that project (Bots 0.16).
        const ticket = task.ticket ? tickets.get(task.ticket) : undefined;
        const proj = ticket?.projectId ? projects.get(ticket.projectId) : undefined;
        const today = memory.dayOf(Date.now(), tzMinutes());
        const squad = sameSquad() ? { id: task.squad, name: teamNamesNow()[task.squad], notes: memory.notes(squadScope(task.squad)) } : undefined;
        const p = reflectionPrompt({ bot, notes: memory.notes(bot.id), team: memory.notes('team'), squad, transcript, trigger: triggerWords(task), language: userLanguage([transcript]), today, ...(proj ? { project: { key: proj.key, name: proj.name, notes: memory.notes(proj.id) } } : {}) });
        const r = await complete(sel, p.system, p.user, { purpose: 'bots-memory', sessionId: task.s });
        ledger.record(usageRow({ botId: bot.id, sessionId: task.s, taskId: task.id, ticketId: task.ticket, kind: 'memory', provider: sel.provider, model: sel.model, usage: r.usage }));
        const parsed = parseJsonReply(r.text) ?? {};
        summary = String(parsed.summary ?? '').trim();
        if (Array.isArray(parsed.notes) && parsed.notes.length) memory.edit(bot.id, parsed.notes, { source: 'auto' });
        if (Array.isArray(parsed.team) && parsed.team.length) memory.edit('team', parsed.team, { source: 'auto' });
        if (squad && sameSquad() && Array.isArray(parsed.squad) && parsed.squad.length) {
          memory.edit(squadScope(squad.id), parsed.squad, { source: 'auto' });
          staleSquadMemory(squad.id, task.s);
        }
        if (proj && Array.isArray(parsed.project) && parsed.project.length) memory.edit(proj.id, parsed.project, { source: 'auto' });
      } catch (error) {
        ctx.logger?.warn?.(`bots: summarizing a task of @${bot.handle} failed: ${error?.message ?? error}`);
      }
    }
    // A short exchange keeps what was said and answered ("I merged it myself" → "noted, PR #1 is done"):
    // its title alone loses the answer, and with it what the person settled.
    const fallback = big ? task.title : exchangeLine(task.log) || task.title;
    if (worth || summary) memory.addJournal({ bot: bot.id, ...(sameSquad() ? { squad: task.squad } : {}), task: task.id, trigger: task.trigger, ...(task.ticket ? { ticket: task.ticket } : {}), title: task.title, summary: summary || fallback });
    // The bot started a new topic before this summary was written: that topic reads its memory again.
    const now = store.get(bot.id)?.sessionId;
    if (now && now !== task.s) staleMemory(now);
  }

  let dreaming = null;
  /**
   * Output budget of a consolidation call. A thinking model spends most of it reasoning (DeepSeek
   * Flash: ~2–3K tokens on a 5-bot team), and rewriting notes left in another language adds to the
   * answer; 4000 came back empty now and then.
   */
  const DREAM_TOKENS = 16_000;
  /** Consolidate every bot's notes and write the team digest (the daily "dream"). */
  function dream({ reason = 'schedule' } = {}) {
    if (dreaming) return dreaming;
    dreaming = (async () => {
      const now = Date.now();
      const tz = tzMinutes();
      const today = memory.dayOf(now, tz);
      const before = memory.dreamState();
      const since = Number(before.lastAt) || now - DAY_MS;
      const bots = store.list();
      // Notes past their last day go first (Bots 0.16): no model needed.
      const result = { at: now, reason, bots: [], digest: null, errors: [], expired: memory.prune(today) };
      const language = userLanguage(memory.journal({ since: now - 7 * DAY_MS, limit: 300 }).map((j) => j.summary || j.title));
      for (const bot of bots) {
        const journal = memory.journal({ bot: bot.id, since: now - 7 * DAY_MS, limit: 300 });
        const fresh = journal.some((j) => j.at >= since);
        const notes = memory.notes(bot.id);
        if (!fresh && notes.length < 40) continue;
        const sel = memoryModelOf(bot);
        if (!sel) continue;
        try {
          const p = dreamBotPrompt({ bot, notes, journal, tz, language, today });
          const r = await complete(sel, p.system, p.user, { purpose: 'bots-dream', sessionId: `bots-dream-${bot.id}`, maxTokens: DREAM_TOKENS, timeoutMs: 180_000 });
          ledger.record(usageRow({ botId: bot.id, kind: 'dream', provider: sel.provider, model: sel.model, usage: r.usage }));
          const parsed = parseJsonReply(r.text);
          if (!parsed) throw new Error('the model did not answer with JSON');
          result.bots.push({ bot: bot.id, ...memory.edit(bot.id, Array.isArray(parsed.notes) ? parsed.notes : [], { source: 'dream' }) });
        } catch (error) {
          result.errors.push({ bot: bot.id, reason: error?.message ?? String(error) });
        }
      }
      const journal = memory.journal({ since, limit: 2000 });
      // Give each squad its own pass: neither another squad's notes nor its journal can become edits here.
      for (const { id, name, lead, members } of teamsHere()) {
        const created = squadCreatedAt(id);
        const own = journal.filter((j) => j.squad === id && j.at >= created);
        const key = squadScope(id);
        const notes = memory.notes(key);
        if (!own.length && !notes.length) continue;
        const bot = store.get(lead ?? members[0]) ?? store.primary();
        const sel = bot ? memoryModelOf(bot) : settings.get().memory.model;
        if (!sel) continue;
        try {
          const p = dreamSquadPrompt({ squad: { id, name: name.en, notes }, journal: own, date: today, tz, language, today });
          const r = await complete(sel, p.system, p.user, { purpose: 'bots-dream', sessionId: `bots-dream-squad-${id}`, maxTokens: DREAM_TOKENS, timeoutMs: 180_000 });
          ledger.record(usageRow({ botId: bot?.id ?? 'team', kind: 'dream', provider: sel.provider, model: sel.model, usage: r.usage }));
          const parsed = parseJsonReply(r.text);
          if (!Array.isArray(parsed?.notes)) throw new Error('the model did not return squad note edits');
          if (squadCreatedAt(id) === created) (result.squads ??= {})[id] = memory.edit(key, parsed.notes, { source: 'dream' });
        } catch (error) {
          result.errors.push({ bot: key, reason: error?.message ?? String(error) });
        }
      }
      if (journal.length > 0) {
        const lead = store.primary() ?? bots[0];
        const sel = lead ? memoryModelOf(lead) : settings.get().memory.model;
        const date = memory.dayOf(journal[journal.length - 1].at, tz);
        if (sel) {
          try {
            // Every project, so that a team note about one can move there (Bots 0.16).
            const projs = projects.list().map((x) => ({ id: x.id, key: x.key, name: x.name, notes: memory.notes(x.id) }));
            const p = dreamTeamPrompt({ bots, team: memory.notes('team'), journal, date, tz, language, projects: projs, today });
            const r = await complete(sel, p.system, p.user, { purpose: 'bots-dream', sessionId: 'bots-dream-team', maxTokens: DREAM_TOKENS, timeoutMs: 180_000 });
            ledger.record(usageRow({ botId: lead?.id ?? 'team', kind: 'dream', provider: sel.provider, model: sel.model, usage: r.usage }));
            const parsed = parseJsonReply(r.text);
            if (!parsed) throw new Error('the model did not answer with JSON');
            if (String(parsed.digest ?? '').trim()) result.digest = memory.addDigest({ date, text: parsed.digest });
            // The projects first: a team note moved to a project is removed from the team only when its project took
            // the answer; one named under an unknown key keeps every team note (the next night tries again).
            let lost = false;
            if (parsed.projects && typeof parsed.projects === 'object') {
              for (const [key, edits] of Object.entries(parsed.projects)) {
                const x = projs.find((q) => q.key === String(key).trim().toUpperCase());
                if (!x) lost = true;
                else if (Array.isArray(edits) && edits.length) (result.projects ??= {})[x.key] = memory.edit(x.id, edits, { source: 'dream' });
              }
            }
            if (Array.isArray(parsed.team)) result.team = memory.edit('team', lost ? parsed.team.filter((o) => !['remove', 'delete', 'forget'].includes(String(o?.op ?? '').toLowerCase())) : parsed.team, { source: 'dream' });
          } catch (error) {
            result.errors.push({ bot: 'team', reason: error?.message ?? String(error) });
          }
        }
      }
      // A day whose every step failed is tried again from the same point tomorrow.
      const advanced = !result.errors.length || result.bots.length > 0 || Boolean(result.squads || result.digest || result.team);
      memory.setDreamState({ lastDate: memory.dayOf(now, tz), lastAt: advanced ? now : (before.lastAt ?? null), result });
      staleMemory();
      return result;
    })().finally(() => {
      dreaming = null;
    });
    return dreaming;
  }
  /** Whether today's consolidation is due: past the set time and not yet run today. */
  function dreamDue(now = Date.now()) {
    const m = settings.get().memory;
    if (!m.dream) return false;
    const tz = tzMinutes();
    if (memory.dreamState().lastDate === memory.dayOf(now, tz)) return false;
    const [hh, mm] = m.dreamTime.split(':').map(Number);
    const local = new Date(now + tz * 60_000);
    return local.getUTCHours() * 60 + local.getUTCMinutes() >= hh * 60 + mm;
  }

  // --- topics ------------------------------------------------------------------------------------
  const rotating = new Map();
  /** When a bot last started a new topic (ms; 0: not since this process started). */
  let rotatedAt = 0;
  /**
   * Start `bot`'s next topic: a fresh conversation (the old one is archived, its
   * scheduled tasks move to the new one). Refused while the bot is working.
   */
  function newTopic(ref, reason = 'manual') {
    const bot = store.get(ref.id) ?? ref;
    if (rotating.has(bot.id)) return rotating.get(bot.id);
    const job = (async () => {
      const prev = bot.sessionId;
      const agent = prev ? agents()?.get?.(prev) : undefined;
      if (agent?.status === 'running') throw new Error(`${bot.name} is still working; start a new topic when it is done`);
      const open = prev ? openTasks.get(prev) : undefined;
      if (open) finishTask(open);
      // The last task's summary belongs in the memory the new topic starts with.
      const pending = reflecting.get(bot.id);
      if (pending) await Promise.race([pending, new Promise((r) => setTimeout(r, REFLECT_WAIT_MS).unref?.())]);
      let next;
      try {
        next = await createSession(store.get(bot.id) ?? bot);
      } catch (error) {
        if (prev) store.patch(bot.id, { sessionId: prev });
        throw error;
      }
      if (prev && prev !== next) {
        // Every scheduled task moves along, or none does: one left behind would run in a conversation no bot owns.
        let entries = [];
        try {
          entries = (await schedule().catalog()).filter((e) => e.target?.kind === 'session' && e.target.sessionId === prev);
        } catch {
          entries = []; // No schedule service: nothing targets it.
        }
        const retarget = async (id, sessionId) => {
          const r = await schedule().edit({ id, action: 'update', patch: { target: { kind: 'session', sessionId } } });
          if (r && typeof r === 'object' && 'code' in r && !('title' in r) && r.code !== 'schedule_not_found') throw new Error(String(r.code));
        };
        const moved = [];
        let failed = null;
        for (const e of entries) {
          try {
            await retarget(e.id, next);
            moved.push(e.id);
          } catch (error) {
            failed = error;
            break;
          }
        }
        if (failed) {
          for (const id of moved) await retarget(id, prev).catch(() => {});
          store.patch(bot.id, { sessionId: prev });
          uninstall(next);
          const back = agents()?.get?.(prev);
          if (back) reconcile(back);
          await Promise.resolve(service(ctx, 'workspaceRegistry')?.archiveSession?.(next)).catch(() => {});
          throw new Error(`could not move the scheduled tasks of @${bot.handle} to a new topic (${failed?.message ?? failed}); it stays in the current one`);
        }
        uninstall(prev);
        forgetSession(prev);
        // Harness closes the panel when the conversation behind it is archived; the panel opens itself again.
        rotatedAt = nowMs();
        try {
          await service(ctx, 'workspaceRegistry')?.archiveSession?.(prev);
        } catch (error) {
          ctx.logger?.warn?.(`bots: archiving the last topic of @${bot.handle}: ${error?.message ?? error}`);
        }
      }
      topics.rotate(bot.id, next, reason);
      rotatedAt = nowMs();
      store.log({ from: 'system', to: bot.id, kind: 'topic', text: reason });
      return next;
    })().finally(() => rotating.delete(bot.id));
    rotating.set(bot.id, job);
    return job;
  }
  /** Start a new topic first when the conversation has gone quiet for long or grown too big. */
  async function autoTopic(bot, trigger) {
    // A topic starting right now: wait for it, so this message goes to the new conversation.
    if (bot?.id && rotating.has(bot.id)) {
      await rotating.get(bot.id).catch(() => {});
      return;
    }
    if (!bot?.sessionId || openTasks.has(bot.sessionId)) return;
    const agent = agents()?.get?.(bot.sessionId);
    if (agent?.status === 'running') return;
    const current = topics.peek(bot.id);
    if (!current || current.sessionId !== bot.sessionId) return;
    const reason = rotationReason(current, settings.get().topics, { trigger });
    if (!reason) return;
    try {
      await newTopic(bot, reason);
    } catch (error) {
      ctx.logger?.warn?.(`bots: new topic for @${bot.handle}: ${error?.message ?? error}`);
    }
  }
  const TOPIC_COMMAND = /^\/(new|clear|reset|新话题|新对话)(?=$|\s)\s*/i;

  // --- delivering messages ---------------------------------------------------------------
  const pairs = new Map();
  function admitPair(a, b) {
    const key = [a, b].sort().join('|');
    const now = Date.now();
    const times = (pairs.get(key) ?? []).filter((t) => now - t < PAIR_WINDOW_MS);
    if (times.length >= PAIR_LIMIT) return false;
    times.push(now);
    pairs.set(key, times);
    return true;
  }

  const pairRefusal = (sender, target) => new Error(`@${sender.handle} and @${target.handle} exchanged ${PAIR_LIMIT} messages in the last 10 minutes; stop and report to the user instead of continuing.`);

  /**
   * Deliveries the plugin made with an id of its own, per Session: what this process handed over
   * or saw arrive, and (read once per Session, see `loadHistory`) what its stored log says arrived
   * before a restart. With the Agent's pending inbox (durable too) it tells a retry the message is
   * there already.
   */
  const deliveredIds = new Map();
  /**
   * The tail of a Session's stored log (Harness `sessionPersistence`, a read handle beside the live
   * writer), or null when there is no such service, no such Session, the log is too large to read
   * cheaply, or the read comes back in a shape not known here. `deps.history(sessionId)` stands in for tests.
   * @returns {Promise<object[]|null>}
   */
  async function readHistory(sessionId) {
    if (!sessionId) return null;
    if (typeof deps.history === 'function') return (await deps.history(sessionId)) ?? null;
    const persistence = service(ctx, 'sessionPersistence');
    if (typeof persistence?.open !== 'function') return null;
    let snap;
    try {
      snap = await persistence.stat?.(sessionId);
    } catch {
      snap = undefined;
    }
    if (persistence.stat && snap === undefined) return null;
    if (Number(snap?.sizeBytes) > HISTORY_MAX_BYTES) return null;
    let handle;
    try {
      handle = await persistence.open(sessionId, 'read');
      const count = Number(snap?.eventCount);
      const offset = Number.isSafeInteger(count) && count > HISTORY_TAIL ? count - HISTORY_TAIL : 0;
      let read = await handle.read(offset, HISTORY_TAIL);
      if (offset > 0 && !(read?.events?.length > 0)) read = await handle.read(0);
      // A read in a shape not known here tells nothing (null), rather than an empty log.
      return Array.isArray(read?.events) ? read.events : null;
    } catch {
      return null;
    } finally {
      try {
        await handle?.close?.();
      } catch {
        // Closed with the process.
      }
    }
  }
  /** Sessions whose stored log was read for delivered ids in this process. */
  const historyRead = new Map();
  /** Read the delivered ids of `sessionId`'s stored log once per process (cheap: its tail; nothing without the service). */
  function loadHistory(sessionId) {
    if (!sessionId) return Promise.resolve();
    if (!historyRead.has(sessionId)) {
      historyRead.set(
        sessionId,
        readHistory(sessionId)
          .then((events) => {
            for (const e of events ?? []) if (e?.type === 'user/message') noteDelivered(sessionId, e.data?.id);
          })
          .catch(() => {}),
      );
    }
    return historyRead.get(sessionId);
  }
  const noteDelivered = (sessionId, id) => {
    if (!sessionId || typeof id !== 'string' || !id.startsWith(MESSAGE_PREFIX)) return;
    const set = deliveredIds.get(sessionId) ?? new Set();
    set.add(id);
    // Bounded: ids are only needed while a retry of the same request may come.
    if (set.size > 2000) set.delete(set.values().next().value);
    deliveredIds.set(sessionId, set);
  };
  /** An Agent's pending messages: Harness's `{nextTurn, nextStep}` (or a plain list). */
  const pendingOf = (agent) => {
    const inbox = agent?.inbox;
    if (Array.isArray(inbox)) return inbox;
    return [...(Array.isArray(inbox?.nextTurn) ? inbox.nextTurn : []), ...(Array.isArray(inbox?.nextStep) ? inbox.nextStep : [])];
  };
  const holds = (agent, id) => Boolean(deliveredIds.get(agent?.session?.id)?.has(id)) || pendingOf(agent).some((m) => m?.id === id);

  /**
   * Hand one message to an Agent.
   * - `mode`: 'steer' (the current turn's next step, or a new turn when idle: messages that arrive
   *   while it works are taken together), 'followup' (a turn of its own; 0.7's only way) or 'inject'
   *   (into the conversation without waking it). A Harness without `steer` gets a followup; one
   *   without `inject` gets nothing for an 'inject' (`dropped`): such a note never wakes a turn.
   * - `key`: makes the message id `bots:<key>`; a message with that id already pending or delivered
   *   is not delivered again, so a retried request is harmless.
   * An 'inject' for a conversation in the middle of a turn is held until it is idle (`held`, see
   * `holdNote`).
   * @returns {{message: object, mode: string, skipped: boolean, dropped?: true, held?: true}}
   */
  async function sendTo(agent, { content: blocks, source, mode = 'followup', key }) {
    // Providers that take a message as one string join its blocks with nothing in between:
    // a header block ends its line itself, so the text under it starts on a new one.
    // A `@handle` naming a bot reads as its name in a conversation (issue #126).
    const named = blocks.map((b) => (b?.type === 'text' && typeof b.text === 'string' ? { ...b, text: nameMentions(b.text, store.list()) } : b));
    const content = named.map((b, i) => (i < named.length - 1 && b?.type === 'text' && !b.text.endsWith('\n') ? { ...b, text: `${b.text}\n` } : b));
    const message = key ? freezeMessage({ id: `${MESSAGE_PREFIX}${key}`, role: 'user', content, source }) : createUserMessage({ content, source });
    // A note that must not wake anyone is dropped where Harness cannot inject: it is "good to know", never worth a turn.
    if (mode === 'inject' && typeof agent.inject !== 'function') return { message, mode, skipped: true, dropped: true };
    if (key) await loadHistory(agent.session?.id);
    if (key && holds(agent, message.id)) return { message, mode, skipped: true };
    const how = mode === 'inject' ? 'inject' : mode !== 'followup' && typeof agent.steer === 'function' ? 'steer' : 'followup';
    if (how === 'inject' && agent.status === 'running') {
      holdNote(agent, message);
      if (key) noteDelivered(agent.session?.id, message.id);
      return { message, mode: how, skipped: false, held: true };
    }
    agent[how](message);
    if (key) noteDelivered(agent.session?.id, message.id);
    await flush(agent);
    return { message, mode: how, skipped: false };
  }
  /**
   * Notes ("[Shown]", "[follow_up]", "[Closed]") for conversations that were working when they came,
   * by Session: `{agent, messages}`. Injected into a running turn, a note is the newest input of its
   * next step, and the model answers it, to the person ("[已展示]: nothing for me to do…", 0.10.1).
   * They need no answer, so they wait for the turn's end and go in then, waking nothing. In memory
   * only: a note lost with the process was only good to know.
   */
  const heldNotes = new Map();
  function holdNote(agent, message) {
    const sid = agent.session?.id;
    if (!sid) return;
    const held = heldNotes.get(sid) ?? { agent, messages: [] };
    held.agent = agent;
    held.messages.push(message);
    heldNotes.set(sid, held);
  }
  /** The conversation `sessionId` went idle: its held notes go in now, in the order they came. */
  function releaseNotes(sessionId, agent) {
    const held = heldNotes.get(sessionId);
    if (!held) return;
    heldNotes.delete(sessionId);
    const to = agent ?? held.agent;
    for (const m of held.messages) {
      try {
        to.inject(m);
      } catch (error) {
        ctx.logger?.info?.(`bots: a held note did not reach ${sessionId}: ${error?.message ?? error}`);
      }
    }
    void flush(to);
  }
  /** How a bot's home takes new input: a router steers (backlog is handled together), every other home as in 0.7. */
  const homeMode = (bot) => (isRouter(store.get(bot.id) ?? bot) ? 'steer' : 'followup');

  /**
   * A DM from `sender` (a bot, or null for the user) to `target`'s home: 0.7's bot-to-bot message,
   * and (0.10.1) a teammate's message to the router dispatcher. One sent from a task names it, so the
   * answer goes to that task. Its id (`bots:dm:…`) keeps it a message, not a report on the sender's task.
   */
  async function deliver(sender, target, text, senderSessionId, refs = [], files = []) {
    const body = String(text ?? '').trim();
    if (body === '' && !refs.length && !files.length) throw new Error('text must not be empty');
    if (sender && sender.id === target.id) throw new Error('a bot cannot message itself');
    if (sender && !admitPair(sender.id, target.id)) throw pairRefusal(sender, target);
    // A teammate's message may answer this bot's own question: only a long quiet starts a new topic here.
    await autoTopic(store.get(target.id) ?? target, sender ? 'dm' : 'user');
    const agent = await agentOf(store.get(target.id) ?? target);
    const fromTask = sender ? ticketOf(senderSessionId) : undefined;
    await sendTo(agent, {
      content: [
        { type: 'text', text: dmHeader(sender, fromTask) },
        { type: 'text', text: dmBody(body || wordless(refs), sender, fromTask) },
        ...fileBlocks(files),
        ...imageBlocks(refs),
      ],
      source: senderSessionId ? { kind: 'agent-message', form: 'relay', senderSessionId } : { kind: 'user' },
      mode: homeMode(target),
      key: `dm:${randomUUID()}`,
    });
    store.log({ from: sender ? sender.id : 'user', to: target.id, text: body, kind: 'dm', ...imageIdsOf(refs), ...filesOf(files) });
    return agent.session.id;
  }

  // --- the panel chat (Bots 0.9; threads 0.10) ------------------------------------------
  /** A new id for a message typed in the panel: `p` and 8 letters or digits, short enough for a model to copy. */
  const newPanelId = () => {
    for (;;) {
      const id = `p${randomUUID().replace(/-/g, '').slice(0, 8)}`;
      if (!store.message(id)) return id;
    }
  };
  /** Whether a timeline message belongs to `botId`'s panel chat (lib/store.mjs `messages`). */
  const inChat = (m, botId) => Boolean(m) && (m.chat ? m.chat === botId : m.from === botId || m.to === botId);
  /**
   * The key of the panel topic `root` from its first message: its `thread` when that is the topic's
   * key, else `panelThread` (a chat app's message, whose `thread` stays its chat Thread), else ''.
   */
  const topicKeyOf = (first, root) => {
    if (first?.thread && panelTopicOf(first.thread) === root) return first.thread;
    if (first?.panelThread && panelTopicOf(first.panelThread) === root) return first.panelThread;
    return '';
  };
  /** Who wrote a timeline message, as a header names them. */
  const writerOf = (m) => (m.via === 'hook' ? `the hook "${m.who}"` : m.from === 'user' ? 'the user' : store.get(m.from) ? `@${store.get(m.from).handle}` : 'a bot');
  /** A message bots send each other (a DM or a report between two bots), not one said to the person. */
  const betweenBots = (m) => m.from !== 'user' && m.to !== 'user' && (m.kind === 'dm' || m.kind === 'report');
  /**
   * What was said in the threads of `bot`'s panel chat since its main conversation (Session `sid`)
   * last heard, as the note before the person's next message there (Bots 0.10): the panel shows those
   * replies in the chat, quoted. Since the later of the last note and the start of the current topic.
   * Returns `{text, upTo}` (`upTo`: the time of the latest message told; 0 for none).
   */
  function threadNewsFor(bot, sid) {
    const cur = topics.peek(bot.id);
    const since = Math.max(discussions.toldAt(bot.id), cur?.sessionId === sid ? Number(cur.startedAt) || 0 : 0);
    const rows = store
      .messages({ bot: bot.id, limit: 400, roots: false })
      .filter((m) => Number(m.at) > since && !m.via && m.kind !== 'system' && m.kind !== 'topic' && !betweenBots(m) && rootIdOf(m) !== m.id && String(m.text ?? '').trim())
      .slice(-NEWS_MESSAGES);
    if (!rows.length) return { text: '', upTo: 0 };
    const byRoot = new Map();
    for (const m of rows) {
      const r = rootIdOf(m);
      if (!byRoot.has(r)) {
        const root = store.message(r);
        const whose = !root ? '' : root.from === bot.id ? 'your message' : `${writerOf(root)}'s message`;
        byRoot.set(r, { who: whose, text: root?.text ?? '', said: [] });
      }
      byRoot.get(r).said.push({ who: m.from === 'user' ? 'The user' : m.from === bot.id ? 'You' : writerOf(m), text: m.text });
    }
    return { text: threadNewsText({ threads: [...byRoot.values()] }), upTo: Math.max(...rows.map((m) => Number(m.at) || 0)) };
  }
  /** Characters of the message a reply quotes, as the chat shows it. */
  const QUOTE_CHARS = 140;
  /**
   * The message a reply in a thread quotes, as the chat shows it (Bots 0.10): the person's, the one
   * they replied to (the thread's root unless they picked another of it); a bot's, the person's
   * latest message of the thread before it, else the root. Null for a message of the main chat.
   * @param {object} m
   * @param {Map<string, object[]>} replies - per root, the thread's messages in order
   * @param {(id: string) => object | undefined} lookup
   */
  function quoteOf(m, replies, lookup) {
    const rootId = rootIdOf(m);
    if (!rootId || rootId === m.id) return null;
    let target = m.from === 'user' && m.replyTo ? lookup(m.replyTo) : null;
    if (!target && m.from !== 'user') {
      for (const x of replies.get(rootId) ?? []) {
        if (x.id === m.id) break;
        if (x.from === 'user' && x.kind === 'user') target = x;
      }
    }
    target ??= lookup(rootId);
    if (!target) return null;
    const text = clip(saidText(target).replace(/\s+/g, ' ').trim(), QUOTE_CHARS).text;
    return { id: target.id, from: target.from, text, ...(target.who ? { who: target.who } : {}), ...(target.via ? { via: target.via } : {}) };
  }
  /** The tasks a dispatcher's panel message may continue: open, or ended within a day; the latest change first. */
  function openTasksOf(bot) {
    const since = nowMs() - 24 * 3600_000;
    return tickets
      .list({ archived: false })
      .filter((t) => t.requester?.botId === bot.id && !t.requester?.ticketId && (!t.ended || t.ended.at >= since))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  // --- discussions: replies to one message, in a Session of their own (Bots 0.10) ----------
  /** The root of the discussion a timeline message is in; the message itself when it is in the main chat. */
  const rootIdOf = (m) => (m?.topic && m.topic !== m.id ? m.topic : m?.movedTo && m.movedTo !== m.id ? m.movedTo : m?.id ?? '');
  /** The Thread a Session's plain words go to when its turn named none: a discussion's own, else the panel. */
  const homeThreadOf = (sessionId) => discussions.bySession(sessionId)?.key ?? panelThreadKey(sessionId);
  /**
   * The Session of `bot`'s that a timeline message was said in: noted on it, the panel conversation
   * its Thread names, the bot's own task it belongs to, or else the bot's home.
   */
  function sessionOfMessage(m, bot) {
    if (m?.sid) return m.sid;
    const p = parseThreadKey(m?.thread);
    if (p?.kind === 'panel' && p.sessionId) return p.sessionId;
    const t = m?.ticket ? tickets.get(m.ticket) : undefined;
    if (t?.sessionId && t.botId === bot.id) return t.sessionId;
    return bot.sessionId ?? '';
  }
  /**
   * Where `m` sits in a Session of `bot`'s: its anchor (kept since 0.10), else found in that
   * Session's log by time (an older message; a person's counts with the answer its turn gave).
   * Null when it cannot be told.
   */
  async function positionOfMessage(m, bot) {
    const a = discussions.anchorOf(messageRef(m.id));
    if (a && isMine(bot, a.sessionId)) return a;
    const sessionId = sessionOfMessage(m, bot);
    if (!sessionId || !isMine(bot, sessionId)) return null;
    const seq = seqByTime(await readHistory(sessionId).catch(() => null), { at: Number(m.at), fromPerson: m.from === 'user' });
    return seq === undefined ? null : { sessionId, seq };
  }
  /** Whether a Session is `bot`'s: its home (now or an earlier topic), a discussion of it, or its task. */
  function isMine(bot, sessionId) {
    if (!sessionId) return false;
    const owner = botOfSession(sessionId);
    if (owner) return owner.id === bot.id;
    // An earlier topic of the bot's (archived): its conversations are still the bot's.
    return topics.peek(bot.id)?.sessionId === sessionId || topics.history(bot.id).some((x) => x.sessionId === sessionId);
  }
  /** Name a Session for its bot and give it the bot's model (a fork starts with Harness's default). */
  function decorate(agent, bot, title) {
    try {
      service(ctx, 'sessionTitle')?.rename?.(agent.session, title || bot.name);
    } catch {
      // A title is cosmetic.
    }
    const fresh = store.get(bot.id) ?? bot;
    if (fresh.model) {
      try {
        agent.model?.select?.(selectionOf(fresh.model));
      } catch {
        // The default model stays.
      }
    }
  }
  /** A discussion's Session again: taken out of the archive when it was put there. Null when it cannot come back. */
  async function reopenDiscussion(d) {
    const controller = service(ctx, 'sessionController');
    const reg = service(ctx, 'workspaceRegistry');
    if (d.archivedAt || (reg?.archivedSessionIds ?? []).includes(d.sessionId)) {
      try {
        await reg?.unarchiveSession?.(d.sessionId);
      } catch {
        return null;
      }
      if ((reg?.archivedSessionIds ?? []).includes(d.sessionId)) return null;
      discussions.patch(d.key, { archivedAt: null });
    }
    const found = await controller.resolveAgent(d.sessionId).catch((error) => ({ error }));
    if (!found || 'error' in found) return null;
    reconcile(found.agent);
    return found.agent;
  }
  const opening = new Map();
  /**
   * The discussion `key` is talked over in, opened the first time: `bot`'s conversation forked at
   * `point` (`{sessionId, seq?}`; no seq: its latest finished turn). One that cannot come back from
   * the archive continues from its own last turn. Returns `{discussion, agent}`.
   */
  function discussionFor(bot, key, { point, rootId, title }) {
    if (opening.has(key)) return opening.get(key);
    const job = (async () => {
      const controller = service(ctx, 'sessionController');
      if (!controller) throw new Error('threads need the Web profile (no session controller here)');
      const known = discussions.get(key);
      if (known && known.botId === bot.id) {
        const agent = await reopenDiscussion(known);
        if (agent) return { discussion: discussions.get(key), agent };
      }
      if (typeof controller.fork !== 'function') throw new Error('this DeepSeek Harness cannot fork a conversation; update it to reply in a thread');
      const from = known?.botId === bot.id ? { sessionId: known.sessionId } : point;
      if (!from?.sessionId) throw new Error('the conversation that message was said in is gone; send it as a new message instead');
      let forked;
      // Forked at the replied message: the thread sees nothing said after it. Otherwise (the place is not
      // known, or cannot be forked) at the latest turn, and the note says the conversation may go on past it.
      let exact = from.seq !== undefined;
      try {
        forked = await controller.fork({ sessionId: from.sessionId, ...(from.seq !== undefined ? { atSeq: from.seq } : {}) });
      } catch (error) {
        if (from.seq === undefined) throw error;
        ctx.logger?.warn?.(`bots: forking at event ${from.seq} of ${from.sessionId}: ${error?.message ?? error}; forking at its latest turn`);
        forked = await controller.fork({ sessionId: from.sessionId });
        exact = false;
      }
      const d = discussions.add({ key, botId: bot.id, sessionId: forked.sessionId, rootId, source: from, title });
      if (known?.noted) discussions.patch(key, { noted: true });
      if (!known && !exact) discussions.patch(key, { exact: false });
      const found = await controller.resolveAgent(d.sessionId);
      if ('error' in found) throw found.error;
      reconcile(found.agent);
      decorate(found.agent, bot, title ? `${bot.name} · ${title}` : bot.name);
      return { discussion: discussions.get(key), agent: found.agent };
    })().finally(() => opening.delete(key));
    opening.set(key, job);
    return job;
  }
  /** One line of a message, for a discussion's title. */
  const titleOf = (text) => clip(String(text ?? '').replace(/\s+/g, ' ').trim(), 40).text;
  /** A timeline message as the panel reads it: `pending` while no model has taken it yet; internal fields left out. */
  // --- images (Bots 0.17) ------------------------------------------------------------------------
  const attachmentStore = () => service(ctx, 'attachments');
  /**
   * One image the person attached in the panel, stored by Harness's attachment store (which checks
   * the bytes against the type, normalizes the image and keeps it): its reference. Base64 bytes.
   */
  async function admitImage({ mediaType, data, name } = {}) {
    const att = attachmentStore();
    if (typeof att?.admitPromptContent !== 'function') throw new Error('sending images needs a Harness with attachments (the Web profile)');
    const type = String(mediaType ?? '').toLowerCase();
    if (!IMAGE_TYPES.includes(type)) throw new Error('send a PNG, JPEG, WebP or GIF image');
    const b64 = String(data ?? '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
    if (!b64) throw new Error('the image is empty');
    const label = String(name ?? '').split(/[\\/]/).pop().trim().slice(0, 200);
    const [part] = await att.admitPromptContent([{ type: 'image', mediaType: type, data: b64, ...(label ? { name: label } : {}) }]);
    const [ref] = images.remember([part?.attachment]);
    if (!ref) throw new Error('the image was not stored');
    return ref;
  }
  /** The references of the images (attachment ids) a message names; an unknown one is refused by its id. */
  function imageRefs(ids) {
    const list = idList(ids);
    if (list.length > MAX_MESSAGE_IMAGES) throw new Error(`a message carries at most ${MAX_MESSAGE_IMAGES} images`);
    return list.map((id) => {
      const ref = images.get(id);
      if (!ref) throw new Error(`no image ${id}: name an image of a message you were sent, by the id after it`);
      return ref;
    });
  }
  /**
   * The images a chat app's message brought (bytes its connector read), stored like the panel's: their
   * references. One the attachment store refuses is left out; the message keeps its `[image]`.
   */
  async function chatImageRefs(list) {
    const refs = [];
    for (const img of (Array.isArray(list) ? list : []).slice(0, MAX_MESSAGE_IMAGES)) {
      try {
        refs.push(await admitImage({ mediaType: img.mediaType, data: Buffer.from(img.data).toString('base64'), ...(img.name ? { name: img.name } : {}) }));
      } catch (error) {
        ctx.logger?.warn?.(`bots: an image of a chat message was not kept: ${error?.message ?? error}`);
      }
    }
    return refs;
  }
  /**
   * The files a chat app's message brought (Bots 0.25.5: a spreadsheet, a PDF its connector read),
   * saved in the shared workspace's `chat-files/<date>/` under their own names (`name (2).xlsx` beside
   * one of that name; never over a file), readable by the owner only: their references, which the bot
   * reads with its own tools as it does a file a panel message references. One that cannot be saved
   * is left out; the message keeps its `[file: name]`.
   */
  function chatFileRefs(list) {
    const refs = [];
    const d = new Date(nowMs());
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const folder = join(workdir, CHAT_FILES_DIR, day);
    for (const f of (Array.isArray(list) ? list : []).slice(0, MAX_MESSAGE_FILES)) {
      try {
        if (!(f?.data instanceof Uint8Array) || !f.data.length) continue;
        mkdirSync(folder, { recursive: true });
        const clean = String(f.name ?? '').split(/[\\/]/).pop().replace(/[\0-\x1f]+/g, ' ').replace(/^\.+/, '').trim() || 'file';
        const dot = clean.lastIndexOf('.');
        // A long name is cut in its stem, so the extension (what opens it) stays.
        const [stem, ext] = dot > 0 && clean.length - dot <= 12 ? [clean.slice(0, dot).slice(0, 140), clean.slice(dot)] : [clean.slice(0, 150), ''];
        const whole = `${stem}${ext}`;
        for (let n = 1; ; n += 1) {
          const name = n === 1 ? whole : `${stem} (${n})${ext}`;
          try {
            writeFileSync(join(folder, name), f.data, { flag: 'wx', mode: 0o600 });
            refs.push(resolveFile(workdir, join(CHAT_FILES_DIR, day, name)));
            break;
          } catch (error) {
            if (error?.code !== 'EEXIST' || n >= 100) throw error;
          }
        }
      } catch (error) {
        ctx.logger?.warn?.(`bots: a file of a chat message was not saved: ${error?.message ?? error}`);
      }
    }
    return refs;
  }
  /** A chat message's saved files by its delivery key, until its turn logs it (that message shows them, and the turn's work carries them). */
  const chatFileDeliveries = new Map();
  /** A message's images as content blocks: each image, then a line with their ids (a bot names them to pass them on). */
  const imageBlocks = (refs) => (refs?.length ? [...refs.map((ref) => ({ type: 'image', attachment: ref })), { type: 'text', text: imageNoteText(refs) }] : []);
  /** The images a task's assignment carries, as content blocks (those whose reference is still known). */
  const ticketImageBlocks = (t) => imageBlocks(idList(t?.images).map((id) => images.get(id)).filter(Boolean));
  /** What a logged message or a task keeps of its images: their ids. */
  const imageIdsOf = (refs) => (refs?.length ? { images: refs.map((r) => r.attachmentId) } : {});
  /** The images of a logged message or a task, as the panel shows them (those whose reference is still known). */
  const imageViews = (ids) => idList(ids).map((id) => images.get(id)).filter(Boolean).map((ref) => imageView(ref, R));
  // --- files a message references ----------------------------------------------------------------
  /** A message's file references as a content block: one line that names them by their full paths. */
  const fileBlocks = (files) => (files?.length ? [{ type: 'text', text: fileNoteText(files) }] : []);
  /** What a logged message keeps of the files it references (`{path, name}` each). */
  const filesOf = (files) => (files?.length ? { files } : {});
  /** What stands for the words of a message that has none: it carries images, or only file references. */
  const wordless = (refs) => (refs?.length ? '(images)' : '(files)');

  function messageView(m) {
    const { sid, images: imgs, delivered: _delivered, delivery: rawDelivery, reportAt, options: rawOptions, multiSelect: rawMulti, ...plain } = m;
    const shown = Array.isArray(imgs) && imgs.length ? imageViews(imgs) : [];
    const pictured = shown.length ? { ...plain, images: shown } : plain;
    // The files a bot handed over with it (Bots 0.22): one no longer there says so.
    const handed = deliveredRefs(m.delivered);
    const base = handed.length ? { ...pictured, delivered: handed.map((f) => deliveredView(f)) } : pictured;
    // A card started from the board (Bots 0.12): the chat links it, by its reference on the board.
    const n = m.need ? needs.get(m.need) : undefined;
    const withCard = n ? { ...base, card: { id: n.id, title: n.title, ...(cardRefOf(n) ? { ref: cardRefOf(n) } : {}) } } : base;
    // The request its task serves (a sub-task's is its parent's), for the chat to open beside the task (#81).
    const { need: request } = cardOfTicketView(tickets.get(m.ticket));
    // Final delivery message for a request's current unviewed completion round: only when exact need & round still await review.
    let withReview = request ? { ...withCard, request } : withCard;
    if (m.kind === 'reply' && m.to === 'user' && rawDelivery && typeof rawDelivery === 'object' && typeof rawDelivery.need === 'string' && Number.isSafeInteger(rawDelivery.completion) && rawDelivery.completion > 0) {
      const dn = needs.get(rawDelivery.need);
      if (dn && dn.id === rawDelivery.need && dn.completion === rawDelivery.completion && awaitingReview(dn, needStatusOf(dn).status)) {
        const ref = cardRefOf(dn);
        withReview = { ...withReview, review: { need: dn.id, completion: dn.completion, title: dn.title, ...(ref ? { ref } : {}) } };
      }
    }
    // Optional structured quick-reply choices on a `question` message; older messages without them stay unchanged.
    let rest = withReview;
    if (m.status === 'question') {
      const options = normalizeReportOptions(rawOptions);
      if (options.length) {
        const t = m.ticket ? tickets.get(m.ticket) : undefined;
        const last = t?.reports?.at(-1);
        const answered = Boolean(
          m.ticket &&
            (!t ||
              t.ended ||
              t.archivedAt ||
              stageOf(t) !== 'question' ||
              last?.status !== 'question' ||
              (Number.isFinite(reportAt) && last.at !== reportAt)),
        );
        rest = { ...rest, options, ...(rawMulti === true ? { multiSelect: true } : {}), ...(answered ? { answered: true } : {}) };
      }
    }
    if (m.from !== 'user' || m.kind !== 'user' || !/^p[a-z0-9]{8}$/.test(m.id)) return rest;
    const waiting = (sessionId, msgId) => pendingOf(agents()?.get?.(sessionId)).some((x) => x?.id === `${MESSAGE_PREFIX}${msgId}`);
    let pending = false;
    if (m.ticket && !sid) {
      const t = tickets.get(m.ticket);
      const key = `panel:${m.id}:${m.ticket}`;
      // Queued (its assignment carries the message), waiting for a worker slot, or not taken yet.
      pending = Boolean(t) && !t.ended && (!t.startedAt || parkedOf(t).some((x) => x.key === key) || (Boolean(t.sessionId) && waiting(t.sessionId, key)));
    } else if (sid) pending = waiting(sid, `panel:${m.id}`);
    return pending ? { ...rest, pending: true } : rest;
  }

  /** Delivery id of a GitHub issue's message → the card it was filed as (Bots 0.14), until its turn takes it. */
  const issueDeliveries = new Map();
  /**
   * A new GitHub issue with the channel's label, filed on the board as a card (Bots 0.14): its title,
   * body and link, under the project of its repository, in To do until the bot takes the message
   * (then it is under way). An issue already on the board files nothing. Returns the need id, or null.
   */
  function fileIssue(owner, issue, { threadKey, who, via = 'github' } = {}) {
    const ref = `${issue?.repo}#${issue?.number}`;
    if (!issue?.repo || !issue?.number) return null;
    if (needs.list().some((n) => n.links?.some((l) => l.ref.toLowerCase() === ref.toLowerCase()))) return null;
    const p = projects.list().find((x) => x.repo && x.repo.toLowerCase() === String(issue.repo).toLowerCase());
    const title = clampNeedTitle(issue.title) || ref;
    const text = [title, String(issue.body ?? '').trim()].filter(Boolean).join('\n\n');
    const n = needs.create({
      title,
      botId: owner?.id ?? '',
      origin: { ...(threadKey ? { threadKey } : {}), via, ...(who ? { who } : {}) },
      asks: [{ at: nowMs(), text: clip(text, 2000).text, via, ...(who ? { who } : {}) }],
      description: String(issue.body ?? '').slice(0, MAX_DESCRIPTION),
      links: [{ kind: 'github', ref, ...(issue.url ? { url: issue.url } : {}) }],
      ...(p ? { projectId: p.id, number: projects.take(p.id) } : {}),
      todo: true,
    });
    return n.id;
  }

  /**
   * The person's message about a card, straight to its one live task (Bots 0.13): from the panel (no
   * `chat`) it is logged in the dispatcher's chat; from a chat app (`chat`: its kind, who and Thread)
   * appendToTicket logs it. The task's later answers show where the person wrote it, and the
   * dispatcher hears of it without waking. Returns `{sessionId, message?}`, or null when the task did
   * not take it (the dispatcher does then).
   * From the task's own page (`page`) it is the person's message to that task: one they stopped opens
   * again, its answers stay where they were shown, the chat logs it in the dispatcher's thread `topic`
   * when the task came from one, and a task that does not take it throws.
   * `from` (`{via: 'hook', who}`): a hook wrote it, not the person (Bots 0.34).
   */
  async function cardFollowUp(bot, body, { need, ticket }, { key, topic = '', page = false, chat = null, from = null, messageKey = '', images: refs = [], files = [] } = {}) {
    const id = chat ? '' : newPanelId();
    if (!chat) store.log({ id, from: 'user', to: ticket.botId, chat: bot.id, kind: 'user', text: body, thread: key, ...(from ?? {}), ...(topic ? { topic } : {}), ticket: ticket.id, need: need.id, ...imageIdsOf(refs), ...filesOf(files) });
    let next;
    try {
      next = await appendToTicket(tickets.get(ticket.id) ?? ticket, body, {
        ...(from ? { from } : { human: true }),
        // A page send records its words as supplements on the task, not on the card's asks.
        addAsk: !page,
        images: refs,
        files,
        ...(page ? { force: true } : {}),
        ...(chat ? { chat, header: chat.header, ...(chat.context ? { context: chat.context } : {}) } : { logged: true }),
        key: chat ? (messageKey ? `${messageKey}:${ticket.id}` : '') : `panel:${id}:${ticket.id}`,
      });
    } catch (error) {
      if (id) store.patchMessage(id, { hidden: true });
      if (page) throw error;
      ctx.logger?.warn?.(`bots: a message about card ${cardRefOf(need) || need.id} did not reach task ${ticket.id} (${error?.message ?? error}); @${bot.handle} takes it`);
      return null;
    }
    // Its answers come back where the person talks about it now.
    if (!page && reportsGoDirect(next) && key && (next.showIn ?? next.origin?.threadKey) !== key) {
      tickets.subscribe(next.id, key);
      next = tickets.patch(next.id, { showIn: key }) ?? next;
    }
    try {
      const agent = await agentOf(bot);
      const text = followUpNoticeText({ tickets: [next], thread: key, who: chat?.who ?? (from ? hookPhrase(from.who) : 'The user'), text: body }, cardCtx());
      await sendTo(agent, { content: [{ type: 'text', text }], source: { kind: 'agent-message', form: 'relay' }, mode: 'inject', key: `followup:${messageKey || id || randomUUID()}` });
    } catch (error) {
      ctx.logger?.warn?.(`bots: the follow-up notice for @${bot.handle}: ${error?.message ?? error}`);
    }
    return { sessionId: next.sessionId ?? bot.sessionId, ...(id ? { message: messageView(store.message(id)) } : {}) };
  }

  /**
   * The person writes on a task's page. A task that counts toward a card takes it as a follow-up on the
   * card from that page: the dispatcher's chat keeps it (in the dispatcher's thread the task came from,
   * else its main chat), naming the task, and the dispatcher hears of it without waking. Any other task
   * just takes it. Returns the task.
   */
  async function taskPageSend(t, text, { images: refs = [], files = [] } = {}) {
    const need = needOfTicket(t);
    const front = need ? store.primary() : undefined;
    if (!front || front.id === t.botId) {
      const next = await appendToTicket(t, text, { human: true, force: true, addAsk: false, images: refs, files });
      return recordSupplement(next, text);
    }
    const body = String(text ?? '').trim();
    if (body === '' && !refs.length && !files.length) throw new Error('text must not be empty');
    const shown = topicFieldsOf(t);
    const topic = shown.chat === front.id ? shown.topic : '';
    const key = topic ? shown.thread : panelThreadKey((await agentOf(front)).session.id);
    await cardFollowUp(front, body, { need, ticket: t }, { key, topic, page: true, images: refs, files });
    return recordSupplement(tickets.get(t.id) ?? t, text);
  }

  /**
   * Keep the words the person wrote in a task page's input box on the task itself, below "what was
   * asked" (Bots 0.27): besides reaching the bot, they are archived in order with the time. Only a
   * task page's own box does this — a chat follow-up keeps its own timeline — so the archive stays
   * apart from "your message" (the words the task was originally opened from).
   */
  function recordSupplement(t, text) {
    const said = String(text ?? '').trim();
    if (!said) return t;
    // The person's own words count as theirs: the requester's earlier goes at this trouble start over (#68).
    tickets.touch(t.id, { human: true });
    return tickets.addSupplement(t.id, { text: said }) ?? t;
  }

  /**
   * The person writes on a card's page, as if they wrote `OPC-12 …` to the dispatcher: straight to the
   * card's one live task, else to the dispatcher, which reads which card it is about. A card in To do
   * takes nothing (it starts first). Their words join the card either way. Returns `{sessionId,
   * message?}` with the task it went to (`ticket`) or the dispatcher (`bot`). `from`: the hook that filed
   * the card adds to it (Bots 0.34), the same way and marked as its words.
   */
  async function cardPageSend(n, text, { images: refs = [], files = [], from = null } = {}) {
    const body = String(text ?? '').trim();
    if (body === '' && !refs.length && !files.length) throw new Error('text must not be empty');
    if (needStatusOf(n).status === 'todo') throw new Error('this card is in To do: start it first, or change its description');
    const front = store.primary();
    if (!front) throw new Error('hire a bot first: a card needs someone to work on it');
    const live = needTasks(n).filter(isLiveSubscriber);
    if (live.length === 1 && live[0].botId !== front.id) {
      const went = await cardFollowUp(front, body, { need: n, ticket: live[0] }, { key: panelThreadKey((await agentOf(front)).session.id), from, images: refs, files });
      if (went) return { ...went, ticket: live[0].id };
    }
    const sent = await userSend(front, body, { about: n, from, images: refs, files });
    if (sent.message) needs.addAsks(n.id, [{ id: sent.message.id, at: nowMs(), text: body, ...(from ?? {}) }]);
    return { ...sent, bot: front.id };
  }

  /**
   * What the dispatcher reads above a message the person wrote on a card's page (or its hook sent, `from`):
   * which card it is, how far it got, and its open tasks.
   */
  function cardPageText(n, from) {
    const ref = cardRefOf(n);
    const open = needTasks(n).filter((t) => !t.ended).slice(0, 4).map((t) => `${t.id} (${handleOf(t.botId)}, ${stageOf(t)})`);
    const wrote = from ? `${capital(hookPhrase(from.who))} added this to need` : 'The user wrote this on the board, on the page of need';
    return `[Card${ref ? ` ${ref}` : ''}] ${wrote} ${needPhrase(n)}${open.length ? `; open tasks ${open.join(', ')}` : ''}. It is about that card: work for it counts toward it (pass need ${n.id}).${from ? ` ${HOOK_NOTE}` : ''}`;
  }

  /**
   * Everything said about a card, oldest first: the person's words (`ask`), each task handed out for it
   * (`task`) and every report of those tasks (`report`), the last `limit`.
   */
  function needHistory(n, limit = 300) {
    const order = { ask: 0, task: 1, report: 2 };
    const items = [
      ...n.asks.map((a) => ({ kind: 'ask', at: a.at, text: a.text, ...(a.via ? { via: a.via } : {}), ...(a.who ? { who: a.who } : {}) })),
      ...needTasks(n).flatMap((t) => [
        { kind: 'task', at: t.createdAt, ticket: t.id, botId: t.botId, title: t.title, stage: stageOf(t) },
        ...t.reports.map((r) => ({
          kind: 'report',
          at: r.at,
          ticket: t.id,
          botId: t.botId,
          status: r.status,
          text: clip(String(r.text ?? ''), 4000).text,
          ...(r.files?.length ? { files: r.files.map((f) => deliveredView(f)) } : {}),
          ...(r.options?.length ? { options: r.options, ...(r.multiSelect ? { multiSelect: true } : {}) } : {}),
        })),
      ]),
    ];
    return items.sort((a, b) => a.at - b.at || order[a.kind] - order[b.kind]).slice(-limit);
  }

  /** The hook that filed a card (Bots 0.34), as messages and tasks name their source; null for any other card. */
  const hookOf = (n) => (n?.origin?.via === 'hook' ? { via: 'hook', who: n.origin.who } : null);
  const capital = (text) => `${text[0].toUpperCase()}${text.slice(1)}`;

  /**
   * What the dispatcher reads above a card started from the board (Bots 0.12): which need it is,
   * its project, and that its work counts toward it. `router`: the dispatcher hands the work out;
   * else it does the work itself (a lone dispatcher), in the project's folder when there is one.
   */
  function cardHeaderText(n, router, after = []) {
    const ref = cardRefOf(n);
    const p = projectOfNeed(n);
    const where = p ? ` in project ${p.key} (${p.name})` : '';
    // A card that waited for others starts by itself once they are done (Bots 0.13).
    // A GitHub issue is filed on the board by the plugin (Bots 0.14): who opened it, and where answers go.
    const issue = n.origin?.via === 'github' ? n.links?.find((l) => l.kind === 'github') : undefined;
    const hook = hookOf(n);
    const filed = issue ? `${n.origin?.who ? `@${n.origin.who}` : 'Someone'} asked for this in GitHub issue ${issue.ref}; it is on the board` : `${hook ? capital(hookPhrase(hook.who)) : 'The user'} filed this on the board`;
    const head = after.length
      ? `[Card${ref ? ` ${ref}` : ''}] ${filed} as need ${n.id} ("${n.title}")${where}, to start once other cards were done; it starts now.`
      : `[Card${ref ? ` ${ref}` : ''}] ${filed} as need ${n.id} ("${n.title}")${where}${issue ? '. Answers in this thread are comments on the issue, which everyone who can see the repository reads; Bots posts them, so do not comment there with another tool' : hook ? '; it is yours now' : ' and handed it to you'}.`;
    const how = router
      ? `${head} The tasks you open for it count toward it (pass need ${n.id}${p ? `; they work in the project's folder` : ''}). When you answer it yourself without handing anything out, mark it done with bot_need (action done).`
      : `${head}${p?.dir ? ` The project's folder is ${p.dir}.` : ''} When it is done, mark it done with bot_need (need ${n.id}, action done).`;
    return [how, hook ? HOOK_NOTE : '', after.length ? afterText(after) : ''].filter(Boolean).join('\n');
  }

  /** The text a card is handed out with: its title, its description below, and the issue it lives in. */
  const cardText = (n) => {
    const issue = n.links?.find((l) => l.kind === 'github');
    return [n.title, n.description ?? '', issue ? `Issue: ${issue.url || issue.ref}` : ''].filter(Boolean).join('\n\n');
  };

  /**
   * Hand a card to one bot from the board (Bots 0.12): a task for it, opened on the dispatcher's
   * behalf as if it had handed it out, so it lives where the dispatcher's tasks do: the card shows
   * in the dispatcher's chat as the person's message, the task's answers show there too (a reply
   * to the card's message goes to the task), and the dispatcher hears of it without waking.
   */
  async function openCardTicket(n, bot, after = [], { images: refs = [], files = [] } = {}) {
    const front = store.primary();
    if (!front || !isRouter(front)) throw new Error('only a dispatcher with teammates hands a card to one of them');
    if (bot.id === front.id) throw new Error('the dispatcher takes no tasks: hand the card to it without naming a bot');
    if (!service(ctx, 'sessionController')) throw new Error('tasks need the Web profile (no session controller here)');
    const agent = await agentOf(front);
    const sid = agent.session.id;
    const key = panelThreadKey(sid);
    const body = cardText(n);
    const hook = hookOf(n);
    // What the cards it waited for delivered (Bots 0.13).
    const text = after.length ? `${body}\n\n${afterText(after)}` : body;
    const t = tickets.create({
      title: n.title,
      text,
      botId: bot.id,
      requester: { kind: 'session', sessionId: sid, botId: front.id },
      origin: { threadKey: key, ...(hook ?? { who: 'the user' }) },
      threads: [threadRecordOf({ threadKey: key, kind: 'panel' })],
      projectId: n.projectId ?? '',
      board: true,
      // What the card was filed with: its assignment carries them.
      images: refs.map((r) => r.attachmentId),
      files,
    });
    needs.addTicket(n.id, t.id, []);
    // No `sid`: it went to no conversation of the dispatcher's; it shows as queued until the task starts.
    store.log({ id: newPanelId(), from: 'user', to: bot.id, chat: front.id, kind: 'user', text: body, thread: key, ...(hook ?? {}), ticket: t.id, need: n.id, ...imageIdsOf(refs), ...filesOf(files) });
    const ref = cardRefOf(n);
    const card = `card ${ref ? `${ref} ` : ''}"${n.title}" (need ${n.id})`;
    const went = hook ? `${capital(card)}, filed by ${hookPhrase(hook.who)}, went to @${bot.handle} directly: task ${t.id}. @${bot.handle} answers the user in your chat` : `The user handed ${card} to @${bot.handle} themselves: task ${t.id}. @${bot.handle} answers them in your chat`;
    void notifyRequester(t, `[Board] ${went}; this needs no reply.`, { mode: 'inject', key: `board:${t.id}` });
    quietFailures.add(t.id);
    try {
      await pump();
    } finally {
      quietFailures.delete(t.id);
    }
    return tickets.get(t.id) ?? t;
  }

  /**
   * Start a card (Bots 0.12): to one bot (`assignee`, not the dispatcher) as a task of its own, or to
   * the dispatcher, which reads it as the person's message in its chat and hands it out. A task that
   * fails to start shows on the card (its error, and Retry on the task); a card that reached nobody
   * goes back to To do, and the error is thrown.
   */
  async function startCard(n, assignee = '', { after = [] } = {}) {
    const front = store.primary();
    if (!front) throw new Error('hire a bot first: a card needs someone to work on it');
    const bot = assignee ? resolve(assignee) : null;
    const cur = needs.get(n.id);
    // What it was filed with goes along; a file gone since keeps it where it is, and says which.
    const attached = cardAttachments(cur);
    const before = { todo: cur.todo, closed: cur.closed, snapshot: cur.snapshot, botId: cur.botId, archivedAt: cur.archivedAt };
    const had = cur.tickets.length;
    // The dispatcher of now keeps it (it lists the needs it named), even when the card was filed under another.
    needs.start(n.id, { botId: front.id });
    try {
      if (bot && bot.id !== front.id) await openCardTicket(needs.get(n.id), bot, after, attached);
      else await userSend(front, cardText(n), { card: needs.get(n.id), cardAfter: after, ...attached });
    } catch (error) {
      // Not handed out: as the person left it (in To do, or dropped).
      if ((needs.get(n.id)?.tickets.length ?? 0) === had) needs.restore(n.id, before);
      throw error;
    }
    return needs.get(n.id);
  }

  /**
   * The images and file references a card goes out with (`{images, files}`, as `userSend` takes them):
   * the images whose reference is still known, and every file, looked up again. A file that was moved or
   * deleted since the card was filed is refused, by its name.
   */
  function cardAttachments(n) {
    const refs = idList(n?.images).map((id) => images.get(id)).filter(Boolean);
    const files = fileRefs(n?.files);
    const gone = files.filter((f) => {
      try {
        resolveFile(workdir, f.path);
        return false;
      } catch {
        return true;
      }
    });
    if (gone.length) {
      const one = gone.length === 1;
      throw new Error(`${one ? 'a file' : `${gone.length} files`} of this card ${one ? 'was' : 'were'} moved or deleted (${gone.map((f) => f.name).join(', ')}): put ${one ? 'it' : 'them'} back, or remove ${one ? 'it' : 'them'} from the card`);
    }
    return { images: refs, files };
  }
  /**
   * The files a card is saved with (`paths`, as `needs/<ref>/save` takes them): one it has already stays as
   * it is, so a file moved since can still be taken off; a new one is checked as a message's is, in the
   * folder of project `p` (the dispatcher's without one).
   */
  function savedCardFiles(n, paths, p) {
    const own = new Map(fileRefs(n?.files).map((f) => [f.path, f]));
    const list = [...new Set((Array.isArray(paths) ? paths : paths === undefined || paths === null || paths === '' ? [] : [paths]).map((r) => (typeof r === 'string' ? r.trim() : r)))];
    if (list.length > MAX_MESSAGE_FILES) throw new Error(`a card carries at most ${MAX_MESSAGE_FILES} file references`);
    return fileRefs(list.map((rel) => own.get(rel) ?? resolveFile(cardFolder(p), rel)));
  }

  /**
   * A card the person filed on the board (Bots 0.12): a need with their title and description, under
   * a project when they chose one, handed out at once (`start`, to `assignee` or the dispatcher) or
   * kept in To do. `images` (attachment ids) and `files` (paths in the card's folder, `cardFolder`, or
   * full ones) go with it, checked as a message's are. `hook` (`{id, name, key}`): a script filed it
   * through that hook, not the person (Bots 0.34). Returns `{need, startError?}`: a card that could
   * not be handed out is kept, in To do.
   */
  async function createCard({ title, description = '', projectId = '', assignee = '', start = true, after = [], images: imageIds = [], files: paths = [], hook = null } = {}) {
    const name = clampNeedTitle(title);
    if (!name) throw new Error('a card needs a title');
    if (String(description ?? '').length > MAX_DESCRIPTION) throw new Error(`a description is at most ${MAX_DESCRIPTION} characters`);
    const p = projectId ? projectByRef(projectId) : undefined;
    const refs = imageRefs(imageIds);
    const files = resolveFiles(cardFolder(p), paths);
    const front = store.primary();
    if (start && !front) throw new Error('hire a bot first: a card needs someone to work on it');
    const at = nowMs();
    const text = [name, String(description ?? '').trim()].filter(Boolean).join('\n\n');
    const n = needs.create({
      title: name,
      botId: front?.id ?? '',
      origin: hook ? { via: 'hook', who: hook.name, hook: hook.id, key: hook.key } : { via: 'board', who: 'the user' },
      asks: [{ at, text: clip(text, 2000).text, ...(hook ? { via: 'hook', who: hook.name } : { via: 'board' }) }],
      description,
      ...(p ? { projectId: p.id, number: projects.take(p.id) } : {}),
      todo: true,
      images: refs.map((r) => r.attachmentId),
      files,
    });
    // One that waits for other cards stays in To do, and starts by itself, with `assignee`, once they are done (Bots 0.13).
    if (Array.isArray(after) ? after.length : String(after ?? '').trim()) {
      try {
        waitCard(n, { after, startWith: assignee });
      } catch (error) {
        return { need: needs.get(n.id), startError: String(error?.message ?? error) };
      }
      return { need: needs.get(n.id) };
    }
    // Put in To do with someone chosen: they take it when it starts, by hand or dragged to In progress (0.27.2).
    if (!start && String(assignee ?? '').trim()) needs.wait(n.id, { after: [], startWith: startWithOf(assignee) });
    if (start) {
      try {
        await startCard(n, assignee);
      } catch (error) {
        return { need: needs.get(n.id), startError: String(error?.message ?? error) };
      }
    }
    return { need: needs.get(n.id) };
  }

  // --- hooks: work from tools and scripts on this computer (Bots 0.34, lib/hooks.mjs) ---------------
  /**
   * A card as the script that filed it reads it: how far it got, and the latest report, whole (a question
   * waiting for the person first; for a card the dispatcher answered itself, that answer). One merged into a
   * card the hook did not file says how far that one got and nothing of what is said there.
   */
  function hookCardView(filed) {
    const n = needs.get(filed.id);
    const s = n ? needStatusOf(n) : { status: 'stopped' };
    const own = n?.origin.hook === filed.origin.hook;
    const latest = own ? latestOf(needTasks(n), s) : undefined;
    const answer = own && !latest ? store.messages({ limit: 1000, roots: false }).filter((m) => m.kind === 'reply' && m.delivery?.need === n.id).at(-1) : undefined;
    // What a tool waiting for approval would run is for the person's eyes only.
    const report = latest
      ? { status: latest.status, at: latest.at, bot: handleOf(latest.botId), ...(latest.approval ? { approval: true } : { text: String(latest.text ?? '').trim() }) }
      : answer
        ? { status: 'done', at: answer.at, bot: handleOf(answer.from), text: String(answer.text ?? '').trim() }
        : undefined;
    const ref = cardRefOf(filed);
    return { id: filed.id, ...(ref ? { ref } : {}), title: filed.title, status: s.status, ...(filed.mergedInto ? { merged: true } : {}), createdAt: filed.createdAt, updatedAt: Math.max(filed.updatedAt, n?.updatedAt ?? 0, latest?.at ?? 0), ...(report ? { report } : {}) };
  }
  const hookRequests = createHookRequests({
    hooks,
    now: nowMs,
    file: async (hook, { title, description, key }) => {
      // Looked up and filed without a pause in between, so an event sent twice at once is one card.
      const before = needs.filedBy(hook.id, { key });
      if (before) return { card: hookCardView(before), duplicate: true };
      const bot = store.get(hook.botId);
      // A bot removed since takes nothing, and no one was chosen in its place: the card waits for the person.
      const start = hook.autoStart && Boolean(store.primary()) && (!hook.botId || Boolean(bot));
      const { need, startError } = await createCard({ title, description, projectId: projects.list().find((p) => p.id === hook.projectId)?.id ?? '', assignee: bot?.id ?? '', start, hook: { id: hook.id, name: hook.name, key } });
      return { card: hookCardView(need), startError };
    },
    card: (hook, id) => {
      const filed = needs.filedBy(hook.id, { id });
      return filed ? hookCardView(filed) : null;
    },
    say: async (hook, id, text) => {
      const filed = needs.filedBy(hook.id, { id });
      if (!filed) return null;
      if (filed.mergedInto) return { refused: 'this card was merged into another one: send a new one' };
      const { status } = needStatusOf(filed);
      // Finished work starts again only when the person says so.
      if (!['todo', 'working', 'waiting'].includes(status)) return { refused: `this card is ${status}: send a new one` };
      if (status === 'todo') {
        // Nobody works on it yet: it goes out with the card once the person starts it.
        const description = [filed.description, `--- Hook · ${hook.name} ---`, text].filter(Boolean).join('\n\n');
        if (description.length > MAX_DESCRIPTION) return { refused: `this card is full (${MAX_DESCRIPTION} characters): send a new one` };
        needs.describe(filed.id, description);
      } else await cardPageSend(filed, text, { from: { via: 'hook', who: hook.name } });
      return hookCardView(needs.filedBy(hook.id, { id }));
    },
  });
  /** The local listener as hooks need it: where it is, and whether that is the port that was set (`moved`: taken, a free one instead). */
  function hookPort() {
    const { port, local } = mobile.view();
    return { on: local.on, running: local.running, port: local.port ?? port, configured: port, ...(local.fallback ? { moved: true } : {}), ...(local.error ? { error: local.error } : {}) };
  }
  /** A hook as the panel lists it: never its token, nor the hash of it. */
  const hookView = (h) => {
    const { hash: _hash, ...shown } = h;
    return { ...shown, state: hookState(h), url: `http://127.0.0.1:${hookPort().port}${R}/hooks/${h.id}` };
  };
  /** Who takes a hook's cards and where they are filed, checked: `botId` '' is the dispatcher. */
  const hookFields = ({ name, bot, project, autoStart }) => ({
    ...(name !== undefined ? { name: String(name) } : {}),
    ...(bot !== undefined ? { botId: startWithOf(bot) } : {}),
    ...(project !== undefined ? { projectId: String(project ?? '').trim() ? projectByRef(project).id : '' } : {}),
    ...(autoStart !== undefined ? { autoStart: autoStart === true } : {}),
  });

  /**
   * Issue #113: the `/` menu of a Bots chat composer. A line the person sends that begins with `/name`
   * naming a Harness command of this bot's conversation runs the command (the command registry's own
   * `execute`) instead of reaching the model — the same thing the native composer's `/` menu does.
   * Returns `{sessionId, message}` with the person's line and the command's result in the chat, or
   * null when the line is no command (a skill line and plain text stay ordinary messages).
   */
  async function runSlash(bot, agent, body) {
    const m = /^\/([a-z0-9][a-z0-9_-]*)(?=\s|$)/.exec(body);
    if (!m) return null;
    const commands = service(ctx, 'commands');
    if (typeof commands?.find !== 'function' || typeof commands?.execute !== 'function') return null;
    let def;
    try {
      def = commands.find(agent, m[1]);
    } catch {
      def = undefined;
    }
    if (!def) return null;
    const sid = agent.session.id;
    const id = newPanelId();
    store.log({ id, from: 'user', to: bot.id, chat: bot.id, kind: 'user', text: body, thread: panelThreadKey(sid), sid });
    let outcome;
    let failed = false;
    try {
      outcome = await commands.execute(agent, body, [], AbortSignal.timeout(120_000));
    } catch (error) {
      failed = true;
      ctx.logger?.warn?.(`bots: the /${m[1]} command failed: ${error?.message ?? error}`);
    }
    // The registry settles a failed handler or a timeout by throwing, and answers undefined for a line it
    // does not admit: only a settled success gets the ✓.
    const result = outcome?.result;
    const said = String(result?.text ?? '').trim();
    const ok = !failed && result?.kind === 'success';
    const text = said || (ok ? `/${m[1]} ✓` : `/${m[1]} failed`);
    const reply = newPanelId();
    store.log({ id: reply, from: bot.id, to: 'user', chat: bot.id, kind: 'reply', text, thread: panelThreadKey(sid), sid });
    return { sessionId: sid, message: messageView(store.message(id)) };
  }

  /**
   * The user writes to a bot from the panel. `/new` (or `/clear`, `/新话题`) first starts a new
   * topic of its conversation; text after it goes there. Every message is logged before it is
   * handed over (the panel shows it at once, `pending` until a model takes it). A message goes
   * to the main chat: the bot's home (a router steers it, with the tasks it may continue in a
   * header; other homes take it as a turn of its own). With `replyTo` it is a reply in the thread
   * of that message (Bots 0.10, `threadSend`). `about`: the card whose page it was written on (the
   * dispatcher reads which card it is; it is no command). A card a hook filed, or what it added to one
   * (`from`), is logged as the hook's (Bots 0.34). Returns `{sessionId, message?}`.
   */
  async function userSend(target, text, { replyTo = '', card = null, cardAfter = [], about = null, from = hookOf(card), images: refs = [], files = [] } = {}) {
    let body = String(text ?? '').trim();
    if (body === '' && !refs.length && !files.length) throw new Error('text must not be empty');
    const ref = String(replyTo ?? '').trim();
    if (ref) return threadSend(store.get(target.id) ?? target, body, ref, refs, files);
    // A card started from the board (Bots 0.12) is a request, never a command.
    const cmd = card || about ? null : TOPIC_COMMAND.exec(body);
    if (cmd) {
      const sessionId = await newTopic(target, 'manual');
      body = body.slice(cmd[0].length).trim();
      if (!body && !refs.length && !files.length) return { sessionId };
    } else await autoTopic(store.get(target.id) ?? target, 'user');
    const bot = store.get(target.id) ?? target;
    const agent = await agentOf(bot);
    const sid = agent.session.id;
    // Issue #113: a `/命令 …` line naming a command of this conversation runs through the command registry,
    // as the native composer's `/` menu does, instead of reaching the model.
    if (!card && !about) {
      const ran = await runSlash(bot, agent, body);
      if (ran) return ran;
    }
    // A message to the dispatcher that starts with a card's reference goes to that card's task (Bots 0.13).
    const lead = !card && !about && isRouterHome(bot, sid) ? leadingCard(body) : null;
    if (lead) {
      const went = await cardFollowUp(bot, body, lead, { key: panelThreadKey(sid), images: refs, files });
      if (went) return went;
    }
    const id = newPanelId();
    store.log({ id, from: 'user', to: bot.id, chat: bot.id, kind: 'user', text: body, thread: panelThreadKey(sid), sid, ...(from ?? {}), ...(card || about ? { need: (card ?? about).id } : {}), ...imageIdsOf(refs), ...filesOf(files) });
    // The panel shows thread replies in the chat: what the person read there since, the main conversation hears first.
    const news = threadNewsFor(bot, sid);
    // The router reads which tasks a message may continue, and the person's open requests (Bots 0.11); a card, what it is (0.12).
    const router = isRouterHome(bot, sid);
    const header = [...(router ? [panelHeaderText({ open: openTasksOf(bot) }, cardCtx()), openNeedsLine(bot), card || from ? '' : cardsNamedLine(body)] : []), card ? cardHeaderText(card, router, cardAfter) : about ? cardPageText(about, from) : ''].filter(Boolean).join('\n');
    try {
      await sendTo(agent, { content: [...[news.text, header, body].filter(Boolean).map((text) => ({ type: 'text', text })), ...fileBlocks(files), ...imageBlocks(refs)], source: { kind: 'user' }, mode: homeMode(bot), key: `panel:${id}` });
    } catch (error) {
      // Not handed over: it leaves the chat (the panel keeps its own copy to send again).
      store.patchMessage(id, { hidden: true });
      throw error;
    }
    if (news.upTo) discussions.markTold(bot.id, news.upTo);
    return { sessionId: sid, message: messageView(store.message(id)) };
  }

  /**
   * A reply in the thread of message `ref` in `bot`'s chat (Bots 0.10). A message in the main chat
   * opens its thread; one in a thread stays in that thread (it is quoted). The thread of a task's
   * message, or one a task follows, goes to the task (as in 0.9); any other is a discussion: the
   * bot's conversation forked at the replied message, so it sees what came before and nothing the
   * main chat said since. Returns `{sessionId, message}`.
   */
  async function threadSend(bot, body, ref, refs = [], files = []) {
    if (TOPIC_COMMAND.test(body)) throw new Error('a thread has no new topic: send /new in the main chat');
    const quoted = store.message(ref);
    if (!quoted || !inChat(quoted, bot.id)) throw new Error('that message is not in this chat');
    const rootId = rootIdOf(quoted);
    const root = rootId === quoted.id ? quoted : store.message(rootId);
    if (!root) throw new Error('the message this thread answers is gone');
    const homeSid = sessionOfMessage(root, bot);
    // The thread keeps the key it was opened with (the home may have a new topic since).
    const said = store.messages({ bot: bot.id, topic: rootId, limit: 50 }).find((m) => m.id !== rootId && panelTopicOf(m.thread) === rootId);
    const key = topicKeyOf(root, rootId) || discussions.byRoot(rootId)?.key || said?.thread || panelThreadKey(homeSid || bot.sessionId || 'panel', rootId);
    const id = newPanelId();
    const aside = quoted.id !== rootId ? quoted : null;
    store.log({ id, from: 'user', to: bot.id, chat: bot.id, kind: 'user', text: body, thread: key, topic: rootId, ...(aside ? { replyTo: aside.id } : {}), ...imageIdsOf(refs), ...filesOf(files) });
    // A task's thread (opened on the task's own message, or a 0.9 topic it follows): the person's words go to the task.
    // In a discussion they go to its bot, who has the tasks it opened there report back into it.
    const talking = discussions.get(key);
    let live = talking ? [] : tickets.subscribers(key).filter(isLiveSubscriber);
    const own = root.ticket ? tickets.get(root.ticket) : undefined;
    if (!live.length && own && isLiveSubscriber(own)) {
      tickets.subscribe(own.id, key, { label: threadLabel({ threadKey: key, threadTitle: root.text }) });
      // Its later reports are shown in this thread.
      tickets.patch(own.id, { showIn: key });
      live = [tickets.get(own.id)];
    }
    if (live.length) {
      try {
        const sessions = await toTopicTasks(bot, live, body, { key, root: rootId, id, quoted, images: refs, files });
        return { sessionId: sessions[0] ?? bot.sessionId, message: messageView(store.message(id)) };
      } catch (error) {
        // No task took it (one ended meanwhile, say): a discussion does.
        ctx.logger?.warn?.(`bots: a reply did not reach its task (${error?.message ?? error}); @${bot.handle} takes it in a thread`);
      }
    }
    let opened;
    try {
      const at = await positionOfMessage(root, bot);
      const point = forkPoint({ root: at, fallback: isMine(bot, homeSid) ? homeSid : bot.sessionId });
      opened = await discussionFor(bot, key, { point, rootId, title: titleOf(root.text) });
    } catch (error) {
      store.patchMessage(id, { hidden: true });
      throw error;
    }
    const { discussion, agent } = opened;
    // The first message of the thread carries the note; claimed now, so a second reply at once does not repeat it.
    const first = !discussions.get(key)?.noted;
    if (first) discussions.patch(key, { noted: true });
    const header = first
      ? discussionNoteText({ who: writerOf(root), text: root.text, exact: discussion.exact !== false, ...(aside ? { quoted: { who: writerOf(aside), text: aside.text } } : {}) })
      : aside
        ? panelHeaderText({ replyTo: { who: writerOf(aside), text: aside.text } })
        : '';
    store.patchMessage(id, { sid: agent.session.id });
    try {
      await sendTo(agent, { content: [...[header, body].filter(Boolean).map((text) => ({ type: 'text', text })), ...fileBlocks(files), ...imageBlocks(refs)], source: { kind: 'user' }, mode: homeMode(bot), key: `panel:${id}` });
    } catch (error) {
      store.patchMessage(id, { hidden: true });
      if (first) discussions.patch(key, { noted: null });
      throw error;
    }
    discussions.patch(key, { lastAt: nowMs() });
    return { sessionId: agent.session.id, message: messageView(store.message(id)) };
  }

  /**
   * A reply in a panel topic whose tasks are live: into each task's Session as the person's
   * message (a done one opens again; it may take the extra slot), and the chat's bot hears of it
   * without waking. Returns the task Sessions; throws when no task took it.
   */
  async function toTopicTasks(bot, list, body, { key, root, id, quoted, images: refs = [], files = [] }) {
    const reached = [];
    let lastError = null;
    const header = quoted && quoted.id !== root ? panelHeaderText({ replyTo: { who: writerOf(quoted), text: quoted.text } }) : '';
    for (const t of list) {
      const cur = tickets.get(t.id) ?? t;
      try {
        reached.push(await appendToTicket(cur, body, { human: true, logged: true, header, key: `panel:${id}:${cur.id}`, images: refs, files }));
      } catch (error) {
        lastError = error;
        ctx.logger?.warn?.(`bots: a panel reply did not reach task ${cur.id}: ${error?.message ?? error}`);
      }
    }
    if (!reached.length) throw lastError ?? new Error('no task took the reply');
    store.patchMessage(id, { ticket: reached[0].id });
    // Whoever asked for the tasks hears of it without waking: the bot's home, or the thread of it that opened them.
    const told = new Set();
    for (const t of reached) {
      try {
        const asked = t.requester?.kind === 'session' && t.requester.botId === bot.id && !t.requester.ticketId ? await requesterAgent(t) : await agentOf(bot);
        if (!asked || told.has(asked.session.id)) continue;
        told.add(asked.session.id);
        const text = followUpNoticeText({ tickets: reached, thread: { key: root, label: threadLabel({ threadKey: key, threadTitle: store.message(root)?.text }) }, who: 'The user', text: body }, cardCtx());
        await sendTo(asked, { content: [{ type: 'text', text }], source: { kind: 'agent-message', form: 'relay' }, mode: 'inject', key: `followup:panel:${id}` });
      } catch (error) {
        ctx.logger?.warn?.(`bots: the follow-up notice for @${bot.handle}: ${error?.message ?? error}`);
      }
    }
    return reached.map((t) => t.sessionId).filter(Boolean);
  }

  /**
   * A thread a tool call names, as a key: a key as is; a panel topic by the id its header shows
   * (`p…`), or by any message in it (one filed under another topic names that one). '' for none.
   */
  function threadRef(ref, sessionId) {
    const r = String(ref ?? '').trim().replace(/^(?:thread|topic)\//, '');
    if (!r || parseThreadKey(r)) return r;
    const hit = channels.current(sessionId).find((o) => o.kind === 'panel' && o.rootId === r);
    if (hit) return hit.threadKey;
    const m = store.message(r);
    if (!m) return r;
    const root = m.movedTo || m.topic || '';
    const first = root ? store.message(root) : undefined;
    return topicKeyOf(first, root) || r;
  }
  /** The panel topics of a turn, and its chat Threads, as a tool error lists them. */
  const turnChoices = (sessionId) =>
    channels
      .current(sessionId)
      .filter((o) => o.kind !== 'panel' || o.rootId)
      .map((o) => (o.kind === 'panel' ? `${o.rootId} (${threadLabel(o)})` : `${o.threadKey} (${threadLabel(o)}${o.tickets?.length ? `; task ${o.tickets.join(', ')}` : ''})`));
  // --- tickets: delegated work in Sessions of their own ---------------------------------
  /** What cards and relays read about the team and the tickets. */
  const cardCtx = () => ({ bots: store.list(), threads: tickets, tickets, stageOf, cardOf: (t) => cardLineOf(t) });
  const handleOf = (botId) => (store.get(botId) ? `@${store.get(botId).handle}` : 'a removed bot');

  /** A ticket as the panel lists it (PLAN-0.8 §6.3 `TicketRow`). */
  function ticketRow(t) {
    const last = t.reports.at(-1);
    const covered = troubleCover(t);
    return {
      id: t.id,
      title: t.title,
      botId: t.botId,
      stage: stageOf(t),
      requester: t.requester?.kind === 'session' && t.requester.botId ? { kind: 'bot', botId: t.requester.botId } : { kind: 'user' },
      ...(t.origin?.via ? { via: t.origin.via } : {}),
      // The person handed a card to this bot themselves (Bots 0.12): the dispatcher only carries it.
      ...(t.board ? { board: true } : {}),
      // Its conversation waits for the person's answer to a question (state `asks`): it needs you.
      ...(askingIn(t.sessionId) ? { asking: true, ...(approvalIn(t.sessionId) ? { askingApproval: true } : {}) } : {}),
      // The bot that asked (a sub-task's parent task) deals with its trouble; the person need not (#68, #78).
      ...(covered === 'bot' ? { triage: true } : {}),
      // Nobody needs to: what it was for is over (#78).
      ...(covered === 'over' ? { moot: true } : {}),
      // What its conversation does right now (lib/activity.mjs), while it runs.
      ...(!t.ended && activity.get(t.sessionId) ? { activity: activity.get(t.sessionId) } : {}),
      // Its own conversation, for a list to open it.
      ...(t.sessionId ? { sessionId: t.sessionId } : {}),
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      ...(last ? { lastReport: { status: last.status, preview: clip(String(last.text ?? '').trim(), PREVIEW_CHARS).text } } : {}),
      ...cardOfTicketView(t),
    };
  }
  const threadView = (key) => {
    const th = tickets.thread(key);
    const parsed = parseThreadKey(key);
    return { key, kind: th?.kind ?? parsed?.kind ?? '', label: th?.label ?? threadLabel(key) };
  };
  /**
   * The project a task works under, for its page's project block (Bots 0.26): its name, the real
   * folder its tasks work in, and the branch that folder's repository has checked out — or null
   * when the task belongs to no project (its page shows "no project").
   */
  function ticketProjectOf(t) {
    const p = t.projectId ? projects.get(t.projectId) : undefined;
    if (!p) return null;
    // Its isolated worktree, from real git (Bots 0.27): path, branch, base, dirty, commits ahead.
    const worktree = worktreeViewOf(t.worktree ?? null);
    const branch = worktree && worktree.isolated !== false && worktree.branch ? worktree.branch : p.dir ? gitBranchOf(p.dir) : '';
    // The recorded branch the worktree was created on (`task/<id>`) is the authoritative name for the
    // task page: a worktree left on a detached HEAD reports a commit sha as its live branch, but it still
    // belongs to that branch. Send it explicitly so the panel never shows a sha as "current branch".
    const branchName = t.worktree && t.worktree.isolated !== false && t.worktree.branch ? t.worktree.branch : '';
    return { id: p.id, key: p.key, name: p.name, dir: p.dir || '', branch, branchName, worktree };
  }
  /**
   * "What was asked", kept current (Bots 0.27): the task's own text followed by the person's later
   * additions on its page, each on its own paragraph, so the page shows the latest full intent rather
   * than only the first words. An addition already folded into the text (a queued task's message is
   * appended when it arrives) is not shown twice.
   */
  function taskTextWithSupplements(t) {
    const base = String(t.text ?? '');
    const supps = Array.isArray(t.supplements) ? t.supplements : [];
    return supps.reduce((acc, s) => {
      const add = String(s.text ?? '').trim();
      return add && !acc.includes(add) ? (acc.trim() ? `${acc}\n\n${add}` : add) : acc;
    }, base);
  }
  /** One task in full for the panel (`TicketView`): the row, the text, reports, Threads, runs with their cost. */
  function ticketView(t) {
    const overrides = settings.get().prices;
    const catalog = prices.peek();
    const running = [...openTasks.values()].map(({ log, size, replied, ...x }) => x);
    const use = ticketUsage({ calls: ledger.calls(), tasks: ledger.tasks(), running }, t.id, (m) => priceOf(m, overrides, catalog));
    return {
      ...ticketRow(t),
      text: taskTextWithSupplements(t),
      ...(t.images?.length ? { images: imageViews(t.images) } : {}),
      ...(t.files?.length ? { files: t.files } : {}),
      ...(t.parentId ? { parentId: t.parentId } : {}),
      children: tickets.children(t.id).map((c) => c.id),
      requesterSessionId: t.requester?.sessionId ?? null,
      origin: t.origin ?? {},
      // The project it works under (Bots 0.26).
      project: ticketProjectOf(t),
      // The words the person added on the task's own page, in order (Bots 0.27); the page shows them
      // in its reports timeline as "note" entries.
      supplements: Array.isArray(t.supplements) ? t.supplements.map((s) => ({ at: s.at, text: s.text })) : [],
      ...(t.startedAt ? { startedAt: t.startedAt } : {}),
      ...(t.ended ? { ended: t.ended } : {}),
      ...(t.error ? { error: t.error } : {}),
      ...(t.archivedAt ? { archivedAt: t.archivedAt } : {}),
      ...(t.nudgedAt ? { nudgedAt: t.nudgedAt } : {}),
      ...(t.stalledAt ? { stalledAt: t.stalledAt } : {}),
      ...(t.retries ? { retries: t.retries } : {}),
      reports: t.reports.map((r) => ({
        at: r.at,
        status: r.status,
        text: r.text,
        ...(r.files?.length ? { files: r.files.map((f) => deliveredView(f)) } : {}),
        ...(r.options?.length ? { options: r.options, ...(r.multiSelect ? { multiSelect: true } : {}) } : {}),
      })),
      threads: t.threads.map(threadView),
      runs: use.runs,
      usage: { tokens: use.tokens, calls: use.calls, cost: use.cost },
      sessionId: t.sessionId,
      running: Boolean(t.sessionId && agents()?.get?.(t.sessionId)?.status === 'running'),
      ...cardOfTicketView(t),
    };
  }
  /** The card a task serves (Bots 0.12), for its page to link: `{need: {id, title, ref?}}`, or nothing. */
  function cardOfTicketView(t) {
    const n = needOfTicket(t);
    if (!n) return {};
    const ref = cardRefOf(n);
    return { need: { id: n.id, title: n.title, ...(ref ? { ref } : {}) } };
  }
  /** Most steps one task page keeps from a conversation log. */
  const MAX_PROCESS_STEPS = 300;
  /** How a tool call reads on the task page: its name and a short summary of what it works on. */
  function processCall(name, argsRaw, secrets = []) {
    const s = summarizeCall(name, argsRaw, { secrets, handleOf: (ref) => (store.find(String(ref)) ? `@${store.find(String(ref)).handle}` : '') });
    return { kind: 'tool', name: s.tool, ...(s.detail ? { detail: s.detail } : {}) };
  }
  /**
   * A conversation as steps for the panel: what the bot thought, each tool call and the output it
   * returned, each with the turn and step it belongs to, when it happened, and — for a call whose
   * result came back — how long it ran and whether it failed. The same stored Session events the
   * task page and the chat's unfolded run read. `key` is the event's sequence, so a page that polls
   * while a turn runs keeps every row where it was instead of redrawing the list.
   */
  function processStepsOf(events, secrets = []) {
    const items = [];
    const text = (v, max) => clip(scrub(String(v ?? ''), secrets), max).text;
    /** callId → the step its call is on the page, for that call's result to land beside it. */
    const calls = new Map();
    // One assistant message may hold several blocks: the key keeps them apart, so a page polling
    // while the turn runs keeps each row where it was instead of remounting a sibling.
    let nth = 0;
    const add = (item, e) => {
      const d = e?.data ?? {};
      const where = {
        ...(Number(d.turn) ? { turn: Number(d.turn) } : {}),
        ...(Number(d.step) ? { step: Number(d.step) } : {}),
        ...(Number(e?.time) ? { at: Number(e.time) } : {}),
        key: `s${e?.seq ?? 'x'}.${nth++}`,
      };
      items.push({ ...item, ...where });
      return items[items.length - 1];
    };
    const argsText = (raw) => {
      try {
        // Harness may hand the arguments already as a JSON string (`argsRaw`, or `arguments` a string); keep it, do not stringify a string twice.
        return typeof raw === 'string' ? raw : JSON.stringify(raw ?? {});
      } catch {
        return '';
      }
    };
    for (const e of events ?? []) {
      const d = e?.data ?? {};
      if (e?.type === 'assistant/message') {
        const blocks = Array.isArray(d.message?.content) ? d.message.content : [];
        for (const b of blocks) {
          if (b?.type === 'reasoning') {
            const said = text(String(b.text ?? '').trim(), 8000);
            if (said.trim()) add({ kind: 'reasoning', text: said }, e);
          } else if (b?.type === 'text') {
            const said = String(b.text ?? '').trim();
            if (said && !isNoReply(said)) add({ kind: 'assistant', text: text(said, 8000) }, e);
          } else if (b?.type === 'tool-call') {
            const callId = String(b.id ?? b.toolCallId ?? b.callId ?? '');
            if (callId && calls.has(callId)) continue;
            const args = argsText(b.argsRaw ?? b.arguments ?? b.args ?? b.input);
            const item = add({ ...processCall(b.name ?? b.toolName ?? 'tool', args, secrets), args: text(args, 2000) }, e);
            if (callId) calls.set(callId, item);
          }
        }
      } else if (e?.type === 'tool/call') {
        // An older Harness reports the call on its own, without the assistant message that made it.
        const callId = String(d.callId ?? '');
        if (!callId || calls.has(callId)) continue;
        const args = argsText(d.arguments);
        calls.set(callId, add({ ...processCall(d.name ?? 'tool', args, secrets), args: text(args, 2000) }, e));
      } else if (e?.type === 'tool/result') {
        const callId = String(d.message?.toolCallId ?? d.toolCallId ?? d.callId ?? '');
        const failed = d.message?.isError === true || d.isError === true || d.error != null;
        const call = callId ? calls.get(callId) : undefined;
        if (call) {
          // The call's own time, from the result that closed it.
          if (Number(call.at) && Number(e?.time)) call.ms = Math.max(0, Number(e.time) - Number(call.at));
          if (failed) call.failed = true;
        }
        const said = textOf(d.message?.content ?? d.content);
        if (String(said ?? '').trim()) add({ kind: 'result', text: text(said, 4000), ...(failed ? { failed: true } : {}) }, e);
      }
    }
    return items;
  }
  /** GET /tickets/:id/process: the steps a task's conversation has taken, for the live block to unfold. */
  async function ticketProcess(t) {
    const secrets = typeof channelSecrets === 'function' ? channelSecrets() : [];
    const events = t.sessionId ? await readHistory(t.sessionId).catch(() => null) : null;
    let items = processStepsOf(events, secrets);
    if (!items.length) {
      // Harness keeps no log this process can read: the run lines the Host recorded stand in.
      const lines = [...(doneLogs.get(t.id) ?? []), ...(ticketLogs.get(t.id)?.log ?? []), ...(t.sessionId ? openTasks.get(t.sessionId)?.log ?? [] : [])];
      items = lines.filter((l) => String(l ?? '').trim()).map((line) => ({ kind: 'line', text: clip(scrub(String(line), secrets), 4000).text }));
    }
    return { ok: true, id: t.id, items: items.slice(-MAX_PROCESS_STEPS), count: items.length, truncated: items.length > MAX_PROCESS_STEPS };
  }
  /** The last turn's own facts from a conversation log: its steps, when it began and ended, and how it ended. */
  function turnFactsOf(events, turn) {
    let steps = 0;
    let startedAt = 0;
    let endedAt = 0;
    let status = '';
    for (const e of events ?? []) {
      const d = e?.data ?? {};
      if (Number(d.turn) !== Number(turn)) continue;
      if (e?.type === 'turn/start' && !startedAt) startedAt = Number(e.time) || 0;
      if (e?.type === 'step/start') steps += 1;
      if (e?.type === 'turn/end') {
        endedAt = Number(e.time) || 0;
        status = String(d.reason?.kind ?? '') || 'completed';
      }
    }
    return { steps, ...(startedAt ? { startedAt } : {}), ...(endedAt ? { endedAt } : {}), ...(endedAt && startedAt ? { ms: Math.max(0, endedAt - startedAt) } : {}), ...(status ? { status } : {}) };
  }
  /** The latest turn a conversation log reached, and the turn before it (so a page can tell "now" from "before"). */
  function latestTurnsOf(events) {
    const turns = [];
    for (const e of events ?? []) {
      const n = Number(e?.data?.turn);
      if (Number.isInteger(n) && n > 0 && !turns.includes(n)) turns.push(n);
    }
    turns.sort((a, b) => a - b);
    return { turn: turns.length ? turns[turns.length - 1] : 0, previous: turns.length > 1 ? turns[turns.length - 2] : 0 };
  }
  /**
   * GET /chat/:bot/process: the run behind the activity line above a chat's composer (issue #93) —
   * the steps of its latest turn (what it thought, each tool call with its arguments, how long it took,
   * what came back and whether it failed), and the turn's own facts (step count, time so far, how it
   * ended). While the turn runs, the same steps are read again on each poll and the new ones append.
   * `ticket` names the task whose conversation the run is, when the chat shows work it handed itself.
   */
  async function chatProcess(bot, url) {
    const secrets = typeof channelSecrets === 'function' ? channelSecrets() : [];
    const askTicket = String(url.searchParams.get('ticket') ?? '');
    const askTurn = Number(url.searchParams.get('turn')) || 0;
    // The chat's own conversation, or the task's whose work the chat shows (a bot handing itself work).
    // A task asked for by name reads that task's Session and no other — and only when it is this bot's
    // own: a ticket that is gone or belongs to another bot reads nothing (never the bot's own chat).
    const asked = askTicket ? tickets.get(askTicket) : null;
    const t = asked && asked.botId === bot.id ? asked : null;
    const sessionId = askTicket ? (t?.sessionId || '') : bot.sessionId || '';
    const events = sessionId ? await readHistory(sessionId).catch(() => null) : null;
    const { turn, previous } = latestTurnsOf(events);
    const shown = askTurn > 0 && (askTurn === turn || askTurn === previous) ? askTurn : turn;
    const all = processStepsOf(events, secrets);
    // One turn's steps, the ones this page asks for: while it runs its latest turn, else the turn it settled on.
    const items = shown ? all.filter((s) => Number(s.turn) === shown) : all;
    const facts = shown ? turnFactsOf(events, shown) : { steps: 0 };
    const running = Boolean(shown) && shown === turn && !facts.endedAt;
    return {
      ok: true,
      bot: bot.id,
      ...(t ? { ticket: t.id } : {}),
      ...(sessionId ? { session: sessionId } : {}),
      ...(shown ? { turn: shown } : {}),
      ...(previous ? { previousTurn: previous } : {}),
      running,
      facts,
      items: items.slice(-MAX_PROCESS_STEPS),
      count: items.length,
      truncated: items.length > MAX_PROCESS_STEPS,
    };
  }

  // --- needs: what the person asked for, one level above its tasks (Bots 0.11, lib/needs.mjs) ---
  /** The top-level ticket a ticket works under (itself for one that is no sub-task). */
  function rootTicketOf(t) {
    let cur = t;
    for (let hops = 0; cur?.parentId && hops < 16; hops += 1) cur = tickets.get(cur.parentId) ?? null;
    return cur ?? t;
  }
  /** The need a ticket (or the task that opened it) counts toward, if any. */
  const needOfTicket = (t) => (t ? needs.byTicket(rootTicketOf(t).id) : undefined);
  const needTasks = (n) => n.tickets.map((id) => tickets.get(id)).filter(Boolean);
  /**
   * A task's stage as its card counts it: one whose conversation waits on a question card or a tool
   * approval the person has not answered waits for them, as one that reported a question does (0.27.2).
   */
  // Trouble the bot that asked is dealing with is no news for the person yet (#68): the request goes on.
  const needStageOf = (t) => (!t.ended && askingIn(t.sessionId) ? 'question' : triaging(t) ? 'working' : stageOf(t));
  const needStatusOf = (n) => needStatus(n, needTasks(n), needStageOf);
  /** The question card or approval a waiting task's conversation shows, as a card's latest word, or undefined. */
  function pendingAskOf(list) {
    for (const t of list) {
      const a = t.sessionId && !t.ended ? [...asks.values()].find((x) => x.sessionId === t.sessionId) : undefined;
      if (!a) continue;
      const text = a.questions.map((q) => q.question).join(' / ');
      return { status: 'question', at: a.at, botId: t.botId, ticket: t.id, text, ...(a.approval?.display ? { display: a.approval.display } : {}), ...(a.approval ? { approval: true } : {}) };
    }
    return undefined;
  }
  /** What a card must be for the person to archive it: done, dropped, canceled, or paused (its tasks can go on). */
  const ARCHIVABLE = ['done', 'stopped', 'canceled', 'paused'];
  /** Keep a need's latest status (for when its tasks are pruned). */
  const refreshNeed = (n) => {
    if (!n) return undefined;
    const s = needStatusOf(n);
    // An archived card worked on again (a follow-up reopened its task) is back on the board.
    if (n.archivedAt && !ARCHIVABLE.includes(s.status)) needs.unarchive(n.id);
    return needs.snapshot(n.id, s);
  };
  // Every change of a task may move its need.
  tickets.onChange((t) => {
    try {
      if (t) refreshNeed(needOfTicket(t));
    } catch (error) {
      ctx.logger?.debug?.(`bots: a need's status: ${error?.message ?? error}`);
    }
  });
  /** Needs the dispatcher may add to: open ones, and ones that settled in the last day (a change to a result). */
  function openNeedsOf(bot) {
    const since = nowMs() - 24 * 3600_000;
    // A card kept in To do waits for the person to start it (Bots 0.12): nothing is added to it meanwhile.
    return needs.list().filter((n) => (!bot || n.botId === bot.id) && !n.todo && (['waiting', 'working'].includes(needStatusOf(n).status) || n.updatedAt >= since));
  }
  /** How the dispatcher reads open needs: `n… OPC-12 "title" (working, 1/3 done)`. */
  const needPhrase = (n) => {
    const s = needStatusOf(n);
    const ref = cardRefOf(n);
    return `${n.id}${ref ? ` ${ref}` : ''} "${n.title}" (${s.status}${s.total > 1 ? `, ${s.done}/${s.total} done` : ''})`;
  };
  // --- the board (Bots 0.12, lib/projects.mjs): cards are needs, filed under projects ----------------
  /** The project a need is filed under, if it still exists. */
  const projectOfNeed = (n) => (n?.projectId ? projects.get(n.projectId) : undefined);
  /** A card's reference on the board: `OPC-12` when it is filed under a project, else ''. */
  const cardRefOf = (n) => {
    const p = projectOfNeed(n);
    return p && n.number ? `${p.key}-${n.number}` : '';
  };
  /** The need a reference names: its id (`n…`, `need/n…`) or its card (`OPC-12`, any case). */
  const needByRef = (ref) => {
    const s = String(ref ?? '').trim().replace(/^need\//, '');
    if (NEED_ID_RE.test(s)) return needs.get(s);
    const m = CARD_REF_RE.exec(s.toUpperCase());
    if (!m) return undefined;
    const p = projects.get(m[1]);
    const number = Number(m[2]);
    return p ? needs.list().find((n) => n.projectId === p.id && n.number === number) : undefined;
  };
  /** A project as a reference names it (its id, or its key in any case); throws listing them when none matches. */
  const projectByRef = (ref) => {
    const p = projects.get(ref);
    if (p) return p;
    const all = projects.list().map((x) => `${x.key} (${x.name})`);
    throw new Error(`no project "${String(ref ?? '').trim()}"; ${all.length ? `projects: ${all.join(', ')}` : 'there are no projects yet (the person makes them on the board)'}`);
  };
  /** File `n` under project `p` with the next number there (none: under no project). A need already there stays as it is. */
  function fileNeed(n, p) {
    if (!n) return n;
    if (!p) return n.projectId ? needs.file(n.id, {}) : n;
    if (n.projectId === p.id && n.number) return n;
    return needs.file(n.id, { projectId: p.id, number: projects.take(p.id) });
  }
  /** A project as the panel shows it: its fields, the branch its folder has checked out, and how many of its cards are in each column. */
  function projectView(p) {
    const counts = { todo: 0, working: 0, waiting: 0, done: 0, stopped: 0 };
    for (const n of needs.list()) {
      if (n.projectId !== p.id) continue;
      const st = needStatusOf(n).status;
      counts[st === 'failed' ? 'waiting' : st] = (counts[st === 'failed' ? 'waiting' : st] ?? 0) + 1;
    }
    // What its folder has checked out now (Bots 0.30): a branch, a detached HEAD, or no git repository at all.
    const head = p.dir ? gitHeadInfoOf(p.dir) : null;
    return {
      id: p.id,
      key: p.key,
      name: p.name,
      brief: p.brief,
      dir: p.dir,
      ...(p.repo ? { repo: p.repo } : {}),
      // Only when it has a folder: `branch` is '' for a folder that is no git repository.
      ...(p.dir ? { branch: head?.branch ?? '', ...(head?.detached ? { detached: true } : {}) } : {}),
      next: p.last + 1,
      counts,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  }
  /** The line a task's first message names its card with (cards.mjs `cardOf`), or ''. */
  const cardLineOf = (t) => {
    const n = needOfTicket(t);
    const ref = cardRefOf(n);
    const p = projectOfNeed(n);
    return ref && p ? `It is for card ${ref} ("${n.title}") of project ${p.key} (${p.name}).` : '';
  };
  // --- cards named in messages, and cards that wait for others (Bots 0.13) ------------------------
  const CARD_MENTION = /(?<![A-Za-z0-9-])([A-Za-z][A-Za-z0-9]{1,5}-[1-9][0-9]{0,6})(?![A-Za-z0-9])/g;
  const CARD_LEADING = /^\s*([A-Za-z][A-Za-z0-9]{1,5}-[1-9][0-9]{0,6})(?![A-Za-z0-9-])/;
  /** The cards a text names (`OPC-12`, any case), each once, in the order named; at most 5. */
  function cardsNamed(text) {
    const out = [];
    for (const m of String(text ?? '').matchAll(CARD_MENTION)) {
      const n = needByRef(m[1]);
      if (n && !out.includes(n)) out.push(n);
      if (out.length >= 5) break;
    }
    return out;
  }
  /**
   * A message that starts with a card's reference goes straight to that card's task when it has
   * exactly one that can take it (live: not archived, not stopped by a person), as a reply to a
   * task's message does; else null (the dispatcher places it).
   */
  function leadingCard(text) {
    const m = CARD_LEADING.exec(String(text ?? ''));
    const n = m ? needByRef(m[1]) : undefined;
    if (!n) return null;
    const live = needTasks(n).filter(isLiveSubscriber);
    return live.length === 1 ? { need: n, ticket: live[0] } : null;
  }
  /** What the router reads about the cards a message names: their need, how far it got, and its open tasks. */
  function cardsNamedLine(text) {
    const list = cardsNamed(text);
    if (!list.length) return '';
    const one = (n) => {
      const open = needTasks(n).filter((t) => !t.ended).slice(0, 4).map((t) => `${t.id} (${handleOf(t.botId)}, ${stageOf(t)})`);
      return `${needPhrase(n)}${n.todo ? ' — in To do: it starts when the person says so' : ''}${open.length ? `, open tasks ${open.join(', ')}` : ''}`;
    };
    return `Cards named: ${list.map(one).join('; ')}`;
  }
  /** The cards a card waits for, as they are now (merged ones followed; pruned ones count as done). */
  const afterOf = (n) => (n?.after ?? []).map((id) => needs.get(id)).filter((x) => x && x.id !== n.id);
  /**
   * Where a card's wait stands: `ready` when every card it waits for is done, `stuck` when one of them
   * will not get done (dropped, canceled, or ended without a result), else `waiting` (a paused one may still go on); and those cards with their status.
   */
  function afterState(n) {
    const list = afterOf(n).map((x) => ({ need: x, status: needStatusOf(x).status }));
    const state = list.every((x) => x.status === 'done') ? 'ready' : list.some((x) => x.status === 'stopped' || x.status === 'failed' || x.status === 'canceled') ? 'stuck' : 'waiting';
    return { state, list };
  }
  /** What a card that waited reads when it starts: each card it waited for, and the start of what that delivered. */
  function afterText(list) {
    return list
      .map(({ need: x }) => {
        const ref = cardRefOf(x) || x.id;
        const done = needTasks(x).flatMap((t) => t.reports.filter((r) => r.status === 'done')).sort((a, b) => a.at - b.at).at(-1);
        const said = done ? clip(String(done.text ?? '').trim(), 600) : null;
        return `It waited for ${ref} ("${x.title}"), which is done now${said ? `: ${quoteLine(said.text)}${said.chars ? ` … (bot_recall need/${ref} reads all of it)` : ''}` : '.'}`;
      })
      .join('\n');
  }
  const quoteLine = (text) => `"${String(text).replace(/\s+/g, ' ')}"`;
  /**
   * The cards a card may wait for, checked: ids or references that exist, not itself, at most
   * MAX_AFTER, and no loop (a card waiting, through others, for itself). Returns their need ids.
   */
  function checkAfter(n, refs) {
    const list = (Array.isArray(refs) ? refs : String(refs ?? '').split(/[\s,，、]+/)).map((r) => String(r ?? '').trim()).filter(Boolean);
    const ids = [];
    for (const r of list) {
      const x = needByRef(r);
      if (!x) throw new Error(`no card ${r} to wait for`);
      if (x.id === n.id) throw new Error('a card cannot wait for itself');
      if (!ids.includes(x.id)) ids.push(x.id);
    }
    if (ids.length > MAX_AFTER) throw new Error(`a card waits for at most ${MAX_AFTER} others`);
    // Through the cards it would wait for, back to itself: a loop that never starts.
    const seen = new Set();
    const walk = (id) => {
      if (id === n.id) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return (needs.get(id)?.after ?? []).some(walk);
    };
    for (const id of ids) if (walk(id)) throw new Error(`${cardRefOf(needs.get(id)) || id} already waits for this card: they would wait for each other`);
    return ids;
  }
  /** Who takes a waiting card when it starts: a bot by @handle, id or name, or '' for the dispatcher. */
  const startWithOf = (ref) => {
    const s = String(ref ?? '').trim();
    if (!s) return '';
    const bot = resolve(s);
    return bot.role === 'primary' ? '' : bot.id;
  };
  /** Set what a card waits for (and who takes it then): only a card in To do waits. */
  function waitCard(n, { after, startWith } = {}) {
    const ids = after === undefined ? n.after ?? [] : checkAfter(n, after);
    if (ids.length && needStatusOf(n).status !== 'todo') throw new Error('only a card in To do waits for others: this one is under way already');
    const next = needs.wait(n.id, { after: ids, startWith: startWith === undefined ? n.startWith ?? '' : startWithOf(startWith) });
    scheduleWaiting();
    return next;
  }
  // Cards in To do whose wait is over start by themselves: after any change of a need, and at each upkeep.
  let waitingTimer = null;
  const startingNow = new Set();
  // A card whose start failed is tried again at the next upkeep, not at once (its restore is a change too);
  // the board says why it has not started (`afterError`), and a change the person saves tries it again at once.
  const startFailed = new Map();
  const RETRY_WAITING_MS = 4 * 60_000;
  function scheduleWaiting() {
    if (waitingTimer) return;
    waitingTimer = setTimer(() => {
      waitingTimer = null;
      void startWaiting();
    }, 0);
    waitingTimer?.unref?.();
  }
  async function startWaiting() {
    for (const n of needs.list()) {
      if (!n.todo || !n.after?.length || startingNow.has(n.id)) continue;
      if (nowMs() - (startFailed.get(n.id)?.at ?? 0) < RETRY_WAITING_MS) continue;
      const { state, list } = afterState(n);
      if (state !== 'ready') continue;
      startingNow.add(n.id);
      try {
        await startCard(n, n.startWith ?? '', { after: list });
        startFailed.delete(n.id);
      } catch (error) {
        startFailed.set(n.id, { at: nowMs(), reason: String(error?.message ?? error) });
        ctx.logger?.warn?.(`bots: card ${cardRefOf(n) || n.id} did not start after the cards it waited for: ${error?.message ?? error}`);
      } finally {
        startingNow.delete(n.id);
      }
    }
  }
  needs.onChange(() => scheduleWaiting());
  /** The line a message to the dispatcher lists its needs in, or ''. */
  const openNeedsLine = (bot) => {
    const list = openNeedsOf(bot).slice(0, 8);
    return list.length ? `Open needs: ${list.map(needPhrase).join('; ')}` : '';
  };
  /** A chat message as the person sent it: without the open-needs block the router reads before it. */
  const withoutNeedsLine = (text) => String(text ?? '').replace(/^(?:(?:Open needs|Cards named): [^\n]*\n)+/, '');
  /** That line as a text block before a chat message, for the router's own conversations only. */
  const needsNoteFor = (target, sessionId, body = '') => {
    const bot = store.get(target?.id) ?? target;
    if (!bot || !isRouterHome(bot, sessionId)) return [];
    // And the cards the message names (Bots 0.13).
    return [openNeedsLine(bot), cardsNamedLine(body)].filter(Boolean).map((text) => ({ type: 'text', text }));
  };
  /**
   * A result the person has not read yet (Bots 0.28): done, on the board, and its completion is not
   * the one they last looked at.
   */
  const awaitingReview = (n, status) => status === 'done' && !n.archivedAt && Boolean(n.completion) && n.completion !== n.viewed;
  /** The project key and number of a card reference (`OPC-12`), or null for a need not filed under a project. */
  const cardNumber = (row) => {
    const m = CARD_REF_RE.exec(String(row?.ref ?? '').toUpperCase());
    return m ? { key: m[1], number: Number(m[2]) } : null;
  };
  /**
   * A stable order for the board: by card number (`OPC-1`, `OPC-2`… then `WEB-1`…), then unfiled
   * cards by when they were filed. Unlike `updatedAt`, a later report on a task cannot move a card,
   * so a reload or a filter change shows the same order.
   */
  function byCardNumber(a, b) {
    const ca = cardNumber(a);
    const cb = cardNumber(b);
    if (ca && cb) {
      if (ca.key !== cb.key) return ca.key < cb.key ? -1 : 1;
      return ca.number - cb.number;
    }
    if (ca !== cb) return ca ? -1 : 1; // a filed card before an unfiled one
    const da = Number(a.createdAt) || 0;
    const db = Number(b.createdAt) || 0;
    if (da !== db) return da - db;
    const ia = String(a.id ?? '');
    const ib = String(b.id ?? '');
    return ia < ib ? -1 : ia > ib ? 1 : 0;
  }
  /** The latest word from a need's tasks (`s`: how far it got): a question waiting for the person first. */
  function latestOf(list, s) {
    const reports = list.flatMap((t) => t.reports.map((r) => ({ ...r, botId: t.botId, ticket: t.id }))).sort((a, b) => a.at - b.at);
    const asked = s.waiting.length ? reports.filter((r) => s.waiting.includes(r.ticket) && (r.status === 'question' || r.status === 'blocked')).at(-1) : undefined;
    // A question card or an approval waits in the task's conversation, not in a report (0.27.2).
    const pending = s.waiting.length ? pendingAskOf(list.filter((t) => s.waiting.includes(t.id))) : undefined;
    return (pending && (!asked || pending.at > asked.at) ? pending : asked) ?? reports.at(-1);
  }
  /** One need as the panel's board lists it. */
  function needRow(n) {
    const s = needStatusOf(n);
    const list = needTasks(n);
    const latest = latestOf(list, s);
    const first = n.asks[0];
    const ref = cardRefOf(n);
    const updatedAt = Math.max(n.updatedAt, ...list.map((t) => t.updatedAt));
    return {
      id: n.id,
      title: n.title,
      ...(n.auto ? { auto: true } : {}),
      ...(ref ? { ref, projectId: n.projectId, number: n.number } : {}),
      ...(n.after?.length && n.todo ? afterRow(n) : {}),
      ...(n.startWith ? { startWith: n.startWith } : {}),
      ...(n.links?.length ? { links: n.links } : {}),
      status: s.status,
      ...(awaitingReview(n, s.status) ? { review: true, completion: n.completion } : {}),
      done: s.done,
      total: s.total,
      ...(s.failed ? { failed: s.failed } : {}),
      ...(s.stalled ? { stalled: s.stalled } : {}),
      ...(s.waiting.length ? { waiting: s.waiting } : {}),
      bots: [...new Set(list.map((t) => t.botId))],
      ...(n.origin?.via ? { via: n.origin.via } : {}),
      ...(n.origin?.who && n.origin.who !== 'the user' ? { who: n.origin.who } : {}),
      ...(n.origin?.threadKey ? { threadKey: n.origin.threadKey } : {}),
      ...(first ? { asked: clip(first.text, 200).text } : {}),
      ...(latest ? { latest: { status: latest.status, at: latest.at, botId: latest.botId, ticket: latest.ticket, preview: clip(String(latest.text ?? '').trim(), PREVIEW_CHARS).text, ...(latest.approval ? { approval: true } : {}), ...(latest.display ? { display: Object.fromEntries(Object.entries(latest.display).map(([k, v]) => [k, clip(String(v), PREVIEW_CHARS).text])) } : {}) } } : {}),
      createdAt: n.createdAt,
      updatedAt,
      ...(s.endedAt ? { endedAt: s.endedAt } : {}),
      // When a done, dropped, canceled or paused card finished, for the board to order them by: a change after
      // that (its tasks archived, a new title) does not move it. Marked done or dropped by hand, then; else when
      // its tasks ended.
      ...(s.status === 'done' || s.status === 'stopped' || s.status === 'canceled' || s.status === 'paused' ? { finishedAt: n.closed?.at || s.endedAt || updatedAt } : {}),
      ...(n.closed ? { closed: n.closed } : {}),
      ...(n.archivedAt ? { archivedAt: n.archivedAt } : {}),
    };
  }
  /**
   * What a card in To do waits for, as the board shows it (Bots 0.13): `after` and, when it will not start by
   * itself, `afterStuck`; when its wait is over but it did not start, `afterError` (why: a file of it gone, say).
   */
  function afterRow(n) {
    const { state, list } = afterState(n);
    const failed = state === 'ready' ? startFailed.get(n.id) : undefined;
    return {
      after: list.map(({ need: x, status }) => ({ id: x.id, title: x.title, status, ...(cardRefOf(x) ? { ref: cardRefOf(x) } : {}) })),
      ...(state === 'stuck' ? { afterStuck: true } : {}),
      ...(failed ? { afterError: failed.reason } : {}),
      ...(n.startWith ? { startWith: n.startWith } : {}),
    };
  }
  /**
   * The sub-tasks handed on from a need's tasks, however deep, each with its `parentId` (#80): a parent comes
   * before what it handed on. One whose parent, a task of the need, was pruned is still found.
   */
  function needSubtasks(n) {
    const ids = [...n.tickets];
    const seen = new Set(ids);
    const rows = [];
    for (const id of ids) {
      for (const c of tickets.children(id)) {
        if (seen.has(c.id)) continue;
        seen.add(c.id);
        ids.push(c.id);
        rows.push({ ...ticketRow(c), parentId: id });
      }
    }
    return rows;
  }
  /** One need in full: the row, the person's words, its tasks and what they delivered. */
  function needView(n) {
    const list = needTasks(n);
    // Issue #69: all report rounds live only on the detail view — the 5-second board poll must not carry them.
    const reports = list
      .flatMap((t) => t.reports.map((r) => ({ at: r.at, botId: t.botId, ticket: t.id, status: r.status, text: clip(String(r.text ?? ''), 4000).text, ...(r.files?.length ? { files: r.files.map((f) => deliveredView(f)) } : {}) })))
      .sort((a, b) => a.at - b.at);
    const results = list
      .flatMap((t) =>
        t.reports
          .filter((r) => r.status === 'done')
          .map((r) => ({
            at: r.at,
            botId: t.botId,
            ticket: t.id,
            text: clip(String(r.text ?? ''), 4000).text,
            ...(r.files?.length ? { files: r.files.map((f) => deliveredView(f)) } : {}),
          })),
      )
      .sort((a, b) => a.at - b.at);
    return {
      ...needRow(n),
      ...(n.description ? { description: n.description } : {}),
      // What it was filed with (images whose reference is still known).
      ...(n.images?.length ? { images: imageViews(n.images) } : {}),
      ...(n.files?.length ? { files: n.files } : {}),
      asks: n.asks,
      tickets: list.map(ticketRow),
      reports,
      subtasks: needSubtasks(n),
      results,
    };
  }
  const needOr404 = (id) => {
    const n = needByRef(id);
    if (!n) throw new Error('no such need');
    return n;
  };
  /** Drop a need: its open tasks stop, and it shows as dropped. */
  function dropNeed(n, by) {
    for (const t of needTasks(n)) if (!t.ended) endTicket(t, { by: by === 'user' ? 'user' : 'requester', outcome: 'stopped' });
    return needs.close(n.id, { by });
  }
  /** Mark a need done by hand (Bots 0.12): its open tasks are closed as done, and it shows as done. */
  function finishNeed(n, by) {
    for (const t of needTasks(n)) if (!t.ended) endTicket(t, { by: by === 'user' ? 'user' : 'requester', outcome: 'done' });
    return needs.close(n.id, { by, outcome: 'done' });
  }
  /** Where a need was asked, from the task that serves it. */
  const needOrigin = (t) => ({ ...(t?.origin?.threadKey ? { threadKey: t.origin.threadKey } : {}), via: t?.origin?.via || 'panel', ...(t?.origin?.who ? { who: t.origin.who } : {}) });
  /**
   * The need a task the dispatcher opens or adds to counts toward: the one `given` names by id; the
   * need the task already counts toward (a follow-up: the person's words join it); one this turn made
   * under the same words (parallel calls); a new one when `given` restates a request; with nothing
   * given in a turn the person spoke in, one under their own words (marked `auto`). Work nobody asked
   * for (a teammate's request, a schedule) counts toward none. Undefined then.
   */
  function needFor(bot, sessionId, given, t) {
    const n = needOfTurn(bot, sessionId, given, t);
    if (n) refreshNeed(n);
    return n ? needs.get(n.id) : undefined;
  }
  function needOfTurn(bot, sessionId, named, t) {
    const st = turnState.get(sessionId);
    const asks = st?.asks ?? [];
    const root = rootTicketOf(t);
    // A card filed on the board's text is the card's own (kept when it was filed): no new words of the person's (Bots 0.12).
    const cards = [...new Set(asks.map((a) => a.need).filter((id) => id && needs.get(id)))];
    const words = asks.filter((a) => !a.need);
    const given = named;
    // A card that came in this turn is its own words: what else the person said in it is about other requests.
    if (given && NEED_ID_RE.test(given)) return needs.addTicket(needs.get(given).id, root.id, cards.includes(needs.get(given).id) ? [] : words);
    const current = needs.byTicket(root.id);
    if (current) return needs.addAsks(current.id, words) ?? current;
    // New work in a turn a card came in: with no need named, it counts toward the card; with a restatement too,
    // when the card is all the person said in this turn.
    if (cards.length === 1 && (!given || words.length === 0)) return needs.addTicket(cards[0], root.id, words);
    if (!given && words.length === 0) return undefined;
    const title = given ? clampNeedTitle(given) : clampNeedTitle(words[0].text, 60);
    const made = st ? (st.needs ??= new Map()) : new Map();
    const key = given ? title.toLowerCase() : '';
    const same = made.get(key);
    if (same && needs.get(same)) return needs.addTicket(same, root.id, words);
    const n = needs.create({ title, botId: bot.id, origin: needOrigin(t), asks: words, tickets: [root.id], ...(given ? {} : { auto: true }) });
    made.set(key, n.id);
    return n;
  }

  /** A Thread as a ticket subscribes to it: its key and label (`Slack · Acme #general · thread`). */
  const threadRecordOf = (o) => ({ key: o.threadKey, label: threadLabel(o) });
  /** A ticket's `origin` from one of the turn's Threads; `replyTo`: the chat message that started it, which its answer quotes. */
  const originFrom = (o) =>
    o.kind === 'panel'
      ? { origin: { threadKey: o.threadKey, who: 'the user' }, thread: threadRecordOf(o) }
      : { origin: { threadKey: o.threadKey, via: o.kind, ...(o.who ? { who: o.who } : {}), ...(o.replyTo ? { replyTo: String(o.replyTo) } : {}), ...sourceOf(o) }, thread: threadRecordOf(o) };
  /**
   * What a ticket keeps of the chat message it was opened from: the person's words (`said`), the chat
   * context read with them (`context`), and the chat app's ids (`ids`: chat, message, thread root) for
   * an app's own tools. The dispatcher hands work out in its own words, so the task gets these as well.
   */
  const sourceOf = (o) => {
    const ids = { ...(o.chatId ? { chat: String(o.chatId) } : {}), ...(o.messageId ? { message: String(o.messageId) } : {}), ...(o.rootId ? { root: String(o.rootId) } : {}), ...(o.userId ? { user: String(o.userId) } : {}) };
    return { ...(o.said ? { said: String(o.said) } : {}), ...(o.context ? { context: String(o.context) } : {}), ...(Object.keys(ids).length ? { ids } : {}) };
  };
  /** The choices a delegating call may name with `thread`, for an error. */
  const threadChoices = (list) => list.map((o) => `${o.threadKey} (${threadLabel(o)})`).join(', ');

  /**
   * Where the turn that is delegating now came from (PLAN-0.8 §4.3, §10 `origin`): its one chat
   * Thread (which the ticket then subscribes to); the Thread the call names with `thread` when the
   * turn has several, or one and the panel itself (refused when it names none); the panel
   * conversation when only the panel spoke; no Thread at all for a scheduled run without a chat. A
   * sub-ticket tells who it is for but takes no Thread: follow-ups on it reach the parent.
   * @param {string} sessionId
   * @param {string} [chosen] - a Thread key of this turn the delegating call named
   */
  function originOfTurn(sessionId, chosen) {
    const parent = ticketOf(sessionId);
    if (parent) {
      if (chosen) throw new Error('a sub-task takes no thread: follow-ups reach the task that asked for it; leave out `thread`');
      // And what the person wrote, with its chat context: a lead's sub-task needs it as much as the lead.
      const { said, context, ids } = parent.origin ?? {};
      return { origin: { ...(parent.origin?.via ? { via: parent.origin.via } : {}), ...(parent.origin?.who ? { who: parent.origin.who } : {}), ...(said ? { said } : {}), ...(context ? { context } : {}), ...(ids ? { ids } : {}) } };
    }
    const plan = channels.replyPlan(sessionId);
    if (chosen) {
      const named = String(chosen).trim().replace(/^thread\//, '');
      // `panel`: the panel itself, when it is one of the turn's places.
      const key = /^panel$/i.test(named) ? toThreadKey(plan.origins.find((o) => o.kind === 'panel' && o.rootId === undefined)) : toThreadKey(named);
      const hit = key ? plan.origins.find((o) => o.threadKey === key) : undefined;
      if (!hit) throw new Error(`\`thread\` must be one of this turn's threads: ${threadChoices(plan.origins) || 'none (this turn has no thread); leave it out'}`);
      return originFrom(hit);
    }
    if (plan.mode === 'thread') return originFrom(plan.target);
    if (plan.mode === 'choose') {
      // Several topics or chats a person is waiting in (Bots 0.9), or one and the panel itself (the person there, or a
      // task from no chat reporting): the task must say which one is its own. Guessing put one chat's work in another.
      const panelToo = plan.origins.some((o) => !isTopicThread(o.threadKey));
      const choices = [...turnChoices(sessionId), ...(panelToo ? ['panel (the panel itself)'] : [])];
      throw new Error(`this turn involves several topics or chats: say which one this task is for with \`thread\`: ${choices.join('; ')}`);
    }
    if (trigger.get(sessionId) === 'schedule') return { origin: { who: 'the user', via: 'schedule' } };
    return originFrom({ threadKey: panelThreadKey(sessionId), kind: 'panel' });
  }

  /**
   * The Session a ticket works in: resolved when it exists, else made and decorated as its bot.
   * `info.created` says it had to be made.
   */
  async function ticketAgent(t, info = {}) {
    const controller = service(ctx, 'sessionController');
    if (!controller) throw new Error('tasks need the Web profile (no session controller here)');
    const bot = store.get(t.botId);
    if (!bot) throw new Error('the bot of this task was removed');
    const wanted = t.sessionId ?? sessionIdOf(t.id);
    const archived = service(ctx, 'workspaceRegistry')?.archivedSessionIds ?? [];
    // Also when nothing is stored yet: a crash may have come between making the Session and recording it.
    if (!archived.includes(wanted)) {
      const found = await controller.resolveAgent(wanted).catch((error) => ({ error }));
      if (found && !('error' in found) && found.agent) {
        reconcile(found.agent);
        // Its Session is still alive, so its folder is reused as it is: make sure that folder still exists
        // (a follow-up after the task's worktree was cleaned, or one removed by hand) — #51.
        restoreTicketWorktree(t);
        return found.agent;
      }
    }
    const place = await ticketPlace(t, bot);
    // The Agent's creation already finds the ticket by the `ticket-<id>` name and installs the bot.
    const created = await controller.create({ sessionId: wanted, ...place });
    info.created = true;
    const id = created?.sessionId ?? wanted;
    if (id !== wanted) {
      otherTicketSessions.add(id);
      tickets.patch(t.id, { sessionId: id });
    }
    let agent = agents()?.get?.(id);
    if (!agent) {
      const found = await controller.resolveAgent(id).catch((error) => ({ error }));
      if (!found || 'error' in found) throw found?.error ?? new Error('the task conversation did not start');
      agent = found.agent;
    }
    reconcile(agent);
    const title = t.title;
    try {
      const titles = service(ctx, 'sessionTitle');
      if (typeof titles?.rename === 'function') titles.rename(agent.session, title);
      else await controller.rename?.({ sessionId: id, title });
    } catch {
      // A title is cosmetic.
    }
    if (bot.model) {
      try {
        agent.model?.select?.(selectionOf(bot.model));
      } catch {
        // The default model stays.
      }
    }
    return agent;
  }

  /** How a ticket's requester appears as a message source in the worker's Session. */
  const sourceFrom = (requester) => (requester?.kind === 'session' && requester.sessionId ? { kind: 'agent-message', form: 'relay', senderSessionId: requester.sessionId } : { kind: 'user' });

  /** Failures of tickets the caller is opening right now: its tool result says so, no notice is sent. */
  const quietFailures = new Set();

  /**
   * Start a queued ticket that holds a slot: its Session, then the assignment as the first message.
   * One ended while its Session was being made (a person stopped it) does not start, and frees the slot.
   */
  async function launch(t) {
    try {
      const agent = await ticketAgent(t);
      const now = tickets.get(t.id);
      if (!now || now.ended || now.startedAt) {
        // Its Session stays known to it, so upkeep archives it with the ticket.
        if (now && !now.startedAt && !now.sessionId) tickets.patch(now.id, { sessionId: agent.session.id });
        if (!now?.startedAt) slots.release(t.id);
        return false;
      }
      const started = tickets.start(t.id, { sessionId: agent.session.id });
      await sendTo(agent, { content: [{ type: 'text', text: assignmentText(started, cardCtx()) }, ...fileBlocks(started.files), ...ticketImageBlocks(started)], source: sourceFrom(started.requester), mode: 'steer', key: `assign:${t.id}` });
      return true;
    } catch (error) {
      const reason = String(error?.message ?? error);
      ctx.logger?.warn?.(`bots: task ${t.id} for ${handleOf(t.botId)} did not start: ${reason}`);
      slots.release(t.id);
      // Stopped while it was starting: it stays as the person left it.
      if (tickets.get(t.id)?.ended) return false;
      const mine = beginTriage(t, 'failed');
      const failed = tickets.end(t.id, { by: 'system', outcome: 'failed', error: `did not start: ${reason}` });
      if (failed && !quietFailures.has(t.id)) void tellTrouble(failed, [`[Failed] Task ${t.id} (${handleOf(t.botId)}: ${t.title}) could not start: ${reason}`, triageText(failed)].filter(Boolean).join('\n'), `failed:${t.id}:${failed.ended.at}`);
      // The tool call opening it says so in a turn that runs now: what that turn does about it counts.
      else if (failed && mine) tickets.patch(t.id, { triage: { ...failed.triage, session: failed.requester.sessionId, readAt: nowMs() } });
      return false;
    }
  }

  /**
   * Hand a message to a started ticket's Session once it holds a worker slot: at once when it has one
   * or one is free (`human`: a person's message may take the extra slot), else parked on the ticket
   * (`parked`, kept in tickets.json, so it outlasts a restart) for the pump to deliver in order when a
   * slot frees. Messages already parked go first. Returns `{parked}`.
   */
  async function toTicket(t, { content, source, key, human = false }) {
    const waiting = parkedOf(tickets.get(t.id) ?? t);
    if (waiting.some((m) => m.key === key)) return { parked: true };
    if (waiting.length === 0 && slots.acquire(t.id, { human })) {
      const agent = await ticketAgent(t);
      await sendTo(agent, { content, source, mode: 'steer', key });
      return { parked: false };
    }
    tickets.patch(t.id, { parked: [...waiting, { key, content, source, at: nowMs(), ...(human ? { human: true } : {}) }] });
    void pump();
    return { parked: true };
  }

  /** Deliver the messages parked on a ticket that now holds a slot, oldest first; stops if it ends meanwhile. */
  async function deliverParked(t) {
    try {
      const agent = await ticketAgent(t);
      for (;;) {
        const cur = tickets.get(t.id);
        const [next, ...rest] = parkedOf(cur);
        if (!cur || cur.ended || !next) break;
        await sendTo(agent, { content: next.content, source: next.source, mode: 'steer', key: next.key });
        tickets.patch(cur.id, { parked: rest.length ? rest : undefined });
      }
    } catch (error) {
      ctx.logger?.warn?.(`bots: messages for task ${t.id} wait for the next try: ${error?.message ?? error}`);
      slots.release(t.id);
    }
  }

  let pumping = null;
  let pumpAgain = false;
  /**
   * While slots are free, oldest first: launch queued tickets, and hand started ones the messages parked
   * for them. A full pass still lets a person's parked message take the extra slot.
   */
  function pump() {
    if (pumping) {
      pumpAgain = true;
      return pumping;
    }
    pumping = (async () => {
      do {
        pumpAgain = false;
        // No Session controller (yet, or in this profile): queued tickets wait for the next pump.
        if (!service(ctx, 'sessionController')) break;
        let full = false;
        for (const listed of tickets.open()) {
          // Read again: an earlier launch awaited, and a person may have stopped this one meanwhile.
          const t = tickets.get(listed.id);
          if (!t || t.ended) continue;
          const waiting = parkedOf(t);
          if (t.startedAt && waiting.length === 0) continue;
          if (!t.startedAt && !store.get(t.botId)) {
            tickets.end(t.id, { by: 'system', outcome: 'stopped', error: 'the bot was removed' });
            continue;
          }
          const human = waiting.some((m) => m.human);
          if (full && !human) continue;
          if (!slots.acquire(t.id, { human })) {
            if (!human) full = true;
            continue;
          }
          if (t.startedAt) await deliverParked(t);
          else await launch(t);
        }
      } while (pumpAgain);
    })().finally(() => {
      pumping = null;
    });
    return pumping;
  }

  /** The Agent of whoever asked for a ticket: a parent ticket's Session, or a bot's current home. */
  async function requesterAgent(t) {
    const r = t.requester ?? {};
    if (r.kind !== 'session' || !r.sessionId) return null;
    const controller = service(ctx, 'sessionController');
    // An archived conversation (a removed bot's, an old topic's) is nobody's to wake.
    const archived = service(ctx, 'workspaceRegistry')?.archivedSessionIds ?? [];
    const resolveId = async (id) => {
      const found = id && !archived.includes(id) ? await controller?.resolveAgent?.(id).catch((error) => ({ error })) : null;
      return found && !('error' in found) ? found.agent : null;
    };
    if (r.ticketId) {
      const parent = tickets.get(r.ticketId);
      if (!parent || parent.archivedAt) return null;
      return resolveId(parent.sessionId ?? r.sessionId);
    }
    const bot = r.botId ? store.get(r.botId) : undefined;
    // Asked from a thread of the bot's (Bots 0.10): the thread hears of it, back from the archive if need be.
    const asked = discussions.bySession(r.sessionId);
    if (bot && asked?.botId === bot.id) return (await reopenDiscussion(asked)) ?? agentOf(bot);
    // The asking bot may have started a new topic since: its report goes to the conversation it has now.
    if (bot && bot.sessionId !== r.sessionId) return agentOf(bot);
    return (await resolveId(r.sessionId)) ?? (bot ? agentOf(bot) : null);
  }

  /** A notice for the requester's Session (steered; `inject` for one that need not wake it). */
  async function notifyRequester(t, text, { key, mode = 'steer', triage = false } = {}) {
    try {
      const r = t.requester ?? {};
      // A sub-task telling a parent task something (a report, a stall): deliver it through the parent's
      // worker slot. A parent that yielded its slot while waiting re-acquires one here, or the notice
      // waits in its queue — so a task chain cannot starve the very slot pool it is waiting on (#5).
      if (r.kind === 'session' && r.ticketId && mode !== 'inject') {
        const parent = tickets.get(r.ticketId);
        if (parent && !parent.ended && !parent.archivedAt) {
          await toTicket(parent, { content: [{ type: 'text', text }], source: { kind: 'agent-message', form: 'relay', senderSessionId: t.sessionId }, key });
          return true;
        }
      }
      const agent = await requesterAgent(t);
      if (!agent) return false;
      // Whose turn deals with the trouble, and the message it reads of it in (`triageIdle`).
      if (triage && triaging(tickets.get(t.id))) tickets.patch(t.id, { triage: { ...tickets.get(t.id).triage, session: agent.session.id, key: `${MESSAGE_PREFIX}${key}` } });
      await sendTo(agent, { content: [{ type: 'text', text }], source: { kind: 'agent-message', form: 'relay', ...(t.sessionId ? { senderSessionId: t.sessionId } : {}) }, mode, key });
      return true;
    } catch (error) {
      ctx.logger?.warn?.(`bots: a notice about task ${t.id} did not reach its requester: ${error?.message ?? error}`);
      return false;
    }
  }

  // --- trouble goes to the bot that asked first (#68) --------------------------------------------
  /**
   * A task was blocked, failed or stalled: whether the bot that asked deals with it before the person
   * hears of it. Set before the ticket changes, so nothing reads it as failed in between. False: the
   * person handed it out themselves, nobody is there to ask, or it had its {@link MAX_TRIAGE} goes.
   */
  function beginTriage(t, kind) {
    if (!troubleGoesToRequester(t)) return false;
    const parent = t.requester.ticketId ? tickets.get(t.requester.ticketId) : undefined;
    if (t.requester.ticketId ? !parent || parent.ended : !store.get(t.requester.botId)) return false;
    return tickets.beginTriage(t.id, kind);
  }

  /** Whether a ticket is a sub-task: its trouble is its parent task's, and never posted in a chat by itself. */
  const isSubTask = (t) => Boolean(t.parentId || t.requester?.ticketId);
  /** The task a sub-task works for, unless it was pruned. */
  const parentTask = (t) => tickets.get(t.requester?.ticketId ?? t.parentId);
  /** Blocked, failed or stalled, whoever deals with it. */
  const inTrouble = (t) => ['failed', 'stalled'].includes(stageOf(t));

  /**
   * Whether what a task was for is over (#78): its parent task has ended, or its request is done or dropped.
   * Not for a task taken up again since: a sub-task the person wrote to or retried, a request's task that was reopened.
   */
  function isMoot(t) {
    if (isSubTask(t)) {
      const parent = parentTask(t);
      return (!parent || Boolean(parent.ended)) && (t.lastHumanAt ?? 0) <= (parent?.ended.at ?? 0);
    }
    const n = needOfTicket(t);
    if (!n || !['done', 'stopped'].includes(needStatusOf(n).status)) return false;
    return !n.closed || (Boolean(t.ended) && t.ended.at <= n.closed.at);
  }

  /**
   * Why the person need not deal with a task's trouble: `bot`, the bot that asked does (#68), which for a sub-task
   * is its parent task as long as that is open; `over`, nobody needs to any more (`isMoot`). '' when it is
   * theirs, or there is none. A request in trouble shows through its own tasks, so these stay quiet (#78).
   */
  function troubleCover(t) {
    if (inTrouble(t) && isMoot(t)) return 'over';
    if (triaging(t)) return 'bot';
    const parent = inTrouble(t) && isSubTask(t) ? parentTask(t) : undefined;
    return parent && !parent.ended ? 'bot' : '';
  }

  /**
   * Stop those of `list` that are sub-tasks in trouble whose parent task is over (#78): nobody is left to deal with
   * them. Theirs stop with them (`ticketEnded`). One at work goes on, and so does one that waits for the person's answer.
   */
  function stopLeftBehind(list) {
    for (const t of list) {
      if (!t.ended && isSubTask(t) && inTrouble(t) && isMoot(t) && !askingIn(t.sessionId)) endTicket(t, { by: 'system', outcome: 'stopped' });
    }
  }

  /** Tell whoever asked that a task failed or stalled; the person too, when that bot is not (or no longer) the one to deal with it. */
  async function tellTrouble(t, text, key) {
    if (t.requester?.kind !== 'session') return;
    if (!triaging(t)) {
      // It had its goes at this one: the person hears of it now, and the bot only reads that they did.
      if (troubleGoesToRequester(t) && !isSubTask(t) && store.get(t.requester.botId) && (await escalate(t.id))) return;
      await notifyRequester(t, text, { key });
      return;
    }
    if (!(await notifyRequester(t, text, { key, triage: true }))) await escalate(t.id);
  }

  /** Whether the bot that asked said something itself, since it read of the trouble, where the task came from. */
  function spokeOf(t) {
    const key = t.showIn || t.origin?.threadKey;
    const since = t.triage?.readAt;
    if (!key || !since) return false;
    const main = isPanelThread(key) && !panelTopicOf(key);
    return store.messages({ bot: t.requester.botId, limit: 200 }).some((m) => m.kind === 'reply' && m.from === t.requester.botId && Number(m.at) >= since && !m.notSent && !m.error && (m.thread ? m.thread === key : main));
  }

  /**
   * The person hears of a task's trouble, once per problem: the report (or the error) goes where the
   * task came from, and the task needs them from now on. `asked`: the bot that asked passes it on
   * itself; else it gets a note that does not wake it. Returns `{where}` when it was shown there.
   * A sub-task's stays with its parent task, and of one whose request was marked done or dropped they hear
   * nothing (#78); a part that fails once the others are done is told here, as the request then counts as done.
   */
  async function escalate(id, { asked = false } = {}) {
    const t = tickets.get(id);
    if (!t || (t.triage?.escalatedAt && !triaging(t))) return null;
    const stage = stageOf(t);
    if ((stage !== 'failed' && stage !== 'stalled') || (!asked && needOfTicket(t)?.closed && isMoot(t))) {
      if (triaging(t)) tickets.patch(id, { triage: { ...t.triage, open: false } });
      return null;
    }
    const at = nowMs();
    const base = t.triage ?? { at, kind: stage };
    const last = t.reports.at(-1);
    const blocked = !t.ended && last?.status === 'blocked' && stage === 'failed';
    // An error the bot told of in its own words is not posted again; what a blocked worker wrote always is.
    const spoken = !blocked && !asked && spokeOf(t);
    const report = blocked ? last : { at, status: 'blocked', text: troubleText(t, { zh: zhBot(store.get(t.botId) ?? {}) }) };
    const shown = isSubTask(t) || spoken ? null : showReport(t, report);
    tickets.patch(id, { triage: { ...base, open: false, rounds: MAX_TRIAGE, escalatedAt: at, ...(shown || spoken ? { told: true } : {}) } });
    if (shown && !asked) await notifyRequester(t, shownNoticeText(t, report, { ...cardCtx(), where: shown.where }), { mode: 'inject', key: `shown:${t.id}:trouble:${at}` });
    return shown;
  }

  /**
   * Work opened since the bot read of a task's trouble, for the same request (or by the same parent
   * task): it may stand in for the task, or find out what it lacks.
   */
  function standIns(t) {
    const since = t.triage?.readAt;
    // Read from the tool call that opened it, the same turn may simply hand out other parts.
    if (!since || !t.triage.key) return [];
    if (isSubTask(t)) return tickets.children(t.requester.ticketId ?? t.parentId).filter((x) => x.id !== t.id && x.createdAt >= since);
    const need = needOfTicket(t)?.id;
    return need ? tickets.list({}).filter((x) => x.id !== t.id && x.createdAt >= since && x.requester?.botId === t.requester.botId && needOfTicket(x)?.id === need) : [];
  }

  /** Look at a task whose trouble its requester has: leave it while other work for it goes on, end one that was replaced, else tell the person. */
  async function settleTriage(t) {
    const others = standIns(t);
    if (others.some((x) => !x.ended && !['failed', 'stalled'].includes(stageOf(x)))) return;
    if (t.ended && others.some((x) => x.ended?.outcome === 'done')) {
      endTicket(t, { by: 'requester', outcome: 'stopped' });
      return;
    }
    await escalate(t.id);
  }

  /** The conversation of a bot that asked went idle: what it read about and did not deal with goes to the person. */
  function triageIdle(sessionId) {
    if (!sessionId) return;
    for (const t of tickets.list({ archived: false })) {
      if (triaging(t) && t.triage.readAt && t.triage.session === sessionId) void settleTriage(t).catch((error) => ctx.logger?.warn?.(`bots: trouble of task ${t.id}: ${error?.message ?? error}`));
    }
  }

  /** The watchdog's part: trouble nobody dealt with within `minutes` goes to the person. */
  async function triageOverdue(minutes, now) {
    for (const t of tickets.list({ archived: false })) {
      if (!triaging(t) || now - t.triage.at < minutes * 60_000) continue;
      // A parent task still at work may go on without the sub-task.
      if (isSubTask(t) && agentStatusOf(tickets.get(t.requester.ticketId)?.sessionId) === 'running') continue;
      await settleTriage(t);
    }
  }

  /**
   * A ticket ended (done, stopped, failed, canceled; by anyone): its slot frees for the next queued one, its
   * sub-tasks in trouble stop, and its bot's memory summary runs now, or after the run still being
   * recorded in its Session.
   */
  function ticketEnded(t) {
    slots.release(t.id);
    // Messages still waiting for a slot were for work that is over now.
    if (parkedOf(t).length) tickets.patch(t.id, { parked: undefined });
    stopLeftBehind(tickets.children(t.id));
    void pump();
    // Its isolated worktree goes back once nothing in it is unique (Bots 0.27); unique work keeps it.
    cleanupWorktreeOf(t);
    // Its project's own folder may return to main now that the task is over (Bots 0.28): ff-only, guarded.
    if (t.projectId) returnProjectToMainIfSafe(projects.get(t.projectId));
    if (!(t.sessionId && openTasks.has(t.sessionId))) reflectTicket(t);
  }

  /** Drop a task's worktree when it holds nothing unique (clean, merged); keep it when it does. */
  function cleanupWorktreeOf(t) {
    const wt = t.worktree;
    if (!wt || wt.isolated === false || wt.removedAt || !wt.path) return;
    try {
      const res = cleanupTaskWorktree({ repoRoot: wt.repoRoot, path: wt.path, base: wt.base ?? null });
      if (res.removed) tickets.patch(t.id, { worktree: { ...wt, removedAt: nowMs() } });
    } catch (error) {
      ctx.logger?.warn?.(`bots: the worktree of task ${t.id} was not cleaned: ${error?.message ?? error}`);
    }
  }

  /**
   * Return one project's main checkout to `main` when it is safe (Bots 0.28): the worktree isolation
   * branches tasks from `origin/main`, but people still read the project folder itself, so it should sit
   * on the trunk and be fast-forwarded to it. Guarded in `ensureProjectOnMain`: a dirty folder, one
   * with a merge/rebase under way, one whose `main` is checked out elsewhere, or one that is itself a
   * task worktree, is left alone and only warned about — never forced, never reset.
   */
  function returnProjectToMainIfSafe(p, { fetch = true } = {}) {
    if (!p || !p.dir || !isDirectory(p.dir)) return;
    // A task that is working directly in this folder (isolated worktrees are elsewhere; an older task
    // with no worktree record works here too) would have its branch moved under it: leave the folder be.
    if (tickets.open().some((t) => t.projectId === p.id && stageOf(t) === 'working' && ticketFolder(t) === p.dir)) return;
    try {
      const res = ensureProjectOnMain({ repoRoot: p.dir, fetch });
      if (res.switched || res.advanced) ctx.logger?.info?.(`bots: project ${p.key} folder on main${res.advanced ? ' (fast-forwarded)' : ''}${res.switched && res.from ? ` (was ${res.from})` : ''}`);
      else if (['dirty', 'operation-in-progress', 'main-in-use', 'not-fast-forward', 'worktree-list-failed'].includes(res.reason)) ctx.logger?.warn?.(`bots: project ${p.key} folder not returned to main: ${res.reason}${res.from ? ` (on ${res.from})` : ''}`);
    } catch (error) {
      ctx.logger?.warn?.(`bots: returning project ${p.key} folder to main: ${error?.message ?? error}`);
    }
  }
  /** Every project's folder may return to main (startup pass and the 5-minute watchdog, when idle-ish). */
  function ensureProjectsOnMain({ fetch = true } = {}) {
    for (const p of projects.list()) returnProjectToMainIfSafe(p, { fetch });
  }

  /**
   * Where a ticket's own lines go in the panel (Bots 0.9): a ticket that came from a panel topic
   * logs its delegation, the messages added to it and its notices into that topic, in the chat of
   * the bot that asked. Others log as in 0.8 (`{}`).
   */
  const topicFieldsOf = (t) => {
    const key = t?.origin?.threadKey;
    const topic = key ? panelTopicOf(key) : '';
    return topic ? { chat: t.requester?.botId ?? t.botId, thread: key, topic } : {};
  };

  /** Who may add to a ticket from `sessionId`: its requester (or the requesting bot from its current home), or the router. */
  function mayAppend(t, sender, sessionId) {
    const r = t.requester ?? {};
    if (r.sessionId === sessionId) return true;
    // The asking bot's home, or a thread of it (Bots 0.10): the person may carry a task on there.
    if (sender && r.botId === sender.id && !r.ticketId && isHomeOf(sender, sessionId)) return true;
    return Boolean(sender) && isRouterHome(sender, sessionId);
  }

  /**
   * Add a message to a ticket: from its requester (a bot), or from a person (`human`: the panel, or a
   * follow-up on one of its chat Threads, which brings its `header` line and `chat` details for the
   * timeline, and a delivery `key`). An ended ticket is opened again unless it is archived, or a
   * person stopped it and this is not a person asking (`force`). A ticket still queued keeps the
   * text for its assignment. A started one gets it once it holds a worker slot (a person's message may
   * take the extra one); until then it waits on the ticket. A message whose `key` was delivered (or
   * parked) already changes nothing: a replay after a restart neither reopens nor wakes the ticket.
   * `from` (`{via: 'hook', who}`): the hook that filed its card wrote it (Bots 0.34). It is nobody's answer:
   * a question the bot asked still waits for the person, and it takes no extra slot.
   */
  async function appendToTicket(t, text, { sender = null, senderSessionId = '', human = false, from = null, force = false, addAsk = true, header = '', context = '', chat = null, key = '', logged = false, images: refs = [], files = [] } = {}) {
    const body = String(text ?? '').trim();
    if (body === '' && !refs.length && !files.length) throw new Error('text must not be empty');
    if (t.archivedAt) throw new Error(`task ${t.id} is archived; open a new task instead`);
    if (key && t.sessionId) {
      await loadHistory(t.sessionId);
      const live = agents()?.get?.(t.sessionId) ?? { session: { id: t.sessionId } };
      if (holds(live, `${MESSAGE_PREFIX}${key}`) || parkedOf(tickets.get(t.id) ?? t).some((m) => m.key === key)) return tickets.get(t.id) ?? t;
    }
    if (sender && t.botId !== sender.id) {
      const target = store.get(t.botId);
      if (target && !admitPair(sender.id, target.id)) throw pairRefusal(sender, target);
    }
    let cur = t;
    if (cur.ended) {
      const back = tickets.resume(cur.id, { force });
      if (back === null) {
        const how = t.ended?.outcome === 'canceled' ? 'canceled' : 'stopped';
        throw new Error(`task ${t.id} was ${how} by the user; it stays ${how} (open a new task if the work is still wanted)`);
      }
      cur = back ?? cur;
    }
    cur = tickets.touch(cur.id, human ? { human: true } : from ? {} : { requester: true }) ?? cur;
    // The person's own words to a task (a chat follow-up, the panel's task box) join its need (Bots 0.11).
    if ((human || from) && !sender && addAsk) {
      try {
        const n = needOfTicket(cur);
        if (n) needs.addAsks(n.id, [{ ...(key ? { id: key } : {}), at: nowMs(), text: body, ...(from ?? {}), ...(chat?.kind ? { via: chat.kind } : {}), ...(chat?.who ? { who: chat.who } : {}) }]);
      } catch {
        // The need is a view; the message goes on.
      }
    }
    const who = sender ? `@${sender.handle} (${sender.name})` : from ? hookPhrase(from.who) : 'the user';
    if (!cur.startedAt) {
      // Images go with the task's assignment, after those it had.
      const more = refs.length ? { images: idList([...(cur.images ?? []), ...refs.map((r) => r.attachmentId)]).slice(-MAX_MESSAGE_IMAGES) } : {};
      // So do the files it references.
      if (files.length) more.files = fileRefs([...(cur.files ?? []), ...files]);
      cur = tickets.patch(cur.id, { text: `${cur.text}\n\n--- Added by ${who} ---\n${body || wordless(refs)}${context ? `\n\n${context}` : ''}`, ...more }) ?? cur;
      void pump();
      return cur;
    }
    const content = [
      ...(from ? [{ type: 'text', text: `${capital(who)} added this to task ${cur.id}. ${HOOK_NOTE}` }] : []),
      ...(sender
        ? [
            { type: 'text', text: `Bot message from ${who} about task ${cur.id}:` },
            { type: 'text', text: `${body || wordless(refs)}\n\n(Answer in a report: bot_send_message with a status, without "to".)` },
          ]
        : header
          ? [
              { type: 'text', text: header },
              ...(body ? [{ type: 'text', text: body }] : []),
              // What the person answers or the topic they write in, read from the chat app.
              ...(context ? [{ type: 'text', text: context }] : []),
            ]
          : body
            ? [{ type: 'text', text: body }]
            : []),
      ...fileBlocks(files),
      ...imageBlocks(refs),
    ];
    // A person's follow-up may take the extra slot (new work cannot crowd it out); a bot's may not.
    await toTicket(cur, { content, source: sender && senderSessionId ? { kind: 'agent-message', form: 'relay', senderSessionId } : from ? { kind: 'agent-message', form: 'relay' } : { kind: 'user' }, key: key || `msg:${cur.id}:${randomUUID()}`, human: human && !sender });
    // A panel message is in the timeline already (logged when it was sent).
    if (logged) return tickets.get(cur.id) ?? cur;
    // `added`: this adds to a task opened earlier, so the chat shows its own words, not the task again.
    store.log(
      chat
        ? { from: 'user', to: cur.botId, text: body, kind: 'user', via: chat.kind, ...(chat.who ? { who: chat.who } : {}), ...(chat.threadKey ? { thread: chat.threadKey } : {}), ticket: cur.id, ...imageIdsOf(refs), ...filesOf(files) }
        : { from: sender ? sender.id : 'user', to: cur.botId, text: body, kind: 'dm', ticket: cur.id, added: true, ...topicFieldsOf(cur), ...imageIdsOf(refs), ...filesOf(files) },
    );
    return tickets.get(cur.id) ?? cur;
  }

  /**
   * Open a ticket for `target`, asked from `senderSessionId` (a bot's home or a ticket Session),
   * and start it when a slot is free. Returns the ticket; a start that failed shows as stage `failed`.
   * A sub-task works on its parent's project (Bots 0.12), another on `projectId`; `onCreate(t)` runs
   * once the ticket exists and before it starts (the dispatcher counts it toward a need there, which
   * may file it under a project).
   */
  async function openTicket(sender, target, text, senderSessionId, { title, thread: chosen, relay = false, projectId = '', onCreate = null, images: refs = [], files = [] } = {}) {
    const body = String(text ?? '').trim();
    if (body === '') throw new Error('text must not be empty');
    // The dispatcher only hands out (Bots 0.10; 0.9 let it hand work to itself): the work goes to a teammate.
    if (sender.id === target.id) {
      throw new Error(
        isRouterHome(sender, senderSessionId)
          ? 'you are the dispatcher: hand the work to a teammate, the closest fit (any of them can look things up and write); answer yourself only from what you already know'
          : 'a bot cannot message itself',
      );
    }
    // Nor does it take tasks from its teammates (0.10.1): their messages go into its conversation (bot_send_message).
    if (isRouter(target)) throw new Error(`@${target.handle} is the dispatcher and takes no tasks; message it without a task, or give the work to the teammate who does it`);
    if (!service(ctx, 'sessionController')) throw new Error('tasks need the Web profile (no session controller here)');
    const parent = ticketOf(senderSessionId);
    const { origin, thread } = originOfTurn(senderSessionId, chosen);
    if (!admitPair(sender.id, target.id)) throw pairRefusal(sender, target);
    const t = tickets.create({
      title,
      text: body,
      botId: target.id,
      requester: { kind: 'session', sessionId: senderSessionId, botId: sender.id, ...(parent ? { ticketId: parent.id } : {}) },
      origin,
      threads: thread ? [thread] : [],
      relay,
      projectId: parent?.projectId || projectId,
      images: refs.map((r) => r.attachmentId),
      files,
    });
    store.log({ from: sender.id, to: target.id, text: body, kind: 'dm', ticket: t.id, ...topicFieldsOf(t), ...imageIdsOf(refs), ...filesOf(files) });
    if (onCreate) {
      try {
        onCreate(t);
      } catch (error) {
        ctx.logger?.warn?.(`bots: task ${t.id}: ${error?.message ?? error}`);
      }
    }
    quietFailures.add(t.id);
    try {
      await pump();
    } finally {
      quietFailures.delete(t.id);
    }
    return tickets.get(t.id) ?? t;
  }

  /** Relayed `done` report delivery id → the need completion round it finished, until the requester takes the relay. */
  const relayedCompletions = new Map();
  function rememberRelayedCompletion(key, value) {
    relayedCompletions.set(key, value);
    if (relayedCompletions.size > 500) {
      const oldest = relayedCompletions.keys().next().value;
      if (oldest !== undefined) relayedCompletions.delete(oldest);
    }
  }

  /** Format structured choices as a numbered list for chat apps that cannot render buttons. */
  const formatReportOptions = (options) =>
    Array.isArray(options) && options.length
      ? options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`).join('\n')
      : '';

  /** A worker reports on its ticket. `progress` is only recorded; the rest reach the requester. */
  async function reportTicket(t, status, text, { options, multiSelect = false } = {}) {
    if (!REPORT_STATUSES.includes(status)) throw new Error('a report to whoever asked needs a status: progress, done, blocked or question');
    const body = String(text ?? '').trim();
    if (body === '') throw new Error('text must not be empty');
    if (t.archivedAt) throw new Error(`task ${t.id} is archived; nobody reads reports on it`);
    const wasOpen = !t.ended;
    // A person wrote to the task while it worked, and the worker has not read it yet (Bots 0.14): its
    // `done` is passed on, but the task stays open for that message, so the answer to it reaches them too.
    const waits = status === 'done' && wasOpen && personWaits(t);
    // Track whether a top-level task's final `done` report transitions its need into a new completion round.
    const prevNeed = status === 'done' && wasOpen && !waits && !t.parentId ? needOfTicket(t) : undefined;
    const prevCompletion = prevNeed?.completion ?? 0;
    // The files its worker handed over since its last report go with this one (Bots 0.22); an update only keeps them waiting.
    const files = status === 'progress' ? [] : ticketFiles.get(t.id) ?? [];
    if (files.length) ticketFiles.delete(t.id);
    const next = tickets.addReport(t.id, { status, text: body, files, options, multiSelect }, { keepOpen: waits });
    const index = next.reports.length - 1;
    const report = next.reports[index];
    const doneNeed = prevNeed ? needOfTicket(next) : undefined;
    const completed =
      doneNeed && doneNeed.id === prevNeed.id && doneNeed.completion && doneNeed.completion !== prevCompletion && awaitingReview(doneNeed, needStatusOf(doneNeed).status)
        ? { need: doneNeed.id, completion: doneNeed.completion }
        : null;
    let relayed = false;
    // An ended task's late words, or a sub-task's report to a task that has ended since, wake no one:
    // they are kept on the task (its reports) and the panel shows them.
    const parent = next.requester?.ticketId ? tickets.get(next.requester.ticketId) : undefined;
    const unread = !wasOpen ? 'ended' : next.requester?.ticketId && (!parent || parent.ended) ? 'parent' : '';
    // Bots 0.9: the person reads it as it is, where the task came from; whoever asked is told without waking.
    // A blocked one goes to the bot that asked first (#68), and to the person when that bot had its goes at it.
    const inTriage = status === 'blocked' && !unread && beginTriage(next, 'blocked');
    const pastTriage = status === 'blocked' && !unread && !inTriage && troubleGoesToRequester(next) && !isSubTask(next);
    let shown = status !== 'progress' && !unread && !inTriage && (reportsGoDirect(next) || pastTriage) ? showReport(next, report, completed) : null;
    if (pastTriage) tickets.patch(next.id, { triage: { ...(next.triage ?? { at: report.at, kind: 'blocked' }), open: false, rounds: MAX_TRIAGE, escalatedAt: report.at, ...(shown ? { told: true } : {}) } });
    if (shown) {
      relayed = true;
      if (next.requester?.kind === 'session') {
        await notifyRequester(next, shownNoticeText(next, report, { ...cardCtx(), where: shown.where }), { mode: 'inject', key: `shown:${next.id}:${index}:${report.at}` });
      }
    } else if (status !== 'progress' && !unread) {
      store.log({ from: next.botId, to: next.requester?.botId ?? 'user', text: body, kind: 'dm', ticket: next.id, status, ...topicFieldsOf(next), ...deliveredField(report.files) });
      // A ticket the user asked for has no Session to tell: the panel shows it (attention).
      if (next.requester?.kind === 'session') {
        // The requester's turn takes this ticket's origin Thread as an input when the relay arrives in it
        // (its `user/message`, see RELAY_KINDS below), not here: a turn ending in between would lose it.
        const relayKey = `report:${next.id}:${index}:${report.at}`;
        if (completed) rememberRelayedCompletion(`${MESSAGE_PREFIX}${relayKey}`, { ...completed, ticket: next.id, threadKey: next.origin?.threadKey || '' });
        relayed = await notifyRequester(next, reportRelayText(next, report, cardCtx()), { key: relayKey, triage: inTriage });
        if (!relayed && inTriage) shown = await escalate(next.id);
        if (!relayed && completed) relayedCompletions.delete(`${MESSAGE_PREFIX}${relayKey}`);
      }
    }
    if (status === 'done' && wasOpen && !waits) ticketEnded(next);
    return { ticket: next, relayed, ...(shown ? { shown } : {}), ...(unread ? { unread, ...(parent ? { parent: parent.id } : {}) } : {}), ...(waits ? { waits: true } : {}) };
  }

  /** A person's message to a ticket that its worker has not read yet: parked for a slot, or pending in its conversation. */
  function personWaits(t) {
    if (parkedOf(t).some((m) => m.human)) return true;
    const agent = t.sessionId ? agents()?.get?.(t.sessionId) : null;
    return pendingOf(agent).some((m) => m?.source?.kind === 'user');
  }

  /**
   * Post a worker's report where its task came from (Bots 0.9): a panel topic (or the panel as a
   * whole, for a task from before topics) shows it in the chat of the bot that asked; a chat Thread
   * gets it through that chat's app, signed with the worker's name when the worker is not the one
   * the chat belongs to. Returns `{where}` (how the place reads), or null when it cannot be reached
   * (the report then goes to whoever asked, as in 0.8).
   */
  function showReport(t, report, delivery = null) {
    // Where the person carries the task on (a thread opened on it, Bots 0.10), else where it came from.
    const key = t.showIn || t.origin?.threadKey;
    if (!key) return null;
    const worker = store.get(t.botId);
    const owner = t.requester?.botId ? store.get(t.requester.botId) : undefined;
    const chat = owner?.id ?? t.botId;
    const body = String(report.text ?? '').trim();
    const extra = {
      ...(delivery ? { delivery } : {}),
      ...(report.status === 'question' && report.options?.length ? { options: report.options, ...(report.multiSelect ? { multiSelect: true } : {}), reportAt: report.at } : {}),
    };
    if (isPanelThread(key)) {
      const topic = panelTopicOf(key);
      store.log({ from: t.botId, to: 'user', chat, text: body, kind: 'reply', thread: key, ...(topic ? { topic } : {}), ticket: t.id, status: report.status, ...deliveredField(report.files), ...extra });
      return { where: threadLabel({ threadKey: key, ...(topic ? { threadTitle: store.message(topic)?.text } : {}) }) };
    }
    const choicesText = report.status === 'question' ? formatReportOptions(report.options) : '';
    const chatBody = choicesText ? `${body}\n\n${choicesText}` : body;
    const signed = worker && owner && worker.id !== owner.id ? `【${worker.name}】\n${chatBody}` : chatBody;
    let sent = null;
    try {
      // The files the worker handed over go with it, to a chat app that takes files (Bots 0.25.4).
      sent = channels.post({ thread: key }, signed, { replyTo: t.origin?.replyTo ?? '', typingOf: t.sessionId ?? '', files: report.files ?? [] });
    } catch (error) {
      ctx.logger?.warn?.(`bots: the report on task ${t.id} was not posted to its chat: ${error?.message ?? error}`);
    }
    if (!sent) return null;
    store.log({ from: t.botId, to: 'user', chat, text: body, kind: 'reply', via: sent.kind, thread: key, ticket: t.id, status: report.status, ...deliveredField(report.files), ...extra });
    return { where: tickets.thread(key)?.label ?? threadLabel(sent) };
  }

  /** A person (the panel) or the requester ends a ticket (stop, or close as done); either cancels its running turn. */
  function endTicket(t, { by, outcome, error }) {
    const wasOpen = !t.ended;
    const next = tickets.end(t.id, { by, outcome, ...(error ? { error } : {}) });
    if (next.sessionId) {
      activity.clear(next.sessionId);
      try {
        agents()?.get?.(next.sessionId)?.cancel?.(by === 'user' ? { kind: 'user' } : { kind: 'hook', reason: `bots: task ${t.id} ${outcome === 'done' ? 'closed' : outcome}` });
      } catch {
        // Nothing running.
      }
    }
    if (wasOpen) ticketEnded(next);
    else slots.release(next.id);
    // The requester learns of it next time it works; it need not wake for it.
    if (by === 'user' && next.requester?.kind === 'session') {
      const verb = outcome === 'done' ? 'Closed' : outcome === 'canceled' ? 'Canceled' : 'Stopped';
      void notifyRequester(next, `[${verb}] The user ${verb.toLowerCase()} task ${next.id} (${handleOf(next.botId)}: ${next.title}).`, { mode: 'inject', key: `ended:${next.id}:${next.ended.at}` });
    }
    return next;
  }

  /**
   * Cancel a task on purpose (the user, or the requester): stop it and every open sub-task it opened,
   * record who canceled it (the newest end wins), release their worker slots via {@link endTicket}, and
   * let the requester know. `canceled` stays distinct from `stopped`/`stalled`, is settled for the
   * watchdog, and is never auto-retried.
   * @returns {object} the canceled ticket (its subtree canceled too)
   */
  function cancelTicket(t, { by = 'user' } = {}) {
    const next = endTicket(t, { by, outcome: 'canceled' });
    for (const child of tickets.children(t.id)) {
      if (!child.ended) cancelTicket(child, { by });
    }
    return next;
  }

  /**
   * A retry: open the ticket again and hand the assignment over afresh. From the panel (`by`
   * 'user', even one the user stopped), or from the requester (`sender`, a bot, with its Session);
   * a requester cannot retry a ticket the user stopped.
   */
  async function retryTicket(t, { sender = null, senderSessionId = '' } = {}) {
    const back = tickets.resume(t.id, { force: !sender });
    if (back === null && sender && !t.archivedAt) {
      const how = t.ended?.outcome === 'canceled' ? 'canceled' : 'stopped';
      throw new Error(`task ${t.id} was ${how} by the user; it stays ${how} (open a new task if the work is still wanted)`);
    }
    if (!back) throw new Error(`task ${t.id} is archived; open a new task instead`);
    tickets.touch(back.id, sender ? { requester: true } : { human: true });
    if (!back.startedAt) {
      await pump();
      return tickets.get(back.id) ?? back;
    }
    const who = sender ? `@${sender.handle}` : 'The user';
    const note = `[Retry] ${who} asked you to take task ${back.id} up again. Check what is already done before you repeat anything, then go on and report as usual.\n\n${assignmentText(back, cardCtx())}`;
    const source = sender && senderSessionId ? { kind: 'agent-message', form: 'relay', senderSessionId } : { kind: 'user' };
    // A person's retry may take the extra slot; the requester's waits for a free one like new work.
    await toTicket(back, { content: [{ type: 'text', text: note }], source, key: `retry:${back.id}:${back.updatedAt}`, human: !sender });
    return tickets.get(back.id) ?? back;
  }

  /** A ticket Session went idle: a ticket that waits on others (question, blocked, stalled) gives its slot back. */
  function ticketIdle(t) {
    if (!t || t.ended) return;
    const stage = stageOf(t);
    if ((stage === 'question' || stage === 'failed' || stage === 'stalled') && slots.release(t.id)) {
      void pump();
      return;
    }
    // A parent idle while its open sub-tasks have not reported yet is not working: release its worker
    // slot so the sub-tasks can run. It re-acquires one when a sub-task reports (see notifyRequester).
    // Without this, several parents could hold every slot while waiting on children that need one — a
    // deadlock in which the cards sit on "running" for hours (issue #5 / DB-10).
    if (stage === 'working' && tickets.children(t.id).some((c) => !c.ended) && slots.release(t.id)) void pump();
  }

  // --- the task watchdog (PLAN-0.8 §4.5): deterministic rules from lib/watchdog.mjs ---------------
  // `offline` means the Session is not in the live registry (gone after a restart, a crash or eviction):
  // nothing is left to report, so the watchdog must heal the ticket instead of treating it as merely idle.
  const agentStatusOf = (sessionId) => {
    if (!sessionId) return 'offline';
    const live = agents();
    if (!live?.get) return 'idle'; // cannot tell (no agent registry): never declare a Session dead on a guess
    const a = live.get(sessionId);
    if (!a) return 'offline';
    return a.status === 'running' ? 'running' : 'idle';
  };

  /**
   * What keeps a ticket Session busy in the background: its shell jobs still running (Harness
   * `jobs.list`) and its subagents still running (`subagents.listChildren`, or `listDescendants` as
   * Harness 0.2.2 has it). Nothing is waited for; a service that is missing counts nothing.
   */
  async function backgroundOf(sessionId) {
    let n = 0;
    const jobs = service(ctx, 'jobs');
    try {
      if (typeof jobs?.list === 'function') n += (jobs.list(sessionId) ?? []).filter((j) => j?.owner === sessionId && (j.status === 'running' || j.status === 'stopping')).length;
    } catch {
      // No job registry view for this Session.
    }
    const subagents = service(ctx, 'subagents');
    try {
      const list = typeof subagents?.listChildren === 'function' ? subagents.listChildren.bind(subagents) : typeof subagents?.listDescendants === 'function' ? subagents.listDescendants.bind(subagents) : null;
      if (list) n += ((await list(sessionId, AbortSignal.timeout(5000))) ?? []).filter((c) => c && c.kind !== 'diagnostic' && c.activity === 'running').length;
    } catch {
      // A catalog that cannot be read counts nothing.
    }
    return n;
  }

  /** Sub-tasks of a ticket still working (or waiting for a slot): it waits for their reports. */
  const childrenAtWork = (t) => tickets.children(t.id).filter((c) => ['working', 'queued'].includes(stageOf(c))).length;

  /**
   * What an open ticket's conversation does right now (`RunState` in lib/cards.mjs), for the bots that
   * look (`bot_list`, `bot_recall`): its stage stays `working` when the conversation stopped without a
   * report. undefined for a ticket that has ended or is queued (its stage says so).
   */
  async function runStateOf(t) {
    if (!t?.sessionId || t.ended) return undefined;
    const at = Math.max(Number(t.lastEventAt) || 0, Number(t.startedAt) || 0) || undefined;
    const asked = [...asks.values()].filter((a) => a.sessionId === t.sessionId);
    // A question past its timed wait (`continued`) holds nothing up: the turn goes on without the answer.
    if (asked.some((a) => !a.continued)) return { state: 'waiting_person', at };
    if (agentStatusOf(t.sessionId) === 'running') return { state: 'running', at };
    if (stageOf(t) === 'queued') return undefined;
    if (retryTimers.has(t.id)) return { state: 'retrying', at };
    if ((await backgroundOf(t.sessionId)) > 0) return { state: 'background', at };
    if (childrenAtWork(t) > 0) return { state: 'waiting_subtasks', at };
    return { state: asked.length ? 'waiting_person' : 'idle', at };
  }

  /** The time a bot's home last spoke to a person (a reply in the timeline), for reminders. */
  function lastReplyAt(botId) {
    const rows = store.messages({ bot: botId, limit: 2000 });
    // Plain text that reached no chat (`notSent`: the turn had several) told nobody, nor did the notice of a failed turn.
    for (let i = rows.length - 1; i >= 0; i -= 1) if (rows[i].from === botId && rows[i].kind === 'reply' && !rows[i].notSent && !rows[i].error) return Number(rows[i].at) || 0;
    return 0;
  }

  /**
   * Mark a working ticket `stalled`, tell its requester, and give its slot back. `orphaned` says the
   * worker Session is gone and never reported (a restart or crash left it hanging as "running"), as
   * opposed to a live Session that was quiet after a status check.
   */
  async function stallTicket(t, now, { orphaned = false } = {}) {
    const reason = orphaned ? 'its conversation stopped without reporting' : undefined;
    const stalled = tickets.patch(t.id, { stalledAt: now, ...(reason ? { error: reason } : {}) });
    store.log({ from: t.botId, to: t.requester?.botId ?? 'user', text: orphaned ? `Task ${t.id} stalled: its conversation is gone and it never reported.` : `Task ${t.id} stalled: no report after a status check.`, kind: 'dm', ticket: t.id, status: 'stalled', ...topicFieldsOf(t) });
    if (slots.release(t.id)) void pump();
    // The bot that asked hears first (#68); the person reads it once that bot had its goes (triage).
    await tellTrouble(stalled, stalledNoticeText(stalled, cardCtx()), `stalled:${t.id}:${now}`);
  }

  /**
   * Startup self-heal (DB-10): a `working` ticket whose Session is gone (offline) and that has no
   * background work and never reported is stalled at once, so the card stops showing "running" for
   * a conversation that no longer exists. Live-but-idle Sessions are left to the regular watchdog.
   */
  async function reconcileOrphans(now = nowMs()) {
    const items = [];
    for (const t of tickets.open()) {
      if (stageOf(t) !== 'working' || askingIn(t.sessionId)) continue;
      if (agentStatusOf(t.sessionId) !== 'offline') continue;
      // Only a sub-task genuinely running is this dead ticket's background work. A child merely queued for a
      // slot cannot make progress while this dead parent holds one, so counting it as background would keep the
      // parent alive forever and starve the child — the DB-10 dead-session corner.
      const children = tickets.children(t.id).filter((c) => stageOf(c) === 'working').length;
      items.push({ ticket: t, stage: 'working', agentStatus: 'offline', backgroundJobs: children });
    }
    for (const action of checkTickets(items, {}, now)) {
      if (action.kind !== 'stall') continue;
      const t = tickets.get(action.ticketId);
      if (!t || t.ended) continue;
      try {
        beginTriage(t, 'stalled');
        await stallTicket(t, now, { orphaned: true });
      } catch (error) {
        ctx.logger?.warn?.(`bots: orphan check on task ${t.id}: ${error?.message ?? error}`);
      }
    }
  }

  /** One watchdog pass (the 5-minute sweep): status checks, stalls, and reminders for requesters with nothing left to wait for. */
  async function watch(now = nowMs()) {
    // Keep each project's own folder on main while the board is idle-ish (Bots 0.28); guarded, never
    // forced, and no network: the watchdog does not fetch (that stays to the explicit action and startup).
    ensureProjectsOnMain({ fetch: false });
    const stallMinutes = settings.get().tickets.stallMinutes;
    await triageOverdue(stallMinutes, now);
    const open = tickets.open();
    const items = [];
    for (const t of open) {
      // A ticket whose messages wait for a slot is `queued`: it is not judged until it has one. One
      // waiting for the person's answer to its question is not quiet either.
      const stage = stageOf(t);
      if (stage !== 'working' || askingIn(t.sessionId)) continue;
      const status = agentStatusOf(t.sessionId);
      // A sub-task still running is this ticket's background work too: it waits for its report. A child merely
      // queued for a slot counts only while the parent's Session is live (it yields its slot, ticketIdle). With
      // the Session gone, a queued child must not keep the dead ticket alive — it would starve on the very slot
      // the parent holds (the DB-10 dead-session corner).
      const childStages = tickets.children(t.id).map((c) => stageOf(c));
      const children = status === 'offline'
        ? childStages.filter((s) => s === 'working').length
        : childStages.filter((s) => s === 'working' || s === 'queued').length;
      items.push({ ticket: t, stage, agentStatus: status, backgroundJobs: children + (status === 'idle' && t.sessionId ? await backgroundOf(t.sessionId) : 0) });
    }
    for (const action of checkTickets(items, { stallMinutes }, now)) {
      const t = tickets.get(action.ticketId);
      if (!t || t.ended) continue;
      try {
        if (action.kind === 'nudge') {
          tickets.patch(t.id, { nudgedAt: now });
          await toTicket(t, { content: [{ type: 'text', text: nudgeText(t) }], source: sourceFrom(t.requester), key: `nudge:${t.id}:${now}` });
        } else {
          beginTriage(t, 'stalled');
          await stallTicket(t, now, { orphaned: action.orphaned === true });
        }
      } catch (error) {
        ctx.logger?.warn?.(`bots: watchdog on task ${t.id}: ${error?.message ?? error}`);
      }
    }
    // Requesters whose every task settled and who have said nothing since: one reminder per batch.
    const all = tickets.list({ archived: false });
    const facts = (sessionId) => {
      const asTicket = ticketOf(sessionId);
      // A task that has ended asks nothing more of anyone: it is not reminded.
      if (asTicket?.ended) return { status: 'idle', ended: true };
      const bot = botOfSession(sessionId);
      const mine = all.filter((x) => x.requester?.sessionId === sessionId);
      const remindedAt = Math.max(0, ...mine.map((x) => Number(x.remindedAt) || 0));
      const reportedAt = asTicket ? Number(asTicket.reports.at(-1)?.at) || 0 : bot ? lastReplyAt(bot.id) : 0;
      return { status: agents()?.get?.(sessionId) ? agentStatusOf(sessionId) : 'offline', reportedAt, remindedAt };
    };
    // A task that answers the person itself (Bots 0.9) leaves its requester nothing to pass on.
    // Nor does one whose trouble the person was told of (#68).
    const relayed = all.filter((t) => !reportsGoDirect(t) && !(t.triage?.told && ['failed', 'stalled'].includes(stageOf(t))));
    for (const r of requesterReminders(relayed.map((t) => ({ ticket: t, stage: stageOf(t) })), facts, now)) {
      const list = r.ticketIds.map((id) => tickets.get(id)).filter(Boolean);
      if (!list.length) continue;
      try {
        const key = `remind:${r.sessionId}:${now}`;
        reminded.set(`${MESSAGE_PREFIX}${key}`, list.map((t) => t.id));
        if (reminded.size > 200) reminded.delete(reminded.keys().next().value);
        if (await notifyRequester(list[0], reminderText(list, cardCtx()), { key })) {
          for (const t of list) tickets.patch(t.id, { remindedAt: now });
        }
      } catch (error) {
        ctx.logger?.warn?.(`bots: reminder for ${r.sessionId}: ${error?.message ?? error}`);
      }
    }
  }

  /** ticketId → the pending "continue" after a temporary error. Cleared on dispose. */
  const retryTimers = new Map();
  ctx.effect(() => () => {
    for (const timer of retryTimers.values()) clearTimer(timer);
    retryTimers.clear();
  }, 'bots: task retry timers');

  /**
   * A ticket Session's turn failed (`agent/error`). A temporary error (HTTP 408, 429, 5xx, a dropped
   * connection) gets a "continue" after 15, 30 and 60 s; then, or for any other error, the ticket
   * fails and its requester hears of it.
   */
  function ticketError(t, error) {
    if (!t || t.ended || retryTimers.has(t.id)) return;
    if (error?.name === 'AbortError') return; // stopped on purpose (Harness reports no cancellation here anyway)
    // Nothing to say, even after Harness's retries (some models end a turn with an empty answer after
    // a report): the turn ended quietly. The watchdog still asks a task that never reports.
    if (isEmptyResponse(error)) return;
    // A model failure is an `LlmError` whose `failure` holds the facts (`status`, `message`, `code`).
    const facts = error?.failure && typeof error.failure === 'object' ? error.failure : error;
    const reason = String(facts?.message ?? error?.message ?? error?.error?.message ?? (typeof error === 'string' ? error : '') ?? '').trim() || 'the model call failed';
    const delay = isTransient(facts) || isTransient(error) ? retryDelay(t.retries) : undefined;
    if (delay !== undefined) {
      const attempt = (t.retries ?? 0) + 1;
      const timer = setTimer(() => {
        retryTimers.delete(t.id);
        const cur = tickets.get(t.id);
        if (!cur || cur.ended || agentStatusOf(cur.sessionId) === 'running') return;
        tickets.patch(cur.id, { retries: attempt, error: reason });
        void toTicket(cur, { content: [{ type: 'text', text: retryText(cur, { attempt, error: reason }) }], source: sourceFrom(cur.requester), key: `continue:${cur.id}:${attempt}:${nowMs()}` }).catch((e) =>
          ctx.logger?.warn?.(`bots: retrying task ${cur.id}: ${e?.message ?? e}`),
        );
      }, delay);
      timer?.unref?.();
      retryTimers.set(t.id, timer);
      return;
    }
    beginTriage(t, 'failed');
    const failed = tickets.end(t.id, { by: 'system', outcome: 'failed', error: reason });
    if (!failed) return;
    store.log({ from: failed.botId, to: failed.requester?.botId ?? 'user', text: `Task ${failed.id} failed: ${reason}`, kind: 'dm', ticket: failed.id, status: 'failed', ...topicFieldsOf(failed) });
    ticketEnded(failed);
    void tellTrouble(failed, failedNoticeText(failed, cardCtx()), `failed:${failed.id}:${failed.ended.at}`);
  }
  ctx.on('agent/error', (payload) => {
    try {
      ticketError(ticketOf(payload?.agent?.session?.id), payload?.error);
    } catch (error) {
      ctx.logger?.warn?.(`bots: a task error: ${error?.message ?? error}`);
    }
  });
  // A ticket's background jobs starting or ending are events of that ticket (the watchdog's clock).
  ctx.inject?.(['jobs'], (scope) => {
    const jobs = scope?.jobs ?? service(scope, 'jobs');
    if (typeof jobs?.events?.subscribe !== 'function') return;
    const off = jobs.events.subscribe({ owners: 'all' }, (event) => {
      const owner = event?.job?.owner ?? event?.owner;
      const t = owner ? ticketOf(owner) : undefined;
      if (t && (event.type === 'registered' || event.type === 'settled')) tickets.touch(t.id);
    });
    if (typeof off !== 'function') return;
    if (typeof scope.effect === 'function') scope.effect(() => off, 'bots: task background jobs');
    else ctx.effect(() => off, 'bots: task background jobs');
  });

  /**
   * After a restart (PLAN-0.8 §4.5): a working ticket whose Session was in the middle of a turn
   * (its stored log ends inside a turn, or with the turn Harness closed as `interrupted` when it
   * resumed it), or holds input it never took, gets one recovery note: look before repeating
   * anything, then go on. A Session that had to be made anew gets its assignment again, and so does
   * one whose stored log holds no message at all (the assignment never landed). Idle tickets that
   * had reported stay as they are. The note's id names the interrupted turn, so a second restart
   * before it is read sends nothing new, while a recovery turn cut off again gets its own note.
   */
  async function recoverTickets() {
    if (!service(ctx, 'sessionController')) return;
    for (const id of workingAtStartup) {
      const t = tickets.get(id);
      if (!t?.sessionId || stageOf(t) !== 'working') continue;
      try {
        const events = await readHistory(t.sessionId);
        const info = {};
        const agent = await ticketAgent(t, info);
        const cur = tickets.get(t.id);
        if (!cur || stageOf(cur) !== 'working') continue;
        const pending = pendingOf(agent).length > 0;
        // The first event of the latest turn that did not end cleanly: one the log ends inside, or one
        // Harness closed as `interrupted` with no turn after it (none: the log ends after a clean turn).
        // A recovery turn cut off by a second restart is a turn of its own, so it gets a note of its own.
        let interrupted = null;
        let inTurn = false;
        let lastEnd = 0;
        (events ?? []).forEach((e, i) => {
          const seq = e?.seq ?? i;
          if (e?.type === 'turn/end') {
            lastEnd = seq;
            inTurn = false;
            if (e.data?.reason?.kind !== 'interrupted') interrupted = null;
          } else if (!inTurn && ['turn/start', 'user/message', 'assistant/message', 'tool/call', 'tool/result'].includes(e?.type)) {
            inTurn = true;
            interrupted = seq;
          }
        });
        // A stored log, read whole (shorter than the tail read), without a single message: the Session was
        // made and the start recorded, but the assignment never landed (Harness went down in between). Its
        // own id keeps one still in the inbox from doubling.
        const neverTook = Array.isArray(events) && events.length < HISTORY_TAIL && !events.some((e) => e?.type === 'user/message');
        if (info.created) {
          await sendTo(agent, { content: [{ type: 'text', text: `${recoveryNoteText(cur)}\n\n${assignmentText(cur, cardCtx())}` }, ...fileBlocks(cur.files), ...ticketImageBlocks(cur)], source: sourceFrom(cur.requester), mode: 'steer', key: `recover:${cur.id}:new` });
        } else if (neverTook) {
          await sendTo(agent, { content: [{ type: 'text', text: assignmentText(cur, cardCtx()) }, ...fileBlocks(cur.files), ...ticketImageBlocks(cur)], source: sourceFrom(cur.requester), mode: 'steer', key: `assign:${cur.id}` });
        } else if (interrupted !== null || pending) {
          const mark = interrupted !== null ? `t${interrupted}` : `p${lastEnd}`;
          await sendTo(agent, { content: [{ type: 'text', text: recoveryNoteText(cur) }], source: sourceFrom(cur.requester), mode: 'steer', key: `recover:${cur.id}:${mark}` });
        }
      } catch (error) {
        ctx.logger?.warn?.(`bots: recovering task ${t.id}: ${error?.message ?? error}`);
      }
    }
  }

  /** Archive the Sessions of tickets ended `archiveHours` ago, run the watchdog; keep the file small. */
  async function ticketUpkeep(now = nowMs()) {
    // Cards whose wait ended while nothing changed here (a restart in between) start now (Bots 0.13).
    scheduleWaiting();
    const hours = settings.get().tickets.archiveHours;
    for (const t of tickets.list({ open: false, archived: false })) {
      if (now - (t.ended?.at ?? 0) < hours * 3_600_000) continue;
      if (t.sessionId && (openTasks.has(t.sessionId) || agents()?.get?.(t.sessionId)?.status === 'running')) continue;
      if (t.sessionId) {
        uninstall(t.sessionId);
        forgetSession(t.sessionId);
        try {
          await service(ctx, 'workspaceRegistry')?.archiveSession?.(t.sessionId);
        } catch (error) {
          ctx.logger?.warn?.(`bots: archiving the conversation of task ${t.id}: ${error?.message ?? error}`);
        }
      }
      tickets.archive(t.id);
      slots.release(t.id);
    }
    // Threads quiet for a day leave the sidebar; a new reply brings one back (Bots 0.10).
    for (const d of discussions.idle()) {
      if (openTasks.has(d.sessionId) || agents()?.get?.(d.sessionId)?.status === 'running') continue;
      uninstall(d.sessionId);
      forgetSession(d.sessionId);
      try {
        // The panel may be shown over this conversation: it opens itself again (see `rotatedAt`).
        rotatedAt = nowMs();
        await service(ctx, 'workspaceRegistry')?.archiveSession?.(d.sessionId);
        discussions.patch(d.key, { archivedAt: now });
      } catch (error) {
        ctx.logger?.warn?.(`bots: archiving a thread of @${store.get(d.botId)?.handle ?? '?'}: ${error?.message ?? error}`);
      }
    }
    await watch(now);
    // Sub-tasks that got into trouble after their parent task ended, or were left so by a version before 0.34 (#78).
    stopLeftBehind(tickets.open());
    tickets.flush();
    tickets.prune();
    needs.prune();
    await pump();
  }

  // Only tickets already working at startup need recovery. New work can arrive before the timer fires.
  const workingAtStartup = tickets.open().filter((t) => stageOf(t) === 'working').map((t) => t.id);
  for (const id of workingAtStartup) slots.acquire(id);
  // Trouble a bot was dealing with when Harness went down: that turn is gone, so the person hears of it (#68).
  const triagedAtStartup = tickets.list({ archived: false }).filter(triaging).map((t) => t.id);
  /** The startup pass, once: recovery notes, then the queue. Resolves when done (tests wait on it). */
  let startupDone = null;
  const startup = () => (startupDone ??= recoverTickets()
    .catch((error) => ctx.logger?.warn?.(`bots: task recovery: ${error?.message ?? error}`))
    .then(() => migrateTeams())
    .catch((error) => ctx.logger?.warn?.(`bots: team migration: ${error?.message ?? error}`))
    // Whatever recovery could not revive has no Session left: mark it stalled now instead of leaving it "running".
    .then(() => reconcileOrphans())
    .catch((error) => ctx.logger?.warn?.(`bots: orphan tasks at startup: ${error?.message ?? error}`))
    .then(() => ensureProjectsOnMain())
    .then(() => pump())
    .then(async () => {
      for (const id of triagedAtStartup) if (triaging(tickets.get(id))) await escalate(id);
    })
    .catch(() => {}));
  ctx.effect(() => {
    const timer = setTimer(() => void startup(), deps.startupPumpMs ?? STARTUP_PUMP_MS);
    timer?.unref?.();
    return () => clearTimer(timer);
  }, 'bots: recover working tasks, start queued ones');

  // --- chat channels: Telegram, Discord, Feishu / Lark, Slack -------------------------------
  /**
   * A person's follow-up on a Thread with live tickets (lib/threads.mjs `routeInbound`): it goes
   * into each ticket Session as their message (a done ticket opens again; a follow-up may take the
   * extra slot), and the Router (the channel owner's home) is told without being woken. That notice
   * is no input of its turn: its replies do not go to that Thread because of it.
   */
  async function followUp(list, { header, body, context = '', images: refs = [], files = [] }, { threadKey: key, origin, owner, key: messageKey }) {
    const router = owner ? store.get(owner.id) : null;
    // A message handed out again after a restart that the Router already took (it opened these very
    // tickets) is no follow-up: it is not run twice.
    if (messageKey && router?.sessionId) {
      await loadHistory(router.sessionId);
      if (deliveredIds.get(router.sessionId)?.has(`${MESSAGE_PREFIX}${messageKey}`)) return [];
    }
    const sessions = [];
    const reached = [];
    let lastError = null;
    for (const t of list) {
      const cur = tickets.get(t.id) ?? t;
      try {
        const next = await appendToTicket(cur, body, { human: true, header: `${header}${threadNote(key)}`, context, chat: { kind: origin?.kind, who: origin?.who, threadKey: key }, images: refs, files, ...(messageKey ? { key: `${messageKey}:${cur.id}` } : {}) });
        reached.push(next);
        if (next.sessionId) sessions.push(next.sessionId);
      } catch (error) {
        lastError = error;
        ctx.logger?.warn?.(`bots: a follow-up did not reach task ${cur.id}: ${error?.message ?? error}`);
      }
    }
    if (!reached.length) throw lastError ?? new Error('no task took the follow-up');
    if (router?.sessionId) {
      try {
        const found = await service(ctx, 'sessionController')?.resolveAgent?.(router.sessionId);
        if (found?.agent) {
          // The Thread's label names the chat app already ("Telegram · Kada"), so no `via` beside it.
          const text = followUpNoticeText({ tickets: reached, thread: key, who: origin?.who, ...(tickets.thread(key)?.label ? {} : { via: CHANNEL_LABELS[origin?.kind] ?? origin?.kind }), text: body }, cardCtx());
          await sendTo(found.agent, { content: [{ type: 'text', text }], source: { kind: 'agent-message', form: 'relay' }, mode: 'inject', key: `followup:${messageKey ?? randomUUID()}` });
        }
      } catch (error) {
        ctx.logger?.warn?.(`bots: the follow-up notice for @${router.handle}: ${error?.message ?? error}`);
      }
    }
    return sessions;
  }

  /**
   * The discussion a chat message goes to (Bots 0.10), or null for the bot's home: a message in a
   * Thread (a reply chain, a group thread, a forum topic) whose conversation the bot had before in
   * its home, or that answers one of its messages, is talked over in the home forked there. The
   * Thread's first message, and one that arrives while the home is still on that Thread, go home.
   */
  async function chatDiscussion(bot, meta) {
    const key = toThreadKey(meta?.threadKey);
    const p = key ? parseThreadKey(key) : null;
    if (!p || p.kind === 'panel' || p.rootId === undefined) return null;
    const known = discussions.get(key);
    let point = null;
    if (!known || known.botId !== bot.id) {
      if (known) return null;
      if (bot.sessionId && channels.current(bot.sessionId).some((o) => o.threadKey === key)) return null;
      point = forkPoint({ thread: discussions.anchorOf(key), root: discussions.anchorOf(chatMessageRef(p.appKey, p.chatId, p.rootId)) });
      if (!point || !isMine(bot, point.sessionId)) return null;
    }
    return discussionFor(bot, key, { point, rootId: p.rootId, title: titleOf(meta?.origin?.body ?? '') });
  }
  const channels = createChannels({
    file: join(dir, 'channels.json'),
    bots: () => store.list(),
    entries: () => templates(),
    appsOf: (bot) => appsOf(bot),
    // A chat message is a user prompt like one typed in the panel, after a line naming where it came from
    // and its Thread (so the bot can name it in bot_reply). Its id comes from the chat message's, so a
    // message handed out again after a restart is not run twice.
    deliver: async (target, { header, body, context = '', images: brought = [], files: broughtFiles = [] }, meta = {}) => {
      // The images it carries, after its words, as a panel message's (Bots 0.17).
      const refs = await chatImageRefs(brought);
      // Its files (Bots 0.25.5), saved on this computer and referenced as a panel message's are.
      const files = chatFileRefs(broughtFiles);
      if (files.length && meta.key) {
        chatFileDeliveries.set(`${MESSAGE_PREFIX}${meta.key}`, files);
        if (chatFileDeliveries.size > 200) chatFileDeliveries.delete(chatFileDeliveries.keys().next().value);
      }
      // A reply in a chat Thread the bot spoke in before: its discussion (Bots 0.10).
      let into = null;
      try {
        into = await chatDiscussion(store.get(target.id) ?? target, meta);
      } catch (error) {
        ctx.logger?.warn?.(`bots: a chat thread could not get its own conversation (${error?.message ?? error}); @${target.handle} takes it`);
      }
      if (into) {
        // The thread's first message carries the note, claimed before the hand-over (two may arrive at once).
        const first = !discussions.get(into.discussion.key)?.noted;
        if (first) discussions.patch(into.discussion.key, { noted: true });
        const note = first ? `${discussionNoteText({})}\n` : '';
        const sent = await sendTo(into.agent, {
          content: [
            ...needsNoteFor(target, into.agent.session.id, body),
            { type: 'text', text: `${note}${header}${threadNote(meta.threadKey)}` },
            { type: 'text', text: body },
            ...(context ? [{ type: 'text', text: context }] : []),
            ...fileBlocks(files),
            ...imageBlocks(refs),
          ],
          source: { kind: 'user' },
          mode: homeMode(target),
          ...(meta.key ? { key: meta.key } : {}),
        });
        discussions.patch(into.discussion.key, { lastAt: nowMs() });
        return { sessionId: into.agent.session.id, messageId: sent.message.id, ...(sent.skipped ? { skipped: true } : {}) };
      }
      await autoTopic(store.get(target.id) ?? target, 'user');
      const agent = await agentOf(store.get(target.id) ?? target);
      // A GitHub issue filed as a card (Bots 0.14): it says so first, and the work of this turn counts toward it.
      const card = meta.issueCard ? needs.get(meta.issueCard) : undefined;
      if (card && meta.key) issueDeliveries.set(`${MESSAGE_PREFIX}${meta.key}`, card.id);
      const sent = await sendTo(agent, {
        content: [
          ...needsNoteFor(target, agent.session.id, body),
          ...(card ? [{ type: 'text', text: cardHeaderText(card, isRouterHome(store.get(target.id) ?? target, agent.session.id)) }] : []),
          { type: 'text', text: `${header}${threadNote(meta.threadKey)}` },
          { type: 'text', text: body },
          // The chat context the chat app read with it (what it replies to, its topic, a forward).
          ...(context ? [{ type: 'text', text: context }] : []),
          ...fileBlocks(files),
          ...imageBlocks(refs),
        ],
        source: { kind: 'user' },
        mode: homeMode(target),
        ...(meta.key ? { key: meta.key } : {}),
      });
      // Handed out: no longer in To do; its dispatcher is the bot that took it.
      if (card) needs.start(card.id, { botId: target.id });
      return { sessionId: agent.session.id, messageId: sent.message.id, ...(sent.skipped ? { skipped: true } : {}) };
    },
    // A new GitHub issue with the label, filed on the board (Bots 0.14).
    fileIssue: (owner, issue, at) => fileIssue(owner, issue, at),
    toTickets: async (list, { images: brought, files: broughtFiles, ...msg }, meta) => {
      const images = await chatImageRefs(brought);
      const files = chatFileRefs(broughtFiles);
      if (!meta?.card) return followUp(list, { ...msg, images, files }, meta);
      const r = await cardFollowUp(meta.owner, msg.body, meta.card, { key: meta.threadKey, chat: { kind: meta.origin?.kind, who: meta.origin?.who, threadKey: meta.threadKey, header: `${msg.header}${threadNote(meta.threadKey)}`, ...(msg.context ? { context: msg.context } : {}) }, messageKey: meta.key ?? '', images, files });
      if (!r) throw new Error('the task did not take it');
      return [r.sessionId];
    },
    // A chat message to the dispatcher that starts with a card's reference: that card's one live task (Bots 0.13).
    cardRoute: (owner, text) => (isRouter(store.get(owner?.id)) ? leadingCard(text) : null),
    subscribers: (key) => tickets.subscribers(key),
    knownThread: (key) => tickets.thread(key),
    ticketThread: (id) => tickets.get(String(id ?? ''))?.origin?.threadKey,
    running: (sessionId) => agents()?.get?.(sessionId)?.status === 'running',
    newTopic: (bot) => newTopic(bot, 'manual'),
    homeKey: (sessionId) => discussions.bySession(sessionId)?.key,
    // A message in a chat where a bot's question waits may be its answer (Bots 0.29).
    takeAnswer: (owner, msg) => chatAnswer(owner, msg),
    onSent: ({ tag, appKey, chatId, ids }) => {
      // The message a question was posted as: a reply to it is the answer.
      if (tag?.ask) {
        const ask = asks.get(tag.ask);
        if (ask) ask.posts = new Set([...(ask.posts ?? []), ...ids.map((id) => chatMessageRef(appKey, chatId, id))]);
        return;
      }
      for (const id of ids) discussions.anchor(chatMessageRef(appKey, chatId, id), tag);
    },
    ...(deps.loadConnector ? { loadConnector: deps.loadConnector } : {}),
    ...(deps.typingEveryMs ? { typingEveryMs: deps.typingEveryMs } : {}),
    log: (line) => ctx.logger?.info?.(`bots: ${line}`),
  });
  ctx.effect(() => {
    channels.sync();
    const off = store.onChange(() => channels.sync());
    const offApps = library.onChange(() => channels.sync());
    return () => {
      off();
      offApps();
      void channels.stopAll();
    };
  }, 'bots: chat channels');

  // The timeline: what the user typed to a bot, what the bot answered, scheduled runs.
  const trigger = new Map();
  /** Sessions whose current turn already sent a bot_send_message. */
  const answered = new Set();
  /**
   * Per home Session, its turn so far (dropped at the turn's end): `other`, an input that was no report
   * or note about a task (a person's message, a schedule run, a teammate's DM); `reports`, the tasks
   * whose reports or notes came in; and since the latest input, `answers`, those of them it messaged
   * with bot_send_message (`ticket`), and `acted`, any other bot_send_message (a new task, say).
   */
  const turnState = new Map();
  /**
   * Claim the one unambiguous need completion carried by this turn's reply to `thread` (or `ticket`),
   * so a chat reply only offers a delivery-read action when it clearly corresponds to one current round.
   */
  function takeTurnDelivery(sessionId, { thread = '', ticket = '' } = {}) {
    const st = turnState.get(sessionId);
    const list = st?.completedNeeds;
    if (!Array.isArray(list) || list.length === 0) return null;
    const samePlace = (a, b) => {
      if (!a || !b) return true;
      if (a === b) return true;
      return isPanelThread(a) && !panelTopicOf(a) && isPanelThread(b) && !panelTopicOf(b);
    };
    const askedNeed = ticket ? needOfTicket(tickets.get(ticket))?.id : '';
    const matches = list.filter((c) => {
      if (ticket) return c.ticket === ticket || (Boolean(askedNeed) && c.need === askedNeed);
      return samePlace(c.threadKey, thread);
    });
    const unique = new Map();
    for (const m of matches) {
      const n = needs.get(m.need);
      if (!n || n.id !== m.need || n.completion !== m.completion || !awaitingReview(n, needStatusOf(n).status)) continue;
      unique.set(m.need, { need: n.id, completion: n.completion });
    }
    if (unique.size !== 1) return null;
    const [only] = unique.values();
    st.completedNeeds = list.filter((c) => c.need !== only.need);
    return only;
  }
  /**
   * Closing words that reach no one: the turn's only inputs were reports, and all the bot did about
   * them was answer those tasks. Anything more (a person in the turn, a new task) and its text is a
   * message to the person.
   */
  const closingOnly = (sessionId) => {
    const st = turnState.get(sessionId);
    return Boolean(st) && !st.other && st.reports.size > 0 && st.answers.size > 0 && !st.acted;
  };
  /** What a turn answers that the person reads: their message, a report passed on to them, a scheduled run. */
  const NOTICE_TRIGGERS = new Set(['user', 'report', 'schedule']);
  /**
   * What a `user/message` has to be to count as an input of the turn: a person's message, a scheduled
   * run, or a report/note/teammate's message. Harness also writes its own notes into a turn as
   * user-role messages (workspace instructions, runtime context, the skill catalog, the time, memory
   * recalls…): they are not something the person said, and must not name the turn — otherwise the
   * last such note replaces `trigger` and a failed turn goes quiet (issue #135).
   */
  const TURN_INPUTS = new Set(['user', 'schedule', 'agent-message']);

  // --- files a bot hands over (Bots 0.22, lib/delivered.mjs) ------------------------------------
  /**
   * Per home or thread Session, the files its turn handed over so far (Harness's `present`), and
   * those a report passed on to it brought along (`relayed`: shown only with words that pass the
   * report on); `shown`, those a reply of the turn carries. A file is known by its path: handed
   * over again in the turn, it is one file, as last recorded, shown once. Dropped at the turn's end.
   */
  const turnFiles = new Map();
  /** Per task, the files its worker handed over that no report carried yet: its next report does. */
  const ticketFiles = new Map();
  /** What a logged message keeps of the files a bot handed over with it. */
  const deliveredField = (files) => (files?.length ? { delivered: files } : {});
  /** A message's words, or for one that is files alone, their names. */
  const saidText = (m) => String(m?.text ?? '').trim() || deliveredRefs(m?.delivered).map((f) => f.name).join(', ');
  function notePresented(sessionId, files, { relayed = false } = {}) {
    if (!files?.length) return;
    const tf = turnFiles.get(sessionId) ?? { files: [], relayed: new Set(), shown: new Set() };
    for (const f of files) {
      const i = tf.files.findIndex((x) => x.path === f.path);
      if (i < 0) tf.files.push(f);
      else tf.files[i] = f;
      // Presented by the bot itself, a file a report brought along is its own to show.
      if (relayed && i < 0) tf.relayed.add(f.path);
      else if (!relayed) tf.relayed.delete(f.path);
    }
    turnFiles.set(sessionId, tf);
  }
  /** This turn's files that no reply carries yet, ten at most (`own`: only those it handed over itself); shown from now on. */
  function unshownFiles(sessionId, { own = false } = {}) {
    const tf = turnFiles.get(sessionId);
    if (!tf) return [];
    const out = deliveredRefs(tf.files.filter((f) => !tf.shown.has(f.path) && !(own && tf.relayed.has(f.path))));
    for (const f of out) tf.shown.add(f.path);
    return out;
  }
  /** The files that came with the report a relay passes on (its message `bots:report:<task>:<n>:<at>`), or none. */
  function relayedFiles(message) {
    const m = /^bots:report:(t[a-z0-9]{8}):\d+:(\d+)$/.exec(String(message?.id ?? ''));
    const t = m ? tickets.get(m[1]) : undefined;
    return t?.reports?.find((r) => String(r.at) === m[2])?.files ?? [];
  }
  function addTicketFiles(id, files) {
    if (!files?.length) return;
    ticketFiles.set(id, deliveredRefs([...(ticketFiles.get(id) ?? []), ...files]));
  }
  /**
   * A home or thread turn ended with files it handed over that no reply carried: they are shown on
   * their own where its answer goes, the panel, its one topic, or its one chat when the chat app takes
   * files (Feishu, 0.25.4). With several topics or chats in the turn, or a chat app that gets no files,
   * they are shown in the main chat, marked as sent to no topic: bot_reply says where each goes. A turn
   * that answers no person (a teammate's message, a schedule notice) shows none, nor the files a report
   * brought along without words passing it on.
   */
  function showLeftoverFiles(bot, sessionId) {
    const why = trigger.get(sessionId);
    if (!NOTICE_TRIGGERS.has(why) || (why === 'report' && closingOnly(sessionId))) return;
    const plan = channels.replyPlan(sessionId);
    if (plan.mode === 'thread' && plan.target?.kind !== 'panel' && channels.sendsFiles(plan.target)) {
      for (let files = unshownFiles(sessionId, { own: true }); files.length; files = unshownFiles(sessionId, { own: true })) {
        const sent = channels.noteReply(sessionId, '', undefined, { files });
        store.log({ from: bot.id, to: 'user', chat: bot.id, text: '', kind: 'reply', ...(sent ? { via: sent.kind, thread: sent.threadKey } : { thread: homeThreadOf(sessionId), notSent: true }), delivered: files });
      }
      return;
    }
    const here = plan.mode === 'panel' ? homeThreadOf(sessionId) : plan.mode === 'thread' && plan.target?.kind === 'panel' ? plan.target.threadKey : '';
    const thread = here || homeThreadOf(sessionId);
    const topic = isPanelThread(thread) ? panelTopicOf(thread) : '';
    for (let files = unshownFiles(sessionId, { own: true }); files.length; files = unshownFiles(sessionId, { own: true })) {
      store.log({ from: bot.id, to: 'user', chat: bot.id, text: '', kind: 'reply', thread, ...(topic ? { topic } : {}), ...(here ? {} : { notSent: true }), delivered: files });
    }
  }
  /** A file handed over, by where Harness recorded it: on a message of the timeline, or on a task's report. */
  function findDelivered(sessionId, seq, index) {
    const key = deliveredKey({ sessionId, seq, index });
    const match = (list) => (Array.isArray(list) ? list.find((f) => f && deliveredKey(f) === key) : undefined);
    const m = store.findMessage((x) => Boolean(match(x.delivered)));
    if (m) return match(m.delivered);
    for (const r of ticketOf(sessionId)?.reports ?? []) if (match(r.files)) return match(r.files);
    return undefined;
  }
  /**
   * A home or thread turn ended in an error once Harness's own retries were spent (the model
   * could not be reached, say). The person hears so where the answer would have gone, the panel
   * and the turn's chats; otherwise the chat just goes quiet. A model that answered with nothing
   * ends its turn quietly as before, and a stopped turn says nothing.
   */
  function failedTurnNotice(bot, sessionId, event) {
    const reason = event.data?.reason;
    if (reason?.kind !== 'error') return;
    const error = reason.error ?? reason.failure;
    if (isEmptyResponse(error)) return;
    const why = trigger.get(sessionId);
    if (!NOTICE_TRIGGERS.has(why)) return;
    const said = String(error?.message ?? error?.failure?.message ?? error?.code ?? (typeof error === 'string' ? error : '')).trim();
    const detail = clipLine(scrub(said, channelSecrets()), 160) || 'error';
    const text = turnFailedText(bot, detail, { asked: why === 'user' });
    const plan = channels.replyPlan(sessionId);
    // The turn's one Thread gets it as a reply would; with several chats, each of them does.
    const sent = channels.noteReply(sessionId, text);
    if (plan.mode === 'choose') {
      for (const o of plan.origins) {
        if (o.kind === 'panel' || !o.chatId) continue;
        try {
          channels.replyTo(sessionId, o, text);
        } catch (e) {
          ctx.logger?.warn?.(`bots: the failure notice of @${bot.handle} did not reach ${o.threadKey}: ${e?.message ?? e}`);
        }
      }
    }
    const thread = sent ? sent.threadKey : homeThreadOf(sessionId);
    const topic = isPanelThread(thread) ? panelTopicOf(thread) : '';
    const logged = store.log({ from: bot.id, to: 'user', chat: bot.id, text, kind: 'reply', error: detail, ...(sent && sent.kind !== 'panel' ? { via: sent.kind } : {}), ...(thread ? { thread } : {}), ...(topic ? { topic } : {}) });
    if (bot.sessionId === sessionId) discussions.anchor(messageRef(logged.id), { sessionId, seq: event.seq });
  }
  /** A tool call's arguments as an object (`argsRaw` or Harness's `arguments`, a JSON string). */
  const callArgs = (b) => {
    const raw = b?.argsRaw ?? b?.arguments ?? b?.args ?? b?.input;
    if (raw && typeof raw === 'object') return raw;
    try {
      const v = JSON.parse(String(raw ?? ''));
      return v && typeof v === 'object' ? v : {};
    } catch {
      return {};
    }
  };
  /** Drop what is kept per Session for one that is gone: an archived task's, a topic left behind, a removed bot's. */
  function forgetSession(sessionId) {
    if (!sessionId) return;
    lastSeq.delete(sessionId);
    memoText.delete(sessionId);
    memoStale.delete(sessionId);
    deliveredIds.delete(sessionId);
    historyRead.delete(sessionId);
    trigger.delete(sessionId);
    answered.delete(sessionId);
    turnState.delete(sessionId);
    turnFiles.delete(sessionId);
    activity.clear(sessionId);
    heldNotes.delete(sessionId);
  }
  /** Kinds of user message that start (or join) a task. */
  const TASK_KINDS = new Set(['user', 'schedule', 'agent-message']);
  /** The tickets a relay is about, from its message id (`bots:report:<id>:…`) or its sender (a ticket Session). */
  function relayTickets(message) {
    const id = String(message?.id ?? '');
    const m = /^bots:([a-z-]+):(t[a-z0-9]{8}):/.exec(id);
    if (m && RELAY_KINDS.has(m[1])) return [tickets.get(m[2])].filter(Boolean);
    if (/^bots:remind:/.test(id)) return [...(reminded.get(id) ?? [])].map((x) => tickets.get(x)).filter(Boolean);
    if (/^bots:/.test(id)) return [];
    const sender = ticketOf(message?.source?.senderSessionId);
    return sender ? [sender] : [];
  }
  /** Reminder message id → the tickets it names (their origin Threads join the requester's turn). */
  const reminded = new Map();
  /** sessionId → the seq of its latest event: where a tool's chat message was said, as an anchor. */
  const lastSeq = new Map();
  ctx.on('session/event', (session, event) => {
    if (Number.isSafeInteger(event?.seq) && session?.id) lastSeq.set(session.id, event.seq);
    // A thread's Session starts with its source's events; should Harness ever report them, they were logged already.
    const forkedFrom = session?.id ? discussions.bySession(session.id)?.source : undefined;
    if (forkedFrom?.seq !== undefined && Number.isSafeInteger(event?.seq) && event.seq <= forkedFrom.seq) return;
    let bot;
    let via = null;
    let kind;
    let ticket;
    // A panel message's own text, without the header it reached the model with.
    let typedText;
    // Where a turn of the home started when not in the panel: a chat (`via`), or a hook (Bots 0.34).
    let source = null;
    try {
      bot = botOfSession(session?.id);
      if (!bot || !event) return;
      ticket = ticketOf(session.id);
      if (event.type === 'user/message') {
        noteDelivered(session.id, event.data?.id);
        const id = String(event.data?.id ?? '');
        if (/^bots:(?:report|failed|stalled):/.test(id)) for (const t of relayTickets(event.data)) if (triaging(t) && t.triage.key === id) tickets.patch(t.id, { triage: { ...t.triage, readAt: nowMs() } });
      }
      if (ticket) {
        // A ticket Session talks to no one directly: its reports go through bot_send_message, its
        // plain text stays in it (no timeline reply, nothing to a chat app).
        tickets.touch(ticket.id);
        if (event.type === 'user/message') {
          kind = event.data?.source?.kind;
          trigger.set(session.id, kind);
          // Its images can be passed on by id (Bots 0.17).
          images.remember(refsInContent(event.data?.content));
          // A sub-task's report passed on to it brings the files that came with it: its own next report carries them on.
          addTicketFiles(ticket.id, relayedFiles(event.data));
        } else if (event.type === 'deliverables/presented') {
          // Files its worker handed over (Bots 0.22): they go with its next report.
          addTicketFiles(ticket.id, deliveredOf(session.id, event));
        } else if (event.type === 'turn/end') {
          channels.noteTurnEnd(session.id);
          // A turn that went through ends a run of temporary errors.
          if (event.data?.reason?.kind === 'completed' && ticket.retries > 0 && !ticket.ended) tickets.patch(ticket.id, { retries: 0 });
        }
      } else if (event.type === 'user/message') {
        kind = event.data?.source?.kind;
        // Harness's own notes arrive as user-role messages too (instructions, runtime context, the skill
        // catalog, the time…). They are no input of the turn: without this the last one replaces the
        // turn's trigger and a failed turn says nothing (issue #135).
        if (!TURN_INPUTS.has(kind)) return;
        const id = String(event.data?.id ?? '');
        // The Harness tells a session about task edits made elsewhere; that is not a delivery.
        if (kind === 'schedule' && /^\[SCHEDULE CHANGE\]/.test(textOf(event.data.content))) kind = 'schedule-notice';
        if (/^bots:(?:followup|shown):/.test(id)) {
          // A follow-up went to its tasks directly, or a report went to the person (injected notes that
          // woke nothing): no input of the turn.
          kind = 'followup-notice';
        } else {
          // A report (or notice) on a ticket this conversation asked for: answering it is speaking to the user.
          const about = kind === 'agent-message' ? relayTickets(event.data) : [];
          // The files that came with a report it passes on go with what it says about it (Bots 0.22).
          if (about.length) notePresented(session.id, relayedFiles(event.data), { relayed: true });
          // A note that a drawing the bot asked for ended is news for the person too, like a report.
          const isReport = kind === 'agent-message' && (about.length > 0 || /^bots:(?:report|failed|ended|stalled|remind|avatar):/.test(id));
          trigger.set(session.id, isReport ? 'report' : kind);
          answered.delete(session.id);
          const st = turnState.get(session.id) ?? { other: false, reports: new Set() };
          if (isReport) for (const t of about) st.reports.add(t.id);
          else if (kind !== 'schedule-notice') st.other = true;
          const completedRelay = id ? relayedCompletions.get(id) : undefined;
          if (completedRelay) {
            relayedCompletions.delete(id);
            (st.completedNeeds ??= []).push(completedRelay);
          }
          st.answers = new Set();
          st.acted = false;
          // The images that came with this turn's messages (Bots 0.17): the work it hands out carries them.
          const seen = images.remember(refsInContent(event.data?.content));
          if (seen.length && !isReport) st.images = idList([...(st.images ?? []), ...seen.map((r) => r.attachmentId)]).slice(-MAX_MESSAGE_IMAGES);
          turnState.set(session.id, st);
          // The router's list of open needs before a chat message is context, not what the person said.
          let said = kind === 'user' ? withoutNeedsLine(textOf(event.data.content)) : textOf(event.data.content);
          // A message typed in the panel (Bots 0.9) is logged already; its topic joins the turn's Threads.
          const panelId = kind === 'user' ? /^bots:panel:(p[a-z0-9]{8})$/.exec(id)?.[1] : undefined;
          const typed = panelId ? store.message(panelId) : undefined;
          if (typed) said = typedText = typed.text;
          // The files it references: the work this turn hands out carries them, as it does the images.
          if (typed?.files?.length) st.files = fileRefs([...(st.files ?? []), ...typed.files]);
          // So do a chat message's (Bots 0.25.5), saved when it was handed over; its log entry shows them.
          const chatFiles = kind === 'user' && !typed ? chatFileDeliveries.get(id) ?? [] : [];
          chatFileDeliveries.delete(id);
          if (chatFiles.length) st.files = fileRefs([...(st.files ?? []), ...chatFiles]);
          // Where it sits in the conversation, so a reply to it can fork there (Bots 0.10); again at the turn's end.
          const home = bot.sessionId === session.id;
          if (typed && home) {
            discussions.anchor(messageRef(typed.id), { sessionId: session.id, seq: event.seq });
            st.anchored = [...(st.anchored ?? []), messageRef(typed.id)];
          }
          const topicTitle = typed?.thread ? store.message(panelTopicOf(typed.thread))?.text : undefined;
          // A chat message adds its Thread to the turn's; a panel message its topic, or the panel (lib/threads.mjs).
          via = channels.noteUserMessage(session.id, bot, kind, said, { id, report: isReport, ...(typed?.thread ? { threadKey: typed.thread, origin: topicTitle ? { threadTitle: clip(topicTitle, 60).text } : {} } : {}) });
          // A drawing's note: the answer goes to the chats the person asked for it in.
          for (const o of drawingOrigins.get(id) ?? []) channels.noteInput(session.id, { threadKey: o.threadKey, origin: o });
          drawingOrigins.delete(id);
          // What arrives in a topic or chat since bot_reply answered it needs an answer again.
          if (st.replied) for (const k of [typed?.thread, via?.threadKey, ...about.map((t) => t.origin?.threadKey)]) if (k) st.replied.delete(k);
          // A report's ticket came from a Thread: the answer to the person goes there (PLAN-0.8 §4.3).
          for (const t of about) {
            const key = t.origin?.threadKey;
            // A task from no chat (a scheduled run with none, a turn that named none): what is said about it belongs
            // where this conversation answers by itself, the panel. With a chat in the same turn that makes two places,
            // so the text no longer goes into that chat whole; bot_reply answers it.
            if (!key) {
              channels.noteInput(session.id, { ticket: t.id });
              continue;
            }
            const th = tickets.thread(key);
            // The answer quotes the message that started the task, not whatever was said there last.
            channels.noteInput(session.id, { threadKey: key, origin: { ...(t.origin?.who ? { who: t.origin.who } : {}), ...(th?.label ? { label: th.label } : {}), ...(t.origin?.replyTo ? { replyTo: t.origin.replyTo } : {}) }, ticket: t.id });
          }
          const thread = via ? via.threadKey : homeThreadOf(session.id);
          source = via ?? (typed?.via === 'hook' ? { kind: 'hook', body: typed.text } : null);
          // The cards the person names, so the dispatcher may start one in To do they name (Bots 0.13).
          const refsOf = (text) => {
            const named = cardsNamed(text).map((n) => n.id);
            return named.length ? { refs: named } : {};
          };
          // The person's words in the dispatcher's turn: a need it names now keeps them (Bots 0.11).
          const asked = (m) => {
            if (isRouterHome(bot, session.id) && m?.text) st.asks = [...(st.asks ?? []), { id: m.id, at: m.at ?? nowMs(), text: m.text, ...(m.via ? { via: m.via } : {}), ...(m.who ? { who: m.who } : {}), ...(m.need ? { need: m.need } : {}), ...(m.via === 'hook' ? {} : refsOf(m.text)) }];
          };
          if (kind === 'user' && typed) {
            // Logged when it was sent.
            asked(typed);
          } else if (kind === 'user') {
            const topic = !via && isPanelThread(thread) ? panelTopicOf(thread) : '';
            // A GitHub issue filed as a card (Bots 0.14): the chat links the card, and the dispatcher's work counts toward it.
            const issueCard = issueDeliveries.get(id);
            issueDeliveries.delete(id);
            const logged = store.log(via ? { from: 'user', to: bot.id, text: via.body, kind: 'user', via: via.kind, who: via.who, ...(thread ? { thread } : {}), ...(issueCard ? { need: issueCard } : {}), ...imageIdsOf(seen), ...filesOf(chatFiles) } : { from: 'user', to: bot.id, text: said, kind: 'user', ...(thread ? { thread } : {}), ...(topic ? { topic } : {}) });
            asked(logged);
            if (home) {
              const refs = [messageRef(logged.id)];
              // A chat message: by its id in the chat app, and its Thread's latest exchange with the home.
              const chatMsg = /^bots:chat:(.+):([^:]+):([^:]+)$/.exec(id);
              if (chatMsg) refs.push(chatMessageRef(chatMsg[1], chatMsg[2], chatMsg[3]));
              if (via?.threadKey) refs.push(via.threadKey);
              for (const r of refs) discussions.anchor(r, { sessionId: session.id, seq: event.seq });
              st.anchored = [...(st.anchored ?? []), ...refs];
            }
          } else if (kind === 'schedule') store.log({ from: 'schedule', to: bot.id, text: said, kind: 'system' });
        }
      } else if (event.type === 'assistant/message') {
        const content = event.data?.message?.content ?? [];
        const calls = content.filter((b) => b?.type === 'tool-call');
        if (calls.some((b) => (b.name ?? b.toolName) === 'bot_send_message')) answered.add(session.id);
        const st = turnState.get(session.id);
        for (const b of calls) {
          if (!st || (b.name ?? b.toolName) !== 'bot_send_message') continue;
          const id = String(callArgs(b).ticket ?? '').trim().replace(/^(?:ticket|task)\//, '');
          if (id && st.reports.has(id)) st.answers.add(id);
          else st.acted = true;
        }
        // NO_REPLY: the bot had nothing to say (an empty answer is an error in Harness), so nothing is shown or sent.
        const text = calls.length > 0 || isNoReply(textOf(content)) ? '' : textOf(content);
        const why = trigger.get(session.id);
        // Shown in the bot's chat: what it says to the user. Hidden: acknowledging a schedule notice,
        // the closing words of a turn that answered a bot by DM, and those of a turn whose only inputs
        // were reports and that only answered those tasks (they reach no one). The dispatcher reporting
        // back after its teammates answered is a message to the user, and so is any bot passing on a
        // report from a task it asked for, also in a turn where it hands out more work.
        const plan = channels.replyPlan(session.id);
        // Closing words after bot_reply answered every topic or chat of the turn (Bots 0.9): each has its answer already.
        const topicsOfTurn = plan.origins.filter((o) => isTopicThread(o.threadKey));
        const unanswered = topicsOfTurn.filter((o) => !st?.replied?.has(o.threadKey));
        // The panel as a whole had an input too (the person there, a task from no chat): the closing words are its answer.
        const panelToo = plan.origins.some((o) => !isTopicThread(o.threadKey));
        const allAnswered = topicsOfTurn.length > 0 && unanswered.length === 0 && !panelToo;
        const hidden = why === 'schedule-notice' || (why === 'agent-message' && (bot.role !== 'primary' || answered.has(session.id))) || (why === 'report' && closingOnly(session.id)) || allAnswered;
        if (text && !hidden) {
          // To the turn's one chat Thread; with several (or the panel and a chat) it stays in the panel,
          // and bot_reply says where each answer goes.
          const home = bot.sessionId === session.id;
          const at = { sessionId: session.id, seq: event.seq };
          // The files the turn handed over go with its one answer (Bots 0.22), to its chat as well when the
          // chat app takes files (0.25.4); with several places, bot_reply says where each goes.
          const files = plan.mode === 'choose' ? [] : unshownFiles(session.id);
          // Sent to a chat: the ids it gets there are anchors too (a reply to one of them is a discussion).
          const sent = channels.noteReply(session.id, text, home ? at : undefined, { files });
          const thread = sent ? sent.threadKey : homeThreadOf(session.id);
          // A thread in the panel (a discussion, or a 0.9 topic): the reply is shown in it.
          const topic = isPanelThread(thread) ? panelTopicOf(thread) : '';
          // Marked as sent nowhere while a chat of the turn still waits for its answer.
          const choices = plan.mode === 'choose' && unanswered.length ? plan.origins.filter((o) => o.kind !== 'panel').map((o) => o.threadKey) : [];
          const delivery = choices.length ? null : takeTurnDelivery(session.id, { thread });
          const logged = store.log({ from: bot.id, to: 'user', chat: bot.id, text, kind: 'reply', ...(sent && sent.kind !== 'panel' ? { via: sent.kind } : {}), ...(thread ? { thread } : {}), ...(topic ? { topic } : {}), ...(choices.length ? { notSent: true, choices } : {}), ...(delivery ? { delivery } : {}), ...deliveredField(files) });
          if (home) {
            discussions.anchor(messageRef(logged.id), at);
            if (sent && sent.kind !== 'panel') discussions.anchor(sent.threadKey, at);
          }
        }
      } else if (event.type === 'deliverables/presented') {
        // Files the bot handed over (Harness's `present`, Bots 0.22): shown with its answer.
        notePresented(session.id, deliveredOf(session.id, event));
      } else if (event.type === 'turn/end') {
        // Before the turn's chats are forgotten: a turn that failed says so where its answer would have gone.
        failedTurnNotice(bot, session.id, event);
        // And files it handed over that no answer carried are shown on their own.
        try {
          showLeftoverFiles(bot, session.id);
        } catch (error) {
          ctx.logger?.warn?.(`bots: the files @${bot.handle} handed over were not shown: ${error?.message ?? error}`);
        }
        turnFiles.delete(session.id);
        channels.noteTurnEnd(session.id);
        // What the turn took in counts with the answer it gave: a reply to it forks after that answer.
        if (bot.sessionId === session.id) for (const r of turnState.get(session.id)?.anchored ?? []) discussions.anchor(r, { sessionId: session.id, seq: event.seq });
        turnState.delete(session.id);
      }
    } catch {
      // The timeline must never disturb a conversation.
    }
    // Tasks, usage and the transcript memory is written from; never in the way either.
    try {
      if (!bot || !event) return;
      const sid = session.id;
      if (event.type === 'user/message') {
        if (!TASK_KINDS.has(kind)) return;
        const task = openTasks.get(sid) ?? startTask(bot, sid, kind, event, source, typedText);
        const said = typedText ?? (kind === 'user' ? withoutNeedsLine(textOf(event.data?.content)) : textOf(event.data?.content));
        const who = kind === 'schedule' ? 'scheduled' : kind === 'agent-message' ? (ticket ? 'task message' : 'bot message') : source?.kind === 'hook' ? 'hook, not the user' : source ? `user via ${source.kind}` : 'user';
        logLine(task, `[${who}] ${source ? source.body : said}`);
      } else if (event.type === 'assistant/message') {
        const msg = event.data?.message ?? {};
        recordUsage(bot, sid, { at: event.time, kind: 'chat', provider: msg.source?.provider, model: msg.source?.model, usage: event.data?.usage });
        const task = openTasks.get(sid);
        if (!task) return;
        for (const b of Array.isArray(msg.content) ? msg.content : []) {
          if (b?.type === 'text' && b.text?.trim() && !isNoReply(b.text)) logLine(task, `[assistant] ${b.text.trim()}`);
          else if (b?.type === 'tool-call') {
            let args = '';
            try {
              args = typeof b.argsRaw === 'string' ? b.argsRaw : JSON.stringify(b.args ?? b.arguments ?? b.input ?? {});
            } catch {
              args = '';
            }
            logLine(task, `[tool] ${b.name ?? b.toolName ?? 'tool'} ${args.slice(0, 400)}`);
          }
        }
      } else if (event.type === 'tool/result') {
        const task = openTasks.get(sid);
        const text = textOf(event.data?.message?.content ?? event.data?.content);
        if (task && text) logLine(task, `[result] ${text.slice(0, 300)}`);
      } else if (event.type === 'compaction/summary') {
        const d = event.data ?? {};
        recordUsage(bot, sid, { at: event.time, kind: 'compaction', provider: d.provider, model: d.model, usage: d.usage });
      } else if (event.type === 'turn/end') {
        const task = openTasks.get(sid);
        const reason = event.data?.reason?.kind;
        // A model that answered with nothing, even after Harness's retries, ended its turn quietly: no error.
        if (task && reason && reason !== 'completed' && !(reason === 'error' && isEmptyResponse(event.data?.reason?.error ?? event.data?.reason?.failure))) {
          task.status = reason === 'error' ? 'error' : reason === 'aborted' ? 'stopped' : task.status;
        }
        settleSoon(sid);
      }
    } catch (error) {
      ctx.logger?.debug?.(`bots: usage: ${error?.message ?? error}`);
    }
  });
  // What a bot's home or task Session does right now, for the panel (lib/activity.mjs).
  ctx.on('session/event', (session, event) => {
    try {
      if (session?.id && botOfSession(session.id)) activity.note(session.id, event);
    } catch {
      // Live status is a nicety.
    }
  });
  // The surest sign a task is over: the bot's Agent went idle.
  ctx.on('agent/status', (payload) => {
    try {
      const sid = payload?.agent?.session?.id;
      if (sid && payload.status === 'idle') releaseNotes(sid, payload.agent);
      if (sid && payload.status === 'idle') activity.clear(sid);
      if (sid && payload.status === 'idle' && openTasks.has(sid)) settleSoon(sid, 300);
      else if (sid && payload.status === 'idle' && memoStale.delete(sid)) memoText.delete(sid);
      if (sid && payload.status === 'idle') ticketIdle(ticketOf(sid));
      if (sid && payload.status === 'idle') triageIdle(sid);
    } catch {
      // Ignored.
    }
  });

  // --- questions a bot asks (Harness's ask_user_question), answered from the panel or its chat too ---
  /** The code of a user-questions error (`UserQuestionError`, or one a Client sent back as plain data). */
  const codeOf = (error) => (error && typeof error === 'object' && typeof error.code === 'string' ? error.code : '');
  /** Text by language from Harness's `{ en, zh, ... }` display maps, or undefined. */
  function textByLang(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const out = {};
    for (const [lang, text] of Object.entries(value)) if (/^[a-z]{2}$/.test(lang) && typeof text === 'string' && text.trim()) out[lang] = clip(text.trim(), 1200).text;
    return Object.keys(out).length ? out : undefined;
  }
  /**
   * The actions of one approval-intent question (`cua-app-access`, `cua-system-input`), when the panel can decide it
   * the way the conversation's card does: one question, one choice, and the approve/reject labels among its own
   * options. `remember` only when Harness itself offers a persistent pair.
   */
  function approvalActions(q) {
    const intent = q && typeof q === 'object' && q.intent && typeof q.intent === 'object' ? q.intent : null;
    if (!intent || intent.kind !== 'approval' || q.multiSelect === true) return null;
    const labels = Array.isArray(q.options) ? q.options.map((o) => (o && typeof o.label === 'string' ? o.label : '')).filter(Boolean) : [];
    const has = (label) => typeof label === 'string' && label !== '' && labels.includes(label);
    if (!has(intent.approve) || !has(intent.reject)) return null;
    const remember = intent.remember && typeof intent.remember === 'object' && has(intent.remember.approve) && has(intent.remember.reject)
      ? { approve: intent.remember.approve, reject: intent.remember.reject }
      : undefined;
    return { approve: intent.approve, reject: intent.reject, ...(remember ? { remember } : {}) };
  }
  /**
   * An approval-intent question as the panel shows it (Bots 0.36): the person's own words by language, the
   * application it is about, and the actions the conversation's card offers. Anything the panel could not answer
   * exactly as that card does yields null, and the question stays in the conversation.
   */
  function approvalQuestion(q) {
    const actions = approvalActions(q);
    if (!actions) return null;
    const intent = q.intent;
    // dsh-cua sends the application's icon as a PNG data URL (protocol.ts caps it at 64 KiB); the native card shows
    // it at 40×40, so it travels through unchanged, capped once more.
    const rawIcon = intent.subject && typeof intent.subject === 'object' ? intent.subject.icon : undefined;
    const icon = typeof rawIcon === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(rawIcon) && rawIcon.length <= 65536
      ? rawIcon
      : undefined;
    const subject = intent.subject && typeof intent.subject === 'object' && typeof intent.subject.name === 'string' && intent.subject.name.trim()
      ? { name: clip(intent.subject.name.trim(), 120).text, ...(icon === undefined ? {} : { icon }) }
      : undefined;
    const question = textByLang(intent.display?.question);
    const detail = textByLang(intent.display?.detail);
    const approveText = textByLang(intent.display?.approve);
    const said = question ?? (typeof q.question === 'string' && q.question.trim() ? { en: clip(q.question.trim(), 600).text } : undefined);
    const display = said ? Object.fromEntries(Object.entries(said).map(([lang, text]) => [lang, subject ? `${text} (${subject.name})` : text])) : undefined;
    return {
      kind: 'approval',
      ...actions,
      ...(approveText ? { approveText } : {}),
      ...(subject ? { subject } : {}),
      ...(said ? { question: said } : {}),
      ...(detail ? { detail } : {}),
      ...(display ? { display } : {}),
    };
  }
  /**
   * What one approval answer means: the Harness outcome for a tool waiting for approval, or the exact label of an
   * approval-intent question the conversation's card would send. The two `…-always` outcomes need Harness's own
   * persistent pair, so a shape without it refuses them.
   */
  function approvalChoice(approval, outcome) {
    if (approval.kind !== 'approval') {
      return outcome === 'allowed-once' || outcome === 'rejected' ? { outcome } : null;
    }
    if (outcome === 'allowed-once') return { label: approval.approve };
    if (outcome === 'rejected') return { label: approval.reject };
    if (!approval.remember) return null;
    if (outcome === 'allowed-always') return { label: approval.remember.approve };
    if (outcome === 'rejected-always') return { label: approval.remember.reject };
    return null;
  }
  /** One question as the panel shows it; a plan review only by its text (the conversation answers it). */
  function askItem(q, native) {
    const options = Array.isArray(q?.options) ? q.options.filter((o) => typeof o?.label === 'string').map((o) => ({ label: o.label, ...(typeof o.description === 'string' && o.description ? { description: o.description } : {}) })) : null;
    return {
      id: String(q?.id ?? ''),
      question: String(q?.question ?? ''),
      ...(native
        ? {}
        : {
            ...(typeof q.header === 'string' && q.header ? { header: q.header } : {}),
            ...(typeof q.detail === 'string' && q.detail ? { detail: q.detail } : {}),
            ...(options ? { options } : {}),
            ...(q.multiSelect === true ? { multiSelect: true } : {}),
          }),
    };
  }
  /** A waiting question in state (`asks`). */
  const askView = (a) => ({ id: a.id, botId: a.botId, sessionId: a.sessionId, ...(a.ticketId ? { ticketId: a.ticketId } : {}), at: a.at, ...(a.native ? { native: true } : {}), ...(a.approval ? { approval: a.approval } : {}), ...(a.continued ? { continued: true } : {}), questions: a.questions });
  /** The bot whose chat app a chat target belongs to (its key is `botId/appId`). */
  const frontOf = (target) => store.get(String(target?.key ?? target?.appKey ?? '').split('/')[0]);
  /** Whether a chat target is a private chat (an origin from before `direct` was kept: no thread, reply or title). */
  const isDirectTarget = (target) => target?.direct === true || !(target?.rootId || target?.replyTo || target?.chatTitle);
  /** What a chat hears of a waiting question: the one of its questions that is next there. */
  const askTextFor = (ask, bot, target) =>
    askNoticeText(bot, ask.questions, { approval: ask.approval, native: ask.native, at: ask.said?.length ?? 0, direct: isDirectTarget(target), front: frontOf(target)?.handle ?? '' });
  /** Whether a chat may answer it: a question, or a tool approval (in a private chat); a plan review is answered in Harness. */
  const chatAnswers = (ask) => !ask.native || Boolean(ask.approval);
  /**
   * The chats the asking turn came from (a home's), or the chat its task came from, hear once that it
   * waits for them. A question is answered there too (`chatAnswer`), and a tool approval in a private
   * chat: the ask keeps where it was posted (`chats`) and, as the chat app tells them, the ids of those
   * messages (`posts`).
   */
  function askNotice(ask, bot) {
    const targets = ask.ticketId ? [channels.resolveReply(ask.sessionId, { ticket: ask.ticketId })] : channels.current(ask.sessionId);
    for (const target of targets) {
      if (!target || target.kind === 'panel' || !target.chatId) continue;
      try {
        channels.replyTo(ask.sessionId, target, askTextFor(ask, bot, target), chatAnswers(ask) ? { ask: ask.id } : undefined);
        if (chatAnswers(ask)) noteAskChat(ask, target);
      } catch (error) {
        ctx.logger?.info?.(`bots: question notice: ${error?.message ?? error}`);
      }
    }
  }
  function noteAskChat(ask, target) {
    const { key, appKey, chatId, threadKey } = target;
    ask.chats ??= [];
    const app = String(key ?? appKey ?? '');
    if (!ask.chats.some((c) => c.app === app && c.chatId === String(chatId) && c.threadKey === threadKey)) ask.chats.push({ app, chatId: String(chatId), threadKey, ...(isDirectTarget(target) ? { direct: true } : {}) });
  }
  /**
   * A person's message in a chat where a question waits: taken as its answer, or null for the usual
   * routing (Bots 0.29). It answers when it replies to the question itself, or names one of its options
   * (its words or its number) on its Thread or in a new message of a group. Other words are the
   * person's own answer only while one question waits on that Thread and nothing else was said there
   * since it was asked (`moved`), so an unrelated request is not swallowed; `@handle` first is always a request, unless it names the bot that asks
   * and one of the options. With several waiting, a number alone does not say which: the chat is asked.
   * Several questions of one call are asked one after another. Whoever the chat app paired may answer,
   * as they may write to the task. A tool approval is decided only in a private chat, and only by a clear
   * word (`approvalWord`: "allow", "reject"); a reply that quotes a question goes to the question. Plan
   * reviews are never answered from a chat (Bots 0.30).
   * @param {object} owner - the bot the chat belongs to
   * @param {{text: string, plain: boolean, place: object, refs: string[]}} msg - `plain`: words alone, no command,
   *   card reference or file; `place`: the chat target to answer; `refs`: ids of the messages it replies to
   * @returns {Promise<{sessionId: string, text: string, tag?: object, working?: boolean} | null>} what to say there
   */
  async function chatAnswer(owner, { text: said, plain, place, refs = [] }) {
    const chatId = String(place.chatId);
    const asked = (a) => a.questions[a.said?.length ?? 0];
    const near = (a) => a.chats.some((c) => c.threadKey === place.threadKey);
    const waiting = pendingAsks().filter((a) => a.chats?.some((c) => c.app === place.key && c.chatId === chatId));
    // An approval is never read as a plain answer, whichever way it is asked: it is decided by `approvals` below,
    // so a message that is not a decision routes as the ordinary message it is. Today every approval ask is also
    // `native` (`!a.native` already excludes it), so this is a guard rather than a covered path: the chat route must
    // not depend on that invariant holding forever.
    const here = waiting.filter((a) => !a.native && !a.approval && asked(a));
    // A tool waiting for approval: only the person's private chat decides it.
    const approvals = place.direct === true ? waiting.filter((a) => a.approval && a.settle) : [];
    if (!here.length && !approvals.length) return null;
    const pass = () => {
      for (const a of here) if (near(a)) a.moved = true;
      return null;
    };
    if (!plain) return pass();
    const named = addressedBot(said, store.list());
    const words = String(named ? named.text : said).trim();
    const quotes = (a) => refs.some((id) => a.posts?.has(chatMessageRef(place.key, chatId, id)));
    const quoted = here.find(quotes);
    const outcome = !quoted && approvals.length ? approvalWord(words) : null;
    if (outcome) {
      const which = (approvals.some(quotes) ? approvals.filter(quotes) : approvals).filter((a) => !named || a.botId === named.bot.id);
      const asker = (a) => store.get(a.botId) ?? owner;
      const what = (a) => (zhBot(asker(a)) ? a.approval.display?.zh : null) ?? a.approval.display?.en ?? a.questions[0]?.question ?? '';
      if (which.length > 1) return { sessionId: '', text: whichAskText(owner, which.map((a) => ({ bot: asker(a), question: what(a) }))) };
      if (which.length === 1) {
        const [a] = which;
        const r = await answerAsk(a.id, { outcome }, { via: place.kind, who: place.who, thread: place.threadKey });
        return { sessionId: a.sessionId, text: r.ok ? decidedText(asker(a), outcome) : notAnsweredText(asker(a), r.reason), working: r.ok };
      }
    }
    if (!here.length) return null;
    // What is said in another thread of the chat belongs there; a message that opens one of its own may name an option.
    const opens = Boolean(place.rootId) && place.rootId === place.replyTo;
    const pool = (quoted ? [quoted] : here.filter((a) => opens || near(a))).filter((a) => !named || a.botId === named.bot.id);
    if (!pool.length || !words) return pass();
    let ask = null;
    let picked = null;
    if (pool.length === 1) {
      [ask] = pool;
      picked = pickOptions(asked(ask), words);
      if (!picked && !(quoted || (!named && near(ask) && !ask.moved))) return pass();
    } else {
      const hits = pool.map((a) => ({ a, p: pickOptions(asked(a), words) })).filter((x) => x.p);
      const byWords = hits.filter((x) => x.p.by === 'label');
      if (byWords.length === 1) [{ a: ask, p: picked }] = byWords;
      else if (hits.length) return { sessionId: '', text: whichAskText(owner, pool.map((a) => ({ bot: store.get(a.botId) ?? owner, question: asked(a).question }))) };
      else return pass();
    }
    const bot = store.get(ask.botId) ?? owner;
    ask.said = [...(ask.said ?? []), { id: asked(ask).id, selected: picked?.selected ?? [], ...(picked ? {} : { custom: words }) }];
    noteAskChat(ask, place);
    ask.moved = false;
    if (asked(ask)) return { sessionId: ask.sessionId, text: askTextFor(ask, bot, place), tag: { ask: ask.id } };
    const answers = ask.said;
    const r = await answerAsk(ask.id, { answers }, { via: place.kind, who: place.who, thread: place.threadKey });
    if (!r.ok) {
      ask.said = [];
      return { sessionId: ask.sessionId, text: notAnsweredText(bot, r.reason) };
    }
    return { sessionId: ask.sessionId, text: answeredText(bot, ask.questions, answers), working: true };
  }
  /**
   * One `user-questions/request` (the Agent-scoped waterfall `ctx.userQuestions.ask` runs). A request
   * from a bot's home or a task Session is recorded and settles with whichever answers first: the
   * rest of the chain (`next()`: the Harness window's card) or the panel (`answerAsk`). When no window
   * can ask (`NO_PROVIDER`) it waits for the panel; the request's abort, or any other failure, ends
   * it. The chain gets a signal that also aborts once the panel answered, so the window's card closes.
   * A timed question whose wait ran out (`ASK_TIMED_OUT`) stays answerable (`continued`): the panel
   * answers it through `userQuestions.answer`. Approval-intent questions (Computer Use asking to control an
   * application, or for the system keyboard and mouse) are decided here too, with the conversation's own
   * labels (Bots 0.36): the panel's card and the conversation's card race, and the first answer wins.
   * Plan reviews are only recorded; the conversation answers them.
   */
  function askRequest(request, next) {
    const sessionId = request?.agent?.session?.id;
    const bot = botOfSession(sessionId);
    const questions = Array.isArray(request?.questions) ? request.questions : [];
    if (!bot || questions.length === 0) return next();
    const approval = questions.length === 1 ? approvalQuestion(questions[0]) : null;
    // An approval-intent question keeps the wire's `native` marker, so a phone client keeps treating it as one to
    // answer in the conversation, as it did before (Bots 0.36); the panel decides it all the same, exactly as it
    // already decides a tool approval (`native` + `approval`).
    const native = questions.some((q) => q?.intent?.kind === 'approval' || q?.intent?.kind === 'plan-review');
    const ticket = ticketOf(sessionId);
    const ask = { id: `ask-${randomUUID()}`, botId: bot.id, sessionId, ...(ticket ? { ticketId: ticket.id } : {}), at: nowMs(), ...(native ? { native: true } : {}), ...(approval ? { approval } : {}), questions: questions.map((q) => askItem(q, native)) };
    asks.set(ask.id, ask);
    askNotice(ask, bot);
    const chain = () => {
      try {
        return Promise.resolve(next());
      } catch (error) {
        return Promise.reject(error);
      }
    };
    if (native && !approval) return chain().finally(() => asks.delete(ask.id));
    const original = request.signal instanceof AbortSignal ? request.signal : undefined;
    const panel = new AbortController();
    try {
      request.signal = original ? AbortSignal.any([original, panel.signal]) : panel.signal;
    } catch {
      // A frozen request keeps its own signal: the window's card then stays until the call ends.
    }
    const callId = request.wait?.timed === true && typeof request.wait.callId === 'string' ? request.wait.callId : '';
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (ok, value) => {
        if (done) return;
        done = true;
        original?.removeEventListener('abort', onAbort);
        delete ask.settle;
        if (!ok && callId && codeOf(value) === 'ASK_TIMED_OUT') Object.assign(ask, { continued: true, callId });
        else asks.delete(ask.id);
        panel.abort(new Error('the question was settled'));
        (ok ? resolve : reject)(value);
      };
      const onAbort = () => finish(false, original.reason);
      ask.settle = (answer) => finish(true, answer);
      if (original?.aborted) return onAbort();
      original?.addEventListener('abort', onAbort, { once: true });
      chain().then(
        (answer) => finish(true, answer),
        (error) => {
          if (codeOf(error) !== 'NO_PROVIDER') finish(false, error);
        },
      );
    });
  }
  // First in the chain: the Harness forwards the request to its window and holds it there until that
  // card is answered, so a listener after it would never hear of the question while a window is open.
  ctx.on('user-questions/request', (request, next) => askRequest(request, next), { prepend: true });

  /** An approval's text by language, from Harness's `displayReason` (text by language, or one string), or null. */
  function approvalDisplay(d) {
    if (typeof d === 'string') return d.trim() ? { en: clip(d.trim(), 600).text } : null;
    if (!d || typeof d !== 'object') return null;
    const out = {};
    for (const [lang, text] of Object.entries(d)) if (/^[a-z]{2}$/.test(lang) && typeof text === 'string' && text.trim()) out[lang] = clip(text.trim(), 600).text;
    return Object.keys(out).length ? out : null;
  }
  /**
   * One `approval/request` (Bots 0.17.2): a tool in a bot's home or task Session waits for the person
   * to allow it (a file write, a command outside the sandbox). Recorded like a question (`asks`, with
   * `approval`), so the panel, the task's row and its chat say it waits for them, and its requester hears
   * so. It settles with whichever answers first: the window's card (`next()`) or the panel (`answerAsk`:
   * allow once, or reject); the other card then closes. An abort of the call withdraws it. Approvals of
   * other Sessions pass by untouched. A bot the person set to approve tools automatically (#20) has each
   * one allowed once at once, with a log line, and nobody is asked.
   */
  function approvalRequest(request, next) {
    const sessionId = request?.agent?.session?.id;
    const bot = botOfSession(sessionId);
    if (!bot) return next();
    const ticket = ticketOf(sessionId);
    const tool = typeof request.toolName === 'string' ? request.toolName.trim() : '';
    if (bot.autoApprove === true) {
      if (request.signal instanceof AbortSignal && request.signal.aborted) return Promise.resolve('cancelled');
      ctx.logger?.info?.(`bots: allowed ${tool || 'a tool'} for @${bot.handle} without asking (approves tools automatically)${ticket ? ` in task ${ticket.id}` : ''}`);
      return Promise.resolve('allowed-once');
    }
    const callId = typeof request.callId === 'string' ? request.callId : '';
    const display = approvalDisplay(request.displayReason);
    const reason = typeof request.reason === 'string' ? clip(request.reason.trim(), 600).text : '';
    const ask = {
      id: `ask-${randomUUID()}`,
      botId: bot.id,
      sessionId,
      ...(ticket ? { ticketId: ticket.id } : {}),
      at: nowMs(),
      native: true,
      approval: { tool, ...(callId ? { callId } : {}), ...(display ? { display } : {}) },
      questions: [{ id: callId || 'approval', question: display?.en ?? (reason || `Run the tool "${tool || 'unknown'}"`) }],
    };
    asks.set(ask.id, ask);
    askNotice(ask, bot);
    const original = request.signal instanceof AbortSignal ? request.signal : undefined;
    const panel = new AbortController();
    try {
      request.signal = original ? AbortSignal.any([original, panel.signal]) : panel.signal;
    } catch {
      // A frozen request keeps its own signal: the window's card then stays until the call ends.
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = (outcome) => {
        if (done) return;
        done = true;
        original?.removeEventListener('abort', onAbort);
        delete ask.settle;
        asks.delete(ask.id);
        panel.abort(new Error('the approval was settled'));
        resolve(outcome);
      };
      const onAbort = () => finish('cancelled');
      ask.settle = finish;
      if (original?.aborted) return onAbort();
      original?.addEventListener('abort', onAbort, { once: true });
      let chain;
      try {
        chain = Promise.resolve(next());
      } catch (error) {
        chain = Promise.reject(error);
      }
      // A window that fails to answer fails closed, as Harness's own answerer does.
      chain.then(finish, () => finish('unavailable'));
    });
  }
  // First in the chain for the same reason: the window's forwarder holds the request until its card is answered.
  ctx.on('approval/request', (request, next) => approvalRequest(request, next), { prepend: true });
  // A continued question answered in the conversation: its reply reaches the Session.
  ctx.on('session/event', (session, event) => {
    const source = event?.type === 'user/message' ? event.data?.source : null;
    if (source?.kind !== 'user-question-reply') return;
    for (const a of asks.values()) if (a.continued && a.sessionId === session?.id && a.callId === source.callId) asks.delete(a.id);
  });

  /** One item per question, ids matching; labels among its options; a single-select question takes one answer. A reason when not. */
  function checkAnswers(questions, answers) {
    if (!Array.isArray(answers) || answers.length !== questions.length) return `give one answer for each of the ${questions.length} question(s)`;
    const out = [];
    for (const q of questions) {
      const mine = answers.filter((a) => a && typeof a === 'object' && a.id === q.id);
      if (mine.length !== 1) return `answer question "${q.id}" exactly once`;
      const a = mine[0];
      if (!Array.isArray(a.selected) || a.selected.some((s) => typeof s !== 'string')) return `"selected" of question "${q.id}" must be a list of option labels`;
      const selected = [...new Set(a.selected)];
      const custom = typeof a.custom === 'string' ? a.custom.trim().slice(0, 4000) : '';
      const unknown = selected.find((s) => !(q.options ?? []).some((o) => o.label === s));
      if (unknown !== undefined) return `"${unknown}" is not an option of question "${q.id}"`;
      if (selected.length === 0 && !custom) return `question "${q.id}" has no answer`;
      if (!q.multiSelect && selected.length + (custom ? 1 : 0) > 1) return `question "${q.id}" takes one answer`;
      out.push({ id: q.id, selected, ...(custom ? { custom } : {}) });
    }
    return out;
  }
  /**
   * POST /asks/:id/answer `{answers}`: the panel answers a waiting question; the timeline shows what was
   * answered. An approval takes `{outcome}`: 'allowed-once' or 'rejected' (Bots 0.17.2), plus
   * 'allowed-always'/'rejected-always' for an approval-intent question whose conversation card offers
   * them (Bots 0.36). `chat`: the chat it was answered from (`{via, who, thread}`, see `chatAnswer`).
   */
  async function answerAsk(id, body, chat = null) {
    const ask = asks.get(String(id ?? ''));
    if (!ask) return { ok: false, reason: 'no such question: it was answered already or is no longer waiting' };
    if (ask.approval) {
      const outcome = body?.outcome;
      const choice = approvalChoice(ask.approval, outcome);
      if (!choice) return { ok: false, reason: 'answer an approval with outcome "allowed-once" or "rejected" (or "allowed-always"/"rejected-always" when the question offers them)' };
      if (!ask.settle) return { ok: false, reason: 'the approval is no longer waiting' };
      // An approval-intent question settles with the very label its own options carry, so Computer Use reads the
      // answer exactly as it reads the conversation card's.
      if (choice.label !== undefined) ask.settle({ answers: [{ id: ask.questions[0].id, selected: [choice.label] }] });
      else ask.settle(choice.outcome);
      // Logged wherever it was decided: a persistent grant ("always") must leave a line even when nobody typed it.
      const what = ask.approval.kind === 'approval'
        ? `computer use${ask.approval.subject?.name ? ` on ${ask.approval.subject.name}` : ''}`
        : ask.approval.tool || 'a tool';
      const verb = outcome === 'rejected' || outcome === 'rejected-always' ? 'rejected' : outcome === 'allowed-always' ? 'always allowed' : 'allowed once';
      const where = chat ? `${chat.via}${chat.who ? ` (${chat.who})` : ''}` : 'the panel';
      ctx.logger?.info?.(`bots: ${verb} ${what} for @${store.get(ask.botId)?.handle ?? ask.botId} from ${where}`);
      return { ok: true };
    }
    if (ask.native) return { ok: false, reason: 'this one is answered in the conversation' };
    const items = checkAnswers(ask.questions, body?.answers);
    if (typeof items === 'string') return { ok: false, reason: items };
    if (ask.continued) {
      const uq = service(ctx, 'userQuestions');
      const agent = agents()?.get?.(ask.sessionId);
      if (typeof uq?.answer !== 'function' || !agent) return { ok: false, reason: 'the conversation is not running; answer the question there' };
      try {
        const taken = await uq.answer(agent, ask.callId, { answers: items });
        asks.delete(ask.id);
        if (!taken) return { ok: false, reason: 'the question is no longer waiting for an answer' };
      } catch (error) {
        if (codeOf(error) === 'REPLY_QUEUED') asks.delete(ask.id);
        return { ok: false, reason: error?.message ?? String(error) };
      }
    } else if (ask.settle) ask.settle({ answers: items });
    else return { ok: false, reason: 'the question is no longer waiting for an answer' };
    const said = (q) => {
      const a = items.find((x) => x.id === q.id);
      return `${q.question}\n→ ${[...a.selected, ...(a.custom ? [a.custom] : [])].join(', ')}`;
    };
    store.log({ from: 'user', to: ask.botId, text: ask.questions.map(said).join('\n\n'), kind: 'user', ...(chat ? { via: chat.via, ...(chat.who ? { who: chat.who } : {}), thread: chat.thread } : {}), ...(ask.ticketId ? { ticket: ask.ticketId } : chat ? {} : { thread: panelThreadKey(ask.sessionId) }) });
    return { ok: true };
  }

  // --- schedules ------------------------------------------------------------------------
  const schedule = () => {
    const s = service(ctx, 'schedule');
    if (!s) throw new Error('scheduled tasks are unavailable in this Harness');
    return s;
  };
  const entryView = (e) => ({
    id: e.id,
    title: e.title,
    prompt: e.prompt,
    kind: e.kind,
    scheduledAt: e.scheduledAt,
    status: e.status,
    timing: timingOfEntry(e),
    describe: describeTiming(timingOfEntry(e)),
    ...(e.executionActive ? { executionActive: true } : {}),
    ...(e.lastDelivery ? { lastDelivery: e.lastDelivery } : {}),
    sessionId: e.target?.kind === 'session' ? e.target.sessionId : null,
  });
  async function schedulesOf(bot) {
    const all = await schedule().catalog();
    for (const e of all) if (e?.id && e.title) scheduleTitles.set(e.id, e.title);
    const sessions = new Set(store.list().map((b) => b.sessionId).filter(Boolean));
    return all
      .filter((e) => e.target?.kind === 'session' && (bot ? e.target.sessionId === bot.sessionId : sessions.has(e.target.sessionId)))
      .map((e) => ({ ...entryView(e), botId: store.bySession(e.target.sessionId)?.id ?? null }));
  }
  const checkEntry = (result) => {
    if (result && typeof result === 'object' && 'code' in result && !('title' in result)) throw new Error(result.code === 'schedule_not_found' ? 'no such scheduled task' : String(result.code));
    return result;
  };
  async function scheduleSave(bot, { id, title, prompt, timing }, actor) {
    const t = String(title ?? '').trim().slice(0, 120);
    const p = String(prompt ?? '').trim();
    if (id) {
      const patch = {};
      if (t) patch.title = t;
      if (p) patch.prompt = p;
      if (timing) patch.timing = timing;
      return entryView(checkEntry(await schedule().edit({ id, action: 'update', patch }, actor)));
    }
    if (!t || !p || !timing) throw new Error('a new task needs a title, a prompt and a timing');
    const sessionId = await ensureSession(bot);
    return entryView(await schedule().create({ title: t, prompt: p, timing, target: { kind: 'session', sessionId } }, actor));
  }

  // --- bot lifecycle helpers -----------------------------------------------------------
  async function removeBot(bot) {
    dropDrawing(bot.id, 'deleted');
    try {
      for (const task of await schedulesOf(bot)) await schedule().edit({ id: task.id, action: 'delete' });
    } catch {
      // No schedule service or nothing to remove.
    }
    if (bot.sessionId) {
      uninstall(bot.sessionId);
      forgetSession(bot.sessionId);
      try {
        service(ctx, 'workspaceRegistry')?.archiveSession?.(bot.sessionId);
      } catch {
        // The conversation stays where it is.
      }
    }
    // Its threads go with it.
    for (const d of discussions.list({ botId: bot.id })) {
      uninstall(d.sessionId);
      forgetSession(d.sessionId);
      if (!d.archivedAt) {
        try {
          await service(ctx, 'workspaceRegistry')?.archiveSession?.(d.sessionId);
        } catch {
          // The conversation stays where it is.
        }
      }
      discussions.remove(d.key);
    }
    // Its tickets end with it; their conversations are archived now.
    for (const t of tickets.list({ botId: bot.id, archived: false })) {
      if (!t.ended) endTicket(t, { by: 'system', outcome: 'stopped' });
      if (t.sessionId) {
        uninstall(t.sessionId);
        forgetSession(t.sessionId);
        try {
          await service(ctx, 'workspaceRegistry')?.archiveSession?.(t.sessionId);
        } catch {
          // Archived at the next upkeep, or left as it is.
        }
      }
      tickets.archive(t.id);
    }
    // The tasks it asked for (from its home or its tasks) end too: nobody is left to read their reports.
    // They stay in the panel, stopped, where the user can still retry one.
    for (const t of tickets.list({ open: true })) {
      if (t.requester?.botId === bot.id) endTicket(t, { by: 'system', outcome: 'stopped', error: `@${bot.handle}, who asked for it, was removed` });
    }
    store.remove(bot.id);
    memory.dropBot(bot.id);
    topics.drop(bot.id);
    if (bot.avatar.kind === 'image') for (const f of [bot.id, `${bot.id}.type`]) rmSync(join(dir, 'avatars', f), { force: true });
  }

  function botStatus(bot) {
    const agent = bot.sessionId ? agents()?.get?.(bot.sessionId) : undefined;
    return agent ? (agent.status === 'running' ? 'running' : 'idle') : 'offline';
  }

  const sameRoute = (a, b) => Boolean(a && b && a.provider === b.provider && a.model === b.model);
  /** The Harness default model, as a selection: used when a bot is set back to "default". */
  function defaultSelection() {
    try {
      const def = service(ctx, 'agentDefaultModel')?.currentSelection?.();
      if (def?.provider && def?.model) return selectionOf(def);
    } catch {
      // No default exposed.
    }
    return null;
  }
  /**
   * Put `agent` on `next` only if it is still following the bot's previous model. A Session
   * whose current model differs was picked explicitly in that conversation and is preserved.
   */
  function followModel(agent, old, next) {
    if (!next) return;
    try {
      const current = agent?.model?.current?.();
      if (current && old && !sameRoute(current, old)) return;
      agent?.model?.select?.(next);
    } catch {
      // Kept on its current model.
    }
  }
  async function resolveThenFollow(id, old, next) {
    try {
      const found = await service(ctx, 'sessionController')?.resolveAgent?.(id);
      if (found && !('error' in found)) followModel(found.agent, old, next);
    } catch {
      // Session gone or offline: nothing to apply to.
    }
  }
  /**
   * Re-apply a bot's current model to all of its existing Sessions. A Harness Session persists
   * its own `model/selection` event and never re-reads the bot config, so changing the bot model
   * only takes effect if we select it on each of the bot's conversations. Sessions still on the
   * bot's previous model follow the change; ones explicitly pointed at another model are left
   * alone. Live agents are updated synchronously, sessions not in memory are resolved and updated
   * asynchronously. `prev` is the bot before the edit (null on creation).
   */
  function applyModel(bot, prev) {
    const next = bot.model ? selectionOf(bot.model) : defaultSelection();
    const old = prev?.model ? selectionOf(prev.model) : prev ? defaultSelection() : next;
    if (!next) return;
    const live = agents();
    // A Session persists its own model choice, so re-apply to every conversation of this bot that
    // may still be used. Besides open tasks, an ended-but-resumable task — `failed` (retryable) or
    // `stopped` (paused) — has an unfinished conversation and must follow the new model; otherwise
    // retrying/resuming it would run on the stale model (issue #63). Truly final tasks (`done`,
    // `canceled`) and archived ones are left on their old model.
    const taskSessions = tickets.list({ botId: bot.id })
      .filter((t) => !t.archivedAt && (!t.ended || ['failed', 'stopped'].includes(t.ended.outcome)))
      .map((t) => t.sessionId);
    const ids = [...new Set([bot.sessionId, ...discussions.list({ botId: bot.id, archived: false }).map((d) => d.sessionId), ...taskSessions])].filter(Boolean);
    for (const id of ids) {
      const agent = live?.get?.(id);
      if (agent) followModel(agent, old, next);
      else void resolveThenFollow(id, old, next);
    }
  }

  // --- AI avatars, through the images plugin's generate_image tool ---------------------
  const imageTool = () => {
    try {
      return ctx.tools?.get?.('generate_image');
    } catch {
      return undefined;
    }
  };
  function imageGenAvailable() {
    return Boolean(imageTool());
  }
  /**
   * The Images plugin as the Apps tab features it: whether this Harness has it (`installed`), switched on
   * (`enabled`), and its tool there to call now (`ready`). `canInstall`: Harness's plugin manager is at hand.
   */
  async function imagesState() {
    const pm = service(ctx, 'pluginManager');
    let row = null;
    try {
      row = typeof pm?.listBundles === 'function' ? ((await pm.listBundles()) ?? []).find((b) => b?.name === IMAGES_PLUGIN.package) ?? null : null;
    } catch {
      row = null;
    }
    const ready = imageGenAvailable();
    const installed = ready || row?.installed === true;
    return {
      ...IMAGES_PLUGIN,
      installed,
      enabled: ready || (installed && row?.enabled === true),
      ready,
      version: typeof row?.version === 'string' ? row.version : '',
      canInstall: typeof pm?.installBundle === 'function',
    };
  }
  /** Why a change Harness's plugin manager made did not go through, in a sentence. */
  function pluginChangeFailure(result) {
    if (result?.application === 'cancelled') return 'the install took more than 5 minutes and was stopped';
    if (result?.application === 'overridden') return 'another setting of this Harness keeps the plugin off; turn it on from the Plugins page';
    if (result?.pendingBuilds?.length) return `the install waits for build scripts to be approved (${result.pendingBuilds.join(', ')}); install it from the Plugins page`;
    const code = result?.error?.code ?? 'failed';
    const detail = String(result?.error?.diagnostic ?? '').trim() || String(result?.packageResult?.output ?? '').trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
    return detail ? `${code}: ${detail.slice(0, 400)}` : code;
  }
  /**
   * Install the Images plugin through Harness's plugin manager (the latest release, from the registry), or
   * switch it back on when it is installed and off. `application`: `applied` when its tool is there now,
   * `restart-required` when it loads at the next start of Harness.
   */
  async function installImages() {
    const pm = service(ctx, 'pluginManager');
    const before = await imagesState();
    if (before.ready) return { ok: true, application: 'applied', version: before.version, images: before };
    if (!before.canInstall) return { ok: false, reason: `no plugin manager is at hand here: install ${IMAGES_PLUGIN.package} from the Plugins page of Harness` };
    let result = null;
    if (!before.installed) {
      const requestId = randomUUID();
      const timer = setTimeout(() => void Promise.resolve().then(() => pm.cancelInstall?.(requestId)).catch(() => {}), 300_000);
      try {
        result = await pm.installBundle(IMAGES_PLUGIN.package, { requestId });
      } finally {
        clearTimeout(timer);
      }
    } else if (!before.enabled) {
      result = await pm.setBundleEnabled(IMAGES_PLUGIN.package, true);
    }
    if (result && result.application !== 'applied' && result.application !== 'restart-required') return { ok: false, reason: pluginChangeFailure(result) };
    const images = await imagesState();
    // Installed and on, with its tool still missing: it loads when Harness starts again.
    return { ok: true, application: images.ready ? 'applied' : 'restart-required', version: images.version || String(result?.version ?? ''), images };
  }
  /**
   * Computer Use of Harness itself, as the app library features it. `supported`: this machine is a Mac;
   * `offered`: this Harness ships it; `enabled`: switched on in Harness; `loaded`: its provider runs now;
   * `permissions`: what macOS grants its helper app (null: not read); `mode`: the preset new conversations
   * start on (its tool exists only in conversations on `preset`). `canEnable`: Harness's plugin manager is at hand.
   * Reading the permissions may start the helper, and opens no prompt of macOS.
   */
  async function computerUseState() {
    const pm = service(ctx, 'pluginManager');
    let row = null;
    try {
      row = typeof pm?.listBundles === 'function' ? ((await pm.listBundles()) ?? []).find((b) => b?.name === COMPUTER_USE.package) ?? null : null;
    } catch {
      row = null;
    }
    const access = service(ctx, 'cuaAccess');
    const loaded = typeof access?.systemStatus === 'function';
    let permissions = null;
    if (loaded) {
      let timer;
      try {
        const status = await Promise.race([access.systemStatus(), new Promise((_, reject) => (timer = setTimeout(() => reject(new Error('timeout')), 4000)))]);
        if (status?.platform === 'darwin') permissions = { accessibility: status.accessibility === true, screenRecording: status.screenRecording === true };
      } catch {
        permissions = null;
      } finally {
        clearTimeout(timer);
      }
    }
    let mode = '';
    try {
      mode = String(service(ctx, 'agentPresets')?.defaultId ?? '');
    } catch {
      mode = '';
    }
    return {
      ...COMPUTER_USE,
      supported: platform === 'darwin',
      offered: loaded || (Boolean(row) && row.availability !== 'missing' && row.error?.code !== 'unsupported-platform'),
      enabled: loaded || row?.enabled === true,
      loaded,
      permissions,
      mode,
      version: typeof row?.version === 'string' ? row.version : '',
      canEnable: typeof pm?.setBundleEnabled === 'function',
    };
  }
  /** Switch Harness's Computer Use on. `application`: `applied` when it runs now, `restart-required` when it loads at the next start of Harness. */
  async function enableComputerUse() {
    const pm = service(ctx, 'pluginManager');
    const before = await computerUseState();
    if (!before.supported) return { ok: false, reason: 'Computer Use of Harness runs on macOS only' };
    if (before.enabled) return { ok: true, application: before.loaded ? 'applied' : 'restart-required', computerUse: before };
    // Without the plugin manager nothing says whether this Harness has it: the Plugins page does.
    if (!before.canEnable) return { ok: false, reason: 'no plugin manager is at hand here: turn Computer Use on from the Plugins page of Harness' };
    if (!before.offered) return { ok: false, reason: 'this Harness has no Computer Use: update DeepSeek Harness' };
    const result = await pm.setBundleEnabled(COMPUTER_USE.package, true);
    if (result && result.application !== 'applied' && result.application !== 'restart-required') return { ok: false, reason: pluginChangeFailure(result) };
    const computerUse = await computerUseState();
    return { ok: true, application: computerUse.loaded ? 'applied' : 'restart-required', computerUse };
  }
  /**
   * Have Harness ask macOS for one permission of the helper app: on the Mac that runs Harness, the privacy pane
   * opens with Harness's guide beside it. Asking grants nothing: the person switches the helper on there.
   */
  async function requestComputerUsePermission(permission, lang) {
    if (permission !== 'accessibility' && permission !== 'screenRecording') return { ok: false, reason: 'permission is accessibility or screenRecording' };
    const access = service(ctx, 'cuaAccess');
    if (typeof access?.requestPermission !== 'function') return { ok: false, reason: 'Computer Use is not running in this Harness: turn it on first' };
    try {
      await access.requestPermission(permission, lang === 'zh' ? 'zh' : 'en');
    } catch (error) {
      return { ok: false, reason: `macOS did not open the permission: ${error?.message ?? error}` };
    }
    return { ok: true, computerUse: await computerUseState() };
  }
  /** The prompt an avatar is drawn from: who the bot is, as a flat, legible profile picture. */
  function avatarPrompt(bot, extra) {
    const who = [bot.name, bot.bio, bot.persona.split(/\n/)[0]].filter(Boolean).join(' — ').slice(0, 500);
    return [
      `A square profile avatar for an AI assistant character: ${who}.`,
      extra ? `Style notes from the user: ${String(extra).slice(0, 400)}.` : 'Modern flat vector illustration, a friendly character or emblem centred, bold simple shapes, soft gradient background in one dominant colour, high contrast, no text, no letters, no watermark, no border.',
      'It must read clearly at 32×32 pixels.',
    ].join(' ');
  }
  /** Draw a picture for `bot` with the Images plugin's generate_image; its bytes and type. `signal` gives up on it. */
  async function drawAvatar(bot, extra, signal) {
    const tool = imageTool();
    if (!tool) throw new Error('the Images plugin (generate_image) is not installed or turned off');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('the image service did not answer within 5 minutes')), 300_000);
    const stop = () => controller.abort(signal?.reason ?? new Error('stopped'));
    if (signal?.aborted) stop();
    else signal?.addEventListener?.('abort', stop, { once: true });
    let value;
    try {
      for (let attempt = 1; ; attempt += 1) {
        try {
          value = await tool.execute({ prompt: avatarPrompt(bot, extra), size: '1024x1024', n: 1 }, { signal: controller.signal });
          break;
        } catch (error) {
          const message = String(error?.message ?? error);
          // Gateways drop long image requests now and then; those are worth another try.
          // Given up on (out of time, or replaced): why, rather than the tool's own abort message.
          if (controller.signal.aborted) throw new Error(controller.signal.reason instanceof Error ? controller.signal.reason.message : message);
          if (attempt >= AVATAR_ATTEMPTS || !TRANSIENT.test(message)) {
            throw new Error(TRANSIENT.test(message) ? `the image service failed ${attempt} times in a row (${message}); try again in a moment` : message);
          }
          ctx.logger?.warn?.(`bots: avatar for @${bot.handle}, attempt ${attempt} failed: ${message}; retrying`);
          await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
        }
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', stop);
    }
    const path = value?.images?.[0]?.path;
    const type = value?.images?.[0]?.mediaType;
    if (!path || !/^image\/(png|jpeg|webp|gif)$/.test(String(type))) throw new Error('the image model returned no picture');
    const bytes = readFileSync(path);
    if (bytes.length > 8 * 1024 * 1024) throw new Error('the generated picture is too large');
    return { bytes, type };
  }

  /**
   * Drawings under way, by bot: only the latest asked for a bot counts. `sessionId`: the bot
   * conversation that asked (it gets a note when the drawing ends), none for a person's own
   * conversation or the panel (they wait for it). Kept in memory only: a restart drops them, and
   * nobody hears of one dropped that way.
   */
  const drawings = new Map();
  /** Message id of a drawing's note → the Threads of the turn that asked for it (the answer to the person goes there). */
  const drawingOrigins = new Map();
  /** One drawing whose outcome nobody waits for any more: an avatar change since replaced it. */
  function dropDrawing(botId, by) {
    const job = drawings.get(botId);
    if (!job) return;
    drawings.delete(botId);
    job.droppedBy = by ?? 'panel';
    job.controller.abort(new Error('replaced by a newer avatar change'));
  }
  /**
   * Draw `bot`'s avatar: the drawing replaces any still under way for it, and its picture is saved
   * when it is still the latest asked once it is ready. `job.done` resolves to the bot with its new
   * picture, or rejects with why not (`dropped`: replaced meanwhile, or the bot is gone).
   */
  function startDrawing(bot, extra, { sessionId = null, by = null } = {}) {
    dropDrawing(bot.id, sessionId ?? 'panel');
    const job = { id: `a${randomUUID().replace(/-/g, '').slice(0, 12)}`, botId: bot.id, handle: bot.handle, name: bot.name, sessionId, by, at: nowMs(), controller: new AbortController() };
    drawings.set(bot.id, job);
    const current = () => drawings.get(bot.id) === job;
    job.done = (async () => {
      try {
        const { bytes, type } = await drawAvatar(store.get(bot.id) ?? bot, extra, job.controller.signal);
        const now = store.get(bot.id);
        if (!current() || !now) throw Object.assign(new Error(now ? 'its avatar was changed meanwhile' : 'the bot was deleted'), { dropped: true });
        return savePicture(now, bytes, type, 'ai');
      } catch (error) {
        if (error?.dropped || (current() && store.get(bot.id))) throw error;
        throw Object.assign(new Error(store.get(bot.id) ? 'its avatar was changed meanwhile' : 'the bot was deleted'), { dropped: true });
      } finally {
        if (current()) drawings.delete(bot.id);
      }
    })();
    return job;
  }
  /** Draw `bot`'s avatar and wait for it (the panel, a person's own conversation): the bot with its picture. */
  async function generateAvatar(bot, extra) {
    if (!imageTool()) throw new Error('the Images plugin (generate_image) is not installed or turned off');
    try {
      return await startDrawing(bot, extra).done;
    } catch (error) {
      throw new Error(error?.dropped ? `no picture was saved: ${error.message}` : String(error?.message ?? error));
    }
  }
  /**
   * A drawing a bot asked for goes on without it: the caller's turn goes on, and its conversation
   * gets one note when the drawing ends (ready, or why not). A home takes it steered, so drawings that
   * end together arrive together; a task's Session takes it like any message for its task (once it
   * has a worker slot), unless the task has ended. A drawing replaced from the same conversation, or
   * dropped by a restart, sends nothing.
   */
  function drawInBackground(bot, extra, caller) {
    const job = startDrawing(bot, extra, { sessionId: caller.sessionId, by: caller.bot.id });
    // The Threads of the asking turn: the note's answer goes back where the person asked.
    const origins = (() => {
      try {
        return channels.replyPlan(caller.sessionId).origins.map(({ body: _b, tickets: _t, ...o }) => o).filter((o) => o.threadKey);
      } catch {
        return [];
      }
    })();
    const who = `@${job.handle}`;
    job.done.then(
      (saved) => noteDrawing(job, origins, `[Avatar ready] The new avatar of ${who} (${saved?.name ?? job.name}) is ready and shows in Bots now. Tell the person if they are waiting for it.`),
      (error) => {
        const reason = String(error?.message ?? error).slice(0, 300);
        if (!error?.dropped) return noteDrawing(job, origins, `[Avatar failed] The picture for ${who} could not be drawn: ${reason}. Its avatar is unchanged.`);
        if (job.droppedBy !== job.sessionId) return noteDrawing(job, origins, `[Avatar dropped] The picture for ${who} was not used: ${reason}.`);
        return undefined;
      },
    );
    return job;
  }
  /** A drawing's note to the conversation that asked for it (`job.sessionId`): see `drawInBackground`. */
  async function noteDrawing(job, origins, text) {
    try {
      const key = `avatar:${job.id}`;
      const content = [{ type: 'text', text }];
      const source = { kind: 'agent-message', form: 'relay' };
      const t = ticketOf(job.sessionId);
      if (t) {
        const cur = tickets.get(t.id);
        if (cur && !cur.ended && !cur.archivedAt) await toTicket(cur, { content, source, key });
        return;
      }
      const asker = store.get(job.by);
      if (!asker) return;
      if (origins.length) {
        drawingOrigins.set(`${MESSAGE_PREFIX}${key}`, origins);
        // A note never delivered (Harness gone meanwhile) leaves nothing behind for long.
        while (drawingOrigins.size > 200) drawingOrigins.delete(drawingOrigins.keys().next().value);
      }
      // The asking bot may have started a new topic since: the note goes to the conversation it has now.
      await sendTo(await agentOf(asker), { content, source, mode: 'steer', key });
    } catch (error) {
      ctx.logger?.warn?.(`bots: the note about @${job.handle}'s avatar did not arrive: ${error?.message ?? error}`);
    }
  }
  /** Store `bytes` as the bot's picture avatar. */
  function savePicture(bot, bytes, type, source) {
    mkdirSync(join(dir, 'avatars'), { recursive: true });
    writeFileSync(join(dir, 'avatars', bot.id), bytes);
    writeFileSync(join(dir, 'avatars', `${bot.id}.type`), type);
    return store.patch(bot.id, { avatar: { kind: 'image', ...(source ? { source } : {}), url: `${R}/avatar/${bot.id}?v=${Date.now().toString(36)}`, color: bot.avatar.color } });
  }
  /** The image type of `bytes` by its first bytes: PNG, JPEG, WebP or GIF; else ''. */
  function pictureType(bytes) {
    if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
    if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
    if (bytes.length > 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
    if (bytes.length > 6 && /^GIF8[79]a$/.test(bytes.toString('latin1', 0, 6))) return 'image/gif';
    return '';
  }
  /** A picture file on this computer becomes the bot's avatar (a tool's `avatar_file`). */
  function avatarFromFile(bot, file) {
    const path = String(file ?? '').trim().replace(/^~(?=\/)/, homedir());
    if (!isAbsolute(path)) throw new Error('avatar_file must be an absolute path to an image file');
    let bytes;
    try {
      if (statSync(path).size > MAX_AVATAR) throw new Error('the image is larger than 2 MB');
      bytes = readFileSync(path);
    } catch (error) {
      throw new Error(/2 MB/.test(String(error?.message)) ? error.message : `cannot read ${path}: ${error?.code ?? error?.message ?? error}`);
    }
    const type = pictureType(bytes);
    if (!type) throw new Error('avatar_file must be a PNG, JPEG, WebP or GIF image');
    return savePicture(bot, bytes, type);
  }
  /** Back to letters: the picture is removed. */
  function clearPicture(bot) {
    for (const f of [bot.id, `${bot.id}.type`]) rmSync(join(dir, 'avatars', f), { force: true });
    return store.patch(bot.id, { avatar: { kind: 'initials', color: bot.avatar.color } });
  }
  const AVATAR_PARAMS = {
    avatar_prompt: {
      type: 'string',
      description:
        'Draw a picture avatar with AI from this description of the look and style (e.g. "photorealistic portrait of a woman in her thirties, studio light"). Needs the Images plugin (the result says so when it is not available). Called from a bot\'s conversation, the drawing runs in the background: the call returns at once and a note arrives in this conversation when the picture is ready (or why it failed), so never wait or poll for it. A restart of Harness drops a drawing still under way, without a note.',
    },
    avatar_file: { type: 'string', description: 'Absolute path of an image file on this computer (PNG, JPEG, WebP or GIF, at most 2 MB) to use as the avatar picture.' },
  };
  /**
   * Apply a tool's picture arguments to `bot`; the note says what happened (a failed drawing leaves
   * the rest of the change in place). From a bot's conversation (`caller.bot`), a drawing runs in the
   * background and the note says a message will come; from a person's own conversation it is awaited.
   * Any other avatar change replaces a drawing still under way.
   */
  async function applyPicture(bot, args, caller = {}) {
    const by = caller.sessionId ?? 'panel';
    if (typeof args.avatar_file === 'string' && args.avatar_file.trim()) {
      const saved = avatarFromFile(bot, args.avatar_file);
      dropDrawing(bot.id, by);
      return { bot: saved, note: ' Its avatar is now that picture.' };
    }
    if (typeof args.avatar_prompt === 'string' && args.avatar_prompt.trim()) {
      if (!imageGenAvailable()) return { bot, note: ' No picture was drawn: AI avatars need the Images plugin (generate_image), which is not installed or is turned off. The user can install it in the Bots panel (the Apps page of any bot, under Featured) or from the Plugins page of Harness, or upload a picture on the bot\'s Profile page; avatar_file takes an image file.' };
      if (caller.bot && caller.sessionId) {
        drawInBackground(bot, args.avatar_prompt, caller);
        return { bot, drawing: true, note: ' Its avatar picture is being drawn in the background (often a minute or more); the current avatar stays until then. A note arrives in this conversation when it is ready, or with the reason if it fails: do not wait or poll for it, carry on.' };
      }
      try {
        return { bot: await generateAvatar(bot, args.avatar_prompt), note: ' Its avatar is now a picture drawn from that description.' };
      } catch (error) {
        return { bot, note: ` The picture could not be drawn: ${String(error?.message ?? error).slice(0, 300)}` };
      }
    }
    if (args.avatar_clear === true && bot.avatar.kind === 'image') {
      dropDrawing(bot.id, by);
      return { bot: clearPicture(bot), note: ' Its avatar is back to letters.' };
    }
    if (args.avatar_clear === true || args.initials || args.color) dropDrawing(bot.id, by);
    return { bot, note: '' };
  }

  // --- who calls a tool ----------------------------------------------------------------------
  /**
   * Who calls a tool: the conversation it runs in; or, for a Harness subagent or fork (its Session
   * header says `origin: 'subagent'` and names the `parentSession` that made it), the bot home or task
   * Session it descends from, which it then acts as (a helper inside task t1 is task t1, with its
   * limits). `bot`: that conversation's bot; none for a person's own conversation (a top-level Session
   * no bot owns, or a helper of one). `restricted`: a helper whose line cannot be traced to a
   * conversation (a creator that is gone was no bot's, or a loop); it acts for no one.
   * @returns {{sessionId: string|undefined, bot?: object, restricted?: true}}
   */
  function actorOf(exec) {
    const own = exec?.agent?.session?.id;
    const ownBot = botOfSession(own);
    if (!own || ownBot) return { sessionId: own, ...(ownBot ? { bot: ownBot } : {}) };
    const live = agents();
    let header = exec.agent.session.header ?? live?.get?.(own)?.session?.header;
    const seen = new Set([own]);
    while (header?.origin === 'subagent' && typeof header.parentSession === 'string' && header.parentSession !== '') {
      const parent = header.parentSession;
      if (seen.has(parent)) return { sessionId: own, restricted: true };
      seen.add(parent);
      const bot = botOfSession(parent);
      if (bot) return { sessionId: parent, bot };
      const up = live?.get?.(parent);
      if (!up) return { sessionId: own, restricted: true };
      // A live creator without a header cannot be a helper itself: a top-level conversation.
      header = up.session?.header ?? {};
    }
    return { sessionId: own };
  }
  /** The caller (`actorOf`); one that acts for no one is refused. */
  function actor(exec) {
    const a = actorOf(exec);
    if (a.restricted) throw new Error('this conversation is a helper whose starting conversation cannot be traced (it is gone), so it cannot act on bots or tasks; report what you found to whoever started you instead');
    return a;
  }

  // --- what bot_recall reads ---------------------------------------------------------------
  /**
   * Who reads with bot_recall (an `actorOf` caller): a ticket Session (limited to its task), the router
   * home, another home; a helper that cannot be traced reads nothing; else unlimited (the user).
   */
  function viewerOf(caller) {
    if (caller?.restricted) return { kind: 'restricted' };
    const sessionId = caller?.sessionId;
    const t = ticketOf(sessionId);
    if (t) return { kind: 'ticket', ticketId: t.id };
    // A home, or a thread of one (Bots 0.10).
    const bot = botOfSession(sessionId);
    if (!bot) return undefined;
    return isRouterHome(bot, sessionId) ? { kind: 'router' } : { kind: 'home' };
  }
  /**
   * Whether the person who asked for task `t` from a chat is paired there now (by their id, or for a
   * task from before ids were kept, their name): a task of the same group reads it then (`ticketScope`).
   */
  function askedByPaired(t) {
    const p = parseThreadKey(t?.origin?.threadKey);
    if (!p || p.kind === 'panel' || !p.appKey) return false;
    return channels.pairedWith(p.appKey, { id: t.origin?.ids?.user ?? '', name: t.origin?.who ?? '' });
  }
  /** Threads as bot_recall reads them: stored with tickets, seen lately in a chat, or a panel conversation; the timeline's latest messages there. */
  const recallThreads = {
    thread: (key) => {
      const stored = tickets.thread(key);
      if (stored) return stored;
      const info = channels.threadInfo(key);
      if (info) return { key, kind: info.kind, label: threadLabel(info) };
      return isPanelThread(key) ? { key, kind: 'panel', label: threadLabel(key) } : undefined;
    },
    subscribers: (key) => tickets.subscribers(key),
    recent: (key) =>
      store
        .messages({ limit: 2000 })
        .filter((m) => m.thread === key)
        .slice(-10)
        .map((m) => ({ at: m.at, who: m.from === 'user' ? m.who || 'the user' : m.from === 'schedule' ? 'schedule' : handleOf(m.from), text: m.text })),
  };
  /** One stored Session event as a transcript line, or ''. */
  function eventLine(e) {
    const d = e?.data ?? {};
    if (e?.type === 'user/message') {
      const said = textOf(d.content);
      return said ? `[${d.source?.kind === 'user' ? 'user' : 'message'}] ${said}` : '';
    }
    if (e?.type === 'assistant/message') {
      const parts = [];
      for (const b of Array.isArray(d.message?.content) ? d.message.content : []) {
        if (b?.type === 'text' && b.text?.trim() && !isNoReply(b.text)) parts.push(`[assistant] ${b.text.trim()}`);
        else if (b?.type === 'tool-call') {
          let args = '';
          try {
            args = typeof b.argsRaw === 'string' ? b.argsRaw : JSON.stringify(b.args ?? b.arguments ?? b.input ?? {});
          } catch {
            args = '';
          }
          parts.push(`[tool] ${b.name ?? b.toolName ?? 'tool'} ${args.slice(0, 400)}`);
        }
      }
      return parts.join('\n');
    }
    if (e?.type === 'tool/result') {
      const said = textOf(d.message?.content ?? d.content);
      return said ? `[result] ${said.slice(0, 600)}` : '';
    }
    return '';
  }
  /** A ticket Session's conversation: from its stored log when Harness has one, else from the runs this process recorded. */
  async function transcriptOf(t) {
    const events = t.sessionId ? await readHistory(t.sessionId).catch(() => null) : null;
    const fromLog = (events ?? []).map(eventLine).filter(Boolean);
    if (fromLog.length) return fromLog;
    const lines = [...(doneLogs.get(t.id) ?? []), ...(ticketLogs.get(t.id)?.log ?? []), ...(t.sessionId ? openTasks.get(t.sessionId)?.log ?? [] : [])];
    return lines.length ? lines : `(No transcript of task ${t.id} is kept here; its reports are at ticket/${t.id}/reports.)`;
  }

  // --- the model's tools ------------------------------------------------------------------
  const callerBot = (exec) => actor(exec).bot;
  function ownSquadScope(bot) {
    const id = squadOf(bot);
    if (!id) throw new Error('only a member of a squad can use squad memory');
    return squadScope(id);
  }
  const resolve = (ref, what = 'bot') => {
    const bot = store.find(ref);
    if (!bot) throw new Error(`no ${what} "${ref}". Known bots: ${store.list().map((b) => `@${b.handle}`).join(', ') || 'none'}`);
    return bot;
  };
  const anyValue = { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } };
  const text = (s) => [{ type: 'text', text: s }];
  const skillInput = {
    type: 'array',
    items: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', required: true }, description: { type: 'string' }, content: { type: 'string', description: 'Markdown instructions the bot loads when the skill applies.' } } },
  };
  const abilityIds = ABILITIES.map((a) => a.id);
  // A new bot starts with every ability but the risky ones (managing Harness plugins), as a hired template bot does (0.27.3).
  const newBotTools = () => ({ deny: denyFor(ABILITIES.filter((a) => a.risky).map((a) => a.id)) });
  function toolsForCapabilities(capabilities) {
    if (!Array.isArray(capabilities)) throw new Error('capabilities must be an array of built-in ability IDs');
    for (const id of capabilities) {
      if (!abilityIds.includes(id)) throw new Error(`unknown capability ${JSON.stringify(id)}; choose from ${abilityIds.join(', ')}`);
    }
    return { deny: denyFor(abilityIds.filter((id) => !capabilities.includes(id))) };
  }
  async function modelArg(value) {
    const [provider, ...rest] = typeof value === 'string' ? value.split('::') : [];
    const model = rest.join('::');
    if (!provider?.trim() || !model.trim()) throw new Error('model must be a provider::model string');
    if (provider.length > 200 || model.length > 200) throw new Error('provider and model IDs must each fit in 200 characters');
    const llm = service(ctx, 'llm');
    if (!llm?.listProviders || !llm.listModels) throw new Error('the Harness model catalog is unavailable');
    if (!llm.listProviders().some((p) => p.id === provider)) throw new Error(`unknown model provider "${provider}"`);
    const models = await llm.listModels(provider);
    if (!models.some((m) => m.id === model)) throw new Error(`unknown model "${model}" for provider "${provider}"`);
    return { provider, model };
  }
  const card = (bot) => `@${bot.handle} — ${bot.name}${bot.role === 'primary' ? ' (dispatcher)' : ''}`;
  const tooManySkills = (n) => {
    if (n > MAX_SKILLS) throw new Error(`a bot keeps at most ${MAX_SKILLS} skills (this would make ${n}); remove some first`);
  };
  /** The tool-result sentence for skills asked on that the store had to leave off (past MAX_SKILLS_ON). */
  const offNote = (asked, saved) => {
    const names = new Set((asked ?? []).map((s) => String(s?.name ?? '').trim().toLowerCase()));
    const off = saved.skills.filter((s) => !s.enabled && names.has(s.name.toLowerCase())).map((s) => s.name);
    return off.length ? ` Added switched off, since at most ${MAX_SKILLS_ON} skills can be on at once: ${off.join(', ')}. To use them, remove skills it no longer needs (remove_skills) or ask the user to switch some off in Bots.` : '';
  };

  const artifactTool = defineTool({
    name: 'bots_artifact',
    description: 'Only for explicit requests to create or revise an interactive artifact. Otherwise hand over downloadable files with present. Keep the page local. Include the returned marker verbatim in your reply or report.',
    parameters: {
      action: { type: 'string', enum: ['create', 'read', 'update'], required: true },
      title: { type: 'string', description: 'Short title when creating.' },
      id: { type: 'string', description: 'Artifact id for read or update.' },
      base_version: { type: 'integer', description: 'For update, the latest version returned by read.' },
      html: { type: 'string', description: 'Complete replacement HTML for create/update, with inline JS/CSS. No external dependencies.' },
    },
    output: { schema: anyValue, render: (_a, v) => text(v.text) },
    execute: async (args, exec) => {
      const { bot } = actor(exec);
      if (!bot) throw new Error('Open Artifacts requires a Bots conversation.');
      if (bot.tools?.deny?.includes(args.action === 'read' ? 'read' : 'write')) throw new Error('This bot does not have file access.');
      return (await local()).run(args);
    },
  });

  let unregisterArtifacts;
  function syncArtifactPlugin() {
    if (settings.get().openArtifacts && (nativeAvailable || deps.localArtifacts)) {
      unregisterArtifacts ??= ctx.tools.register(artifactTool);
    } else {
      unregisterArtifacts?.();
      unregisterArtifacts = undefined;
      return retireArtifacts();
    }
  }
  ctx.effect(() => {
    syncArtifactPlugin();
    return () => {
      unregisterArtifacts?.();
      unregisterArtifacts = undefined;
      return retireArtifacts();
    };
  }, 'bots: Open Artifacts');

  const tools = [
    defineTool({
      name: 'bot_list',
      description: "List the user's bots: handle, name, role, team, status (of the bot's own conversation), open tasks (each works in a conversation of its own: how many are running, waiting or idle), bio, skills, apps and scheduled tasks. Use it before delegating to find the right bot.",
      parameters: {},
      output: { schema: anyValue, render: (_a, v) => text(v.text), presentationMeta: (_a, v) => lossless({ bots: v.bots }) },
      isConcurrencySafe: () => true,
      execute: async () => {
        const bots = store.list();
        let tasks = [];
        try {
          tasks = await schedulesOf(null);
        } catch {
          tasks = [];
        }
        const lines = await Promise.all(bots.map(async (b) => {
          const sk = b.skills.filter((s) => s.enabled).map((s) => s.name);
          const ap = appsOf(b).map((a) => a.name);
          const ts = tasks.filter((t) => t.botId === b.id).map((t) => `${t.title} (${t.describe}${t.status !== 'active' ? `, ${t.status}` : ''})`);
          const open = openTasksText(await Promise.all(tickets.list({ botId: b.id, open: true }).map(async (t) => ({ stage: stageOf(t), run: await runStateOf(t) }))), nowMs());
          // Its team (0.16), by id and name, as bot_create and bot_update take it.
          const team = b.team && b.role !== 'primary' ? teamsHere().find((x) => x.id === b.team) : undefined;
          const on = team ? `, team ${team.id} (${team.name.en})${b.lead ? ', lead' : ''}` : '';
          return [`${card(b)} [${botStatus(b)}${open ? ' in its own conversation' : ''}${on}${open ? `, ${open}` : ''}]${b.bio ? `: ${b.bio}` : ''}`, sk.length ? `  skills: ${sk.join(', ')}` : '', ap.length ? `  apps: ${ap.join(', ')}` : '', ts.length ? `  scheduled: ${ts.join('; ')}` : ''].filter(Boolean).join('\n');
        }));
        return { ok: true, text: lines.length ? lines.join('\n') : 'No bots yet.', bots: bots.map(face) };
      },
    }),
    defineTool({
      name: 'bot_create',
      description: 'Create a new bot with its own persona, avatar and skills, and its own conversation. Do it when the user asks, or when a recurring kind of work clearly needs a specialist; say what you created.',
      parameters: {
        name: { type: 'string', required: true, description: 'Display name.' },
        handle: { type: 'string', description: 'Lowercase a-z, 0-9 and dashes; derived from the name when left out.' },
        bio: { type: 'string', description: 'One line describing what the bot does, shown on its card and to other bots.' },
        persona: { type: 'string', description: 'Who the bot is and how it works, in the second person ("You are …"). Several sentences.' },
        initials: { type: 'string', description: 'Avatar letters, at most two; derived from the name (pinyin initials for a Chinese name) when left out.' },
        color: { type: 'string', description: 'Avatar background colour, CSS hex.' },
        ...AVATAR_PARAMS,
        skills: { ...skillInput, description: 'Skills to give it.' },
        model: { type: 'string', description: 'A provider::model from the Harness model catalog. Omit to use the Harness default.' },
        capabilities: { type: 'array', items: { type: 'string', enum: abilityIds }, description: 'Built-in ability groups to enable. All other groups are switched off. Omit for the defaults (every group but plugins), or pass [] to switch off every group.' },
        team: { type: 'string', description: 'A team it joins (its id or name, as bot_list shows them: a hired one or one the person made); leave it out for none. Its work then comes through the team\'s lead, if it has one.' },
      },
      output: { schema: anyValue, render: (_a, v) => text(v.text), presentationMeta: (_a, v) => lossless({ bot: v.bot }) },
      execute: async (args, exec) => {
        const caller = actor(exec);
        const by = caller.bot;
        tooManySkills((args.skills ?? []).length);
        const tools = args.capabilities === undefined ? newBotTools() : toolsForCapabilities(args.capabilities);
        const model = args.model === undefined ? undefined : await modelArg(args.model);
        const team = teamArg(args.team);
        const bot = store.save(
          {
            name: args.name,
            handle: args.handle ? slugify(args.handle) : '',
            bio: args.bio ?? '',
            persona: args.persona ?? '',
            avatar: { kind: 'initials', ...(args.initials ? { text: args.initials } : {}), ...(args.color ? { color: args.color } : {}) },
            skills: (args.skills ?? []).map((s) => ({ ...s, enabled: true })),
            ...(tools ? { tools } : {}),
            ...(model ? { model } : {}),
            ...(team ? { team } : {}),
          },
          { createdBy: by?.id ?? 'user' },
        );
        const pic = await applyPicture(bot, args, caller);
        return { ok: true, text: `Created ${card(pic.bot)}. Message it with bot_send_message to @${bot.handle}.${pic.note}${offNote(args.skills, bot)}`, bot: face(pic.bot) };
      },
    }),
    defineTool({
      name: 'bot_update',
      description: "Change a bot (yourself included): name, bio, persona, avatar (letters and colour, a picture drawn by AI, or an image file), skills, its team, make it the dispatcher, or make it its team's lead. Only the fields you pass change.",
      parameters: {
        bot: { type: 'string', required: true, description: '@handle, id or name of the bot.' },
        name: { type: 'string' },
        bio: { type: 'string' },
        persona: { type: 'string', description: 'Replaces the whole persona.' },
        initials: { type: 'string', description: 'Avatar letters, at most two.' },
        color: { type: 'string', description: 'Avatar background colour, CSS hex.' },
        ...AVATAR_PARAMS,
        avatar_clear: { type: 'boolean', description: 'true to remove the avatar picture and go back to letters.' },
        add_skills: { ...skillInput, description: `Skills to add (a skill with the same name is replaced). At most ${MAX_SKILLS_ON} can be on at once; past that they are added switched off.` },
        remove_skills: { type: 'array', items: { type: 'string' }, description: 'Names of skills to remove.' },
        make_dispatcher: { type: 'boolean', description: 'true to make this bot the dispatcher.' },
        team: { type: 'string', description: "Move it to a team here (its id or name, as bot_list shows them), or 'none' to take it out of its team. A lead that moves no longer leads." },
        lead: { type: 'boolean', description: "Only for a bot that is part of a team: true to make it the team's lead (the dispatcher hands the team's work to it, and it brings in its teammates), false to take that away (the dispatcher then hands each member its work)." },
      },
      output: { schema: anyValue, render: (_a, v) => text(v.text), presentationMeta: (_a, v) => lossless({ bot: v.bot }) },
      execute: async (args, exec) => {
        // A helper whose line cannot be traced still changes bots, as before; it waits for a drawing.
        const caller = actorOf(exec);
        const bot = resolve(args.bot);
        const next = { id: bot.id };
        for (const k of ['name', 'bio', 'persona']) if (typeof args[k] === 'string') next[k] = args[k];
        if (args.initials || args.color) next.avatar = { ...(bot.avatar.kind === 'image' ? { kind: 'initials' } : bot.avatar), kind: 'initials', ...(args.initials ? { text: args.initials } : {}), color: args.color ?? bot.avatar.color };
        if (args.add_skills || args.remove_skills) {
          const drop = new Set([...(args.remove_skills ?? []), ...(args.add_skills ?? []).map((s) => s.name)].map((s) => String(s).toLowerCase()));
          next.skills = [...bot.skills.filter((s) => !drop.has(s.name.toLowerCase())), ...(args.add_skills ?? []).map((s) => ({ ...s, enabled: true }))];
          tooManySkills(next.skills.length);
        }
        if (args.make_dispatcher === true) next.role = 'primary';
        if (typeof args.team === 'string') {
          next.team = teamArg(args.team, { primary: (next.role ?? bot.role) === 'primary' });
          if (next.team === (bot.team ?? '')) delete next.team;
        }
        if (typeof args.lead === 'boolean') {
          if (!(next.team ?? bot.team)) throw new Error(`@${bot.handle} is part of no team; only a team has a lead`);
          if (args.lead && (bot.role === 'primary' || next.role === 'primary')) throw new Error('the dispatcher leads no team: it hands out the work of all of them');
          next.lead = args.lead;
        }
        const pic = await applyPicture(store.save(next), args, caller.restricted ? {} : caller);
        const saved = pic.bot;
        return { ok: true, text: `Updated ${card(saved)}.${pic.note}${offNote(args.add_skills, saved)}`, bot: face(saved) };
      },
    }),
    defineTool({
      name: 'bot_delete',
      description: 'Delete a bot, its scheduled tasks, and archive its conversation. Only when the user asked for it.',
      parameters: { bot: { type: 'string', required: true, description: '@handle, id or name.' } },
      output: { schema: anyValue, render: (_a, v) => text(v.text), presentationMeta: (_a, v) => lossless({ bot: v.bot }) },
      execute: async (args, exec) => {
        const bot = resolve(args.bot);
        if (callerBot(exec)?.id === bot.id) throw new Error('a bot cannot delete itself; ask the dispatcher or the user');
        if (bot.role === 'primary' && store.list().length > 1) throw new Error('make another bot the dispatcher first (bot_update make_dispatcher)');
        await removeBot(bot);
        return { ok: true, text: `Deleted @${bot.handle}.`, bot: face(bot) };
      },
    }),
    defineTool({
      name: 'bot_send_message',
      description: [
        'Message another bot, or report on the task this conversation works on. Make the text self-contained: the other bot cannot see this conversation. Do not reply to acknowledgements.',
        "- To delegate: `to` (the bot's @handle) and `text`. From a bot's own conversation or a task this opens a task (ticket) that the bot works on in a conversation of its own; from elsewhere it drops the text into that bot's own conversation; the result says which. Either way the call returns at once and the answer (a report, or a bot message) arrives here by itself: never wait or poll for it.",
        '- When this turn involves several topics or chats, name the one a new task is for with `thread` (as its message header shows it), so its answer goes there.',
        '- When the dispatcher only routes, a message to it opens no task: it goes into its own conversation, and it passes on to the person what they should know. Work goes to the teammate who does it.',
        '- A task from a topic or chat answers the person there itself; pass `report_to: "me"` to get its reports back instead (to combine several results).',
        '- To add to an open task you asked for (an answer to its question, a change, a message of the person\'s that continues it): `ticket` (its id) and `text`.',
        '- In a task conversation, to report to whoever asked: leave out `to`, give `text` and a `status` (progress, done, blocked, question). For a `question` report with clear choices, you may also pass `options` (and `multi_select: true`) so the person can click to reply.',
        '- The dispatcher names the person\'s request a task serves with `need`: a short restatement for a new request, or the id of a need already open; and, for a new request that belongs to one of the projects, that project with `project`.',
        '- Images: a new task or message carries the images that came with this turn (or with the task this conversation works on) by itself. To send other images you were sent, or only some, name their ids in `images`; `images: []` sends none.',
        '- Files: the files the person referenced in this turn (or that came with the task this conversation works on) go along with a new task or message by themselves, as full paths.',
      ].join('\n'),
      parameters: {
        to: { type: 'string', description: '@handle (or id / name) of the bot. Leave it out to report on your own task.' },
        text: { type: 'string', required: true, description: 'The whole message or report.' },
        ticket: { type: 'string', description: 'Id of an open task to add this message to.' },
        status: { type: 'string', enum: REPORT_STATUSES, description: 'Only for a report from a task conversation, where it is required: progress (an update worth keeping), done (with the result), blocked, question. Leave it out of a message to another bot: progress is ignored there, and from a task conversation the others are refused.' },
        title: { type: 'string', description: 'A short title for a new task; taken from the first line of text when left out.' },
        thread: { type: 'string', description: 'Only when this turn involves several topics or chats (the panel and a chat count as two): the thread (as the message header "(thread …)" shows it, or `panel` for the panel itself) the new task, or the message added to a task, is for. A new task then answers there, and follow-ups there reach it. Left out then, a new task is refused with the choices.' },
        report_to: { type: 'string', enum: ['thread', 'me'], description: 'For a new task: "thread" (default) — its bot answers the person in the topic or chat the request came from; "me" — its reports come back to you.' },
        need: { type: 'string', description: 'Dispatcher only: the person\'s request this task serves. For a new request, restate it for the person in one short line in their language, saying what they get (not who does it); tasks for the same request pass the same line or the need id the first call returned. For more work on an open need ("Open needs: …"), its id (n…) or its card (OPC-12).' },
        project: { type: 'string', description: 'Dispatcher only: the key of the project a new request belongs to (as "## Projects" lists them, e.g. OPC). Its tasks then work in the project\'s folder. Leave it out when no project clearly fits.' },
        images: { type: 'array', items: { type: 'string' }, description: 'Ids of images you were sent (as the line after them names them) that the other bot should see. Left out: the images of this turn go along by themselves. [] sends none. Not for reports.' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              label: { type: 'string', required: true, description: 'Short option label.' },
              description: { type: 'string', description: 'Optional brief explanation of this choice.' },
            },
          },
          description: 'Only for a "question" report: optional clickable choices (up to 8) for the person to answer with. Leave out for open-ended questions or other statuses.',
        },
        multi_select: { type: 'boolean', description: 'Only with `options` on a "question" report: true when the person may pick more than one option.' },
      },
      output: { schema: anyValue, render: (_a, v) => text(v.text), presentationMeta: (_a, v) => lossless({ to: v.to, from: v.from, ...(v.ticket ? { ticket: v.ticket } : {}), ...(v.statusIgnored ? { statusIgnored: true } : {}) }) },
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        const { sessionId, bot: sender } = actor(exec);
        const mine = ticketOf(sessionId);
        const named = args.to !== undefined && String(args.to).trim() !== '' ? resolve(args.to) : null;
        const wantTicket = typeof args.ticket === 'string' && args.ticket.trim() !== '' ? args.ticket.trim().replace(/^ticket\//, '') : '';
        const row = (t) => ticketRow(t);
        const status = typeof args.status === 'string' && args.status.trim() !== '' ? args.status.trim().toLowerCase() : '';

        // In a ticket Session: a report to whoever asked (no `to`, the requester, or its own ticket).
        if (mine && sender) {
          const requesterBot = mine.requester?.botId;
          const isReport = wantTicket ? wantTicket === mine.id : !named || (named.id === requesterBot && named.id !== sender.id);
          if (isReport) {
            if (!status) throw new Error(`a report on task ${mine.id} needs a status: progress (an update), done (with the result), blocked or question`);
            const { ticket, relayed, unread, parent, shown, waits } = await reportTicket(mine, status, args.text, { options: args.options, multiSelect: args.multi_select === true });
            const to = requesterBot ? store.get(requesterBot) : null;
            const said =
              waits
                ? `${shown ? `Shown to the person as it is, in ${shown.where}` : `Reported "done" on task ${ticket.id} to ${to ? `@${to.handle}` : 'the user'}`}. The task stays open: the person wrote to it while you worked, and their message comes next. Answer it, then report again (done when it is done).`
              : status === 'progress'
                ? `Recorded on task ${ticket.id}; progress does not interrupt whoever asked. Go on with the work.`
                : shown
                  ? `Shown to the person as it is, in ${shown.where}${to ? `; @${to.handle} is told` : ''}.${status === 'done' ? ` The task is done: end your turn with only ${NO_REPLY}.` : ` Their answer will arrive here by itself; end your turn now with only ${NO_REPLY}.`}`
                : unread
                  ? `Recorded "${status}" on task ${ticket.id}, but nobody is told: ${unread === 'ended' ? `the task has ended (${stageOf(ticket)})` : `the task that asked for it${parent ? `, ${parent},` : ''} has ended`}. The report is kept on the task; end your turn now with only ${NO_REPLY}.`
                  : `Reported "${status}" on task ${ticket.id} to ${to ? `@${to.handle}` : 'the user'}${relayed || !to ? '' : ' (it could not be reached just now; the report is kept on the task)'}.${status === 'done' ? ` The task is done: end your turn with only ${NO_REPLY}.` : ` An answer will arrive here by itself; end your turn now with only ${NO_REPLY}.`}`;
            return { ok: true, text: said, ticket: row(ticket), to: face(to), from: face(sender) };
          }
        }
        // Not a report. Some models fill in every parameter, and `status` has no empty value to pick, so refusing
        // it here made them send the same call again and again: the message goes out, and the result says so.
        if (status && !named && !wantTicket) throw new Error('`status` is only for reports from a task conversation, and this is none; to message a bot, say which with `to`');
        // In a task conversation another bot's name with a result, a question or a blocker may be a report sent the wrong
        // way: as a message it would start work there and leave this task open. Only `progress` is taken as filled in.
        if (status && mine && status !== 'progress') throw new Error(`nothing was sent: \`status\` "${status}" is for reports to whoever asked for task ${mine.id}. To report, leave out \`to\` and \`ticket\`; to message ${named ? `@${named.handle}` : 'another bot'}, leave out \`status\` (or pass "progress", which is ignored there)`);
        const ignored = status ? ` \`status\` was ignored: it is only for reports${mine ? ` to whoever asked for task ${mine.id} (leave out "to" and "ticket")` : ' from a task conversation'}.` : '';
        const unreported = status ? { statusIgnored: true } : {};

        const chosen = typeof args.thread === 'string' && args.thread.trim() !== '' ? threadRef(args.thread, sessionId) : '';
        // The images it carries (Bots 0.17): those named, else the ones that came with this turn (or with this task).
        const namedImages = args.images !== undefined && args.images !== null;
        const ownImages = namedImages ? imageRefs(args.images) : idList(mine ? mine.images : turnState.get(sessionId)?.images).map((id) => images.get(id)).filter(Boolean);
        // The files the person referenced go along the same way: this turn's, or this task's.
        const ownFiles = fileRefs(mine ? mine.files : turnState.get(sessionId)?.files);
        const carries = (refs, files = []) => {
          const parts = [refs.length ? (refs.length === 1 ? 'an image' : `${refs.length} images`) : '', files.length ? (files.length === 1 ? 'a file reference' : `${files.length} file references`) : ''].filter(Boolean);
          return parts.length ? ` It carries ${parts.join(' and ')}.` : '';
        };
        // The person's request it serves (Bots 0.11): only the dispatcher's own conversation names one.
        const routing = Boolean(sender) && !mine && isRouterHome(sender, sessionId);
        let needArg = routing ? String(args.need ?? '').trim().replace(/^need\//, '') : '';
        // A card on the board names a need too (Bots 0.12): `OPC-12` is that card's need.
        if (needArg && CARD_REF_RE.test(needArg.toUpperCase())) {
          const card = needByRef(needArg);
          if (!card) throw new Error(`no card ${needArg.toUpperCase()} on the board. For a new request, pass a short line restating it instead`);
          needArg = card.id;
        }
        if (needArg && NEED_ID_RE.test(needArg) && !needs.get(needArg)) {
          const open = openNeedsOf(sender).map((n) => n.id);
          throw new Error(`no need ${needArg}${open.length ? `; open needs: ${open.join(', ')}` : ''}. For a new request, pass a short line restating it instead`);
        }
        // Cards the person filed on the board that came in this turn, and their other words (Bots 0.12).
        const turnAsks = routing ? turnState.get(sessionId)?.asks ?? [] : [];
        const turnCards = [...new Set(turnAsks.map((a) => a.need).filter((id) => id && needs.get(id)))].map((id) => needs.get(id));
        const namedNeed = needArg && NEED_ID_RE.test(needArg) ? needs.get(needArg) : undefined;
        // A card kept in To do waits for the person: only they start it (from the board, which sends it here).
        const namedThisTurn = turnCards.some((c) => c.id === namedNeed?.id) || turnAsks.some((a) => a.refs?.includes(namedNeed?.id));
        if (namedNeed?.todo && !namedThisTurn) throw new Error(`need ${namedNeed.id} is a card the person keeps in To do; it starts when they start it on the board, or name it to you`);
        /** New work in a turn with cards needs to say which request it is for when that is not plain. */
        const checkCardTurn = () => {
          if (!routing || namedNeed || !turnCards.length) return;
          const label = (c) => `${c.id}${cardRefOf(c) ? ` (${cardRefOf(c)})` : ''} "${c.title}"`;
          if (turnCards.length > 1) throw new Error(`this turn has several cards from the board: pass \`need\` with the id of the one this task is for: ${turnCards.map(label).join('; ')}`);
          if (!needArg && turnAsks.some((a) => !a.need)) throw new Error(`this turn has card ${label(turnCards[0])} and other messages from the person: pass \`need\` — the card's id when this task is for the card, or a short restatement of the other request`);
        };
        // The project a new request belongs to (Bots 0.12); an unknown key is refused before anything opens.
        const projectArg = routing && String(args.project ?? '').trim() ? projectByRef(args.project) : undefined;
        const needText = (n) => {
          if (!n) return '';
          const ref = cardRefOf(n);
          return ` It counts toward need ${n.id}${ref ? ` (card ${ref})` : ''} ("${n.title}")${n.auto ? '; pass `need` with a short restatement to name it for the person' : ''}.`;
        };
        /** The need of this call, filed under the project it names when it has none yet. */
        const needOf = (t) => {
          const n = needFor(sender, sessionId, needArg, t);
          return n && projectArg && !n.projectId ? fileNeed(n, projectArg) : n;
        };
        // Adding to an existing ticket.
        if (wantTicket) {
          const t = tickets.get(wantTicket);
          if (!t) throw new Error(`no task ${wantTicket}`);
          if (named && named.id !== t.botId) throw new Error(`task ${t.id} belongs to ${handleOf(t.botId)}, not @${named.handle}; leave out "to" or name its bot`);
          if (!mayAppend(t, sender, sessionId)) throw new Error(`task ${t.id} was not asked for from this conversation; message its bot with a new task instead`);
          if (!needOfTicket(t)) checkCardTurn();
          // A task has the images it was given already; from its own conversation, only those named go along.
          const added = (namedImages || !mine ? ownImages : []).filter((r) => !(t.images ?? []).includes(r.attachmentId));
          // Nor does it get again the file references it has.
          const addedFiles = (mine ? [] : ownFiles).filter((f) => !(t.files ?? []).some((x) => x.path === f.path));
          let next = await appendToTicket(t, args.text, { sender: sender ?? null, senderSessionId: sessionId, images: added, files: addedFiles });
          // Carried on from a thread (Bots 0.10): the task follows the thread, and its reports show there.
          const here = !mine ? discussions.bySession(sessionId) : undefined;
          if (here && reportsGoDirect(next) && (next.showIn ?? next.origin?.threadKey) !== here.key) {
            tickets.subscribe(next.id, here.key);
            next = tickets.patch(next.id, { showIn: here.key }) ?? next;
          }
          const target = store.get(next.botId);
          const waits = next.startedAt && parkedOf(next).length > 0 ? ': every worker slot is taken, so it is handed over when one frees' : '';
          const after = reportsGoDirect(next) ? `${handleOf(next.botId)} answers the person ${isPanelThread(next.showIn ?? next.origin?.threadKey) ? 'in the panel' : 'in the chat'} itself` : `${handleOf(next.botId)}'s report will arrive here by itself`;
          const need = routing ? needOf(next) : undefined;
          // A task held up by the person (Bots 0.17.2): adding more does not move it; they have to answer.
          const held = waitingFor(next) ? ` It waits for ${waitingFor(next)}: ${answerThere(next)}; your message reaches it after that.` : '';
          return { ok: true, text: `Added to task ${next.id} (${stageOf(next)}${waits}).${carries(added, addedFiles)}${held} ${after}; do not wait for it.${needText(need)}${ignored}`, ticket: row(next), ...(need ? { need: { id: need.id, title: need.title } } : {}), to: face(target), from: face(sender), ...unreported };
        }
        if (!named) throw new Error(mine ? 'say which bot with `to`, or leave it out and give a `status` to report on your task' : 'say which bot with `to`');

        // A teammate's message to the router dispatcher (0.10.1): no task for it (it does no work itself),
        // the text goes into its own conversation, where its router limits hold and it routes it.
        if (sender && named.id !== sender.id && isRouter(named)) {
          await deliver(sender, named, args.text, sessionId, ownImages, ownFiles);
          return {
            ok: true,
            text: `Delivered to @${named.handle}, the dispatcher, in its own conversation:${carries(ownImages, ownFiles)} it does no work itself, so this opens no task. It tells the person what they should know; if it answers you, the answer ${mine ? 'arrives here' : 'reaches you'} by itself (do not wait for it). Work you need done goes to the teammate who does it.${ignored}`,
            to: face(named),
            from: face(sender),
            ...unreported,
          };
        }

        // A team with a lead takes its work through it (Bots 0.15): the dispatcher hands a member of that team
        // work past its lead only when the person named that member in this turn.
        if (routing) {
          const lead = leadOf(named);
          if (lead && lead.id !== named.id && !turnAsks.some((a) => a.via !== 'hook' && namesBot(a.text, named))) {
            throw new Error(`@${named.handle} is on ${teamNamesNow()[named.team] ?? named.team}, which @${lead.handle} leads: hand the team's work to @${lead.handle}, which plans it and brings in @${named.handle} and the others when they are needed. Hand it to @${named.handle} directly only when the person names @${named.handle} themselves.`);
          }
        }

        // A new ticket: from a task conversation (a sub-task), or from a bot's home when tasks are on.
        if (sender && sessionId && (mine || isHomeOf(sender, sessionId))) {
          const relay = String(args.report_to ?? '').trim().toLowerCase() === 'me';
          if (!mine) checkCardTurn();
          let need;
          // Counted toward its need before it starts, so it works in the need's project from its first step.
          const onCreate = (made) => {
            if (!routing) return;
            need = needOf(made);
            const pid = need?.projectId ?? projectArg?.id;
            if (pid && made.projectId !== pid) tickets.patch(made.id, { projectId: pid });
            // Work for a card a hook filed says so to whoever does it (Bots 0.34).
            if (hookOf(need) && turnAsks.every((a) => a.via === 'hook')) tickets.patch(made.id, { origin: { ...made.origin, ...hookOf(need) } });
          };
          const t = await openTicket(sender, named, args.text, sessionId, { title: args.title, thread: chosen, relay, projectId: projectArg?.id ?? '', onCreate, images: ownImages, files: ownFiles });
          if (need) need = needs.get(need.id) ?? need;
          const stage = stageOf(t);
          const who = named.id === sender.id ? 'yourself' : `@${named.handle}`;
          const answer = reportsGoDirect(t)
            ? `${named.id === sender.id ? 'You answer' : `@${named.handle} answers`} the person in ${isPanelThread(t.origin?.threadKey) ? (panelTopicOf(t.origin.threadKey) ? 'the thread' : 'the panel chat') : 'the chat'} it came from, and you get a note; do not wait for it or repeat it — tell the person in one line who is on it and end your turn.`
            : 'Its report will arrive here by itself; never wait or poll for it — go on with other work or end your turn.';
          const said =
            stage === 'failed'
              ? `Task ${t.id} for ${who} could not start: ${t.error ?? 'unknown error'}.${ignored}${triageText(t) ? `\n${triageText(t)}` : ''}`
              : `Opened task ${t.id} for ${who} (${stage === 'queued' ? 'queued: it starts when another task finishes' : stage}).${carries(ownImages, ownFiles)} ${answer}${needText(need)}${ignored}`;
          return { ok: stage !== 'failed', text: said, ticket: row(t), stage, ...(need ? { need: { id: need.id, title: need.title } } : {}), to: face(named), from: face(sender), ...unreported };
        }
        // Into the other bot's home: the user, from a conversation that belongs to no bot.
        if (chosen) throw new Error('`thread` is for opening a task; this message goes to the bot\'s own conversation, so leave it out');
        await deliver(sender ?? null, named, args.text, sessionId, ownImages, ownFiles);
        return { ok: true, text: `Delivered to @${named.handle}.${carries(ownImages, ownFiles)} Its answer will arrive as a new message; continue with other work or end your turn.${ignored}`, to: face(named), from: face(sender), ...unreported };
      },
    }),
    defineTool({
      name: 'bot_reply',
      description:
        'Answer in a topic or chat: the one a task came from (`ticket`: its id), or a thread (`thread`: as message headers "(thread …)" and task cards show it — a panel topic `p…`, or a chat thread key). Use it when this turn involves more than one topic or chat, so each answer stays in its own; your plain text then reaches none of them. With a single one in the turn, plain text goes there already, with the files you presented (a Feishu chat gets the files themselves). Files you presented with `present` in a turn of several topics or chats go only where a bot_reply names them (`files`); the rest show in the main chat as sent to no topic.',
      parameters: {
        ticket: { type: 'string', description: 'Id of a task (t…): the reply goes to the topic or chat that task came from.' },
        thread: { type: 'string', description: 'A panel topic (p…) or chat thread key of this turn (or of a task you know of).' },
        text: { type: 'string', description: 'The reply, as the person should read it. May be left out for a panel topic when `files` are given.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files you presented with `present` in this turn to go with this reply, by full path or name: cards in the Bots panel, and in a Feishu chat the files themselves (pictures as images). Other chat apps get only the text.' },
      },
      output: { schema: anyValue, render: (_a, v) => text(v.text), presentationMeta: (_a, v) => lossless({ via: v.via, thread: v.thread }) },
      execute: async (args, exec) => {
        const { sessionId, bot } = actor(exec);
        if (ticketOf(sessionId)) throw new Error('a task conversation talks to no chat: report with bot_send_message (leave out "to"), and whoever asked passes it on');
        if (!bot) throw new Error("bot_reply answers from a bot's own conversation; this conversation has no chats");
        const body = String(args.text ?? '').trim();
        // The files it presented in this turn that go with this answer (Bots 0.22).
        const named = args.files === undefined || args.files === null || args.files === '' ? [] : Array.isArray(args.files) ? args.files : [args.files];
        const files = named.length ? pickDelivered(turnFiles.get(sessionId)?.files ?? [], named) : [];
        if (body === '' && !files.length) throw new Error('text must not be empty');
        const thread = typeof args.thread === 'string' && args.thread.trim() !== '' ? threadRef(args.thread, sessionId) : '';
        const ticketId = typeof args.ticket === 'string' && args.ticket.trim() !== '' ? args.ticket.trim().replace(/^(?:ticket|task)\//, '') : '';
        const options = () => {
          const list = turnChoices(sessionId);
          return list.length ? `This turn's topics and chats: ${list.join('; ')}.` : 'This turn has no topic or chat; a task id names the one it came from.';
        };
        if (!thread && !ticketId) throw new Error(`say where: \`ticket\` (a task id) or \`thread\` (a topic or thread). ${options()}`);
        // A topic in the panel (Bots 0.9): this turn's, one a task came from, or any the bot's chat has.
        const asked = ticketId ? tickets.get(ticketId) : undefined;
        const panelKey = thread ? (panelTopicOf(thread) ? thread : '') : panelTopicOf(asked?.origin?.threadKey) ? asked.origin.threadKey : '';
        // A panel topic of this bot's own chat only: one whose first message is there, or a task it asked for or does.
        if (panelKey) {
          const root = store.message(panelTopicOf(panelKey));
          const mine = thread ? Boolean(root) && inChat(root, bot.id) : Boolean(asked) && (asked.requester?.botId === bot.id || asked.botId === bot.id);
          if (!mine) throw new Error(`${thread ? `no topic "${args.thread}"` : `task ${ticketId} came from no topic`} in this bot's chat. ${options()}`);
        }
        const target = panelKey ? { kind: 'panel', threadKey: panelKey } : channels.resolveReply(sessionId, thread ? { thread } : { ticket: ticketId });
        if (!target) throw new Error(`${thread ? `no topic or chat thread "${thread}"` : `no topic or chat for task ${ticketId}`} can be reached from here. ${options()}`);
        const answeredHere = () => {
          const st = turnState.get(sessionId);
          if (st) (st.replied ??= new Set()).add(target.threadKey);
          const tf = turnFiles.get(sessionId);
          if (tf) for (const f of files) tf.shown.add(f.path);
        };
        const withFiles = files.length ? ` with ${files.length === 1 ? 'the file' : `${files.length} files`} (${files.map((f) => f.name).join(', ')})` : '';
        if (target.kind === 'panel') {
          const topic = panelTopicOf(target.threadKey);
          const chat = (topic && store.message(topic)?.chat) || bot.id;
          const delivery = takeTurnDelivery(sessionId, { thread: target.threadKey, ticket: ticketId });
          store.log({ from: bot.id, to: 'user', chat, text: body, kind: 'reply', thread: topic ? target.threadKey : panelThreadKey(sessionId), ...(topic ? { topic } : {}), ...(delivery ? { delivery } : {}), ...deliveredField(files) });
          answeredHere();
          return { ok: true, text: topic ? `Shown in the panel, in thread ${topic}${withFiles}.` : `That thread is the panel: the reply is shown there${withFiles}.`, thread: target.threadKey };
        }
        // A chat app that takes files (Feishu, Bots 0.25.4) gets them after the words; others only the words.
        const filesGo = files.length > 0 && channels.sendsFiles(target);
        if (body === '' && !filesGo) throw new Error(`${threadLabel(target)} is a chat: it gets only text, so give \`text\` too (the files show with it in the Bots panel)`);
        // Said from the home: a reply to it in the chat is a thread that forks here (Bots 0.10).
        const at = bot.sessionId === sessionId && lastSeq.has(sessionId) ? { sessionId, seq: lastSeq.get(sessionId) } : undefined;
        channels.replyTo(sessionId, target, body, at, { files: filesGo ? files : [] });
        answeredHere();
        const delivery = takeTurnDelivery(sessionId, { thread: target.threadKey, ticket: ticketId });
        store.log({ from: bot.id, to: 'user', chat: bot.id, text: body, kind: 'reply', via: target.kind, thread: target.threadKey, ...(delivery ? { delivery } : {}), ...deliveredField(files) });
        const filesSaid = !withFiles ? '.' : filesGo ? `${withFiles}; the Bots panel shows ${files.length === 1 ? 'it' : 'them'} too.` : `. The Bots panel shows it there${withFiles}; the chat app gets only the text.`;
        return { ok: true, text: `Sent to ${threadLabel(target)}${filesSaid}`, thread: target.threadKey, via: target.kind };
      },
    }),
    defineTool({
      name: 'bot_recall',
      description:
        'Read tasks (tickets) and chat threads by reference instead of guessing: `tickets` (a page of them, open ones first), `ticket/<id>` (its card), `ticket/<id>/text` (what was asked), `ticket/<id>/source` (the chat message it came from and its chat context), `ticket/<id>/reports`, `ticket/<id>/transcript` (its conversation), `thread/<key>` (a chat thread: its tasks and latest messages), `bot/<handle>` (that bot\'s tasks). Every id on a card can be read this way; long text comes in pages (`offset`). An open task\'s `stage` says how far it got, its `run_state` what its conversation does right now: `running`, `background` (a command or sub-agent it started still runs), `waiting_subtasks`, `waiting_person`, `retrying`, or `idle`: nothing is running, whatever the stage says (`last_activity_at`: since when). From a task conversation you can read that task, its parent and sub-tasks, its threads, and the other tasks asked in the same chat (by a paired person, in a group).',
      parameters: {
        ref: { type: 'string', required: true, description: 'tickets, ticket/<id>, ticket/<id>/text, ticket/<id>/source, ticket/<id>/reports, ticket/<id>/transcript, thread/<key>, bot/<handle>, needs or need/<id> (or need/OPC-12, a card on the board).' },
        offset: { type: 'number', description: 'Where the next page starts: the `next_offset` of the last one.' },
      },
      output: { schema: anyValue, render: (_a, v) => text(v.text) },
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        const ref = String(args.ref ?? '').trim();
        // The person's requests (Bots 0.11): what each asked for and how far it got.
        if (ref === 'needs' || /^need\/(?:n[a-z0-9]{8}|[A-Za-z][A-Za-z0-9]{1,5}-[1-9][0-9]*)$/.test(ref)) {
          if (ref === 'needs') {
            const items = needs.list().slice(0, 30).map((n) => ({ id: n.id, ...(cardRefOf(n) ? { card: cardRefOf(n) } : {}), title: n.title, ...needStatusOf(n), tasks: n.tickets }));
            return { ok: true, items, text: JSON.stringify({ needs: items }, null, 1) };
          }
          const n = needByRef(ref.slice(5));
          if (!n) throw new Error(`no ${ref}`);
          const v = { ...needRow(n), asks: n.asks.map((a) => ({ at: a.at, text: a.text })), tasks: n.tickets };
          return { ok: true, ...v, text: JSON.stringify(v, null, 1) };
        }
        const result = await readResource(String(args.ref ?? ''), {
          viewer: viewerOf(actorOf(exec)),
          tickets,
          paired: askedByPaired,
          threads: recallThreads,
          bots: store.list(),
          stageOf,
          waitingFor: (t) => waitingFor(t),
          runOf: runStateOf,
          transcript: (t) => transcriptOf(t),
          offset: args.offset,
          now: nowMs(),
        });
        return { ok: true, ...result, text: JSON.stringify(result, null, 1) };
      },
    }),
    defineTool({
      name: 'bot_ticket',
      description:
        'Act on a task (ticket) you asked for: `cancel` it (the work is given up on purpose: it stops, shows "canceled", and is not retried), `stop` it (its work is stopped and shows "stopped"), `close` it as done, `retry` it (its bot takes it up again from the assignment), `status` (asks its bot for a report when it is idle; the report arrives here by itself, never wait for it), or `escalate` one that is blocked, failed or stalled when only the person can settle it: they see its report where the request came from, so do not repeat it. From a task conversation you can act only on the sub-tasks it opened.',
      parameters: {
        id: { type: 'string', required: true, description: 'The task id (t…), as on its card.' },
        action: { type: 'string', required: true, enum: ['cancel', 'stop', 'close', 'retry', 'status', 'escalate'] },
      },
      output: { schema: anyValue, render: (_a, v) => text(v.text), presentationMeta: (_a, v) => lossless({ ticket: v.ticket }) },
      execute: async (args, exec) => {
        const caller = actor(exec);
        const sessionId = caller.sessionId;
        const sender = caller.bot ?? null;
        const id = String(args.id ?? '').trim().replace(/^(?:ticket|task)\//, '');
        const action = String(args.action ?? '').trim().toLowerCase();
        if (!['cancel', 'stop', 'close', 'retry', 'status', 'escalate'].includes(action)) throw new Error('action is one of cancel, stop, close, retry, status, escalate');
        const t = tickets.get(id);
        if (!t) throw new Error(`no task ${id}. bot_recall {"ref":"tickets"} lists them.`);
        const mine = ticketOf(sessionId);
        if (mine) {
          if (t.parentId !== mine.id) throw new Error(`from task ${mine.id} you can act only on the sub-tasks it opened${t.id === mine.id ? '; to finish this task, report "done" with bot_send_message' : ''}`);
        } else if (sender && !mayAppend(t, sender, sessionId)) {
          throw new Error(`task ${t.id} was not asked for from this conversation; only whoever asked for it (or the dispatcher) can ${action} it`);
        }
        if (t.archivedAt) throw new Error(`task ${t.id} is archived; open a new task instead`);
        const by = sender ? 'requester' : 'user';
        const bot = handleOf(t.botId);
        let next = t;
        let said = '';
        if (action === 'cancel') {
          const openChildren = tickets.children(t.id).filter((c) => !c.ended).length;
          next = cancelTicket(t, { by });
          said = `Canceled task ${t.id} (${bot})${openChildren ? ` and its ${openChildren} open sub-task${openChildren > 1 ? 's' : ''}` : ''}.`;
        } else if (action === 'stop' || action === 'close') {
          next = endTicket(t, { by, outcome: action === 'stop' ? 'stopped' : 'done' });
          said = action === 'stop' ? `Stopped task ${t.id} (${bot}).` : `Closed task ${t.id} (${bot}) as done.`;
        } else if (action === 'escalate') {
          if (mine) throw new Error(`the person hears of trouble on your own task: report on it with bot_send_message ("question" for what only they can settle, else "blocked")`);
          if (!['failed', 'stalled'].includes(stageOf(t))) throw new Error(`task ${t.id} is ${stageOf(t)}: there is no trouble to pass on`);
          // The person hears of its parent task instead (#78).
          if (isSubTask(t) && troubleCover(t)) throw new Error(`task ${t.id} is a sub-task of task ${t.requester?.ticketId ?? t.parentId}, which deals with its trouble; the person hears of that task when it cannot go on`);
          const before = t.triage?.escalatedAt;
          const shown = await escalate(t.id, { asked: true });
          said = before && !shown ? `The person knows of the trouble on task ${t.id} already.` : `${shown ? `Shown to the person, in ${shown.where}` : 'It waits for the person in the panel'}: task ${t.id} needs them now. Do not repeat it; their answer goes to the task.`;
        } else if (action === 'retry') {
          next = await retryTicket(t, sender ? { sender, senderSessionId: sessionId } : {});
          said = `Task ${t.id} (${bot}) is ${stageOf(next)} again; its report will arrive here by itself.`;
        } else if (t.ended) {
          said = `Task ${t.id} (${bot}) is ${stageOf(t)}; there is no work to report on. bot_recall reads its reports.`;
        } else if (!t.startedAt) {
          said = `Task ${t.id} (${bot}) is queued: it has not started yet.`;
        } else if (waitingFor(t)) {
          said = `Task ${t.id} (${bot}) waits for ${waitingFor(t)}. ${answerThere(t).replace(/^./, (c) => c.toUpperCase())}; it goes on once they do. Messages to it wait until then, so do not repeat them.`;
        } else if (parkedOf(t).length > 0) {
          said = `Task ${t.id} (${bot}) waits for a free worker slot; the messages for it are handed over then, and its report arrives here by itself.`;
        } else if (agentStatusOf(t.sessionId) === 'running') {
          said = `${bot} is working on task ${t.id} right now; its next report arrives here by itself.`;
        } else {
          const who = sender ? `@${sender.handle}` : 'The user';
          const ask = `[Status request] ${who} asks how task ${t.id} ("${t.title}") stands. Report now with bot_send_message: "progress" with what is done and what is left, "done" with the result if it is finished, "blocked" or "question" if you are stuck.`;
          // Asking a stalled one is dealing with it: the watchdog looks at it afresh.
          if (sender && stageOf(t) === 'stalled') tickets.touch(t.id, { requester: true });
          // A person's question may take the extra slot; a bot's waits for a free one.
          const { parked } = await toTicket(t, { content: [{ type: 'text', text: ask }], source: sender && sessionId ? { kind: 'agent-message', form: 'relay', senderSessionId: sessionId } : { kind: 'user' }, key: `status:${t.id}:${nowMs()}`, human: !sender });
          said = parked ? `Every worker slot is taken: ${bot} gets the status request on task ${t.id} when one frees; the report arrives here by itself, do not wait for it.` : `Asked ${bot} for a status report on task ${t.id}; it arrives here by itself, do not wait for it.`;
        }
        return { ok: true, text: said, ticket: ticketRow(tickets.get(next.id) ?? next) };
      },
    }),
    defineTool({
      name: 'bot_need',
      description:
        'Keep the person\'s requests (needs) as they mean them; the panel shows each as a card on its board, with how far its tasks got. `create` a card in To do for a request to start later (`title`; `project`; `start_with`; `link`), which opens no task and starts no bot; `start` a card in To do or dropped (`start_with` names who takes it, else the card\'s own), which hands it out as a task and turns it working; `rename` one when they change what they want (`title`: the new short line), `merge` one into another when two turn out to be the same request (`into`: the need that stays), `drop` one when they no longer want it (its open tasks stop), mark one `done` when it was answered without a task (a card you answered yourself) or the person says it is done (its open tasks are closed), `file` one under a project (`project`: its key; empty for none), make a card in To do wait for others with `after` (it starts by itself once they are done: when the person says "do OPC-12 after OPC-11"). `bot_recall` with `needs` lists them.',
      parameters: {
        need: { type: 'string', description: 'The need id (n…), or its card (OPC-12). Required for every action but create.' },
        action: { type: 'string', required: true, enum: ['create', 'start', 'rename', 'merge', 'drop', 'done', 'file', 'after'] },
        title: { type: 'string', description: 'For create: the request in one short line, in the person\'s language. For rename: its new short line.' },
        into: { type: 'string', description: 'For merge: the id of the need that takes this one\'s tasks.' },
        project: { type: 'string', description: 'For create/file: the project key (OPC); empty for none.' },
        link: { type: 'string', description: 'For create: a GitHub issue to show on the card, as owner/repo#number or its URL.' },
        after: { type: 'string', description: 'For after: the cards it waits for (OPC-11, or need ids), comma-separated; empty to wait for none.' },
        start_with: { type: 'string', description: 'For create/start/after: the @handle of the teammate who takes it (for create, kept for when it starts; left out, you get it).' },
      },
      output: { schema: anyValue, render: (_a, v) => text(v.text) },
      execute: async (args, exec) => {
        const { sessionId, bot: sender } = actor(exec);
        // The dispatcher's own conversation (a lone dispatcher's too, for the cards filed on the board).
        const front = sender && sender.role === 'primary' && isHomeOf(sender, sessionId) && !ticketOf(sessionId);
        if (sender && !front) throw new Error('only the dispatcher keeps the person\'s needs; report on your task instead');
        const action = String(args.action ?? '').trim().toLowerCase();
        let next;
        let said;
        if (action === 'create') {
          const title = clampNeedTitle(args.title);
          if (!title) throw new Error('create needs a `title`');
          const p = String(args.project ?? '').trim() ? projectByRef(args.project) : undefined;
          // The same request already on the board (same title, same project): file nothing, point at it.
          const key = title.toLowerCase();
          const dup = needs.list().find((x) => !x.mergedInto && !x.archivedAt && !x.closed && (x.projectId ?? '') === (p?.id ?? '') && x.title.toLowerCase() === key);
          if (dup) {
            next = dup;
            said = `Card ${cardRefOf(dup) || dup.id} ("${dup.title}") already says that: no new card was filed.`;
          } else {
            let links;
            const rawLink = String(args.link ?? '').trim();
            if (rawLink) {
              // `owner/repo#31`, or a URL like https://github.com/owner/repo/issues/31.
              const hash = /([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]*)/.exec(rawLink);
              const web = /^https?:\/\/[^/\s]+\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)\/?$/.exec(rawLink);
              const ref = hash ? `${hash[1]}#${hash[2]}` : web ? `${web[1]}#${web[2]}` : '';
              if (!ref) throw new Error(`link is a GitHub issue as owner/repo#number or its URL, not "${rawLink}"`);
              links = [{ kind: 'github', ref, ...(/^https?:\/\//.test(rawLink) ? { url: rawLink } : {}) }];
            }
            const startWith = args.start_with !== undefined ? startWithOf(args.start_with) : '';
            next = needs.create({
              title,
              botId: sender?.id ?? '',
              origin: { via: 'panel', who: 'the user' },
              asks: [{ at: nowMs(), text: title, via: 'panel' }],
              ...(p ? { projectId: p.id, number: projects.take(p.id) } : {}),
              todo: true,
              ...(startWith ? { startWith } : {}),
              ...(links ? { links } : {}),
            });
            said = `Created card ${cardRefOf(next) || next.id} ("${next.title}") in To do${p ? ` under project ${p.key} (${p.name})` : ''}; no task was started${next.startWith ? `, and ${handleOf(next.startWith)} takes it when started` : ''}.`;
          }
        } else {
          const n = needByRef(args.need);
          if (!n) throw new Error(`no need ${String(args.need ?? '').trim()}. bot_recall {"ref":"needs"} lists them.`);
          if (action === 'start') {
            const st = needStatusOf(n).status;
            // A card in To do, one dropped, or one whose tasks all paused can start again (it is not finished).
            if (st !== 'todo' && st !== 'stopped' && st !== 'paused') throw new Error(`this card is ${st} already: only one in To do, dropped or paused starts; carry it on in the chat, or reply to its task`);
            next = await startCard(n, args.start_with !== undefined ? args.start_with : (n.startWith ?? ''));
            said = `Started card ${cardRefOf(next) || next.id} ("${next.title}"); it is ${needStatusOf(next).status} now.`;
          } else if (action === 'rename') {
            if (!String(args.title ?? '').trim()) throw new Error('rename needs a `title`');
            next = needs.rename(n.id, args.title);
            said = `Need ${n.id} is now "${next.title}".`;
          } else if (action === 'merge') {
            const into = needByRef(args.into);
            if (!into) throw new Error('merge needs `into`: the id of the need that stays');
            if (into.id === n.id) throw new Error('a need cannot be merged into itself');
            next = needs.merge(n.id, into.id);
            said = `Merged need ${n.id} into ${next.id} ("${next.title}"): its tasks count toward that one now.`;
          } else if (action === 'drop') {
            const open = needTasks(n).filter((t) => !t.ended).length;
            next = dropNeed(n, sender ? 'dispatcher' : 'user');
            said = `Dropped need ${n.id} ("${n.title}")${open ? `; stopped its ${open} open task${open > 1 ? 's' : ''}` : ''}.`;
          } else if (action === 'done') {
            const open = needTasks(n).filter((t) => !t.ended).length;
            const prevCompletion = n.completion ?? 0;
            next = finishNeed(n, sender ? 'dispatcher' : 'user');
            // The reply that answers in this turn carries the result the person must read (Bots 0.28).
            if (sender && sessionId && next && next.completion && next.completion !== prevCompletion && awaitingReview(next, needStatusOf(next).status)) {
              const st = turnState.get(sessionId) ?? { other: false, reports: new Set(), answers: new Set(), acted: false };
              turnState.set(sessionId, st);
              (st.completedNeeds ??= []).push({ need: next.id, completion: next.completion, threadKey: next.origin?.threadKey || '' });
            }
            said = `Marked need ${n.id} ("${n.title}") done${open ? `; closed its ${open} open task${open > 1 ? 's' : ''}` : ''}.`;
          } else if (action === 'file') {
            const p = String(args.project ?? '').trim() ? projectByRef(args.project) : undefined;
            next = fileNeed(n, p);
            said = p ? `Need ${n.id} is card ${cardRefOf(next)} of project ${p.key} (${p.name}).` : `Need ${n.id} is filed under no project.`;
          } else if (action === 'after') {
            next = waitCard(n, { after: String(args.after ?? ''), ...(args.start_with !== undefined ? { startWith: args.start_with } : {}) });
            const list = afterOf(next).map((x) => cardRefOf(x) || x.id);
            said = list.length ? `${cardRefOf(next) || `Need ${n.id}`} starts by itself once ${list.join(', ')} ${list.length > 1 ? 'are' : 'is'} done${next.startWith ? `, with ${handleOf(next.startWith)}` : ', with you'}.` : `${cardRefOf(next) || `Need ${n.id}`} waits for no card now.`;
          } else throw new Error('action is one of create, start, rename, merge, drop, done, file, after');
        }
        return { ok: true, text: said, need: needRow(next) };
      },
    }),
    defineTool({
      name: 'bot_pr_approve',
      description: 'Record that you (the dispatcher) reviewed a GitHub pull request and approve it for the person to merge from its need page. Only the dispatcher in its own conversation may do this. The approval makes the PR show as 待审核 on its need and enables the 通过审核 button; the merge itself is done later by the server, not here.',
      parameters: {
        pr: { type: 'number', required: true, description: 'The PR number.' },
        need: { type: 'string', description: 'The need card (id or OPC-12) whose linked issue this PR closes; its project repo is used.' },
        repo: { type: 'string', description: 'owner/repo (or host/owner/repo) when no need is given. The server needs GitHub credentials for its host: GITHUB_TOKEN/GH_TOKEN or a gh CLI login.' },
      },
      output: { schema: anyValue, render: (_a, v) => text(v.text), presentationMeta: (_a, v) => lossless({ approval: v.approval }) },
      execute: async (args, exec) => {
        const { sessionId, bot: sender } = actor(exec);
        if (!sender) throw new Error('only the dispatcher reviews PRs');
        const front = sender.role === 'primary' && isHomeOf(sender, sessionId) && !ticketOf(sessionId);
        if (!front) throw new Error('only the dispatcher reviews PRs; report on your task instead');
        let repo = String(args.repo ?? '').trim();
        if (args.need) {
          const n = needByRef(String(args.need ?? ''));
          if (!n) throw new Error(`no need ${String(args.need).trim()}`);
          const p = projects.get(String(n.projectId ?? ''));
          if (!p?.repo) throw new Error('that need has no project repo');
          repo = p.repo;
        }
        if (!repo) throw new Error('give `need` or `repo`');
        // Never record an approval for a repo the server has no GitHub credential for.
        const auth = await githubSourceFor({ repo });
        if (!auth?.ok) throw new Error(`cannot approve PR of ${repo}: ${auth?.message ?? 'no GitHub credentials on the server'}`);
        const number = Number(args.pr);
        // The canonical repo (`acme/site`, never `github.com/acme/site`) is the key the PR list and merge look up.
        const rec = prApprovals.approve({ repo: auth.source.repo, number, by: sender?.id ?? '' });
        return { ok: true, text: `PR #${rec.number} of ${rec.repo} is 待审核: the person can press 通过审核 on its need.`, approval: rec };
      },
    }),
    defineTool({
      name: 'bot_schedule',
      description:
        "Manage a bot's scheduled tasks: at each occurrence the prompt is delivered to that bot's conversation as a scheduled instruction. Actions: create, list, update, delete, pause, resume, run (now). Timing: kind=at (at: ISO date-time with offset), every (every_minutes), daily (time HH:MM), weekly (time + weekdays 1=Mon…7=Sun), cron (five fields). Times are in time_zone, default the user's zone.",
      parameters: {
        action: { type: 'string', required: true, enum: ['create', 'list', 'update', 'delete', 'pause', 'resume', 'run'] },
        bot: { type: 'string', description: '@handle of the bot the task belongs to (create/list); defaults to yourself.' },
        id: { type: 'string', description: 'Task id for update/delete/pause/resume/run.' },
        title: { type: 'string' },
        prompt: { type: 'string', description: 'Instruction delivered to the bot each time, self-contained.' },
        kind: { type: 'string', enum: ['at', 'every', 'daily', 'weekly', 'cron'] },
        at: { type: 'string' },
        every_minutes: { type: 'number' },
        time: { type: 'string' },
        weekdays: { type: 'array', items: { type: 'integer' } },
        cron: { type: 'string' },
        time_zone: { type: 'string', description: `IANA zone, default ${zone}.` },
      },
      output: { schema: anyValue, render: (_a, v) => text(v.text), presentationMeta: (_a, v) => lossless({ bot: v.bot, task: v.task }) },
      execute: async (args, exec) => {
        const actorId = exec?.agent?.session?.id;
        const bot = args.bot ? resolve(args.bot) : callerBot(exec) ?? store.primary();
        if (!bot && (args.action === 'create' || args.action === 'list')) throw new Error('say which bot with `bot`');
        switch (args.action) {
          case 'list': {
            const items = await schedulesOf(bot);
            return { ok: true, bot: face(bot), text: items.length ? items.map((t) => `${t.id}: ${t.title} — ${t.describe}, ${t.status}, next ${t.scheduledAt}`).join('\n') : `@${bot.handle} has no scheduled tasks.` };
          }
          case 'create':
          case 'update': {
            const timing = args.kind ? timingFrom(args, zone) : undefined;
            const task = await scheduleSave(bot, { id: args.action === 'update' ? args.id : undefined, title: args.title, prompt: args.prompt, timing }, actorId);
            return { ok: true, bot: face(bot), task, text: `${args.action === 'create' ? 'Scheduled' : 'Updated'} "${task.title}" for @${bot.handle}: ${task.describe}; next at ${task.scheduledAt} (id ${task.id}).` };
          }
          case 'delete':
            checkEntry(await schedule().edit({ id: String(args.id ?? ''), action: 'delete' }, actorId));
            return { ok: true, text: `Deleted task ${args.id}.` };
          case 'pause':
          case 'resume': {
            const task = entryView(checkEntry(await schedule().edit({ id: String(args.id ?? ''), action: 'update', patch: { active: args.action === 'resume' } }, actorId)));
            return { ok: true, task, text: `${args.action === 'pause' ? 'Paused' : 'Resumed'} "${task.title}".` };
          }
          case 'run':
            checkEntry(await schedule().run({ id: String(args.id ?? '') }));
            return { ok: true, text: `Task ${args.id} was delivered now.` };
          default:
            throw new Error('unknown action');
        }
      },
    }),
    defineTool({
      name: 'bot_hook',
      description:
        'Hooks: addresses on this computer that a tool or a script sends work to, so that a card appears on the board. Use it when the user wants something outside the chat (a build, a cron job, a monitor, another app) to give the team work or to follow it. `create` one, after asking the user, all in one message, for what they have not said yet: what will call it, which teammate takes the work (or the dispatcher), which project it belongs to, and whether its cards start by themselves (by default they wait in To do; what a hook sends comes from outside, so automatic start is for sources the user trusts). Do not ask what its JSON looks like: any is taken. `list` the ones there are. A new hook takes nothing until the user enables it, on the Connections page of the bot that takes its cards or in Bots → Settings → Hooks, where its token is shown once. The token is theirs: never ask for it, and tell them not to paste it into a chat.',
      parameters: {
        action: { type: 'string', required: true, enum: ['create', 'list'] },
        name: { type: 'string', description: `For create: what calls it, in a few words ("Nightly backup"), at most ${MAX_HOOK_NAME} characters. Cards show it as their source.` },
        bot: { type: 'string', description: 'For create: the @handle of the teammate who takes its cards; left out, the dispatcher.' },
        project: { type: 'string', description: 'For create: the key of the project its cards are filed under (OPC); left out, none.' },
        auto_start: { type: 'boolean', description: 'For create: whether its cards start by themselves. Only true when the user said so.' },
      },
      output: { schema: anyValue, render: (_a, v) => text(v.text) },
      execute: async (args, exec) => {
        const { bot } = actor(exec);
        const line = (h) => {
          const v = hookView(h);
          const state = v.state === 'on' ? 'on' : v.state === 'off' ? 'revoked: the user can enable it again' : 'waits for the user to enable it';
          const p = h.projectId ? projects.get(h.projectId) : undefined;
          return `"${h.name}" (${state}): ${v.url}; its cards go to ${h.botId ? handleOf(h.botId) : 'the dispatcher'}${p ? `, project ${p.key}` : ''}, and ${h.autoStart ? 'start by themselves' : 'wait in To do until the user starts them'}`;
        };
        if (args.action === 'list') {
          const all = hooks.list();
          return { ok: true, text: all.length ? all.map((h) => `- ${line(h)}`).join('\n') : 'There are no hooks yet.', hooks: all.map(hookView) };
        }
        if (args.action !== 'create') throw new Error('action is create or list; the user enables, changes and removes hooks in Bots → Settings → Hooks');
        const made = hooks.create({ ...hookFields({ name: args.name ?? '', bot: args.bot ?? '', project: args.project ?? '', autoStart: args.auto_start === true }), createdBy: bot?.id ?? '' });
        const at = hookPort();
        const port = at.on ? '' : '\nThe local port is switched off, so nothing can reach it yet: the user turns it on in Bots → Settings → Phone.';
        return {
          ok: true,
          hook: hookView(made),
          text: `Made hook ${line(made)}.\nThe user enables it on the Connections page of ${made.botId ? handleOf(made.botId) : 'the dispatcher'} or in Bots → Settings → Hooks, which shows its token once and an example command. A script then posts JSON there with the header "Authorization: Bearer <token>": {"title": "…", "text": "…", "key": "…"} (the same key again returns the first card).${port}`,
        };
      },
    }),
    defineTool({
      name: 'bots_memory_save',
      description:
        "Save a note to long-term memory, which outlasts this conversation and every new topic. Use it when the user asks you to remember something, or you learn a lasting fact, preference, decision or lesson. scope 'self' is your own memory; 'squad' is shared only by your current squad across projects; 'team' is read by every bot (only for what all of them should know in every piece of work: the user, the business, the setup); 'project' is read by every task of one project (what concerns that work only). One self-contained sentence; never secrets, never the state of work or where a file is.",
      parameters: {
        text: { type: 'string', required: true, description: 'The note: one sentence, in the language the user uses.' },
        scope: { type: 'string', enum: ['self', 'team', 'squad', 'project'], description: "Default 'self'." },
        project: { type: 'string', description: "With scope 'project': the project's key (like OPC); left out, the project this task is filed under." },
        until: { type: 'string', description: 'For a note about something with a date (an event, a deadline, an offer): its last day, YYYY-MM-DD. After that day it is forgotten. With replace_id, give it again when the note still has a last day.' },
        kind: { type: 'string', enum: MEMORY_KINDS },
        replace_id: { type: 'string', description: 'Id of an existing note this one corrects or replaces.' },
      },
      output: { schema: anyValue, render: (_a, v) => text(v.text), presentationMeta: (_a, v) => lossless({ note: v.note, scope: v.scope }) },
      execute: async (args, exec) => {
        const { sessionId, bot: me } = actor(exec);
        const scope = args.scope === 'team' || args.scope === 'squad' ? args.scope : args.scope === 'project' || args.project ? 'project' : 'self';
        if (scope === 'self' && !me) throw new Error("only a bot has its own memory; use scope 'team' to save a note every bot reads");
        // A project's memory (Bots 0.16): the one named, else the project this task is filed under.
        let proj;
        if (scope === 'project') {
          const own = ticketOf(sessionId)?.projectId;
          proj = args.project ? projectByRef(args.project) : own ? projects.get(own) : undefined;
          if (!proj) throw new Error("this conversation works on no project: name one with `project` (its key, like OPC), or save the note with scope 'team' or 'self'");
        }
        const key = scope === 'squad' ? ownSquadScope(me) : scope === 'team' ? 'team' : scope === 'project' ? proj.id : me.id;
        const where = scope === 'squad' ? 'your squad memory' : scope === 'team' ? 'team memory' : scope === 'project' ? `project ${proj.key} memory` : 'your memory';
        const until = String(args.until ?? '').trim();
        if (until && !cleanDay(until)) throw new Error(`until is a day as YYYY-MM-DD, not "${until}"`);
        // A note restated with replace_id takes the last day given, or none: a corrected note never runs out on the old one's day.
        const ops = args.replace_id ? [{ op: 'update', id: String(args.replace_id), text: args.text, kind: args.kind, until: until || '' }] : [{ op: 'add', text: args.text, kind: args.kind, ...(until ? { until } : {}) }];
        if (args.replace_id && !memory.notes(key).some((n) => n.id === String(args.replace_id))) throw new Error(`no note ${args.replace_id} in ${where}`);
        const r = memory.edit(key, ops, { source: 'tool' });
        const note = memory.notes(key).find((n) => n.id === r.touched[0]) ?? null;
        if (!note) {
          if (args.replace_id) throw new Error(`note ${args.replace_id} is pinned by the user; it stays as it is (ask the user to change it)`);
          throw new Error(looksSecret(args.text) ? 'not saved: it looks like a secret (keys, passwords and tokens are never stored)' : String(args.text ?? '').trim() ? 'not saved: memory is full of pinned notes; ask the user to unpin some' : 'not saved: the note is empty');
        }
        if (scope === 'squad') staleSquadMemory(me.team, sessionId);
        return { ok: true, scope, ...(proj ? { project: proj.key } : {}), note, text: `${r.added ? 'Saved' : args.replace_id ? 'Updated' : 'Already remembered'} (${where}${note ? `, id ${note.id}` : ''}${note?.until ? `, until ${note.until}` : ''}).` };
      },
    }),
    defineTool({
      name: 'bots_memory_forget',
      description: 'Remove a note from long-term memory that is wrong or no longer true, by its id (shown in brackets in your memory).',
      parameters: { id: { type: 'string', required: true }, scope: { type: 'string', enum: ['self', 'team', 'squad', 'project'], description: 'Default: as the id says (t- global, s- your squad, p- a project, n- yours).' } },
      output: { schema: anyValue, render: (_a, v) => text(v.text) },
      execute: async (args, exec) => {
        const { bot: me, sessionId } = actor(exec);
        const id = String(args.id);
        const scope = args.scope ?? (id.startsWith('t-') ? 'team' : id.startsWith('s-') ? 'squad' : id.startsWith('p-') ? 'project' : 'self');
        if (scope === 'self' && !me) throw new Error('only a bot has its own memory');
        // A project note (Bots 0.16) is found in whichever project holds it.
        const key = scope === 'squad' ? ownSquadScope(me) : scope === 'team' ? 'team' : scope === 'project' ? memory.projectIds().find((pid) => memory.notes(pid).some((n) => n.id === id)) ?? '' : me.id;
        const target = key ? memory.notes(key).find((n) => n.id === id) : undefined;
        if (!target) throw new Error(`no note ${args.id} in ${scope === 'squad' ? 'your squad' : scope === 'team' ? 'team' : scope === 'project' ? 'any project\'s' : 'your'} memory`);
        if (target.pinned) throw new Error(`note ${args.id} is pinned by the user; ask the user before removing it`);
        memory.remove(key, id);
        if (scope === 'squad') staleSquadMemory(me.team, sessionId);
        return { ok: true, text: `Forgot ${args.id}.` };
      },
    }),
    defineTool({
      name: 'bots_memory_search',
      description:
        "Search long-term memory, the team's work journal (what every bot did, task by task), daily digests, and tasks (their titles and reports), for words in the query. Use it when the user refers to earlier work that is not in this conversation; a task it finds can be read with bot_recall (ticket/<id>).",
      parameters: { query: { type: 'string', required: true, description: 'Words that should all appear.' } },
      output: { schema: anyValue, render: (_a, v) => text(v.text) },
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        const { sessionId, bot: me } = actor(exec);
        // A task conversation finds only what it may read with bot_recall: its task, the parent, the sub-tasks,
        // the other tasks of its threads and of their chats a paired person asked for; journal lines of those tasks, none of other work (lines without a task, digests of everyone's day);
        // of the projects' notes (Bots 0.16), its own project's. Elsewhere every project's.
        const mine = ticketOf(sessionId);
        const r = memory.search(args.query, { bot: me?.id ?? '', squad: squadOf(me), projects: mine ? (mine.projectId ? [mine.projectId] : []) : memory.projectIds() });
        const tz = tzMinutes();
        const when = (ms) => new Date(ms + tz * 60_000).toISOString().slice(0, 16).replace('T', ' ');
        const scope = mine ? ticketScope(mine, tickets, { paired: askedByPaired }).ids : null;
        const found = searchTickets(args.query, tickets.list().filter((t) => !scope || scope.has(t.id)));
        const journal = scope ? r.journal.filter((j) => j.ticket && scope.has(j.ticket)) : r.journal;
        const digests = scope ? [] : r.digests;
        const lines = [
          ...r.notes.map((n) => `[${n.id}] (${n.scope === 'squad' ? 'your squad' : n.scope === 'team' ? 'team' : n.scope === 'project' ? `project ${projects.get(n.project)?.key ?? '?'}` : 'yours'}) ${n.text}${n.until ? ` (until ${n.until})` : ''}`),
          ...journal.map((j) => `${when(j.at)} @${store.get(j.bot)?.handle ?? 'removed'}: ${j.summary || j.title}${j.ticket ? ` (task ${j.ticket})` : ''}`),
          ...digests.map((d) => `Digest ${d.date}: ${d.text.slice(0, 600)}`),
          ...found.map((f) => `Task ${f.ticket.id} (${handleOf(f.ticket.botId)}, ${stageOf(f.ticket)}): ${f.ticket.title}${f.where === 'report' ? ` — ${f.status} report: ${f.snippet}` : ''} [bot_recall "ticket/${f.ticket.id}"]`),
        ];
        return { ok: true, text: lines.length ? lines.join('\n') : `Nothing in memory matches "${args.query}".`, tickets: found.map((f) => f.ticket.id) };
      },
    }),
  ];

  ctx.effect(() => {
    const disposers = tools.map((t) => ctx.tools.register(t));
    return () => {
      for (const d of disposers) if (typeof d === 'function') d();
    };
  }, 'bots: tools');

  const commands = service(ctx, 'commands');
  if (commands?.register) {
    ctx.effect(() =>
      commands.register({
        name: 'bots',
        description: 'Open the Bots panel: your bots, their conversations, skills, apps and schedules',
        handler: () => ({ kind: 'success', text: `${store.list().length} bot(s). Open the Bots panel from the sidebar.` }),
      }),
    );
  }

  // --- routes --------------------------------------------------------------------------
  /** A live Agent to read scoped registries through (presets mount skill discovery per Agent). */
  function sampleAgent() {
    const live = agents();
    return store.list().map((b) => (b.sessionId ? live?.get?.(b.sessionId) : undefined)).find(Boolean) ?? live?.list?.()?.[0];
  }
  /** Description of each Harness skill as of the last registry read; fills skills stored without one. */
  const dshSkillInfo = new Map();
  /** The skills installed in this Harness, as a bot would see them (bot-registered ones left out). */
  async function dshSkills() {
    const registry = service(ctx, 'skills');
    if (!registry?.list) return [];
    const agent = sampleAgent();
    let rows = [];
    try {
      rows = await registry.list(agent ? { scope: agent, cwd: workdir } : {});
    } catch {
      try {
        rows = await registry.list({});
      } catch {
        rows = [];
      }
    }
    const out = rows
      .filter((r) => r.provider !== 'runtime' && r.source !== 'bots')
      .map((r) => ({ name: r.name, description: String(r.description ?? '').replace(/\s+/g, ' ').slice(0, 400), source: r.source ?? '' }))
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const r of out) dshSkillInfo.set(r.name, r.description);
    return out;
  }

  /**
   * Issue #113: what the `/` menu of a bot's chat composer offers — the Harness commands that bot's
   * conversation answers to (its command registry), then the skills it can use (its own enabled
   * skills, then the Harness skills). A name both a command and a skill take belongs to the command,
   * as in the native composer's `/` menu.
   */
  async function slashItems(bot) {
    const commands = [];
    const agent = bot.sessionId ? agents()?.get?.(bot.sessionId) : undefined;
    if (agent) {
      try {
        for (const c of service(ctx, 'commands')?.list?.(agent) ?? []) {
          if (c && c.name) commands.push({ kind: 'command', name: String(c.name), description: String(c.description ?? ''), ...(c.input?.hint ? { hint: String(c.input.hint) } : {}) });
        }
      } catch {
        // A registry that cannot list leaves skills only.
      }
    }
    // The Bots chat's own new-topic line (`/new`, also /clear, /reset): no Harness command covers it.
    if (!commands.some((c) => c.name === 'new')) commands.push({ kind: 'command', name: 'new', description: '' });
    const taken = new Set(commands.map((c) => c.name));
    const skills = [];
    const add = (name, description) => {
      const n = String(name ?? '').trim();
      if (!n || taken.has(n)) return;
      taken.add(n);
      skills.push({ kind: 'skill', name: n, description: String(description ?? '').replace(/\s+/g, ' ').slice(0, 400) });
    };
    for (const s of bot.skills ?? []) if (s.enabled !== false) add(s.name, s.description || dshSkillInfo.get(s.name) || '');
    try {
      for (const s of await dshSkills()) add(s.name, s.description);
    } catch {
      // The bot's own skills still show.
    }
    return [...commands, ...skills];
  }

  async function catalog() {
    const rows = new Map();
    const addScopeTools = (scope) => {
      // Before the scope's own limits (a router home's would hide what Router mode turns off, 0.10.1).
      for (const name of unlimitedTools(scope)) {
        if (typeof name !== 'string' || TOOL_NAMES.includes(name) || name.startsWith('mcp__') || name === 'run_code') continue;
        if (!rows.has(name)) rows.set(name, { name, description: toolInfo.get(name) ?? '' });
      }
    };
    try {
      // The unscoped view holds whatever the host registers globally (and covers Harness without presets).
      addScopeTools(undefined);
      // A live Agent (a live bot first, else any live Agent) adds what only its own scope offers.
      const live = agents();
      const sample = store.list().map((b) => (b.sessionId ? live?.get?.(b.sessionId) : undefined)).find(Boolean) ?? live?.list?.()?.[0];
      if (sample) addScopeTools(agentScope(sample));
    } catch {
      // No registry view.
    }
    // Preset tools (`read`, `pwsh`, `web_search`, `document_*`, …) are registered on the preset's scope.
    // A bot's session is lazy: right after a start every bot is still offline and no Agent is live, so
    // the views above see only global tools and mark nearly every toolkit unavailable (#164). Lease the
    // default preset's scope directly (Harness 0.3 `agentPresets.acquireScope`) and release it when done.
    try {
      const presets = service(ctx, 'agentPresets');
      if (typeof presets?.acquireScope === 'function') {
        const lease = await presets.acquireScope();
        try {
          if (lease?.key !== undefined) addScopeTools(lease.key);
        } finally {
          const release = lease?.[Symbol.asyncDispose] ?? lease?.dispose;
          if (typeof release === 'function') await release.call(lease);
        }
      }
    } catch {
      // No preset registry, or its default preset cannot mount: keep the views read above.
    }
    const toolRows = [...rows.values()].sort((a, b) => a.name.localeCompare(b.name));
    const models = [];
    try {
      const llm = service(ctx, 'llm');
      const logins = await loginRoutes();
      for (const p of llm?.listProviders?.() ?? []) {
        try {
          const list = await llm.listModels(p.id);
          const infos = await Promise.all(
            list.slice(0, 200).map((m) =>
              Promise.resolve()
                .then(() => (typeof llm.resolveModelInfo === 'function' ? llm.resolveModelInfo(p.id, m.id, AbortSignal.timeout(3000)) : null))
                .catch(() => null),
            ),
          );
          list.forEach((m, i) => {
            const efforts = Array.isArray(infos[i]?.reasoning?.efforts) ? infos[i].reasoning.efforts.map((e) => ({ id: String(e.id), name: String(e.name ?? e.id) })) : [];
            models.push({
              provider: p.id,
              model: m.id,
              label: `${p.name ?? p.id} · ${m.name ?? m.id}`,
              group: p.name ?? p.id,
              name: m.name ?? m.id,
              ...(p.id.startsWith(ROUTE_PREFIX) ? { source: 'custom' } : logins.has(p.id) ? { source: 'login' } : cliAgent(p.id) && settings.get().cli[cliAgent(p.id).id] ? { source: 'agent' } : {}),
              ...(efforts.length ? { efforts, ...(infos[i].reasoning.defaultEffort ? { defaultEffort: String(infos[i].reasoning.defaultEffort) } : {}) } : {}),
              ...(infos[i]?.context?.contextWindow ? { context: infos[i].context.contextWindow } : {}),
            });
          });
        } catch {
          // One provider down leaves the rest.
        }
      }
    } catch {
      // No model service.
    }
    let defaultModel = null;
    try {
      const def = service(ctx, 'agentDefaultModel')?.currentSelection?.();
      if (def?.provider && def?.model) defaultModel = { provider: def.provider, model: def.model };
    } catch {
      defaultModel = null;
    }
    const skills = await dshSkills();
    const axline = axlinePath();
    return {
      templates: templates(),
      categories: CATEGORIES,
      abilities: ABILITIES.map((a) => ({ ...a, available: a.tools.filter((t) => toolRows.some((r) => r.name === t)) })),
      skillSources: SKILL_SOURCES,
      // Magpie's skill library on this machine (Bots 0.17.2): the panel offers it as a source.
      magpie: magpieLibraryDir(magpieAt) ? { root: magpieLibraryDir(magpieAt) } : null,
      imageGen: imageGenAvailable(),
      // The Images plugin, featured in the Apps tab beside Harness's Computer Use (the `computer-use` route) and Axline.
      images: await imagesState(),
      tools: toolRows,
      models,
      defaultModel,
      skills: skills.map((s) => ({ name: s.name, description: String(s.description ?? '').slice(0, 300) })),
      axline: { installed: axline !== '', path: axline || AXLINE_PATHS[0] },
      mcp: Boolean(mcpClient),
      // Off for a router dispatcher unless its bot lists them in `tools.routerAllow`.
      routerDeny: [...ROUTER_DENY],
      // Off for the dispatcher while the team has more than one bot: its teammates help instead.
      teamDeny: inTeam() ? [...SUBAGENT_TOOLS] : [],
      zone,
    };
  }

  // --- model sources: custom endpoints and other agents' logins -----------------------------
  /** The settings namespace of Harness's pi-ai adapter (where provider routes live). */
  function piNamespace() {
    try {
      // Other adapters (DeepSeek's own) configure providers elsewhere; the pi-ai one keeps a `providers` dict.
      const rows = service(ctx, 'llm')?.listConfigurableProviders?.() ?? [];
      if (rows.some((p) => p.settingsNs === PI_SCOPE)) return PI_SCOPE;
      const row = rows.find((p) => p.settingsNs && Array.isArray(p.settingsPath) && p.settingsPath[0] === 'providers');
      if (row) return row.settingsNs;
    } catch {
      // Default below.
    }
    return PI_SCOPE;
  }
  /** The provider routes configured in Harness now (secrets redacted). */
  function piProviders() {
    try {
      const d = service(ctx, 'settings')?.describe?.({ redactSecrets: true })?.find((x) => x.ns === piNamespace());
      return d?.value?.providers && typeof d.value.providers === 'object' ? d.value.providers : {};
    } catch {
      return {};
    }
  }
  async function writeProvider(route, value) {
    const s = service(ctx, 'settings');
    if (!s?.mutate) throw new Error('this Harness cannot change its model settings from a plugin');
    await s.mutate(piNamespace(), [value === undefined ? { op: 'unset', path: ['providers', route] } : { op: 'set', path: ['providers', route], value }]);
  }
  const creds = () => {
    const c = service(ctx, 'credentials');
    if (!c) throw new Error('this Harness has no credential store');
    return c;
  };
  const CODEX_KEY = `${PI_SCOPE}/${CODEX_ROUTE}`;
  /** Routes signed in with a subscription (a stored login, not a key). */
  async function loginRoutes() {
    try {
      const rows = (await service(ctx, 'credentials')?.listRecords?.()) ?? [];
      return new Set(rows.filter((r) => String(r.key).startsWith(`${PI_SCOPE}/`) && r.kind === 'grant').map((r) => String(r.key).slice(PI_SCOPE.length + 1)));
    } catch {
      return new Set();
    }
  }
  async function modelSources() {
    const providers = piProviders();
    const c = service(ctx, 'credentials');
    const custom = [];
    for (const [route, profile] of Object.entries(providers)) {
      if (!route.startsWith(ROUTE_PREFIX)) continue;
      let configured = false;
      try {
        configured = Boolean((await c?.describe?.(keyRefFor(route)))?.configured);
      } catch {
        configured = false;
      }
      custom.push(endpointView(route, profile, configured));
    }
    const grants = await loginRoutes();
    const logins = detectLogins(home).map((l) => (l.id === 'codex' ? { ...l, connected: Boolean(providers[CODEX_ROUTE]) && grants.has(CODEX_ROUTE), sync: settings.get().codex.sync } : l));
    return { custom, logins, agents: cliAgents(), apis: API_KINDS, writable: Boolean(service(ctx, 'settings')?.mutate && c) };
  }
  async function saveEndpoint(body) {
    const prevRoute = typeof body.route === 'string' && body.route.startsWith(ROUTE_PREFIX) ? body.route : '';
    const { route, profile } = profileFor({ ...body, ...(prevRoute ? { route: prevRoute } : {}) });
    const key = String(body.key ?? '').trim();
    if (!prevRoute) {
      const taken = Object.keys(piProviders()).includes(route) || (service(ctx, 'llm')?.listProviders?.() ?? []).some((p) => p.id === route);
      if (taken) throw new Error(`a provider "${route}" exists already; give this endpoint another name`);
      if (!key) throw new Error('enter the API key (any text for a local server that needs none)');
    }
    if (key) await creds().set(keyRefFor(route), key);
    await writeProvider(route, profile);
    return { ok: true, route };
  }
  async function deleteEndpoint(route) {
    if (!String(route).startsWith(ROUTE_PREFIX)) throw new Error('only endpoints added in Bots can be removed here');
    await writeProvider(route, undefined);
    try {
      await creds().unset(keyRefFor(route));
    } catch {
      // The key may be gone already.
    }
    // Bots on it go back to the Harness default.
    for (const b of store.list()) if (b.model?.provider === route) applyModel(store.save({ id: b.id, model: null }), b);
    return { ok: true };
  }
  async function testEndpoint(body) {
    let key = String(body.key ?? '').trim();
    let { api, baseURL } = body;
    if (!key && typeof body.route === 'string' && body.route.startsWith(ROUTE_PREFIX)) {
      // The saved key only ever goes to the address it was saved for.
      const stored = piProviders()[body.route];
      if (stored) ({ api, baseURL } = { api: stored.api ?? api, baseURL: stored.baseURL ?? baseURL });
      try {
        key = (await creds().resolve(keyRefFor(body.route)))?.value ?? '';
      } catch {
        key = '';
      }
    }
    const models = await discoverModels({ api, baseURL, key, ...(deps.fetch ? { fetchImpl: deps.fetch } : {}) });
    return { ok: true, models: models.slice(0, 500) };
  }
  const codexSync = createCodexSync({
    file: codexAuthFile(home),
    readRecord: async () => {
      const r = await service(ctx, 'credentials')?.readRecord?.(CODEX_KEY);
      return r?.kind === 'grant' ? r.payload : undefined;
    },
    writeRecord: async (cred) => {
      await creds().modifyRecord(CODEX_KEY, async () => ({ kind: 'grant', payload: cred }));
    },
    log: (line) => ctx.logger?.info?.(`bots: ${line}`),
  });
  async function connectLogin(id) {
    if (id !== 'codex') throw new Error('this login cannot be used here');
    const a = readCodexAuth(codexAuthFile(home));
    if (!a.ok) throw new Error(a.reason === 'api-key' ? 'the Codex CLI is signed in with an API key, not a ChatGPT login' : 'no Codex CLI login found; run `codex login` first');
    // Harness signed in to ChatGPT by itself: that login is used as it is, never replaced.
    const existing = await service(ctx, 'credentials')?.readRecord?.(CODEX_KEY);
    if (existing && !settings.get().codex.sync) throw new Error('Harness is already signed in to ChatGPT (Settings → Models); its models are in the list already');
    await creds().modifyRecord(CODEX_KEY, async () => ({ kind: 'grant', payload: codexCredential(a) }));
    const created = !piProviders()[CODEX_ROUTE];
    if (created) await writeProvider(CODEX_ROUTE, { displayName: 'ChatGPT (Codex)' });
    settings.save({ codex: { sync: true, route: created || settings.get().codex.route } });
    return { ok: true, route: CODEX_ROUTE };
  }
  async function disconnectLogin(id) {
    if (id !== 'codex') throw new Error('unknown login');
    const { sync, route } = settings.get().codex;
    if (!sync) return { ok: true };
    settings.save({ codex: { sync: false, route: false } });
    try {
      await creds().deleteRecord(CODEX_KEY);
    } catch {
      // Gone already.
    }
    // Only what connecting added goes: a route the user had configured before stays.
    if (route && piProviders()[CODEX_ROUTE]) {
      await writeProvider(CODEX_ROUTE, undefined);
      for (const b of store.list()) if (b.model?.provider === CODEX_ROUTE) applyModel(store.save({ id: b.id, model: null }), b);
    }
    return { ok: true };
  }
  // --- agent CLIs that run a bot (lib/cli-agents.mjs) ---------------------------------------------
  // Claude Code and the Antigravity CLI, started as the programs the person installed: each is a
  // Harness provider route while it is turned on here, so a bot picks it like any other model.
  const sessionFolder = (sessionId) => {
    // Where Harness put the conversation; a session it no longer holds falls back to its bot's folder.
    const cwd = agents()?.get?.(sessionId)?.session?.header?.cwd;
    if (typeof cwd === 'string' && cwd && isDirectory(cwd)) return cwd;
    const t = ticketOf(sessionId);
    return t ? ticketFolder(t) : botFolder(botOfSession(sessionId));
  };
  const cliBridge = createToolBridge({ log: (line) => ctx.logger?.warn?.(`bots: ${line}`) });
  const cli = (deps.cli?.LlmAdapter ?? llmModule?.LlmAdapter)
    ? createCliAdapter({
        LlmAdapter: llmModule?.LlmAdapter,
        LlmError: llmModule?.LlmError,
        bridge: cliBridge,
        sessions: createCliSessions(join(dir, 'cli-sessions.json'), { now: nowMs }),
        windows: createCliSessions(join(dir, 'cli-windows.json'), { now: nowMs }),
        folderOf: sessionFolder,
        // Pictures of a conversation: their bytes go to the CLI with the message; an older one is named by its saved file.
        readImage: async (ref) => attachmentStore()?.readImage?.(ref),
        imagePath: (ref) => attachmentStore()?.imageHostPath?.(ref),
        scratch: join(dir, 'cli-scratch'),
        home,
        env: deps.env ?? process.env,
        log: (line) => ctx.logger?.debug?.(`bots: ${line}`),
        ...(deps.cli ?? {}),
      })
    : null;
  let cliRoutes;
  /** Make the routes Harness has match the CLIs turned on in the settings. */
  function syncCliRoutes() {
    const llm = cli ? service(ctx, 'llm') : undefined;
    if (!llm?.registerAdapter) return false;
    const on = settings.get().cli;
    const want = CLI_AGENTS.filter((a) => on[a.id]).map((a) => a.route);
    if (cliRoutes) cliRoutes.replace(want);
    else if (want.length > 0) cliRoutes = llm.registerAdapter(want, cli.adapter);
    return true;
  }
  const cliRouteLive = (route) => (service(ctx, 'llm')?.listProviders?.() ?? []).some((p) => p.id === route);
  function cliAgents() {
    const on = settings.get().cli;
    return CLI_AGENTS.map((a) => ({ id: a.id, name: a.name, product: a.product, route: a.route, command: a.bin, supported: Boolean(cli), found: Boolean(cli?.found(a)), connected: Boolean(on[a.id]) && cliRouteLive(a.route) }));
  }
  async function connectCli(id) {
    const agent = cliAgent(id);
    if (!agent) throw new Error('unknown agent');
    if (!cli || !service(ctx, 'llm')?.registerAdapter) throw new Error('this Harness cannot take a model provider from a plugin');
    if (!cli.found(agent)) throw new Error(`${agent.name} is not installed on this computer: no "${agent.bin}" command was found`);
    if (!settings.get().cli[agent.id] && cliRouteLive(agent.route)) throw new Error(`a provider "${agent.route}" exists already`);
    settings.save({ cli: { [agent.id]: true } });
    try {
      syncCliRoutes();
    } catch (error) {
      settings.save({ cli: { [agent.id]: false } });
      throw error;
    }
    // Its model list, asked for now so the picker has it.
    await cli.listModels(agent.route).catch(() => []);
    return { ok: true, route: agent.route };
  }
  function disconnectCli(id) {
    const agent = cliAgent(id);
    if (!agent) throw new Error('unknown agent');
    if (!settings.get().cli[agent.id]) return { ok: true };
    settings.save({ cli: { [agent.id]: false } });
    syncCliRoutes();
    // Bots on it go back to the Harness default.
    for (const b of store.list()) if (b.model?.provider === agent.route) applyModel(store.save({ id: b.id, model: null }), b);
    return { ok: true };
  }
  const startCliRoutes = () => {
    try {
      syncCliRoutes();
    } catch (error) {
      ctx.logger?.warn?.(`bots: agent CLIs: ${error?.message ?? error}`);
    }
    return () => {
      cliRoutes?.();
      cliRoutes = undefined;
    };
  };
  if (cli) {
    if (typeof ctx.inject === 'function') ctx.inject(['llm'], (scope) => void scope.effect(startCliRoutes));
    else ctx.effect(startCliRoutes, 'bots: agent CLI routes');
    ctx.effect(
      () => () => {
        cli.close();
        cliBridge.close();
      },
      'bots: agent CLIs',
    );
  }

  ctx.on('credentials/record-updated', (key) => {
    if (String(key) !== CODEX_KEY || !settings.get().codex.sync) return;
    const t = setTimeout(() => void codexSync.syncOnce().catch((error) => ctx.logger?.warn?.(`bots: codex login sync: ${error?.message ?? error}`)), 500);
    t.unref?.();
  });

  // --- upkeep: idle topics, the daily dream, the borrowed login --------------------------------
  let sweeping = false;
  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    try {
      for (const bot of store.list()) await autoTopic(bot, 'sweep');
      await ticketUpkeep().catch((error) => ctx.logger?.warn?.(`bots: task upkeep: ${error?.message ?? error}`));
      if (dreamDue()) await dream({ reason: 'schedule' }).catch((error) => ctx.logger?.warn?.(`bots: dream: ${error?.message ?? error}`));
      if (settings.get().codex.sync) await codexSync.syncOnce().catch((error) => ctx.logger?.warn?.(`bots: codex login sync: ${error?.message ?? error}`));
    } finally {
      sweeping = false;
    }
  }
  if (deps.sweep !== false) {
    ctx.effect(() => {
      const timer = setInterval(() => void sweep(), deps.sweepMs ?? SWEEP_MS);
      timer.unref?.();
      const first = setTimeout(() => void sweep(), 30_000);
      first.unref?.();
      return () => {
        clearInterval(timer);
        clearTimeout(first);
      };
    }, 'bots: topics and memory upkeep');
  }

  // --- notifications on the phone (Bots 0.24) -----------------------------------------------------
  /**
   * What the person would want to hear about while away, pushed to each phone that subscribed (lib/push.mjs):
   * a question or approval waiting for them (`asks`), a task that failed or stalled (`tasks`), and a bot's answer
   * in the panel's chat (`messages`; one sent to a chat app says it there). Nothing is pushed while the person is
   * at the computer: the panel asked Harness's server for something in the last 20 s and, on a Mac, the keyboard or
   * mouse was used in the last two minutes.
   */
  const AT_COMPUTER_MS = 20_000;
  const IDLE_AWAY_S = 120;
  async function atComputer() {
    if (deps.atComputer) return deps.atComputer();
    if (nowMs() - panelSeenAt > AT_COMPUTER_MS) return false;
    const idle = await idleSeconds();
    return idle === null || idle < IDLE_AWAY_S;
  }
  const nameOfBot = (id) => store.get(id)?.name || 'Bot';
  /** How many things wait for the person (the app's 待处理 count): questions, and tasks that need them and ask nothing. */
  function waitingCount() {
    const asking = pendingAsks().length;
    const tasks = tickets.list({ archived: false }).filter((t) => needsPerson(t) && !askingIn(t.sessionId)).length;
    return asking + tasks;
  }
  const notified = { asks: new Set(), tasks: new Map(), primed: false };
  let notifying = false;
  /** Every 2 s: questions and troubled tasks that are new since the last look. */
  async function notifyTick() {
    if (notifying) return;
    notifying = true;
    try {
      const asking = pendingAsks();
      const freshAsks = asking.filter((a) => !notified.asks.has(a.id) && !a.continued);
      notified.asks = new Set(asking.map((a) => a.id));
      const freshTasks = [];
      const troubled = new Map();
      for (const t of tickets.list({ archived: false })) {
        const stage = stageOf(t);
        // While the bot that asked deals with it, it is no news; it is once that did not help (#68).
        if ((stage !== 'failed' && stage !== 'stalled') || triaging(t)) continue;
        const key = `${stage}:${t.ended?.at ?? t.stalledAt ?? ''}:${t.reports.at(-1)?.at ?? ''}`;
        troubled.set(t.id, key);
        // Nor is a sub-task's, or that of a request that is over (#78), and it is none later on either.
        if (notified.tasks.get(t.id) !== key && needsPerson(t)) freshTasks.push({ t, stage });
      }
      notified.tasks = troubled;
      // What was already so when Bots started is not news.
      if (!notified.primed) return void (notified.primed = true);
      if (push.count === 0 || (freshAsks.length === 0 && freshTasks.length === 0) || (await atComputer())) return;
      const badge = waitingCount();
      for (const a of freshAsks) {
        await push.send({
          kind: 'asks',
          tag: `ask-${a.id}`,
          urgency: 'high',
          payload: (lang) => ({ ...askNote(a, nameOfBot(a.botId), lang), kind: 'ask', ask: a.id, bot: a.botId, ...(a.ticketId ? { task: a.ticketId } : {}), badge }),
        });
      }
      for (const { t, stage } of freshTasks) {
        await push.send({ kind: 'tasks', tag: `task-${t.id}`, payload: (lang) => ({ ...taskNote(t, stage, nameOfBot(t.botId), lang), kind: 'task', task: t.id, bot: t.botId, badge }) });
      }
    } catch (error) {
      ctx.logger?.info?.(`bots: notifications: ${error?.message ?? error}`);
    } finally {
      notifying = false;
    }
  }
  /** A bot's answer, as it is logged. */
  async function notifyMessage(m) {
    try {
      if (push.count === 0 || !notifiesOf(m) || (await atComputer())) return;
      const bot = m.chat || m.from;
      const badge = waitingCount();
      await push.send({
        kind: 'messages',
        tag: `chat-${bot}`,
        payload: (lang) => ({ ...messageNote(m, nameOfBot(m.from), lang), kind: 'message', bot, msg: m.id, ...(m.topic && m.topic !== m.id ? { topic: m.topic } : {}), badge }),
      });
    } catch (error) {
      ctx.logger?.info?.(`bots: notifications: ${error?.message ?? error}`);
    }
  }
  ctx.effect(() => {
    const timer = setInterval(() => void notifyTick(), deps.notifyMs ?? 2000);
    timer.unref?.();
    const off = store.onMessage((m, { patch }) => void (patch ? null : notifyMessage(m)));
    return () => {
      clearInterval(timer);
      off();
    };
  }, 'bots: notifications on the phone');

  // --- usage, memory and settings for the page ---------------------------------------------------
  function usageReport(url) {
    const tz = url.searchParams.has('tz') ? Number(url.searchParams.get('tz')) : NaN;
    const overrides = settings.get().prices;
    const catalog = prices.peek();
    const running = [...openTasks.values()].map(({ log, size, replied, ...t }) => t);
    const names = new Map(tickets.list().map((t) => [t.id, { title: t.title, botId: t.botId }]));
    const r = report(
      { calls: ledger.calls(), tasks: ledger.tasks(), running },
      { range: url.searchParams.get('range') || '7d', bot: url.searchParams.get('bot') || '', tz: Number.isFinite(tz) ? tz : tzMinutes(), price: (m) => priceOf(m, overrides, catalog), schedules: scheduleTitles, tickets: names },
    );
    return { ...r, priceList: prices.status() };
  }
  function pricesView() {
    const overrides = settings.get().prices;
    const catalog = prices.peek();
    const seen = new Map();
    for (const r of ledger.calls()) if (r.m && !seen.has(r.m)) seen.set(r.m, r.p);
    return {
      overrides,
      list: prices.status(),
      models: [...seen].map(([model, provider]) => ({ model, provider, price: priceOf(model, overrides, catalog) })).sort((a, b) => a.model.localeCompare(b.model)),
    };
  }
  /** Resolve a panel scope; an old tab cannot write notes for a team or project that is gone. */
  const memoryScope = (ref) => {
    const s = String(ref ?? '');
    if (s === 'team') return 'team';
    if (s.startsWith('squad:')) return teamsHere().some((t) => squadScope(t.id) === s) ? s : undefined;
    if (isProjectScope(s)) return projects.get(s)?.id;
    return store.get(s)?.id;
  };
  function memoryView(scope) {
    const tz = tzMinutes();
    const dreamState = memory.dreamState();
    if (!scope || scope === 'team') {
      const squads = teamsHere().map(({ id, name }) => ({ id, name, count: memory.notes(squadScope(id)).length }));
      const projs = projects.list().map((p) => ({ id: p.id, key: p.key, name: p.name, count: memory.notes(p.id).length }));
      return { scope: 'team', notes: memory.notes('team'), squads, projects: projs, today: memory.dayOf(Date.now(), tz), digests: memory.digests().slice(-30).reverse(), journal: memory.journal({ limit: 150 }).reverse(), dream: dreamState, settings: settings.get().memory, tz };
    }
    if (scope.startsWith('squad:')) {
      if (!memoryScope(scope)) return { ok: false, reason: 'no such squad' };
      return { scope, notes: memory.notes(scope), today: memory.dayOf(Date.now(), tz), tz };
    }
    if (isProjectScope(scope)) {
      const p = projects.get(scope);
      if (!p) return { ok: false, reason: 'no such project' };
      return { scope: p.id, project: { id: p.id, key: p.key, name: p.name }, notes: memory.notes(p.id), today: memory.dayOf(Date.now(), tz), tz };
    }
    const bot = store.get(scope);
    if (!bot) return { ok: false, reason: 'no such bot' };
    return {
      scope: bot.id,
      notes: memory.notes(bot.id),
      today: memory.dayOf(Date.now(), tz),
      journal: memory.journal({ bot: bot.id, limit: 100 }).reverse(),
      topic: topics.peek(bot.id),
      topics: topics.history(bot.id).slice(0, 20),
      model: memoryModelOf(bot),
      settings: settings.get().memory,
      tz,
    };
  }

  /** A bot as the page sees it: channel tokens masked. */
  /** A bot as the page sees it: `apps` are the apps it is connected to, every key masked (the 0.22 list stays on the Host). */
  const publicBot = (bot) => {
    if (!bot) return bot;
    const tpl = templates();
    return { ...bot, apps: appsOf(bot).map((a) => maskApp(a, tpl)) };
  };
  /** Connect `bot` to the team's apps `ids` (those it is not connected to yet, as many as fit); the stored bot. */
  function connect(bot, ids) {
    const have = store.get(bot.id)?.connections ?? [];
    const add = ids.filter((id) => !have.some((c) => c.app === id)).map((app) => ({ app }));
    if (!add.length) return store.get(bot.id);
    return store.save({ id: bot.id, connections: [...have, ...add].slice(0, MAX_CONNECTIONS) });
  }
  /** Disconnect `bot` from the team's app `id`; the stored bot. */
  function disconnect(bot, id) {
    const have = store.get(bot.id)?.connections ?? [];
    if (!have.some((c) => c.app === id)) return store.get(bot.id);
    return store.save({ id: bot.id, connections: have.filter((c) => c.app !== id) });
  }
  /** Why an app cannot run yet (a key it needs is empty), or ''. */
  function appIssue(app, tpl, bot) {
    const entry = channelEntry(app, tpl);
    if (entry) return channelIssue(app, entry);
    try {
      mcpConfigFor(app, tpl, { bot: bot?.handle ?? 'bot' });
      return '';
    } catch (error) {
      return error?.message ?? String(error);
    }
  }
  /** The team's apps as the page sees them (Bots 0.23): keys masked, what each still needs, and the bots connected to it. */
  function teamAppsView() {
    const tpl = templates();
    const bots = store.list();
    return library.list().map((a) => ({ ...maskApp(a, tpl), issue: appIssue(a, tpl), usedBy: botsUsing(a.id, bots).map((b) => b.id) }));
  }

  /**
   * Tickets that need a person (not archived): an unanswered question, a failure, a stall (unless
   * someone else deals with that, or nobody needs to: `troubleCover`); and a ticket the user asked for
   * whose latest report (done, blocked, question) has no Session to go to, until the user answers it
   * or closes the ticket.
   */
  const ATTENTION = new Set(['question', 'failed', 'stalled']);
  const needsPerson = (t) => {
    if (troubleCover(t)) return false;
    if (ATTENTION.has(stageOf(t))) return true;
    if (t.requester?.kind === 'session') return false;
    const last = t.reports.at(-1);
    return Boolean(last && last.status !== 'progress' && t.ended?.by !== 'user' && !((t.lastHumanAt ?? 0) > last.at));
  };
  function state() {
    const tpl = templates();
    const today = todayByBot(ledger.calls(), tzMinutes());
    const live = tickets.list({ archived: false });
    const waiting = pendingAsks();
    const replies = store.mainReplies();
    const counts = new Map();
    for (const t of live) {
      const stage = stageOf(t);
      const c = counts.get(t.botId) ?? counts.set(t.botId, { working: 0, question: 0, stalled: 0, queued: 0 }).get(t.botId);
      if (stage in c) c[stage] += 1;
    }
    const bots = store.list().map((b) => {
      const appIssues = {};
      for (const app of appsOf(b)) {
        const issue = appIssue(app, tpl, b);
        if (issue) appIssues[app.id] = issue;
      }
      const skills = b.skills.map((s) => {
        if (s.source === 'dsh' && !s.description && dshSkillInfo.get(s.name)) return { ...s, description: dshSkillInfo.get(s.name) };
        if (!s.linked) return s;
        // A linked folder is shown as it is now, or flagged when it is gone.
        const live = readLinkedSkill(s.dir);
        return live ? { ...s, description: live.description || s.description, content: live.content } : { ...s, missing: true };
      });
      const topic = topics.peek(b.id);
      return {
        ...publicBot(b),
        // The letters of an initials avatar as the panel draws them (Bots 0.24: the phone has no pinyin collator).
        initials: (typeof b.avatar?.text === 'string' && b.avatar.text.trim()) || initialsOf(b.name),
        skills,
        status: botStatus(b),
        appIssues,
        channels: channels.view(b),
        topic: topic && topic.sessionId === b.sessionId ? { startedAt: topic.startedAt, lastActiveAt: topic.lastActiveAt, tasks: topic.tasks, context: topic.lastPrompt } : null,
        usageToday: today[b.id] ?? 0,
        memoryNotes: memory.notes(b.id).length,
        tickets: counts.get(b.id) ?? { working: 0, question: 0, stalled: 0, queued: 0 },
        // Questions its own conversation waits to have answered (`asks`); a task's count under `attention`.
        asking: waiting.filter((a) => a.botId === b.id && !a.ticketId).length,
        unread: discussions.mainUnread(b.id, replies.get(b.id) ?? []).length,
        ...liveOf(b),
      };
    });
    const sessionMap = {};
    for (const b of bots) if (b.sessionId) sessionMap[b.sessionId] = b.id;
    // Ticket Sessions carry their bot's badge in Harness too; `ticketMap` says which task each one is.
    const ticketMap = {};
    for (const t of live) {
      if (!t.sessionId || !store.get(t.botId)) continue;
      sessionMap[t.sessionId] = t.botId;
      ticketMap[t.sessionId] = t.id;
    }
    const s = settings.get();
    return {
      // The Host's clock, so the page can time what runs.
      at: nowMs(),
      bots,
      // The team's apps (Bots 0.23); each bot's `apps` are the ones it is connected to.
      apps: teamAppsView(),
      localArtifacts: canCreate(),
      openArtifacts: { enabled: s.openArtifacts, supported: supported() },
      primaryId: store.primary()?.id ?? null,
      // Set while the dispatcher's words are still the defaults (Bots 0.26.1): the panel asks for its own language.
      deskLangs: deskLangs(),
      sessionMap,
      ticketMap,
      messageCount: store.messageCount(),
      version: store.version(),
      // The Bots this process loaded (the panel asks for a restart when it is newer), and the last new topic.
      botsVersion: VERSION,
      // The Harness (host kernel) this process runs on: the panel puts it beside the Bots version (`''` when unread).
      hostVersion: HOST_VERSION,
      rotatedAt,
      limits: { skills: MAX_SKILLS, skillsOn: MAX_SKILLS_ON, connections: MAX_CONNECTIONS },
      teamNotes: memory.notes('team').length,
      dispatcher: s.dispatcher,
      // The dispatcher has a teammate to hand work to: it routes now.
      routerActive: routerActive(),
      // The person's requests (Bots 0.11): how many are in To do, under way or waiting for them, and how many cards the board holds.
      needs: needCounts(),
      routerNoticePending: s.routerNotice === 'pending',
      // Leads of teams hired before 0.11.1 that only pass messages on now: offered once for removal.
      oldLeads: s.leadNotice === 'dismissed' ? [] : oldLeads().map((b) => ({ id: b.id, name: b.name, handle: b.handle, team: b.team })),
      // Teams hired before their template had a lead of its own (0.16): offered once.
      leadOffers: leadOffers().map(leadOfferView),
      // The teams here (Bots 0.17): hired template teams and the person's own, with their own names.
      teams: teamsHere(),
      // A task whose conversation waits for an answer to its question needs you too (its row says `asking`).
      attention: live.filter((t) => needsPerson(t) || askingIn(t.sessionId)).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50).map(ticketRow),
      asks: waiting.sort((a, b) => a.at - b.at).map(askView),
      // What each running task Session does now, by task id (with its bot); a bot's home under `bots[].activity`.
      taskActivity: taskActivity(),
      // How the panel shows what bots say to each other ('line' | 'short' | 'full').
      display: s.display,
    };
  }
  /** A bot's live fields in state: what its home does now (`activity`), and a picture being drawn for it (`avatarPending`). */
  function liveOf(b) {
    const now = activity.get(b.sessionId);
    return { ...(now ? { activity: now } : {}), ...(drawings.has(b.id) ? { avatarPending: true } : {}) };
  }
  /** Task id → what its running Session does now, with the task's bot and title. */
  function taskActivity() {
    const out = {};
    for (const sid of activity.sessions()) {
      const t = ticketOf(sid);
      const now = t && !t.ended ? activity.get(sid) : undefined;
      if (now) out[t.id] = { ...now, botId: t.botId, title: t.title };
    }
    return out;
  }
  /**
   * GET /activity: only what moves while bots work, for the panel to poll often while something
   * runs: each bot's status and live fields, and the running tasks' activity.
   */
  function activityView() {
    const bots = {};
    for (const b of store.list()) bots[b.id] = { status: botStatus(b), ...liveOf(b) };
    return { ok: true, at: nowMs(), bots, taskActivity: taskActivity(), answering: answeringThreads() };
  }
  /**
   * GET /activity/steps: on-demand observable steps of the current running turn for one bot's home,
   * one open task, or one active panel thread. Validates target and session ownership; arbitrary
   * non-Bots sessions cannot be queried, and ended or idle targets return `{active: false, items: []}`.
   */
  function activityStepsView(url) {
    const q = url?.searchParams;
    const botId = (q?.get('bot') ?? '').trim();
    const ticketId = (q?.get('ticket') ?? '').trim();
    const topicId = (q?.get('topic') ?? '').trim();
    const sessionParam = (q?.get('session') ?? '').trim();
    if (!botId && !ticketId && !topicId) return { ok: false, reason: 'specify a bot, task or thread' };
    if (ticketId && topicId) return { ok: false, reason: 'specify either a task or a thread' };
    let sessionId = '';
    if (ticketId) {
      const t = tickets.get(ticketId);
      if (!t) return { ok: false, reason: 'no such task' };
      if (botId) {
        const b = store.get(botId);
        if (!b) return { ok: false, reason: 'no such bot' };
        if (t.botId !== b.id) return { ok: false, reason: 'that task does not belong to this bot' };
      }
      if (!store.get(t.botId)) return { ok: false, reason: 'no such bot' };
      if (t.ended || t.archivedAt || !t.sessionId) {
        if (sessionParam && sessionParam !== (t.sessionId ?? '')) return { ok: false, reason: 'that session does not belong to this task' };
        return { ok: true, at: nowMs(), active: false, items: [] };
      }
      const owner = ticketOf(t.sessionId);
      if (!owner || owner.id !== t.id) return { ok: false, reason: 'that session does not belong to this task' };
      sessionId = t.sessionId;
    } else if (topicId) {
      let bot = null;
      if (botId) {
        bot = store.get(botId);
        if (!bot) return { ok: false, reason: 'no such bot' };
      }
      const m = store.message(topicId);
      const matches = discussions.list().filter((x) => x.rootId === topicId);
      if (!bot && matches.length > 1) return { ok: false, reason: 'specify a bot for this thread' };
      const d = bot ? matches.find((x) => x.botId === bot.id) : matches[0];
      if (!d && !m) return { ok: false, reason: 'no such thread' };
      if (bot) {
        if (!d && matches.length > 0) return { ok: false, reason: 'that thread does not belong to this bot' };
        if (!d && m && !inChat(m, bot.id)) return { ok: false, reason: 'that thread does not belong to this bot' };
      } else if (d && !store.get(d.botId)) {
        return { ok: false, reason: 'no such bot' };
      }
      if (!d || d.archivedAt || !d.sessionId) {
        if (sessionParam && sessionParam !== (d?.sessionId ?? '')) return { ok: false, reason: 'that session does not belong to this thread' };
        return { ok: true, at: nowMs(), active: false, items: [] };
      }
      const owner = discussions.bySession(d.sessionId);
      if (!owner || owner.key !== d.key || (bot && owner.botId !== bot.id)) return { ok: false, reason: 'that session does not belong to this thread' };
      sessionId = d.sessionId;
    } else {
      const b = store.get(botId);
      if (!b) return { ok: false, reason: 'no such bot' };
      if (!b.sessionId) {
        if (sessionParam) return { ok: false, reason: 'that session does not belong to this bot' };
        return { ok: true, at: nowMs(), active: false, items: [] };
      }
      const owner = store.bySession(b.sessionId);
      if (!owner || owner.id !== b.id) return { ok: false, reason: 'that session does not belong to this bot' };
      sessionId = b.sessionId;
    }
    if (sessionParam && sessionParam !== sessionId) return { ok: false, reason: 'that session does not belong to this target' };
    const trace = activity.trace(sessionId);
    if (!trace) return { ok: true, at: nowMs(), active: false, items: [] };
    const { items, truncated, dropped, ...current } = trace;
    return {
      ok: true,
      at: nowMs(),
      active: true,
      activity: current,
      items,
      ...(truncated ? { truncated: true, dropped } : {}),
    };
  }
  /** The panel threads a bot is answering in now, by bot: `{botId: [rootId, …]}` (the phone's chat follows them, Bots 0.24). */
  function answeringThreads() {
    const out = {};
    for (const d of discussions.list({ archived: false })) {
      if (d.rootId && agents()?.get?.(d.sessionId)?.status === 'running') (out[d.botId] ??= []).push(d.rootId);
    }
    return out;
  }

  let imagesInstalling = false;
  let axlineInstalling = false;
  // --- skills from elsewhere -------------------------------------------------------
  const skillDir = join(dir, 'skills');
  /** Import one skill (local folder, GitHub folder or URL) as a bot skill object, files kept under the cache. */
  async function importSkill(spec) {
    const signal = AbortSignal.timeout(120_000);
    const id = `skill-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    if (typeof spec.local === 'string' && spec.local.trim() !== '') {
      const linked = linkLocalSkill(spec.local);
      // A folder of Magpie's skill library says so (Bots 0.17.2), however it was picked.
      return { id, source: 'import', enabled: true, ...linked, ...(inMagpieLibrary(linked.dir, magpieAt) ? { from: 'magpie' } : {}) };
    }
    const gh = spec.repo ? { ...parseGithub(spec.repo), ...(spec.path !== undefined ? { path: spec.path } : {}), ...(spec.ref ? { ref: spec.ref } : {}) } : parseGithub(spec.url ?? '');
    if (gh) {
      const got = await importGithubSkill(gh, skillDir, id, { signal });
      return { id, source: 'import', enabled: true, ...got };
    }
    if (/^https?:\/\//.test(String(spec.url ?? ''))) return { id, source: 'import', enabled: true, ...(await importUrlSkill(spec.url, { signal })) };
    throw new Error('give a local folder, a GitHub repository or folder (owner/repo/path) or a SKILL.md URL');
  }
  /** Remove copied skill folders nothing points at any more (only ever inside the bots cache). */
  function dropSkillDirs(skills) {
    const used = new Set(store.list().flatMap((b) => b.skills.map((s) => s.dir).filter(Boolean)));
    for (const s of skills) {
      if (typeof s.dir === 'string' && s.dir.startsWith(skillDir + sep) && !used.has(s.dir)) rmSync(s.dir, { recursive: true, force: true });
    }
  }
  /** Folders on this machine where other agents keep skills, as one-click starting points; Magpie's library first. */
  function localSkillPlaces() {
    const home = homedir();
    const magpie = magpieLibraryDir(magpieAt);
    const others = [join(home, '.claude', 'skills'), join(home, '.codex', 'skills'), join(home, '.agents', 'skills')]
      .filter((p) => {
        try {
          return statSync(p).isDirectory();
        } catch {
          return false;
        }
      })
      .map((p) => ({ path: p, label: `~${p.slice(home.length)}` }));
    return [...(magpie ? [{ path: magpie, label: 'Magpie', magpie: true }] : []), ...others];
  }

  // --- teams -------------------------------------------------------------------------
  /**
   * Teams hired from the 0.3–0.11.0 templates, brought to the current ones (lib/team-migration.mjs):
   * personas and bios still as hired, the dispatcher's lead skills and apps, and the team routine,
   * which moves to the dispatcher. At every start; nothing left to do after the first. Runs one at
   * a time, so two calls never move a task twice.
   */
  let migrating = Promise.resolve();
  function migrateTeams() {
    const run = migrating.then(migrateTeamsNow, migrateTeamsNow);
    migrating = run.catch(() => {});
    return run;
  }
  async function migrateTeamsNow() {
    const desk = store.primary() ?? null;
    let entries = [];
    let scheduled = true;
    try {
      entries = await schedulesOf(null);
    } catch {
      scheduled = false; // No schedule service: the bots still change, their tasks wait for a start that has one.
    }
    // The plans read a bot's apps as 0.22 kept them; an app they switch off is disconnected (Bots 0.23).
    const withApps = (b) => ({ ...b, apps: appsOf(b) });
    const asConnections = ({ apps, ...patch }) => (apps ? { ...patch, connections: apps.filter((a) => a.enabled !== false).map((a) => ({ app: a.id })) } : patch);
    const plan = planTeamMigration({ bots: store.list().map(withApps), entries, deskId: desk?.id ?? null, deskText: (lang) => deskBot(lang === 'zh') });
    for (const { id, patch } of plan.bots) store.save({ id, ...asConnections(patch) });
    if (scheduled) {
      for (const { id, prompt } of plan.edits) await scheduleSave(null, { id, prompt });
      for (const m of plan.moves) {
        // Made on the dispatcher first: a failure leaves the task where it was, not gone.
        await scheduleSave(store.get(desk.id), { title: m.title, prompt: m.prompt, timing: m.timing });
        await schedule().edit({ id: m.id, action: 'delete' });
      }
      for (const id of plan.drops) await schedule().edit({ id, action: 'delete' });
    }
    const done = plan.bots.length + (scheduled ? plan.edits.length + plan.moves.length + plan.drops.length : 0);
    if (done) ctx.logger?.info?.(`bots: brought ${plan.bots.length} team bot(s) and ${done - plan.bots.length} scheduled task(s) to the 0.11.1 templates`);
    // Teams hired with 0.11.1–0.14 (Bots 0.15): the lead their template names, once, and the texts 0.15 changed.
    if (scheduled && done > plan.bots.length) {
      try {
        entries = await schedulesOf(null);
      } catch {
        // As read before.
      }
    }
    const giveLeads = settings.get().teamLeads !== 'given';
    const leads = planLeadMigration({ bots: store.list().map(withApps), entries, deskId: desk?.id ?? null, giveLeads });
    for (const { id, patch } of leads.bots) store.save({ id, ...asConnections(patch) });
    if (scheduled) for (const { id, prompt } of leads.edits) await scheduleSave(null, { id, prompt });
    if (giveLeads) settings.save({ teamLeads: 'given' });
    if (leads.bots.length || leads.edits.length) ctx.logger?.info?.(`bots: brought ${leads.bots.length} team bot(s) and ${scheduled ? leads.edits.length : 0} scheduled task(s) to the 0.15 templates`);
    return { ...plan, leads };
  }

  // --- teams here (Bots 0.17): hired template teams, and teams of the person's own ----------------
  const teamMetas = () => settings.get().teams ?? {};
  const templateOf = (id) => TEAMS.find((t) => t.id === id);
  // Custom team ids can be reused after deletion. Old work cannot feed a newly created team's memory.
  function squadCreatedAt(id) {
    if (templateOf(id)) return 0;
    const meta = teamMetas()[id];
    return meta?.custom ? meta.at ?? 0 : Infinity;
  }
  /**
   * The teams here: a template team one of whose bots, not the dispatcher, belongs to it (hired), then the
   * teams the person made (with or without bots yet), each with the person's own name, description and
   * colour over the template's (`ownTeamView`).
   */
  function teamsHere() {
    const metas = teamMetas();
    const bots = store.list();
    const members = (id) => bots.filter((b) => b.team === id && b.role !== 'primary');
    const out = [];
    for (const t of TEAMS) {
      const m = members(t.id);
      if (m.length) out.push(ownTeamView(t.id, t, metas[t.id], m));
    }
    for (const [id, meta] of Object.entries(metas)) if (meta.custom && !templateOf(id)) out.push(ownTeamView(id, null, meta, members(id)));
    return out;
  }
  /** Team id → its name as the bots read it: the person's own, else the template's English one. */
  function teamNamesNow() {
    const out = Object.fromEntries(TEAMS.map((t) => [t.id, t.name.en]));
    for (const [id, meta] of Object.entries(teamMetas())) if (meta.name && (meta.custom || templateOf(id))) out[id] = meta.name;
    return out;
  }
  /** The names the roster in a bot's prompt groups bots under, with the description the person wrote for a team, if any. */
  function teamNamesForPrompt() {
    const out = teamNamesNow();
    for (const [id, meta] of Object.entries(teamMetas())) if (meta.tagline && out[id]) out[id] = `${out[id]} (${meta.tagline.replace(/\s+/g, ' ')})`;
    return out;
  }
  /**
   * The team a bot is put in (Bots 0.16), from its id or its name in either language (any case): '' for none.
   * Only a team here (hired, or made by the person: 0.17), and never for the dispatcher, which hands out the work of all of them.
   */
  function teamArg(value, { primary = false } = {}) {
    const v = String(value ?? '').trim().toLowerCase();
    if (!v || v === 'none') return '';
    if (primary) throw new Error('the dispatcher belongs to no team: it hands out the work of all of them');
    const here = teamsHere();
    const names = (t) => [t.name.en, t.name.zh, templateOf(t.id)?.name.en, templateOf(t.id)?.name.zh].filter(Boolean).map((n) => String(n).toLowerCase());
    const team = here.find((t) => t.id === v) ?? here.find((t) => names(t).includes(v));
    if (!team) throw new Error(`no team "${value}" is hired or made here${here.length ? `; the teams are ${here.map((t) => `${t.id} (${t.name.en})`).join(', ')}` : ''}. A new team is made in the panel (Bots → Teams)`);
    return team.id;
  }
  /** One team here by id, or an error naming it. */
  function teamHere(id) {
    const team = teamsHere().find((t) => t.id === String(id ?? ''));
    if (!team) throw new Error(`no team "${id}" here`);
    return team;
  }
  /** The bots `list` names (ids or @handles), for a team: the dispatcher belongs to none. */
  function teamMembersArg(list) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) throw new Error('`members` is a list of bot ids or handles');
    return [...new Set(list.map((x) => resolve(String(x)).id))].map((id) => {
      const b = store.get(id);
      if (b.role === 'primary') throw new Error('the dispatcher belongs to no team: it hands out the work of all of them');
      return b;
    });
  }
  /** Settings' own words for team `id`, merged with `fields` (an empty string drops one); null drops them all. */
  function saveTeamMeta(id, fields) {
    const metas = { ...teamMetas() };
    if (fields === null) delete metas[id];
    else {
      const next = { ...(metas[id] ?? {}) };
      for (const k of ['name', 'tagline', 'color']) {
        if (fields[k] === undefined) continue;
        const v = String(fields[k] ?? '').trim();
        if (v) next[k] = v;
        else delete next[k];
      }
      if (fields.custom) next.custom = true;
      next.at ??= nowMs();
      const meta = normalizeTeamMeta(next);
      if (meta) metas[id] = meta;
      else delete metas[id];
    }
    // The bots read the roster with its team names as their next step's prompt is assembled.
    settings.save({ teams: metas });
  }
  /** What a team route gets of a name, description (`tagline`, or `description`) and colour: strings, checked. */
  function teamFields(body, { custom }) {
    const out = {};
    for (const k of ['name', 'tagline', 'color']) if (body?.[k] !== undefined && body[k] !== null) out[k] = String(body[k]).trim();
    if (body?.description !== undefined && body.description !== null && out.tagline === undefined) out.tagline = String(body.description).trim();
    if (out.color && !/^#[0-9a-f]{6}$/i.test(out.color)) throw new Error('`color` is a CSS hex colour like #3b82f6');
    if (custom && out.name !== undefined && !out.name) throw new Error('a team of your own needs a name');
    return out;
  }
  /** Whether another team here than `id` is called `name` (either language, any case). */
  const nameTaken = (name, id = '') => {
    const lower = String(name).toLowerCase();
    return teamsHere().some((t) => t.id !== id && [t.name.en, t.name.zh].some((n) => String(n).toLowerCase() === lower));
  };
  /**
   * A team of the person's own (Bots 0.17): a name, a description, a colour, and the bots it starts with
   * (`members`; `lead`, one of them, leads it). Bots already in a team move to it.
   */
  function createTeam(body) {
    const fields = teamFields(body, { custom: true });
    if (!fields.name) throw new Error('a team of your own needs a name');
    const metas = teamMetas();
    if (Object.values(metas).filter((m) => m.custom).length >= MAX_TEAMS) throw new Error(`at most ${MAX_TEAMS} teams`);
    if (nameTaken(fields.name)) throw new Error(`a team here is called "${fields.name}" already`);
    const members = teamMembersArg(body?.members);
    const leadId = body?.lead ? resolve(String(body.lead)).id : '';
    if (leadId && !members.some((b) => b.id === leadId)) throw new Error('`lead` must be one of `members`');
    const id = teamIdFor(fields.name, new Set([...TEAMS.map((t) => t.id), ...Object.keys(metas), ...store.list().map((b) => b.team).filter(Boolean)]));
    saveTeamMeta(id, { ...fields, custom: true });
    for (const b of members) store.save({ id: b.id, team: id, ...(b.id === leadId ? { lead: true } : {}) });
    return teamHere(id);
  }
  /** A team's name, description or colour (Bots 0.17); for a hired template team an empty value goes back to the template's. */
  function updateTeam(body) {
    const team = teamHere(body?.id);
    const fields = teamFields(body, { custom: Boolean(team.custom) });
    if (fields.name && nameTaken(fields.name, team.id)) throw new Error(`a team here is called "${fields.name}" already`);
    saveTeamMeta(team.id, fields);
    return teamHere(team.id);
  }
  /**
   * A team of the person's own goes (Bots 0.17): its bots stay, in no team (its lead no longer leads).
   * A hired template team is not deleted: its bots leave it one by one, and `teams/update` with empty
   * values gives it back the template's name. Returns the ids of the bots that were in it.
   */
  function deleteTeam(body) {
    const id = String(body?.id ?? '');
    if (templateOf(id)) throw new Error("a hired team is not deleted: move its bots out of it, or give it back the template's name");
    if (!teamMetas()[id]?.custom) throw new Error(`no team "${id}" here`);
    const unteamed = store.list().filter((b) => b.team === id);
    for (const b of unteamed) store.save({ id: b.id, team: '' });
    saveTeamMeta(id, null);
    memory.dropSquad(id);
    for (const [sid, cached] of memoText) if (cached.squad === id) memoText.delete(sid);
    return unteamed.map((b) => b.id);
  }

  /** The bot that leads `bot`'s team (Bots 0.15; itself when it leads), or null for a team without one (its lead removed) or a bot of no team. */
  const leadOf = (bot) => (bot?.team ? store.list().find((b) => b.team === bot.team && b.lead && b.role !== 'primary') ?? null : null);

  /** Bots hired as a team's lead before 0.11.1 that are not the dispatcher: they only pass messages on. */
  const oldLeads = () => store.list().filter((b) => b.role !== 'primary' && b.team && OLD_LEADS[b.team] === b.handle);
  async function teamsView() {
    const names = new Set((await dshSkills()).map((x) => x.name));
    const appIds = new Set(templates().map((t) => t.id));
    const added = new Set(library.list().map((a) => a.template));
    return TEAMS.map((t) => teamView(t, { dshSkillNames: names, appIds, added }));
  }

  /**
   * Hire a team: create its bots (handles made unique), attach the Harness skills it has,
   * import the GitHub skills it names, add its apps (left for the user to fill keys), and
   * schedule its tasks. Its work goes through the one dispatcher (0.11.1), made first when there
   * is none, which gets the team's `desk` tasks (one it already has by that title is not added
   * twice); the bot its template names leads it (0.15). Returns what was made and what was skipped.
   * `only` (keys): just those members, and no desk tasks (a lead joining a team hired before, 0.16).
   */
  async function hireTeam(teamId, lang, { only } = {}) {
    const team = TEAMS.find((t) => t.id === teamId);
    if (!team) throw new Error(`no team "${teamId}"`);
    const zh = lang === 'zh';
    const pick = (v) => (zh ? v.zh : v.en);
    // Before any member: on an empty roster the first bot saved would become the dispatcher.
    const hadDesk = store.primary();
    const desk = hadDesk ?? store.save(deskBot(zh), { createdBy: 'user' });
    const have = new Map((await dshSkills()).map((x) => [x.name, x.description]));
    const tpl = templates();
    const created = [];
    const skipped = [];
    const imports = new Map();
    for (const b of team.bots.filter((x) => !only || only.includes(x.key))) {
      const skills = [];
      for (const n of b.dshSkills ?? []) {
        if (have.has(n)) skills.push({ name: n, source: 'dsh', description: have.get(n) ?? '', enabled: true });
        else skipped.push({ bot: b.handle, kind: 'skill', name: n });
      }
      for (const spec of b.importSkills ?? []) {
        const key = `${spec.repo}/${spec.path}`;
        try {
          if (!imports.has(key)) imports.set(key, importSkill(spec));
          const got = await imports.get(key);
          skills.push({ ...got, id: undefined });
        } catch (error) {
          skipped.push({ bot: b.handle, kind: 'skill', name: spec.path.split('/').pop(), reason: error?.message ?? String(error) });
        }
      }
      // Its apps (Bots 0.23): the team's app of that kind, or a new one for the user to fill in once.
      const appIds = [];
      for (const id of b.apps ?? []) {
        const t = tpl.find((x) => x.id === id);
        if (!t) {
          skipped.push({ bot: b.handle, kind: 'app', name: id });
          continue;
        }
        // A chat channel is one bot's identity in the chat: never shared, always a new one.
        const have = t.kind === 'channel' ? undefined : library.list().find((a) => a.template === t.id);
        appIds.push((have ?? library.save({ template: t.id, name: pick(t.name), serverName: t.serverName, values: {} })).id);
      }
      const connectAlso = (list) => [...(list ?? []), ...appIds.filter((id) => !(list ?? []).some((c) => c.app === id)).map((app) => ({ app }))];
      const deny = [];
      // Team bots never need to reconfigure Harness itself; plugin management starts off.
      for (const off of [...new Set([...(b.off ?? []), 'plugins'])]) for (const t of ABILITIES.find((a) => a.id === off)?.tools ?? []) deny.push(t);
      // Hiring a team again updates its members; a bot of yours with the same handle is left alone.
      const existing = store.list().find((x) => x.handle === b.handle && x.team === team.id);
      const bot = store.save(
        {
          ...(existing ? { id: existing.id, skills: [...existing.skills.filter((x) => !skills.some((y) => y.name === x.name)), ...skills], connections: connectAlso(existing.connections) } : {}),
          name: pick(b.name),
          handle: existing ? b.handle : store.find(b.handle) ? '' : b.handle,
          bio: pick(b.bio),
          persona: pick(b.persona),
          // Same letters in both languages: from the English name ("Atlas" → AT), not "Atlas 幕僚长".
          avatar: { kind: 'initials', text: initialsOf(b.name.en), color: b.color },
          role: existing?.role === 'primary' ? 'primary' : 'bot',
          ...(existing ? {} : { skills, connections: connectAlso([]) }),
          tools: { deny },
          team: team.id,
          // The bot its template names leads it (Bots 0.15; every template names one since 0.16).
          ...(team.lead === b.key && existing?.role !== 'primary' ? { lead: true } : {}),
        },
        { createdBy: 'user' },
      );
      created.push({ bot, spec: b });
    }
    // Scheduled tasks need each bot's conversation; create them after all bots exist.
    const deskTitles = new Set();
    if (hadDesk && team.desk?.length) {
      try {
        for (const e of await schedulesOf(desk)) deskTitles.add(e.title);
      } catch {
        // No schedule service: saving says so below.
      }
    }
    // A member hired again keeps its routines: one it has by that title is not added twice (0.16: the lead has some).
    const titlesOf = async (bot) => {
      try {
        return new Set((await schedulesOf(store.get(bot.id) ?? bot)).map((e) => e.title));
      } catch {
        return new Set();
      }
    };
    const memberJobs = [];
    for (const { bot, spec } of created) {
      const has = spec.tasks?.length ? await titlesOf(bot) : new Set();
      for (const task of spec.tasks ?? []) if (!has.has(pick(task.title))) memberJobs.push({ bot, task });
    }
    const jobs = [...memberJobs, ...(only ? [] : team.desk ?? []).filter((task) => !deskTitles.has(pick(task.title))).map((task) => ({ bot: desk, task }))];
    for (const { bot, task } of jobs) {
      try {
        await scheduleSave(store.get(bot.id) ?? bot, { title: pick(task.title), prompt: pick(task.prompt), timing: teamTiming(task.when, zone) });
      } catch (error) {
        skipped.push({ bot: bot.handle, kind: 'schedule', name: pick(task.title), reason: error?.message ?? String(error) });
      }
    }
    // The routines the lead runs now (0.16) leave the dispatcher: its copies still as hired, and only those whose
    // twin the lead has, so a routine that could not be made on the lead stays where it was.
    let moved = 0;
    const lead = created.find((c) => c.spec.key === team.lead && c.spec.tasks?.length);
    if (hadDesk && lead) {
      try {
        const has = await titlesOf(lead.bot);
        const entries = (await schedulesOf(store.get(desk.id) ?? desk)).filter((e) => has.has(e.title));
        for (const id of deskTasksOfLead(team.id, entries)) {
          await schedule().edit({ id, action: 'delete' });
          moved += 1;
        }
      } catch (error) {
        skipped.push({ bot: desk.handle, kind: 'schedule', name: 'routines', reason: error?.message ?? String(error) });
      }
    }
    const bots = [...(hadDesk ? [] : [desk]), ...created.map((c) => c.bot)].map((b) => store.get(b.id));
    return { team: team.id, bots, dispatcherId: desk.id, kickoff: pick(team.kickoff), skipped, moved };
  }

  /**
   * Teams hired before their template had a lead of its own (0.16, `ADDED_LEADS`): the team is hired,
   * none of its bots leads it, its lead's handle is not among them, and the offer was not turned down.
   */
  const leadOffers = () => {
    const turnedDown = settings.get().leadOffers ?? {};
    return TEAMS.filter((team) => {
      if (!ADDED_LEADS.includes(team.id) || turnedDown[team.id] === 'dismissed') return false;
      const members = store.list().filter((b) => b.team === team.id && b.role !== 'primary');
      const handle = team.bots.find((b) => b.key === team.lead)?.handle;
      return members.length > 0 && !members.some((b) => b.lead || b.handle === handle);
    });
  };
  const leadOfferView = (team) => {
    const lead = team.bots.find((b) => b.key === team.lead);
    return { team: team.id, name: team.name, lead: { key: lead.key, handle: lead.handle, name: lead.name, bio: lead.bio, color: lead.color, tasks: (lead.tasks ?? []).map((t) => t.title) } };
  };

  /**
   * The lead a team's template gained after it was hired (0.16) joins it: hired as in `hireTeam`, with its
   * scheduled tasks, and the dispatcher's copies of those (still as hired) go.
   */
  async function addLead(teamId, lang) {
    const team = leadOffers().find((t) => t.id === teamId);
    if (!team) throw new Error('this team has its lead already, or was not hired');
    // `hireTeam` moves the routines over: the dispatcher's copies go once the lead has its own.
    return hireTeam(team.id, lang, { only: [team.lead] });
  }

  /**
   * Bring a package's notes and journal into `botId`. A note whose id or text is
   * already there is skipped, never overwritten; its original text and until
   * are kept for the ones that are new.
   */
  function importMemory(botId, pkg, { replace = false } = {}) {
    if (replace) for (const n of memory.notes(botId)) memory.remove(botId, n.id);
    let notes = 0;
    for (const n of pkg.notes) {
      if (memory.notes(botId).some((x) => x.id === n.id || x.text === n.text)) continue;
      try {
        memory.put(botId, { text: n.text, kind: n.kind, pinned: n.pinned, source: n.source ?? 'user', ...(n.until ? { until: n.until } : {}) });
        notes += 1;
      } catch {
        // A note that fails its own checks is skipped; the rest still come in.
      }
    }
    let journal = 0;
    // addJournal clamps both fields (title 200, summary 400): use the same shape for the duplicate check.
    const signature = (j) => `${String(j.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)}\n${String(j.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 400)}`;
    const rows = memory.journal({ bot: botId, limit: 20_000 });
    const ids = new Set(rows.map((j) => j.id));
    const signs = new Set(rows.map(signature));
    for (const j of pkg.journal) {
      const sign = signature(j);
      if (ids.has(j.id) || signs.has(sign)) continue;
      try {
        memory.addJournal({ bot: botId, title: j.title, summary: j.summary, at: j.at });
        signs.add(sign);
        journal += 1;
      } catch {
        // A torn line never spoils the import.
      }
    }
    return { notes, journal };
  }

  /**
   * Which kinds of data an import brings in (issue #149). The panel says so kind by kind; an older
   * call (no `data`) keeps the old rule: the board comes in unless it says `board: false`.
   * @param {object} body
   * @returns {{projects: boolean, needs: boolean, tickets: boolean, connectors: boolean, memory: boolean}}
   */
  function importKinds(body) {
    const data = body?.data;
    const board = body?.board !== false;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { projects: board, needs: board, tickets: board, connectors: false, memory: false };
    }
    return {
      projects: board && data.projects === true,
      needs: board && data.needs === true,
      tickets: board && data.tickets === true,
      connectors: data.connectors === true,
      memory: data.memory === true,
    };
  }

  /**
   * The shared data of issue #149: the team's notes, the notes of the bot's own squad, and the
   * notes of the projects that came along. A note that is here already is left alone (or taken
   * over, or filled in, as the person chose), and the answer says how many of each came in.
   * @param {object} pkg
   * @param {{memory: boolean, projects: boolean}} kinds
   * @param {string} conflict
   * @param {object} bot
   */
  function importShared(pkg, kinds, conflict, bot) {
    const counts = (r) => ({ added: r.added, skipped: r.skipped, merged: r.merged, conflicts: r.conflicts });
    const out = { team: null, squads: {}, projects: {} };
    // Nothing of the shared data was asked for: it is not even looked at.
    if (!kinds.memory && !kinds.projects) return null;
    if (kinds.memory && pkg.teamNotes?.length) {
      out.team = counts(applyNotes({ memory, scope: 'team', rows: pkg.teamNotes, conflict }));
    }
    if (kinds.memory) {
      // The notes of the bot's own squad: the team it is in here.
      const squad = String(bot?.team ?? '');
      const rows = squad ? pkg.squadNotes?.[squad] : null;
      if (rows?.length) out.squads[squad] = counts(applyNotes({ memory, scope: squadScope(squad), rows, conflict }));
    }
    if (kinds.projects) {
      // What a project knows travels with the project itself.
      for (const [projectId, rows] of Object.entries(pkg.projectNotes ?? {})) {
        if (!/^pj[a-z0-9]{8}$/.test(projectId)) continue;
        if (!projects.get(projectId)) continue;
        out.projects[projectId] = counts(applyNotes({ memory, scope: projectId, rows, conflict }));
      }
    }
    // Nothing of the shared data was asked for, or the package carried none: it is not reported.
    if (!out.team && !Object.keys(out.squads).length && !Object.keys(out.projects).length) return null;
    return out;
  }

  /**
   * Bring a package's projects, cards and tasks in, beside the bot they came with (issue #143).
   * The three files are backed up first, so an unwanted import is one copy away from undone; a row
   * whose id is already here is skipped and named, never overwritten.
   */
  function importBoard(pkg, botId, body = {}, kinds = null, conflict = 'skip') {
    const wanted = {
      projects: kinds ? kinds.projects : true,
      needs: kinds ? kinds.needs : true,
      tickets: kinds ? kinds.tickets : true,
    };
    const backups = [];
    for (const [name, on] of [['projects.json', wanted.projects], ['needs.json', wanted.needs], ['tickets.json', wanted.tickets]]) {
      if (!on) continue;
      const file = join(dir, name);
      if (!existsSync(file)) continue;
      const to = `${file}.bak-import-${Date.now()}`;
      try {
        copyFileSync(file, to);
        backups.push(basename(to));
      } catch (error) {
        return { ok: false, reason: `could not back up ${name}: ${error?.message ?? error}` };
      }
    }
    // Only the kinds the person asked for: a kind left out is not written at all.
    const part = {
      sourceBotId: pkg.sourceBotId,
      ...(wanted.projects ? { projects: pkg.projects } : {}),
      ...(wanted.needs ? { needs: pkg.needs } : {}),
      ...(wanted.tickets ? { tickets: pkg.tickets } : {}),
    };
    let result;
    try {
      result = applyBoard({ pkg: part, botId, sourceBotId: pkg.sourceBotId ?? String(body?.sourceBotId ?? ''), projects, needs, tickets, botExists: (id) => Boolean(store.get(id)), conflict });
    } catch (error) {
      return { ok: false, reason: `the board data did not come in: ${error?.message ?? error}`, ...(backups.length ? { backups } : {}) };
    }
    // A card's status comes from its tasks: refresh each one that came in so the board shows it.
    for (const id of result.addedNeeds ?? []) {
      const card = needs.get(id);
      if (card && card.botId === botId) refreshNeed(card);
    }
    delete result.addedNeeds;
    // Deliberately no `scheduleWaiting()`: a card brought over waits for nothing here, so it must
    // not start its work by itself on the importing machine (its tasks come in stopped anyway).
    const { partial, error, ...done } = result;
    if (partial) {
      // Some rows landed before the write failed: say what did come in, not that nothing did.
      return { ok: false, partial: true, reason: `the board data came in only in part (${error ?? 'a write failed'}): ${done.projects.added} project(s), ${done.needs.added} card(s), ${done.tickets.added} task(s) are here`, ...done, ...(backups.length ? { backups } : {}) };
    }
    return { ...done, ...(backups.length ? { backups } : {}) };
  }

  /**
   * The last scan of an old install, by data directory: `imports/legacy` reuses it instead of reading
   * the whole old sessions tree again for every bot. Bounded in both directions, so a long session does
   * not keep every old roster in memory and a scan the person made long ago is read again rather than
   * imported from a stale list.
   */
  const legacyScans = new Map();
  const SCAN_FRESH_MS = 5 * 60_000;
  function rememberScan(scan) {
    legacyScans.set(scan.dataDir, { scan, at: nowMs() });
    while (legacyScans.size > 3) legacyScans.delete(legacyScans.keys().next().value);
    return scan;
  }
  function scanOf(path) {
    const dir = resolveLegacyDir(path).dataDir;
    const kept = legacyScans.get(dir);
    if (kept && nowMs() - kept.at < SCAN_FRESH_MS) return kept.scan;
    return rememberScan(scanLegacyData(path));
  }
  /**
   * One bot of an old install, brought in: its roster row and memory through the export/import core, and
   * its Harness session logs copied under this install's session root so the conversation opens here.
   * Nothing is written until the whole set is validated: a bad bot refuses the run, not half of it.
   */
  function importLegacyBots(body) {
    const path = String(body?.path ?? '');
    let scan;
    try {
      scan = scanOf(path);
    } catch (error) {
      return { ok: false, reason: error?.message ?? String(error) };
    }
    const wanted = (Array.isArray(body?.bots) ? body.bots : []).map(String).filter(Boolean).slice(0, 200);
    if (!wanted.length) return { ok: false, reason: 'choose at least one bot to import' };
    const strategy = ['merge', 'overwrite', 'copy'].includes(body?.strategy) ? body.strategy : '';
    const withSessions = body?.sessions !== false;
    // What comes along (issue #149): everything the old folder kept of the bot's working
    // environment is on by default, and each kind can be turned off.
    const withNotes = body?.notes !== false;
    const withJournal = body?.journal !== false;
    const withBoard = body?.board !== false;
    const withConnectors = body?.connectors !== false;
    const withMemory = body?.memory !== false;
    const boardKinds = { projects: withBoard && body?.projects !== false, needs: withBoard && body?.needs !== false, tickets: withBoard && body?.tickets !== false };

    // Validate every bot before the first write: a package the core refuses must not leave half an import.
    // A DS Bot has no handle, so one is made from its name here; whether that clashes with this install
    // is the collision check below, which asks the person instead of numbering it away.
    const prepared = [];
    for (const id of wanted) {
      try {
        const raw = legacyPackage(scan, id, { notes: withNotes, journal: withJournal, board: withBoard, connectors: withConnectors, memory: withMemory });
        const options = {
          ...(raw.projects ? { projects: raw.projects } : {}),
          ...(raw.needs ? { needs: raw.needs } : {}),
          ...(raw.tickets ? { tickets: raw.tickets } : {}),
          ...(raw.connectors ? { connectors: raw.connectors } : {}),
          ...(raw.teamNotes ? { teamNotes: raw.teamNotes } : {}),
          ...(raw.squadNotes ? { squadNotes: raw.squadNotes } : {}),
          ...(raw.projectNotes ? { projectNotes: raw.projectNotes } : {}),
          ...(raw.teamMeta ? { teamMeta: raw.teamMeta } : {}),
        };
        prepared.push({ id, pkg: parseImportPackage(buildExportPackage(raw.bot, raw.notes, raw.journal, options)) });
      } catch (error) {
        return { ok: false, reason: `@${(scan.bots.find((b) => b.id === id) ?? {}).handle || id}: ${error?.message ?? error}` };
      }
    }
    // Two DS Bots whose names slug alike must not land on one handle inside the same run either.
    const chosen = new Set();
    for (const p of prepared) {
      const handle = p.pkg.bot.handle;
      if (!chosen.has(handle)) {
        chosen.add(handle);
        continue;
      }
      let n = 2;
      while (chosen.has(`${handle}-${n}`)) n += 1;
      p.pkg = { ...p.pkg, bot: { ...p.pkg.bot, handle: `${handle}-${n}` } };
      chosen.add(p.pkg.bot.handle);
    }
    const collisions = prepared.filter((p) => store.find(p.pkg.bot.handle));
    if (collisions.length && !strategy) {
      return {
        ok: false,
        code: 'handle-exists',
        reason: `${collisions.map((c) => `@${c.pkg.bot.handle}`).join(', ')} already exists; choose merge, overwrite or copy`,
        handles: collisions.map((c) => c.pkg.bot.handle),
      };
    }

    // Back up the roster before a single write, as the package import does.
    const roster = join(dir, 'bots.json');
    let backup = '';
    if (existsSync(roster)) {
      backup = `${roster}.bak-legacy-${Date.now()}`;
      try {
        copyFileSync(roster, backup);
      } catch (error) {
        return { ok: false, reason: `could not back up bots.json: ${error?.message ?? error}` };
      }
    }
    // The files the shared data goes into are backed up too (issue #149).
    const extraBackups = [];
    for (const [name, on] of [['apps.json', withConnectors], ['settings.json', withMemory]]) {
      if (!on) continue;
      const file = join(dir, name);
      if (!existsSync(file)) continue;
      const to = `${file}.bak-legacy-${Date.now()}`;
      try {
        copyFileSync(file, to);
        extraBackups.push(basename(to));
      } catch (error) {
        return { ok: false, reason: `could not back up ${name}: ${error?.message ?? error}` };
      }
    }

    const results = [];
    for (const { id, pkg } of prepared) {
      const existing = store.find(pkg.bot.handle);
      // An existing dispatcher stays the dispatcher: store.mjs would promote bots[0] when none is left.
      const keepPrimary = existing?.role === 'primary' && strategy !== 'copy';
      const fields = { ...pkg.bot, role: keepPrimary ? 'primary' : 'bot' };
      let bot;
      try {
        if (!existing || strategy === 'copy') {
          const input = { ...fields };
          if (existing) {
            let n = 2;
            while (store.find(`${pkg.bot.handle}-${n}`)) n += 1;
            input.handle = `${pkg.bot.handle}-${n}`;
          }
          bot = store.save(input, { createdBy: 'import' });
        } else if (strategy === 'merge') {
          const merged = { id: existing.id };
          for (const [k, v] of Object.entries(fields)) {
            if (v === undefined || v === null) continue;
            if (typeof v === 'string' && v === '') continue;
            if (Array.isArray(v) && v.length === 0) continue;
            merged[k] = v;
          }
          bot = store.save(merged, { createdBy: 'import' });
        } else {
          bot = store.save({ ...fields, id: existing.id }, { createdBy: 'import' });
        }
      } catch (error) {
        // Stop rather than carry on: the bots already written cannot be rolled back (memory and session
        // files came with them), so the run says plainly what got in and what did not. The item carries
        // the bare reason and the top-level one names the bot, so the panel shows "@tester: …" once.
        const detail = String(error?.message ?? error);
        results.push({ handle: pkg.bot.handle, ok: false, reason: detail });
        return {
          ok: false,
          reason: `@${pkg.bot.handle}: ${detail}`,
          items: results,
          done: results.filter((r) => r.ok).length,
          ...(backup ? { backup: basename(backup) } : {}),
          ...(extraBackups.length ? { backups: extraBackups } : {}),
        };
      }
      const added = importMemory(bot.id, pkg, { replace: strategy === 'overwrite' && Boolean(existing) });
      const sessions = withSessions ? copyLegacySessions(scan, id, bot) : { copied: 0, skipped: 0, failed: [] };
      // The rest of its working environment (issue #149): the connectors it used, the team's words,
      // the shared notes and the board it worked with.
      const connectors = withConnectors && pkg.connectors?.length ? applyConnectors({ connectors: pkg.connectors, apps: library }) : null;
      const packageConnections = fixConnections(pkg.bot.connections, connectors?.ids ?? {});
      const localConnections = existing ? fixConnections(existing.connections, {}, { keepUnknown: true }) : [];
      const connections = strategy === 'merge' && existing ? [...packageConnections, ...localConnections].filter((c, i, all) => all.findIndex((x) => x.app === c.app) === i) : packageConnections;
      const sameConnections = connections.length === (bot.connections?.length ?? 0) && connections.every((c, i) => bot.connections?.[i]?.app === c.app);
      if (!sameConnections) {
        try {
          bot = store.save({ id: bot.id, connections });
        } catch (error) {
          const reason = `@${pkg.bot.handle}: ${error?.message ?? error}`;
          results.push({ handle: pkg.bot.handle, ok: false, reason });
          return { ok: false, reason, items: results, done: results.filter((r) => r.ok).length, ...(backup ? { backup: basename(backup) } : {}), ...(extraBackups.length ? { backups: extraBackups } : {}) };
        }
      }
      const teamId = String(bot.team ?? '');
      if (withMemory && pkg.teamMeta?.id === teamId) applyTeamMeta(pkg.teamMeta, { settings, templateIds: TEAMS.map((t) => t.id) });
      // The board first: a project's notes can only be filed once the project itself is here.
      const board = boardKinds.projects || boardKinds.needs || boardKinds.tickets ? importBoard(pkg, bot.id, {}, boardKinds, 'skip') : null;
      const shared = importShared(pkg, { memory: withMemory, projects: boardKinds.projects }, 'skip', bot);
      results.push({ id: bot.id, handle: bot.handle, name: bot.name, ok: true, strategy: strategy || (existing ? 'copy' : 'new'), ...added, sessions, ...(connectors ? { connectors } : {}), ...(shared ? { shared } : {}), ...(board ? { board } : {}) });
    }
    staleMemory();
    const failed = results.filter((r) => !r.ok);
    return {
      ok: failed.length === 0,
      items: results,
      // A partial run says so at the top: the panel must not show it as a clean success.
      ...(failed.length ? { reason: failed.map((r) => r.reason).join('; '), done: results.length - failed.length } : {}),
      ...(backup ? { backup: basename(backup) } : {}),
      ...(extraBackups.length ? { backups: extraBackups } : {}),
    };
  }

  /**
   * Copy one old bot's session logs under this install's session root, so its conversation opens here.
   * A session already stored (this install, or an earlier import) is left alone: the store rejects two
   * logs of one id, and an import must never overwrite a conversation someone had here.
   */
  function copyLegacySessions(scan, oldBotId, bot) {
    const root = join(homeDir(), 'sessions');
    const row = scan.bots.find((b) => b.id === oldBotId);
    const ids = Array.isArray(row?.sessionIds) ? row.sessionIds : [];
    let copied = 0;
    let skipped = 0;
    const failed = [];
    let current = '';
    for (const sessionId of ids) {
      const header = scan.sessionsById?.get?.(sessionId);
      if (!header) continue;
      try {
        if (hasSession(root, sessionId)) {
          skipped += 1;
          if (sessionId === row.currentSession) current = sessionId;
          continue;
        }
        const to = sessionTarget(root, header);
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(header.file, to);
        copied += 1;
        if (sessionId === row.currentSession) current = sessionId;
      } catch (error) {
        failed.push({ sessionId, reason: error?.message ?? String(error) });
      }
    }
    // The bot's conversation continues in the session it was last in; a bot that had none gets a fresh
    // one the first time it is opened (ensureSession), as any new bot does.
    if (current && !bot.sessionId) store.patch(bot.id, { sessionId: current });
    return { copied, skipped, failed };
  }

  const unfurlLink = createUnfurler();

  const routes = {
    teams: { get: () => teamsView() },
    // The phone (Bots 0.24): the panel's Settings → Phone. `mobile/hello` and `mobile/claim` are answered by the
    // phone port itself (lib/mobile.mjs).
    mobile: { get: () => mobile.view() },
    'mobile/settings': { post: (body) => mobile.configure(body) },
    'mobile/pair': { post: () => mobile.pair() },
    'mobile/revoke': { post: (body) => mobile.revoke(body) },
    // Notifications (Bots 0.24): the key and relay a phone registers with, then its subscription.
    'mobile/push': { get: () => push.info() },
    'mobile/push/subscribe': { post: (body) => push.subscribe(body) },
    'mobile/push/unsubscribe': { post: (body) => push.unsubscribe(body) },
    'mobile/push/test': { post: (body) => push.test(body) },
    // Hooks (Bots 0.34): the panel's Settings → Hooks and each bot's Connections. Not on the phone port, whose token
    // any program of this account can read: a bot could enable its own hook there. The token is in `hooks/enable`'s
    // answer alone.
    hooks: { panelOnly: true, get: () => ({ items: hooks.list().map(hookView), max: MAX_HOOKS, port: hookPort() }) },
    'hooks/save': {
      panelOnly: true,
      post: (body) => {
        const fields = hookFields({ name: body?.name, bot: body?.botId, project: body?.projectId, autoStart: body?.autoStart });
        return { ok: true, hook: hookView(body?.id ? hooks.update(String(body.id), fields) : hooks.create({ ...fields, createdBy: 'user' })) };
      },
    },
    'hooks/enable': {
      panelOnly: true,
      post: (body) => {
        const { hook, token } = hooks.enable(String(body?.id ?? ''));
        return { ok: true, hook: hookView(hook), token };
      },
    },
    'hooks/revoke': { panelOnly: true, post: (body) => ({ ok: true, hook: hookView(hooks.revoke(String(body?.id ?? ''))) }) },
    'hooks/delete': {
      panelOnly: true,
      post: (body) => {
        if (!hooks.remove(String(body?.id ?? ''))) throw new Error('no such hook');
        return { ok: true };
      },
    },
    // Projects (Bots 0.12): what the cards on the board are filed under.
    projects: { get: () => ({ items: projects.list().map(projectView) }) },
    // Issue #69: the projects panel's PR tab and the rail's 待审批 count. A repo/token pair is read at most
    // once a minute (prSource caches), so polling these costs no more than polling any other view.
    prs: {
      get: async (url) => {
        const id = String(url.searchParams.get('project') ?? '');
        const p = id ? projects.get(id) : null;
        if (!p) return { items: [], approved: 0, pending: 0, reason: 'no-project' };
        return projectPrs(p);
      },
    },
    'prs/pending': {
      get: async () => {
        // Only projects with a repo and a server GitHub credential can have PRs; each repo is cached.
        const all = projects.list();
        const rows = await Promise.all(all.map((p) => (p.repo ? projectPrs(p) : null)));
        const pending = rows.reduce((n, r) => n + (r?.pending ?? 0), 0);
        const approved = rows.reduce((n, r) => n + (r?.approved ?? 0), 0);
        // Issue #108: by project too, so each row of the project list shows its own 待审核 count.
        const byProject = Object.fromEntries(all.map((p, i) => [p.id, { pending: rows[i]?.pending ?? 0, approved: rows[i]?.approved ?? 0 }]));
        return { pending, approved, byProject };
      },
    },
    // Issue #69 rewrite: a need's 通过审核 merges the PR that closes its issue. The token stays here;
    // the dispatcher's approval is checked again so a stale or crafted panel request cannot merge early.
    'prs/merge': {
      post: async (body) => {
        const n = needByRef(String(body?.need ?? ''));
        if (!n) throw new Error('no such need');
        const issueRefs = (Array.isArray(n.links) ? n.links : []).filter((l) => l?.kind === 'github' && typeof l.ref === 'string').map((l) => l.ref);
        if (!issueRefs.length) throw new Error('the need has no linked GitHub issue');
        // A card filed before projects were numbered can still name its repo in its issue link.
        const p = projects.get(String(n.projectId ?? body?.project ?? ''))
          ?? projects.list().find((x) => x.repo && issueRefs.some((r) => String(r).toLowerCase().startsWith(`${x.repo.toLowerCase()}#`)));
        const auth = await githubSourceFor(p);
        if (!auth?.ok) throw new Error(auth?.message ?? 'no-repo');
        const source = auth.source;
        const number = Number(body?.pr);
        if (!Number.isInteger(number) || number <= 0) throw new Error('bad PR number');
        if (!prApprovals.has(source.repo, number)) throw new Error('PR is not approved by the dispatcher yet');
        const merged = await prSource.merge({ ...source, number, issueRefs });
        const done = finishNeed(n, 'reviewer');
        prApprovals.revoke({ repo: source.repo, number });
        return { ok: true, ...merged, need: needView(needs.get(done.id)) };
      },
    },
    'projects/save': {
      post: (body) => {
        const input = body?.project && typeof body.project === 'object' ? body.project : {};
        const fields = Object.fromEntries(['name', 'key', 'brief', 'dir', 'repo'].filter((k) => input[k] !== undefined).map((k) => [k, input[k]]));
        // Prompts read the projects as they are assembled: the dispatcher and the project's tasks see the change at their next step.
        const p = input.id ? projects.update(input.id, fields) : projects.create(fields);
        return { ok: true, project: projectView(p) };
      },
    },
    'projects/delete': {
      post: (body) => {
        const p = projects.get(String(body?.id ?? ''));
        if (!p) throw new Error('no such project');
        // Its cards stay, filed under no project; tasks under way keep working where they started, and those not
        // started yet work in the Bots workspace, without the project, as tasks of no project do.
        const cards = needs.unfile(p.id);
        for (const t of tickets.list()) if (t.projectId === p.id && !t.sessionId) tickets.patch(t.id, { projectId: undefined });
        projects.remove(p.id);
        // Its memory goes with it (Bots 0.16).
        memory.dropProject(p.id);
        staleMemory();
        return { ok: true, cards };
      },
    },
    // Return a project's folder to main on demand (Bots 0.28): a fast-forward only, refused when unsafe.
    'projects/return-to-main': {
      post: (body) => {
        const p = projects.get(String(body?.id ?? ''));
        if (!p) throw new Error('no such project');
        if (!p.dir) return { ok: false, reason: 'no-folder', project: projectView(p) };
        const res = ensureProjectOnMain({ repoRoot: p.dir });
        if (res.switched || res.advanced) ctx.logger?.info?.(`bots: project ${p.key} folder returned to main by hand`);
        return { ok: res.ok === true, result: res, project: projectView(p) };
      },
    },

    // The panel's language for the dispatcher Bots seeded, while its words are still the defaults (Bots 0.26.1).
    'desk/language': { post: (body) => ({ ok: true, changed: deskInLanguage(body?.lang === 'zh' ? 'zh' : 'en') }) },
    'teams/hire': {
      post: async (body) => {
        // The person's own name, description or colour for it, given with the hire (Bots 0.17): checked before anything is made.
        const own = teamFields(body, { custom: false });
        const named = Object.values(own).some(Boolean);
        const r = await hireTeam(String(body.id ?? ''), body.lang === 'zh' ? 'zh' : 'en');
        if (named) saveTeamMeta(r.team, own);
        return { ok: true, ...r, bots: r.bots.map(publicBot), ...(named ? { teamView: teamHere(r.team) } : {}) };
      },
    },
    // Teams of the person's own (Bots 0.17), and their own words for a hired one.
    'teams/create': { post: (body) => ({ ok: true, team: createTeam(body ?? {}), teams: teamsHere() }) },
    'teams/update': { post: (body) => ({ ok: true, team: updateTeam(body ?? {}), teams: teamsHere() }) },
    'teams/delete': {
      post: (body) => {
        const unteamed = deleteTeam(body ?? {});
        return { ok: true, unteamed, teams: teamsHere() };
      },
    },
    // A team hired before its template had a lead (0.16): the lead joins it, or the offer goes away.
    'teams/add-lead': {
      post: async (body) => {
        const r = await addLead(String(body.team ?? ''), body.lang === 'zh' ? 'zh' : 'en');
        return { ok: true, ...r, bots: r.bots.map(publicBot) };
      },
    },
    'teams/add-lead/dismiss': {
      post: (body) => {
        const id = String(body.team ?? '');
        if (!TEAMS.some((t) => t.id === id)) return { ok: false, reason: 'no such team' };
        settings.save({ leadOffers: { ...(settings.get().leadOffers ?? {}), [id]: 'dismissed' } });
        return { ok: true, leadOffers: leadOffers().map(leadOfferView) };
      },
    },
    'skills/library': { get: async () => ({ skills: await dshSkills(), sources: SKILL_SOURCES }) },
    'skills/github': {
      post: async (body) => {
        const loc = parseGithub(String(body.repo ?? body.url ?? ''));
        if (!loc) return { ok: false, reason: 'give owner/repo, owner/repo/path or a github.com URL' };
        return { ok: true, ...(await listGithubSkills(loc, { signal: AbortSignal.timeout(60_000) })) };
      },
    },
    'skills/import': {
      post: async (body) => {
        const bot = store.get(String(body.botId ?? ''));
        if (!bot) return { ok: false, reason: 'no such bot' };
        const specs = Array.isArray(body.items) ? body.items : [body];
        const added = [];
        const failed = [];
        for (const spec of specs.slice(0, 30)) {
          try {
            added.push(await importSkill(spec));
          } catch (error) {
            failed.push({ spec, reason: error?.message ?? String(error) });
          }
        }
        // No doubles: a name the bot already has is updated (same origin) or skipped, never added again.
        const merged = mergeImported(store.get(bot.id).skills, added);
        const changed = merged.added.length + merged.updated.length > 0;
        const saved = changed ? store.save({ id: bot.id, skills: merged.skills }) : store.get(bot.id);
        dropSkillDirs(merged.dropped);
        return {
          ok: changed || failed.length === 0,
          bot: publicBot(saved),
          added: merged.added,
          updated: merged.updated,
          off: merged.off,
          skipped: merged.skipped,
          failed,
          ...(failed.length && !changed ? { reason: failed[0].reason } : {}),
        };
      },
    },
    // The skills of Magpie's library, with the agents Magpie gives each to (Bots 0.17.2); imported as `{local}` links.
    'skills/magpie': {
      get: () => {
        try {
          return { ok: true, ...listMagpieSkills(magpieAt) };
        } catch (error) {
          return { ok: false, reason: error?.message ?? String(error) };
        }
      },
    },
    'skills/local': {
      get: () => ({ places: localSkillPlaces() }),
      post: (body) => {
        try {
          return { ok: true, ...listLocalSkills(String(body.path ?? '')) };
        } catch (error) {
          return { ok: false, reason: error?.message ?? String(error), path: resolveLocalPath(String(body.path ?? '')) };
        }
      },
    },
    'skills/write': {
      post: async (body) => {
        // The bot writes its own skill: a DM asking it to draft one with skill-creator and save it with bot_update.
        const bot = store.get(String(body.botId ?? ''));
        if (!bot) return { ok: false, reason: 'no such bot' };
        const ask = String(body.text ?? '').trim();
        if (!ask) return { ok: false, reason: 'describe the skill' };
        const zhText = /[\u4e00-\u9fff]/.test(ask);
        const text = zhText
          ? `请为你自己写一个新技能：${ask}\n\n如果有 skill-creator 技能，先加载它并按它的方法写。写好后调用 bot_update（bot: @${bot.handle}，add_skills）保存：name 用小写英文短横线，description 一句话写清楚何时使用，content 是完整的 Markdown 指南。最后用两三句话告诉我这个技能能做什么。`
          : `Write a new skill for yourself: ${ask}\n\nIf the skill-creator skill is available, load it and follow it. Save the result with bot_update (bot: @${bot.handle}, add_skills): a lowercase-dashed name, a one-sentence description of when to use it, and the full Markdown instructions as content. Then tell me in two or three sentences what the skill does.`;
        return { ok: true, sessionId: (await userSend(bot, text)).sessionId };
      },
    },
    'apps/external': { get: () => ({ items: scanExternalMcp().map(maskedApp) }) },
    // MCP servers of other agents on this machine become the team's apps (Bots 0.23), connected to `botId` when given.
    'apps/import': {
      post: (body) => {
        const bot = body.botId ? store.get(String(body.botId)) : undefined;
        if (body.botId && !bot) return { ok: false, reason: 'no such bot' };
        const wanted = new Set((Array.isArray(body.names) ? body.names : []).map(String));
        const found = scanExternalMcp().filter((a) => wanted.has(`${a.from}/${a.name}`));
        const added = [];
        try {
          for (const a of found) added.push(library.save({ template: a.template, name: a.name, serverName: a.serverName, config: a.config, values: {} }));
        } catch (error) {
          if (!added.length) return { ok: false, reason: error?.message ?? String(error) };
        }
        if (bot) connect(bot, added.map((a) => a.id));
        return { ok: true, added: added.map((a) => a.name), apps: added.map((a) => a.id), ...(bot ? { bot: publicBot(store.get(bot.id)) } : {}) };
      },
    },
    /**
     * Add or change one of the team's apps (Bots 0.23): `app` as the page holds it (a masked key keeps the
     * stored one). `bots`, when given, are all the bots to connect it to: the others are disconnected.
     */
    'apps/save': {
      post: (body) => {
        const tpl = templates();
        const input = body?.app && typeof body.app === 'object' ? { ...body.app } : null;
        if (!input) return { ok: false, reason: 'no app' };
        const prev = input.id ? library.get(String(input.id)) : undefined;
        if (input.id && !prev) return { ok: false, reason: 'no such app' };
        const template = prev?.template ?? String(input.template ?? '');
        const entry = tpl.find((e) => e.id === template);
        if (!entry) return { ok: false, reason: `no app "${template}" in the library` };
        let users = null;
        if (Array.isArray(body.bots)) {
          users = [...new Set(body.bots.map(String))];
          const missing = users.find((id) => !store.get(id));
          if (missing) return { ok: false, reason: `no bot with id ${missing}` };
          if (entry.kind === 'channel' && users.length > 1) return { ok: false, reason: 'a chat app is connected to one bot' };
          const full = users.map((id) => store.get(id)).find((b) => !b.connections.some((c) => c.app === prev?.id) && b.connections.length >= MAX_CONNECTIONS);
          if (full) return { ok: false, reason: `@${full.handle} is connected to ${MAX_CONNECTIONS} apps already` };
        }
        delete input.enabled;
        let app;
        try {
          if (template === 'open-agent-artifacts' && (!prev || 'values' in input)) {
            const origin = artifactOrigin(input.values?.origin);
            const token = String(input.values?.token ?? '').trim();
            if (!token || (token === SECRET_MASK && (!prev?.values?.token || origin !== prev.values.origin))) {
              return { ok: false, reason: 'Enter the Agent token for this Open Agent Artifacts server.' };
            }
            input.values = { origin, token };
          }
          app = library.save({ ...unmaskApp(input, prev), template, ...(prev ? { id: prev.id } : {}) });
        } catch (error) {
          return { ok: false, reason: error?.message ?? String(error) };
        }
        if (users) {
          for (const b of botsUsing(app.id, store.list())) if (!users.includes(b.id)) disconnect(b, app.id);
          for (const id of users) connect(store.get(id), [app.id]);
        }
        return { ok: true, app: teamAppsView().find((a) => a.id === app.id) };
      },
    },
    /** Remove one of the team's apps: every bot connected to it is disconnected first. */
    'apps/delete': {
      post: (body) => {
        const app = library.get(String(body?.id ?? ''));
        if (!app) return { ok: false, reason: 'no such app' };
        for (const b of botsUsing(app.id, store.list())) disconnect(b, app.id);
        library.remove(app.id);
        return { ok: true };
      },
    },
    /** Connect a bot to one of the team's apps (`on`), or disconnect it. A chat app is connected to one bot at most. */
    'apps/connect': {
      post: (body) => {
        const bot = store.get(String(body?.botId ?? ''));
        if (!bot) return { ok: false, reason: 'no such bot' };
        const app = library.get(String(body?.appId ?? ''));
        if (!app) return { ok: false, reason: 'no such app' };
        if (body.on === false) return { ok: true, bot: publicBot(disconnect(bot, app.id)) };
        if (bot.connections.some((c) => c.app === app.id)) return { ok: true, bot: publicBot(bot) };
        const other = isChannelApp(app, templates()) ? botsUsing(app.id, store.list()).find((b) => b.id !== bot.id) : undefined;
        if (other) return { ok: false, reason: `${app.name} is connected to @${other.handle} already; a chat app is connected to one bot`, code: 'taken', botId: other.id };
        if (bot.connections.length >= MAX_CONNECTIONS) return { ok: false, reason: `@${bot.handle} is connected to ${MAX_CONNECTIONS} apps already`, code: 'full' };
        return { ok: true, bot: publicBot(connect(bot, [app.id])) };
      },
    },
    // The first read fills Harness skill descriptions for skills stored without one.
    state: {
      get: async () => {
        const st = await (dshSkillInfo.size ? state() : dshSkills().then(state, state));
        // Issue #125: a card whose PR awaits the person's 通过审核 (待审核) is in 等你处理, so the rail's count includes it.
        try {
          const pending = await pendingReviewNeedIds();
          if (pending.size) st.needs = needCounts(pending);
        } catch {
          // The count stays as state() made it.
        }
        return st;
      },
    },
    catalog: { get: () => catalog() },
    // A link preview card for the chat: YouTube, X posts, or any page's OpenGraph meta.
    unfurl: { get: (url) => unfurlLink(url.searchParams.get('url') ?? '') },
    messages: { get: (url) => messagesView(url) },
    schedules: {
      get: async (url) => {
        const id = url.searchParams.get('bot');
        const bot = id ? store.get(id) : null;
        if (id && !bot) return { items: [] };
        if (bot && !bot.sessionId) return { items: [] };
        return { items: await schedulesOf(bot) };
      },
    },
    save: {
      post: (body) => {
        const prev = body.bot?.id ? store.get(body.bot.id) : undefined;
        const input = { ...(body.bot ?? {}) };
        delete input.sessionId;
        delete input.status;
        if (prev?.avatar?.kind === 'image' && input.avatar?.kind === 'image') input.avatar = { ...input.avatar, url: prev.avatar.url };
        // Its apps are connected and disconnected on their own (`apps/connect`, Bots 0.23).
        delete input.apps;
        delete input.connections;
        // Its team (0.16): one hired here, or '' for none; a bot that keeps its team is not asked again.
        if ('team' in input && String(input.team ?? '') !== String(prev?.team ?? '')) {
          try {
            input.team = teamArg(input.team, { primary: (input.role ?? prev?.role) === 'primary' });
          } catch (error) {
            return { ok: false, reason: error.message };
          }
        }
        if (!prev && input.tools === undefined) input.tools = newBotTools();
        const bot = store.save(input, { createdBy: 'user' });
        applyModel(bot, prev);
        return { ok: true, bot: { ...publicBot(bot), status: botStatus(bot) } };
      },
    },
    delete: {
      post: async (body) => {
        const bot = store.get(String(body.id ?? ''));
        if (!bot) return { ok: false, reason: 'no such bot' };
        if (bot.role === 'primary' && store.list().length > 1) return { ok: false, reason: 'Make another bot the dispatcher first.' };
        await removeBot(bot);
        return { ok: true };
      },
    },
    // A Bots data folder read in place (issue #90): the "导入 bot" entry of the new-bot menu.
    // `imports/scan` describes what an old data folder holds; `imports/legacy` brings the chosen bots in,
    // reusing the export/import core (`buildExportPackage` → `parseImportPackage` → `importMemory`).
    'imports/scan': {
      post: (body) => {
        try {
          const scan = rememberScan(scanLegacyData(String(body?.path ?? '')));
          return { ok: true, ...legacyScanView(scan) };
        } catch (error) {
          return { ok: false, reason: error?.message ?? String(error) };
        }
      },
    },
    'imports/legacy': {
      // The whole chosen set at once, sessions included: a big old install can exceed the default 4 MB.
      limit: MAX_IMPORT_BODY,
      label: 'the import',
      post: (body) => importLegacyBots(body),
    },
    // Export one bot's config and memory as a versioned package, and bring one back (Bots 0.29).
    // `board=1` also carries its projects, cards and tasks (issue #143): the board it worked with.
    // Issue #149: every kind of data is chosen on its own — `projects`, `needs`, `tickets`,
    // `connectors` (the apps it works through) and `memory` (what the team and its squad read).
    export: {
      get: (url) => {
        const ref = String(url.searchParams.get('bot') ?? url.searchParams.get('handle') ?? '');
        const bot = store.find(ref);
        if (!bot) return { ok: false, reason: 'no such bot' };
        const withBoard = url.searchParams.get('board') === '1';
        // The kinds of issue #149: one switch each, off unless the person turns it on. `board=1`
        // (the panel from before #149) still turns on all three board kinds together.
        const wantProjects = withBoard || url.searchParams.get('projects') === '1';
        const wantNeeds = withBoard || url.searchParams.get('needs') === '1';
        const wantTickets = withBoard || url.searchParams.get('tickets') === '1';
        const wantConnectors = url.searchParams.get('connectors') === '1';
        const wantMemory = url.searchParams.get('memory') === '1';
        const board = wantProjects || wantNeeds || wantTickets ? collectBoard({ botId: bot.id, tickets, needs, projects }) : null;
        const shared = wantMemory ? collectSharedNotes(memory, bot) : null;
        return buildExportPackage(bot, memory.notes(bot.id), memory.journal({ bot: bot.id, limit: 20_000 }), {
          ...(board ? { sourceBotId: bot.id } : {}),
          ...(board && wantProjects ? { projects: board.projects } : {}),
          ...(board && wantNeeds ? { needs: board.needs } : {}),
          ...(board && wantTickets ? { tickets: board.tickets } : {}),
          ...(!board && wantTickets ? { tickets: tickets.list().filter((t) => t.botId === bot.id) } : {}),
          ...(!board && wantNeeds ? { needs: needs.list().filter((n) => n.botId === bot.id) } : {}),
          ...(wantConnectors ? { connectors: collectConnectors(bot, library.list()) } : {}),
          ...(shared ? { teamNotes: shared.teamNotes, squadNotes: shared.squadNotes } : {}),
          ...(board && wantProjects ? { projectNotes: collectProjectNotes(memory, board.projects) } : {}),
          ...(wantMemory ? { teamMeta: collectTeamMeta(bot, teamMetas(), TEAMS.map((t) => t.id)) } : {}),
        });
      },
    },
    import: {
      // A journal-heavy package can be several MB; the default 4 MB body cap would refuse a valid export.
      limit: MAX_IMPORT_BODY,
      label: 'the package',
      post: (body) => {
        let pkg;
        try { pkg = parseImportPackage(body?.pkg); }
        catch (error) { return { ok: false, reason: error?.message ?? String(error) }; }
        const strategy = ['merge', 'overwrite', 'copy'].includes(body?.strategy) ? body.strategy : '';
        const existing = store.find(pkg.bot.handle);
        if (existing && !strategy) return { ok: false, reason: `@${pkg.bot.handle} already exists; choose merge, overwrite or copy`, code: 'handle-exists', botId: existing.id };
        // Which kinds of data come in (issue #149): the panel says so kind by kind. An older call
        // (no `data`) keeps the old rule: the board comes in unless it says `board: false`.
        const kinds = importKinds(body);
        // What happens to a row that is already here: left alone, taken over, or filled in.
        const conflict = conflictStrategy(body?.conflict);

        // Back up the roster before a single write: an unwanted import is one copy away from undone.
        const roster = join(dir, 'bots.json');
        let backup = '';
        if (existsSync(roster)) {
          backup = `${roster}.bak-import-${Date.now()}`;
          try { copyFileSync(roster, backup); }
          catch (error) { return { ok: false, reason: `could not back up bots.json: ${error?.message ?? error}` }; }
        }

        // The files the shared data goes into are backed up too, so an unwanted import is one copy
        // away from undone (issue #149).
        const backups = [];
        for (const [name, on] of [['apps.json', kinds.connectors], ['settings.json', kinds.memory]]) {
          if (!on) continue;
          const file = join(dir, name);
          if (!existsSync(file)) continue;
          const to = `${file}.bak-import-${Date.now()}`;
          try {
            copyFileSync(file, to);
            backups.push(basename(to));
          } catch (error) {
            return { ok: false, reason: `could not back up ${name}: ${error?.message ?? error}` };
          }
        }

        // The connectors of the package come in first: the bot's connections are pointed at the ones
        // here, since the ids of the other install mean nothing here (issue #149).
        const connectors = kinds.connectors && pkg.connectors?.length ? applyConnectors({ connectors: pkg.connectors, apps: library }) : null;

        // Keep an existing dispatcher as the dispatcher: store.mjs promotes bots[0] when none is left,
        // which would silently hand the role to an unrelated bot. A fresh import or a copy is a plain bot.
        const keepPrimary = existing?.role === 'primary' && strategy !== 'copy';
        const fields = { ...pkg.bot, role: keepPrimary ? 'primary' : 'bot' };
        let bot;
        try {
          if (!existing || strategy === 'copy') {
            const input = { ...fields };
            if (existing) {
              let n = 2;
              while (store.find(`${pkg.bot.handle}-${n}`)) n += 1;
              input.handle = `${pkg.bot.handle}-${n}`;
            }
            bot = store.save(input, { createdBy: 'import' });
          } else if (strategy === 'merge') {
            // Keep a local field the package leaves empty; take over the ones it carries.
            const merged = { id: existing.id };
            for (const [k, v] of Object.entries(fields)) {
              if (v === undefined || v === null) continue;
              if (typeof v === 'string' && v === '') continue;
              if (Array.isArray(v) && v.length === 0) continue;
              merged[k] = v;
            }
            bot = store.save(merged, { createdBy: 'import' });
          } else {
            bot = store.save({ ...fields, id: existing.id }, { createdBy: 'import' });
          }
        } catch (error) {
          return { ok: false, reason: error?.message ?? String(error) };
        }
        const added = importMemory(bot.id, pkg, { replace: strategy === 'overwrite' && Boolean(existing) });
        staleMemory();
        // The bot's connections: the package names the connectors of the install it came from, so
        // they are pointed at the ones here — and dropped when they did not travel, rather than
        // left pointing at an app of another machine. A merge keeps the local connections too.
        const packageConnections = fixConnections(pkg.bot.connections, connectors?.ids ?? {});
        const localConnections = existing ? fixConnections(existing.connections, {}, { keepUnknown: true }) : [];
        const connections = strategy === 'merge' && existing ? [...packageConnections, ...localConnections].filter((c, i, all) => all.findIndex((x) => x.app === c.app) === i) : packageConnections;
        const sameConnections = connections.length === (bot.connections?.length ?? 0) && connections.every((c, i) => bot.connections?.[i]?.app === c.app);
        if (!sameConnections) {
          try { bot = store.save({ id: bot.id, connections }); }
          catch (error) { return { ok: false, reason: error?.message ?? String(error) }; }
        }
        // The team of the person's own is made again here, and a built-in team's own name is put
        // back, so the imported bot keeps its place in it (issue #149). A team that is here already
        // keeps its words; a team that does not travel at all is said, and the bot joins no team
        // rather than one that is not here.
        const warnings = [];
        const teamId = String(bot.team ?? '');
        if (teamId) {
          const meta = kinds.memory ? pkg.teamMeta : null;
          if (meta?.id === teamId) {
            applyTeamMeta(meta, { settings, templateIds: TEAMS.map((t) => t.id) });
          } else if (!TEAMS.some((t) => t.id === teamId) && !teamMetas()[teamId]) {
            warnings.push(`the team ${teamId} is not here; the bot joined no team`);
            try { bot = store.save({ id: bot.id, team: '' }); }
            catch (error) { return { ok: false, reason: error?.message ?? String(error) }; }
          }
        }
        // Its projects, cards and tasks, when the person asked for them (issue #143). Each file is
        // backed up first, and a row already here is skipped rather than written over: the answer
        // says how many of each came in and which were left alone. `board: false` brings the bot
        // alone, even when the package carries more. This runs before the shared data: a project's
        // notes can only be filed once the project itself is here (issue #149).
        const board = kinds.projects || kinds.needs || kinds.tickets ? importBoard(pkg, bot.id, body, kinds, conflict) : null;
        // The shared data of issue #149: the team's notes, its squad's and its projects'. A note
        // that is here already is left alone (or taken over, or filled in), and never lost.
        const shared = importShared(pkg, kinds, conflict, bot);
        // Every file the import wrote is named, so an unwanted import is one copy away from undone.
        const allBackups = [...(board?.backups ?? []), ...backups];
        // The board failed after the bot itself landed: say so plainly rather than "the import failed",
        // since the bot and its memory are here and only its projects, cards and tasks are not. A run
        // that stopped halfway carries `partial` and the rows that did land, so a caller can see what
        // is here without parsing the reason.
        if (board && board.ok === false) {
          return {
            ok: false,
            code: 'board-failed',
            reason: board.reason,
            ...(board.partial ? { partial: true, projects: board.projects, needs: board.needs, tickets: board.tickets } : {}),
            bot: publicBot(bot),
            botImported: true,
            strategy: strategy || 'new',
            ...added,
            ...(shared ? { shared } : {}),
            ...(connectors ? { connectors } : {}),
            ...(warnings.length ? { warnings } : {}),
            ...(allBackups.length ? { backups: allBackups } : {}),
          };
        }
        return {
          ok: true,
          bot: publicBot(bot),
          strategy: strategy || 'new',
          ...added,
          ...(backup ? { backup: basename(backup) } : {}),
          ...(board ? { board } : {}),
          ...(shared ? { shared } : {}),
          ...(connectors ? { connectors } : {}),
          ...(warnings.length ? { warnings } : {}),
          ...(allBackups.length ? { backups: allBackups } : {}),
        };
      },
    },
    primary: { post: (body) => ({ ok: store.setPrimary(String(body.id ?? '')) }) },
    open: {
      post: async (body) => {
        const bot = store.get(String(body.id ?? ''));
        if (!bot) return { ok: false, reason: 'no such bot' };
        return { ok: true, sessionId: await ensureSession(bot) };
      },
    },
    // The `/` menu of a bot's chat composer (issue #113): the commands and skills that conversation can use.
    slash: {
      get: async (url) => {
        const bot = store.get(String(url.searchParams.get('id') ?? ''));
        if (!bot) return { ok: false, reason: 'no such bot' };
        const q = String(url.searchParams.get('q') ?? '').trim().toLowerCase();
        const items = await slashItems(bot);
        return { ok: true, items: q === '' ? items : items.filter((it) => it.name.toLowerCase().includes(q) || String(it.description ?? '').toLowerCase().includes(q)) };
      },
    },
    send: {
      post: async (body) => {
        const bot = store.get(String(body.to ?? ''));
        if (!bot) return { ok: false, reason: 'no such bot' };
        const sent = await userSend(bot, body.text, { replyTo: String(body.replyTo ?? ''), images: imageRefs(body.images), files: resolveFiles(botFolder(bot), body.files) });
        return { ok: true, sessionId: sent.sessionId, ...(sent.message ? { message: sent.message } : {}) };
      },
    },
    // The files the composer's picker offers: those of the folder a bot's conversation (`bot`), a task
    // (`ticket`) or a new card (`card`, with its `project` when it has one) works in, of another folder the
    // person chose (`dir`), or of the folder a typed full path names. A bot is not tied to a folder: a
    // message references any file, one elsewhere by its full path.
    files: {
      get: (url) => {
        const t = url.searchParams.get('ticket') ? tickets.get(url.searchParams.get('ticket')) : undefined;
        const card = !t && url.searchParams.has('card');
        const bot = t || card ? undefined : store.get(url.searchParams.get('bot') ?? '');
        if (!t && !bot && !card) return { ok: false, reason: 'no such bot or task' };
        const p = card && url.searchParams.get('project') ? projects.get(url.searchParams.get('project')) : undefined;
        const root = t ? ticketFolder(t) : card ? cardFolder(p) : botFolder(bot);
        return { ok: true, ...pickerFiles(root, { q: url.searchParams.get('q') ?? '', dir: url.searchParams.get('dir') ?? '' }) };
      },
    },
    // An image the person attached in the panel (Bots 0.17), stored before the message that carries it is sent.
    images: {
      limit: MAX_IMAGE_UPLOAD,
      label: 'the image',
      post: async (body) => ({ ok: true, image: imageView(await admitImage(body), R) }),
    },
    avatar: {
      post: (body) => {
        const bot = store.get(String(body.id ?? ''));
        if (!bot) return { ok: false, reason: 'no such bot' };
        const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,(.+)$/s.exec(String(body.dataUrl ?? ''));
        if (!m) return { ok: false, reason: 'send a PNG, JPEG, WebP or GIF image' };
        const bytes = Buffer.from(m[2], 'base64');
        if (bytes.length > MAX_AVATAR) return { ok: false, reason: 'the image is larger than 2 MB' };
        dropDrawing(bot.id, 'panel');
        return { ok: true, bot: publicBot(savePicture(bot, bytes, m[1])) };
      },
    },
    'avatar/generate': {
      post: async (body) => {
        const bot = store.get(String(body.id ?? ''));
        if (!bot) return { ok: false, reason: 'no such bot' };
        return { ok: true, bot: publicBot(await generateAvatar(bot, body.style)) };
      },
    },
    // Rewrite a bot's persona with the Harness model (Bots #12), previewed before it is applied.
    'persona/optimize': { post: async (body) => optimizePersona(body) },
    'avatar/clear': {
      post: (body) => {
        const bot = store.get(String(body.id ?? ''));
        if (!bot) return { ok: false, reason: 'no such bot' };
        dropDrawing(bot.id, 'panel');
        return { ok: true, bot: publicBot(clearPicture(bot)) };
      },
    },
    // Harness's own Computer Use, featured in the app library: its state there, read when the library shows.
    'computer-use': { get: () => computerUseState() },
    'computer-use/enable': { post: () => enableComputerUse() },
    'computer-use/permission': { post: (body) => requestComputerUsePermission(String(body?.permission ?? ''), String(body?.lang ?? '')) },
    // Axline, featured beside it: one install serves every bot connected to the app.
    'axline/install': {
      post: async () => {
        if (axlineInstalling) return { ok: false, reason: 'an install is already running' };
        axlineInstalling = true;
        try {
          const result = await installAxline({ signal: AbortSignal.timeout(300_000), platform });
          // Bots already running with the app retry it now instead of at their next start.
          const live = agents();
          for (const bot of store.list()) {
            if (!bot.sessionId || !appsOf(bot).some((a) => a.template === 'open-computer-use')) continue;
            const agent = live?.get?.(bot.sessionId);
            if (!agent) continue;
            uninstall(bot.sessionId);
            reconcile(agent);
          }
          return { ok: true, version: result.version, path: result.path, axline: { installed: true, path: result.path } };
        } finally {
          axlineInstalling = false;
        }
      },
    },
    'images/install': {
      post: async () => {
        if (imagesInstalling) return { ok: false, reason: 'an install is already running' };
        imagesInstalling = true;
        try {
          return await installImages();
        } finally {
          imagesInstalling = false;
        }
      },
    },
    'schedules/save': {
      post: async (body) => {
        const bot = store.get(String(body.botId ?? ''));
        if (!bot && !body.id) return { ok: false, reason: 'no such bot' };
        return { ok: true, task: await scheduleSave(bot, body) };
      },
    },
    'schedules/delete': { post: async (body) => (checkEntry(await schedule().edit({ id: String(body.id ?? ''), action: 'delete' })), { ok: true }) },
    'schedules/toggle': {
      post: async (body) => ({ ok: true, task: entryView(checkEntry(await schedule().edit({ id: String(body.id ?? ''), action: 'update', patch: { active: body.active === true } }))) }),
    },
    'schedules/run': { post: async (body) => (checkEntry(await schedule().run({ id: String(body.id ?? '') })), { ok: true }) },
    // Usage, prices, memory, topics, settings, model sources.
    usage: { get: (url) => usageReport(url) },
    // The live part of `state`, cheap enough to poll every second or two while bots work.
    activity: { get: () => activityView() },
    // On-demand observable steps of the current turn when the user expands a working row.
    'activity/steps': { get: (url) => activityStepsView(url) },
    prices: {
      get: () => pricesView(),
      post: (body) => {
        const model = String(body.model ?? '').trim().toLowerCase();
        if (!model) return { ok: false, reason: 'which model?' };
        const next = { ...settings.get().prices };
        if (body.price === null) delete next[model];
        else next[model] = body.price;
        settings.save({ prices: next });
        return { ok: true, ...pricesView() };
      },
    },
    'prices/refresh': { post: async () => (await prices.refresh(true), { ok: true, ...pricesView() }) },
    settings: {
      get: () => ({ settings: settings.get() }),
      post: (body) => {
        const patch = body.patch && typeof body.patch === 'object' ? { ...body.patch } : {};
        delete patch.codex;
        delete patch.cli;
        delete patch.prices;
        // Teams change through their own routes (Bots 0.17).
        delete patch.teams;
        // The dispatcher always routes (0.11): there is no mode to pick.
        delete patch.dispatcher;
        if ('openArtifacts' in patch && typeof patch.openArtifacts !== 'boolean') return { ok: false, reason: 'openArtifacts must be a boolean' };
        const previous = settings.get().openArtifacts;
        const saved = settings.save(patch);
        let closing;
        if (previous !== saved.openArtifacts) {
          try { closing = syncArtifactPlugin(); }
          catch (err) {
            settings.save({ openArtifacts: previous });
            throw err;
          }
        }
        settingsChanged();
        const result = { ok: true, settings: saved };
        return closing ? closing.then(() => result) : result;
      },
    },
    // The one-time notice that an upgraded team's dispatcher now routes: dismissed for good.
    'router-notice/dismiss': { post: () => (settings.save({ routerNotice: 'dismissed' }), { ok: true, routerNoticePending: false }) },
    'lead-notice/dismiss': { post: () => (settings.save({ leadNotice: 'dismissed' }), { ok: true, oldLeads: [] }) },
    // Tasks (tickets), PLAN-0.8 §6.3. `tickets/:id…` and `threads/:key` are under `paramRoutes`.
    tickets: { get: (url) => ticketList(url) },
    // The person's requests (Bots 0.11). `needs/:id…` is under `paramRoutes`.
    needs: { get: (url) => needList(url) },
    memory: { get: (url) => memoryView(url.searchParams.get('bot') ?? 'team') },
    'memory/put': {
      post: (body) => {
        const scope = memoryScope(body.scope);
        if (!scope) return { ok: false, reason: 'no such bot, squad or project' };
        const note = memory.put(scope, body.note ?? {});
        staleMemory();
        return { ok: true, note };
      },
    },
    'memory/delete': {
      post: (body) => {
        const scope = memoryScope(body.scope);
        if (!scope) return { ok: false, reason: 'no such bot, squad or project' };
        const ok = memory.remove(scope, String(body.id ?? ''));
        if (ok) staleMemory();
        return { ok };
      },
    },
    'memory/dream': { post: async () => ({ ok: true, result: await dream({ reason: 'manual' }) }) },
    'messages/seen': {
      post: (body) => {
        const bot = String(body.bot ?? '');
        const ids = store.mainReplies().get(bot) ?? [];
        if (!store.get(bot) || !ids.includes(body.id)) return { ok: false, reason: 'no such reply in this chat' };
        discussions.markMainSeen(bot, body.id, ids);
        return { ok: true, unread: discussions.mainUnread(bot, ids).length };
      },
    },
    'threads/seen': {
      post: (body) => {
        const root = String(body.root ?? '');
        const m = root ? store.message(root) : undefined;
        if (!m || (body.bot && !inChat(m, String(body.bot)))) return { ok: false, reason: 'no such message' };
        discussions.markSeen(root, nowMs());
        return { ok: true, unread: 0 };
      },
    },
    'topic/new': {
      post: async (body) => {
        const bot = store.get(String(body.id ?? ''));
        if (!bot) return { ok: false, reason: 'no such bot' };
        return { ok: true, sessionId: await newTopic(bot, 'manual') };
      },
    },
    'models/sources': { get: () => modelSources() },
    'models/custom/test': { post: (body) => testEndpoint(body) },
    'models/custom/save': { post: (body) => saveEndpoint(body) },
    'models/custom/delete': { post: (body) => deleteEndpoint(String(body.route ?? '')) },
    'models/login/connect': { post: (body) => connectLogin(String(body.id ?? '')) },
    'models/login/disconnect': { post: (body) => disconnectLogin(String(body.id ?? '')) },
    'models/cli/connect': { post: (body) => connectCli(String(body.id ?? '')) },
    'models/cli/disconnect': { post: (body) => disconnectCli(String(body.id ?? '')) },
    // Chat channels: a pairing code, forgetting a paired person, options, reconnecting.
    'channels/code': { post: (body) => ({ ok: true, ...channels.newCode(String(body.botId ?? ''), String(body.appId ?? '')) }) },
    'channels/unpair': {
      post: (body) => (channels.unpair(String(body.botId ?? ''), String(body.appId ?? ''), String(body.userId ?? '')) ? { ok: true } : { ok: false, reason: 'no such paired person' }),
    },
    'channels/options': {
      post: (body) => ({ ok: true, ...channels.setOptions(String(body.botId ?? ''), String(body.appId ?? ''), { ...(typeof body.scheduleReplies === 'boolean' ? { scheduleReplies: body.scheduleReplies } : {}) }) }),
    },
    'channels/reconnect': { post: (body) => ({ ok: channels.reconnect(String(body.botId ?? ''), String(body.appId ?? '')) }) },
  };

  /**
   * GET /messages?bot=&limit=: a bot's chat as it was said, oldest first (Bots 0.10): a reply in a
   * thread is in it too, with the message it quotes (`quote`, like a chat app's quoted reply); and a
   * summary of the thread under each of its messages that has one. With `topic=<rootId>`: that
   * thread alone, its root first. Without `bot`: everything.
   */
  function messagesView(url) {
    const bot = url.searchParams.get('bot') ?? '';
    const topic = url.searchParams.get('topic') ?? '';
    const limit = Number(url.searchParams.get('limit')) || (topic ? 500 : 200);
    if (topic) {
      const items = store.messages({ bot, limit, topic }).map(messageView);
      const replies = store.replies(bot, [topic]);
      const sum = threadSummary(topic, replies.get(topic) ?? [], items.find((m) => m.id === topic) ?? store.message(topic));
      return { items, threads: sum ? { [topic]: sum } : {} };
    }
    const unread = bot ? discussions.mainUnread(bot, store.mainReplies().get(bot) ?? []) : [];
    const unreadIds = new Set(unread);
    const from = bot && url.searchParams.get('includeFrom');
    const rows = store.messages({ bot, limit, roots: false, includeFrom: from === 'unread' ? unread[0] : from });
    const byId = new Map(rows.map((m) => [m.id, m]));
    const roots = new Set(rows.map(rootIdOf).filter(Boolean));
    const replies = store.replies(bot, roots);
    const lookup = (id) => byId.get(id) ?? store.message(id);
    const items = rows.map((m) => {
      const v = messageView(m);
      if (unreadIds.has(m.id)) v.unread = true;
      const q = quoteOf(m, replies, lookup);
      return q ? { ...v, quote: q } : v;
    });
    const threads = {};
    for (const m of rows) {
      if (rootIdOf(m) !== m.id) continue;
      const sum = threadSummary(m.id, replies.get(m.id) ?? [], m);
      if (sum) threads[m.id] = sum;
    }
    return { items, threads, ...(bot ? { unread: unread.length, firstUnread: unread[0] } : {}) };
  }
  /**
   * The thread under a panel message as the chat lists it (PLAN-0.10 §7.2): its key, how many
   * replies, the latest, how many of the bots' replies came since the person looked, whether a
   * bot is answering in it now, and the tasks it follows. Null when the message has no thread.
   */
  function threadSummary(rootId, replies, root) {
    const d = discussions.byRoot(rootId);
    const key = d?.key || topicKeyOf(root, rootId) || replies.find((m) => panelTopicOf(m.thread) === rootId)?.thread || '';
    const list = key ? tickets.subscribers(key).filter((t) => !t.archivedAt) : [];
    const said = replies.filter((m) => m.kind !== 'system' && m.kind !== 'topic' && !betweenBots(m) && m.from !== m.to);
    if (!said.length && !d && !list.length) return null;
    const last = said.at(-1);
    const seen = discussions.seenAt(rootId);
    const unread = said.filter((m) => m.from !== 'user' && Number(m.at) > seen).length;
    // The thread's bot answering now (the chat shows it at work); `running` counts its working tasks too.
    const answering = Boolean(d) && agents()?.get?.(d.sessionId)?.status === 'running';
    const running = answering || list.some((t) => stageOf(t) === 'working');
    return {
      key,
      count: said.length,
      lastAt: last ? Number(last.at) || 0 : 0,
      last: last ? { from: last.from, text: clip(saidText(last), PREVIEW_CHARS).text } : null,
      unread,
      running,
      answering,
      tickets: list.map(ticketRow),
    };
  }

  /** GET /tickets?bot=&stage=&project=&limit=&offset=: rows, the latest change first; `stage` may list several (a,b), and `project` keeps one project's tasks (its id, or `none`). */
  function ticketList(url) {
    const bot = url.searchParams.get('bot') || undefined;
    const stage = (url.searchParams.get('stage') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const archived = url.searchParams.get('archived');
    const project = (url.searchParams.get('project') ?? '').trim();
    const limit = Math.min(200, Math.max(1, Math.floor(Number(url.searchParams.get('limit')) || 50)));
    const offset = Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0));
    const all = tickets
      .list({ botId: bot, ...(stage.length ? { stage } : {}), ...(archived === '0' || archived === 'false' ? { archived: false } : archived === '1' || archived === 'true' ? { archived: true } : {}) })
      .filter((t) => !project || (project === 'none' ? !t.projectId : t.projectId === project))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
    const items = all.slice(offset, offset + limit).map(ticketRow);
    return { items, next_offset: offset + limit < all.length ? offset + limit : null };
  }
  /** GET /threads/:key: a Thread, the tickets subscribed to it and what was said there lately. */
  function threadRoute(key) {
    const th = tickets.thread(key);
    const parsed = parseThreadKey(key);
    if (!th && !parsed) return { ok: false, reason: 'no such thread' };
    // The panel as a whole holds its topics (`panel:<sessionId>:<root>`).
    const whole = isPanelThread(key) && !panelTopicOf(key);
    const recent = store
      .messages({ limit: 2000 })
      .filter((m) => m.thread === key || (whole && String(m.thread ?? '').startsWith(`${key}:`)))
      .slice(-10)
      .map((m) => ({ at: m.at, from: m.from, to: m.to, ...(m.who ? { who: m.who } : {}), text: clip(String(m.text ?? ''), 300).text }));
    return { key, label: th?.label ?? threadLabel(key), kind: th?.kind ?? parsed?.kind ?? '', tickets: tickets.subscribers(key).map(ticketRow), recent };
  }
  const ticketOr404 = (id) => {
    const t = tickets.get(String(id ?? ''));
    if (!t) throw new Error('no such task');
    return t;
  };
  /**
   * GET /needs: the person's requests, in card-number order (`status` filters: waiting,working,…; `project`: a project's id, or `none`).
   * Every filter applies before the page is cut, so a match is found however old it is: `q` (words that must all be in
   * the card's reference, title or description, any case), `from` and `to` (filed at or after `from` and before `to`,
   * in ms: the panel sends the days of the person's own calendar) and `archived` (`1`: the archived cards only, `all`:
   * those too; otherwise only the cards on the board).
   */
  async function needList(url) {
    const want = (url.searchParams.get('status') ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const pendingReview = await pendingReviewNeedIds();
    const review = url.searchParams.get('review') === '1';
    const limit = Math.min(300, Math.max(1, Math.floor(Number(url.searchParams.get('limit')) || 100)));
    const offset = Math.max(0, Math.floor(Number(url.searchParams.get('offset')) || 0));
    const project = (url.searchParams.get('project') ?? '').trim();
    const inProject = (n) => !project || (project === 'none' ? !projectOfNeed(n) : n.projectId === project);
    const archived = (url.searchParams.get('archived') ?? '').trim();
    const shelved = (n) => (archived === 'all' ? true : archived === '1' || archived === 'true' ? Boolean(n.archivedAt) : !n.archivedAt);
    const at = (key) => {
      const v = Number(url.searchParams.get(key));
      return Number.isFinite(v) && v > 0 ? v : 0;
    };
    const from = at('from');
    const to = at('to');
    const filed = (n) => (!from || n.createdAt >= from) && (!to || n.createdAt < to);
    const words = (url.searchParams.get('q') ?? '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 10);
    const says = (n) => {
      if (!words.length) return true;
      const text = `${cardRefOf(n)}\n${n.title}\n${n.description ?? ''}`.toLowerCase();
      return words.every((w) => text.includes(w));
    };
    // Issue #125: a card whose PR awaits the person's 通过审核 (待审核) is in 等你处理, though its status is done.
    const wanted = (r) => !want.length || (r.pendingReview ? want.includes('waiting') || want.includes('failed') : want.includes(r.status));
    const rows = needs
      .list()
      .filter((n) => shelved(n) && inProject(n) && filed(n) && says(n))
      .map((n) => ({ ...needRow(n), ...(pendingReview.has(n.id) ? { pendingReview: true } : {}) }))
      .filter((r) => wanted(r) && (!review || r.review))
      .sort(byCardNumber);
    return { items: rows.slice(offset, offset + limit), next_offset: offset + limit < rows.length ? offset + limit : null };
  }
  /**
   * The rail's numbers for the person's requests: how many are in To do (filed, no task yet), how
   * many are being worked on, how many wait for them (a question, or not done: the board's first
   * group), how many are done but not yet read (待审核, Bots 0.28), and — whatever their column — how
   * many cards are on the board at all (`total`, every need not archived, To do cards included).
   */
  function needCounts(pendingReview) {
    const out = { waiting: 0, working: 0, todo: 0, total: 0, review: 0 };
    const pending = pendingReview instanceof Set ? pendingReview : null;
    try {
      for (const n of needs.list()) {
        if (n.archivedAt) continue; // An archived card is off the board, so it leaves the count.
        out.total += 1;
        const st = needStatusOf(n).status;
        // Issue #125: a card whose PR awaits the person's 通过审核 (待审核) is in 等你处理 too.
        if (pending?.has(n.id) || st === 'waiting' || st === 'failed') out.waiting += 1;
        else if (st === 'working') out.working += 1;
        else if (st === 'todo') out.todo += 1;
        else if (awaitingReview(n, st)) out.review += 1;
      }
    } catch {
      // The rail does without.
    }
    return out;
  }
  /** Routes with a path parameter: `tickets/<id>[/<action>]`, `needs/<id>[/<action>]`, `threads/<key>` (the key URI-encoded). */
  const paramRoutes = {
    needs: {
      get: (rest) => {
        // Everything said about it, for its page to show as one thread.
        if (rest.length === 2 && rest[1] === 'history') {
          const n = needOr404(rest[0]);
          return { id: n.id, items: needHistory(n) };
        }
        if (rest.length !== 1) throw new Error('no such route');
        return needView(needOr404(rest[0]));
      },
      post: async (rest, body) => {
        // A card filed on the board (Bots 0.12).
        if (rest.length === 1 && rest[0] === 'create') {
          const { need, startError } = await createCard({ title: body.title, description: body.description, projectId: String(body.projectId ?? ''), assignee: String(body.assignee ?? ''), start: body.start !== false, after: body.after ?? [], images: body.images, files: body.files });
          return { ok: true, ...needView(need), ...(startError ? { startError } : {}) };
        }
        const [id, action] = rest;
        const n = needOr404(id);
        switch (action) {
          case 'rename': {
            const next = needs.rename(n.id, body.title);
            if (!next) throw new Error('a need needs a title');
            return { ok: true, ...needView(next) };
          }
          case 'viewed': {
            const { status } = needStatusOf(n);
            if (awaitingReview(n, status)) needs.markViewed(id, body.completion);
            return { ok: true, review: awaitingReview(n, status) };
          }
          case 'drop':
            return { ok: true, ...needView(dropNeed(n, 'user')) };
          // Bots 0.24 (the phone's board): the dispatcher's `bot_need merge`, for the person.
          case 'merge': {
            const into = needByRef(body.into);
            if (!into) throw new Error(`no card ${String(body.into ?? '').trim() || '(give `into`: the card that stays)'}`);
            if (into.id === n.id) throw new Error('a card cannot be merged into itself');
            return { ok: true, ...needView(needs.merge(n.id, into.id)) };
          }
          // Bots 0.12: hand a card in To do (or a dropped one) out, mark one done, change what it says or where it is filed.
          case 'start': {
            const st = needStatusOf(n).status;
            // A card in To do, one dropped, or one whose tasks all paused can start again (it is not finished).
            if (st !== 'todo' && st !== 'stopped' && st !== 'paused') throw new Error(`this card is ${st} already: only one in To do, dropped or paused starts; carry it on in the chat, or reply to its task`);
            // No one named (a card dragged to In progress): whoever it was filed for takes it (0.27.2).
            return { ok: true, ...needView(await startCard(n, body?.assignee !== undefined ? String(body.assignee ?? '') : (n.startWith ?? ''))) };
          }
          case 'done':
            return { ok: true, ...needView(finishNeed(n, 'user')) };
          case 'save': {
            // Checked first, so a change that is refused changes nothing.
            if (body.title !== undefined && !clampNeedTitle(body.title)) throw new Error('a card needs a title');
            if (body.description !== undefined && String(body.description ?? '').length > MAX_DESCRIPTION) throw new Error(`a description is at most ${MAX_DESCRIPTION} characters`);
            const p = body.projectId !== undefined && String(body.projectId ?? '').trim() ? projectByRef(body.projectId) : undefined;
            // What it waits for (Bots 0.13), checked before anything changes too.
            if (body.after !== undefined) checkAfter(n, body.after);
            if (body.startWith !== undefined) startWithOf(body.startWith);
            // The images and files it goes out with: those given replace its own.
            const attach = {
              ...(body.images !== undefined ? { images: imageRefs(body.images).map((r) => r.attachmentId) } : {}),
              ...(body.files !== undefined ? { files: savedCardFiles(n, body.files, body.projectId !== undefined ? p : projectOfNeed(n)) } : {}),
            };
            if (body.title !== undefined) needs.rename(n.id, body.title);
            if (body.description !== undefined) needs.describe(n.id, body.description);
            if (body.images !== undefined || body.files !== undefined) needs.attach(n.id, attach);
            if (body.projectId !== undefined) fileNeed(needs.get(n.id), p);
            // A waiting card that did not start is tried again now: what kept it may be what changed.
            startFailed.delete(n.id);
            if (body.after !== undefined || body.startWith !== undefined) waitCard(needs.get(n.id), { after: body.after, startWith: body.startWith });
            scheduleWaiting();
            return { ok: true, ...needView(needs.get(n.id)) };
          }
          // Put a card that is done, dropped, canceled or paused away, off the board; and back.
          case 'archive':
            if (!ARCHIVABLE.includes(needStatusOf(n).status)) throw new Error('only a card that is done, dropped, canceled or paused can be archived: this one is not finished');
            return { ok: true, ...needView(needs.archive(n.id)) };
          case 'unarchive':
            return { ok: true, ...needView(needs.unarchive(n.id)) };
          // The person writes on its page: to its one live task, else to the dispatcher.
          case 'message': {
            const p = projectOfNeed(n);
            const sent = await cardPageSend(n, body.text, { images: imageRefs(body.images), files: resolveFiles(cardFolder(p), body.files) });
            return { ok: true, ...needView(needs.get(n.id)), sentTo: sent.ticket ? { ticket: sent.ticket } : { bot: sent.bot } };
          }
          default:
            throw new Error('no such route');
        }
      },
    },
    tickets: {
      get: async (rest) => {
        // The steps a running task's conversation has taken, for its page's unfoldable process block.
        if (rest.length === 2 && rest[1] === 'process') return ticketProcess(ticketOr404(rest[0]));
        if (rest.length !== 1) throw new Error('no such route');
        return ticketView(ticketOr404(rest[0]));
      },
      post: async (rest, body) => {
        const [id, action] = rest;
        const t = ticketOr404(id);
        switch (action) {
          case 'stop':
            return { ok: true, ...ticketView(endTicket(t, { by: 'user', outcome: 'stopped' })) };
          case 'cancel':
            return { ok: true, ...ticketView(cancelTicket(t, { by: 'user' })) };
          case 'close':
            return { ok: true, ...ticketView(endTicket(t, { by: 'user', outcome: 'done' })) };
          case 'retry':
            return { ok: true, ...ticketView(await retryTicket(t)) };
          case 'message':
            return { ok: true, ...ticketView(await taskPageSend(t, body.text, { images: imageRefs(body.images), files: resolveFiles(ticketFolder(t), body.files) })) };
          default:
            throw new Error('no such route');
        }
      },
    },
    threads: {
      get: (rest) => threadRoute(rest.join('/')),
    },
    // `chat/<bot>/process` (issue #93): the run behind the activity line above a chat's composer.
    chat: {
      get: async (rest, url) => {
        if (rest.length !== 2 || rest[1] !== 'process') throw new Error('no such route');
        const bot = store.find(rest[0]) ?? store.get(rest[0]);
        if (!bot) throw new Error('no such bot');
        return chatProcess(bot, url);
      },
    },
    // `asks/<id>/answer`: the panel answers a bot's question (state `asks`).
    asks: {
      post: (rest, body) => {
        if (rest.length !== 2 || rest[1] !== 'answer') throw new Error('no such route');
        return answerAsk(rest[0], body);
      },
    },
  };
  /** One request as the web server would route it (also for tests): exact routes, then the parameter ones. */
  async function request(method, path, body = {}) {
    const url = new URL(path, 'http://localhost');
    const rel = url.pathname.startsWith(`${R}/`) ? url.pathname.slice(R.length + 1) : url.pathname.replace(/^\//, '');
    const exact = routes[rel];
    if (exact) return method === 'GET' ? exact.get(url) : exact.post(body);
    const [head, ...parts] = rel.split('/');
    const route = paramRoutes[head];
    if (!route) throw new Error('no such route');
    const rest = head === 'threads' ? [decodeURIComponent(parts.join('/'))] : parts.map((p) => decodeURIComponent(p));
    if (method === 'GET' && route.get) return route.get(rest, url);
    if (method === 'POST' && route.post) return route.post(rest, body);
    throw new Error('no such route');
  }
  /** The ticket settings or the dispatcher mode changed: slots, router homes and the queue follow. */
  function settingsChanged() {
    slots.setMax(settings.get().tickets.maxWorking);
    reapply();
    void pump();
  }

  /**
   * Every route goes to Harness's web server (the panel) and to the phone port (the app), which then listens;
   * one marked `panelOnly` to the first alone.
   */
  const mountRoutes = (scope) => {
    if (!scope.webServer?.register) return;
    // Local viewer credentials belong to the authenticated Web panel only, never mobile
    // or bot tools. The allowed origin comes from the listener, never a caller's payload.
    webHost = scope.webServer;
    scope.effect(() => {
      const server = scope.webServer;
      const remove = server.register({
        kind: 'exact', path: `${R}/local-artifacts/view`,
        handler: (req, res, peer) => {
          if (!viewerAllowed(server, desktop, req.headers, peer)) {
            res.statusCode = 403;
            res.end();
            return;
          }
          return postJson(req, res, async ({ id }) => {
            try {
              const instance = await local();
              return await instance.view(id);
            }
            catch { return { ok: false, reason: 'local-artifact-unavailable' }; }
          }, 1024);
        },
      });
      return () => {
        if (webHost === server) webHost = null;
        if (typeof remove === 'function') remove();
      };
    });
    const targets = [scope.webServer, mobile.registry];
    const web = { register: (route, panelOnly = false) => {
      // What comes through Harness's server is the panel, shown somewhere: noted, so the phone is not buzzed meanwhile.
      const seen = { ...route, handler: (req, res) => ((panelSeenAt = nowMs()), route.handler(req, res)) };
      const offs = (panelOnly ? targets.slice(0, 1) : targets).map((t) => t.register(t === scope.webServer ? seen : route));
      return () => offs.forEach((off) => typeof off === 'function' && off());
    } };
    for (const head of Object.keys(paramRoutes)) {
      scope.effect(() =>
        web.register({
          kind: 'prefix',
          path: `${R}/${head}`,
          handler: (req, res) => {
            const url = new URL(req.url ?? '/', 'http://localhost');
            if (req.method === 'GET') return serveJson(res, () => request('GET', `${url.pathname}${url.search}`));
            if (req.method === 'POST') return postJson(req, res, (body) => request('POST', url.pathname, body));
            res.statusCode = 405;
            res.end();
          },
        }),
      );
    }
    for (const [path, route] of Object.entries(routes)) {
      scope.effect(() =>
        web.register({
          kind: 'exact',
          path: `${R}/${path}`,
          handler: (req, res) => {
            const url = new URL(req.url ?? '/', 'http://localhost');
            if (req.method === 'GET' && route.get) return serveJson(res, () => route.get(url));
            if (route.post) return postJson(req, res, route.post, route.limit, route.label);
            res.statusCode = 405;
            res.end();
          },
        }, route.panelOnly),
      );
    }
    scope.effect(() => web.register({ kind: 'prefix', path: `${R}/avatar`, handler: (req, res) => serveAvatar(dir, req, res) }));
    scope.effect(() => web.register({ kind: 'prefix', path: `${R}/image`, handler: (req, res) => serveImage(req, res) }));
    scope.effect(() => web.register({ kind: 'prefix', path: `${R}/delivered`, handler: (req, res) => serveDelivered(req, res) }));
    scope.effect(() => web.register({ kind: 'exact', path: `${R}/referenced`, handler: (req, res) => serveReferenced(req, res) }));
    scope.effect(() => web.register({ kind: 'prefix', path: `${R}/logo`, handler: (req, res) => serveLogo(req, res) }));
    // The event stream is the phone's only (Harness's server may hold a response back).
    scope.effect(() => mobile.registry.register({ kind: 'exact', path: `${R}/events`, handler: (req, res) => serveEvents(req, res) }));
    scope.effect(() => {
      void mobile.start().catch((error) => ctx.logger?.warn?.(`bots: the phone port: ${error?.message ?? error}`));
      return () => void mobile.stop();
    });
  };

  if (typeof ctx.inject === 'function') ctx.inject(['webServer'], mountRoutes);
  else if (ctx.webServer) mountRoutes({ webServer: ctx.webServer, effect: (fn) => ctx.effect(fn) });

  /**
   * `${R}/image/<attachment id>`: an image of a message (Bots 0.17), read from Harness's attachment store,
   * which verifies the bytes against the reference. Only images a message here named are served.
   */
  async function serveImage(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const ref = images.get(decodeURIComponent(url.pathname.slice(`${R}/image/`.length)));
    const att = attachmentStore();
    let data;
    try {
      if (!ref || typeof att?.readImage !== 'function') throw new Error('no such image');
      data = (await att.readImage(ref)).data;
    } catch {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.statusCode = 200;
    res.setHeader('content-type', ref.mediaType);
    res.setHeader('content-length', String(data.byteLength));
    // An attachment never changes under its id.
    res.setHeader('cache-control', 'private, max-age=31536000, immutable');
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.method === 'HEAD') return void res.end();
    res.end(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  }

  /**
   * `${R}/delivered/<session>/<seq>/<index>`: a file a bot handed over (Bots 0.22), downloaded from where
   * it is now. Only a file the timeline or a task's report recorded from Harness's `deliverables/presented`
   * event, by where Harness recorded it, is served; one that is gone (or no file now) is a 404 (`sendFile`).
   */
  function serveDelivered(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    let found;
    try {
      const [sid, seq, index, ...rest] = url.pathname.slice(`${R}/delivered/`.length).split('/').map((p) => decodeURIComponent(p));
      if (rest.length || !/^\d{1,15}$/.test(seq ?? '') || !/^\d{1,6}$/.test(index ?? '')) throw new Error('bad address');
      found = findDelivered(sid, Number(seq), Number(index));
    } catch {
      found = undefined;
    }
    sendFile(req, res, found?.path, found?.name);
  }

  /**
   * `${R}/referenced?path=<full path>` (Bots 0.25.3): a file of this computer that a person's message or a task
   * references (`files`), downloaded from where it is now, as a handed-over file is. Only a path a logged message or a
   * task names is served (the phone shows those as chips and opens them); any other path, or one that is no file now,
   * is a 404.
   */
  function serveReferenced(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.searchParams.get('path') ?? '';
    const ok = path && isAbsolute(path) && !/[\0\r\n]/.test(path) && isReferenced(path);
    sendFile(req, res, ok ? path : undefined, basename(path));
  }
  /** Whether a logged message or a task references the file at `path` (its real, full path as kept). */
  function isReferenced(path) {
    const names = (list) => Array.isArray(list) && list.some((f) => f?.path === path);
    return Boolean(store.findMessage((m) => names(m.files))) || tickets.list().some((t) => names(t.files));
  }

  /**
   * A file of this computer as a download (`delivered`, `referenced`): never shown as a page of this origin. Its ETag
   * is its size and time of change: the phone keeps a file it downloaded and asks with `If-None-Match` before
   * downloading it again (Bots 0.24.1); a 304 says its copy is the file as it is now. No `path`, or no file there now:
   * a 404.
   */
  function sendFile(req, res, path, name) {
    let size = 0;
    let etag = '';
    try {
      const st = path ? statSync(path) : null;
      if (!st?.isFile()) throw new Error('no such file');
      size = st.size;
      etag = `"${st.size.toString(36)}-${Math.trunc(st.mtimeMs).toString(36)}"`;
    } catch {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader('etag', etag);
    // Kept, then asked about each time: the file can change where it is.
    res.setHeader('cache-control', 'private, no-cache');
    res.setHeader('x-content-type-options', 'nosniff');
    const asked = String(req.headers?.['if-none-match'] ?? '').split(',').map((t) => t.trim().replace(/^W\//, ''));
    if (asked.includes(etag) || asked.includes('*')) {
      res.statusCode = 304;
      return void res.end();
    }
    res.statusCode = 200;
    res.setHeader('content-type', 'application/octet-stream');
    res.setHeader('content-length', String(size));
    // Always a download: the file is never shown as a page of this origin.
    res.setHeader('content-disposition', attachmentHeader(name || basename(path)));
    if (req.method === 'HEAD') return void res.end();
    const stream = createReadStream(path);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  /**
   * `${R}/events` (Bots 0.24): what changed, as server-sent events, so the phone need not poll over SSH.
   * `activity` (activityView) when what runs changes, checked every second; `state` with a stamp when the state
   * the panel shows changes, checked every 3 s (the app then fetches `state`); `message` at once when a message is
   * logged or changed, with the bots whose chats show it (`chat`, else `from` and `to`) and its thread. A comment
   * every 25 s keeps the connection (and the SSH channel under it) open.
   */
  function serveEvents(req, res, { activityMs = 1000, stateMs = 3000, pingMs = 25_000 } = deps.events ?? {}) {
    if (req.method !== 'GET') {
      res.statusCode = 405;
      return void res.end();
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
    let open = true;
    const send = (type, data) => {
      if (open) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('hello', { at: nowMs(), botsVersion: VERSION });
    let lastActivity = '';
    const activityTick = () => {
      try {
        const { at, ...rest } = activityView();
        const key = JSON.stringify(rest);
        if (key !== lastActivity) {
          lastActivity = key;
          send('activity', { at, ...rest });
        }
      } catch {}
    };
    let lastStamp = '';
    let stamping = false;
    const stateTick = async () => {
      if (stamping) return;
      stamping = true;
      try {
        const { at: _at, ...rest } = await routes.state.get();
        const stamp = createHash('sha256').update(JSON.stringify(rest)).digest('base64url').slice(0, 16);
        if (stamp !== lastStamp) {
          lastStamp = stamp;
          send('state', { stamp, version: rest.version, messageCount: rest.messageCount });
        }
      } catch {
      } finally {
        stamping = false;
      }
    };
    const offMessage = store.onMessage((m) => {
      const bots = [...new Set((m.chat ? [m.chat] : [m.from, m.to]).filter((x) => typeof x === 'string' && x && store.get(x)))];
      send('message', { id: m.id, bots, ...(m.topic ? { topic: m.topic } : {}), ...(m.movedTo ? { movedTo: m.movedTo } : {}) });
    });
    activityTick();
    void stateTick();
    const timers = [setInterval(activityTick, activityMs), setInterval(() => void stateTick(), stateMs), setInterval(() => open && res.write(': ping\n\n'), pingMs)];
    const stop = () => {
      if (!open) return;
      open = false;
      timers.forEach(clearInterval);
      offMessage();
    };
    req.on('close', stop);
    res.on('close', stop);
    res.on('error', stop);
  }

  /** For tests: which per-Session records this process still keeps for `sessionId`. */
  const tracked = (sessionId) => ({ trigger: trigger.has(sessionId), answered: answered.has(sessionId), turn: turnState.has(sessionId), delivered: deliveredIds.has(sessionId), history: historyRead.has(sessionId) });
  return { mobile, store, discussions, library, state, deliver, install, reconcile, installed, routes, needs, projects, prApprovals, channels, memory, ledger, topics, settings, newTopic, dream, sweep, serveDelivered, serveReferenced, userSend: async (...a) => (await userSend(...a)).sessionId, panelSend: userSend, openTasks, codexSync, finishTask, tickets, slots, pump, botOfSession, request, ticketView, ticketUpkeep, watch, startup, recoverTickets, tracked, migrateTeams };
}

function serveAvatar(dir, req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const id = decodeURIComponent(url.pathname.slice(`${R}/avatar/`.length));
  const file = join(dir, 'avatars', id);
  let size = 0;
  let type = 'image/png';
  try {
    if (!/^bot-[a-z0-9]+$/.test(id)) throw new Error('bad id');
    size = statSync(file).size;
    type = readSmall(`${file}.type`) || type;
  } catch {
    res.statusCode = 404;
    res.end();
    return;
  }
  res.statusCode = 200;
  res.setHeader('content-type', type);
  res.setHeader('content-length', String(size));
  res.setHeader('cache-control', 'private, max-age=31536000, immutable');
  if (req.method === 'HEAD') return void res.end();
  createReadStream(file).pipe(res);
}

const LOGO_DIR = fileURLToPath(new URL('./logos/', import.meta.url));
/** The Bots version this process loaded: the panel compares it with its own, to say when Harness needs a restart. */
const VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? '');
  } catch {
    return '';
  }
})();

/** `${R}/logo/<name>.png`: an app logo shipped with the plugin. */
export function serveLogo(req, res) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const m = /^([a-z0-9-]+)\.png$/.exec(decodeURIComponent(url.pathname.slice(`${R}/logo/`.length)));
  const file = m && isLogoName(m[1]) ? join(LOGO_DIR, `${m[1]}.png`) : '';
  let size = 0;
  try {
    if (!file) throw new Error('bad name');
    size = statSync(file).size;
  } catch {
    res.statusCode = 404;
    res.end();
    return;
  }
  res.statusCode = 200;
  res.setHeader('content-type', 'image/png');
  res.setHeader('content-length', String(size));
  res.setHeader('cache-control', 'public, max-age=86400');
  if (req.method === 'HEAD') return void res.end();
  createReadStream(file).pipe(res);
}

function readSmall(path) {
  try {
    return statSync(path).size < 100 ? readFileSync(path, 'utf8').trim() : '';
  } catch {
    return '';
  }
}

function postJson(req, res, produce, limit = MAX_BODY, label = 'request') {
  const type = String(req.headers?.['content-type'] ?? '');
  if (req.method !== 'POST' || !/^application\/json\b/i.test(type)) {
    res.statusCode = req.method === 'POST' ? 415 : 405;
    res.end();
    return;
  }
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
  });
  req.on('end', () => {
    serveJson(res, () => {
      if (size > limit) return { ok: false, reason: limit > MAX_BODY ? `${label} is too large` : 'request too large' };
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        return { ok: false, reason: 'bad-request' };
      }
      return produce(body && typeof body === 'object' ? body : {});
    });
  });
}

function serveJson(res, produce) {
  Promise.resolve()
    .then(produce)
    .then((body) => {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify(body));
    })
    .catch((error) => {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, reason: error?.message ?? 'error' }));
    });
}
