import 'vite-plugin-monkey/dist/client';
import { Core } from './core/observer';
import './settings/devMode';
import { initSettingsPage } from './settings/panel';
import {
  configureCoreServices,
  createModuleHost,
  registerShellModule,
  runMigrations,
  startModules
} from './core/registry';
import { runAccountAuthCallbacks } from './core/accounts';
import { AniList, anilistApiClient } from './api/anilist';
import './api/mal';

// Provide core API and session services before any module executes or accesses CoreCatalog.
configureCoreServices({
  api: anilistApiClient,
  session: AniList.session
});

// Eagerly register all feature modules via their side-effecting defineModule() calls.
import.meta.glob('./modules/*/index.ts', { eager: true });

registerShellModule('settings', () => initSettingsPage(createModuleHost()));

// Migrate legacy storage and capture OAuth/auth callbacks before modules initialize.
runMigrations();
void runAccountAuthCallbacks();

// Start early (intercept/preload) modules immediately at document-start, then defer DOM modules until ready.
startModules(true);
Core.ready(() => startModules(false));
