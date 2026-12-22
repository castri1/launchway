import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { InputEnded, linePrompt } from "./prompt.ts";

function output() {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(String(chunk));
      done();
    },
  });
  return { stream, text: () => chunks.join("") };
}

describe("linePrompt", () => {
  it("waits for each line, shows the default and takes it on Enter", async () => {
    const input = new PassThrough();
    const out = output();
    const prompt = linePrompt(input, out.stream);
    const answer = prompt.ask("Region", { default: "us-east-1" });
    input.write("\n");
    expect(await answer).toBe("us-east-1");
    const choice = prompt.choose("Pick:", [
      { label: "a", value: 1 },
      { label: "b", value: 2 },
    ]);
    input.write("9\n2\n");
    expect(await choice).toBe(2);
    prompt.close();
    expect(out.text()).toBe(
      "Region [us-east-1]: \nPick:\n  1. a\n  2. b\nChoose a number: 9\n  Type a number from 1 to 2.\nPick:\n  1. a\n  2. b\nChoose a number: 2\n",
    );
  });

  it("stops on Ctrl+C on a terminal instead of waiting", async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true });
    const prompt = linePrompt(input, output().stream);
    const answer = prompt.confirm("Go on?", true);
    input.write("\u0003");
    await expect(answer).rejects.toThrow("stopped (Ctrl+C). Nothing was created.");
  });

  it("stops when the input ends before an answer", async () => {
    const input = new PassThrough();
    const prompt = linePrompt(input, output().stream);
    const answer = prompt.ask("Name");
    input.end();
    await expect(answer).rejects.toBeInstanceOf(InputEnded);
  });
});
