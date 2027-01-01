// ============================================================
// Musica por link
//
// Transforma "qualquer link" numa faixa que o navegador consegue tocar:
//   yt       video do YouTube, no player deles
//   sc       faixa do SoundCloud, no player deles
//   arquivo  som direto (mp3, ogg, radio...), num <audio>
//   nome     so titulo e artista (item de playlist do Spotify, por exemplo).
//            Vira 'yt' na hora de tocar, porque cada busca sai da cota diaria.
//
// Spotify, Deezer e Apple Music nao deixam tocar fora deles: daqui sai o nome
// da musica, e ela e achada no YouTube.
// ============================================================
const crypto = require('crypto');
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');

const MAX_LISTA = 50;

// Erro com texto feito para a pessoa ler.
class ErroLink extends Error {}

// A chave do YouTube vem do server.js (ver lerChaveYoutube).
let CHAVE = null;
function usarChave(chave) { CHAVE = chave; }

// ============================================================
// Abrir paginas com seguranca
//
// O endereco vem de quem esta na sala, e quem abre e o SERVIDOR. Sem trava,
// um link para 127.0.0.1 ou para a rede interna do Render seria aberto por
// dentro. Cada conexao (e cada redirecionamento) so sai para IP publico, e a
// conferencia e feita no proprio IP da conexao, nao no nome.
// ============================================================
const IP4_FECHADO = new net.BlockList();
[['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
].forEach(([ip, bits]) => IP4_FECHADO.addSubnet(ip, bits, 'ipv4'));
// IPv6: so a faixa publica, menos os tuneis que carregam um IPv4 dentro.
const IP6_PUBLICO = new net.BlockList();
IP6_PUBLICO.addSubnet('2000::', 3, 'ipv6');
const IP6_FECHADO = new net.BlockList();
[['2001::', 32], ['2001:db8::', 32], ['2002::', 16]].forEach(([ip, bits]) => IP6_FECHADO.addSubnet(ip, bits, 'ipv6'));

function ipPublico(ip) {
  const v = net.isIP(ip);
  if (v === 4) return !IP4_FECHADO.check(ip, 'ipv4');
  if (v === 6) return IP6_PUBLICO.check(ip, 'ipv6') && !IP6_FECHADO.check(ip, 'ipv6');
  return false;
}

function lookupSeguro(host, opcoes, cb) {
  dns.lookup(host, { ...opcoes, all: true }, (err, achados) => {
    if (err) return cb(err);
    const bons = achados.filter(a => ipPublico(a.address));
    if (!bons.length) return cb(new ErroLink('Esse link não é de um site público.'));
    if (opcoes.all) return cb(null, bons);
    cb(null, bons[0].address, bons[0].family);
  });
}

function umPedido(u, max, prazo) {
  return new Promise((ok, falha) => {
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.get(u, {
      lookup: lookupSeguro,
      headers: {
        'user-agent': 'Mozilla/5.0 (compatible; LinkPreview/1.0)',
        'accept': 'text/html,application/json,audio/*,*/*;q=0.5',
        'accept-language': 'pt-BR,pt;q=0.9,en;q=0.8',
        'accept-encoding': 'gzip, br'
      }
    });
    const relogio = setTimeout(() => req.destroy(new Error('demorou demais')), Math.max(1, prazo));
    const fim = (valor) => { clearTimeout(relogio); ok(valor); req.destroy(); };
    req.on('error', err => { clearTimeout(relogio); falha(err); });
    req.on('response', res => {
      const cab = res.headers;
      const tipo = String(cab['content-type'] || '').split(';')[0].trim().toLowerCase();
      const base = { status: res.statusCode, cab, tipo, corpo: '' };
      if (res.statusCode >= 300 && res.statusCode < 400 && cab.location) return fim({ ...base, location: cab.location });
      // Som, video, imagem: basta saber o que e. Nao baixa nada.
      if (tipo && !/^text\/|json|xml|javascript/.test(tipo)) return fim(base);
      const abrir = { gzip: zlib.createGunzip, br: zlib.createBrotliDecompress }[cab['content-encoding']];
      const fonte = abrir ? res.pipe(abrir()) : res;
      const partes = [];
      let total = 0;
      const entregar = () => {
        fonte.removeAllListeners('data');
        fim({ ...base, corpo: Buffer.concat(partes).toString('utf8') });
        fonte.destroy();   // senao o que ja chegou compactado continua sendo aberto
      };
      fonte.on('data', d => { partes.push(d); total += d.length; if (total > max) entregar(); });
      fonte.on('end', entregar);
      fonte.on('error', entregar);   // cortou no meio: o comeco ja serve
    });
  });
}

async function pedir(endereco, { max = 1_500_000, prazo = 9000 } = {}) {
  const ate = Date.now() + prazo;
  let u = new URL(endereco);
  try {
    for (let salto = 0; salto < 7; salto++) {
      if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ErroLink('Esse link não é de um site.');
      // Com o IP escrito direto no endereco o lookup nem e chamado.
      const host = u.hostname.replace(/^\[|\]$/g, '');
      if (net.isIP(host) && !ipPublico(host)) throw new ErroLink('Esse link não é de um site público.');
      u.username = ''; u.password = '';
      const r = await umPedido(u, max, ate - Date.now());
      if (!r.location) return { ...r, url: u.href };
      u = new URL(r.location, u);
    }
  } catch (err) {
    if (err instanceof ErroLink) throw err;
    console.error('link nao abriu:', u.hostname, err.message);
    throw new ErroLink('Não consegui abrir esse link. Confere se ele está certo e se o site está no ar.');
  }
  throw new ErroLink('Esse link fica redirecionando sem parar.');
}

async function pedirJson(endereco) {
  const r = await pedir(endereco);
  try { return { status: r.status, dados: JSON.parse(r.corpo) }; }
  catch { return { status: r.status, dados: null }; }
}

// ============================================================
// Guarda o que ja foi resolvido: a mesma musica pedida de novo nao gasta cota.
// ============================================================
const guardados = new Map();
function comCache(chave, buscar) {
  const g = guardados.get(chave);
  if (g && g.ate > Date.now()) return g.promessa;
  const promessa = buscar();
  guardados.set(chave, { promessa, ate: Date.now() + 12 * 3600e3 });
  promessa.catch(() => { const x = guardados.get(chave); if (x && x.promessa === promessa) guardados.delete(chave); });
  if (guardados.size > 500) guardados.delete(guardados.keys().next().value);
  return promessa;
}

// ============================================================
// Texto
// ============================================================
function letra(codigo) {
  return codigo > 0 && codigo <= 0x10ffff ? String.fromCodePoint(codigo) : '';
}

// Titulos chegam com entidades HTML ("Should&#39;ve"). Como o site escreve com
// textContent, sem desfazer isso a pessoa le o codigo cru.
function decodificarHtml(t) {
  return String(t == null ? '' : t)
    .replace(/&#(\d+);/g, (_, n) => letra(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => letra(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');   // por ultimo: senao desfaria os outros antes da hora
}

const simples = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// ============================================================
// Faixa: o formato que viaja entre servidor e navegadores
// ============================================================
function idDe(texto) {
  return 'x' + crypto.createHash('sha1').update(texto).digest('hex').slice(0, 16);
}

function enderecoHttps(v) {
  try { const u = new URL(String(v)); return u.protocol === 'https:' && u.href.length <= 2000 ? u.href : ''; }
  catch { return ''; }
}

// Tudo que vem do navegador passa por aqui antes de ir para a sala inteira.
function limparFaixa(v) {
  if (!v || typeof v !== 'object') return null;
  const fonte = v.fonte === undefined ? 'yt' : v.fonte;
  const capa = enderecoHttps(v.capa);
  const f = {
    id: '', fonte,
    titulo: String(v.titulo || '').slice(0, 120),
    canal: String(v.canal || '').slice(0, 60),
    capa: capa.length <= 300 ? capa : ''
  };
  if (v.aoVivo) f.aoVivo = true;
  if (fonte === 'yt') {
    if (!/^[\w-]{11}$/.test(v.id)) return null;
    f.id = v.id;
    f.capa = '';   // sai do id
  } else if (fonte === 'sc' || fonte === 'arquivo') {
    f.url = enderecoHttps(v.url);
    if (!f.url) return null;
    if (fonte === 'sc' && !/^(api\.)?soundcloud\.com$/.test(new URL(f.url).hostname)) return null;
    f.id = idDe(f.url);
  } else if (fonte === 'nome') {
    if (!f.titulo) return null;
    f.dur = Math.max(0, Math.round(Number(v.dur) || 0));
    f.id = idDe(f.titulo + '|' + f.canal);
  } else return null;
  return f;
}

// ============================================================
// YouTube
// ============================================================
async function apiYoutube(rota, parametros) {
  if (!CHAVE) throw Object.assign(new Error('sem chave do YouTube'), { semChave: true });
  const r = await fetch('https://www.googleapis.com/youtube/v3/' + rota + '?'
    + new URLSearchParams({ ...parametros, key: CHAVE }), { signal: AbortSignal.timeout(9000) });
  const dados = await r.json().catch(() => ({}));
  if (r.ok) return dados;
  const motivo = ((dados.error && dados.error.errors || [])[0] || {}).reason || '';
  throw Object.assign(new Error('YouTube respondeu ' + r.status + ' ' + motivo),
    { status: r.status, cota: r.status === 429 || /quota|limitExceeded/i.test(motivo) });
}

function segundosIso(d) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?$/.exec(d || '');
  return m ? (m[1] || 0) * 86400 + (m[2] || 0) * 3600 + (m[3] || 0) * 60 + Math.round(m[4] || 0) : 0;
}

function faixaYt(id, snippet) {
  const f = {
    id, fonte: 'yt',
    titulo: decodificarHtml(snippet.title),
    canal: decodificarHtml(snippet.videoOwnerChannelTitle || snippet.channelTitle),
    capa: 'https://i.ytimg.com/vi/' + id + '/default.jpg'
  };
  if (snippet.liveBroadcastContent === 'live') f.aoVivo = true;
  return f;
}

// Cada busca custa 100 unidades da cota gratis (10.000/dia): umas 100 buscas
// por dia na conta inteira. As outras consultas custam 1.
function procurar(texto) {
  const q = String(texto || '').trim().slice(0, 100);
  return comCache('busca:' + q.toLowerCase(), async () => {
    const d = await apiYoutube('search', { part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: 8, q });
    return (d.items || []).filter(i => i.id && i.id.videoId).map(i => faixaYt(i.id.videoId, i.snippet));
  });
}

// id -> { faixa, dur, toca }. 'toca' falso: o dono nao deixa tocar fora do
// YouTube, ou o video pede login por idade.
async function detalhes(ids) {
  const d = await apiYoutube('videos', { part: 'snippet,status,contentDetails', id: ids.join(','), maxResults: 50 });
  return new Map((d.items || []).map(i => [i.id, {
    faixa: faixaYt(i.id, i.snippet),
    dur: segundosIso(i.contentDetails && i.contentDetails.duration),
    toca: !(i.status && i.status.embeddable === false)
      && !(i.contentDetails && i.contentDetails.contentRating && i.contentDetails.contentRating.ytRating === 'ytAgeRestricted')
  }]));
}

async function umVideo(id) {
  try {
    const v = (await detalhes([id])).get(id);
    if (v) return v;
  } catch (err) {
    // Sem chave, ou com a cota do dia esgotada, o link ainda tem que tocar:
    // o oEmbed abaixo e publico e diz titulo, canal e se pode.
    if (!err.semChave) console.error('detalhes do video falharam:', err.message);
    const r = await pedirJson('https://www.youtube.com/oembed?format=json&url='
      + encodeURIComponent('https://www.youtube.com/watch?v=' + id));
    if (r.status === 200 && r.dados) return { faixa: faixaYt(id, { title: r.dados.title, channelTitle: r.dados.author_name }), toca: true };
    if (r.status === 401 || r.status === 403) return { faixa: null, toca: false };
  }
  throw new ErroLink('Esse vídeo do YouTube não existe ou é privado.');
}

async function playlistYt(lista) {
  const [itens, sobre] = await Promise.all([
    apiYoutube('playlistItems', { part: 'snippet', playlistId: lista, maxResults: MAX_LISTA }),
    apiYoutube('playlists', { part: 'snippet', id: lista }).catch(() => ({}))
  ]);
  const ids = (itens.items || []).map(i => i.snippet.resourceId.videoId);
  const info = ids.length ? await detalhes(ids) : new Map();
  return {
    titulo: decodificarHtml(((sobre.items || [])[0] || { snippet: {} }).snippet.title || 'Playlist do YouTube'),
    itens: [...new Set(ids)].map(id => info.get(id)).filter(v => v && v.toca).map(v => v.faixa)
  };
}

function lerYoutube(u) {
  const partes = u.pathname.split('/').filter(Boolean);
  let video = '';
  if (u.hostname === 'youtu.be') video = partes[0];
  else if (['shorts', 'live', 'embed', 'v'].includes(partes[0])) video = partes[1];
  else video = u.searchParams.get('v');
  const lista = u.searchParams.get('list') || '';
  return {
    video: /^[\w-]{11}$/.test(video || '') ? video : '',
    lista: /^[\w-]{10,}$/.test(lista) ? lista : ''
  };
}

async function linkYoutube(u) {
  const { video, lista } = lerYoutube(u);
  // "Mix" (RD...) e montado na hora para cada pessoa: a API nao enxerga.
  const listaLida = lista && !/^(RD(?!CLAK)|UL)/.test(lista);
  if (video) {
    const [v, pl] = await Promise.all([
      umVideo(video),
      listaLida ? playlistYt(lista).catch(() => null) : null
    ]);
    if (!v.toca) {
      if (!v.faixa) throw new ErroLink('O dono desse vídeo não deixa tocar fora do YouTube. Escreve o nome da música que eu procuro outra versão.');
      return { aviso: 'Esse vídeo não pode tocar fora do YouTube. Achei estas outras versões:', itens: await procurar(v.faixa.titulo) };
    }
    const resto = pl ? pl.itens.filter(f => f.id !== video) : [];
    return { tocar: v.faixa, itens: resto, lista: resto.length ? pl.titulo : '' };
  }
  if (listaLida) {
    let pl = null;
    try { pl = await playlistYt(lista); }
    catch (err) { if (err.semChave || err.cota) throw err; }
    if (!pl || !pl.itens.length) throw new ErroLink('Não consegui abrir essa playlist. Ela é privada ou está vazia?');
    return { lista: pl.titulo, itens: pl.itens };
  }
  throw new ErroLink('Esse link do YouTube não é de um vídeo nem de uma playlist.');
}

// ============================================================
// Achar no YouTube uma musica da qual so se sabe nome, artista e duracao
// ============================================================
const VERSAO_DIFERENTE = /\b(ao vivo|live|cover|karaoke|instrumental|remix|sped up|speed up|slowed|reverb|nightcore|8d|reacao|reaction|react|tutorial|aula|1 hour|1 hora|10 hours|loop)\b/g;

function escolher(itens, info, { titulo, canal, dur }) {
  const pedido = simples(titulo + ' ' + canal);
  const artista = simples(String(canal || '').split(/,|&| feat/i)[0]);
  let melhor = null;
  itens.forEach((f, i) => {
    let pontos = -i;   // o YouTube ja ordena por relevancia
    const t = simples(f.titulo), c = simples(f.canal);
    if (artista && (c.includes(artista) || t.includes(artista))) pontos += 2;
    if (/ - Topic$/.test(f.canal)) pontos += 3;   // o audio oficial do disco
    (t.match(VERSAO_DIFERENTE) || []).forEach(v => { if (!pedido.includes(v)) pontos -= 5; });
    if (f.aoVivo) pontos -= 20;
    const v = info.get(f.id);
    if (v && !v.toca) pontos -= 50;
    if (v && v.dur && dur) {
      const dif = Math.abs(v.dur - dur);
      pontos += dif <= 3 ? 6 : dif <= 10 ? 3 : dif > 45 ? -6 : 0;
    }
    if (!melhor || pontos > melhor.pontos) melhor = { f, pontos };
  });
  return melhor && melhor.f;
}

function acharNoYoutube({ titulo, canal, dur }) {
  return comCache('nome:' + simples(titulo + ' ' + canal), async () => {
    const itens = await procurar((canal ? canal + ' ' : '') + titulo);
    if (!itens.length) throw new ErroLink('Não achei "' + titulo + '" no YouTube.');
    const info = await detalhes(itens.map(i => i.id)).catch(() => new Map());
    return escolher(itens, info, { titulo, canal, dur });
  });
}

const faixaNome = (titulo, canal, seg, capa) =>
  limparFaixa({ fonte: 'nome', titulo: decodificarHtml(titulo), canal: decodificarHtml(canal), dur: seg, capa });

// Uma musica vira um video ja achado; varias ficam pelo nome.
async function daLista(faixas, titulo) {
  const itens = faixas.filter(Boolean).slice(0, MAX_LISTA);
  if (!itens.length) return null;
  return { lista: titulo, itens };
}

// ============================================================
// Spotify, Deezer e Apple Music
// ============================================================
async function linkSpotify(u) {
  const m = /\/(track|album|playlist|episode|show|artist)\/([A-Za-z0-9]{15,})/.exec(u.pathname);
  if (!m) throw new ErroLink('Esse link do Spotify não é de uma música, álbum ou playlist.');
  const r = await pedir('https://open.spotify.com/embed/' + m[1] + '/' + m[2]);
  let e = null;
  try {
    const json = /<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(r.corpo)[1];
    e = JSON.parse(json).props.pageProps.state.data.entity;
  } catch { /* mudou o formato, ou nao existe: tenta a pagina normal abaixo */ }
  if (e && Array.isArray(e.trackList) && e.trackList.length) {
    const l = await daLista(e.trackList.map(t => faixaNome(t.title, t.subtitle, t.duration / 1000)), e.name || e.title);
    if (l) return l;
  }
  if (e && (e.title || e.name)) {
    const artistas = (e.artists || []).map(a => a.name).join(', ') || e.subtitle || '';
    return { tocar: await acharNoYoutube(faixaNome(e.title || e.name, artistas, e.duration / 1000)), itens: [] };
  }
  if (m[1] === 'track') {
    const meta = lerMetas((await pedir('https://open.spotify.com/track/' + m[2])).corpo);
    const titulo = meta['og:title'];
    if (titulo && !/^spotify/i.test(titulo)) {
      return { tocar: await acharNoYoutube(faixaNome(titulo, (meta['og:description'] || '').split(' · ')[0], 0)), itens: [] };
    }
  }
  throw new ErroLink('Não consegui ler esse link do Spotify. Se for uma playlist, ela precisa ser pública.');
}

async function linkDeezer(u) {
  const m = /\/(track|album|playlist)\/(\d+)/.exec(u.pathname);
  if (!m) throw new ErroLink('Esse link do Deezer não é de uma música, álbum ou playlist.');
  const { dados: d } = await pedirJson('https://api.deezer.com/' + m[1] + '/' + m[2]);
  if (!d || d.error) throw new ErroLink('O Deezer não achou essa música. Se for uma playlist, ela precisa ser pública.');
  const faixa = (t, capa) => faixaNome(t.title, t.artist && t.artist.name, t.duration, capa);
  if (m[1] === 'track') return { tocar: await acharNoYoutube(faixa(d)), itens: [] };
  const l = await daLista(((d.tracks || {}).data || []).map(t => faixa(t, d.cover_medium || (t.album && t.album.cover_medium))), d.title);
  if (!l) throw new ErroLink('Essa lista do Deezer está vazia.');
  return l;
}

async function linkApple(u) {
  const pais = (/^\/([a-z]{2})\//.exec(u.pathname) || [])[1] || 'br';
  const numero = (/\/(?:id)?(\d+)\/?$/.exec(u.pathname) || [])[1];
  const musica = u.searchParams.get('i') || (/\/song\//.test(u.pathname) ? numero : '');
  if (/^\d+$/.test(musica || '') || numero) {
    const { dados } = await pedirJson('https://itunes.apple.com/lookup?' + new URLSearchParams(
      musica ? { id: musica, country: pais } : { id: numero, entity: 'song', country: pais, limit: MAX_LISTA }));
    const achadas = ((dados && dados.results) || []).filter(x => x.wrapperType === 'track' && x.trackName);
    const faixas = achadas.map(x => faixaNome(x.trackName, x.artistName, x.trackTimeMillis / 1000, x.artworkUrl100));
    if (musica && faixas.length) return { tocar: await acharNoYoutube(faixas[0]), itens: [] };
    const l = await daLista(faixas, achadas[0] && achadas[0].collectionName);
    if (l) return l;
  }
  // Playlist (e o que a busca acima nao achou): a pagina traz a lista pronta.
  const r = await pedir(u.href);
  for (const s of r.corpo.matchAll(/<script[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      const d = JSON.parse(s[1]);
      const faixas = [].concat(d.track || d.tracks || []).slice(0, MAX_LISTA);
      // A lista da pagina vem sem o artista, e so o titulo acha a musica
      // errada no YouTube. O numero de cada faixa (no fim do link) resolve.
      const ids = faixas.map(t => (/\/(\d+)(?:\?|$)/.exec(t.url || '') || [])[1] || '');
      const { dados } = ids.some(Boolean)
        ? await pedirJson('https://itunes.apple.com/lookup?' + new URLSearchParams({ id: ids.filter(Boolean).join(','), country: pais })).catch(() => ({}))
        : {};
      const porId = new Map(((dados && dados.results) || []).map(x => [String(x.trackId), x]));
      const l = await daLista(faixas.map((t, i) => {
        const x = porId.get(ids[i]) || {};
        return faixaNome(x.trackName || t.name, x.artistName, segundosIso(t.duration), x.artworkUrl100);
      }), d.name);
      if (l) return l;
    } catch { /* outro bloco */ }
  }
  return daPagina(r);
}

// ============================================================
// SoundCloud
// ============================================================
function faixaSc(t) {
  // SNIP = so 30 segundos de amostra; BLOCK = nao toca aqui. Vai pelo nome.
  if (t.policy === 'SNIP' || t.policy === 'BLOCK' || (t.embeddable_by && t.embeddable_by !== 'all')) {
    return faixaNome(t.title, t.user && t.user.username, t.full_duration / 1000, t.artwork_url);
  }
  return limparFaixa({
    fonte: 'sc', url: t.permalink_url, titulo: t.title, canal: t.user && t.user.username,
    capa: t.artwork_url || (t.user && t.user.avatar_url)
  });
}

async function scPeloOembed(endereco) {
  const { dados } = await pedirJson('https://soundcloud.com/oembed?format=json&url=' + encodeURIComponent(endereco));
  if (!dados || !dados.title) return null;
  const autor = dados.author_name || '';
  const titulo = autor && dados.title.endsWith(' by ' + autor) ? dados.title.slice(0, -(autor.length + 4)) : dados.title;
  return limparFaixa({ fonte: 'sc', url: endereco, titulo, canal: autor, capa: dados.thumbnail_url });
}

async function linkSoundcloud(u) {
  const r = await pedir(u.href);
  const final = new URL(r.url);
  let som = null, lista = null;
  try {
    const dados = JSON.parse(/window\.__sc_hydration\s*=\s*(\[[\s\S]*?\]);<\/script>/.exec(r.corpo)[1]);
    som = (dados.find(x => x.hydratable === 'sound') || {}).data;
    lista = (dados.find(x => x.hydratable === 'playlist') || {}).data;
  } catch { /* mudou o formato: cai no oEmbed */ }

  if (lista && Array.isArray(lista.tracks) && lista.tracks.length) {
    // So as primeiras faixas vem completas; das outras vem o numero.
    const faixas = lista.tracks.slice(0, MAX_LISTA);
    const prontas = new Array(faixas.length);
    let vez = 0;
    await Promise.all(Array.from({ length: 10 }, async () => {
      while (vez < faixas.length) {
        const i = vez++, t = faixas[i];
        prontas[i] = t.title ? faixaSc(t) : await scPeloOembed('https://api.soundcloud.com/tracks/' + t.id).catch(() => null);
      }
    }));
    const l = await daLista(prontas, lista.title);
    if (l) return l;
  }
  let faixa = som ? faixaSc(som) : null;
  if (!faixa && final.pathname.split('/').filter(Boolean).length >= 2) faixa = await scPeloOembed(final.origin + final.pathname);
  if (!faixa) throw new ErroLink('Esse link do SoundCloud não é de uma música ou playlist pública.');
  return { tocar: faixa.fonte === 'nome' ? await acharNoYoutube(faixa) : faixa, itens: [] };
}

// ============================================================
// Qualquer outro site
// ============================================================
const SOM_DIRETO = /^(audio\/(?!.*(mpegurl|scpls|midi))|video\/(mp4|webm|ogg)$|application\/ogg$)/;
const EXT_SOM = /\.(mp3|m4a|aac|ogg|oga|opus|wav|flac|weba|mp4|webm)$/i;

function eSom(r) {
  if (r.status < 200 || r.status >= 300) return false;
  return SOM_DIRETO.test(r.tipo)
    || (/octet-stream|binary/.test(r.tipo) && EXT_SOM.test(new URL(r.url).pathname));
}

function nomeDoArquivo(r) {
  const cd = String(r.cab['content-disposition'] || '');
  const m = /filename\*=(?:UTF-8'')?"?([^";]+)/i.exec(cd) || /filename="?([^";]+)/i.exec(cd);
  let nome = m ? m[1] : new URL(r.url).pathname.split('/').pop();
  try { nome = decodeURIComponent(nome); } catch { /* fica como veio */ }
  return nome.replace(EXT_SOM, '').replace(/[_+]+/g, ' ').trim();
}

async function faixaArquivo(r, titulo, capa) {
  let url = r.url;
  if (url.startsWith('http:')) {
    // O site e https, e o navegador bloqueia som vindo de http.
    const seguro = await pedir(url.replace(/^http:/, 'https:')).catch(() => null);
    if (!seguro || !eSom(seguro)) throw new ErroLink('Esse som está num site sem https, e o navegador bloqueia.');
    url = seguro.url;
  }
  if (/same-(origin|site)/.test(r.cab['cross-origin-resource-policy'] || '')) return null;
  const radio = r.cab['icy-name'] || r.cab['icy-br'];
  return limparFaixa({
    fonte: 'arquivo', url, capa, aoVivo: !!radio,
    titulo: titulo || (r.cab['icy-name'] && Buffer.from(r.cab['icy-name'], 'latin1').toString('utf8')) || nomeDoArquivo(r) || 'Som do link',
    canal: new URL(url).hostname.replace(/^www\./, '')
  });
}

function atributo(tag, nome) {
  const m = new RegExp('\\s' + nome + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', 'i').exec(tag);
  return m ? decodificarHtml(m[1] !== undefined ? m[1] : m[2]).trim() : '';
}

function lerMetas(html) {
  const o = {};
  for (const m of html.matchAll(/<meta\b[^<>]{0,3000}>/gi)) {
    const k = (atributo(m[0], 'property') || atributo(m[0], 'name')).toLowerCase();
    if (k && !o[k]) o[k] = atributo(m[0], 'content');
  }
  o.titulo = decodificarHtml((/<title[^<>]{0,200}>([^<]{0,500})/i.exec(html) || [])[1] || '').trim();
  return o;
}

const PAGINA_INUTIL = /^(client challenge|just a moment|attention required|access denied|forbidden|not found|404|403|error|erro|login|log in|entrar|sign in|home|x|spotify)\b/;

function tituloDaPagina(meta, u) {
  const site = meta['og:site_name'] || '';
  const casa = u.hostname.replace(/^(www|m|music|open)\./, '').split('.')[0];
  for (const bruto of [meta['og:title'], meta['twitter:title'], meta.titulo]) {
    let t = String(bruto || '').replace(/\s+/g, ' ').trim();
    // "Musica - Nome do Site": o nome do site so atrapalha a busca.
    const corte = /^(.*\S)\s*[-–—|·•]\s*([^-–—|·•]+)$/.exec(t);
    if (corte && [simples(site), simples(casa)].includes(simples(corte[2]))) t = corte[1];
    const s = simples(t);
    if (s.length < 3 || s === simples(site) || s === simples(casa) || PAGINA_INUTIL.test(s)) continue;
    return t;
  }
  return '';
}

async function daPagina(r) {
  const u = new URL(r.url);
  if (eSom(r)) {
    const f = await faixaArquivo(r);
    if (f) return { tocar: f, itens: [] };
  }
  // So o comeco, e com limite em cada expressao: uma pagina feita de proposito
  // para dar trabalho seguraria o servidor inteiro, com video e chat juntos.
  const html = /html|^$/.test(r.tipo) ? r.corpo.slice(0, 800_000) : '';
  const meta = lerMetas(html);
  if (r.status === 404 || r.status === 410) throw new ErroLink('Esse link não existe mais (o site respondeu que não achou). Confere se copiou inteiro.');
  const titulo = r.status < 400 ? tituloDaPagina(meta, u) : '';

  // A propria pagina tem um som? (MyInstants, podcasts, sites de audio...)
  const candidatos = [meta['og:audio:secure_url'], meta['og:audio:url'], meta['og:audio'], meta['twitter:player:stream'],
    ...['og:video:secure_url', 'og:video:url', 'og:video'].map(k => meta[k]).filter(v => EXT_SOM.test(String(v || '').split('?')[0])),
    ...[...html.matchAll(/<(?:audio|source)\b[^<>]{0,2000}>/gi)].map(m => atributo(m[0], 'src')),
    ...[...html.matchAll(/["'(]([^"'()\s<>]{1,1000}\.(?:mp3|m4a|ogg|opus))(?=["')?])/gi)].map(m => m[1])
  ].filter(Boolean).map(c => { try { return new URL(c, u).href; } catch { return ''; } }).filter(c => /^https?:/.test(c));
  for (const c of [...new Set(candidatos)].slice(0, 3)) {
    try {
      const som = await pedir(c, { prazo: 5000 });
      const f = eSom(som) && await faixaArquivo(som, titulo, meta['og:image']);
      if (f) return { tocar: f, itens: [] };
    } catch { /* tenta o proximo */ }
  }

  let nome = titulo;
  // O Bandcamp barra robos, mas o endereco ja diz artista e musica.
  const bc = /^([\w-]+)\.bandcamp\.com$/.exec(u.hostname), faixaBc = /^\/(?:track|album)\/([\w-]+)/.exec(u.pathname);
  if (!nome && bc && faixaBc) nome = (bc[1] + ' ' + faixaBc[1]).replace(/-/g, ' ');
  if (!nome) throw new ErroLink('Não consegui descobrir a música desse link. Escreve o nome dela aqui que eu procuro.');
  const itens = await procurar(nome);
  return {
    aviso: itens.length ? 'Esse site não deixa tocar direto. Procurei no YouTube por "' + nome.slice(0, 80) + '":'
      : 'Esse site não deixa tocar direto, e não achei "' + nome.slice(0, 80) + '" no YouTube.',
    itens
  };
}

// ============================================================
// Entrada
// ============================================================
function quemCuida(u) {
  const h = u.hostname.replace(/^(www|m)\./, '');
  if (/^((music|gaming)\.)?youtube\.com$|^youtu\.be$|^youtube-nocookie\.com$/.test(h)) return linkYoutube;
  if (/^(open|play)\.spotify\.com$/.test(h)) return linkSpotify;
  if (h === 'deezer.com') return linkDeezer;
  if (/^(geo\.)?music\.apple\.com$|^itunes\.apple\.com$/.test(h)) return linkApple;
  if (h === 'soundcloud.com' || h === 'on.soundcloud.com') return linkSoundcloud;
  return null;
}

// O link pode vir sozinho, sem "https://", ou no meio do texto que o celular
// monta ao compartilhar ("Ouve essa musica: https://...").
function acharLink(texto) {
  const t = String(texto || '').trim();
  const sp = /^spotify:(track|album|playlist|episode|show|artist):(\w+)$/.exec(t);
  if (sp) return 'https://open.spotify.com/' + sp[1] + '/' + sp[2];
  const m = /https?:\/\/[^\s<>"]+/i.exec(t);
  let link = m ? (m[0] === t ? t : m[0].replace(/[),.;!?'\]]+$/, '')) : '';
  if (!link && /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}\/\S*$/i.test(t)) link = 'https://' + t;
  try { return link ? new URL(link).href : ''; } catch { return ''; }
}

// Devolve { tocar, itens, lista, aviso }:
//   tocar  a faixa do link, para tocar (ou por na fila) direto
//   itens  outras faixas para escolher
//   lista  nome da playlist ou album, quando os itens vieram de um
async function resolver(link) {
  const u = new URL(link);
  const cuida = quemCuida(u);
  if (cuida) return cuida(u);
  const r = await pedir(link);
  // Link encurtado (spotify.link, link.deezer.com...): vale onde ele chegou.
  const final = new URL(r.url);
  const agora = quemCuida(final);
  return agora ? agora(final) : daPagina(r);
}

module.exports = { ErroLink, usarChave, acharLink, resolver, procurar, acharNoYoutube, limparFaixa, decodificarHtml, ipPublico, pedir };
