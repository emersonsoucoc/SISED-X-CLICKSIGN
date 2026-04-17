require('dotenv').config();
const express = require('express');
const multer = require('multer');
const cors = require('cors');
const axios = require('axios');

const app = express();
const PORT = process.env.PORT || 3001;

// ─── Middleware ────────────────────────────────────────────────────────────────
app.use(cors({ origin: process.env.FRONTEND_URL || 'http://localhost:3000' }));
app.use(express.json());

// ─── Multer (memória → Base64 direto, sem gravar em disco) ────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === 'application/pdf') {
      cb(null, true);
    } else {
      cb(new Error('Apenas arquivos PDF são aceitos.'), false);
    }
  },
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
});

// ─── Cliente Axios configurado para API v3 ────────────────────────────────────
//
// ✅ API 3.0: token vai no HEADER Authorization, não na URL.
//    Content-Type obrigatório: application/vnd.api+json (JSON:API standard)
//
const clicksign = axios.create({
  baseURL: process.env.API_URL || 'https://sandbox.clicksign.com/api/v3',
  headers: {
    'Content-Type': 'application/vnd.api+json',
    'Accept': 'application/vnd.api+json',
  },
});

// Injeta o token em cada requisição via interceptor
clicksign.interceptors.request.use((config) => {
  const token = process.env.CLICKSIGN_TOKEN;
  if (!token) throw new Error('CLICKSIGN_TOKEN não configurado no .env');
  config.headers['Authorization'] = token;
  return config;
});

// ─── ETAPA 1 — Criar Envelope (container do processo) ─────────────────────────
async function createEnvelope(filename) {
  const { data } = await clicksign.post('/envelopes', {
    data: {
      type: 'envelopes',
      attributes: {
        name: filename,
        // locale: 'pt-BR',           // opcional
        // auto_close: true,          // opcional: fecha sozinho após todos assinarem
        // deadline_at: null,         // opcional: prazo de validade (ISO 8601)
      },
    },
  });

  return data.data; // { id, type, attributes: { name, status, ... } }
}

// ─── ETAPA 2 — Adicionar Documento ao Envelope ────────────────────────────────
async function addDocument(envelopeId, fileBuffer, originalName) {
  const safeName = originalName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')    // Remove acentos
    .replace(/[^a-zA-Z0-9._-]/g, '_')  // Caracteres especiais → _
    .toLowerCase();

  // A API v3 recebe o Base64 puro (sem o prefixo "data:application/pdf;base64,")
  const fileBase64 = fileBuffer.toString('base64');

  const { data } = await clicksign.post(`/envelopes/${envelopeId}/documents`, {
    data: {
      type: 'documents',
      attributes: {
        filename: safeName,
        file: fileBase64,
        // metadata: {}   // opcional: dados customizados retornados nos webhooks
      },
    },
  });

  return data.data; // { id, type, attributes: { filename, status, ... } }
}

// ─── ETAPA 3 — Adicionar Signatário ao Envelope ───────────────────────────────
async function addSigner(envelopeId, name, email) {
  const { data } = await clicksign.post(`/envelopes/${envelopeId}/signers`, {
    data: {
      type: 'signers',
      attributes: {
        name,   // Obrigatório: mínimo duas palavras
        email,  // Necessário para notificação por e-mail
        // phone_number: '',           // Necessário para notificação por WhatsApp/SMS
        // birthday: null,             // Opcional: YYYY-MM-DD
        // documentation: '',          // Opcional: CPF no formato XXX.XXX.XXX-XX
        // has_documentation: false,   // Default false
        // refusable: false,           // Permite recusar a assinatura
        communicate_events: {
          signature_request: 'email', // Canal para solicitar assinatura
          signature_reminder: 'email', // Canal para lembretes
          document_signed: 'email',   // Canal para confirmação
        },
      },
    },
  });

  return data.data; // { id, type, attributes: { name, email, ... } }
}

// ─── ETAPA 4 — Criar Requisito (vincula signatário ↔ documento) ───────────────
//
// A API v3 exige NO MÍNIMO 2 requisitos por documento para ativar o envelope:
//   1) Qualificação (qual o papel do signatário: sign, approve, etc.)
//   2) Autenticação (como ele se autentica: email token, PIX, biometria, etc.)
//
async function createRequirements(envelopeId, documentId, signerId) {
  // 4a. Requisito de Qualificação (papel do signatário)
  await clicksign.post(`/envelopes/${envelopeId}/requirements`, {
    data: {
      type: 'requirements',
      attributes: {
        action: 'provide_evidence', // Assinar o documento
      },
      relationships: {
        document: {
          data: { type: 'documents', id: documentId },
        },
        signer: {
          data: { type: 'signers', id: signerId },
        },
      },
    },
  });

  // 4b. Requisito de Autenticação (token enviado por e-mail)
  await clicksign.post(`/envelopes/${envelopeId}/requirements`, {
    data: {
      type: 'requirements',
      attributes: {
        action: 'authenticate',
        auth: 'email', // Opções: 'email' | 'sms' | 'whatsapp' | 'pix' | 'selfie'
      },
      relationships: {
        document: {
          data: { type: 'documents', id: documentId },
        },
        signer: {
          data: { type: 'signers', id: signerId },
        },
      },
    },
  });
}

// ─── ETAPA 5 — Ativar o Envelope (muda status draft → running) ────────────────
async function activateEnvelope(envelopeId) {
  const { data } = await clicksign.patch(`/envelopes/${envelopeId}`, {
    data: {
      id: envelopeId,
      type: 'envelopes',
      attributes: {
        status: 'running',
      },
    },
  });

  return data.data;
}

// ─── ETAPA 6 — Notificar Signatário (dispara o e-mail com link de assinatura) ─
async function notifySigner(envelopeId, signerId) {
  await clicksign.post(
    `/envelopes/${envelopeId}/signers/${signerId}/notifications`,
    {
      data: {
        type: 'notifications',
        attributes: {},
      },
    }
  );
}

// ─── Rota principal ────────────────────────────────────────────────────────────
app.post('/api/send-contract', upload.single('contract'), async (req, res) => {
  try {
    // ── Validações ─────────────────────────────────────────────────────────────
    if (!req.file) {
      return res.status(400).json({ error: 'Nenhum arquivo PDF enviado.' });
    }

    const { name, email } = req.body;

    if (!name?.trim() || !email?.trim()) {
      return res.status(400).json({ error: 'Nome e e-mail são obrigatórios.' });
    }

    // Clicksign exige no mínimo nome + sobrenome
    if (name.trim().split(' ').filter(Boolean).length < 2) {
      return res.status(400).json({ error: 'Informe o nome completo (nome e sobrenome).' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: 'Formato de e-mail inválido.' });
    }

    const signerName = name.trim();
    const signerEmail = email.trim().toLowerCase();
    const filename = req.file.originalname;

    console.log(`\n📄 Iniciando envio: ${filename} (${(req.file.size / 1024).toFixed(1)} KB)`);
    console.log(`   Signatário: ${signerName} <${signerEmail}>`);

    // ── Sequência API v3 Clicksign ─────────────────────────────────────────────

    // 1. Criar Envelope
    const envelope = await createEnvelope(filename);
    const envelopeId = envelope.id;
    console.log(`✅ [1/6] Envelope criado — id: ${envelopeId}`);

    // 2. Adicionar Documento ao Envelope
    const document = await addDocument(envelopeId, req.file.buffer, filename);
    const documentId = document.id;
    console.log(`✅ [2/6] Documento adicionado — id: ${documentId}`);

    // 3. Adicionar Signatário ao Envelope
    const signer = await addSigner(envelopeId, signerName, signerEmail);
    const signerId = signer.id;
    console.log(`✅ [3/6] Signatário adicionado — id: ${signerId}`);

    // 4. Criar Requisitos (qualificação + autenticação)
    await createRequirements(envelopeId, documentId, signerId);
    console.log(`✅ [4/6] Requisitos criados`);

    // 5. Ativar Envelope (draft → running)
    await activateEnvelope(envelopeId);
    console.log(`✅ [5/6] Envelope ativado`);

    // 6. Notificar Signatário (dispara e-mail com link)
    await notifySigner(envelopeId, signerId);
    console.log(`✅ [6/6] Notificação enviada para ${signerEmail}`);

    // ── Resposta de sucesso ────────────────────────────────────────────────────
    return res.status(201).json({
      success: true,
      message: 'Contrato enviado com sucesso para assinatura!',
      envelope_id: envelopeId,
      document_id: documentId,
      signer_id: signerId,
      filename: document.attributes?.filename || filename,
    });
  } catch (error) {
    // A API v3 retorna erros no formato JSON:API: { errors: [{ title, detail }] }
    const apiErrors = error.response?.data?.errors;
    const errorMessage = apiErrors?.[0]?.detail
      || apiErrors?.[0]?.title
      || error.response?.data?.message
      || error.message
      || 'Erro interno ao processar o contrato.';

    const statusCode = error.response?.status || 500;

    console.error('\n❌ Erro Clicksign:', {
      status: statusCode,
      message: errorMessage,
      errors: apiErrors,
      raw: error.response?.data,
    });

    return res.status(statusCode).json({
      error: errorMessage,
      ...(process.env.NODE_ENV === 'development' && {
        debug: error.response?.data,
      }),
    });
  }
});

// ─── Health check ──────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ status: 'ok', timestamp: new Date().toISOString() }));

// ─── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  const apiUrl = process.env.API_URL || 'https://sandbox.clicksign.com/api/v3';
  const isSandbox = apiUrl.includes('sandbox');

  console.log(`🚀 Servidor rodando em http://localhost:${PORT}`);
  console.log(`   Ambiente: ${isSandbox ? '🧪 SANDBOX (testes)' : '🔴 PRODUÇÃO'}`);
  console.log(`   API URL: ${apiUrl}`);
  console.log(`   Token: ${process.env.CLICKSIGN_TOKEN ? '✅ Configurado' : '❌ FALTANDO — configure o .env!'}`);
});
