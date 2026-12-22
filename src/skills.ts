import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SkillRef } from './store.ts';

export interface DiscoveredSkill extends SkillRef {
  origin: 'project' | 'personal' | 'plugin';
}
export interface LookupOptions {
  cwd?: string;
  claudeDir?: string;
}
interface PluginInstall {
  installPath?: string;
  projectPath?: string;
}
interface PluginRegistry {
  plugins?: Record<string, PluginInstall | PluginInstall[]>;
}

const SKIP_COPY = new Set(['.git', 'node_modules']);
const configDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const isSkill = (dir: string) => fs.statSync(path.join(dir, 'SKILL.md'), { throwIfNoEntry: false })?.isFile() ?? false;

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) as T; } catch { return null; }
}

// Synced skills sit a few folders deep, next to dot folders holding stale copies.
function skillFolders(root: string, depth = 3): string[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules' && (e.isDirectory() || e.isSymbolicLink()))
    .map((e) => path.join(root, e.name))
    .sort()
    .flatMap((dir) => (isSkill(dir) ? [dir] : depth > 1 ? skillFolders(dir, depth - 1) : []));
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function pluginSkills(claudeDir: string, cwd: string): DiscoveredSkill[] {
  const installed = readJson<PluginRegistry>(path.join(claudeDir, 'plugins', 'installed_plugins.json'))?.plugins ?? {};
  return Object.entries(installed).flatMap(([id, installs]) => {
    const plugin = id.replace(/@[^@]*$/, '');
    return [installs].flat()
      .filter((i) => !i?.projectPath || isInside(cwd, i.projectPath))
      .flatMap(({ installPath }): DiscoveredSkill[] => {
        if (!installPath) return [];
        const extra = readJson<{ skills?: unknown }>(path.join(installPath, '.claude-plugin', 'plugin.json'))?.skills ?? [];
        const roots = ['skills', ...[extra].flat().filter((p): p is string => typeof p === 'string')];
        const found: DiscoveredSkill[] = roots.map((r) => path.resolve(installPath, r))
          .flatMap((dir) => (isSkill(dir) ? [dir] : skillFolders(dir, 1)))
          .map((source) => ({ name: `${plugin}:${path.basename(source)}`, source, origin: 'plugin' as const }));
        if (isSkill(installPath)) found.push({ name: `${plugin}:${plugin}`, source: installPath, origin: 'plugin' });
        return found;
      });
  });
}

/** Installed skills; when a name appears twice, the first source (project, personal, plugin) wins. */
export function discoverSkills({ cwd = process.cwd(), claudeDir = configDir() }: LookupOptions = {}): DiscoveredSkill[] {
  const from = (root: string, origin: DiscoveredSkill['origin']) => skillFolders(root).map((source) => ({ name: path.basename(source), source, origin }));
  const seen = new Set<string>();
  return [
    ...from(path.resolve(cwd, '.claude', 'skills'), 'project'),
    ...from(path.resolve(claudeDir, 'skills'), 'personal'),
    ...pluginSkills(path.resolve(claudeDir), path.resolve(cwd)),
  ].filter(({ name }) => !seen.has(name) && seen.add(name));
}

function skillAt(spec: string, cwd: string): SkillRef | null {
  let dir = path.resolve(cwd, spec.replace(/^~(?=$|[\\/])/, () => os.homedir()));
  if (path.basename(dir).toLowerCase() === 'skill.md') dir = path.dirname(dir);
  return isSkill(dir) ? { name: path.basename(dir), source: dir } : null;
}

export function skillFromPath(spec: string, cwd = process.cwd()): SkillRef {
  const skill = skillAt(spec, cwd);
  if (!skill) throw new Error(`No SKILL.md found at ${spec}`);
  return skill;
}

export const sameSkills = (a: SkillRef[], b: SkillRef[]): boolean => {
  const identity = (skills: SkillRef[]) => skills.map((s) => s.source).sort().join('\n');
  return identity(a) === identity(b);
};

export function resolveSkill(spec: string, opts: LookupOptions = {}): SkillRef {
  const cwd = opts.cwd ?? process.cwd();
  if (/[\\/]|^[.~]/.test(spec) || path.isAbsolute(spec)) {
    return skillFromPath(spec, cwd);
  }
  const skills = discoverSkills(opts);
  let matches = skills.filter((s) => s.name === spec);
  if (!matches.length) matches = skills.filter((s) => s.name.split(':')[1] === spec);
  if (matches.length > 1) {
    throw new Error(`"${spec}" is ambiguous. Use one of: ${matches.map((s) => s.name).join(', ')}`);
  }
  const match = matches[0] ?? skillAt(spec, cwd);
  if (!match) {
    throw new Error(`Skill "${spec}" not found. Run "tastetest skills" to list installed skills, or pass a path to a skill folder`);
  }
  return { name: match.name, source: match.source };
}

/** Folder a skill is installed under, which is also the name Claude Code reports for it. */
export function folderName(name: string): string {
  const safe = name.split(':').at(-1)!.replace(/[^\w.-]+/g, '-').replace(/^[.-]+|[.-]+$/g, '');
  if (!safe) throw new Error(`Skill name "${name}" can't be used as a folder name`);
  return safe;
}

function copyDir(from: string, to: string, ancestors: string[] = []): void {
  const real = fs.realpathSync(from);
  if (ancestors.includes(real)) return;
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    if (SKIP_COPY.has(name)) continue;
    const src = path.join(from, name);
    const stat = fs.statSync(src, { throwIfNoEntry: false });
    if (stat?.isDirectory()) copyDir(src, path.join(to, name), [...ancestors, real]);
    else if (stat?.isFile()) fs.copyFileSync(src, path.join(to, name));
  }
}

interface InstallStep {
  skill: SkillRef;
  folder: string;
}

/** Pairs each skill with its install folder; throws if two would share one. */
export function planInstall(skills: SkillRef[]): InstallStep[] {
  const targets = new Map<string, InstallStep>();
  for (const skill of skills) {
    const folder = folderName(skill.name);
    const clash = targets.get(folder.toLowerCase());
    if (clash) {
      throw new Error(`"${clash.skill.name}" and "${skill.name}" would both install as "${folder}". Test them on different sides`);
    }
    targets.set(folder.toLowerCase(), { skill, folder });
  }
  return [...targets.values()];
}

export function installSkills(skills: SkillRef[], workspace: string): void {
  for (const { skill, folder } of planInstall(skills)) {
    copyDir(skill.source, path.join(workspace, '.claude', 'skills', folder));
  }
}
