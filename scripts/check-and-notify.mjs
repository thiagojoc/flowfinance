// Roda fora do navegador, agendado pelo GitHub Actions
// (.github/workflows/check-fixed.yml), toda manhã às 8h (horário de Brasília).
//
// Percorre TODOS os usuários (coleção `users`) e, para cada um, manda push
// via Firebase Cloud Messaging apenas para os aparelhos daquele usuário,
// avisando sobre as contas da casa dele que estão vencidas, vencem hoje
// ou vencem amanhã.
//
// Token é do aparelho e vive em users/{uid}. Conta a pagar é da família e
// vive em casas/{casaId}, para os dois logins do casal verem a mesma lista.
// O app salva os gastos fixos sempre que o usuário ativa notificações ou
// altera algum gasto, então este script não precisa da planilha Google.
import admin from 'firebase-admin';

const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;
if(!serviceAccountJson){
  console.error('Faltou o secret FIREBASE_SERVICE_ACCOUNT (JSON da conta de serviço do Firebase) nas Actions do repositório.');
  process.exit(1);
}

admin.initializeApp({
  credential: admin.credential.cert(JSON.parse(serviceAccountJson))
});

const db = admin.firestore();

// Modo de teste: manda notificação agora sem checar vencimentos.
const TEST_PUSH = process.env.TEST_PUSH === 'true';
// Intervalo entre os avisos de contas de um mesmo usuário (minutos).
const ESPACO_MS = Math.max(0, Number(process.env.ESPACO_MIN ?? 5)) * 60000;
// Modo de limpeza: apaga os tokens salvos de todos os usuários.
const CLEAR_TOKENS = process.env.CLEAR_TOKENS === 'true';
// Modo de criar licenças de teste: quantidade pedida, plano e de quem são.
const CRIAR_LICENCAS = Math.min(20, Math.max(0, parseInt(process.env.CRIAR_LICENCAS || '0') || 0));
const LICENCA_PLANO = process.env.LICENCA_PLANO === 'individual' ? 'individual' : 'casal';
const DONO_EMAIL = String(process.env.DONO_EMAIL || '').trim().toLowerCase();

// Quantos dias faltam até o vencimento, tratando virada de mês e meses
// curtos (dia 31 em fevereiro cai no último dia do mês).
function daysUntilDue(dueDay, now){
  const y = now.getFullYear();
  const m = now.getMonth();
  const today = now.getDate();

  const lastDayThisMonth = new Date(y, m + 1, 0).getDate();
  const effectiveThisMonth = Math.min(dueDay, lastDayThisMonth);
  if(effectiveThisMonth >= today) return effectiveThisMonth - today;

  const lastDayNextMonth = new Date(y, m + 2, 0).getDate();
  const effectiveNextMonth = Math.min(dueDay, lastDayNextMonth);
  return (lastDayThisMonth - today) + effectiveNextMonth;
}

function monthKey(now){
  return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
}

function formatBRL(value){
  const n = parseFloat(value);
  if(isNaN(n)) return '';
  return ' · R$ ' + n.toFixed(2).replace('.', ',');
}

// Manda uma notificação para os tokens de UM usuário.
// Devolve os tokens que o Firebase marcou como inválidos.
// IMPORTANTE: manda SÓ `data`, nunca o campo `notification`.
// Com `notification` no payload, o navegador exibe a notificação sozinho E o
// onBackgroundMessage do service worker exibe outra, resultando em duas
// notificações idênticas no aparelho. Mandando só dados, quem monta e exibe
// é o service worker, uma vez só e com o texto que a gente escolhe.
async function sendPush(tokens, dados, label){
  if(!tokens.length) return new Set();
  const res = await admin.messaging().sendEachForMulticast({
    tokens,
    data: dados,
    // Urgente: sem isso o Android segura o aviso até a pessoa mexer no celular.
    // TTL de um dia: celular desligado recebe quando ligar, se ainda fizer sentido.
    webpush: { headers: { Urgency: 'high', TTL: '86400' }, fcmOptions: { link: 'https://flowcents.com.br/app/' } },
    android: { priority: 'high' }
  });
  const invalid = new Set();
  res.responses.forEach((r, i) => {
    if(r.success) return;
    const code = r.error && r.error.code;
    // invalid-argument é o que o Firebase devolve para token de aparelho
    // antigo ou malformado: também sai da lista, senão falha todo dia.
    if(code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token' || code === 'messaging/invalid-argument'){
      invalid.add(tokens[i]);
    }
    console.warn(`  [${label}] falha no token ...${tokens[i].slice(-8)}: ${code || (r.error && r.error.message)}`);
  });
  console.log(`  [${label}] "${dados.titulo}": ${res.successCount}/${tokens.length} entregues.`);
  return invalid;
}

async function removeInvalidTokens(uid, invalid){
  if(!invalid.size) return;
  console.log(`  [${uid}] removendo ${invalid.size} token(s) inválido(s).`);
  await db.doc(`users/${uid}`).set(
    { fcmTokens: admin.firestore.FieldValue.arrayRemove(...invalid) },
    { merge: true }
  );
}

// Em que pe esta a conta hoje. Atraso conta: conta vencida e nao paga
// continua cobrando todo dia, ate ser marcada como paga.
function situacaoDaConta(dueDay, now){
  const y = now.getFullYear(), mo = now.getMonth(), hoje = now.getDate();
  const ultimoDia = new Date(y, mo + 1, 0).getDate();
  const venceEsteMes = Math.min(dueDay, ultimoDia);
  if(venceEsteMes <  hoje)     return { estado: 'atrasada', dias: hoje - venceEsteMes, dia: venceEsteMes };
  if(venceEsteMes === hoje)    return { estado: 'hoje',     dias: 0, dia: venceEsteMes };
  if(venceEsteMes === hoje+1)  return { estado: 'amanha',   dias: 1, dia: venceEsteMes };
  return { estado: 'longe', dias: venceEsteMes - hoje, dia: venceEsteMes };
}

// Uma leitura por casa, nao uma por membro: num casal, os dois logins
// apontam para o mesmo documento.
const _cacheCasa = new Map();
async function lerCasa(casaId){
  if(_cacheCasa.has(casaId)) return _cacheCasa.get(casaId);
  let d = null;
  try{
    const snap = await db.doc(`casas/${casaId}`).get();
    d = snap.exists ? (snap.data() || {}) : null;
  }catch(err){
    console.warn(`  casa ${casaId.slice(0,8)}: ${err && err.message || err}`);
  }
  _cacheCasa.set(casaId, d);
  return d;
}

async function processUser(uid, data, now){
  const tokens = Array.isArray(data.fcmTokens) ? data.fcmTokens : [];
  if(!tokens.length) return;

  const label = uid.slice(0, 6);

  if(CLEAR_TOKENS){
    console.log(`  [${label}] limpando ${tokens.length} token(s).`);
    await db.doc(`users/${uid}`).set({ fcmTokens: [] }, { merge: true });
    return;
  }

  if(TEST_PUSH){
    const invalid = await sendPush(tokens, {
      titulo: '🔔 FlowCents',
      corpo: 'Notificações funcionando! Seus lembretes de gastos fixos estão ativos.'
    }, label);
    await removeInvalidTokens(uid, invalid);
    return;
  }

  // Contas a pagar são da casa, não do login. Sem casa (conta que ainda não
  // abriu o app depois da mudança), cai no documento do próprio login.
  let fonte = data, de = 'login';
  if(data.casaId){
    const casa = await lerCasa(data.casaId);
    if(casa){ fonte = casa; de = 'casa ' + String(data.casaId).slice(0, 8); }
  }

  // Dia e mês de hoje no horário de Brasília, para aniversários e clientes.
  const br = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const [anoBR, mesBR, diaBR] = br.split('-');
  const extras = new Set();

  // Avisos que a pessoa desligou nos Ajustes do app.
  const off = new Set(Array.isArray(data.avisosOff) ? data.avisosOff : []);

  // Aniversário de quem usa o app.
  if(!off.has('aniversario') && typeof data.nascimento === 'string' && data.nascimento.slice(5) === `${mesBR}-${diaBR}`){
    const nome = String(data.nome || '').trim().split(/\s+/)[0];
    (await sendPush(tokens, {
      titulo: `🎂 Feliz aniversário${nome ? ', ' + nome : ''}!`,
      corpo: 'Que o novo ano venha com as contas em dia e muita coisa boa para comemorar.'
    }, label)).forEach(t => extras.add(t));
  }

  // Aprender: quem começou as aulas e parou há 3 dias ou mais recebe um
  // lembrete, no máximo a cada 3 dias, até concluir.
  const apr = data.aprender;
  if(!off.has('estudo') && apr && apr.inicio && Number(apr.feitas) < Number(apr.total)){
    const hojeIso = `${anoBR}-${mesBR}-${diaBR}`;
    const dias = d => Math.round((Date.parse(hojeIso) - Date.parse(String(d || hojeIso))) / 86400000);
    if(dias(apr.ultimaVez) >= 3 && (!data.aprenderAvisado || dias(data.aprenderAvisado) >= 3)){
      const corpo = apr.proxima ? `Próxima aula: "${apr.proxima}". Cabe no intervalo do café.` : 'Sua próxima aula está te esperando no app.';
      (await sendPush(tokens, { titulo: '📚 Bora continuar de onde parou?', corpo, tag: 'estudo' }, label)).forEach(t => extras.add(t));
      await db.doc(`users/${uid}`).set({ aprenderAvisado: hojeIso }, { merge: true });
    }
  }

  // Quem sumiu: 4 dias ou mais sem abrir o app, no máximo um aviso a cada
  // 4 dias e só até 30 dias de sumiço (depois disso vira e-mail, não push).
  if(!off.has('semUso') && data.ultimoAcesso){
    const hojeIso = `${anoBR}-${mesBR}-${diaBR}`;
    const semAbrir = Math.floor((Date.parse(hojeIso) - Date.parse(String(data.ultimoAcesso).slice(0, 10))) / 86400000);
    const ultimoAviso = data.semUsoAvisado ? Math.round((Date.parse(hojeIso) - Date.parse(data.semUsoAvisado)) / 86400000) : 99;
    if(semAbrir >= 4 && semAbrir <= 30 && ultimoAviso >= 4){
      const frases = [
        `Faz ${semAbrir} dias. Seus gastos não se lançam sozinhos 😅 Dois minutos e fica tudo em dia.`,
        `${semAbrir} dias sem aparecer! O app tá com saudade e o seu saldo tá curioso 👀`,
        `Sumiu, hein? Bora anotar o que saiu nesses ${semAbrir} dias antes que vire mistério 🕵️`
      ];
      (await sendPush(tokens, { titulo: 'Oi, sumido(a)! 👋', corpo: frases[semAbrir % frases.length], tag: 'semuso' }, label)).forEach(t => extras.add(t));
      await db.doc(`users/${uid}`).set({ semUsoAvisado: hojeIso }, { merge: true });
    }
  }

  // Modo profissional: quem vence hoje, quem atrasou e quem faz anos.
  if(!off.has('clientes') && fonte.modoPro && Array.isArray(fonte.clientes) && fonte.clientes.length){
    const mk = `${anoBR}-${mesBR}`, hoje = Number(diaBR);
    const ultimo = new Date(Number(anoBR), Number(mesBR), 0).getDate();
    const pagos = (fonte.clientesPagos || {})[mk] || {};
    // lembrar === false: o profissional silenciou os avisos só deste cliente.
    const ativos = fonte.clientes.filter(c => c && c.ativo !== false && c.lembrar !== false && String(c.criadoEm || '').slice(0, 7) <= mk);
    const p1 = c => String(c.nome || '').trim().split(/\s+/)[0];
    const vence = [], atras = [];
    const hojeD = new Date(Number(anoBR), Number(mesBR) - 1, hoje);
    ativos.forEach(c => {
      const diaMes = Math.min(parseInt(c.dia) || 1, ultimo);
      if(!pagos[c.id] && diaMes === hoje) vence.push(p1(c));
      // Atraso: mês atual e os dois anteriores, com os dias desde a mais antiga.
      let primeiro = null, n = 0;
      for(let k = 2; k >= 0; k--){
        const d = new Date(Number(anoBR), Number(mesBR) - 1 - k, 1);
        const mes = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
        if(String(c.criadoEm || '').slice(0, 7) > mes) continue;
        if(((fonte.clientesPagos || {})[mes] || {})[c.id]) continue;
        const ult = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
        const venc = new Date(d.getFullYear(), d.getMonth(), Math.min(parseInt(c.dia) || 1, ult));
        if(venc >= hojeD) continue;
        n++; if(!primeiro) primeiro = venc;
      }
      if(n){ const dias = Math.round((hojeD - primeiro) / 86400000); atras.push(`${p1(c)} (${dias} ${dias === 1 ? 'dia' : 'dias'}${n > 1 ? ', ' + n + ' mensalidades' : ''})`); }
    });
    const niver = ativos.filter(c => String(c.nascimento || '').slice(5) === `${mesBR}-${diaBR}`).map(p1);
    const partes = [];
    if(vence.length) partes.push('Vence hoje: ' + vence.join(', '));
    if(atras.length) partes.push('Em atraso: ' + atras.join(', '));
    if(niver.length) partes.push('Aniversário: ' + niver.join(', '));
    if(partes.length){
      (await sendPush(tokens, { titulo: '👥 Seus clientes hoje', corpo: partes.join(' · ') }, label)).forEach(t => extras.add(t));
    }
  }
  // Agenda do dia, para quem usa o modo profissional.
  if(!off.has('agenda') && fonte.modoPro && Array.isArray(fonte.agenda) && fonte.agenda.length){
    const iso = `${anoBR}-${mesBR}-${diaBR}`;
    const ds = new Date(Number(anoBR), Number(mesBR) - 1, Number(diaBR)).getDay();
    const diaSem = d => { const [y, m, dd] = String(d).split('-').map(Number); return new Date(y, m - 1, dd).getDay(); };
    const cliDe = a => a.clienteId && (fonte.clientes || []).find(c => c && c.id === a.clienteId);
    const doDia = fonte.agenda.filter(a => a && !(a.excecoes || []).includes(iso) && (a.semanal ? (iso >= a.data && diaSem(a.data) === ds && (!a.ate || iso <= a.ate)) : a.data === iso))
      .filter(a => { const c = cliDe(a); return !c || c.lembrar !== false; })
      .sort((x, y) => String(x.hora).localeCompare(String(y.hora)));
    if(doDia.length){
      const quem = a => { const c = cliDe(a); return a.hora + ' ' + (c ? String(c.nome || '').trim().split(/\s+/)[0] : (a.titulo || 'Horário')); };
      const lista = doDia.slice(0, 5).map(quem).join(' · ') + (doDia.length > 5 ? ' e mais ' + (doDia.length - 5) : '');
      (await sendPush(tokens, { titulo: `Agenda de hoje: ${doDia.length} horário${doDia.length > 1 ? 's' : ''}`, corpo: lista }, label)).forEach(t => extras.add(t));
    }
  }
  if(extras.size) await removeInvalidTokens(uid, extras);

  if(off.has('contas')){ console.log(`  [${label}] lembretes de contas desligados.`); return; }
  const fixedExpenses = Array.isArray(fonte.fixedExpenses) ? fonte.fixedExpenses : [];
  if(!fixedExpenses.length){
    console.log(`  [${label}] nenhuma conta cadastrada (${de}).`);
    return;
  }

  // Contas já marcadas como pagas neste mês não geram lembrete.
  // As marcações são ids; versões antigas gravavam a posição na lista.
  const paidMap = fonte.paidFixed || {};
  const paidThisMonth = Array.isArray(paidMap[monthKey(now)]) ? paidMap[monthKey(now)] : [];

  const toNotify = [];
  fixedExpenses.forEach((f, idx) => {
    const pago = (f.id && paidThisMonth.includes(f.id)) || paidThisMonth.includes(idx);
    if(pago) return;
    const due = parseInt(f.dueDay);
    if(isNaN(due) || due < 1 || due > 31) return;
    const sit = situacaoDaConta(due, now);
    if(sit.estado !== 'longe') toNotify.push({ ...f, sit, idx });
  });

  if(!toNotify.length){
    console.log(`  [${label}] nada vencido, vencendo hoje ou amanhã (${de}).`);
    return;
  }

  // Um aviso por vez, com intervalo entre eles: várias contas no mesmo dia
  // não chegam todas juntas. Primeiro o que vence hoje, depois o atrasado,
  // por último o que vence amanhã.
  const ordem = { hoje: 0, atrasada: 1, amanha: 2 };
  toNotify.sort((a, b) => (ordem[a.sit.estado] ?? 3) - (ordem[b.sit.estado] ?? 3) || (Number(b.amount) || 0) - (Number(a.amount) || 0));
  const invalid = new Set();
  let primeiro = true;
  for(const f of toNotify){
    if(!primeiro && ESPACO_MS > 0){
      console.log(`  [${label}] aguardando ${Math.round(ESPACO_MS / 60000)} min até o próximo aviso.`);
      await new Promise(r => setTimeout(r, ESPACO_MS));
    }
    primeiro = false;
    const s = f.sit;
    const titulo = s.estado === 'atrasada'
      ? `⚠️ Em atraso: ${f.name}${formatBRL(f.amount)} · venceu dia ${s.dia}`
      : `🔔 Vence ${s.estado === 'hoje' ? 'HOJE' : 'AMANHÃ'}: ${f.name}${formatBRL(f.amount)}`;
    // O service worker monta o texto final e sorteia a frase do lembrete.
    // A etiqueta é a mesma a cada disparo do dia, então vários avisos no mesmo
    // dia atualizam um aviso só em vez de empilhar vários na tela.
    const batch = await sendPush(tokens, {
      titulo,
      engracado: '1',
      fixedId: f.id ? String(f.id) : '',
      month: monthKey(now)
    }, label);
    batch.forEach(t => invalid.add(t));
  }

  await removeInvalidTokens(uid, invalid);
}

// Migração única: antes da separação por usuário, todos os tokens ficavam
// num array global em ff_app/main. Move o que sobrou para o dono registrado
// e esvazia o array. Vira no-op assim que rodar uma vez.
async function migrarTokensAntigos(){
  const legacyRef = db.doc('ff_app/main');
  const snap = await legacyRef.get();
  if(!snap.exists) return;

  const d = snap.data() || {};
  const tokens = Array.isArray(d.fcmTokens) ? d.fcmTokens : [];
  if(!tokens.length) return;

  if(!d.uid){
    console.log(`ff_app/main tem ${tokens.length} token(s) sem dono registrado. Descartando.`);
    await legacyRef.set({ fcmTokens: [] }, { merge: true });
    return;
  }

  console.log(`Migrando ${tokens.length} token(s) de ff_app/main para users/${d.uid.slice(0,6)}.`);
  await db.doc(`users/${d.uid}`).set(
    { fcmTokens: admin.firestore.FieldValue.arrayUnion(...tokens) },
    { merge: true }
  );
  await legacyRef.set({ fcmTokens: [] }, { merge: true });
}

// Cria licenças de teste e deixa os códigos na conta do dono, onde só ele
// enxerga (Mais, em Ajustes do app). Os códigos nunca vão para o registro da rodada,
// que é público.
async function criarLicencas(){
  const { randomInt } = await import('node:crypto');
  const snap = await db.collection('users').get();
  let dono = snap.docs.find(d => String((d.data() || {}).email || '').toLowerCase() === DONO_EMAIL);
  if(!dono && snap.size === 1) dono = snap.docs[0];
  if(!dono){ console.error('Não achei a conta do dono para guardar os códigos. Nada foi criado.'); process.exit(1); }
  const letras = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', novos = [];
  for(let i = 0; i < CRIAR_LICENCAS; i++){
    let c = 'FC'; for(let k = 0; k < 10; k++) c += letras[randomInt(letras.length)];
    const ref = db.doc('licencas/' + c);
    if((await ref.get()).exists){ i--; continue; }
    const criadaEm = new Date().toISOString();
    await ref.set({ plano: LICENCA_PLANO, origem: 'teste', criadaEm });
    novos.push({ codigo: c, plano: LICENCA_PLANO, criadoEm: criadaEm });
  }
  await dono.ref.set({ codigosTeste: admin.firestore.FieldValue.arrayUnion(...novos) }, { merge: true });
  console.log(`${novos.length} licença(s) de teste criada(s), plano ${LICENCA_PLANO}. Os códigos estão na conta ${dono.id.slice(0, 6)}, em Mais, Ajustes, no app.`);
}


// ── Lembrete antes de cada horário da agenda ───────────────────────────────
// Roda a cada 15 minutos (.github/workflows/aulas.yml). Olha só as casas com
// modo profissional ligado e avisa dos horários que começam nos próximos
// minutos. O GitHub atrasa agendamentos, então o aviso chega entre 5 e 50
// minutos antes, com a hora escrita no texto.
const AULAS = process.env.AULAS === 'true';
const TERMOS = { aula: 'Aula', treino: 'Treino', sessao: 'Sessão', consulta: 'Consulta', atendimento: 'Atendimento' };
async function avisarAulas(){
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const v = k => f.find(x => x.type === k).value;
  const iso = `${v('year')}-${v('month')}-${v('day')}`, agora = (Number(v('hour')) % 24) * 60 + Number(v('minute'));
  const ds = new Date(Number(v('year')), Number(v('month')) - 1, Number(v('day'))).getDay();
  const diaSem = d => { const [y, m, dd] = String(d).split('-').map(Number); return new Date(y, m - 1, dd).getDay(); };
  const casas = await db.collection('casas').where('modoPro', '==', true).get();
  console.log(`${casas.size} casa(s) com modo profissional · ${iso} ${v('hour')}:${v('minute')}`);
  for(const doc of casas.docs){
    const d = doc.data() || {}, label = doc.id.slice(0, 6);
    try{
      if(!Array.isArray(d.agenda) || !d.agenda.length) continue;
      const avisados = (d.aulaAvisada && d.aulaAvisada.dia === iso) ? (d.aulaAvisada.ids || []) : [];
      const cliDe = a => a.clienteId && (d.clientes || []).find(c => c && c.id === a.clienteId);
      const proximos = d.agenda.filter(a => {
        if(!a || (a.excecoes || []).includes(iso) || (a.feitos || {})[iso] || avisados.includes(a.id)) return false;
        const doDia = a.semanal ? (iso >= a.data && diaSem(a.data) === ds && (!a.ate || iso <= a.ate)) : a.data === iso;
        if(!doDia) return false;
        const c = cliDe(a); if(c && (c.lembrar === false || c.ativo === false)) return false;
        const [h, m] = String(a.hora || '').split(':').map(Number); if(isNaN(h)) return false;
        const falta = h * 60 + (m || 0) - agora;
        // Roda a cada 15 minutos: a janela de 3 a 25 minutos pega cada
        // horário uma vez (o controle de avisados evita repetir) e o aviso
        // chega perto dos 15 minutos prometidos, não 50 antes.
        a._falta = falta;
        return falta >= 3 && falta <= 25;
      });
      if(!proximos.length) continue;
      const membros = await db.collection('users').where('casaId', '==', doc.id).get();
      const novos = [];
      for(const a of proximos){
        const c = cliDe(a), nome = c ? String(c.nome || '').trim().split(/\s+/)[0] : (a.titulo || 'Horário');
        const titulo = (c ? (TERMOS[d.termoPro] || 'Aula') + ' com ' + nome : nome) + ' às ' + a.hora;
        for(const u of membros.docs){
          const tokens = Array.isArray((u.data() || {}).fcmTokens) ? u.data().fcmTokens : [];
          if(!tokens.length || ((u.data() || {}).avisosOff || []).includes('aulas')) continue;
          const inval = await sendPush(tokens, { titulo, corpo: 'Começa em ' + a._falta + ' minutos.', tag: 'aula_' + a.id + '_' + iso }, label);
          await removeInvalidTokens(u.id, inval);
        }
        novos.push(a.id);
      }
      await doc.ref.set({ aulaAvisada: { dia: iso, ids: [...avisados, ...novos] } }, { merge: true });
    }catch(err){ console.error(`  [${label}] erro:`, err && err.message || err); }
  }
}

async function main(){
  if(CRIAR_LICENCAS > 0){ await criarLicencas(); return; }
  if(AULAS){ await avisarAulas(); return; }
  try{
    await migrarTokensAntigos();
  }catch(err){
    console.warn('Migração de tokens antigos falhou (seguindo mesmo assim):', err && err.message || err);
  }

  const snap = await db.collection('users').get();
  if(snap.empty){
    console.log('Nenhum usuário na coleção `users`. Nada a fazer.');
    return;
  }

  // Data de hoje no horário de Brasília
  const now = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Sao_Paulo' }));
  console.log(`${snap.size} usuário(s) · ${now.toLocaleDateString('pt-BR')}`);

  // Rodadas agendadas de reserva: o GitHub às vezes pula um horário. Há três
  // tentativas por dia e só a primeira que rodar envia.
  if(process.env.GITHUB_EVENT_NAME === 'schedule'){
    const dia = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const ref = db.doc('ff_app/lembretes');
    const ja = await ref.get();
    if(ja.exists && (ja.data() || {}).dia === dia){
      console.log(`Lembretes de ${dia} já enviados por uma rodada anterior. Nada a fazer.`);
      return;
    }
    await ref.set({ dia, em: new Date().toISOString() }, { merge: true });
  }

  // Cada usuário em paralelo: o intervalo entre os avisos de um não atrasa os do outro.
  await Promise.all(snap.docs.map(async doc => {
    console.log(`Usuário ${doc.id.slice(0, 6)}:`);
    try{
      await processUser(doc.id, doc.data() || {}, now);
    }catch(err){
      // Falha em um usuário não pode derrubar os outros
      console.error(`  [${doc.id.slice(0, 6)}] erro:`, err && err.message || err);
    }
  }));
}

main().catch(err => {
  console.error('Erro fatal:', err);
  process.exit(1);
});
