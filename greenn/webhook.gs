/**
 * FlowCents: entrega automática da licença depois da compra na Greenn.
 *
 * Como funciona: a Greenn avisa esta página a cada venda (webhook). O script
 * cria um código de licença no Firebase, anota a venda na planilha e manda o
 * e-mail com o código e o passo a passo. Em reembolso, marca a licença.
 *
 * Roda dentro de uma planilha Google, na conta do suporte. Custo: zero.
 *
 * Em "Configurações do projeto > Propriedades do script" precisam existir:
 *   CHAVE            uma palavra secreta qualquer, a mesma usada na URL do webhook
 *   SERVICE_ACCOUNT  o conteúdo inteiro do arquivo .json da chave do Firebase
 *
 * URL para colar na Greenn, em cada produto:
 *   <URL do app da web>?chave=SUA_CHAVE&plano=individual
 *   <URL do app da web>?chave=SUA_CHAVE&plano=casal
 */

var APP_URL = 'https://flowcents.com.br/app/';
var SUPORTE = 'suporteflowcents@gmail.com';      // caixa interna (avisos para nós)
var REMETENTE = 'suporte@flowcents.com.br';       // o que o cliente vê e para onde responde
var LIMITE_RESEND_DIA = 95;                       // grátis: 100 por dia; sobra margem

/**
 * Manda e-mail para cliente. Tenta o Resend (sai de suporte@flowcents.com.br,
 * sem selo); se não houver chave, o limite do dia acabar ou der erro, manda
 * pelo Gmail do suporte com resposta para suporte@flowcents.com.br.
 * opc: { to, subject, htmlBody, body? }
 * Devolve 'resend' ou 'gmail'.
 */
function enviarParaCliente(opc) {
  var prop = PropertiesService.getScriptProperties();
  var chave = prop.getProperty('RESEND_KEY');
  var hoje = Utilities.formatDate(new Date(), 'UTC', 'yyyy-MM-dd');
  var cont = prop.getProperty('RESEND_CONT') || '';
  var usados = cont.indexOf(hoje + ':') === 0 ? Number(cont.split(':')[1]) || 0 : 0;
  if (chave && usados < LIMITE_RESEND_DIA) {
    try {
      var corpo = { from: 'Suporte FlowCents <' + REMETENTE + '>', to: [opc.to], subject: opc.subject, reply_to: REMETENTE };
      if (opc.htmlBody) corpo.html = opc.htmlBody;
      if (opc.body) corpo.text = opc.body;
      var r = UrlFetchApp.fetch('https://api.resend.com/emails', {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { Authorization: 'Bearer ' + chave }, payload: JSON.stringify(corpo)
      });
      var cod = r.getResponseCode();
      if (cod >= 200 && cod < 300) {
        prop.setProperty('RESEND_CONT', hoje + ':' + (usados + 1));
        return 'resend';
      }
      if (cod === 429) prop.setProperty('RESEND_CONT', hoje + ':' + LIMITE_RESEND_DIA);
      console.log('Resend recusou (' + cod + '): ' + r.getContentText().slice(0, 300));
    } catch (err) { console.log('Resend falhou: ' + err); }
  }
  var g = { to: opc.to, subject: opc.subject, name: 'Suporte FlowCents', replyTo: REMETENTE };
  if (opc.htmlBody) g.htmlBody = opc.htmlBody;
  g.body = opc.body || '';
  MailApp.sendEmail(g);
  return 'gmail';
}

/** Teste: manda um e-mail pelo caminho novo para a caixa do suporte. */
function testarEnvio() {
  var via = enviarParaCliente({ to: SUPORTE, subject: 'Teste de envio FlowCents', htmlBody: moldura({ titulo: 'Teste de envio', corpo: '<p>Se este e-mail chegou, o envio pelo suporte@flowcents.com.br está funcionando.</p>' }) });
  console.log('Enviado via: ' + via);
}
var INSTAGRAM = '@flowcents.io';
var ABA = 'Vendas';
var COLUNAS = ['Quando', 'Venda', 'Status', 'Plano', 'Nome', 'E-mail', 'Telefone', 'Código', 'E-mail enviado', 'Dados brutos', 'Cadência'];

function doPost(e) {
  // Relato vindo do app ("Contar um problema"): não usa a chave das vendas e
  // só sabe mandar e-mail para o próprio suporte.
  if (e && e.parameter && e.parameter.acao === 'relato') return receberRelato(e);
  if (e && e.parameter && e.parameter.acao === 'senha') return pedirNovaSenha(e);
  if (e && e.parameter && e.parameter.acao === 'nfce') return lerNotaCompra(e);
  if (e && e.parameter && e.parameter.acao === 'casa') return boasVindasCasa(e);
  var trava = LockService.getScriptLock();
  trava.waitLock(25000);
  try {
    var prop = PropertiesService.getScriptProperties();
    var q = (e && e.parameter) || {};
    if (!prop.getProperty('CHAVE') || q.chave !== prop.getProperty('CHAVE')) return resposta('chave invalida');

    var bruto = (e.postData && e.postData.contents) || '{}';
    var dados;
    try { dados = JSON.parse(bruto); } catch (err) { dados = e.parameter || {}; }

    // Formato da Greenn (docs: webhooks/saleUpdated): currentStatus, sale.id e
    // client.{name,email,cellphone}. O aviso também traz seller e affiliate com
    // e-mail e nome, por isso os campos do cliente são lidos pelo caminho exato.
    // A busca genérica fica só como reserva para outro formato.
    var temCli = !!(dados && dados.client && typeof dados.client === 'object');
    var cli = temCli ? dados.client : {};
    var sal = (dados && typeof dados.sale === 'object' && dados.sale) || {};
    var status = String(dados.currentStatus || sal.status || achar(dados, ['currentStatus', 'status', 'sale_status']) || '').toLowerCase();
    // Com o objeto client presente, nunca cai na busca genérica: ela acharia o
    // e-mail do vendedor e mandaria o código para a pessoa errada.
    var email = String(temCli ? (cli.email || '') : (achar(dados, ['client_email', 'email']) || '')).trim().toLowerCase();
    var nome = String(temCli ? (cli.name || '') : (achar(dados, ['client_name', 'nome']) || '')).trim();
    var fone = String(temCli ? (cli.cellphone || cli.phone || '') : (achar(dados, ['cellphone', 'phone', 'telefone']) || '')).trim();
    var venda = String(sal.id || achar(dados, ['sale_id', 'saleId', 'transaction']) || '');
    var plano = q.plano === 'casal' ? 'casal' : 'individual';

    var aba = abaVendas();
    var pago = /paid|approved|aprovad|pago|complete/.test(status);
    var devolvido = /refund|reembols|chargeback|chargedback|estorn/.test(status);

    if (devolvido) {
      var linhaAntiga = linhaDaVenda(aba, venda, email);
      if (linhaAntiga) {
        var codigoAntigo = aba.getRange(linhaAntiga, 8).getValue();
        aba.getRange(linhaAntiga, 3).setValue('reembolsada');
        if (codigoAntigo) gravarLicenca(codigoAntigo, { reembolsada: true, reembolsadaEm: new Date().toISOString() }, true);
      } else {
        aba.appendRow([new Date(), venda, 'reembolso sem venda', plano, nome, email, fone, '', '', bruto.slice(0, 4000)]);
      }
      return resposta('reembolso registrado');
    }

    if (!pago) {
      aba.appendRow([new Date(), venda, status || 'desconhecido', plano, nome, email, fone, '', '', bruto.slice(0, 4000)]);
      return resposta('ignorado: ' + status);
    }
    if (!email) {
      aba.appendRow([new Date(), venda, 'pago SEM E-MAIL', plano, nome, '', fone, '', '', bruto.slice(0, 4000)]);
      MailApp.sendEmail(SUPORTE, 'FlowCents: venda sem e-mail', 'Chegou uma venda paga sem e-mail do comprador. Veja a planilha.');
      return resposta('sem email');
    }
    // A Greenn pode avisar a mesma venda mais de uma vez: não gera dois códigos.
    if (venda && linhaDaVenda(aba, venda, null)) return resposta('ja entregue');

    var codigo = novoCodigo();
    gravarLicenca(codigo, { plano: plano, email: email, nome: nome, venda: venda, origem: 'greenn', criadaEm: new Date().toISOString() }, false);
    var enviado = 'sim';
    try { enviarEmail(email, nome, codigo, plano); } catch (err) { enviado = 'FALHOU: ' + err; }
    aba.appendRow([new Date(), venda, 'paga', plano, nome, email, fone, codigo, enviado, bruto.slice(0, 4000)]);
    return resposta('ok');
  } catch (err) {
    try { MailApp.sendEmail(SUPORTE, 'FlowCents: erro na entrega da licença', String(err && err.stack || err)); } catch (e2) {}
    return resposta('erro');
  } finally {
    trava.releaseLock();
  }
}

function doGet(e) {
  if (e && e.parameter && e.parameter.acao === 'taxas') return taxasInvestimento();
  return resposta('FlowCents no ar');
}
// Taxas oficiais do Banco Central para o simulador do app. Guarda por 6 horas
// e, se o BC não responder, devolve a última que deu certo.
function taxasInvestimento() {
  var saida = function (o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); };
  var cache = CacheService.getScriptCache();
  var guardado = cache.get('taxas_bc');
  if (guardado) return ContentService.createTextOutput(guardado).setMimeType(ContentService.MimeType.JSON);
  var prop = PropertiesService.getScriptProperties();
  var serie = function (n) {
    var r = null;
    for (var tentativa = 0; tentativa < 3; tentativa++) {
      try { r = UrlFetchApp.fetch('https://api.bcb.gov.br/dados/serie/bcdata.sgs.' + n + '/dados/ultimos/1?formato=json', { muteHttpExceptions: true }); } catch (e) { r = null; }
      if (r && r.getResponseCode() === 200) break;
      Utilities.sleep(800);
    }
    if (!r || r.getResponseCode() !== 200) throw new Error('bc ' + n);
    var d = JSON.parse(r.getContentText())[0];
    return { valor: parseFloat(String(d.valor).replace(',', '.')), data: d.data };
  };
  try {
    var selic = serie(432), cdi = serie(4389), poup = serie(195), ipca = serie(13522);
    var o = { ok: true, selic: selic.valor, cdi: cdi.valor, poupancaMes: poup.valor, ipca12: ipca.valor, data: cdi.data, fonte: 'Banco Central do Brasil' };
    var txt = JSON.stringify(o);
    cache.put('taxas_bc', txt, 21600);
    prop.setProperty('TAXAS_BC', txt);
    return saida(o);
  } catch (err) {
    var ultima = prop.getProperty('TAXAS_BC');
    if (ultima) { var u = JSON.parse(ultima); u.antiga = true; return saida(u); }
    return saida({ ok: false });
  }
}

function resposta(t) { return ContentService.createTextOutput(t); }

// ── Nota do supermercado (NFC-e) ─────────────────────────────────────────
// O app lê o QR code do cupom e manda o endereço para cá. O script busca a
// página pública da Sefaz e devolve mercado, itens e total. Só aceita
// endereços de Sefaz (.gov.br) e nunca devolve o CPF do consumidor.
function lerNotaCompra(e) {
  var saida = function (o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); };
  try {
    var d = {};
    try { d = JSON.parse((e.postData && e.postData.contents) || '{}'); } catch (err) { return saida({ ok: false, erro: 'formato' }); }
    var url = String(d.url || '').trim();
    if (!urlNotaValida(url)) return saida({ ok: false, erro: 'endereco' });
    var cache = CacheService.getScriptCache();
    var n = Number(cache.get('nfce_total') || 0);
    if (n >= 300) return saida({ ok: false, erro: 'limite' });
    cache.put('nfce_total', String(n + 1), 3600);
    var r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': 'Mozilla/5.0' } });
    if (r.getResponseCode() !== 200) return saida({ ok: false, erro: 'sefaz', codigo: r.getResponseCode() });
    var nota = lerHtmlNota(r.getContentText('UTF-8'));
    if (!nota.itens.length) return saida({ ok: false, erro: 'layout' });
    nota.ok = true;
    return saida(nota);
  } catch (err) {
    return saida({ ok: false, erro: 'falha' });
  }
}
function urlNotaValida(url) {
  var m = /^https?:\/\/([a-z0-9.-]+)(\/[^\s]*)?$/i.exec(url);
  if (!m || url.length > 600) return false;
  var host = m[1].toLowerCase();
  return /\.gov\.br$/.test(host) && /(sefaz|fazenda|sef|nfce|nfe|sefin|set)/.test(host);
}
// Lê o layout padrão do portal da NFC-e (tabela "tabResult"), usado por
// Alagoas e pela maioria dos estados.
function lerHtmlNota(h) {
  var limpa = function (t) {
    return String(t || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
      .replace(/&#(\d+);/g, function (m, c) { return String.fromCharCode(Number(c)); })
      .replace(/&([a-zA-Z])(acute|grave|circ|tilde|uml|cedil);/g, function (m, l, k) {
        var t = { acute: '\u0301', grave: '\u0300', circ: '\u0302', tilde: '\u0303', uml: '\u0308', cedil: '\u0327' }[k];
        return (l + t).normalize('NFC');
      })
      .replace(/\s+/g, ' ').trim();
  };
  var num = function (t) { var x = limpa(t).replace(/\./g, '').replace(',', '.'); var v = parseFloat(x); return isNaN(v) ? 0 : v; };
  var pega = function (re, txt) { var m = re.exec(txt); return m ? m[1] : ''; };
  var nota = { mercado: '', cnpj: '', cidade: '', data: '', total: 0, pagamento: '', chave: '', itens: [] };
  var cab = pega(/<div class="txtCenter">([\s\S]*?)<\/div>\s*<\/div>/i, h) || h;
  nota.mercado = limpa(pega(/<div[^>]*class="txtTopo"[^>]*>([\s\S]*?)<\/div>/i, h));
  nota.cnpj = (limpa(pega(/CNPJ:([\s\S]{0,80}?)<\/div>/i, h)).match(/\d[\d.\/-]{13,18}/) || [''])[0].replace(/\D/g, '');
  var endereco = limpa(pega(/CNPJ:[\s\S]*?<\/div>\s*<div class="text">([\s\S]*?)<\/div>/i, h)).split(',').map(function (x) { return x.trim(); }).filter(String);
  if (endereco.length >= 2) nota.cidade = endereco[endereco.length - 2];
  var linhas = h.split(/<tr id="Item \+ \d+"/i).slice(1);
  linhas.forEach(function (l) {
    var nome = limpa(pega(/<span class="txtTit"[^>]*>([\s\S]*?)<\/span>/i, l));
    if (!nome) return;
    nota.itens.push({
      nome: nome.slice(0, 80),
      cod: limpa(pega(/<span class="RCod"[^>]*>([\s\S]*?)<\/span>/i, l)).replace(/\D/g, '').slice(0, 20),
      qtd: num(pega(/<span class="Rqtd"[^>]*>[\s\S]*?<\/strong>([\s\S]*?)<\/span>/i, l)) || 1,
      un: limpa(pega(/<span class="RUN"[^>]*>[\s\S]*?<\/strong>([\s\S]*?)<\/span>/i, l)).replace(/\d+$/, '').slice(0, 6),
      unit: num(pega(/<span class="RvlUnit"[^>]*>[\s\S]*?<\/strong>([\s\S]*?)<\/span>/i, l)),
      valor: num(pega(/<span class="valor"[^>]*>([\s\S]*?)<\/span>/i, l))
    });
  });
  nota.total = num(pega(/Valor a pagar R\$:[\s\S]*?<span class="totalNumb[^"]*"[^>]*>([\s\S]*?)<\/span>/i, h));
  nota.pagamento = limpa(pega(/<div id="linhaTotal"[^>]*>\s*<label class="tx"[^>]*>([\s\S]*?)<\/label>/i, h)).slice(0, 40);
  var em = /Emiss[aã]o:\s*<\/strong>\s*(\d{2})\/(\d{2})\/(\d{4})/i.exec(h) || /(\d{2})\/(\d{2})\/(\d{4})\s+\d{2}:\d{2}:\d{2}/.exec(h);
  if (em) nota.data = em[3] + '-' + em[2] + '-' + em[1];
  nota.chave = limpa(pega(/<span class="chave"[^>]*>([\s\S]*?)<\/span>/i, h)).replace(/\D/g, '').slice(0, 44);
  if (!nota.total) nota.total = Math.round(nota.itens.reduce(function (s, i) { return s + i.valor; }, 0) * 100) / 100;
  return nota;
}

// Relatos do app. Vão para o e-mail do suporte (com "responder" apontando para
// quem escreveu) e ficam guardados na aba Relatos. Limite contra abuso: 5 por
// e-mail por hora e 60 no total por hora.
function receberRelato(e) {
  try {
    var d = {};
    try { d = JSON.parse((e.postData && e.postData.contents) || '{}'); } catch (err) { return resposta('formato invalido'); }
    var texto = String(d.texto || '').slice(0, 8000).trim();
    if (texto.length < 3) return resposta('vazio');
    var email = String(d.email || '').trim().toLowerCase().slice(0, 120);
    if (email && !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) email = '';
    var nome = String(d.nome || '').replace(/[<>\r\n]/g, ' ').slice(0, 80).trim();
    var cache = CacheService.getScriptCache();
    var chaveTotal = 'relatos_total', chaveQuem = 'relatos_' + (email || 'anonimo');
    var total = Number(cache.get(chaveTotal) || 0), quem = Number(cache.get(chaveQuem) || 0);
    if (total >= 60 || quem >= 5) return resposta('limite');
    cache.put(chaveTotal, String(total + 1), 3600);
    cache.put(chaveQuem, String(quem + 1), 3600);

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var aba = ss.getSheetByName('Relatos') || ss.insertSheet('Relatos');
    if (aba.getLastRow() === 0) { aba.appendRow(['Quando', 'Nome', 'E-mail', 'Relato']); aba.setFrozenRows(1); }
    aba.appendRow([new Date(), nome, email, texto]);

    var opc = { to: SUPORTE, subject: 'FlowCents: relato' + (nome ? ' de ' + nome : ''), body: (nome ? 'De: ' + nome + (email ? ' <' + email + '>' : '') + '\n\n' : '') + texto, name: 'Relatos FlowCents' };
    if (email) opc.replyTo = email;
    MailApp.sendEmail(opc);
    return resposta('ok');
  } catch (err) {
    return resposta('erro');
  }
}

// Procura a primeira chave com um desses nomes, em qualquer nível do JSON.
function achar(obj, nomes) {
  for (var n = 0; n < nomes.length; n++) {
    var v = acharUm(obj, nomes[n], 0);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return '';
}
function acharUm(obj, nome, nivel) {
  if (!obj || typeof obj !== 'object' || nivel > 6) return undefined;
  if (Object.prototype.hasOwnProperty.call(obj, nome) && typeof obj[nome] !== 'object') return obj[nome];
  for (var k in obj) {
    var v = acharUm(obj[k], nome, nivel + 1);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

function abaVendas() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var aba = ss.getSheetByName(ABA) || ss.insertSheet(ABA);
  if (aba.getLastRow() === 0) { aba.appendRow(COLUNAS); aba.setFrozenRows(1); }
  return aba;
}
function linhaDaVenda(aba, venda, email) {
  var v = aba.getDataRange().getValues();
  for (var i = v.length - 1; i >= 1; i--) {
    if (!v[i][7]) continue;
    if (venda && String(v[i][1]) === String(venda)) return i + 1;
    if (!venda && email && String(v[i][5]) === email) return i + 1;
  }
  return 0;
}

// Sem 0, O, 1 e I para ninguém errar ao digitar.
function novoCodigo() {
  var letras = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', c = 'FC';
  for (var i = 0; i < 10; i++) c += letras.charAt(Math.floor(Math.random() * letras.length));
  return c;
}

// ── Firebase ─────────────────────────────────────────────────────────────
function tokenFirebase(escopo) {
  escopo = escopo || 'https://www.googleapis.com/auth/datastore';
  var chaveCache = escopo.indexOf('datastore') >= 0 ? 'tok' : 'tok_' + escopo.split('/').pop();
  var cache = CacheService.getScriptCache();
  var salvo = cache.get(chaveCache);
  if (salvo) return salvo;
  var sa = JSON.parse(PropertiesService.getScriptProperties().getProperty('SERVICE_ACCOUNT'));
  var agora = Math.floor(Date.now() / 1000);
  var b64 = function (o) { return Utilities.base64EncodeWebSafe(JSON.stringify(o)).replace(/=+$/, ''); };
  var base = b64({ alg: 'RS256', typ: 'JWT' }) + '.' + b64({
    iss: sa.client_email, scope: escopo,
    aud: 'https://oauth2.googleapis.com/token', iat: agora, exp: agora + 3600
  });
  var assinatura = Utilities.base64EncodeWebSafe(Utilities.computeRsaSha256Signature(base, sa.private_key)).replace(/=+$/, '');
  var r = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
    method: 'post',
    payload: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: base + '.' + assinatura }
  });
  var tok = JSON.parse(r.getContentText()).access_token;
  cache.put(chaveCache, tok, 3000);
  PropertiesService.getScriptProperties().setProperty('PROJETO', sa.project_id);
  return tok;
}
function gravarLicenca(codigo, campos, atualizar) {
  var tok = tokenFirebase();
  var projeto = PropertiesService.getScriptProperties().getProperty('PROJETO');
  var fields = {}, mascara = [];
  for (var k in campos) {
    fields[k] = typeof campos[k] === 'boolean' ? { booleanValue: campos[k] } : { stringValue: String(campos[k]) };
    mascara.push('updateMask.fieldPaths=' + k);
  }
  var url = 'https://firestore.googleapis.com/v1/projects/' + projeto + '/databases/(default)/documents/licencas/' + codigo;
  url += atualizar ? '?' + mascara.join('&') : '?currentDocument.exists=false';
  UrlFetchApp.fetch(url, {
    method: 'patch', contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + tok }, payload: JSON.stringify({ fields: fields })
  });
}

// ── Visual dos e-mails ───────────────────────────────────────────────────
// Um molde só para todos: faixa escura com a marca, título grande, corpo em
// cartão branco, botão verde e rodapé. Tudo em tabela e estilo na própria
// etiqueta, que é o que Gmail, Outlook e celular entendem.
var SITE = 'https://flowcents.com.br';
var COR = { noite: '#070b12', tinta: '#0b1220', verde: '#2BC598', menta: '#2ee6ad', azul: '#4f9eff', fundo: '#eef1ee', apoio: '#5f6b76', linha: '#e1e6e3', peca: '#f3f6f4' };
function moldura(o) {
  var botao = o.botao ? '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:26px 0 6px"><tr><td bgcolor="' + COR.verde + '" style="border-radius:999px;background:linear-gradient(135deg,' + COR.verde + ',' + COR.azul + ')">' +
    '<a href="' + (o.link || APP_URL) + '" style="display:inline-block;padding:14px 28px;font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:bold;color:' + COR.noite + ';text-decoration:none">' + o.botao + '</a></td></tr></table>' : '';
  return '<div style="margin:0;padding:0;background:' + COR.fundo + '">' +
    '<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:' + COR.fundo + '">' + (o.previa || '') + '</div>' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="' + COR.fundo + '" style="background:' + COR.fundo + '"><tr><td align="center" style="padding:24px 12px">' +
    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;border-radius:22px;overflow:hidden;background:#ffffff">' +
    // faixa da marca
    '<tr><td bgcolor="' + COR.noite + '" style="background:' + COR.noite + ';padding:26px 30px 0">' +
      '<table role="presentation" cellpadding="0" cellspacing="0"><tr>' +
      '<td style="padding-right:10px"><img src="' + SITE + '/icon-192.png" width="34" height="34" alt="" style="display:block;border-radius:9px"></td>' +
      '<td style="font-family:Arial,Helvetica,sans-serif;font-size:19px;font-weight:bold;color:#ffffff">Flow<span style="color:' + COR.menta + '">Cents</span></td>' +
      '</tr></table></td></tr>' +
    '<tr><td bgcolor="' + COR.noite + '" style="background:' + COR.noite + ';padding:26px 30px 30px">' +
      (o.selo ? '<div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:bold;letter-spacing:1.5px;color:' + COR.menta + ';text-transform:uppercase;margin-bottom:10px">' + o.selo + '</div>' : '') +
      '<div style="font-family:Arial,Helvetica,sans-serif;font-size:27px;line-height:1.2;font-weight:bold;color:#ffffff">' + o.titulo + '</div>' +
    '</td></tr>' +
    '<tr><td height="5" style="height:5px;line-height:5px;font-size:0;background:' + COR.verde + ';background:linear-gradient(90deg,' + COR.verde + ',' + COR.azul + ')">&nbsp;</td></tr>' +
    // corpo
    '<tr><td style="padding:30px 30px 8px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.65;color:' + COR.tinta + '">' + o.corpo + botao + '</td></tr>' +
    '<tr><td style="padding:18px 30px 30px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.6;color:' + COR.tinta + '">Um abraço,<br><b>Suporte FlowCents</b></td></tr>' +
    // rodapé
    '<tr><td bgcolor="' + COR.peca + '" style="background:' + COR.peca + ';border-top:1px solid ' + COR.linha + ';padding:20px 30px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;color:' + COR.apoio + '">' +
      'Dúvida? É só responder este e-mail. A gente lê tudo.<br>' +
      '<a href="' + SITE + '" style="color:' + COR.apoio + '">flowcents.com.br</a> &nbsp;·&nbsp; <a href="https://www.instagram.com/flowcents.io/" style="color:' + COR.apoio + '">' + INSTAGRAM + '</a>' +
      (o.rodape ? '<br><br>' + o.rodape : '') +
    '</td></tr>' +
    '</table></td></tr></table></div>';
}
function paragrafos(lista) {
  return lista.map(function (t) { return /^<(ol|ul|table|div)/.test(t) ? t : '<p style="margin:0 0 16px">' + t + '</p>'; }).join('');
}
function listaNumerada(itens) {
  return '<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 18px">' + itens.map(function (t, i) {
    return '<tr><td valign="top" style="padding:0 12px 12px 0"><div style="width:26px;height:26px;line-height:26px;border-radius:13px;background:' + COR.verde + ';color:' + COR.noite + ';font-family:Arial,Helvetica,sans-serif;font-size:13px;font-weight:bold;text-align:center">' + (i + 1) + '</div></td>' +
      '<td valign="top" style="padding:2px 0 12px;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.55;color:' + COR.tinta + '">' + t + '</td></tr>';
  }).join('') + '</table>';
}
function destaque(t) {
  return '<div style="margin:4px 0 18px;padding:16px 18px;border-radius:14px;background:' + COR.noite + ';font-family:Arial,Helvetica,sans-serif;font-size:17px;font-weight:bold;color:#ffffff">' + t + '</div>';
}

// ── Painel do dono ───────────────────────────────────────────────────────
// Aba "Painel" desta planilha, que só a conta do suporte vê: resumo no topo e
// uma linha por usuário. Atualiza a cada hora depois de instalarPainel().
function instalarPainel() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'atualizarPainel') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('atualizarPainel').timeBased().everyHours(1).create();
  atualizarPainel();
}
function atualizarPainel() {
  var hoje = Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'yyyy-MM-dd');
  var users = _usuariosFirestore(['email', 'nome', 'sobrenome', 'celular', 'uf', 'cidade', 'instagram', 'profissao', 'criadoEm', 'ultimoAcesso', 'casaId']);
  var vendas = abaVendas().getDataRange().getValues().slice(1);
  var porEmail = {};
  vendas.forEach(function (v) { var e = String(v[5] || '').toLowerCase(); if (e) porEmail[e] = { status: String(v[2]), plano: String(v[3]), quando: v[0] instanceof Date ? Utilities.formatDate(v[0], 'America/Sao_Paulo', 'yyyy-MM-dd') : String(v[0]).slice(0, 10) }; });
  var linhas = users.map(function (u) {
    var v = porEmail[String(u.email || '').toLowerCase()] || {};
    var dias = u.ultimoAcesso ? _dias(u.ultimoAcesso, hoje) : '';
    var situacao = dias === '' ? 'nunca abriu' : dias <= 7 ? 'ativo' : dias <= 30 ? 'esfriando' : 'parado';
    return [((u.nome || '') + ' ' + (u.sobrenome || '')).trim(), u.email, u.celular, u.cidade + (u.uf ? '/' + u.uf : ''), u.instagram, u.profissao,
      String(u.criadoEm).slice(0, 10), String(u.ultimoAcesso).slice(0, 10), dias, situacao, v.plano || '', v.status || '', v.quando || '', u.casaId ? 'sim' : ''];
  }).sort(function (a, b) { return String(b[7]).localeCompare(String(a[7])); });
  var conta = function (f) { return linhas.filter(f).length; };
  var pagas = vendas.filter(function (v) { return String(v[2]) === 'paga'; }), reemb = vendas.filter(function (v) { return /reemb|refund/i.test(String(v[2])); });
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var aba = ss.getSheetByName('Painel') || ss.insertSheet('Painel', 0);
  aba.clear();
  var resumo = [
    ['Atualizado em', Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'dd/MM/yyyy HH:mm')],
    ['Contas criadas', linhas.length],
    ['Ativos (abriram nos últimos 7 dias)', conta(function (l) { return l[9] === 'ativo'; })],
    ['Esfriando (8 a 30 dias)', conta(function (l) { return l[9] === 'esfriando'; })],
    ['Parados (mais de 30 dias)', conta(function (l) { return l[9] === 'parado'; })],
    ['Vendas pagas', pagas.length],
    ['Plano casal', pagas.filter(function (v) { return /casal/i.test(String(v[3])); }).length],
    ['Plano individual', pagas.filter(function (v) { return /individual/i.test(String(v[3])); }).length],
    ['Reembolsos', reemb.length],
    ['Vendas nos últimos 7 dias', pagas.filter(function (v) { return v[0] instanceof Date && (Date.now() - v[0].getTime()) < 7 * 86400000; }).length]
  ];
  aba.getRange(1, 1, resumo.length, 2).setValues(resumo);
  aba.getRange(1, 1, resumo.length, 1).setFontWeight('bold');
  var cab = ['Nome', 'E-mail', 'Celular', 'Cidade', 'Instagram', 'Profissão', 'Criou a conta', 'Último acesso', 'Dias sem abrir', 'Situação', 'Plano', 'Status da compra', 'Data da compra', 'Em uma casa'];
  var ini = resumo.length + 2;
  aba.getRange(ini, 1, 1, cab.length).setValues([cab]).setFontWeight('bold').setBackground('#070b12').setFontColor('#ffffff');
  if (linhas.length) aba.getRange(ini + 1, 1, linhas.length, cab.length).setValues(linhas);
  aba.setFrozenRows(ini);
  aba.autoResizeColumns(1, cab.length);
}

// ── E-mails de relacionamento (desligados até aprovação) ─────────────────
// Rode instalarRelacionamento() uma vez para ligar. Todo dia às 10h o script
// manda: (1) e-mail para quem sumiu há 10 dias ou mais, uma vez a cada 30
// dias, até 90 dias de sumiço; (2) parabéns pelo aniversário de cadastro;
// (3) a newsletter da vez, lida da aba "Newsletter" da planilha, respeitando
// o limite diário do envio.
function instalarRelacionamento() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'rotinaRelacionamento') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('rotinaRelacionamento').timeBased().everyDays(1).atHour(10).inTimezone('America/Sao_Paulo').create();
}
function desligarRelacionamento() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'rotinaRelacionamento') ScriptApp.deleteTrigger(t); });
}
function _usuariosFirestore(campos) {
  var tok = tokenFirebase();
  var projeto = PropertiesService.getScriptProperties().getProperty('PROJETO');
  var base = 'https://firestore.googleapis.com/v1/projects/' + projeto + '/databases/(default)/documents/users?pageSize=300' + campos.map(function (c) { return '&mask.fieldPaths=' + c; }).join('');
  var lista = [], pagina = '';
  do {
    var r = JSON.parse(UrlFetchApp.fetch(base + (pagina ? '&pageToken=' + pagina : ''), { headers: { Authorization: 'Bearer ' + tok } }).getContentText());
    (r.documents || []).forEach(function (d) { var f = d.fields || {}, o = { uid: d.name.split('/').pop() }; campos.forEach(function (c) { o[c] = f[c] ? (f[c].stringValue || f[c].timestampValue || '') : ''; }); lista.push(o); });
    pagina = r.nextPageToken || '';
  } while (pagina);
  return lista;
}
function _marcarUsuario(uid, campo, valor) {
  var projeto = PropertiesService.getScriptProperties().getProperty('PROJETO');
  var fields = {}; fields[campo] = { stringValue: valor };
  UrlFetchApp.fetch('https://firestore.googleapis.com/v1/projects/' + projeto + '/databases/(default)/documents/users/' + uid + '?updateMask.fieldPaths=' + campo, {
    method: 'patch', contentType: 'application/json', muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + tokenFirebase() }, payload: JSON.stringify({ fields: fields })
  });
}
function _dias(iso, hoje) { return Math.floor((Date.parse(hoje) - Date.parse(String(iso).slice(0, 10))) / 86400000); }
function emailSumido(email, nome, dias) {
  var oi = '<p style="margin:0 0 16px">' + (nome ? 'Oi, ' + nome + ', tudo bem?' : 'Oi, tudo bem?') + '</p>';
  return enviarParaCliente({ to: email, subject: 'As contas continuaram chegando. Você sumiu 😅', htmlBody: moldura({
    selo: 'Saudade', titulo: 'As contas continuaram<br>chegando. Você sumiu.', previa: 'Dois minutos e o mês volta a fazer sentido.', botao: 'Voltar para o FlowCents',
    corpo: oi + paragrafos([
      'Faz ' + dias + ' dias que você não abre o FlowCents. Acontece: a vida aperta, o celular enche de coisa, e anotar gasto vai pro fim da fila.',
      'Só que os boletos não tiram férias. Então aqui vai um jeito rápido de voltar sem culpa:',
      listaNumerada(['Abra o app e lance só o que você lembra. Não precisa ser perfeito.', 'Confira em <b>Finanças</b> o que vence nos próximos dias.', 'Olhe o <b>saldo do mês</b>: em 2 minutos você sabe onde está pisando.']),
      'Se parou porque algo travou ou ficou confuso, responda este e-mail com uma linha. A gente lê e resolve.'
    ]),
    rodape: 'Você recebe este e-mail porque tem conta no FlowCents. Se não quiser mais receber, é só responder com a palavra sair.'
  }) });
}
function emailAniversarioCadastro(email, nome, anos) {
  var oi = '<p style="margin:0 0 16px">' + (nome ? 'Oi, ' + nome + ', tudo bem?' : 'Oi, tudo bem?') + '</p>';
  return enviarParaCliente({ to: email, subject: (anos > 1 ? anos + ' anos' : '1 ano') + ' de FlowCents 🎉', htmlBody: moldura({
    selo: 'Aniversário de casa', titulo: (anos > 1 ? anos + ' anos' : '1 ano') + ' de contas<br>no lugar.', previa: 'Hoje faz ' + (anos > 1 ? anos + ' anos' : '1 ano') + ' que você chegou.', botao: 'Abrir o FlowCents',
    corpo: oi + paragrafos([
      'Hoje faz ' + (anos > 1 ? anos + ' anos' : 'um ano') + ' que você criou a sua conta no FlowCents. Obrigado por confiar o dinheiro da sua casa a um app feito por pouca gente.',
      'Um bom jeito de comemorar: abra a tela de <b>Gráficos</b> e compare este mês com o mesmo mês do ano passado. Às vezes a gente só percebe o quanto melhorou quando olha para trás.',
      'Se o app te ajudou, conte para alguém que vive esquecendo boleto. Se algo te irrita nele, responda este e-mail. As duas coisas ajudam muito.'
    ]),
    rodape: 'Você recebe este e-mail porque tem conta no FlowCents. Se não quiser mais receber, é só responder com a palavra sair.'
  }) });
}
// Newsletter: na aba "Newsletter", cada linha é uma edição (Data, Assunto,
// Título, Texto, Enviados). Na data marcada, manda para quem ainda não
// recebeu, até o limite do dia, e continua no dia seguinte.
function _abaNewsletter() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var aba = ss.getSheetByName('Newsletter') || ss.insertSheet('Newsletter');
  if (aba.getLastRow() === 0) { aba.appendRow(['Data (aaaa-mm-dd)', 'Assunto', 'Título', 'Texto (um parágrafo por linha)', 'Enviados (não mexer)']); aba.setFrozenRows(1); }
  return aba;
}

// ── Metas: e-mail de virada de ano (31/12) e resumo do mês (dia 1) ───────
// Desligado até aprovação: só roda dentro de rotinaRelacionamento.
function _fsValor(v) {
  if (!v) return null;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.integerValue !== undefined) return Number(v.integerValue);
  if (v.doubleValue !== undefined) return Number(v.doubleValue);
  if (v.booleanValue !== undefined) return v.booleanValue;
  if (v.nullValue !== undefined) return null;
  if (v.arrayValue) return (v.arrayValue.values || []).map(_fsValor);
  if (v.mapValue) { var o = {}, f = v.mapValue.fields || {}; Object.keys(f).forEach(function (k) { o[k] = _fsValor(f[k]); }); return o; }
  return null;
}
function _brlEmail(v) { return 'R$ ' + Number(v || 0).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.'); }
function _guardadoMeta(g) { return (Number(g.inicial) || 0) + (g.aportes || []).reduce(function (s, a) { return s + (Number(a.valor) || 0); }, 0); }
function _mesesAte(de, ate) { var a = de.split('-').map(Number), b = ate.split('-').map(Number); return (b[0] - a[0]) * 12 + (b[1] - a[1]); }
function rotinaMetas(users, hoje) {
  var anoNovo = hoje.slice(5) === '12-31', virada = hoje.slice(8) === '01';
  if (!anoNovo && !virada) return 0;
  var chave = anoNovo ? 'ano-' + hoje.slice(0, 4) : hoje.slice(0, 7);
  var mesPassado = Utilities.formatDate(new Date(new Date(hoje + 'T12:00:00').getTime() - 5 * 864e5), 'America/Sao_Paulo', 'yyyy-MM');
  var mesAtual = hoje.slice(0, 7), casas = {}, enviados = 0;
  users.forEach(function (u) {
    if (!u.email || u.sairEmails || u.casaId === '' || u.metasEmail === chave || enviados >= 80) return;
    try {
      var doc = _docFirestore('users/' + u.uid), off = (_fsValor(doc && doc.fields && doc.fields.avisosOff) || []);
      if (off.indexOf('metas') >= 0) return;
      if (!(u.casaId in casas)) { var c = _docFirestore('casas/' + u.casaId); casas[u.casaId] = (_fsValor(c && c.fields && c.fields.objetivos) || []).filter(function (g) { return g && !g.concluido && g.alvo > 0; }); }
      var metas = casas[u.casaId];
      if (!metas.length) return;
      var nome = (u.nome || '').split(' ')[0];
      var linhas = metas.map(function (g) {
        var tem = _guardadoMeta(g), pct = Math.min(100, Math.floor(tem / g.alvo * 100));
        var noMes = (g.aportes || []).filter(function (a) { return String(a.data).slice(0, 7) === mesPassado; }).reduce(function (s, a) { return s + (Number(a.valor) || 0); }, 0);
        var n = g.prazo ? Math.max(1, _mesesAte(mesAtual, g.prazo)) : 0, falta = Math.max(0, g.alvo - tem);
        var extra = anoNovo
          ? (n && falta > 0 ? 'Para chegar no prazo: ' + _brlEmail(falta / n) + ' por mês.' : falta > 0 ? 'Falta ' + _brlEmail(falta) + '.' : 'Valor atingido!')
          : (noMes > 0 ? 'Guardou ' + _brlEmail(noMes) + ' no mês passado.' : 'Nada guardado no mês passado.') + (n && falta > 0 ? ' O prazo pede ' + _brlEmail(falta / n) + ' por mês.' : '');
        return '<div style="margin:0 0 12px;padding:14px 16px;border-radius:14px;background:' + COR.peca + ';border:1px solid ' + COR.linha + ';font-family:Arial,Helvetica,sans-serif">' +
          '<div style="font-size:15px;font-weight:bold;color:' + COR.tinta + '">' + (g.icone || '🎯') + ' ' + String(g.nome || 'Meta').replace(/[<>&]/g, '') + '</div>' +
          '<div style="font-size:13px;color:' + COR.apoio + ';margin-top:4px">' + _brlEmail(tem) + ' de ' + _brlEmail(g.alvo) + ' · <b style="color:' + COR.verde + '">' + pct + '%</b></div>' +
          '<div style="height:8px;border-radius:8px;background:#e1e6e3;margin-top:8px;overflow:hidden"><div style="height:8px;width:' + pct + '%;background:' + COR.verde + '"></div></div>' +
          '<div style="font-size:12px;color:' + COR.apoio + ';margin-top:8px">' + extra + '</div></div>';
      }).join('');
      var total = metas.reduce(function (s, g) { return s + _guardadoMeta(g); }, 0);
      var oi = '<p style="margin:0 0 16px">' + (nome ? 'Oi, ' + nome + ', tudo bem?' : 'Oi, tudo bem?') + '</p>';
      var ano = Number(hoje.slice(0, 4));
      var o = anoNovo ? {
        assunto: 'Suas metas para ' + (ano + 1) + ' já começaram 🎆', selo: 'Feliz ano novo', titulo: 'O ano vira.<br>As metas continuam.', previa: 'Você entra em ' + (ano + 1) + ' com ' + _brlEmail(total) + ' guardados.',
        corpo: oi + paragrafos(['Enquanto todo mundo promete que "ano que vem vai ser diferente", você já tem ' + _brlEmail(total) + ' guardados nas suas metas. Isso não é promessa, é prova.', 'Olha onde cada uma está:']) + linhas + paragrafos(['Uma dica para janeiro: guarde no dia que o dinheiro cai, não no fim do mês. O que sobra no fim do mês costuma ser zero. Feliz ' + (ano + 1) + '!'])
      } : {
        assunto: 'Como suas metas fecharam o mês 🎯', selo: 'Resumo das metas', titulo: 'Suas metas<br>no fim do mês.', previa: 'Somando tudo, ' + _brlEmail(total) + ' guardados.',
        corpo: oi + paragrafos(['Mês novo, hora de conferir. Somando tudo, você tem ' + _brlEmail(total) + ' guardados nas metas.']) + linhas + paragrafos(['Abra a aba Metas para ver a previsão de cada uma e onde dá para apertar um pouco.'])
      };
      enviarParaCliente({ to: u.email, subject: o.assunto, htmlBody: moldura({ selo: o.selo, titulo: o.titulo, previa: o.previa, corpo: o.corpo, botao: 'Abrir minhas metas',
        rodape: 'Você recebe este e-mail porque tem metas no FlowCents. Para não receber mais, desligue em Ajustes > Lembretes ou responda com a palavra sair.' }) });
      _marcarUsuario(u.uid, 'metasEmail', chave); enviados++;
    } catch (err) { console.warn('metas ' + u.uid + ': ' + err); }
  });
  return enviados;
}
function rotinaRelacionamento() {
  var hoje = Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'yyyy-MM-dd');
  var users = _usuariosFirestore(['email', 'nome', 'ultimoAcesso', 'criadoEm', 'sumidoEmail', 'cadastroParabens', 'sairEmails', 'casaId', 'metasEmail']);
  var enviados = 0, LIMITE = 80;
  try { enviados += rotinaMetas(users, hoje); } catch (err) { console.warn('metas: ' + err); }
  users.forEach(function (u) {
    if (!u.email || u.sairEmails || enviados >= LIMITE) return;
    var nome = (u.nome || '').split(' ')[0];
    try {
      if (u.ultimoAcesso) {
        var d = _dias(u.ultimoAcesso, hoje);
        if (d >= 10 && d <= 90 && (!u.sumidoEmail || _dias(u.sumidoEmail, hoje) >= 30)) { emailSumido(u.email, nome, d); _marcarUsuario(u.uid, 'sumidoEmail', hoje); enviados++; return; }
      }
      if (u.criadoEm && String(u.criadoEm).slice(5, 10) === hoje.slice(5) && String(u.criadoEm).slice(0, 4) < hoje.slice(0, 4) && u.cadastroParabens !== hoje.slice(0, 4)) {
        emailAniversarioCadastro(u.email, nome, Number(hoje.slice(0, 4)) - Number(String(u.criadoEm).slice(0, 4)));
        _marcarUsuario(u.uid, 'cadastroParabens', hoje.slice(0, 4)); enviados++;
      }
    } catch (err) { console.warn('relacionamento ' + u.uid + ': ' + err); }
  });
  var aba = _abaNewsletter(), v = aba.getDataRange().getValues();
  for (var i = 1; i < v.length && enviados < LIMITE; i++) {
    var data = v[i][0] instanceof Date ? Utilities.formatDate(v[i][0], 'America/Sao_Paulo', 'yyyy-MM-dd') : String(v[i][0]);
    if (!data || data > hoje || !v[i][1] || !v[i][3]) continue;
    var ja = String(v[i][4] || '').split(',').filter(String);
    var feitos = {}; ja.forEach(function (x) { feitos[x] = true; });
    users.forEach(function (u) {
      if (!u.email || u.sairEmails || feitos[u.uid] || enviados >= LIMITE) return;
      try {
        enviarParaCliente({ to: u.email, subject: String(v[i][1]), htmlBody: moldura({
          selo: 'FlowCents News', titulo: String(v[i][2] || v[i][1]), previa: String(v[i][3]).split('\n')[0].slice(0, 90),
          corpo: '<p style="margin:0 0 16px">' + ((u.nome || '').split(' ')[0] ? 'Oi, ' + (u.nome || '').split(' ')[0] + ', tudo bem?' : 'Oi, tudo bem?') + '</p>' + paragrafos(String(v[i][3]).split('\n').filter(String)),
          botao: 'Abrir o FlowCents', rodape: 'Você recebe esta newsletter porque tem conta no FlowCents. Se não quiser mais receber, é só responder com a palavra sair.'
        }) });
        ja.push(u.uid); enviados++;
      } catch (err) { console.warn('newsletter ' + u.uid + ': ' + err); }
    });
    aba.getRange(i + 1, 5).setValue(ja.join(','));
  }
  Logger.log('Relacionamento: ' + enviados + ' e-mails');
}

// ── Boas-vindas de quem entra na casa pelo convite ───────────────────────
// O app chama logo depois que a pessoa entra. O script confere o login dela
// (token do Firebase), confere no banco que ela é mesmo membro da casa, acha
// quem convidou e manda o e-mail uma vez só. Sem isso, qualquer um poderia
// usar este endereço para mandar e-mail a estranhos.
var FIREBASE_API_KEY = 'AIzaSyBEUjQj74kdNkspZp46WxmtDwLZAjAjrw0';
function _docFirestore(caminho) {
  var projeto = PropertiesService.getScriptProperties().getProperty('PROJETO');
  var tok = tokenFirebase();
  if (!projeto) projeto = PropertiesService.getScriptProperties().getProperty('PROJETO');
  var r = UrlFetchApp.fetch('https://firestore.googleapis.com/v1/projects/' + projeto + '/databases/(default)/documents/' + caminho,
    { headers: { Authorization: 'Bearer ' + tok }, muteHttpExceptions: true });
  return r.getResponseCode() === 200 ? JSON.parse(r.getContentText()) : null;
}
function _campo(doc, nome) { var f = doc && doc.fields && doc.fields[nome]; return f ? (f.stringValue || f.timestampValue || '') : ''; }
function boasVindasCasa(e) {
  try {
    var d = {};
    try { d = JSON.parse((e.postData && e.postData.contents) || '{}'); } catch (err) { return resposta('formato'); }
    var casaId = String(d.casaId || '').replace(/[^\w-]/g, '').slice(0, 64);
    if (!d.idToken || !casaId) return resposta('faltou');
    var r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ idToken: String(d.idToken) })
    });
    if (r.getResponseCode() !== 200) return resposta('login');
    var conta = (JSON.parse(r.getContentText()).users || [])[0];
    if (!conta || !conta.email) return resposta('login');
    var uid = conta.localId, email = conta.email;
    var membro = _docFirestore('casas/' + casaId + '/membros/' + uid);
    if (!membro) return resposta('nao-membro');
    if (_campo(membro, 'boasVindas')) return resposta('ja-enviado');
    var desde = Date.parse(_campo(membro, 'desde'));
    if (!(desde > Date.now() - 2 * 86400000)) return resposta('antigo');
    var casa = _docFirestore('casas/' + casaId);
    var membros = ((casa && casa.fields && casa.fields.membros && casa.fields.membros.arrayValue && casa.fields.membros.arrayValue.values) || []).map(function (v) { return v.stringValue; });
    var outro = membros.filter(function (m) { return m && m !== uid; })[0];
    var eu = _docFirestore('users/' + uid), dono = outro ? _docFirestore('users/' + outro) : null;
    var nome = (_campo(eu, 'nome') || '').split(' ')[0];
    var quem = (_campo(dono, 'nome') || '').split(' ')[0];
    emailBoasVindasCasa(email, nome, quem);
    // Marca para não repetir. A conta de serviço passa por cima das regras.
    var projeto = PropertiesService.getScriptProperties().getProperty('PROJETO');
    UrlFetchApp.fetch('https://firestore.googleapis.com/v1/projects/' + projeto + '/databases/(default)/documents/casas/' + casaId + '/membros/' + uid + '?updateMask.fieldPaths=boasVindas', {
      method: 'patch', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + tokenFirebase() }, payload: JSON.stringify({ fields: { boasVindas: { stringValue: new Date().toISOString() } } })
    });
    return resposta('ok');
  } catch (err) {
    try { MailApp.sendEmail(SUPORTE, 'FlowCents: erro nas boas-vindas da casa', String(err && err.stack || err)); } catch (e2) {}
    return resposta('erro');
  }
}
function emailBoasVindasCasa(email, nome, quem) {
  var oi = '<p style="margin:0 0 16px">' + (nome ? 'Oi, ' + nome + ', tudo bem?' : 'Oi, tudo bem?') + '</p>';
  var corpo = oi + paragrafos([
    (quem ? '<b>' + quem + '</b> te chamou' : 'Você foi chamado') + ' para a casa no FlowCents. A partir de hoje vocês dois enxergam a mesma vida financeira, cada um no seu celular.',
    'Na prática, muda isto:',
    listaNumerada([
      'As contas a pagar são as mesmas para os dois. Quem pagar marca, e o outro já vê na hora.',
      'O que cada um lança cai no mesmo mês. Acabou o "quanto você gastou?" no fim do mês.',
      'A lista de compras é uma só. Quem estiver no mercado vê o que falta, e a nota lida entra na comparação dos mercados.'
    ]),
    'Dinheiro é um dos assuntos que mais rendem discussão em casa. Aqui a ideia é o contrário: os dois olhando o mesmo número, sem surpresa e sem planilha perdida no celular de alguém.',
    'Primeiro passo: em <b>Mais</b>, depois <b>Ajustes</b>, ligue os lembretes. Assim o seu celular também avisa antes de a conta vencer, e ' + (quem ? quem : 'a outra pessoa') + ' deixa de ser o único despertador da casa.'
  ]);
  var html = moldura({
    selo: 'Casa nova', titulo: 'Agora vocês são<br>dois no FlowCents.', previa: (quem ? quem + ' te chamou para a casa.' : 'Você entrou na casa.') + ' Agora os dois veem as mesmas contas.',
    corpo: corpo, botao: 'Abrir o FlowCents'
  });
  return enviarParaCliente({ to: email, subject: quem ? quem + ' te chamou para a casa no FlowCents' : 'Você entrou na casa no FlowCents', htmlBody: html });
}

// ── E-mail ───────────────────────────────────────────────────────────────
function enviarEmail(email, nome, codigo, plano) {
  var primeiro = (nome || '').split(' ')[0];
  var oi = primeiro ? 'Oi, ' + primeiro + ', tudo bem?' : 'Oi, tudo bem?';
  var casal = plano === 'casal';
  var passos = [
    'Abra <a href="' + APP_URL + '" style="color:#0f9f77;font-weight:bold">flowcents.com.br/app</a> no celular.',
    'Toque em criar conta e cadastre seu e-mail e uma senha.',
    'Quando pedir o código, digite o que está aqui em cima.',
    'Para deixar na tela do celular: no iPhone, abra no Safari, toque nos três tracinhos ao lado do endereço do site, depois em Compartilhar, em Ver mais e em "Adicionar à Tela de Início". No Android, toque nos três pontinhos e em "Instalar app".'
  ];
  if (casal) passos.push('Para a outra pessoa entrar: dentro do app, em Mais, copie o código de convite da casa e envie para ela.');
  var corpo = paragrafos([
    oi,
    'Obrigado por confiar na gente. A partir de hoje, boleto esquecido deixa de ser problema seu e passa a ser nosso.',
    'Este é o seu código de acesso' + (casal ? ' do plano casal' : '') + '. Pode guardar com carinho:'
  ]) +
    '<div style="margin:4px 0 22px;padding:20px 12px;border-radius:16px;background:' + COR.noite + ';text-align:center">' +
      '<div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:bold;letter-spacing:1.5px;color:' + COR.menta + ';margin-bottom:8px">SEU CÓDIGO</div>' +
      '<div style="font-family:\'Courier New\',Courier,monospace;font-size:28px;font-weight:bold;letter-spacing:4px;color:#ffffff">' + codigo + '</div></div>' +
    listaNumerada(passos) +
    paragrafos(['O acesso é seu para sempre, sem mensalidade. Guarde este e-mail.']);
  var html = moldura({ selo: 'Acesso liberado', titulo: 'Seu FlowCents chegou.', previa: 'Seu código de acesso e o passo a passo para instalar.', corpo: corpo, botao: 'Abrir o FlowCents' });
  enviarParaCliente({ to: email, subject: 'Seu acesso ao FlowCents chegou', htmlBody: html });
}

// Teste de ponta a ponta sem gastar nada: simula o aviso de uma venda paga do
// plano casal, do jeito que a Greenn manda. Cria um código de verdade, anota
// na aba Vendas e envia o e-mail para a própria conta do suporte.
function testar() {
  var prop = PropertiesService.getScriptProperties();
  var venda = 'TESTE-' + Date.now();
  prop.setProperty('ULTIMO_TESTE', venda);
  var r = doPost({
    parameter: { chave: prop.getProperty('CHAVE'), plano: 'casal' },
    postData: { contents: JSON.stringify({ currentStatus: 'paid', sale: { id: venda }, client: { name: 'Maria Teste', email: Session.getEffectiveUser().getEmail(), cellphone: '82999990000' } }) }
  });
  Logger.log(r.getContent());
}
// Simula o reembolso da venda criada por testar(): a licença fica marcada como
// reembolsada e o código para de funcionar.
function testarReembolso() {
  var prop = PropertiesService.getScriptProperties();
  var venda = prop.getProperty('ULTIMO_TESTE');
  if (!venda) { Logger.log('Rode testar() primeiro.'); return; }
  var r = doPost({
    parameter: { chave: prop.getProperty('CHAVE'), plano: 'casal' },
    postData: { contents: JSON.stringify({ currentStatus: 'refunded', sale: { id: venda }, client: { email: Session.getEffectiveUser().getEmail() } }) }
  });
  Logger.log(r.getContent());
}

// ── Instalação ───────────────────────────────────────────────────────────
// Rode instalar() uma vez pelo editor, depois de colar a chave do Firebase em
// SERVICE_ACCOUNT e de publicar como app da web. Ela cria a palavra secreta,
// testa o Firebase, prepara a aba Vendas e escreve na aba "Instalação" os dois
// endereços para colar na Greenn.
function instalar() {
  var prop = PropertiesService.getScriptProperties();
  if (!prop.getProperty('CHAVE')) prop.setProperty('CHAVE', Utilities.getUuid().replace(/-/g, ''));
  var firebase = 'ok';
  try { CacheService.getScriptCache().remove('tok'); tokenFirebase(); } catch (err) { firebase = 'FALHOU: ' + err; }
  abaVendas();
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var aba = ss.getSheetByName('Instalação') || ss.insertSheet('Instalação');
  // Rodando pelo editor, o Google devolve o endereço de teste (/dev), que só
  // abre para quem está logado. O endereço publicado (/exec) vem da célula B7
  // desta aba, colado uma vez, e fica guardado.
  var colado = String(aba.getRange(7, 2).getValue() || '').trim();
  if (/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(colado)) prop.setProperty('URL_PUBLICA', colado);
  var url = prop.getProperty('URL_PUBLICA') || ScriptApp.getService().getUrl() || 'AINDA NÃO PUBLICADO';
  aba.clear();
  aba.getRange(7, 1, 1, 2).setValues([['Endereço publicado (termina em /exec)', prop.getProperty('URL_PUBLICA') || 'cole aqui e rode instalar de novo']]);
  aba.getRange(1, 1, 5, 2).setValues([
    ['Conta que envia os e-mails', Session.getEffectiveUser().getEmail()],
    ['Firebase', firebase],
    ['Endereço para o produto Individual', url + '?chave=' + prop.getProperty('CHAVE') + '&plano=individual'],
    ['Endereço para o produto Casal', url + '?chave=' + prop.getProperty('CHAVE') + '&plano=casal'],
    ['Conferido em', new Date()]
  ]);
  aba.autoResizeColumn(1);
}

// ── Cadência de boas-vindas ──────────────────────────────────────────────
// Rode instalarCadencia() uma vez pelo editor. Depois disso, todo dia de
// manhã o script olha a aba Vendas e manda o próximo e-mail de quem comprou.
// A coluna "Cadência" guarda o número do último e-mail enviado para a pessoa.
var CADENCIA = [
  { dia: 1, assunto: 'O boleto não avisa. A gente avisa.', selo: 'Primeiro passo', titulo: 'O boleto não avisa.<br>A gente avisa.', botao: 'Cadastrar minhas contas', corpo: function () { return paragrafos([
    'Boleto tem um talento: vencer bem no dia em que a gente esquece dele.',
    'Então o primeiro passo é tirar isso da sua cabeça e deixar com o app. Leva dois minutos:',
    listaNumerada(['Abra o FlowCents e toque em <b>Finanças</b>, depois em <b>Contas a pagar</b>.', 'Cadastre o que se repete todo mês: aluguel, luz, internet, cartão.', 'Toque em <b>Mais</b>, depois em <b>Ajustes</b>, e ligue os lembretes.']),
    'Pronto. A partir daí o celular te cutuca antes do vencimento, e juros vira problema dos outros.',
    'Se travar em qualquer parte, responda este e-mail que a gente te ajuda.'
  ]); } },
  { dia: 3, assunto: 'Pode falar com o app. Ele entende.', selo: 'Truque do dia', titulo: 'Pode falar com o app.<br>Ele entende.', botao: 'Lançar um gasto agora', corpo: function () { return paragrafos([
    'Ninguém desiste de anotar gasto por preguiça. Desiste porque dá trabalho.',
    'Por isso o FlowCents aceita do jeito que você fala. Em <b>Lançar</b>, toque em <b>Lançar por voz</b> e fale, ou escreva, dizendo também como pagou:',
    destaque('gastei 32 na padaria no pix'),
    'Ele entende o valor, onde foi e como você pagou. Dá para fazer na fila, antes de guardar o celular.',
    'Faça o teste com o próximo gasto de hoje. Se ele entender errado, conte para a gente o que você escreveu, que a gente corrige.'
  ]); } },
  { dia: 6, assunto: 'E aí, o mês está se comportando?', selo: 'Quase uma semana', titulo: 'E aí, o mês está<br>se comportando?', botao: 'Ver o meu mês', corpo: function () { return paragrafos([
    'Quase uma semana de FlowCents. Já dá para o app te contar umas verdades.',
    'Na tela inicial, o <b>Saldo do mês</b> mostra o que entrou, o que saiu e o que ainda falta pagar. Em <b>Mais</b>, depois <b>Gráficos</b>, a auditoria diz em português claro o que subiu e o que caiu.',
    'Tem gente que leva um susto na primeira vez. Faz parte. Melhor o susto agora do que no fim do mês.',
    'E conte uma coisa para a gente: tem algo no app que você não entendeu ou que te irritou? Responda este e-mail com uma linha. É assim que ele melhora.'
  ]); } },
  { dia: 14, assunto: 'Podemos te pedir 30 segundos?', selo: 'Duas semanas juntos', titulo: 'Podemos te pedir<br>30 segundos?', botao: null, corpo: function () { return paragrafos([
    'Duas semanas de FlowCents. Esperamos que o mês já esteja mais leve.',
    'Queremos te pedir duas coisas, e as duas cabem em 30 segundos:',
    listaNumerada(['Responda este e-mail contando o que mudou nas suas contas desde que começou. Uma frase já ajuda. Se a gente puder mostrar para outras pessoas, avise na resposta.', 'Conhece alguém que vive esquecendo boleto? Mande para essa pessoa: <a href="' + SITE + '" style="color:#0f9f77;font-weight:bold">flowcents.com.br</a>']),
    'O FlowCents é feito por pouca gente e cresce no boca a boca. A sua indicação pesa de verdade.',
    'Obrigado por estar aqui desde o começo.'
  ]); } }
];
function instalarCadencia() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'cadencia') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('cadencia').timeBased().everyDays(1).atHour(9).inTimezone('America/Sao_Paulo').create();
}
function desligarCadencia() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'cadencia') ScriptApp.deleteTrigger(t); });
}
function cadencia() {
  var aba = abaVendas();
  var v = aba.getDataRange().getValues();
  var agora = Date.now(), enviados = 0, jaHoje = {};
  for (var i = 1; i < v.length && enviados < 80; i++) {
    var quando = v[i][0], status = String(v[i][2]), email = String(v[i][5] || '').trim().toLowerCase(), codigo = v[i][7];
    if (status !== 'paga' || !email || !codigo || !(quando instanceof Date) || jaHoje[email]) continue;
    var feito = Number(v[i][10]) || 0;
    if (feito >= CADENCIA.length) continue;
    var passo = CADENCIA[feito];
    var dias = Math.floor((agora - quando.getTime()) / 86400000);
    if (dias < passo.dia) continue;
    // Quem comprou há muito tempo e ficou para trás não recebe a fila toda de uma vez: um por dia.
    try {
      enviarCadencia(email, String(v[i][4] || ''), passo);
      aba.getRange(i + 1, 11).setValue(feito + 1);
      jaHoje[email] = true; enviados++;
    } catch (err) {
      try { MailApp.sendEmail(SUPORTE, 'FlowCents: erro na cadência', email + '\n' + String(err && err.stack || err)); } catch (e2) {}
    }
  }
  Logger.log('Cadência: ' + enviados + ' e-mails');
}
function enviarCadencia(email, nome, passo) {
  var primeiro = (nome || '').split(' ')[0];
  var oi = '<p style="margin:0 0 16px">' + (primeiro ? 'Oi, ' + primeiro + ', tudo bem?' : 'Oi, tudo bem?') + '</p>';
  var html = moldura({
    selo: passo.selo, titulo: passo.titulo, previa: passo.assunto, corpo: oi + passo.corpo(), botao: passo.botao,
    rodape: 'Você recebe este e-mail porque comprou o FlowCents. Se não quiser mais receber, é só responder com a palavra sair.'
  });
  enviarParaCliente({ to: email, subject: passo.assunto, htmlBody: html });
}
// Manda o e-mail de entrega e os quatro da cadência para o seu próprio e-mail, para ler antes de ligar.
function testarCadencia() {
  var para = Session.getEffectiveUser().getEmail();
  enviarEmail(para, 'Maria', 'FCTESTE12345', 'casal');
  CADENCIA.forEach(function (p) { enviarCadencia(para, 'Maria', p); });
}

// ── Parabéns por e-mail ──────────────────────────────────────────────────
// Rode instalarAniversarios() uma vez pelo editor. Depois disso, todo dia de
// manhã o script procura quem faz aniversário e manda o e-mail.
function instalarAniversarios() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'aniversarios') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('aniversarios').timeBased().everyDays(1).atHour(8).inTimezone('America/Sao_Paulo').create();
}
function aniversarios() {
  var tok = tokenFirebase();
  var projeto = PropertiesService.getScriptProperties().getProperty('PROJETO');
  var hoje = Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'MM-dd');
  var base = 'https://firestore.googleapis.com/v1/projects/' + projeto + '/databases/(default)/documents/users?pageSize=300&mask.fieldPaths=nome&mask.fieldPaths=email&mask.fieldPaths=nascimento';
  var pagina = '', enviados = 0;
  do {
    var r = JSON.parse(UrlFetchApp.fetch(base + (pagina ? '&pageToken=' + pagina : ''), { headers: { Authorization: 'Bearer ' + tok } }).getContentText());
    (r.documents || []).forEach(function (d) {
      var f = d.fields || {};
      var nasc = f.nascimento && f.nascimento.stringValue, email = f.email && f.email.stringValue;
      if (!nasc || !email || nasc.slice(5) !== hoje) return;
      var nome = ((f.nome && f.nome.stringValue) || '').split(' ')[0];
      enviarParaCliente({
        to: email,
        subject: 'Feliz aniversário' + (nome ? ', ' + nome : '') + '!',
        htmlBody: moldura({
          selo: 'Hoje o dia é seu', titulo: 'Feliz aniversário' + (nome ? ',<br>' + nome : '') + '! 🎂', previa: 'Hoje o dia é seu.',
          corpo: paragrafos(['Que o novo ano venha com saúde, tranquilidade e as contas sempre em dia.', 'Hoje não tem lembrete de boleto por aqui. Só parabéns mesmo.', 'Obrigado por organizar a sua vida financeira com a gente.'])
        })
      });
      enviados++;
    });
    pagina = r.nextPageToken || '';
  } while (pagina);
  Logger.log('Parabéns enviados: ' + enviados);
  try { aniversariosClientes(); } catch (err) { console.warn('aniversário de clientes: ' + err); }
}
// Modo profissional: e-mail para o profissional quando um cliente faz anos,
// com o botão que abre o WhatsApp do cliente com os parabéns prontos.
function _consulta(colecao, campo, valor) {
  var projeto = PropertiesService.getScriptProperties().getProperty('PROJETO');
  var v = typeof valor === 'boolean' ? { booleanValue: valor } : { stringValue: String(valor) };
  var r = UrlFetchApp.fetch('https://firestore.googleapis.com/v1/projects/' + projeto + '/databases/(default)/documents:runQuery', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + tokenFirebase() },
    payload: JSON.stringify({ structuredQuery: { from: [{ collectionId: colecao }], where: { fieldFilter: { field: { fieldPath: campo }, op: 'EQUAL', value: v } } } })
  });
  return JSON.parse(r.getContentText()).filter(function (x) { return x.document; }).map(function (x) { return x.document; });
}
function aniversariosClientes() {
  tokenFirebase();
  var hoje = Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'MM-dd');
  var enviados = 0;
  _consulta('casas', 'modoPro', true).forEach(function (casa) {
    var f = casa.fields || {};
    var clientes = ((f.clientes && f.clientes.arrayValue && f.clientes.arrayValue.values) || []).map(function (v) {
      var m = (v.mapValue && v.mapValue.fields) || {}, o = {};
      Object.keys(m).forEach(function (k) { o[k] = m[k].stringValue !== undefined ? m[k].stringValue : (m[k].booleanValue !== undefined ? m[k].booleanValue : ''); });
      return o;
    });
    var niver = clientes.filter(function (c) { return c.ativo !== false && String(c.nascimento || '').slice(5) === hoje; });
    if (!niver.length) return;
    var casaId = casa.name.split('/').pop();
    _consulta('users', 'casaId', casaId).forEach(function (u) {
      var uf = u.fields || {}, email = uf.email && uf.email.stringValue;
      var off = ((uf.avisosOff && uf.avisosOff.arrayValue && uf.avisosOff.arrayValue.values) || []).map(function (x) { return x.stringValue; });
      if (!email || off.indexOf('clientes') >= 0) return;
      var nome = ((uf.nome && uf.nome.stringValue) || '').split(' ')[0];
      var blocos = niver.map(function (c) {
        var primeiro = String(c.nome || '').split(' ')[0];
        var tel = String(c.celular || '').replace(/\D/g, '');
        var msg = 'Oi, ' + primeiro + ', feliz aniversário! Que o novo ano venha com muita saúde, paz e metas alcançadas. Um abraço!';
        var link = tel.length >= 10 ? 'https://wa.me/55' + tel + '?text=' + encodeURIComponent(msg) : '';
        return '<div style="margin:0 0 14px;padding:16px 18px;border-radius:14px;background:' + COR.peca + ';border:1px solid ' + COR.linha + '">' +
          '<div style="font-size:17px;font-weight:bold;color:' + COR.tinta + '">🎂 ' + String(c.nome || '') + '</div>' +
          (link ? '<a href="' + link + '" style="display:inline-block;margin-top:10px;padding:10px 18px;border-radius:999px;background:' + COR.verde + ';color:' + COR.noite + ';font-weight:bold;text-decoration:none;font-size:14px">Dar parabéns no WhatsApp</a>' : '<div style="margin-top:6px;font-size:13px;color:' + COR.apoio + '">Sem celular no cadastro. Dá para dar parabéns pelo app.</div>') +
          '</div>';
      }).join('');
      enviarParaCliente({ to: email, subject: niver.length > 1 ? niver.length + ' clientes fazem aniversário hoje 🎂' : 'Hoje é aniversário de ' + String(niver[0].nome || '').split(' ')[0] + ' 🎂', htmlBody: moldura({
        selo: 'Modo profissional', titulo: niver.length > 1 ? 'Hoje tem bolo<br>em dobro.' : 'Hoje tem bolo.', previa: 'Um parabéns no dia certo vale mais que qualquer promoção.',
        corpo: '<p style="margin:0 0 16px">' + (nome ? 'Oi, ' + nome + ', tudo bem?' : 'Oi, tudo bem?') + '</p>' + paragrafos(['Cliente que é lembrado no aniversário não esquece de quem lembrou. ' + (niver.length > 1 ? 'Hoje são estes:' : 'Hoje é dia de:')]) + blocos,
        botao: 'Abrir meus clientes', rodape: 'Você recebe este aviso porque usa o modo profissional. Dá para desligar em Ajustes, no aviso "Clientes do dia".'
      }) });
      enviados++;
    });
  });
  Logger.log('Aniversário de clientes: ' + enviados + ' e-mails');
}


// ── Disparo dos avisos no celular ──────────────────────────────────
// O agendador do GitHub atrasa horas ou simplesmente não roda. O gatilho de
// horário do Apps Script é pontual, então é ele quem manda o GitHub rodar
// o servidor de avisos. O agendador do GitHub fica como reserva: o servidor
// não repete aviso já enviado no dia.
// Precisa da propriedade GITHUB_TOKEN (token do GitHub com permissão
// Actions: leitura e escrita só no repositório flowcents).
var REPO_AVISOS = 'thiagojoc/flowcents';

function _dispararWorkflow(arquivo, entradas) {
  var token = PropertiesService.getScriptProperties().getProperty('GITHUB_TOKEN');
  if (!token) { console.warn('Falta a propriedade GITHUB_TOKEN.'); return 0; }
  var r = UrlFetchApp.fetch('https://api.github.com/repos/' + REPO_AVISOS + '/actions/workflows/' + arquivo + '/dispatches', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    payload: JSON.stringify({ ref: 'main', inputs: entradas || {} })
  });
  var c = r.getResponseCode();
  if (c !== 204) console.warn(arquivo + ': ' + c + ' ' + r.getContentText().slice(0, 200));
  return c;
}

// A cada 15 minutos, das 5h às 22h: avisos de aula 15 minutos antes.
function dispararAulas() {
  var h = Number(Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'H'));
  if (h < 4 || h > 22) return;   // aula das 5h é avisada a partir das 4h40
  _dispararWorkflow('aulas.yml', {});
}

// Todo dia às 8h: contas que vencem, atrasos, clientes e agenda do dia.
function dispararDiario() {
  _dispararWorkflow('check-fixed.yml', { modo: 'normal' });
}

// Rode uma vez. Cria os dois gatilhos (apaga os antigos destes nomes antes).
function instalarAvisos() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    var f = t.getHandlerFunction();
    if (f === 'dispararAulas' || f === 'dispararDiario') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('dispararAulas').timeBased().everyMinutes(15).create();
  ScriptApp.newTrigger('dispararDiario').timeBased().atHour(8).nearMinute(5).everyDays(1).inTimezone('America/Sao_Paulo').create();
  return 'Gatilhos criados. Teste agora: ' + _dispararWorkflow('aulas.yml', {});
}


// ── Nova senha pelo nosso e-mail ───────────────────────────────────
// O e-mail padrão do Firebase sai de noreply@flowfinance-e25d8.firebaseapp.com,
// com texto que não dá para editar e cara de spam. Aqui o script pede ao
// Firebase só o código de troca e manda o e-mail do suporte, com o visual
// da marca. O link abre a tela de nova senha dentro do flowcents.com.br.
// Responde sempre "ok": quem pede não descobre se o e-mail tem conta.
function pedirNovaSenha(e) {
  try {
    var d = {};
    try { d = JSON.parse((e.postData && e.postData.contents) || '{}'); } catch (err) { return resposta('ok'); }
    var email = String(d.email || '').trim().toLowerCase().slice(0, 120);
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) return resposta('ok');
    var cache = CacheService.getScriptCache();
    var total = Number(cache.get('senha_total') || 0), quem = Number(cache.get('senha_' + email) || 0);
    if (total >= 100 || quem >= 3) return resposta('limite');
    cache.put('senha_total', String(total + 1), 3600);
    cache.put('senha_' + email, String(quem + 1), 3600);

    var tok = tokenFirebase('https://www.googleapis.com/auth/cloud-platform');
    var projeto = PropertiesService.getScriptProperties().getProperty('PROJETO');
    var r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/projects/' + projeto + '/accounts:sendOobCode', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + tok },
      payload: JSON.stringify({ requestType: 'PASSWORD_RESET', email: email, returnOobLink: true })
    });
    var j = {}; try { j = JSON.parse(r.getContentText()); } catch (err) {}
    if (!j.oobLink) {
      // E-mail sem conta (EMAIL_NOT_FOUND) não é erro para quem pediu.
      if (!(j.error && /EMAIL_NOT_FOUND|USER_NOT_FOUND/.test(j.error.message || ''))) console.warn('nova senha: ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 200));
      return resposta('ok');
    }
    var codigo = (j.oobLink.match(/[?&]oobCode=([^&]+)/) || [])[1];
    if (!codigo) return resposta('ok');
    var link = APP_URL + '?acao=senha&codigo=' + encodeURIComponent(decodeURIComponent(codigo));
    var html = moldura({
      selo: 'Nova senha', titulo: 'Vamos criar sua<br>nova senha.', previa: 'O link vale por 1 hora.',
      corpo: paragrafos([
        'Oi, tudo bem?',
        'Recebemos um pedido para trocar a senha da sua conta no FlowCents. É só tocar no botão e escolher a nova.',
        'O link vale por 1 hora. Se não foi você que pediu, pode ignorar este e-mail: sua senha continua a mesma.'
      ]),
      botao: 'Criar nova senha', link: link
    });
    enviarParaCliente({ to: email, subject: 'Sua nova senha do FlowCents', htmlBody: html });
    return resposta('ok');
  } catch (err) {
    console.warn('nova senha: ' + (err && err.stack || err));
    return resposta('erro');
  }
}

// Teste sem enviar e-mail: confere se o Firebase gera o link para esta conta.
function testarNovaSenha() {
  var tok = tokenFirebase('https://www.googleapis.com/auth/cloud-platform');
  var projeto = PropertiesService.getScriptProperties().getProperty('PROJETO');
  var r = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/projects/' + projeto + '/accounts:sendOobCode', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + tok },
    payload: JSON.stringify({ requestType: 'PASSWORD_RESET', email: 'teste@teste.com', returnOobLink: true })
  });
  var j = {}; try { j = JSON.parse(r.getContentText()); } catch (e) {}
  Logger.log('Resposta ' + r.getResponseCode() + ' · link gerado: ' + (j.oobLink ? 'sim' : 'não ' + r.getContentText().slice(0, 300)));
}
