import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { resolveRedirect } from '@/lib/safe-redirect';
import { emailField, parseBody } from '@/lib/validation';
import { fakeSupabase } from './fakes';

const session = vi.hoisted(() => ({ member: null as null | Record<string, unknown> }));
const db = vi.hoisted(() => ({ current: null as ReturnType<typeof import('./fakes').fakeSupabase> | null }));
const generatePersona = vi.hoisted(() => vi.fn(async () => 'Be helpful.'));

vi.mock('@/lib/server-auth', () => ({
  requireMember: async () => session.member ?? NextResponse.json({ error: 'Authentication required' }, { status: 401 }),
}));
vi.mock('@/lib/supabase', () => ({ supabase: { from: (t: string) => db.current!.client.from(t) } }));
vi.mock('@/lib/email', () => ({ sendInvitationEmail: async () => ({ success: true }) }));
vi.mock('@/lib/ai/providers', () => ({ aiProvider: { generatePersona } }));

const post = (body: unknown) =>
  new NextRequest('https://acme.docsflow.app/api/x', {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

beforeEach(() => {
  session.member = null;
  db.current = fakeSupabase();
  generatePersona.mockClear();
});

describe('redirect after sign-in', () => {
  it.each([
    'https://evil.com',
    '//evil.com',
    '/\\evil.com',
    'https://docsflow.app.evil.com',
    'https://evildocsflow.app',
    'https://docsflow.app@evil.com',
    'http://docsflow.app/dashboard',
    'javascript:alert(1)',
    'https://',
  ])('sends %s to the dashboard instead', (next) => {
    expect(resolveRedirect(next).href).toBe('https://docsflow.app/dashboard');
  });

  it('keeps addresses on the app and its workspaces', () => {
    expect(resolveRedirect('/settings?tab=team').href).toBe('https://docsflow.app/settings?tab=team');
    expect(resolveRedirect('https://acme.docsflow.app/dashboard').href).toBe('https://acme.docsflow.app/dashboard');
    expect(resolveRedirect(null).href).toBe('https://docsflow.app/dashboard');
  });
});

describe('parseBody', () => {
  const schema = z.object({ email: emailField });

  it('answers 400, naming the field, for a wrong shape', async () => {
    const res = (await parseBody(post({ email: { $ne: null } }), schema)) as NextResponse;
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain('email');
  });

  it('answers 400, not 500, for a body that is not JSON', async () => {
    expect(((await parseBody(post('{'), schema)) as NextResponse).status).toBe(400);
  });

  it('returns trimmed data and drops unknown keys', async () => {
    expect(await parseBody(post({ email: ' a@b.co ', role: 'admin' }), schema)).toEqual({ email: 'a@b.co' });
  });
});

describe('persona regeneration', () => {
  it('makes no paid model call for a signed-out caller', async () => {
    const { POST } = await import('@/app/api/tenant/regenerate-persona/route');
    expect((await POST(post({ tenantId: 't1' }))).status).toBe(401);
    expect(generatePersona).not.toHaveBeenCalled();
  });

  it('works for an admin', async () => {
    session.member = { tenantId: 't1' };
    const { POST } = await import('@/app/api/tenant/regenerate-persona/route');
    expect((await POST(post({ tenantId: 't1' }))).status).toBe(200);
    expect(generatePersona).toHaveBeenCalledOnce();
  });
});

describe('admin invitations', () => {
  it('uses a 256-bit random token', async () => {
    session.member = { tenantId: 't1', userId: 'u1' };
    db.current = fakeSupabase({ tenants: { id: 't1', name: 'Acme', subdomain: 'acme' } });
    const random = vi.spyOn(Math, 'random');
    const { POST } = await import('@/app/api/admin/invite-user/route');
    await POST(post({ email: 'new@acme.com', role: 'user' }));
    const invite = db.current.writes.find((w) => w.table === 'user_invitations' && w.op === 'insert');
    expect((invite?.payload as { token: string }).token).toMatch(/^[0-9a-f]{64}$/);
    expect(random).not.toHaveBeenCalled();
    random.mockRestore();
  });

  it('rejects a role outside the list before writing anything', async () => {
    session.member = { tenantId: 't1', userId: 'u1' };
    const { POST } = await import('@/app/api/admin/invite-user/route');
    expect((await POST(post({ email: 'new@acme.com', role: 'owner' }))).status).toBe(400);
    expect(db.current!.writes).toEqual([]);
  });
});
