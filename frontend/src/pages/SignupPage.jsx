import { Link } from 'react-router-dom';
import useBranding from '../hooks/useBranding';

/**
 * SignupPage — honest placeholder. Self-serve signup does not exist yet:
 * accounts are provisioned by the platform team after a demo/onboarding.
 * Do NOT render a fake signup form here.
 */
export default function SignupPage() {
  const { branding } = useBranding();
  return (
    <div className="min-h-screen flex items-center justify-center p-6" style={{ background: 'var(--bg-primary)' }}>
      <div
        className="max-w-md w-full rounded-2xl p-8 text-center space-y-4"
        style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)' }}
      >
        <h1 className="text-2xl font-bold" style={{ color: 'var(--text-primary)' }}>
          Get started with {branding.platform_name}
        </h1>
        <p className="text-sm" style={{ color: 'var(--text-secondary)' }}>
          Self-serve signup isn&apos;t available yet. New restaurants are onboarded
          personally by our team — book a demo and we&apos;ll set up your account,
          menu and outlets for you.
        </p>
        <div className="flex flex-col gap-2 pt-2">
          <a
            href="https://getmsrm.com.au/demo"
            target="_blank"
            rel="noopener noreferrer"
            className="btn-primary py-3 text-sm font-bold rounded-xl"
          >
            Book a demo
          </a>
          <Link to="/login" className="btn-surface py-3 text-sm rounded-xl">
            Already have an account? Log in
          </Link>
        </div>
      </div>
    </div>
  );
}
