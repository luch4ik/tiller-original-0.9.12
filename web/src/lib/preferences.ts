import { useSyncExternalStore } from 'react';

/** How completed work evidence first appears in the transcript. */
export type EvidenceDefault = 'collapsed' | 'expanded';

const EVIDENCE_KEY = 'tiller.evidenceDefault';
const listeners = new Set<() => void>();

export type InterfaceLanguage = 'en' | 'ru';
export function laptopSessionsEnabled(value: string | null): boolean { return value !== 'off'; }
export function interfaceLanguage(value: string | null): InterfaceLanguage { return value === 'ru' ? 'ru' : 'en'; }
function saved(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
let showLaptopSessions = laptopSessionsEnabled(saved('tiller.showLaptopSessions'));
/** Tool steps as plain-language activity lines (on unless switched off). */
export function plainActivityEnabled(value: string | null): boolean { return value !== 'off'; }
let plainActivity = plainActivityEnabled(saved('tiller.plainActivity'));
let language = interfaceLanguage(saved('tiller.language'));
const appListeners = new Set<() => void>();
function subscribeApp(listener: () => void) { appListeners.add(listener); return () => { appListeners.delete(listener); }; }
function updateApp(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* In-memory preference still works. */ }
  appListeners.forEach(listener => listener());
}
export function getShowLaptopSessions() { return showLaptopSessions; }
export function setShowLaptopSessions(value: boolean) {
  showLaptopSessions = value;
  updateApp('tiller.showLaptopSessions', value ? 'on' : 'off');
}
export function useShowLaptopSessions() { return useSyncExternalStore(subscribeApp, getShowLaptopSessions, () => true); }
export function getPlainActivity() { return plainActivity; }
export function setPlainActivity(value: boolean) {
  plainActivity = value;
  updateApp('tiller.plainActivity', value ? 'on' : 'off');
}
export function usePlainActivity() { return useSyncExternalStore(subscribeApp, getPlainActivity, () => true); }
export function getLanguage() { return language; }
export function setLanguage(value: InterfaceLanguage) {
  language = value;
  updateApp('tiller.language', value);
  if (typeof document !== 'undefined') document.documentElement.lang = value;
}
export function useLanguage() { return useSyncExternalStore(subscribeApp, getLanguage, () => 'en'); }

function loadEvidenceDefault(): EvidenceDefault {
  try {
    return localStorage.getItem(EVIDENCE_KEY) === 'expanded' ? 'expanded' : 'collapsed';
  } catch {
    return 'collapsed';
  }
}

let evidenceDefault = loadEvidenceDefault();

function readEvidenceDefault(): EvidenceDefault {
  return evidenceDefault;
}

export function setEvidenceDefault(value: EvidenceDefault): void {
  evidenceDefault = value;
  try {
    localStorage.setItem(EVIDENCE_KEY, value);
  } catch {
    /* Private mode can deny storage; the live page still updates. */
  }
  listeners.forEach((listener) => listener());
}

function subscribeEvidenceDefault(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === null || event.key === 'tiller.showLaptopSessions' || event.key === 'tiller.language' || event.key === 'tiller.plainActivity') {
      showLaptopSessions = laptopSessionsEnabled(saved('tiller.showLaptopSessions'));
      plainActivity = plainActivityEnabled(saved('tiller.plainActivity'));
      language = interfaceLanguage(saved('tiller.language'));
      document.documentElement.lang = language;
      appListeners.forEach(listener => listener());
    }
    if (event.key !== EVIDENCE_KEY) return;
    evidenceDefault = event.newValue === 'expanded' ? 'expanded' : 'collapsed';
    listeners.forEach((listener) => listener());
  });
}

/** Reactive across Settings, the transcript, and other open Tiller tabs. */
export function useEvidenceDefault(): EvidenceDefault {
  return useSyncExternalStore(subscribeEvidenceDefault, readEvidenceDefault, () => 'collapsed');
}
