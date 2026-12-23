import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";
import { Cancelled, clackPrompt } from "./prompt.ts";

const ENTER = "\r";
const DOWN = "\u001b[B";
const BACKSPACE = "\u007f";
const CTRL_C = "\u0003";

/** clack on a fake terminal: keys are typed once the question is drawn. */
function terminal() {
  const input = new PassThrough();
  const chunks: string[] = [];
  const output = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(String(chunk));
      done();
    },
  });
  return {
    prompt: clackPrompt(input, output),
    /** Types each key in turn, letting clack redraw between them. */
    async type(...keys: string[]) {
      for (const key of keys) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        input.write(key);
      }
    },
    text: () => stripVTControlCharacters(chunks.join("")),
  };
}

describe("clackPrompt", () => {
  it("selects with the arrow keys, starting at the given option", async () => {
    const t = terminal();
    const options = [
      { value: "a", label: "staging → prod" },
      { value: "b", label: "dev → qa → staging → prod" },
      { value: "c", label: "Another list", hint: "up to 8" },
    ];
    const answer = t.prompt.select("Environments, in deployment order", options, "b");
    await t.type(DOWN, ENTER);
    await expect(answer).resolves.toBe("c");
    expect(t.text()).toContain("Environments, in deployment order");
    expect(t.text()).toContain("dev → qa → staging → prod");

    const again = terminal();
    const first = again.prompt.select("Again", options, "b");
    await again.type(ENTER);
    await expect(first).resolves.toBe("b");
  });

  it("takes the default on Enter, and asks again after a problem", async () => {
    const t = terminal();
    const region = t.prompt.text("AWS region for every account", { default: "eu-west-1" });
    await t.type(ENTER);
    await expect(region).resolves.toBe("eu-west-1");

    const name = t.prompt.text("Repository name", {
      placeholder: "acme-platform",
      check: (answer) => (answer === "good" ? undefined : `"${answer}" is not good.`),
    });
    await t.type("bad", ENTER, BACKSPACE, BACKSPACE, BACKSPACE, "good", ENTER);
    await expect(name).resolves.toBe("good");
    expect(t.text()).toContain('"bad" is not good.');
    expect(t.text()).toContain("acme-platform");
  });

  it("checks any number of options with Space, and none with Enter alone", async () => {
    const options = [
      { value: "dev", label: "dev" },
      { value: "qa", label: "qa" },
      { value: "staging", label: "staging" },
    ];
    const none = terminal();
    const nothing = none.prompt.multiselect(
      "Which other environments also need your approval?",
      options,
      [],
    );
    await none.type(ENTER);
    await expect(nothing).resolves.toEqual([]);
    expect(none.text()).toContain("Which other environments also need your approval?");

    const some = terminal();
    const two = some.prompt.multiselect("Which?", options, []);
    await some.type(DOWN, " ", DOWN, " ", ENTER);
    await expect(two).resolves.toEqual(["qa", "staging"]);
  });

  it("answers yes or no", async () => {
    const t = terminal();
    const keep = t.prompt.confirm("Keep these monthly budgets?\nA budget is free.", true);
    await t.type(ENTER);
    await expect(keep).resolves.toBe(true);
    const example = t.prompt.confirm("Add the orders example?", false);
    await t.type("y");
    await expect(example).resolves.toBe(true);
    expect(t.text()).toContain("A budget is free.");
  });

  it("throws Cancelled on Ctrl+C", async () => {
    const t = terminal();
    const answer = t.prompt.text("GitHub owner");
    await t.type(CTRL_C);
    await expect(answer).rejects.toBeInstanceOf(Cancelled);
    const choice = terminal();
    const picked = choice.prompt.select("What next?", [{ value: 1, label: "Retry" }]);
    await choice.type(CTRL_C);
    await expect(picked).rejects.toThrow("Stopped. Nothing was created.");
  });
});
