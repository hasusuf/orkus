// A preload for the nightly health check (work package NH2). Node loads it with --import. The runner sets
//   NODE_OPTIONS=--import <this file>  and  ORKUS_NIGHTLY_PIN_MS=<epoch ms>
// on the pinned rerun child only. A unit test that fails in every run and passes with the clock pinned to the committer date of the
// branch head is a date dependent test.
//
// What it changes: Date.now() and new Date() with no argument. Both start at ORKUS_NIGHTLY_PIN_MS and then move with the real
// time: the pinned time plus the real time that has passed since this file loaded. So a test that waits sees time pass.
//
// What it leaves alone: new Date(value), Date.UTC, Date.parse, the timers (setTimeout and setInterval use the real clock) and
// performance.now(). Without the variable, or with a value that is not a positive number, it changes nothing.
//
// Vitest workers load it too, because they are child processes that inherit NODE_OPTIONS.

const RealDate = Date;
const pin = Number(process.env.ORKUS_NIGHTLY_PIN_MS);

if (Number.isFinite(pin) && pin > 0) {
  const realNow = RealDate.now.bind(RealDate);
  const offset = pin - realNow();
  const pinnedNow = () => realNow() + offset;

  RealDate.now = pinnedNow;

  globalThis.Date = new Proxy(RealDate, {
    // new Date() with no argument: the pinned time. Any other call keeps its own value.
    construct(target, args, newTarget) {
      const proto = newTarget === undefined ? target : newTarget;
      if (args.length === 0) return Reflect.construct(target, [pinnedNow()], proto === globalThis.Date ? target : proto);
      return Reflect.construct(target, args, proto === globalThis.Date ? target : proto);
    },
    // Date() as a function returns the text of the current time.
    apply(target) {
      return new target(pinnedNow()).toString();
    },
  });
}
