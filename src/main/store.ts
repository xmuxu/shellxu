import { t } from '../shared/uiLanguage';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { profileSchema, settingsSchema, type Profile, type Settings } from '../shared/model';

const schema = z.object({
  version: z.literal(1),
  profiles: z.array(profileSchema),
  settings: settingsSchema,
  knownHosts: z.record(z.string(), z.string()),
  bounds: z
    .object({
      width: z.number(),
      height: z.number(),
      x: z.number().optional(),
      y: z.number().optional(),
      maximized: z.boolean().optional(),
    })
    .optional(),
});
export type Config = z.infer<typeof schema>;
export class ConfigStore {
  private data!: Config;
  private pending: Promise<void> = Promise.resolve();
  readonly file: string;
  constructor(readonly directory: string) {
    this.file = path.join(directory, 'config.json');
  }
  async load() {
    await mkdir(this.directory, { recursive: true });
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8'));
      this.data = schema.parse(saved);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT')
        throw new Error(t('配置文件无法读取，请先备份并检查：') + this.file);
      this.data = schema.parse({ version: 1, profiles: [], settings: {}, knownHosts: {} });
    }
    return this.snapshot();
  }
  snapshot(): Config {
    return structuredClone(this.data);
  }
  private commit(update: (draft: Config) => void): Promise<void> {
    const task = this.pending.then(async () => {
      const draft = this.snapshot();
      update(draft);
      const parsed = schema.parse(draft); // Strip anything outside the persisted schema, including secrets.
      const temporary = this.file + '.tmp';
      await writeFile(temporary, JSON.stringify(parsed, null, 2), {
        encoding: 'utf8',
        mode: 0o600,
      });
      await rename(temporary, this.file);
      this.data = parsed;
    });
    this.pending = task.catch(() => {});
    return task;
  }
  async saveProfile(input: Profile) {
    const profile = profileSchema.parse(input);
    const persisted = profile.kind === 'local' ? { ...profile, environment: {} } : profile;
    await this.commit((d) => {
      const i = d.profiles.findIndex((p) => p.id === profile.id);
      if (i < 0) d.profiles.push(persisted);
      else d.profiles[i] = persisted;
    });
    return this.snapshot().profiles;
  }
  async deleteProfile(id: string) {
    await this.commit((d) => {
      d.profiles = d.profiles.filter((p) => p.id !== id);
    });
    return this.snapshot().profiles;
  }
  async settings(value: Settings) {
    const parsed = settingsSchema.parse(value);
    await this.commit((d) => {
      d.settings = parsed;
    });
    return parsed;
  }
  async importPortable(profiles: Profile[], settings: Settings) {
    const parsedProfiles = profiles.map((candidate) => {
      const profile = profileSchema.parse(candidate);
      if (profile.kind === 'ssh') return { ...profile, remember: false };
      if (profile.kind === 'local') return { ...profile, environment: {} };
      return profile;
    });
    const parsedSettings = settingsSchema.parse(settings);
    await this.commit((draft) => {
      const byId = new Map(draft.profiles.map((profile) => [profile.id, profile]));
      for (const profile of parsedProfiles) byId.set(profile.id, profile);
      draft.profiles = [...byId.values()];
      draft.settings = parsedSettings;
    });
    return this.snapshot();
  }
  async bounds(value: NonNullable<Config['bounds']>) {
    await this.commit((d) => {
      d.bounds = value;
    });
  }
  knownHost(host: string, port: number) {
    return this.data.knownHosts[this.hostKey(host, port)];
  }
  trustHost(host: string, port: number, fingerprint: string) {
    return this.commit((d) => {
      d.knownHosts[this.hostKey(host, port)] = fingerprint;
    });
  }
  private hostKey(host: string, port: number) {
    return `[${host.trim().toLowerCase()}]:${port}`;
  }
}
