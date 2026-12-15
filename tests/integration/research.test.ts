import { readRoleRuntime } from "../../src/supervisor/role-runtime.js";
import { subagentsPackagePath } from "../support/research-session.js";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  openRecordedSession,
  readRecordedSession,
  assertClosedBranch,
} from "../../src/pi/context.js";
import { researchSpecDocument } from "../../src/dev/fixture-spec.js";
import { it, expect } from "vitest";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { Store } from "../../src/store/index.js";
import { readSessionLog } from "../../src/server/session-log.js";
import { inspectProcessGroup } from "../../src/resources/process-group.js";
import { sleep } from "../../src/util.js";
import { processIdentity } from "../../src/process/identity.js";
import { researchOwnerState } from "../../src/supervisor/processes.js";
import { existsSync } from "node:fs";
const exec = promisify(execFile);
const rootPath = resolve(".");
it.each([
  {
    followPi: false,
    interrupt: false,
    refresh: false,
    background: false,
    closure: "abandoned",
  },
  {
    followPi: false,
    interrupt: false,
    refresh: false,
    background: false,
    closure: "cancelled",
  },
  { followPi: false, interrupt: false, refresh: false, background: false },
  { followPi: true, interrupt: false, refresh: false, background: false },
  { followPi: false, interrupt: true, refresh: false, background: false },
  { followPi: false, interrupt: false, refresh: true, background: false },
  { followPi: false, interrupt: false, refresh: false, background: true },
  {
    followPi: false,
    interrupt: false,
    refresh: false,
    background: false,
    cache: true,
  },
  {
    followPi: false,
    interrupt: false,
    refresh: false,
    background: false,
    reuse: true,
  },
])(
  "runs real research with guarded shells (defaults=$followPi, interrupted=$interrupt, refresh=$refresh, background=$background, reuse=$reuse, cache=$cache, closure=$closure)",
  async ({
    followPi,
    interrupt,
    refresh,
    background,
    reuse = false,
    cache = false,
    closure = "",
  }) => {
    const root = await mkdtemp(join(tmpdir(), "evoresearch-e2e-")),
      repo = join(root, "project"),
      agentDir = join(root, "agent");
    await mkdir(join(repo, ".pi/evoresearch"), { recursive: true });
    await mkdir(agentDir);
    const entry = join(rootPath, "extensions/evoresearch.ts");
    const provider = join(repo, ".pi/fixture-provider.ts");
    const ai = join(
      rootPath,
      "node_modules/@earendil-works/pi-ai/dist/index.js",
    );
    const releaseEvaluation = join(root, "finish-evaluation");
    const modelScript =
      "import sys,json,time\nfrom pathlib import Path\ntime.sleep(3)\n" +
      (background
        ? `if '--wait-for-pause-fixture' in sys.argv:\n    while not Path(${JSON.stringify(releaseEvaluation)}).exists():\n        time.sleep(0.05)\n`
        : "") +
      "out=Path(sys.argv[sys.argv.index('--output-dir')+1])\nout.mkdir(parents=True,exist_ok=True)\n(out/'metrics.json').write_text(json.dumps({'primary':{'loss':0.5},'auxiliary':{'note':'observed','sampling_warnings':({'repeated_samples':{'count':2,'sample_ids':[4,9]}} if '--sample-warning' in sys.argv else {})}}))\n" +
      (reuse
        ? "if '--verbose-fixture' in sys.argv: print('Measured output\\n' * 2400000, end='')\n"
        : "");
    await writeFile(join(repo, "model.py"), modelScript);
    await writeFile(
      provider,
      `import { fauxProvider,fauxAssistantMessage,fauxToolCall,getCurrentSystemPrompt,getCurrentTools } from ${JSON.stringify(ai)};
import Database from ${JSON.stringify(join(rootPath, "node_modules/better-sqlite3/lib/index.js"))};
import { join } from 'node:path';
export default function(pi){

 const f=fauxProvider({provider:'fixture',models:['test','switched'].map(id=>({id,reasoning:true,contextWindow:64000,maxTokens:4096})),tokensPerSecond:Infinity});
 let step=0, reviewAgain=false, evidenceReview=0;
 async function respond(context){
  if((getCurrentSystemPrompt(context.messages)??'').includes('You are a context summarization assistant.'))return fauxAssistantMessage('Parent implementation and its committed evidence were checked. Preserve the current assignment and all exact facts.');
  const role=(getCurrentSystemPrompt(context.messages)??'').match(/^# (Researcher|Worker|Reviewer)$/m)?.[1]?.toLowerCase();
  const db=new Database(${JSON.stringify(join(agentDir, "evoresearch/state.sqlite"))});const researchRow=db.prepare('SELECT data FROM researches ORDER BY rowid DESC LIMIT 1').get();const s=JSON.parse(researchRow.data);const sid=s.research_id;
  const taskText=[...context.messages].reverse().map(m=>typeof m.content==='string'?m.content:(m.content??[]).filter(p=>p.type==='text').map(p=>p.text).join(' ')).find(text=>text.includes('Worker ID: '))??'';const workerId=taskText.match(/Worker ID: ([a-z0-9]+)/)?.[1];const rows=db.prepare('SELECT data FROM workers WHERE research_id=? ORDER BY created_at').all(sid).map(r=>JSON.parse(r.data));db.close();
  const call=(name,args)=>fauxAssistantMessage(fauxToolCall(name,args),{stopReason:'toolUse'});
  if(role==='researcher'){
   if(${JSON.stringify(closure)} && rows.length) {
    if(${JSON.stringify(closure)}==='cancelled' && rows[0].status==='evaluating') return call('stop_worker',{worker_id:rows[0].worker_id,reason:'Sibling evidence refuted the premise'});
    return fauxAssistantMessage('Waiting for the Worker outcome.');
   }
   const pending=context.messages.findLast(m=>m.role==='toolResult'&&m.isError);if(pending)throw new Error('Unexpected tool failure: '+JSON.stringify(pending));
   if(${refresh} && s.worker_launches===1 && rows.some(w=>w.status==='completed') && s.researcher_refresh_count===0)return call('refresh_researcher',{handoff:'# Saved handoff only in file'});
   if(s.worker_launches>=2)return fauxAssistantMessage('Budget reached; I will collect results.');
   if(s.worker_launches===1&&!rows.some(w=>w.status==='completed'))return fauxAssistantMessage('Waiting for the accepted Worker.');
   // Completion is recorded before process cleanup releases the Worker slot.
   // Keep the deterministic model from launching against that transient state.
   if(rows.some(w=>w.status==='completed')) {
    const cleanupDb=new Database(${JSON.stringify(join(agentDir, "evoresearch/state.sqlite"))});
    try {
     const deadline=Date.now()+10000;
     while(cleanupDb.prepare("SELECT 1 FROM agent_runtimes WHERE research_id=? AND role!='researcher' AND json_extract(data,'$.guard.cleanup.status')!='confirmed'").get(sid)) {
      if(Date.now()>deadline) throw new Error('Worker process cleanup did not finish before the next proposal');
      await new Promise(resolve=>setTimeout(resolve,25));
     }
    } finally {cleanupDb.close();}
   }
   return call('launch_worker',{parent_worker_id:rows.find(w=>w.status==='completed')?.worker_id??null,description:'Reproduce the prepared baseline result',assignment:'# Keep the fixed model\\n\\n## Proposal\\nPreserve the prepared model and execute the declared evaluation to establish reproducible evidence.'});
  }
  if(role==='reviewer'){
   const taskIndex=context.messages.findLastIndex(m=>m.role==='user'&&JSON.stringify(m.content).includes('<review_task>'));
   if(taskIndex<0)throw new Error('Missing Reviewer task');
   const approved=context.messages.slice(taskIndex).some(m=>m.role==='toolResult'&&m.toolName==='approve_review');
   if(${background}){
    if(step++===0)return call('background_bash',{command:'sleep 0.5; git diff --stat',wait:0,description:'Inspect implementation diff'});
    if(!JSON.stringify(context.messages).includes('Background task finished.'))return fauxAssistantMessage('Waiting for background inspection.');
    if(!approved)return call('approve_review',{});
   return fauxAssistantMessage('# Findings\\n\\nBackground inspection finished; the implementation matches the proposal.');
   }
   if(step++===0)return call('read',{path:'model.py'});
   if(!approved)return call('approve_review',{});
   return fauxAssistantMessage('# Findings\\n\\nThe committed model faithfully implements this fixed baseline assignment; evidence: model.py.');
  }
  const w=rows.find(w=>w.worker_id===workerId);if(!w)throw new Error('Fixture role identity missing: '+JSON.stringify({role,workerId,prompt:getCurrentSystemPrompt(context.messages)}));const record=join(s.project_root,'.evoresearch',sid,'worktrees',workerId,'evo-'+workerId);
  if(getCurrentTools(context.messages)?.some(t=>['get_worker','list_workers','get_result_frontier'].includes(t.name)))throw new Error('Worker received population queries');
  const last=context.messages.at(-1);if(last?.role==='toolResult'&&last.isError)throw new Error('Unexpected worker tool failure '+JSON.stringify(last));
  if(${background} && step===4 && !JSON.stringify(context.messages).includes('Background task finished.'))return fauxAssistantMessage('Waiting for background evaluation.');
  if(${reuse || cache} && step===3 && !reviewAgain){
   reviewAgain=true;
   const review=context.messages.findLast(m=>m.role==='toolResult'&&m.toolName==='request_review');
   const text=review.content.find(p=>p.type==='text').text;
   return call('request_review',${cache} ? {} : {reviewer_id:text.match(/Reviewer: ([a-z0-9]+)/)[1]});
  }
  if(${reuse} && step===4 && evidenceReview<2){
   if(evidenceReview++===0)return call('bash',{command:'git status --short'});
   const review=context.messages.findLast(m=>m.role==='toolResult'&&m.toolName==='request_review');
   const text=review.content.find(p=>p.type==='text').text;
   return call('request_review',{reviewer_id:text.match(/Reviewer: ([a-z0-9]+)/)[1]});
  }
  if(${reuse} && step===4 && evidenceReview===2){
   evidenceReview++;
   return call('background_bash',{command:'python3 model.py --output-dir '+record+'/run-2 --sample-warning',evaluation:true,wait:null,description:'Measure newly approved commit'});
  }
  if(${JSON.stringify(closure)}==='abandoned') {
   if(step++===0)return call('bash',{command:'git add '+record+'/assignment.md && git commit -m assignment'});
   if(step===2)return call('complete_worker',{status:'abandoned',report:'# Findings\\nThe probe is unpromising. No formal experiment was run.'});
   throw new Error('Abandoned Worker requested another model turn');
  }
  switch(step++){
   case 0:return call('bash',{command:'echo \"# implementation reviewed before commit\" >> model.py'});
   case 1:return call('bash',{command:'git add model.py '+record+'/assignment.md && git commit -m implementation'});
   case 2:return call('request_review',{});
   case 3:return call('background_bash',{command:'python3 model.py --output-dir '+record+'/run-1 --sample-warning'+(${reuse}?' --verbose-fixture':'')+(${background}?' --wait-for-pause-fixture':''),evaluation:true,wait:${background}?0:null,description:'Measure proposal'});
   case 4:return call('bash',{command:'git status --short'});
   case 5:return call('complete_worker',{status:'completed',report:'# Result\\nFull run succeeded; loss = 0.5. Evidence: '+record+(${reuse}?'/run-2':'/run-1')+'/metrics.json. A future assignment could test a different model.'});
   default:throw new Error('Worker requested another model turn after successful completion');
  }
 }
 f.setResponses(Array.from({length:100},()=>respond));pi.registerProvider(f.provider);
}`,
    );
    await writeFile(
      join(repo, ".pi/settings.json"),
      JSON.stringify({
        extensions: [entry, provider],
        packages: [subagentsPackagePath],
        defaultProvider: "fixture",
        defaultModel: "test",
        defaultThinkingLevel: "off",
        ...(followPi ? { modelThinkingLevels: { "fixture/test": "low" } } : {}),
      }),
    );
    await writeFile(
      join(repo, ".pi/evoresearch/config.json"),
      JSON.stringify({
        roles: followPi
          ? {}
          : {
              researcher: { model: "fixture/test", thinkingLevel: "off" },
              worker: { model: "fixture/test", thinkingLevel: "off" },
              reviewer: {
                model: "fixture/test",
                thinkingLevel: "off",
                ...(cache ? { compaction: { keepRecentTokens: 1 } } : {}),
              },
            },
        ...(closure === "abandoned" ? { worktree_gc: { keep_last: 0 } } : {}),
        llm: { max_concurrent_requests: 1 },
        dashboard: { port: 0 },
      }),
    );
    await writeFile(
      join(repo, ".gitattributes"),
      "*.ckpt filter=lfs diff=lfs merge=lfs -text\n",
    );
    await writeFile(join(repo, ".gitignore"), "/.evoresearch/\n");
    const git = (...args: string[]) => exec("git", ["-C", repo, ...args]);
    await git("init", "--quiet");
    await git("config", "user.email", "test@example.invalid");
    await git("config", "user.name", "Test");
    await git("add", ".");
    await git("commit", "--quiet", "-m", "prepared");
    const commit = (await git("rev-parse", "HEAD")).stdout.trim();
    const task = `---
base_branch: "${"evo-baseline-" + commit.slice(0, 7)}"
max_concurrent_workers: 1
max_proposals: 2
---
# Reproducible model search
## Research task
Exercise the fixed model evaluation and then inherit its implementation.
### Goal
Minimize held-out loss without changing evaluation conditions.
## Objectives and observations
### Primary objectives
- Minimize held-out loss (\`loss\`).
### Auxiliary observables
- Record \`note\` from the evaluator.
## Modification scope
Only modify \`model.py\` and \`evo-*/**\`.
## Evaluation
### Method
Full experiment command:
\`\`\`sh
python3 model.py --output-dir evo-<worker-id>/run-<n>/
\`\`\`
Working directory: .
### Outputs
Write metrics.json into the output directory using primary and auxiliary objects.
`;
    await git("switch", "-c", "evo-baseline-" + commit.slice(0, 7));
    await writeFile(join(repo, "research.md"), task);
    const specification = researchSpecDocument({ loss: "min" }, [
      "note",
      "sampling_warnings",
    ]);
    const warningsSchema = { type: "object", additionalProperties: true };
    specification.metrics_schema.properties.auxiliary = {
      type: "object",
      additionalProperties: false,
      properties: {
        note: { type: "string" },
        sampling_warnings: warningsSchema,
      },
      required: ["note", "sampling_warnings"],
    };
    specification.result_schema.properties.auxiliary = {
      type: "object",
      additionalProperties: false,
      properties: {
        note: { type: "array", items: { type: "string" } },
        sampling_warnings: { type: "array", items: warningsSchema },
      },
      required: ["note", "sampling_warnings"],
    };
    await writeFile(
      join(repo, "research_spec.json"),
      JSON.stringify(specification),
    );
    const baselineDir = join(repo, "evo-baseline-" + commit.slice(0, 7));
    const output = join(baselineDir, "run-1");
    await mkdir(output, { recursive: true });
    await exec("python3", ["model.py", "--output-dir", output], { cwd: repo });
    await writeFile(
      join(baselineDir, "result.json"),
      JSON.stringify({
        primary: { loss: 0.5 },
        auxiliary: { note: ["observed"], sampling_warnings: [{}] },
        selected_runs: [1],
      }),
    );
    await git("add", baselineDir, "research.md", "research_spec.json");
    await git("commit", "--quiet", "-m", "baseline results");
    const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
    let owner: ChildProcess | undefined;
    let hostErrors = "";
    const launchHost = async (...args: string[]) => {
      owner = spawn(
        process.execPath,
        [join(rootPath, "tests/fixtures/research-host.mjs"), ...args],
        { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      return new Promise<{ research_id: string }>((resolve, reject) => {
        let output = "",
          errors = "";
        const timer = setTimeout(
          () => reject(new Error("Host startup timeout: " + output + errors)),
          20000,
        );
        owner!.stderr!.on("data", (chunk) => {
          errors += chunk;
          hostErrors += chunk;
        });
        owner!.stdout!.on("data", (chunk) => {
          output += chunk;
          try {
            const value = JSON.parse(output);
            clearTimeout(timer);
            resolve(value);
          } catch {}
        });
        owner!.once("error", (error) => {
          clearTimeout(timer);
          reject(error);
        });
        owner!.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error("Host exited: " + code + errors));
        });
      });
    };
    let store: Store | undefined;
    let researchId = "";
    try {
      const launched = await launchHost("start");
      researchId = launched.research_id;
      store = new Store(join(agentDir, "evoresearch/state.sqlite"));
      const wait = async (
        predicate: () => boolean | Promise<boolean>,
        timeout = 45000,
      ) => {
        const deadline = Date.now() + timeout;
        while (!(await predicate())) {
          const s = store!.getResearch(researchId);
          if (s.last_error) throw new Error(s.last_error.message);
          const failed = store!
            .workers(researchId)
            .find((w) => ["failed", "interrupted"].includes(w.status));
          if (failed) throw new Error(JSON.stringify(failed));
          if (Date.now() > deadline)
            throw new Error(
              "Timeout: " +
                hostErrors +
                JSON.stringify(store!.snapshot(researchId)),
            );
          await sleep(100);
        }
      };
      if (closure === "abandoned") {
        await wait(() => store!.workers(researchId)[0]?.status === "abandoned");
        const worker = store.workers(researchId)[0]!;
        expect(worker.result).toBeNull();
        expect(store.evaluations(researchId)).toEqual([]);
        expect(worker.report?.content).toContain(
          "No formal experiment was run",
        );
        await wait(() =>
          store!
            .messages(researchId)
            .some(
              (m) =>
                m.kind === "worker_abandoned" && m.acknowledged_at !== null,
            ),
        );
        const session = await readFile(
          store.getResearch(researchId).researcher_session!.file_path,
          "utf8",
        );
        const reportRef = `${worker.final_commit}:${worker.branch}/report.md`;
        expect(session).toContain(reportRef);
        await wait(() => !existsSync(worker.worktree_path));
        expect((await git("show", reportRef)).stdout).toBe(
          worker.report!.content,
        );
        expect(session).not.toContain("The probe is unpromising");
        return;
      }
      await wait(() =>
        store!.evaluations(researchId).some((e) => e.status === "running"),
      );
      const running = store.evaluations(researchId)[0]!;
      const supervisor = store.getResearch(researchId);
      if (closure === "cancelled") {
        const token = store.issueToken(researchId, "admin");
        const submitted = await fetch(
          supervisor.supervisor_url + "/api/commands",
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + token,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              request_id: "cancel-worker-input",
              command: "message",
              text: "Reconsider this experiment using the new evidence.",
              mode: "queue",
            }),
          },
        );
        expect(submitted.ok).toBe(true);
        await wait(() => store!.workers(researchId)[0]?.status === "cancelled");
        expect(
          await inspectProcessGroup(
            running.pid!,
            running.process_start_identity!,
          ),
        ).toBe("exited");
        const worker = store.workers(researchId)[0]!;
        expect(worker.cancellation?.reason).toBe(
          "Sibling evidence refuted the premise",
        );
        expect(worker.result).toBeNull();
        expect(await readFile(worker.session!.file_path, "utf8")).toContain(
          "background_bash",
        );
        await wait(() =>
          store!
            .messages(researchId)
            .some(
              (m) =>
                m.kind === "worker_cancelled" && m.acknowledged_at !== null,
            ),
        );
        expect(await researchOwnerState(supervisor)).toBe("alive");
        return;
      }
      if (reuse) {
        const rounds = store.reviews(researchId);
        const firstWorker = rounds[0]!.worker_id;
        const pair = rounds.filter((r) => r.worker_id === firstWorker);
        expect(pair).toHaveLength(2);
        expect(pair[0]!.reviewer_id).toBe(pair[1]!.reviewer_id);
        expect(pair[0]!.review_id).not.toBe(pair[1]!.review_id);
        expect(pair[0]!.session!.session_id).toBe(pair[1]!.session!.session_id);
        expect(pair[0]!.session!.leaf_id).not.toBe(pair[1]!.session!.leaf_id);
        expect(pair.every((r) => r.decision === "approved")).toBe(true);
      }
      expect(store.reviews(researchId)[0]?.created_at).toBeLessThanOrEqual(
        running.created_at,
      );
      const runtimeToken = store.issueToken(researchId, "admin");
      const liveCounts = async () => {
        const res = await fetch(supervisor.supervisor_url + "/api/snapshot", {
          headers: { Authorization: "Bearer " + runtimeToken },
        });
        expect(res.ok).toBe(true);
        return (await res.json()).llm;
      };
      expect((await liveCounts()).active).toBe(0);
      if (interrupt) {
        const exited = new Promise<void>((resolve) =>
          owner!.once("exit", () => resolve()),
        );
        owner!.kill("SIGKILL");
        await exited;
        // Losing the frontend alone must not terminate the experiment. Kill
        // the actual Supervisor to exercise role IPC/guard interruption.
        expect(await researchOwnerState(supervisor)).toBe("alive");
        process.kill(supervisor.supervisor_pid!, "SIGKILL");
        const deadline = Date.now() + 5000;
        while ((await inspectProcessGroup(running.pid!)) !== "exited") {
          if (Date.now() > deadline)
            throw new Error("Guard did not terminate interrupted experiment");
          await sleep(25);
        }
        Object.assign(env, { EVORESEARCH_TEST_FORK_FROM: researchId });
        const fork = await launchHost("start");
        expect(fork.research_id).not.toBe(researchId);
        expect(store.getResearch(researchId)).toMatchObject({
          status: "stopped",
          supervisor_instance_id: supervisor.supervisor_instance_id,
        });
        expect(
          store.getResearch(fork.research_id).supervisor_instance_id,
        ).not.toBe(supervisor.supervisor_instance_id);
        expect(
          store.db
            .prepare("SELECT parent_research_id FROM researches WHERE id=?")
            .pluck()
            .get(fork.research_id),
        ).toBe(researchId);
        expect(store.evaluations(researchId)).toHaveLength(1);
        expect(store.workers(researchId)).toHaveLength(1);
        expect(store.workers(researchId)[0]).toMatchObject({
          status: "interrupted",
          result: null,
        });
        expect(store.workers(researchId)[0]!.session?.file_path).toBeTruthy();
        expect(
          store.db
            .prepare("SELECT name FROM sqlite_master WHERE name='leases'")
            .get(),
        ).toBeUndefined();
        return;
      }
      if (followPi) {
        const exited = new Promise<void>((resolve) =>
          owner!.once("exit", () => resolve()),
        );
        owner!.kill("SIGTERM");
        await exited;
        expect(await researchOwnerState(supervisor)).toBe("alive");
        const attached = await launchHost("attach", researchId);
        expect(attached.research_id).toBe(researchId);
        expect(store.getResearch(researchId).supervisor_instance_id).toBe(
          supervisor.supervisor_instance_id,
        );
        expect(store.getResearch(researchId).supervisor_pid).toBe(
          supervisor.supervisor_pid,
        );
      }
      if (followPi)
        await writeFile(
          join(repo, ".pi/settings.json"),
          JSON.stringify({
            extensions: [entry, provider],
            packages: [subagentsPackagePath],
            defaultProvider: "fixture",
            defaultModel: "switched",
            defaultThinkingLevel: "high",
          }),
        );
      const researcher = readRoleRuntime(store, researchId, "researcher")!;
      expect(researcher.pid).toBeGreaterThan(0);
      expect(researcher.pid).not.toBe(supervisor.supervisor_pid);
      const workerRuntime = readRoleRuntime(
        store,
        researchId,
        store.workers(researchId)[0]!.worker_id,
      )!;
      expect(workerRuntime.pid).toBeGreaterThan(0);
      expect(workerRuntime.pid).not.toBe(supervisor.supervisor_pid);
      expect(workerRuntime.pid).not.toBe(researcher.pid);
      expect(running.pid).not.toBe(supervisor.supervisor_pid);
      if (background) {
        const token = store.issueToken(researchId, "admin");
        const control = async (command: "pause" | "resume") => {
          const response = await fetch(
            supervisor.supervisor_url + "/api/commands",
            {
              method: "POST",
              headers: {
                Authorization: "Bearer " + token,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                command,
                request_id: "background-" + command,
              }),
            },
          );
          expect(response.ok).toBe(true);
        };
        const workerContext = async () => {
          const log = await readSessionLog(store!, researchId, {
            target: running.worker_id,
            view: "context",
            before: null,
          });
          return log.entries as SessionEntry[];
        };
        const assistantEntries = (entries: SessionEntry[]) =>
          entries
            .filter(
              (entry) =>
                entry.type === "message" && entry.message.role === "assistant",
            )
            .map((entry) => entry.id);
        await wait(async () =>
          JSON.stringify(await workerContext()).includes(
            "Waiting for background evaluation.",
          ),
        );
        await control("pause");
        const beforeCompletion = assistantEntries(await workerContext());
        await writeFile(releaseEvaluation, "");
        await wait(
          async () =>
            (await workerContext()).some(
              (entry) =>
                entry.type === "custom_message" &&
                entry.customType === "evoresearch-background-jobs",
            ),
          10000,
        );
        expect(store.getResearch(researchId).status).toBe("paused");
        expect(store.evaluations(researchId)[0]!.status).toBe("succeeded");
        expect((await liveCounts()).active).toBe(0);
        expect(assistantEntries(await workerContext())).toEqual(
          beforeCompletion,
        );
        await control("resume");
      }
      await wait(
        () =>
          store!.workers(researchId).filter((w) => w.status === "completed")
            .length === 2,
        70000,
      );
      const workers = store.workers(researchId);
      expect(store.getResearch(researchId).baseline.result.primary.loss).toBe(
        0.5,
      );
      expect(
        store.getResearch(researchId).baseline.result.auxiliary
          .sampling_warnings,
      ).toEqual([{}]);
      for (const evaluation of store.evaluations(researchId)) {
        expect(evaluation.metrics?.auxiliary.sampling_warnings).toEqual({
          repeated_samples: { count: 2, sample_ids: [4, 9] },
        });
      }
      expect(store.getResearch(researchId).worker_launches).toBe(2);
      for (const worker of workers) {
        const snapshot = worker.researcher_session_snapshot!;
        expect(snapshot).not.toBeNull();
        const { manager: launchSession } = readRecordedSession(
          snapshot,
          store.getResearch(researchId).directory,
        );
        assertClosedBranch(launchSession, snapshot.leaf_id!);
        const launchEntries = launchSession.getBranch(snapshot.leaf_id!);
        expect(JSON.stringify(launchEntries.at(-1))).toContain(
          '"role":"toolResult"',
        );
        expect(JSON.stringify(launchEntries)).toContain("launch_worker");
        expect(worker).not.toHaveProperty("source");
        expect(worker).not.toHaveProperty("completed_seq");
        expect(worker.report?.file_path).toBe(
          join(worker.experiment_path, "report.md"),
        );
        expect(worker.report?.content).toContain("loss = 0.5");
        expect(worker.result).toEqual({
          primary: { loss: 0.5 },
          auxiliary: {
            note: ["observed"],
            sampling_warnings: [
              { repeated_samples: { count: 2, sample_ids: [4, 9] } },
            ],
          },
          selected_runs: reuse ? [2] : [1],
        });
        expect(
          JSON.parse(
            await readFile(join(worker.experiment_path, "result.json"), "utf8"),
          ),
        ).toEqual(worker.result);
        const transcript = (await readFile(worker.session!.file_path, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
        const writes = transcript
          .flatMap((entry) =>
            entry.message?.role === "assistant"
              ? (entry.message.content ?? [])
              : [],
          )
          .filter(
            (block) =>
              block.type === "toolCall" &&
              block.name === "write" &&
              block.arguments?.path?.endsWith("/result.json"),
          );
        expect(writes).toEqual([]);
        expect(worker.branch).toBe("evo-" + worker.worker_id);
        const actual = await exec("git", [
          "-C",
          worker.worktree_path,
          "symbolic-ref",
          "--short",
          "HEAD",
        ]);
        expect(actual.stdout.trim()).toBe(worker.branch);
      }
      if (followPi) {
        expect(store.getResearch(researchId).config.pi_model_defaults).toEqual({
          model: "fixture/test",
          thinkingLevel: "low",
        });
        for (const w of workers) {
          const log = await readFile(w.session!.file_path, "utf8");
          expect(log).toContain('"modelId":"test"');
          expect(log).not.toContain('"modelId":"switched"');
        }
      }
      expect(workers[1]?.parent_worker_id).toBe(workers[0]?.worker_id);
      expect(store.evaluations(researchId)).toHaveLength(reuse ? 4 : 2);
      if (cache) {
        for (const worker of workers) {
          const rounds = store.reviews(researchId, worker.worker_id);
          expect(rounds).toHaveLength(2);
          expect(rounds[0]!.reviewer_id).not.toBe(rounds[1]!.reviewer_id);
          expect(rounds[0]!.session!.session_id).not.toBe(
            rounds[1]!.session!.session_id,
          );
          const histories = await Promise.all(
            rounds.map(async (round) =>
              (await readFile(round.session!.file_path, "utf8"))
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line)),
            ),
          );
          const inputs = histories.map(
            (entries) =>
              entries.find(
                (e) => e.type === "message" && e.message.role === "user",
              )?.message.content,
          );
          // Both rounds inspect the same commit/assignment but have independent sessions.
          expect(inputs[0]).toBeDefined();
          expect(inputs[1]).toEqual(inputs[0]);
          for (const entries of histories) {
            expect(
              entries.some(
                (e) =>
                  e.type === "custom" &&
                  e.customType === "evoresearch.reviewer_context",
              ),
            ).toBe(false);
            expect(
              entries.some(
                (e) => e.id === worker.researcher_session_snapshot!.leaf_id,
              ),
            ).toBe(false);
            expect(entries.filter((e) => e.type === "compaction")).toHaveLength(
              0,
            );
            expect(
              entries.filter(
                (e) =>
                  e.type === "custom_message" &&
                  e.customType === "evoresearch-task",
              ),
            ).toHaveLength(0);
            const users = entries.filter(
              (e) => e.type === "message" && e.message.role === "user",
            );
            expect(users).toHaveLength(1);
            const input = JSON.stringify(users[0]);
            expect(input).toContain("<researcher_context>");
            expect(input).toContain("<review_task>");
            expect(input).not.toContain("Earlier review feedback");
          }
          // A cache hit does not bill the first Reviewer's summary again.
          const ownUsage = histories.map((entries) =>
            entries
              .slice(
                entries.findIndex(
                  (e) =>
                    e.type === "custom" &&
                    e.customType === "evoresearch.usage_scope" &&
                    e.data.session_id === entries[0].id,
                ),
              )
              .filter(
                (e) => e.type === "usage" && e.kind === "research_summary",
              ),
          );
          expect(ownUsage[0]).toHaveLength(1);
          expect(ownUsage[1]).toHaveLength(0);
        }
      }
      if (reuse) {
        for (const worker of workers) {
          const rounds = store.reviews(researchId, worker.worker_id);
          expect(rounds).toHaveLength(3);
          expect(new Set(rounds.map((round) => round.reviewer_id)).size).toBe(
            1,
          );
          expect(rounds[2]!.reviewed_commit).toBeTruthy();
          expect(rounds[2]!.decision).toBe("approved");
          expect(
            (await stat(join(worker.experiment_path, "run-1/execution.log")))
              .size,
          ).toBeGreaterThan(32 * 1024 * 1024);
          const reviewHistory = await readFile(
            rounds[2]!.session!.file_path,
            "utf8",
          );
          const tasks = reviewHistory
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
            .filter((e) => e.type === "message" && e.message.role === "user")
            .map((e) => JSON.stringify(e.message.content))
            .filter((text) => text.includes("<review_task>"));
          expect(tasks).toHaveLength(rounds.length);
          for (const [index, round] of rounds.entries()) {
            expect(tasks[index]).toContain(
              `Commit to review: ${round.reviewed_commit}`,
            );
            expect(tasks[index]).toContain(
              index === 0 ? "<assignment>" : "Assignment: ",
            );
          }
          expect(reviewHistory).not.toContain("Committed implementation diff:");
          expect(reviewHistory.length).toBeLessThan(1024 * 1024);
        }
      }
      if (background) {
        for (const worker of workers) {
          const log = await readFile(worker.session!.file_path, "utf8");
          expect(log).toContain("Waiting for background evaluation.");
          expect(log).toContain("evoresearch-background-jobs");
          expect(log).toContain("succeeded");
        }
        for (const review of store.reviews(researchId))
          expect(review.feedback).toContain("Background inspection finished");
      }
      // Exhausting proposals closes admission, without pausing accepted work
      // or requiring resume to deliver the final Worker outcome.
      await wait(
        () =>
          store!.getResearch(researchId).researcher_status === "idle" &&
          store!
            .messages(researchId)
            .some(
              (message) =>
                message.kind === "result" &&
                message.worker_id === workers[1]!.worker_id &&
                message.acknowledged_at !== null,
            ),
      );
      expect(store.getResearch(researchId)).toMatchObject({
        status: "running",
        pause_reason: null,
        researcher_status: "idle",
        last_error: null,
      });
      expect(store.getResearch(researchId).researcher_refresh_count).toBe(
        supervisor.researcher_refresh_count + (refresh ? 1 : 0),
      );
      if (refresh) {
        const current = store.getResearch(researchId).researcher_session!;
        const beforeRefresh = workers[0]!.researcher_session_snapshot!;
        expect(current.file_path).toBe(beforeRefresh.file_path);
        expect(current.session_id).toBe(beforeRefresh.session_id);
        const history = await readSessionLog(store, researchId, {
          target: "researcher",
          view: "history",
          before: null,
        });
        const context = await readSessionLog(store, researchId, {
          target: "researcher",
          view: "context",
          before: null,
        });
        expect(
          history.entries.some(
            (entry) => (entry as { id: string }).id === beforeRefresh.leaf_id,
          ),
        ).toBe(true);
        expect(
          context.entries.some(
            (entry) => (entry as { id: string }).id === beforeRefresh.leaf_id,
          ),
        ).toBe(false);
        const manager = openRecordedSession(
          current,
          repo,
          join(root, "inspection"),
        );
        const recorded = manager.getEntries();
        const refreshIndex = recorded.findIndex(
          (entry) => entry.type === "compaction",
        );
        expect(refreshIndex).toBeGreaterThanOrEqual(0);
        const compaction = recorded[refreshIndex];
        expect(
          compaction?.type === "compaction" && compaction.details,
        ).toMatchObject({ purpose: "refresh" });
        expect(
          compaction?.type === "compaction" && compaction.summary,
        ).not.toContain("researcher_handoff.md");
        expect(
          compaction?.type === "compaction" && compaction.summary,
        ).not.toContain("# Saved handoff only in file");
        const continuation = recorded
          .slice(refreshIndex + 1)
          .find(
            (entry) =>
              entry.type === "message" && entry.message.role === "user",
          );
        expect(JSON.stringify(continuation)).toContain("researcher_handoff.md");
        expect(JSON.stringify(continuation)).not.toContain(
          "# Saved handoff only in file",
        );
        expect(
          store
            .messages(researchId)
            .some((message) => message.kind === "handoff"),
        ).toBe(false);
        expect(
          await readFile(
            join(
              store.getResearch(researchId).directory,
              "researcher_handoff.md",
            ),
            "utf8",
          ),
        ).toBe("# Saved handoff only in file\n");
      }
      expect(
        await readFile(
          join(
            workers[1]!.worktree_path,
            "evo-" + workers[0]!.worker_id,
            "report.md",
          ),
          "utf8",
        ),
      ).toContain("loss = 0.5");
      const childRecords = (
        await readFile(workers[1]!.session!.file_path, "utf8")
      )
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(childRecords[0].parentSession).toBeUndefined();
      const dialogue = childRecords.filter(
        (entry) =>
          entry.type === "compaction" ||
          entry.type === "message" ||
          entry.type === "custom_message",
      );
      expect(dialogue[0]).toMatchObject({
        type: "compaction",
        details: { purpose: "initial-inheritance" },
      });
      const parentIds = new Set(
        (await readFile(workers[0]!.session!.file_path, "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line).id),
      );
      expect(childRecords.every((entry) => !parentIds.has(entry.id))).toBe(
        true,
      );
      const token = store.issueToken(researchId, "admin");
      const status = await fetch(
        store.getResearch(researchId).supervisor_url + "/api/snapshot",
        { headers: { Authorization: "Bearer " + token } },
      );
      expect(status.ok).toBe(true);
      expect(await status.text()).not.toContain("runner_token");
      if (followPi) {
        const input = "Human follow-up after attaching from a new Pi.";
        const submitted = await fetch(
          store.getResearch(researchId).supervisor_url + "/api/commands",
          {
            method: "POST",
            headers: {
              Authorization: "Bearer " + token,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              request_id: "new-frontend-input",
              command: "message",
              text: input,
              mode: "queue",
            }),
          },
        );
        expect(submitted.ok).toBe(true);
        const delivered = Date.now() + 10_000;
        while (
          !(
            await readFile(
              store.getResearch(researchId).researcher_session!.file_path,
              "utf8",
            )
          ).includes(input)
        ) {
          if (Date.now() >= delivered)
            throw new Error(
              "Reattached input was not delivered: " +
                JSON.stringify({
                  research: store.getResearch(researchId),
                  messages: store.messages(researchId),
                  sessionTail: (
                    await readFile(
                      store.getResearch(researchId).researcher_session!
                        .file_path,
                      "utf8",
                    )
                  ).slice(-8000),
                }),
            );
          await sleep(50);
        }
      }
    } finally {
      // Startup can fail after spawning a detached Supervisor but before the
      // fixture announces its ID. Still clean this fixture's recorded process.
      const dbPath = join(agentDir, "evoresearch/state.sqlite");
      if (!store && existsSync(dbPath)) store = new Store(dbPath);
      for (const s of store?.researches() ?? []) {
        if (
          s.supervisor_pid &&
          (await processIdentity(s.supervisor_pid)) ===
            s.supervisor_start_identity
        ) {
          try {
            process.kill(s.supervisor_pid, "SIGTERM");
          } catch {}
        }
        const deadline = Date.now() + 10_000;
        while (
          (await researchOwnerState(s)) !== "stopped" &&
          Date.now() < deadline
        )
          await sleep(50);
        if (
          (await researchOwnerState(s)) !== "stopped" &&
          s.supervisor_pid &&
          (await processIdentity(s.supervisor_pid)) ===
            s.supervisor_start_identity
        ) {
          try {
            process.kill(s.supervisor_pid, "SIGKILL");
          } catch {}
          await sleep(500);
        }
      }
      store?.close();
      if (owner && owner.exitCode === null && owner.signalCode === null) {
        owner.kill("SIGTERM");
        await Promise.race([
          new Promise<void>((resolve) => owner!.once("exit", () => resolve())),
          sleep(6000),
        ]);
        if (owner.exitCode === null && owner.signalCode === null)
          owner.kill("SIGKILL");
      }
      await rm(root, { recursive: true, force: true });
    }
  },
  120000,
);
