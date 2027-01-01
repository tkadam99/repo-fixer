const instructions = [
  "Fix a bug in a Python project from the issue description.",
  "Use the tools to list, read, and search files and to edit source files. Never edit tests or pytest.ini.",
  "Search and read before editing. Make the smallest change that fixes the reported behavior.",
  "Copy old_string exactly as it appears in the file, without line-number prefixes.",
];
const finishLine =
  "Call submit when finished. If you cannot find the cause, say so and submit nothing.";
const runTests =
  "After editing, call run_tests to check your change, and fix any failures it reports.";

export const prompts = {
  v1: { version: "v1", text: [...instructions, finishLine].join("\n") },
  v2: {
    version: "v2",
    text: [
      ...instructions,
      "Reading the tests shows what the code is expected to do; read them when the issue is unclear.",
      finishLine,
    ].join("\n"),
  },
  v3: {
    version: "v3",
    text: [...instructions, runTests, finishLine].join("\n"),
  },
  v4: {
    version: "v4",
    text: [
      ...instructions,
      "Start by calling retrieve_code with a short description of the reported behavior to find the relevant code, then read the files it points to.",
      runTests,
      finishLine,
    ].join("\n"),
  },
};

export const defaultPrompt = prompts.v1;

export function getPrompt(version: string) {
  if (Object.hasOwn(prompts, version))
    return prompts[version as keyof typeof prompts];
  throw new Error(`Unknown prompt version "${version}"`);
}
