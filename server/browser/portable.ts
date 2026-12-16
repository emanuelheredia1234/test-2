import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A self-contained Chromium for hosts that have no browser package at all (a published Replit app is one: the
 * workspace has a Chromium, the published machine does not). The `@sparticuz/chromium` package ships a headless
 * Chromium together with the few shared libraries it needs beyond the C library, so nothing has to be installed
 * on the host. It is only unpacked when no system browser is found, or when CHROMIUM_PATH is set to "bundled".
 */
export interface PortableBrowser {
  path: string;
  /** Extra environment for the browser process (library and font locations). */
  env: Record<string, string>;
  /** Extra command-line flags (software rendering without a GPU). */
  args: string[];
}

/** The word that selects the bundled browser when used as CHROMIUM_PATH. */
export const BUNDLED_BROWSER = 'bundled';

let prepared: Promise<PortableBrowser> | null = null;

async function unpack(): Promise<PortableBrowser> {
  const mod = await import('@sparticuz/chromium');
  const chromium = mod.default;
  const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.resolve('@sparticuz/chromium'))), '..');
  // Unpacks the browser, its fonts and the software renderer into the temp folder (once per boot).
  const executable = await chromium.executablePath();
  // The package only unpacks its shared libraries on hosts it recognises; this host needs them too.
  const libraries = path.join(await mod.inflate(path.join(packageDir, 'bin', 'al2023.tar.br')), 'lib');
  if (!existsSync(executable)) throw new Error('the bundled browser could not be unpacked');
  const inherited = process.env.LD_LIBRARY_PATH;
  return {
    path: executable,
    env: {
      LD_LIBRARY_PATH: inherited ? `${libraries}:${inherited}` : libraries,
      FONTCONFIG_PATH: path.join(os.tmpdir(), 'fonts'),
    },
    // Rendering without a GPU. The package's other suggestions (disabling web security and site isolation) are
    // deliberately left out: the agent browses the open web.
    args: ['--in-process-gpu', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--font-render-hinting=none'],
  };
}

/** Unpack the bundled Chromium (first call) and say how to start it. Rejects when the package is unavailable. */
export function preparePortableChromium(): Promise<PortableBrowser> {
  prepared ??= unpack().catch((err: unknown) => {
    prepared = null;
    throw err;
  });
  return prepared;
}
