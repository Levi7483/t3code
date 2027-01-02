// Both branches used 183 onward. A truncated history must not replay a migration or silently
// claim an existing table. Check each side's durable markers before trusting either prefix.
const columns = (table: string, names: string) =>
  names
    .trim()
    .split(/\s+/)
    .map((name) => table + "." + name);

const table = (name: string, fields: string) => [name, ...columns(name, fields)];

const upstream = [
  [182, "workflow_steps.message_id"],
  [
    183,
    "orchestration_v2_effect_outbox.deleted_thread_cleanup",
    "orchestration_v2_effect_outbox_claim_live_idx",
  ],
  [184, "orchestration_v2_projection_messages_latest_authored_idx"],
  [185, "partial-command-index"],
  [186, "orchestration_v2_projection_messages_resuming_idx"],
  [187, "orchestration_v2_projection_subagents_running_native_idx"],
  [189, "session-provider-index", "provider-thread-index"],
  [
    190,
    ...table(
      "launch_notices",
      "notice_key caller_thread_id environment_id thread_id project_id run_id link expires_at",
    ),
  ],
  [191, "orchestration_v2_projection_subagents_id_thread_idx"],
  [192, "run-execution-order"],
] as const;

const fork = [
  [
    183,
    ...table(
      "initiatives",
      `coordinator_thread_id goal instructions paused_at archive_started_at created_at updated_at`,
    ),
    ...table("initiative_workers", `thread_id coordinator_thread_id context created_at`),
    "initiative_workers_coordinator_idx",
  ],
  [
    184,
    ...table(
      "initiative_tasks",
      `coordinator_thread_id task_id position title description worker_thread_id issue_json
      resolution resolved_at created_at updated_at`,
    ),
  ],
  [
    185,
    ...table(
      "initiative_linear",
      `coordinator_thread_id agent_writes link_id project_id project_name project_url account_id
      repo_key last_read_at failed_at retry_at failure_kind project_gone_at not_added created_at
      updated_at`,
    ),
    ...table(
      "initiative_linear_issues",
      `coordinator_thread_id issue_id issue_json presence outcome task_id linear_title
      linear_description follows_title follows_description reopened_at`,
    ),
  ],
  [186, ...table("initiative_last_seen", `coordinator_thread_id seen_at tasks_json`)],
  [
    187,
    ...table(
      "initiative_task_plans",
      `coordinator_thread_id task_id waits_for_json expected_files_json model_selection_json
      proposed_at approved_at approved_fingerprint decision sent_back_at sent_back_note
      start_attempt start_command_id problem retry_at created_at updated_at`,
    ),
    ...table(
      "initiative_queues",
      `coordinator_thread_id worker_limit stopped_reason stopped_at created_at updated_at`,
    ),
  ],
  [
    188,
    ...table(
      "initiative_linear_suggestions",
      `suggestion_id coordinator_thread_id project_id project_name target_kind target_id
      target_key target_title target_url body health edited revision state request_keys post_id
      poster_id post_url problem retry_at suggested_at closed_at updated_at`,
    ),
    "idx_initiative_linear_suggestions_waiting",
    "idx_initiative_linear_suggestions_initiative",
  ],
  [
    189,
    ...table(
      "initiative_worker_starts",
      `worker_thread_id coordinator_thread_id commits_left_out first_turn first_turn_at
      created_at`,
    ),
    "initiative_worker_starts_coordinator_idx",
    ...columns("initiative_queues", `stops_seen stop_notice`),
  ],
  [
    190,
    ...table(
      "initiative_runs",
      `run_id coordinator_thread_id goal state round revision started_at active_since
      questions_until ends_at ended_at end_reason end_detail default_branch start_commit
      checked_commit idle_asked_at review_thread_id review_state review_tries review_covers
      created_at updated_at`,
    ),
    ...table(
      "initiative_run_decisions",
      `run_id decision_id coordinator_thread_id round kind important source thread_id
      worker_thread_id task_ids_json header question options_json choice reason evidence
      confidence undoable request_id asked_run_id plain_text question_state pr_key answer
      answer_text answered_at changed_to rework_state created_at updated_at`,
    ),
    ...table(
      "initiative_run_pull_requests",
      `run_id host repository number coordinator_thread_id project_id url head_branch base_branch
      head_sha below_number below_numbers_json thread_id task_id worker_ids_json task_ids_json
      state not_draft user_readied user_merged released_at ready_at ready_error seen_state
      seen_draft seen_at created_at updated_at`,
    ),
    "idx_initiative_runs_open",
    "idx_initiative_run_decisions_initiative",
    "idx_initiative_run_decisions_request",
    "idx_initiative_run_pull_requests_held",
    ...columns("initiatives", `goal_check goal_check_model_json`),
    ...columns(
      "initiative_task_plans",
      `approved_by_run goal_fit goal_reason goal_fingerprint check_state check_note check_tries
      check_retry_at check_context user_decides rework_decision_id rework_pr_json rework_round
      base_branch base_commit base_pr_json`,
    ),
  ],
  [191, ...columns("initiative_run_decisions", `pick_json`)],
  [
    192,
    ...columns("initiative_run_pull_requests", `earlier_heads_json`),
    ...columns("initiative_runs", `checked_local_commit checked_out_commit`),
  ],
  [
    193,
    ...table("initiative_work_marks", `run_id kind coordinator_thread_id created_at`),
    ...table(
      "initiative_turn_sources",
      `provider_turn_id coordinator_thread_id run_id model_selection`,
    ),
    "idx_initiative_work_marks_initiative",
    "idx_initiative_turn_sources_initiative",
  ],
  [194, ...table("initiative_run_board_tasks", `run_id task_id title description`)],
  [195, ...columns("initiative_runs", `supervised`)],
  [196, ...columns("initiative_runs", `finish_json`)],
  [
    197,
    ...table(
      "initiative_merge_instructions",
      `thread message number project origin digest target base head opened dependencies model
      checked state reason updated`,
    ),
    "initiative_merge_claim",
  ],
  [198, ...columns("initiative_task_plans", `wait_details_json`)],
  [
    199,
    ...table(
      "initiative_queue_actions",
      `seq coordinator_thread_id request_id request_json actor action worker_limit hold_until
      stopped_at reason refusal result created_at`,
    ),
    "idx_initiative_queue_actions_request",
  ],
  [200, ...columns("initiative_task_plans", "on_hold_at")],
] as const;

// Only migration constants enter this SQL. Read columns from the same set of tables
// that the two histories require, including tables added by later syncs.
const columnTables = new Set(["effect_sql_migrations", "fork_sql_migrations"]);
const objects = new Set(["orchestration_events"]);
for (const [, ...markers] of [...upstream, ...fork]) {
  for (const marker of markers) {
    const dot = marker.indexOf(".");
    if (dot !== -1) columnTables.add(marker.slice(0, dot));
    // Replaced indexes have synthetic markers, checked against their definitions below.
    else if (/^\w+$/.test(marker)) objects.add(marker);
  }
}
const names = (values: Iterable<string>) =>
  Array.from(new Set(values), (name) => `'${name}'`).join(",");

export const migrationSchemaQuery = `
  SELECT name FROM sqlite_schema WHERE type IN ('table','index')
    AND name IN (${names([...columnTables, ...objects])})
  UNION ALL SELECT s.name || '.' || c.name FROM sqlite_schema s, pragma_table_info(s.name) c
    WHERE s.type = 'table' AND s.name IN (${names(columnTables)})
  UNION ALL SELECT CASE name
    WHEN 'idx_orch_events_command_id' THEN 'partial-command-index'
    WHEN 'orchestration_v2_projection_provider_threads_session_idx' THEN 'session-provider-index'
    WHEN 'orchestration_v2_projection_subagents_provider_thread_idx' THEN 'provider-thread-index'
    WHEN 'orchestration_v2_projection_runs_thread_instance_idx' THEN 'run-execution-order'
  END FROM sqlite_schema WHERE type = 'index' AND (
    (name='idx_orch_events_command_id' AND sql LIKE '%WHERE command_id IS NOT NULL%') OR
    (name='orchestration_v2_projection_provider_threads_session_idx' AND sql LIKE '%provider_session_id,%') OR
    (name='orchestration_v2_projection_subagents_provider_thread_idx' AND sql LIKE '%provider_thread_id,%') OR
    (name='orchestration_v2_projection_runs_thread_instance_idx' AND sql LIKE '%completed_at%')
  )`;

export function inconsistentSchema(
  schema: ReadonlySet<string>,
  latest: number,
  forkLatest: number,
) {
  if (schema.has("fork_sql_migrations") && !schema.has("fork_sql_migrations.created_at"))
    return "fork_sql_migrations.created_at";
  if (latest >= 182 && !schema.has("effect_sql_migrations.created_at"))
    return "effect_sql_migrations.created_at";
  if (latest === 0 && schema.has("orchestration_events")) return "orchestration_events";
  if (latest < 55 && schema.has("orchestration_v2_effect_outbox"))
    return "orchestration_v2_effect_outbox";
  for (const [markers, head] of [
    [upstream, latest],
    [fork, forkLatest],
  ] as const) {
    for (const [id, ...names] of markers) {
      const applied = head >= id;
      const mismatch = names.find((name) => schema.has(name) !== applied);
      if (mismatch) return mismatch;
    }
  }
  return undefined;
}
