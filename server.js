const express = require('express');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const { ExpressPeerServer } = require('peer');
const { WebSocketServer } = require('ws');
const { default: DottedMap } = require('dotted-map');
const compression = require('compression');
const links = require('./links');

// ============================================================
// Caixa-preta
//
// Sem isto, um erro nao tratado mata o processo em silencio e o plano
// gratuito do Render nao guarda historico — a queda fica sem explicacao.
// Aqui registramos o motivo antes de morrer e mantemos os ultimos eventos
// para consulta em /api/diagnostico.
// ============================================================
const INICIO = Date.now();
const eventos = [];   // ultimos acontecimentos relevantes

function registrar(tipo, detalhe) {
  const e = { quando: new Date().toISOString(), tipo, detalhe: String(detalhe).slice(0, 800) };
  eventos.push(e);
  if (eventos.length > 60) eventos.shift();
  console.log('[' + tipo + '] ' + e.detalhe);
  return e;
}

function anotarQueda(tipo, err) {
  const texto = (err && err.stack) ? err.stack : String(err);
  registrar(tipo, texto);
  // Tenta deixar registrado em disco tambem. No Render o disco some quando
  // o container e recriado, mas sobrevive a um simples reinicio do processo.
  try {
    fs.appendFileSync(path.join(__dirname, 'quedas.log'),
      new Date().toISOString() + ' [' + tipo + '] ' + texto + '\n\n');
  } catch {}
}

process.on('uncaughtException', (err) => {
  anotarQueda('ERRO FATAL', err);
  // Sai de proposito: com o estado possivelmente corrompido, e mais seguro
  // deixar o Render subir uma instancia limpa do que seguir quebrado.
  setTimeout(() => process.exit(1), 300);
});

process.on('unhandledRejection', (motivo) => {
  anotarQueda('PROMESSA REJEITADA', motivo);
});

process.on('SIGTERM', () => {
  registrar('DESLIGANDO', 'SIGTERM — o Render pediu para encerrar (hibernacao, deploy novo ou manutencao)');
  process.exit(0);
});

const app = express();
// Sem isto o index.html (~130 KB), os scripts e o SVG do mapa — buscado de
// novo a cada entrada/saida da sala — iam sem compressao. Texto assim encolhe
// para um quarto ou menos, o que pesa muito no 4G.
app.use(compression());
app.use(express.json({ limit: '4kb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.get('/api/signaling', (req, res) => res.json({ selfHosted: true }));

// ============================================================
// Senha de entrada
//
// A verificacao e feita AQUI, no servidor. Senha conferida so no navegador
// nao protege nada: qualquer um abre o console e passa por cima.
//
// A senha vem da variavel de ambiente ROOM_PASSWORD (no servidor hospedado)
// ou do arquivo senha.txt (na sua maquina). Nenhum dos dois vai pro Git.
// ============================================================
function lerSenha() {
  if (process.env.ROOM_PASSWORD) return process.env.ROOM_PASSWORD.trim();
  try { return fs.readFileSync(path.join(__dirname, 'senha.txt'), 'utf8').trim() || null; }
  catch { return null; }
}
const SENHA = lerSenha();

// A chave da API do YouTube fica AQUI, no servidor. Se ela fosse pro navegador,
// qualquer um abriria o console, levaria a chave embora e torraria a cota
// diaria da sala. Vem de YOUTUBE_API_KEY (servidor hospedado) ou de
// youtube.txt (sua maquina) — nenhum dos dois vai pro Git.
function lerChaveYoutube() {
  if (process.env.YOUTUBE_API_KEY) return process.env.YOUTUBE_API_KEY.trim();
  try { return fs.readFileSync(path.join(__dirname, 'youtube.txt'), 'utf8').trim() || null; }
  catch { return null; }
}
links.usarChave(lerChaveYoutube());

// A chave do token deriva da propria senha, entao reiniciar o servidor nao
// desloga ninguem — e trocar a senha invalida todos os acessos de uma vez.
const chaveToken = () => crypto.createHash('sha256').update(SENHA || 'aberto').digest();

function criarToken(dias = 14) {
  const exp = Date.now() + dias * 86400000;
  const sig = crypto.createHmac('sha256', chaveToken()).update(String(exp)).digest('base64url');
  return exp + '.' + sig;
}

function comparaSeguro(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function tokenValido(t) {
  if (!SENHA) return true;                  // sem senha configurada: site aberto
  if (typeof t !== 'string' || !t.includes('.')) return false;
  const [exp, sig] = t.split('.');
  if (!/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  return comparaSeguro(sig, crypto.createHmac('sha256', chaveToken()).update(exp).digest('base64url'));
}

// Freio contra tentativa de adivinhar a senha na forca bruta.
const tentativas = new Map();
function podeTentar(ip) {
  const agora = Date.now();
    const t = tentativas.get(ip) || { n: 0, ate: 0 };
  if (t.ate > agora) return false;
  if (agora - (t.ultima || 0) > 10 * 60000) t.n = 0;   // esfria após 10 min
  t.ultima = agora;
  t.n++;
  if (t.n > 8) { t.ate = agora + 5 * 60000; t.n = 0; } // 8 erros = 5 min travado
  tentativas.set(ip, t);
  return t.ate <= agora;
}

app.get('/api/precisa-senha', (req, res) => res.json({ precisa: !!SENHA }));

// Raio-x do servidor: ha quanto tempo esta de pe, quanta memoria usa e o
// que aconteceu de errado. Protegido pela senha.
app.get('/api/diagnostico', (req, res) => {
  if (!tokenValido(req.query.t)) return res.status(401).json({ erro: 'sem autorizacao' });
  const mem = process.memoryUsage();
  const salas = [];
  rooms.forEach((room, codigo) => salas.push({ sala: codigo, pessoas: room.size }));
  let quedasAnteriores = null;
  try {
    quedasAnteriores = fs.readFileSync(path.join(__dirname, 'quedas.log'), 'utf8').slice(-4000);
  } catch {}
  res.json({
    dePeHa: Math.round((Date.now() - INICIO) / 1000) + 's',
    dePeHaMinutos: Math.round((Date.now() - INICIO) / 60000),
    memoriaMB: {
      usada: Math.round(mem.heapUsed / 1048576),
      total: Math.round(mem.rss / 1048576),
      limiteDoPlanoGratis: 512
    },
    salas,
    conexoesAbertas: roomWss.clients.size,
    eventos,
    quedasAnteriores
  });
});

// Versao que aparece no canto da tela: o numero vem do package.json e o codigo
// e o do commit que esta rodando. O Render informa o commit sozinho
// (RENDER_GIT_COMMIT); no PC ele vem do git. Serve para conferir se um deploy
// ja entrou no ar.
const VERSAO = (() => {
  let commit = process.env.RENDER_GIT_COMMIT || '';
  if (!commit) {
    try {
      commit = require('child_process')
        .execFileSync('git', ['rev-parse', 'HEAD'], { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 })
        .toString().trim();
    } catch { /* sem git: mostra so o numero */ }
  }
  return { versao: require('./package.json').version, commit: commit.slice(0, 7) };
})();
app.get('/api/versao', (req, res) => res.json(VERSAO));

// Contagem publica de "quanta gente esta online agora" (todas as salas
// somadas) — so o numero, sem nome de sala nem quem esta nela. Usado na
// tela de entrada, antes de logar.
app.get('/api/stats', (req, res) => {
  let online = 0;
  rooms.forEach(room => { online += room.size; });
  res.json({ online });
});

app.post('/api/entrar', (req, res) => {
  if (!SENHA) return res.json({ ok: true, token: criarToken() });
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?';
  if (!podeTentar(String(ip))) {
    return res.status(429).json({ ok: false, motivo: 'muitas tentativas' });
  }
  const enviada = String((req.body || {}).senha || '');
  if (!comparaSeguro(enviada, SENHA)) return res.status(401).json({ ok: false });
  tentativas.delete(String(ip));
  res.json({ ok: true, token: criarToken() });
});

// ============================================================
// Servidores de conexao (STUN/TURN)
//
// STUN so descobre seu IP publico. Quando os dois lados estao atras de NAT
// restritivo (4G, rede corporativa, CGNAT), a conexao direta nao fecha e e
// preciso um TURN, que retransmite o video. Sem TURN funcionando, essas
// pessoas ficam com a tela preta enquanto as outras assistem normalmente.
//
// O TURN aqui usa credencial assinada com validade (padrao REST do coturn):
// o usuario e "<expira_em>:<nome>" e a senha e o HMAC-SHA1 disso.
// ============================================================
// A configuracao do TURN fica em turn.json (veja turn.example.json).
// Sem esse arquivo o app funciona so com STUN: a maioria conecta, mas quem
// estiver em rede restritiva fica sem imagem.
const STUN_ONLY = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' }
];

function loadTurnConfig() {
  // Em servidor hospedado (Render etc) a configuracao vem por variaveis de
  // ambiente: o turn.json tem senha e NAO pode ir pro GitHub.
  if (process.env.TURN_HOST) {
    return {
      host: process.env.TURN_HOST,
      username: process.env.TURN_USERNAME,
      credential: process.env.TURN_CREDENTIAL,
      secret: process.env.TURN_SECRET,
      ports: (process.env.TURN_PORTS || '3478').split(',').map(Number)
    };
  }
  if (process.env.METERED_API_KEY) {
    return { meteredApiKey: process.env.METERED_API_KEY, meteredApp: process.env.METERED_APP };
  }
  // Rodando no seu PC: le o arquivo local.
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, 'turn.json'), 'utf8'));
  } catch { return null; }
}

// Credencial assinada com validade (padrao REST do coturn):
// usuario = "<expira_em>:<nome>", senha = HMAC-SHA1 do usuario.
function hmacCredentials(secret, ttlSeconds = 6 * 3600) {
  const username = `${Math.floor(Date.now() / 1000) + ttlSeconds}:bottela`;
  const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
  return { username, credential };
}

async function buildIceServers() {
  const cfg = loadTurnConfig();
  if (!cfg) return { iceServers: STUN_ONLY, turn: false, motivo: 'turn.json não encontrado' };

  // Modo 1: chave da API do metered.ca — ela devolve a lista pronta.
  if (cfg.meteredApiKey && cfg.meteredApp) {
    const url = `https://${cfg.meteredApp}.metered.live/api/v1/turn/credentials?apiKey=${cfg.meteredApiKey}`;
    const r = await fetch(url);
    if (!r.ok) throw new Error('metered.ca respondeu ' + r.status);
    return { iceServers: await r.json(), turn: true, modo: 'metered' };
  }

  // Modo 2: servidor proprio com segredo compartilhado.
  if (cfg.host && cfg.secret) {
    const { username, credential } = hmacCredentials(cfg.secret);
    const p = cfg.ports || [3478];
    const urls = [];
    p.forEach(port => {
      urls.push({ urls: `turn:${cfg.host}:${port}`, username, credential });
      urls.push({ urls: `turn:${cfg.host}:${port}?transport=tcp`, username, credential });
    });
    return { iceServers: [...STUN_ONLY, ...urls], turn: true, modo: 'hmac' };
  }

  // Modo 3: usuario e senha fixos.
  if (cfg.host && cfg.username && cfg.credential) {
    const p = cfg.ports || [3478];
    const urls = [];
    p.forEach(port => {
      urls.push({ urls: `turn:${cfg.host}:${port}`, username: cfg.username, credential: cfg.credential });
      urls.push({ urls: `turn:${cfg.host}:${port}?transport=tcp`, username: cfg.username, credential: cfg.credential });
    });
    return { iceServers: [...STUN_ONLY, ...urls], turn: true, modo: 'estatico' };
  }

  return { iceServers: STUN_ONLY, turn: false, motivo: 'turn.json incompleto' };
}

app.get('/api/ice', async (req, res) => {
  // Sem isto, as credenciais do TURN ficariam publicas para qualquer um.
  if (!tokenValido(req.query.t)) return res.status(401).json({ erro: 'sem autorizacao' });
  try {
    res.json(await buildIceServers());
  } catch (err) {
    console.error('TURN falhou:', err.message);
    res.json({ iceServers: STUN_ONLY, turn: false, motivo: err.message });
  }
});

// ============================================================
// Busca de musica, por nome ou por link (o trabalho de verdade e do links.js)
//
// O navegador nunca fala com o YouTube direto: pede pra ca, e nos
// perguntamos por ele. E o mesmo motivo do /api/ice — segredo do servidor
// nao pode vazar pro cliente.
// ============================================================
app.get('/api/buscar-musica', async (req, res) => {
  if (!tokenValido(req.query.t)) return res.status(401).json({ erro: 'sem autorizacao' });
  const q = String(req.query.q || '').trim().slice(0, 2000);
  if (!q) return res.json({ itens: [] });
  try {
    const link = links.acharLink(q);
    res.json(link ? await links.resolver(link) : { itens: await links.procurar(q) });
  } catch (err) {
    const { status, texto } = erroDeMusica(err);
    res.status(status).json({ erro: texto, semChave: !!err.semChave });
  }
});

function erroDeMusica(err) {
  if (err instanceof links.ErroLink) return { status: 422, texto: err.message };
  if (err.semChave) return { status: 503, texto: 'A busca precisa de uma chave da API do YouTube.' };
  console.error('busca de musica falhou:', err.message);
  if (err.cota) {
    return { status: 429, texto: 'As buscas do YouTube de hoje acabaram (o limite é por dia). '
      + 'Link do YouTube, do SoundCloud e de arquivo de som continua funcionando.' };
  }
  return { status: 502, texto: 'O YouTube não respondeu. Tenta de novo daqui a pouco.' };
}

const server = http.createServer(app);

// ATENCAO: temos DOIS WebSockets no mesmo servidor HTTP — o do PeerJS
// (sinalizacao de video) e o nosso (salas). Se os dois se anexarem sozinhos,
// a lib `ws` derruba com 400 toda conexao que nao for do caminho dela, e um
// mata o outro. Por isso ambos sao criados como `noServer` e nos mesmos
// roteamos os upgrades por caminho, mais abaixo.
// Limite de tamanho por mensagem. Sem isto a lib `ws` aceita ate 100 MB por
// mensagem — antes mesmo de pedir a senha — e duas ou tres dessas estouram os
// 512 MB do plano gratis. As mensagens de verdade das salas tem poucos KB.
const LIMITE_SALAS = 64 * 1024;
const LIMITE_PEERJS = 256 * 1024;   // ofertas do WebRTC (SDP) tem uns 10 KB
const roomWss = new WebSocketServer({ noServer: true, maxPayload: LIMITE_SALAS });
let peerWss = null;
let peerWsPath = '/peerjs/peerjs';

// Sinalizacao de midia (WebRTC) — propria, pra nao depender do servidor
// publico do PeerJS, que vive sobrecarregado.
const peerServer = ExpressPeerServer(server, {
  path: '/',
  createWebSocketServer: (opts) => {
    peerWsPath = opts.path;
    peerWss = new WebSocketServer({ noServer: true, maxPayload: LIMITE_PEERJS });
    return peerWss;
  }
});
app.use('/peerjs', peerServer);

// A lib do PeerJS transforma em evento 'error' qualquer problema numa conexao,
// inclusive uma mensagem que nao e JSON — que qualquer um consegue mandar, sem
// senha. Sem ouvinte para esse evento, o Node derruba o processo inteiro. Era
// a causa mais provavel das quedas do site.
peerServer.on('error', (err) => registrar('ERRO NO PEERJS', err && err.message));

server.on('upgrade', (req, socket, head) => {
  // Um endereco malformado (como "//[") faz o new URL lancar excecao, e uma
  // excecao aqui derrubava o servidor inteiro.
  let pathname;
  try { pathname = new URL(req.url, 'http://localhost').pathname; }
  catch { socket.destroy(); return; }

  if (pathname === '/ws') {
    roomWss.handleUpgrade(req, socket, head, (ws) => roomWss.emit('connection', ws, req));
  } else if (peerWss && pathname.startsWith('/peerjs')) {
    peerWss.handleUpgrade(req, socket, head, (ws) => peerWss.emit('connection', ws, req));
  } else {
    socket.destroy();
  }
});

// ============================================================
// Registro de salas
// O servidor so guarda QUEM esta em cada sala e QUEM esta transmitindo.
// O video nunca passa por aqui — vai direto de um usuario pro outro.
// ============================================================
const rooms = new Map(); // codigo -> Map(peerId -> { name, broadcasting, loc, ws })

// O que esta tocando em cada sala. So o PONTEIRO da musica mora aqui
// (qual faixa, em que segundo, desde quando) — o audio nunca passa pelo
// servidor, cada navegador toca por conta propria.
// Parar a musica NAO apaga a entrada: ela fica com video nulo, como lapide.
// Sem isso, quem estava desconectado na hora e voltasse ainda com a faixa
// antiga reensinaria a sala e a musica "ressuscitaria".
const musicas = new Map(); // codigo -> { video, tocando, posicao, em, porQuem, acabou }

// A fila de musicas de cada sala, no estilo dos bots de musica do Discord:
// quem escolhe uma faixa com outra ja tocando entra no fim da fila, e quando
// a faixa atual acaba o servidor puxa a proxima. A fila mora AQUI, e nao em
// cada navegador, porque so um lugar pode decidir a ordem e a hora de avancar:
// quando a musica acaba, todos os navegadores avisam quase ao mesmo tempo.
const filas = new Map(); // codigo -> [{ uid, porQuem, ...faixa }] (faixa: ver limparFaixa no links.js)
const LIMITE_FILA = 50;
let proximoUid = 1;

function mandarFila(room, code) {
  broadcast(room, { type: 'queue', itens: filas.get(code) || [] });
}

// Botao fujao: brincadeira em que os botoes do site fogem do mouse de uma
// pessoa. E secreta: o comando nao vira mensagem de chat, so quem ligou recebe
// confirmacao e o alvo nao fica sabendo quem foi. O alvo e guardado pelo NOME,
// entao recarregar a pagina nao livra ninguem; desliga pelo mesmo comando ou
// sozinho quando quem ligou sai da sala.
const fujoes = new Map(); // codigo -> Map(nome normalizado -> { nome, por: peerId de quem ligou })

// Dado d20: quem sorteia e o servidor, para ninguem forjar o numero pelo
// console do navegador. A espera vale para a SALA TODA: depois de uma rolagem
// ninguem rola de novo ate passar a animacao (~0,7s) mais os 3s de espera
// depois do resultado (com uma folga pequena).
const DADO_INTERVALO_MS = 3500;
const dadoUltimo = new Map(); // codigo da sala -> quando saiu a ultima rolagem
function nomeChave(n) {
  return String(n || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
}
function avisarFujao(room, chave, ligado) {
  room.forEach(m => { if (nomeChave(m.name) === chave) sendTo(m.ws, { type: 'fujao', ligado }); });
}

// A posicao guardada vale para o instante 'em'. Antes de mandar, adiantamos
// ate AGORA no relogio do servidor: assim o cliente nunca faz conta com o
// horario do servidor, que pode estar segundos adiantado ou atrasado em
// relacao ao dele.
function musicaAgora(m) {
  const passou = m.tocando ? (Date.now() - m.em) / 1000 : 0;
  return {
    type: 'music', video: m.video, tocando: m.tocando, posicao: m.posicao + passou,
    porQuem: m.porQuem, acabou: !!m.acabou
  };
}

// ============================================================
// Trocar a faixa da sala
//
// Faixa de playlist do Spotify, Deezer ou Apple chega so com o nome: o video
// do YouTube e procurado quando chega a vez dela, e nao ao entrar na fila.
// Cada busca sai da cota do dia, e muita musica da fila nunca chega a tocar.
// ============================================================
function tocarNaSala(code, video, porQuem, { posicao = 0, menos = null } = {}) {
  const room = rooms.get(code);
  if (!room) return;
  const estado = { video, tocando: true, posicao, em: Date.now(), porQuem };
  musicas.set(code, estado);
  // Quem pediu ja esta tocando; so precisa da resposta se for faixa so de nome.
  broadcast(room, musicaAgora(estado), video.fonte === 'nome' ? null : menos);
  if (video.fonte === 'nome') return procurarFaixa(code, estado);
  // Ja deixa achada a proxima, para nao ter silencio entre uma e outra.
  const proxima = (filas.get(code) || [])[0];
  if (proxima && proxima.fonte === 'nome') links.acharNoYoutube(proxima).catch(() => {});
}

async function procurarFaixa(code, estado) {
  const { video } = estado;
  let achada = null, erro = null;
  try { achada = await links.acharNoYoutube(video); } catch (err) { erro = err; }
  // Pularam, pararam ou a sala esvaziou enquanto procurava.
  const room = rooms.get(code);
  if (!room || musicas.get(code) !== estado) return;
  if (achada) return tocarNaSala(code, achada, estado.porQuem);
  broadcast(room, { type: 'music-aviso', texto: erroDeMusica(erro).texto });
  if (erro instanceof links.ErroLink) return avancarFila(code, { fim: true });
  // Sem cota (ou com o YouTube fora do ar) a proxima falharia igual, e a fila
  // inteira ia embora em segundos. Para aqui e deixa a fila como esta.
  const parado = { video: null, tocando: false, posicao: 0, em: Date.now(), porQuem: estado.porQuem };
  musicas.set(code, parado);
  broadcast(room, musicaAgora(parado));
}

// Passa para a proxima da fila. 'fim': a faixa acabou sozinha (ou nao toca);
// sem isso, foi alguem que apertou "Pular".
function avancarFila(code, { fim = false, porQuem = '' } = {}) {
  const room = rooms.get(code);
  const atual = musicas.get(code);
  const fila = filas.get(code) || [];
  const proxima = fila.shift();
  if (proxima) {
    const { uid, porQuem: dono, ...video } = proxima;
    tocarNaSala(code, video, dono);
    mandarFila(room, code);
    return;
  }
  if (!atual || !atual.video) return;
  let estado;
  if (fim) {
    // Acabou e nao ha proxima: a faixa fica la, parada e marcada como
    // terminada, para o proximo pedido tocar na hora em vez de ir pra fila.
    if (atual.acabou) return;
    estado = { ...atual, tocando: false, posicao: musicaAgora(atual).posicao, em: Date.now(), acabou: true };
  } else {
    // Pular sem nada na fila e o mesmo que parar a musica.
    estado = { video: null, tocando: false, posicao: 0, em: Date.now(), porQuem };
  }
  musicas.set(code, estado);
  broadcast(room, musicaAgora(estado));
}

function listMembers(room) {
  return [...room.entries()].map(([peerId, m]) => ({
    peerId, name: m.name, broadcasting: m.broadcasting, camOn: m.camOn, loc: m.loc || null
  }));
}

function sendTo(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function broadcast(room, obj, exceptId) {
  room.forEach((m, id) => { if (id !== exceptId) sendTo(m.ws, obj); });
}

// So aceita lat/lng validos — o resto (cidade) e so um rotulo, sem risco.
function normalizarLoc(loc) {
  if (!loc || typeof loc.lat !== 'number' || typeof loc.lon !== 'number') return null;
  if (!isFinite(loc.lat) || !isFinite(loc.lon)) return null;
  if (loc.lat < -90 || loc.lat > 90 || loc.lon < -180 || loc.lon > 180) return null;
  return { lat: loc.lat, lon: loc.lon, city: String(loc.city || '').slice(0, 60) };
}

// ============================================================
// Mapa-mundi pontilhado (fundo decorativo) com um ponto colorido pra cada
// pessoa da sala que tem localizacao (por IP, aproximada — ninguem manda
// GPS). O grid de pontos do mundo e cacheado pela propria lib, entao gerar
// de novo a cada pedido custa quase nada depois da primeira vez.
// ============================================================
const CORES_PIN = ['#57d98a', '#f0b232', '#f4767a', '#8b95ff', '#6bf0c2', '#ff9ecb', '#7ad1ff', '#e3b341'];
function corDoPeer(peerId) {
  let h = 0;
  for (let i = 0; i < peerId.length; i++) h = (h * 31 + peerId.charCodeAt(i)) >>> 0;
  return CORES_PIN[h % CORES_PIN.length];
}

function gerarMapaSVG(membros) {
  const mapa = new DottedMap({ height: 42, grid: 'diagonal' });
  membros.forEach(([peerId, m]) => {
    if (!m.loc) return;
    mapa.addPin({ lat: m.loc.lat, lng: m.loc.lon, svgOptions: { color: corDoPeer(peerId), radius: 0.75 } });
  });
  return mapa.getSVG({ radius: 0.24, color: '#39415c', shape: 'circle', backgroundColor: 'transparent' });
}

app.get('/api/mapa/:sala', (req, res) => {
  if (!tokenValido(req.query.t)) return res.status(401).end();
  const codigo = String(req.params.sala || '').toUpperCase().trim();
  const room = rooms.get(codigo);
  res.type('image/svg+xml').send(gerarMapaSVG(room ? [...room.entries()] : []));
});

roomWss.on('error', (err) => registrar('ERRO NO WEBSOCKET', err && err.message));

roomWss.on('connection', (ws) => {
  let myRoom = null;
  let myId = null;
  let errosDoCliente = 0;
  // Um socket que da erro sem tratamento derruba o processo inteiro.
  ws.on('error', (err) => registrar('ERRO DE CONEXAO', err && err.message));
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    // Keepalive da conexao: o cliente manda ping a cada 20s e nos respondemos.
    // Sem trafego, tuneis como o ngrok derrubam a conexao por ociosidade —
    // era uma das causas de "a conexao com o servidor caiu".
    if (msg.type === 'ping') { sendTo(ws, { type: 'pong' }); return; }

    // Erro que aconteceu no navegador de alguem (ex.: a transmissao nao
    // comecou). Vai para o registro do diagnostico. Limite por conexao para
    // ninguem encher o registro.
    if (msg.type === 'erro-cliente') {
      if (errosDoCliente++ >= 15) return;
      const quem = (myRoom && rooms.get(myRoom)?.get(myId)?.name) || '?';
      registrar('ERRO NO SITE', [quem, msg.onde, msg.erro, msg.nav].map(v => String(v || '').slice(0, 300)).join(' | '));
      return;
    }

    if (msg.type === 'chat' && myRoom) {
      const room = rooms.get(myRoom);
      const text = String(msg.text || '').trim().slice(0, 500);
      if (room && text) {
        broadcast(room, { type: 'chat', peerId: myId, name: room.get(myId)?.name || 'Anônimo', text });
      }
      return;
    }

    if (msg.type === 'dado' && myRoom) {
      const room = rooms.get(myRoom);
      const eu = room && room.get(myId);
      if (!eu) return;
      const agora = Date.now();
      const resta = (dadoUltimo.get(myRoom) || 0) + DADO_INTERVALO_MS - agora;
      // Cedo demais: avisa so quem tentou, para o botao dele esperar tambem.
      if (resta > 0) { sendTo(ws, { type: 'dado-espera', resta }); return; }
      dadoUltimo.set(myRoom, agora);
      broadcast(room, { type: 'dado', peerId: myId, name: eu.name || 'Anônimo', valor: crypto.randomInt(1, 21) });
      return;
    }

    // Jukebox da sala. Guardamos a posicao E o instante em que ela foi medida:
    // e essa dupla que deixa quem chega depois entrar no mesmo segundo da
    // musica em vez de comecar do zero.
    if (msg.type === 'music' && myRoom) {
      const room = rooms.get(myRoom);
      const eu = room && room.get(myId);
      if (!eu) return;
      const video = links.limparFaixa(msg.video);
      if (msg.video && !video) return;
      // Aviso atrasado sobre uma faixa que ja nao e a atual (uma aba antiga
      // dizendo que a musica ANTERIOR acabou, depois de a fila ja ter andado).
      // Obedecer faria a sala voltar para a faixa velha, parada.
      const antes = musicas.get(myRoom);
      if (video && !msg.tocando && antes && antes.video && antes.video.id !== video.id) return;
      const posicao = Math.max(0, Number(msg.posicao) || 0);
      if (video && msg.tocando) return tocarNaSala(myRoom, video, eu.name, { posicao, menos: myId });
      const estado = { video, tocando: false, posicao, em: Date.now(), porQuem: eu.name };
      musicas.set(myRoom, estado);
      broadcast(room, musicaAgora(estado), myId);
      return;
    }

    // Pedir uma musica (ou varias, de um album): com a sala em silencio, ou com
    // a ultima faixa ja terminada, a primeira toca na hora; o resto entra no
    // fim da fila.
    if (msg.type === 'queue-add' && myRoom) {
      const room = rooms.get(myRoom);
      const eu = room && room.get(myId);
      if (!eu) return;
      const videos = (Array.isArray(msg.videos) ? msg.videos : [msg.video])
        .slice(0, LIMITE_FILA).map(links.limparFaixa).filter(Boolean);
      if (!videos.length) return;
      const atual = musicas.get(myRoom);
      const livre = !atual || !atual.video || atual.acabou;
      const primeira = livre ? videos.shift() : null;
      if (!filas.has(myRoom)) filas.set(myRoom, []);
      const fila = filas.get(myRoom);
      const entram = videos.slice(0, LIMITE_FILA - fila.length);
      entram.forEach(v => fila.push({ uid: proximoUid++, ...v, porQuem: eu.name }));
      if (primeira) tocarNaSala(myRoom, primeira, eu.name);
      if (videos.length) mandarFila(room, myRoom);
      if (entram.length < videos.length) sendTo(ws, { type: 'queue-full', limite: LIMITE_FILA });
      // Quem pediu pode ter comecado a tocar a faixa por conta propria, achando
      // que a sala estava em silencio: devolve o que esta tocando de verdade.
      if (msg.toquei && !livre) sendTo(ws, musicaAgora(atual));
      return;
    }

    if (msg.type === 'queue-remove' && myRoom) {
      const room = rooms.get(myRoom);
      const fila = filas.get(myRoom);
      if (!room || !room.get(myId) || !fila) return;
      const i = fila.findIndex(f => f.uid === Number(msg.uid));
      if (i < 0) return;
      fila.splice(i, 1);
      mandarFila(room, myRoom);
      return;
    }

    if (msg.type === 'queue-clear' && myRoom) {
      const room = rooms.get(myRoom);
      if (!room || !room.get(myId)) return;
      filas.set(myRoom, []);
      mandarFila(room, myRoom);
      return;
    }

    // Passar para a proxima da fila. Chega em dois casos: a faixa acabou
    // (fim: true, avisado pelo navegador de cada pessoa) ou alguem apertou
    // "Pular". 'de' e a faixa que o navegador acha que esta tocando: so vale
    // se ainda for a atual, senao cada aviso repetido pularia mais uma musica.
    if (msg.type === 'music-next' && myRoom) {
      const room = rooms.get(myRoom);
      const eu = room && room.get(myId);
      if (!eu) return;
      const atual = musicas.get(myRoom);
      const idAtual = atual && atual.video ? atual.video.id : '';
      if (String(msg.de || '') !== idAtual) return;
      if (!msg.fim && !idAtual && !(filas.get(myRoom) || []).length) return;
      avancarFila(myRoom, { fim: !!msg.fim, porQuem: eu.name });
      return;
    }

    // O som do link nao abriu no navegador de alguem. Pode ser so com a pessoa
    // (iPhone nao toca todo formato), entao so pula com mais da metade da sala.
    if (msg.type === 'music-erro' && myRoom) {
      const room = rooms.get(myRoom);
      const atual = musicas.get(myRoom);
      if (!room || !room.get(myId) || !atual || !atual.video || atual.acabou || String(msg.de) !== atual.video.id) return;
      atual.erros = (atual.erros || new Set()).add(myId);
      const falharam = [...atual.erros].filter(id => room.has(id)).length;
      if (falharam * 2 > room.size) avancarFila(myRoom, { fim: true });
      return;
    }

    if (msg.type === 'fujao' && myRoom) {
      const room = rooms.get(myRoom);
      if (!room || !room.get(myId)) return;
      if (!fujoes.has(myRoom)) fujoes.set(myRoom, new Map());
      const ativos = fujoes.get(myRoom);
      const membros = [...room.values()];
      let chave = nomeChave(String(msg.alvo || '').slice(0, 40).replace(/^@/, ''));
      if (!chave) {
        sendTo(ws, { type: 'fujao-info', ativos: [...ativos.values()].map(a => a.nome) });
        return;
      }
      // Nome incompleto ("red" para "Red 🔥") vale se so uma pessoa combinar.
      if (!ativos.has(chave) && !membros.some(m => nomeChave(m.name) === chave)) {
        const parecidos = new Set(membros.map(m => nomeChave(m.name)).filter(k => k.startsWith(chave)));
        if (parecidos.size === 1) chave = [...parecidos][0];
      }
      if (ativos.has(chave)) {
        const { nome } = ativos.get(chave);
        ativos.delete(chave);
        avisarFujao(room, chave, false);
        sendTo(ws, { type: 'fujao-ok', ligado: false, alvo: nome });
        return;
      }
      const alvo = membros.find(m => nomeChave(m.name) === chave);
      if (!alvo) {
        sendTo(ws, { type: 'fujao-ok', erro: true, alvo: String(msg.alvo || '').slice(0, 24), nomes: membros.map(m => m.name) });
        return;
      }
      ativos.set(chave, { nome: alvo.name, por: myId });
      avisarFujao(room, chave, true);
      sendTo(ws, { type: 'fujao-ok', ligado: true, alvo: alvo.name });
      return;
    }

    if (msg.type === 'join') {
      if (!tokenValido(msg.token)) {
        sendTo(ws, { type: 'auth-fail' });
        return ws.close();
      }
      // Pagina aberta desde antes de o site saber se atualizar sozinho: ela nao
      // manda o campo 'pagina' e nao entende aviso de versao nova. O 'auth-fail'
      // e a unica mensagem que a faz recarregar. Custo: pede a senha de novo,
      // uma unica vez. Das proximas, a propria pagina se atualiza.
      if (!msg.pagina) {
        sendTo(ws, { type: 'auth-fail' });
        return ws.close();
      }
      const code = String(msg.room || '').toUpperCase().trim();
      if (!code || !msg.peerId) return;

      if (!rooms.has(code)) rooms.set(code, new Map());
      const room = rooms.get(code);

      myRoom = code;
      myId = msg.peerId;
      const name = String(msg.name || 'Anônimo').slice(0, 24);
      // Numa RECONEXAO o cliente ja pode estar transmitindo/com camera:
      // ele informa o estado atual pra nao voltar "zerado" pros outros.
      const broadcasting = !!msg.broadcasting;
      const camOn = !!msg.camOn;
      const loc = normalizarLoc(msg.loc);

      // Manda a lista ANTES de me incluir: sao os que ja estavam la.
      // Se o WebSocket cair bem na hora em que alguem escolhe a faixa, o
      // servidor nunca fica sabendo dela e quem entrar depois nao ouve nada.
      // Por isso quem chega tocando reensina a sala — mas so quando o servidor
      // ainda nao tem faixa, senao quem entra em silencio apagaria a musica
      // que os outros ja estao ouvindo.
      // So vale quando o servidor nao sabe NADA da musica desta sala — o caso
      // tipico e o servidor ter reiniciado. Se ja houve qualquer mudanca aqui,
      // inclusive alguem parar a musica, o servidor e quem manda.
      const trazida = links.limparFaixa(msg.musica);
      if (trazida && !musicas.has(code)) {
        const semeada = {
          video: trazida,
          tocando: !!msg.musicaTocando,
          posicao: Math.max(0, Number(msg.musicaPos) || 0),
          em: Date.now(),
          porQuem: name,
          acabou: !!msg.musicaAcabou
        };
        musicas.set(code, semeada);
        // Quem ja estava na sala tambem precisa saber, senao so os proximos
        // a entrar ouviriam essa faixa.
        broadcast(room, musicaAgora(semeada));
        if (trazida.fonte === 'nome' && semeada.tocando) procurarFaixa(code, semeada);
      }
      // A mesma regra vale para a fila: se o servidor reiniciou e nao sabe
      // nada da fila desta sala, o primeiro que volta traz a que ele tinha.
      if (Array.isArray(msg.fila) && msg.fila.length && !filas.has(code)) {
        const trazidas = [];
        msg.fila.slice(0, LIMITE_FILA).forEach(item => {
          const v = links.limparFaixa(item);
          if (v) trazidas.push({ uid: proximoUid++, ...v, porQuem: String((item && item.porQuem) || name).slice(0, 24) });
        });
        filas.set(code, trazidas);
        mandarFila(room, code);
      }

      sendTo(ws, { type: 'join-ok', you: myId, room: code, members: listMembers(room), commit: VERSAO.commit });

      // Cai direto no ponto certo da musica que a sala ja estava ouvindo.
      const musica = musicas.get(code);
      if (musica && musica.video) sendTo(ws, musicaAgora(musica));
      // Sempre manda a fila, mesmo vazia: quem volta de uma queda pode estar
      // com uma lista antiga na tela.
      sendTo(ws, { type: 'queue', itens: filas.get(code) || [] });

      const existed = room.has(myId);
      room.set(myId, { name, broadcasting, camOn, loc, ws });
      const fj = fujoes.get(code);
      if (fj && fj.has(nomeChave(name))) sendTo(ws, { type: 'fujao', ligado: true });
      broadcast(room, {
        type: existed ? 'member-updated' : 'member-joined',
        member: { peerId: myId, name, broadcasting, camOn, loc }
      }, myId);

      console.log(`[sala ${code}] ${name} ${existed ? 'reconectou' : 'entrou'} (${room.size} na sala)`);
    }

    // Avisa a sala que comecei/parei de transmitir. Usamos isso em vez de
    // confiar so no evento 'close' do WebRTC, que e pouco confiavel.
    if (msg.type === 'broadcast-state' && myRoom) {
      const room = rooms.get(myRoom);
      if (!room) return;
      const me = room.get(myId);
      if (!me) return;
      me.broadcasting = !!msg.on;
      // A camera nao desliga junto: ela e independente da transmissao. Apagar
      // camOn aqui fazia quem entrasse depois achar que a camera estava
      // desligada, mesmo ela continuando ligada.
      broadcast(room, { type: 'broadcast-state', peerId: myId, on: me.broadcasting }, myId);
    }

    // Camera ligada/desligada. Vai como aviso separado porque a camera e uma
    // faixa de video propria — e isso que deixa cada espectador colocar ela
    // onde quiser sem mexer na tela de ninguem.
    if (msg.type === 'cam-state' && myRoom) {
      const room = rooms.get(myRoom);
      if (!room) return;
      const me = room.get(myId);
      if (!me) return;
      me.camOn = !!msg.on;
      broadcast(room, { type: 'cam-state', peerId: myId, on: me.camOn }, myId);
    }

    // Localizacao aproximada (por IP) chegando depois do join — a consulta
    // e assincrona no navegador, entao pode nao estar pronta no join ainda.
    if (msg.type === 'location' && myRoom) {
      const room = rooms.get(myRoom);
      if (!room) return;
      const me = room.get(myId);
      if (!me) return;
      me.loc = normalizarLoc(msg.loc);
      broadcast(room, {
        type: 'member-updated',
        member: { peerId: myId, name: me.name, broadcasting: me.broadcasting, camOn: me.camOn, loc: me.loc }
      }, myId);
    }

    // Qualidade que quem assiste quer de uma transmissao: 'mini' quando ela
    // esta pequena na tela dele (miniatura), 'cheia' quando esta em destaque.
    // Quem transmite ajusta so a copia que vai para essa pessoa.
    if (msg.type === 'watch-quality' && myRoom) {
      const room = rooms.get(myRoom);
      const target = room && room.get(msg.target);
      if (target && room.get(myId)) {
        sendTo(target.ws, { type: 'quality-request', from: myId, nivel: msg.nivel === 'mini' ? 'mini' : 'cheia', nitidez: msg.nitidez === true });
      }
      return;
    }

    // Quem transmite conta a quem assiste como a imagem esta saindo e o que
    // a esta segurando (PC ou internet), para o selo de qualidade explicar.
    if (msg.type === 'sender-stats' && myRoom) {
      const room = rooms.get(myRoom);
      const target = room && room.get(msg.target);
      if (target && room.get(myId)) {
        const num = v => Math.max(0, Math.min(100000, Math.round(Number(v) || 0)));
        sendTo(target.ws, {
          type: 'envio-stats', from: myId,
          motivo: ['cpu', 'bandwidth', 'other', 'none'].includes(msg.motivo) ? msg.motivo : 'none',
          largura: num(msg.largura), altura: num(msg.altura), cheia: num(msg.cheia), idade: num(msg.idade),
          fps: num(msg.fps), banda: num(msg.banda), espectadores: num(msg.espectadores)
        });
      }
      return;
    }

    // Alguem desligou (quer=false) ou religou (quer=true) a camera de outra
    // pessoa so pra si: repassa pro dono da camera parar/voltar a mandar.
    if (msg.type === 'cam-pra-mim' && myRoom) {
      const room = rooms.get(myRoom);
      const target = room && room.get(msg.target);
      if (target && room.get(myId)) {
        sendTo(target.ws, { type: 'cam-pra-mim', from: myId, quer: msg.quer === true });
      }
      return;
    }

    // Assinatura sob demanda: ninguem recebe video sem pedir.
    // O espectador avisa "quero ver o fulano" e o servidor repassa pro fulano,
    // que so entao inicia a chamada. E assim que o Discord funciona — voce nao
    // baixa todas as transmissoes da sala, so a que esta olhando.
    if ((msg.type === 'watch' || msg.type === 'unwatch') && myRoom) {
      const room = rooms.get(myRoom);
      const target = room && room.get(msg.target);
      if (target) {
        sendTo(target.ws, {
          type: msg.type === 'watch' ? 'watch-request' : 'unwatch-request',
          from: myId,
          // Quem so reconectou avisa que o video ainda esta chegando.
          tenho: msg.tenho === true
        });
      }
    }
  });

  ws.on('close', () => {
    if (!myRoom) return;
    const room = rooms.get(myRoom);
    if (!room) return;
    // Numa reconexao rapida, o socket NOVO ja substituiu o meu registro.
    // Se este close e do socket velho, nao pode apagar o novo — senao o
    // usuario reconecta e some da sala mesmo assim (membro fantasma as avessas).
    const atual = room.get(myId);
    if (!atual || atual.ws !== ws) return;
    room.delete(myId);
    broadcast(room, { type: 'member-left', peerId: myId });
    const fj = fujoes.get(myRoom);
    if (fj) fj.forEach((a, chave) => { if (a.por === myId) { fj.delete(chave); avisarFujao(room, chave, false); } });
    if (room.size === 0) { rooms.delete(myRoom); musicas.delete(myRoom); filas.delete(myRoom); fujoes.delete(myRoom); dadoUltimo.delete(myRoom); }
    console.log(`[sala ${myRoom}] alguem saiu (${room.size} restantes)`);
  });
});

// Limpeza de conexoes mortas: ping de protocolo a cada 30s; quem nao
// responder duas vezes seguidas e desconectado (dispara o close acima,
// que avisa a sala — sem isso, quedas abruptas viram membros fantasmas).
setInterval(() => {
  roomWss.clients.forEach(ws => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

const PORT = process.env.PORT || 3000;
server.listen(PORT, async () => {
  console.log(`Servidor rodando em http://localhost:${PORT}`);
  console.log(`WebSocket das salas: /ws | sinalizacao PeerJS: ${peerWsPath}`);

  // Avisa logo de cara se o TURN esta valendo — e a causa numero um de
  // "a tela do meu amigo fica preta".
  try {
    const ice = await buildIceServers();
    if (ice.turn) {
      console.log(`TURN ATIVO (modo ${ice.modo}) — quem estiver em rede restrita tambem consegue assistir.`);
    } else {
      console.log('---------------------------------------------------------------');
      console.log('AVISO: sem TURN configurado (' + ice.motivo + ').');
      console.log('A maioria vai conseguir assistir, mas quem estiver em rede');
      console.log('restritiva (4G, rede corporativa) vera a tela preta.');
      console.log('Preencha o arquivo turn.json para resolver.');
      console.log('---------------------------------------------------------------');
    }
  } catch (e) {
    console.log('AVISO: nao consegui validar o TURN:', e.message);
  }

  console.log('Abra essa URL no navegador para criar ou entrar numa sala.');
  registrar('INICIADO', 'servidor no ar na porta ' + PORT);
});

// A cada 5 minutos anota memoria e ocupacao. Se a queda for por falta de
// memoria (o plano gratis da 512 MB), o rastro fica visivel aqui.
setInterval(() => {
  const mb = Math.round(process.memoryUsage().rss / 1048576);
  let pessoas = 0;
  rooms.forEach(r => { pessoas += r.size; });
  if (mb > 380) registrar('MEMORIA ALTA', mb + ' MB de 512 — risco de derrubar o servidor');
  // O "tudo bem" vai so pro console. Na caixa-preta ele ocupava as 60 vagas em
  // 5 horas e empurrava os erros de verdade pra fora.
  else console.log('[OK] ' + mb + ' MB, ' + pessoas + ' pessoa(s), ' + roomWss.clients.size + ' conexao(oes)');
}, 5 * 60000);
