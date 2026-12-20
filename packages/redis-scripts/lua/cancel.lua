-- cancel.lua: KEYS: state, item, outcomes. ARGV: reason (cancelled | completed | blocked), qid, [outcomesMaxLen]
-- Review H11: a status change is recorded in the capped outcomes stream (drained by the flow controller).
local old = redis.call("HGET", KEYS[2], "status")
if not old then
  return { "INVALID_TICKET" }
end
redis.call("HSET", KEYS[2], "status", ARGV[1])
if ARGV[1] == "cancelled" and old ~= "cancelled" then
  redis.call("HINCRBY", KEYS[1], "cancelled", 1)
end
if old ~= ARGV[1] then
  local t = redis.call("TIME")
  local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
  redis.call("XADD", KEYS[3], "MAXLEN", "~", tonumber(ARGV[3]) or 100000, "*",
    "qid", ARGV[2], "status", ARGV[1], "redirects", tostring(tonumber(redis.call("HGET", KEYS[2], "redirects")) or 0),
    "at", string.format("%.0f", nowMs))
end
return { "OK", "previous", old }
