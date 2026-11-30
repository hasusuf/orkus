// A vitest reporter for gate 3: one line when a test file starts, one line when it ends.
// scripts/github/run-db-gate.mjs passes it to vitest next to the default reporter and copies everything vitest prints into
// the log, so the log always shows which file runs now, whatever the default reporter prints.
//
// Vitest tells the main process "queued" when the worker starts on a file, just before it loads the file. So a hang while
// a file loads is named too. With one file at a time (fileParallelism: false) this is the start of the file.
// A file whose worker was stopped gets no END line: vitest does not report its end. The next START closes it for the parser.

import { endLine, startLine } from "./run-db-gate.mjs";

export default class DbGateReporter {
  /** options.write takes a line. The default writes it to stdout, where run-db-gate.mjs reads it. */
  constructor(options) {
    this.write = options?.write ?? ((line) => process.stdout.write(`${line}\n`));
    this.startedAt = new Map();
  }

  onTestModuleQueued(testModule) {
    this.startedAt.set(testModule.moduleId, performance.now());
    this.write(startLine(testModule.relativeModuleId));
  }

  onTestModuleEnd(testModule) {
    const startedAt = this.startedAt.get(testModule.moduleId);
    this.startedAt.delete(testModule.moduleId);
    this.write(endLine(testModule.relativeModuleId, testModule.state(), startedAt === undefined ? 0 : Math.round(performance.now() - startedAt)));
  }
}
