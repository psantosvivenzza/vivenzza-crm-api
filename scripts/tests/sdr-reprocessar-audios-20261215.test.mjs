import test from 'node:test'
import assert from 'node:assert/strict'
import { reprocessarAudiosSdr } from '../../src/lib/sdrReprocessarAudios.js'

const SUPA = 'https://exemplo.supabase.co'
const silencioso = { log() {}, error() {} }
const PROV = { nome: 'groq', url: 'https://api.groq.test/v1/audio/transcriptions', modelo: 'whisper-large-v3', apiKey: 'k' }

function fakeSupabase(linhas) {
  const updates = []
  const builder = {
    select() { return this }, eq() { return this }, is() { return this }, gte() { return this }, lte() { return this }, order() { return this },
    limit() { return Promise.resolve({ data: linhas, error: null }) },
    update(v) { return { eq: (_c, id) => { updates.push({ id, v }); return Promise.resolve({ error: null }) } } },
  }
  return { from: () => builder, updates }
}

function fakeFetch(respostasWhisper) {
  let i = 0
  return async (url) => {
    if (String(url).startsWith(SUPA)) {
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'audio/ogg' }), arrayBuffer: async () => new ArrayBuffer(4) }
    }
    const r = respostasWhisper[i++]
    return { ok: r.status === 200, status: r.status, json: async () => ({ text: r.text }), text: async () => 'x' }
  }
}

const linha = (id, extra = {}) => ({ id, created_at: '2026-12-09T12:00:00Z', media_url: `${SUPA}/storage/v1/object/public/whatsapp-media/audio/${id}.ogg`, media_data: { mimetype: 'audio/ogg' }, ...extra })

test('grava a transcrição em media_data e preserva o resto', async () => {
  const sb = fakeSupabase([linha('a')])
  const r = await reprocessarAudiosSdr({ supabase: sb, desde: '2026-12-08T00:00:00Z', provedor: PROV, intervaloMs: 0, supabaseUrl: SUPA, fetchImpl: fakeFetch([{ status: 200, text: ' quero o kit ' }]), log: silencioso })
  assert.equal(r.transcritos, 1)
  assert.equal(sb.updates[0].v.media_data.transcricao, 'quero o kit')
  assert.equal(sb.updates[0].v.media_data.mimetype, 'audio/ogg')
  assert.equal(sb.updates[0].v.media_data.transcricao_origem, 'reprocessamento')
  assert.equal(sb.updates[0].v.media_data.transcricao_provedor, 'groq')
})

test('pula quem já tem transcrição e URL fora do Storage', async () => {
  const sb = fakeSupabase([linha('a', { media_data: { transcricao: 'ok' } }), linha('b', { media_url: 'https://outro.site/x.ogg' })])
  const r = await reprocessarAudiosSdr({ supabase: sb, desde: '2026-12-08T00:00:00Z', provedor: PROV, intervaloMs: 0, supabaseUrl: SUPA, fetchImpl: fakeFetch([]), log: silencioso })
  assert.equal(r.pulados, 2)
  assert.equal(sb.updates.length, 0)
})

test('para no primeiro 429 sem gravar nada', async () => {
  const sb = fakeSupabase([linha('a'), linha('b')])
  const r = await reprocessarAudiosSdr({ supabase: sb, desde: '2026-12-08T00:00:00Z', provedor: PROV, intervaloMs: 0, supabaseUrl: SUPA, fetchImpl: fakeFetch([{ status: 429 }, { status: 200, text: 'x' }]), log: silencioso })
  assert.equal(r.parouPor, 'groq 429')
  assert.equal(sb.updates.length, 0)
})

test('sem chave ou sem data não faz nada', async () => {
  const sb = fakeSupabase([linha('a')])
  assert.equal((await reprocessarAudiosSdr({ supabase: sb, desde: 'x', provedor: PROV, intervaloMs: 0, supabaseUrl: SUPA, log: silencioso })).parouPor, 'data inicial inválida')
  assert.equal((await reprocessarAudiosSdr({ supabase: sb, desde: '2026-12-08', provedor: null, supabaseUrl: SUPA, log: silencioso })).parouPor, 'nenhuma chave de transcrição')
})

import { escolherProvedorTranscricao } from '../../src/lib/transcricaoAudio.js'

test('prefere Groq quando há GROQ_API_KEY e cai para OpenAI sem ela', () => {
  assert.equal(escolherProvedorTranscricao({ GROQ_API_KEY: 'g', OPENAI_API_KEY: 'o' }).nome, 'groq')
  assert.equal(escolherProvedorTranscricao({ GROQ_API_KEY: 'g' }).modelo, 'whisper-large-v3')
  assert.equal(escolherProvedorTranscricao({ OPENAI_API_KEY: 'o' }).nome, 'openai')
  assert.equal(escolherProvedorTranscricao({}), null)
})
