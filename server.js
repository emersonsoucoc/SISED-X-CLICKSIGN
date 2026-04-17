require('dotenv').config();
const express = require('express');
const multer = require('multer');
const cors = require('cors');
const axios = require('axios');
const path = require('path');
const crypto = require('crypto');
const pdfParse = require('pdf-parse');

const app = express();
const PORT = process.env.PORT || 3001;
const isProd = process.env.NODE_ENV === 'production';

// ─── Middleware ────────────────────────────────────────────────────────────────
if (!isProd) {
  app.use(cors({ origin: process.env.FRONTEND_URL || 'http://localhost:3000' }));
}
app.use(express.json());

// ─── Multer (memória → Base64) ────────────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/pdf') {
      cb(null, true);
    } else {
      cb(new Error('Apenas arquivos PDF são aceitos.'), false);
    }
  },
  limits: { fileSize: 10 * 1024 * 1024, files: 10 }, // 10 MB por arquivo, até 10 arquivos
});

// ─── Cliente Axios — Clicksign API v3 ─────────────────────────────────────────
const clicksign = axios.create({
  baseURL: process.env.API_URL || 'https://sandbox.clicksign.com/api/v3',
  headers: {
    'Content-Type': 'application/vnd.api+json',
    'Accept': 'application/vnd.api+json',
  },
});

clicksign.interceptors.request.use((config) => {
  const token = process.env.CLICKSIGN_TOKEN;
  if (!token) throw new Error('CLICKSIGN_TOKEN não configurado no .env');
  config.headers['Authorization'] = token;
  return config;
});

// ─── Unidades / Escolas ───────────────────────────────────────────────────────
//
// Cada unidade tem seu próprio remetente no Clicksign. Por enquanto, todas as
// unidades usam a mesma conta Clicksign (o e-mail de envio é o configurado na
// conta: contratos@coclauro.com.br). Quando uma nova escola tiver conta
// separada, basta acrescentar { clicksignToken: 'xxx' } e o código já usa.
//
// Para adicionar uma nova unidade: acrescente um objeto ao array abaixo e
// reinicie o servidor. O dropdown do frontend é populado via /api/units.
//
const UNITS = [
  { id: 'coclauro',    name: 'COC Lauro de Freitas',   sender: 'contratos@coclauro.com.br', senderName: 'Grupo PED · COC Lauro de Freitas', active: true  },
  { id: 'ped_imbui',   name: 'PED Imbuí',              sender: 'contratos@coclauro.com.br', senderName: 'Grupo PED · PED Imbuí',             active: false },
  { id: 'coc_horto',   name: 'COC Horto Florestal',    sender: 'contratos@coclauro.com.br', senderName: 'Grupo PED · COC Horto Florestal',   active: false },
  { id: 'anglo_lauro', name: 'Anglo Lauro de Freitas', sender: 'contratos@coclauro.com.br', senderName: 'Grupo PED · Anglo Lauro',           active: false },
];

// Habilita a auto-assinatura do remetente (pode ser desligado via env var)
const AUTO_SIGN_SENDER = process.env.AUTO_SIGN_SENDER !== 'false';

// ─── Arquivamento no Google Drive ─────────────────────────────────────────────
//
// Quando um envelope é concluído (evento `auto_close`), o backend:
//   1) Baixa os PDFs assinados do Clicksign
//   2) Faz upload pra pasta do Drive configurada em DRIVE_FOLDER_ID
//   3) Marca o envelope como "arquivado" (armazenado em memória por enquanto)
//
// Env vars necessárias (configure no Railway quando for ativar):
//   DRIVE_FOLDER_ID            → ID da pasta destino (copiar da URL do Drive)
//   GOOGLE_SERVICE_ACCOUNT_JSON → credencial da conta de serviço Google (JSON)
//
const DRIVE_FOLDER_ID   = process.env.DRIVE_FOLDER_ID || '';
const DRIVE_ENABLED     = !!DRIVE_FOLDER_ID && !!process.env.GOOGLE_SERVICE_ACCOUNT_JSON;

// Map: envelopeId → { status: 'pending'|'archived'|'failed', files: [...], error?, archived_at? }
const archiveStatus = new Map();

// Placeholder — implementado de verdade quando a pasta do Drive for definida
async function uploadToDrive(/* filename, buffer, mimeType */) {
  if (!DRIVE_ENABLED) {
    throw new Error('Integração com Drive ainda não configurada (DRIVE_FOLDER_ID + GOOGLE_SERVICE_ACCOUNT_JSON)');
  }
  // TODO: implementar upload via googleapis quando receber a pasta
  // const { google } = require('googleapis');
  // const auth = new google.auth.GoogleAuth({ credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON), scopes: ['https://www.googleapis.com/auth/drive.file'] });
  // const drive = google.drive({ version: 'v3', auth });
  // const { data } = await drive.files.create({
  //   requestBody: { name: filename, parents: [DRIVE_FOLDER_ID], mimeType },
  //   media: { mimeType, body: Readable.from(buffer) },
  //   fields: 'id, webViewLink',
  // });
  // return { id: data.id, link: data.webViewLink };
  throw new Error('uploadToDrive ainda não implementado');
}

// Baixa o PDF assinado de um documento do Clicksign
async function downloadSignedDocument(envelopeId, documentId) {
  // Clicksign v3 retorna uma URL assinada temporária para download
  const { data } = await clicksign.get(`/envelopes/${envelopeId}/documents/${documentId}`);
  const downloadUrl = data.data?.attributes?.downloads?.signed_file_url
    || data.data?.attributes?.download_url
    || data.data?.attributes?.file_url;

  if (!downloadUrl) {
    throw new Error('URL de download do documento assinado não encontrada na resposta da Clicksign');
  }

  // Baixa o binário (sem headers de auth — URL já é assinada)
  const binResp = await axios.get(downloadUrl, { responseType: 'arraybuffer' });
  return Buffer.from(binResp.data);
}

// Orquestra o arquivamento completo de um envelope
async function archiveEnvelope(envelopeId) {
  archiveStatus.set(envelopeId, { status: 'pending', files: [] });
  try {
    // Busca metadata do envelope + documents
    const { data } = await clicksign.get(`/envelopes/${envelopeId}`, {
      params: { include: 'documents' },
    });
    const envelopeName = data.data?.attributes?.name || envelopeId;
    const documents = (data.included || []).filter((r) => r.type === 'documents');

    const uploaded = [];
    for (const doc of documents) {
      const filename = doc.attributes?.filename || `${doc.id}.pdf`;
      const buffer = await downloadSignedDocument(envelopeId, doc.id);
      const driveResult = await uploadToDrive(
        `[${envelopeName}] ${filename}`,
        buffer,
        'application/pdf'
      );
      uploaded.push({ document_id: doc.id, filename, drive_id: driveResult.id, link: driveResult.link });
    }

    archiveStatus.set(envelopeId, {
      status: 'archived',
      files: uploaded,
      archived_at: new Date().toISOString(),
    });
    console.log(`📁 Envelope ${envelopeId} arquivado no Drive (${uploaded.length} arquivo(s))`);
  } catch (err) {
    const msg = err.response?.data?.errors?.[0]?.detail || err.message;
    archiveStatus.set(envelopeId, { status: 'failed', files: [], error: msg });
    console.warn(`⚠️  Falha ao arquivar envelope ${envelopeId}: ${msg}`);
  }
}

const DEFAULT_UNIT_ID = 'coclauro';

// ─── Método de autenticação ───────────────────────────────────────────────────
const AUTH_METHODS = {
  email: { auth: 'email', requiresPhone: false, channel: 'email' },
};

// ─── ETAPA 1 — Criar Envelope ─────────────────────────────────────────────────
async function createEnvelope(name) {
  const { data } = await clicksign.post('/envelopes', {
    data: { type: 'envelopes', attributes: { name } },
  });
  return data.data;
}

// ─── ETAPA 2 — Adicionar Documento ────────────────────────────────────────────
async function addDocument(envelopeId, fileBuffer, originalName) {
  const safeName = originalName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .toLowerCase();

  const content_base64 = `data:application/pdf;base64,${fileBuffer.toString('base64')}`;

  const { data } = await clicksign.post(`/envelopes/${envelopeId}/documents`, {
    data: {
      type: 'documents',
      attributes: { filename: safeName, content_base64 },
    },
  });
  return data.data;
}

// ─── ETAPA 3 — Adicionar Signatário ───────────────────────────────────────────
async function addSigner(envelopeId, { name, email, phone, channel }) {
  const attributes = {
    name,
    email,
    communicate_events: {
      signature_request: channel,
      signature_reminder: channel === 'whatsapp' ? 'whatsapp' : 'email',
      document_signed: 'email',
    },
  };
  if (phone) attributes.phone_number = phone;

  const { data } = await clicksign.post(`/envelopes/${envelopeId}/signers`, {
    data: { type: 'signers', attributes },
  });
  return data.data;
}

// ─── ETAPA 4 — Criar Requisitos ───────────────────────────────────────────────
async function createRequirements(envelopeId, documentId, signerId, authValue) {
  const docRel = { data: { type: 'documents', id: documentId } };
  const signerRel = { data: { type: 'signers', id: signerId } };

  // 4a. Qualificação
  await clicksign.post(`/envelopes/${envelopeId}/requirements`, {
    data: {
      type: 'requirements',
      attributes: { action: 'agree', role: 'sign' },
      relationships: { document: docRel, signer: signerRel },
    },
  });

  // 4b. Autenticação
  await clicksign.post(`/envelopes/${envelopeId}/requirements`, {
    data: {
      type: 'requirements',
      attributes: { action: 'provide_evidence', auth: authValue },
      relationships: { document: docRel, signer: signerRel },
    },
  });
}

// ─── ETAPA 3b — Adicionar Remetente (auto-assinatura) ────────────────────────
async function addSenderAsSigner(envelopeId, unit) {
  const { data } = await clicksign.post(`/envelopes/${envelopeId}/signers`, {
    data: {
      type: 'signers',
      attributes: {
        name: unit.senderName || `Remetente ${unit.name}`,
        email: unit.sender,
        // Remetente não recebe e-mail/WhatsApp — será assinado via API
        communicate_events: {
          signature_request:  'none',
          signature_reminder: 'none',
          document_signed:    'email',
        },
      },
    },
  });
  return data.data;
}

// ─── ETAPA 4b — Requisitos do Remetente (auth: api) ──────────────────────────
async function createSenderRequirements(envelopeId, documentId, signerId) {
  const docRel    = { data: { type: 'documents', id: documentId } };
  const signerRel = { data: { type: 'signers',   id: signerId   } };

  // Qualificação (mesma dos outros signatários)
  await clicksign.post(`/envelopes/${envelopeId}/requirements`, {
    data: {
      type: 'requirements',
      attributes: { action: 'agree', role: 'sign' },
      relationships: { document: docRel, signer: signerRel },
    },
  });

  // Autenticação via API — permite que o backend assine em nome do remetente
  await clicksign.post(`/envelopes/${envelopeId}/requirements`, {
    data: {
      type: 'requirements',
      attributes: { action: 'provide_evidence', auth: 'api' },
      relationships: { document: docRel, signer: signerRel },
    },
  });
}

// ─── ETAPA 5b — Auto-assinar como remetente ──────────────────────────────────
async function autoSignAsSender(envelopeId, signerId) {
  // Clicksign v3: endpoint de assinatura programática
  // Se a conta não tiver permissão de auth=api, esta chamada falha — o restante
  // do envelope continua funcionando (responsável assina normalmente).
  await clicksign.post(
    `/envelopes/${envelopeId}/signers/${signerId}/sign`,
    { data: { type: 'signatures', attributes: {} } }
  );
}

// ─── ETAPA 5 — Ativar Envelope ────────────────────────────────────────────────
async function activateEnvelope(envelopeId) {
  const { data } = await clicksign.patch(`/envelopes/${envelopeId}`, {
    data: { id: envelopeId, type: 'envelopes', attributes: { status: 'running' } },
  });
  return data.data;
}

// ─── ETAPA 6 — Notificar Signatário ───────────────────────────────────────────
async function notifySigner(envelopeId, signerId) {
  await clicksign.post(
    `/envelopes/${envelopeId}/signers/${signerId}/notifications`,
    { data: { type: 'notifications', attributes: {} } }
  );
}

// ─── Rota principal ────────────────────────────────────────────────────────────
app.post('/api/send-contract', upload.array('contracts', 10), async (req, res) => {
  try {
    const files = req.files || [];
    if (files.length === 0) {
      return res.status(400).json({ error: 'Envie ao menos um arquivo PDF.' });
    }

    const { name, email, unit_id } = req.body;
    const methodCfg = AUTH_METHODS.email;

    const unit = UNITS.find((u) => u.id === (unit_id || DEFAULT_UNIT_ID));
    if (!unit) {
      return res.status(400).json({ error: `Unidade inválida: ${unit_id}` });
    }

    if (!name?.trim() || !email?.trim()) {
      return res.status(400).json({ error: 'Nome e e-mail são obrigatórios.' });
    }
    if (name.trim().split(' ').filter(Boolean).length < 2) {
      return res.status(400).json({ error: 'Informe o nome completo (nome e sobrenome).' });
    }
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: 'Formato de e-mail inválido.' });
    }

    const signerName = name.trim();
    const signerEmail = email.trim().toLowerCase();
    const baseName =
      files.length === 1 ? files[0].originalname : `${files.length} contratos — ${signerName}`;
    const envelopeName = `[${unit.name}] ${baseName}`;

    console.log(`\n📄 ${unit.name} · ${files.length} arquivo(s) → ${signerEmail} [auth=email]`);

    // ── Sequência Clicksign v3 ─────────────────────────────────────────────────
    const envelope = await createEnvelope(envelopeName);
    console.log(`✅ [1/6] Envelope — ${envelope.id}`);

    const documents = [];
    for (const f of files) {
      const doc = await addDocument(envelope.id, f.buffer, f.originalname);
      documents.push(doc);
      console.log(`   📎 Documento "${f.originalname}" — ${doc.id}`);
    }
    console.log(`✅ [2/6] ${documents.length} documento(s) adicionado(s)`);

    const signer = await addSigner(envelope.id, {
      name: signerName,
      email: signerEmail,
      phone: null,
      channel: 'email',
    });
    console.log(`✅ [3/7] Signatário responsável — ${signer.id}`);

    let senderSigner = null;
    if (AUTO_SIGN_SENDER) {
      senderSigner = await addSenderAsSigner(envelope.id, unit);
      console.log(`✅ [3b/7] Remetente (${unit.sender}) — ${senderSigner.id}`);
    }

    for (const doc of documents) {
      await createRequirements(envelope.id, doc.id, signer.id, methodCfg.auth);
      if (senderSigner) {
        await createSenderRequirements(envelope.id, doc.id, senderSigner.id);
      }
    }
    console.log(`✅ [4/7] Requisitos criados`);

    await activateEnvelope(envelope.id);
    console.log(`✅ [5/7] Envelope ativado`);

    let senderSigned = false;
    if (senderSigner) {
      try {
        await autoSignAsSender(envelope.id, senderSigner.id);
        senderSigned = true;
        console.log(`✅ [6/7] Remetente assinou automaticamente`);
      } catch (err) {
        const detail = err.response?.data?.errors?.[0]?.detail || err.message;
        console.warn(`⚠️  [6/7] Auto-assinatura do remetente falhou: ${detail}`);
      }
    }

    await notifySigner(envelope.id, signer.id);
    console.log(`✅ [7/7] Notificação enviada ao responsável`);

    return res.status(201).json({
      success: true,
      message: 'Contrato(s) enviado(s) com sucesso para assinatura!',
      envelope_id: envelope.id,
      documents: documents.map((d) => ({ id: d.id, filename: d.attributes?.filename })),
      signer_id: signer.id,
      auth_method: 'email',
      unit: { id: unit.id, name: unit.name, sender: unit.sender },
      sender_signer_id: senderSigner?.id || null,
      sender_auto_signed: senderSigned,
    });
  } catch (error) {
    const apiErrors = error.response?.data?.errors;
    const errorMessage =
      apiErrors?.[0]?.detail ||
      apiErrors?.[0]?.title ||
      error.response?.data?.message ||
      error.message ||
      'Erro interno ao processar o contrato.';

    const statusCode = error.response?.status || 500;

    console.error('\n❌ Erro:', { status: statusCode, message: errorMessage, raw: error.response?.data });

    return res.status(statusCode).json({
      error: errorMessage,
      ...(process.env.NODE_ENV !== 'production' && { debug: error.response?.data }),
    });
  }
});

// ─── Arquivar manualmente um envelope (botão "Salvar no Drive" no card) ──────
app.post('/api/envelopes/:id/archive', async (req, res) => {
  const { id } = req.params;
  if (!DRIVE_ENABLED) {
    return res.status(503).json({
      error: 'Integração com Drive ainda não configurada. Configure DRIVE_FOLDER_ID e GOOGLE_SERVICE_ACCOUNT_JSON.',
      configured: false,
    });
  }
  archiveEnvelope(id).catch((e) => console.error(e.message));
  res.json({ ok: true, status: 'pending', envelope_id: id });
});

// ─── Webhook Clicksign ────────────────────────────────────────────────────────
//
// Configure em: Clicksign → Configurações → Webhooks
//   URL: https://sised-x-clicksign-production.up.railway.app/api/webhook/clicksign
//   Eventos: envelope_running, sign, auto_close, refuse, cancel
//
// Função dupla:
//   1) Logar tudo que acontece com os envelopes (auditoria)
//   2) Se a auto-assinatura via API falhou na hora do envio, tentar novamente
//      quando o responsável assinar (via webhook `sign`)
//
// Body raw é obrigatório pra conseguir recalcular o HMAC
app.post(
  '/api/webhook/clicksign',
  express.raw({ type: '*/*', limit: '2mb' }),
  async (req, res) => {
  try {
    const secret = process.env.CLICKSIGN_WEBHOOK_SECRET;
    const rawBody = req.body instanceof Buffer ? req.body : Buffer.from(req.body || '');

    // ── Validação HMAC SHA-256 ────────────────────────────────────────────────
    if (secret) {
      const headerSig = (req.headers['content-hmac'] || req.headers['x-hmac-signature'] || '').toString();
      const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
      const valid =
        headerSig &&
        headerSig.length === expected.length &&
        crypto.timingSafeEqual(Buffer.from(headerSig), Buffer.from(expected));

      if (!valid) {
        console.warn(`🚫 Webhook rejeitado — HMAC inválido (recebido: ${headerSig || '(vazio)'})`);
        return res.status(401).json({ error: 'invalid signature' });
      }
    } else {
      console.warn('⚠️  CLICKSIGN_WEBHOOK_SECRET não configurado — webhook aceito sem validação');
    }

    // Responde 200 imediatamente — Clicksign reenvia se demorar
    res.status(200).json({ ok: true });

    let payload = {};
    try { payload = JSON.parse(rawBody.toString('utf8') || '{}'); } catch (_) {}
    const event = payload.event?.name || payload.data?.attributes?.event || 'unknown';
    const envelopeId =
      payload.data?.id ||
      payload.envelope?.id ||
      payload.event?.data?.envelope?.id;

    console.log(`🔔 Webhook: ${event} · envelope ${envelopeId || '?'}`);

    // Envelope concluído (auto_close) → arquivar no Drive
    if ((event === 'auto_close' || event === 'close') && envelopeId) {
      if (DRIVE_ENABLED) {
        archiveEnvelope(envelopeId).catch((e) =>
          console.error(`archiveEnvelope falhou para ${envelopeId}:`, e.message)
        );
      } else {
        archiveStatus.set(envelopeId, { status: 'pending_config', files: [] });
        console.log(`   ↳ 📁 Drive ainda não configurado — envelope ${envelopeId} ficará marcado como pendente`);
      }
    }

    // Fallback: se o responsável acabou de assinar e o remetente ainda não
    // assinou (porque a auto-assinatura falhou no momento do envio), tentar de novo.
    if (event === 'sign' && envelopeId && AUTO_SIGN_SENDER) {
      try {
        const { data } = await clicksign.get(`/envelopes/${envelopeId}/signers`);
        const senderList = (data.data || []).filter((s) =>
          UNITS.some((u) => u.sender === s.attributes?.email) &&
          !s.attributes?.signed_at
        );
        for (const s of senderList) {
          try {
            await autoSignAsSender(envelopeId, s.id);
            console.log(`   ↳ ♻️  Auto-assinatura do remetente concluída via webhook (signer ${s.id})`);
          } catch (e) {
            console.warn(`   ↳ ⚠️  Retry de auto-assinatura falhou: ${e.response?.data?.errors?.[0]?.detail || e.message}`);
          }
        }
      } catch (e) {
        console.warn(`   ↳ não foi possível listar signers: ${e.message}`);
      }
    }
  } catch (err) {
    console.error('Webhook error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// ─── Parser de contratos do SISED ──────────────────────────────────────────────
//
// O SISED gera contratos com um template padrão. Lê texto do PDF, procura
// âncoras no ANEXO I e devolve JSON com os campos que dá pra extrair.
// E-mail NÃO vem no PDF do SISED — fica como null, preenchido manualmente.
//
function parseSisedContract(text) {
  const result = {
    alunoNome: null,
    alunoCpf: null,
    responsavelNome: null,
    responsavelCpf: null,
    responsavelTelefone: null,
    responsavelRg: null,
    maeNome: null,
    maeCpf: null,
    maeTelefone: null,
    paiNome: null,
    paiCpf: null,
    paiTelefone: null,
    enderecoResponsavel: null,
    emailDetectado: null, // caso exista em algum template futuro
    _fonte: 'sised',
  };

  // Normaliza espaços e quebras de linha
  const clean = text.replace(/\r/g, '').replace(/[ \t]+/g, ' ');

  // Aluno: NOME - CPF: xxx.xxx.xxx-xx
  const aluno = clean.match(/Aluno:\s*([^\n\-]+?)\s*-\s*CPF:\s*([\d.\-]+)/i);
  if (aluno) {
    result.alunoNome = aluno[1].trim();
    result.alunoCpf = aluno[2].trim();
  }

  // Mãe: NOME - CPF da Mãe: xxx - Telefone celular: (xx) xxxxx-xxxx
  const mae = clean.match(/Mãe:\s*([^\n\-]+?)\s*-\s*CPF da Mãe:\s*([\d.\-]+)(?:\s*-\s*Telefone celular:\s*(\([\d\s\-)]+[\d\-]+))?/i);
  if (mae) {
    result.maeNome = mae[1].trim();
    result.maeCpf = mae[2].trim();
    if (mae[3]) result.maeTelefone = mae[3].trim();
  }

  // Pai: NOME - CPF do Pai: xxx - Telefone celular: (xx) xxxxx-xxxx
  const pai = clean.match(/Pai:\s*([^\n\-]+?)\s*-\s*CPF do Pai:\s*([\d.\-]+)(?:\s*-\s*Telefone celular:\s*(\([\d\s\-)]+[\d\-]+))?/i);
  if (pai) {
    result.paiNome = pai[1].trim();
    result.paiCpf = pai[2].trim();
    if (pai[3]) result.paiTelefone = pai[3].trim();
  }

  // Responsável Financeiro: NOME - RG: xxx - CPF: xxx - Endereço residencial: xxx - Telefone celular: (xx) xxxxx-xxxx
  const resp = clean.match(/Responsável Financeiro:\s*([^\n\-]+?)\s*-\s*RG:\s*([^\-\n]+?)\s*-\s*CPF:\s*([\d.\-]+)(?:\s*-\s*Endereço residencial:\s*([^]*?))?(?:\s*-\s*Telefone celular:\s*(\([\d\s\-)]+[\d\-]+))/i);
  if (resp) {
    result.responsavelNome = resp[1].trim();
    result.responsavelRg = resp[2].trim();
    result.responsavelCpf = resp[3].trim();
    if (resp[4]) result.enderecoResponsavel = resp[4].replace(/\s+/g, ' ').trim();
    if (resp[5]) result.responsavelTelefone = resp[5].trim();
  }

  // Fallback: se não achou responsável explícito, usa a mãe ou pai (ordem: mãe > pai)
  if (!result.responsavelNome) {
    if (result.maeNome) {
      result.responsavelNome = result.maeNome;
      result.responsavelCpf = result.maeCpf;
      result.responsavelTelefone = result.maeTelefone;
    } else if (result.paiNome) {
      result.responsavelNome = result.paiNome;
      result.responsavelCpf = result.paiCpf;
      result.responsavelTelefone = result.paiTelefone;
    }
  }

  // E-mail (qualquer padrão email@dominio, raramente presente)
  const email = clean.match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
  if (email) result.emailDetectado = email[0];

  // Heurística de confiança: quantos campos principais foram extraídos
  const principais = [result.alunoNome, result.responsavelNome, result.responsavelCpf, result.responsavelTelefone];
  result._confianca = principais.filter(Boolean).length / principais.length;

  return result;
}

// ─── Parser: Contratos escolares (Termo de Adesão / Contrato de Serviços Educacionais) ──
// Detecta qualquer PDF com "1º CONTRATANTE:" e extrai nome, e-mail, CPF, telefone.
function parseContratoEscolar(text) {
  const result = {
    responsavelNome: null,
    responsavelCpf: null,
    responsavelTelefone: null,
    emailDetectado: null,
    alunoNome: null,
    enderecoResponsavel: null,
    _fonte: 'contrato_escolar',
    _confianca: 0,
  };

  const clean = text.replace(/\r/g, '').replace(/[ \t]+/g, ' ');

  // Verifica se tem padrão de contrato escolar
  const isContrato = /TERMO DE ADES[ÃA]O|CONTRATO DE PRESTA[ÇC][ÃA]O DE SERVI[ÇC]OS EDUCACIONAIS|1[º°ª]?\s*CONTRATANTE/i.test(clean);
  if (!isContrato) return result;

  // Identifica o tipo de contrato para o log
  if (/TERMO DE ADES[ÃA]O/i.test(clean)) result._fonte = 'termo_adesao';
  else if (/PRESTA[ÇC][ÃA]O DE SERVI[ÇC]OS/i.test(clean)) result._fonte = 'contrato_servicos';

  // 1º CONTRATANTE: NOME, residente e domiciliado à ENDEREÇO, ... Telefones: (XX) XXXXXXXX
  const contratante = clean.match(
    /1[º°ª]?\s*CONTRATANTE:?\s*([^,]+),\s*residente\s+e\s+domiciliad[oa]\s+[àa]\s*([^,]+(?:,\s*\d+)?[^,]*,\s*[^,]+(?:,\s*[^,]+)*?)\s*(?:,?\s*CEP\s*[\d\-]+)?\s*,?\s*Telefone[s]?:\s*\(?(\d[\d\s\)\(\/\-]+\d)/i
  );

  if (contratante) {
    result.responsavelNome = contratante[1].trim();
    result.enderecoResponsavel = contratante[2].trim();
    result.responsavelTelefone = contratante[3].replace(/[\s]/g, '').trim();
  } else {
    // Fallback: só o nome do 1º CONTRATANTE
    const nomeFallback = clean.match(/1[º°ª]?\s*CONTRATANTE:?\s*([^,\n]+)/i);
    if (nomeFallback) result.responsavelNome = nomeFallback[1].trim();
  }

  // E-mail: "e-mail: xxx@xxx.com" (prioridade) ou qualquer e-mail no texto
  const emailMatch = clean.match(/e-?mail:?\s*([\w.+-]+@[\w-]+\.[\w.-]+)/i);
  if (emailMatch) {
    result.emailDetectado = emailMatch[1].toLowerCase();
  } else {
    const anyEmail = clean.match(/([\w.+-]+@[\w-]+\.[\w.-]+)/);
    if (anyEmail) result.emailDetectado = anyEmail[1].toLowerCase();
  }

  // CPF nº xxx.xxx.xxx-xx (ou "CPF: xxx" ou "CPF xxx")
  const cpfMatch = clean.match(/CPF\s*(?:n[º°]?|:)?\s*([\d]{3}[.,]?[\d]{3}[.,]?[\d]{3}[\-.]?[\d]{2})/i);
  if (cpfMatch) result.responsavelCpf = cpfMatch[1].trim();

  // Confiança: baseada nos campos-chave extraídos
  const principais = [result.responsavelNome, result.emailDetectado, result.responsavelCpf];
  result._confianca = principais.filter(Boolean).length / principais.length;

  return result;
}

app.post('/api/parse-sised', upload.single('contract'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Nenhum PDF enviado.' });
    }
    const parsed = await pdfParse(req.file.buffer);
    const texto = parsed.text || '';

    // 1) Tenta parser SISED
    const dadosSised = parseSisedContract(texto);
    if (dadosSised._confianca >= 0.5) {
      return res.json({ ok: true, dados: dadosSised });
    }

    // 2) Tenta parser de contratos escolares (Termo de Adesão / Serviços Educacionais)
    const dadosContrato = parseContratoEscolar(texto);
    if (dadosContrato._confianca >= 0.33) {
      return res.json({ ok: true, dados: dadosContrato });
    }

    // 3) Fallback genérico: tenta extrair ao menos e-mail e nome do texto bruto
    const emailGenerico = texto.match(/e-?mail:\s*([\w.+-]+@[\w-]+\.[\w.-]+)/i)
      || texto.match(/([\w.+-]+@[\w-]+\.[\w.-]+)/);
    const fallback = {
      responsavelNome: dadosSised.responsavelNome || dadosContrato.responsavelNome || null,
      emailDetectado: emailGenerico ? emailGenerico[1].toLowerCase() : null,
      _fonte: 'generico',
      _confianca: 0,
    };
    const temAlgo = fallback.responsavelNome || fallback.emailDetectado;

    if (temAlgo) {
      return res.json({
        ok: true,
        dados: fallback,
        sugestao: 'Template não reconhecido totalmente — dados parciais extraídos.',
      });
    }

    return res.json({
      ok: false,
      motivo: 'pdf_nao_reconhecido',
      dados: dadosSised,
      sugestao: 'PDF não reconhecido. Preencha manualmente.',
    });
  } catch (err) {
    console.error('parse-sised error:', err.message);
    return res.status(500).json({ error: err.message });
  }
});

// ─── Lista de unidades (para popular o dropdown do frontend) ──────────────────
app.get('/api/units', (_req, res) => {
  res.json({ units: UNITS, default: DEFAULT_UNIT_ID });
});

// ─── Lista envelopes do Clicksign e classifica por fase (Kanban) ──────────────
//
// Fases:
//   signing_school        → escola ainda não auto-assinou
//   waiting_responsavel   → escola assinou, responsável pendente
//   signed                → closed (ambos assinaram)
//   rejected              → canceled / refused / expired
//
app.get('/api/envelopes', async (_req, res) => {
  try {
    // A API v3 do Clicksign limita page[size] em 50 — paginamos até 5 páginas (250 envelopes)
    const envelopes = [];
    const included  = [];
    const MAX_PAGES = 5;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { data } = await clicksign.get('/envelopes', {
        params: { 'include': 'signers,documents', 'page[size]': 50, 'page[number]': page },
      });
      const items = data.data || [];
      envelopes.push(...items);
      included.push(...(data.included || []));
      if (items.length < 50) break; // última página
    }

    // Indexa included por tipo+id
    const signersById   = {};
    const documentsById = {};
    included.forEach((r) => {
      if (r.type === 'signers')   signersById[r.id]   = r;
      if (r.type === 'documents') documentsById[r.id] = r;
    });

    const senderEmails = UNITS.map((u) => u.sender.toLowerCase());

    const classified = envelopes.map((env) => {
      const attrs = env.attributes || {};
      const rels  = env.relationships || {};

      const signerIds = (rels.signers?.data   || []).map((s) => s.id);
      const docIds    = (rels.documents?.data || []).map((d) => d.id);
      const signers   = signerIds.map((id) => signersById[id]).filter(Boolean);
      const documents = docIds.map((id) => documentsById[id]).filter(Boolean);

      // Separa remetente(s) dos demais signatários
      const senderSigners = signers.filter((s) =>
        senderEmails.includes((s.attributes?.email || '').toLowerCase())
      );
      const otherSigners = signers.filter(
        (s) => !senderEmails.includes((s.attributes?.email || '').toLowerCase())
      );

      const senderSignedFlag =
        senderSigners.length > 0 && senderSigners.every((s) => !!s.attributes?.signed_at);
      const othersSignedFlag =
        otherSigners.length > 0 && otherSigners.every((s) => !!s.attributes?.signed_at);

      // Classifica fase
      let phase;
      const status = attrs.status;
      if (status === 'closed' || status === 'auto_close') {
        phase = 'signed';
      } else if (status === 'canceled' || status === 'refused' || status === 'expired') {
        phase = 'rejected';
      } else {
        // Tudo que está em andamento (running/draft/etc) vai pra "Aguardando Responsável"
        // — a auto-assinatura da escola é instantânea e transparente
        phase = 'waiting_responsavel';
      }

      // Identifica unidade pela assinatura do remetente (ou pelo prefixo do nome)
      let unit = UNITS.find((u) =>
        senderSigners.some((s) => (s.attributes?.email || '').toLowerCase() === u.sender.toLowerCase())
      );
      if (!unit) {
        const match = (attrs.name || '').match(/^\[([^\]]+)\]/);
        if (match) unit = UNITS.find((u) => u.name === match[1]);
      }

      const responsavel = otherSigners[0];
      const timestamps = {
        created_at: attrs.created_at,
        updated_at: attrs.updated_at,
        finished_at: attrs.finished_at,
      };

      return {
        id: env.id,
        name: attrs.name || '(sem nome)',
        status,
        phase,
        unit: unit ? { id: unit.id, name: unit.name, sender: unit.sender } : null,
        documents: documents.map((d) => ({ id: d.id, filename: d.attributes?.filename })),
        responsavel: responsavel
          ? {
              id: responsavel.id,
              name: responsavel.attributes?.name,
              email: responsavel.attributes?.email,
              phone: responsavel.attributes?.phone_number,
              signed_at: responsavel.attributes?.signed_at,
            }
          : null,
        sender_signed: senderSignedFlag,
        archive: archiveStatus.get(env.id) || null,
        ...timestamps,
      };
    });

    // Ordena: mais recentes primeiro
    classified.sort((a, b) =>
      new Date(b.updated_at || b.created_at || 0) - new Date(a.updated_at || a.created_at || 0)
    );

    const phases = {
      waiting_responsavel: [],
      signed:              [],
      rejected:            [],
    };
    classified.forEach((e) => phases[e.phase]?.push(e));

    res.json({ total: classified.length, phases });
  } catch (err) {
    const detail = err.response?.data?.errors?.[0]?.detail || err.message;
    console.error('❌ /api/envelopes:', detail);
    res.status(err.response?.status || 500).json({ error: detail });
  }
});

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  const apiUrl = process.env.API_URL || 'https://sandbox.clicksign.com/api/v3';
  const token = process.env.CLICKSIGN_TOKEN;
  res.json({
    status: 'ok',
    ts: new Date().toISOString(),
    api_url: apiUrl,
    ambiente: apiUrl.includes('sandbox') ? 'SANDBOX' : 'PRODUCAO',
    token_configurado: !!token,
    token_preview: token ? `${token.substring(0, 8)}...` : 'NÃO DEFINIDO',
    auth_method: 'email',
    auto_sign_sender: AUTO_SIGN_SENDER,
    webhook_url: '/api/webhook/clicksign',
    webhook_secret_configured: !!process.env.CLICKSIGN_WEBHOOK_SECRET,
    drive: {
      enabled: DRIVE_ENABLED,
      folder_configured: !!DRIVE_FOLDER_ID,
      credentials_configured: !!process.env.GOOGLE_SERVICE_ACCOUNT_JSON,
      archived_count: Array.from(archiveStatus.values()).filter((a) => a.status === 'archived').length,
      pending_count: Array.from(archiveStatus.values()).filter((a) => a.status !== 'archived').length,
    },
  });
});

// ─── Servir frontend React (produção) ─────────────────────────────────────────
if (isProd) {
  const distPath = path.join(__dirname, 'frontend', 'dist');
  app.use(express.static(distPath));
  app.get(/^(?!\/api).*/, (_req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

// ─── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  const apiUrl = process.env.API_URL || 'https://sandbox.clicksign.com/api/v3';
  console.log(`\n🚀 Servidor: http://localhost:${PORT}`);
  console.log(`   Modo: ${isProd ? '🟢 PRODUÇÃO' : '🧪 desenvolvimento'}`);
  console.log(`   Clicksign: ${apiUrl.includes('sandbox') ? '🧪 Sandbox' : '🔴 Produção'}`);
  console.log(`   Token: ${process.env.CLICKSIGN_TOKEN ? '✅' : '❌ FALTANDO'}\n`);
});
