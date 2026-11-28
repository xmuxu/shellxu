import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { WindowsHistoryProtector } from '../src/main/history';
import { LocalEnvironmentStore } from '../src/main/localEnvironment';
import { testDirectory } from './helpers';

test('本地环境变量使用 DPAPI 加密且可恢复', { skip: process.platform !== 'win32' }, async () => {
  const directory = await testDirectory('local-environment-');
  const protector = new WindowsHistoryProtector(directory, directory, 'environment.dat');
  const store = new LocalEnvironmentStore(protector);
  await store.load();
  const id = '9f988429-d44f-4e22-b565-8615476ec993';
  await store.set(id, { API_SECRET: 'not-in-plain-config' });
  assert.doesNotMatch(await readFile(protector.file, 'utf8'), /not-in-plain-config/);
  const restored = new LocalEnvironmentStore(protector);
  await restored.load();
  assert.deepEqual(restored.get(id), { API_SECRET: 'not-in-plain-config' });
  await restored.delete(id);
  assert.deepEqual(restored.get(id), {});
});
