#!/usr/bin/env node
'use strict';

/**
 * demo-partly spaces for the iOS P0 flows. Tokens are written to
 * IOS_P0_TOKEN_FILE only. Nothing is printed.
 */
const fs = require('fs');
const admin = require('firebase-admin');

const projectId = process.env.FIREBASE_PROJECT_ID || 'demo-partly';
if (projectId !== 'demo-partly') {
  throw new Error('iOS P0 seed refuses any project other than demo-partly');
}
const tokenFile = process.env.IOS_P0_TOKEN_FILE;
if (!tokenFile) throw new Error('IOS_P0_TOKEN_FILE is required');

process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
process.env.FIREBASE_AUTH_EMULATOR_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST || '127.0.0.1:9099';

admin.initializeApp({ projectId });
const db = admin.firestore();
const now = admin.firestore.Timestamp.now();
const reopenedAt = admin.firestore.Timestamp.fromDate(new Date('2026-12-01T00:00:00Z'));
const owner = 'seed-user-alice';
const peer = 'seed-user-bob';

function member(uid, role) {
  return {
    uid,
    userId: uid,
    displayName: uid === owner ? 'Emily Clarke' : 'James Walsh',
    name: uid === owner ? 'Emily Clarke' : 'James Walsh',
    role,
    status: 'active',
    joinedAt: now,
  };
}

async function writeSpace(id, extra) {
  const ref = db.collection('spaces').doc(id);
  await ref.set({
    id,
    name: extra.name,
    createdBy: owner,
    memberIds: [owner, peer],
    currency: 'EUR',
    type: 'trip',
    createdAt: now,
    updatedAt: now,
    ...extra.fields,
  });
  for (const uid of [owner, peer]) {
    await ref.collection('members').doc(uid).set(member(uid, uid === owner ? 'owner' : 'member'));
  }
  console.error('[ios-p0-seed]', id);
}

async function main() {
  const paidRow = (id, reference) => ({
    id,
    from: peer,
    to: owner,
    fromName: 'James Walsh',
    toName: 'Emily Clarke',
    amount: 10,
    currency: 'EUR',
    status: 'paid',
    sepaReference: reference,
  });
  await writeSpace('native-r5-paid-cycle', {
    name: 'Native paid cycle',
    fields: {
      reopenedAt,
      settlements: [paidRow('pay-current', 'native-ref-current'), paidRow('pay-previous', 'native-ref-previous')],
    },
  });
  await writeSpace('native-r5-delete-space', { name: 'Native deletion', fields: {} });
  await writeSpace('native-r5-paid-reminder', {
    name: 'Paid reminder',
    fields: { settlements: [paidRow('pay-settled', 'native-ref-settled')] },
  });
  // F190 queues the refused save only for a premium account. Free accounts
  // stop earlier with a different alert and never reach the deletion fence.
  if (process.env.IOS_P0_GRANT_PREMIUM === '1') {
    const existing = await db.collection('users').doc(owner).get();
    const preferences = {
      ...((existing.exists && existing.data().preferences) || {}),
      displayNameConfirmed: true,
      firstShareNamePrompted: true,
      profileIncomplete: false,
    };
    await db.collection('users').doc(owner).set({
      subscription: {
        plan: 'premium',
        status: 'active',
        currentPeriodEnd: '2027-12-31T00:00:00.000Z',
      },
      preferences,
    }, { merge: true });
    console.error('[ios-p0-seed] premium', owner);
  }
  const alice = await admin.auth().createCustomToken(owner);
  const bob = await admin.auth().createCustomToken(peer);
  fs.writeFileSync(tokenFile, JSON.stringify({ alice, bob }), { mode: 0o600 });
}

main().catch((error) => {
  console.error(error && error.message ? error.message : 'seed failed');
  process.exit(1);
});
