"use client";

import "./storage-rename";
import { useCallback, useEffect, useState } from "react";
import { withBase } from "@/lib/base-path";
import type { CareerProfile } from "./types";

/**
 * The career profile: kept in your account (the server's tables: the profile, and your skills
 * as their own rows), with a copy in this browser to show instantly. Saving updates the copy
 * and sends it to the server; the server's profile is the one workflows and other devices use.
 */
const KEY = "offerloop.profile.v1";
const EVENT = "offerloop:profile";

/** Replace this browser's copy without telling the server (it came from the server). */
function writeLocal(profile: CareerProfile | null) {
  try {
    if (profile) localStorage.setItem(KEY, JSON.stringify(profile));
    else localStorage.removeItem(KEY);
  } catch {
    // Storage blocked (private mode): the session continues without a copy.
  }
  window.dispatchEvent(new Event(EVENT));
}

async function call(init?: RequestInit): Promise<{ profile: CareerProfile | null }> {
  const res = await fetch(withBase("/api/me/profile"), { cache: "no-store", ...init, headers: { "Content-Type": "application/json", ...init?.headers } });
  if (!res.ok) throw new Error(`Profile request failed (${res.status})`);
  return (await res.json()) as { profile: CareerProfile | null };
}

// Saves go to the server one at a time, in order.
let queue: Promise<unknown> = Promise.resolve();
let saves = 0;
function sendToServer(profile: CareerProfile | null) {
  const mine = ++saves;
  queue = queue.then(() =>
    call(profile ? { method: "PUT", body: JSON.stringify({ profile }) } : { method: "DELETE" }).then(
      // The saved profile (skills spelled as the catalogue does) — unless a newer save follows.
      (r) => mine === saves && writeLocal(r.profile),
      (err) => console.warn("[profile] not saved to your account:", err instanceof Error ? err.message : err),
    ),
  );
}

/**
 * At sign-in: take the account's profile. If the account has none yet and this browser has
 * one (from before profiles were kept in the account), it becomes the account's.
 */
export async function syncProfile(): Promise<void> {
  const { profile } = await call();
  if (profile) return writeLocal(profile);
  const local = read();
  if (local) writeLocal((await call({ method: "PUT", body: JSON.stringify({ profile: local }) })).profile);
}

function read(): CareerProfile | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as CareerProfile) : null;
  } catch {
    return null;
  }
}

/** The saved profile right now (null when there isn't one, or outside the browser). */
export function getProfile(): CareerProfile | null {
  return typeof window === "undefined" ? null : read();
}

export function saveProfile(profile: CareerProfile) {
  try {
    localStorage.setItem(KEY, JSON.stringify(profile));
  } catch {
    // Storage blocked (private mode): the session continues without persistence.
  }
  window.dispatchEvent(new Event(EVENT));
  sendToServer(profile);
}

export function clearProfile() {
  try {
    localStorage.removeItem(KEY);
  } catch {}
  window.dispatchEvent(new Event(EVENT));
  sendToServer(null);
}

/** `ready` is false until the first client read, so pages don't flash the wrong state. */
export function useProfile() {
  const [profile, setProfile] = useState<CareerProfile | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const sync = () => setProfile(read());
    sync();
    setReady(true);
    window.addEventListener(EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  const update = useCallback((next: CareerProfile) => saveProfile(next), []);
  return { profile, ready, update };
}

/** Which of a job's skills the profile already covers. */
export function skillOverlap(jobSkills: string[], profileSkills: string[]) {
  const have = new Set(profileSkills.map((s) => s.toLowerCase()));
  return {
    matched: jobSkills.filter((s) => have.has(s.toLowerCase())),
    missing: jobSkills.filter((s) => !have.has(s.toLowerCase())),
  };
}
