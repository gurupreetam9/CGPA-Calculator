import { NextRequest, NextResponse } from 'next/server';
import { verifyFirebaseToken } from '@/lib/token-verifier';
import { getUserResultsCollection } from '@/lib/mongodb';

const firebaseProjectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID!;

async function authenticateRequest(
  request: NextRequest
): Promise<{ uid: string; email?: string } | null> {
  const authHeader = request.headers.get('authorization');
  if (!authHeader?.startsWith('Bearer ')) return null;

  const token = authHeader.slice(7);
  return verifyFirebaseToken(token, firebaseProjectId);
}

// GET: Fetch user's saved data from MongoDB
export async function GET(request: NextRequest) {
  try {
    const decoded = await authenticateRequest(request);
    if (!decoded) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const collection = await getUserResultsCollection();
    const data = await collection.findOne(
      { firebase_uid: decoded.uid },
      { projection: { _id: 0, semesters_data: 1, selected_semester_key: 1 } }
    );

    return NextResponse.json({ data: data ?? null });
  } catch (error: any) {
    console.error('Sync GET error:', error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: 500 }
    );
  }
}

// POST: Save user's data to MongoDB
export async function POST(request: NextRequest) {
  try {
    const decoded = await authenticateRequest(request);
    if (!decoded) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json();

    if (!body.semesters_data || typeof body.semesters_data !== 'object') {
      return NextResponse.json(
        { error: 'Invalid request body' },
        { status: 400 }
      );
    }

    const collection = await getUserResultsCollection();
    const now = new Date();

    await collection.updateOne(
      { firebase_uid: decoded.uid },
      {
        $set: {
          firebase_uid: decoded.uid,
          semesters_data: body.semesters_data,
          selected_semester_key: body.selected_semester_key ?? null,
          updated_at: now,
        },
        $setOnInsert: {
          created_at: now,
        },
      },
      { upsert: true }
    );

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('Sync POST error:', error);
    return NextResponse.json(
      { error: error.message || 'Internal server error' },
      { status: 500 }
    );
  }
}
