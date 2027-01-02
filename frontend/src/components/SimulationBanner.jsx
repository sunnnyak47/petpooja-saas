import { AlertTriangle } from 'lucide-react';

/**
 * Honest "not live yet" banner for partner integrations that are still
 * simulations (aggregators, ONDC, Google Reviews, e-invoice, ...).
 * Anything shown under this banner must not be presented as a live
 * partner connection.
 */
export default function SimulationBanner({ title, children }) {
  return (
    <div
      role="note"
      className="flex items-start gap-3 rounded-xl px-4 py-3 text-sm"
      style={{
        background: 'rgba(245,158,11,0.10)',
        border: '1px solid rgba(245,158,11,0.35)',
        color: 'var(--text-primary)',
      }}
    >
      <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" style={{ color: '#f59e0b' }} />
      <p>
        <strong>Simulation / Not live — partner integration pending.</strong>{' '}
        {title ? <>{title} </> : null}
        {children}
      </p>
    </div>
  );
}
