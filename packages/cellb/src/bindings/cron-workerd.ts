// @ts-expect-error — vendored JS (scripts/vendor-workerd-services.mjs)
import { cronService } from "../../vendor/workerd-services/cron.js";
import { DurableObject } from "../core/durable-object.js";
import { bundledProcess } from "./workerd-services.js";

/**
 * Cron Triggers as `workerd serve` runs them (statewalker/cellb.dev#274): workerd's own cron
 * service (`/workerd/cron.js`, vendored unchanged from the release cellb records its conformance
 * with) on a cellb host, wired as cli/project.rs's `cron_services` wires a Worker's
 * `triggers.crons`: the Worker `<name>-cron`, whose Durable Object class `Schedule` (uniqueKey
 * `Schedule`, SQLite) is `SCHEDULE`, one object per Worker by `idFromName(<name>)`, kept in the
 * state directory's `cron/`; `CRONS` is `{"<name>": [<expressions>]}`, and `<name>` the service
 * binding whose `scheduled()` handler the expressions run. Each schedule is its object's alarm
 * (`name`, `at`, `owed`, `fired` in its storage), so the state directory holds what workerd
 * serve's `--data-dir` holds, and either continues the other's schedule.
 *
 * `cron.js` reads the time from `Date.now()`; here its `Date` is the host's clock (`now`), so a
 * test clock plans and fires as the alarms it drives.
 */

/** What a Worker's `scheduled()` receives (scheduled.c++'s ScheduledController). */
export interface CronController {
  cron: string;
  scheduledTime: number;
  type: "scheduled";
  noRetry(): void;
}

/** Where workerd serve keeps the schedules: `<data>/cron/Schedule/` (cli/project.rs). */
export const CRON_WORKERD_STATE = { dir: "cron/Schedule", uniqueKey: "Schedule" };

interface Cron {
  text: string;
}
interface Engine {
  Schedule: new (ctx: unknown, env: unknown) => unknown;
  parse(expression: string): Cron;
  next(cron: Cron, after: number): number | null;
  default: { scheduled(): Promise<void> };
}

/** The names cli/project.rs refuses for a Worker with `triggers.crons`. */
export const cronTargetRefusal = (target: string) =>
  target === "SCHEDULE" || target === "CRONS"
    ? `A Worker named ${target} cannot have triggers.crons.`
    : undefined;

/** The cron service of a Worker named `target` with `triggers.crons` (`crons`). */
export function workerdCron(opts: {
  target: string;
  crons: string[];
  /** Runs the Worker's `scheduled(controller)`; it throws when the handler does. */
  runScheduled: (controller: CronController) => Promise<void>;
  /** The host's clock. */
  now: () => number;
}) {
  const now = opts.now;
  // A Date whose now() is the host's clock; everything else is the realm's Date.
  const ClockDate = class extends Date {
    static override now() {
      return now();
    }
  };
  const env: Record<string, unknown> = {
    // As a JSON binding: parsed afresh, so the service cannot change the configuration.
    CRONS: JSON.parse(JSON.stringify({ [opts.target]: opts.crons })),
    // workerd's Fetcher.scheduled() (service_binding_extra_handlers): the Worker's scheduled
    // event, answering its outcome and whether `noRetry()` was called.
    [opts.target]: {
      async scheduled(options?: { scheduledTime?: Date | number; cron?: string }) {
        const t = options?.scheduledTime;
        let retry = true;
        const controller: CronController = {
          cron: options?.cron ?? "",
          scheduledTime: t === undefined ? now() : Number(t instanceof Date ? t.getTime() : t),
          type: "scheduled",
          noRetry: () => {
            retry = false;
          },
        };
        try {
          await opts.runScheduled(controller);
          return { outcome: "ok", noRetry: !retry };
        } catch (e) {
          console.error(e);
          return { outcome: "exception", noRetry: !retry };
        }
      },
    },
  };
  // The service reads CRONS and its target when it loads (a bad expression throws here, as
  // workerd's config fails to load); SCHEDULE is set once the host has its namespace.
  const engine = cronService({ DurableObject, env }, bundledProcess(), ClockDate) as Engine;
  const parsed = opts.crons.map((c) => engine.parse(c));
  /** The schedule's object, with what moves CellB's earlier cron state in. */
  class Schedule extends (engine.Schedule as new (
    ctx: unknown,
    env: unknown,
  ) => { ctx: { storage: ScheduleStorage } }) {
    /**
     * The state CellB kept before (`__cellb_cron.sqlite`): the last occurrence that fired
     * becomes the schedule's `fired`, and the next occurrence, if it is past (missed), its alarm,
     * due at once: what workerd serve's own schedule holds after the same downtime. Nothing when
     * the schedule has state of its own.
     */
    async __cellbMoveIn(name: string, fired: number, missed: number | null) {
      const storage = this.ctx.storage;
      const held = await storage.get(["fired", "at"]);
      if (held.size) return;
      if (missed === null) return void (await storage.put({ fired }));
      await storage.put({ name, at: missed, owed: null, fired });
      await storage.setAlarm(missed);
    }
  }
  return {
    Schedule,
    env,
    state: CRON_WORKERD_STATE,
    /**
     * Arms every schedule, as workerd's one scheduled event at startup does; first moves in the
     * last occurrence CellB's earlier engine fired (`lastFired`), if any.
     */
    async start(lastFired?: number) {
      if (lastFired !== undefined) {
        // The alarm workerd's schedule would have armed after it: the next occurrence, missed
        // when it is past.
        const nexts = parsed.map((c) => engine.next(c, lastFired)).filter((t) => t !== null);
        const at = nexts.length ? Math.min(...nexts) : null;
        const missed = at !== null && at <= now() ? at : null;
        const ns = env.SCHEDULE as {
          get(id: unknown): { __cellbMoveIn(...a: unknown[]): Promise<void> };
          idFromName(n: string): unknown;
        };
        await ns.get(ns.idFromName(opts.target)).__cellbMoveIn(opts.target, lastFired, missed);
      }
      await engine.default.scheduled();
    },
  };
}

interface ScheduleStorage {
  get(keys: string[]): Promise<Map<string, unknown>>;
  put(entries: Record<string, unknown>): Promise<void>;
  setAlarm(at: number): Promise<void>;
}
