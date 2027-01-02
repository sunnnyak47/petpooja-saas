/**
 * PayrollPage — Pay runs, PAYG & superannuation
 * Route: /payroll
 */
import { todayKey } from '../lib/outletDate';
import { useState, useEffect } from 'react';
import { useSelector } from 'react-redux';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import api from '../lib/api';
import { Users, Calculator, Plus, Loader2, FileDown, CheckCircle2 } from 'lucide-react';

/* ── Currency helper ───────────────────────────────────────────────────────── */
const audFull = new Intl.NumberFormat('en-AU', { style: 'currency', currency: 'AUD' });
const inrFull = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
function fmtAUD(v) {
  if (v == null || isNaN(v)) return '$0.00';
  return audFull.format(v);
}
function fmtMoney(v, country) {
  if (v == null || isNaN(v)) return country === 'IN' ? '₹0.00' : '$0.00';
  return country === 'IN' ? inrFull.format(v) : audFull.format(v);
}
async function downloadBlob(path, filename, params) {
  const res = await api.get(path, { params, responseType: 'blob' });
  const blob = new Blob([res?.data ?? res]);
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  window.URL.revokeObjectURL(url);
}
function fmtDate(v) {
  if (!v) return '—';
  try { return new Date(v).toLocaleDateString('en-AU'); } catch { return v; }
}

/* ── Reusable Card ─────────────────────────────────────────────────────────── */
function Card({ children, className = '', style = {} }) {
  return (
    <div
      className={`rounded-xl border ${className}`}
      style={{ background: 'var(--bg-card, var(--bg-secondary))', borderColor: 'var(--border)', ...style }}
    >
      {children}
    </div>
  );
}

const STATUS_COLORS = {
  draft: 'var(--text-secondary)',
  finalised: 'var(--success)',
  finalized: 'var(--success)',
  paid: 'var(--success)',
};

function StatusBadge({ status }) {
  const color = STATUS_COLORS[status] || 'var(--text-secondary)';
  return (
    <span
      className="text-[11px] font-semibold px-2 py-0.5 rounded-full capitalize"
      style={{ background: `${color}1a`, color, border: `1px solid ${color}40` }}
    >
      {status || 'draft'}
    </span>
  );
}

function LoadingState({ label = 'Loading…' }) {
  return (
    <div className="flex items-center justify-center py-16">
      <Loader2 className="w-6 h-6 animate-spin" style={{ color: 'var(--accent)' }} />
      <span className="ml-3 text-sm font-medium" style={{ color: 'var(--text-secondary)' }}>{label}</span>
    </div>
  );
}

function EmptyState({ message }) {
  return (
    <div className="flex flex-col items-center justify-center py-16 gap-3">
      <Users className="w-10 h-10" style={{ color: 'var(--text-secondary)', opacity: 0.4 }} />
      <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>{message}</p>
    </div>
  );
}

const inputStyle = { background: 'var(--bg-secondary)', borderColor: 'var(--border)', color: 'var(--text-primary)' };

/* ═══════════════════════════════════════════════════════════════════════════ */
/*  MAIN COMPONENT                                                            */
/* ═══════════════════════════════════════════════════════════════════════════ */
export default function PayrollPage() {
  const queryClient = useQueryClient();
  const { user } = useSelector(s => s.auth);
  const outletId = user?.outlet_id || user?.outlets?.[0]?.id;

  const [showForm, setShowForm] = useState(false);
  const [selectedId, setSelectedId] = useState(null);
  // Batch 3B: payroll country switch (AU PAYG/super vs IN PF/ESI/PT/TDS).
  const [country, setCountry] = useState('AU');
  const [monthYear, setMonthYear] = useState(() => {
    const d = new Date();
    return { month: d.getMonth() + 1, year: d.getFullYear() };
  });
  const { data: payrollConfig } = useQuery({
    queryKey: ['payroll-config', outletId],
    queryFn: () => api.get('/payroll/config', { params: { outlet_id: outletId } }).then(r => r.data),
    enabled: !!outletId,
    staleTime: 60_000,
  });
  useEffect(() => {
    if (payrollConfig?.country) setCountry(payrollConfig.country);
  }, [payrollConfig?.country]);
  const isIndia = country === 'IN';

  /* ── Pay runs list ─────────────────────────────────────────────────────── */
  const { data: payRuns = [], isLoading: runsLoading } = useQuery({
    queryKey: ['pay-runs', outletId],
    queryFn: () => api.get('/payroll/pay-runs', { params: { outlet_id: outletId } }).then(r => r.data),
    staleTime: 60_000,
  });

  /* ── Selected pay run detail ───────────────────────────────────────────── */
  const { data: detail, isLoading: detailLoading } = useQuery({
    queryKey: ['pay-run', selectedId, outletId],
    queryFn: () => api.get(`/payroll/pay-runs/${selectedId}`, { params: { outlet_id: outletId } }).then(r => r.data),
    enabled: !!selectedId,
  });

  /* ── New pay-run form state ────────────────────────────────────────────── */
  const today = todayKey();
  const [form, setForm] = useState({ period_start: today, period_end: today, pay_date: today });
  const [lines, setLines] = useState([{ staff_name: '', gross: '', hours: '', working_days: 26, present_days: 26 }]);

  const resetForm = () => {
    setForm({ period_start: today, period_end: today, pay_date: today });
    setLines([{ staff_name: '', gross: '', hours: '', working_days: 26, present_days: 26 }]);
  };

  const updateLine = (idx, field, value) =>
    setLines(ls => ls.map((l, i) => (i === idx ? { ...l, [field]: value } : l)));
  const addLine = () => setLines(ls => [...ls, { staff_name: '', gross: '', hours: '', working_days: 26, present_days: 26 }]);
  const removeLine = (idx) => setLines(ls => (ls.length > 1 ? ls.filter((_, i) => i !== idx) : ls));

  const grossPreview = lines.reduce((sum, l) => sum + (parseFloat(l.gross) || 0), 0);

  const createMutation = useMutation({
    mutationFn: (payload) => api.post('/payroll/pay-runs', payload).then(r => r.data),
    onSuccess: () => {
      toast.success('Pay run created');
      setShowForm(false);
      resetForm();
      queryClient.invalidateQueries({ queryKey: ['pay-runs'] });
    },
    onError: (e) => toast.error(e?.message || 'Failed to create pay run'),
  });

  const finaliseMutation = useMutation({
    mutationFn: (id) => api.post(`/payroll/pay-runs/${id}/finalise`, { outlet_id: outletId }).then(r => r.data),
    onSuccess: () => {
      toast.success('Pay run finalised — journal posted');
      queryClient.invalidateQueries({ queryKey: ['pay-runs'] });
      queryClient.invalidateQueries({ queryKey: ['pay-run'] });
    },
    onError: (e) => toast.error(e?.message || 'Failed to finalise pay run'),
  });

  const countryMutation = useMutation({
    mutationFn: (c) => api.put('/payroll/config', { outlet_id: outletId, country: c }).then(r => r.data),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['payroll-config'] }),
    onError: (e) => toast.error(e?.message || 'Failed to save payroll country'),
  });

  const monthlyRunMutation = useMutation({
    mutationFn: () => api.post('/payroll/india/monthly-run', {
      outlet_id: outletId, month: Number(monthYear.month), year: Number(monthYear.year),
    }).then(r => r.data),
    onSuccess: (data) => {
      toast.success('India monthly pay run created (draft — CA review required)');
      if (data?.skipped?.length) toast(`${data.skipped.length} staff skipped (no monthly salary on profile)`);
      queryClient.invalidateQueries({ queryKey: ['pay-runs'] });
    },
    onError: (e) => toast.error(e?.message || 'Failed to run India monthly payroll'),
  });

  const handleSubmit = (e) => {
    e.preventDefault();
    const cleanLines = lines
      .filter(l => l.staff_name.trim())
      .map(l => (isIndia
        ? {
          staff_name: l.staff_name.trim(),
          monthly_gross: parseFloat(l.gross) || 0,
          working_days: parseFloat(l.working_days) || 26,
          present_days: parseFloat(l.present_days) || 0,
        }
        : {
          staff_name: l.staff_name.trim(),
          gross: parseFloat(l.gross) || 0,
          hours: parseFloat(l.hours) || 0,
        }));
    if (cleanLines.length === 0) {
      toast.error('Add at least one employee line');
      return;
    }
    createMutation.mutate({
      outlet_id: outletId,
      country,
      period_start: form.period_start,
      period_end: form.period_end,
      pay_date: form.pay_date,
      lines: cleanLines,
    });
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      {/* ── Header ──────────────────────────────────────────────────────────── */}
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight flex items-center gap-2" style={{ color: 'var(--text-primary)' }}>
            <Users className="w-6 h-6" style={{ color: 'var(--accent)' }} />
            Payroll
          </h1>
          <p className="text-sm mt-0.5" style={{ color: 'var(--text-secondary)' }}>
            {isIndia
              ? 'Pay runs — PF, ESI, professional tax & TDS (calculation aid only, CA review required)'
              : 'Pay runs, PAYG & superannuation'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={country}
            onChange={e => { setCountry(e.target.value); countryMutation.mutate(e.target.value); }}
            className="px-3 py-2 rounded-lg border text-sm"
            style={inputStyle}
            aria-label="Payroll country"
          >
            <option value="AU">Australia (PAYG + Super)</option>
            <option value="IN">India (PF / ESI / PT / TDS)</option>
          </select>
          <button className="btn-primary btn-sm" onClick={() => setShowForm(v => !v)}>
            <Plus className="w-3.5 h-3.5" />
            New Pay Run
          </button>
        </div>
      </div>

      {/* ── India monthly run from attendance (Batch 3B) ─────────────────── */}
      {isIndia && (
        <Card className="p-5">
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-col gap-1">
              <label className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-secondary)' }}>Month</label>
              <input type="number" min="1" max="12" value={monthYear.month}
                onChange={e => setMonthYear(s => ({ ...s, month: e.target.value }))}
                className="px-3 py-2 rounded-lg border text-sm w-20" style={inputStyle} />
            </div>
            <div className="flex flex-col gap-1">
              <label className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-secondary)' }}>Year</label>
              <input type="number" value={monthYear.year}
                onChange={e => setMonthYear(s => ({ ...s, year: e.target.value }))}
                className="px-3 py-2 rounded-lg border text-sm w-24" style={inputStyle} />
            </div>
            <button className="btn-primary btn-sm" disabled={monthlyRunMutation.isPending}
              onClick={() => monthlyRunMutation.mutate()}>
              {monthlyRunMutation.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Calculator className="w-3.5 h-3.5" />}
              Run Monthly Payroll (from attendance)
            </button>
            <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
              Uses monthly salary on staff profiles + attendance days. PF 12% (ceiling
              ₹15,000), ESI 0.75%/3.25% up to ₹21,000 gross, PT by state — all
              configurable via API. Calculation aid only; CA review required.
            </p>
          </div>
        </Card>
      )}

      {/* ── New Pay Run form ────────────────────────────────────────────────── */}
      {showForm && (
        <Card className="p-5">
          <div className="flex items-center gap-2 mb-4">
            <Calculator className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <h3 className="text-sm font-bold" style={{ color: 'var(--text-primary)' }}>New Pay Run</h3>
          </div>
          <form onSubmit={handleSubmit}>
            {/* Period dates */}
            <div className="flex flex-wrap gap-4 mb-5">
              {[
                { key: 'period_start', label: 'Period Start' },
                { key: 'period_end', label: 'Period End' },
                { key: 'pay_date', label: 'Pay Date' },
              ].map(f => (
                <div key={f.key} className="flex flex-col gap-1">
                  <label className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-secondary)' }}>{f.label}</label>
                  <input
                    type="date"
                    required
                    value={form[f.key]}
                    onChange={e => setForm(s => ({ ...s, [f.key]: e.target.value }))}
                    className="px-3 py-2 rounded-lg border text-sm"
                    style={inputStyle}
                  />
                </div>
              ))}
            </div>

            {/* Employee lines */}
            <div className="mb-3">
              <label className="text-xs font-semibold uppercase tracking-wide" style={{ color: 'var(--text-secondary)' }}>Employees</label>
            </div>
            <div className="space-y-2 mb-3">
              {lines.map((line, i) => (
                <div key={i} className="flex flex-wrap items-end gap-2">
                  <input
                    type="text"
                    placeholder="Staff name"
                    value={line.staff_name}
                    onChange={e => updateLine(i, 'staff_name', e.target.value)}
                    className="px-3 py-2 rounded-lg border text-sm flex-1 min-w-[160px]"
                    style={inputStyle}
                  />
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder={isIndia ? "Monthly gross ₹" : "Gross $"}
                    value={line.gross}
                    onChange={e => updateLine(i, 'gross', e.target.value)}
                    className="px-3 py-2 rounded-lg border text-sm w-28"
                    style={inputStyle}
                  />
                  {isIndia && (
                    <>
                      <input type="number" min="0" max="31" placeholder="Working days"
                        value={line.working_days}
                        onChange={e => updateLine(i, 'working_days', e.target.value)}
                        className="px-3 py-2 rounded-lg border text-sm w-28" style={inputStyle} />
                      <input type="number" min="0" max="31" placeholder="Present days"
                        value={line.present_days}
                        onChange={e => updateLine(i, 'present_days', e.target.value)}
                        className="px-3 py-2 rounded-lg border text-sm w-28" style={inputStyle} />
                    </>
                  )}
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    placeholder="Hours"
                    value={line.hours}
                    onChange={e => updateLine(i, 'hours', e.target.value)}
                    className="px-3 py-2 rounded-lg border text-sm w-24"
                    style={inputStyle}
                  />
                  <button
                    type="button"
                    onClick={() => removeLine(i)}
                    disabled={lines.length === 1}
                    className="btn-secondary btn-sm"
                    style={{ opacity: lines.length === 1 ? 0.4 : 1 }}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>

            <button type="button" onClick={addLine} className="btn-secondary btn-sm mb-5">
              <Plus className="w-3.5 h-3.5" />
              Add Employee
            </button>

            {/* Preview + actions */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t" style={{ borderColor: 'var(--border)' }}>
              <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
                Gross total preview:{' '}
                <span className="font-bold" style={{ color: 'var(--text-primary)' }}>{fmtMoney(grossPreview, country)}</span>
              </p>
              <div className="flex items-center gap-2">
                <button type="button" onClick={() => { setShowForm(false); resetForm(); }} className="btn-secondary btn-sm">Cancel</button>
                <button type="submit" disabled={createMutation.isPending} className="btn-primary btn-sm">
                  {createMutation.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                  {createMutation.isPending ? 'Creating…' : 'Create Pay Run'}
                </button>
              </div>
            </div>
          </form>
        </Card>
      )}

      {/* ── Pay runs table ──────────────────────────────────────────────────── */}
      <Card className="overflow-hidden">
        <div className="p-5 border-b" style={{ borderColor: 'var(--border)' }}>
          <h3 className="text-sm font-bold" style={{ color: 'var(--text-primary)' }}>Pay Runs</h3>
          <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>Click a row to view payslips</p>
        </div>
        {runsLoading ? (
          <LoadingState label="Loading pay runs…" />
        ) : payRuns.length === 0 ? (
          <EmptyState message="No pay runs yet. Create one to get started." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr style={{ background: 'var(--bg-primary)' }}>
                  {(isIndia ? ['Period', 'Pay Date', 'Status', 'Gross', 'PF (E+E)', 'ESI (E+E)', 'PT', 'TDS', 'Net'] : ['Period', 'Pay Date', 'Status', 'Gross', 'PAYG', 'Super', 'Net']).map(h => (
                    <th key={h} className="px-4 py-3 text-left text-xs font-bold uppercase tracking-wider whitespace-nowrap" style={{ color: 'var(--text-secondary)' }}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {payRuns.map((run, i) => (
                  <tr
                    key={run.id}
                    onClick={() => setSelectedId(run.id)}
                    className="cursor-pointer transition-colors"
                    style={{
                      background: selectedId === run.id ? 'var(--accent)18' : i % 2 === 0 ? 'transparent' : 'var(--bg-primary)',
                      borderBottom: '1px solid var(--border)',
                    }}
                  >
                    <td className="px-4 py-2.5 text-xs font-semibold whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>
                      {fmtDate(run.period_start)} – {fmtDate(run.period_end)}
                    </td>
                    <td className="px-4 py-2.5 text-xs" style={{ color: 'var(--text-secondary)' }}>{fmtDate(run.pay_date)}</td>
                    <td className="px-4 py-2.5"><StatusBadge status={run.status} /></td>
                    <td className="px-4 py-2.5 text-xs font-medium" style={{ color: 'var(--text-primary)' }}>{fmtMoney(run.gross_total, run.country || country)}</td>
                    {run.country === 'IN' ? (
                      <>
                        <td className="px-4 py-2.5 text-xs font-medium" style={{ color: 'var(--danger, #ef4444)' }}>{fmtMoney((Number(run.pf_employee_total) || 0) + (Number(run.pf_employer_total) || 0), 'IN')}</td>
                        <td className="px-4 py-2.5 text-xs font-medium" style={{ color: 'var(--danger, #ef4444)' }}>{fmtMoney((Number(run.esi_employee_total) || 0) + (Number(run.esi_employer_total) || 0), 'IN')}</td>
                        <td className="px-4 py-2.5 text-xs font-medium" style={{ color: 'var(--danger, #ef4444)' }}>{fmtMoney(run.professional_tax_total, 'IN')}</td>
                        <td className="px-4 py-2.5 text-xs font-medium" style={{ color: 'var(--danger, #ef4444)' }}>{fmtMoney(run.tds_total, 'IN')}</td>
                      </>
                    ) : (
                      <>
                        <td className="px-4 py-2.5 text-xs font-medium" style={{ color: 'var(--danger, #ef4444)' }}>{fmtAUD(run.paye_total)}</td>
                        <td className="px-4 py-2.5 text-xs font-medium" style={{ color: 'var(--accent)' }}>{fmtAUD(run.super_total)}</td>
                      </>
                    )}
                    <td className="px-4 py-2.5 text-xs font-bold" style={{ color: 'var(--success)' }}>{fmtMoney(run.net_total, run.country || country)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* ── Pay run detail / payslips ───────────────────────────────────────── */}
      {selectedId && (
        <Card className="overflow-hidden">
          <div className="p-5 border-b flex items-center justify-between gap-3" style={{ borderColor: 'var(--border)' }}>
            <div className="flex items-center gap-3">
              <FileDown className="w-4 h-4" style={{ color: 'var(--accent)' }} />
              <div>
                <h3 className="text-sm font-bold" style={{ color: 'var(--text-primary)' }}>Payslips</h3>
                {detail && (
                  <p className="text-xs mt-0.5" style={{ color: 'var(--text-secondary)' }}>
                    {fmtDate(detail.period_start)} – {fmtDate(detail.period_end)} &middot;{' '}
                    <StatusBadge status={detail.status} />
                  </p>
                )}
              </div>
            </div>
            {detail && (
              <button
                onClick={() => downloadBlob(`/payroll/pay-runs/${detail.id}/register.csv`, 'payroll-register.csv', { outlet_id: outletId })
                  .catch(() => toast.error('Register download failed'))}
                className="btn-secondary btn-sm"
              >
                <FileDown className="w-3.5 h-3.5" />
                Register CSV
              </button>
            )}
            {detail && detail.status === 'draft' && (
              <button
                onClick={() => finaliseMutation.mutate(detail.id)}
                disabled={finaliseMutation.isPending}
                className="btn-primary btn-sm"
              >
                {finaliseMutation.isPending ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                {finaliseMutation.isPending ? 'Finalising…' : 'Finalise'}
              </button>
            )}
          </div>

          {detailLoading ? (
            <LoadingState label="Loading payslips…" />
          ) : !detail ? (
            <EmptyState message="Could not load this pay run." />
          ) : (
            <PayslipTable detail={detail} outletId={outletId} />
          )}

          <div className="px-5 py-3 border-t" style={{ borderColor: 'var(--border)' }}>
            <p className="text-[11px]" style={{ color: 'var(--text-secondary)' }}>
{detail?.country === 'IN'
                ? 'India payroll is a calculation aid only — PF/ESI/PT/TDS rates are configurable defaults; CA review required before paying or filing.'
                : 'PAYG is a simplified estimate; not ATO-lodged.'}
            </p>
          </div>
        </Card>
      )}
    </div>
  );
}

/* ── Payslip table sub-component ───────────────────────────────────────────── */
function PayslipTable({ detail, outletId }) {
  const payslips = detail.payslips || [];
  if (payslips.length === 0) return <EmptyState message="No payslips on this pay run." />;
  const isIndia = detail.country === 'IN';

  const downloadPayslip = (p) => downloadBlob(
    `/payroll/pay-runs/${detail.id}/payslips/${p.id}.pdf`,
    `payslip-${p.staff_name || 'employee'}.pdf`,
    { outlet_id: outletId }
  ).catch(() => toast.error('Payslip download failed'));

  const totals = payslips.reduce((acc, p) => ({
    gross: acc.gross + (Number(p.gross) || 0),
    paye: acc.paye + (Number(p.paye) || 0),
    super_amt: acc.super_amt + (Number(p.super_amt) || 0),
    net: acc.net + (Number(p.net) || 0),
    pf: acc.pf + (Number(p.breakdown?.pf_employee) || 0),
    esi: acc.esi + (Number(p.breakdown?.esi_employee) || 0),
    pt: acc.pt + (Number(p.breakdown?.professional_tax) || 0),
    tds: acc.tds + (Number(p.breakdown?.tds) || 0),
  }), { gross: 0, paye: 0, super_amt: 0, net: 0, pf: 0, esi: 0, pt: 0, tds: 0 });

  const headers = isIndia
    ? ['Staff', 'Gross', 'PF', 'ESI', 'PT', 'TDS', 'Net', 'Payslip']
    : ['Staff', 'Gross', 'PAYG', 'Super', 'Net', 'Payslip'];
  const cell = 'px-4 py-2.5 text-xs font-medium whitespace-nowrap';

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr style={{ background: 'var(--bg-primary)' }}>
            {headers.map(h => (
              <th key={h} className="px-4 py-3 text-left text-xs font-bold uppercase tracking-wider whitespace-nowrap" style={{ color: 'var(--text-secondary)' }}>
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {payslips.map((p, i) => (
            <tr key={p.id || i} style={{ background: i % 2 === 0 ? 'transparent' : 'var(--bg-primary)', borderBottom: '1px solid var(--border)' }}>
              <td className="px-4 py-2.5 text-xs font-semibold whitespace-nowrap" style={{ color: 'var(--text-primary)' }}>{p.staff_name}</td>
              <td className={cell} style={{ color: 'var(--text-primary)' }}>{fmtMoney(p.gross, detail.country)}</td>
              {isIndia ? (
                <>
                  <td className={cell} style={{ color: 'var(--danger, #ef4444)' }}>{fmtMoney(p.breakdown?.pf_employee, 'IN')}</td>
                  <td className={cell} style={{ color: 'var(--danger, #ef4444)' }}>{fmtMoney(p.breakdown?.esi_employee, 'IN')}</td>
                  <td className={cell} style={{ color: 'var(--danger, #ef4444)' }}>{fmtMoney(p.breakdown?.professional_tax, 'IN')}</td>
                  <td className={cell} style={{ color: 'var(--danger, #ef4444)' }}>{fmtMoney(p.breakdown?.tds, 'IN')}</td>
                </>
              ) : (
                <>
                  <td className={cell} style={{ color: 'var(--danger, #ef4444)' }}>{fmtAUD(p.paye)}</td>
                  <td className={cell} style={{ color: 'var(--accent)' }}>{fmtAUD(p.super_amt)}</td>
                </>
              )}
              <td className="px-4 py-2.5 text-xs font-bold whitespace-nowrap" style={{ color: 'var(--success)' }}>{fmtMoney(p.net, detail.country)}</td>
              <td className="px-4 py-2.5">
                <button className="btn-secondary btn-sm" onClick={() => downloadPayslip(p)}>
                  <FileDown className="w-3.5 h-3.5" /> PDF
                </button>
              </td>
            </tr>
          ))}
          <tr style={{ background: 'var(--bg-primary)', borderTop: '2px solid var(--border)' }}>
            <td className="px-4 py-3 text-xs font-extrabold" style={{ color: 'var(--text-primary)' }}>TOTAL</td>
            <td className="px-4 py-3 text-xs font-bold" style={{ color: 'var(--text-primary)' }}>{fmtMoney(totals.gross, detail.country)}</td>
            {isIndia ? (
              <>
                <td className="px-4 py-3 text-xs font-bold" style={{ color: 'var(--danger, #ef4444)' }}>{fmtMoney(totals.pf, 'IN')}</td>
                <td className="px-4 py-3 text-xs font-bold" style={{ color: 'var(--danger, #ef4444)' }}>{fmtMoney(totals.esi, 'IN')}</td>
                <td className="px-4 py-3 text-xs font-bold" style={{ color: 'var(--danger, #ef4444)' }}>{fmtMoney(totals.pt, 'IN')}</td>
                <td className="px-4 py-3 text-xs font-bold" style={{ color: 'var(--danger, #ef4444)' }}>{fmtMoney(totals.tds, 'IN')}</td>
              </>
            ) : (
              <>
                <td className="px-4 py-3 text-xs font-bold" style={{ color: 'var(--danger, #ef4444)' }}>{fmtAUD(totals.paye)}</td>
                <td className="px-4 py-3 text-xs font-bold" style={{ color: 'var(--accent)' }}>{fmtAUD(totals.super_amt)}</td>
              </>
            )}
            <td className="px-4 py-3 text-xs font-extrabold" style={{ color: 'var(--success)' }}>{fmtMoney(totals.net, detail.country)}</td>
            <td className="px-4 py-3" />
          </tr>
        </tbody>
      </table>
    </div>
  );
}
