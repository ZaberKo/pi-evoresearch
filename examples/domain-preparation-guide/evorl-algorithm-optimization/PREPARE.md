# Optimize RL algorithms built on EvoRL

Prepare a project that builds reinforcement-learning algorithms on the installed [EvoRL](https://github.com/EMI-Group/evorl) package, so research can find one algorithm, with one shared hyperparameter configuration, that performs well across several RL tasks and generalizes to tasks it was not searched on. Candidates change the project's algorithm and its hyperparameters; environments and rewards stay fixed. Read the actual workflows, configs and launcher from the project; names here are illustrations. The user tests final candidates on held-out tasks outside EvoResearch; preparation does not set them up.

## Supporting files

- [`AGENTS.template.md`](AGENTS.template.md): Python, JAX and EvoRL coding rules for candidate code. Copy it to the project's root `AGENTS.md` if none exists; otherwise merge its sections without removing the project's own instructions. Reference the resulting `AGENTS.md` from `research.md`.

## Prepare the project for evaluation

### Configuration

An EvoRL project composes each run with Hydra, following EvoRL's config layout: an `agent` group of algorithm configs, each selecting the workflow that implements the algorithm, and an `env` group of task configs. `agent=<path>` and `env=<path>` select them; further `key=value` arguments override single fields, for example `seed=1`, `total_timesteps=2_000_000` or `'agent_network.actor_hidden_layer_sizes=[512,512]'`. An algorithm config can inherit another through Hydra `defaults`.

Settle with the user the baseline algorithm config and the search tasks: env configs the baseline can train on, chosen for the diversity the goal needs. If tasks mix discrete and continuous action spaces, the algorithm must handle both; check the baseline does (EvoRL's PPO and SAC accept both, TD3 only continuous). GPU-native packages (Brax, MuJoCo Playground, gymnax, Jumanji) keep the whole run on the device; EnvPool and Gymnasium step on the host.

Create one editable algorithm config for research, for example `agent/evoresearch.yaml`, starting from the baseline's. Candidates express their algorithm and hyperparameters through this file and the workflow code it selects; it is used unchanged for every task.

### Evaluation entry

The project's launcher trains one algorithm on one task: it composes the Hydra config, sets `config.output_dir` to Hydra's output directory, builds the workflow, trains it, and leaves its results only in recorder logs, with no `metrics.json`. Add one fixed Hydra script beside it, for example `evoresearch_train.py`, that uses the same Hydra configs:

- Each Hydra job follows the launcher's steps for one task. It sets `config.output_dir = HydraConfig.get().runtime.output_dir` before building the workflow, so EvoRL's recorders and checkpoints write into the job's directory. After training, it takes the score from the training records (see Scoring rules), saves it with environment steps, wall time and the final agent state in that directory, and prints one line with the task, seed, score and wall time.
- A Hydra callback in the same script, registered under `hydra.callbacks`, writes the metrics: it reads each job's task and seed from its `.hydra/config.yaml` and its scores, aggregates them into the per-task objectives and auxiliary observations, and writes `metrics.json` with `primary` and `auxiliary` at the root of the run directory. With `-m` it runs at `on_multirun_end` over `hydra.sweep.dir`; without `-m`, at `on_run_end` over `hydra.run.dir`, and only when `job_return` shows the job completed, because Hydra calls `on_run_end` after a failed job too.

A formal run is one Hydra multirun over the search tasks, with `hydra.sweep.dir` set to the run directory. By default Hydra runs the jobs in sequence; it gives each a subdirectory, which becomes its `output_dir`. If any job raises, the multirun exits with an error and no `metrics.json` is written.

```text
evo-<worker-id>/run-<n>/        hydra.sweep.dir
├── multirun.yaml
├── metrics.json
└── <job>/                      one task and seed; config.output_dir
    ├── .hydra/                 the job's composed config and overrides
    ├── <experiment>.log        training log: sampled_timesteps, returns, losses, diagnostics
    ├── scores.json             final evaluation return, environment steps, wall time
    └── agent_state/            final policy, reloadable for analysis
```

A Worker exposes one GPU, checks its candidate with a short single-task run, then runs the formal command unchanged:

```sh
# interface check
CUDA_VISIBLE_DEVICES=0 python evoresearch_train.py agent=evoresearch env=brax/ant \
    total_timesteps=200000 hydra.run.dir=/tmp/evo-check
# formal run (several tasks and seeds)
CUDA_VISIBLE_DEVICES=0 python evoresearch_train.py -m agent=evoresearch \
    env=brax/ant,brax/hopper seed=1,2,3 hydra.sweep.dir=evo-<worker-id>/run-<n>
```

To run jobs in parallel within one GPU, use Hydra's joblib launcher in the formal command:

```sh
CUDA_VISIBLE_DEVICES=0 XLA_PYTHON_CLIENT_MEM_FRACTION=0.2 python evoresearch_train.py -m \
    hydra/launcher=joblib "hydra.launcher.n_jobs=4" \
    agent=evoresearch env=brax/ant,brax/hopper \
    hydra.sweep.dir=evo-<worker-id>/run-<n>
```

Parallel jobs share the exposed GPU, so limit each job's memory with `XLA_PYTHON_CLIENT_MEM_FRACTION` (below `1/n_jobs`) or `XLA_PYTHON_CLIENT_PREALLOCATE=false`. Keep `n_jobs` the same in every formal run; wall times are comparable only under the same parallelism.

### Scoring rules

- **Score:** the workflow's last evaluation return, recorded at the end of training. `evoresearch_train.py` takes it from the training records rather than evaluating again. Do not use the best point of the evaluation curve; its maximum is biased upward by noise. A population-based workflow evaluates the member it would return, chosen from its own training.
- **Evaluation unchanged:** candidates keep the workflow's evaluation as EvoRL builds it, with its `Evaluator` on the task's environment and the configured `eval_episodes`, a multiple of `num_eval_envs` so EvoRL does not round it up.
- **Same task in training:** check after building that the workflow trains on the task's env config. The algorithm may choose the number of parallel environments, autoreset mode and learning-side wrappers.
- **Divergence:** a seed whose training diverges (non-finite losses, actions or returns) is a result of the algorithm, not an evaluation failure. Agree with the user how it is scored, for example as the baseline's initial-policy return, and record it as diverged rather than dropping it. Infrastructure errors still fail the run.

### Verification

- Check that the score in `scores.json` equals the last evaluation return in the training log.
- Switch the research config to a new workflow copied from the baseline; it must run through the interface check without editing `evoresearch_train.py`.
- Run one task and seed twice and record the difference in the task. It shows the run-to-run variation, including non-reproducible XLA reductions on GPU, against which candidate differences are judged.

## Define objectives and observations

### Primary objectives

One objective per search task (`max`): its final evaluation return, averaged over the training seeds, with a key naming the task such as `return_ant`. Research aims to raise performance on all these tasks together, so ranking is the Pareto front over tasks. With many tasks, most candidates become non-dominated, so an aggregate normalized return helps orientation.

### Auxiliary observations

Choose with the user observations that help interpret the per-task objectives: how candidates compare across tasks, how consistent they are across seeds, and what their gains cost. For example:

- **Aggregate normalized return (`max`):** the mean of the normalized returns over all \(K\) search tasks,

  \[
  \frac{1}{K}\sum_{k=1}^{K}\frac{R_k - R_k^{\text{init}}}{R_k^{\text{ref}} - R_k^{\text{init}}},
  \]

  where, for task \(k\), \(R_k\) is the candidate's return, \(R_k^{\text{init}}\) the baseline's return right after initialization, before training, and \(R_k^{\text{ref}}\) a fixed reference such as the baseline's trained return. Normalization puts tasks with different return scales on a common scale, 0 at the untrained policy and 1 at the reference. Commit these constants in `evoresearch_train.py` rather than recomputing them from candidates.
- **Seed scores per task:** a list with one score per training seed, showing spread and divergence.
- **Environment steps and wall time per task (`min`):** the workflow's `sampled_timesteps` and the time including compilation. Because the budget is not fixed, they show what a gain cost.

## Define the modification scope

**Permitted changes:**

- Algorithm: the project's workflows, agents, losses, networks, exploration, replay buffers, optimizers, normalization and population or evolutionary components, including new modules, subclasses or adapted copies of EvoRL components, and changes of paradigm (on-policy, off-policy, evolution-guided, population-based). Reward transformations used only for learning updates, such as scaling or normalization, belong to the algorithm.
- Hyperparameters: one shared configuration for all tasks, including `total_timesteps`, `num_envs` and other values that set the compute used. Values that differ by task are allowed only as rules computed from general environment properties (observation and action spaces, action type, episode length). No lookup or branching on task identity, such as the environment name, and no per-task configs.

**Fixed:**

- The tasks' env configs, including episode length, environment arguments and reward keys, and the reward and termination definitions they produce.
- `evoresearch_train.py` with its score extraction, normalization constants and metric writing; the formal command with its task list; and `eval_episodes`.
- The installed EvoRL and environment packages, including EvoRL's environment adapters, wrappers, `Evaluator` and rollout functions. They are dependencies, not edited or monkey-patched; a candidate needing different behavior implements it in the project's own modules.

## Guide proposal development

The following captures this domain's approach to proposal development. Carry it into the task's `Proposal strategy`, adapting to the project. The specific analysis methods and candidate ideas are the Researcher's.

**Analysis and probing:**

- Start from the baseline's per-task learning curves and per-seed spread: which tasks fail to learn, plateau, collapse late or vary strongly across seeds. Relate these to task properties such as action type and dimension, reward scale, episode length and reward sparsity, not to task names.
- Training diagnostics, such as policy entropy, KL or clip fraction, value or Q loss and overestimation, gradient norms, observation and reward statistics, and replay or population diversity, serve both discovery and verification. Use them to form hypotheses and to check whether a past hypothesis held.
- Read the relevant papers and reference implementations, and check that a mechanism applies to this task mix before proposing it.

**Learning from results:**

- When a Worker's result arrives, compare it task by task, not only in aggregate. Check whether it helped where the hypothesis predicted and what it cost elsewhere, and look for the diagnostic signature the mechanism predicts.
  - If the predicted signature is visible, the hypothesis is supported.
  - If the outcome has another explanation, such as more environment steps or a larger network, write down the real explanation and propose from it rather than from the original hypothesis.

**Guarding against Goodhart's Law:**

- The goal is an algorithm that generalizes beyond the search tasks, which only sample that goal; held-out tasks are invisible during research. A gain on one or two search tasks offset by losses elsewhere may not transfer, and a hyperparameter rule fitted so finely that it tells the search tasks apart works like per-task tuning.
- Returns vary strongly between training seeds of the same algorithm, so differences between candidates on a task can lie within that spread.
- Using more environment steps, compute or model capacity is a legitimate way to improve here, because the domain fixes no budget. What matters is whether the improvement is real and holds across tasks.

**Proposal discipline:**

- A proposal contains: which completed algorithm it starts from; the single change to make; the hypothesis (why it should improve performance across tasks, and on which tasks it should matter most); what could make the hypothesis fail; and which result would confirm or refute it. Combine several changes only when they depend on each other.
- Prefer reasoning about mechanisms to sweeps; but when theory does not predict which direction to move a parameter, proposing controlled experiments in both directions builds understanding that reasoning alone cannot supply.
- Explore broadly at first with a few proposals in different well-founded directions. Once results arrive, invest in directions supported by consistent gains across tasks or a confirmed mechanism, and drop those the evidence contradicts.

The checks above need project knowledge: state in the task where a run leaves per-task and per-seed logs and diagnostics, and how to load the final agent state for analysis.

## Devices and environment

The project's environment already has JAX and EvoRL installed. Record in the task how a fresh worktree activates it.

One formal run per GPU. Before a run, check `nvidia-smi --query-gpu=index,memory.used,utilization.gpu --format=csv` and expose one idle GPU with `CUDA_VISIBLE_DEVICES`, so workflows run on a single device. EvoRL's multi-device mode divides environment and batch counts across devices, which changes what is compared. Record the inventory in the task, and that the Researcher assigns devices when Workers could pick the same one; visibility alone does not reserve a GPU.

JAX preallocates most of a GPU's memory at startup, so a second experiment on the same GPU fails or contends. If the user wants Workers to share a GPU, set `XLA_PYTHON_CLIENT_PREALLOCATE=false` or a `XLA_PYTHON_CLIENT_MEM_FRACTION` in the evaluation command and accept that wall times are then not comparable. MJX-based environments (Brax, MuJoCo Playground) take long to compile, and compilation is part of wall time. Compare wall times only within one GPU class without co-tenants.

Read the CPU core count with `nproc` and divide it among concurrent experiments. Host-stepped environments (EnvPool, Gymnasium) need these cores; set `OMP_NUM_THREADS`, `MKL_NUM_THREADS` and `OPENBLAS_NUM_THREADS` in the evaluation command when those libraries are used. Document the device inventory, assignment policy, environment setup, computed limits and the full evaluation command with its environment variables in the task.
