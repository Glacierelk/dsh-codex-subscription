import test from 'node:test'
import assert from 'node:assert/strict'
import { createSubagentBackendSwitcher, SUBAGENT_PROVIDER } from '../src/subagent-backend.js'
import { installMixedRouting } from '../src/subagent-routing.js'

test('route by explicit provider, retaining native limits, authorization and lifecycle', async () => {
  const provider = { name: SUBAGENT_PROVIDER }
  const entry = { options: { name: '@deepseek-ai/dsh-tool-subagent' } }
  entry.fiber = { entry, config: { provider: 'spawn', maxDepth: 2 }, update(config) { this.config = config } }
  const sw = createSubagentBackendSwitcher({ entries: () => [entry], prepare() {}, hostVersion: '0.4.0-rc.1' })
  await sw.select('codex')
  const calls = []
  const service = {
    getProvider: name => name === provider.name ? provider : { continuable: true },
    resolveMaxDepth: (n = 4) => n,
    startActivation(spec) { calls.push(spec); return spec },
  }
  const before = service.startActivation
  const routes = [{ provider: 'deepseek-official', model: 'deepseek-flash' }, { provider: 'openrouter-free', model: 'openrouter/free' }]
  let enabled = true
  const dispose = installMixedRouting(service, provider, sw, () => routes, assert.fail, () => enabled)
  const base = { delivery: 'parent', provider: provider.name, signal: new AbortController().signal, prompt: [] }
  const requests = [base, { ...base, agentOptions: { provider: 'openai-codex', model: 'gpt-6.3-astra' } },
    ...routes.map(agentOptions => ({ ...base, agentOptions })), { ...base, provider: 'fork', agentOptions: routes[0] }]
  const results = await Promise.all(requests.map(spec => service.startActivation(spec)))
  assert.deepEqual(results.map(r => r.provider), [provider.name, provider.name, 'spawn', 'spawn', 'fork'])
  for (const i of [2,3]) assert.deepEqual(results[i], { ...requests[i], provider: 'spawn', maxDepth: 2 })
  enabled = false
  assert.equal((await service.startActivation(requests[2])).provider, provider.name)
  enabled = true
  routes.pop()
  await assert.rejects(service.startActivation(requests[3]), /not authorized/)
  assert.equal(calls.length, 6)
  const sameName = { provider: 'github-copilot', model: 'gpt-6.3-astra' }
  routes.push(sameName)
  assert.equal((await service.startActivation({ ...base, agentOptions: sameName })).provider, 'spawn')
  assert.equal((await service.startActivation(requests[1])).provider, provider.name)
  await sw.select('dsh')
  await assert.rejects(service.startActivation(requests[2]), /changed/)
  dispose()
  assert.equal(service.startActivation, before)
})
