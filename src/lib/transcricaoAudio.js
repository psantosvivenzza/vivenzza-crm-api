// Transcrição de áudio (voice note de WhatsApp) — um único lugar que escolhe o
// provedor e chama a API.
//
// Provedores, na ordem de preferência:
// 1. Groq (GROQ_API_KEY): plano gratuito, API compatível com a da OpenAI.
//    Limites do plano grátis em 15/12/2026: 10 requisições/min, 100/dia,
//    1.800 s de áudio/hora, 7.200 s/dia. Por padrão o Groq não guarda o
//    conteúdo das requisições (e dá para ligar retenção zero no console).
// 2. OpenAI (OPENAI_API_KEY): reserva, só se não houver chave do Groq.
//
// Nunca loga o texto transcrito (é fala do cliente).

const PROVEDORES = {
  groq: {
    nome: 'groq',
    url: 'https://api.groq.com/openai/v1/audio/transcriptions',
    modeloPadrao: 'whisper-large-v3',
  },
  openai: {
    nome: 'openai',
    url: 'https://api.openai.com/v1/audio/transcriptions',
    modeloPadrao: 'whisper-1',
  },
}

export function escolherProvedorTranscricao(env = process.env) {
  if (env.GROQ_API_KEY) {
    return { ...PROVEDORES.groq, apiKey: env.GROQ_API_KEY, modelo: env.GROQ_STT_MODEL || PROVEDORES.groq.modeloPadrao }
  }
  if (env.OPENAI_API_KEY) {
    return { ...PROVEDORES.openai, apiKey: env.OPENAI_API_KEY, modelo: PROVEDORES.openai.modeloPadrao }
  }
  return null
}

// Devolve { ok: true, texto } ou { ok: false, status, detalhe }.
export async function transcreverAudioBuffer({ buffer, mimetype, provedor, fetchImpl = fetch }) {
  const tipo = mimetype || 'audio/ogg'
  const ext = tipo.includes('ogg') ? 'ogg' : (tipo.split('/')[1]?.split(';')[0] || 'ogg')
  const form = new FormData()
  form.append('file', new Blob([buffer], { type: tipo }), `audio.${ext}`)
  form.append('model', provedor.modelo)
  form.append('language', 'pt')
  const resp = await fetchImpl(provedor.url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${provedor.apiKey}` },
    body: form,
  })
  if (!resp.ok) return { ok: false, status: resp.status, detalhe: (await resp.text()).slice(0, 300) }
  const json = await resp.json()
  return { ok: true, texto: json.text?.trim() || '' }
}
