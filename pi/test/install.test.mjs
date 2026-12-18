import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { checkPublic } from '../scripts/check-public.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'jiuaibox-pi-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
function restore(home) {
  const result = spawnSync('bash', [join(root, 'install.sh'), '--config-only'], {
    env: { ...process.env, HOME: home }, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return join(home, '.pi/agent');
}
function write(file, content) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

test('新电脑恢复配置、主题、固定插件与普通技能目录', t => {
  const agent = restore(fixture(t));
  const config = JSON.parse(readFileSync(join(agent, 'settings.json')));
  assert.equal(config.theme, 'prism');
  assert.equal(config.deviceId, undefined);
  assert.equal(config.extensionChangelogVersions, undefined);
  const modelsConfig = JSON.parse(readFileSync(join(agent, 'models.json'))).providers;
  assert.equal(modelsConfig.pilink, undefined);
  const codex = modelsConfig['openai-codex'];
  for (const id of ['gpt-6.1-sol', 'gpt-6-luna']) assert.equal(codex.modelOverrides[id].contextWindow, 500000);
  for (const id of ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.2-astra']) {
    assert.equal(codex.models.find(m => m.id === id)?.contextWindow, 500000);
  }
  assert.equal(config.packages.length, 15);
  assert(config.packages.every(p => /@(?:\d+\.\d+\.\d+|[a-f0-9]{40})$/.test(p.source ?? p)));
  for (const file of [
    'system.md', 'AGENTS.md',
    'agents/sol.md', 'agents/terra.md', 'agents/neon.md', 'agents/astra.md', 'agents/carbon.md', 'agents/grok.md', 'agents/settings.json',
    'prompts/grill-me.md', 'prompt-suggestions.json',
  ]) {
    assert.equal(readFileSync(join(agent, file), 'utf8'), readFileSync(join(root, 'agent', file), 'utf8'));
  }
  assert.equal(readdirSync(join(agent, 'skills')).length, 5);
  for (const name of readdirSync(join(agent, 'skills'))) assert(!lstatSync(join(agent, 'skills', name)).isSymbolicLink());
  assert(existsSync(join(agent, 'themes/prism.json')));
  assert(!existsSync(join(agent, 'auth.json')));
});

test('恢复内置扩展，保留原始源码并备份已有副本', t => {
  const home = fixture(t), agent = restore(home);
  const guardrails = 'extensions/pi-guardrails';
  assert.equal(
    readFileSync(join(agent, 'extensions/file-links.ts'), 'utf8'),
    readFileSync(join(root, 'agent/extensions/file-links.ts'), 'utf8')
  );
  for (const file of ['package.json', 'index.ts', 'logic.ts', 'verify.ts', 'guardrails.test.ts']) {
    assert.equal(
      readFileSync(join(agent, guardrails, file), 'utf8'),
      readFileSync(join(root, 'agent', guardrails, file), 'utf8')
    );
  }
  write(join(agent, guardrails, 'index.ts'), 'previous plugin');
  restore(home);
  const backup = readdirSync(join(agent, 'backups'))[0];
  assert.equal(readFileSync(join(agent, 'backups', backup, guardrails, 'index.ts'), 'utf8'), 'previous plugin');
  assert.equal(readFileSync(join(agent, guardrails, 'index.ts'), 'utf8'), readFileSync(join(root, 'agent', guardrails, 'index.ts'), 'utf8'));
});

test('已有同名文件备份，认证、会话、私人记忆和非管理文件不变', t => {
  const home = fixture(t), agent = join(home, '.pi/agent');
  write(join(agent, 'settings.json'), '{"theme":"light"}');
  const privateFiles = ['auth.json', 'sessions/example.jsonl', 'pi-hermes-memory/MEMORY.md', 'extensions/other.ts'];
  for (const file of privateFiles) write(join(agent, file), `private:${file}`);
  restore(home);
  const backup = readdirSync(join(agent, 'backups'))[0];
  assert.equal(readFileSync(join(agent, 'backups', backup, 'settings.json'), 'utf8'), '{"theme":"light"}');
  for (const file of privateFiles) assert.equal(readFileSync(join(agent, file), 'utf8'), `private:${file}`);
  restore(home);
  assert.equal(readdirSync(join(agent, 'backups')).length, 2);
  assert.equal(JSON.parse(readFileSync(join(agent, 'settings.json'))).theme, 'prism');
});

test('已有技能软链接与失效软链接被备份，不修改原链接目标', t => {
  const home = fixture(t), agent = join(home, '.pi/agent'), original = join(home, 'external-skill');
  write(join(original, 'SKILL.md'), 'original skill');
  mkdirSync(join(agent, 'skills'), { recursive: true });
  symlinkSync(original, join(agent, 'skills/frontend-design'), 'dir');
  symlinkSync(join(home, 'missing'), join(agent, 'skills/better-accessibility'), 'dir');
  restore(home);
  assert.equal(readFileSync(join(original, 'SKILL.md'), 'utf8'), 'original skill');
  assert(!lstatSync(join(agent, 'skills/frontend-design')).isSymbolicLink());
  assert(!lstatSync(join(agent, 'skills/better-accessibility')).isSymbolicLink());
  const backup = join(agent, 'backups', readdirSync(join(agent, 'backups'))[0]);
  assert(lstatSync(join(backup, 'skills/better-accessibility')).isSymbolicLink());
});

test('公开检查拒绝密钥、私人状态和软链接', t => {
  const dir = fixture(t);
  write(join(dir, 'config.json'), JSON.stringify({ apiKey: 'sk-' + 'x'.repeat(40) }));
  write(join(dir, 'auth.json'), '{}');
  symlinkSync(join(dir, 'config.json'), join(dir, 'link'));
  const findings = checkPublic(dir);
  assert(findings.some(x => x.includes('API 密钥')));
  assert(findings.some(x => x.includes('私人或运行时文件')));
  assert(findings.some(x => x.includes('软链接')));
});

test('发布目录的 JSON、技能引用和公开检查通过', () => {
  assert.deepEqual(checkPublic(root), []);
  const skills = join(root, 'agent/skills');
  for (const name of readdirSync(skills)) {
    const content = readFileSync(join(skills, name, 'SKILL.md'), 'utf8');
    const refs = [...content.matchAll(/`((?:references|scripts)\/[\w./-]+)`/g)].map(x => x[1]);
    for (const ref of refs) assert(existsSync(join(skills, name, ref)), `${name}/${ref}`);
  }
});

test('install.sh 包列表解析兼容对象格式与字符串格式', () => {
  const pkgExpr = 'for (const pkg of JSON.parse(require("fs").readFileSync(process.argv[1])).packages) console.log(typeof pkg === "string" ? pkg : pkg.source)';
  const sh = readFileSync(join(root, 'install.sh'), 'utf8');
  assert(sh.includes(pkgExpr));
  const out = spawnSync('node', ['-e', pkgExpr, join(root, 'agent/settings.json')], { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const lines = out.stdout.trim().split(/\r?\n/);
  assert.equal(lines.length, 15);
  assert(lines.every(line => /^(?:npm|git):/.test(line)));
});
