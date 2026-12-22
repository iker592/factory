/**
 * Next.js middleware to verify IAP identity header.
 * Cloud Run with IAP adds X-Goog-IAP-JWT-Assertion header.
 */

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

export function middleware(request: NextRequest): NextResponse {
  // In production (Cloud Run with IAP), verify the IAP header exists
  if (process.env.NODE_ENV === 'production') {
    const iapHeader = request.headers.get('x-goog-iap-jwt-assertion');
    
    if (!iapHeader) {
      return new NextResponse('Unauthorized', { status: 401 });
    }
    
    // The IAP header is a JWT that Google has already verified
    // For additional security, you can verify the JWT signature here
    // using Google's public keys, but IAP guarantees it's valid
  }
  
  return NextResponse.next();
}

export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - _next/static (static files)
     * - _next/image (image optimization)
     * - favicon.ico (favicon file)
     * - public folder
     */
    '/((?!_next/static|_next/image|favicon.ico|.*\\..*|api/health).*)',
  ],
};
