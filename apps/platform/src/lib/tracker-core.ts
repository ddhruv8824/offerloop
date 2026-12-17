/**
 * The Tracker's rules: one card per job, each with a timeline. Pure functions on a TrackerState,
 * used by the server (which keeps the Tracker in its tables and is the one that saves) and by
 * the browser (which applies the same change straight away, so the board answers instantly,
 * then takes the server's copy).
 *
 * Email updates (from a Gmail scan) are applied like this:
 *  - high confidence + matched card + moves forward → card moves, with an undo
 *  - low confidence or no matching card            → a suggestion the user confirms
 *  - same or earlier status                        → logged on the timeline only
 */
import { isNoise, type Confidence, type EmailKind } from "./email-classifier";
import { getCompany, JOBS, TRACKER } from "./sample-data";
import { STATUS_ORDER, type ApplicationStatus } from "./types";

export const STATUS_LABEL: Record<ApplicationStatus, string> = {
  saved: "Saved",
  applied: "Applied",
  in_review: "In review",
  assessment: "Assessment",
  interview: "Interviewing",
  offer: "Offer",
  rejected: "Rejected",
};

export type EventSource = "you" | "email" | "workflow" | "sample";

export interface TrackerEvent {
  id: string;
  at: string;
  text: string;
  source: EventSource;
  from?: ApplicationStatus;
  to?: ApplicationStatus;
  evidence?: string;
  /** The Gmail message an email event came from — for "Open in Gmail". */
  messageId?: string;
  undone?: boolean;
}

export interface TrackerCard {
  id: string;
  title: string;
  company: string;
  companySlug?: string;
  jobId?: string;
  url?: string;
  source?: string;
  status: ApplicationStatus;
  createdAt: string;
  updatedAt: string;
  matchScore?: number;
  resumeVersion?: string;
  practiceScore?: number;
  nextStep?: string;
  notes?: string;
  sample?: boolean;
  events: TrackerEvent[];
}

/** One classified email, as a Gmail scan finds it (no body). */
export interface InboxDetection {
  messageId: string;
  date: string;
  from: string;
  subject: string;
  kind: EmailKind;
  confidence: Confidence;
  evidence: string;
}

export interface Suggestion {
  detection: InboxDetection;
  cardId?: string;
  reason: "low-confidence" | "no-match";
}

export interface TrackerState {
  /** Newest first. */
  cards: TrackerCard[];
  /** Every email a scan has looked at (oldest first), so it isn't fetched again. */
  processedEmails: string[];
  suggestions: Suggestion[];
  lastScanAt?: string;
  seeded?: boolean;
}

/** Where times and new ids come from (the clock and random ids; fixed ones in tests). */
export interface TrackerEnv {
  now(): string;
  id(): string;
}

export const defaultEnv: TrackerEnv = {
  now: () => new Date().toISOString(),
  id: () => {
    try {
      return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    } catch {
      return Math.random().toString(36).slice(2, 10);
    }
  },
};

/** Emails remembered as looked at (the newest). */
export const MAX_PROCESSED = 2000;

export const emptyTracker = (): TrackerState => ({ cards: [], processedEmails: [], suggestions: [] });

/* ── Changes the person makes (the browser sends these to the server) ── */

export type TrackerOp =
  | { op: "add"; card: { id: string; title: string; company: string; url?: string; status: ApplicationStatus; jobId?: string; source?: string; matchScore?: number } }
  | { op: "move"; cardId: string; to: ApplicationStatus }
  | { op: "notes"; cardId: string; notes: string }
  | { op: "remove"; cardId: string }
  | { op: "clear-samples" }
  | { op: "undo"; cardId: string; eventId: string }
  | { op: "accept"; messageId: string; cardId: string }
  | { op: "dismiss"; messageId: string };

export function applyOp(s: TrackerState, op: TrackerOp, env: TrackerEnv = defaultEnv): TrackerState {
  switch (op.op) {
    case "add":
      return addCard(s, op.card, env);
    case "move":
      return moveCard(s, op.cardId, op.to, env);
    case "notes":
      return { ...s, cards: s.cards.map((c) => (c.id === op.cardId ? { ...c, notes: op.notes } : c)) };
    case "remove":
      return { ...s, cards: s.cards.filter((c) => c.id !== op.cardId), suggestions: s.suggestions.filter((x) => x.cardId !== op.cardId) };
    case "clear-samples":
      return { ...s, cards: s.cards.filter((c) => !c.sample), suggestions: s.suggestions.filter((x) => !x.cardId?.startsWith("sample-")) };
    case "undo":
      return undoEvent(s, op.cardId, op.eventId, env);
    case "accept":
      return acceptSuggestion(s, op.messageId, op.cardId, env);
    case "dismiss":
      return { ...s, suggestions: s.suggestions.filter((x) => x.detection.messageId !== op.messageId) };
  }
}

/* ── Card actions ─────────────────────────────────────── */

export function sampleCards(env: TrackerEnv = defaultEnv): TrackerCard[] {
  const daysAgoIso = (n: number) => new Date(Date.parse(env.now()) - n * 86_400_000).toISOString();
  return TRACKER.map((t) => {
    const job = JOBS.find((j) => j.id === t.jobId)!;
    const company = getCompany(job.companySlug)!;
    const at = daysAgoIso(t.updatedDaysAgo);
    return {
      id: `sample-${t.jobId}`,
      title: job.title,
      company: company.name,
      companySlug: company.slug,
      jobId: job.id,
      source: job.source,
      status: t.status,
      createdAt: at,
      updatedAt: at,
      matchScore: job.matchScore,
      resumeVersion: t.resumeVersion,
      practiceScore: t.practiceScore,
      nextStep: t.nextStep,
      sample: true,
      events: [{ id: env.id(), at, text: `Added as ${STATUS_LABEL[t.status]} (sample card)`, source: "sample", to: t.status }],
    };
  });
}

/** What a new Tracker starts with: the sample cards. */
export const startingTracker = (env: TrackerEnv = defaultEnv): TrackerState => ({ ...emptyTracker(), cards: sampleCards(env), seeded: true });

export function addCard(
  s: TrackerState,
  input: {
    id?: string;
    title: string;
    company: string;
    url?: string;
    status: ApplicationStatus;
    jobId?: string;
    source?: string;
    matchScore?: number;
    /** Set when a workflow adds the card: its name, shown on the card's timeline. */
    byWorkflow?: string;
  },
  env: TrackerEnv = defaultEnv,
): TrackerState {
  const at = env.now();
  const job = input.jobId ? JOBS.find((j) => j.id === input.jobId) : undefined;
  const card: TrackerCard = {
    id: input.id ?? env.id(),
    title: input.title.trim(),
    company: input.company.trim(),
    companySlug: job?.companySlug,
    jobId: input.jobId,
    url: input.url?.trim() || undefined,
    source: input.source,
    status: input.status,
    matchScore: input.matchScore ?? job?.matchScore,
    createdAt: at,
    updatedAt: at,
    events: [
      input.byWorkflow
        ? { id: env.id(), at, text: `Added by your workflow “${input.byWorkflow}”`, source: "workflow", to: input.status }
        : { id: env.id(), at, text: `Added as ${STATUS_LABEL[input.status]}`, source: "you", to: input.status },
    ],
  };
  if (s.cards.some((c) => c.id === card.id)) return s;
  return { ...s, cards: [card, ...s.cards] };
}

/** A workflow's jobs, added as Saved cards (jobs already on the board by link are left alone). */
export function addWorkflowJobs(
  s: TrackerState,
  jobs: { title: string; company: string; url: string; source?: string; score?: number }[],
  workflowName: string,
  env: TrackerEnv = defaultEnv,
): { state: TrackerState; added: number } {
  const existing = new Set(s.cards.map((c) => c.url).filter(Boolean));
  let state = s;
  let added = 0;
  for (const job of jobs) {
    if (existing.has(job.url)) continue;
    state = addCard(state, { title: job.title, company: job.company, url: job.url, status: "saved", source: job.source, matchScore: job.score, byWorkflow: workflowName }, env);
    existing.add(job.url);
    added++;
  }
  return { state, added };
}

/** What the job agent did with one approved Hirist job (see lib/apply-queue.ts). */
export interface AgentApplyResult {
  title: string;
  company: string;
  url: string;
  status: "applied" | "already_applied" | "needs_input" | "skipped" | "failed";
  message?: string;
  workflowName: string;
}

/**
 * Put a job agent result on the Tracker: applied jobs move to Applied (the card is created
 * if the job wasn't tracked yet); jobs that need the person get a card with a next step.
 */
export function recordAgentResult(s: TrackerState, result: AgentApplyResult, env: TrackerEnv = defaultEnv): TrackerState {
  const at = env.now();
  const existing = s.cards.find((c) => c.url && c.url === result.url);
  const applied = result.status === "applied" || result.status === "already_applied";
  const text =
    result.status === "applied" ? "Applied on Hirist by your job agent"
    : result.status === "already_applied" ? "Your job agent found you'd already applied on Hirist"
    : result.status === "needs_input" ? `Your job agent couldn't finish on Hirist: ${result.message ?? "it needs you"}`
    : result.status === "skipped" ? `Not applied by your job agent: ${result.message ?? "not a one-click Hirist job"}`
    : `Your job agent couldn't apply: ${result.message ?? "something went wrong"}`;
  const nextStep = result.status === "needs_input" ? "Finish applying on Hirist" : result.status === "skipped" ? "Apply on the company's site" : undefined;

  if (!existing) {
    // Only jobs that were (or should be) applied for earn a new card; failures stay off the board.
    if (result.status === "failed") return s;
    const status: ApplicationStatus = applied ? "applied" : "saved";
    const card: TrackerCard = {
      id: env.id(),
      title: result.title,
      company: result.company,
      url: result.url,
      source: "Hirist",
      status,
      createdAt: at,
      updatedAt: at,
      nextStep,
      events: [{ id: env.id(), at, text: `${text} (workflow “${result.workflowName}”)`, source: "workflow", to: status }],
    };
    return { ...s, cards: [card, ...s.cards] };
  }
  const move = applied && movesForward(existing.status, "applied");
  const event: TrackerEvent = move
    ? { id: env.id(), at, text, source: "workflow", from: existing.status, to: "applied" }
    : { id: env.id(), at, text, source: "workflow" };
  return {
    ...s,
    cards: s.cards.map((c) =>
      c.id === existing.id
        ? { ...c, status: move ? "applied" : c.status, updatedAt: move ? at : c.updatedAt, nextStep: nextStep ?? c.nextStep, events: [...c.events, event] }
        : c,
    ),
  };
}

function moveCard(s: TrackerState, cardId: string, to: ApplicationStatus, env: TrackerEnv): TrackerState {
  const at = env.now();
  return {
    ...s,
    cards: s.cards.map((c) =>
      c.id === cardId && c.status !== to
        ? { ...c, status: to, updatedAt: at, events: [...c.events, { id: env.id(), at, text: `Moved to ${STATUS_LABEL[to]}`, source: "you", from: c.status, to }] }
        : c,
    ),
  };
}

/** Undo an automatic move: put the card back where it was, keep the history. */
function undoEvent(s: TrackerState, cardId: string, eventId: string, env: TrackerEnv): TrackerState {
  const at = env.now();
  return {
    ...s,
    cards: s.cards.map((c) => {
      const ev = c.events.find((e) => e.id === eventId);
      if (c.id !== cardId || !ev?.from || !ev.to || ev.undone) return c;
      return {
        ...c,
        status: c.status === ev.to ? ev.from : c.status,
        updatedAt: at,
        events: [
          ...c.events.map((e) => (e.id === eventId ? { ...e, undone: true } : e)),
          { id: env.id(), at, text: `Undid “${STATUS_LABEL[ev.to]}” — back to ${STATUS_LABEL[ev.from]}`, source: "you", from: ev.to, to: ev.from },
        ],
      };
    }),
  };
}

/* ── Email updates ────────────────────────────────────── */

const STATUS_FOR: Record<EmailKind, ApplicationStatus> = {
  applied: "applied",
  in_review: "in_review",
  assessment: "assessment",
  interview: "interview",
  offer: "offer",
  rejected: "rejected",
};

const rank = (s: ApplicationStatus) => STATUS_ORDER.indexOf(s);

/** Automatic moves only go forward; nothing automatic leaves Offer or Rejected. */
export function movesForward(current: ApplicationStatus, to: ApplicationStatus) {
  if (current === "rejected" || current === "offer") return false;
  return rank(to) > rank(current);
}

const STOP = new Set(["the", "a", "an", "and", "of", "for", "at", "in", "to", "ii", "i", "iii", "engineer", "developer", "senior", "junior", "role"]);
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\b(inc|ltd|llc|pvt|private|limited|technologies|technology|corp|co)\b\.?/g, "")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Which card an email is about: company name in sender/subject, plus job-title words as a tie-breaker. */
export function matchCard(det: InboxDetection, cards: TrackerCard[]): TrackerCard | undefined {
  const hay = norm(`${det.from} ${det.subject}`);
  const compactHay = hay.replace(/ /g, "");
  let best: { card: TrackerCard; score: number } | undefined;
  for (const card of cards) {
    const company = norm(card.company);
    if (company.length < 3) continue; // too short to match safely
    let score = 0;
    if (hay.includes(company) || compactHay.includes(company.replace(/ /g, ""))) score += 2;
    if (score === 0) continue;
    const titleWords = norm(card.title).split(" ").filter((w) => w.length > 2 && !STOP.has(w));
    score += titleWords.filter((w) => hay.includes(w)).length;
    if (card.status === "rejected" || card.status === "offer") score -= 0.5; // prefer open applications
    if (!best || score > best.score || (score === best.score && card.updatedAt > best.card.updatedAt)) best = { card, score };
  }
  return best?.card;
}

export interface ScanSummary {
  moved: number;
  suggested: number;
  logged: number;
}

/** `checkedIds`: every email the scan looked at, so non-job emails aren't fetched again next time. */
export function applyDetections(
  s: TrackerState,
  detections: InboxDetection[],
  checkedIds: string[] = [],
  env: TrackerEnv = defaultEnv,
): { state: TrackerState; summary: ScanSummary } {
  const summary: ScanSummary = { moved: 0, suggested: 0, logged: 0 };
  const processed = new Set(s.processedEmails);
  let cards = s.cards;
  // Drop earlier suggestions that turned out to be alerts or newsletters (rules got stricter).
  const suggestions = s.suggestions.filter((x) => !isNoise(x.detection.subject, { from: x.detection.from }));

  for (const det of detections) {
    if (processed.has(det.messageId)) continue;
    processed.add(det.messageId);
    const to = STATUS_FOR[det.kind];
    const card = matchCard(det, cards);

    if (!card) {
      suggestions.push({ detection: det, reason: "no-match" });
      summary.suggested++;
      continue;
    }
    if (det.confidence === "low") {
      suggestions.push({ detection: det, cardId: card.id, reason: "low-confidence" });
      summary.suggested++;
      continue;
    }

    const at = env.now();
    const forward = movesForward(card.status, to);
    const event: TrackerEvent = forward
      ? { id: env.id(), at, text: `Moved to ${STATUS_LABEL[to]} — email “${det.subject}”`, source: "email", from: card.status, to, evidence: det.evidence, messageId: det.messageId }
      : { id: env.id(), at, text: `Email: “${det.subject}” (${STATUS_LABEL[to]}, no change)`, source: "email", evidence: det.evidence, messageId: det.messageId };
    cards = cards.map((c) => (c.id === card.id ? { ...c, status: forward ? to : c.status, updatedAt: forward ? at : c.updatedAt, events: [...c.events, event] } : c));
    if (forward) summary.moved++;
    else summary.logged++;
  }
  checkedIds.forEach((id) => processed.add(id));
  return { state: { ...s, cards, suggestions, processedEmails: [...processed].slice(-MAX_PROCESSED), lastScanAt: env.now() }, summary };
}

/** Accept a suggestion: move the chosen card (the user decided, so any direction is fine). */
function acceptSuggestion(s: TrackerState, messageId: string, cardId: string, env: TrackerEnv): TrackerState {
  const sug = s.suggestions.find((x) => x.detection.messageId === messageId);
  if (!sug) return s;
  const to = STATUS_FOR[sug.detection.kind];
  const at = env.now();
  return {
    ...s,
    suggestions: s.suggestions.filter((x) => x !== sug),
    cards: s.cards.map((c) =>
      c.id === cardId
        ? {
            ...c,
            status: to,
            updatedAt: at,
            events: [
              ...c.events,
              { id: env.id(), at, text: `Moved to ${STATUS_LABEL[to]} — you confirmed email “${sug.detection.subject}”`, source: "email", from: c.status, to, evidence: sug.detection.evidence, messageId: sug.detection.messageId },
            ],
          }
        : c,
    ),
  };
}

export function companiesToWatch(cards: TrackerCard[]) {
  return [...new Set(cards.filter((c) => c.status !== "rejected" && c.status !== "offer").map((c) => c.company))];
}
