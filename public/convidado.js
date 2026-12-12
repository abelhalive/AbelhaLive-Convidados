/* ============================================================================
 *  AbelhaLive — página do convidado
 *
 *  Fluxo:
 *   1. Abre câmera e microfone e mostra a prévia (com medidor de som).
 *   2. "Entrar": conecta no servidor (WebSocket) e pede para entrar na sala.
 *      Se a sala ainda não abriu, tenta de novo sozinho a cada 5 s.
 *   3. Cria a conexão WebRTC com o AbelhaLive (o convidado faz a "oferta").
 *      Envia: câmera + microfone. Recebe: imagem do programa + som sem a própria voz.
 *   4. Fica ouvindo os avisos do produtor: "prepare-se", "AO VIVO", mensagens
 *      e ajuste de qualidade. Envia estatísticas da conexão a cada 2 s.
 *   5. Se a conexão cair, reconecta sozinho.
 * ========================================================================== */
const $ = (id) => document.getElementById(id);
const sala = location.pathname.split('/').filter(Boolean).pop().toUpperCase();

let local = null;          // MediaStream da câmera + microfone
let ws = null;             // conexão com o servidor
let pc = null;             // RTCPeerConnection com o AbelhaLive
let ice = [];              // servidores STUN/TURN (vêm do servidor)
let meuId = null, nome = '';
let frente = true, saindo = false, avisoAtual = 'espera';
let telaStream = null;     // compartilhamento de tela (só computador)
let nivelQualidade = 'alta';
let timerQueda = null, timerStats = null;

// perfis de qualidade que o produtor pode escolher
const QUALIDADE = {
  alta:  { maxBitrate: 2500000, escala: 1 },
  media: { maxBitrate: 1200000, escala: 1.5 },
  baixa: { maxBitrate: 550000, escala: 2 }
};

$('nome').value = localStorage.getItem('abelhalive-nome') || '';
if (navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia && !/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)) $('bTela').classList.remove('oculto');

// ---------------------------------------------------------------------------
//  Câmera e microfone
// ---------------------------------------------------------------------------
async function abrirMidia() {
  const camId = $('cam').value, micId = $('mic').value;
  const novo = await navigator.mediaDevices.getUserMedia({
    video: camId
      ? { deviceId: { exact: camId }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } }
      : { facingMode: frente ? 'user' : 'environment', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
    audio: { deviceId: micId ? { exact: micId } : undefined, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
  });
  // troca as faixas "a quente" se já estiver conectado (sem derrubar a conexão)
  if (pc) {
    for (const s of pc.getSenders()) {
      if (!s.track) continue;
      if (s.track.kind === 'video' && telaStream) continue; // está mostrando a tela
      const t = novo.getTracks().find((x) => x.kind === s.track.kind);
      if (t) await s.replaceTrack(t);
    }
  }
  if (local) local.getTracks().forEach((t) => t.stop());
  local = novo;
  $('local').srcObject = local;
  if (!telaStream) $('local2').srcObject = local;
  // câmera traseira não fica espelhada
  const espelho = frente ? 'scaleX(-1)' : 'none';
  $('local').style.transform = espelho;
  if (!telaStream) $('local2').style.transform = espelho;
  medirSom();
}

async function listarDispositivos() {
  const d = await navigator.mediaDevices.enumerateDevices();
  const encher = (sel, tipo, rot) => {
    const atual = sel.value;
    sel.innerHTML = d.filter((x) => x.kind === tipo).map((x, i) => `<option value="${x.deviceId}">${(x.label || rot + ' ' + (i + 1)).replace(/</g, '')}</option>`).join('');
    if (atual) sel.value = atual;
  };
  encher($('cam'), 'videoinput', 'Câmera');
  encher($('mic'), 'audioinput', 'Microfone');
}

// medidor de som (para o convidado ver que o microfone está funcionando)
let ctxAudio = null, fonteAudio = null, analisador = null;
function medirSom() {
  try {
    ctxAudio = ctxAudio || new AudioContext();
    if (fonteAudio) fonteAudio.disconnect();
    if (!analisador) {
      analisador = ctxAudio.createAnalyser(); analisador.fftSize = 512;
      const buf = new Float32Array(512);
      const loop = () => {
        analisador.getFloatTimeDomainData(buf);
        let m = 0; for (const v of buf) m = Math.max(m, Math.abs(v));
        $('vu').style.width = Math.min(100, m * 160) + '%';
        requestAnimationFrame(loop);
      };
      loop();
    }
    fonteAudio = ctxAudio.createMediaStreamSource(local); fonteAudio.connect(analisador);
  } catch { /* navegador sem medidor: segue sem ele */ }
}

(async () => {
  if (!navigator.mediaDevices) { $('erro').textContent = 'Abra este link no Chrome, Safari ou Edge (o endereço precisa ser https).'; return; }
  try { await abrirMidia(); await listarDispositivos(); }
  catch (e) {
    $('erro').textContent = e.name === 'NotAllowedError'
      ? 'Permita o acesso à câmera e ao microfone (no cadeado ao lado do endereço) e recarregue a página.'
      : 'Não foi possível abrir a câmera/microfone. Feche outros apps que estejam usando a câmera. (' + e.name + ')';
  }
})();
$('cam').onchange = () => abrirMidia().catch(() => {});
$('mic').onchange = () => abrirMidia().catch(() => {});
if (navigator.mediaDevices) navigator.mediaDevices.addEventListener('devicechange', () => listarDispositivos().catch(() => {}));

// ---------------------------------------------------------------------------
//  Entrar na live
// ---------------------------------------------------------------------------
$('entrar').onclick = () => {
  nome = $('nome').value.trim();
  if (!nome) { $('erro').textContent = 'Digite seu nome.'; $('nome').focus(); return; }
  if (!local) { $('erro').textContent = 'Sem câmera/microfone. Permita o acesso e recarregue a página.'; return; }
  localStorage.setItem('abelhalive-nome', nome);
  $('entrar').disabled = true; $('entrar').textContent = 'Conectando...'; $('erro').textContent = '';
  if (ctxAudio) ctxAudio.resume();
  conectar();
};

function conectar() {
  ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws');
  ws.onopen = () => ws.send(JSON.stringify({ t: 'entrar', sala, nome, dispositivo: dispositivo() }));
  ws.onmessage = (e) => receber(JSON.parse(e.data));
  ws.onclose = () => {
    if (saindo) return;
    if (meuId) { aviso('Conexão com o servidor perdida. Reconectando...'); setTimeout(conectar, 3000); }
  };
}

async function receber(m) {
  if (m.t === 'erro') {
    $('erro').textContent = m.msg;
    if (m.codigo === 'sala-fechada') { ws.onclose = null; ws.close(); setTimeout(conectar, 5000); return; } // tenta de novo sozinho
    $('entrar').disabled = false; $('entrar').textContent = 'Entrar na live'; ws.close(); return;
  }
  if (m.t === 'ok') {
    meuId = m.id; ice = m.ice; $('erro').textContent = '';
    $('entrada').classList.add('oculto'); $('sala').classList.remove('oculto');
    manterTelaLigada();
    aviso('Conectando com o estúdio...');
    ofertar();
  }
  if (m.t === 'reiniciar') ofertar();
  if (m.t === 'sinal' && pc) {
    const d = m.dados;
    try {
      if (d.sdp) await pc.setRemoteDescription(d.sdp);
      else if (d.candidato) await pc.addIceCandidate(d.candidato);
    } catch { /* sinal fora de ordem: ignora */ }
  }
  if (m.t === 'aviso') mostrarAviso(m.aviso);
  if (m.t === 'mensagem') mostrarMensagem(m.texto);
  if (m.t === 'qualidade') { nivelQualidade = m.nivel in QUALIDADE ? m.nivel : 'alta'; aplicarQualidade(); }
  if (m.t === 'fim') { saindo = true; encerrar(m.motivo); }
}

// ---------------------------------------------------------------------------
//  WebRTC
// ---------------------------------------------------------------------------
async function ofertar() {
  if (pc) { pc.onconnectionstatechange = null; pc.close(); }
  pc = new RTCPeerConnection({ iceServers: ice });
  const video = telaStream ? telaStream.getVideoTracks()[0] : local.getVideoTracks()[0];
  pc.addTrack(local.getAudioTracks()[0], local);
  pc.addTrack(video, local);

  const retorno = new MediaStream();
  pc.ontrack = (e) => {
    retorno.addTrack(e.track);
    const v = $('retorno');
    v.srcObject = retorno;
    v.volume = Number($('vol').value);
    v.play().catch(() => $('ouvir').classList.remove('oculto')); // celular bloqueou o som: pede um toque
  };
  pc.onicecandidate = (e) => { if (e.candidate && ws.readyState === 1) ws.send(JSON.stringify({ t: 'sinal', dados: { candidato: e.candidate } })); };
  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    clearTimeout(timerQueda);
    if (st === 'connected') {
      aplicarQualidade();
      if (avisoAtual === 'espera') aviso('Conectado! Aguarde o produtor colocar você no ar.');
      iniciarStats();
    }
    // queda: espera 5 s (pode voltar sozinha) e então reconecta do zero
    if (st === 'disconnected') { aviso('Sua conexão oscilou...'); timerQueda = setTimeout(() => { if (pc.connectionState !== 'connected') ofertar(); }, 5000); }
    if (st === 'failed') { aviso('Reconectando...'); setTimeout(ofertar, 1000); }
  };
  const oferta = await pc.createOffer();
  await pc.setLocalDescription(oferta);
  ws.send(JSON.stringify({ t: 'sinal', dados: { sdp: pc.localDescription } }));
}

/** Limita a qualidade enviada conforme o produtor pedir (ou a rede aguentar). */
async function aplicarQualidade() {
  if (!pc) return;
  const q = QUALIDADE[nivelQualidade];
  for (const s of pc.getSenders()) {
    if (!s.track || s.track.kind !== 'video') continue;
    const p = s.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = q.maxBitrate;
    p.encodings[0].scaleResolutionDownBy = q.escala;
    try { await s.setParameters(p); } catch { /* navegador antigo */ }
  }
}

/** A cada 2 s manda para o produtor: atraso (ms), perda (%) e kbps — ele vê a "saúde" do convidado. */
function iniciarStats() {
  clearInterval(timerStats);
  let antBytes = 0, antT = 0;
  timerStats = setInterval(async () => {
    if (!pc || pc.connectionState !== 'connected') return;
    const r = await pc.getStats();
    let rtt = null, perdidos = 0, enviados = 0, bytes = 0, t = 0, relay = false;
    r.forEach((s) => {
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && s.nominated) {
        if (s.currentRoundTripTime != null) rtt = Math.round(s.currentRoundTripTime * 1000);
        const loc = r.get(s.localCandidateId); if (loc && loc.candidateType === 'relay') relay = true;
      }
      if (s.type === 'outbound-rtp' && s.kind === 'video') { bytes = s.bytesSent; t = s.timestamp; enviados = s.packetsSent || 0; }
      if (s.type === 'remote-inbound-rtp' && s.kind === 'video') perdidos = s.packetsLost || 0;
    });
    const kbps = antT ? Math.round(((bytes - antBytes) * 8) / (t - antT)) : 0;
    antBytes = bytes; antT = t;
    const perda = enviados ? Math.round((perdidos / enviados) * 1000) / 10 : 0;
    desenharRede(rtt, perda);
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'stats', dados: { rtt, perda, kbps, relay, rede: (navigator.connection || {}).effectiveType || null } }));
  }, 2000);
}

function desenharRede(rtt, perda) {
  const barras = rtt === null ? 0 : (rtt < 120 && perda < 2) ? 4 : (rtt < 250 && perda < 5) ? 3 : (rtt < 500 && perda < 10) ? 2 : 1;
  const el = $('rede'); el.dataset.n = barras;
  el.title = `Conexão: ${rtt ?? '?'} ms de atraso · ${perda}% de perda`;
}

// ---------------------------------------------------------------------------
//  Avisos do produtor
// ---------------------------------------------------------------------------
function aviso(t) { $('aviso').textContent = t; }
function mostrarAviso(a) {
  const mapa = {
    espera: ['espera', 'Na espera', 'Aguarde, você entra em breve.'],
    preparar: ['preparar', 'PREPARE-SE', 'Você entra no ar em instantes!'],
    aovivo: ['aovivo', '● AO VIVO', 'Você está ao vivo!'],
    'produtor-saiu': ['espera', 'Estúdio desconectado', 'O estúdio caiu por um instante. Fique na página, você volta sozinho.']
  };
  const [classe, texto, frase] = mapa[a] || mapa.espera;
  avisoAtual = mapa[a] ? a : 'espera';
  const s = $('selo'); s.className = 'selo ' + classe; s.textContent = texto;
  aviso(frase);
  if (a === 'preparar' && navigator.vibrate) navigator.vibrate([200, 100, 200]);
}
function mostrarMensagem(texto) {
  const f = $('faixa-msg');
  f.textContent = '💬 ' + texto; f.classList.remove('oculto');
  if (navigator.vibrate) navigator.vibrate(150);
  clearTimeout(f._t); f._t = setTimeout(() => f.classList.add('oculto'), 12000);
}

// ---------------------------------------------------------------------------
//  Botões
// ---------------------------------------------------------------------------
$('ouvir').onclick = () => { $('retorno').play(); $('ouvir').classList.add('oculto'); };
$('vol').oninput = (e) => { $('retorno').volume = Number(e.target.value); };
$('bMic').onclick = () => { const t = local.getAudioTracks()[0]; t.enabled = !t.enabled; $('bMic').classList.toggle('desligado', !t.enabled); };
$('bCam').onclick = () => { const t = local.getVideoTracks()[0]; t.enabled = !t.enabled; $('bCam').classList.toggle('desligado', !t.enabled); };
$('bVirar').onclick = async () => { frente = !frente; $('cam').value = ''; await abrirMidia().catch(() => { frente = !frente; }); };
$('bTela').onclick = async () => {
  const sender = pc && pc.getSenders().find((s) => s.track && s.track.kind === 'video');
  if (telaStream) { // volta para a câmera
    telaStream.getTracks().forEach((t) => t.stop()); telaStream = null;
    if (sender) await sender.replaceTrack(local.getVideoTracks()[0]);
    $('local2').srcObject = local; $('local2').style.transform = frente ? 'scaleX(-1)' : 'none';
    $('bTela').classList.remove('desligado'); return;
  }
  try {
    telaStream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
    const t = telaStream.getVideoTracks()[0];
    t.onended = () => { if (telaStream) $('bTela').click(); };
    if (sender) await sender.replaceTrack(t);
    $('local2').srcObject = telaStream; $('local2').style.transform = 'none'; $('bTela').classList.add('desligado');
  } catch { telaStream = null; }
};
$('bSair').onclick = () => { if (!confirm('Sair da live?')) return; saindo = true; if (ws) ws.close(); encerrar('Você saiu da live.'); };

// mantém a tela do celular acesa durante a live
async function manterTelaLigada() {
  try { if ('wakeLock' in navigator) await navigator.wakeLock.request('screen'); } catch { /* sem suporte */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && meuId && !saindo) manterTelaLigada(); });

function dispositivo() {
  const u = navigator.userAgent;
  const so = /Android/.test(u) ? 'Android' : /iPhone|iPad/.test(u) ? 'iPhone/iPad' : /Windows/.test(u) ? 'Windows' : /Mac/.test(u) ? 'Mac' : 'Outro';
  const nav = /Edg\//.test(u) ? 'Edge' : /Chrome\//.test(u) ? 'Chrome' : /Safari\//.test(u) ? 'Safari' : /Firefox\//.test(u) ? 'Firefox' : 'Navegador';
  return `${so} · ${nav}`;
}

function encerrar(motivo) {
  clearInterval(timerStats);
  if (pc) pc.close();
  if (local) local.getTracks().forEach((t) => t.stop());
  if (telaStream) telaStream.getTracks().forEach((t) => t.stop());
  local = null;
  document.body.innerHTML = '<div class="favos"></div><main class="cartao" style="text-align:center"><img src="/logo.svg" class="logo"><h1>Obrigado por participar! 🐝</h1><p class="sub"></p></main>';
  document.querySelector('.sub').textContent = motivo || 'Sua participação terminou.';
}
