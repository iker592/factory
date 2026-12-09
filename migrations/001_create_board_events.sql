-- Migration: Create board_events table
-- 
-- This table stores all execution events from the factory pipeline.
-- Each event has a runId and monotonic sequence number for ordering.

CREATE TABLE IF NOT EXISTS board_events (
  id BIGSERIAL PRIMARY KEY,
  timestamp BIGINT NOT NULL,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  node_id TEXT,
  data JSONB NOT NULL DEFAULT '{}',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  
  -- Indexes for common queries
  CONSTRAINT board_events_unique_run_seq UNIQUE (run_id, seq)
);

-- Index for querying events by run
CREATE INDEX idx_board_events_run_id ON board_events(run_id, seq);

-- Index for querying recent events
CREATE INDEX idx_board_events_timestamp ON board_events(timestamp DESC);

-- Index for querying by type
CREATE INDEX idx_board_events_type ON board_events(type);

-- Comments for documentation
COMMENT ON TABLE board_events IS 'Execution events from factory pipeline runs';
COMMENT ON COLUMN board_events.timestamp IS 'Unix timestamp in milliseconds';
COMMENT ON COLUMN board_events.run_id IS 'Unique identifier for each factory run';
COMMENT ON COLUMN board_events.seq IS 'Monotonic sequence number within a run (0-indexed)';
COMMENT ON COLUMN board_events.type IS 'Event type: run_start, run_done, node_start, node_complete, node_failed, check_start, check_complete, check_failed, agent_message, model_call';
COMMENT ON COLUMN board_events.node_id IS 'DAG node identifier (if applicable)';
COMMENT ON COLUMN board_events.data IS 'Event-specific data as JSON';
