import { useState, useRef, useEffect, useCallback } from 'react';

const API_BASE = import.meta.env.VITE_API_URL || '';

// ─── Utils ─────────────────────────────────────────────────────────────────────
const initials = (name = '') =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase())
    .join('') || '?';

const formatDate = (iso) => {
  if (!iso) return '';
  const d = new Date(iso);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const yesterday = new Date(today); yesterday.setDate(today.getDate() - 1);
  const sameYesterday = d.toDateString() === yesterday.toDateString();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `Hoje, ${hh}:${mm}`;
  if (sameYesterday) return `Ontem, ${hh}:${mm}`;
  return `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}, ${hh}:${mm}`;
};

const unitColorClass = (unitId) => {
  switch (unitId) {
    case 'coclauro':    return { bg: '#e0e7ff', color: '#3730a3' };
    case 'ped_imbui':   return { bg: '#fce7f3', color: '#9d174d' };
    case 'coc_horto':   return { bg: '#dcfce7', color: '#166534' };
    case 'anglo_lauro': return { bg: '#fef3c7', color: '#92400e' };
    default:            return { bg: '#e2e8f0', color: '#334155' };
  }
};

// ─── Componente principal ──────────────────────────────────────────────────────
export default function App() {
  const [units, setUnits] = useState([]);
  const [phases, setPhases] = useState({ waiting_responsavel: [], signed: [], rejected: [] });
  const [loadingBoard, setLoadingBoard] = useState(true);
  const [boardError, setBoardError] = useState('');
  const [filterUnit, setFilterUnit] = useState('all');
  const [search, setSearch] = useState('');

  // Carregar unidades
  useEffect(() => {
    fetch(`${API_BASE}/api/units`)
      .then((r) => r.json())
      .then((d) => setUnits(d.units || []))
      .catch(() => {});
  }, []);

  // Carregar envelopes + polling
  const loadEnvelopes = useCallback(async () => {
    try {
      const res = await fetch(`${API_BASE}/api/envelopes`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Falha ao carregar envelopes');
      setPhases(data.phases);
      setBoardError('');
    } catch (err) {
      setBoardError(err.message);
    } finally {
      setLoadingBoard(false);
    }
  }, []);

  useEffect(() => {
    loadEnvelopes();
    const id = setInterval(loadEnvelopes, 30000); // poll a cada 30s
    return () => clearInterval(id);
  }, [loadEnvelopes]);

  // Filtro
  const filterCard = (c) => {
    if (filterUnit !== 'all' && c.unit?.id !== filterUnit) return false;
    if (search) {
      const q = search.toLowerCase();
      const blob = [c.name, c.responsavel?.name, c.responsavel?.email, ...(c.documents?.map((d) => d.filename) || [])]
        .filter(Boolean).join(' ').toLowerCase();
      if (!blob.includes(q)) return false;
    }
    return true;
  };

  const filtered = {
    waiting_responsavel: phases.waiting_responsavel.filter(filterCard),
    signed:              phases.signed.filter(filterCard),
    rejected:            phases.rejected.filter(filterCard),
  };

  return (
    <div style={styles.page}>
      {/* Topbar */}
      <div style={styles.topbar}>
        <div style={styles.brand}>
          <span style={styles.brandName}>Grupo PED</span>
          <span style={styles.brandDivider}>×</span>
          <span style={styles.brandSub}>Clicksign</span>
        </div>
        <div style={styles.topbarActions}>
          <input
            style={styles.search}
            placeholder="Buscar por signatário, e-mail ou contrato…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <button style={styles.refreshBtn} onClick={loadEnvelopes} title="Atualizar">↻</button>
        </div>
      </div>

      {/* Filtros */}
      <div style={styles.filters}>
        <span style={styles.filterLabel}>Unidade</span>
        <Chip active={filterUnit === 'all'} onClick={() => setFilterUnit('all')}>Todas</Chip>
        {units.map((u) => (
          <Chip key={u.id} active={filterUnit === u.id} onClick={() => setFilterUnit(u.id)}>
            {u.name}
          </Chip>
        ))}
      </div>

      {/* Board */}
      <div style={styles.board}>
        {/* Coluna 1: Novo Envio (form vive aqui) */}
        <Column title="Novo Envio" dotColor="#94a3b8" headerBg="#f8fafc" count="+">
          <NewContractForm units={units} onSent={loadEnvelopes} />
        </Column>

        {/* Coluna 2: Aguardando Responsável */}
        <Column
          title="Aguardando Responsável"
          dotColor="#2563eb"
          headerBg="#eff6ff"
          count={filtered.waiting_responsavel.length}
          loading={loadingBoard}
        >
          {filtered.waiting_responsavel.map((env) => (
            <EnvelopeCard key={env.id} env={env} phase="waiting" />
          ))}
        </Column>

        {/* Coluna 3: Assinado */}
        <Column
          title="Assinado"
          dotColor="#16a34a"
          headerBg="#dcfce7"
          count={filtered.signed.length}
          loading={loadingBoard}
        >
          {filtered.signed.map((env) => (
            <EnvelopeCard key={env.id} env={env} phase="signed" />
          ))}
        </Column>

        {/* Coluna 4: Recusado / Cancelado */}
        <Column
          title="Recusado / Cancelado"
          dotColor="#dc2626"
          headerBg="#fee2e2"
          count={filtered.rejected.length}
          loading={loadingBoard}
        >
          {filtered.rejected.map((env) => (
            <EnvelopeCard key={env.id} env={env} phase="rejected" />
          ))}
        </Column>
      </div>

      {boardError && (
        <div style={styles.errorBanner}>⚠️ {boardError}</div>
      )}
    </div>
  );
}

// ─── Chip ──────────────────────────────────────────────────────────────────────
function Chip({ children, active, onClick }) {
  return (
    <span
      onClick={onClick}
      style={{ ...styles.chip, ...(active ? styles.chipActive : {}) }}
    >
      {children}
    </span>
  );
}

// ─── Column ────────────────────────────────────────────────────────────────────
function Column({ title, dotColor, headerBg, count, loading, children }) {
  return (
    <div style={styles.column}>
      <div style={{ ...styles.colHeader, background: headerBg }}>
        <span style={styles.colTitle}>
          <span style={{ ...styles.colDot, background: dotColor }} />
          {title}
        </span>
        <span style={styles.colCount}>{count}</span>
      </div>
      <div style={styles.colBody}>
        {loading && count === 0 ? (
          <div style={styles.colLoading}>Carregando…</div>
        ) : (
          children
        )}
        {!loading && count === 0 && typeof count === 'number' && (
          <div style={styles.colEmpty}>— vazio —</div>
        )}
      </div>
    </div>
  );
}

// ─── Card de envelope ──────────────────────────────────────────────────────────
function EnvelopeCard({ env, phase }) {
  const unitColors = unitColorClass(env.unit?.id);
  const docCount = env.documents?.length || 0;
  const titleRaw = env.name.replace(/^\[[^\]]+\]\s*/, '');

  return (
    <div style={styles.card}>
      {env.unit && (
        <span style={{ ...styles.cardUnit, background: unitColors.bg, color: unitColors.color }}>
          {env.unit.name}
        </span>
      )}
      <div style={styles.cardTitle}>{titleRaw}</div>

      {env.responsavel && (
        <div style={styles.cardSigner}>
          <div style={styles.cardAvatar}>{initials(env.responsavel.name)}</div>
          <span style={styles.cardSignerText}>
            {env.responsavel.name} · {env.responsavel.email}
          </span>
        </div>
      )}

      <div style={styles.cardMeta}>
        <span>📎 {docCount} PDF{docCount > 1 ? 's' : ''}</span>
        <span>📅 {formatDate(env.updated_at || env.created_at)}</span>
      </div>

      {/* Progresso das assinaturas */}
      {phase !== 'rejected' && (
        <div style={styles.progress}>
          <span style={env.sender_signed ? styles.sigDone : styles.sigWait}>
            {env.sender_signed ? '✅' : '⏳'} Escola
          </span>
          <span style={env.responsavel?.signed_at ? styles.sigDone : (env.sender_signed ? styles.sigWait : styles.sigNone)}>
            {env.responsavel?.signed_at ? '✅' : (env.sender_signed ? '⏳' : '○')} Responsável
          </span>
        </div>
      )}

      {phase === 'rejected' && (
        <div style={styles.cardBadges}>
          <span style={{ ...styles.badge, background: '#fee2e2', color: '#991b1b' }}>
            ❌ {env.status}
          </span>
        </div>
      )}

      {/* Badge de arquivamento no Drive (apenas em envelopes assinados) */}
      {phase === 'signed' && <ArchiveBadge envelopeId={env.id} archive={env.archive} />}
    </div>
  );
}

// ─── Badge de arquivamento ─────────────────────────────────────────────────────
function ArchiveBadge({ envelopeId, archive }) {
  const [localStatus, setLocalStatus] = useState(archive?.status || null);

  const handleRetry = async (e) => {
    e.stopPropagation();
    setLocalStatus('pending');
    try {
      const res = await fetch(`${API_BASE}/api/envelopes/${envelopeId}/archive`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        setLocalStatus('failed');
        alert(data.error || 'Falha ao arquivar');
      }
    } catch {
      setLocalStatus('failed');
    }
  };

  const status = localStatus || archive?.status;

  if (status === 'archived') {
    const firstLink = archive?.files?.[0]?.link;
    return (
      <div style={styles.cardBadges}>
        <span style={{ ...styles.badge, background: '#dcfce7', color: '#166534' }}>
          📁 Salvo no Drive
        </span>
        {firstLink && (
          <a href={firstLink} target="_blank" rel="noreferrer" style={styles.cardLink}>abrir ↗</a>
        )}
      </div>
    );
  }
  if (status === 'pending') {
    return (
      <div style={styles.cardBadges}>
        <span style={{ ...styles.badge, background: '#fef3c7', color: '#92400e' }}>
          📁 Arquivando…
        </span>
      </div>
    );
  }
  if (status === 'failed') {
    return (
      <div style={styles.cardBadges}>
        <span style={{ ...styles.badge, background: '#fee2e2', color: '#991b1b' }}>
          ⚠️ Falha ao arquivar
        </span>
        <span style={styles.cardLink} onClick={handleRetry}>tentar novamente ↻</span>
      </div>
    );
  }
  if (status === 'pending_config') {
    return (
      <div style={styles.cardBadges}>
        <span style={{ ...styles.badge, background: '#e0e7ff', color: '#3730a3' }}>
          📁 Aguardando pasta do Drive
        </span>
      </div>
    );
  }
  // Ainda não arquivado — oferece botão
  return (
    <div style={styles.cardBadges}>
      <span style={styles.cardLink} onClick={handleRetry}>📁 Salvar no Drive</span>
    </div>
  );
}

// ─── Formulário de novo envio (vive no card da coluna 1) ──────────────────────
function NewContractForm({ units, onSent }) {
  const [files, setFiles] = useState([]);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [unitId, setUnitId] = useState('coclauro');
  const [status, setStatus] = useState('idle');
  const [errorMsg, setErrorMsg] = useState('');
  const [autoFill, setAutoFill] = useState(null); // { alunoNome, confianca, emailFaltando }
  const [parsing, setParsing] = useState(false);
  const fileRef = useRef(null);

  const currentUnit = units.find((u) => u.id === unitId);

  useEffect(() => {
    if (units.length && !units.some((u) => u.id === unitId)) setUnitId(units[0].id);
  }, [units]);

  const tryAutoFillFromSised = async (pdfFile) => {
    try {
      setParsing(true);
      setAutoFill(null);
      const fd = new FormData();
      fd.append('contract', pdfFile);
      const res = await fetch(`${API_BASE}/api/parse-sised`, { method: 'POST', body: fd });
      if (!res.ok) {
        const txt = await res.text().catch(() => '');
        console.warn('parse-sised HTTP', res.status, txt);
        setAutoFill({ erro: `Parser indisponível (HTTP ${res.status}). Preencha manualmente.` });
        return;
      }
      const data = await res.json();
      console.log('parse-sised:', data);
      if (!data.ok || !data.dados) {
        setAutoFill({ erro: data.sugestao || 'Template não reconhecido como SISED. Preenchimento manual.' });
        return;
      }
      const d = data.dados;
      setName((prev) => prev || d.responsavelNome || '');
      if (d.emailDetectado) setEmail((prev) => prev || d.emailDetectado);
      const fonte = d._fonte || 'sised';
      setAutoFill({
        alunoNome: d.alunoNome,
        responsavelNome: d.responsavelNome,
        emailFaltando: !d.emailDetectado,
        confianca: d._confianca,
        fonte,
      });
    } catch (err) {
      console.warn('parse-sised falhou:', err.message);
      setAutoFill({ erro: `Erro ao ler PDF: ${err.message}` });
    } finally {
      setParsing(false);
    }
  };

  const addFiles = (list) => {
    const pdfs = Array.from(list).filter((f) => f.type === 'application/pdf');
    if (!pdfs.length) return setErrorMsg('Apenas PDFs.');
    const hadFiles = files.length > 0;
    setFiles((prev) => {
      const seen = new Set(prev.map((f) => `${f.name}-${f.size}`));
      const merged = [...prev];
      pdfs.forEach((f) => {
        const k = `${f.name}-${f.size}`;
        if (!seen.has(k)) merged.push(f);
      });
      return merged.slice(0, 10);
    });
    setErrorMsg('');
    // Auto-parse SISED apenas no primeiro PDF (para não sobrescrever)
    if (!hadFiles && pdfs[0]) tryAutoFillFromSised(pdfs[0]);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setErrorMsg('');
    if (!files.length) return setErrorMsg('Selecione ao menos um PDF.');
    if (!name.trim()) return setErrorMsg('Nome completo.');
    if (!email.trim()) return setErrorMsg('E-mail.');

    setStatus('loading');
    const fd = new FormData();
    files.forEach((f) => fd.append('contracts', f));
    fd.append('name', name.trim());
    fd.append('email', email.trim().toLowerCase());
    fd.append('unit_id', unitId);

    try {
      const res = await fetch(`${API_BASE}/api/send-contract`, { method: 'POST', body: fd });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Erro ao enviar');
      // Sucesso → limpa e atualiza board
      setFiles([]); setName(''); setEmail(''); setAutoFill(null);
      if (fileRef.current) fileRef.current.value = '';
      setStatus('sent');
      setTimeout(() => setStatus('idle'), 2500);
      onSent?.();
    } catch (err) {
      setErrorMsg(err.message);
      setStatus('idle');
    }
  };

  return (
    <form onSubmit={handleSubmit} style={styles.cardForm}>
      <div style={styles.formHeader}>
        <span style={styles.formBadge}>📝 Rascunho</span>
        {status === 'sent' && <span style={styles.formBadgeSent}>✅ Enviado!</span>}
      </div>

      <div style={styles.formField}>
        <label style={styles.formLabel}>Unidade</label>
        <select
          value={unitId}
          onChange={(e) => setUnitId(e.target.value)}
          style={styles.formInput}
          disabled={status === 'loading'}
        >
          {units.map((u) => (
            <option key={u.id} value={u.id} disabled={u.active === false}>
              {u.name}{u.active === false ? ' (em breve)' : ''}
            </option>
          ))}
        </select>
        {currentUnit?.sender && (
          <span style={styles.formHint}>
            Remetente: <strong>{currentUnit.sender}</strong>
          </span>
        )}
      </div>

      <div style={styles.formField}>
        <label style={styles.formLabel}>Contratos (PDF)</label>
        <div style={styles.miniDrop} onClick={() => fileRef.current?.click()}>
          <input
            ref={fileRef}
            type="file"
            accept=".pdf,application/pdf"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => e.target.files?.length && addFiles(e.target.files)}
          />
          {files.map((f, i) => (
            <div key={i} style={styles.miniFile}>
              <span>📄</span>
              <div style={styles.miniFileInfo}>
                <span style={styles.miniFileName}>{f.name}</span>
                <span style={styles.miniFileSize}>{(f.size / 1024).toFixed(0)} KB</span>
              </div>
              <span
                style={styles.miniX}
                onClick={(e) => { e.stopPropagation(); setFiles(files.filter((_, j) => j !== i)); }}
              >×</span>
            </div>
          ))}
          <div style={styles.miniDropAdd}>
            {files.length === 0 ? '+ Clique ou arraste PDFs aqui' : `+ Adicionar PDF (${files.length}/10)`}
          </div>
        </div>
        {parsing && <div style={styles.parsingHint}>🔍 Lendo contrato…</div>}
        {autoFill && !parsing && !autoFill.erro && (
          <div style={styles.sisedHint}>
            {autoFill.fonte === 'sised' ? (
              <>✨ Detectado SISED — <strong>{autoFill.alunoNome || '—'}</strong>
              {autoFill.responsavelNome && <> · resp.: {autoFill.responsavelNome}</>}</>
            ) : (
              <>✨ Contrato detectado — <strong>{autoFill.responsavelNome || '—'}</strong></>
            )}
            {autoFill.emailFaltando && <div style={styles.sisedWarn}>⚠ E-mail não encontrado no PDF — preencha manualmente abaixo.</div>}
          </div>
        )}
        {autoFill?.erro && !parsing && (
          <div style={{ ...styles.sisedHint, background: '#fef3c7', borderColor: '#fcd34d', color: '#92400e' }}>
            ⚠ {autoFill.erro}
          </div>
        )}
      </div>

      <div style={styles.formField}>
        <label style={styles.formLabel}>Nome completo</label>
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Ex.: João Pereira"
          style={styles.formInput}
          disabled={status === 'loading'}
        />
      </div>

      <div style={styles.formField}>
        <label style={styles.formLabel}>E-mail {autoFill && !autoFill.erro && !email && <span style={{ color: '#dc2626', fontWeight: 700 }}>*</span>}</label>
        <input
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          placeholder={autoFill && !autoFill.erro ? '⚠ Preencha — não vem no SISED' : 'joao@gmail.com'}
          style={{
            ...styles.formInput,
            ...(autoFill && !autoFill.erro && !email ? { borderColor: '#f59e0b', background: '#fffbeb' } : {}),
          }}
          disabled={status === 'loading'}
        />
      </div>

      {errorMsg && <div style={styles.formError}>{errorMsg}</div>}

      <button
        type="submit"
        style={{ ...styles.formSubmit, ...(status === 'loading' ? styles.formSubmitLoading : {}) }}
        disabled={status === 'loading'}
      >
        {status === 'loading' ? 'Enviando…' : 'Enviar para Assinatura →'}
      </button>
      <p style={styles.formFoot}>A escola assinará automaticamente após o envio.</p>
    </form>
  );
}

// ─── Estilos ───────────────────────────────────────────────────────────────────
const C = {
  notary: '#162040',
  cream: '#f7f5f0',
  ink: '#0f1724',
  blue: '#2563eb',
  blueDark: '#1d4ed8',
  crimson: '#dc2626',
  ledger: '#e2e8f0',
  muted: '#64748b',
  body: '#334155',
  white: '#ffffff',
  green: '#16a34a',
  amber: '#d97706',
};

const styles = {
  page: {
    minHeight: '100vh',
    background: C.cream,
    fontFamily: "'Inter', system-ui, -apple-system, sans-serif",
    color: C.ink,
  },
  topbar: {
    background: C.notary,
    padding: '14px 28px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: '16px',
    position: 'sticky',
    top: 0,
    zIndex: 10,
  },
  brand: { display: 'flex', alignItems: 'center', gap: '10px', color: C.white },
  brandName: { fontSize: '14px', fontWeight: '700', letterSpacing: '0.05em', textTransform: 'uppercase' },
  brandDivider: { color: '#4a6fa5', fontWeight: '300' },
  brandSub: { color: '#93b4e0', fontSize: '13px', fontWeight: '500' },
  topbarActions: { display: 'flex', alignItems: 'center', gap: '10px' },
  search: {
    background: 'rgba(255,255,255,0.08)',
    border: '1px solid rgba(255,255,255,0.12)',
    color: 'white',
    padding: '8px 14px',
    borderRadius: '8px',
    fontSize: '13px',
    width: '280px',
    outline: 'none',
    fontFamily: 'inherit',
  },
  refreshBtn: {
    background: C.blue,
    color: 'white',
    border: 'none',
    width: '36px',
    height: '36px',
    borderRadius: '8px',
    fontSize: '18px',
    cursor: 'pointer',
    fontWeight: '700',
  },
  filters: {
    padding: '14px 28px',
    display: 'flex',
    gap: '8px',
    alignItems: 'center',
    borderBottom: `1px solid ${C.ledger}`,
    background: 'white',
    flexWrap: 'wrap',
  },
  filterLabel: {
    fontSize: '11px', fontWeight: '700', color: C.muted,
    textTransform: 'uppercase', letterSpacing: '0.06em', marginRight: '4px',
  },
  chip: {
    padding: '6px 12px', fontSize: '12px', fontWeight: '600',
    background: '#f1f5f9', border: `1px solid ${C.ledger}`,
    borderRadius: '999px', cursor: 'pointer', color: C.body,
    userSelect: 'none',
  },
  chipActive: { background: C.notary, color: 'white', borderColor: C.notary },

  board: {
    padding: '18px 28px 40px',
    display: 'flex',
    gap: '16px',
    overflowX: 'auto',
    alignItems: 'flex-start',
  },
  column: {
    flex: '0 0 300px',
    background: 'white',
    borderRadius: '12px',
    boxShadow: `0 1px 2px rgba(16,30,64,0.06), 0 0 0 1px ${C.ledger}`,
    display: 'flex',
    flexDirection: 'column',
    maxHeight: 'calc(100vh - 170px)',
  },
  colHeader: {
    padding: '13px 16px',
    borderBottom: `1px solid ${C.ledger}`,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderRadius: '12px 12px 0 0',
  },
  colTitle: {
    fontSize: '12px', fontWeight: '700',
    letterSpacing: '0.05em', textTransform: 'uppercase',
    color: C.ink,
    display: 'flex', alignItems: 'center', gap: '8px',
  },
  colDot: { width: '8px', height: '8px', borderRadius: '50%' },
  colCount: {
    background: 'rgba(0,0,0,0.06)',
    fontSize: '11px', fontWeight: '700',
    padding: '2px 8px', borderRadius: '10px', color: C.body,
    minWidth: '22px', textAlign: 'center',
  },
  colBody: {
    padding: '10px',
    overflowY: 'auto',
    display: 'flex', flexDirection: 'column', gap: '10px',
    flex: 1,
  },
  colLoading: { fontSize: '12px', color: C.muted, textAlign: 'center', padding: '20px' },
  colEmpty: { fontSize: '11px', color: '#cbd5e1', textAlign: 'center', padding: '12px', fontStyle: 'italic' },

  card: {
    background: 'white',
    border: `1px solid ${C.ledger}`,
    borderRadius: '10px',
    padding: '12px 14px',
    cursor: 'pointer',
    display: 'flex', flexDirection: 'column', gap: '8px',
    transition: 'box-shadow 0.15s, transform 0.15s',
  },
  cardUnit: {
    fontSize: '10px', fontWeight: '700',
    letterSpacing: '0.05em', textTransform: 'uppercase',
    padding: '2px 6px', borderRadius: '4px',
    display: 'inline-block', alignSelf: 'flex-start',
  },
  cardTitle: {
    fontSize: '13px', fontWeight: '600',
    color: C.ink, lineHeight: '1.35', wordBreak: 'break-word',
  },
  cardSigner: {
    fontSize: '12px', color: C.body,
    display: 'flex', alignItems: 'center', gap: '6px',
  },
  cardAvatar: {
    width: '22px', height: '22px', borderRadius: '50%',
    background: 'linear-gradient(135deg, #6366f1, #8b5cf6)',
    color: 'white', fontSize: '10px', fontWeight: '700',
    display: 'flex', alignItems: 'center', justifyContent: 'center',
    flexShrink: 0,
  },
  cardSignerText: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
  cardMeta: {
    display: 'flex', alignItems: 'center', gap: '10px',
    fontSize: '11px', color: C.muted, flexWrap: 'wrap',
  },
  cardBadges: { display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' },
  cardLink: {
    fontSize: '11px', fontWeight: '600',
    color: C.blue, cursor: 'pointer',
    textDecoration: 'underline', textDecorationStyle: 'dotted',
  },
  badge: {
    fontSize: '10px', fontWeight: '600',
    padding: '2px 7px', borderRadius: '4px',
  },

  progress: {
    display: 'flex', alignItems: 'center', gap: '10px',
    paddingTop: '6px', borderTop: `1px dashed ${C.ledger}`,
    fontSize: '11px',
  },
  sigDone: { color: C.green, fontWeight: '600' },
  sigWait: { color: C.amber, fontWeight: '600' },
  sigNone: { color: C.muted },

  errorBanner: {
    position: 'fixed', bottom: '16px', right: '16px',
    background: '#fef2f2', border: '1px solid #fecaca',
    color: C.crimson, padding: '10px 16px',
    borderRadius: '8px', fontSize: '13px',
    boxShadow: '0 4px 12px rgba(0,0,0,0.1)',
  },

  // ─── Card-formulário ────────────────────────────────────────────────────────
  cardForm: {
    background: 'white',
    border: `2px solid ${C.blue}`,
    borderRadius: '10px',
    padding: '14px',
    display: 'flex', flexDirection: 'column', gap: '11px',
    boxShadow: '0 4px 16px rgba(37,99,235,0.12)',
  },
  formHeader: {
    display: 'flex', alignItems: 'center', justifyContent: 'space-between',
  },
  formBadge: {
    fontSize: '10px', fontWeight: '700',
    background: C.blue, color: 'white',
    padding: '3px 8px', borderRadius: '4px',
    letterSpacing: '0.04em', textTransform: 'uppercase',
  },
  formBadgeSent: {
    fontSize: '10px', fontWeight: '700',
    background: C.green, color: 'white',
    padding: '3px 8px', borderRadius: '4px',
    letterSpacing: '0.04em', textTransform: 'uppercase',
  },
  formField: { display: 'flex', flexDirection: 'column', gap: '4px' },
  formLabel: { fontSize: '11px', fontWeight: '700', color: C.body, letterSpacing: '0.03em' },
  formInput: {
    padding: '8px 10px',
    fontSize: '12.5px',
    border: `1px solid ${C.ledger}`,
    borderRadius: '6px',
    background: 'white',
    color: C.ink,
    fontFamily: 'inherit',
    outline: 'none',
  },
  formHint: { fontSize: '10.5px', color: C.muted, marginTop: '1px' },
  miniDrop: {
    border: `1.5px dashed ${C.ledger}`,
    borderRadius: '6px',
    padding: '6px',
    background: '#fafafa',
    display: 'flex', flexDirection: 'column', gap: '5px',
    cursor: 'pointer',
  },
  miniFile: {
    display: 'flex', alignItems: 'center', gap: '8px',
    padding: '5px 8px',
    background: 'white',
    border: '1px solid #d1fae5',
    borderRadius: '5px',
    fontSize: '11.5px',
  },
  miniFileInfo: { flex: 1, overflow: 'hidden', minWidth: 0 },
  miniFileName: { display: 'block', fontWeight: '600', color: C.ink, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' },
  miniFileSize: { display: 'block', fontSize: '10px', color: C.muted },
  miniX: { color: C.muted, cursor: 'pointer', fontWeight: '700', padding: '0 4px' },
  miniDropAdd: {
    textAlign: 'center', fontSize: '11px', fontWeight: '600',
    color: C.blue, padding: '4px',
  },
  parsingHint: {
    marginTop: '6px', fontSize: '11.5px', color: C.muted,
    fontStyle: 'italic',
  },
  sisedHint: {
    marginTop: '6px', padding: '8px 10px',
    background: '#ecfdf5', border: '1px solid #a7f3d0',
    borderRadius: '6px', fontSize: '11.5px', color: '#065f46',
    lineHeight: '1.4',
  },
  sisedWarn: {
    marginTop: '4px', color: '#92400e', fontWeight: '600',
  },
  formError: {
    background: '#fef2f2', border: '1px solid #fecaca',
    color: C.crimson, padding: '8px 10px',
    borderRadius: '6px', fontSize: '11.5px', fontWeight: '500',
  },
  formSubmit: {
    background: C.blue, color: 'white', border: 'none',
    padding: '10px', borderRadius: '8px',
    fontSize: '13px', fontWeight: '700',
    cursor: 'pointer', fontFamily: 'inherit',
    marginTop: '2px',
  },
  formSubmitLoading: { background: '#93b4e0', cursor: 'not-allowed' },
  formFoot: { fontSize: '10.5px', color: C.muted, textAlign: 'center', margin: 0, fontStyle: 'italic' },
};
