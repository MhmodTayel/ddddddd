-- 0008 meant `room.dynamic_outflow` to be a DynamicOutflowConfig jsonb, but 0001 already created
-- the column as `boolean NOT NULL DEFAULT false` (the doc 40 sketch), so 0008's ADD COLUMN IF NOT
-- EXISTS did nothing. The boolean was never read or written by any code: replace it.
DO $$
BEGIN
  IF (SELECT data_type FROM information_schema.columns
       WHERE table_schema = current_schema() AND table_name = 'room'
         AND column_name = 'dynamic_outflow') = 'boolean' THEN
    ALTER TABLE room DROP COLUMN dynamic_outflow;
    ALTER TABLE room ADD COLUMN dynamic_outflow jsonb;          -- DynamicOutflowConfig | null
  END IF;
END $$;
