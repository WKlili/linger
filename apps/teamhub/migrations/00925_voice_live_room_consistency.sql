-- +goose Up
-- Durable turn ownership fencing, pending reply reconciliation, interruption
-- metadata, tool-call indexing, and per-report handoff state snapshots for
-- Voice Live conversations that stay inside a Room.
ALTER TABLE public.voice_live_turns
    ADD COLUMN ownership text NOT NULL DEFAULT 'live',
    ADD CONSTRAINT voice_live_turns_ownership_check CHECK (ownership IN ('live', 'room_fallback'));

CREATE INDEX voice_live_tool_calls_session_turn_idx
    ON public.voice_live_tool_calls (voice_session_id, turn_id, created_at, call_id);

ALTER TABLE public.voice_live_replies
    ADD COLUMN spoken_update jsonb,
    ADD COLUMN interrupted boolean NOT NULL DEFAULT false,
    ADD COLUMN played_ms integer,
    ADD CONSTRAINT voice_live_replies_played_ms_check CHECK (played_ms IS NULL OR played_ms >= 0);

CREATE INDEX voice_live_replies_session_turn_idx
    ON public.voice_live_replies (voice_session_id, turn_id, created_at);

CREATE TABLE public.voice_live_pending_replies (
    voice_session_id text NOT NULL REFERENCES public.voice_sessions(id) ON DELETE CASCADE,
    event_id text NOT NULL,
    turn_id text NOT NULL,
    text text NOT NULL,
    spoken_update jsonb,
    interrupted boolean NOT NULL DEFAULT false,
    played_ms integer,
    created_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (voice_session_id, event_id),
    CONSTRAINT voice_live_pending_replies_played_ms_check CHECK (played_ms IS NULL OR played_ms >= 0)
);

CREATE INDEX voice_live_pending_replies_session_turn_idx
    ON public.voice_live_pending_replies (voice_session_id, turn_id, created_at, event_id);

ALTER TABLE public.room_handoff_reports
    ADD COLUMN handoff_state text,
    ADD CONSTRAINT room_handoff_reports_handoff_state_check
        CHECK (handoff_state IS NULL OR handoff_state IN ('working', 'waiting_for_user', 'completed'));

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.voice_live_transition() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE item record;
BEGIN
 IF NEW.purpose <> 'chat_live' THEN RETURN NEW; END IF;
 IF TG_OP='INSERT' THEN
  -- Interrupt the foreground Meta only (in the call's Room and any associated
  -- Task home Rooms whose Meta context this Live session immediately owns).
  -- Delegated AlterEgos keep their identity, workspace and accepted work.
  UPDATE agent_local_runs run SET cancellation_requested=true,updated_at=clock_timestamp()
  FROM agent_execution_contexts context WHERE context.context_key=run.context_key
   AND context.tenant_id=NEW.tenant_id
   AND context.context_kind='meta' AND context.agent_actor_id=NEW.live_agent_actor_id
   AND (context.room_id=NEW.room_id OR context.room_id IN (
    SELECT task.home_room_id FROM voice_live_tasks task
    WHERE task.room_id=NEW.room_id AND task.owner_actor_id=NEW.created_by_actor_id))
   AND run.status='running';
 ELSIF OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('closing','closed') THEN
  FOR item IN SELECT context.context_key FROM agent_execution_contexts context
   WHERE context.tenant_id=NEW.tenant_id AND context.agent_actor_id=NEW.live_agent_actor_id
    AND context.context_kind='meta'
    AND (context.room_id=NEW.room_id OR context.room_id IN (
     SELECT task.home_room_id FROM voice_live_tasks task
     WHERE task.room_id=NEW.room_id AND task.owner_actor_id=NEW.created_by_actor_id))
    AND EXISTS (SELECT 1 FROM agent_local_runs run WHERE run.context_key=context.context_key AND run.status='queued')
  LOOP
   PERFORM publish_teamhub_realtime_wake('agent-inbox:all','run.queued',item.context_key,0,0);
  END LOOP;
 END IF;
 RETURN NEW;
END $$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.voice_live_transition() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE item record;
BEGIN
 IF NEW.purpose <> 'chat_live' THEN RETURN NEW; END IF;
 IF TG_OP='INSERT' THEN
  UPDATE agent_local_runs run SET cancellation_requested=true,updated_at=clock_timestamp()
  FROM agent_execution_contexts context WHERE context.context_key=run.context_key
   AND context.context_kind='meta' AND context.agent_actor_id=NEW.live_agent_actor_id
   AND context.room_id=NEW.room_id AND run.status='running';
 ELSIF OLD.status IS DISTINCT FROM NEW.status AND NEW.status IN ('closing','closed') THEN
  FOR item IN SELECT context.context_key FROM agent_execution_contexts context
   WHERE context.tenant_id=NEW.tenant_id AND context.agent_actor_id=NEW.live_agent_actor_id
    AND context.context_kind='meta'
    AND (context.room_id=NEW.room_id OR context.room_id IN (
     SELECT task.home_room_id FROM voice_live_tasks task
     WHERE task.room_id=NEW.room_id AND task.owner_actor_id=NEW.created_by_actor_id))
    AND EXISTS (SELECT 1 FROM agent_local_runs run WHERE run.context_key=context.context_key AND run.status='queued')
  LOOP
   PERFORM publish_teamhub_realtime_wake('agent-inbox:all','run.queued',item.context_key,0,0);
  END LOOP;
 END IF;
 RETURN NEW;
END $$;
-- +goose StatementEnd

ALTER TABLE public.room_handoff_reports
    DROP CONSTRAINT IF EXISTS room_handoff_reports_handoff_state_check,
    DROP COLUMN IF EXISTS handoff_state;

DROP INDEX IF EXISTS public.voice_live_pending_replies_session_turn_idx;
DROP TABLE IF EXISTS public.voice_live_pending_replies;

DROP INDEX IF EXISTS public.voice_live_replies_session_turn_idx;
ALTER TABLE public.voice_live_replies
    DROP CONSTRAINT IF EXISTS voice_live_replies_played_ms_check,
    DROP COLUMN IF EXISTS played_ms,
    DROP COLUMN IF EXISTS spoken_update,
    DROP COLUMN IF EXISTS interrupted;

DROP INDEX IF EXISTS public.voice_live_tool_calls_session_turn_idx;

ALTER TABLE public.voice_live_turns
    DROP CONSTRAINT IF EXISTS voice_live_turns_ownership_check,
    DROP COLUMN IF EXISTS ownership;
