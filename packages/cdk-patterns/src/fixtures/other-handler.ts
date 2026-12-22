// A second Lambda handler in the same package, used by the bundling tests.
export async function handler(): Promise<{ statusCode: number; body: string }> {
  return { statusCode: 201, body: "other" };
}
