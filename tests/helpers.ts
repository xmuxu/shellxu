import { mkdir, mkdtemp } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  profileSchema,
  type SshProfile,
  type SerialProfile,
  type LocalProfile,
} from '../src/shared/model';
export async function testDirectory(prefix: string) {
  const base = path.join(process.cwd(), 'test-results', 'unit');
  await mkdir(base, { recursive: true });
  return mkdtemp(path.join(base, prefix));
}
export const sshProfile = (patch: Partial<SshProfile> = {}) =>
  profileSchema.parse({
    id: randomUUID(),
    name: '测试 SSH',
    kind: 'ssh',
    host: '127.0.0.1',
    username: 'test',
    auth: 'password',
    ...patch,
  }) as SshProfile;
export const serialProfile = (patch: Partial<SerialProfile> = {}) =>
  profileSchema.parse({
    id: randomUUID(),
    name: '测试串口',
    kind: 'serial',
    path: 'COM_TEST',
    ...patch,
  }) as SerialProfile;
export const localProfile = (patch: Partial<LocalProfile> = {}) =>
  profileSchema.parse({
    id: randomUUID(),
    name: '本地 CMD',
    kind: 'local',
    shell: 'cmd',
    ...patch,
  }) as LocalProfile;
