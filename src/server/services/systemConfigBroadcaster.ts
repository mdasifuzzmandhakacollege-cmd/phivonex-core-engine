import { adminFirestore } from '../../lib/firebase-admin';
import { publicNetworkEventEmitter } from './publicNetworkService';

export interface SystemConfigBroadcastPayload {
  key: string;
  value: any;
  category?: string;
  updatedAt: string;
}

function withShortTimeout<T>(promise: Promise<T>, ms = 3000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Firestore sync timed out after ${ms}ms`)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Real-Time Broadcaster Service
 * Ensures any administrative configuration change is:
 * 1. Emitted immediately via SSE stream to all active connected clients (non-blocking, <1ms)
 * 2. Mirrored asynchronously in the background to Firestore 'system_settings' collection with bounded timeout
 *    so external network I/O can NEVER hang an Admin HTTP response or PostgreSQL transaction.
 */
export async function broadcastSystemConfigChange(key: string, value: any, category = 'SYSTEM'): Promise<void> {
  const timestamp = new Date().toISOString();
  const normalizedKey = key.toUpperCase();

  // 1. Broadcast immediately via Server-Sent Events (SSE) channel (in-process, <1ms)
  try {
    publicNetworkEventEmitter.emit('networkEvent', {
      type: 'system_config',
      key: normalizedKey,
      value,
      category,
      updatedAt: timestamp,
    });
  } catch (sseErr) {
    console.warn('[SystemConfigBroadcaster] SSE broadcast warning:', sseErr);
  }

  // In test environment, skip external network Firestore calls to avoid timeouts
  if (process.env.NODE_ENV === 'test' || process.env.APP_ENV === 'test') {
    return;
  }

  // 2. Strictly fire-and-forget post-commit Firestore real-time mirror (never blocks HTTP response)
  void (async () => {
    try {
      const writes: Promise<any>[] = [
        withShortTimeout(
          adminFirestore.collection('system_settings').doc('configs').set(
            {
              [normalizedKey]: value,
              updatedAt: timestamp,
              lastUpdatedKey: normalizedKey,
            },
            { merge: true }
          ),
          3000
        ),
      ];

      if (normalizedKey.includes('WITHDRAWAL')) {
        const withdrawalPayload: Record<string, any> = {
          [normalizedKey]: value,
          updatedAt: timestamp,
        };
        if (normalizedKey === 'MIN_WITHDRAWAL_AMOUNT') {
          withdrawalPayload.minWithdrawalAmount = Number(value);
        }
        if (normalizedKey === 'AUTO_WITHDRAWAL_ENABLED') {
          withdrawalPayload.autoWithdrawalEnabled = Boolean(value);
        }
        writes.push(
          withShortTimeout(
            adminFirestore.collection('system_settings').doc('withdrawals').set(withdrawalPayload, { merge: true }),
            3000
          )
        );
      }

      if (normalizedKey.includes('COIN') || normalizedKey.includes('PRICE') || normalizedKey.includes('NODE')) {
        writes.push(
          withShortTimeout(
            adminFirestore.collection('system_settings').doc('economic').set(
              {
                [normalizedKey]: value,
                updatedAt: timestamp,
              },
              { merge: true }
            ),
            3000
          )
        );
      }

      await Promise.allSettled(writes);
    } catch (fsErr) {
      console.warn('[SystemConfigBroadcaster] Background Firestore sync notice:', fsErr);
    }
  })();
}
