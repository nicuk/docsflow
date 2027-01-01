import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';

/** An email address as typed: trimmed, length-capped and well formed. */
export const emailField = z.string().trim().max(254).pipe(z.email());

/** Tenant roles an invitation may carry. Matches the user_invitations check constraint. */
export const roleField = z.enum(['admin', 'user', 'viewer']);

/**
 * Parse a JSON body against a schema. Returns the typed data, or a ready 400
 * response to return as-is:
 *
 *   const body = await parseBody(request, schema);
 *   if (body instanceof NextResponse) return body;
 *
 * A body that is not JSON is a bad request too, not a server error.
 */
export async function parseBody<T extends z.ZodType>(
  request: NextRequest,
  schema: T,
  headers?: HeadersInit,
): Promise<z.output<T> | NextResponse> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return NextResponse.json({ success: false, error: 'Request body must be valid JSON' }, { status: 400, headers });
  }

  const result = schema.safeParse(raw);
  if (result.success) return result.data;

  const error = result.error.issues
    .map((issue) => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
    .join('; ');
  return NextResponse.json({ success: false, error }, { status: 400, headers });
}
