import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { cert, initializeApp } from 'firebase-admin/app';
import { getMessaging, type Messaging } from 'firebase-admin/messaging';
import { env, isTest } from '../config/env.js';
import { logger } from './logger.js';

export interface PushMessage {
  title: string;
  body: string;
  /** Extra values the app reads when the notification is tapped. Strings only. */
  data: Record<string, string>;
}

/** Pushes "sent" while the automated tests run, newest last. */
export const testPushes: (PushMessage & { tokens: string[] })[] = [];

let messaging: Messaging | null = null;

function connect(): Messaging | null {
  if (isTest) return null;
  const file = path.resolve(env.FIREBASE_SERVICE_ACCOUNT_FILE);
  const pasted = env.FIREBASE_SERVICE_ACCOUNT?.trim();
  if (!pasted && !existsSync(file)) {
    logger.warn(`Push notifications are off: ${env.FIREBASE_SERVICE_ACCOUNT_FILE} was not found. In-app notifications still work.`);
    return null;
  }
  try {
    const key = !pasted ? readFileSync(file, 'utf8') : pasted.startsWith('{') ? pasted : Buffer.from(pasted, 'base64').toString('utf8');
    const app = initializeApp({ credential: cert(JSON.parse(key)) });
    return getMessaging(app);
  } catch (error) {
    logger.error({ err: error }, 'Push notifications are off: the Firebase key could not be loaded');
    return null;
  }
}

messaging = connect();

/** True when a Firebase key is loaded and pushes are really sent. */
export const pushEnabled = messaging !== null;

// Firebase says these when a phone's address is no longer any good
// (app uninstalled, or the address was replaced by a newer one).
const DEAD_TOKEN_CODES = ['messaging/registration-token-not-registered', 'messaging/invalid-registration-token'];
const BATCH = 500;

/**
 * Sends one notification to many phones. Returns the addresses that no
 * longer exist, so they can be forgotten. Never throws.
 */
export async function sendPush(tokens: string[], message: PushMessage): Promise<string[]> {
  if (tokens.length === 0) return [];
  if (isTest) {
    testPushes.push({ ...message, tokens });
    return [];
  }
  if (!messaging) return [];

  const dead: string[] = [];
  try {
    for (let start = 0; start < tokens.length; start += BATCH) {
      const batch = tokens.slice(start, start + BATCH);
      const result = await messaging.sendEachForMulticast({
        tokens: batch,
        notification: { title: message.title, body: message.body },
        data: message.data,
        android: { priority: 'high', notification: { channelId: 'passpoint_alerts', sound: 'default' } },
        apns: { payload: { aps: { sound: 'default' } } },
      });
      result.responses.forEach((response, index) => {
        const code = response.error?.code;
        if (code && DEAD_TOKEN_CODES.includes(code)) dead.push(batch[index]!);
        else if (response.error) logger.warn({ code }, 'A push notification was not delivered');
      });
    }
  } catch (error) {
    logger.error({ err: error }, 'Failed to send push notifications');
  }
  return dead;
}

/**
 * Checks the Firebase key by asking Firebase to validate (not send) a message
 * to a made-up phone. Returns a sentence describing the result.
 */
export async function checkPushSetup(): Promise<string> {
  if (!messaging) return 'Push is off: no Firebase key is loaded.';
  try {
    await messaging.send({ token: 'not-a-real-device-token', notification: { title: 'check', body: 'check' } }, true);
    return 'Firebase accepted the key.';
  } catch (error) {
    const code = (error as { code?: string }).code ?? '';
    // Being told the made-up phone is invalid means the key itself was accepted.
    if (code === 'messaging/invalid-argument' || DEAD_TOKEN_CODES.includes(code)) {
      return 'Firebase accepted the key (it correctly refused the made-up phone address).';
    }
    return `Firebase refused the key: ${code || (error as Error).message}`;
  }
}
