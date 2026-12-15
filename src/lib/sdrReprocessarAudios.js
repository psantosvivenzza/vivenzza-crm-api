// Reprocessamento único dos áudios de lead que ficaram sem transcrição.
//
// Contexto (15/12/2026): a conta da OpenAI ficou sem crédito e o Whisper
// devolveu 429 insufficient_quota para TODO áudio recebido na instância
// comercial desde pelo menos 08/12. Os arquivos continuam guardados no
// Storage (whatsapp_mensagens.media_url), então dá para transcrever depois.
//
// O que faz: para cada áudio de ENTRADA da instância comercial na janela
// pedida, baixa o arquivo do próprio Storage, transcreve com whisper-1 e grava
// o texto em whatsapp_mensagens.media_data.transcricao — a tela de WhatsApp do
// CRM mostra esse texto embaixo do player. NÃO manda nada para o cliente e NÃO
// mexe no histórico da Lara.
//
// Idempotente: pula mensagem que já tem media_data.transcricao. Para no
// primeiro 401/429 da OpenAI (sem crédito ou chave inválida) para não gastar
// tentativas à toa; rodar de novo continua de onde parou.
//
// Disparo: só roda se REPROCESSAR_AUDIOS_SDR_DESDE estiver definida (ISO 8601).
// Opcionais: REPROCESSAR_AUDIOS_SDR_ATE (ISO, padrão agora) e
// REPROCESSAR_AUDIOS_SDR_LIMITE (padrão 300). Remover a variável depois.

const INSTANCIA_COMERCIAL = process.env.EVOLUTION_INSTANCE || 'vivenzza'

function hostPermitido(url, supabaseUrl) {
  try {
    const alvo = new URL(url)
    const base = new URL(supabaseUrl)
    return alvo.protocol === 'https:' && alvo.host === base.host
  } catch {
    return false
  }
}

export async function transcreverWhisper({ buffer, mimetype, apiKey, fetchImpl = fetch }) {
  const tipo = mimetype || 'audio/ogg'
  const ext = tipo.includes('ogg') ? 'ogg' : (tipo.split('/')[1]?.split(';')[0] || 'ogg')
  const form = new FormData()
  form.append('file', new Blob([buffer], { type: tipo }), `audio.${ext}`)
  form.append('model', 'whisper-1')
  form.append('language', 'pt')
  const resp = await fetchImpl('https://api.openai.com/v1/audio/transcriptions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  })
  if (!resp.ok) return { ok: false, status: resp.status, detalhe: (await resp.text()).slice(0, 300) }
  const json = await resp.json()
  return { ok: true, texto: json.text?.trim() || '' }
}

export async function reprocessarAudiosSdr({
  supabase,
  desde,
  ate = new Date().toISOString(),
  limite = 300,
  apiKey = process.env.OPENAI_API_KEY,
  supabaseUrl = process.env.SUPABASE_URL,
  fetchImpl = fetch,
  log = console,
}) {
  const resumo = { encontrados: 0, transcritos: 0, vazios: 0, pulados: 0, falhas: 0, parouPor: null }
  if (!apiKey) { resumo.parouPor = 'OPENAI_API_KEY ausente'; return resumo }
  if (!desde || Number.isNaN(Date.parse(desde))) { resumo.parouPor = 'data inicial inválida'; return resumo }

  const { data: linhas, error } = await supabase
    .from('whatsapp_mensagens')
    .select('id, created_at, media_url, media_data')
    .eq('instance_name', INSTANCIA_COMERCIAL)
    .eq('direcao', 'entrada')
    .eq('media_tipo', 'audio')
    .gte('created_at', desde)
    .lte('created_at', ate)
    .order('created_at', { ascending: true })
    .limit(limite)
  if (error) { resumo.parouPor = `consulta: ${error.message}`; return resumo }

  resumo.encontrados = linhas.length
  for (const linha of linhas) {
    if (linha.media_data?.transcricao) { resumo.pulados++; continue }
    if (!linha.media_url || !hostPermitido(linha.media_url, supabaseUrl)) { resumo.pulados++; continue }

    try {
      const arquivo = await fetchImpl(linha.media_url)
      if (!arquivo.ok) { resumo.falhas++; log.error('[sdr-reprocesso] download falhou', linha.id, arquivo.status); continue }
      const buffer = Buffer.from(await arquivo.arrayBuffer())
      const mimetype = linha.media_data?.mimetype || arquivo.headers.get('content-type') || 'audio/ogg'

      const r = await transcreverWhisper({ buffer, mimetype, apiKey, fetchImpl })
      if (!r.ok) {
        if (r.status === 401 || r.status === 429) {
          resumo.parouPor = `OpenAI ${r.status}`
          log.error('[sdr-reprocesso] parando:', r.status, r.detalhe)
          break
        }
        resumo.falhas++
        log.error('[sdr-reprocesso] whisper falhou', linha.id, r.status)
        continue
      }

      const mediaData = {
        ...(linha.media_data || {}),
        transcricao: r.texto,
        transcricao_em: new Date().toISOString(),
        transcricao_origem: 'reprocessamento',
      }
      const { error: upErr } = await supabase.from('whatsapp_mensagens').update({ media_data: mediaData }).eq('id', linha.id)
      if (upErr) { resumo.falhas++; log.error('[sdr-reprocesso] update falhou', linha.id, upErr.message); continue }
      if (r.texto) resumo.transcritos++
      else resumo.vazios++
    } catch (err) {
      resumo.falhas++
      log.error('[sdr-reprocesso] erro', linha.id, err.message)
    }
  }
  log.log('[sdr-reprocesso] resumo', JSON.stringify(resumo))
  return resumo
}

export function agendarReprocessamentoAudiosSdr({ supabase, env = process.env, atrasoMs = 30_000 } = {}) {
  const desde = env.REPROCESSAR_AUDIOS_SDR_DESDE
  if (!desde) return false
  const ate = env.REPROCESSAR_AUDIOS_SDR_ATE || undefined
  const limite = Number(env.REPROCESSAR_AUDIOS_SDR_LIMITE) || 300
  setTimeout(() => {
    reprocessarAudiosSdr({ supabase, desde, ate, limite })
      .catch((err) => console.error('[sdr-reprocesso] erro geral:', err.message))
  }, atrasoMs)
  console.log('[sdr-reprocesso] agendado', JSON.stringify({ desde, ate: ate || 'agora', limite }))
  return true
}
