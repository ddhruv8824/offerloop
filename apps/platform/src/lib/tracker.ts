"use client";

import "./storage-rename";
import { useEffect, useState } from "react";
import { withBase } from "@/lib/base-path";
import { applyOp, type ScanSummary, type TrackerOp, type TrackerState } from "./tracker-core";
import type { ApplicationStatus } from "./types";

export * from "./tracker-core";

/**
 * The Tracker in the browser. It's kept in your account (the server's tables, one row per card
 * and per timeline line); this browser keeps a copy to show instantly. Each change is applied
 * here straight away and sent to the server, whose answer (the Tracker as saved) replaces the
 * copy. If the server can't be reached, the change is undone here: tracker changes need a
 * connection. Rules: lib/tracker-core.ts.
 */

const KEY = "offerloop.tracker.v1";
const EVENT = "offerloop:tracker";

/** What the server sends: the Tracker, and whether it has never been started. */
interface ServerTracker {
  state: TrackerState;
  fresh?: boolean;
}

/* ── This browser's copy ──────────────────────────────── */

function read(): TrackerState | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) return JSON.parse(raw) as TrackerState;
  } catch {
    // unreadable: wait for the server's copy
  }
  return null;
}

function write(state: TrackerState) {
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch {
    // Storage blocked: the page still shows it.
  }
  memory = state;
  window.dispatchEvent(new Event(EVENT));
}

// Used when localStorage is blocked.
let memory: TrackerState | null = null;
const current = (): TrackerState => read() ?? memory ?? { cards: [], processedEmails: [], suggestions: [] };

export function useTracker() {
  const [state, setState] = useState<TrackerState | null>(null);
  useEffect(() => {
    const sync = () => setState(current());
    sync();
    window.addEventListener(EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);
  return state;
}

/* ── Talking to the server ────────────────────────────── */

async function call(init?: RequestInit): Promise<ServerTracker> {
  const res = await fetch(withBase("/api/me/tracker"), { cache: "no-store", ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  if (!res.ok) throw new Error(`Tracker request failed (${res.status})`);
  return (await res.json()) as ServerTracker;
}

/** Fetch the account's Tracker into this browser. */
export async function refreshTracker(): Promise<void> {
  write((await call()).state);
}

/**
 * At sign-in: take the account's Tracker. A Tracker that has never been started takes this
 * browser's copy, if it has one (from before the Tracker was kept in the account), or starts
 * with the sample cards.
 */
export async function syncTracker(): Promise<void> {
  const server = await call();
  if (!server.fresh) return write(server.state);
  const local = read();
  write((await call({ method: "PUT", body: JSON.stringify({ state: local?.cards?.length ? local : null }) })).state);
}

// Changes go to the server one at a time, in the order they were made.
let queue: Promise<unknown> = Promise.resolve();

function send(op: TrackerOp) {
  write(applyOp(current(), op));
  queue = queue.then(async () => {
    try {
      write((await call({ method: "POST", body: JSON.stringify(op) })).state);
    } catch (err) {
      console.warn("[tracker] change not saved, showing the saved Tracker again:", err instanceof Error ? err.message : err);
      await refreshTracker().catch(() => undefined);
    }
  });
}

/** Take a scan's result (the server applied it): returns what it did. */
export function takeScanResult(data: { tracker?: TrackerState; summary?: ScanSummary }): ScanSummary {
  if (data.tracker) write(data.tracker);
  return data.summary ?? { moved: 0, suggested: 0, logged: 0 };
}

/* ── Card actions ─────────────────────────────────────── */

const newCardId = () => {
  try {
    return crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  } catch {
    return Math.random().toString(36).slice(2, 10);
  }
};

export function addCard(input: { title: string; company: string; url?: string; status: ApplicationStatus; jobId?: string; source?: string; matchScore?: number }) {
  const id = newCardId();
  send({ op: "add", card: { ...input, id } });
  return id;
}

/** Links already on the board, so nothing is added twice. */
export function trackedUrls(): Set<string> {
  return new Set(current().cards.map((c) => c.url).filter((u): u is string => Boolean(u)));
}

export const moveCard = (cardId: string, to: ApplicationStatus) => send({ op: "move", cardId, to });
export const setNotes = (cardId: string, notes: string) => send({ op: "notes", cardId, notes });
export const removeCard = (cardId: string) => send({ op: "remove", cardId });
export const clearSampleCards = () => send({ op: "clear-samples" });
/** Undo an automatic move: put the card back where it was, keep the history. */
export const undoEvent = (cardId: string, eventId: string) => send({ op: "undo", cardId, eventId });
/** Accept a suggestion: move the chosen card (the user decided, so any direction is fine). */
export const acceptSuggestion = (messageId: string, cardId: string) => send({ op: "accept", messageId, cardId });
export const dismissSuggestion = (messageId: string) => send({ op: "dismiss", messageId });
