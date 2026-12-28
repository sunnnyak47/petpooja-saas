import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import api, { warmupBackend, isColdStartError } from '../lib/api';
import useBranding from '../hooks/useBranding';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// Mirrors backend password policy (auth.validation signupSchema).
const PASSWORD_RE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&#])[A-Za-z\d@$!%*?&#]{8,50}$/;

const INITIAL = {
  restaurant_name: '',
  owner_name: '',
  email: '',
  phone: '',
  password: '',
  city: '',
  country_code: 'IN',
  accept_terms: false,
};

/**
 * SignupPage — self-serve restaurant signup with a 14-day free trial.
 * Wired to POST /api/auth/signup, which atomically creates the head
 * office, first outlet, owner login and trial subscription.
 * Honest copy: no card is collected, trial limits are stated, and no
 * email/phone verification is claimed (none is sent yet).
 */
export default function SignupPage() {
  const { branding } = useBranding();
  const navigate = useNavigate();
  const [form, setForm] = useState(INITIAL);
  const [errors, setErrors] = useState({});
  const [serverError, setServerError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState(null);

  // Wake a possibly cold-started backend while the owner fills the form.
  useEffect(() => { warmupBackend(); }, []);

  const set = (field) => (e) => {
    const value = e.target.type === 'checkbox' ? e.target.checked : e.target.value;
    setForm((f) => ({ ...f, [field]: value }));
    setErrors((prev) => ({ ...prev, [field]: '' }));
  };

  const validate = () => {
    const next = {};
    if (form.restaurant_name.trim().length < 2) next.restaurant_name = 'Enter your restaurant name.';
    if (form.owner_name.trim().length < 2) next.owner_name = 'Enter your name.';
    if (!EMAIL_RE.test(form.email.trim())) next.email = 'Enter a valid email address.';
    if (form.phone.replace(/[\s()-]/g, '').length < 10) next.phone = 'Enter a valid phone number.';
    if (!PASSWORD_RE.test(form.password)) {
      next.password = 'Password must be 8-50 characters with uppercase, lowercase, a number and a special character.';
    }
    if (!form.accept_terms) next.accept_terms = 'Please accept the terms to start your trial.';
    setErrors(next);
    return Object.keys(next).length === 0;
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setServerError('');
    if (!validate()) return;
    setSubmitting(true);
    try {
      const res = await api.post('/auth/signup', {
        restaurant_name: form.restaurant_name.trim(),
        owner_name: form.owner_name.trim(),
        email: form.email.trim().toLowerCase(),
        phone: form.phone.trim(),
        password: form.password,
        city: form.city.trim() || undefined,
        country_code: form.country_code,
        accept_terms: form.accept_terms,
      }, { timeout: 60000 });
      const data = res?.data || res;
      setResult(data);
      toast.success('Your 14-day free trial has started.');
    } catch (error) {
      const validationErrors = error.data?.validationErrors || error.response?.data?.validationErrors;
      if (Array.isArray(validationErrors) && validationErrors.length) {
        const fieldErrors = {};
        validationErrors.forEach(({ field, message }) => { fieldErrors[field] = message; });
        setErrors(fieldErrors);
        setServerError('Please fix the highlighted fields and try again.');
      } else if (isColdStartError(error)) {
        setServerError('The server is waking up — please tap "Start free trial" once more.');
      } else {
        // Honest server message, e.g. 409 "An account with this email already exists…"
        setServerError(error.message || 'Signup failed. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const field = (label, name, props = {}) => (
    <label className="block text-left">
      <span className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>{label}</span>
      <input
        className="input w-full mt-1"
        value={form[name]}
        onChange={set(name)}
        disabled={submitting}
        {...props}
      />
      {errors[name] && <span className="text-xs text-red-500 mt-1 block">{errors[name]}</span>}
    </label>
  );

  return (
    <div className="min-h-screen flex items-center justify-center p-6" style={{ background: 'var(--bg-primary)' }}>
      <div
        className="max-w-md w-full rounded-2xl p-8 space-y-4"
        style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}
      >
        <div className="text-center space-y-2">
          <h1 className="text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>
            Start your free trial
          </h1>
          <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
            14 days of {branding.platform_name} for your restaurant — no card required.
            Trial includes 1 outlet, up to 5 users and 20 tables. When the trial ends
            your data stays visible; upgrade to keep making changes.
          </p>
        </div>

        {result ? (
          <div className="space-y-4 text-center">
            <p className="text-sm" style={{ color: 'var(--text-primary)' }}>
              Your trial is live until{' '}
              <strong>{new Date(result.trial_ends_at).toLocaleDateString()}</strong>.
              Log in with <strong>{result.email}</strong> to set up your menu and tables.
            </p>
            <button
              type="button"
              className="btn-primary w-full py-3 text-sm font-bold rounded-xl"
              onClick={() => navigate('/login')}
            >
              Go to login
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3" noValidate>
            {serverError && (
              <div className="text-sm text-red-500 rounded-xl px-4 py-3" style={{ border: '1px solid #ef4444' }}>
                {serverError}
                {/already exists/i.test(serverError) && (
                  <> <Link to="/login" className="underline font-medium">Log in instead</Link></>
                )}
              </div>
            )}
            {field('Restaurant name', 'restaurant_name', { placeholder: 'e.g. Sharma Dhaba', autoComplete: 'organization' })}
            {field('Your name', 'owner_name', { placeholder: 'Owner name', autoComplete: 'name' })}
            {field('Email', 'email', { type: 'email', placeholder: 'you@restaurant.com', autoComplete: 'email' })}
            {field('Phone', 'phone', { type: 'tel', placeholder: form.country_code === 'AU' ? '+61 412 345 678' : '98765 43210', autoComplete: 'tel' })}
            {field('Password', 'password', { type: 'password', placeholder: '8+ chars, upper, lower, number, symbol', autoComplete: 'new-password' })}
            <div className="grid grid-cols-2 gap-3">
              {field('City (optional)', 'city', { placeholder: 'City', autoComplete: 'address-level2' })}
              <label className="block text-left">
                <span className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>Country</span>
                <select className="input w-full mt-1" value={form.country_code} onChange={set('country_code')} disabled={submitting}>
                  <option value="IN">India</option>
                  <option value="AU">Australia</option>
                </select>
              </label>
            </div>
            <label className="flex items-start gap-2 text-sm text-left" style={{ color: 'var(--text-secondary)' }}>
              <input type="checkbox" checked={form.accept_terms} onChange={set('accept_terms')} disabled={submitting} className="mt-1" />
              <span>I agree to the terms of service and privacy policy.</span>
            </label>
            {errors.accept_terms && <span className="text-xs text-red-500 block text-left">{errors.accept_terms}</span>}
            <button
              type="submit"
              disabled={submitting}
              className="btn-primary w-full py-3 text-sm font-bold rounded-xl"
            >
              {submitting ? 'Creating your restaurant…' : 'Start 14-day free trial'}
            </button>
            <p className="text-sm text-center" style={{ color: 'var(--text-secondary)' }}>
              Already have an account? <Link to="/login" className="underline font-medium">Log in</Link>
            </p>
          </form>
        )}
      </div>
    </div>
  );
}
