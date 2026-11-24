import type { Importer } from '../types.ts';
import { claudeImporter } from './claude.ts';
import { codexImporter } from './codex.ts';
import { copilotImporter } from './copilot.ts';
import { dshImporter } from './dsh.ts';
import { geminiImporter, qwenImporter } from './gemini.ts';
import { grokImporter } from './grok.ts';
import { kimiImporter } from './kimi.ts';
import { opencodeImporter } from './opencode.ts';
import { piImporter } from './pi.ts';

/** Every supported harness, in the order the UI lists them. */
export const ALL_IMPORTERS: Importer[] = [codexImporter, claudeImporter, geminiImporter, kimiImporter, opencodeImporter, qwenImporter, dshImporter, copilotImporter, piImporter, grokImporter];
