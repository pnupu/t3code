// Upstream moved type checking into its lint pass (pingdotgg/t3code#53461). The fork release
// gate stays a type check: type errors and Effect diagnostics fail it, and lint rules that the
// fork does not follow (such as translated copy) do not.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a one-shot CI script, not an Effect program
import * as NodeChildProcess from "node:child_process";

interface Diagnostic {
  readonly code: string;
  readonly severity: string;
  readonly message: string;
  readonly filename: string;
  readonly labels: readonly { readonly span: { readonly line: number; readonly column: number } }[];
}

const lint = NodeChildProcess.spawnSync(
  "node_modules/.bin/effect-tsgo",
  // Each lint thread holds its own plugin heap: 12 threads peak near 8 GB, 4 near 7 GB.
  // Agent worktrees inside the checkout are full copies of the repository.
  ["vp", "lint", "--format", "json", "--threads=4", "--ignore-pattern=.claude/worktrees/**"],
  { encoding: "utf8", maxBuffer: 1024 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] },
);
// Exit 1 only means lint findings; anything else is a crash, so no report can be trusted.
if (lint.status !== 0 && lint.status !== 1) {
  throw new Error(`effect-tsgo vp lint failed: status ${lint.status}, signal ${lint.signal}`);
}
const report = JSON.parse(lint.stdout.slice(lint.stdout.indexOf("{"))) as {
  readonly diagnostics: readonly Diagnostic[];
  readonly number_of_files: number;
};
if (!(report.number_of_files > 0)) throw new Error("effect-tsgo vp lint checked no files.");

const typeErrors = report.diagnostics.filter(
  (diagnostic) =>
    diagnostic.severity === "error" && /^(typescript\(TS\d+\)|effecttsgo\()/.test(diagnostic.code),
);
for (const diagnostic of typeErrors) {
  const span = diagnostic.labels[0]?.span;
  process.stderr.write(
    `${diagnostic.filename}:${span?.line ?? 0}:${span?.column ?? 0} ${diagnostic.code} ${diagnostic.message}\n`,
  );
}
process.stdout.write(
  `${typeErrors.length} type errors in ${report.number_of_files} files; ` +
    `${report.diagnostics.length - typeErrors.length} other lint findings ignored.\n`,
);
process.exitCode = typeErrors.length > 0 ? 1 : 0;
