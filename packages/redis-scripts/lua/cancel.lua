-- cancel.lua: KEYS: state, item. ARGV: reason (cancelled | completed | blocked)
local old = redis.call("HGET", KEYS[2], "status")
if not old then
  return { "INVALID_TICKET" }
end
redis.call("HSET", KEYS[2], "status", ARGV[1])
if ARGV[1] == "cancelled" and old ~= "cancelled" then
  redis.call("HINCRBY", KEYS[1], "cancelled", 1)
end
return { "OK", "previous", old }
