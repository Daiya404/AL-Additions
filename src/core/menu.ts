import { GM_registerMenuCommand } from 'vite-plugin-monkey/dist/client';
import { createCoreLogger, resolveGm } from '../utils/helpers';
import type { CleanupFn } from '../types';

const coreLog = createCoreLogger('core');

interface MenuEntry {
  handler: (() => void) | null;
  registered: boolean;
}

const entries = new Map<string, MenuEntry>();

/**
 * Registers or updates a userscript menu command by label.
 * Userscript managers lack portable command unregistration, so each label is
 * registered once and dispatches through a mutable handler slot cleared on cleanup.
 * @param label Command label shown in the userscript manager menu.
 * @param onClick Handler invoked when the menu command is triggered.
 * @returns Cleanup that clears the handler slot if it still points to `onClick`.
 */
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
