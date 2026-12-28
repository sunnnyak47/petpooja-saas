/**
 * @fileoverview Batch 2A auth hardening tests (T-P1-6):
 * hashed single-use reset tokens, hashed OTPs, honest not-configured
 * delivery, session revocation on reset/change, admin revoke audit.
 * @module tests/auth-hardening.test
 */

delete process.env.REDIS_URL;
process.env.NODE_ENV = 'production';
delete process.env.SMTP_HOST; delete process.env.SMTP_USER; delete process.env.SMTP_PASS;
delete process.env.SENDGRID_API_KEY; delete process.env.MSG91_AUTH_KEY;
process.env.FRONTEND_URL = 'https://example.invalid';
process.env.JWT_SECRET = 'test-jwt-secret-0123456789abcdef0123456789';
process.env.JWT_REFRESH_SECRET = 'test-refresh-secret-0123456789abcdef0123';

const crypto = require('crypto');
const hash = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');

const mockUser = {
  id: 'user-1', email: 'owner@example.com', phone: '9999999999',
  password_hash: 'old-hash', is_deleted: false, is_active: true,
  reset_password_token: null, reset_password_expires: null,
};
const mockAuditCreate = jest.fn(async () => ({}));
const mockUserUpdate = jest.fn(async ({ data }) => { Object.assign(mockUser, data); return mockUser; });

jest.mock('../src/config/database', () => ({
  getDbClient: () => ({
    user: {
      findFirst: jest.fn(async ({ where }) => {
        if (where.email && where.email !== mockUser.email) return null;
        if (where.phone && where.phone !== mockUser.phone) return null;
        if (where.reset_password_token) {
          return mockUser.reset_password_token === where.reset_password_token
            && mockUser.reset_password_expires > new Date() ? mockUser : null;
        }
        if (where.id && where.id !== mockUser.id) return null;
        return mockUser;
      }),
      update: mockUserUpdate,
    },
    auditLog: { create: mockAuditCreate, findMany: jest.fn(async () => []) },
    headOffice: { findUnique: jest.fn(async () => ({ is_active: true })) },
    outlet: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
  }),
}));
jest.mock('bcrypt', () => ({
  hash: jest.fn(async (pw) => `hashed:${pw}`),
  compare: jest.fn(async (pw, h) => h === `hashed:${pw}` || (pw === 'CurrentPass1!' && h === 'old-hash')),
}));

const mockRevokeAll = jest.fn(async () => ({ count: 2 }));
jest.mock('../src/modules/auth/session.service', () => ({
  revokeAllSessions: mockRevokeAll,
  isSessionRevoked: jest.fn(async () => false),
  listActiveSessions: jest.fn(async () => []),
}));

const mockMail = { configured: false, sentLink: null };
jest.mock('../src/utils/mail.service', () => ({
  isEmailConfigured: () => mockMail.configured,
  sendPasswordResetEmail: jest.fn(async (email, link) => {
    mockMail.sentLink = link;
    return { sent: true, transport: 'smtp' };
  }),
}));
const mockSms = { configured: false, sentOtp: null };
jest.mock('../src/utils/sms.service', () => ({
  isSmsConfigured: () => mockSms.configured,
  sendOtpSms: jest.fn(async (phone, otp) => { mockSms.sentOtp = otp; return { sent: true }; }),
}));
jest.mock('../src/modules/superadmin/superadmin.service', () => ({
  getBranding: jest.fn(async () => ({ platform_name: 'MSRM' })),
}));

const authService = require('../src/modules/auth/auth.service');
const { getRedisClient } = require('../src/config/redis');
const appConfig = require('../src/config/app');

beforeEach(() => {
  jest.clearAllMocks();
  mockUser.reset_password_token = null;
  mockUser.reset_password_expires = null;
  mockMail.configured = false; mockMail.sentLink = null;
  mockSms.configured = false; mockSms.sentOtp = null;
});

describe('email reset token flow', () => {
  test('unconfigured email → honest not_configured, nothing stored/sent', async () => {
    const res = await authService.initiateEmailReset('owner@example.com');
    expect(res.delivery).toBe('not_configured');
    expect(mockUserUpdate).not.toHaveBeenCalled();
    expect(mockMail.sentLink).toBeNull();
  });

  test('configured: DB stores SHA-256 hash only, link carries plaintext', async () => {
    mockMail.configured = true;
    const res = await authService.initiateEmailReset('owner@example.com');
    expect(res.delivery).toBe('email');
    const token = new URL(mockMail.sentLink.replace('/#/', '/')).searchParams.get('token');
    expect(token).toBeTruthy();
    expect(mockUser.reset_password_token).toBe(hash(token));
    expect(mockUser.reset_password_token).not.toBe(token);
    expect(mockUser.reset_password_expires.getTime()).toBeGreaterThan(Date.now());
  });

  test('reset by token: single-use, revokes all sessions, audits', async () => {
    mockMail.configured = true;
    await authService.initiateEmailReset('owner@example.com');
    const token = new URL(mockMail.sentLink.replace('/#/', '/')).searchParams.get('token');

    const res = await authService.resetPasswordByToken(token, 'NewPass1!x');
    expect(res.message).toMatch(/reset successfully/);
    expect(mockUser.reset_password_token).toBeNull();
    expect(mockRevokeAll).toHaveBeenCalledWith('user-1', { reason: 'password_reset_email' });
    expect(mockAuditCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ action: 'PASSWORD_RESET_EMAIL' }),
    }));

    // Second use of the same token must fail.
    await expect(authService.resetPasswordByToken(token, 'OtherPass1!x'))
      .rejects.toThrow(/Invalid or expired/);
  });

  test('expired token rejected', async () => {
    mockUser.reset_password_token = hash('sometoken');
    mockUser.reset_password_expires = new Date(Date.now() - 1000);
    await expect(authService.resetPasswordByToken('sometoken', 'NewPass1!x'))
      .rejects.toThrow(/Invalid or expired/);
  });
});

describe('phone OTP flow', () => {
  test('unconfigured SMS in production → honest not_configured', async () => {
    const res = await authService.forgotPassword('9999999999');
    expect(res.delivery).toBe('not_configured');
    expect(mockSms.sentOtp).toBeNull();
  });

  test('configured: OTP stored hashed, reset revokes sessions', async () => {
    mockSms.configured = true;
    const res = await authService.forgotPassword('9999999999');
    expect(res.delivery).toBe('sms');
    expect(mockSms.sentOtp).toMatch(/^\d{6}$/);

    const redis = getRedisClient();
    const stored = await redis.get(`${appConfig.redisKeys.otpPrefix}9999999999`);
    expect(stored).toBe(hash(`9999999999:${mockSms.sentOtp}`));
    expect(stored).not.toBe(mockSms.sentOtp);

    await expect(authService.resetPassword('9999999999', '000000', 'NewPass1!x'))
      .rejects.toThrow(/Invalid or expired OTP/);

    const ok = await authService.resetPassword('9999999999', mockSms.sentOtp, 'NewPass1!x');
    expect(ok.message).toMatch(/reset successfully/);
    expect(mockRevokeAll).toHaveBeenCalledWith('user-1', { reason: 'password_reset_otp' });
  });
});

describe('change password', () => {
  test('revokes other sessions, spares current sid', async () => {
    mockUser.password_hash = 'old-hash';
    const res = await authService.changeOwnPassword('user-1', 'CurrentPass1!', 'BrandNew1!x', 'sid-current');
    expect(res.message).toMatch(/Other devices/);
    expect(mockRevokeAll).toHaveBeenCalledWith('user-1', {
      exceptSid: 'sid-current', reason: 'password_changed',
    });
  });
});
