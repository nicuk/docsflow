import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getCORSHeaders } from '@/lib/utils';
import { emailField, parseBody } from '@/lib/validation';

const supportSchema = z.object({
  subject: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(5000),
  email: emailField,
  priority: z.string().max(20).default('normal'),
});

export async function OPTIONS(request: NextRequest) {
  const origin = request.headers.get('origin');
  return new NextResponse(null, { status: 200, headers: getCORSHeaders(origin) });
}

export async function GET(request: NextRequest) {
  const origin = request.headers.get('origin');
  const corsHeaders = getCORSHeaders(origin);
  
  try {
    // Return support information
    const supportInfo = {
      status: 'available',
      channels: [
        {
          type: 'email',
          contact: 'support@docsflow.app',
          responseTime: '24 hours'
        },
        {
          type: 'chat',
          available: true,
          hours: '9 AM - 6 PM EST'
        },
        {
          type: 'documentation',
          url: '/docs',
          available: true
        }
      ],
      faq: [
        {
          question: 'How do I upload documents?',
          answer: 'Use the upload button in your dashboard to add PDF, Word, or text files.'
        },
        {
          question: 'How does the AI analysis work?',
          answer: 'Our AI processes your documents using advanced NLP and provides intelligent insights.'
        }
      ]
    };
    
    return NextResponse.json(supportInfo, { headers: corsHeaders });
    
  } catch (error) {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500, headers: corsHeaders }
    );
  }
}

export async function POST(request: NextRequest) {
  const origin = request.headers.get('origin');
  const corsHeaders = getCORSHeaders(origin);
  
  try {
    const body = await parseBody(request, supportSchema, corsHeaders);
    if (body instanceof NextResponse) return body;
    const { priority } = body;
    
    const ticketId = `TICKET-${Date.now()}`;
    
    return NextResponse.json(
      { 
        message: 'Support ticket created successfully',
        ticketId,
        status: 'submitted',
        estimatedResponse: priority === 'urgent' ? '2 hours' : '24 hours'
      },
      { headers: corsHeaders }
    );
    
  } catch (error) {
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500, headers: corsHeaders }
    );
  }
} 