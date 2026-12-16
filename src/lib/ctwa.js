// Extração do Click ID de anúncio Click-to-WhatsApp (ctwa_clid).
//
// Achado 01/10/2026: 0 de 1.376 leads dos últimos 30 dias tinham ctwa_clid, mesmo
// com ~220 conversas/semana vindas de anúncios do Meta. A detecção antiga só olhava
// dois caminhos fixos (msg.referral.ctwa_clid e msg.message.<tipo>.contextInfo
// .externalAdReply.ctwaClid). Dependendo da versão da Evolution/Baileys, o clid chega
// em outro nível (ex.: msg.contextInfo, msg.message.messageContextInfo, tipos de
// mensagem não listados). Aqui a busca é recursiva por qualquer chave ctwaClid /
// ctwa_clid, com limite de profundidade, e os caminhos conhecidos continuam tendo
// prioridade.

const CHAVES_CLID = new Set(['ctwaclid', 'ctwa_clid'])
const MAX_PROFUNDIDADE = 8

export function buscarCtwaClidRecursivo(obj, profundidade = 0) {
  if (!obj || typeof obj !== 'object' || profundidade > MAX_PROFUNDIDADE) return null
  for (const [chave, valor] of Object.entries(obj)) {
    if (CHAVES_CLID.has(chave.toLowerCase()) && typeof valor === 'string' && valor.length > 0) {
      return valor
    }
  }
  for (const valor of Object.values(obj)) {
    if (valor && typeof valor === 'object') {
      const achado = buscarCtwaClidRecursivo(valor, profundidade + 1)
      if (achado) return achado
    }
  }
  return null
}

export function detectarCtwaClid(msg) {
  if (!msg || typeof msg !== 'object') return null

  // Caminhos conhecidos (prioridade)
  const ref = msg.referral
  if (ref?.ctwa_clid) return ref.ctwa_clid

  const tipos = ['extendedTextMessage', 'imageMessage', 'videoMessage', 'buttonsMessage']
  for (const tipo of tipos) {
    const adReply = msg.message?.[tipo]?.contextInfo?.externalAdReply
    if (adReply?.ctwaClid) return adReply.ctwaClid
  }

  // Fallback: busca recursiva em qualquer nível
  return buscarCtwaClidRecursivo(msg)
}

// Diagnóstico SEM dados pessoais: só os NOMES das chaves que indicam anúncio
// (nunca valores, texto de mensagem ou telefone). Usado para descobrir onde o
// Meta/Evolution entrega o clid quando ele não é encontrado.
const PADRAO_CAMINHO_AD = /ctwa|externalAdReply|referral|conversionSource|entryPoint|adReply|sourceUrl/i

export function caminhosIndicioAnuncio(obj, caminho = 'msg', profundidade = 0, saida = []) {
  if (!obj || typeof obj !== 'object' || profundidade > MAX_PROFUNDIDADE || saida.length >= 12) return saida
  for (const [chave, valor] of Object.entries(obj)) {
    const atual = `${caminho}.${chave}`
    if (PADRAO_CAMINHO_AD.test(chave)) saida.push(atual)
    if (valor && typeof valor === 'object') caminhosIndicioAnuncio(valor, atual, profundidade + 1, saida)
    if (saida.length >= 12) break
  }
  return saida
}

// Identificação do anúncio de origem (16/12/2026).
//
// Achado: campanha_origem guarda o TÍTULO do anúncio (ex.: "Converse conosco"),
// não a campanha. Como as campanhas [WHATSAPP] [LISTA] [BRASIL] e
// [WHATSAPP] [B2B] [REGIÕES] usam o mesmo título, os 1.691 leads de anúncio de
// WhatsApp desde 01/10 não diziam de qual campanha vieram. O Meta manda o id do
// anúncio junto com o clique: referral.source_id (Cloud API) ou
// externalAdReply.sourceId (Baileys). Com esse id, a campanha sai de uma
// leitura simples na API do Meta (anúncio → conjunto → campanha).
const CHAVES_AD_ID = new Set(['sourceid', 'source_id'])

function buscarChaveRecursivo(obj, chaves, profundidade = 0) {
  if (!obj || typeof obj !== 'object' || profundidade > MAX_PROFUNDIDADE) return null
  for (const [chave, valor] of Object.entries(obj)) {
    // Número só vale se for inteiro seguro: ids do Meta passam de 2^53 e, se
    // chegarem como number, já vieram arredondados (gravaria o anúncio errado).
    const valido = (typeof valor === 'string' && valor.length > 0) || (typeof valor === 'number' && Number.isSafeInteger(valor))
    if (chaves.has(chave.toLowerCase()) && valido) {
      return String(valor)
    }
  }
  for (const valor of Object.values(obj)) {
    if (valor && typeof valor === 'object') {
      const achado = buscarChaveRecursivo(valor, chaves, profundidade + 1)
      if (achado) return achado
    }
  }
  return null
}

// Retorna { adId, sourceType, sourceUrl } ou null. Só aceita id numérico (os ids
// de anúncio do Meta são numéricos) para não gravar lixo de outros payloads.
export function detectarAnuncioMeta(msg) {
  if (!msg || typeof msg !== 'object') return null

  let fonte = null
  const ref = msg.referral
  if (ref && (ref.source_id || ref.sourceId)) {
    fonte = { adId: ref.source_id ?? ref.sourceId, sourceType: ref.source_type ?? ref.sourceType, sourceUrl: ref.source_url ?? ref.sourceUrl }
  }
  if (!fonte) {
    const tipos = ['extendedTextMessage', 'imageMessage', 'videoMessage', 'buttonsMessage']
    for (const tipo of tipos) {
      const adReply = msg.message?.[tipo]?.contextInfo?.externalAdReply
      if (adReply?.sourceId) {
        fonte = { adId: adReply.sourceId, sourceType: adReply.sourceType, sourceUrl: adReply.sourceUrl }
        break
      }
    }
  }
  if (!fonte) {
    const adId = buscarChaveRecursivo(msg, CHAVES_AD_ID)
    if (adId) fonte = { adId }
  }
  if (!fonte) return null
  if (typeof fonte.adId === 'number' && !Number.isSafeInteger(fonte.adId)) return null

  const adId = String(fonte.adId).trim()
  if (!/^\d{6,25}$/.test(adId)) return null
  const sourceType = typeof fonte.sourceType === 'string' ? fonte.sourceType.slice(0, 20).toLowerCase() : null
  // sourceUrl pode trazer parâmetros de rastreio: guarda só origem + caminho.
  let sourceUrl = null
  if (typeof fonte.sourceUrl === 'string') {
    try {
      const u = new URL(fonte.sourceUrl)
      sourceUrl = `${u.origin}${u.pathname}`.slice(0, 300)
    } catch { sourceUrl = null }
  }
  return { adId, sourceType, sourceUrl }
}
