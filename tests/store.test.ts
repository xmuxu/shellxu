import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { ConfigStore } from '../src/main/store';
import { WindowsCredentialVault } from '../src/main/credentials';
import { defaults, settingsSchema } from '../src/shared/model';
import { randomUUID } from 'node:crypto';
import { localProfile, testDirectory, sshProfile, serialProfile } from './helpers';

test('配置原子持久化：并发保存、敏感字段剥离、重启读取和删除', async () => {
  const directory = await testDirectory('store-');
  const store = new ConfigStore(directory);
  await store.load();
  const ssh = { ...sshProfile(), password: 'never-on-disk', passphrase: 'also-never-on-disk' };
  const serial = serialProfile();
  const local = localProfile({ environment: { API_SECRET: 'local-never-on-disk' } });
  await Promise.all([
    store.saveProfile(ssh),
    store.saveProfile(serial),
    store.saveProfile(local),
    store.trustHost('Example.COM', 22, 'SHA256:test'),
  ]);
  const disk = await readFile(store.file, 'utf8');
  assert.ok(!disk.includes('never-on-disk'));
  assert.ok(!disk.includes('passphrase'));
  assert.ok(!disk.includes('local-never-on-disk'));
  const reloaded = new ConfigStore(directory);
  const config = await reloaded.load();
  assert.equal(config.profiles.length, 3);
  assert.equal(reloaded.knownHost('example.com', 22), 'SHA256:test');
  await reloaded.deleteProfile(ssh.id);
  assert.equal(reloaded.snapshot().profiles.length, 2);
});
test('无效配置不被静默覆盖', async () => {
  const store = new ConfigStore(await testDirectory('corrupt-'));
  await store.load();
  await writeFile(store.file, '{broken');
  await assert.rejects(new ConfigStore(store.directory).load(), /配置文件无法读取/);
  assert.equal(await readFile(store.file, 'utf8'), '{broken');
});

test('Courier New 保持默认，加载旧配置和显式选择均不擅自替换字体', async () => {
  const store = new ConfigStore(await testDirectory('font-migration-'));
  const original = await store.load();
  assert.equal(original.settings.fontFamily, 'Courier New, monospace');
  const legacy = {
    ...original,
    settings: { ...original.settings, fontFamily: 'Courier New, monospace' },
  };
  await writeFile(store.file, JSON.stringify(legacy));
  const upgraded = new ConfigStore(store.directory);
  assert.equal((await upgraded.load()).settings.fontFamily, 'Courier New, monospace');
  await upgraded.settings({
    ...upgraded.snapshot().settings,
    fontFamily: 'Consolas, monospace',
  });
  assert.equal(
    (await new ConfigStore(store.directory).load()).settings.fontFamily,
    'Consolas, monospace',
  );
  await writeFile(
    store.file,
    JSON.stringify({
      ...upgraded.snapshot(),
      settings: { ...upgraded.snapshot().settings, fontFamily: 'SimHei, NSimSun, monospace' },
    }),
  );
  assert.equal(
    (await new ConfigStore(store.directory).load()).settings.fontFamily,
    'Courier New, monospace',
  );
});
test('导入配置合并会话、替换偏好并剥离未加密凭据', async () => {
  const store = new ConfigStore(await testDirectory('portable-import-'));
  await store.load();
  const existing = serialProfile();
  await store.saveProfile(existing);
  const imported = [
    sshProfile({ remember: true }),
    localProfile({ environment: { PRIVATE_TOKEN: 'do-not-save' } }),
  ];
  const settings = settingsSchema.parse({
    ...defaults,
    terminalTheme: 'nord',
    quickCommands: [
      { id: randomUUID(), name: '状态', command: 'status', sendEnter: true, group: 'default' },
    ],
  });
  await store.importPortable(imported, settings);
  const snapshot = store.snapshot();
  assert.equal(snapshot.profiles.length, 3);
  assert.equal(snapshot.profiles.find((profile) => profile.kind === 'ssh')?.kind, 'ssh');
  const ssh = snapshot.profiles.find((profile) => profile.kind === 'ssh');
  assert.equal(ssh?.kind === 'ssh' && ssh.remember, false);
  const local = snapshot.profiles.find((profile) => profile.kind === 'local');
  assert.deepEqual(local?.kind === 'local' ? local.environment : {}, {});
  assert.equal(snapshot.settings.terminalTheme, 'oneMonokai');
  const quickButton = snapshot.settings.quickCommands[0];
  assert.notEqual(quickButton.action, 'script');
  assert.equal(quickButton.action !== 'script' && quickButton.command, 'status');
  const saved = await readFile(store.file, 'utf8');
  assert.ok(!saved.includes('do-not-save'));
});
test('串口默认参数与字段校验', async () => {
  const serial = serialProfile();
  assert.equal(serial.baudRate, 115200);
  assert.equal(serial.newline, 'CR');
  assert.equal(serial.flowControl, 'none');
  assert.equal(serial.localEcho, false);
  assert.equal(serial.timestamp, 'none');
  const store = new ConfigStore(await testDirectory('validate-'));
  await store.load();
  await assert.rejects(store.saveProfile({ ...sshProfile(), port: 0 }));
});
test('SSH 默认启用 KeepAlive 并校验探测间隔', () => {
  const ssh = sshProfile();
  assert.equal(ssh.keepAlive, true);
  assert.equal(ssh.keepAliveInterval, 15);
  assert.throws(() => sshProfile({ keepAliveInterval: 2 }));
});
test('本地终端配置提供安全默认值并校验环境变量名', () => {
  const local = localProfile();
  assert.equal(local.historyEnabled, true);
  assert.deepEqual(local.args, []);
  assert.deepEqual(local.environment, {});
  assert.throws(() => localProfile({ environment: { 'BAD=NAME': 'value' } }));
});
test('终端缓冲区采用常规默认值并收敛旧版超大配置', () => {
  assert.equal(settingsSchema.parse({}).scrollbackLines, 5000);
  assert.equal(settingsSchema.parse({ scrollbackLines: 9999999 }).scrollbackLines, 100000);
});
test('默认终端字号为 17px，经典主题均可保存', () => {
  assert.equal(defaults.terminalTheme, 'sublimeClassic');
  assert.equal(settingsSchema.parse({}).fontSize, 17);
  assert.equal(settingsSchema.parse({}).commandWindowHeight, 64);
  assert.equal(settingsSchema.parse({ commandWindowHeight: 36 }).commandWindowHeight, 36);
  for (const terminalTheme of [
    'oneMonokai',
    'monokaiPro',
    'sublimeClassic',
    'sublimeSpectrum',
    'gray',
    'mint',
    'githubLight',
    'solarizedDark',
    'solarizedLight',
  ]) {
    assert.equal(settingsSchema.parse({ terminalTheme }).terminalTheme, terminalTheme);
  }
  for (const terminalTheme of [
    'shellxu',
    'shellhub',
    'dracula',
    'oneDark',
    'nord',
    'gruvboxDark',
  ]) {
    assert.equal(settingsSchema.parse({ terminalTheme }).terminalTheme, 'oneMonokai');
  }
  for (const terminalTheme of ['oneLight', 'light']) {
    assert.equal(settingsSchema.parse({ terminalTheme }).terminalTheme, 'githubLight');
  }
  assert.equal(settingsSchema.parse({ terminalTheme: 'tokyoNight' }).terminalTheme, 'oneMonokai');
});

test('日志默认保留空行，自动化脚本默认最小命令间隔为 100ms', () => {
  const settings = settingsSchema.parse({});
  assert.equal(settings.loggingEnabled, false);
  assert.equal(settings.logPrintEmptyLines, true);
  assert.equal(settings.logDailyRotation, true);
  assert.equal(settings.automationCommandIntervalMs, 100);
  assert.equal(
    settingsSchema.parse({ automationCommandIntervalMs: 900 }).automationCommandIntervalMs,
    900,
  );
});
test('智能体控制默认关闭，MCP 配置格式默认为 Codex 并可持久化', () => {
  assert.equal(defaults.agentControlEnabled, false);
  assert.equal(defaults.agentConfigFormat, 'codex');
  assert.equal(
    settingsSchema.parse({ agentControlEnabled: true, agentConfigFormat: 'json' })
      .agentControlEnabled,
    true,
  );
  assert.equal(settingsSchema.parse({ agentConfigFormat: 'json' }).agentConfigFormat, 'json');
  assert.equal(settingsSchema.parse({ agentConfigFormat: 'fields' }).agentConfigFormat, 'codex');
});
test(
  'Windows 凭据管理器保存、读取、删除 Unicode 凭据',
  { skip: process.platform !== 'win32' },
  async () => {
    const vault = new WindowsCredentialVault(await testDirectory('credential-temp-'));
    const id = 'test-' + randomUUID();
    try {
      assert.equal(await vault.get(id), undefined);
      await vault.set(id, '密码-🔑-test');
      assert.equal(await vault.get(id), '密码-🔑-test');
    } finally {
      await vault.delete(id);
    }
    assert.equal(await vault.get(id), undefined);
  },
);
