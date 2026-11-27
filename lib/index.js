import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const PROVIDER_NAME = 'dsh-safe-restart';
const SKILL_MD_URL = new URL('../SKILL.md', import.meta.url);
const RESOURCE_BASE = {
  kind: 'directory',
  path: fileURLToPath(new URL('../', import.meta.url)),
};

function stripFrontmatter(raw) {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(raw);
  return (match ? raw.slice(match[0].length) : raw).trim();
}

const CANDIDATE = {
  name: 'dsh-safe-restart',
  description:
    'Zero-downtime-preflight, turn-aware safe restart and automatic Remote-verified rollback workflow for DeepSeek Harness (`dsh web`). Use whenever restarting DSH Web, applying plugin/bundle upgrades, editing Cordis profile patches, or diagnosing a restart/rollback.',
  whenToUse:
    'Whenever the user asks to restart DeepSeek Harness (`dsh web`), activate newly built/installed plugins or profile config changes, or ensure `ds-harness-remote` reconnects safely without losing remote access.',
  invocation: {
    modelInvocable: true,
    userInvocable: true,
  },
  provider: PROVIDER_NAME,
  source: 'bundled',
  resourceBase: RESOURCE_BASE,
  rank: 900,
  locator: SKILL_MD_URL,
};

const provider = {
  name: PROVIDER_NAME,
  list: () => Promise.resolve([CANDIDATE]),
  async get() {
    const raw = await readFile(SKILL_MD_URL, 'utf8');
    return {
      name: CANDIDATE.name,
      description: CANDIDATE.description,
      whenToUse: CANDIDATE.whenToUse,
      invocation: CANDIDATE.invocation,
      provider: CANDIDATE.provider,
      source: CANDIDATE.source,
      resourceBase: RESOURCE_BASE,
      content: stripFrontmatter(raw),
    };
  },
};

export const name = 'dsh-safe-restart';
export const inject = ['skills'];

export function apply(ctx) {
  ctx.skills.registerProvider(() => provider);
}

export default { name, inject, apply };
