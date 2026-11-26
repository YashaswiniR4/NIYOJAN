import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Server } from 'node:http';
import { authenticateToken } from '../middleware/auth.ts';
import { JwtUtil } from '../utils/jwt.ts';
import { hashPassword, verifyPassword } from '../controllers/authController.ts';
import { usersRepository } from '../repositories/index.ts';

/**
 * Regression suite for the Phase 1 authentication identity hardening.
 *
 * Vulnerability under test: authenticateToken used to synthesize an authenticated
 * identity from client headers (x-niyojan-role / x-niyojan-uid / x-niyojan-email)
 * whenever a Bearer token was missing, malformed or invalid, allowing full
 * impersonation of any role without credentials.
 *
 * New contract: identity comes only from a valid, signed HS256 Bearer JWT.
 */

async function invokeAuth(headers: Record<string, string>) {
  const req: any = { headers, body: {}, ip: '127.0.0.1' };
  let statusCode = 200;
  let payload: any = null;
  let nextCalled = false;

  const res: any = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json(body: any) {
      payload = body;
      return this;
    }
  };

  await authenticateToken(req, res, () => {
    nextCalled = true;
  });

  return { req, statusCode, payload, nextCalled };
}

const candidateToken = () =>
  JwtUtil.sign({
    uid: 'cand_regression_candidate',
    email: 'regression.candidate@example.com',
    role: 'candidate',
    displayName: 'Regression Candidate'
  });

const hrToken = () =>
  JwtUtil.sign({
    uid: 'adm_regression_hr',
    email: 'regression.hr@excelsoftcorp.com',
    role: 'hr_admin',
    displayName: 'Regression HR Admin'
  });

describe('Phase 1 — Authentication identity hardening (header impersonation)', () => {
  describe('authenticateToken middleware', () => {
    it('rejects x-niyojan-role: super_admin with no Authorization header', async () => {
      const result = await invokeAuth({ 'x-niyojan-role': 'super_admin' });

      expect(result.nextCalled).toBe(false);
      expect(result.statusCode).toBe(401);
      expect(result.payload.success).toBe(false);
      expect(result.payload.error.code).toBe('auth/unauthorized');
      expect(result.req.user).toBeUndefined();
    });

    it('rejects full persona headers (uid + email + role) with no token', async () => {
      const result = await invokeAuth({
        'x-niyojan-uid': 'adm_praveen',
        'x-niyojan-email': 'praveen.k@excelsoftcorp.com',
        'x-niyojan-role': 'hr_admin'
      });

      expect(result.nextCalled).toBe(false);
      expect(result.statusCode).toBe(401);
      expect(result.req.user).toBeUndefined();
    });

    it('rejects a forged token even when role headers claim super_admin', async () => {
      const forged = `${JwtUtil.sign({
        uid: 'attacker',
        email: 'attacker@example.com',
        role: 'candidate'
      })}tampered`;

      const result = await invokeAuth({
        authorization: `Bearer ${forged}`,
        'x-niyojan-role': 'super_admin',
        'x-niyojan-uid': 'adm_sushmita'
      });

      expect(result.nextCalled).toBe(false);
      expect(result.statusCode).toBe(401);
      expect(result.payload.error.code).toBe('auth/invalid-token');
      expect(result.req.user).toBeUndefined();
    });

    it('rejects an empty Bearer token even when role headers are present', async () => {
      const result = await invokeAuth({
        authorization: 'Bearer   ',
        'x-niyojan-role': 'recruitment_manager'
      });

      expect(result.nextCalled).toBe(false);
      expect(result.statusCode).toBe(401);
      expect(result.payload.error.code).toBe('auth/invalid-token-format');
    });

    it('rejects an expired token even when role headers are present', async () => {
      const expired = JwtUtil.sign(
        {
          uid: 'adm_expired',
          email: 'expired@example.com',
          role: 'super_admin',
          displayName: 'Expired Admin'
        },
        -60
      );

      const result = await invokeAuth({
        authorization: `Bearer ${expired}`,
        'x-niyojan-role': 'super_admin'
      });

      expect(result.nextCalled).toBe(false);
      expect(result.statusCode).toBe(401);
      expect(result.payload.error.code).toBe('auth/id-token-expired');
    });

    it('derives the role from the JWT, ignoring a conflicting role header', async () => {
      const result = await invokeAuth({
        authorization: `Bearer ${candidateToken()}`,
        'x-niyojan-role': 'super_admin',
        'x-niyojan-uid': 'adm_sushmita',
        'x-niyojan-email': 'sushmita.jena@excelsoftcorp.com'
      });

      expect(result.nextCalled).toBe(true);
      expect(result.req.user.uid).toBe('cand_regression_candidate');
      expect(result.req.user.role).toBe('candidate');
      expect(result.req.user.email).toBe('regression.candidate@example.com');
    });

    it('still authenticates a legitimate staff JWT with its real role', async () => {
      const result = await invokeAuth({ authorization: `Bearer ${hrToken()}` });

      expect(result.nextCalled).toBe(true);
      expect(result.req.user.role).toBe('hr_admin');
      expect(result.req.user.uid).toBe('adm_regression_hr');
    });
  });

  describe('HTTP surface (createApp)', () => {
    let server: Server;
    let baseUrl = '';

    beforeAll(async () => {
      // createApp() validates a non-zero configured PORT at construction time.
      // Set a valid value before the module graph is loaded, then import dynamically.
      if (!process.env.PORT || Number(process.env.PORT) <= 0) {
        process.env.PORT = '3100';
      }
      const { createApp } = await import('../app.ts');
      const app = createApp();
      await new Promise<void>((resolve) => {
        server = app.listen(0, '127.0.0.1', () => resolve());
      });
      const address = server.address() as any;
      baseUrl = `http://127.0.0.1:${address.port}`;
    });

    afterAll(async () => {
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('returns 401 for GET /api/v1/candidates with only spoofed headers', async () => {
      const res = await fetch(`${baseUrl}/api/v1/candidates`, {
        headers: {
          'x-niyojan-role': 'super_admin',
          'x-niyojan-uid': 'adm_sushmita',
          'x-niyojan-email': 'sushmita.jena@excelsoftcorp.com'
        }
      });

      expect(res.status).toBe(401);
    });

    it('returns 401 for GET /api/v1/admin/audit-logs with only spoofed headers', async () => {
      const res = await fetch(`${baseUrl}/api/v1/admin/audit-logs`, {
        headers: { 'x-niyojan-role': 'hr_admin' }
      });

      expect(res.status).toBe(401);
    });

    it('enforces the JWT role (candidate JWT cannot reach admin candidate listing)', async () => {
      const res = await fetch(`${baseUrl}/api/v1/candidates`, {
        headers: {
          authorization: `Bearer ${candidateToken()}`,
          'x-niyojan-role': 'super_admin'
        }
      });

      expect(res.status).toBe(403);
    });

    it('allows a legitimate HR JWT through to the audit log endpoint', async () => {
      const res = await fetch(`${baseUrl}/api/v1/admin/audit-logs`, {
        headers: { authorization: `Bearer ${hrToken()}` }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
    });

    it('returns 401 for POST /api/v1/auth/change-password with only headers', async () => {
      const res = await fetch(`${baseUrl}/api/v1/auth/change-password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-niyojan-role': 'super_admin',
          'x-niyojan-uid': 'adm_sushmita',
          'x-niyojan-email': 'sushmita.jena@excelsoftcorp.com'
        },
        body: JSON.stringify({ currentPassword: 'anything', newPassword: 'HijackedPassword123!' })
      });

      expect(res.status).toBe(401);
    });

    it('still allows a legitimate candidate JWT to change its own password', async () => {
      const uid = `user_http_pwd_${Date.now()}`;
      const email = `http.pwd.${Date.now()}@example.com`;
      const initialPassword = 'HttpInitialPass123!';
      const { hash, salt } = hashPassword(initialPassword);

      await usersRepository.create(uid, {
        uid,
        email,
        role: 'candidate',
        displayName: 'HTTP Password User',
        passwordHash: hash,
        passwordSalt: salt,
        createdAt: new Date().toISOString()
      } as any);

      const token = JwtUtil.sign({ uid, email, role: 'candidate', displayName: 'HTTP Password User' });

      const res = await fetch(`${baseUrl}/api/v1/auth/change-password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          authorization: `Bearer ${token}`
        },
        body: JSON.stringify({
          currentPassword: initialPassword,
          newPassword: 'HttpUpdatedPass456!'
        })
      });

      expect(res.status).toBe(200);
      const updated = await usersRepository.findById(uid);
      expect(
        verifyPassword('HttpUpdatedPass456!', (updated as any).passwordHash, (updated as any).passwordSalt)
      ).toBe(true);
    });
  });
});
