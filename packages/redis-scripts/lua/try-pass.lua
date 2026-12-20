-- try-pass.lua: safety-net decision for one visitor (Front API, data plane). Read-only, one round trip.
-- KEYS: 1 state
-- Returns {"OK","decision","pass"|"queue","ph",phase}; ROOM_NOT_FOUND when the room has no state.
-- dormant (and idle/pre/post, i.e. the net is not engaged) -> pass; queue/paused -> queue.
-- Nothing is counted here: inflow is counted in pod memory and flushed by inflow-flush.lua.
local phase = redis.call("HGET", KEYS[1], "phase")
if not phase then
  return { "ROOM_NOT_FOUND" }
end
local decision = "pass"
if phase == "queue" or phase == "paused" then
  decision = "queue"
end
return { "OK", "decision", decision, "ph", phase }
