import Modal from '../Modal';
import toast from 'react-hot-toast';
import { Printer, Share2, ClipboardCheck, X } from 'lucide-react';
import useBranding from '../../hooks/useBranding';
import { useCurrency } from '../../hooks/useCurrency';
import { useRegion } from '../../hooks/useRegion';

export default function BillPreviewModal({ isOpen, onClose, order, onPrint }) {
  const { branding } = useBranding();
  const { symbol } = useCurrency();
  const userRegion = useRegion();
  const isAU = userRegion === 'AU';
  if (!order) return null;

  const formatDate = (date) => new Date(date).toLocaleString();

  const handleShare = async () => {
    const lines = [
      order.outlet?.name || branding.platform_name,
      `Bill ${order.invoice_number || order.order_number || ''}`,
      ...(order.order_items || []).map(i => `${i.quantity} x ${i.name} — ${symbol}${Number(i.item_total || 0).toFixed(2)}`),
      `Grand Total: ${symbol}${Number(order.grand_total || 0).toFixed(2)}`,
    ];
    const text = lines.join('\n');
    try {
      if (navigator.share) {
        await navigator.share({ title: 'Bill', text });
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        toast.success('Bill summary copied to clipboard');
      } else {
        toast.error('Sharing is not supported in this browser');
      }
    } catch (err) {
      if (err?.name !== 'AbortError') toast.error('Could not share bill');
    }
  };

  // Derive the actual tax-component rate: prefer an explicit rate field on the
  // order, otherwise back it out from the component amount vs. the taxable base.
  const taxBase = Number(order.taxable_amount ?? order.subtotal ?? 0);
  const rateFor = (explicitRate, amount) => {
    const r = Number(explicitRate);
    if (Number.isFinite(r) && r > 0) return r;
    const amt = Number(amount || 0);
    if (taxBase > 0 && amt > 0) return (amt / taxBase) * 100;
    return null;
  };
  const fmtRate = (r) => (r == null ? '' : ` (${Number(r.toFixed(2))}%)`);
  const cgstRate = rateFor(order.cgst_rate ?? order.cgst_percent, order.cgst);
  const sgstRate = rateFor(order.sgst_rate ?? order.sgst_percent, order.sgst);
  const igstRate = rateFor(order.igst_rate ?? order.igst_percent, order.igst);
  // AU stores its flat 10% GST in the igst field (backend tax.service) — on AU
  // receipts that amount prints as "GST (10%)", never "IGST". Prefer the stored
  // amount over backing 1/11th out of the inclusive total.
  const auGstAmount = Number(order.igst) > 0
    ? Number(order.igst)
    : Math.round(Number(order.grand_total) * 100 / 11) / 100;

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Bill Preview" size="md">
      <div className="flex flex-col h-[70vh]">
        {/* Receipt Styled Content */}
        <div className="flex-1 bg-white text-gray-900 p-8 rounded-xl shadow-inner overflow-y-auto mb-4 font-mono text-sm leading-tight">
          <div className="text-center mb-6">
            <h2 className="text-xl font-bold uppercase tracking-widest">{order.outlet?.name || `${branding.platform_name} Restaurant`}</h2>
            {order.outlet?.address && <p className="text-[10px] mt-1">{order.outlet.address}</p>}
            {isAU
              ? order.outlet?.abn && <p className="text-[10px]">ABN: {order.outlet.abn}</p>
              : order.outlet?.gstin && <p className="text-[10px]">GSTIN: {order.outlet.gstin}</p>}
            {order.outlet?.fssai_number && !isAU && <p className="text-[10px]">FSSAI: {order.outlet.fssai_number}</p>}
            {order.outlet?.phone && <p className="text-[10px]">Ph: {order.outlet.phone}</p>}
            <div className="border-t border-dashed border-gray-300 my-4"></div>
            {/* A settled order is a final tax invoice; an unpaid one is only a proforma. */}
            <h3 className="font-bold underline decoration-double">
              {(order.is_paid || order.status === 'paid') ? 'TAX INVOICE' : 'PROFORMA INVOICE'}
            </h3>
          </div>

          <div className="flex justify-between mb-1">
            <span>Bill No: {order.invoice_number || order.order_number || 'PENDING'}</span>
            <span>Date: {formatDate(order.created_at)}</span>
          </div>
          <div className="flex justify-between mb-1">
            <span>Table: {order.table?.table_number ?? order.table_number ?? 'N/A'}</span>
            <span>Covers: {order.covers ?? 1}</span>
          </div>
          {order.staff?.full_name && (
            <div className="mb-4 text-[11px] opacity-70">
              Cashier: {order.staff.full_name}
            </div>
          )}

          <div className="border-t border-dashed border-gray-300 mb-2"></div>
          <div className="grid grid-cols-12 font-bold mb-2 uppercase text-[10px]">
            <span className="col-span-1">#</span>
            <span className="col-span-7">Item</span>
            <span className="col-span-1 text-center">Qty</span>
            <span className="col-span-3 text-right">Price</span>
          </div>
          <div className="border-t border-dashed border-gray-300 mb-2"></div>

          <div className="space-y-2 mb-4">
            {(!order.order_items?.length) && <p className="text-[11px] opacity-60">No items on this bill.</p>}
            {order.order_items?.map((item, idx) => (
              <div key={item.id} className="grid grid-cols-12 text-[11px]">
                <span className="col-span-1">{idx + 1}</span>
                <div className="col-span-7 pr-2">
                  <p className="font-bold">{item.name}</p>
                  {item.variant_name && <p className="text-[9px] italic"> - {item.variant_name}</p>}
                  {item.addons?.map(a => <p key={a.id} className="text-[9px] pl-2 opacity-70">+ {a.name}</p>)}
                </div>
                <span className="col-span-1 text-center">{item.quantity}</span>
                <span className="col-span-3 text-right">{symbol}{Number(item.item_total ?? (Number(item.unit_price||item.price||0)*Number(item.quantity||0))).toFixed(2)}</span>
              </div>
            ))}
          </div>

          <div className="border-t border-dashed border-gray-300 pt-2 space-y-1">
            <div className="flex justify-between text-[11px]">
               <span>Subtotal</span>
               <span>{symbol}{Number(order.subtotal||0).toFixed(2)}</span>
            </div>
            {isAU ? (
              Number(order.grand_total) > 0 && (
                <div className="flex justify-between text-[10px] opacity-70">
                  <span>GST (10%) incl.</span>
                  <span>{symbol}{auGstAmount.toFixed(2)}</span>
                </div>
              )
            ) : (
              <>
                {Number(order.cgst) > 0 && (
                  <div className="flex justify-between text-[10px] opacity-70">
                    <span>CGST{fmtRate(cgstRate)}</span>
                    <span>{symbol}{Number(order.cgst||0).toFixed(2)}</span>
                  </div>
                )}
                {Number(order.sgst) > 0 && (
                  <div className="flex justify-between text-[10px] opacity-70">
                    <span>SGST{fmtRate(sgstRate)}</span>
                    <span>{symbol}{Number(order.sgst||0).toFixed(2)}</span>
                  </div>
                )}
                {/* Inter-state IN order: GST lands entirely in igst — print it. */}
                {Number(order.igst) > 0 && (
                  <div className="flex justify-between text-[10px] opacity-70">
                    <span>IGST{fmtRate(igstRate)}</span>
                    <span>{symbol}{Number(order.igst).toFixed(2)}</span>
                  </div>
                )}
              </>
            )}
            {Number(order.discount_amount ?? order.discount ?? 0) > 0 && (
              <div className="flex justify-between text-[11px]">
                <span>Discount</span>
                <span>-{symbol}{Number(order.discount_amount ?? order.discount).toFixed(2)}</span>
              </div>
            )}
            {Number(order.service_charge ?? 0) > 0 && (
              <div className="flex justify-between text-[11px]">
                <span>Service Charge</span>
                <span>{symbol}{Number(order.service_charge).toFixed(2)}</span>
              </div>
            )}
            {Number(order.tip_amount ?? order.tip ?? 0) > 0 && (
              <div className="flex justify-between text-[11px]">
                <span>Tip</span>
                <span>{symbol}{Number(order.tip_amount ?? order.tip).toFixed(2)}</span>
              </div>
            )}
            {Number(order.rounding_amount ?? order.round_off ?? 0) !== 0 && (
              <div className="flex justify-between text-[11px]">
                <span>Round Off</span>
                <span>{symbol}{Number(order.rounding_amount ?? order.round_off).toFixed(2)}</span>
              </div>
            )}
            <div className="flex justify-between font-bold text-base border-t border-double border-gray-900 pt-2 mt-2">
               <span>GRAND TOTAL</span>
               <span>{symbol}{Number(order.grand_total||0).toFixed(2)}</span>
            </div>
          </div>

          <div className="mt-8 text-center text-[10px] space-y-1">
            <p className="font-bold uppercase tracking-widest italic">{(() => { try { return JSON.parse(localStorage.getItem('msrm_settings') || '{}').footer_text || 'Thank You! Visit Again'; } catch { return 'Thank You! Visit Again'; } })()}</p>
            <p>Order #{order.order_number}</p>
            <p>Powered by {branding.platform_name}</p>
          </div>
        </div>

        {/* Action Buttons */}
        <div className="flex gap-2">
          <button onClick={onClose} className="btn-surface flex-1 py-3 text-sm">Close</button>
          <button onClick={onPrint} className="btn-brand flex-1 py-3 text-sm font-bold flex items-center justify-center gap-2">
            <Printer className="w-4 h-4" /> Print Bill
          </button>
          <button onClick={handleShare} title="Share bill summary" aria-label="Share bill summary" className="btn-ghost p-3 rounded-xl border border-surface-700">
            <Share2 className="w-5 h-5 text-surface-400" />
          </button>
        </div>
      </div>
    </Modal>
  );
}
