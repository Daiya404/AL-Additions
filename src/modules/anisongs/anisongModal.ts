import { esc } from '../../utils/helpers';
import type { JsonEditorContext } from '../../types';

const DEFAULT_ICON = 'https://www.google.com/s2/favicons?domain=youtube.com&sz=32';
const VALID_ICON_SCHEME_RE = /^\s*https?:\/\//i;

/** Definition of a music/video search provider shortcut shown on song entries. */
export interface SongProviderPreset {
  id: string;
  name: string;
  icon: string;
  url: string;
}

/** Persisted AniSongs provider configuration (`active` preset IDs in display order). */
export interface AniSongsConfig {
  active: string[];
  presets: SongProviderPreset[];
}

/** Normalized song and anime metadata fields available as `{placeholder}` tokens in provider URLs. */
export interface SongParams {
  title: string;
  title_romaji?: string;
  title_jp?: string;
  artist: string;
  artists?: string;
  anime: string;
  anime_romaji?: string;
  anime_en?: string;
  anime_jp?: string;
  year?: string | number;
  season?: string;
  type: 'OP' | 'ED';
  number: number;
  eps?: string;
}

/** Built-in search provider presets shipped with AniSongs. */
export const DEFAULT_PRESETS: SongProviderPreset[] = [
  {
    id: 'youtube',
    name: 'YouTube',
    icon: 'https://www.google.com/s2/favicons?domain=youtube.com&sz=32',
    url: 'https://www.youtube.com/results?search_query={title}+{artist}'
  },
  {
    id: 'youtube_music',
    name: 'YouTube Music',
    icon: 'https://www.google.com/s2/favicons?domain=music.youtube.com&sz=32',
    url: 'https://music.youtube.com/search?q={title}+{artist}'
  },
  {
    id: 'spotify',
    name: 'Spotify',
    icon: 'https://www.google.com/s2/favicons?domain=spotify.com&sz=32',
    url: 'https://open.spotify.com/search/{title}%20{artist}'
  },
  {
    id: 'apple_music',
    name: 'Apple Music',
    icon: 'https://www.google.com/s2/favicons?domain=music.apple.com&sz=32',
    url: 'https://music.apple.com/us/search?term={title}+{artist}'
  },
  {
    id: 'aniplaylist',
    name: 'AniPlaylist',
    icon: 'https://www.google.com/s2/favicons?domain=aniplaylist.com&sz=32',
    url: 'https://aniplaylist.com/{title}'
  },
  {
    id: 'youtube_theme',
    name: 'YouTube (Anime + Theme)',
    icon: 'https://www.google.com/s2/favicons?domain=youtube.com&sz=32',
    url: 'https://www.youtube.com/results?search_query={anime}+{theme}'
  },
  {
    id: 'youtube_jp',
    name: 'YouTube (Japanese Anime + Theme)',
    icon: 'https://www.google.com/s2/favicons?domain=youtube.com&sz=32',
    url: 'https://www.youtube.com/results?search_query={anime_jp}+{theme}'
  }
];

/** Default AniSongs provider config (no active shortcuts enabled until configured by the user). */
export const DEFAULT_ANISONGS_CONFIG: AniSongsConfig = {
  active: [],
  presets: DEFAULT_PRESETS
};

/**
 * Validates and sanitizes an AniSongs provider config (object or JSON string).
 * Enforces HTTP(S) schemes on both URLs and icons, deduplicates preset IDs, and prunes dangling `active` IDs.
 * @param raw Candidate config object or JSON string.
 * @returns Validation result with a sanitized `config` or an `error` message.
 */
export function validateAniSongsConfig(raw: unknown): {
  valid: boolean;
  config?: AniSongsConfig;
  error?: string;
} {
  let data: any = raw;
  if (typeof data === 'string') {
    const trimmed = data.trim();
    if (!trimmed) return { valid: true, config: JSON.parse(JSON.stringify(DEFAULT_ANISONGS_CONFIG)) };
    try {
      data = JSON.parse(trimmed);
    } catch (e: any) {
      return { valid: false, error: `Invalid JSON syntax: ${e.message}` };
    }
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { valid: false, error: 'Configuration must be an object with "active" and "presets".' };
  }

  if (!Array.isArray(data.presets) || !data.presets.length) {
    return { valid: false, error: 'Configuration must contain at least one preset in "presets".' };
  }

  const validPresets: SongProviderPreset[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < data.presets.length; i++) {
    const p = data.presets[i];
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      return { valid: false, error: `Preset at index ${i} is invalid.` };
    }
    const id = String(p.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '_');
    const name = String(p.name || '').trim();
    const url = String(p.url || '').trim();
    const rawIcon = p.icon != null ? String(p.icon).trim() : '';

    if (!id) return { valid: false, error: `Preset at index ${i} requires an ID.` };
    if (!name) return { valid: false, error: `Preset "${id}" requires a name.` };
    if (!url || !/^https?:\/\//i.test(url)) {
      return { valid: false, error: `Preset "${id}" has an invalid URL. Must start with http:// or https://.` };
    }
    if (rawIcon && !VALID_ICON_SCHEME_RE.test(rawIcon)) {
      return { valid: false, error: `Preset "${id}" has an invalid icon URL. Must start with http:// or https://.` };
    }
    const icon = rawIcon || DEFAULT_ICON;
    if (seenIds.has(id)) {
      return { valid: false, error: `Duplicate preset ID "${id}". Each preset ID must be unique.` };
    }
    seenIds.add(id);
    validPresets.push({ id, name, icon, url });
  }

  const rawActive = Array.isArray(data.active) ? data.active : [];
  const validActive = rawActive.map((s: any) => String(s).trim()).filter((id: string) => seenIds.has(id));

  return {
    valid: true,
    config: {
      active: validActive,
      presets: validPresets
    }
  };
}

/**
 * Normalizes an AniSongs config, falling back to `DEFAULT_ANISONGS_CONFIG` on invalid input.
 * @param raw Candidate config object or JSON string.
 * @returns Deep-cloned valid `AniSongsConfig`.
 */
export function getValidAniSongsConfig(raw?: unknown): AniSongsConfig {
  if (raw === undefined) return JSON.parse(JSON.stringify(DEFAULT_ANISONGS_CONFIG));
  const check = validateAniSongsConfig(raw);
  return check.valid && check.config ? check.config : JSON.parse(JSON.stringify(DEFAULT_ANISONGS_CONFIG));
}

/**
 * Substitutes `{placeholder}` tokens into a provider URL template.
 * Uses `+` for spaces when the template already uses `+`-delimited query parameters, and
 * substitutes more-specific tags (e.g. `{title_romaji}`, `{anime_en}`) before base tags.
 * @param template Provider search URL template containing `{placeholder}` tokens.
 * @param params Normalized song and anime metadata values.
 * @returns Formatted search URL, or `'#'` when `template` is invalid.
 */
export function buildProviderUrl(template: string, params: SongParams): string {
  if (!template || typeof template !== 'string') return '#';
  const enc = (s: string) => encodeURIComponent((s || '').trim());
  const encPlus = (s: string) => encodeURIComponent((s || '').trim()).replace(/%20/g, '+');
  const format = template.includes('+') ? encPlus : enc;

  const title = (params.title || '').trim();
  const titleRomaji = (params.title_romaji || title).trim();
  const titleJp = (params.title_jp || title).trim();
  const artist = (params.artist || '').trim();
  const artists = (params.artists || artist).trim();

  const anime = (params.anime || '').trim();
  const animeRomaji = (params.anime_romaji || anime).trim();
  const animeEn = (params.anime_en || anime).trim();
  const animeJp = (params.anime_jp || anime).trim();

  const type = params.type || 'OP';
  const number = String(params.number || 1);
  const theme = `${type}${number}`;
  const year = params.year != null ? String(params.year).trim() : '';
  const season = (params.season || '').trim();
  const eps = (params.eps || '').trim();

  const query = [title, artist].filter(Boolean).join(' ');
  const queryAnime = [anime, theme].filter(Boolean).join(' ');
  const queryJp = [animeJp, theme].filter(Boolean).join(' ');

  return template
    .replace(/\{title_romaji\}/gi, format(titleRomaji))
    .replace(/\{title_jp\}/gi, format(titleJp))
    .replace(/\{title_native\}/gi, format(titleJp))
    .replace(/\{title\}/gi, format(title))
    .replace(/\{artists\}/gi, format(artists))
    .replace(/\{artist\}/gi, format(artist))
    .replace(/\{anime_romaji\}/gi, format(animeRomaji))
    .replace(/\{anime_english\}/gi, format(animeEn))
    .replace(/\{anime_en\}/gi, format(animeEn))
    .replace(/\{anime_native\}/gi, format(animeJp))
    .replace(/\{anime_jp\}/gi, format(animeJp))
    .replace(/\{anime\}/gi, format(anime))
    .replace(/\{year\}/gi, format(year))
    .replace(/\{season\}/gi, format(season))
    .replace(/\{theme\}/gi, format(theme))
    .replace(/\{type\}/gi, format(type))
    .replace(/\{number\}/gi, format(number))
    .replace(/\{eps\}/gi, format(eps))
    .replace(/\{query_anime\}/gi, format(queryAnime))
    .replace(/\{query_jp\}/gi, format(queryJp))
    .replace(/\{query\}/gi, format(query));
}

/**
 * Builds the scoped modal stylesheet for the AniSongs provider editor.
 * @param sel Root CSS selector scoping the modal rules.
 * @returns Scoped CSS text.
 */
const buildAniSongsModalCss = (sel: string): string => `
  ${sel} .ala-core-sheet{height:100%}
  ${sel} .ala-as-tabs{display:flex;gap:6px;margin-bottom:16px;border-bottom:1px solid rgba(var(--color-text-lighter),.14);padding-bottom:10px;overflow-x:auto;-webkit-overflow-scrolling:touch}
  ${sel} .ala-as-tab{padding:6px 14px;border:0;border-radius:4px;background:transparent;color:rgb(var(--color-text-lighter));font:inherit;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap;transition:all .15s}
  ${sel} .ala-as-tab:hover{color:rgb(var(--color-text));background:rgba(var(--color-text-lighter),.1)}
  ${sel} .ala-as-tab.is-active{color:#fff;background:rgb(var(--color-blue))}

  ${sel} .ala-as-box{padding:14px;border-radius:6px;background:rgb(var(--color-background));margin-bottom:16px}
  ${sel} .ala-as-title{margin:0 0 8px;font-size:13px;font-weight:600;color:rgb(var(--color-blue))}
  ${sel} .ala-as-help{font-size:12px;color:rgb(var(--color-text-lighter));margin:0 0 10px;line-height:1.4}

  ${sel} .ala-as-list{display:grid;gap:6px;margin-bottom:12px;min-width:0}
  ${sel} .ala-as-item{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:6px;background:rgb(var(--color-foreground));border:1px solid rgba(var(--color-text-lighter),.12);min-width:0;max-width:100%}
  ${sel} .ala-as-item-icon{width:22px;height:22px;object-fit:contain;border-radius:3px;flex-shrink:0}
  ${sel} .ala-as-item-info{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
  ${sel} .ala-as-item-name{font-size:13px;font-weight:600;display:flex;align-items:center;gap:6px}
  ${sel} .ala-as-item-url{font-size:11px;color:rgb(var(--color-text-lighter));white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:monospace}
  ${sel} .ala-as-item-actions{display:flex;align-items:center;gap:4px;flex-shrink:0}

  ${sel} .ala-as-chip{display:inline-flex;align-items:center;gap:6px;padding:5px 12px;border:1px solid rgba(var(--color-text-lighter),.25);border-radius:14px;background:rgb(var(--color-foreground));color:rgb(var(--color-text));font-size:12px;cursor:pointer;transition:all .15s}
  ${sel} .ala-as-chip:hover{border-color:rgb(var(--color-blue));color:rgb(var(--color-blue))}
  ${sel} .ala-as-chip-group{display:flex;flex-wrap:wrap;gap:6px;margin-top:6px}

  ${sel} .ala-as-form{display:grid;gap:8px;margin-top:8px}
  ${sel} .ala-as-form-row{display:grid;grid-template-columns:1fr 1fr;gap:8px}
  ${sel} .ala-as-field{display:flex;flex-direction:column;gap:4px}
  ${sel} .ala-as-field label{font-size:11px;font-weight:600;color:rgb(var(--color-text-lighter))}
  ${sel} .ala-as-input{width:100%;height:34px;padding:0 8px;border:1px solid rgba(var(--color-text-lighter),.22);border-radius:4px;background:rgb(var(--color-foreground));color:rgb(var(--color-text));font:inherit;font-size:12px}
  ${sel} .ala-as-input:focus{outline:none;border-color:rgb(var(--color-blue))}

  ${sel} .ala-as-var-tags{display:flex;flex-wrap:wrap;gap:5px;margin-top:6px;max-height:120px;overflow-y:auto;padding-bottom:2px}
  ${sel} .ala-as-var-tag{padding:3px 7px;border-radius:3px;font-family:monospace;font-size:11px;background:rgba(var(--color-blue),.15);color:rgb(var(--color-blue));cursor:pointer;user-select:none;touch-action:manipulation}
  ${sel} .ala-as-var-tag:hover{background:rgb(var(--color-blue));color:#fff}

  ${sel} .ala-as-textarea{width:100%;height:280px;padding:10px;border:1px solid rgba(var(--color-text-lighter),.22);border-radius:4px;background:rgb(var(--color-foreground));color:rgb(var(--color-text));font-family:monospace,Consolas,Courier;font-size:12px;line-height:1.4;resize:vertical;tab-size:2}
  ${sel} .ala-as-status{padding:8px 12px;border-radius:4px;font-size:12px;margin-top:10px;display:none}
  ${sel} .ala-as-status--success{background:rgba(var(--color-green,70,211,105),.15);color:rgb(var(--color-green,70,211,105));border:1px solid rgba(var(--color-green,70,211,105),.3)}
  ${sel} .ala-as-status--error{background:rgba(var(--color-red,235,87,87),.15);color:rgb(var(--color-red,235,87,87));border:1px solid rgba(var(--color-red,235,87,87),.3)}

  ${sel} .ala-btn:disabled,
  ${sel} .ala-icon-btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
    pointer-events: none;
    filter: none !important;
  }

  @media (max-width:700px){
    ${sel}{align-items:flex-end;padding:0}
    ${sel} .ala-core-sheet{width:100%;height:92vh;height:92dvh;max-height:92vh;max-height:92dvh;border-radius:14px 14px 0 0}
    ${sel} .ala-core-head{padding:14px 16px}
    ${sel} .ala-core-body{padding:12px 16px}
    ${sel} .ala-core-foot{padding:10px 16px calc(10px + env(safe-area-inset-bottom, 0px));flex-direction:column-reverse;gap:8px}
    ${sel} .ala-core-foot .ala-btn{width:100%;min-height:42px;justify-content:center}

    ${sel} .ala-as-form-row{grid-template-columns:1fr;gap:6px}
    ${sel} .ala-as-input{height:38px;font-size:14px}

    ${sel} .ala-as-item{flex-wrap:wrap;align-items:flex-start;gap:8px;padding:10px}
    ${sel} .ala-as-item-info{flex:1 1 calc(100% - 36px);min-width:0}
    ${sel} .ala-as-item-url{white-space:normal;word-break:break-all;font-size:10px}
    ${sel} .ala-as-item-actions{width:100%;display:flex;gap:6px;margin-top:4px;padding-top:6px;border-top:1px solid rgba(var(--color-text-lighter),.1)}
    ${sel} .ala-as-item-actions .ala-btn{flex:1 1 0;min-height:36px;justify-content:center;font-size:12px}
    ${sel} .ala-as-item-actions .ala-icon-btn{flex:0 0 36px;height:36px}

    ${sel} .ala-as-form-actions{flex-direction:column;gap:8px;width:100%}
    ${sel} .ala-as-form-actions .ala-btn{width:100%;min-height:42px;margin-left:0!important;justify-content:center;text-align:center}

    ${sel} .ala-as-json-actions{flex-direction:column;gap:8px}
    ${sel} .ala-as-json-actions .ala-btn{width:100%;min-height:42px;margin-left:0!important;justify-content:center}
    ${sel} .ala-as-textarea{height:200px}
  }
  `;

/**
 * Opens the AniSongs provider & shortcut customization modal (`Presets` and `JSON` tabs).
 * @param ctx JSON editor modal context and callbacks.
 */
export function openAniSongsModal(ctx: JsonEditorContext): void {
  const checkInit = validateAniSongsConfig(ctx.value);
  let stateConfig: AniSongsConfig =
    checkInit.valid && checkInit.config
      ? JSON.parse(JSON.stringify(checkInit.config))
      : JSON.parse(JSON.stringify(DEFAULT_ANISONGS_CONFIG));

  const modal = ctx.modal({
    id: 'anisongs-modal',
    title: 'Customize Song Search Providers',
    maxWidth: '660px',
    bodyHtml: `
      <div class="ala-as-tabs">
        <button class="ala-as-tab is-active" data-tab="presets" type="button">Shortcuts &amp; Presets</button>
        <button class="ala-as-tab" data-tab="json" type="button">Import / Export JSON</button>
      </div>

      <div id="ala-as-view-presets">
        <div class="ala-as-box">
          <h3 class="ala-as-title">Active Shortcuts</h3>
          <p class="ala-as-help">These search icons appear directly next to each song on anime pages. Use arrows to reorder.</p>
          <div id="ala-as-active-list" class="ala-as-list"></div>
          <div style="font-size:11px;font-weight:600;color:rgb(var(--color-text-lighter));margin-top:8px">Add inactive preset to shortcuts:</div>
          <div id="ala-as-available-chips" class="ala-as-chip-group"></div>
        </div>

        <div class="ala-as-box">
          <h3 class="ala-as-title">All Presets</h3>
          <p class="ala-as-help">Manage available music and video providers.</p>
          <div id="ala-as-preset-list" class="ala-as-list"></div>

          <div style="border-top:1px solid rgba(var(--color-text-lighter),.12);padding-top:12px;margin-top:12px">
            <h4 id="ala-as-form-heading" style="margin:0 0 8px;font-size:12px;color:rgb(var(--color-blue))">Add Custom Preset</h4>
            <div class="ala-as-form">
              <div class="ala-as-form-row">
                <div class="ala-as-field">
                  <label for="ala-as-in-name">Name</label>
                  <input type="text" id="ala-as-in-name" class="ala-as-input" placeholder="e.g. Deezer">
                </div>
                <div class="ala-as-field">
                  <label for="ala-as-in-icon">Favicon / Icon URL</label>
                  <input type="text" id="ala-as-in-icon" class="ala-as-input" placeholder="e.g. https://www.deezer.com/favicon.ico">
                </div>
              </div>
              <div class="ala-as-field">
                <label for="ala-as-in-url">URL Search Template</label>
                <input type="text" id="ala-as-in-url" class="ala-as-input" placeholder="e.g. https://www.deezer.com/search/{title}%20{artist}">
                <div class="ala-as-var-tags">
                  <span class="ala-as-var-tag" data-var="{title}">{title}</span>
                  <span class="ala-as-var-tag" data-var="{title_jp}">{title_jp}</span>
                  <span class="ala-as-var-tag" data-var="{title_romaji}">{title_romaji}</span>
                  <span class="ala-as-var-tag" data-var="{artist}">{artist}</span>
                  <span class="ala-as-var-tag" data-var="{artists}">{artists}</span>
                  <span class="ala-as-var-tag" data-var="{anime}">{anime}</span>
                  <span class="ala-as-var-tag" data-var="{anime_jp}">{anime_jp}</span>
                  <span class="ala-as-var-tag" data-var="{anime_romaji}">{anime_romaji}</span>
                  <span class="ala-as-var-tag" data-var="{anime_en}">{anime_en}</span>
                  <span class="ala-as-var-tag" data-var="{theme}">{theme}</span>
                  <span class="ala-as-var-tag" data-var="{type}">{type}</span>
                  <span class="ala-as-var-tag" data-var="{number}">{number}</span>
                  <span class="ala-as-var-tag" data-var="{year}">{year}</span>
                  <span class="ala-as-var-tag" data-var="{season}">{season}</span>
                  <span class="ala-as-var-tag" data-var="{query}">{query}</span>
                  <span class="ala-as-var-tag" data-var="{query_anime}">{query_anime}</span>
                  <span class="ala-as-var-tag" data-var="{query_jp}">{query_jp}</span>
                </div>
              </div>
              <div class="ala-as-form-actions" style="display:flex;gap:8px;margin-top:6px">
                <button type="button" class="ala-btn ala-btn--sm ala-btn--primary" id="ala-as-btn-save-preset">Add Preset</button>
                <button type="button" class="ala-btn ala-btn--sm" id="ala-as-btn-cancel-preset" style="display:none">Cancel</button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div id="ala-as-view-json" style="display:none">
        <div class="ala-as-box">
          <h3 class="ala-as-title">Raw JSON Configuration</h3>
          <p class="ala-as-help">View, export, or paste preset definitions and active provider arrays.</p>
          <textarea id="ala-as-json-area" class="ala-as-textarea" spellcheck="false"></textarea>
          <div id="ala-as-json-status" class="ala-as-status"></div>
          <div class="ala-as-json-actions" style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap">
            <button type="button" class="ala-btn ala-btn--primary" id="ala-as-btn-apply-json">Apply JSON</button>
            <button type="button" class="ala-btn" id="ala-as-btn-copy-json">Copy to Clipboard</button>
            <button type="button" class="ala-btn" id="ala-as-btn-reset-defaults" style="margin-left:auto">Reset Defaults</button>
          </div>
        </div>
      </div>
    `,
    footerHtml: `
      <button class="ala-btn ala-btn--primary" id="ala-as-btn-done" type="button">Apply &amp; Save</button>
      <button class="ala-btn" type="button" data-ala-close>Cancel</button>
    `,
    style: buildAniSongsModalCss
  });
  const { backdrop, close } = modal;

  const onClick = (selector: string, fn: EventListener) => {
    const el = backdrop.querySelector(selector);
    if (el) modal.listen(el, 'click', fn);
  };

  const tabs = backdrop.querySelectorAll<HTMLButtonElement>('.ala-as-tab');
  const viewPresets = backdrop.querySelector('#ala-as-view-presets') as HTMLElement;
  const viewJson = backdrop.querySelector('#ala-as-view-json') as HTMLElement;
  const jsonArea = backdrop.querySelector('#ala-as-json-area') as HTMLTextAreaElement;
  const jsonStatus = backdrop.querySelector('#ala-as-json-status') as HTMLElement;

  tabs.forEach((t) => {
    modal.listen(t, 'click', () => {
      tabs.forEach((o) => o.classList.toggle('is-active', o === t));
      const isJson = t.dataset.tab === 'json';
      viewPresets.style.display = isJson ? 'none' : 'block';
      viewJson.style.display = isJson ? 'block' : 'none';
      if (isJson) {
        jsonArea.value = JSON.stringify(stateConfig, null, 2);
        jsonStatus.style.display = 'none';
      }
    });
  });

  const urlInput = backdrop.querySelector('#ala-as-in-url') as HTMLInputElement;
  const nameInput = backdrop.querySelector('#ala-as-in-name') as HTMLInputElement;
  const iconInput = backdrop.querySelector('#ala-as-in-icon') as HTMLInputElement;
  const formHeading = backdrop.querySelector('#ala-as-form-heading') as HTMLElement;
  const savePresetBtn = backdrop.querySelector('#ala-as-btn-save-preset') as HTMLButtonElement;
  const cancelPresetBtn = backdrop.querySelector('#ala-as-btn-cancel-preset') as HTMLButtonElement;
  const activeList = backdrop.querySelector('#ala-as-active-list') as HTMLElement;
  const availableChips = backdrop.querySelector('#ala-as-available-chips') as HTMLElement;
  const presetList = backdrop.querySelector('#ala-as-preset-list') as HTMLElement;
  let editingPresetId: string | null = null;

  backdrop.querySelectorAll<HTMLSpanElement>('.ala-as-var-tag').forEach((chip) => {
    modal.listen(chip, 'click', () => {
      const tag = chip.dataset.var || '';
      urlInput.value += tag;
      urlInput.focus();
    });
  });

  const resetForm = () => {
    editingPresetId = null;
    formHeading.textContent = 'Add Custom Preset';
    savePresetBtn.textContent = 'Add Preset';
    cancelPresetBtn.style.display = 'none';
    nameInput.value = '';
    iconInput.value = '';
    urlInput.value = '';
  };
  modal.listen(cancelPresetBtn, 'click', resetForm);

  modal.listen(savePresetBtn, 'click', async () => {
    if (savePresetBtn.disabled) return;
    const name = nameInput.value.trim();
    const url = urlInput.value.trim();
    const rawIcon = iconInput.value.trim();

    const showFormError = async (msg: string) => {
      savePresetBtn.disabled = true;
      try {
        await ctx.alert(msg);
      } finally {
        if (!modal.signal.aborted) savePresetBtn.disabled = false;
      }
    };

    if (!name) return void (await showFormError('Please enter a preset name.'));
    if (!url || !/^https?:\/\//i.test(url)) {
      return void (await showFormError('Please enter a valid URL template starting with http:// or https://.'));
    }
    if (rawIcon && !VALID_ICON_SCHEME_RE.test(rawIcon)) {
      return void (await showFormError('Please enter a valid icon URL starting with http:// or https://.'));
    }
    const icon =
      rawIcon ||
      `https://www.google.com/s2/favicons?domain=${encodeURIComponent(url.replace(/^https?:\/\//i, '').split('/')[0])}&sz=32`;

    if (editingPresetId) {
      const idx = stateConfig.presets.findIndex((p) => p.id === editingPresetId);
      if (idx !== -1) {
        stateConfig.presets[idx] = { ...stateConfig.presets[idx], name, icon, url };
      }
    } else {
      // Disambiguate colliding custom IDs so rapid additions or matching names remain unique.
      const base = name.toLowerCase().replace(/[^a-z0-9_-]/g, '_') || 'preset';
      let id = `${base}_${Math.floor(Math.random() * 1000)}`;
      const candidateBase = id;
      let suffix = 1;
      while (stateConfig.presets.some((p) => p.id === id)) {
        id = `${candidateBase}_${suffix++}`;
      }
      stateConfig.presets.push({ id, name, icon, url });
      stateConfig.active.push(id);
    }

    resetForm();
    renderUI();
  });

  function renderUI() {
    const presetMap = new Map<string, SongProviderPreset>();
    stateConfig.presets.forEach((p) => presetMap.set(p.id, p));

    stateConfig.active = stateConfig.active.filter((id) => presetMap.has(id));

    if (!stateConfig.active.length) {
      activeList.innerHTML = `<div style="font-size:12px;color:rgb(var(--color-text-lighter));padding:8px 0">No active shortcuts selected. Tap an available preset below to activate it.</div>`;
    } else {
      const totalActive = stateConfig.active.length;
      activeList.innerHTML = stateConfig.active
        .map((id, idx) => {
          const p = presetMap.get(id)!;
          const isTop = idx === 0;
          const isBottom = idx === totalActive - 1;

          return `
          <div class="ala-as-item" data-id="${esc(p.id)}">
            <img class="ala-as-item-icon" src="${esc(p.icon)}" alt="">
            <div class="ala-as-item-info">
              <span class="ala-as-item-name">${esc(p.name)}</span>
              <span class="ala-as-item-url">${esc(p.url)}</span>
            </div>
            <div class="ala-as-item-actions">
              <button type="button" class="ala-btn ala-btn--sm ala-as-act-up" data-idx="${idx}" ${isTop ? 'disabled' : ''} title="Move Up">▲</button>
              <button type="button" class="ala-btn ala-btn--sm ala-as-act-down" data-idx="${idx}" ${isBottom ? 'disabled' : ''} title="Move Down">▼</button>
              <button type="button" class="ala-btn ala-btn--sm ala-btn--danger ala-as-act-remove" data-id="${esc(p.id)}" title="Remove from active">✕</button>
            </div>
          </div>
        `;
        })
        .join('');
    }

    const activeSet = new Set(stateConfig.active);
    const inactivePresets = stateConfig.presets.filter((p) => !activeSet.has(p.id));
    if (!inactivePresets.length) {
      availableChips.innerHTML = `<span style="font-size:12px;color:rgb(var(--color-text-lighter))">All presets are currently active.</span>`;
    } else {
      availableChips.innerHTML = inactivePresets
        .map(
          (p) => `
          <button type="button" class="ala-as-chip ala-as-chip-activate" data-id="${esc(p.id)}">
            <img style="width:14px;height:14px;object-fit:contain" src="${esc(p.icon)}" alt="">
            <span>+ ${esc(p.name)}</span>
          </button>
        `
        )
        .join('');
    }

    presetList.innerHTML = stateConfig.presets
      .map((p) => {
        const isActive = activeSet.has(p.id);
        return `
        <div class="ala-as-item" data-id="${esc(p.id)}">
          <img class="ala-as-item-icon" src="${esc(p.icon)}" alt="">
          <div class="ala-as-item-info">
            <span class="ala-as-item-name">
              ${esc(p.name)}
              ${isActive ? `<span style="font-size:10px;padding:1px 5px;border-radius:3px;background:rgba(var(--color-blue),.15);color:rgb(var(--color-blue))">Active</span>` : ''}
            </span>
            <span class="ala-as-item-url">${esc(p.url)}</span>
          </div>
          <div class="ala-as-item-actions">
            <button type="button" class="ala-btn ala-btn--sm ala-as-btn-edit-preset" data-id="${esc(p.id)}">Edit</button>
            <button type="button" class="ala-icon-btn ala-as-btn-del-preset" data-id="${esc(p.id)}" title="Delete preset">✕</button>
          </div>
        </div>
      `;
      })
      .join('');

    // Bind icon error fallback via DOM listeners rather than inline onerror attributes.
    for (const container of [activeList, availableChips, presetList]) {
      container.querySelectorAll<HTMLImageElement>('img').forEach((img) => {
        img.addEventListener(
          'error',
          () => {
            if (img.src !== DEFAULT_ICON) img.src = DEFAULT_ICON;
          },
          { once: true, signal: modal.signal }
        );
      });
    }
  }

  modal.listen(activeList, 'click', (e) => {
    const target = e.target as HTMLElement;
    const upBtn = target.closest<HTMLButtonElement>('.ala-as-act-up');
    if (upBtn) {
      if (upBtn.disabled) return;
      const idx = Number(upBtn.dataset.idx);
      if (idx > 0) {
        const temp = stateConfig.active[idx - 1];
        stateConfig.active[idx - 1] = stateConfig.active[idx];
        stateConfig.active[idx] = temp;
        renderUI();
      }
      return;
    }
    const downBtn = target.closest<HTMLButtonElement>('.ala-as-act-down');
    if (downBtn) {
      if (downBtn.disabled) return;
      const idx = Number(downBtn.dataset.idx);
      if (idx < stateConfig.active.length - 1) {
        const temp = stateConfig.active[idx + 1];
        stateConfig.active[idx + 1] = stateConfig.active[idx];
        stateConfig.active[idx] = temp;
        renderUI();
      }
      return;
    }
    const removeBtn = target.closest<HTMLButtonElement>('.ala-as-act-remove');
    if (removeBtn) {
      const id = removeBtn.dataset.id;
      stateConfig.active = stateConfig.active.filter((a) => a !== id);
      renderUI();
    }
  });

  modal.listen(availableChips, 'click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('.ala-as-chip-activate');
    if (!btn) return;
    const id = btn.dataset.id;
    if (id && !stateConfig.active.includes(id)) {
      stateConfig.active.push(id);
      renderUI();
    }
  });

  // Guard against concurrent edit/delete clicks while an async confirm/alert dialog is open.
  let presetActionPending = false;
  modal.listen(presetList, 'click', async (e) => {
    const target = e.target as HTMLElement;
    const editBtn = target.closest<HTMLButtonElement>('.ala-as-btn-edit-preset');
    if (editBtn) {
      if (presetActionPending) return;
      const id = editBtn.dataset.id;
      const p = stateConfig.presets.find((x) => x.id === id);
      if (!p) return;
      editingPresetId = p.id;
      formHeading.textContent = `Edit Preset: ${p.name}`;
      savePresetBtn.textContent = 'Update Preset';
      cancelPresetBtn.style.display = 'inline-flex';
      nameInput.value = p.name;
      iconInput.value = p.icon;
      urlInput.value = p.url;
      nameInput.focus();
      return;
    }
    const delBtn = target.closest<HTMLButtonElement>('.ala-as-btn-del-preset');
    if (delBtn) {
      if (presetActionPending || delBtn.disabled) return;
      const id = delBtn.dataset.id;
      if (!id) return;
      if (stateConfig.presets.length <= 1) {
        presetActionPending = true;
        delBtn.disabled = true;
        try {
          await ctx.alert('You must have at least one preset configured.');
        } finally {
          presetActionPending = false;
          if (!modal.signal.aborted && delBtn.isConnected) delBtn.disabled = false;
        }
        return;
      }
      presetActionPending = true;
      delBtn.disabled = true;
      let confirmed = false;
      try {
        confirmed = await ctx.confirm({
          title: 'Delete Preset',
          message: 'Delete preset?',
          confirmText: 'Delete',
          danger: true
        });
      } finally {
        presetActionPending = false;
        if (!modal.signal.aborted && delBtn.isConnected) delBtn.disabled = false;
      }
      if (!confirmed || modal.signal.aborted || ctx.signal.aborted) return;
      stateConfig.presets = stateConfig.presets.filter((p) => p.id !== id);
      stateConfig.active = stateConfig.active.filter((a) => a !== id);
      if (editingPresetId === id) resetForm();
      renderUI();
    }
  });

  const copyJsonBtn = backdrop.querySelector<HTMLButtonElement>('#ala-as-btn-copy-json');
  if (copyJsonBtn) {
    modal.listen(copyJsonBtn, 'click', async () => {
      if (copyJsonBtn.disabled) return;
      copyJsonBtn.disabled = true;
      try {
        try {
          await navigator.clipboard.writeText(jsonArea.value);
        } catch (_) {
          // Fallback for non-HTTPS contexts or userscript sandboxes lacking Clipboard API access.
          jsonArea.select();
          document.execCommand?.('copy');
        }
        if (modal.signal.aborted || ctx.signal.aborted) return;
        ctx.toast.success('Copied configuration to clipboard!');
      } finally {
        if (!modal.signal.aborted) copyJsonBtn.disabled = false;
      }
    });
  }

  const resetDefaultsBtn = backdrop.querySelector<HTMLButtonElement>('#ala-as-btn-reset-defaults');
  if (resetDefaultsBtn) {
    modal.listen(resetDefaultsBtn, 'click', async () => {
      if (resetDefaultsBtn.disabled) return;
      resetDefaultsBtn.disabled = true;
      try {
        const confirmed = await ctx.confirm({
          title: 'Reset Defaults',
          message: 'Reset all music search providers and shortcuts to default settings?',
          confirmText: 'Reset',
          danger: true
        });
        if (!confirmed || modal.signal.aborted || ctx.signal.aborted) return;
        stateConfig = JSON.parse(JSON.stringify(DEFAULT_ANISONGS_CONFIG));
        jsonArea.value = JSON.stringify(stateConfig, null, 2);
        resetForm();
        renderUI();
        jsonStatus.className = 'ala-as-status ala-as-status--success';
        jsonStatus.textContent = 'Reset to default presets.';
        jsonStatus.style.display = 'block';
      } finally {
        if (!modal.signal.aborted) resetDefaultsBtn.disabled = false;
      }
    });
  }

  onClick('#ala-as-btn-apply-json', () => {
    const check = validateAniSongsConfig(jsonArea.value);
    if (!check.valid || !check.config) {
      jsonStatus.className = 'ala-as-status ala-as-status--error';
      jsonStatus.textContent = check.error || 'Invalid configuration JSON';
      jsonStatus.style.display = 'block';
      return;
    }
    stateConfig = check.config;
    resetForm();
    renderUI();
    jsonStatus.className = 'ala-as-status ala-as-status--success';
    jsonStatus.textContent = 'Configuration applied successfully!';
    jsonStatus.style.display = 'block';
  });

  const doneBtn = backdrop.querySelector<HTMLButtonElement>('#ala-as-btn-done');
  if (doneBtn) {
    modal.listen(doneBtn, 'click', async () => {
      if (doneBtn.disabled) return;
      const check = validateAniSongsConfig(stateConfig);
      if (!check.valid || !check.config) {
        doneBtn.disabled = true;
        try {
          await ctx.alert(check.error || 'Invalid configuration');
        } finally {
          if (!modal.signal.aborted) doneBtn.disabled = false;
        }
        return;
      }
      if (modal.signal.aborted || ctx.signal.aborted) return;
      ctx.onApply(check.config);
      close();
    });
  }

  renderUI();
}