import { Settings, TYPES, ROWS, features } from './settings';
import { DEV_MODE_DEF } from './devMode';
import { creditsHtml } from './credits';
import { addStyle } from '../core/styles';
import { createContextScope, scopeAniListClient, type ContextScope } from '../core/contextScope';
import { hasActiveModal, openConfirmModal, acquireScrollLock } from '../core/modal';
import { showToast, toastError, toastSuccess } from '../core/toast';
import { listAccountProviders } from '../core/accounts';
import { findExactText, icon } from '../utils/dom';
import { debounce, esc, createCoreLogger, getDebuggableChannels } from '../utils/helpers';
import { Core } from '../core/observer';
import { createBackup, createRawBackup, downloadBackupFile, importBackup, readFileAsBytes } from './backup';
import { promptPasswordModal, closePasswordModal } from './passwordModal';
import type {
  CleanupFn,
  DebugSettingsMap,
  SettingRow,
  RegisteredFeature,
  ModuleDebugEnabledDef,
  ModuleHost,
  ModuleStatus
} from '../types';

const settingsLog = createCoreLogger('settings');

const getRow = (key?: string): SettingRow | undefined =>
  key && Object.prototype.hasOwnProperty.call(ROWS, key) ? ROWS[key] : undefined;

const isNonEmptyValue = (val: unknown): boolean => {
  if (Array.isArray(val)) return val.length > 0;
  if (!val || typeof val !== 'object') return false;
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.keys(val).length > 0;
};

const PINNED_FIRST = ['Sync', 'General'];
const PINNED_LAST = ['Advanced'];

// Fallback host when `showPanel()` or `initSettingsPage()` is invoked without a runtime module host.
const NOOP_HOST: ModuleHost = {
  reload: () => {},
  getStatus: () => ({ active: false }),
  resolveStagedStates: (stagedEnabled) => {
    const out: Record<string, ModuleStatus> = {};
    for (const [id, on] of Object.entries(stagedEnabled)) {
      out[id] = { active: !!on, reason: on ? undefined : 'disabled' };
    }
    return out;
  },
  onStatusChange: () => () => {},
  probeStandalone: async () => false
};

const CSS = `
  .ala-settings-nav-section{margin-top:26px}
  .ala-settings-nav-heading{color:rgb(var(--color-text-lighter));margin-bottom:12px}
  .ala-settings-nav-link{display:block;padding:9px 12px;border-radius:3px;color:rgb(var(--color-text));text-decoration:none;cursor:pointer}
  .ala-settings-nav-link:hover,.ala-settings-nav-link.is-active{background:rgb(var(--color-foreground))}
  #ala-settings-mobile-launcher{display:none}

  #ala-settings-backdrop{position:fixed;inset:0;z-index:99999;display:flex;align-items:center;justify-content:center;padding:24px 16px;background:rgba(5,12,20,.72);-webkit-backdrop-filter:blur(3px);backdrop-filter:blur(3px)}
  #ala-settings-panel{box-sizing:border-box;display:flex;flex-direction:column;width:min(680px,100%);height:100%;max-height:100%;border-radius:8px;background:rgb(var(--color-foreground));color:rgb(var(--color-text));font-size:14px;line-height:1.4;box-shadow:0 18px 60px rgba(0,0,0,.45);overflow:hidden;outline:none;transform:translateZ(0)}
  #ala-settings-panel *{box-sizing:border-box}
  #ala-settings-panel :focus-visible{outline:2px solid rgb(var(--color-blue));outline-offset:2px}
  #ala-settings-panel h2,#ala-settings-panel h3{margin:0;font-family:inherit}

  .ala-sheet-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:18px 20px 10px}
  .ala-sheet-head h2{font-size:19px;font-weight:600;line-height:1.3}
  .ala-sheet-body{flex:1 1 auto;min-height:0;padding:0 20px 8px;overflow-y:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;scrollbar-gutter:stable}
  .ala-sheet-foot{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:12px 20px;border-top:1px solid rgba(var(--color-text-lighter),.14)}
  .ala-status{flex:1 1 160px;color:rgb(var(--color-text-lighter));font-size:12px;transition:color .15s}
  .ala-status.is-error{color:rgb(var(--color-red,224,85,85));font-weight:600}

  #ala-settings-panel .ala-section-title{margin:18px 2px 8px;color:rgb(var(--color-blue));font-size:13px;font-weight:600}
  .ala-section{border-radius:6px;background:rgb(var(--color-background));overflow:hidden}
  .ala-section-dropdown{margin-top:14px;border-radius:6px;background:rgb(var(--color-background));overflow:hidden;contain:paint}
  .ala-section-summary{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:12px 14px;min-height:48px;cursor:pointer;user-select:none;list-style:none;transition:background .15s}
  .ala-section-summary::-webkit-details-marker{display:none}
  .ala-section-summary:hover{background:rgba(var(--color-text-lighter),.06)}
  .ala-section-summary:focus-visible{outline:2px solid rgb(var(--color-blue));outline-offset:-2px}
  .ala-section-summary .ala-section-title{margin:0!important;color:rgb(var(--color-blue));font-size:13px;font-weight:600}
  .ala-chevron{display:inline-flex;align-items:center;justify-content:center;color:rgb(var(--color-text-lighter));transition:transform .22s cubic-bezier(0.4,0,0.2,1);will-change:transform}
  .ala-section-dropdown.is-expanded .ala-chevron{transform:rotate(180deg)}
  .ala-section-collapsible .ala-collapsible-inner{border-top:1px solid rgba(var(--color-text-lighter),.12)}

  .ala-collapsible{display:grid;grid-template-rows:0fr;transition:grid-template-rows .22s cubic-bezier(0.4,0,0.2,1),visibility 0s .22s;visibility:hidden;overflow:hidden}
  .ala-collapsible.is-open{grid-template-rows:1fr;transition:grid-template-rows .22s cubic-bezier(0.4,0,0.2,1),visibility 0s 0s;visibility:visible}
  .ala-collapsible-inner{min-height:0;overflow:hidden}

  .ala-feature+.ala-feature{border-top:1px solid rgba(var(--color-text-lighter),.12)}
  .ala-row{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:56px;padding:12px 14px;cursor:pointer}
  .ala-text{display:flex;flex-direction:column;gap:3px;min-width:0}
  .ala-title{display:flex;align-items:center;gap:8px;font-size:14px;color:rgb(var(--color-text))}
  .ala-help{color:rgb(var(--color-text-lighter));font-size:12px;line-height:1.4}
  .ala-options-collapsible{margin:0;padding:0}
  .ala-options{margin:0 14px 12px 20px;padding-left:12px;border-left:2px solid rgba(var(--color-blue),.4)}
  .ala-options .ala-row{min-height:48px;padding:8px 0;cursor:default}
  .ala-options .ala-row:has(.ala-switch){cursor:pointer}
  .ala-child-option{margin-left:8px}
  .ala-child-option .ala-collapsible-inner{border-left:2px solid rgba(var(--color-blue),.25);padding-left:10px}
  .ala-child-option .ala-row{min-height:44px;padding:6px 0}
  .ala-note{margin:0 14px 12px;padding:8px 10px;border-radius:4px;font-size:12px;line-height:1.45;color:rgb(var(--color-text))}
  .ala-standalone-note{border-left:3px solid rgb(var(--color-orange,255,152,0));background:rgba(var(--color-orange,255,152,0),.12)}
  .ala-dep-note{border-left:3px solid rgba(var(--color-text-lighter),.6);background:rgba(var(--color-text-lighter),.1)}
  .ala-host-note{border-left:3px solid rgb(var(--color-blue));background:rgba(var(--color-blue),.1)}
  .ala-error-note{border-left:3px solid rgb(var(--color-red,224,85,85));background:rgba(var(--color-red,224,85,85),.12)}
  .ala-badge{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;font-size:10px;font-weight:700;letter-spacing:.04em;text-transform:uppercase}
  .ala-badge--error{background:rgba(var(--color-red,224,85,85),.18);color:rgb(var(--color-red,224,85,85))}

  #ala-settings-panel input[type=number],#ala-settings-panel input[type=text],#ala-settings-panel select{width:170px;height:36px;padding:0 10px;border:1px solid rgba(var(--color-text-lighter),.22);border-radius:4px;background:rgb(var(--color-foreground));color:rgb(var(--color-text));font:inherit;font-size:13px}
  #ala-settings-panel input:disabled,#ala-settings-panel select:disabled{cursor:not-allowed}

  .ala-switch{position:relative;flex:0 0 auto;width:44px;height:26px}
  .ala-switch input{position:absolute;inset:0;width:100%;height:100%;margin:0;opacity:0;cursor:pointer}
  .ala-slider{position:absolute;inset:0;border-radius:999px;background:rgba(var(--color-text-lighter),.3);transition:background .15s;pointer-events:none}
  .ala-slider:before{content:"";position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:50%;background:#fff;box-shadow:0 1px 3px rgba(0,0,0,.3);transition:transform .15s}
  .ala-switch input:checked+.ala-slider{background:rgb(var(--color-blue))}
  .ala-switch input:checked+.ala-slider:before{transform:translateX(18px)}
  .ala-switch input:disabled{cursor:not-allowed}
  .ala-switch input:disabled+.ala-slider{opacity:.5}
  .ala-row.is-option-locked .ala-text{opacity:.55}
  .ala-options .ala-row.is-option-locked{cursor:not-allowed}
  .ala-switch input:focus-visible+.ala-slider{outline:2px solid rgb(var(--color-blue));outline-offset:2px}

  .ala-btn{display:inline-flex;align-items:center;justify-content:center;min-height:38px;padding:0 18px;border:1px solid rgba(var(--color-text-lighter),.25);border-radius:4px;background:transparent;color:rgb(var(--color-text));font:inherit;font-size:13px;cursor:pointer}
  .ala-btn--primary{border-color:transparent;background:rgb(var(--color-blue));color:#fff;font-weight:600}
  .ala-btn--danger{border-color:rgba(var(--color-red,224,85,85),.35);color:rgb(var(--color-red,224,85,85))}
  .ala-btn--danger:hover{border-color:transparent;background:rgb(var(--color-red,224,85,85));color:#fff}
  .ala-btn:hover{filter:brightness(1.1)}
  .ala-icon-btn{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;width:36px;height:36px;border:0;border-radius:50%;background:transparent;color:rgb(var(--color-text-lighter));cursor:pointer}
  .ala-icon-btn:hover{background:rgba(var(--color-text-lighter),.14);color:rgb(var(--color-text))}
  .ala-account-row{cursor:default}
  .ala-account-row .ala-btn{flex:0 0 auto;min-width:145px}
  .ala-credits-content{padding:12px 14px;color:rgb(var(--color-text-lighter));font-size:12px}
  .ala-credit{margin-top:10px}
  .ala-credit:first-child{margin-top:0}
  .ala-credit ul{margin:3px 0 0;padding-left:18px;list-style:disc}
  .ala-credit a{color:rgb(var(--color-blue));text-decoration:none}
  .ala-credit a:hover{text-decoration:underline}

  @media (max-width:700px){
    .ala-settings-nav-section{display:none!important}
    #ala-settings-backdrop{align-items:flex-end;padding:0}
    #ala-settings-panel{width:100%;height:92vh;height:92dvh;max-height:92vh;max-height:92dvh;border-radius:14px 14px 0 0}
    .ala-sheet-head{padding:16px 16px 8px}
    .ala-sheet-body{padding:0 16px 8px}
    .ala-sheet-foot{padding:12px 16px calc(12px + env(safe-area-inset-bottom))}
    .ala-sheet-foot .ala-btn{flex:1 1 40%;min-height:44px}
    .ala-status{flex-basis:100%;order:3}
    .ala-row{min-height:60px}
    .ala-options .ala-row{flex-direction:column;align-items:stretch;gap:8px}
    .ala-options .ala-row:has(.ala-switch){flex-direction:row;align-items:center;justify-content:space-between}
    .ala-account-row{flex-direction:column;align-items:stretch;gap:10px}
    .ala-account-row .ala-btn{width:100%;min-height:42px}
    #ala-settings-panel input[type=number],#ala-settings-panel input[type=text],#ala-settings-panel select{width:100%;height:44px;font-size:16px}
    #ala-settings-mobile-launcher{display:inline-flex;align-items:center;gap:8px;position:fixed;left:16px;bottom:calc(18px + env(safe-area-inset-bottom));z-index:99998;min-height:46px;padding:0 18px;border:1px solid rgba(255,255,255,.16);border-radius:999px;background:rgb(var(--color-blue));color:#fff;font:inherit;font-size:14px;font-weight:600;box-shadow:0 6px 20px rgba(0,0,0,.35);cursor:pointer}
    #ala-settings-mobile-launcher:active{transform:translateY(1px)}
  }
  @media (prefers-reduced-motion:reduce){.ala-slider,.ala-slider:before,.ala-collapsible,.ala-chevron{transition:none!important}}`;

const onSettingsPage = (): boolean => /^\/settings(\/|$)/.test(location.pathname);

const rowText = (title: string, help: string): string =>
  `<span class="ala-text"><span class="ala-title">${title}</span><span class="ala-help">${help}</span></span>`;

const optionRowHtml = (r: SettingRow): string => {
  const tag = r.type === 'json' ? 'div' : 'label';
  return `<${tag} class="ala-row">${rowText(r.title, r.help)}${TYPES[r.type].html(r, Settings.get(r.key))}</${tag}>`;
};

const optionHtml = (r: SettingRow): string => {
  const rowHtml = optionRowHtml(r);
  if (r.childOf) {
    const parentVal = !!Settings.get(r.childOf);
    return `<div class="ala-collapsible ala-child-option ${parentVal ? 'is-open' : ''}" data-child-for="${r.childOf}">
      <div class="ala-collapsible-inner">
        ${rowHtml}
      </div>
    </div>`;
  }
  return rowHtml;
};

const debugToggleRowHtml = (
  title: string,
  help: string,
  scope: string,
  checked: boolean,
  channel?: string
): string => {
  const chAttr = channel ? ` data-debug-channel="${esc(channel)}"` : '';
  return `<label class="ala-row">${rowText(title, help)}<span class="ala-switch"><input type="checkbox" data-debug-scope="${esc(scope)}"${chAttr} ${checked ? 'checked' : ''}><span class="ala-slider"></span></span></label>`;
};

const debugGroupHtml = (
  scope: string,
  masterTitle: string,
  masterHelp: string,
  masterOn: boolean,
  childHtmls: string[]
): string => {
  const masterHtml = debugToggleRowHtml(masterTitle, masterHelp, scope, masterOn);
  if (!childHtmls.length) return masterHtml;
  return `${masterHtml}
    <div class="ala-collapsible ala-child-option ${masterOn ? 'is-open' : ''}" data-debug-children="${esc(scope)}">
      <div class="ala-collapsible-inner">
        ${childHtmls.join('')}
      </div>
    </div>`;
};

const featureHtml = (f: RegisteredFeature): string => {
  if (f.toggle.type === 'json') {
    return `<div class="ala-feature" data-feature="${esc(f.id)}">
      <div class="ala-row ala-row--main">${rowText(f.title, f.help)}${TYPES.json.html(f.toggle, Settings.get(f.toggle.key))}</div>
    </div>`;
  }
  const isFeatureOn = !!Settings.get(f.toggle.key);
  return `<div class="ala-feature ${isFeatureOn ? '' : 'is-off'}" data-feature="${esc(f.id)}">
    <label class="ala-row ala-row--main">${rowText(f.title, f.help)}${TYPES.toggle.html(f.toggle, isFeatureOn)}</label>
    ${f.options.length ? `
      <div class="ala-collapsible ala-options-collapsible ${isFeatureOn ? 'is-open' : ''}">
        <div class="ala-collapsible-inner">
          <div class="ala-options">${f.options.map(optionHtml).join('')}</div>
        </div>
      </div>` : ''}
  </div>`;
};

function accountsHtml(): string {
  const providers = listAccountProviders();
  if (!providers.length) return '';

  const rowsHtml = providers
    .map((p, idx) => {
      const connected = p.isConnected();
      const border = idx > 0 ? ' style="border-top:1px solid rgba(var(--color-text-lighter),.12)"' : '';
      const connectLabel = p.id === 'mal' ? 'Connect to MAL' : `Connect to ${esc(p.name)}`;
      return `<div class="ala-row ala-account-row" data-account-id="${esc(p.id)}"${border}>
        <span class="ala-text">
          <span class="ala-title">${esc(p.name)}</span>
          <span class="ala-help" id="ala-status-${esc(p.id)}">${connected ? 'Connected' : 'Not connected'}</span>
        </span>
        <button type="button" class="ala-btn ${connected ? 'ala-btn--danger' : 'ala-btn--primary'}" data-account-btn="${esc(p.id)}">
          ${connected ? 'Disconnect' : connectLabel}
        </button>
      </div>`;
    })
    .join('');

  return `<h3 class="ala-section-title">Connected Accounts</h3>
  <div class="ala-section">${rowsHtml}</div>`;
}

function backupRestoreHtml(): string {
  const isDev = !!Settings.get(DEV_MODE_DEF.key);
  return `<details class="ala-section-dropdown" data-section="backup">
    <summary class="ala-section-summary" aria-expanded="false">
      <span class="ala-section-title">Backup &amp; Restore</span>
      <span class="ala-chevron">${icon('chevron', 14)}</span>
    </summary>
    <div class="ala-collapsible ala-section-collapsible">
      <div class="ala-collapsible-inner">
        <div class="ala-section">
          <div class="ala-row ala-account-row">
            <span class="ala-text">
              <span class="ala-title">Export Settings</span>
              <span class="ala-help">Download all settings as a backup file. Excludes account credentials.</span>
            </span>
            <button type="button" class="ala-btn" id="ala-btn-export">Export</button>
          </div>
          <div class="ala-row ala-account-row" style="border-top:1px solid rgba(var(--color-text-lighter),.12)">
            <span class="ala-text">
              <span class="ala-title">Export with Credentials</span>
              <span class="ala-help">Include connected account tokens. A password is required.</span>
            </span>
            <button type="button" class="ala-btn ala-btn--danger" id="ala-btn-export-secrets">Export with Secrets</button>
          </div>
          <div class="ala-row ala-account-row" id="ala-row-export-raw" style="border-top:1px solid rgba(var(--color-text-lighter),.12);${isDev ? '' : 'display:none;'}">
            <span class="ala-text">
              <span class="ala-title">Export Raw JSON</span>
              <span class="ala-help">Export unminified raw JSON including all settings and credentials without encryption (for testing/verification).</span>
            </span>
            <button type="button" class="ala-btn ala-btn--danger" id="ala-btn-export-raw">Export Raw JSON</button>
          </div>
          <div class="ala-row ala-account-row" style="border-top:1px solid rgba(var(--color-text-lighter),.12)">
            <span class="ala-text">
              <span class="ala-title">Import Settings</span>
              <span class="ala-help">Restore settings from an <code>al-additions.settings</code> file. Existing values not in the backup are kept.</span>
            </span>
            <button type="button" class="ala-btn ala-btn--primary" id="ala-btn-import">Import File</button>
            <input type="file" id="ala-import-file" accept=".settings,.json,text/*" style="display:none">
          </div>
        </div>
      </div>
    </div>
  </details>`;
}

function devModeCardHtml(): string {
  const devRow = getRow(DEV_MODE_DEF.key);
  if (!devRow) return '';

  const isDevOn = !!Settings.get(DEV_MODE_DEF.key);
  const debugState = Settings.get(DEV_MODE_DEF.debugKey) as DebugSettingsMap;
  const coreScope = DEV_MODE_DEF.coreDebug.scope;
  const coreEntry = debugState[coreScope];
  const coreChildHtmls = Object.values(DEV_MODE_DEF.coreChannels).map((ch) =>
    debugToggleRowHtml(ch.title, ch.help, coreScope, coreEntry?.channels?.[ch.id] !== false, ch.id)
  );
  const coreDebugHtml = debugGroupHtml(
    coreScope,
    DEV_MODE_DEF.coreDebug.title,
    DEV_MODE_DEF.coreDebug.help,
    !!coreEntry?.enabled,
    coreChildHtmls
  );

  const debugModules = features
    .filter((f): f is RegisteredFeature & { debug: ModuleDebugEnabledDef } =>
      Boolean(f.debug && f.debug.debug !== false)
    )
    .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));

  const debugRowsHtml = [
    coreDebugHtml,
    ...debugModules.map((f) => {
      const debuggable = getDebuggableChannels(f.debug);
      const modEntry = debugState[f.id];
      const childHtmls = debuggable.length
        ? [
            debugToggleRowHtml(
              'General',
              `Log general ${f.title} debug events.`,
              f.id,
              modEntry?.channels?.general !== false,
              'general'
            ),
            ...debuggable.map(([chId, ch]) =>
              debugToggleRowHtml(
                ch.title || ch.label,
                ch.help || `Log ${ch.label} debug events for ${f.title}.`,
                f.id,
                modEntry?.channels?.[chId] !== false,
                chId
              )
            )
          ]
        : [];
      const modOn = !!Settings.get(f.toggle.key);
      return `<div class="ala-collapsible ${modOn ? 'is-open' : ''}" data-debug-for="${esc(f.toggle.key)}">
        <div class="ala-collapsible-inner">
          ${debugGroupHtml(f.id, f.debug.title, f.debug.help, !!modEntry?.enabled, childHtmls)}
        </div>
      </div>`;
    })
  ].join('');

  return `<div class="ala-feature ${isDevOn ? '' : 'is-off'}" data-feature="${esc(DEV_MODE_DEF.id)}">
    <input type="hidden" data-key="${esc(DEV_MODE_DEF.debugKey)}" value="${esc(JSON.stringify(debugState))}">
    <label class="ala-row ala-row--main">${rowText(DEV_MODE_DEF.title, DEV_MODE_DEF.help)}${TYPES.toggle.html(devRow, isDevOn)}</label>
    <div class="ala-collapsible ala-options-collapsible ${isDevOn ? 'is-open' : ''}">
      <div class="ala-collapsible-inner">
        <div class="ala-options">${debugRowsHtml}</div>
      </div>
    </div>
  </div>`;
}

function sectionsHtml(): string {
  const all = [...new Set([...features.map((f) => f.section), 'Advanced'])];
  const pinned = new Set([...PINNED_FIRST, ...PINNED_LAST]);
  const order = [
    ...PINNED_FIRST.filter((s) => all.includes(s)),
    ...all.filter((s) => !pinned.has(s)).sort((a, b) => a.localeCompare(b)),
    ...PINNED_LAST.filter((s) => all.includes(s))
  ];
  return order
    .map((name) => {
      const items = features
        .filter((f) => f.section === name)
        .sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
      const cardsHtml = [
        ...items.map(featureHtml),
        ...(name === 'Advanced' ? [devModeCardHtml()] : [])
      ].join('');
      return cardsHtml
        ? `<details class="ala-section-dropdown" data-section="${esc(name)}">
            <summary class="ala-section-summary" aria-expanded="false">
              <span class="ala-section-title">${esc(name)}</span>
              <span class="ala-chevron">${icon('chevron', 14)}</span>
            </summary>
            <div class="ala-collapsible ala-section-collapsible">
              <div class="ala-collapsible-inner">
                <div class="ala-section">${cardsHtml}</div>
              </div>
            </div>
          </details>`
        : '';
    })
    .filter(Boolean)
    .join('');
}

function creditsDropdownHtml(): string {
  return `<details class="ala-section-dropdown ala-credits-dropdown" data-section="credits">
    <summary class="ala-section-summary" aria-expanded="false">
      <span class="ala-section-title">Credits</span>
      <span class="ala-chevron">${icon('chevron', 14)}</span>
    </summary>
    <div class="ala-collapsible ala-section-collapsible">
      <div class="ala-collapsible-inner">
        <div class="ala-credits-content">${creditsHtml()}</div>
      </div>
    </div>
  </details>`;
}

function hasCollapsibleTransition(el: HTMLElement): boolean {
  if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    return false;
  }
  const raw = getComputedStyle(el).transitionDuration;
  if (!raw) return false;
  return raw.split(',').some((part) => {
    const trimmed = part.trim();
    if (!trimmed) return false;
    const num = parseFloat(trimmed);
    return Number.isFinite(num) && num > 0;
  });
}

/**
 * Wires CSS `grid-template-rows` expand/collapse transitions onto `<details class="ala-section-dropdown">`
 * elements, deferring `details.open = false` until the collapse transition finishes.
 *
 * @param panel Settings panel root element containing dropdown sections.
 * @returns Cleanup function that cancels pending collapse timers and listeners.
 */
function initDropdownAnimations(panel: HTMLElement): CleanupFn {
  const cleanups: CleanupFn[] = [];
  panel.querySelectorAll<HTMLDetailsElement>('details.ala-section-dropdown').forEach((details) => {
    const summary = details.querySelector<HTMLElement>(':scope > summary');
    const collapsible = details.querySelector<HTMLElement>(':scope > .ala-collapsible');
    if (!summary || !collapsible) return;

    let collapseCleanup: CleanupFn | null = null;
    const cancelPendingCollapse = () => {
      collapseCleanup?.();
      collapseCleanup = null;
    };
    cleanups.push(cancelPendingCollapse);

    const expandedInitially = details.classList.contains('is-expanded') || details.open;
    details.open = expandedInitially;
    details.classList.toggle('is-expanded', expandedInitially);
    collapsible.classList.toggle('is-open', expandedInitially);
    summary.setAttribute('aria-expanded', String(expandedInitially));

    summary.addEventListener('click', (e) => {
      e.preventDefault();
      const willExpand = !details.classList.contains('is-expanded');
      cancelPendingCollapse();

      if (willExpand) {
        details.open = true;
        // Force a layout reflow before adding `.is-open` so the 0fr -> 1fr grid transition animates.
        void collapsible.offsetHeight;
        details.classList.add('is-expanded');
        collapsible.classList.add('is-open');
        summary.setAttribute('aria-expanded', 'true');
        return;
      }

      details.classList.remove('is-expanded');
      collapsible.classList.remove('is-open');
      summary.setAttribute('aria-expanded', 'false');

      if (!hasCollapsibleTransition(collapsible)) {
        details.open = false;
        return;
      }

      const finishCollapse = () => {
        cancelPendingCollapse();
        if (!details.classList.contains('is-expanded')) {
          details.open = false;
        }
      };
      const onTransitionEnd = (ev: TransitionEvent) => {
        if (ev.target !== collapsible) return;
        if (ev.propertyName && ev.propertyName !== 'grid-template-rows') return;
        finishCollapse();
      };
      // Fallback timer ensures `details.open` clears if `transitionend` is suppressed or interrupted.
      const fallbackTimer = setTimeout(finishCollapse, 300);
      collapsible.addEventListener('transitionend', onTransitionEnd);
      collapseCleanup = () => {
        collapsible.removeEventListener('transitionend', onTransitionEnd);
        clearTimeout(fallbackTimer);
      };
    });
  });
  return () => {
    for (const fn of cleanups) fn();
  };
}

let scrollLockRelease: CleanupFn | null = null;

function standaloneNoteHtml(f: RegisteredFeature): string {
  const name = f.standalone?.name || f.title;
  const extra = f.standalone?.note ? ` ${esc(f.standalone.note)}` : '';
  return `<b>Standalone ${esc(name)} detected.</b> This feature is now built into AL Additions, so you no longer need the separate script. The built-in version is switched off while the standalone script is installed. Your setting is kept and applies again once you uninstall it.${extra}`;
}

/** Closes the settings panel modal if open, running registered cleanups and releasing scroll lock. */
export function closePanel(): void {
  const b = document.getElementById('ala-settings-backdrop') as
    | (HTMLElement & { _onKey?: (e: KeyboardEvent) => void; _onFocus?: () => void; _onCleanup?: () => void })
    | null;
  if (!b) return;
  const onKey = b._onKey;
  const onFocus = b._onFocus;
  const onCleanup = b._onCleanup;
  b._onKey = undefined;
  b._onFocus = undefined;
  b._onCleanup = undefined;
  if (onKey) document.removeEventListener('keydown', onKey);
  if (onFocus) window.removeEventListener('focus', onFocus);
  try {
    onCleanup?.();
  } finally {
    b.remove();
    document
      .querySelectorAll('#ala-settings-nav-section .ala-settings-nav-link.is-active')
      .forEach((el) => el.classList.remove('is-active'));
    scrollLockRelease?.();
    scrollLockRelease = null;
  }
}

/**
 * Opens the AL Additions settings dialog, binding live module state, JSON editors, and backup controls.
 *
 * @param host Runtime module host for status tracking, reloads, and standalone probes (defaults to `NOOP_HOST`).
 */
export function showPanel(host: ModuleHost = NOOP_HOST): void {
  if (!document.body) return;
  if (document.getElementById('ala-settings-backdrop')) return;
  const backdrop = document.createElement('div') as HTMLDivElement & {
    _onKey?: (e: KeyboardEvent) => void;
    _onFocus?: () => void;
    _onCleanup?: () => void;
  };
  backdrop.id = 'ala-settings-backdrop';
  backdrop.innerHTML = `<div id="ala-settings-panel" role="dialog" aria-modal="true" aria-labelledby="ala-settings-title" tabindex="-1">
    <header class="ala-sheet-head">
      <div><h2 id="ala-settings-title">AL Additions</h2><div class="ala-help">Live modules apply on Save; others require a page reload.</div></div>
      <button class="ala-icon-btn ala-close" type="button" aria-label="Close settings">${icon('close', 20)}</button>
    </header>
    <div class="ala-sheet-body">
      ${accountsHtml()}
      ${sectionsHtml()}
      ${backupRestoreHtml()}
      ${creditsDropdownHtml()}
    </div>
    <footer class="ala-sheet-foot">
      <button class="ala-btn ala-btn--primary ala-save" type="button">Save</button>
      <button class="ala-btn ala-reset" type="button">Reset to defaults</button>
      <span class="ala-status" role="status"></span>
    </footer>
  </div>`;

  const panel = backdrop.firstElementChild as HTMLElement;
  const statusEl = panel.querySelector('.ala-status') as HTMLElement;
  const saveBtn = panel.querySelector<HTMLButtonElement>('.ala-save');
  const setStatus = (msg: string, isError = false) => {
    statusEl.textContent = msg;
    statusEl.classList.toggle('is-error', isError);
  };

  const controls = () => Array.from(panel.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-key]'));
  const featureById = new Map(features.map((f) => [f.id, f]));
  const standaloneDetected = new Map<string, boolean>();
  for (const f of features) {
    if (host.getStatus(f.id).reason === 'standalone-paused') {
      standaloneDetected.set(f.id, true);
    }
  }

  const isFeatureStandalonePaused = (id: string): boolean =>
    standaloneDetected.has(id)
      ? !!standaloneDetected.get(id)
      : host.getStatus(id).reason === 'standalone-paused';

  const findFeatureMainToggle = (id: string): HTMLInputElement | null => {
    const card = panel.querySelector<HTMLElement>(`.ala-feature[data-feature="${id}"]`);
    return card?.querySelector<HTMLInputElement>('.ala-row--main input[type="checkbox"][data-key]') || null;
  };

  const resolveEffectiveStatuses = (enabledMap: Record<string, boolean>): Record<string, ModuleStatus> => {
    const statuses = { ...host.resolveStagedStates(enabledMap) };
    // Treat runtime-crashed modules as inactive so disabling them does not trigger a false reload prompt.
    for (const f of features) {
      if (!enabledMap[f.id]) continue;
      const live = host.getStatus(f.id);
      if (live.reason === 'error' && statuses[f.id]?.active) {
        statuses[f.id] = { active: false, reason: 'error', error: live.error };
      }
    }
    // Propagate `dep-unavailable` transitively across `dependsOn` chains.
    let propagated = true;
    while (propagated) {
      propagated = false;
      for (const f of features) {
        if (!statuses[f.id]?.active || !f.dependsOn?.length) continue;
        const missingDeps = f.dependsOn.filter((depId) => !statuses[depId]?.active);
        if (missingDeps.length > 0) {
          statuses[f.id] = { active: false, reason: 'dep-unavailable', missingDeps };
          propagated = true;
        }
      }
    }
    return statuses;
  };

  const snapshotInitial = () => {
    const vals: Record<string, string> = {};
    const enabledMap: Record<string, boolean> = {};
    for (const r of Object.values(ROWS)) {
      vals[r.key] = JSON.stringify(Settings.get(r.key));
    }
    for (const f of features) {
      enabledMap[f.id] = !!Settings.get(f.toggle.key) && !isFeatureStandalonePaused(f.id);
    }
    return { vals, statuses: resolveEffectiveStatuses(enabledMap) };
  };

  let baseline = snapshotInitial();

  // Recompute only `baseline.statuses` when async standalone probes settle so unapplied user edits in `baseline.vals` stay intact.
  const refreshBaselineStatuses = () => {
    const enabledMap: Record<string, boolean> = {};
    for (const f of features) {
      let baseEnabled = false;
      const raw = baseline.vals[f.toggle.key];
      if (raw !== undefined) {
        try {
          baseEnabled = !!JSON.parse(raw);
        } catch {
          baseEnabled = !!Settings.get(f.toggle.key);
        }
      } else {
        baseEnabled = !!Settings.get(f.toggle.key);
      }
      enabledMap[f.id] = baseEnabled && !isFeatureStandalonePaused(f.id);
    }
    baseline = {
      vals: baseline.vals,
      statuses: resolveEffectiveStatuses(enabledMap)
    };
  };

  const readStagedEnabled = (): Record<string, boolean> => {
    const staged: Record<string, boolean> = {};
    for (const f of features) {
      const toggle = findFeatureMainToggle(f.id);
      if (isFeatureStandalonePaused(f.id)) {
        staged[f.id] = false;
      } else {
        staged[f.id] = toggle ? toggle.checked : !!Settings.get(f.toggle.key);
      }
    }
    return staged;
  };

  const reconcileStandaloneLocks = () => {
    for (const f of features) {
      const mainToggle = findFeatureMainToggle(f.id);
      if (!mainToggle) continue;
      if (isFeatureStandalonePaused(f.id)) {
        mainToggle.dataset.standaloneLocked = '1';
        mainToggle.checked = false;
        mainToggle.disabled = true;
      } else if (mainToggle.dataset.standaloneLocked) {
        delete mainToggle.dataset.standaloneLocked;
        mainToggle.checked = !!Settings.get(f.toggle.key);
        mainToggle.disabled = false;
      }
    }
  };

  const computeSavePlan = () => {
    const changed: Array<{ key: string; value: any }> = [];
    const changedKeys = new Set<string>();

    controls().forEach((el) => {
      const r = getRow(el.dataset.key);
      if (!r) return;
      // Standalone-paused toggles are forced unchecked in the UI; keep the user's underlying preference untouched.
      if (el.dataset.standaloneLocked) return;
      const val = TYPES[r.type].normalize(TYPES[r.type].read(el), r);
      const serialized = JSON.stringify(val);
      if (serialized !== baseline.vals[r.key]) {
        changed.push({ key: r.key, value: val });
        changedKeys.add(r.key);
      }
    });

    const stagedStatuses = resolveEffectiveStatuses(readStagedEnabled());
    const hotReloadIds: string[] = [];
    const affectedActiveIds: string[] = [];
    let needsPageReload = false;

    for (const f of features) {
      const wasActive = !!baseline.statuses[f.id]?.active;
      const isNowActive = !!stagedStatuses[f.id]?.active;
      const optionChanged = f.options.some((o) => changedKeys.has(o.key));

      if (wasActive !== isNowActive || ((wasActive || isNowActive) && optionChanged)) {
        if (wasActive || isNowActive) affectedActiveIds.push(f.id);
        if (f.requiresReload) {
          needsPageReload = true;
        } else {
          hotReloadIds.push(f.id);
        }
      }
    }

    // Escalate to a full page reload if any modified active module has an active dependent requiring reload.
    if (!needsPageReload && affectedActiveIds.length > 0) {
      const dependentsOf = new Map<string, RegisteredFeature[]>();
      for (const f of features) {
        for (const depId of f.dependsOn || []) {
          const list = dependentsOf.get(depId);
          if (list) list.push(f);
          else dependentsOf.set(depId, [f]);
        }
      }
      const visited = new Set<string>(affectedActiveIds);
      const queue = [...affectedActiveIds];
      while (queue.length > 0 && !needsPageReload) {
        const id = queue.shift()!;
        for (const depFeature of dependentsOf.get(id) || []) {
          if (visited.has(depFeature.id)) continue;
          const depWasActive = !!baseline.statuses[depFeature.id]?.active;
          const depIsNowActive = !!stagedStatuses[depFeature.id]?.active;
          if (!depWasActive && !depIsNowActive) continue;
          visited.add(depFeature.id);
          if (depFeature.requiresReload) {
            needsPageReload = true;
            break;
          }
          queue.push(depFeature.id);
        }
      }
    }

    return { changed, hotReloadIds, needsPageReload, stagedStatuses };
  };

  const upsertNote = (
    card: HTMLElement,
    className: string,
    html: string | null
  ): void => {
    const existing = card.querySelector<HTMLElement>(`:scope > .${className}`);
    if (!html) {
      existing?.remove();
      return;
    }
    const note = existing || document.createElement('div');
    note.className = `ala-note ${className}`;
    note.setAttribute('role', 'note');
    note.innerHTML = html;
    if (!existing) {
      card.querySelector('.ala-row--main')?.insertAdjacentElement('afterend', note);
    }
  };

  const syncFeatureCard = (
    card: HTMLElement,
    stagedStatuses: Record<string, ModuleStatus>
  ): boolean => {
    const id = card.dataset.feature || '';
    const f = featureById.get(id);
    const mainToggle = card.querySelector<HTMLInputElement>('.ala-row--main input[type="checkbox"][data-key]');

    if (!f) {
      const on = !mainToggle || mainToggle.checked;
      card.classList.toggle('is-off', !on);
      const optionsCollapsible = card.querySelector<HTMLElement>(':scope > .ala-options-collapsible');
      if (optionsCollapsible) optionsCollapsible.classList.toggle('is-open', on);
      card.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.ala-options [data-key]').forEach((el) => {
        if (el.closest('.ala-child-option, [data-debug-for]')) return;
        el.disabled = !on;
      });
      return on;
    }

    const staged = stagedStatuses[f.id] || { active: !!mainToggle?.checked };
    const live = host.getStatus(f.id);
    const isStandalonePaused = isFeatureStandalonePaused(f.id);

    upsertNote(card, 'ala-standalone-note', isStandalonePaused ? standaloneNoteHtml(f) : null);

    const depLocked =
      !isStandalonePaused &&
      (staged.reason === 'dep-off' || staged.reason === 'dep-unavailable' || staged.reason === 'cycle');

    if (mainToggle && !isStandalonePaused) {
      if (depLocked) {
        mainToggle.dataset.depLocked = '1';
        mainToggle.disabled = true;
      } else {
        delete mainToggle.dataset.depLocked;
        mainToggle.disabled = false;
      }
    }

    let depMsg: string | null = null;
    if (depLocked) {
      if (staged.reason === 'dep-off') {
        const names = (staged.disabledDeps || f.dependsOn || []).map((depId) => esc(featureById.get(depId)?.title || depId));
        depMsg = `Requires ${names.join(', ')} to be enabled.`;
      } else if (staged.reason === 'dep-unavailable') {
        depMsg = `Requires unavailable module(s): ${(staged.missingDeps || []).map(esc).join(', ')}.`;
      } else {
        depMsg = 'Disabled due to a circular module dependency.';
      }
    }
    upsertNote(card, 'ala-dep-note', depMsg);

    const hostMismatch = (staged.reason === 'host-mismatch' || live.reason === 'host-mismatch') && !!f.hosts?.length;
    upsertNote(
      card,
      'ala-host-note',
      hostMismatch ? `Only active on: ${f.hosts!.map(esc).join(', ')}` : null
    );

    const titleEl = card.querySelector<HTMLElement>('.ala-row--main .ala-title');
    titleEl?.querySelector('.ala-badge--error')?.remove();
    if (live.reason === 'error') {
      if (titleEl) {
        const badge = document.createElement('span');
        badge.className = 'ala-badge ala-badge--error';
        badge.textContent = 'Error';
        titleEl.appendChild(badge);
      }
      upsertNote(card, 'ala-error-note', `Failed to load: ${esc(live.error || 'Unknown error')}`);
    } else {
      upsertNote(card, 'ala-error-note', null);
    }

    const effectiveOn = !isStandalonePaused && !depLocked && (!mainToggle || mainToggle.checked);
    card.classList.toggle('is-off', !effectiveOn);

    const optionsCollapsible = card.querySelector<HTMLElement>(':scope > .ala-options-collapsible');
    if (optionsCollapsible) {
      optionsCollapsible.classList.toggle('is-open', effectiveOn);
    }

    card.querySelectorAll<HTMLElement>('.ala-child-option').forEach((childWrap) => {
      if (childWrap.closest('[data-debug-for]') || childWrap.dataset.debugChildren) {
        return;
      }
      const parentKey = childWrap.dataset.childFor;
      const parentInput = parentKey ? card.querySelector<HTMLInputElement>(`[data-key="${parentKey}"]`) : null;
      const childOpen = effectiveOn && !!parentInput?.checked;
      childWrap.classList.toggle('is-open', childOpen);
      childWrap.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-key]').forEach((el) => {
        el.disabled = !childOpen;
      });
    });

    card.querySelectorAll<HTMLInputElement | HTMLSelectElement>('.ala-options [data-key]').forEach((el) => {
      if (el.closest('.ala-child-option, [data-debug-for]')) return;
      el.disabled = !effectiveOn;
    });

    // Run after parent/top-level enablement so `el.disabled = !effectiveOn` cannot unlock a row
    // whose sibling dependencies are off; never mutate `.checked` so saved choices stay intact.
    const isSiblingChecked = (depKey: string): boolean => {
      const depEl = card.querySelector<HTMLInputElement>(`[data-key="${depKey}"]`);
      return !!depEl?.checked;
    };
    for (const opt of f.options) {
      const hasAll = Array.isArray(opt.dependsOn) && opt.dependsOn.length > 0;
      const hasAny = Array.isArray(opt.dependsOnAny) && opt.dependsOnAny.length > 0;
      if (!hasAll && !hasAny) continue;

      const optEl = card.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-key="${opt.key}"]`);
      if (!optEl) continue;

      const depsSatisfied =
        (!hasAll || opt.dependsOn!.every(isSiblingChecked)) &&
        (!hasAny || opt.dependsOnAny!.some(isSiblingChecked));

      optEl.closest<HTMLElement>('.ala-row')?.classList.toggle('is-option-locked', !depsSatisfied);
      if (!depsSatisfied) {
        optEl.disabled = true;
      }
    }

    return effectiveOn;
  };

      // Sync the 2-tier Developer Mode checkboxes to/from the hidden JSON `[data-key="debug"]` input
      // so Save, Reset, and Backup treat debug preferences uniformly.
  const syncDebugHiddenFromCheckboxes = () => {
    const hidden = panel.querySelector<HTMLInputElement>(`input[data-key="${DEV_MODE_DEF.debugKey}"]`);
    if (!hidden) return;
    const next: DebugSettingsMap = {};
    panel.querySelectorAll<HTMLInputElement>('input[data-debug-scope]').forEach((cb) => {
      const scope = cb.dataset.debugScope!;
      const ch = cb.dataset.debugChannel;
      if (!next[scope]) next[scope] = { enabled: false };
      if (ch) {
        if (!next[scope].channels) next[scope].channels = {};
        next[scope].channels![ch] = cb.checked;
      } else {
        next[scope].enabled = cb.checked;
      }
    });
    const row = getRow(DEV_MODE_DEF.debugKey);
    TYPES.json.write(hidden, row ? TYPES.json.normalize(next, row) : next);
  };

  const syncDebugCheckboxesFromHidden = () => {
    const hidden = panel.querySelector<HTMLInputElement>(`input[data-key="${DEV_MODE_DEF.debugKey}"]`);
    if (!hidden) return;
    const row = getRow(DEV_MODE_DEF.debugKey);
    const state = (row ? TYPES.json.normalize(TYPES.json.read(hidden), row) : TYPES.json.read(hidden)) || {};
    panel.querySelectorAll<HTMLInputElement>('input[data-debug-scope]').forEach((cb) => {
      const scope = cb.dataset.debugScope!;
      const ch = cb.dataset.debugChannel;
      const entry = state[scope];
      cb.checked = ch ? entry?.channels?.[ch] !== false : !!entry?.enabled;
    });
  };

  const syncAll = () => {
    reconcileStandaloneLocks();
    const plan = computeSavePlan();
    const activeMap = new Map<string, boolean>();
    panel.querySelectorAll<HTMLElement>('.ala-feature').forEach((card) => {
      const effectiveOn = syncFeatureCard(card, plan.stagedStatuses);
      const toggleKey = card.querySelector<HTMLInputElement>('.ala-row--main input[type="checkbox"][data-key]')?.dataset.key;
      if (toggleKey) activeMap.set(toggleKey, effectiveOn);
    });

    const devToggle = panel.querySelector<HTMLInputElement>(`input[data-key="${DEV_MODE_DEF.key}"]`);
    const isDevOn = devToggle ? devToggle.checked : !!Settings.get(DEV_MODE_DEF.key);

    const coreScope = DEV_MODE_DEF.coreDebug.scope;
    const coreMaster = panel.querySelector<HTMLInputElement>(
      `input[data-debug-scope="${coreScope}"]:not([data-debug-channel])`
    );
    if (coreMaster) coreMaster.disabled = !isDevOn;
    const coreChildWrap = panel.querySelector<HTMLElement>(
      `.ala-child-option[data-debug-children="${coreScope}"]`
    );
    if (coreChildWrap) {
      const coreOpen = isDevOn && !!coreMaster?.checked;
      coreChildWrap.classList.toggle('is-open', coreOpen);
      coreChildWrap.querySelectorAll<HTMLInputElement>('input[data-debug-channel]').forEach((el) => {
        el.disabled = !coreOpen;
      });
    }

    panel.querySelectorAll<HTMLElement>('[data-debug-for]').forEach((wrap) => {
      const modKey = wrap.dataset.debugFor!;
      const modOn = activeMap.get(modKey) ?? !!Settings.get(modKey);
      wrap.classList.toggle('is-open', modOn);

      const modMaster = wrap.querySelector<HTMLInputElement>('input[data-debug-scope]:not([data-debug-channel])');
      if (modMaster) modMaster.disabled = !(isDevOn && modOn);

      const childWrap = wrap.querySelector<HTMLElement>('.ala-child-option[data-debug-children]');
      if (childWrap) {
        const childOpen = modOn && !!modMaster?.checked;
        const childEnabled = isDevOn && childOpen;
        childWrap.classList.toggle('is-open', childOpen);
        childWrap.querySelectorAll<HTMLInputElement>('input[data-debug-channel]').forEach((el) => {
          el.disabled = !childEnabled;
        });
      }
    });

    const devRow = panel.querySelector<HTMLElement>('#ala-row-export-raw');
    if (devRow) {
      devRow.style.display = isDevOn ? '' : 'none';
    }

    if (saveBtn) {
      saveBtn.textContent = plan.needsPageReload ? 'Save and reload' : 'Save';
    }
    return plan;
  };

  syncAll();
  const cleanupDropdowns = initDropdownAnimations(panel);
  const panelAc = new AbortController();
  const panelScope = createContextScope({
    prefix: 'settings',
    signal: panelAc.signal,
    isClosed: () => !panel.isConnected || panelAc.signal.aborted,
    styleKind: 'style',
    onError: (err) => settingsLog.error('Settings panel cleanup failed:', err)
  });

  const editorOverlays = new Set<HTMLElement>();
  const editorOverlayFlushers = new Set<() => void>();
  const editorStyleDisposers = new Set<() => void>();
  const activeEditorSessions = new Map<string, () => void>();
  let reloadTimer: ReturnType<typeof setTimeout> | null = null;
  const clearReloadTimer = () => {
    if (reloadTimer !== null) {
      clearTimeout(reloadTimer);
      reloadTimer = null;
    }
  };
  const scheduleReload = (ms: number) => {
    clearReloadTimer();
    reloadTimer = setTimeout(() => {
      reloadTimer = null;
      if (panel.isConnected) location.reload();
    }, ms);
  };

  const unsubStatus = host.onStatusChange((id, status) => {
    if (!panel.isConnected) return;
    const prev = !!standaloneDetected.get(id);
    let next = prev;
    if (status.reason === 'standalone-paused') {
      next = true;
      standaloneDetected.set(id, true);
    } else if (standaloneDetected.has(id)) {
      next = false;
      standaloneDetected.set(id, false);
    }
    if (next !== prev) {
      refreshBaselineStatuses();
    }
    syncAll();
  });

  for (const f of features) {
    if (!f.standalone) continue;
    void host
      .probeStandalone(f.id)
      .then((found) => {
        if (!panel.isConnected) return;
        const prev = !!standaloneDetected.get(f.id);
        const next = !!found;
        standaloneDetected.set(f.id, next);
        if (next !== prev) {
          refreshBaselineStatuses();
        }
        syncAll();
      })
      .catch(() => {});
  }

  panel.addEventListener('change', (e) => {
    const target = e.target as HTMLElement | null;
    if (target?.id === 'ala-import-file') return;
    if (target?.hasAttribute('data-debug-scope')) syncDebugHiddenFromCheckboxes();
    syncAll();
  });

  panel.querySelectorAll<HTMLButtonElement>('.ala-btn--edit-json').forEach((btn) => {
    const key = btn.id.replace(/^ala-btn-edit-/, '');
    const r = getRow(key);
    if (!r?.editor) return;
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      const inputEl = panel.querySelector<HTMLInputElement>(`input[data-key="${key}"]`);
      if (!inputEl) return;
      activeEditorSessions.get(key)?.();

      const beforeBodyChildren = new Set<Element>(Array.from(document.body.children));
      const editorAc = new AbortController();
      let sessionDisposed = false;
      let activeSessionModals = 0;
      let editorPending = false;

      // Track unmanaged DOM overlays appended to `document.body` during editor execution
      // (excluding the settings backdrop and persistent toast container) for fallback cleanup on `closePanel()`.
      const recordMutationOverlays = (records: MutationRecord[]) => {
        for (const rec of records) {
          for (const node of Array.from(rec.addedNodes)) {
            if (
              node instanceof HTMLElement &&
              node !== backdrop &&
              node.id !== 'ala-toast' &&
              !beforeBodyChildren.has(node)
            ) {
              editorOverlays.add(node);
            }
          }
        }
      };
      const overlayObserver =
        typeof MutationObserver === 'function'
          ? new MutationObserver((records) => {
              if (!panel.isConnected || sessionDisposed) return;
              recordMutationOverlays(records);
            })
          : null;
      const flushOverlayObserver = () => {
        if (!overlayObserver) return;
        recordMutationOverlays(overlayObserver.takeRecords());
      };
      if (overlayObserver) {
        overlayObserver.observe(document.body, { childList: true });
        editorOverlayFlushers.add(flushOverlayObserver);
      }

      let editorScope!: ContextScope;
      const disposeSession = () => {
        if (sessionDisposed) return;
        sessionDisposed = true;
        if (activeEditorSessions.get(key) === disposeSession) {
          activeEditorSessions.delete(key);
        }
        editorStyleDisposers.delete(disposeSession);
        editorOverlayFlushers.delete(flushOverlayObserver);
        if (overlayObserver) {
          flushOverlayObserver();
          overlayObserver.disconnect();
        }
        editorAc.abort();
        editorScope.dispose();
      };
      activeEditorSessions.set(key, disposeSession);
      editorStyleDisposers.add(disposeSession);

      editorScope = createContextScope({
        prefix: `editor-${key}`,
        signal: editorAc.signal,
        isClosed: () => sessionDisposed,
        styleKind: 'style',
        onError: (err) => settingsLog.error('JSON editor cleanup failed:', err),
        onModalStart: () => {
          activeSessionModals++;
        },
        onModalAbort: () => {
          activeSessionModals = Math.max(0, activeSessionModals - 1);
        },
        onModalClose: () => {
          activeSessionModals = Math.max(0, activeSessionModals - 1);
          // Dispose only once both all modals and any pending async `editor()` promise have settled.
          if (activeSessionModals === 0 && !editorPending) {
            disposeSession();
          }
        }
      });

      let editorResult: unknown;
      try {
        editorResult = r.editor!({
          value: TYPES.json.read(inputEl),
          onApply: (nextValue: any) => {
            if (sessionDisposed || !panel.isConnected) return;
            const normalized = TYPES.json.normalize(nextValue, r);
            TYPES.json.write(inputEl, normalized);
            // Check emptiness on the normalized value so stripped/invalid payloads do not auto-enable the feature.
            if (Boolean(r.autoEnableParentWhenNonEmpty) && isNonEmptyValue(normalized)) {
              const card = inputEl.closest<HTMLElement>('.ala-feature');
              const mainToggle = card?.querySelector<HTMLInputElement>('.ala-row--main input[type="checkbox"][data-key]');
              if (mainToggle && !mainToggle.checked && !mainToggle.disabled) {
                mainToggle.checked = true;
              }
            }
            const plan = syncAll();
            setStatus(`Updated. Press "${plan.needsPageReload ? 'Save and reload' : 'Save'}" to apply.`);
          },
          signal: editorAc.signal,
          getId: editorScope.getId,
          addStyle: editorScope.addStyle,
          listen: editorScope.listen,
          timeout: editorScope.timeout,
          observe: editorScope.observe,
          modal: editorScope.modal,
          confirm: editorScope.confirm,
          alert: editorScope.alert,
          toast: {
            show: (msg, opts) => {
              if (!sessionDisposed && panel.isConnected) showToast(msg, opts);
            },
            success: (msg, opts) => {
              if (!sessionDisposed && panel.isConnected) toastSuccess(msg, opts);
            },
            error: (msg, opts) => {
              if (!sessionDisposed && panel.isConnected) toastError(msg, opts);
            }
          },
          onCleanup: editorScope.onCleanup,
          api: host.api
            ? scopeAniListClient(() => host.api!, editorAc.signal, () => sessionDisposed)
            : undefined,
          log: settingsLog
        });
      } catch (err) {
        if (activeSessionModals === 0) {
          disposeSession();
        }
        throw err;
      } finally {
        flushOverlayObserver();
        for (const child of Array.from(document.body.children)) {
          if (
            !beforeBodyChildren.has(child) &&
            child instanceof HTMLElement &&
            child !== backdrop &&
            child.id !== 'ala-toast'
          ) {
            editorOverlays.add(child);
          }
        }
      }

      if (
        editorResult &&
        (typeof editorResult === 'object' || typeof editorResult === 'function') &&
        typeof (editorResult as PromiseLike<unknown>).then === 'function'
      ) {
        editorPending = true;
        Promise.resolve(editorResult).then(
          () => {
            editorPending = false;
            if (activeSessionModals === 0) {
              disposeSession();
            }
          },
          (err) => {
            editorPending = false;
            if (activeSessionModals === 0) {
              disposeSession();
            }
            settingsLog.error('JSON editor failed:', err);
          }
        );
      }
    });
  });

  saveBtn?.addEventListener('click', () => {
    const plan = computeSavePlan();
    for (const { key, value } of plan.changed) {
      Settings.set(key, value);
    }
    if (plan.needsPageReload) {
      baseline = snapshotInitial();
      syncAll();
      saveBtn.disabled = true;
      setStatus('Saved. Reloading…');
      scheduleReload(350);
      return;
    }
    clearReloadTimer();
    baseline = snapshotInitial();
    if (plan.hotReloadIds.length > 0) {
      host.reload(plan.hotReloadIds);
    }
    syncAll();
    setStatus(plan.hotReloadIds.length > 0 ? 'Saved and applied.' : 'Saved.');
  });

  panel.querySelector('.ala-reset')?.addEventListener('click', () => {
    controls().forEach((el) => {
      const r = getRow(el.dataset.key);
      if (!r) return;
      // Standalone-paused toggles are forced unchecked in the UI; keep the user's underlying preference untouched.
      if (el.dataset.standaloneLocked) return;
      TYPES[r.type].write(el, r.def);
    });
    syncDebugCheckboxesFromHidden();
    const plan = syncAll();
    setStatus(`Defaults restored. Press "${plan.needsPageReload ? 'Save and reload' : 'Save'}" to apply them.`);
  });

  panel.querySelector('.ala-close')?.addEventListener('click', closePanel);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closePanel();
  });
  backdrop._onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape') {
      if (e.defaultPrevented || hasActiveModal()) return;
      closePanel();
    }
  };
  document.addEventListener('keydown', backdrop._onKey);

  const providers = listAccountProviders();
  const updateAccountUI = () => {
    for (const p of providers) {
      const btn = panel.querySelector<HTMLButtonElement>(`[data-account-btn="${p.id}"]`);
      const st = panel.querySelector<HTMLElement>(`#ala-status-${p.id}`);
      if (!btn || !st) continue;
      const connected = p.isConnected();
      const connectLabel = p.id === 'mal' ? 'Connect to MAL' : `Connect to ${p.name}`;
      btn.textContent = connected ? 'Disconnect' : connectLabel;
      btn.className = `ala-btn ${connected ? 'ala-btn--danger' : 'ala-btn--primary'}`;
      st.textContent = connected ? 'Connected' : 'Not connected';
    }
  };

  for (const p of providers) {
    const btn = panel.querySelector<HTMLButtonElement>(`[data-account-btn="${p.id}"]`);
    btn?.addEventListener('click', async () => {
      if (p.isConnected()) {
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          const confirmed = await openConfirmModal(
            {
              title: 'Disconnect Account',
              message: `Disconnect ${p.name}?`,
              confirmText: 'Disconnect',
              danger: true
            },
            panelScope.modal
          );
          if (!panel.isConnected || !confirmed) return;
          p.disconnect();
          updateAccountUI();
          setStatus(`${p.name} disconnected.`);
        } finally {
          if (panel.isConnected) btn.disabled = false;
        }
      } else {
        p.connect();
        setStatus(`Opened ${p.name} authorization tab…`);
      }
    });
  }

  const getPanelOverrides = (): Record<string, any> => {
    const overrides: Record<string, any> = {};
    controls().forEach((el) => {
      const r = getRow(el.dataset.key);
      if (!r) return;
      overrides[r.key] = el.dataset.standaloneLocked
        ? Settings.get(r.key)
        : TYPES[r.type].normalize(TYPES[r.type].read(el), r);
    });
    return overrides;
  };

  const exportBtn = panel.querySelector<HTMLButtonElement>('#ala-btn-export');
  exportBtn?.addEventListener('click', async () => {
    if (exportBtn.disabled) return;
    exportBtn.disabled = true;
    try {
      const pwd = await promptPasswordModal({
        title: 'Export Settings',
        description: 'Optional: Set a password to encrypt your backup file. Leave blank for an unencrypted backup.',
        submitText: 'Export',
        allowEmpty: true,
        confirm: true,
        placeholder: 'Optional encryption password'
      });
      if (!panel.isConnected || pwd === null) return;
      try {
        setStatus('Generating backup…');
        const envelope = await createBackup(false, pwd, getPanelOverrides());
        if (!panel.isConnected) return;
        downloadBackupFile(envelope);
        setStatus('Settings exported successfully.');
      } catch (e: any) {
        if (!panel.isConnected) return;
        setStatus('Export failed: ' + (e.message || e), true);
      }
    } finally {
      if (panel.isConnected) exportBtn.disabled = false;
    }
  });

  const exportSecretsBtn = panel.querySelector<HTMLButtonElement>('#ala-btn-export-secrets');
  exportSecretsBtn?.addEventListener('click', async () => {
    if (exportSecretsBtn.disabled) return;
    exportSecretsBtn.disabled = true;
    try {
      const confirmed = await openConfirmModal(
        {
          title: 'Export Credentials',
          message:
            '⚠️ Warning: This export includes your connected account credentials.\n\n' +
            'Anyone with access to this file will have full access to your connected accounts.\n\n' +
            'Do you want to continue?',
          confirmText: 'Continue',
          danger: true
        },
        panelScope.modal
      );
      if (!panel.isConnected || !confirmed) return;

      const pwd = await promptPasswordModal({
        title: 'Export Credentials (Encrypted)',
        description: 'A password is required to encrypt your credentials and protect your accounts.',
        submitText: 'Encrypt & Export',
        allowEmpty: false,
        confirm: true,
        placeholder: 'Choose an encryption password'
      });
      if (!panel.isConnected || pwd === null) return;
      if (!pwd.trim()) {
        setStatus('A password is required to export credentials.', true);
        return;
      }
      try {
        setStatus('Generating backup…');
        const envelope = await createBackup(true, pwd, getPanelOverrides());
        if (!panel.isConnected) return;
        downloadBackupFile(envelope);
        setStatus('Settings and credentials exported successfully.');
      } catch (e: any) {
        if (!panel.isConnected) return;
        setStatus('Export failed: ' + (e.message || e), true);
      }
    } finally {
      if (panel.isConnected) exportSecretsBtn.disabled = false;
    }
  });

  panel.querySelector('#ala-btn-export-raw')?.addEventListener('click', () => {
    try {
      setStatus('Generating raw backup…');
      const rawJson = createRawBackup(getPanelOverrides());
      const bytes = new TextEncoder().encode(rawJson);
      downloadBackupFile(bytes);
      setStatus('Raw JSON settings exported successfully.');
    } catch (e: any) {
      setStatus('Export failed: ' + (e.message || e), true);
    }
  });

  const importBtn = panel.querySelector<HTMLButtonElement>('#ala-btn-import');
  const fileInput = panel.querySelector<HTMLInputElement>('#ala-import-file');
  importBtn?.addEventListener('click', () => {
    if (importBtn.disabled) return;
    fileInput?.click();
  });

  let importInFlight = false;
  fileInput?.addEventListener('change', async () => {
    if (importInFlight) return;
    const file = fileInput.files?.[0];
    if (!file) return;
    importInFlight = true;
    if (importBtn) importBtn.disabled = true;
    fileInput.disabled = true;
    try {
      setStatus('Reading backup file…');
      const bytes = await readFileAsBytes(file);
      if (!panel.isConnected) return;
      const result = await importBackup(bytes);
      if (!panel.isConnected) return;
      if (result.cancelled) {
        setStatus('Import cancelled.');
        return;
      }
      const parts = [];
      if (result.applied > 0) parts.push(`${result.applied} settings`);
      if (result.secretsApplied > 0) parts.push(`${result.secretsApplied} account credentials`);
      setStatus(`Imported ${parts.join(' and ')}. Reloading…`);
      scheduleReload(600);
    } catch (e: any) {
      if (!panel.isConnected) return;
      setStatus('Import failed: ' + (e.message || e), true);
    } finally {
      importInFlight = false;
      fileInput.value = '';
      if (panel.isConnected) {
        if (importBtn) importBtn.disabled = false;
        fileInput.disabled = false;
      }
    }
  });

  const onFocus = () => {
    updateAccountUI();
  };
  backdrop._onFocus = onFocus;
  window.addEventListener('focus', onFocus);
  backdrop._onCleanup = () => {
    unsubStatus();
    clearReloadTimer();
    cleanupDropdowns();
    panelAc.abort();
    panelScope.dispose();
    try {
      closePasswordModal();
    } catch {}
    for (const flush of [...editorOverlayFlushers]) {
      try {
        flush();
      } catch {}
    }
    editorOverlayFlushers.clear();
    for (const dispose of [...editorStyleDisposers]) {
      try {
        dispose();
      } catch {}
    }
    editorStyleDisposers.clear();
    activeEditorSessions.clear();
    for (const el of editorOverlays) {
      try {
        // Prefer the overlay's own close handler / Escape key before falling back to raw DOM removal.
        if (el.isConnected) {
          el.querySelector<HTMLElement>('[aria-label="Close"]')?.click();
        }
        if (el.isConnected) {
          el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        }
        if (el.isConnected) {
          el.remove();
        }
      } catch {}
    }
    editorOverlays.clear();
  };

  scrollLockRelease?.();
  scrollLockRelease = acquireScrollLock();
  document.body.appendChild(backdrop);
  panel.focus();
}

/**
 * Mounts the floating mobile settings launcher button onto `document.body` if missing.
 *
 * @param host Runtime module host passed to `showPanel` on click (defaults to `NOOP_HOST`).
 */
export function ensureLauncher(host: ModuleHost = NOOP_HOST): void {
  if (!document.body) return;
  if (document.getElementById('ala-settings-mobile-launcher')) return;
  const b = document.createElement('button');
  b.id = 'ala-settings-mobile-launcher';
  b.type = 'button';
  b.innerHTML = `${icon('sliders', 18)}<span>AL Additions</span>`;
  b.setAttribute('aria-label', 'Open AL Additions settings');
  b.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showPanel(host);
  });
  document.body.appendChild(b);
}

/**
 * Injects the `AL Additions` sidebar link into AniList's `/settings` navigation container.
 *
 * @param host Runtime module host passed to `showPanel` on click (defaults to `NOOP_HOST`).
 */
export function installSidebar(host: ModuleHost = NOOP_HOST): void {
  if (!document.body) return;
  if (document.getElementById('ala-settings-nav-section')) return;
  if (!findExactText('Profile')) return;
  const dev = findExactText('Developer');
  if (!dev) return;
  // Walk up from AniList's "Developer" nav item until reaching the multi-link nav group wrapper.
  let nav: HTMLElement | null = dev.parentElement;
  while (nav && nav !== document.body && nav.children.length <= 1) nav = nav.parentElement;
  if (!nav || nav === document.body || !nav.parentElement) return;

  const section = document.createElement('div');
  section.id = 'ala-settings-nav-section';
  section.className = 'ala-settings-nav-section';
  section.innerHTML = '<div class="ala-settings-nav-heading">AL Additions</div><a href="#" class="ala-settings-nav-link">Settings</a>';
  section.querySelector('a')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    (e.currentTarget as HTMLElement).classList.add('is-active');
    showPanel(host);
  });
  nav.parentElement.insertBefore(section, nav.nextSibling);
}

/**
 * Initializes settings page integration (styles, sidebar entry, mobile launcher, and SPA route cleanup).
 *
 * @param host Runtime module host forwarded to the settings UI (defaults to `NOOP_HOST`).
 * @returns Idempotent disposer for lifecycle teardown.
 */
export function initSettingsPage(host: ModuleHost = NOOP_HOST): CleanupFn {
  let disposed = false;
  const disposeStyle = addStyle('ala-settings-style', CSS);
  const attempt = debounce(() => {
    if (disposed || !onSettingsPage()) return;
    installSidebar(host);
    ensureLauncher(host);
  }, 100);
  const unsubReady = Core.ready(() => {
    if (!disposed) attempt();
  });
  const unsubBody = Core.onBodyMutation(() => {
    if (
      !disposed &&
      onSettingsPage() &&
      !(document.getElementById('ala-settings-nav-section') && document.getElementById('ala-settings-mobile-launcher'))
    ) {
      attempt();
    }
  });
  const unsubNav = Core.onNavigate(() => {
    if (disposed) return;
    if (onSettingsPage()) {
      attempt();
      return;
    }
    closePanel();
    document.getElementById('ala-settings-nav-section')?.remove();
    document.getElementById('ala-settings-mobile-launcher')?.remove();
  });

  return () => {
    if (disposed) return;
    disposed = true;
    attempt.cancel();
    unsubReady();
    unsubBody();
    unsubNav();
    closePanel();
    document.getElementById('ala-settings-nav-section')?.remove();
    document.getElementById('ala-settings-mobile-launcher')?.remove();
    disposeStyle();
  };
}
