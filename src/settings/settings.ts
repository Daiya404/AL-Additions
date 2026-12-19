import { store, safe, esc, parseToggle } from '../utils/helpers';
import {
  SETTING_PREFIX,
  type SettingRow,
  type SettingOption,
  type SettingType,
  type FeatureMeta,
  type RegisteredFeature
} from '../types';

export { SETTING_PREFIX as PREFIX };
const PREFIX = SETTING_PREFIX;
export const features: RegisteredFeature[] = [];
export const ROWS: Record<string, SettingRow> = {};

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

/**
 * Deep-clones plain JSON values and omits own `__proto__` properties so callers never mutate
 * `ROWS.*.def` in place or propagate prototype-polluting keys.
 *
 * @param val JSON-compatible value to clone.
 * @returns Deep-cloned value without own `__proto__` keys.
 */
function cloneJsonValue<T>(val: T): T {
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map((item) => cloneJsonValue(item)) as unknown as T;
  const out: Record<string, any> = {};
  for (const key of Object.keys(val)) {
    if (key === '__proto__') continue;
    out[key] = cloneJsonValue((val as Record<string, any>)[key]);
  }
  return out as T;
}

/**
 * Validates and rounds a numeric input into `[min ?? 0, max ?? 100]`, rejecting booleans/arrays/empty strings.
 *
 * @param v Raw numeric or string input.
 * @param r Optional setting row supplying `min` and `max` bounds.
 * @returns `{ ok: true, value }` when valid, or `{ ok: false }` otherwise.
 */
function parseAndNormalizeNumber(v: any, r?: SettingRow): { ok: true; value: number } | { ok: false } {
  if (typeof v !== 'number' && typeof v !== 'string') return { ok: false };
  if (typeof v === 'string' && v.trim() === '') return { ok: false };
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return { ok: false };
  const min = r?.min ?? 0;
  const max = r?.max ?? 100;
  return { ok: true, value: Math.max(min, Math.min(max, n)) };
}

/**
 * Parses, sanitizes, and validates JSON setting values via `r.validate` (if present).
 * Clones both the input and validated output to isolate defaults and caller objects.
 *
 * @param v Raw JSON string or object value.
 * @param r Optional setting row supplying a `validate` callback.
 * @returns `{ ok: true, value }` when valid, or `{ ok: false }` otherwise.
 */
function parseAndValidateJson(v: any, r?: SettingRow): { ok: true; value: any } | { ok: false } {
  if (v == null) return { ok: false };
  let val = v;
  if (typeof val === 'string') {
    try {
      val = JSON.parse(val);
    } catch (_) {
      return { ok: false };
    }
  }
  val = cloneJsonValue(val);
  if (r?.validate) {
    let check: any;
    try {
      check = r.validate(val);
    } catch (_) {
      return { ok: false };
    }
    if (check === false) return { ok: false };
    if (check && typeof check === 'object') {
      if (check.valid === false) return { ok: false };
      const resolved = check.value ?? check.tiers ?? check.config ?? check.overrides ?? val;
      return { ok: true, value: cloneJsonValue(resolved) };
    }
  }
  return { ok: true, value: val };
}

const textIO = {
  read: (el: HTMLInputElement | HTMLSelectElement) => el.value,
  write: (el: HTMLInputElement | HTMLSelectElement, v: any) => {
    el.value = v;
  }
};

/** Normalization, HTML template rendering, and DOM I/O adapters per setting type. */
export const TYPES: Record<
  SettingType,
  {
    normalize: (v: any, r?: SettingRow) => any;
    html: (r: SettingRow, v: any) => string;
    read: (el: any) => any;
    write: (el: any, v: any) => void;
  }
> = {
  toggle: {
    normalize: (v) => parseToggle(v),
    html: (r, v) =>
      `<span class="ala-switch"><input type="checkbox" data-key="${esc(r.key)}" ${v ? 'checked' : ''}><span class="ala-slider"></span></span>`,
    read: (el: HTMLInputElement) => el.checked,
    write: (el: HTMLInputElement, v) => {
      el.checked = !!v;
    }
  },
  number: {
    normalize: (v, r) => {
      const res = parseAndNormalizeNumber(v, r);
      return res.ok ? res.value : r?.def;
    },
    html: (r, v) =>
      `<input type="number" data-key="${esc(r.key)}" min="${esc(r.min ?? 0)}" max="${esc(r.max ?? 100)}" step="1" inputmode="numeric" value="${esc(v)}">`,
    ...textIO
  },
  select: {
    normalize: (v, r) => (r?.options?.some((o) => o[0] === v) ? v : r?.def),
    html: (r, v) =>
      `<select data-key="${esc(r.key)}">${(r.options || [])
        .map(([val, label]) => `<option value="${esc(val)}" ${v === val ? 'selected' : ''}>${esc(label)}</option>`)
        .join('')}</select>`,
    ...textIO
  },
  list: {
    normalize: (v, r) => {
      let arr: string[] = [];
      if (typeof v === 'string') {
        arr = v
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean);
      } else if (Array.isArray(v)) {
        arr = v
          .filter((x): x is string | number => typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x)))
          .map((x) => String(x).trim())
          .filter(Boolean);
      }
      return arr.length ? arr : Array.isArray(r?.def) ? r.def.slice() : [];
    },
    html: (r, v) =>
      `<input type="text" data-key="${esc(r.key)}" value="${esc((v || []).join(', '))}" autocomplete="off" autocapitalize="off" spellcheck="false">`,
    read: (el: HTMLInputElement) => el.value,
    write: (el: HTMLInputElement, v: string[]) => {
      el.value = v.join(', ');
    }
  },
  json: {
    normalize: (v, r) => {
      const res = parseAndValidateJson(v, r);
      return res.ok ? res.value : cloneJsonValue(r?.def);
    },
    html: (r, v) =>
      `<input type="hidden" data-key="${esc(r.key)}" value="${esc(JSON.stringify(v))}"><button type="button" class="ala-btn ala-btn--secondary ala-btn--edit-json" id="ala-btn-edit-${esc(r.key)}">Customize</button>`,
    read: (el: HTMLInputElement) => {
      try {
        return JSON.parse(el.value);
      } catch (_) {
        const key = el.dataset?.key;
        return key && hasOwn(ROWS, key) ? cloneJsonValue(ROWS[key].def) : undefined;
      }
    },
    write: (el: HTMLInputElement, v: any) => {
      el.value = JSON.stringify(v);
    }
  }
};

/**
 * Registers a feature module's main toggle and option rows into `ROWS` and `features`.
 * Validates toggle defaults (`false`), reserved debug channels (`"general"`), and key uniqueness
 * upfront so collisions roll back atomically without partial state.
 *
 * @param f Feature metadata and option definitions to register.
 */
function register(f: FeatureMeta): void {
  const toggleType = f.type || 'toggle';
  const toggleDef = f.def !== undefined ? f.def : toggleType === 'json' ? {} : false;
  if (toggleType === 'toggle' && toggleDef !== false) {
    throw new Error(`Toggle setting "${f.key}" for module "${f.id}" must default to false`);
  }

  const toggle: SettingRow = {
    key: f.key,
    type: toggleType,
    def: toggleDef,
    legacy: f.legacy || [],
    title: f.title,
    help: f.help
  };
  const options: SettingRow[] = (f.options || []).map((o) => ({
    ...o,
    legacy: o.legacy || []
  }));

  const batch = [toggle, ...options];
  if (f.debug && f.debug.debug !== false) {
    const channelEntries = Object.entries(f.debug.channels || {});
    for (const [chId] of channelEntries) {
      if (chId.toLowerCase() === 'general') {
        throw new Error(
          `Debug channel "${chId}" for module "${f.id}" conflicts with reserved "general" channel`
        );
      }
    }
  }
  // Validate the whole batch before mutating `ROWS` or `features` so duplicate keys fail atomically.
  const seenKeys = new Set<string>();
  for (const row of batch) {
    if (seenKeys.has(row.key) || hasOwn(ROWS, row.key)) {
      throw new Error(`Duplicate setting: ${row.key}`);
    }
    seenKeys.add(row.key);
  }

  for (const row of batch) {
    row.legacy = [...new Set([row.key, ...row.legacy])];
    ROWS[row.key] = row;
  }

  features.push({
    id: f.id,
    section: f.section || 'Other',
    title: f.title,
    help: f.help,
    toggle,
    options,
    layer: f.layer ?? 'feature',
    hosts: f.hosts,
    requiresReload: f.requiresReload,
    dependsOn: f.dependsOn,
    after: f.after,
    accounts: f.accounts,
    debug: f.debug,
    standalone: f.standalone
  });
}

/**
 * Registers a standalone core setting row (outside feature modules) into `ROWS`.
 *
 * @param o Core setting definition.
 * @returns Registered setting row descriptor.
 */
function registerCoreSetting(o: SettingOption): SettingRow {
  const rowType = o.type || 'toggle';
  const rowDef = o.def !== undefined ? o.def : rowType === 'json' ? {} : false;
  if (rowType === 'toggle' && rowDef !== false) {
    throw new Error(`Toggle setting "${o.key}" must default to false`);
  }
  if (hasOwn(ROWS, o.key)) {
    throw new Error(`Duplicate setting: ${o.key}`);
  }
  const row: SettingRow = {
    ...o,
    type: rowType,
    def: rowDef,
    legacy: [...new Set([o.key, ...(o.legacy || [])])]
  };
  ROWS[row.key] = row;
  return row;
}

/**
 * Checks whether a registered setting has an explicitly stored value (throws on unregistered keys).
 *
 * @param key Registered setting key.
 * @returns `true` if a value is persisted in storage for `key`.
 */
function has(key: string): boolean {
  if (!hasOwn(ROWS, key)) throw new Error(`Unknown setting: ${key}`);
  return store.get(PREFIX + key, undefined) !== undefined;
}

/**
 * Reads and normalizes a registered setting value, falling back to its default.
 *
 * @param key Registered setting key.
 * @returns Normalized setting value.
 */
function get(key: string): any {
  if (!hasOwn(ROWS, key)) throw new Error(`Unknown setting: ${key}`);
  const r = ROWS[key];
  return TYPES[r.type].normalize(store.get(PREFIX + key, r.def), r);
}

/**
 * Normalizes and persists a registered setting value under `SETTING_PREFIX + key`.
 *
 * @param key Registered setting key.
 * @param raw Raw value to normalize and store.
 */
function set(key: string, raw: any): void {
  if (!hasOwn(ROWS, key)) throw new Error(`Unknown setting: ${key}`);
  const r = ROWS[key];
  const normalized = TYPES[r.type].normalize(raw, r);
  store.set(PREFIX + key, normalized);
}

function readLegacyLocalStorage(name: string): string | null {
  try {
    return localStorage.getItem('ALAdditions:' + name);
  } catch (_) {
    // Restricted storage contexts may throw SecurityError on localStorage access.
    return null;
  }
}

function normalizeMigratedValue(r: SettingRow, v: any): { ok: true; value: any } | { ok: false } {
  if (r.type === 'number') return parseAndNormalizeNumber(v, r);
  if (r.type === 'json') {
    const res = parseAndValidateJson(v, r);
    if (!res.ok || res.value == null) return { ok: false };
    return res;
  }
  return { ok: true, value: TYPES[r.type].normalize(v, r) };
}

/**
 * Migrates legacy prefixed keys and `ALAdditions:*` localStorage entries into current keys,
 * skipping corrupt legacy values instead of writing invalid defaults over unset keys.
 */
function migrate(): void {
  safe(() => {
    // @migration(from: "v0.9.0", kind: "cleanup", sunset: "2-3 releases")
    store.del('al_token');
  }, 'settings migration: al_token');

  for (const r of Object.values(ROWS)) {
    safe(() => {
      if (store.get(PREFIX + r.key, undefined) !== undefined) return;
      for (const name of r.legacy) {
        // @migration(from: "v0.8.0", kind: "storage", sunset: "2-3 releases")
        let v: any = store.get(PREFIX + name, undefined);
        if (v === undefined) {
          // @migration(from: "pre-0.8.0", kind: "storage", sunset: "2-3 releases")
          const raw = readLegacyLocalStorage(name);
          if (raw != null) {
            try {
              v = JSON.parse(raw);
            } catch (_) {
              if (r.type === 'json') continue;
              v = raw;
            }
          }
        }
        if (v !== undefined) {
          const normalized = normalizeMigratedValue(r, v);
          if (!normalized.ok) continue;
          store.set(PREFIX + r.key, normalized.value);
          break;
        }
      }
    }, `settings migration: ${r.key}`);
  }
}

export const Settings = { has, get, set, register, registerCoreSetting, migrate };
