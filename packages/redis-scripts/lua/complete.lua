-- complete.lua (order.completed, called by event-bridge).
-- KEYS: 1 state, 2 item, 3 active, 4 cohort, 5 notify. ARGV: 1 qid.
-- Frees the concurrency-cap slot and the notification opt-in; a still-waiting item is cancelled,
-- a redeemed one is marked completed. Idempotent.
local qid = ARGV[1]
redis.call("ZREM", KEYS[3], qid)
redis.call("ZREM", KEYS[5], qid)
local old = redis.call("HGET", KEYS[2], "status")
if not old then
  return { "OK", "was", "missing" }
end
if old == "waiting" then
  redis.call("HSET", KEYS[2], "status", "cancelled")
  redis.call("ZREM", KEYS[4], qid)
elseif old == "redeemed" then
  redis.call("HSET", KEYS[2], "status", "completed")
end
return { "OK", "was", old }
