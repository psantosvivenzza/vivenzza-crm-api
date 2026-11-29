import test from 'node:test'
import assert from 'node:assert/strict'
import { fzapWebhookSecret } from '../../src/lib/fzapWebhookSecret.js'
import { createDirectionRelay, createFzapWebhookHandler } from '../../src/lib/whatsappInboundOwnership.js'

const secret = 'test-only-'.repeat(5)
const env = { FZAP_WEBHOOK_SECRET: secret }
const connections = [{ id: 'direcao-notificacoes', instanceName: 'vivenzza-notificacoes-direcao', finalidade: 'notificacoes' }]
const response = () => ({ statusCode: 200, status(c) { this.statusCode = c; return this }, json(b) { this.body = b; return this } })
const req = (body) => ({ params: { id: 'direcao-notificacoes' }, headers: { 'x-fzap-webhook-token': fzapWebhookSecret(secret, 'direcao-notificacoes') }, body })

test('direção: encaminha o envelope e continua ignorando no CRM', async () => {
  const seen = []
  const handler = createFzapWebhookHandler({ env, getConfig: () => ({ connections }), transportFor: async () => 'fzap', normalize: () => assert.fail('CRM não processa'), relayDirection: (b) => seen.push(b) })
  const res = response()
  await handler(req({ type: 'Message', event: { Info: { ID: 'X' } } }), res)
  assert.deepEqual(res.body, { status: 'ignored' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].event.Info.ID, 'X')
})

test('direção: falha no encaminhamento não muda a resposta', async () => {
  const handler = createFzapWebhookHandler({ env, getConfig: () => ({ connections }), transportFor: async () => 'fzap', relayDirection: () => { throw new Error('x') } })
  const res = response()
  await handler(req({}), res)
  assert.deepEqual(res.body, { status: 'ignored' })
})

test('direção: sem token válido nada é encaminhado', async () => {
  let n = 0
  const handler = createFzapWebhookHandler({ env, getConfig: () => ({ connections }), transportFor: async () => 'fzap', relayDirection: () => n++ })
  const r = req({}); r.headers['x-fzap-webhook-token'] = 'errado'
  const res = response()
  await handler(r, res)
  assert.equal(res.statusCode, 401)
  assert.equal(n, 0)
})

test('relay: só HTTPS configurado; erro é silencioso e sem URL no log', async () => {
  const calls = []
  createDirectionRelay({ env: {}, fetchImpl: (...a) => calls.push(a) })({})
  createDirectionRelay({ env: { AGENDA_FORWARD_URL: 'http://inseguro' }, fetchImpl: (...a) => calls.push(a) })({})
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(calls.length, 0)
  const logs = []
  createDirectionRelay({ env: { AGENDA_FORWARD_URL: 'https://x.test/a?k=segredo' }, fetchImpl: async (...a) => { calls.push(a); throw new Error('boom') }, logger: { error: (m) => logs.push(m) } })({ a: 1 })
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(calls.length, 1)
  assert.equal(calls[0][1].method, 'POST')
  assert.equal(calls[0][1].body, '{"a":1}')
  assert.equal(logs.length, 1)
  assert.ok(!logs[0].includes('segredo'))
})
