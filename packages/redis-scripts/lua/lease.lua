-- lease.lua: acquire or renew the controller lease. KEYS: lease, state. ARGV: controllerId, epoch, ttlMs
local mine = ARGV[1] .. ":" .. ARGV[2]
local stateEpoch = tonumber(redis.call("HGET", KEYS[2], "epoch")) or 0
local cur = redis.call("GET", KEYS[1])
if stateEpoch > tonumber(ARGV[2]) then
  return { "FENCED", "holder", cur or "" }
end
if not cur then
  redis.call("SET", KEYS[1], mine, "PX", ARGV[3])
  return { "OK", "acquired", "1" }
end
if cur == mine then
  redis.call("PEXPIRE", KEYS[1], ARGV[3])
  return { "OK", "acquired", "0" }
end
return { "FENCED", "holder", cur }
