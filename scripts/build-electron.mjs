import { build } from 'esbuild';
await build({
  entryPoints: {
    main: 'src/main/entry.ts',
    preload: 'src/main/preload.ts',
    agent: 'src/main/agentEntryMain.ts',
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outdir: 'dist-electron',
  outExtension: { '.js': '.cjs' },
  external: ['electron', 'ssh2', 'serialport', 'iconv-lite', 'node-pty'],
  sourcemap: true,
});
