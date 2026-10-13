import { checkPushSetup, pushEnabled } from '../src/lib/push.js';

/**
 * Checks that the Firebase key works, without sending anything to a phone:
 *   npm run push:test
 */
async function main() {
  console.log(pushEnabled ? 'Firebase key loaded.' : 'No Firebase key loaded.');
  console.log(await checkPushSetup());
}

main()
  .then(() => process.exit(0))
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
