import { createRequire } from 'node:module'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { inspectCodexCli } from './subagent-cli.js'
import { compareVersions, declaresDshCompatibility } from './dsh-compatibility.js'
import { prepareAdapter, selectAdapter, SUBAGENT_RUNTIME_PACKAGE } from './subagent-adapter.js'

export { SUBAGENT_RUNTIME_PACKAGE }
const require = createRequire(import.meta.url)
const execute = promisify(execFile)

/** The DSH release this plugin is loaded into, read from the host's own LLM package. */
// A desktop build bundles DSH next to its host entry, not next to this plugin,
// so prefer the actual host entry over an auto-installed plugin peer copy.
export function hostDshVersion(resolve = require.resolve, entry = process.argv[1]) {
  const attempts = []
  if (typeof entry === 'string' && entry) attempts.push(() => require.resolve('@deepseek-ai/dsh-llm/package.json', { paths: [dirname(realpathSync(entry))] }))
  attempts.push(() => resolve('@deepseek-ai/dsh-llm/package.json'))
  for (const attempt of attempts) {
    try {
      const { version } = JSON.parse(readFileSync(attempt(), 'utf8'))
      if (typeof version === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) return version
    } catch {}
  }
  return undefined
}

// The official component declares exact DSH cohort peers. Installing the
// newest component into an older host can appear to succeed but fail at load.
export function matchingSubagentRuntimeVersion(resolve = require.resolve) {
  const version = hostDshVersion(resolve, resolve === require.resolve ? process.argv[1] : '')
  return declaresDshCompatibility(require('../package.json'), version) ? version : undefined
}

// DSH_CODEX_GLOBAL_CLI accepts an absolute @openai/codex package.json or bin/codex.js.
function globalCli(platform) {
  const path = process.env.DSH_CODEX_GLOBAL_CLI
  if (!path || !isAbsolute(path)) return
  try {
    const manifest = basename(path) === 'package.json' ? path : join(dirname(dirname(path)), 'package.json')
    const cli = inspectCodexCli(manifest, platform)
    if (!cli || (path !== manifest && path !== cli.wrapper)) return
    if (realpathSync(manifest) !== manifest || realpathSync(cli.wrapper) !== cli.wrapper || !statSync(cli.wrapper).isFile()) return
    return { ...cli, source: 'global' }
  } catch {}
}

function chooseCli(resolve, manifestPath, cli, platform) {
  const global = globalCli(platform)
  if (global) return global
  let bundled
  try {
    // Private installs omit optional native binaries. Keep the host CLI as fallback.
    const anchor = manifestPath ?? resolve(`${SUBAGENT_RUNTIME_PACKAGE}/package.json`)
    bundled = inspectCodexCli(createRequire(anchor).resolve('@openai/codex/package.json'), platform)
  } catch {}
  const dedicated = cli?.inspect()
  return dedicated?.installed && (!bundled || compareVersions(dedicated.version, bundled.version) > 0)
    ? { version: dedicated.version, wrapper: dedicated.wrapper, source: 'profile' }
    : bundled && { ...bundled, source: 'dsh' }
}

export function inspectSubagentRuntime(resolve = require.resolve, cli, platform = process.platform) {
  try {
    const hostVersion = matchingSubagentRuntimeVersion(resolve)
    let manifestPath
    if (process.env.DSH_CODEX_AUTO_PREPARE_ADAPTER === '1') {
      const adapter = selectAdapter(resolve, hostVersion)
      if (!adapter) return { installed: false, present: false }
      if (!adapter.privateCache) manifestPath = adapter.manifestPath
    } else {
      manifestPath = resolve(`${SUBAGENT_RUNTIME_PACKAGE}/package.json`)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      if (hostVersion === undefined || manifest.version !== hostVersion) return { installed: false, present: true }
    }
    const chosen = chooseCli(resolve, manifestPath, cli, platform)
    return { installed: Boolean(chosen), present: true, adapterInstalled: true, ...chosen }
  } catch { return { installed: false } }
}

export async function loadSubagentRuntime({ resolve = require.resolve, cli, run = execute, importModule = url => import(url), platform = process.platform } = {}) {
  const adapter = process.env.DSH_CODEX_AUTO_PREPARE_ADAPTER === '1'
    ? await prepareAdapter(resolve, matchingSubagentRuntimeVersion(resolve), run)
    : undefined
  const runtime = adapter
    ? chooseCli(resolve, adapter.privateCache ? undefined : adapter.manifestPath, cli, platform)
    : inspectSubagentRuntime(resolve, cli, platform)
  if (!runtime?.wrapper) throw new Error('Codex subtask runtime is not prepared')
  const entry = adapter?.entry ?? resolve(SUBAGENT_RUNTIME_PACKAGE)
  const { wrapper, version } = runtime
  let transport
  try {
    const { stdout } = await run(process.execPath, [wrapper, '--version'], { timeout: 10000, maxBuffer: 4096, windowsHide: true })
    if (stdout.trim() !== `codex-cli ${version}`) throw new Error('Unexpected CLI version')
    const { stdout: help } = await run(process.execPath, [wrapper, 'app-server', '--help'], { timeout: 10000, maxBuffer: 16384, windowsHide: true })
    transport = help.includes('--listen') ? ['--listen', 'stdio://'] : help.includes('--stdio') ? ['--stdio'] : undefined
    if (!transport) throw new Error('Unsupported app-server transport')
  } catch { throw new Error('Codex subtask runtime is incomplete; prepare it for this platform') }
  const [official, { JsonRpcLineTransport: Transport }] = await Promise.all([
    importModule(pathToFileURL(entry).href),
    importModule(pathToFileURL(adapter?.protocol ?? createRequire(entry).resolve('@deepseek-ai/dsh-sdk-protocol')).href),
  ])
  // Standalone Codex does not enable a Windows sandbox by default. Prefer the
  // official desktop's MXC isolation; unsupported machines retain Codex's own
  // configured legacy sandbox or fail closed. Never disable confinement.
  return { official, Transport, version, source: runtime.source, argv: [process.execPath, wrapper, 'app-server', ...transport, '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'features.hooks=false',
    ...(platform === 'win32' ? ['-c', 'features.prefer_mxc=true'] : [])] }
}
