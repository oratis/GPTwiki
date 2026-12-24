import { NextRequest, NextResponse } from 'next/server';
import { OnchainError, onchainAllowedFor, onchainConfig, onchainFailure, publicOnchainConfig } from '@/lib/onchain/config';

export async function GET(req: NextRequest) {
  const headers = { 'Cache-Control': 'no-store' };
  try {
    // One code for "not configured" and "not in your region": the page hides the
    // option either way, and the difference is nobody else's business.
    if (!onchainAllowedFor(req.headers)) throw new OnchainError('ONCHAIN_UNAVAILABLE');
    return NextResponse.json(publicOnchainConfig(onchainConfig()), { headers });
  } catch (error) {
    const failure = onchainFailure(error);
    return NextResponse.json(failure.body, { status: failure.status, headers });
  }
}
