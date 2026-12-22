// A Lambda handler used by the bundling tests.
export async function handler(event: unknown): Promise<{ statusCode: number; body: string }> {
  return { statusCode: 200, body: JSON.stringify({ received: event !== undefined }) };
}
