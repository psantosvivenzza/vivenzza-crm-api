// detectarAnuncioMeta (src/lib/ctwa.js) — puro, sem I/O. Garante que o id do
// anúncio do Meta é extraído nos dois formatos da Evolution (Cloud API e
// Baileys) e que nada que não seja id numérico de anúncio é gravado.
import test from 'node:test'
import assert from 'node:assert/strict'
import { detectarAnuncioMeta } from '../../../src/lib/ctwa.js'

test('Cloud API: referral.source_id', () => {
  const r = detectarAnuncioMeta({ referral: { source_id: '120212345678901234', source_type: 'ad', source_url: 'https://fb.me/abc?utm=x', headline: 'Converse conosco' } })
  assert.deepEqual(r, { adId: '120212345678901234', sourceType: 'ad', sourceUrl: 'https://fb.me/abc' })
})

test('Baileys: externalAdReply.sourceId', () => {
  const r = detectarAnuncioMeta({ message: { extendedTextMessage: { contextInfo: { externalAdReply: { sourceId: '120200000000000001', sourceType: 'AD', ctwaClid: 'X' } } } } })
  assert.equal(r.adId, '120200000000000001')
  assert.equal(r.sourceType, 'ad')
})

test('id em nível inesperado é achado pela busca recursiva', () => {
  const r = detectarAnuncioMeta({ contextInfo: { conversionSource: { sourceId: '120200000000000002' } } })
  assert.equal(r.adId, '120200000000000002')
})

test('id que chegou como number acima de 2^53 é ignorado (já veio arredondado)', () => {
  assert.equal(detectarAnuncioMeta({ contextInfo: { conversionSource: { sourceId: 120200000000000002 } } }), null)
})

test('referral.source_id como number acima de 2^53 também é ignorado', () => {
  assert.equal(detectarAnuncioMeta({ referral: { source_id: 120200000000000002 } }), null)
})

test('id não numérico é ignorado', () => {
  assert.equal(detectarAnuncioMeta({ referral: { source_id: 'abc<script>' } }), null)
})

test('mensagem comum não gera anúncio', () => {
  assert.equal(detectarAnuncioMeta({ message: { conversation: 'oi' } }), null)
  assert.equal(detectarAnuncioMeta(null), null)
})

test('url inválida não quebra', () => {
  const r = detectarAnuncioMeta({ referral: { source_id: '1202000000000003', source_url: 'nao-e-url' } })
  assert.equal(r.sourceUrl, null)
})
