import { GM_registerMenuCommand } from 'vite-plugin-monkey/dist/client';
import { createCoreLogger, resolveGm } from '../utils/helpers';
import type { CleanupFn } from '../types';

const coreLog = createCoreLogger('core');

interface MenuEntry {
  handler: (() => void) | null;
  registered: boolean;
}

const entries = new Map<string, MenuEntry>();

export function registerMenuCommand(label: string, onClick: () => void): CleanupFn {
  let entry = entries.get(label);
  if (!entry) {
    entry = { handler: null, registered: false };
    entries.set(label, entry);
  }
  entry.handler = onClick;

  if (!entry.registered) {
    const regFn = resolveGm('GM_registerMenuCommand', GM_registerMenuCommand);
    if (regFn) {
      entry.registered = true;
      regFn(label, () => {
        try {
          entry?.handler?.();
        } catch (e) {
          coreLog.error(`Menu command "${label}" failed:`, e);
        }
      });
    }
  }

  return () => {
    if (entry && entry.handler === onClick) {
      entry.handler = null;
    }
  };
}
