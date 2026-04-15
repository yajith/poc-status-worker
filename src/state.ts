import type { Env } from "./index.js";
import { getInstallationToken, createCheckRun, updateCheckRun } from "./github.js";

// ---------------------------------------------------------------------------
// State shape persisted in Durable Object storage
// ---------------------------------------------------------------------------

export interface CoordinatorState {
  sha: string;
  category: string; // full check name, e.g. "portainer/lint"
  repoFullName: string;
  installationId: string;
  checkRunId: number;
  deadline: string; // ISO timestamp
  // expected[component] = [subjob1, subjob2, ...]
  expected: Record<string, string[]>;
  // results[component][subjob] = "success" | "failure" | null (null = pending)
  results: Record<string, Record<string, "success" | "failure" | null>>;
  resolved: boolean;
}

// ---------------------------------------------------------------------------
// Request/response types for DO internal endpoints
// ---------------------------------------------------------------------------

interface InitRequest {
  sha: string;
  category: string;
  repoFullName: string;
  installationId: string;
  expected: Record<string, string[]>;
  token: string;
}

interface SkipRequest {
  sha: string;
  category: string;
  repoFullName: string;
  installationId: string;
  token: string;
}

interface ResultRequest {
  component: string;
  subjob: string;
  status: "success" | "failure";
  token: string;
}

// ---------------------------------------------------------------------------
// CheckCoordinator Durable Object
//
// One instance per (repo, sha, category) triple — keyed via idFromName().
// Handles three internal paths:
//   POST /init   — initialise state and create an in_progress check run
//   POST /skip   — immediately post a skipped check run (no components capable)
//   POST /result — record a job result and resolve the check if complete
//
// The alarm() handler fires on deadline and marks timed-out checks as failure.
// ---------------------------------------------------------------------------

export class CheckCoordinator implements DurableObject {
  private readonly state: DurableObjectState;
  private readonly env: Env;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    switch (url.pathname) {
      case "/init":
        return this.handleInit(request);
      case "/skip":
        return this.handleSkip(request);
      case "/result":
        return this.handleResult(request);
      default:
        return new Response("Not Found", { status: 404 });
    }
  }

  // -------------------------------------------------------------------------
  // /init — initialise state + create in_progress check run
  // -------------------------------------------------------------------------

  private async handleInit(request: Request): Promise<Response> {
    const body = (await request.json()) as InitRequest;

    // Idempotency: if already initialised, do nothing
    const existing =
      await this.state.storage.get<CoordinatorState>("state");
    if (existing !== undefined) {
      console.log(
        JSON.stringify({
          event: "do_init_skipped_already_exists",
          sha: body.sha,
          category: body.category,
        })
      );
      return new Response("Already initialized", { status: 200 });
    }

    // Build initial results structure (all null)
    const results: Record<string, Record<string, null>> = {};
    for (const [component, subjobs] of Object.entries(body.expected)) {
      results[component] = Object.fromEntries(subjobs.map((j) => [j, null]));
    }

    const waitingFor = Object.entries(body.expected)
      .map(([comp, jobs]) => jobs.map((j) => `${comp}/${j}`).join(", "))
      .join(", ");

    // Create the in_progress check run on GitHub
    let checkRunId: number;
    try {
      checkRunId = await createCheckRun(
        body.token,
        body.repoFullName,
        body.sha,
        body.category,
        "in_progress",
        undefined,
        `Waiting for: ${waitingFor}`
      );
    } catch (err) {
      console.error(
        JSON.stringify({
          event: "create_check_run_error",
          sha: body.sha,
          category: body.category,
          error: String(err),
        })
      );
      return new Response(`Failed to create check run: ${String(err)}`, {
        status: 500,
      });
    }

    const coordinatorState: CoordinatorState = {
      sha: body.sha,
      category: body.category,
      repoFullName: body.repoFullName,
      installationId: body.installationId,
      checkRunId,
      deadline: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      expected: body.expected,
      results: results as CoordinatorState["results"],
      resolved: false,
    };

    await this.state.storage.put("state", coordinatorState);
    // Alarm fires in 60 minutes if not resolved
    await this.state.storage.setAlarm(Date.now() + 60 * 60 * 1000);

    console.log(
      JSON.stringify({
        event: "do_initialized",
        sha: body.sha,
        category: body.category,
        checkRunId,
        expected: body.expected,
      })
    );

    return new Response("OK", { status: 200 });
  }

  // -------------------------------------------------------------------------
  // /skip — immediately post a skipped check run
  // -------------------------------------------------------------------------

  private async handleSkip(request: Request): Promise<Response> {
    const body = (await request.json()) as SkipRequest;

    // Idempotency
    const existing =
      await this.state.storage.get<CoordinatorState>("state");
    if (existing !== undefined) {
      return new Response("Already initialized", { status: 200 });
    }

    try {
      await createCheckRun(
        body.token,
        body.repoFullName,
        body.sha,
        body.category,
        "completed",
        "skipped",
        "No affected components have this capability"
      );
    } catch (err) {
      console.error(
        JSON.stringify({
          event: "create_skipped_check_run_error",
          sha: body.sha,
          category: body.category,
          error: String(err),
        })
      );
      return new Response(`Failed to create skipped check run: ${String(err)}`, {
        status: 500,
      });
    }

    // Minimal state so idempotency check works on re-delivery
    await this.state.storage.put("state", {
      sha: body.sha,
      category: body.category,
      repoFullName: body.repoFullName,
      installationId: body.installationId,
      checkRunId: -1,
      deadline: "",
      expected: {},
      results: {},
      resolved: true,
    } satisfies CoordinatorState);

    console.log(
      JSON.stringify({
        event: "do_skipped",
        sha: body.sha,
        category: body.category,
      })
    );

    return new Response("OK", { status: 200 });
  }

  // -------------------------------------------------------------------------
  // /result — record a job result, resolve check if complete
  // -------------------------------------------------------------------------

  private async handleResult(request: Request): Promise<Response> {
    const body = (await request.json()) as ResultRequest;

    const s = await this.state.storage.get<CoordinatorState>("state");

    if (s === undefined) {
      // Race: callback arrived before /init completed — caller should retry
      return new Response("State not found — retry later", { status: 404 });
    }

    if (s.resolved) {
      console.log(
        JSON.stringify({
          event: "result_on_resolved_coordinator",
          component: body.component,
          subjob: body.subjob,
          category: s.category,
          sha: s.sha,
        })
      );
      return new Response("Already resolved", { status: 200 });
    }

    // Validate that this component+subjob was expected
    const expectedSubjobs = s.expected[body.component];
    if (
      expectedSubjobs === undefined ||
      !expectedSubjobs.includes(body.subjob)
    ) {
      console.warn(
        JSON.stringify({
          event: "unexpected_callback",
          component: body.component,
          subjob: body.subjob,
          category: s.category,
          sha: s.sha,
        })
      );
      return new Response(
        `Unexpected component/subjob: ${body.component}/${body.subjob}`,
        { status: 400 }
      );
    }

    // Record result
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    s.results[body.component]![body.subjob] = body.status;

    console.log(
      JSON.stringify({
        event: "result_recorded",
        component: body.component,
        subjob: body.subjob,
        status: body.status,
        category: s.category,
        sha: s.sha,
      })
    );

    // Fail fast: any failure resolves the check immediately
    if (body.status === "failure") {
      s.resolved = true;
      await this.state.storage.put("state", s);
      await this.state.storage.deleteAlarm();

      try {
        await updateCheckRun(
          body.token,
          s.repoFullName,
          s.checkRunId,
          "failure",
          `Failed: ${body.component}/${body.subjob}`
        );
      } catch (err) {
        console.error(
          JSON.stringify({ event: "update_check_run_error", error: String(err) })
        );
      }

      return new Response("OK", { status: 200 });
    }

    // Check if all expected results are in
    if (this.allResultsIn(s)) {
      s.resolved = true;
      await this.state.storage.put("state", s);
      await this.state.storage.deleteAlarm();

      const components = Object.keys(s.expected).join(", ");
      try {
        await updateCheckRun(
          body.token,
          s.repoFullName,
          s.checkRunId,
          "success",
          `All checks passed (${components})`
        );
      } catch (err) {
        console.error(
          JSON.stringify({ event: "update_check_run_error", error: String(err) })
        );
      }

      console.log(
        JSON.stringify({
          event: "check_resolved_success",
          category: s.category,
          sha: s.sha,
          components,
        })
      );
    } else {
      await this.state.storage.put("state", s);
    }

    return new Response("OK", { status: 200 });
  }

  // -------------------------------------------------------------------------
  // alarm() — deadline timeout handler
  // -------------------------------------------------------------------------

  async alarm(): Promise<void> {
    const s = await this.state.storage.get<CoordinatorState>("state");

    if (s === undefined || s.resolved) {
      return;
    }

    // Collect what's still pending
    const pending: string[] = [];
    for (const [component, subjobs] of Object.entries(s.results)) {
      for (const [job, result] of Object.entries(subjobs)) {
        if (result === null) {
          pending.push(`${component}/${job}`);
        }
      }
    }

    s.resolved = true;
    await this.state.storage.put("state", s);

    const summary = `Timed out waiting for: ${pending.join(", ")}`;

    console.error(
      JSON.stringify({
        event: "check_timed_out",
        category: s.category,
        sha: s.sha,
        pending,
      })
    );

    try {
      const token = await getInstallationToken(this.env, s.installationId);
      await updateCheckRun(
        token,
        s.repoFullName,
        s.checkRunId,
        "failure",
        summary
      );
    } catch (err) {
      console.error(
        JSON.stringify({
          event: "alarm_update_check_run_error",
          error: String(err),
        })
      );
    }
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  private allResultsIn(s: CoordinatorState): boolean {
    return Object.values(s.results).every((subjobs) =>
      Object.values(subjobs).every((r) => r !== null)
    );
  }
}
