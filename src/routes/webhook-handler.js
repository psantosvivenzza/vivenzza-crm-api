import { createWhatsappProviderClient } from '../lib/whatsappProviderClient.js'
import { supabase } from '../lib/supabase-admin.server.js'
import { candidatosTelefone, mascararTelefone, normalizarTelefone, telefonesEquivalentes } from '../lib/telefone.js'
import { criarOuObterLeadWhatsapp } from '../lib/distribuicao.js'
import { detectarCtwaClid, caminhosIndicioAnuncio, detectarAnuncioMeta } from '../lib/ctwa.js'
import { buscarClienteErpPorTelefone } from '../lib/clienteErpMatch.js'
import { detectarRespostaReativacao } from './reativacao.js'
import { CATALOGOS_POR_NOME_ARQUIVO } from '../lib/catalogos.js'
// FASE C.3A.1 (homologação) — só a propagação de ACK pro motor novo. NÃO traz
// o roteamento de IA financeira (inboundMessageHandler.js) — fora de escopo
// desta PR, que é só infraestrutura/homologação, não IA.
import { aplicarAckDeEntrega } from '../lib/collection/dispatchEngine.js'
import { ehInstanciaFinanceira } from '../lib/collection/whatsappInstances.js'
import { handleFreteInbound } from '../lib/fretes/inbound.js'
import { processFinancialInbound, observeFinancialOutbound } from '../lib/financialAiRuntime.js'

const EVOLUTION_URL = process.env.EVOLUTION_API_URL || 'https://evolution-api-production-6f0a.up.railway.app'
const EVOLUTION_KEY = process.env.EVOLUTION_API_KEY
const INSTANCE = process.env.EVOLUTION_INSTANCE || 'vivenzza'

const evolutionApi = createWhatsappProviderClient({
  baseURL: EVOLUTION_URL,
  headers: { apikey: EVOLUTION_KEY },
  timeout: 20000,
})

// Retorna o valor padronizado de campanha_origem para o novo lead:
// Prioridade: referral Meta Ads > externalAdReply > keyword no texto > whatsapp_organico.
function detectarCampanhaOrigem(msg, texto) {
  const mapearConteudoAd = (conteudo) => {
    const c = conteudo.toUpperCase()
    if (c.includes('B2B') || c.includes('REGIAO') || c.includes('REGIOES') || c.includes('REGIÕES')) return 'b2b_regioes'
    if (c.includes('LISTA') || c.includes('BRASIL')) return 'lista_brasil'
    if (c.includes('CIDADESRS') || c.includes('CIDADES RS')) return 'cidadesrs'
    return null
  }

  // Sinal primário: Meta Ads click-to-WhatsApp via referral object
  const ref = msg.referral
  if (ref) {
    const conteudoRef = [ref.headline, ref.body, ref.source_id].filter(Boolean).join(' ')
    const campanha = mapearConteudoAd(conteudoRef)
    if (campanha) return campanha
    const titulo = (ref.headline || ref.body || '').slice(0, 80).trim()
    return titulo || 'meta_ads'
  }

  // Sinal secundário: anúncio via externalAdReply (contexto de mensagem)
  const tiposMsg = ['extendedTextMessage', 'imageMessage', 'videoMessage', 'buttonsMessage']
  for (const tipoMsg of tiposMsg) {
    const adReply = msg.message?.[tipoMsg]?.contextInfo?.externalAdReply
    if (adReply) {
      const conteudoAd = [adReply.title, adReply.body].filter(Boolean).join(' ')
      const campanha = mapearConteudoAd(conteudoAd)
      if (campanha) return campanha
      const titulo = (adReply.title || '').slice(0, 80).trim()
      return titulo || 'meta_ads'
    }
  }

  // Fallback: keyword no texto da primeira mensagem
  const t = (texto || '').toUpperCase()
  if (t.includes('CIDADESRS')) return 'cidadesrs'
  if (t.includes('B2B'))       return 'b2b_regioes'
  if (t.includes('LISTA'))     return 'lista_brasil'

  return 'whatsapp_organico'
}

// Click-to-WhatsApp Click ID — identifica o anúncio/criativo específico que gerou
// a conversa (campanha_origem já identifica a campanha, mas não o anúncio dentro
// dela). Meta manda em dois formatos possíveis dependendo de como a instância está
// conectada: referral.ctwa_clid (Cloud API oficial, snake_case) ou
// contextInfo.externalAdReply.ctwaClid (Baileys/multi-device, camelCase).
export { detectarCtwaClid }

function detectarMidia(msg, conteudo) {
  const messageType = msg.messageType || Object.keys(conteudo || {}).find(k => k !== 'messageContextInfo') || ''
  const map = {
    audioMessage:               { tipo: 'audio',    texto: '[áudio]' },
    ptvMessage:                 { tipo: 'video',    texto: '[vídeo curto]' },
    videoMessage:               { tipo: 'video',    texto: '[vídeo]' },
    imageMessage:               { tipo: 'image',    texto: '[imagem]' },
    stickerMessage:             { tipo: 'sticker',  texto: '[figurinha]' },
    documentMessage:            { tipo: 'document', texto: `[arquivo: ${conteudo?.documentMessage?.fileName || 'documento'}]` },
    documentWithCaptionMessage: { tipo: 'document', texto: `[arquivo: ${conteudo?.documentWithCaptionMessage?.message?.documentMessage?.fileName || 'documento'}]` },
  }
  const info = map[messageType] ?? null
  if (!info) return null

  const mediaObj = conteudo?.[messageType] ?? {}
  const mediaData = {
    messageType,
    remoteJid: msg.key?.remoteJid,
    fromMe: msg.key?.fromMe ?? false,
    url: mediaObj.url,
    mediaKey: mediaObj.mediaKey,
    mimetype: mediaObj.mimetype,
    fileName: mediaObj.fileName || mediaObj.title,
    fileLength: mediaObj.fileLength,
    directPath: mediaObj.directPath,
    fileEncSha256: mediaObj.fileEncSha256,
    fileSha256: mediaObj.fileSha256,
  }
  return { ...info, mediaData }
}

function mapStatus(code) {
  const map = {
    1: 'pendente', 2: 'enviado', 3: 'entregue', 4: 'lido', 5: 'reproduzido',
    PENDING: 'pendente', SERVER_ACK: 'enviado', DELIVERY_ACK: 'entregue', READ: 'lido', PLAYED: 'reproduzido',
  }
  return map[code] ?? null
}

// The authenticated event's instance must select its own transport/token.
// Default is only for old Evolution envelopes with no instance field at all.
async function baixarEArmazenarMidia(evolutionId, mediaData, instanceName = INSTANCE) {
  try {
    if (typeof instanceName !== 'string' || !instanceName.trim() || instanceName.length > 100 || /[\u0000-\u001f\u007f-\u009f/\\]/.test(instanceName)) {
      throw new Error('Identidade da conexão de mídia não confirmada')
    }
    if (!mediaData?.mediaKey || !mediaData?.messageType) {
      console.log('[webhook] mídia sem mediaKey — download ignorado:', evolutionId)
      return
    }

    // Catálogo fixo enviado pela Lara (sdr.js) ecoando de volta no webhook: já tem
    // URL pública permanente no bucket Catalogos/whatsapp-media — baixar e re-subir
    // uma cópia nova a cada envio só inflava o Storage (achado em auditoria: 90% da
    // pasta document/ eram cópias redundantes do mesmo catálogo). Só se aplica ao que
    // a própria Vivenzza mandou (fromMe) — um arquivo de cliente com nome coincidente
    // continua sendo arquivado normalmente.
    const urlFixa = mediaData.fromMe ? CATALOGOS_POR_NOME_ARQUIVO[mediaData.fileName] : null
    if (urlFixa) {
      const { error: updateError } = await supabase
        .from('whatsapp_mensagens')
        .update({ media_url: urlFixa })
        .eq('evolution_id', evolutionId)
      if (updateError) console.error('[webhook] erro ao registrar URL fixa do catálogo:', updateError.message)
      else console.log('[webhook] catálogo fixo reconhecido, sem re-upload:', mediaData.fileName, '→', evolutionId)
      return
    }

    const messageObj = {
      key: {
        id: evolutionId,
        remoteJid: mediaData.remoteJid,
        fromMe: mediaData.fromMe ?? false,
      },
      message: {
        [mediaData.messageType]: {
          url: mediaData.url,
          mediaKey: mediaData.mediaKey,
          mimetype: mediaData.mimetype,
          fileName: mediaData.fileName,
          fileLength: mediaData.fileLength,
          directPath: mediaData.directPath,
          fileEncSha256: mediaData.fileEncSha256,
          fileSha256: mediaData.fileSha256,
        },
      },
    }

    const { data: result } = await evolutionApi.post(
      `/chat/getBase64FromMediaMessage/${encodeURIComponent(instanceName)}`,
      { message: messageObj }
    )

    if (!result?.base64) {
      console.log('[webhook] Evolution API não retornou base64 para:', evolutionId)
      return
    }

    const mimeType = result.mimetype || mediaData.mimetype || 'application/octet-stream'
    const ext = mimeType.split('/')[1]?.split(';')[0]?.split('+')[0] || 'bin'
    const folder = mediaData.messageType.replace('Message', '')
    const path = `${folder}/${evolutionId}.${ext}`
    const buffer = Buffer.from(result.base64, 'base64')

    const { error: uploadError } = await supabase.storage
      .from('whatsapp-media')
      .upload(path, buffer, { contentType: mimeType, upsert: true })

    if (uploadError) {
      console.error('[webhook] erro upload storage:', uploadError.message)
      return
    }

    const { data: { publicUrl } } = supabase.storage
      .from('whatsapp-media')
      .getPublicUrl(path)

    await supabase.from('whatsapp_mensagens')
      .update({ media_url: publicUrl })
      .eq('evolution_id', evolutionId)

    console.log('[webhook] mídia armazenada:', path, '→', publicUrl.slice(0, 60))
  } catch (err) {
    console.error('[webhook] erro ao baixar mídia:', evolutionId, '|', err.message)
  }
}

// Lógica pura do webhook do WhatsApp, sem depender de req/res — permite ser
// chamada tanto pela rota direta (/api/whatsapp/webhook) quanto internamente
// pelo webhook do SDR (/api/sdr/webhook), que recebe o mesmo payload da Evolution.
export async function processWhatsappEvent(payload, {campaignLeadId=null, financialExpected=false, requirePersistence=false}={}) {
  // FZAP's financial route must never inherit the legacy false-on-error fallback
  // into sales. Check before any receipt, freight, lead or inbox side effect;
  // keep the confirmed classification throughout this invocation. This throw is
  // intentionally outside the legacy catch so the route returns a retryable 503.
  if (financialExpected) {
    let confirmed = false
    try { confirmed = await ehInstanciaFinanceira(payload?.instance ?? payload?.instanceName ?? null) }
    catch { /* unavailable is not permission to enter the commercial flow */ }
    if (confirmed !== true) throw Object.assign(new Error('Classificação financeira não confirmada.'), { code: 'FZAP_FINANCIAL_CLASSIFICATION' })
  }
  try {
    // Volume de "messages.update" pode chegar a dezenas por segundo (um ACK de
    // entrega/leitura por destinatário, por mensagem) — logar cada evento aqui
    // (e formatar Object.keys(...) com console.log) sobrecarregava o event loop
    // sob picos de tráfego e deixava o servidor inteiro lento (até o /health).
    // Sem log de evento aqui; cada ramo abaixo loga só quando há algo relevante.

    // ── Status de entrega/leitura ─────────────────────────────────────────
    if (payload.event === 'messages.update') {
      const updates = Array.isArray(payload.data) ? payload.data : [payload.data]
      for (const upd of updates) {
        const msgId = upd.keyId ?? upd.key?.id
        const novoStatus = mapStatus(upd.status ?? upd.update?.status)
        if (msgId && novoStatus) {
          await supabase
            .from('whatsapp_mensagens')
            .update({ status: novoStatus })
            .eq('evolution_id', msgId)
          console.log('[webhook] status atualizado:', msgId.slice(0, 12), '→', novoStatus)

          // Motor de cobrança v2: propaga o mesmo ACK para collection_dispatch_attempts
          // (se essa mensagem veio de lá — a função é um no-op silencioso caso não seja,
          // já que busca por provider_message_id e retorna cedo se não achar).
          // Nunca deve derrubar o processamento do webhook de venda/SDR se falhar.
          try {
            await aplicarAckDeEntrega(msgId, upd.status ?? upd.update?.status)
          } catch (errCobranca) {
            console.error('[webhook] erro ao propagar ACK para collection v2:', errCobranca.message)
          }
        }
      }
      return
    }

    if (payload.event !== 'messages.upsert') return

    const msg = Array.isArray(payload.data) ? payload.data[0] : payload.data
    // !msg sozinho não pega payload malformado tipo `data: {}` (objeto vazio
    // é truthy) — sem key.remoteJid não há telefone real, e o fluxo abaixo
    // criaria um lead-lixo com telefone/nome vazios. Achado ao testar a Fase
    // 3 do fix de ctwa_clid (2026-08-10).
    if (!msg || !msg.key?.remoteJid) return

    const fromMe = msg.key?.fromMe === true
    const remoteJid = msg.key?.remoteJid ?? ''
    const realJid = (remoteJid.endsWith('@lid') && msg.key?.remoteJidAlt)
      ? msg.key.remoteJidAlt
      : remoteJid
    const telefone = realJid.replace('@s.whatsapp.net', '').replace('@lid', '')

    // Mensagens efêmeras ("apagar após visualização") e de visualização única embrulham
    // o conteúdo real um nível mais profundo — sem isso, a mídia/texto real nunca é
    // encontrado e a mensagem cai no fallback genérico "[mídia]".
    const conteudo = msg.message?.ephemeralMessage?.message
      || msg.message?.viewOnceMessage?.message
      || msg.message
      || {}

    const midia = detectarMidia(msg, conteudo)
    const texto =
      conteudo.conversation ??
      conteudo.extendedTextMessage?.text ??
      midia?.texto ??
      '[mídia]'
    const mediaTipo = midia?.tipo ?? null
    const mediaData = midia?.mediaData ?? null

    const direcao = fromMe ? 'saida' : 'entrada'
    const status = fromMe ? 'enviado' : 'recebido'
    // Nunca logar o telefone completo nem o conteúdo da mensagem (achado de
    // segurança 2026-09-13) — mascararTelefone() já é o padrão usado pra isso
    // no motor de cobrança (ver lib/telefone.js); aqui só o tamanho do texto
    // é logado, nunca o texto em si.
    console.log('[webhook]', direcao, '| tel:', mascararTelefone(telefone), '| tipo:', mediaTipo ?? 'texto', '| tamanho:', texto.length)

    // 2026-08-17 — bug real corrigido: instância FINANCEIRA (cobrança/atendimento
    // financeiro) nunca deve tocar o CRM comercial — nunca casa com lead
    // existente, nunca cria lead novo, nunca sorteia vendedor. Antes disso,
    // qualquer mensagem financeira (inbound OU o eco da própria cobrança
    // enviada, que a Evolution também manda como messages.upsert) casava por
    // telefone e entrava misturada na conversa comercial de quem já tinha
    // falado com a Vivenzza antes (achado real: 16 mensagens confirmadas por
    // conteúdo em produção). Instância desconhecida/ausente sempre segue o
    // caminho comercial de sempre (ver ehInstanciaFinanceira — fail-safe).
    const instanceName = payload.instance ?? payload.instanceName ?? null
    // Transportadora é domínio de frete: não marca cobrança respondida nem cria lead.
    // Se a classificação falhar, preservar cobrança normal, exceto transportadora já identificada.
    let freteInbound = false
    try {
      freteInbound = await handleFreteInbound({ instanceName, telefone, texto, evolutionId: msg.key?.id ?? null, fromMe, mediaTipo })
    } catch (err) {
      console.error('[webhook fretes] classificação indisponível', err.code ?? 'falha')
      freteInbound = err.freteTransportadora ? { semCotacao: true } : false
    }
    if (freteInbound && !freteInbound.semCotacao) return
    const ehFinanceiro = financialExpected || await ehInstanciaFinanceira(instanceName)

    const semPrefixo = telefone.replace(/^55/, '')
    let lead = null

    if (!ehFinanceiro) {
    // candidatosTelefone cobre as mesmas variações de 9º dígito de antes, mais as formas
    // com prefixo "55" — sem isso, um lead criado manualmente com o telefone salvo nesse
    // formato nunca era encontrado e o webhook criava um segundo lead duplicado.
    const candidatos = candidatosTelefone(telefone)

    if(campaignLeadId){
      const {data:known,error:knownError}=await supabase.from('leads')
        .select('id,telefone,ctwa_clid,campanha_origem').eq('id',campaignLeadId).single()
      if(knownError || !known || !telefonesEquivalentes(known.telefone,telefone))throw Error('campaign_inbox_identity_mismatch')
      lead=known
    }else{
    const { data: leads } = await supabase
      .from('leads')
      .select('id, telefone, ctwa_clid, campanha_origem')
      .in('telefone', candidatos)
      .limit(1)

    lead = leads?.[0] ?? null
    }

    if (!lead && !fromMe) {
      // BUG CRÍTICO corrigido na Fase 3 (2026-08-10): leads.origem tem CHECK
      // constraint que só aceita 'whatsapp'|'instagram'|'site'|'manual'.
      // detectarAnuncio()/detectarCampanha() (removidas) retornavam valores
      // como 'meta_B2B_Regiões' ou 'campanha_b2b' — todo lead novo cujo
      // primeiro contato viesse de um clique real em anúncio (ou cujo texto
      // contivesse "B2B"/"LISTA"/"CIDADESRS") tinha o INSERT inteiro rejeitado
      // pelo banco (leads_origem_check), não só perdia atribuição — o lead
      // nem chegava a ser criado. Esta rota é sempre WhatsApp; a granularidade
      // de campanha já é responsabilidade de campanha_origem (texto livre,
      // sem constraint), não de origem.
      const origem = 'whatsapp'
      const campanha_origem = detectarCampanhaOrigem(msg, texto)
      const ctwa_clid = detectarCtwaClid(msg)
      if (!ctwa_clid) {
        // Diagnóstico 01/10/2026 (sem dados pessoais: só nomes de chave): mostra onde o Meta/Evolution
        // entrega indício de anúncio quando o clid não é achado. Remover após confirmar o formato.
        const caminhosAd = caminhosIndicioAnuncio(msg)
        console.log('[webhook][diag-ctwa] sem clid | topo:', Object.keys(msg || {}).join(','), '| message:', Object.keys(msg?.message || {}).join(','), '| indícios:', caminhosAd.join(',') || 'nenhum')
      }

      // Achado real (investigação de leads órfãos/duplicados, 2026-09-24): o
      // SELECT acima e o INSERT antigo eram duas chamadas separadas, sem lock
      // nenhum — uma rajada de reconexão da Evolution API reenviando várias
      // mensagens do MESMO contato quase ao mesmo tempo fazia cada chamada
      // concorrente achar "nenhum lead ainda" no SELECT e criar um lead
      // duplicado (46 leads órfãos/duplicados reais em 22-23/09).
      // criarOuObterLeadWhatsapp() é atômica (advisory lock por telefone
      // canônico + retry controlado — ver src/lib/distribuicao.js) e nunca
      // cria um segundo lead pro mesmo telefone, mesmo sob concorrência real.
      const resultado = await criarOuObterLeadWhatsapp({
        candidatos,
        telefone: semPrefixo,
        nome: `Lead WhatsApp ${semPrefixo}`,
        origem,
        campanhaOrigem: campanha_origem,
        ctwaClid: ctwa_clid,
      })

      if (resultado) {
        lead = resultado
        if (resultado.criado) {
          // resultado.nome embute o telefone completo (`Lead WhatsApp ${semPrefixo}`,
          // acima) — nunca logar esse campo aqui; o id já identifica o lead pra
          // quem for investigar, sem repetir o telefone completo no log (mesmo
          // achado de segurança 2026-09-13 do log operacional logo acima). O
          // vendedor sorteado já não passa mais por aqui como objeto JS (a
          // atribuição agora acontece dentro da própria função atômica) —
          // resultado.responsavel_id já identifica quem recebeu.
          console.log('[webhook] novo lead criado:', resultado.id, '→ responsavel_id:', resultado.responsavel_id ?? 'nenhum (sem vendedor ativo)', '| origem:', origem, '| campanha:', campanha_origem, '| ctwa_clid:', ctwa_clid ?? 'nenhum')

          // Tenta vincular ao cadastro do ERP pelo telefone — não bloqueia a criação do lead se falhar.
          try {
            const clienteErp = await buscarClienteErpPorTelefone(semPrefixo)
            if (clienteErp) {
              await supabase.from('leads').update({ cliente_erp_id: clienteErp.legacy_id }).eq('id', resultado.id)
              console.log('[webhook] lead vinculado ao cliente ERP:', clienteErp.legacy_id, clienteErp.razao_social)
            }
          } catch (err) {
            console.error('[webhook] erro ao vincular cliente_erp:', err.message)
          }
        } else {
          // Outra chamada concorrente pro mesmo telefone venceu a corrida —
          // o lead já existia quando o advisory lock foi liberado. Nunca
          // reatribui responsavel_id nem recria o lead; só segue com o
          // existente (o bloco de ctwa_clid retroativo logo abaixo cobre
          // igual, seja o lead achado aqui ou no SELECT lá em cima).
          console.log('[webhook] lead já existia para este telefone (corrida concorrente evitada):', resultado.id)
        }
      } else {
        if (requirePersistence) throw new Error('Falha ao vincular mensagem comercial ao lead')
        console.error('[webhook] erro ao criar/obter lead (após retries)')
      }
    }

    if (lead && !fromMe && !lead.ctwa_clid) {
      // Lead já existia (contato anterior — a maioria dos telefones, dado o
      // histórico de WhatsApp desde 2019) — se ESTA mensagem veio de um clique
      // em anúncio (referral/ctwa_clid) e o lead nunca teve isso registrado,
      // preenche agora. Sem isso, clique em anúncio de alguém que já falou com
      // a Vivenzza antes nunca era atribuído a nenhuma campanha (achado da
      // auditoria de tráfego de 2026-08-04: ctwa_clid 0/2135 preenchido nos
      // últimos 30 dias). Só preenche se ainda vazio — nunca sobrescreve um
      // ctwa_clid já registrado (mantém o primeiro clique atribuído).
      const ctwaClid = detectarCtwaClid(msg)
      if (ctwaClid) {
        // A informação mais específica sempre prevalece (Fase 3, 2026-08-10):
        // só sobrescreve campanha_origem se o valor atual do lead for o
        // default genérico ('whatsapp_organico') ou estiver vazio — nunca
        // troca uma atribuição já específica (ex: vinda da landing page, ou
        // de um clique em anúncio anterior) por uma nova que possa ser mais
        // genérica. ctwa_clid sempre é gravado aqui dentro (a guarda
        // !lead.ctwa_clid do bloco já impede sobrescrever um clid existente).
        const update = { ctwa_clid: ctwaClid }
        if (!lead.campanha_origem || lead.campanha_origem === 'whatsapp_organico') {
          update.campanha_origem = detectarCampanhaOrigem(msg, texto)
        }
        const { error: erroUpdate } = await supabase.from('leads').update(update).eq('id', lead.id)
        if (erroUpdate) {
          console.error('[webhook] erro ao preencher ctwa_clid retroativo:', lead.id, '|', erroUpdate.message)
        } else {
          console.log('[webhook] ctwa_clid preenchido retroativamente em lead existente:', lead.id, '| campanha_origem:', update.campanha_origem ?? `(mantida: ${lead.campanha_origem})`)
        }
      }
    }
    if (lead && !fromMe) {
      // Atribuição por campanha (16/12/2026): grava o id do anúncio do Meta no
      // primeiro clique registrado, para ligar o lead (e, pelo telefone, os
      // pedidos do ERP) à campanha. Nunca sobrescreve um id já gravado e nunca
      // bloqueia o fluxo da mensagem se falhar. A coluna não entra nos SELECTs
      // de busca do lead: se o deploy chegar antes da migration, só este
      // UPDATE falha (e é logado), a busca do lead segue igual.
      try {
        const anuncio = detectarAnuncioMeta(msg)
        if (anuncio) {
          const { error: erroAd } = await supabase.from('leads')
            .update({ meta_ad_id: anuncio.adId, meta_ad_source_type: anuncio.sourceType, meta_ad_capturado_em: new Date().toISOString() })
            .eq('id', lead.id).is('meta_ad_id', null)
          if (erroAd) console.error('[webhook] erro ao gravar meta_ad_id:', lead.id, '|', erroAd.message)
          else console.log('[webhook] meta_ad_id gravado:', lead.id, '| anúncio:', anuncio.adId)
        }
      } catch (err) {
        console.error('[webhook] falha ao detectar anúncio de origem:', err.message)
      }
    }
    } // fim do if (!ehFinanceiro) — lead permanece null pra qualquer mensagem financeira

    // ACHADO (25/09/2026): data_resposta/status='respondida' em
    // cobrancas_whatsapp só era gravado via PATCH manual — nenhuma rotina
    // detectava a resposta real do cliente. Efeito: 723 cobranças enviadas
    // desde 28/07, só 1 marcada respondida, métrica de resposta da régua
    // inútil (não mede nada). Correção mínima: mensagem financeira recebida
    // (ehFinanceiro && !fromMe) casa por telefone com a cobrança pendente
    // mais recente em status 'enviada' e marca respondida — só grava um
    // timestamp, não decide nada sobre o conteúdo, não envia nada.
    if (ehFinanceiro && !fromMe && !freteInbound) {
      try {
        // cliente_telefone em cobrancas_whatsapp é salvo formatado ("(41)
        // 9910-2787"), não em dígitos puros como `telefone` (vindo do JID do
        // WhatsApp) — um .in() direto nunca bateria. Estreita candidatas por
        // sufixo (ilike nos últimos 4 dígitos, que sobrevivem à formatação
        // por estarem sempre no fim da string) e confirma o match de
        // verdade em JS com normalizarTelefone() + candidatosTelefone(), que
        // já cobre as variações de 9º dígito/DDI usadas no resto do fluxo.
        const ultimosDigitos = telefone.replace(/\D/g, '').slice(-4)
        const candidatosResposta = new Set(candidatosTelefone(telefone))
        const { data: candidatas, error: erroBusca } = await supabase
          .from('cobrancas_whatsapp')
          .select('id, cliente_telefone, data_envio')
          .eq('status', 'enviada')
          .ilike('cliente_telefone', `%${ultimosDigitos}`)
          .order('data_envio', { ascending: false })
          .limit(10)
        const cobrancaPendente = ultimosDigitos.length === 4
          ? (candidatas ?? []).find((c) => candidatosResposta.has(normalizarTelefone(c.cliente_telefone)))
          : null
        if (erroBusca) {
          console.error('[webhook] erro buscando cobranca pendente pra marcar resposta:', erroBusca.message)
        } else if (cobrancaPendente) {
          const { error: erroUpdateResposta } = await supabase
            .from('cobrancas_whatsapp')
            .update({ status: 'respondida', data_resposta: new Date().toISOString() })
            .eq('id', cobrancaPendente.id)
          if (erroUpdateResposta) {
            console.error('[webhook] erro marcando cobranca respondida:', cobrancaPendente.id, '|', erroUpdateResposta.message)
          } else {
            console.log('[webhook] cobranca_whatsapp marcada respondida automaticamente:', cobrancaPendente.id)
          }
        }
      } catch (erroRespostaCobranca) {
        // Best-effort: nunca pode derrubar o processamento do webhook.
        console.error('[webhook] falha inesperada marcando resposta de cobranca (não crítico):', erroRespostaCobranca.message)
      }
    }

    const evolutionId = msg.key?.id ?? null

    const payloadMensagem = {
      // ehFinanceiro=true nunca chega aqui com lead preenchido (lead fica
      // null o bloco inteiro acima nem roda) — reforçado explicitamente pra
      // deixar impossível, por construção, gravar uma mensagem financeira
      // com lead_id de um lead comercial, mesmo que o guard acima mude no
      // futuro.
      lead_id: ehFinanceiro ? null : (lead?.id ?? null),
      mensagem: texto,
      direcao,
      telefone,
      status,
      evolution_id: evolutionId,
      media_tipo: mediaTipo,
      media_data: mediaData,
    }

    // 2026-08-17 — hotfix de emergência: a migration 20260101000041 (coluna
    // instance_name) pode ainda não ter sido aplicada em produção quando
    // este código já estiver no ar (deploy de código e migration são passos
    // SEPARADOS neste projeto — nenhum script de start roda migration).
    // Sem isto, PostgREST rejeita o upsert INTEIRO com PGRST204 ("coluna não
    // encontrada") — TODA mensagem (financeira e comercial) deixava de ser
    // gravada, silenciosamente (o catch geral do fim da função só loga).
    // Fallback automático: se falhar especificamente por causa da coluna
    // ausente, regrava sem ela — nunca perde a mensagem. Assim que a
    // migration for aplicada, a chamada normal (com instance_name) volta a
    // funcionar sozinha, sem precisar de outro deploy.
    const { data: mensagensInseridas, error: erroUpsertMensagem } = await supabase.from('whatsapp_mensagens')
      .upsert({ ...payloadMensagem, instance_name: instanceName }, { onConflict: 'evolution_id', ignoreDuplicates: true })
      .select('id')
    let inserted = mensagensInseridas?.length > 0

    if (erroUpsertMensagem?.code === 'PGRST204') {
      console.warn('[webhook] coluna instance_name ainda não existe (aplicar migration 20260101000041) — gravando mensagem sem ela')
      const { data: fallbackInseridas, error: erroFallback } = await supabase.from('whatsapp_mensagens')
        .upsert(payloadMensagem, { onConflict: 'evolution_id', ignoreDuplicates: true })
        .select('id')
      if (erroFallback && requirePersistence) throw new Error('Falha ao persistir mensagem comercial')
      if (erroFallback) console.error('[webhook] erro ao gravar mensagem (fallback sem instance_name):', erroFallback.message)
      inserted = fallbackInseridas?.length > 0
    } else if (erroUpsertMensagem) {
      if (requirePersistence) throw new Error('Falha ao persistir mensagem comercial')
      console.error('[webhook] erro ao gravar mensagem:', erroUpsertMensagem.message)
    }

    if (ehFinanceiro && !freteInbound && evolutionId && !erroUpsertMensagem) {
      const operation = fromMe
        ? observeFinancialOutbound({phone:telefone,instance:instanceName,providerId:evolutionId,text:texto})
        : processFinancialInbound({id:evolutionId,timestamp:msg.messageTimestamp})
      operation.catch(() => console.error('[financial-ai] inbound_processing_unavailable'))
    }

    // Fire-and-forget: baixa mídia e salva no Supabase Storage.
    // Inclui fromMe=true (mensagens da Ana enviadas do celular) — a função já verifica
    // internamente se há mediaKey; se não houver (mensagens enviadas pela API do CRM),
    // ela retorna sem fazer nada.
    if (mediaTipo && evolutionId && (!requirePersistence || inserted)) {
      const mediaInstance = payload.instance === undefined && payload.instanceName === undefined ? undefined : instanceName
      baixarEArmazenarMidia(evolutionId, mediaData, mediaInstance).catch(() => {})
    }

    // Resposta do cliente a um follow-up automático de reativação — verifica em
    // background, não atrasa o resto do processamento desse webhook.
    if (lead && !fromMe && (!requirePersistence || inserted)) {
      detectarRespostaReativacao(lead.id, texto).catch((err) =>
        console.error('[reativacao] erro ao processar resposta:', err.message)
      )
    }
    if (requirePersistence) return { inserted }
  } catch (err) {
    if (requirePersistence) throw err
    // 2026-09-13 — AJUSTE DE SEGURANÇA: a versão anterior deste log incluía
    // `JSON.stringify(payload).slice(0, 200)` — o payload bruto da Evolution
    // sempre traz telefone completo (key.remoteJid) e, na maioria dos
    // eventos, o conteúdo da própria mensagem (message.conversation) bem
    // dentro dos primeiros 200 caracteres do JSON. Nenhum dos catches
    // internos desta função relança erro (todos tratam `{error}` e
    // retornam/seguem localmente), então o que chega aqui é sempre uma
    // exceção de runtime sobre payload malformado — `err.message` nesses
    // casos é texto fixo do próprio JS (ex: "Cannot read properties of
    // undefined"), nunca eco de dado do usuário. Mantém só isso e o tipo do
    // evento (literal fixo mandado pela Evolution) — nunca o payload bruto.
    console.error('[webhook] erro ao processar evento:', err.message, '| event:', payload?.event ?? 'desconhecido')
  }
}

export default async function handleWebhook(req, res) {
  await processWhatsappEvent(req.body)
  res.sendStatus(200)
}
