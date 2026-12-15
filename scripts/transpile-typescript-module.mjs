import { readFile, writeFile } from "node:fs/promises";
import ts from "typescript";

const input = process.argv[2] || "app/lib/ebay.server.ts";
const output = process.argv[3] || input.replace(/\.ts$/, ".js");

if (input === output || !input.endsWith(".ts") || !output.endsWith(".js")) {
  throw new Error("Expected a TypeScript input file and a distinct JavaScript output file.");
}

const source = await readFile(input, "utf8");
const result = ts.transpileModule(source, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    verbatimModuleSyntax: false,
    importsNotUsedAsValues: ts.ImportsNotUsedAsValues.Remove,
    removeComments: false,
  },
  reportDiagnostics: true,
  fileName: input,
});

const errors = (result.diagnostics || []).filter(
  (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
);
if (errors.length) {
  const message = errors
    .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"))
    .join("\n");
  throw new Error(message);
}

let javascript = result.outputText;
javascript = javascript.replace(
  /from (["'])\.\.\/db\.server\1/g,
  'from "../db.server.js"',
);
await writeFile(output, javascript, "utf8");
console.log(`Transpiled ${input} -> ${output}. Review imports and run tests before switching production imports.`);
