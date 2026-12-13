// Kept in its own file: `await using` is a syntax error on Node.js 22, and this module is loaded only on Node.js 24.
export async function run(lease, event, context) {
  let token;
  {
    await using held = await lease(event.key, { context });
    if (!held) return { acquired: false };
    token = held.token;
  }
  await using again = await lease(event.key, { context });
  return { acquired: true, token, reacquired: again !== null, nextToken: again?.token };
}
